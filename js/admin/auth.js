// @module admin/auth
// @depends core/api,core/bus,core/config,core/http,core/log,core/storage,core/store,core/utils,gate/gate,gate/fingerprint
//
// 后台会话（登录态）的唯一真相来源：登录、登出、token 读取、当前管理员缓存、401 自动登出。
//
// 为什么后台请求不直接走 core/api.js 的 admin 命名空间：
//   1. api.js 的 call() 会用 pickOpts() 把调用方选项过滤成 cacheMs/force/timeout/raw/signal，
//      headers 会被丢掉 —— 管理员 token 根本发不出去；
//   2. docs/API.md §4 只规定了 token 由 /admin/login 下发，没规定承载头。
//      这里统一用 `Authorization: Bearer <token>`，同时继续带 `X-XINGHE-Key`（闸机 key）。
//      两把钥匙职责不同：闸机 key 证明"这是一个过了 PoW 的浏览器"，token 证明"是哪个管理员"。
//   为了不让视图层被这个细节绑死，installApiBridge() 把 api.admin.* 接到同一条通道上
//   （见该函数注释），这样视图里写 api.admin.overview() 也会自动带上 token。
//
// 为什么 token 先写 sessionStorage：
//   sessionStorage 随标签页销毁，XSS 的窗口期最短；localStorage 只在 sessionStorage
//   不可用（部分隐私模式 / 被策略禁用）时兜底，并且写入与 token 同寿命的 TTL，
//   避免把一枚长期有效的高权限凭证留在磁盘上。

import { api } from '../core/api.js';
import { bus, EVT } from '../core/bus.js';
import { config } from '../core/config.js';
import { HttpError, request } from '../core/http.js';
import { log } from '../core/log.js';
import * as storage from '../core/storage.js';
import { store } from '../core/store.js';
import { withTimeout } from '../core/utils.js';
import { gate } from '../gate/gate.js';
// 指纹模块改为按需动态加载（见 loadFallbackFingerprint）：
// 浏览器扩展会按文件名拦截，静态 import 一旦失败会让整个登录页模块图断掉。

const authLog = log.child('admin/auth');

/* ============================================================================
 * 常量
 * ========================================================================== */

/** 当前标签页内的会话（首选） */
const SESSION_KEY = 'admin:session';
/** 跨标签页兜底（仅在 sessionStorage 不可用时写入） */
const PERSIST_KEY = 'admin:session.persist';

/** 401 之后要跳转的 hash。与 admin-app.js 的路由表保持一致，改一处必须改两处。 */
const LOGIN_HASH = '#/login';

/** /admin/me 的缓存时长：后台切页频繁，1 分钟内复用同一份用户信息足够 */
const ME_TTL_MS = 60_000;
const DEFAULT_TIMEOUT = 20_000;
/** 等待闸机就绪的总预算（含一次重试）：登录按钮的"卡住感"上限 */
const GATE_WAIT_MS = 20_000;

const KEY_HEADER = 'X-XINGHE-Key';
const FP_HEADER = 'X-XINGHE-Fp';
const AUTH_SCHEME = 'Bearer';

/** 这些 code 说明闸机 key 失效，重跑一次闸机后可以安全重放请求 */
const KEY_ERROR_CODES = new Set(['KEY_EXPIRED', 'KEY_MISSING', 'KEY_INVALID', 'FINGERPRINT_MISMATCH', 'FINGERPRINT_REQUIRED']);

/**
 * 登录接口的 401 是"用户名或密码错误"，不是"会话过期"。
 * 用 URL 判定而不是调用点判定：api.js 的 EVT.API_ERROR 是全局广播，会把这个 401 也发出来。
 */
const LOGIN_PATH_RE = /\/admin\/login\b/i;

/** 后台事件名。core/bus.js 的 EVT 里没有 admin 相关常量，统一在这里登记，避免拼写漂移。 */
export const ADMIN_EVENTS = Object.freeze({
  LOGIN: 'admin:login',
  LOGOUT: 'admin:logout',
  SESSION_EXPIRED: 'admin:session-expired',
  USER: 'admin:user',
});

/* ============================================================================
 * 状态
 * ========================================================================== */

/**
 * @typedef {Object} AdminSession
 * @property {string} token
 * @property {number} expiresAt 服务端时间轴（ms）；0 表示"服务端没给，按标签页生命周期算"
 * @property {Object|null} user
 * @property {'session'|'persist'} source 从哪里读出来的（排障用）
 */

/** @type {AdminSession|null} */
let current = readSession();

