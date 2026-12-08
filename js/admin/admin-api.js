// @module admin/admin-api
// @depends core/bus,core/config,core/http,core/log,core/storage,core/utils,gate/gate
//
// 后台 API 薄层：统一带 X-XINGHE-Key + Authorization: Bearer <adminToken>，统一把失败
// 收敛成 { ok:false, message }，UI 侧不需要 try/catch，也不会因为一个漏捕获的 rejection
// 把整块渲染打断。
//
// 四个关键取舍（为什么不用 core/api.js 的 admin.*）：
//  1) core/api.js 的 pickOpts() 只放行 cacheMs/force/timeout/raw/signal，没有任何办法
//     追加 Authorization 头；而 docs/API.md §4.1 签发的正是 Bearer 令牌。因此这里复用
//     core/http.js 的 request()（超时、JSON 解析、错误归一、日志脱敏都在里面），只自己
//     拼两个请求头 —— 不复制重试、限流、去重那套逻辑。
//  2) 闸机 key 只能向 gate.js 要：core/api.js 的 getGateState() 故意不暴露 key 值。
//     代价是要自己实现「key 失效 → 重新过闸 → 只重放一次」，判定口径与 api.js 保持
//     一致（同一组 KEY_ERROR_CODES + 只重放一次，避免把 /pow 的 30 次/分钟限流打爆）。
//  3) 令牌失效（UNAUTHORIZED）是全局状态而不是单个请求的失败：清令牌 + 广播
//     ADMIN_EVT.UNAUTHORIZED，由后台外壳统一弹登录层，各页面不必各写一份。
//  4) 令牌只进内存 + storage，绝不写日志；日志里最多出现前 6 位。
//
// demo 模式说明：docs/STATUS-MODEL.md §8 的「发布/删除走本地模拟」针对前台展示；
// 后台必须连真实 API 才有意义，因此这里不拦截请求，由后端决定成败。

import { bus } from '../core/bus.js';
import { config } from '../core/config.js';
import { HttpError, request } from '../core/http.js';
import { log } from '../core/log.js';
import * as storage from '../core/storage.js';
import { clamp, withTimeout } from '../core/utils.js';
import { gate } from '../gate/gate.js';

const adminLog = log.child('admin-api');

/* ────────────────────────────── 常量 ────────────────────────────── */

/** 令牌存放位置（storage.js 会加 xinghe: 前缀） */
const TOKEN_KEY = 'admin:session';

/** 登录要过双闸（PoW key + Turnstile），比普通请求慢，预算给足 */
const LOGIN_TIMEOUT = 20000;
const DEFAULT_TIMEOUT = 15000;
const LOG_TIMEOUT = 30000;
/** 等闸机就绪的上限：闸机内部每步都有自己的超时，这里只兜底「永远不 settle」的情况 */
const GATE_WAIT_TIMEOUT = 60000;

/** 审计条数上限，与 docs/API.md §4.8 的 limit 口径一致 */
const AUDIT_MAX_LIMIT = 1000;
const AUDIT_DEFAULT_LIMIT = 200;

/** key 失效类错误码：服务端要求重新过闸（与 core/api.js 保持同一组） */
const KEY_ERROR_CODES = new Set(['KEY_EXPIRED', 'KEY_MISSING', 'KEY_INVALID', 'FINGERPRINT_MISMATCH', 'FINGERPRINT_REQUIRED']);

/** 组件状态枚举，见 docs/STATUS-MODEL.md §1 */
const COMPONENT_STATUS = new Set([
  'operational',
  'degraded_performance',
  'partial_outage',
  'major_outage',
  'under_maintenance',
]);

/** 事件状态 / 影响级别，见 docs/API.md §2.3 */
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
const INCIDENT_IMPACT = new Set(['none', 'minor', 'major', 'critical', 'maintenance']);

/** 组件可改字段（docs/API.md §4.4）。不在表里的字段照样透传，只是不做本地校验 */
const COMPONENT_FIELDS = Object.freeze(['name', 'description', 'status', 'enabled', 'kind', 'target', 'group']);

/**
 * 后台侧事件名。
 * core/bus.js 的 EVT 里没有后台条目，且那是我不能改的文件，所以在模块内登记常量，
 * 供后台外壳（admin-app.js 等）import 后订阅，避免各处手写字符串导致拼写漂移。
 */
export const ADMIN_EVT = Object.freeze({
  LOGIN: 'admin:login',
  LOGOUT: 'admin:logout',
  UNAUTHORIZED: 'admin:unauthorized',
  MUTATED: 'admin:mutated',
});

