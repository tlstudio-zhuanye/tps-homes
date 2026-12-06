// @module gate/gate
// @depends core/config,core/bus,core/store,core/log,core/utils,core/http,core/api,gate/fingerprint,gate/turnstile,gate/ui,pow/solver
// 闸机状态机：idle → fingerprint → pow → turnstile → session → ready | error。
//
// 关键设计（为什么这么写）：
//  1. boot() 幂等：多个页面模块各自调 boot()，必须共享同一条流水线。否则会并发打
//     /pow/challenge，撞上后端 30 次/分钟/IP 的限流直接 429。
//  2. 闸机自己的 4 个端点（config/challenge/verify/session）**不走** api.js 的
//     「未就绪就拦」守卫 —— 否则自己拦自己，永远拿不到 key。优先复用 api.gate.*
//     （契约要求），api 还没求值完时退回 core/http 直连，保证首屏一定能过闸。
//  3. 所有对外失败归一成 GateError（带 code + stage + retry），UI 只按 code 出文案，
//     不解析 message —— 后端随时可能改文案。
//  4. 续期是静默的：新 key 签发成功才替换旧 key；续期失败时旧 key 只要还没到期就
//     继续可用，不把页面打成「验证失败」。
//  5. 绝不静默放行：Turnstile 加载失败 / 被取消都会把流程推进 error 并暴露 retry()。
//     唯一允许跳过人机验证的开关是 config.turnstile.enabled === false。

import { config } from '../core/config.js';
import { bus, EVT } from '../core/bus.js';
import { store } from '../core/store.js';
import { log } from '../core/log.js';
import { withTimeout, sleep, clamp, sha256Hex } from '../core/utils.js';
import { postJSON, getJSON } from '../core/http.js';
import * as apiModule from '../core/api.js';
import * as powSolverModule from '../pow/solver.js';
import * as turnstile from './turnstile.js';
import { mountTurnstileModal } from './ui.js';

const gateLog = log.child('gate');

/** core/bus.js 目前没有 GATE_FAIL 常量；这里做向前兼容，等底座补上就自动切换 */
const EVT_GATE_FAIL = EVT.GATE_FAIL || 'gate:fail';

/** PoW 失败重试 1 次（需求硬性要求），第 2 次再失败就进 error */
const POW_MAX_ATTEMPTS = 2;
/** 指纹采集预算：canvas/webgl/audio 全跑一遍在低端机上可能上秒级 */
const FINGERPRINT_TIMEOUT_MS = 9000;
/** session 请求预算：跨洋链路 + 服务端 Turnstile 二次校验 */
const SESSION_TIMEOUT_MS = 15000;
/** /gate/config 拉取预算：拿不到就用本地配置，不能卡住主流程 */
const CONFIG_TIMEOUT_MS = 6000;
/** 进度广播节流：Worker 可能每秒回调上千次，全量写 store 会把主线程拖垮 */
const PROGRESS_THROTTLE_MS = 90;
/** 续期时给 PoW 的预算：超过它就放弃本次续期，靠旧 key 撑到用户手动重试 */
const REFRESH_POW_TIMEOUT_MS = 20000;
/** 首次过闸的 PoW 预算：慢设备 + 高难度也要给够 */
const POW_TIMEOUT_MS = 45000;
/** 自动重试退避（只对可重试错误生效） */
const REBOOT_DELAYS_MS = Object.freeze([4000, 12000, 30000, 60000]);
/** 这些 code 值得自动重来；鉴权/限流类交给用户手动点 */
const AUTO_RETRY_CODES = Object.freeze([
  'NETWORK', 'TIMEOUT', 'POW_FAILED', 'FINGERPRINT_FAILED', 'SESSION_FAILED',
  'TURNSTILE_UNAVAILABLE', 'TURNSTILE_TIMEOUT', 'TURNSTILE_EXPIRED', 'KEY_MISSING', 'INTERNAL',
]);

/** 闸机端点：api.js 不可用时的直连兜底（路径与 docs/API.md §1 一一对应） */
const GATE_ENDPOINTS = Object.freeze({
  config: { path: '/gate/config', method: 'GET' },
  challenge: { path: '/pow/challenge', method: 'POST' },
  verify: { path: '/pow/verify', method: 'POST' },
  session: { path: '/gate/session', method: 'POST' },
});

/** @type {string[]} */
export const GATE_STATES = Object.freeze(['idle', 'fingerprint', 'pow', 'turnstile', 'session', 'ready', 'error']);

/** 闸机错误：code 用于文案与降级判断，stage 用于定位卡在哪一步 */
export class GateError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {{stage?: string, cause?: any, data?: any, retry?: boolean}} [extra]
   */
  constructor(message, code = 'GATE_ERROR', { stage = '', cause = null, data = null, retry = false } = {}) {
    super(message);
    this.name = 'GateError';
    this.code = code;
    this.stage = stage;
    this.cause = cause;
    this.data = data;
    this.retry = retry;
  }
}

// ---------------------------------------------------------------------------
// 纯函数工具
// ---------------------------------------------------------------------------

/** 后端响应包 { ok, data } 或裸 data 都吃 */
function unwrap(payload) {
  if (payload && typeof payload === 'object' && payload.data && typeof payload.data === 'object') return payload.data;
  return payload && typeof payload === 'object' ? payload : {};
}

/** 任意异常 → GateError（幂等） */
function toGateError(err, stage = '') {
  if (err instanceof GateError) return err;
  const code = (err && err.code) || 'GATE_ERROR';
  return new GateError((err && err.message) || '安全校验失败', code, {
    stage,
    cause: err,
    data: (err && err.data) || null,
    retry: AUTO_RETRY_CODES.includes(code),
  });
}

/** HttpError / fetch 异常 → GateError，保留 status 与 data 供上层判断 */
function normalizeHttpError(err, stage) {
  if (err instanceof GateError) return err;
  const code = (err && err.code) || 'NETWORK';
  const status = Number(err && err.status) || 0;
  const message = (err && err.message) || '网络请求失败';
  return new GateError(message, code, {
    stage,
    cause: err,
    data: (err && err.data) || null,
    retry: status === 0 || status >= 500 || AUTO_RETRY_CODES.includes(code),
  });
}

/** 读取「需要人机验证」标记（后端两种命名并存，见 API.md §1.4） */
function needsTurnstile(...sources) {
  for (const src of sources) {
    if (!src || typeof src !== 'object') continue;
    if (src.needTurnstile === true || src.turnstileRequired === true) return true;
    if (src.error && (src.error.needTurnstile === true || src.error.turnstileRequired === true)) return true;
  }
  return false;
}

/** Turnstile action 只允许 [a-z0-9_-]，且官方限制 32 字符 */
function normalizeAction(purpose) {
  const raw = String(purpose || 'gate').toLowerCase().replace(/[^a-z0-9_-]/g, '-').replace(/-+/g, '-');
  return (raw || 'gate').slice(0, 32);
}