/** @type {{user: Object, at: number}|null} */
let meCache = null;
/** @type {Promise<Object>|null} 并发去重：多个视图同时要 me() 时只发一次请求 */
let meFlight = null;
let bridgeInstalled = false;
let safetyNetInstalled = false;
let lastUnauthorizedAt = 0;

/* ============================================================================
 * 存储层
 * ========================================================================== */

/** 只认"有字符串 token"的记录：旧版本/手改过的脏数据一律当没登录 */
function isSessionRecord(value) {
  return Boolean(value) && typeof value === 'object' && typeof value.token === 'string' && value.token.length > 0;
}

/** @returns {AdminSession|null} */
function readSession() {
  try {
    const inTab = storage.session.get(SESSION_KEY, null);
    if (isSessionRecord(inTab)) return normalizeRecord(inTab, 'session');
    const onDisk = storage.get(PERSIST_KEY, null);
    if (isSessionRecord(onDisk)) {
      // storage.get 自带 TTL 校验，但手改过的数据可能没写 e，这里再按 expiresAt 兜一层
      const rec = normalizeRecord(onDisk, 'persist');
      if (rec.expiresAt > 0 && rec.expiresAt <= Date.now()) return null;
      return rec;
    }
  } catch (err) {
    authLog.warn('读取本地会话失败，按未登录处理', err);
  }
  return null;
}

function normalizeRecord(raw, source) {
  const expiresAt = Number(raw.expiresAt);
  return {
    token: String(raw.token),
    expiresAt: Number.isFinite(expiresAt) && expiresAt > 0 ? expiresAt : 0,
    user: raw.user && typeof raw.user === 'object' ? raw.user : null,
    source,
  };
}

/** @param {AdminSession} record */
function persistSession(record) {
  const payload = { token: record.token, expiresAt: record.expiresAt, user: record.user || null };
  let storedInTab = false;
  try {
    storedInTab = storage.session.set(SESSION_KEY, payload) === true;
  } catch (err) {
    authLog.warn('写入 sessionStorage 失败，改用 localStorage 兜底', err);
  }
  if (storedInTab) {
    // 上一次可能走了 localStorage 兜底：清掉，否则两份 token 各自过期，排查时非常迷惑
    storage.remove(PERSIST_KEY);
    return 'session';
  }
  const ttl = payload.expiresAt > 0 ? Math.max(0, payload.expiresAt - Date.now()) : 0;
  storage.set(PERSIST_KEY, payload, ttl);
  return 'persist';
}

function clearStoredSession() {
  try {
    storage.session.remove(SESSION_KEY);
    storage.remove(PERSIST_KEY);
  } catch (err) {
    authLog.warn('清理本地会话失败', err);
  }
}

/* ============================================================================
 * 读接口
 * ========================================================================== */

/** 当前 token；已过期时返回 null（过期 token 发出去只会换回一个 401，徒增一次往返） */
export function getToken() {
  const rec = current;
  if (!rec || typeof rec.token !== 'string' || rec.token.length === 0) return null;
  if (rec.expiresAt > 0 && rec.expiresAt <= Date.now()) return null;
  return rec.token;
}

/** token 到期时间戳（ms）；0 表示未知 */
export function getExpiresAt() {
  return current ? current.expiresAt : 0;
}

/** 剩余毫秒；未知或已过期时 0 */
export function remainingMs() {
  if (!current || !current.expiresAt) return 0;
  return Math.max(0, current.expiresAt - Date.now());
}

export function isLoggedIn() {
  return getToken() !== null;
}

/** 已缓存的当前管理员（可能是登录响应里的快照，也可能是 me() 的结果） */
export function getUser() {
  return current ? current.user : null;
}

/** 会话快照（不含 token 本身之外的敏感信息；token 只给排障用，不要写进日志） */
export function getSession() {
  if (!current) return null;
  return Object.freeze({
    token: current.token,
    expiresAt: current.expiresAt,
    remainingMs: remainingMs(),
    user: current.user,
    source: current.source,
  });
}

/* ============================================================================
 * 闸机 / 指纹
 * ========================================================================== */

/**
 * 确保闸机就绪（拿到 X-XINGHE-Key）。
 * gate.ensureReady() 只在已经 ready 时才 resolve，所以这里必须先主动 boot/retry ——
 * 否则登录按钮会拿到 GATE_NOT_STARTED 这种对用户毫无意义的错误。
 *
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<typeof gate>}
 */