/** 错误码 → 中文兜底文案（服务端给了中文 message 时优先用服务端的） */
const CODE_MESSAGE = Object.freeze({
  ABORTED: '请求已取消',
  NETWORK: '网络连接失败，请检查网络后重试',
  TIMEOUT: '请求超时，请稍后重试',
  GATE_NOT_READY: '安全校验尚未完成，请稍候重试',
  GATE_DESTROYED: '安全校验已关闭，请刷新页面',
  GATE_NOT_STARTED: '安全校验尚未启动，请刷新页面',
  FINGERPRINT_FAILED: '无法生成浏览器指纹，请更换浏览器后重试',
  POW_FAILED: '安全校验计算失败，请重试',
  TURNSTILE_FAILED: '人机验证未通过，请重试',
  TURNSTILE_UNAVAILABLE: '人机验证组件加载失败，请检查网络',
  TURNSTILE_CANCELLED: '已取消人机验证',
  TURNSTILE_EXPIRED: '人机验证已过期，请重试',
  RATE_LIMITED: '操作过于频繁，请稍后再试',
  UNAUTHORIZED: '登录状态已失效，请重新登录',
  AUTH_REQUIRED: '请先登录后台',
  FORBIDDEN: '当前账号没有该操作权限',
  NOT_FOUND: '目标不存在或已被删除',
  BAD_REQUEST: '提交的内容不合法，请检查后重试',
  INTERNAL: '服务器内部错误，请稍后重试',
  KEY_EXPIRED: '安全校验已过期，请重试',
  KEY_MISSING: '安全校验缺失，请刷新页面',
  KEY_INVALID: '安全校验无效，请刷新页面',
});

/** 值得让用户直接点「重试」的错误码 */
const RETRYABLE_CODES = new Set([
  'NETWORK', 'TIMEOUT', 'INTERNAL', 'RATE_LIMITED', 'POW_FAILED',
  'TURNSTILE_FAILED', 'TURNSTILE_UNAVAILABLE', 'GATE_NOT_READY', 'KEY_EXPIRED',
]);

/* ────────────────────────────── 会话状态 ────────────────────────────── */

/**
 * @typedef {Object} AdminSession
 * @property {string} token       Bearer 令牌
 * @property {number} expiresAt   到期时间戳（0 = 未知）
 * @property {Object|null} user   登录用户快照
 * @property {boolean} remember   是否写进了 localStorage
 */

/** @type {AdminSession|null} */
let session = null;
/** 是否已经从 storage 尝试过恢复（避免每次请求都读盘） */
let restored = false;
/** @type {Set<Function>} UNAUTHORIZED 订阅者 */
const unauthorizedHandlers = new Set();
/** 令牌失效只广播一次，避免并发 5 个请求弹 5 个登录框 */
let unauthorizedEmitted = false;
/** @type {{getToken?:() => (string|null|undefined)}|null} 外部令牌来源（见 bindSession） */
let sessionProvider = null;

function isSessionValid(s) {
  if (!s || typeof s.token !== 'string' || s.token === '') return false;
  if (s.expiresAt > 0 && s.expiresAt <= Date.now()) return false;
  return true;
}

/** 从 storage 恢复会话；损坏数据直接丢弃，不让一个脏字段把整个后台卡死 */
function readStoredSession() {
  let raw = null;
  try {
    raw = storage.get(TOKEN_KEY);
    if (!raw) raw = storage.session.get(TOKEN_KEY);
  } catch (e) {
    adminLog.warn('读取后台令牌失败', e);
    return null;
  }
  if (!raw || typeof raw !== 'object' || typeof raw.token !== 'string' || raw.token === '') return null;
  const restoredSession = {
    token: raw.token,
    expiresAt: Number(raw.expiresAt) || 0,
    user: raw.user && typeof raw.user === 'object' ? raw.user : null,
    remember: Boolean(raw.remember),
  };
  if (!isSessionValid(restoredSession)) {
    // 过期条目 storage 自己也会清，这里再兜一次（sessionStorage 那条没有 TTL）
    clearStoredSession();
    return null;
  }
  return restoredSession;
}

function clearStoredSession() {
  try {
    storage.remove(TOKEN_KEY);
    storage.session.remove(TOKEN_KEY);
  } catch (e) {
    adminLog.warn('清理后台令牌失败', e);
  }
}

function getSession() {
  // 令牌一旦交给外部 provider，它就是唯一真相；本地镜像不再参与判断
  if (sessionProvider) {
    if (session && !isSessionValid(session)) session = null;
    return session;
  }
  if (!restored) {
    restored = true;
    session = readStoredSession();
  }
  if (session && !isSessionValid(session)) {
    adminLog.info('后台令牌已过期，已清理');
    session = null;
    clearStoredSession();
  }
  return session;
}

/**
 * 写入会话。
 * @param {AdminSession} next
 */
function setSession(next) {
  session = next;
  restored = true;
  unauthorizedEmitted = false;
  clearStoredSession();
  const payload = {
    token: next.token,
    expiresAt: next.expiresAt,
    user: next.user,
    remember: next.remember,
  };
  try {
    if (next.remember) {
      // 带 TTL 落盘：storage.get 会顺手丢掉过期条目，不必自己清理
      const ttl = next.expiresAt > 0 ? Math.max(0, next.expiresAt - Date.now()) : 0;
      storage.set(TOKEN_KEY, payload, ttl);
    } else {
      storage.session.set(TOKEN_KEY, payload);
    }
  } catch (e) {
    // 隐私模式 / 配额满：只留在内存里，本次会话仍可用
    adminLog.warn('后台令牌无法持久化，仅本次标签页有效', e);
  }
}

