// @module gate/turnstile
// @depends core/config,core/log
// Cloudflare Turnstile 封装：按需注入脚本、显式渲染、一次性 token 管理。
//
// 为什么不用 `?onload=xxx` 查询参数：
//   config.turnstile.script 是契约里写死的地址，改它会影响部署时的 CSP / 缓存；
//   用 <script> 自身的 load 事件 + 短轮询等价，且不会往 window 上挂全局回调名。
//
// 为什么 render() 是同步的：
//   调用方（gate/ui.js）需要在同一个 tick 里拿到 widgetId 才能做焦点管理。
//   因此约定「先 await loadTurnstile()，再 render()」；未加载时 render() 抛
//   TURNSTILE_UNAVAILABLE 而不是悄悄排队 —— 让调用方显式处理加载失败。

import { config } from '../core/config.js';
import { log } from '../core/log.js';

const tsLog = log.child('turnstile');

/** 脚本加载超时：国内网络常见 5~8s 才失败，12s 留足重试余量 */
export const LOAD_TIMEOUT_MS = 12000;
/** 单次人机验证超时：Turnstile 自身约 300s 过期，这里取 60s，超时后复位 widget 让用户重来 */
export const EXECUTE_TIMEOUT_MS = 60000;

const SCRIPT_ID = 'cf-turnstile-api';
const POLL_INTERVAL_MS = 100;

/** @type {any} 已就绪的 window.turnstile */
let api = null;
/** @type {Promise<any>|null} 加载中的 Promise（并发调用共享） */
let loadPromise = null;
/** @type {Map<any, WidgetEntry>} widgetId → 回调与容器 */
const widgets = new Map();
/** @type {WeakMap<Element, any>} 容器 → widgetId（同一容器重复 render 会抛错） */
const containerWidgets = new WeakMap();
/** @type {any} 最近一次渲染的 widgetId，reset()/remove() 省略参数时用它 */
let lastWidgetId = null;
/**
 * 远程闸机配置（/gate/config）回写的「后端是否要求人机验证」。
 * null = 尚未拿到远程配置，沿用前端默认；false = 后端明确不需要（未配 Secret）。
 * 后端是事实来源：后端不要求时前端绝不加载 CF 脚本（国内网络下载 challenges.cloudflare.com
 * 经常超时，会让人机验证白等一轮）。
 */
let remoteTurnstileRequired = null;

/**
 * @typedef {Object} WidgetEntry
 * @property {Element} container
 * @property {Object} options 传给 turnstile.render 的原始选项
 * @property {Object} callbacks 用户回调（已包 try/catch）
 * @property {string|null} token 最近一次成功拿到的 token
 */

/** 带 code 的错误：gate.js 靠 code 决定降级策略，不能只靠 message 文案 */
export class TurnstileError extends Error {
  /**
   * @param {string} message
   * @param {string} code
   * @param {{cause?: any, widgetId?: any}} [extra]
   */
  constructor(message, code = 'TURNSTILE_UNAVAILABLE', { cause = null, widgetId = null } = {}) {
    super(message);
    this.name = 'TurnstileError';
    this.code = code;
    this.cause = cause;
    this.widgetId = widgetId;
  }
}

/** Turnstile 是否在配置里启用（enabled=false 是唯一允许完全跳过人机验证的开关） */
export function isEnabled() {
  // 后端 /gate/config 明确表示不需要人机验证（未配置 Secret）时，直接跳过
  if (remoteTurnstileRequired === false) return false;
  // 还没拿到服务端配置时也不主动加载 CF 脚本：国内网络加载 challenges.cloudflare.com
  // 经常超时，一旦卡住会让「登录」停在人机验证上、请求根本发不出去。
  // 此时宁可把 token 留空交给服务端裁决（未配置 Secret 的部署会直接放行，
  // 严格模式会回 TURNSTILE_FAILED，由页面提示用户重试）。
  if (remoteTurnstileRequired === null) return false;
  return !!(config.turnstile && config.turnstile.enabled !== false && config.turnstile.siteKey);
}