export async function ensureGateReady({ timeoutMs = GATE_WAIT_MS } = {}) {
  if (gate.isReady()) return gate;

  let lastError = null;
  for (let attempt = 1; attempt <= 2; attempt += 1) {
    const state = typeof gate.getState === 'function' ? gate.getState() : 'idle';
    // error 态下 boot() 会复用一个已结束的流水线，必须显式 retry() 才会真的重跑
    const task = state === 'error' ? gate.retry() : gate.boot();
    try {
      await withTimeout(Promise.resolve(task), timeoutMs, '安全校验');
    } catch (err) {
      lastError = err;
    }
    if (gate.isReady()) return gate;
    if (attempt === 1) {
      authLog.warn(`安全通道未就绪，重试一次（${(lastError && lastError.code) || 'unknown'}）`);
    }
  }

  throw new HttpError(
    (lastError && lastError.message) || '安全通道建立失败，请稍后重试',
    {
      code: (lastError && lastError.code) || 'GATE_FAILED',
      status: 0,
      data: (lastError && lastError.data) || null,
    },
  );
}

/**
 * 取浏览器指纹。
 * 必须优先用闸机算出来的那一份：服务端把 key 与指纹绑定，这里换一份就会 FINGERPRINT_MISMATCH。
 * @returns {Promise<string>} 64 位小写 hex
 */
export async function getFingerprint() {
  await ensureGateReady();
  const fromGate = typeof gate.getFingerprint === 'function' ? gate.getFingerprint() : null;
  if (typeof fromGate === 'string' && fromGate.length >= 16) return fromGate;

  // 兜底：闸机没把指纹留在实例上（例如将来重构），自己算一份。
  // 动态加载：浏览器扩展会拦截形似追踪脚本的模块（ERR_BLOCKED_BY_CLIENT），
  // 静态 import 会让整个 auth.js 加载失败 → 登录页直接不可用。
  const hash = await loadFallbackFingerprint();
  if (typeof hash !== 'string' || hash.length < 16) {
    throw new HttpError('无法获取浏览器指纹，请刷新页面重试', { code: 'FINGERPRINT_FAILED', status: 0 });
  }
  return hash;
}

/**
 * 兜底指纹（闸机实例上取不到时用）。
 * 先试 signal.js（原 fingerprint.js，改名规避扩展拦截），失败则用弱信号 + 本地客户端 ID 派生。
 * @returns {Promise<string>} 64 位小写 hex
 */
async function loadFallbackFingerprint() {
  try {
    const mod = await import('../gate/signal.js');
    const collect = mod.collectFingerprint || mod.collect || mod.default;
    if (typeof collect === 'function') {
      const raw = await collect();
      const hash = typeof raw === 'string' ? raw : raw && raw.hash;
      if (typeof hash === 'string' && hash.length >= 16) return hash;
    }
  } catch (err) {
    authLog.warn('指纹模块不可用（可能被浏览器扩展拦截），改用降级指纹', err);
  }
  // 降级：与 gate.js 的 fallbackFingerprint 同口径（弱信号 + 本地 ID），保证两处一致
  try {
    const parts = [
      navigator.userAgent, navigator.language, navigator.hardwareConcurrency,
      `${screen.width}x${screen.height}x${screen.colorDepth}`, window.devicePixelRatio,
      Intl.DateTimeFormat().resolvedOptions().timeZone,
    ];
    let clientId = '';
    try { clientId = String(window.localStorage.getItem('xinghe:gateClientId') || ''); } catch { /* 隐私模式 */ }
    const { sha256Hex } = await import('../core/utils.js');
    const hex = await sha256Hex(parts.concat(clientId).join('|'));
    if (typeof hex === 'string' && hex.length >= 32) return hex.toLowerCase();
  } catch { /* 落到随机兜底 */ }
  return `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`.padEnd(64, '0').slice(0, 64);
}

/* ============================================================================
 * 登录 / 登出
 * ========================================================================== */

/** 登录响应里用户对象可能是 {user:{...}} 或直接摊平的 {...}，两种都要能吃 */
function normalizeUser(raw) {
  const src = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : null;
  if (!src) return null;
  const name = src.name || src.username || src.nickname || src.displayName || '';
  return {
    ...src,
    id: src.id == null ? '' : String(src.id),
    name: String(name || '管理员'),
    role: src.role == null ? '' : String(src.role),
  };
}

/**
 * 凭证字段不能混进 user 对象：user 会被写进 store、被视图渲染、也可能被日志打印。
 * 只剔除已知的敏感键，其余字段原样保留（后端可能加新字段，视图要用）。
 */