/**
 * 指纹模块懒加载。
 *
 * 为什么不用静态 import：浏览器扩展（广告拦截 / 隐私插件）会按文件名拦截
 * 形似追踪脚本的资源（实测 `js/gate/fingerprint.js` 被拦成 ERR_BLOCKED_BY_CLIENT）。
 * 静态 import 一旦失败，整个 gate.js 模块图加载中断，登录直接不可用。
 * 这里改成动态加载 + 失败降级：模块拿不到时用 fallbackFingerprint() 兜住。
 * 文件名也已从 fingerprint.js 改为中立的 signal.js。
 * @type {Promise<any|null>|null}
 */
let signalModulePromise = null;

function loadSignalModule() {
  if (!signalModulePromise) {
    signalModulePromise = import('./signal.js').catch((err) => {
      gateLog.warn('指纹模块加载失败（可能被浏览器扩展拦截），将使用降级指纹', err);
      return null;
    });
  }
  return signalModulePromise;
}

/**
 * 解析浏览器指纹模块的导出。
 * 并行开发的模块导出名可能有出入（collectFingerprint / collect / default），
 * 用运行时解析换掉硬编码的具名导入，避免一个命名不一致就让整个闸机挂掉。
 * @returns {Promise<Function|null>}
 */
async function resolveFingerprintCollector() {
  const m = await loadSignalModule();
  if (!m) return null;
  const candidates = [m.collectFingerprint, m.collect, m.getFingerprint];
  if (m.default) candidates.push(m.default.collectFingerprint, m.default.collect, m.default);
  return candidates.find((fn) => typeof fn === 'function') || null;
}

/** 客户端随机 ID（localStorage 持久）：让降级指纹在同一浏览器里保持稳定 */
const CLIENT_ID_KEY = 'gateClientId';

function stableClientId() {
  try {
    const existing = store.get(CLIENT_ID_KEY);
    if (typeof existing === 'string' && existing.length >= 16) return existing;
    const id = `${Date.now().toString(36)}${Math.random().toString(36).slice(2, 12)}`;
    store.set(CLIENT_ID_KEY, id);
    return id;
  } catch {
    // 隐私模式禁用存储：退化成固定串，指纹仍可用（只是跨会话不再稳定）
    return 'storage-unavailable';
  }
}

/**
 * 降级指纹：指纹模块不可用时使用。
 * 组合同机稳定的弱信号 + localStorage 客户端 ID，保证同一浏览器多次访问得到同一 hash，
 * 否则服务端会因指纹漂移判 FINGERPRINT_MISMATCH，让用户永远拿不到 key。
 * @returns {Promise<string>} 64 位小写 hex
 */
async function fallbackFingerprint() {
  const parts = [];
  const push = (value) => {
    if (value !== undefined && value !== null && value !== '') parts.push(String(value));
  };
  try { push(navigator.userAgent); } catch { /* 忽略 */ }
  try { push(navigator.language); } catch { /* 忽略 */ }
  try { push(navigator.hardwareConcurrency); } catch { /* 忽略 */ }
  try { push(`${screen.width}x${screen.height}x${screen.colorDepth}`); } catch { /* 忽略 */ }
  try { push(window.devicePixelRatio); } catch { /* 忽略 */ }
  try { push(Intl.DateTimeFormat().resolvedOptions().timeZone); } catch { /* 忽略 */ }
  push(stableClientId());

  let hex = '';
  try {
    const out = await sha256Hex(parts.join('|'));
    if (typeof out === 'string') hex = out.toLowerCase();
  } catch { /* 落到下面的随机兜底 */ }

  if (!/^[0-9a-f]{32,}$/.test(hex)) {
    hex = `${Date.now().toString(16)}${Math.random().toString(16).slice(2)}`
      .padEnd(64, '0')
      .slice(0, 64);
  }
  gateLog.warn(`使用降级指纹（${hex.slice(0, 8)}…）：指纹模块不可用，可能被浏览器扩展拦截`);
  return hex;
}

/**
 * PoW 求解器。
 * pow/solver.js 实际导出的是 createSolver()， solve 是实例方法：
 *   solver.solve({ seed, difficulty, rounds?, onProgress?, timeoutMs?, signal? })
 *     → { nonce, hash, hashes, elapsedMs }
 * 这里惰性建一个模块级实例（多 worker 池 + 主线程回退都在里面），
 * 同时兼容将来可能出现的模块级 solve 导出。
 */
/** @type {any} */
let powSolverInstance = null;

function getPowSolver() {
  const m = powSolverModule;
  if (typeof m.solve === 'function' || typeof m.solvePow === 'function') {
    return { fn: (m.solve || m.solvePow).bind(m) };
  }
  if (typeof m.createSolver === 'function') {
    if (!powSolverInstance) {
      powSolverInstance = m.createSolver();
      gateLog.debug(`PoW 求解器已创建（池大小 ${powSolverInstance.size}，Worker ${powSolverInstance.supported ? '可用' : '不可用，走主线程'}）`);
    }
    if (typeof powSolverInstance.solve !== 'function') return null;
    return { fn: powSolverInstance.solve };
  }
  if (m.default && typeof m.default.createSolver === 'function' && !powSolverInstance) {
    powSolverInstance = m.default.createSolver();
    return typeof powSolverInstance.solve === 'function' ? { fn: powSolverInstance.solve } : null;
  }
  if (m.default && typeof m.default.solve === 'function') return { fn: m.default.solve.bind(m.default) };
  return null;
}

/** 求解结果可能是字符串、{nonce}、{solution} */
function extractNonce(result) {
  if (typeof result === 'string' || typeof result === 'number') return String(result);
  if (!result || typeof result !== 'object') return null;
  const raw = result.nonce ?? result.solution ?? result.answer ?? null;
  return raw == null ? null : String(raw);
}

/**
 * 统一的进度载荷 → {progress?, hashes?, hashesPerSec?, etaMs?}。
 * solver.js 现在发的是 { hashes, rate, elapsedMs, difficulty, workers, progress }，
 * 早期 worker 只发 { hashes, rate, elapsedMs }，两种都要能吃。
 */
function normalizeProgress(payload) {
  if (typeof payload === 'number') return { progress: payload > 1 ? payload / 100 : payload };
  if (!payload || typeof payload !== 'object') return {};
  const rawProgress = payload.progress ?? payload.ratio ?? payload.percent ?? payload.pct;
  let progress;
  if (rawProgress !== undefined && rawProgress !== null && rawProgress !== '') {
    const n = Number(rawProgress);
    if (Number.isFinite(n)) progress = n > 1 ? n / 100 : n;
  }
  const hashes = Number(payload.hashes ?? payload.hashCount ?? payload.attempts);
  const rate = Number(payload.hashesPerSec ?? payload.hashRate ?? payload.rate);
  const eta = Number(payload.etaMs ?? payload.eta);
  return {
    progress,
    hashes: Number.isFinite(hashes) && hashes >= 0 ? hashes : undefined,
    hashesPerSec: Number.isFinite(rate) && rate > 0 ? rate : undefined,
    etaMs: Number.isFinite(eta) && eta >= 0 ? eta : undefined,
  };
}