/**
 * 把 /gate/config 的远程状态回写进本模块。gate.js 在闸机流水线开头调用一次，
 * 之后所有 isEnabled() 调用（login.js 的 acquireTurnstileToken / gate 自身的弹窗判断）
 * 都以后端实际配置为准。
 * @param {{turnstileRequired?:boolean, turnstileConfigured?:boolean, turnstileSiteKey?:string}|null} remote
 */
export function applyRemoteGateConfig(remote) {
  if (!remote || typeof remote !== 'object') return;
  try {
    if (remote.turnstileRequired === false) remoteTurnstileRequired = false;
    else if (remote.turnstileRequired === true) remoteTurnstileRequired = true;
  } catch {
    /* 回写失败按前端默认配置工作，不阻断闸机 */
  }
}

/**
 * 服务端是否明确要求人机验证（null = 还没拿到 /gate/config）。
 * 闸机流水线用它决定「PoW 之前要不要先过真人」。
 */
export function isRequired() {
  return remoteTurnstileRequired === true;
}

export function getSiteKey() {
  return (config.turnstile && config.turnstile.siteKey) || '';
}

/** 脚本是否已就绪（window.turnstile.render 可用） */
export function isLoaded() {
  return readApi() != null;
}

export function getLastWidgetId() {
  return lastWidgetId;
}

/** 读取并缓存 window.turnstile；Cloudflare 会在脚本执行后才挂上这个对象 */
function readApi() {
  if (api && typeof api.render === 'function') return api;
  const global = typeof window !== 'undefined' ? window.turnstile : null;
  if (global && typeof global.render === 'function') {
    api = global;
    return global;
  }
  return null;
}

/** 保证 URL 带 render=explicit，否则 Turnstile 会自动渲染页面里所有 .cf-turnstile */
function scriptUrl() {
  const fallback = 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit';
  const base = (config.turnstile && config.turnstile.script) || fallback;
  try {
    const url = new URL(base);
    if (!url.searchParams.has('render')) url.searchParams.set('render', 'explicit');
    return url.href;
  } catch {
    return base;
  }
}

/**
 * 按需注入 Turnstile 脚本。
 * @param {{timeoutMs?: number}} [options]
 * @returns {Promise<any>} 就绪的 window.turnstile
 */
export function loadTurnstile({ timeoutMs = LOAD_TIMEOUT_MS } = {}) {
  const ready = readApi();
  if (ready) return Promise.resolve(ready);
  if (loadPromise) return loadPromise;
  if (!isEnabled()) {
    return Promise.reject(new TurnstileError('Turnstile 已在配置中关闭', 'TURNSTILE_DISABLED'));
  }
  if (typeof document === 'undefined' || !document.head) {
    return Promise.reject(new TurnstileError('当前环境没有 DOM，无法加载 Turnstile', 'TURNSTILE_UNAVAILABLE'));
  }

  const startedAt = Date.now();

  loadPromise = new Promise((resolve, reject) => {
    let settled = false;
    let timer = 0;
    let pollTimer = 0;
    let scriptLoaded = false;
    /** @type {HTMLScriptElement|null} */
    let script = null;

    const unavailable = (message) => new TurnstileError(message, 'TURNSTILE_UNAVAILABLE');

    const finish = (err, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      clearInterval(pollTimer);
      if (script) {
        script.onload = null;
        script.onerror = null;
      }
      if (err) {
        // 失败后摘掉 <script>：留着的话下一次注入会被浏览器当作重复请求，
        // 而且旧标签的 onload 会在重试时才触发，造成「串台」的成功回调。
        if (script && script.parentNode) script.parentNode.removeChild(script);
        loadPromise = null;
        tsLog.error(`Turnstile 脚本加载失败：${err.message}`);
        reject(err);
        return;
      }
      tsLog.info(`Turnstile 就绪（${Date.now() - startedAt}ms）`);
      resolve(value);
    };

    /** @returns {boolean} 是否已成功就绪（true 时已调用 finish） */
    const check = () => {
      const instance = readApi();
      if (!instance) return false;
      finish(null, instance);
      return true;
    };

    // 复用页面里已存在的脚本：另一个模块可能先注入过，重复注入会拿到同一个 URL 的缓存副本，
    // 反而让两个 onload 互相覆盖。
    script = /** @type {HTMLScriptElement|null} */ (document.getElementById(SCRIPT_ID));
    if (!script) {
      script = document.createElement('script');
      script.id = SCRIPT_ID;
      script.src = scriptUrl();
      script.async = true;
      script.defer = true;
      // Rocket Loader 会异步改写脚本并打乱执行时机，导致 window.turnstile 迟迟不出现
      // （表现就是白屏/永远转圈）；Cloudflare 官方要求对该脚本显式关闭。
      script.setAttribute('data-cfasync', 'false');
      script.crossOrigin = 'anonymous';
      document.head.appendChild(script);
    }

    if (check()) return;

    pollTimer = setInterval(() => { check(); }, POLL_INTERVAL_MS);

    timer = setTimeout(() => {
      finish(unavailable(scriptLoaded
        ? 'Turnstile 脚本已加载，但 window.turnstile 未就绪'
        : `Turnstile 脚本加载超时（${timeoutMs}ms）`));
    }, timeoutMs);

    script.addEventListener('load', () => {
      scriptLoaded = true;
      check();
    }, { once: true });

    script.addEventListener('error', () => {
      finish(unavailable('Turnstile 脚本请求失败（网络被拦截或域名不可达）'));
    }, { once: true });
  });

  return loadPromise;
}