/**
 * 清空会话。
 * @param {string} [reason] 仅用于日志
 */
function clearSession(reason = 'manual') {
  if (session) adminLog.info(`后台会话已清除（${reason}）`);
  session = null;
  restored = true;
  clearStoredSession();
}

/** 当前令牌；没有或已过期返回空串 */
function currentToken() {
  if (sessionProvider && typeof sessionProvider.getToken === 'function') {
    try {
      const raw = sessionProvider.getToken();
      return typeof raw === 'string' ? raw : '';
    } catch (e) {
      adminLog.error('sessionProvider.getToken 抛错', e);
      return '';
    }
  }
  const s = getSession();
  return s && isSessionValid(s) ? s.token : '';
}

/** 请求前断言：没有令牌就直接失败，不发出注定 401 的网络请求 */
function requireToken() {
  const token = currentToken();
  if (!token) throw new HttpError(CODE_MESSAGE.AUTH_REQUIRED, { code: 'UNAUTHORIZED', status: 401 });
  return token;
}

/* ────────────────────────────── 闸机 ────────────────────────────── */

/** 读取浏览器指纹（登录接口要求，docs/API.md §4.1） */
function currentFingerprint() {
  try {
    if (gate && typeof gate.getFingerprint === 'function') {
      const fp = gate.getFingerprint();
      if (typeof fp === 'string' && fp) return fp;
    }
  } catch (e) {
    adminLog.warn('读取浏览器指纹失败', e);
  }
  const fallback = typeof window !== 'undefined' ? window.XINGHE && window.XINGHE.gate : null;
  if (fallback && typeof fallback.getFingerprint === 'function') {
    try {
      const fp = fallback.getFingerprint();
      if (typeof fp === 'string' && fp) return fp;
    } catch { /* 忽略：下面统一抛错 */ }
  }
  return '';
}

/**
 * 取一个可用的闸机 key。
 * 未就绪时等闸机跑完（boot 是幂等的，多个请求会共享同一条流水线），
 * 而不是立刻失败 —— 后台首屏通常和闸机同时启动。
 */
async function ensureGateKey() {
  if (!gate || typeof gate.getKey !== 'function') {
    throw new HttpError(CODE_MESSAGE.GATE_NOT_READY, { code: 'GATE_NOT_READY', status: 0 });
  }
  const existing = gate.getKey();
  if (existing) return existing;

  try {
    await withTimeout(Promise.resolve(gate.boot()), GATE_WAIT_TIMEOUT, '安全校验');
  } catch (err) {
    throw toHttpError(err);
  }
  const key = gate.getKey();
  if (!key) throw new HttpError(CODE_MESSAGE.GATE_NOT_READY, { code: 'GATE_NOT_READY', status: 0 });
  return key;
}

/** key 失效后重新过闸（可能弹一次 Turnstile），然后由调用方重放一次 */
async function refreshGateKey(cause) {
  adminLog.info(`闸机 key 失效（${cause && cause.code}），重新过闸后重放一次`);
  if (!gate || typeof gate.refresh !== 'function') {
    throw new HttpError(CODE_MESSAGE.GATE_NOT_READY, { code: 'GATE_NOT_READY', status: 0 });
  }
  try {
    await withTimeout(Promise.resolve(gate.refresh()), GATE_WAIT_TIMEOUT, '安全校验');
  } catch (err) {
    throw toHttpError(err);
  }
  const key = gate.getKey();
  if (!key) throw new HttpError(CODE_MESSAGE.GATE_NOT_READY, { code: 'GATE_NOT_READY', status: 0 });
  return key;
}

/* ────────────────────────────── 错误归一 ────────────────────────────── */

/** 任意异常 → HttpError（保留 code/status/data，供上层分支） */
function toHttpError(err, url = '') {
  if (err instanceof HttpError) return err;
  const code = (err && err.code) || 'INTERNAL';
  return new HttpError(
    (err && err.message) || '请求失败',
    { code, status: Number(err && err.status) || 0, data: (err && err.data) || null, url },
  );
}

function isKeyError(e) {
  return e instanceof HttpError && KEY_ERROR_CODES.has(e.code);
}

/** 401 / UNAUTHORIZED：令牌本身不行了，需要重新登录 */
function isAuthError(e) {
  if (!(e instanceof HttpError)) return false;
  if (e.code === 'UNAUTHORIZED') return true;
  return e.status === 401 && !KEY_ERROR_CODES.has(e.code);
}

/**
 * 人话文案：服务端给的中文 message 更具体，优先用；英文/HTTP 兜底文案才换成本地映射。
 * @returns {string}
 */