function stripSecrets(value) {
  if (!value || typeof value !== 'object') return value;
  const { token, accessToken, refreshToken, password, secret, ...rest } = value;
  return rest;
}

/** 登录/me 的响应 → 用户对象（优先取 data.user） */
function pickUser(data) {
  if (!data || typeof data !== 'object') return null;
  const source = data.user && typeof data.user === 'object' ? data.user : data;
  return normalizeUser(stripSecrets(source));
}

function setUser(user) {
  if (!current) return null;
  current = { ...current, user: user || null };
  // 用户信息随会话一起持久化：刷新页面时先用缓存渲染，避免顶栏头像区闪一下空白
  persistSession(current);
  store.set('adminUser', current.user);
  bus.emit(ADMIN_EVENTS.USER, { user: current.user, at: Date.now() });
  return current.user;
}

/**
 * 登录。
 * @param {{username: string, password: string, turnstileToken?: string|null, fp?: string}} payload
 *        fp 省略时自动取闸机指纹（会先确保闸机就绪）
 * @returns {Promise<{token: string, expiresAt: number, user: Object|null}>}
 */
export async function login(payload = {}) {
  const username = String(payload.username == null ? '' : payload.username).trim();
  const password = String(payload.password == null ? '' : payload.password);
  const turnstileToken = typeof payload.turnstileToken === 'string' && payload.turnstileToken.trim() !== ''
    ? payload.turnstileToken.trim()
    : undefined;

  // 本地先拦一次明显不合法的请求：/admin/login 是 5 次/5 分钟限流，不该被空表单白白消耗
  if (!username) throw new HttpError('请输入用户名', { code: 'BAD_REQUEST', status: 0 });
  if (!password) throw new HttpError('请输入密码', { code: 'BAD_REQUEST', status: 0 });

  await ensureGateReady();
  const fp = payload.fp ? String(payload.fp) : await getFingerprint();

  let data;
  try {
    data = await api.admin.login({ username, password, turnstileToken, fp });
  } catch (err) {
    throw normalizeError(err, '登录失败');
  }

  const token = data && (data.token || data.accessToken);
  if (typeof token !== 'string' || token.length === 0) {
    throw new HttpError('登录响应缺少 token，请联系后端确认契约', {
      code: 'INTERNAL',
      status: 0,
      data,
    });
  }

  // expiresAt 缺失时兼容 expiresIn（秒）；两者都没有就按"标签页生命周期"处理
  let expiresAt = Number(data.expiresAt) || 0;
  if (!expiresAt && Number(data.expiresIn) > 0) expiresAt = Date.now() + Number(data.expiresIn) * 1000;

  const user = pickUser(data);
  current = { token, expiresAt, user, source: 'session' };
  const source = persistSession(current);
  current.source = source;
  meCache = user ? { user, at: Date.now() } : null;

  store.set('adminUser', user);
  authLog.info(`管理员登录成功（${user ? user.name : 'unknown'}，剩余 ${Math.round(remainingMs() / 1000)}s）`);
  bus.emit(ADMIN_EVENTS.LOGIN, { user, expiresAt, at: Date.now() });

  return { token, expiresAt, user };
}

/**
 * 登出。远端失败也一定会清掉本地会话 —— 用户点了"退出"就必须退出。
 * @param {{remote?: boolean, reason?: string}} [options]
 */
export async function logout({ remote = true, reason = 'manual' } = {}) {
  const hadSession = isLoggedIn();
  if (remote && hadSession) {
    try {
      // skipGateWait：登出必须立刻生效，不能因为闸机故障干等 20s
      await call('/admin/logout', { method: 'POST', timeout: 8000, skipGateWait: true, retries: 0 });
    } catch (err) {
      // 服务端可能已经把会话作废了（例如超时后被清理），这里的失败不影响本地登出
      authLog.warn(`远端登出失败，继续清理本地会话：${(err && err.code) || ''} ${(err && err.message) || ''}`);
    }
  }
  clearSession(reason);
}

/** 清空内存 + 本地存储 + store，并在确实有会话时广播 LOGOUT */
function clearSession(reason) {
  const had = Boolean(current && current.token);
  current = null;
  meCache = null;
  meFlight = null;
  clearStoredSession();
  store.set('adminUser', null);
  if (had) {
    authLog.info(`会话已清除（${reason}）`);
    bus.emit(ADMIN_EVENTS.LOGOUT, { reason, at: Date.now() });
  }
}