/**
 * 找 api.js 的客户端实例。
 * core/api.js 的 bindGate() 只做注入、不返回实例，所以这里直接读它的 `api` 导出；
 * 取不到就返回 null，_request 会退回 core/http 直连，保证首屏一定能过闸。
 */
function resolveApiClient() {
  for (const candidate of [apiModule.api, apiModule.default]) {
    if (candidate && typeof candidate === 'object' && candidate.gate && typeof candidate.gate.session === 'function') {
      return candidate;
    }
  }
  const ns = typeof window !== 'undefined' ? window.XINGHE : null;
  if (ns && ns.api && ns.api.gate && typeof ns.api.gate.session === 'function') return ns.api;
  return null;
}

/** 直连兜底：完全绕开 api.js，保证 api.js 出问题时闸机仍然能开 */
async function directGateRequest(kind, body) {
  const endpoint = GATE_ENDPOINTS[kind];
  if (!endpoint) throw new GateError(`未知闸机端点：${kind}`, 'GATE_BAD_ENDPOINT');
  if (endpoint.method === 'GET') {
    return getJSON(endpoint.path, { timeout: CONFIG_TIMEOUT_MS });
  }
  return postJSON(endpoint.path, body || {}, { timeout: SESSION_TIMEOUT_MS });
}

// ---------------------------------------------------------------------------
// GateManager
// ---------------------------------------------------------------------------

export class GateManager {
  constructor() {
    /** @type {'idle'|'fingerprint'|'pow'|'turnstile'|'session'|'ready'|'error'} */
    this.state = store.get('gate') || 'idle';
    /** @type {string|null} 10 分钟有效的 key */
    this.key = null;
    /** @type {number} key 过期时间戳（ms，服务端时间轴） */
    this.expiresAt = 0;
    /** @type {string|null} 浏览器指纹，流程内复用；服务端判 FINGERPRINT_MISMATCH 时清空 */
    this.fp = null;
    /** @type {number} 上次前置人机验证成功的时间戳（0 = 未验证；用于避免二次弹窗） */
    this._preVerifiedAt = 0;

    /** @type {Promise<void>|null} 正在进行的整条流水线 */
    this._flight = null;
    /** @type {Promise<void>|null} 对外暴露的 ready Promise（与 _flight 同生命周期） */
    this._readyPromise = null;
    /** @type {Promise<any>|null} 正在进行的人机验证（去重） */
    this._turnstileFlight = null;

    /** @type {number|null} */
    this._refreshTimer = null;
    /** @type {number|null} */
    this._rebootTimer = null;
    this._rebootAttempt = 0;

    /** 进度节流状态 */
    this._lastProgressAt = 0;
    this._powStartedAt = 0;
    this._lastProgress = 0;
    this._powDifficulty = 0;

    this._destroyed = false;
    this._boundApiReady = false;

    this._onVisibility = () => this._handleVisibility();
    this._onPageHide = () => this._handlePageHide();
    this._onPageShow = () => this._handlePageShow();
    this._onOnline = () => this._handleOnline();

    this._bindApi();
    this._listen(true);
    this._expose();
  }

  // -------------------------------------------------------------------------
  // 公开 API
  // -------------------------------------------------------------------------

  /**
   * 启动全流程。幂等：进行中/已完成时返回同一个 Promise。
   * @param {{force?: boolean}} [options] force=true 时丢弃当前 key 强制重跑（手动续期）
   * @returns {Promise<void>}
   */
  boot({ force = false } = {}) {
    if (this._destroyed) return Promise.reject(new GateError('闸机已销毁', 'GATE_DESTROYED'));
    // 已经在跑：无论 force 与否都复用，避免两条流水线互相覆盖 key
    if (this._flight) return this._flight;
    if (!force && this.isReady()) return this._readyPromise || Promise.resolve();
    if (force) this._clearKey();
    return this._start(force ? 'force' : 'boot');
  }

  /**
   * 等待闸机就绪。
   * @returns {Promise<void>}
   */
  ready() {
    if (this.isReady()) return Promise.resolve();
    if (this._readyPromise) return this._readyPromise;
    return Promise.reject(new GateError('闸机尚未启动，请先调用 boot()', 'GATE_NOT_STARTED'));
  }

  /** api.js 用的别名（契约要求 ensureReady 存在） */
  ensureReady() {
    return this.ready();
  }

  /** key 是否存在且未过期。注意不看 state：续期失败但旧 key 还活着时请求应继续放行 */
  isReady() {
    return typeof this.key === 'string' && this.key.length > 0 && this.expiresAt > Date.now();
  }

  /** @returns {string|null} */
  getKey() {
    return this.isReady() ? this.key : null;
  }

  getState() {
    return this.state;
  }

  getExpiresAt() {
    return this.expiresAt;
  }

  /** 剩余毫秒；未签发过 key 时为 0 */
  remainingMs() {
    if (!this.expiresAt) return 0;
    return Math.max(0, this.expiresAt - Date.now());
  }

  getFingerprint() {
    return this.fp;
  }

  /**
   * key 过期（服务端回 KEY_EXPIRED / FINGERPRINT_MISMATCH / KEY_MISSING）时由 api.js 调用。
   * 去重：同一时刻多次调用只触发一次重跑。
   * @returns {Promise<void>}
   */
  onKeyExpired() {
    if (this._destroyed) return Promise.resolve();
    // 已有流水线在跑：直接复用，多个请求同时 401 时只会跑一份 PoW
    if (this._flight) return this._flight;
    gateLog.warn(`key 失效，重新走闸机流程（原剩余 ${this.remainingMs()}ms）`);
    this._clearKey();
    bus.emit(EVT.GATE_EXPIRED, { at: Date.now() });
    this._setState('idle');
    const task = this.boot({ force: true });
    // 旁挂一个 catch：api.js 里多为 fire-and-forget 调用，不能让 rejection 冒成
    // UnhandledRejection；错误本身 _onFailure 已经写进 store 并广播了。
    task.catch((err) => {
      gateLog.warn(`重新验证失败：${err && err.code}`);
    });
    // 返回 task 本身（而不是 catch 之后的派生 Promise），这样并发调用拿到的
    // 是同一个对象，调用方可以直接用 === 判断是否复用了同一次流程。
    return task;
  }