function describeError(e) {
  const raw = typeof e.message === 'string' ? e.message.trim() : '';
  const isFallback = raw === '' || /^HTTP \d{3}$/.test(raw) || raw === 'Failed to fetch' || raw === 'Load failed';
  if (!isFallback && e.code !== 'NETWORK' && e.code !== 'TIMEOUT') return raw;
  return CODE_MESSAGE[e.code] || raw || '操作失败';
}

/** 统一失败结果；字段固定，UI 可以直接渲染 */
function failResult(e) {
  const retryAfterSec = Number(
    (e.data && (e.data.retryAfter || (e.data.error && e.data.error.retryAfter))) || 0,
  );
  return {
    ok: false,
    message: describeError(e),
    code: String(e.code || 'INTERNAL'),
    status: Number(e.status) || 0,
    retryable: RETRYABLE_CODES.has(e.code),
    ...(retryAfterSec > 0 ? { retryAfterSec } : {}),
    data: e.data === undefined ? null : e.data,
  };
}

/** 把「会抛异常的实现」包成「永远 resolve 的 { ok, ... }」 */
function toResult(fn) {
  return async function wrapped(...args) {
    try {
      const data = await fn(...args);
      return { ok: true, data };
    } catch (err) {
      const e = toHttpError(err);
      if (e.code !== 'ABORTED') adminLog.warn(`${fn.name || '请求'} 失败: ${e.code} ${e.message}`);
      return failResult(e);
    }
  };
}

/** 令牌失效：清会话 + 只广播一次 */
function handleUnauthorized(e) {
  const had = Boolean(getSession());
  clearSession('unauthorized');
  if (!had || unauthorizedEmitted) return;
  unauthorizedEmitted = true;
  const payload = { code: e.code, message: describeError(e), at: Date.now() };
  for (const fn of Array.from(unauthorizedHandlers)) {
    try { fn(payload); } catch (err) { adminLog.error('UNAUTHORIZED 订阅者抛错', err); }
  }
  bus.emit(ADMIN_EVT.UNAUTHORIZED, payload);
}

/* ────────────────────────────── 请求管线 ────────────────────────────── */

function buildUrl(path, query) {
  const p = path.startsWith('/') ? path : `/${path}`;
  const qs = toQueryString(query);
  return `${config.apiBase}${config.apiPrefix}${p}${qs}`;
}

/** 只保留有值的查询参数；空数组/空串不发送，避免服务端把它们当成过滤条件 */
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

/**
 * 拆统一响应包 { ok, data, ts } → data。
 * 服务端 200 带 ok:false 也按失败处理（与 core/api.js 同口径）。
 */
function unwrap(payload) {
  if (typeof payload === 'string') return payload; // /admin/logs/download 返回纯文本
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    if (payload.ok === false) {
      const e = payload.error || {};
      throw new HttpError(e.message || '操作失败', {
        code: e.code || 'INTERNAL',
        status: 200,
        data: payload,
      });
    }
    if ('data' in payload && (payload.ok === true || payload.ok === undefined)) return payload.data;
  }
  return payload;
}

/**
 * 唯一的请求出口。
 * @param {{
 *   method?: 'GET'|'POST'|'PUT'|'DELETE',
 *   path: string,
 *   query?: Object,
 *   body?: any,
 *   label?: string,
 *   timeout?: number,
 *   signal?: AbortSignal,
 *   withToken?: boolean,   // 默认 true；登录接口不需要 Bearer
 * }} spec
 */
async function call(spec) {
  const {
    method = 'GET',
    path,
    query,
    body,
    label,
    timeout = DEFAULT_TIMEOUT,
    signal,
    withToken = true,
  } = spec;

  const token = withToken ? requireToken() : '';
  const url = buildUrl(path, query);
  let gateKey = await ensureGateKey();
  let replayed = false;

  for (;;) {
    const headers = { 'X-XINGHE-Key': gateKey };
    const fp = currentFingerprint();
    if (!fp) throw new HttpError(CODE_MESSAGE.FINGERPRINT_FAILED, { code: 'FINGERPRINT_FAILED', status: 0 });
    headers['X-XINGHE-Fp'] = fp;
    if (token) headers.Authorization = `Bearer ${token}`;

    try {
      const payload = await request(url, {
        method,
        body,
        headers,
        timeout,
        label: label || `${method} ${path}`,
        ...(signal ? { signal } : {}),
      });
      return unwrap(payload);
    } catch (err) {
      const e = toHttpError(err, url);

      if (signal && signal.aborted) {
        throw new HttpError(CODE_MESSAGE.ABORTED, { code: 'ABORTED', status: 0, url });
      }
      // 闸机 key 失效：换 key 重放一次。只一次 —— 再失败就是账号或服务端的问题，
      // 继续重试只会打爆 /pow 限流。
      if (!replayed && isKeyError(e)) {
        replayed = true;
        gateKey = await refreshGateKey(e);
        continue;
      }
      if (isAuthError(e)) handleUnauthorized(e);
      throw e;
    }
  }
}

/* ────────────────────────────── 参数校验 ────────────────────────────── */

function badRequest(message) {
  return new HttpError(message, { code: 'BAD_REQUEST', status: 0 });
}