/**
 * 从本地存储"重新加载"会话。
 *
 * 为什么需要它：admin-api.js 的 restore() 会用自己的存储键与内存镜像判定登录态，
 * 两者曾经不同步过一次就会长期打架（一边说没登录、一边照样发请求）。
 * 启动时让 auth 以磁盘为准重读一次，谁都没改存储时结果和内存态完全相同，是幂等的。
 * @returns {{token:string, expiresAt:number, user:Object|null}|null}
 */
export function refreshSession() {
  const next = readSession();
  const prevToken = current ? current.token : null;
  current = next;
  if (!next || next.token !== prevToken) {
    meCache = null;
    meFlight = null;
  }
  return getSession();
}

/**
 * 当前管理员（带缓存 + 并发去重）。
 * @param {{force?: boolean, maxAgeMs?: number}} [options]
 * @returns {Promise<Object>}
 */
export async function me({ force = false, maxAgeMs = ME_TTL_MS } = {}) {
  if (!getToken()) {
    throw new HttpError('尚未登录', { code: 'UNAUTHORIZED', status: 401 });
  }
  if (!force && meCache && Date.now() - meCache.at < maxAgeMs) return meCache.user;
  if (meFlight) return meFlight;

  const task = (async () => {
    const data = await call('/admin/me');
    const user = pickUser(data);
    if (!user) throw new HttpError('/admin/me 未返回用户信息', { code: 'INTERNAL', status: 0, data });
    meCache = { user, at: Date.now() };
    setUser(user);
    return user;
  })().finally(() => {
    if (meFlight === task) meFlight = null;
  });

  meFlight = task;
  return task;
}

/** 丢掉 me() 的缓存（权限变更、手动刷新时用） */
export function invalidateMe() {
  meCache = null;
}

/* ============================================================================
 * 带 token 的请求通道
 * ========================================================================== */

function toQueryString(query) {
  if (!query || typeof query !== 'object') return '';
  const parts = [];
  for (const [key, value] of Object.entries(query)) {
    if (value === undefined || value === null || value === '') continue;
    parts.push(`${encodeURIComponent(key)}=${encodeURIComponent(String(value))}`);
  }
  return parts.length ? `?${parts.join('&')}` : '';
}

function adminHeaders() {
  const headers = { Accept: 'application/json' };
  // 闸机 key 与管理员 token 是两把独立的钥匙，缺一不可
  const key = typeof gate.getKey === 'function' ? gate.getKey() : null;
  if (key) headers[KEY_HEADER] = key;
  // key 与领取它的设备绑定：必须同时带上同一份浏览器指纹，否则服务端按 FINGERPRINT_REQUIRED 拒绝
  if (key) {
    const fp = typeof gate.getFingerprint === 'function' ? gate.getFingerprint() : '';
    if (fp) headers[FP_HEADER] = String(fp);
  }
  const token = getToken();
  if (token) headers.Authorization = `${AUTH_SCHEME} ${token}`;
  return headers;
}

function normalizeError(err, fallbackMessage) {
  if (err instanceof HttpError) return err;
  return new HttpError((err && err.message) || fallbackMessage, {
    code: (err && err.code) || 'INTERNAL',
    status: Number(err && err.status) || 0,
    data: (err && err.data) || null,
  });
}

function isKeyError(err) {
  return Boolean(err) && KEY_ERROR_CODES.has(err.code);
}

function isUnauthorized(err) {
  return Boolean(err) && (err.code === 'UNAUTHORIZED' || err.status === 401);
}

/** 只读一次 body：先看 content-type 再决定用 json 还是 text */
async function parseBody(response, as) {
  if (as === 'blob') {
    try { return await response.blob(); } catch { return null; }
  }
  if (as === 'text') {
    try { return await response.text(); } catch { return null; }
  }
  const contentType = response.headers.get('content-type') || '';
  if (contentType.includes('json')) {
    try { return await response.json(); } catch { return null; }
  }
  try { return await response.text(); } catch { return null; }
}

function errorFromResponse(response, payload, path) {
  const box = payload && typeof payload === 'object' && payload.error && typeof payload.error === 'object'
    ? payload.error
    : null;
  const fallbackCode = response.status === 401
    ? 'UNAUTHORIZED'
    : response.status === 403
      ? 'FORBIDDEN'
      : response.status === 429
        ? 'RATE_LIMITED'
        : `HTTP_${response.status}`;
  return new HttpError((box && box.message) || `HTTP ${response.status}`, {
    code: (box && box.code) || fallbackCode,
    status: response.status,
    data: payload,
    url: path,
  });
}