/** 把 string | Element 归一成可渲染的容器 */
function normalizeContainer(container) {
  const el = typeof container === 'string'
    ? document.querySelector(container)
    : container;
  if (!el || !(el instanceof Element)) {
    throw new TurnstileError('Turnstile 容器不是有效的 DOM 元素', 'TURNSTILE_BAD_CONTAINER');
  }
  if (!el.isConnected) {
    // Cloudflare 在容器未插入文档时 render 会返回 undefined 或抛错，提前给明确原因
    throw new TurnstileError('Turnstile 容器尚未插入文档', 'TURNSTILE_BAD_CONTAINER');
  }
  return el;
}

/** 包一层 try/catch：用户回调抛错不能把 Turnstile 的内部控制流带崩 */
function safeCall(fn, ...args) {
  if (typeof fn !== 'function') return;
  try {
    fn(...args);
  } catch (e) {
    tsLog.warn(`Turnstile 回调抛错：${e && e.message ? e.message : e}`);
  }
}

/**
 * 在容器里渲染一个 Turnstile widget。
 * 调用前必须 `await loadTurnstile()`；未就绪会抛 TURNSTILE_UNAVAILABLE。
 *
 * @param {Element|string} container
 * @param {{action?: string, theme?: string, language?: string, size?: string,
 *          appearance?: string, onSuccess?: Function, onError?: Function,
 *          onExpire?: Function, onTimeout?: Function}} [opts]
 * @returns {any} widgetId
 */