function assertObject(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw badRequest(`${name} 需要一个对象`);
  }
  return value;
}

function assertId(value, name = 'id') {
  if (typeof value !== 'string' || value.trim() === '') throw badRequest(`缺少参数 ${name}`);
  return value.trim();
}

function assertNonEmptyString(value, name) {
  if (typeof value !== 'string' || value.trim() === '') throw badRequest(`${name} 不能为空`);
  return value.trim();
}

function normalizeLimit(value, fallback, max) {
  const n = Number(value);
  if (!Number.isFinite(n) || n <= 0) return fallback;
  return clamp(Math.trunc(n), 1, max);
}

/** 列表响应既可能是裸数组，也可能包在 items/components/rows/list 里 */
function listOf(payload, keys) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  for (const key of keys) {
    if (Array.isArray(payload[key])) return payload[key];
  }
  if (Array.isArray(payload.data)) return payload.data;
  return [];
}

function totalOf(payload, fallback) {
  if (!payload || typeof payload !== 'object') return fallback;
  const n = Number(payload.total ?? payload.count ?? payload.totalCount);
  return Number.isFinite(n) && n >= 0 ? n : fallback;
}

/** 把列表统一成 { items, total, raw }，页面既能直接用数组，也能读原始字段 */
function listResult(payload, keys) {
  const items = listOf(payload, keys);
  return { items, total: totalOf(payload, items.length), raw: payload };
}

/* ────────────────────────────── 会话接口 ────────────────────────────── */

/**
 * 登录（docs/API.md §4.1：PoW key + Turnstile 双闸）。
 * 指纹由闸机提供，调用方不必自己采集。
 * @param {{username:string, password:string, turnstileToken?:string, remember?:boolean}} credentials
 */
async function login(credentials) {
  const { username, password, turnstileToken, remember = true } = assertObject(credentials, 'credentials');
  const user = assertNonEmptyString(username, '用户名');
  const pass = assertNonEmptyString(password, '密码');

  // 登录本身要带 key，先确保闸机就绪，顺带保证指纹已采集
  await ensureGateKey();
  const fp = currentFingerprint();
  if (!fp) throw new HttpError(CODE_MESSAGE.FINGERPRINT_FAILED, { code: 'FINGERPRINT_FAILED', status: 0 });

  const body = { username: user, password: pass, fp };
  if (typeof turnstileToken === 'string' && turnstileToken.trim() !== '') {
    body.turnstileToken = turnstileToken.trim();
  }

  const data = await call({
    method: 'POST',
    path: '/admin/login',
    body,
    label: '后台登录',
    timeout: LOGIN_TIMEOUT,
    withToken: false,
  });

  const token = data && (data.token || data.accessToken);
  if (typeof token !== 'string' || token === '') {
    throw new HttpError('登录响应缺少令牌', { code: 'INTERNAL', status: 0, data });
  }
  const expiresAt = Number(data.expiresAt) || 0;
  const account = data.user && typeof data.user === 'object' ? data.user : null;

  setSession({ token, expiresAt, user: account, remember: remember !== false });
  adminLog.info(`后台登录成功：${account && account.name ? account.name : user}（令牌 ${maskToken(token)}）`);

  // 不把令牌回传给 UI：它没有用处，只会被顺手写进 DOM 或日志
  return { user: account, expiresAt, expiresInMs: expiresAt > 0 ? Math.max(0, expiresAt - Date.now()) : 0 };
}

/** 登出：即使服务端失败也要清本地令牌，否则用户会卡在「看起来已登录」的状态 */
async function logout() {
  const hadToken = Boolean(currentToken());
  let remoteError = null;
  if (hadToken) {
    try {
      await call({ method: 'POST', path: '/admin/logout', label: '后台登出', timeout: 8000 });
    } catch (err) {
      remoteError = toHttpError(err);
      adminLog.warn(`服务端登出失败（本地令牌照常清除）：${remoteError.code}`);
    }
  }
  clearSession('logout');
  bus.emit(ADMIN_EVT.LOGOUT, { at: Date.now(), remoteError: remoteError ? remoteError.code : null });
  return { cleared: hadToken, remoteError: remoteError ? remoteError.code : null };
}

/** 当前管理员（GET /admin/me），用于刷新用户信息或校验令牌是否还有效 */
async function me() {
  const data = await call({ method: 'GET', path: '/admin/me', label: '当前管理员' });
  const account = data && typeof data === 'object' ? (data.user || data) : null;
  const s = getSession();
  if (s && account && typeof account === 'object') {
    setSession({ ...s, user: account });
  }
  return account || {};
}

/**
 * 页面启动时恢复会话：有令牌就验一次，失败自动清掉。
 * 返回结构与其他方法一致（失败时也带 code/status/retryable），调用方不必写分支。
 * @returns {Promise<{ok:boolean, data?:Object, message?:string}>}
 */