/**
 * 发一次后台请求并拆包（失败不重试）。
 * @param {string} path 形如 '/admin/me'
 * @param {{method?: string, query?: Object, body?: any, timeout?: number, as?: 'json'|'text'|'blob', skipGateWait?: boolean}} [options]
 */
async function callOnce(path, { method = 'GET', query, body, timeout, as = 'json', skipGateWait = false } = {}) {
  // 登出这类"必须立刻生效"的请求不等闸机：闸机故障时干等 20s 才退出的体验不可接受
  if (!skipGateWait) await ensureGateReady();

  let response;
  try {
    response = await request(`${apiUrlOf(path)}${toQueryString(query)}`, {
      method,
      body,
      raw: true, // raw 模式不会因为 4xx/5xx 抛错，状态码与错误码由本模块自己判定
      timeout: Number(timeout) > 0 ? Number(timeout) : DEFAULT_TIMEOUT,
      headers: adminHeaders(),
    });
  } catch (err) {
    throw normalizeError(err, '网络请求失败');
  }

  const payload = await parseBody(response, as);

  if (!response.ok) {
    const error = errorFromResponse(response, payload, path);
    if (isUnauthorized(error)) handleUnauthorized(path);
    throw error;
  }

  // HTTP 200 但包体 ok:false：服务端也允许这么表达失败（docs/API.md §5）
  if (payload && typeof payload === 'object' && payload.ok === false) {
    const error = errorFromResponse(response, payload, path);
    if (isUnauthorized(error)) handleUnauthorized(path);
    throw error;
  }

  if (as !== 'json') return payload;
  if (payload && typeof payload === 'object' && 'data' in payload) return payload.data;
  return payload;
}

/**
 * 带 token 的后台请求（key 失效自动重跑闸机并重放一次）。
 * 视图层可以直接用它，也可以继续用 api.admin.*（installApiBridge 之后同样带 token）。
 *
 * @param {string} path
 * @param {{method?: string, query?: Object, body?: any, timeout?: number, as?: 'json'|'text'|'blob', retries?: number}} [options]
 * @returns {Promise<any>} 已拆掉 {ok,data,ts} 外壳的业务数据
 */
export async function call(path, options = {}) {
  const { retries = 1, ...rest } = options;
  try {
    return await callOnce(path, rest);
  } catch (err) {
    if (retries > 0 && isKeyError(err)) {
      authLog.info(`闸机 key 失效（${err.code}），重新过闸后重放 ${path}`);
      try {
        await gate.onKeyExpired(err);
      } catch (renewError) {
        // 续期失败就让第二次请求去暴露真实原因（通常是网络或限流）
        authLog.warn(`闸机续期失败：${(renewError && renewError.code) || ''}`);
      }
      return callOnce(path, rest);
    }
    throw normalizeError(err, `请求 ${path} 失败`);
  }
}

/**
 * 拼绝对地址。
 * 优先问 core/api.js 当前基址（本地开发可能调过 setBase），拿不到再退回 config。
 */
function apiUrlOf(path) {
  const p = path.startsWith('/') ? path : `/${path}`;
  let base = '';
  try {
    if (api && typeof api.getBase === 'function') {
      const info = api.getBase();
      if (info && typeof info.url === 'string') base = info.url;
    }
  } catch (err) {
    authLog.debug('读取 api 基址失败，回落 config', err);
  }
  if (!base) base = `${config.apiBase}${config.apiPrefix}`;
  return `${base}${p}`;
}

/* ============================================================================
 * 401 处理
 * ========================================================================== */

function isLoginRequest(url) {
  return LOGIN_PATH_RE.test(String(url || ''));
}

function redirectToLogin() {
  if (typeof window === 'undefined') return;
  const hash = String(window.location.hash || '');
  if (hash === LOGIN_HASH || hash.startsWith(`${LOGIN_HASH}?`)) return;
  try {
    window.location.hash = LOGIN_HASH;
  } catch (err) {
    // 极少数环境（沙箱 iframe、file://）赋值 hash 会抛，退化成整页跳转
    authLog.warn('跳转登录页失败，尝试整页跳转', err);
    try { window.location.href = `${window.location.pathname}${LOGIN_HASH}`; } catch { /* 无计可施 */ }
  }
}

/**
 * 会话失效的统一出口：清会话 → 广播 → 跳登录。
 * 多个并发请求同时 401 时只处理一次，否则会连弹好几条提示。
 */
