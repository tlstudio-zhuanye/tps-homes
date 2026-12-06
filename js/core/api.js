// @module core/api
// @depends core/config,core/http,core/log,core/utils
//
// 业务请求的唯一出口。职责边界：
//   - 门禁：gate.js 通过 bindGate() 注入 provider；未就绪时直接 reject(GATE_NOT_READY)，绝不发出空请求；
//   - 续期：服务端判 key 失效 → 通知 provider 重新过闸 → 自动重放一次（只重放一次，避免死循环）；
//   - 去重/缓存：同一 GET 在 300ms 内合并为一个网络请求；需要时按 cacheMs 缓存；
//   - 归一：所有失败都变成 core/http.js 的 HttpError 并 emitApiError，调用方只需处理一种错误类型。
// 指纹 / PoW / Turnstile 的算法全部属于 gate.js，本模块不做任何密码学操作，只负责「带钥匙敲门」。

import { config } from './config.js';
import { HttpError, request, getJSON, postJSON, uploadBlob, emitApiError } from './http.js';
import { log } from './log.js';
import { withTimeout, clamp } from './utils.js';

const apiLog = log.child('api');

/* ────────────────────────────── 常量 ────────────────────────────── */

/** 服务端按 docs/API.md §1.4 校验的 key 头 */
const KEY_HEADER = 'X-XINGHE-Key';
const FP_HEADER = 'X-XINGHE-Fp';

/**
 * 门禁白名单：这些接口在闸机就绪前也必须放行，否则永远拿不到 key（自举死锁）。
 * 除契约列出的 /pow/challenge、/pow/verify、/gate/config、/health 外，
 * /gate/session 与 /gate/turnstile 属于「换 key 的过程本身」，API.md 同样标注为无需 key，
 * 若把它们也拦下，闸机将无法从 ready 之外的状态恢复。
 */
const WHITELIST = new Set([
  '/pow/challenge',
  '/pow/verify',
  '/gate/config',
  '/gate/session',
  '/gate/turnstile',
  '/health',
]);

/**
 * key 失效类错误码：服务端要求重新过闸。
 * KEY_INVALID 不在契约的重放列表里，但它同样只能靠重新过闸恢复（例如服务端轮换了 HMAC 密钥），
 * 不处理会让用户卡死在「刷新才能用」的状态，故一并纳入；仍受「只重放一次」约束。
 */
const KEY_ERROR_CODES = new Set(['KEY_EXPIRED', 'KEY_MISSING', 'FINGERPRINT_MISMATCH', 'FINGERPRINT_REQUIRED', 'KEY_INVALID']);
/** 401/403 为契约口径；0/200 覆盖「HTTP 200 但包体 ok:false」与离线包装 */
const KEY_ERROR_STATUS = new Set([0, 200, 401, 403]);

/** 组件状态枚举，见 docs/STATUS-MODEL.md §1 */
const COMPONENT_STATUS = new Set([
  'operational',
  'degraded_performance',
  'partial_outage',
  'major_outage',
  'under_maintenance',
]);
/** 事件状态枚举，见 docs/API.md §2.3 */
const INCIDENT_STATUS = new Set([
  'investigating',
  'identified',
  'monitoring',
  'resolved',
  'scheduled',
  'in_progress',
  'verifying',
  'completed',
]);
/** 事件影响级别，见 docs/API.md §2.3 */
const INCIDENT_IMPACT = new Set(['none', 'minor', 'major', 'critical', 'maintenance']);

const DEFAULT_TIMEOUT = 20000;
const UPLOAD_TIMEOUT = 120000;
/** 重新过闸（含 PoW + 可能的 Turnstile 点击）给足时间，超时视为闸机异常 */
const REAUTH_TIMEOUT_MS = 120000;
/** 同一 GET 的去重窗口 */
const DEDUPE_WINDOW_MS = 300;
const MAX_CACHE_ENTRIES = 120;

/* ────────────────────────────── 模块状态 ────────────────────────────── */

/**
 * @typedef {Object} GateProvider
 * @property {() => (string|null|undefined)} getKey       当前 key，未就绪返回空
 * @property {() => Promise<unknown>} ensureReady          确保闸机就绪（幂等，可并发调用）
 * @property {(cause?: unknown) => void} [onKeyExpired]    收到 key 失效时的回调（由 gate 负责清状态、重跑流程）
 * @property {() => number} [getExpiresAt]                 可选：key 到期时间戳，用于 getGateState 展示
 */

/** @type {GateProvider|null} */
let gateProvider = null;

let baseUrl = config.apiBase;
let prefix = config.apiPrefix;

/** 共享的重新过闸 Promise：多个请求同时 401 时只跑一次 PoW/Turnstile */
let reauthPromise = null;