async function restore() {
  if (!currentToken()) {
    return failResult(new HttpError(CODE_MESSAGE.AUTH_REQUIRED, { code: 'UNAUTHORIZED', status: 401 }));
  }
  const result = await toResult(me)();
  if (!result.ok) clearSession('restore-failed');
  return result;
}

/* ────────────────────────────── 概览 ────────────────────────────── */

async function overview() {
  const data = await call({ method: 'GET', path: '/admin/overview', label: '控制台概览' });
  return data && typeof data === 'object' ? data : {};
}

/* ────────────────────────────── 组件 ────────────────────────────── */

async function components() {
  const payload = await call({ method: 'GET', path: '/admin/components', label: '组件配置' });
  return listResult(payload, ['components', 'items', 'rows', 'list']);
}

/**
 * 更新组件（docs/API.md §4.4）。
 * 本地先校验已知字段：让「状态拼错」这类错误在发请求之前就变成人话，
 * 而不是等服务端回一个 BAD_REQUEST。
 */
async function updateComponent(id, patch) {
  const componentId = assertId(id, 'id');
  const raw = assertObject(patch, 'patch');
  const data = {};
  for (const [key, value] of Object.entries(raw)) {
    if (value === undefined) continue;
    data[key] = value;
  }
  if (Object.keys(data).length === 0) throw badRequest('没有需要更新的字段');

  for (const field of COMPONENT_FIELDS) {
    if (!(field in data)) continue;
    if (field === 'status' && !COMPONENT_STATUS.has(data.status)) {
      throw badRequest(`未知组件状态 ${String(data.status)}`);
    }
    if (field === 'enabled' && typeof data.enabled !== 'boolean') {
      throw badRequest('enabled 必须是布尔值');
    }
    if (field === 'name' && (typeof data.name !== 'string' || data.name.trim() === '')) {
      throw badRequest('组件名称不能为空');
    }
  }

  const out = await call({
    method: 'PUT',
    path: `/admin/components/${encodeURIComponent(componentId)}`,
    body: data,
    label: '更新组件',
  });
  bus.emit(ADMIN_EVT.MUTATED, { path: 'components', id: componentId, at: Date.now() });
  return out && typeof out === 'object' ? out : { id: componentId };
}

/* ────────────────────────────── 事件（incident） ────────────────────────────── */

function validateIncident(payload) {
  if (payload.status !== undefined && !INCIDENT_STATUS.has(payload.status)) {
    throw badRequest(`未知事件状态 ${String(payload.status)}`);
  }
  if (payload.impact !== undefined && !INCIDENT_IMPACT.has(payload.impact)) {
    throw badRequest(`未知影响级别 ${String(payload.impact)}`);
  }
  if (payload.affectedComponents !== undefined) {
    if (!Array.isArray(payload.affectedComponents)) throw badRequest('affectedComponents 必须是数组');
    if (payload.affectedComponents.some((x) => typeof x !== 'string' || x.trim() === '')) {
      throw badRequest('affectedComponents 只能包含组件 id 字符串');
    }
  }
  if (payload.title !== undefined && (typeof payload.title !== 'string' || payload.title.trim() === '')) {
    throw badRequest('事件标题不能为空');
  }
  if (payload.body !== undefined && typeof payload.body !== 'string') {
    throw badRequest('body 必须是字符串');
  }
}

/**
 * 后台事件列表。
 * @param {{limit?:number, status?:'active'|'all'}} [params]
 */
async function incidents(params = {}) {
  const p = params && typeof params === 'object' ? params : {};
  if (p.status !== undefined && p.status !== null && p.status !== '' && p.status !== 'active' && p.status !== 'all') {
    throw badRequest("status 只能是 'active' 或 'all'");
  }
  const payload = await call({
    method: 'GET',
    path: '/admin/incidents',
    query: { limit: normalizeLimit(p.limit, undefined, 200), status: p.status || undefined },
    label: '后台事件列表',
  });
  return listResult(payload, ['incidents', 'items', 'rows', 'list']);
}

/**
 * 新建事件。契约要求 title/status/impact/affectedComponents，body 是「发布一条更新」。
 * @param {{title:string, status?:string, impact?:string, affectedComponents?:string[], body?:string}} data
 */
async function createIncident(data) {
  const payload = { ...assertObject(data, 'data') };
  if (payload.title === undefined) throw badRequest('事件标题不能为空');
  validateIncident(payload);
  const out = await call({ method: 'POST', path: '/admin/incidents', body: payload, label: '发布事件' });
  bus.emit(ADMIN_EVT.MUTATED, { path: 'incidents', at: Date.now() });
  return out && typeof out === 'object' ? out : {};
}

/** 更新事件：可只发一个 body（追加一条 updates[]），也可改状态/影响面 */
async function updateIncident(id, data) {
  const incidentId = assertId(id, 'id');
  const payload = { ...assertObject(data, 'data') };
  for (const key of Object.keys(payload)) {
    if (payload[key] === undefined) delete payload[key];
  }
  if (Object.keys(payload).length === 0) throw badRequest('没有需要更新的字段');
  validateIncident(payload);
  const out = await call({
    method: 'PUT',
    path: `/admin/incidents/${encodeURIComponent(incidentId)}`,
    body: payload,
    label: '更新事件',
  });
  bus.emit(ADMIN_EVT.MUTATED, { path: 'incidents', id: incidentId, at: Date.now() });
  return out && typeof out === 'object' ? out : { id: incidentId };
}