export function render(container, opts = {}) {
  if (!isEnabled()) {
    throw new TurnstileError('Turnstile 已在配置中关闭', 'TURNSTILE_DISABLED');
  }
  const instance = readApi();
  if (!instance) {
    throw new TurnstileError('Turnstile 尚未加载，请先 await loadTurnstile()', 'TURNSTILE_UNAVAILABLE');
  }
  const el = normalizeContainer(container);

  // 同一容器重复 render 会被 Cloudflare 拒绝，先摘掉旧 widget
  const existing = containerWidgets.get(el);
  if (existing != null) remove(existing);

  const {
    action = 'gate',
    theme = 'auto',
    language = 'zh-cn',
    size = 'normal',
    appearance = 'always',
    onSuccess,
    onError,
    onExpire,
    onTimeout,
  } = opts;

  /** @type {WidgetEntry} */
  const entry = {
    container: el,
    options: null,
    callbacks: { onSuccess, onError, onExpire, onTimeout },
    token: null,
  };

  const options = {
    sitekey: getSiteKey(),
    action,
    theme,
    language,
    size,
    appearance,
    // 过期后自动重新挑战，减少用户点两次的概率
    'refresh-expired': 'auto',
    callback: (token) => {
      entry.token = typeof token === 'string' ? token : null;
      safeCall(onSuccess, token);
    },
    'error-callback': (code) => {
      tsLog.warn(`Turnstile 返回错误码 ${code}`);
      entry.token = null;
      safeCall(onError, code);
    },
    'expired-callback': () => {
      entry.token = null;
      safeCall(onExpire);
    },
    'timeout-callback': () => {
      entry.token = null;
      safeCall(onTimeout);
    },
  };
  entry.options = options;

  let widgetId;
  try {
    widgetId = instance.render(el, options);
  } catch (e) {
    throw new TurnstileError(
      `无法创建人机验证组件：${e && e.message ? e.message : e}`,
      'TURNSTILE_RENDER_FAILED',
      { cause: e },
    );
  }
  if (widgetId == null) {
    throw new TurnstileError('Cloudflare 未返回 widgetId（容器可能不可见或尺寸为 0）', 'TURNSTILE_RENDER_FAILED');
  }

  widgets.set(widgetId, entry);
  containerWidgets.set(el, widgetId);
  lastWidgetId = widgetId;
  tsLog.debug(`已渲染 widget ${widgetId}（action=${action}）`);
  return widgetId;
}

/**
 * 复位 widget：清掉当前 token 并重新开始挑战。
 * 一次性 token 提交给后端之后必须调用，否则下一次拿到的是同一个已消费的 token。
 * @param {any} [widgetId] 省略时复位最近一个
 * @returns {boolean}
 */
export function reset(widgetId) {
  const id = widgetId === undefined ? lastWidgetId : widgetId;
  if (id == null) return false;
  const entry = widgets.get(id);
  if (entry) entry.token = null;
  const instance = readApi();
  if (!instance || typeof instance.reset !== 'function') return false;
  try {
    instance.reset(id);
    return true;
  } catch (e) {
    tsLog.warn(`复位 widget ${id} 失败：${e && e.message ? e.message : e}`);
    return false;
  }
}

/**
 * 移除 widget 并断开回调。
 * @param {any} [widgetId] 省略时移除最近一个
 * @returns {boolean}
 */
export function remove(widgetId) {
  const id = widgetId === undefined ? lastWidgetId : widgetId;
  if (id == null) return false;
  const entry = widgets.get(id);
  const instance = readApi();
  if (instance && typeof instance.remove === 'function') {
    try {
      instance.remove(id);
    } catch (e) {
      // 容器已被外部清空时 Cloudflare 会抛错，属于预期内，降级为 debug
      tsLog.debug(`移除 widget ${id} 时抛错（可忽略）：${e && e.message ? e.message : e}`);
    }
  }
  widgets.delete(id);
  if (entry) {
    containerWidgets.delete(entry.container);
    if (entry.container && entry.container.childElementCount === 0) {
      // Cloudflare 有时留下一个空的 iframe 包裹层，清掉避免布局占位
      try { entry.container.replaceChildren(); } catch { /* noop */ }
    }
  }
  if (lastWidgetId === id) lastWidgetId = null;
  return true;
}

/** 页面卸载 / 模块销毁时统一清理 */
export function removeAll() {
  const ids = Array.from(widgets.keys());
  for (const id of ids) remove(id);
  lastWidgetId = null;
}

/** 读取某个 widget 当前持有的 token（调试与「已通过就不再弹」判断用） */
export function getToken(widgetId) {
  const id = widgetId === undefined ? lastWidgetId : widgetId;
  const entry = widgets.get(id);
  return entry ? entry.token : null;
}