/** @type {Map<string, {pending:boolean, ok:boolean, settledAt:number, promise:Promise<any>}>} */
const inflight = new Map();

/** @type {Map<string, {value:any, expiresAt:number}>} */
const cache = new Map();
const CACHE_MISS = Symbol('cache-miss');

/* ────────────────────────────── URL / 路径 ────────────────────────────── */

function buildUrl(path, query) {
  const p = path.startsWith('/') ? path : `/${path}`;
  return `${baseUrl}${prefix}${p}${toQueryString(query)}`;
}

/** 只保留有值的查询参数；数组按 http.js 的 cleanQuery 口径用逗号拼接 */
function toQueryString(query) {
  if (!query || typeof query !== 'object') return '';
  const parts = [];
  for (const [k, v] of Object.entries(query)) {
    if (v === undefined || v === null || v === '') continue;
    const val = Array.isArray(v) ? v.join(',') : String(v);
    if (val === '') continue;
    parts.push(`${encodeURIComponent(k)}=${encodeURIComponent(val)}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

/** 白名单匹配用：去掉 query 与尾斜杠，保证 '/health?x=1' 也能命中 */
function normalizePath(path) {
  const raw = String(path).split('?')[0];
  const withSlash = raw.startsWith('/') ? raw : `/${raw}`;
  return withSlash.length > 1 ? withSlash.replace(/\/+$/, '') : withSlash;
}

/* ────────────────────────────── 缓存 / 去重 ────────────────────────────── */

function cacheGet(key) {
  const hit = cache.get(key);
  if (!hit) return CACHE_MISS;
  if (Date.now() > hit.expiresAt) {
    cache.delete(key);
    return CACHE_MISS;
  }
  return hit.value;
}

function cacheSet(key, value, ttlMs) {
  if (!(ttlMs > 0)) return;
  if (cache.size >= MAX_CACHE_ENTRIES) {
    const now = Date.now();
    for (const [k, v] of cache) if (now > v.expiresAt) cache.delete(k);
    // 仍然超限就淘汰最早写入的（Map 保持插入顺序，等价 LRU 的近似）
    while (cache.size >= MAX_CACHE_ENTRIES) {
      const oldest = cache.keys().next();
      if (oldest.done) break;
      cache.delete(oldest.value);
    }
  }
  cache.set(key, { value, expiresAt: Date.now() + ttlMs });
}

/**
 * 同一 GET 在 DEDUPE_WINDOW_MS 内只发一次：既合并并发请求，也压掉「组件挂载 + 路由回调」造成的连发。
 * 返回被共享的 Promise，因此多个调用方拿到的是同一份结果。
 *
 * 只复用「进行中」与「已成功」的请求；已失败的一律重新发起。
 * 否则 300ms 内的后续调用会继承前一次的失败（例如闸机就绪前的那次 GATE_NOT_READY），
 * 表现为「明明已经 ready 了还在报未就绪」这种极难排查的幽灵错误。
 */
function dedupe(key, fn) {
  const now = Date.now();
  const prev = inflight.get(key);
  if (prev) {
    if (prev.pending) return prev.promise;
    if (prev.ok && now - prev.settledAt < DEDUPE_WINDOW_MS) return prev.promise;
  }

  const rec = { pending: true, ok: false, settledAt: 0, promise: null };
  rec.promise = Promise.resolve()
    .then(fn)
    .then(
      (value) => { rec.ok = true; return value; },
      (err) => { rec.ok = false; throw err; },
    )
    .finally(() => {
      rec.pending = false;
      rec.settledAt = Date.now();
      // 结束后再留一小段时间，让紧跟其后的重复调用复用结果
      setTimeout(() => {
        if (inflight.get(key) === rec) inflight.delete(key);
      }, DEDUPE_WINDOW_MS);
    });
  inflight.set(key, rec);
  return rec.promise;
}

/**
 * 清空结果缓存。
 * @param {string|RegExp|((key:string)=>boolean)} [match] 省略则全清；字符串按包含匹配
 * @returns {number} 清掉的条目数
 */
export function clearCache(match) {
  if (match === undefined) {
    const n = cache.size;
    cache.clear();
    return n;
  }
  const test = typeof match === 'function'
    ? match
    : typeof match === 'string'
      ? (k) => k.includes(match)
      : (k) => match.test(k);
  let n = 0;
  for (const k of Array.from(cache.keys())) {
    if (test(k)) {
      cache.delete(k);
      n += 1;
    }
  }
  return n;
}

/* ────────────────────────────── 错误归一 ────────────────────────────── */

function badRequest(message) {
  return new HttpError(message, { code: 'BAD_REQUEST', status: 0 });
}

/** 把任意异常收敛成 HttpError，调用方永远只需 catch 一种类型 */
function toHttpError(err, url) {
  if (err instanceof HttpError) return err;
  const name = err && err.name;
  const message = (err && err.message) || '请求失败';
  let code = 'INTERNAL';
  if (name === 'AbortError') code = 'ABORTED';
  else if (message.includes('超时')) code = 'TIMEOUT';
  return new HttpError(message, { code, status: 0, data: null, url });
}

function isKeyError(err) {
  return err instanceof HttpError
    && KEY_ERROR_CODES.has(err.code)
    && KEY_ERROR_STATUS.has(err.status);
}

function reportError(err, label) {
  // 主动取消不是故障，也不该弹提示
  if (err.code === 'ABORTED') return;
  if (err.code === 'GATE_NOT_READY') apiLog.debug(`${label} 被门禁拦截`);
  else apiLog.warn(`${label} 失败: ${err.code} ${err.message}`);
  try {
    emitApiError(err);
  } catch (e) {
    // 订阅方抛错不应影响请求本身的失败语义
    apiLog.error('emitApiError 抛错', e);
  }
}

/* ────────────────────────────── 闸机 ────────────────────────────── */

/**
 * 注入闸机 provider（由 gate.js 调用，避免 gate ↔ api 循环依赖）。
 * @param {GateProvider|null} provider 传 null 解绑
 */
export function bindGate(provider) {
  if (provider === null || provider === undefined) {
    gateProvider = null;
    return;
  }
  if (typeof provider !== 'object') throw new TypeError('bindGate(provider) 需要一个对象');
  for (const name of ['getKey', 'ensureReady']) {
    if (typeof provider[name] !== 'function') throw new TypeError(`bindGate: provider.${name} 必须是函数`);
  }
  if (provider.onKeyExpired !== undefined && typeof provider.onKeyExpired !== 'function') {
    throw new TypeError('bindGate: provider.onKeyExpired 必须是函数');
  }
  gateProvider = provider;
}

/** 当前 key（provider 内部状态才是唯一真相；这里只读取，不缓存，避免与续期竞态） */
function currentKey() {
  if (!gateProvider) return null;
  try {
    const key = gateProvider.getKey();
    return typeof key === 'string' && key.length > 0 ? key : null;
  } catch (e) {
    apiLog.error('gate.getKey 抛错', e);
    return null;
  }
}

/** 门禁断言：未就绪时抛错且不产生任何网络请求 */
function requireKey(label) {
  if (!gateProvider) throw new HttpError('闸机未初始化（gate 尚未 bindGate）', { code: 'GATE_NOT_READY', status: 0, data: { label } });
  const key = currentKey();
  if (!key) throw new HttpError('闸机未就绪，请求已拦截', { code: 'GATE_NOT_READY', status: 0, data: { label } });
  return key;
}

/** 当前浏览器指纹（服务端要求每个业务请求都带上，令牌才能和设备绑定） */
function currentFingerprint() {
  if (!gateProvider || typeof gateProvider.getFingerprint !== 'function') return '';
  try {
    const fp = gateProvider.getFingerprint();
    return typeof fp === 'string' ? fp.trim() : '';
  } catch (e) {
    apiLog.error('gate.getFingerprint 抛错', e);
    return '';
  }
}

/** 多个请求同时发现 key 失效时共享同一次重新过闸，避免并发跑多份 PoW */
function reauthenticate(cause) {
  if (reauthPromise) return reauthPromise;
  const provider = gateProvider;
  const p = (async () => {
    if (provider && typeof provider.onKeyExpired === 'function') {
      try {
        provider.onKeyExpired(cause);
      } catch (e) {
        // 回调失败不能挡住后续 ensureReady，否则永远恢复不了
        apiLog.error('gate.onKeyExpired 抛错', e);
      }
    }
    if (!provider) throw new HttpError('闸机未初始化，无法重新验证', { code: 'GATE_NOT_READY', status: 0 });
    await withTimeout(Promise.resolve(provider.ensureReady()), REAUTH_TIMEOUT_MS, '闸机重新验证');
  })().finally(() => {
    if (reauthPromise === p) reauthPromise = null;
  });
  reauthPromise = p;
  return p;
}

/**
 * 闸机当前状态快照（不含 key 本身，可安全展示到后台调试面板）。
 * @returns {{bound:boolean, ready:boolean, hasKey:boolean, reauthing:boolean, expiresAt:number, expiresInMs:number}}
 */
export function getGateState() {
  const key = currentKey();
  let expiresAt = 0;
  if (gateProvider && typeof gateProvider.getExpiresAt === 'function') {
    try {
      const raw = Number(gateProvider.getExpiresAt());
      expiresAt = Number.isFinite(raw) ? raw : 0;
    } catch {
      expiresAt = 0;
    }
  }
  return Object.freeze({
    bound: gateProvider !== null,
    ready: Boolean(key),
    hasKey: Boolean(key),
    reauthing: reauthPromise !== null,
    expiresAt,
    expiresInMs: expiresAt > 0 ? Math.max(0, expiresAt - Date.now()) : 0,
  });
}

/* ────────────────────────────── 基址 ────────────────────────────── */

/**
 * 切换 API 基址（本地开发指向 http://127.0.0.1:8787）。
 * @param {string|null} url 传 null/'' 恢复 config.apiBase
 * @param {{prefix?: string}} [opts] 覆盖前缀；默认沿用 config.apiPrefix
 * @returns {{base:string, prefix:string, url:string}}
 */
export function setBase(url, opts = {}) {
  if (url === null || url === undefined || url === '') {
    baseUrl = config.apiBase;
    prefix = config.apiPrefix;
    clearCache();
    return getBase();
  }
  const next = String(url).trim().replace(/\/+$/, '');
  if (!/^https?:\/\/[^\s]+$/i.test(next)) throw new TypeError('setBase 需要 http(s) 绝对地址');
  let nextPrefix = opts.prefix === undefined ? config.apiPrefix : String(opts.prefix);
  if (nextPrefix && !nextPrefix.startsWith('/')) nextPrefix = `/${nextPrefix}`;
  nextPrefix = nextPrefix.replace(/\/+$/, '');
  // 调用方直接给了含 /api/v1 的地址时不要重复拼接
  if (nextPrefix && next.endsWith(nextPrefix)) nextPrefix = '';
  baseUrl = next;
  prefix = nextPrefix;
  clearCache();
  apiLog.info(`API 基址切换为 ${baseUrl}${prefix}`);
  return getBase();
}

/** @returns {{base:string, prefix:string, url:string}} */
export function getBase() {
  return { base: baseUrl, prefix, url: `${baseUrl}${prefix}` };
}

/* ────────────────────────────── 参数校验 ────────────────────────────── */

function requireString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw badRequest(`缺少参数 ${name}`);
  return value;
}

/** 指纹为 64 位 hex；容忍 'sha256:' 前缀与略短/略长的实现差异 */
const FP_RE = /^(sha256:)?[0-9a-f]{8,256}$/i;

function assertFingerprint(fp) {
  if (typeof fp !== 'string' || !FP_RE.test(fp.trim())) throw badRequest('浏览器指纹格式不正确');
  return fp.trim();
}

function normalizeLimit(value, fallback, min, max) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) throw badRequest('limit 必须是数字');
  return clamp(Math.trunc(n), min, max);
}

function requireObject(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw badRequest(`${name} 需要一个对象`);
  return value;
}

/** 只挑出允许透传给 call() 的选项，防止调用方误传 path/method 破坏契约 */
function pickOpts(opts) {
  const out = {};
  if (!opts || typeof opts !== 'object') return out;
  for (const k of ['cacheMs', 'force', 'timeout', 'raw', 'signal']) {
    if (opts[k] !== undefined) out[k] = opts[k];
  }
  return out;
}

/* ────────────────────────────── 核心调用 ────────────────────────────── */

function sendOnce(url, { method, body, headers, timeout, label, signal }) {
  const opts = { headers, timeout, label, ...(signal ? { signal } : {}) };
  if (method === 'GET') return getJSON(url, opts);
  if (method === 'POST') return postJSON(url, body, opts);
  return request(url, { ...opts, method, body });
}

/** 拆统一响应包：{ ok, data, ts } → data；包体 ok:false 也按失败处理（防服务端 200 带错） */
function unwrap(payload, { raw, url }) {
  if (raw) return payload;
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    if (payload.ok === false) {
      const e = payload.error || {};
      throw new HttpError(e.message || '请求失败', {
        code: e.code || 'INTERNAL',
        status: 200,
        data: payload,
        url,
      });
    }
    if ('data' in payload && (payload.ok === true || payload.ok === undefined)) return payload.data;
  }
  return payload;
}

/**
 * 统一的请求管线。
 * @param {Object} spec
 * @param {'GET'|'POST'|'PUT'|'DELETE'} [spec.method]
 * @param {string} spec.path                       API 相对路径（不含 /api/v1 前缀）
 * @param {Object} [spec.query]
 * @param {any} [spec.body]
 * @param {Object} [spec.headers]
 * @param {number} [spec.timeout]
 * @param {string} [spec.label]                    日志/错误里的人类可读名
 * @param {number} [spec.cacheMs]                  >0 才缓存，状态页轮询传 0
 * @param {boolean} [spec.force]                   跳过缓存与去重窗口，强制真实请求（结果仍会回写缓存）
 * @param {boolean} [spec.raw]                     返回完整响应包而非 data
 * @param {AbortSignal} [spec.signal]
 * @param {(ctx:{url:string, headers:Object, timeout:number, label:string}) => Promise<any>} [spec.send]
 *        自定义发送器（上传走 XHR 才能拿到进度）
 */
async function call(spec) {
  const {
    method = 'GET',
    path,
    query,
    body,
    headers: extraHeaders,
    timeout = DEFAULT_TIMEOUT,
    label: labelOpt,
    cacheMs = 0,
    force = false,
    raw = false,
    signal,
    send: customSend,
  } = spec;

  const url = buildUrl(path, query);
  const label = labelOpt || `${method} ${path}`;
  const gated = !WHITELIST.has(normalizePath(path));
  const reqKey = raw ? `${url}#raw` : url;
  const cacheable = method === 'GET' && cacheMs > 0;

  if (cacheable && !force) {
    const hit = cacheGet(reqKey);
    if (hit !== CACHE_MISS) return hit;
  }

  // 记录本次真正用出去的 key：并发请求里别的请求可能已经换好新 key，据此决定要不要再跑一遍 PoW
  let usedKey = null;

  const attempt = async () => {
    const headers = { ...extraHeaders };
    // 白名单接口（PoW/换 key/健康检查）在拿到 key 之前就要能用，因此既不加头也不做门禁检查
    if (gated) {
      usedKey = requireKey(label);
      const fp = currentFingerprint();
      if (!fp) throw new HttpError('浏览器指纹未就绪，请求已拦截', { code: 'GATE_NOT_READY', status: 0, data: { label } });
      headers[KEY_HEADER] = usedKey;
      headers[FP_HEADER] = fp;
    }
    const payload = customSend
      ? await customSend({ url, headers, timeout, label })
      : await sendOnce(url, { method, body, headers, timeout, label, signal });
    return unwrap(payload, { raw, url });
  };

  const run = async () => {
    try {
      return await attempt();
    } catch (err) {
      const e = toHttpError(err, url);
      if (!gated || !isKeyError(e) || !gateProvider) throw e;

      // 同一批请求会同时收到 401：只要别人已经把 key 换掉，直接拿新 key 重放，
      // 否则每个请求都会各跑一次 PoW（移动端等于卡死好几秒 + 打爆 /pow 限流）
      const fresh = currentKey();
      if (fresh && fresh !== usedKey) {
        apiLog.info(`${label} 的 key 已被其它请求刷新，直接重放`);
        return attempt();
      }

      apiLog.info(`${label} 的 key 失效(${e.code})，重新过闸后重放一次`);
      await reauthenticate(e);
      // 只重放一次：若新 key 仍被拒，说明是账号/服务端问题，继续重试只会打爆限流
      return attempt();
    }
  };

  // 带 signal 的调用不参与去重：一个调用方 abort 会把共享的 Promise 一起打挂。
  // force 表示「一定要打到服务端」，因此也跳过 300ms 去重窗口。
  const runShared = method === 'GET' && !signal && !force ? () => dedupe(reqKey, run) : run;

  try {
    const result = await runShared();
    if (cacheable) cacheSet(reqKey, result, cacheMs);
    return result;
  } catch (err) {
    const e = toHttpError(err, url);
    reportError(e, label);
    throw e;
  }
}

/* ────────────────────────────── 闸机接口 ────────────────────────────── */

const gate = {
  /**
   * 闸机公开配置（无需 key）。配置极少变动，默认缓存 5 分钟；
   * 需要拿最新配置时传 { cacheMs: 0, force: true }（force 会连 300ms 去重窗口一起跳过）。
   */
  async config(opts) {
    return call({ method: 'GET', path: '/gate/config', label: '闸机配置', cacheMs: 300000, ...pickOpts(opts) });
  },

  /** 取 PoW 挑战（无需 key） */
  async powChallenge(fp, opts) {
    const fingerprint = assertFingerprint(fp);
    return call({ method: 'POST', path: '/pow/challenge', body: { fp: fingerprint }, label: 'PoW 挑战', ...pickOpts(opts) });
  },

  /** 提交 PoW 解（无需 key） */
  async powVerify(fp, challengeId, nonce, opts) {
    const fingerprint = assertFingerprint(fp);
    const cid = requireString(challengeId, 'challengeId');
    if (typeof nonce !== 'string' && typeof nonce !== 'number') throw badRequest('nonce 必须是字符串或数字');
    return call({
      method: 'POST',
      path: '/pow/verify',
      body: { fp: fingerprint, challengeId: cid, nonce: String(nonce) },
      label: 'PoW 校验',
      ...pickOpts(opts),
    });
  },

  /**
   * 换取 10 分钟 key（无需 key，属于自举步骤）。
   * @param {{fp:string, powToken:string, turnstileToken?:string, action?:string}} payload
   */
  async session(payload, opts) {
    const { fp, powToken, turnstileToken, action } = requireObject(payload, 'session');
    const body = {
      fp: assertFingerprint(fp),
      powToken: requireString(powToken, 'powToken'),
      action: typeof action === 'string' && action.trim() !== '' ? action.trim() : 'gate',
    };
    // 只有服务端明确要求 Turnstile 时才带，避免传 null 触发服务端校验分支
    if (typeof turnstileToken === 'string' && turnstileToken.trim() !== '') body.turnstileToken = turnstileToken.trim();
    return call({ method: 'POST', path: '/gate/session', body, label: '换取 key', ...pickOpts(opts) });
  },

  /** 单独的 Turnstile 校验（高风险动作前使用） */
  async turnstile(payload, opts) {
    const { fp, token } = requireObject(payload, 'turnstile');
    return call({
      method: 'POST',
      path: '/gate/turnstile',
      body: { fp: assertFingerprint(fp), token: requireString(token, 'token') },
      label: 'Turnstile 校验',
      ...pickOpts(opts),
    });
  },
};

/* ────────────────────────────── 状态监测 ────────────────────────────── */

const status = {
  /** 状态总览（分组 + 组件 + 活动事件）；轮询请传 { cacheMs: 0 } */
  async summary(opts) {
    return call({ method: 'GET', path: '/status/summary', label: '状态总览', ...pickOpts(opts) });
  },

  /** 详细服务页（含 90 天 history） */
  async services(opts) {
    return call({ method: 'GET', path: '/status/services', label: '服务详情', ...pickOpts(opts) });
  },

  /**
   * 事件列表。
   * @param {{limit?:number, status?:'active'|'all'}} [params]
   */
  async incidents(params = {}, opts) {
    const p = params && typeof params === 'object' ? params : {};
    if (p.status !== undefined && p.status !== null && p.status !== '' && p.status !== 'active' && p.status !== 'all') {
      throw badRequest("status 只能是 'active' 或 'all'");
    }
    const query = {
      limit: normalizeLimit(p.limit, undefined, 1, 200),
      status: p.status || undefined,
    };
    return call({ method: 'GET', path: '/status/incidents', query, label: '事件列表', ...pickOpts(opts) });
  },

  /**
   * 单组件历史（默认 90 天，服务端最多保留 400 天）。
   * @param {string} id 组件 slug，如 'mc-main'
   * @param {number} [days]
   */
  async componentHistory(id, days = 90, opts) {
    const cid = requireString(id, 'id');
    const d = clamp(Math.trunc(Number(days) || 90), 1, 400);
    return call({
      method: 'GET',
      path: `/status/components/${encodeURIComponent(cid)}/history`,
      query: { days: d },
      label: '组件历史',
      ...pickOpts(opts),
    });
  },

  /** 各节点在线人数 */
  async players(opts) {
    return call({ method: 'GET', path: '/status/players', label: '在线人数', ...pickOpts(opts) });
  },
};

/* ────────────────────────────── 投影预览 ────────────────────────────── */

const viewer = {
  /** 上传限制 / 纹理基址（几乎不变，默认缓存 5 分钟） */
  async limits(opts) {
    return call({ method: 'GET', path: '/viewer/limits', label: '预览限制', cacheMs: 300000, ...pickOpts(opts) });
  },

  /** 内置示例列表 */
  async samples(opts) {
    return call({ method: 'GET', path: '/viewer/samples', label: '示例列表', ...pickOpts(opts) });
  },

  /** 预览统计（"已预览 N 次"） */
  async stats(opts) {
    return call({ method: 'GET', path: '/viewer/stats', label: '预览统计', ...pickOpts(opts) });
  },

  /**
   * 上传并在服务端解析投影文件（>2MB 时使用；小文件由 viewer 本地解析）。
   * 走 XHR 以拿到真实上传进度；文件名放在 X-Filename 头里（百分号编码，保证 ASCII 安全）。
   * @param {Blob|File} blob
   * @param {string} filename
   * @param {((ratio:number)=>void)|{onProgress?:(r:number)=>void, format?:string, maxBytes?:number, timeout?:number}} [onProgressOrOpts]
   * @returns {Promise<any>} 统一体素模型（结构见 docs/STATUS-MODEL.md §4）
   */
  async parse(blob, filename, onProgressOrOpts) {
    const opts = typeof onProgressOrOpts === 'function' ? { onProgress: onProgressOrOpts } : (onProgressOrOpts || {});
    if (typeof Blob === 'undefined' || !(blob instanceof Blob)) throw badRequest('parse 需要 Blob/File 对象');
    if (blob.size === 0) throw badRequest('文件内容为空');
    const name = requireString(filename, 'filename');

    const maxBytes = Number(opts.maxBytes) > 0 ? Number(opts.maxBytes) : config.viewer.maxUploadBytes;
    if (blob.size > maxBytes) {
      throw new HttpError(`文件超过 ${(maxBytes / 1048576).toFixed(0)} MB 上限`, {
        code: 'BAD_REQUEST',
        status: 0,
        data: { size: blob.size, maxBytes },
      });
    }

    const timeout = Number(opts.timeout) > 0 ? Number(opts.timeout) : UPLOAD_TIMEOUT;
    const onProgress = typeof opts.onProgress === 'function' ? opts.onProgress : undefined;
    const query = opts.format ? { format: String(opts.format) } : undefined;

    return call({
      method: 'POST',
      path: '/viewer/parse',
      query,
      timeout,
      label: '投影解析',
      ...pickOpts(opts),
      send: ({ url, headers }) => uploadBlob(url, blob, {
        headers: { ...headers, 'X-Filename': encodeURIComponent(name) },
        onProgress,
        timeout,
      }),
    });
  },
};

/* ────────────────────────────── 后台 ────────────────────────────── */

/** 后台任何写操作都可能改变前台可见数据，清掉 GET 缓存避免展示过期状态 */
function afterMutation() {
  clearCache();
}

const admin = {
  /** 登录：需要 PoW key + Turnstile 双闸，payload 见 docs/API.md §4.1 */
  async login(payload, opts) {
    const { username, password, turnstileToken, fp } = requireObject(payload, 'login');
    const body = {
      username: requireString(username, 'username'),
      password: requireString(password, 'password'),
      fp: assertFingerprint(fp),
    };
    if (typeof turnstileToken === 'string' && turnstileToken.trim() !== '') body.turnstileToken = turnstileToken.trim();
    return call({ method: 'POST', path: '/admin/login', body, label: '后台登录', ...pickOpts(opts) });
  },

  async logout(opts) {
    const out = await call({ method: 'POST', path: '/admin/logout', label: '后台登出', ...pickOpts(opts) });
    afterMutation();
    return out;
  },

  async me(opts) {
    return call({ method: 'GET', path: '/admin/me', label: '当前管理员', ...pickOpts(opts) });
  },

  async overview(opts) {
    return call({ method: 'GET', path: '/admin/overview', label: '控制台概览', ...pickOpts(opts) });
  },

  async components(opts) {
    return call({ method: 'GET', path: '/admin/components', label: '组件配置', ...pickOpts(opts) });
  },

  /**
   * 更新组件（name/description/status/enabled 等，字段按 docs/API.md §4.4）。
   * @param {string} id
   * @param {Object} patch
   */
  async updateComponent(id, patch, opts) {
    const cid = requireString(id, 'id');
    const data = { ...requireObject(patch, 'patch') };
    if (Object.keys(data).length === 0) throw badRequest('patch 不能为空');
    if (data.status !== undefined && !COMPONENT_STATUS.has(data.status)) {
      throw badRequest(`未知组件状态 ${String(data.status)}`);
    }
    if (data.enabled !== undefined && typeof data.enabled !== 'boolean') throw badRequest('enabled 必须是布尔值');
    const out = await call({
      method: 'PUT',
      path: `/admin/components/${encodeURIComponent(cid)}`,
      body: data,
      label: '更新组件',
      ...pickOpts(opts),
    });
    afterMutation();
    return out;
  },

  async incidents(params = {}, opts) {
    const p = params && typeof params === 'object' ? params : {};
    const query = {
      limit: normalizeLimit(p.limit, undefined, 1, 200),
      status: p.status || undefined,
    };
    return call({ method: 'GET', path: '/admin/incidents', query, label: '后台事件列表', ...pickOpts(opts) });
  },

  /** 新建事件（title/status/impact/affectedComponents/body，见 docs/API.md §4.5） */
  async createIncident(data, opts) {
    const payload = { ...requireObject(data, 'data') };
    validateIncident(payload);
    const out = await call({ method: 'POST', path: '/admin/incidents', body: payload, label: '发布事件', ...pickOpts(opts) });
    afterMutation();
    return out;
  },

  async updateIncident(id, data, opts) {
    const iid = requireString(id, 'id');
    const payload = { ...requireObject(data, 'data') };
    if (Object.keys(payload).length === 0) throw badRequest('data 不能为空');
    validateIncident(payload);
    const out = await call({
      method: 'PUT',
      path: `/admin/incidents/${encodeURIComponent(iid)}`,
      body: payload,
      label: '更新事件',
      ...pickOpts(opts),
    });
    afterMutation();
    return out;
  },

  /** 删除事件（清理误报/离线快照；与「标记已解决」不同，删除后不再出现在历史里） */
  async deleteIncident(id, opts) {
    const iid = requireString(id, 'id');
    const out = await call({
      method: 'DELETE',
      path: `/admin/incidents/${encodeURIComponent(iid)}`,
      label: '删除事件',
      ...pickOpts(opts),
    });
    afterMutation();
    return out;
  },

  async announcements(opts) {
    return call({ method: 'GET', path: '/admin/announcements', label: '公告列表', ...pickOpts(opts) });
  },

  async createAnnouncement(data, opts) {
    const payload = { ...requireObject(data, 'data') };
    const out = await call({ method: 'POST', path: '/admin/announcements', body: payload, label: '发布公告', ...pickOpts(opts) });
    afterMutation();
    return out;
  },

  async deleteAnnouncement(id, opts) {
    const aid = requireString(id, 'id');
    const out = await call({
      method: 'DELETE',
      path: `/admin/announcements/${encodeURIComponent(aid)}`,
      label: '删除公告',
      ...pickOpts(opts),
    });
    afterMutation();
    return out;
  },

  /** 读取站点设置（后台「设置」页；登录态由 auth 桥注入 Authorization 头） */
  async getSettings(opts) {
    return call({ method: 'GET', path: '/admin/settings', label: '读取设置', ...pickOpts(opts) });
  },

  /** 保存站点设置；payload 形如 { site: {...}, gate: {...} }，后端做逐字段校验 */
  async saveSettings(payload, opts) {
    const body = requireObject(payload, 'payload');
    const out = await call({ method: 'PUT', path: '/admin/settings', body, label: '保存设置', ...pickOpts(opts) });
    afterMutation();
    return out;
  },

  async users(opts) {
    return call({ method: 'GET', path: '/admin/users', label: '用户列表', ...pickOpts(opts) });
  },

  /** 操作审计，默认最近 200 条 */
  async audit(params = {}, opts) {
    const p = params && typeof params === 'object' ? params : {};
    return call({
      method: 'GET',
      path: '/admin/audit',
      query: { limit: normalizeLimit(p.limit, 200, 1, 1000) },
      label: '操作审计',
      ...pickOpts(opts),
    });
  },

  /**
   * 下载前端日志（服务端返回 txt）。默认返回字符串，传 { asBlob: true } 直接拿 Blob 交给 downloadBlob。
   */
  async logs(opts = {}) {
    const text = await call({
      method: 'GET',
      path: '/admin/logs/download',
      label: '日志下载',
      timeout: 30000,
      ...pickOpts(opts),
    });
    if (!opts.asBlob) return text;
    const body = typeof text === 'string' ? text : JSON.stringify(text, null, 2);
    return new Blob([body], { type: 'text/plain;charset=utf-8' });
  },
};

function validateIncident(payload) {
  if (payload.status !== undefined && !INCIDENT_STATUS.has(payload.status)) {
    throw badRequest(`未知事件状态 ${String(payload.status)}`);
  }
  if (payload.impact !== undefined && !INCIDENT_IMPACT.has(payload.impact)) {
    throw badRequest(`未知影响级别 ${String(payload.impact)}`);
  }
  if (payload.affectedComponents !== undefined && !Array.isArray(payload.affectedComponents)) {
    throw badRequest('affectedComponents 必须是数组');
  }
  if (payload.title !== undefined && (typeof payload.title !== 'string' || payload.title.trim() === '')) {
    throw badRequest('title 不能为空');
  }
}

/* ────────────────────────────── 用户中心 ────────────────────────────── */

const user = {
  /** OAuth 提供商列表（QQ / 微信，预留） */
  async providers(opts) {
    return call({ method: 'GET', path: '/user/oauth/providers', label: '登录方式', ...pickOpts(opts) });
  },

  async me(opts) {
    return call({ method: 'GET', path: '/user/me', label: '当前用户', ...pickOpts(opts) });
  },
};

/* ────────────────────────────── 杂项 ────────────────────────────── */

/** 站点配置（站点名、社交链接、友情链接、公告） */
async function meta(opts) {
  return call({ method: 'GET', path: '/meta', label: '站点配置', cacheMs: 60000, ...pickOpts(opts) });
}

/** 健康检查（无需 key，也不做缓存：探活要的是当下状态） */
async function health(opts) {
  return call({ method: 'GET', path: '/health', label: '健康检查', timeout: 8000, ...pickOpts(opts) });
}

/* ────────────────────────────── 导出 ────────────────────────────── */

export const api = {
  // 基础设施
  setBase,
  getBase,
  clearCache,
  bindGate,
  getGateState,
  // 业务命名空间
  gate,
  status,
  viewer,
  admin,
  user,
  meta,
  health,
};

export default api;