/**
 * 删除事件（清理误报 / 离线快照用）。
 * 与「标记已解决」不同：删除后事件不会出现在历史里，审计日志仍会留一条 incident.delete。
 */
async function deleteIncident(id) {
  const incidentId = assertId(id, 'id');
  const out = await call({
    method: 'DELETE',
    path: `/admin/incidents/${encodeURIComponent(incidentId)}`,
    label: '删除事件',
  });
  bus.emit(ADMIN_EVT.MUTATED, { path: 'incidents', id: incidentId, deleted: true, at: Date.now() });
  return out && typeof out === 'object' ? out : { id: incidentId, deleted: true };
}

/* ────────────────────────────── 公告 ────────────────────────────── */

async function announcements() {
  const payload = await call({ method: 'GET', path: '/admin/announcements', label: '公告列表' });
  return listResult(payload, ['announcements', 'items', 'rows', 'list']);
}

/**
 * 发布公告。
 * 服务端字段未在契约里写死，这里只做「非空对象 + 标题非空（若给了）」的最小校验，
 * 其余字段原样透传，避免猜错字段名。
 */
async function createAnnouncement(data) {
  const payload = { ...assertObject(data, 'data') };
  for (const key of Object.keys(payload)) {
    if (payload[key] === undefined) delete payload[key];
  }
  if (Object.keys(payload).length === 0) throw badRequest('公告内容不能为空');
  if ('title' in payload && (typeof payload.title !== 'string' || payload.title.trim() === '')) {
    throw badRequest('公告标题不能为空');
  }
  const out = await call({ method: 'POST', path: '/admin/announcements', body: payload, label: '发布公告' });
  bus.emit(ADMIN_EVT.MUTATED, { path: 'announcements', at: Date.now() });
  return out && typeof out === 'object' ? out : {};
}

async function deleteAnnouncement(id) {
  const announcementId = assertId(id, 'id');
  const out = await call({
    method: 'DELETE',
    path: `/admin/announcements/${encodeURIComponent(announcementId)}`,
    label: '删除公告',
  });
  bus.emit(ADMIN_EVT.MUTATED, { path: 'announcements', id: announcementId, at: Date.now() });
  return out === undefined || out === null ? { id: announcementId } : out;
}

/* ────────────────────────────── 用户 / 审计 / 日志 ────────────────────────────── */

/**
 * 用户中心账号列表（QQ/微信绑定，预留）。
 * @param {{limit?:number, offset?:number, q?:string}} [params]
 */
async function users(params = {}) {
  const p = params && typeof params === 'object' ? params : {};
  const offset = Number(p.offset);
  const payload = await call({
    method: 'GET',
    path: '/admin/users',
    query: {
      limit: normalizeLimit(p.limit, undefined, 500),
      offset: Number.isFinite(offset) && offset > 0 ? Math.trunc(offset) : undefined,
      q: typeof p.q === 'string' && p.q.trim() !== '' ? p.q.trim() : undefined,
    },
    label: '用户列表',
  });
  return listResult(payload, ['users', 'items', 'rows', 'list']);
}

/**
 * 操作审计（docs/API.md §4.8，默认最近 200 条）。
 * @param {{limit?:number}} [params]
 */
/**
 * 读取站点设置（GET /admin/settings）。
 * 返回体形如 { site, gate, monitor, oauth, gateEffective }，
 * 其中 gateEffective 是后端进程内「实际生效」的闸机时效。
 */
async function settings() {
  const payload = await call({ method: 'GET', path: '/admin/settings', label: '读取设置' });
  // call() 已把 { ok, data } 解包成 data
  return payload && typeof payload === 'object' ? payload : {};
}

/**
 * 保存站点设置（PUT /admin/settings）。
 * 服务端只接受白名单字段（未知字段会 400），因此这里原样透传嵌套对象，
 * 由后端逐项校验并回传 { settings, changed, savedAt, gateEffective }。
 */
async function updateSettings(patch) {
  const payload = { ...assertObject(patch, '设置内容') };
  if (Object.keys(payload).length === 0) throw badRequest('没有需要保存的设置项');
  const out = await call({
    method: 'PUT',
    path: '/admin/settings',
    body: payload,
    label: '保存设置',
  });
  bus.emit(ADMIN_EVT.MUTATED, { path: 'settings', at: Date.now() });
  return out && typeof out === 'object' ? out : {};
}

async function audit(params = {}) {
  const p = params && typeof params === 'object' ? params : {};
  const payload = await call({
    method: 'GET',
    path: '/admin/audit',
    query: { limit: normalizeLimit(p.limit, AUDIT_DEFAULT_LIMIT, AUDIT_MAX_LIMIT) },
    label: '操作审计',
  });
  return listResult(payload, ['audit', 'logs', 'items', 'rows', 'list']);
}