function handleUnauthorized(source) {
  if (!getToken()) return; // 已经没有会话，说明别人已经处理过
  const now = Date.now();
  if (now - lastUnauthorizedAt < 1500) return;
  lastUnauthorizedAt = now;

  authLog.warn(`会话已失效（${source || 'unknown'}），自动登出`);
  clearSession('unauthorized');
  bus.emit(ADMIN_EVENTS.SESSION_EXPIRED, { at: now, source: String(source || '') });
  redirectToLogin();
}

/* ============================================================================
 * api.admin.* 接管
 * ========================================================================== */

const enc = (value) => encodeURIComponent(String(value == null ? '' : value));

function requireId(value, name = 'id') {
  const id = String(value == null ? '' : value).trim();
  if (!id) throw new HttpError(`缺少参数 ${name}`, { code: 'BAD_REQUEST', status: 0 });
  return id;
}

function requireObject(value, name) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw new HttpError(`${name} 需要一个对象`, { code: 'BAD_REQUEST', status: 0 });
  }
  return value;
}

function limitOf(value, fallback, min = 1, max = 1000) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/**
 * 后台端点表：与 docs/API.md §4 一一对应。
 * path/query/body 都写成 (...args) => value，args 就是原 api.admin.<name>(...) 的实参，
 * 这样接管之后调用方的签名完全不用改。
 */
const ADMIN_ENDPOINTS = Object.freeze({
  logout: {
    method: 'POST',
    path: () => '/admin/logout',
  },
  me: {
    method: 'GET',
    path: () => '/admin/me',
  },
  overview: {
    method: 'GET',
    path: () => '/admin/overview',
  },
  components: {
    method: 'GET',
    path: () => '/admin/components',
  },
  updateComponent: {
    method: 'PUT',
    path: (id) => `/admin/components/${enc(requireId(id))}`,
    body: (id, patch) => requireObject(patch, 'patch'),
  },
  incidents: {
    method: 'GET',
    path: () => '/admin/incidents',
    query: (params) => {
      const p = params && typeof params === 'object' ? params : {};
      return {
        limit: p.limit === undefined ? undefined : limitOf(p.limit, 20, 1, 200),
        status: p.status || undefined,
      };
    },
  },
  createIncident: {
    method: 'POST',
    path: () => '/admin/incidents',
    body: (data) => requireObject(data, 'data'),
  },
  updateIncident: {
    method: 'PUT',
    path: (id) => `/admin/incidents/${enc(requireId(id))}`,
    body: (id, data) => requireObject(data, 'data'),
  },
  deleteIncident: {
    method: 'DELETE',
    path: (id) => `/admin/incidents/${enc(requireId(id))}`,
  },
  // 设置读写：view-settings.js 的 resolveClient 按 getSettings/saveSettings 探测能力，
  // 这里不补，设置页就永远显示「接口待接入」并把保存写成 localStorage。
  getSettings: {
    method: 'GET',
    path: () => '/admin/settings',
  },
  saveSettings: {
    method: 'PUT',
    path: () => '/admin/settings',
    body: (payload) => requireObject(payload, 'payload'),
  },
  announcements: {
    method: 'GET',
    path: () => '/admin/announcements',
  },
  createAnnouncement: {
    method: 'POST',
    path: () => '/admin/announcements',
    body: (data) => requireObject(data, 'data'),
  },
  deleteAnnouncement: {
    method: 'DELETE',
    path: (id) => `/admin/announcements/${enc(requireId(id))}`,
  },
  users: {
    method: 'GET',
    path: () => '/admin/users',
  },
  audit: {
    method: 'GET',
    path: () => '/admin/audit',
    query: (params) => {
      const p = params && typeof params === 'object' ? params : {};
      return { limit: limitOf(p.limit, 200, 1, 1000) };
    },
  },
  logs: {
    method: 'GET',
    path: () => '/admin/logs/download',
    // 默认返回文本；传 { asBlob: true } 时直接给 Blob（交给 core/utils.js 的 downloadBlob）
    as: 'text',
  },
});

async function runEndpoint(name, spec, args) {
  const path = spec.path(...args);
  const query = spec.query ? spec.query(...args) : undefined;
  const body = spec.body ? spec.body(...args) : undefined;
  let as = spec.as || 'json';
  if (name === 'logs') {
    const options = args[0] && typeof args[0] === 'object' ? args[0] : {};
    as = options.asBlob ? 'blob' : 'text';
  }
  // 视图会传 api 风格的选项（{ force, timeout }），只挑与本模块相关的那个，
  // 其余（cacheMs / force）没有意义：后台数据必须新鲜，永远不缓存。
  const options = args[args.length - 1];
  const timeout = options && typeof options === 'object' && Number(options.timeout) > 0
    ? Number(options.timeout)
    : undefined;

  const result = await call(path, { method: spec.method, query, body, as, ...(timeout ? { timeout } : {}) });
  if (name === 'logs' && as === 'blob' && typeof result === 'string') {
    // 服务端偶尔会把 txt 当 json 字符串返回，统一成 Blob，调用方不用分支
    return new Blob([result], { type: 'text/plain;charset=utf-8' });
  }
  return result;
}