  /**
   * 用户点「查看」等需要确认的场景：确保有可用 key；后端要求人机验证时弹层让用户点一次。
   * @param {string} [purpose] 语义标识（'viewer' / 'admin-login' …），透传给 Turnstile action
   * @returns {Promise<void>}
   */
  async openTurnstileModal(purpose = 'gate') {
    if (this._destroyed) throw new GateError('闸机已销毁', 'GATE_DESTROYED');
    if (this.isReady()) return;
    // boot() 内部会在 pow 之后按需弹层，这里不需要再弹一次
    await this.boot();
    if (!this.isReady()) {
      throw new GateError('安全通道尚未建立', 'GATE_NOT_READY', { stage: this.state, retry: true });
    }
    gateLog.debug(`openTurnstileModal(${normalizeAction(purpose)}) 完成`);
  }

  /**
   * 用户主动续期（导航栏胶囊点击）。key 快到期时静默续期会被调用方抢先命中；
   * 这里 force 重跑一次完整的 2~6 步。
   * @returns {Promise<void>}
   */
  refresh() {
    if (this._destroyed) return Promise.reject(new GateError('闸机已销毁', 'GATE_DESTROYED'));
    gateLog.info('用户手动续期');
    // 已有流水线在跑时直接复用，避免两把 key 互相覆盖
    return this.boot({ force: true });
  }

  /** 手动重试（UI 的「重试」按钮）：清掉 key、退避计数与错误态后重跑 */
  retry() {
    if (this._destroyed) return Promise.reject(new GateError('闸机已销毁', 'GATE_DESTROYED'));
    this._cancelReboot();
    this._clearKey();
    const lastError = store.get('gateError');
    if (lastError && lastError.code === 'FINGERPRINT_MISMATCH') this.fp = null;
    store.set('gateError', null);
    this._setState('idle');
    return this.boot({ force: true });
  }

  /** 取 /gate/config（公开接口，无 key）。失败不抛给主流程 */
  async fetchRemoteConfig() {
    const payload = await this._request('config', {});
    return unwrap(payload);
  }