/**
 * 前端日志回传下载（服务端返回 txt）。
 * 默认返回字符串；传 { asBlob: true } 直接拿 Blob 交给 core/utils 的 downloadBlob。
 * @param {{asBlob?:boolean}} [options]
 */
async function logs(options = {}) {
  const text = await call({
    method: 'GET',
    path: '/admin/logs/download',
    label: '日志下载',
    timeout: LOG_TIMEOUT,
  });
  if (!options || options.asBlob !== true) return text;
  const body = typeof text === 'string' ? text : JSON.stringify(text, null, 2);
  return new Blob([body], { type: 'text/plain;charset=utf-8' });
}

/* ────────────────────────────── 工具 ────────────────────────────── */

/** 令牌脱敏：日志里只留前 6 位 */
function maskToken(token) {
  const s = String(token || '');
  return s.length <= 6 ? '***' : `${s.slice(0, 6)}…`;
}

/**
 * 订阅「令牌失效」。
 * @param {(payload:{code:string,message:string,at:number})=>void} handler
 * @returns {() => void} 取消订阅
 */
function onUnauthorized(handler) {
  if (typeof handler !== 'function') throw new TypeError('onUnauthorized(handler): 需要函数');
  unauthorizedHandlers.add(handler);
  return () => unauthorizedHandlers.delete(handler);
}

/**
 * 接管令牌读写。
 *
 * 为什么需要它：后台外壳与视图行各自维护会话（admin/auth.js），视图通过
 * mount(context) 注入的 adminApi 取数；两边各存一份 token 迟早会不同步。
 * 外壳调用本函数把 auth 的读写接过来之后，本模块的请求就用同一枚令牌，
 * 登出与「令牌失效」也会双向同步；不调用则维持内置实现（内存 + storage）。
 * 这是一条可选的桥，不是必须的依赖。
 *
 * @param {{
 *   getToken?: () => (string|undefined|null),
 *   onUnauthorized?: (payload:{code:string,message:string,at:number}) => void,
 *   onExpire?: () => void,
 * }} provider
 * @returns {() => void} 解绑（恢复内置实现，不影响已签发的权限）
 */
function bindSession(provider) {
  if (!provider || typeof provider !== 'object') {
    adminLog.warn('bindSession(provider) 需要对象，已忽略');
    return () => {};
  }
  if (provider.getToken !== undefined && typeof provider.getToken !== 'function') {
    throw new TypeError('bindSession: getToken 必须是函数');
  }

  const offs = [];
  if (typeof provider.onUnauthorized === 'function') offs.push(onUnauthorized(provider.onUnauthorized));
  if (typeof provider.onExpire === 'function') {
    offs.push(bus.on(ADMIN_EVT.UNAUTHORIZED, () => {
      try { provider.onExpire(); } catch (err) { adminLog.error('onExpire 回调抛错', err); }
    }));
  }

  sessionProvider = provider;
  adminLog.info('后台令牌已交给外部 provider 管理');

  return () => {
    for (const off of offs) {
      try { off(); } catch { /* 解绑失败不影响后续 */ }
    }
    if (sessionProvider === provider) sessionProvider = null;
  };
}

/* ────────────────────────────── 导出 ────────────────────────────── */

/**
 * 全部方法统一返回 { ok:true, data } 或 { ok:false, message, code, status, retryable }。
 * UI 只需 `const r = await adminApi.overview(); if (!r.ok) table.setError(r);`
 */
export const adminApi = {
  // —— 会话 ——
  login: toResult(login),
  logout: toResult(logout),
  me: toResult(me),
  restore,
  // —— 数据 ——
  overview: toResult(overview),
  components: toResult(components),
  updateComponent: toResult(updateComponent),
  incidents: toResult(incidents),
  createIncident: toResult(createIncident),
  updateIncident: toResult(updateIncident),
  deleteIncident: toResult(deleteIncident),
  announcements: toResult(announcements),
  createAnnouncement: toResult(createAnnouncement),
  deleteAnnouncement: toResult(deleteAnnouncement),
  users: toResult(users),
  settings: toResult(settings),
  updateSettings: toResult(updateSettings),
  // 别名：view-settings.js 的 resolveClient 按 getSettings/saveSettings 探测能力
  getSettings: toResult(settings),
  saveSettings: toResult(updateSettings),
  audit: toResult(audit),
  logs: toResult(logs),
  // —— 会话状态（同步读取，供渲染层判断）——
  hasToken: () => Boolean(currentToken()),
  isAuthenticated: () => isSessionValid(getSession()),
  getSession: () => {
    const s = getSession();
    return s ? { user: s.user, expiresAt: s.expiresAt, remember: s.remember } : null;
  },
  getUser: () => {
    const s = getSession();
    return s ? s.user : null;
  },
  clearSession,
  onUnauthorized,
  bindSession,
};

export default adminApi;