/**
 * 渲染 + 等待用户完成挑战，返回一次性 token。
 *
 * 注意：token 只消费一次。调用方提交给后端之后要自己调用 reset()/remove()；
 * 这里刻意不自动复位，因为复位时机必须晚于服务端校验（否则可能出现
 * 「token 在提交前就被 Cloudflare 作废」的竞态）。
 *
 * @param {Element|string} container
 * @param {{action?: string, timeoutMs?: number, signal?: AbortSignal, onWidget?: (id:any)=>void} &
 *          Record<string, any>} [opts]
 * @returns {Promise<string>}
 */
export async function execute(container, opts = {}) {
  const {
    timeoutMs = EXECUTE_TIMEOUT_MS,
    signal = null,
    onWidget = null,
    ...renderOpts
  } = opts;

  if (signal && signal.aborted) {
    throw new TurnstileError('人机验证已取消', 'TURNSTILE_ABORTED');
  }

  await loadTurnstile();

  return new Promise((resolve, reject) => {
    let settled = false;
    let widgetId = null;
    let timer = 0;

    const cleanup = () => {
      clearTimeout(timer);
      if (signal) signal.removeEventListener('abort', onAbort);
    };

    const settle = (err, token) => {
      if (settled) return;
      settled = true;
      cleanup();
      if (err) {
        // 超时/取消后把 widget 复位：用户点「重试」时能立刻再挑战一次，
        // 而不是卡在一个已经废掉的 widget 上。
        if (widgetId != null) reset(widgetId);
        reject(err);
        return;
      }
      resolve(token);
    };

    const onAbort = () => {
      settle(new TurnstileError('人机验证已取消', 'TURNSTILE_ABORTED', { widgetId }));
    };

    timer = setTimeout(() => {
      settle(new TurnstileError(
        `人机验证超时（${Math.round(timeoutMs / 1000)} 秒）`,
        'TURNSTILE_TIMEOUT',
        { widgetId },
      ));
    }, timeoutMs);

    if (signal) signal.addEventListener('abort', onAbort, { once: true });

    try {
      widgetId = render(container, {
        ...renderOpts,
        onSuccess: (token) => {
          safeCall(renderOpts.onSuccess, token);
          if (typeof token !== 'string' || token.length === 0) {
            settle(new TurnstileError('人机验证未返回有效 token', 'TURNSTILE_FAILED', { widgetId }));
            return;
          }
          settle(null, token);
        },
        onError: (code) => {
          safeCall(renderOpts.onError, code);
          settle(new TurnstileError(`人机验证失败（错误码 ${code}）`, 'TURNSTILE_FAILED', { widgetId }));
        },
        onExpire: () => {
          safeCall(renderOpts.onExpire);
          settle(new TurnstileError('人机验证已过期，请重新验证', 'TURNSTILE_EXPIRED', { widgetId }));
        },
        onTimeout: () => {
          safeCall(renderOpts.onTimeout);
          settle(new TurnstileError('人机验证超时，请重试', 'TURNSTILE_TIMEOUT', { widgetId }));
        },
      });
      if (typeof onWidget === 'function') {
        try {
          onWidget(widgetId);
        } catch (e) {
          tsLog.warn(`onWidget 回调抛错：${e && e.message ? e.message : e}`);
        }
      }
    } catch (e) {
      settle(e instanceof TurnstileError
        ? e
        : new TurnstileError(
          e && e.message ? e.message : '无法创建人机验证组件',
          'TURNSTILE_UNAVAILABLE',
          { cause: e },
        ));
    }
  });
}

/** 调试/测试用：清空内部状态，让下一次 loadTurnstile 重新注入脚本 */
export function __resetForTest() {
  removeAll();
  api = null;
  loadPromise = null;
  const script = typeof document !== 'undefined' ? document.getElementById(SCRIPT_ID) : null;
  if (script && script.parentNode) script.parentNode.removeChild(script);
}

export default {
  TurnstileError,
  LOAD_TIMEOUT_MS,
  EXECUTE_TIMEOUT_MS,
  isEnabled,
  isLoaded,
  getSiteKey,
  getLastWidgetId,
  getToken,
  loadTurnstile,
  render,
  reset,
  remove,
  removeAll,
  execute,
};