  /** 页面卸载 / 组件销毁时调用：清定时器、解绑事件、复位状态 */
  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._clearTimers();
    this._listen(false);
    try { turnstile.removeAll(); } catch { /* noop */ }
    this._clearKey();
    this.fp = null;
    this._flight = null;
    this._turnstileFlight = null;
    const destroyed = new GateError('闸机已销毁', 'GATE_DESTROYED');
    this._readyPromise = Promise.reject(destroyed);
    // 页面正在卸载时没人 await，挂一个空 catch 避免 UnhandledRejection 噪音
    this._readyPromise.catch(() => {});
    this._setState('idle');
    gateLog.info('闸机已销毁');
  }

  // -------------------------------------------------------------------------
  // 流水线
  // -------------------------------------------------------------------------

  /**
   * 创建一条新的流水线并登记到 _flight / _readyPromise。
   * _flight 必须在 _flow() 自己的 finally 里清空，不能挂在 `task.finally(...)` 上：
   * 那样父 Promise 已经 resolve、清理却还排在微任务队列里，这期间调用
   * boot({force}) / onKeyExpired() 会拿到一条**已结束**的流水线，误以为闸机就绪。
   */
  _start(reason) {
    this._cancelReboot();
    const gen = (this._flightGen || 0) + 1;
    this._flightGen = gen;
    const task = this._flow(reason, gen);
    this._flight = task;
    this._readyPromise = task;
    // 内部消化一次 rejection：调用方即使 fire-and-forget 也不会在控制台看到
    // UnhandledRejection；错误本身已经写进 store 并广播了 EVT_GATE_FAIL。
    task.catch(() => {});
    // _flow 理论上至少有一个 await，但保险起见处理「已同步走完」的情况
    if (this._flightGen !== gen) this._flight = null;
    return task;
  }

  async _flow(reason, gen) {
    gateLog.info(`闸机流程开始（${reason}）`);
    try {
      await this._runPipeline();
    } catch (err) {
      const ge = toGateError(err, this.state);
      this._onFailure(ge);
      throw ge;
    } finally {
      // 无论成败都摘掉，否则后续 boot/retry 会复用这条已结束的流水线
      if (this._flightGen === gen) this._flight = null;
    }
  }

  /** 真正的阶段流水线；错误原样抛给 _flow 统一收尾 */
  async _runPipeline() {
    const startedAt = Date.now();

    // 0) 远程闸机配置：后端是「是否需要人机验证」的事实来源。
    //    后端未配置 Secret（turnstileRequired=false）时回写 turnstile 模块，
    //    登录页就不会去加载 challenges.cloudflare.com（国内网络常超时白等）。
    //    拉取失败时保持前端默认配置（fail-closed），不阻断流水线。
    try {
      const remote = await this.fetchRemoteConfig();
      if (remote && typeof remote === 'object') turnstile.applyRemoteGateConfig(remote);
    } catch (err) {
      gateLog.debug('远程闸机配置拉取失败，沿用前端默认配置', err);
    }

    // 1) 指纹
    this._setState('fingerprint');
    this._progress(0.02, 'fingerprint');
    if (!this.fp) this.fp = await this._collectFingerprint();

    // 2) 人机验证（前置）：先过真人，再发 PoW 挑战。
    //    强制模式下这一步就会完成验证（token 换成服务端通行证），
    //    下面「换 key」阶段就不用再弹第二次 —— 这是「验证两遍」bug 的根因：
    //    前置分支与旧的 pow.needTurnstile 分支互相不知道对方已经验证过。
    let preVerified = false;
    try {
      preVerified = await this._ensureTurnstilePass();
    } catch (err) {
      gateLog.warn('前置人机验证异常（交由后续分支兜底）', err);
    }

    // 3) PoW（保留算力校验：人机验证是叠加，不替代 PoW）
    this._setState('pow');
    const pow = await this._runPow();

    // 4) 换 key。前置验证已通过时不再弹 Turnstile：
    //    服务端通行证按指纹记录（hasRecentTurnstilePass），/gate/session 直接放行。
    //    只有「未前置验证 + 服务端点名要 token」才走旧的弹窗分支。
    let session = null;
    /** @type {null | {close: Function}} */
    let modalHandle = null;
    try {
      let turnstileToken = null;
      if (!preVerified && pow.needTurnstile) {
        if (!turnstile.isEnabled()) {
          // 部署配置与服务端策略不一致：不发 token 直接试，让服务端回 403 并把
          // 真实原因带给用户，绝不在这里本地放行。
          gateLog.warn('服务端要求人机验证，但 config.turnstile.enabled=false，将以无 token 方式换取 key');
        } else {
          bus.emit(EVT.GATE_TURNSTILE_NEEDED, { reason: pow.needTurnstileReason || 'server' });
          const presented = await this._promptTurnstile('gate');
          modalHandle = presented.modal;
          turnstileToken = presented.token;
        }
      }

      // 4) 换 key
      this._setState('session');
      this._progress(0.99, 'session');
      session = await this._createSession({ powToken: pow.powToken, turnstileToken });
    } finally {
      // token 已经交给服务端之后才允许移除 widget：
      // 过早 remove 有让一次性 token 提前失效的风险。
      if (modalHandle) {
        try { modalHandle.close(); } catch { /* noop */ }
      }
    }

    this.key = session.key;
    this.expiresAt = session.expiresAt;
    store.patch({
      keyExpiresAt: this.expiresAt,
      powDifficulty: pow.difficulty || store.get('powDifficulty') || 0,
      gateError: null,
    });
    this._rebootAttempt = 0;
    this._progress(1, 'ready');
    this._setState('ready', { expiresAt: this.expiresAt });
    bus.emit(EVT.GATE_READY, {
      key: this.key,
      expiresAt: this.expiresAt,
      fingerprint: this.fp,
      elapsedMs: Date.now() - startedAt,
    });
    this._scheduleRefresh();
    gateLog.info(`闸机就绪：剩余 ${Math.round(this.remainingMs() / 1000)}s，耗时 ${Date.now() - startedAt}ms`);
  }

  /** 失败收尾：写 store、广播、按需排自动重试 */
  _onFailure(err) {
    gateLog.error(`闸机失败 [${err.code}] ${err.message}`);
    store.set('gateError', { code: err.code, message: err.message, stage: err.stage || this.state, at: Date.now() });
    this._setState('error', { code: err.code });
    bus.emit(EVT_GATE_FAIL, err);

    const retryable = err.retry !== false && AUTO_RETRY_CODES.includes(err.code);
    const delay = retryable ? this._nextRebootDelay() : null;
    if (delay != null) this._scheduleReboot(delay);
  }

  // -------------------------------------------------------------------------
  // 各阶段
  // -------------------------------------------------------------------------

  async _collectFingerprint() {
    const collect = await resolveFingerprintCollector();
    if (!collect) {
      // 指纹模块被拦 / 加载失败：不再让闸机整体失败，改用降级指纹保证能拿 key
      return fallbackFingerprint();
    }
    let raw;
    try {
      raw = await withTimeout(Promise.resolve(collect()), FINGERPRINT_TIMEOUT_MS, '浏览器指纹采集');
    } catch (err) {
      gateLog.warn(`指纹采集失败（${(err && err.message) || err}），改用降级指纹`);
      return fallbackFingerprint();
    }
    // fingerprint.js 返回的是 { hash, components, stable, errors, … } 冻结对象，
    // 也兼容直接返回字符串的实现；hash 是 64 位小写 hex，正好是 api.js 的断言格式。
    const fp = typeof raw === 'string' ? raw : (raw && (raw.hash || raw.fp || raw.fingerprint));
    if (!fp || typeof fp !== 'string' || fp.length < 16) {
      throw new GateError('浏览器指纹格式不正确', 'FINGERPRINT_FAILED', { stage: 'fingerprint', retry: true });
    }
    if (raw && typeof raw === 'object' && raw.stable === false) {
      // 部分组件采集失败时指纹仍然可用，但换设备/换浏览器可能对不上，
      // 记一条 warn 方便排障，不阻断流程。
      gateLog.warn(`指纹存在不稳定组件：${Array.isArray(raw.errors) ? raw.errors.length : 0} 项降级`);
    }
    gateLog.info(`指纹已生成（${fp.slice(0, 8)}…，${fp.length} 字符）`);
    return fp;
  }

  /**
   * 取挑战 → 求解 → 提交，失败重试 1 次。
   * @returns {Promise<{powToken: string, difficulty: number, needTurnstile: boolean, needTurnstileReason: string}>}
   */
  /**
   * 前置人机验证：拿到 Turnstile token 后交给 /gate/turnstile 换取服务端通行证。
   * 服务端只有在存在有效通行证时才签发 PoW 挑战（见 routes/gate.js 的 handleChallenge），
   * 所以这一步是「先过真人、再算算力」的第一道门。
   * @param {{force?: boolean}} [opts] force=true 时忽略「服务端未要求」的短路
   * @returns {Promise<boolean>} 是否拿到通行证
   */
  async _ensureTurnstilePass({ force = false } = {}) {
    if (!turnstile.isEnabled()) return false;
    if (!force && !turnstile.isRequired()) return false;
    let modalHandle = null;
    try {
      bus.emit(EVT.GATE_TURNSTILE_NEEDED, { reason: 'before-pow' });
      const presented = await this._promptTurnstile('gate');
      modalHandle = presented.modal;
      await apiModule.api.gate.turnstile({ fp: this.fp, token: presented.token });
      gateLog.debug('人机验证前置通过，已获得服务端通行证');
      this._markPreVerified();
      return true;
    } catch (err) {
      gateLog.warn(`前置人机验证未通过：${(err && err.code) || 'TURNSTILE_FAILED'}`);
      return false;
    } finally {
      // token 已经交给服务端并换成了通行证，widget 可以安全移除
      if (modalHandle) {
        try { modalHandle.close(); } catch { /* noop */ }
      }
    }
  }

  /**
   * 记录/查询「刚完成过前置人机验证」。
   * 用途：PoW 阶段若仍被 403 TURNSTILE_REQUIRED 拦下（服务端与通行证记录短暂不一致），
   * 先直接重试一次而不是立刻弹第二个验证框 —— 这是「验证两遍」的第二道闸。
   * 服务端通行证 TTL 默认 600s，这里给 90s 的宽松窗口。
   * @type {number} 上次前置验证成功的时间戳（0 = 未验证）
   */
  _markPreVerified() {
    this._preVerifiedAt = Date.now();
  }

  _preVerifiedRecently() {
    return this._preVerifiedAt > 0 && Date.now() - this._preVerifiedAt < 90_000;
  }

  async _runPow() {
    let lastError = null;
    for (let attempt = 1; attempt <= POW_MAX_ATTEMPTS; attempt += 1) {
      try {
        return await this._powOnce(attempt);
      } catch (err) {
        lastError = toGateError(err, 'pow');
        bus.emit(EVT.POW_FAIL, { attempt, code: lastError.code, message: lastError.message });
        gateLog.warn(`PoW 第 ${attempt}/${POW_MAX_ATTEMPTS} 次失败：${lastError.code} ${lastError.message}`);
        // 服务端要求先过人机验证（挑战被 403 拦下）：补一次验证后立刻重试，
        // 不计入「PoW 失败」，也不弹错误面板 —— 对用户来说只是闸机慢了一步。
        // 前置验证刚成功过（preVerified）时服务端不该再要：直接重试一次，
        // 通行证可能刚好在窗口内；避免用户在几十秒内看到第二次验证框。
        if (lastError.code === 'TURNSTILE_REQUIRED') {
          if (this._preVerifiedRecently()) {
            this._progress(0.04, 'pow');
            continue;
          }
          this._progress(0.04, 'turnstile');
          const passed = await this._ensureTurnstilePass({ force: true });
          if (passed) continue;
          break;
        }
        const hopeless = ['RATE_LIMITED', 'GATE_DESTROYED', 'FORBIDDEN'].includes(lastError.code);
        if (hopeless || attempt >= POW_MAX_ATTEMPTS) break;
        this._progress(0.02, 'pow');
        await sleep(600);
      }
    }
    const code = lastError && lastError.code === 'RATE_LIMITED' ? 'RATE_LIMITED' : 'POW_FAILED';
    throw new GateError(
      code === 'RATE_LIMITED'
        ? '安全校验请求过于频繁，请稍后再试'
        : `安全校验未通过${lastError && lastError.message ? `（${lastError.message}）` : ''}`,
      code,
      { stage: 'pow', cause: lastError, data: lastError && lastError.data, retry: code !== 'RATE_LIMITED' },
    );
  }

  async _powOnce(attempt) {
    const challengePayload = await this._request('challenge', { fp: this.fp });
    const challenge = unwrap(challengePayload);
    const challengeId = challenge.challengeId || challenge.id;
    if (!challengeId) {
      throw new GateError('挑战响应缺少 challengeId', 'POW_FAILED', { stage: 'pow', retry: true });
    }
    const difficulty = Number(challenge.difficulty) > 0
      ? Number(challenge.difficulty)
      : Number(config.pow && config.pow.difficulty) || 18;

    store.set('powDifficulty', difficulty);
    this._powStartedAt = Date.now();
    this._lastProgressAt = 0;
    this._lastProgress = 0;
    this._powDifficulty = difficulty;
    this._progress(0.05, 'pow', { difficulty });
    bus.emit(EVT.POW_START, { difficulty, challengeId, attempt });

    const solver = getPowSolver();
    if (!solver) {
      throw new GateError('PoW 求解模块不可用', 'POW_FAILED', { stage: 'pow', retry: false });
    }

    // seed 由服务端下发且必须是 ASCII；rounds 与 difficulty 都来自挑战，
    // 缺失时由 solver 回落到 config.pow。
    const rounds = Number(challenge.rounds) > 0 ? Number(challenge.rounds) : undefined;
    let solution;
    try {
      solution = await solver.fn({
        seed: challenge.seed,
        difficulty,
        ...(rounds ? { rounds } : {}),
        onProgress: (p) => this._onPowProgress(p),
        // 续期场景给个预算，避免慢设备把新 key 拖过旧 key 的有效期
        ...(this.key ? { timeoutMs: REFRESH_POW_TIMEOUT_MS } : {}),
      });
    } catch (err) {
      const solverCode = (err && err.code) || '';
      // solver 的 POW_BUSY 说明有残留任务（上一轮被放弃），先停掉再让外层重试
      if (solverCode === 'POW_BUSY' && powSolverInstance && typeof powSolverInstance.stopAll === 'function') {
        try { powSolverInstance.stopAll(); } catch { /* noop */ }
      }
      throw new GateError(
        `工作量证明计算失败：${(err && err.message) || err}`,
        'POW_FAILED',
        { stage: 'pow', cause: err, retry: true },
      );
    }

    const nonce = extractNonce(solution);
    if (nonce == null || nonce.length === 0) {
      throw new GateError('PoW 求解器未返回 nonce', 'POW_FAILED', { stage: 'pow', retry: true });
    }
    this._progress(0.9, 'pow');

    const verifyPayload = await this._request('verify', { fp: this.fp, challengeId, nonce });
    const verified = unwrap(verifyPayload);
    const powToken = verified.powToken || verified.token;
    if (!powToken || typeof powToken !== 'string') {
      throw new GateError('PoW 校验通过但未返回 powToken', 'POW_FAILED', { stage: 'pow', retry: true });
    }

    const need = needsTurnstile(verified, challenge, verifyPayload);
    this._progress(1, 'pow');
    bus.emit(EVT.POW_DONE, {
      difficulty: Number(verified.difficulty) || difficulty,
      elapsedMs: Number(verified.elapsedMs) || (Date.now() - this._powStartedAt),
      attempts: attempt,
      needTurnstile: need,
    });
    return {
      powToken,
      difficulty: Number(verified.difficulty) || difficulty,
      needTurnstile: need,
      needTurnstileReason: need ? 'pow-verify' : '',
    };
  }

  /**
   * 进度上报：节流后写 store.powProgress + 广播 EVT.POW_PROGRESS。
   * 求解器没给进度时按 hashes / 2^difficulty 反推，没给哈希率时按已耗时估算 ——
   * UI 才有「哈希率 + 预计剩余」可显示（需求硬性要求）。
   */
  _onPowProgress(payload) {
    const norm = normalizeProgress(payload);
    const now = Date.now();
    const elapsedMs = this._powStartedAt ? now - this._powStartedAt : 0;
    const difficulty = difficultyOf(this._powDifficulty) || difficultyOf(store.get('powDifficulty')) || 18;
    // 期望尝试次数 ≈ 2^difficulty；上限 45 位避免 2^64 溢出成 Infinity
    const expectedHashes = 2 ** Math.min(difficulty, 45);

    let progress = norm.progress;
    if (progress == null && norm.hashes != null) progress = norm.hashes / expectedHashes;
    if (progress == null || !Number.isFinite(progress)) progress = this._lastProgress || 0;
    progress = clamp(progress, 0, 1);

    const isFinal = progress >= 1;
    if (!isFinal && now - this._lastProgressAt < PROGRESS_THROTTLE_MS) return;
    this._lastProgressAt = now;
    this._lastProgress = progress;

    const hashes = norm.hashes != null ? norm.hashes : progress * expectedHashes;
    let hashesPerSec = norm.hashesPerSec || 0;
    if (!hashesPerSec && elapsedMs > 200 && hashes > 0) {
      hashesPerSec = (hashes / elapsedMs) * 1000;
    }
    let etaMs = norm.etaMs;
    if (etaMs == null) {
      etaMs = hashesPerSec > 0
        ? (Math.max(0, expectedHashes - hashes) / hashesPerSec) * 1000
        : null;
    }

    this._progress(progress, 'pow', {
      hashes,
      hashesPerSec: hashesPerSec > 0 ? hashesPerSec : undefined,
      etaMs: etaMs == null ? undefined : Math.max(0, etaMs),
      elapsedMs,
      difficulty,
    });
  }

  /** 统一进度出口：store 与 bus 双写，UI 订阅任一侧都能工作 */
  _progress(ratio, stage, extra = {}) {
    const value = clamp(Number(ratio) || 0, 0, 1);
    if (stage === 'pow') store.set('powProgress', value);
    bus.emit(EVT.POW_PROGRESS, { progress: value, stage, at: Date.now(), ...extra });
  }

  /**
   * 弹人机验证层，拿到一次性 token。
   * @param {string} purpose
   * @returns {Promise<{token: string, modal: {close: Function}}>}
   */
  _promptTurnstile(purpose) {
    if (this._turnstileFlight) return this._turnstileFlight;
    this._setState('turnstile');
    const action = normalizeAction(purpose);

    const task = (async () => {
      // UI 层自身抛错（DOM 异常、模板问题）也必须归一成 TURNSTILE_* 码：
      // 否则用户只会看到笼统的 GATE_ERROR，排障时无从下手。
      let modal = null;
      try {
        modal = mountTurnstileModal({ purpose: action, manager: this });
      } catch (err) {
        throw new GateError(
          `无法显示人机验证：${(err && err.message) || err}`,
          'TURNSTILE_UNAVAILABLE',
          { stage: 'turnstile', cause: err, retry: true },
        );
      }
      if (!modal) {
        throw new GateError('无法显示人机验证（页面缺少 DOM）', 'TURNSTILE_UNAVAILABLE', { stage: 'turnstile', retry: true });
      }
      try {
        const token = await modal.done;
        if (!token || typeof token !== 'string') {
          throw new GateError('人机验证未返回 token', 'TURNSTILE_FAILED', { stage: 'turnstile', retry: true });
        }
        return { token, modal };
      } catch (err) {
        try { modal.close(); } catch { /* noop */ }
        if (err instanceof GateError) throw err;
        const code = (err && err.code) || 'TURNSTILE_FAILED';
        throw new GateError(
          (err && err.message) || '人机验证未通过',
          code,
          { stage: 'turnstile', cause: err, retry: code !== 'TURNSTILE_CANCELLED' },
        );
      }
    })();

    this._turnstileFlight = task;
    task.catch(() => {}).finally(() => {
      if (this._turnstileFlight === task) this._turnstileFlight = null;
    });
    return task;
  }

  /**
   * 换 10 分钟 key。
   * @param {{powToken: string, turnstileToken: string|null, depth?: number}} params
   */
  async _createSession({ powToken, turnstileToken = null, depth = 0 }) {
    const body = { fp: this.fp, powToken };
    if (turnstileToken) body.turnstileToken = turnstileToken;
    body.action = 'gate';

    let payload;
    try {
      payload = await withTimeout(
        this._request('session', body),
        SESSION_TIMEOUT_MS + 1500,
        '建立安全通道',
      );
    } catch (err) {
      const ge = normalizeHttpError(err, 'session');
      const data = ge.data || null;
      // 403 + needTurnstile：verify 阶段没说要验证，session 阶段才要（风险分动态变化）
      if (needsTurnstile(data, data && data.error) && !turnstileToken && turnstile.isEnabled() && depth < 1) {
        bus.emit(EVT.GATE_TURNSTILE_NEEDED, { reason: 'session-403' });
        const presented = await this._promptTurnstile('gate');
        try {
          return await this._createSession({ powToken, turnstileToken: presented.token, depth: depth + 1 });
        } finally {
          try { presented.modal.close(); } catch { /* noop */ }
        }
      }
      if (ge.code === 'FINGERPRINT_MISMATCH') {
        // 指纹变了：清缓存，下次流程重新采集
        this.fp = null;
      }
      const friendly = ge.code === 'NETWORK' || ge.code === 'TIMEOUT'
        ? '无法连接验证服务，请检查网络后重试'
        : ge.message;
      throw new GateError(friendly, ge.code, { stage: 'session', cause: ge, data: ge.data, retry: ge.retry });
    }

    const data = unwrap(payload);
    const key = data.key || data.token;
    if (!key || typeof key !== 'string') {
      throw new GateError('验证服务未返回 key', 'KEY_MISSING', { stage: 'session', retry: true });
    }
    let expiresAt = Number(data.expiresAt) || 0;
    if (!expiresAt) {
      const ttl = Number(data.ttl) || Number(config.keyTtlSec) || 600;
      expiresAt = Date.now() + ttl * 1000;
    }
    return { key, expiresAt, ttlSec: Number(data.ttl) || 0 };
  }

  // -------------------------------------------------------------------------
  // 闸机端点调用（绕过 api.js 的「未就绪」守卫）
  // -------------------------------------------------------------------------

  /**
   * 优先走 core/api.js 的 gate 命名空间（它有去重/缓存/错误归一），
   * 取不到客户端时退回 core/http 直连 —— 闸机是首屏必经之路，不能因为 api.js
   * 出问题就整站卡死。两边的签名严格对齐 core/api.js 现状：
   *   config() / powChallenge(fp) / powVerify(fp, challengeId, nonce) / session(payload)
   * @param {'config'|'challenge'|'verify'|'session'} kind
   * @param {Object} body
   */
  async _request(kind, body) {
    const client = resolveApiClient();
    if (client) {
      try {
        switch (kind) {
          case 'config': return await client.gate.config();
          case 'challenge': return await client.gate.powChallenge(body.fp);
          case 'verify': return await client.gate.powVerify(body.fp, body.challengeId, body.nonce);
          case 'session': return await client.gate.session(body);
          default: break;
        }
      } catch (err) {
        throw normalizeHttpError(err, kind);
      }
    }
    try {
      return await directGateRequest(kind, body);
    } catch (err) {
      throw normalizeHttpError(err, kind);
    }
  }

  // -------------------------------------------------------------------------
  // 续期与定时器
  // -------------------------------------------------------------------------

  _scheduleRefresh() {
    this._clearRefreshTimer();
    if (this._destroyed || !this.expiresAt) return;
    const leadSec = Number(config.keyRefreshLeadSec);
    const leadMs = (Number.isFinite(leadSec) ? leadSec : 60) * 1000;
    // 至少等 1s：已经进入提前续期窗口时不要立刻递归触发
    const delay = Math.max(1000, this.expiresAt - Date.now() - leadMs);
    this._refreshTimer = setTimeout(() => {
      this._refreshTimer = null;
      this._silentRefresh('timer');
    }, delay);
    gateLog.debug(`续期定时器已排定：${Math.round(delay / 1000)}s 后`);
  }

  /**
   * 静默续期：不把 UI 打回加载态（旧 key 仍在有效期内），新 key 成功才替换。
   * 失败时不抛，交给 _onFailure 的退避重试与用户手动点。
   */
  _silentRefresh(reason) {
    if (this._destroyed || this._flight) return;
    if (this.state === 'error') return;
    gateLog.info(`静默续期（${reason}，剩余 ${Math.round(this.remainingMs() / 1000)}s）`);
    const oldKey = this.key;
    const oldExpires = this.expiresAt;
    this.boot({ force: true }).catch(() => {
      // 续期失败但旧 key 还没到期 → 回滚成 ready，页面继续可用
      if (!this.key && oldKey && oldExpires > Date.now()) {
        this.key = oldKey;
        this.expiresAt = oldExpires;
        store.patch({ keyExpiresAt: oldExpires, gateError: null });
        this._setState('ready', { expiresAt: oldExpires, restored: true });
        this._scheduleRefresh();
      }
    });
  }

  _nextRebootDelay() {
    if (this._rebootAttempt >= REBOOT_DELAYS_MS.length) return null;
    const delay = REBOOT_DELAYS_MS[this._rebootAttempt];
    this._rebootAttempt += 1;
    return delay;
  }

  _scheduleReboot(delay) {
    if (this._destroyed) return;
    this._cancelRebootTimer();
    gateLog.info(`${Math.round(delay / 1000)}s 后自动重试闸机流程`);
    this._rebootTimer = setTimeout(() => {
      this._rebootTimer = null;
      if (this._destroyed || this.state !== 'error' || this.isReady()) return;
      this._setState('idle');
      this.boot({ force: true }).catch(() => { /* 下一轮退避由 _onFailure 负责 */ });
    }, delay);
  }

  _cancelReboot() {
    this._cancelRebootTimer();
    this._rebootAttempt = 0;
  }

  _cancelRebootTimer() {
    if (this._rebootTimer) {
      clearTimeout(this._rebootTimer);
      this._rebootTimer = null;
    }
  }

  _clearRefreshTimer() {
    if (this._refreshTimer) {
      clearTimeout(this._refreshTimer);
      this._refreshTimer = null;
    }
  }

  _clearTimers() {
    this._clearRefreshTimer();
    this._cancelRebootTimer();
  }

  _clearKey() {
    this.key = null;
    this.expiresAt = 0;
    store.set('keyExpiresAt', 0);
    this._clearRefreshTimer();
  }

  // -------------------------------------------------------------------------
  // 状态与事件
  // -------------------------------------------------------------------------

  _setState(next, detail = undefined) {
    if (!GATE_STATES.includes(next)) {
      gateLog.warn(`未知闸机状态 ${next}，已忽略`);
      return;
    }
    const prev = this.state;
    if (prev === next && detail === undefined) return;
    this.state = next;
    store.set('gate', next);
    bus.emit(EVT.GATE_STATE, { prev, state: next, at: Date.now(), detail });
  }

  _listen(on) {
    if (typeof document === 'undefined') return;
    const method = on ? 'addEventListener' : 'removeEventListener';
    document[method]('visibilitychange', this._onVisibility);
    if (typeof window === 'undefined') return;
    window[method]('pagehide', this._onPageHide);
    window[method]('pageshow', this._onPageShow);
    window[method]('online', this._onOnline);
  }

  /** 回前台：定时器在后台标签页会被节流，这里补一次判断 */
  _handleVisibility() {
    if (this._destroyed || document.visibilityState !== 'visible') return;
    if (this.state === 'error' && !this._flight) {
      this._setState('idle');
      this.boot({ force: true }).catch(() => {});
      return;
    }
    if (!this.key) return;
    const leadSec = Number(config.keyRefreshLeadSec);
    const leadMs = (Number.isFinite(leadSec) ? leadSec : 60) * 1000;
    if (this.remainingMs() <= leadMs) {
      this._silentRefresh('visibilitychange');
      return;
    }
    // 快到期之外的场景：定时器可能被休眠吞掉，重新排一次
    this._scheduleRefresh();
  }

  /** 离开页面（含 bfcache）：清定时器，避免后台空转 */
  _handlePageHide() {
    this._clearTimers();
    try { turnstile.removeAll(); } catch { /* noop */ }
  }

  /** bfcache 恢复：模块实例还在，按剩余时间重新排期或立即续期 */
  _handlePageShow(event) {
    if (this._destroyed) return;
    if (event && event.persisted) gateLog.info('页面从 bfcache 恢复');
    if (!this.key) return;
    const leadSec = Number(config.keyRefreshLeadSec);
    const leadMs = (Number.isFinite(leadSec) ? leadSec : 60) * 1000;
    if (this.remainingMs() <= leadMs) this._silentRefresh('pageshow');
    else this._scheduleRefresh();
  }

  /** 网络恢复：只对网络类错误自动重来，其它错误等用户点 */
  _handleOnline() {
    if (this._destroyed) return;
    if (this.state === 'error' && !this._flight) {
      const last = store.get('gateError');
      if (last && ['NETWORK', 'TIMEOUT', 'TURNSTILE_UNAVAILABLE'].includes(last.code)) {
        gateLog.info('网络恢复，自动重试闸机流程');
        this.retry().catch(() => {});
      }
      return;
    }
    if (this.key) {
      const leadSec = Number(config.keyRefreshLeadSec);
      const leadMs = (Number.isFinite(leadSec) ? leadSec : 60) * 1000;
      if (this.remainingMs() <= leadMs) this._silentRefresh('online');
    }
  }

  // -------------------------------------------------------------------------
  // 与 api.js / 全局命名空间的接线
  // -------------------------------------------------------------------------

  /**
   * 把 provider 注入 api.js（架构 §6 要求）。
   * 用命名空间导入而不是 `import { bindGate }`：gate ↔ api 是双向依赖，
   * 命名空间对象在循环导入下依然可用，具名绑定则可能是未初始化的 TDZ。
   * provider 暴露 getExpiresAt 是因为 api.getGateState() 会读它做调试面板展示。
   */
  _bindApi() {
    if (this._boundApiReady) return;
    const binder = apiModule.bindGate;
    if (typeof binder !== 'function') {
      gateLog.warn('core/api.js 未导出 bindGate，闸机将走直连兜底');
      return;
    }
    const instance = this;
    const provider = Object.freeze({
      getKey: () => instance.getKey(),
      getFingerprint: () => instance.getFingerprint(),
      ensureReady: () => instance.ensureReady(),
      onKeyExpired: (cause) => { instance.onKeyExpired(cause); },
      getExpiresAt: () => instance.expiresAt,
      isReady: () => instance.isReady(),
      remainingMs: () => instance.remainingMs(),
    });
    try {
      binder(provider);
      this._boundApiReady = true;
      gateLog.debug('闸机 provider 已注入 api.js');
    } catch (err) {
      // api.js 构造异常时保持直连兜底，首屏仍然能过闸
      gateLog.warn(`注入 api.js 失败，改走直连：${(err && err.message) || err}`);
    }
  }

  /** 挂到 window.XINGHE.gate（架构 §4）。不覆盖已有实例，避免多入口互相踩 */
  _expose() {
    if (typeof window === 'undefined') return;
    const ns = window.XINGHE || (window.XINGHE = {});
    if (!ns.gate) ns.gate = this;
  }
}

/** 取难度位数的安全封装（store 里可能是字符串） */
function difficultyOf(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** 进程内单例 */
export const gate = new GateManager();

export default gate;