/**
 * 把 api.admin.* 接到带 token 的通道上。
 *
 * 为什么必须接管：core/api.js 的 pickOpts() 只透传 cacheMs/force/timeout/raw/signal，
 * 视图层无论怎么传 headers 都到不了 fetch，管理员 token 无处安放。
 * 接管只替换函数引用、不改 api.js 文件；login 不接管（登录时还没有 token）。
 * 幂等：重复调用只生效一次。需要绕开时可设 window.__XINGHE_ADMIN_BRIDGE__ = false。
 *
 * 顺带补两个 admin-api.js 没有、但视图会调的同义方法（getUsers / getAudit）：
 * 视图对这些接口的期望签名并不统一，补成别名比让每个视图各写一份分支便宜。
 *
 * @returns {boolean} 是否接管成功
 */
export function installApiBridge() {
  if (bridgeInstalled) return true;
  if (typeof window !== 'undefined' && window.__XINGHE_ADMIN_BRIDGE__ === false) {
    authLog.info('api.admin 接管已被 __XINGHE_ADMIN_BRIDGE__ 关闭');
    return false;
  }
  const namespace = api && api.admin;
  if (!namespace || typeof namespace !== 'object') {
    authLog.warn('core/api.js 没有 admin 命名空间，跳过 token 通道接管');
    return false;
  }

  let count = 0;
  for (const [name, spec] of Object.entries(ADMIN_ENDPOINTS)) {
    // 原方法不存在说明 core/api.js 的契约变了：不替换、只补缺失，避免造出一个"半套"命名空间
    if (typeof namespace[name] !== 'function') continue;
    namespace[name] = (...args) => runEndpoint(name, spec, args);
    count += 1;
  }

  // 别名：视图探测到 getUsers / getAudit 就直接用，不再自己拼 fetch
  const aliases = [['getUsers', 'users'], ['getAudit', 'audit']];
  for (const [alias, target] of aliases) {
    if (typeof namespace[alias] === 'function' || typeof namespace[target] !== 'function') continue;
    namespace[alias] = (...args) => namespace[target](...args);
    count += 1;
  }

  bridgeInstalled = true;
  authLog.debug(`已接管 api.admin 的 ${count} 个方法（注入 Authorization 头）`);
  return true;
}

/* ============================================================================
 * 全局兜底
 * ========================================================================== */

/**
 * api.js 的 EVT.API_ERROR 是全局广播：任何走 api.js 的请求 401 都会在这里被看到。
 * 作为兜底（而不是唯一路径）：本模块自己的 call() 已经直接处理了 401。
 */
function installSafetyNet() {
  if (safetyNetInstalled || typeof window === 'undefined') return;
  safetyNetInstalled = true;
  bus.on(EVT.API_ERROR, (err) => {
    if (!isUnauthorized(err)) return;
    if (isLoginRequest(err && err.url)) return; // 登录接口的 401 是"密码错"，不能当会话过期
    handleUnauthorized(err && err.url);
  });

  // 另一个标签页登出/登录时同步内存态：否则两个标签页会各信一套权限
  window.addEventListener('storage', (event) => {
    if (!event || typeof event.key !== 'string') return;
    if (!event.key.endsWith(PERSIST_KEY)) return;
    const next = readSession();
    if (!next) {
      if (current) clearSession('storage');
      return;
    }
    if (current && current.token === next.token) return;
    current = next;
    meCache = null;
    store.set('adminUser', next.user);
    bus.emit(ADMIN_EVENTS.LOGIN, { user: next.user, expiresAt: next.expiresAt, at: Date.now() });
  });
}

installSafetyNet();

/* ============================================================================
 * 导出
 * ========================================================================== */

export const auth = {
  ADMIN_EVENTS,
  login,
  logout,
  me,
  invalidateMe,
  refreshSession,
  getToken,
  getExpiresAt,
  remainingMs,
  isLoggedIn,
  getUser,
  getSession,
  ensureGateReady,
  getFingerprint,
  call,
  installApiBridge,
  handleUnauthorized,
};

export default auth;
