// @module status/status-app
// @depends core/api,core/bus,core/config,core/dom,core/format,core/icons,core/log,core/store,core/theme,core/ui,core/utils,gate/gate,gate/ui
//
// 状态总览页入口（web/status/index.html 只加载这一个 module）。
//
// 启动顺序是硬约束，改之前先想清楚代价：
//   主题 → 闸机 UI（DEMO 角标 + 全屏遮罩）→ 订阅闸机事件 → 闸机静默启动
//        → 骨架屏 → 业务模块 init → 顶部按钮接线 → 轮询控制 → 数据加载
//
// 五条不能违反的原则：
//  1. **首屏不等闸机**。gate.boot() 绝不 await：指纹采集（canvas/webgl/audio）+ PoW 会占满
//     主线程数秒，串行等待的结果是白屏。先出骨架，数据后填。
//  2. **先订阅再启动**。GateManager 一开跑就连续发 GATE_STATE，晚订阅会漏掉最早的迁移，
//     遮罩会一直停在「正在启动」。
//  3. **数据只由本文件加载一次**。/status/summary 是本页所有区块的共同输入：overview / groups /
//     incidents / maintenance 都是「渲染器」，共享 store.status + EVT.STATUS_UPDATED 这一份快照。
//     否则四个模块各打一遍接口，既浪费带宽也容易撞上后端 300 次/分钟/IP 的限流。
//  4. **模块可缺失**。业务模块由其它子智能体并行开发，本文件用动态 import + 容错解析：
//     缺文件、缺导出、init 抛错都只让「那一块」降级，绝不能让整页脚本挂掉。
//  5. **暂停轮询有两层**。既通知 poller 模块停表，也在数据层拦截隐藏标签页的请求 ——
//     后者不依赖任何模块的实现细节，是真正兜底的那一层。

import { config, refreshSiteMeta } from '../core/config.js';
import { bus, EVT } from '../core/bus.js';
import { store } from '../core/store.js';
import { log } from '../core/log.js';
import { $, $$, h, domReady, setText } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { statusText } from '../core/format.js';
import { withTimeout, clamp } from '../core/utils.js';
import { initTheme, getTheme, getResolvedTheme } from '../core/theme.js';
import { toast, modal } from '../core/ui.js';
import { api } from '../core/api.js';
import { gate } from '../gate/gate.js';
import { mountDemoBadge, mountGateOverlay } from '../gate/ui.js';

const appLog = log.child('status');

/* ============================================================================
 * 版本 / 环境
 * ========================================================================== */

/** 前端包版本，仅用于排障时确认线上跑的是哪一版（与后端 apiVersion 无关） */
const APP_VERSION = '1.0.0';

/**
 * 构建时间。源码里不写死真实时间（否则每次打包都要改源码）：
 * 打包脚本可注入 window.__XINGHE_BUILD__.time，或在 HTML 里写 <meta name="xinghe-build">。
 * 两者都没有时回落 'dev'，一眼就能看出这是没走打包的产物。
 */
function readBuildTime() {
  try {
    const injected = typeof window !== 'undefined' ? window.__XINGHE_BUILD__ : null;
    if (injected && typeof injected.time === 'string' && injected.time) return injected.time;
    const meta = typeof document !== 'undefined' ? document.querySelector('meta[name="xinghe-build"]') : null;
    const content = meta ? meta.getAttribute('content') : '';
    return content || 'dev';
  } catch {
    return 'dev';
  }
}

const BUILD_TIME = readBuildTime();

/** core/bus.js 还没有 GATE_FAIL 常量；与 gate.js、gate/ui.js 用同一个兜底字符串 */
const EVT_GATE_FAIL = EVT.GATE_FAIL || 'gate:fail';

/** 等闸机的上限：超过这个时间就当作「安全通道建立失败」，否则骨架会无限转下去 */
const GATE_WAIT_MS = 20000;
/** 同一错误在该窗口内只完整记一次，防止循环抛错把 400 条日志缓冲刷满 */
const ERROR_DEDUPE_MS = 5000;
const MAX_ERROR_BUCKETS = 40;
/** 轮询间隔的合理区间：低于 5s 打后端，高于 5min 用户会觉得页面「死了」 */
const POLL_MIN_MS = 5000;
const POLL_MAX_MS = 300000;

/** 组件状态枚举（docs/STATUS-MODEL.md §1），用于兜底校验后端返回值 */
const STATUS_VALUES = Object.freeze([
  'operational',
  'degraded_performance',
  'partial_outage',
  'major_outage',
  'under_maintenance',
]);
const STATUS_SET = new Set(STATUS_VALUES);

/* ============================================================================
 * 页面选择器
 *
 * 状态页 HTML 由另一个子智能体并行开发，本文件不能假设某个类名一定存在，
 * 所以每个挂载点都给一串候选，按优先级取第一个命中的：
 *   - data-role / data-action 是契约属性（谁写 HTML 都该带上）；
 *   - 其次是 status.css 里已经定死的 BEM 类名（.status-toolbar / .status-skeleton ...）；
 *   - 最后才是通用标签（main）。
 * ========================================================================== */

const SEL = Object.freeze({
  host: ['[data-role="status-main"]', '.status-layout__main', '[data-role="status-layout"]', 'main', '#main'],
  banner: ['[data-role="status-banner"]', '[data-status-banner]', '#status-banner'],
  skeleton: ['[data-role="status-skeleton"]', '.status-skeleton', '#status-skeleton'],
  toolbar: ['[data-role="status-toolbar"]', '.status-toolbar', '.status-hero__actions'],
  refresh: ['[data-action="refresh"]', '[data-role="status-refresh"]', '[data-refresh]', '#status-refresh'],
  subscribe: ['[data-action="subscribe"]', '[data-role="status-subscribe"]', '[data-subscribe]', '#status-subscribe'],
});

/**
 * 业务模块表。
 *
 * 约定（并行开发的其它模块按这个写就能被本文件接管）：
 *   - 文件位置 `web/js/status/<id>.js`；
 *   - 导出 `init(ctx)`（也接受 mount / setup / init<驼峰id> / default）；
 *   - 可以返回句柄 `{ refresh?, destroy?, pause?, resume?, start?, stop? }`；
 *     refresh 会被「刷新」按钮与首轮闸机就绪复用，pause/resume 用于隐藏标签页时停表；
 *   - 模块自己守卫根节点，页面里没有这块内容就自己跳过。
 *
 * `hooks` 只用于把候选挂载点通过 ctx.els 传过去（方便模块省掉一次 querySelector），
 * 不作为「要不要加载」的门槛 —— 靠选择器猜模块行为反而容易漏加载。
 */
const MODULE_DEFS = Object.freeze([
  {
    id: 'overview',
    label: '总览',
    hooks: ['[data-block="overview"]', '[data-role="status-overview"]', '#status-overview'],
  },
  {
    id: 'groups',
    label: '服务分组',
    hooks: ['[data-block="groups"]', '[data-role="status-groups"]', '#status-groups', '[data-block="components"]'],
  },
  {
    id: 'incidents',
    label: '事件',
    hooks: ['[data-block="incidents"]', '[data-role="status-incidents"]', '#status-incidents'],
  },
  {
    id: 'maintenance',
    label: '维护',
    hooks: ['[data-block="maintenance"]', '[data-role="status-maintenance"]', '#status-maintenance'],
  },
  // poller 没有 DOM：它只负责按 config.poll 的节奏触发刷新
  { id: 'poller', label: '轮询', hooks: [] },
]);

/* ============================================================================
 * 运行时状态
 * ========================================================================== */

const runtime = {
  startedAt: Date.now(),
  /** @type {'idle'|'loading'|'ready'|'demo'|'stale'|'error'} */
  phase: 'idle',
  errors: 0,
  /** @type {{at:number, context:string, name:string, message:string, code:string}|null} */
  lastError: null,
  /** @type {{at:number, durationMs:number, ok:boolean, demo:boolean, error:any, modules:any[]}|null} */
  lastRefresh: null,
  /** @type {Map<string, {count:number, at:number}>} */
  errorBuckets: new Map(),
};

/** 共享数据源的状态机；getState()、骨架与错误态都读它 */
const summaryState = {
  /** @type {'idle'|'loading'|'ready'|'error'} */
  status: 'idle',
  at: 0,
  demo: false,
  /** @type {{code:string, message:string, at:number}|null} */
  error: null,
};

/** 最近一次成功的数据。失败时**不清空** —— 页面要保留旧数据，不能因为一次抖动变成白板 */
let summaryData = null;
/** 当前展示的是否为 demo-data.js 的离线快照 */
let summaryDemo = false;
/** @type {Promise<any>|null} 同一时刻只允许一条 summary 请求 */
let summaryInflight = null;
/** @type {Promise<any>|null} */
let refreshInflight = null;
/** 本轮刷新进行中被用户手动点击过（收尾时据此补 toast 与按钮复位） */
let pendingManual = false;
/** @type {Promise<void>|null} */
let bootPromise = null;

/** @type {Map<string, {id:string, state:'ready'|'missing'|'error', mod:any, handle:any, els:HTMLElement[], refresh:Function|null, error:string|null}>} */
const moduleRecords = new Map();

/** 闸机就绪等待（失败要 reject，否则数据层会永远 pending） */
let gateReadyPromise = null;
/** @type {{resolve:Function, reject:Function}|null} */
let gateReadySettle = null;
/** 闸机就绪后才跑的任务（模块注册的 + 本文件自己的） */
const gateQueue = [];
/** 首次就绪才拉数据；续期也会发 ready，不能重复拉 */
let firstReadyHandled = false;
/** 闸机进 error 时只处理一次（GATE_STATE 与 GATE_FAIL 会先后到达） */
let gateFailed = false;

/** 轮询控制 */
const pollState = {
  /** @type {'module'|'builtin'} 由 poller 模块负责，还是本文件兜底 */
  mode: 'builtin',
  paused: false,
  /** @type {number|null} */
  timer: null,
};

/** DOM 句柄（懒创建，页面已有同类节点时复用） */
let hostEl = null;
let alertsEl = null;
let bannerEl = null;
let demoNoteEl = null;
let emptyEl = null;
let skeletonEl = null;
let skeletonOwned = false;
let bannerDismissed = false;
/** @type {HTMLElement[]} */
let refreshButtons = [];
/** @type {{isOpen:Function, close:Function}|null} */
let subscribeModal = null;

/* ============================================================================
 * 小工具
 * ========================================================================== */

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function isPageHidden() {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

/** 按候选选择器取第一个命中元素（非法选择器只记调试日志，不抛） */
function firstMatch(selectors) {
  for (const sel of selectors) {
    try {
      const el = $(sel);
      if (el) return el;
    } catch (err) {
      appLog.debug(`选择器无效，已跳过：${sel}`, err);
    }
  }
  return null;
}

/** 按候选选择器取全部命中元素（去重，保持文档顺序） */
function matchAll(selectors) {
  const out = [];
  for (const sel of selectors) {
    try {
      for (const el of $$(sel)) if (!out.includes(el)) out.push(el);
    } catch (err) {
      appLog.debug(`选择器无效，已跳过：${sel}`, err);
    }
  }
  return out;
}

function findEls(hooks) {
  return matchAll(hooks);
}

/** 任意异常 → 可序列化的错误信息（getState / 横幅 / 日志共用同一份口径） */
function toErrorInfo(err) {
  const message = (err && err.message) || String(err || '未知错误');
  let code = (err && typeof err.code === 'string' && err.code) || '';
  if (!code) code = /超时/.test(message) ? 'TIMEOUT' : 'INTERNAL';
  return { code, message, at: Date.now() };
}

/** 把技术错误翻译成用户能看懂的一句话（不把服务端文案直接怼给用户） */
function friendlyError(input) {
  const code = (input && input.code) || '';
  switch (code) {
    case 'GATE_NOT_READY':
      return '安全通道尚未建立，请稍候重试。';
    case 'GATE_ERROR':
    case 'POW_FAILED':
    case 'FINGERPRINT_FAILED':
    case 'TURNSTILE_FAILED':
      return '安全校验未通过，请点击重试。';
    case 'NETWORK':
      return '网络连接失败，请检查网络后重试。';
    case 'TIMEOUT':
      return '请求超时，请稍后重试。';
    case 'RATE_LIMITED':
      return '请求过于频繁，请等一分钟再试。';
    case 'NOT_FOUND':
      return '状态接口暂不可用（404）。';
    case 'BAD_REQUEST':
      return '状态接口返回了无法识别的数据。';
    default:
      return (input && input.message) || '未知错误，请稍后重试。';
  }
}

function setPhase(next) {
  if (runtime.phase === next) return;
  runtime.phase = next;
  try {
    store.set('statusPhase', next);
    if (typeof document !== 'undefined' && document.documentElement) {
      document.documentElement.dataset.statusPhase = next;
    }
  } catch (err) {
    appLog.debug('写入页面阶段失败', err);
  }
}

function pollIntervalMs() {
  const raw = config.poll ? Number(config.poll.statusMs) : NaN;
  return clamp(Number.isFinite(raw) && raw > 0 ? raw : 30000, POLL_MIN_MS, POLL_MAX_MS);
}

/* ============================================================================
 * 全局错误兜底
 * ========================================================================== */

/** 同一错误的归并键：只按「类型 + 文案」，行号会随改动漂移，不适合当键 */
function errorBucketKey(err) {
  return `${(err && err.name) || 'Error'}:${(err && err.message) || String(err)}`;
}

/** @returns {boolean} true 表示值得完整记一条日志 */
function shouldRecordError(err) {
  runtime.errors += 1;
  runtime.lastError = {
    at: Date.now(),
    context: runtime.lastError ? runtime.lastError.context : '',
    name: (err && err.name) || 'Error',
    message: (err && err.message) || String(err),
    code: (err && err.code) || '',
  };

  const key = errorBucketKey(err);
  const now = Date.now();
  const prev = runtime.errorBuckets.get(key);
  if (prev && now - prev.at < ERROR_DEDUPE_MS) {
    prev.count += 1;
    prev.at = now;
    return false;
  }
  if (runtime.errorBuckets.size >= MAX_ERROR_BUCKETS) {
    // 只清最旧的一半：全清会让仍在循环的错误立刻重新刷屏
    const entries = Array.from(runtime.errorBuckets.entries()).sort((a, b) => a[1].at - b[1].at);
    for (const [k] of entries.slice(0, Math.ceil(entries.length / 2))) runtime.errorBuckets.delete(k);
  }
  runtime.errorBuckets.set(key, { count: 1, at: now });
  return true;
}

function handleError(err, context) {
  const error = err instanceof Error ? err : new Error(typeof err === 'string' ? err : String(err));
  const worth = shouldRecordError(error);
  if (runtime.lastError) runtime.lastError.context = context;
  if (!worth) return;
  appLog.error(`${context}：${error.message}`, {
    name: error.name,
    code: typeof error.code === 'string' ? error.code : '',
    stack: (error.stack || '').split('\n').slice(0, 6).join('\n'),
  });
}

/**
 * 装全局兜底。用 addEventListener 而不是 window.onerror：
 * 后者是赋值语义，会顶掉页面上别的脚本（例如后台注入的监控）已经挂好的处理器。
 */
function installErrorHandlers() {
  if (typeof window === 'undefined' || window.__XINGHE_STATUS_ERRORS__) return;
  window.__XINGHE_STATUS_ERRORS__ = true;

  window.addEventListener('error', (event) => {
    const err = event.error instanceof Error
      ? event.error
      : new Error(String(event.message || '未知脚本错误'));
    handleError(err, `未捕获异常 ${event.filename || 'inline'}:${event.lineno || 0}`);
  });

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    const err = reason instanceof Error
      ? reason
      : new Error(typeof reason === 'string' ? reason : '未处理的 Promise 拒绝');
    handleError(err, '未处理的 Promise 拒绝');
  });
}

/* ============================================================================
 * 闸机接线
 * ========================================================================== */

function gateReady() {
  if (gate.isReady()) return Promise.resolve();
  if (gateReadyPromise) return gateReadyPromise;
  gateReadyPromise = new Promise((resolve, reject) => {
    gateReadySettle = { resolve, reject };
  });
  // 超时后调用方会放弃等待，这里先挂空 catch 防止 UnhandledRejection
  gateReadyPromise.catch(() => {});
  return gateReadyPromise;
}

function settleGateReady() {
  if (!gateReadySettle) return;
  const { resolve } = gateReadySettle;
  gateReadySettle = null;
  resolve();
}

function settleGateFailed(err) {
  if (!gateReadySettle) return;
  const { reject } = gateReadySettle;
  gateReadySettle = null;
  // 置空，让用户重试成功后 gateReady() 能开一条新的等待；
  // 已经拿着旧 Promise 的调用方收到 reject —— 那正是「这一轮失败了」的正确语义。
  gateReadyPromise = null;
  reject(err instanceof Error ? err : new Error('安全通道建立失败'));
}

/**
 * 注册「闸机就绪后再跑」的任务。已就绪则立即执行，
 * 避免模块在 ready 之后才 init 的极端情况漏掉。
 */
function whenGateReady(fn, label = 'task') {
  if (typeof fn !== 'function') return;
  if (gate.isReady()) {
    runGateTask(fn, label);
    return;
  }
  gateQueue.push({ fn, label });
}

function runGateTask(fn, label) {
  try {
    const out = fn();
    // 任务可能同步返回 undefined（没写 return 的刷新），不能直接 .catch
    if (out && typeof out.then === 'function') {
      out.catch((err) => handleError(err, `闸机就绪任务「${label}」`));
    }
  } catch (err) {
    handleError(err, `闸机就绪任务「${label}」`);
  }
}

function flushGateQueue() {
  const queued = gateQueue.splice(0, gateQueue.length);
  for (const item of queued) runGateTask(item.fn, item.label);
}

/** 挂载闸机 UI。顺序有讲究：遮罩必须在 boot() 之前挂好，否则会漏掉最早的几个阶段 */
function mountGateUi() {
  // DEMO 角标：STATUS-MODEL §8 要求任何页面都不能漏，放最前面
  try {
    mountDemoBadge();
  } catch (err) {
    appLog.warn('DEMO 角标挂载失败', err);
  }
  try {
    mountGateOverlay({ manager: gate });
  } catch (err) {
    appLog.warn('闸机遮罩挂载失败', err);
  }
}

function subscribeGate() {
  bus.on(EVT.GATE_STATE, (payload) => {
    if (!payload || !payload.state) return;
    if (payload.state === 'ready') onGateReady(payload);
    else if (payload.state === 'error') onGateError(store.get('gateError'));
  });

  // 失败事件与 state=error 会先后到达，onGateError 内部做了幂等
  bus.on(EVT_GATE_FAIL, (err) => onGateError(err));
}

function onGateReady(payload) {
  gateFailed = false;
  settleGateReady();
  flushGateQueue();

  // 续期成功也会发 ready：只补数据，不再重跑首轮逻辑
  if (firstReadyHandled) return;
  firstReadyHandled = true;

  appLog.info('闸机就绪，开始加载状态数据', { elapsedMs: payload && payload.elapsedMs });

  // bootstrap 的 loadSummary 已经在等 gateReady()，此时它已被放行；
  // 只有「闸机先就绪、数据还没开始拉」的极端时序才需要在这里补一次。
  if (summaryState.status !== 'ready' && summaryState.status !== 'loading') {
    loadSummary().catch(() => { /* 失败已由横幅与日志呈现 */ });
  }

  // 各模块的首轮数据（事件全量列表、分组历史等都要 key）
  refreshModules({ force: false, reason: 'gate-ready' }).catch(() => {});
}

function onGateError(detail) {
  if (gateFailed) return;
  gateFailed = true;
  const code = (detail && detail.code) || 'GATE_ERROR';
  settleGateFailed(Object.assign(new Error('安全校验未通过'), { code }));
  appLog.warn(`闸机未就绪，状态数据暂时拿不到：${code}`);
}

/**
 * 静默启动闸机。
 * 不 await，并且推迟到首帧之后：指纹采集是同步重活，和首屏渲染抢主线程会直接拖垮 FCP。
 */
function startGate() {
  const run = () => {
    try {
      // boot() 内部已消化 rejection（_start 里挂了 catch），这里再兜一层只为日志可读
      Promise.resolve(gate.boot()).catch((err) => {
        appLog.warn(`闸机启动未完成：${(err && err.code) || ''} ${(err && err.message) || ''}`);
      });
    } catch (err) {
      handleError(err, '闸机启动');
    }
  };

  if (typeof requestAnimationFrame === 'function') {
    // 双 rAF ≈ 首帧绘制之后，与 gate/ui.js 里遮罩的插入时机保持一致
    requestAnimationFrame(() => requestAnimationFrame(run));
  } else {
    setTimeout(run, 16);
  }
}

/* ============================================================================
 * DOM：主区 / 提示条 / 骨架屏 / 空状态
 * ========================================================================== */

function resolveHost() {
  if (hostEl && hostEl.isConnected) return hostEl;
  if (typeof document === 'undefined' || !document.body) return null;
  hostEl = firstMatch(SEL.host) || document.body;
  return hostEl;
}

/** 顶部提示容器：横幅与离线快照说明都放这里，保证它们永远排在最前面 */
function resolveAlertsHost() {
  if (alertsEl && alertsEl.isConnected) return alertsEl;

  // 页面自带横幅槽位时直接复用，避免出现「两个红条」
  const existing = firstMatch(SEL.banner);
  if (existing) {
    alertsEl = existing;
    return alertsEl;
  }

  alertsEl = h('div', {
    class: 'status-alerts',
    'data-role': 'status-alerts',
    // 只写布局，不写颜色：颜色一律来自 status.css 的 .status-note--error / --demo
    style: { display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)', minWidth: '0' },
  });

  const host = resolveHost();
  if (host) host.insertBefore(alertsEl, host.firstChild);
  else if (document.body) document.body.appendChild(alertsEl);
  return alertsEl;
}

function buildErrorBanner() {
  const messageEl = h('span', {
    'data-role': 'error-message',
    style: { fontSize: 'var(--fs-sm)', color: 'var(--text-muted)' },
  });

  const retryBtn = h('button', {
    type: 'button',
    class: 'btn btn-outline btn-sm status-btn',
    'data-role': 'banner-retry',
  }, [icon('refresh-cw', { size: 15 }), '重试']);

  const closeBtn = h('button', {
    type: 'button',
    class: 'btn btn-ghost btn-sm status-btn',
    'aria-label': '关闭错误提示',
    title: '关闭提示',
  }, [icon('x', { size: 15 })]);

  const textWrap = h('div', {
    style: {
      flex: '1 1 auto',
      minWidth: '0',
      display: 'flex',
      flexDirection: 'column',
      gap: 'var(--sp-1)',
    },
  }, [
    h('strong', { text: '状态数据暂时无法更新' }),
    messageEl,
  ]);

  const actions = h('div', {
    style: { display: 'flex', flexWrap: 'wrap', gap: 'var(--sp-2)', flex: '0 0 auto' },
  }, [retryBtn, closeBtn]);

  const el = h('div', {
    class: 'status-note status-note--error',
    'data-role': 'status-error',
    // role=alert 本身就是 assertive live region，不再重复写 aria-live
    role: 'alert',
  }, [icon('alert-triangle', { size: 16 }), textWrap, actions]);

  // 不在这里判断「是否正在刷新」：refresh() 自己会合并并发调用，
  // 并把「手动」语义补到进行中的那一轮。
  retryBtn.addEventListener('click', () => {
    refresh({ force: true, manual: true });
  });
  closeBtn.addEventListener('click', () => {
    bannerDismissed = true;
    el.hidden = true;
  });

  return el;
}

/**
 * 显示顶部错误横幅。
 * @param {any} err 原始异常或 { code, message }
 * @param {{force?:boolean}} [options] force=true 时忽略用户此前的关闭动作（手动刷新用）
 */
function showErrorBanner(err, { force = false } = {}) {
  if (bannerDismissed && !force) return;
  bannerDismissed = false;

  const host = resolveAlertsHost();
  if (!bannerEl || !bannerEl.isConnected) {
    bannerEl = buildErrorBanner();
    if (host) host.appendChild(bannerEl);
    else if (document.body) document.body.appendChild(bannerEl);
  }
  setText(bannerEl.querySelector('[data-role="error-message"]'), friendlyError(err));
  bannerEl.hidden = false;
  // 不抢焦点：用户可能正停留在页面别处，读屏由 role=alert 负责播报
  bannerEl.setAttribute('data-error-code', String((err && err.code) || 'INTERNAL'));
}

function hideErrorBanner() {
  bannerDismissed = false;
  if (bannerEl && bannerEl.isConnected) bannerEl.hidden = true;
}

function buildDemoNote() {
  const detailEl = h('span', {
    class: 'text-muted',
    'data-role': 'demo-detail',
    style: { fontSize: 'var(--fs-xs)' },
  });

  const retryBtn = h('button', {
    type: 'button',
    class: 'btn btn-outline btn-sm status-btn',
    'data-role': 'demo-retry',
  }, [icon('refresh-cw', { size: 15 }), '重试真实数据']);

  const el = h('div', {
    class: 'status-note status-note--demo',
    'data-role': 'status-demo',
    role: 'note',
  }, [
    icon('info', { size: 16 }),
    h('div', {
      style: {
        flex: '1 1 auto',
        minWidth: '0',
        display: 'flex',
        flexDirection: 'column',
        gap: 'var(--sp-1)',
      },
    }, [
      h('div', {
        style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--sp-2)' },
      }, [
        h('span', { class: 'badge badge-warn', text: '离线快照' }),
        h('span', { text: '后端接口暂不可达，当前展示内置示例数据。' }),
      ]),
      detailEl,
    ]),
    h('div', {
      style: { display: 'flex', flexWrap: 'wrap', gap: 'var(--sp-2)', flex: '0 0 auto' },
    }, [retryBtn]),
  ]);

  retryBtn.addEventListener('click', () => {
    refresh({ force: true, manual: true });
  });

  return el;
}

function showDemoNote(cause) {
  const host = resolveAlertsHost();
  if (!demoNoteEl || !demoNoteEl.isConnected) {
    demoNoteEl = buildDemoNote();
    if (host) host.appendChild(demoNoteEl);
    else if (document.body) document.body.appendChild(demoNoteEl);
  }
  const detail = demoNoteEl.querySelector('[data-role="demo-detail"]');
  setText(detail, cause
    ? `原因：${friendlyError(cause)}`
    : '数据由本地内置快照生成，仅用于界面占位。');
  demoNoteEl.hidden = false;
}

function hideDemoNote() {
  if (demoNoteEl && demoNoteEl.isConnected) demoNoteEl.hidden = true;
}

function buildSkeleton() {
  const bar = (mod) => h('div', {
    class: `status-skeleton__bar status-skeleton__bar--${mod}`,
    'aria-hidden': 'true',
  });
  const row = (...children) => h('div', { class: 'status-skeleton__row', 'aria-hidden': 'true' }, children);
  const card = (...children) => h('div', { class: 'status-skeleton__card', 'aria-hidden': 'true' }, children);

  return h('div', {
    class: 'status-skeleton',
    'data-role': 'status-skeleton',
    'aria-busy': 'true',
    'aria-label': '状态数据加载中',
  }, [
    // 占位块本身 aria-hidden，没有这句读屏用户听到的是一片空白
    h('span', { class: 'sr-only', text: '状态数据加载中，请稍候' }),
    // hero 只有尺寸没有底色，配合 components.css 的 .skeleton 才有微光
    h('div', { class: 'status-skeleton__hero skeleton', 'aria-hidden': 'true' }),
    card(
      row(bar('title'), h('div', { class: 'status-skeleton__spacer' }), bar('pill')),
      row(bar('line')),
      row(bar('line'), bar('short')),
    ),
    card(
      row(bar('title'), h('div', { class: 'status-skeleton__spacer' }), bar('pill')),
      row(bar('bars')),
      row(bar('line'), bar('short')),
    ),
  ]);
}

/** 铺骨架。页面自带 [data-role="status-skeleton"] 时只负责显示，不重复造节点 */
function paintSkeleton() {
  if (skeletonEl && skeletonEl.isConnected) return skeletonEl;

  const existing = firstMatch(SEL.skeleton);
  if (existing) {
    existing.hidden = false;
    existing.setAttribute('aria-busy', 'true');
    skeletonEl = existing;
    skeletonOwned = false;
    return skeletonEl;
  }

  const node = buildSkeleton();
  const host = resolveHost();
  if (host) {
    const before = alertsEl && alertsEl.isConnected && alertsEl.parentNode === host
      ? alertsEl.nextSibling
      : host.firstChild;
    host.insertBefore(node, before);
  } else if (document.body) {
    document.body.appendChild(node);
  }
  skeletonEl = node;
  skeletonOwned = true;
  return node;
}

function clearSkeleton() {
  const el = skeletonEl;
  skeletonEl = null;
  if (!el || !el.isConnected) return;
  el.removeAttribute('aria-busy');
  // 自己造的节点直接删；页面自带的只隐藏，别替别人做主删 DOM
  if (skeletonOwned) el.remove();
  else el.hidden = true;
  skeletonOwned = false;
}

/** 一条数据都没有时的空状态（有旧数据时不显示，避免「数据还在却提示没有数据」） */
function renderEmptyState(err) {
  removeEmptyState();
  const node = h('div', {
    class: 'status-empty',
    'data-role': 'status-empty',
    role: 'status',
  }, [
    h('span', { class: 'status-empty__icon', 'aria-hidden': 'true' }, [icon('wifi-off', { size: 20 })]),
    h('p', { class: 'status-empty__title', text: '状态数据暂时不可用' }),
    h('p', { class: 'status-empty__text', text: friendlyError(err) }),
    h('div', { style: { marginTop: 'var(--sp-2)' } }, [
      h('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm status-btn',
        'data-role': 'empty-retry',
        onclick: () => { refresh({ force: true, manual: true }); },
      }, [icon('refresh-cw', { size: 15 }), '重新加载']),
    ]),
  ]);

  emptyEl = node;
  if (skeletonEl && skeletonEl.isConnected && skeletonEl.parentNode) {
    // 就地替换骨架：骨架已经表达了「这里会有内容」，再叠一个空状态很怪
    skeletonEl.parentNode.replaceChild(node, skeletonEl);
    skeletonEl = null;
    skeletonOwned = false;
    return;
  }
  const host = resolveHost();
  if (host) host.appendChild(node);
}

function removeEmptyState() {
  if (emptyEl && emptyEl.isConnected) emptyEl.remove();
  emptyEl = null;
}

/* ============================================================================
 * 顶部按钮
 * ========================================================================== */

/**
 * 切按钮加载态。
 *
 * components.css 的 .btn[aria-busy="true"]::after 自带一个转圈，
 * status.css 的 .status-btn.is-loading 转的是 svg —— 两个都开会同时出现两个转圈。
 * 所以按元素实际命中的样式二选一：.btn 用 aria-busy，纯 .status-btn 用 is-loading。
 * aria-busy 无论哪种情况都写，读屏才知道按钮正在忙。
 */
function setButtonLoading(btn, on) {
  if (!btn || !btn.isConnected) return;
  btn.disabled = Boolean(on);
  btn.setAttribute('aria-busy', on ? 'true' : 'false');
  if (!btn.classList.contains('btn')) btn.classList.toggle('is-loading', Boolean(on));
}

function setRefreshLoading(on) {
  for (const btn of refreshButtons) setButtonLoading(btn, on);
}

function createToolbarButton({ role, label, iconName, variant }) {
  return h('button', {
    type: 'button',
    class: `btn ${variant || 'btn-outline'} btn-sm status-btn`,
    'data-role': role,
  }, [icon(iconName, { size: 15 }), label]);
}

/**
 * 接线顶部「刷新 / 订阅」。
 * 页面已有按钮就用页面的；没有但存在工具条容器时补一个 —— 绝不往未知布局里硬塞按钮。
 */
function wireButtons() {
  // ---- 刷新 ----
  refreshButtons = matchAll(SEL.refresh);
  if (refreshButtons.length === 0) {
    const toolbar = firstMatch(SEL.toolbar);
    if (toolbar) {
      const btn = createToolbarButton({
        role: 'status-refresh',
        label: '刷新',
        iconName: 'refresh-cw',
        variant: 'btn-outline',
      });
      toolbar.appendChild(btn);
      refreshButtons = [btn];
    }
  }
  for (const btn of refreshButtons) {
    if (btn.dataset.wired === 'refresh') continue;
    btn.dataset.wired = 'refresh';
    if (btn.tagName === 'BUTTON' && !btn.getAttribute('type')) btn.setAttribute('type', 'button');
    btn.addEventListener('click', (event) => {
      // <a> 形态的按钮不能跳走
      if (event) event.preventDefault();
      // 不在这里判断「是否正在刷新」：refresh() 自己会合并并发调用，
      // 并把「手动」语义补到进行中的那一轮，否则用户点得晚一点就毫无反馈。
      refresh({ force: true, manual: true });
    });
  }

  // ---- 订阅 ----
  let subscribeButtons = matchAll(SEL.subscribe);
  if (subscribeButtons.length === 0) {
    const toolbar = firstMatch(SEL.toolbar);
    if (toolbar) {
      const btn = createToolbarButton({
        role: 'status-subscribe',
        label: '订阅',
        iconName: 'bell',
        variant: 'btn-ghost',
      });
      toolbar.appendChild(btn);
      subscribeButtons = [btn];
    }
  }
  for (const btn of subscribeButtons) {
    if (btn.dataset.wired === 'subscribe') continue;
    btn.dataset.wired = 'subscribe';
    if (btn.tagName === 'BUTTON' && !btn.getAttribute('type')) btn.setAttribute('type', 'button');
    btn.addEventListener('click', (event) => {
      if (event) event.preventDefault();
      openSubscribeModal();
    });
  }

  if (refreshButtons.length === 0) {
    appLog.debug('页面没有刷新按钮，也没有工具条容器；刷新仍可通过 XINGHE.statusApp.refresh() 触发');
  }
}

/* ============================================================================
 * 订阅说明弹层
 * ========================================================================== */

function safeExternalLink(href) {
  // config 可被 window.__XINGHE_CONFIG__ 覆盖，跳转地址必须校验协议，
  // 否则一个 javascript: 就能变成 XSS 入口
  return typeof href === 'string' && /^https:\/\//i.test(href.trim()) ? href.trim() : '';
}

function buildGroupLink(label, href) {
  const url = safeExternalLink(href);
  if (!url) return null;
  return h('a', {
    class: 'btn btn-outline btn-sm',
    href: url,
    target: '_blank',
    rel: 'noopener noreferrer',
  }, [icon('users', { size: 15 }), label]);
}

function openSubscribeModal() {
  if (subscribeModal && subscribeModal.isOpen()) return;

  const links = config.links || {};
  const groupLinks = [
    buildGroupLink('加入 QQ 一群', links.qqGroup),
    buildGroupLink('加入 QQ 二群', links.qqGroup2),
  ].filter(Boolean);

  const body = h('div', {
    style: { display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)', minWidth: '0' },
  }, [
    h('p', {
      style: { margin: 0 },
      text: '我们计划提供邮件与 Webhook 两种状态通知方式，但后端的订阅服务尚未接入，因此「邮件订阅」目前无法使用。',
    }),
    h('div', { class: 'status-note', role: 'note' }, [
      icon('info', { size: 16 }),
      h('span', { text: '暂未开放，可通过 QQ 群获取通知。' }),
    ]),
    groupLinks.length
      ? h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 'var(--sp-2)' } }, groupLinks)
      : h('p', {
        class: 'text-muted',
        style: { margin: 0, fontSize: 'var(--fs-xs)' },
        text: '群链接暂未配置，请通过站点页脚的联系方式找到我们。',
      }),
    h('p', {
      class: 'text-muted',
      style: { margin: 0, fontSize: 'var(--fs-xs)' },
      text: '群内会同步状态变更、维护公告与故障进展；页面数据默认每 30 秒自动刷新一次。',
    }),
  ]);

  subscribeModal = modal({
    title: '订阅状态通知',
    body,
    size: 'md',
    actions: [{ label: '知道了', variant: 'primary' }],
    onClose: () => { subscribeModal = null; },
  });

  appLog.info('已打开订阅说明弹层');
}

/* ============================================================================
 * 数据层：/status/summary
 * ========================================================================== */

function pickStatus(value) {
  return STATUS_SET.has(value) ? value : 'unknown';
}

/**
 * 归一化状态总览。
 * api.js 的 unwrap 已经拆过 { ok, data }，这里再兜一层 —— 离线快照与将来可能的
 * 直连调用都可能塞完整响应包进来，边界只在一个地方收口。
 */
function normalizeSummary(raw) {
  if (!isPlainObject(raw)) throw new TypeError('状态总览响应不是对象');
  const box = raw.groups === undefined && isPlainObject(raw.data) ? raw.data : raw;
  if (!Array.isArray(box.groups)) throw new TypeError('状态总览响应缺少 groups 数组');

  const groups = box.groups.filter(isPlainObject).map((g) => ({
    id: String(g.id || ''),
    name: String(g.name || g.id || '未命名分组'),
    status: pickStatus(g.status),
    components: Array.isArray(g.components) ? g.components.filter(isPlainObject) : [],
  }));

  const overall = pickStatus(box.overall);
  return {
    overall,
    overallText: typeof box.overallText === 'string' && box.overallText ? box.overallText : statusText(overall),
    updatedAt: Number(box.updatedAt) || Date.now(),
    groups,
    activeIncidents: Array.isArray(box.activeIncidents) ? box.activeIncidents.filter(isPlainObject) : [],
    scheduledMaintenances: Array.isArray(box.scheduledMaintenances)
      ? box.scheduledMaintenances.filter(isPlainObject)
      : [],
  };
}

/**
 * 广播一份快照。
 * 同时写 store 与 bus，再派发一个 DOM 事件：模块可以选最顺手的一种接入方式，
 * 也方便页面里将来出现的非 module 小脚本监听。
 */
function publishSummary(summary, { demo }) {
  const payload = { ...summary, demo, fetchedAt: Date.now() };

  summaryData = summary;
  summaryDemo = demo;
  summaryState.status = 'ready';
  summaryState.at = payload.fetchedAt;
  summaryState.demo = demo;

  try {
    store.set('status', payload);
    store.set('statusDemo', demo);
  } catch (err) {
    appLog.warn('写入 store.status 失败', err);
  }

  bus.emit(EVT.STATUS_UPDATED, payload);

  try {
    document.dispatchEvent(new CustomEvent('xinghe:status', { detail: payload }));
  } catch (err) {
    appLog.debug('派发 xinghe:status 事件失败', err);
  }

  clearSkeleton();
  removeEmptyState();
  return payload;
}

/** 订阅共享快照；immediate 时若有数据立刻回调一次（模块不必自己处理「已经加载好了」） */
function onSummary(handler, { immediate = true } = {}) {
  if (typeof handler !== 'function') throw new TypeError('onSummary 需要一个函数');
  const off = bus.on(EVT.STATUS_UPDATED, (payload) => {
    try {
      handler(payload);
    } catch (err) {
      handleError(err, '状态快照订阅者');
    }
  });
  if (immediate && summaryData) {
    try {
      handler({ ...summaryData, demo: summaryDemo, fetchedAt: summaryState.at });
    } catch (err) {
      handleError(err, '状态快照订阅者');
    }
  }
  return off;
}

/* ---- demo-data.js ------------------------------------------------------- */

/** @type {any} */
let demoModule = null;
let demoTried = false;
/** @type {any} 确定性数据只造一次，重复造既浪费又可能前后不一致 */
let demoCache = null;

function importDemoModule() {
  if (demoTried) return Promise.resolve(demoModule);
  demoTried = true;
  return import('./demo-data.js')
    .then((mod) => {
      demoModule = mod;
      return mod;
    })
    .catch((err) => {
      // 文件还没写出来是正常情况（并行开发），只有真语法错误才值得 warn
      if (isMissingModuleError(err)) appLog.debug('demo-data.js 尚未提供，离线回落不可用');
      else appLog.warn('demo-data.js 加载失败', err);
      demoModule = null;
      return null;
    });
}

/**
 * 在 demo-data.js 里找「能产出 summary 的入口」。
 * 并行开发的模块导出名可能不同，这里按可能性从具体到宽泛依次尝试；
 * 函数与现成对象都接受（对象会被包成工厂）。
 */
function resolveDemoFactory(mod) {
  if (!mod) return null;

  const wrap = (value) => {
    if (typeof value === 'function') return value;
    if (isPlainObject(value)) return () => value;
    return null;
  };

  const names = [
    'buildDemoSummary',
    'getDemoSummary',
    'createDemoSummary',
    'demoSummary',
    'summary',
    'demoData',
    'demo',
    'default',
  ];

  for (const name of names) {
    const candidate = mod[name];
    if (!candidate) continue;

    if (name === 'default' && isPlainObject(candidate)) {
      // default 可能是聚合对象（{ summary }），也可能直接就是一份 summary（带 groups）
      const inner = candidate.summary
        || candidate.demoSummary
        || candidate.data
        || (Array.isArray(candidate.groups) ? candidate : null);
      if (inner) {
        const factory = wrap(inner);
        if (factory) return factory;
      }
      continue;
    }

    const factory = wrap(candidate);
    if (factory) return factory;
  }
  return null;
}

async function loadDemoSummary({ force = false } = {}) {
  if (demoCache && !force) return { ...demoCache };
  const mod = await importDemoModule();
  const factory = resolveDemoFactory(mod);
  if (!factory) return null;
  try {
    const raw = await factory();
    const summary = normalizeSummary(raw);
    demoCache = summary;
    return { ...summary };
  } catch (err) {
    appLog.warn('离线快照构造失败，已放弃回落', err);
    return null;
  }
}

/* ---- 主加载 ------------------------------------------------------------- */

/**
 * 拉取状态总览（全页共享，同一时刻只有一条请求）。
 *
 * @param {{force?:boolean, allowHidden?:boolean}} [options]
 *   force      跳过 api.js 的缓存与 300ms 去重窗口，一定打到服务端
 *   allowHidden 允许在隐藏标签页里发请求（只有用户手动刷新才需要）
 * @returns {Promise<any>} 成功（含离线回落）时 resolve 归一化后的 summary；彻底失败时 reject
 */
function loadSummary({ force = false, allowHidden = false } = {}) {
  if (summaryInflight) return summaryInflight;

  // 隐藏标签页不发请求：poller 模块的定时器在后台仍会 tick，在数据层统一拦截
  // 比依赖每个模块自己判断 visibility 更可靠，也是「页面隐藏时暂停轮询」的兜底层。
  if (isPageHidden() && !allowHidden) return Promise.resolve(summaryData);

  const task = runSummaryLoad({ force }).finally(() => {
    if (summaryInflight === task) summaryInflight = null;
  });
  summaryInflight = task;
  return task;
}

async function runSummaryLoad({ force }) {
  summaryState.status = 'loading';
  summaryState.error = null;
  if (!summaryData) setPhase('loading');

  try {
    // 闸机没就绪时在这里等，而不是发一个注定被 GATE_NOT_READY 拦下的请求。
    // 加超时兜底：闸机若卡死，骨架不能无限转下去。
    await withTimeout(gateReady(), GATE_WAIT_MS, '等待安全通道');
    const raw = await api.status.summary({ cacheMs: 0, force });
    const summary = normalizeSummary(raw);

    publishSummary(summary, { demo: false });
    hideErrorBanner();
    hideDemoNote();
    setPhase('ready');
    appLog.info('状态总览已更新', {
      overall: summary.overall,
      groups: summary.groups.length,
      incidents: summary.activeIncidents.length,
    });
    return summary;
  } catch (err) {
    const info = toErrorInfo(err);

    // demo 回落（STATUS-MODEL §8）：只在拿不到真实数据时启用
    const demo = await tryDemoFallback(err);
    if (demo) return demo;

    summaryState.status = 'error';
    summaryState.error = info;
    setPhase(summaryData ? 'stale' : 'error');

    clearSkeleton();
    showErrorBanner(info);
    if (!summaryData) renderEmptyState(info);

    appLog.warn(`状态总览加载失败：${info.code} ${info.message}`);
    throw err;
  }
}

/**
 * 尝试用离线快照兜底。
 * 已经有**真实**数据时不回落：宁可保留旧的真实数据 + 红色横幅，
 * 也不要把用户已经看到的真实状态换成假数据。
 */
async function tryDemoFallback(cause) {
  if (!config.demo) return null;
  if (summaryData && !summaryDemo) return null;

  const summary = await loadDemoSummary();
  if (!summary) return null;

  publishSummary(summary, { demo: true });
  // 记下回落原因：getState() 里能解释「为什么现在显示的是离线快照」
  summaryState.error = toErrorInfo(cause);

  hideErrorBanner();
  showDemoNote(cause);
  setPhase('demo');
  appLog.warn(`后端不可达，已回落到离线快照：${(cause && cause.code) || 'INTERNAL'}`);
  return summary;
}

/* ============================================================================
 * 模块编排
 * ========================================================================== */

/**
 * 区分「模块还没写」和「模块里有真错误」。
 * 浏览器对前者抛 TypeError（Failed to fetch / Importing a module script failed），
 * 后者是 SyntaxError 之类，必须冒出来 —— 否则一个语法错误会伪装成「这块没做」。
 */
function isMissingModuleError(err) {
  if (!(err instanceof TypeError)) return false;
  const msg = String(err.message || '');
  return /dynamically imported module/i.test(msg)
    || /Importing a module script failed/i.test(msg)
    || /Failed to fetch/i.test(msg)
    || /MIME type/i.test(msg)
    || /error loading dynamically imported module/i.test(msg);
}

async function importStatusModule(id) {
  // 相对路径 + .js 后缀：无构建，浏览器按 URL 直接解析
  const spec = `./${id}.js`;
  try {
    return await import(spec);
  } catch (err) {
    if (isMissingModuleError(err)) return null;
    throw err;
  }
}

/** 'status-cards' → 'StatusCards'，用于拼 initXxx */
function pascalCase(id) {
  return String(id)
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

function resolveInit(mod, id) {
  const pick = (target) => {
    if (!target || typeof target !== 'object') return null;
    const names = [`init${pascalCase(id)}`, 'init', 'mount', 'setup'];
    for (const name of names) {
      if (typeof target[name] === 'function') return target[name];
    }
    return null;
  };
  const direct = pick(mod);
  if (direct) return direct;
  if (typeof mod.default === 'function') return mod.default;
  return pick(mod.default);
}

function resolveRefresh(mod, handle, id) {
  if (handle && typeof handle.refresh === 'function') return handle.refresh.bind(handle);
  const names = ['refresh', `refresh${pascalCase(id)}`];
  for (const name of names) {
    if (mod && typeof mod[name] === 'function') return mod[name];
  }
  if (mod && isPlainObject(mod.default)) {
    for (const name of names) {
      if (typeof mod.default[name] === 'function') return mod.default[name];
    }
  }
  return null;
}

/**
 * 交给模块的上下文。只给能力，不给内部状态：
 * 模块读数据一律走 getSummary()/onSummary()/load()，避免各自维护一份副本。
 */
function createModuleContext(def, els) {
  return {
    id: def.id,
    label: def.label,
    els,
    root: els[0] || null,
    config,
    bus,
    EVT,
    store,
    api,
    gate,
    log: appLog.child(`mod/${def.id}`),
    // DOM 工具透传：模块不该各自再写一份 h()/icon()
    h,
    $,
    $$,
    icon,
    isDemo: () => summaryDemo,
    isGateReady: () => gate.isReady(),
    whenGateReady: (fn) => whenGateReady(fn, def.id),
    getSummary: () => (summaryData
      ? { ...summaryData, demo: summaryDemo, fetchedAt: summaryState.at }
      : null),
    onSummary: (handler, opts) => onSummary(handler, opts),
    load: (opts) => loadSummary(opts),
    refreshAll: (opts) => refresh(opts),
  };
}

/**
 * poller 模块的形态和其它模块不同：它导出的是工厂 `createPoller(spec)`，
 * 而不是 `init()`（见 web/js/status/poller.js）。这里把它接成「由它驱动本文件刷新」：
 *   fetcher 里调 refresh()，失败时**抛错** —— poller 的指数退避只认 reject。
 *
 * immediate: false 是刻意的：首轮数据由 bootstrap 的 loadSummary 负责，
 * 否则开屏会对 /status/summary 打两遍。
 *
 * @returns {object|null} Poller 实例（含 start/stop/trigger/destroy/getState）
 */
function createStatusPoller(mod, ctx) {
  const create = mod && typeof mod.createPoller === 'function'
    ? mod.createPoller
    : (isPlainObject(mod && mod.default) && typeof mod.default.createPoller === 'function'
      ? mod.default.createPoller
      : null);
  if (!create) return null;

  const fetcher = async () => {
    const snapshot = await refresh({ force: true, manual: false });
    const last = snapshot && snapshot.lastRefresh;
    if (last && last.ok === false) {
      const err = new Error((last.error && last.error.message) || '状态数据刷新失败');
      err.code = (last.error && last.error.code) || 'INTERNAL';
      throw err;
    }
    return snapshot;
  };

  try {
    return create({
      name: 'status-summary',
      intervalMs: pollIntervalMs(),
      immediate: false,
      autostart: true,
      backoff: true,
      fetcher,
      onError: (err) => {
        ctx.log.debug(`轮询失败：${(err && err.code) || ''} ${(err && err.message) || ''}`);
      },
    });
  } catch (err) {
    appLog.warn('创建 poller 失败，回落到内置轮询', err);
    return null;
  }
}

/**
 * 初始化单个模块。任何失败都收敛成一条记录，绝不向外抛。
 * @returns {Promise<{id:string, state:'ready'|'missing'|'error', error?:string}>}
 */
async function initModule(def) {
  let mod = null;
  try {
    mod = await importStatusModule(def.id);
  } catch (err) {
    handleError(err, `状态模块 ${def.id} 加载失败`);
    return { id: def.id, state: 'error', error: (err && err.message) || '模块加载失败' };
  }

  if (!mod) {
    appLog.debug(`状态模块 ${def.id} 暂无文件，已跳过`);
    return { id: def.id, state: 'missing' };
  }

  const els = findEls(def.hooks);
  const ctx = createModuleContext(def, els);

  // poller 走工厂式接口；拿不到就退回通用 init 约定（将来它若补了 init() 也能用）
  if (def.id === 'poller') {
    const poller = createStatusPoller(mod, ctx);
    if (poller) {
      moduleRecords.set(def.id, {
        id: def.id,
        state: 'ready',
        mod,
        handle: poller,
        els,
        // 故意不给 refresh：poller.trigger() 会立刻跑一轮 fetcher，而 fetcher 里调的是
        // refresh() —— 手动刷新正处在 refreshInflight 里，等于自己等自己，直接死锁。
        // 手动刷新本来就更新了数据，poller 的下一轮按自己的节奏走即可。
        refresh: null,
        error: null,
      });
      return { id: def.id, state: 'ready' };
    }
  }

  const init = resolveInit(mod, def.id);
  if (!init) {
    appLog.warn(`状态模块 ${def.id} 没有导出 init()，已跳过`);
    return { id: def.id, state: 'error', error: '模块未导出 init()' };
  }

  let handle = null;
  try {
    // init 可能是 async，也可能同步返回句柄
    handle = await init(ctx);
  } catch (err) {
    handleError(err, `状态模块 ${def.id} 初始化失败`);
    return { id: def.id, state: 'error', error: (err && err.message) || '初始化失败' };
  }

  moduleRecords.set(def.id, {
    id: def.id,
    state: 'ready',
    mod,
    handle: isPlainObject(handle) ? handle : null,
    els,
    refresh: resolveRefresh(mod, handle, def.id),
    error: null,
  });
  return { id: def.id, state: 'ready' };
}

async function initModules() {
  // 并行加载：模块之间没有依赖，串行只会把首屏拖长
  const results = await Promise.all(MODULE_DEFS.map((def) => initModule(def)));

  for (const item of results) {
    if (item.state === 'ready') continue;
    // 非 ready 的也登记下来，getState() 才能解释「这块为什么没内容」
    const def = MODULE_DEFS.find((d) => d.id === item.id);
    moduleRecords.set(item.id, {
      id: item.id,
      state: item.state,
      mod: null,
      handle: null,
      els: def ? findEls(def.hooks) : [],
      refresh: null,
      error: item.error || null,
    });
  }

  const ready = results.filter((r) => r.state === 'ready').length;
  const missing = results.filter((r) => r.state === 'missing').length;
  const failed = results.filter((r) => r.state === 'error').length;
  appLog.info(`状态模块：${ready} 个已接管，${missing} 个暂无文件，${failed} 个失败（共 ${results.length} 项）`);
  return results;
}

/**
 * 刷新所有模块。失败只记日志，不影响其它模块 —— 一个坏模块不该拖垮整页刷新。
 * @returns {Promise<Array<{id:string, ok:boolean, error?:string}>>}
 */
async function refreshModules({ force, reason }) {
  const tasks = [];
  for (const rec of moduleRecords.values()) {
    if (rec.state !== 'ready' || typeof rec.refresh !== 'function') continue;
    tasks.push((async () => {
      try {
        await rec.refresh({ force, reason });
        return { id: rec.id, ok: true };
      } catch (err) {
        handleError(err, `状态模块 ${rec.id} 刷新失败`);
        return { id: rec.id, ok: false, error: (err && err.message) || '刷新失败' };
      }
    })());
  }
  return Promise.all(tasks);
}

/* ============================================================================
 * 轮询
 * ========================================================================== */

/** poller 模块的停表/起表入口（导出名各版本可能不同，按可用性挑） */
function pollerControl() {
  const rec = moduleRecords.get('poller');
  if (!rec || rec.state !== 'ready' || !isPlainObject(rec.handle)) return null;
  const handle = rec.handle;
  const pick = (...names) => {
    for (const name of names) {
      if (typeof handle[name] === 'function') return handle[name];
    }
    return null;
  };
  const pause = pick('pause', 'suspend', 'stop');
  const resume = pick('resume', 'start');
  if (!pause && !resume) return null;
  return { handle, pause, resume };
}

function clearBuiltinPoll() {
  if (pollState.timer !== null) {
    clearTimeout(pollState.timer);
    pollState.timer = null;
  }
}

function scheduleBuiltinPoll(delay = pollIntervalMs()) {
  clearBuiltinPoll();
  if (pollState.paused || isPageHidden()) return;

  pollState.timer = setTimeout(() => {
    pollState.timer = null;
    if (pollState.paused || isPageHidden()) return;
    // 轮询失败由横幅/日志呈现，这里不再弹 toast 打扰用户。
    // refresh() 本身不 reject，仍先挂 catch：任何未预料异常都不能让定时器断掉。
    refresh({ force: false, manual: false })
      .catch(() => {})
      .finally(() => { scheduleBuiltinPoll(delay); });
  }, Math.max(POLL_MIN_MS, Number(delay) || pollIntervalMs()));
}

/**
 * 决定谁来轮询。
 * poller 模块接管时本文件**不再**起自己的定时器 —— 两条轮询线会让后端请求量翻倍，
 * 而且 poller 自带退避、卡死保护与 visibility 处理，比这里的兜底更完整。
 */
function startPolling() {
  const rec = moduleRecords.get('poller');
  if (rec && rec.state === 'ready' && rec.handle && typeof rec.handle.start === 'function') {
    pollState.mode = 'module';
    appLog.debug('轮询由 poller 模块接管');
    return;
  }
  pollState.mode = 'builtin';
  appLog.debug(`轮询由本文件兜底，间隔 ${pollIntervalMs()}ms`);
  scheduleBuiltinPoll();
}

function pausePolling(reason) {
  if (pollState.paused) return;
  pollState.paused = true;
  clearBuiltinPoll();

  // poller 实例用 stop() 停表（它的 _handleVisibility 是内部的，不从外部调用）
  const ctl = pollerControl();
  if (ctl && ctl.pause) {
    try {
      ctl.pause({ reason });
    } catch (err) {
      appLog.warn('poller 模块暂停失败', err);
    }
  }
  appLog.debug(`轮询已暂停（${reason}）`);
}

/**
 * 恢复轮询。
 * 不能因为「没被暂停过」就直接返回：页面可能是以后台标签页打开的，
 * 那时 scheduleBuiltinPoll 与首次 loadSummary 都被隐藏判定拦下了，
 * 回到前台必须补一次加载与排期，否则会一直停在骨架屏。
 */
function resumePolling(reason) {
  const wasPaused = pollState.paused;
  pollState.paused = false;

  if (wasPaused) {
    const ctl = pollerControl();
    if (ctl && ctl.resume) {
      try {
        ctl.resume({ reason });
      } catch (err) {
        appLog.warn('poller 模块恢复失败', err);
      }
    }
  }

  // 数据已经新鲜就什么都不用做：poller 自己会在下一拍刷新
  const stale = !summaryData || Date.now() - summaryState.at >= pollIntervalMs();
  if (stale) {
    refresh({ force: false, manual: false })
      .catch(() => {})
      .finally(() => { if (pollState.mode === 'builtin') scheduleBuiltinPoll(); });
  } else if (pollState.mode === 'builtin') {
    scheduleBuiltinPoll();
  }
  appLog.debug(`轮询已恢复（${reason}）`);
}

function bindLifecycle() {
  if (typeof document === 'undefined') return;

  document.addEventListener('visibilitychange', () => {
    if (isPageHidden()) pausePolling('hidden');
    else resumePolling('visible');
  });

  if (typeof window !== 'undefined') {
    // 离开页面（含进 bfcache）时停表：后台空转既费电也会在恢复时打出一串过期请求
    window.addEventListener('pagehide', () => pausePolling('pagehide'));
    window.addEventListener('pageshow', (event) => {
      if (event && event.persisted) resumePolling('pageshow');
    });
  }
}

/* ============================================================================
 * 刷新
 * ========================================================================== */

function notifyRefreshResult(summaryResult, moduleResults) {
  const failedModules = moduleResults.filter((m) => !m.ok);

  if (!summaryResult.ok) {
    toast('刷新失败，已保留上次数据', { type: 'error' });
    return;
  }
  if (summaryResult.demo) {
    toast('后端暂不可达，已切换到离线快照', { type: 'warn' });
    return;
  }
  if (failedModules.length > 0) {
    toast(`${failedModules.map((m) => m.id).join('、')} 刷新失败，其余已更新`, { type: 'warn' });
    return;
  }
  toast('状态数据已更新', { type: 'success' });
}

async function runRefresh({ force, manual }) {
  if (manual) setRefreshLoading(true);
  const startedAt = Date.now();

  let summaryResult = { ok: false, demo: summaryDemo, error: null };
  let moduleResults = [];

  try {
    // 顺序很关键：先拿共享快照，模块的 refresh 才有新数据可渲染
    const settled = await loadSummary({ force, allowHidden: manual }).then(
      (value) => ({ ok: true, value }),
      (err) => ({ ok: false, err }),
    );

    summaryResult = settled.ok
      ? { ok: true, demo: summaryDemo, error: null }
      : { ok: false, demo: summaryDemo, error: toErrorInfo(settled.err) };

    if (settled.ok && manual) hideErrorBanner();

    moduleResults = await refreshModules({ force, reason: manual ? 'manual' : 'poll' });
  } catch (err) {
    // 兜底：任何未预料异常都不能把按钮卡在 loading 上
    handleError(err, '刷新流程');
    summaryResult = { ok: false, demo: summaryDemo, error: toErrorInfo(err) };
  } finally {
    // 期间可能有手动点击加入这一轮（pendingManual 被置真），收尾时统一复位按钮
    if (manual || pendingManual) setRefreshLoading(false);
  }

  // 收尾时再读一次：用户可能在轮询那一轮进行到一半时点了「刷新」
  const isManual = manual || pendingManual;

  runtime.lastRefresh = {
    at: Date.now(),
    durationMs: Date.now() - startedAt,
    ok: summaryResult.ok,
    demo: summaryResult.demo,
    error: summaryResult.error,
    modules: moduleResults,
  };

  if (isManual) notifyRefreshResult(summaryResult, moduleResults);
  return getState();
}

/**
 * 强制刷新所有数据（顶部「刷新」按钮 / XINGHE.statusApp.refresh() / 控制台调试）。
 * 并发调用合并成一次：连点按钮不会打出一串重复请求。
 *
 * @param {{force?:boolean, manual?:boolean}} [options]
 *   force  默认 true：手动刷新一定要打到服务端
 *   manual true 时显示按钮 loading 态并弹结果 toast
 * @returns {Promise<object>} 刷新后的状态快照（永远不会 reject）
 */
function refresh(options = {}) {
  const force = options.force !== false;
  const manual = options.manual === true;

  if (refreshInflight) {
    // 已经在刷了：把「手动」语义补到这一轮上，否则用户点了按钮既没有 loading 也没有 toast。
    // runRefresh 在收尾时才读 manual/pendingManual，所以这里能生效。
    if (manual) {
      pendingManual = true;
      setRefreshLoading(true);
    }
    return refreshInflight;
  }

  pendingManual = manual;
  const task = runRefresh({ force, manual }).finally(() => {
    if (refreshInflight === task) refreshInflight = null;
    pendingManual = false;
  });
  refreshInflight = task;
  return task;
}

/* ============================================================================
 * 对外状态快照
 * ========================================================================== */

/** 调试快照。故意不含 key 本身：这个对象会被复制到工单、日志、控制台里 */
function getState() {
  return {
    version: APP_VERSION,
    buildTime: BUILD_TIME,
    phase: runtime.phase,
    demo: summaryDemo,
    startedAt: runtime.startedAt,
    uptimeMs: Date.now() - runtime.startedAt,
    theme: { preference: getTheme(), resolved: getResolvedTheme() },
    gate: {
      state: gate.getState(),
      ready: gate.isReady(),
      remainingMs: gate.remainingMs(),
      error: store.get('gateError'),
    },
    summary: {
      status: summaryState.status,
      at: summaryState.at,
      demo: summaryState.demo,
      error: summaryState.error,
      overall: summaryData ? summaryData.overall : null,
      groups: summaryData ? summaryData.groups.length : 0,
      incidents: summaryData ? summaryData.activeIncidents.length : 0,
      maintenances: summaryData ? summaryData.scheduledMaintenances.length : 0,
    },
    modules: Array.from(moduleRecords.values()).map((rec) => ({
      id: rec.id,
      state: rec.state,
      error: rec.error,
      els: rec.els.length,
      refreshable: typeof rec.refresh === 'function',
    })),
    polling: { mode: pollState.mode, paused: pollState.paused, intervalMs: pollIntervalMs() },
    lastRefresh: runtime.lastRefresh,
    errors: { count: runtime.errors, last: runtime.lastError },
  };
}

/** 把入口挂到 window.XINGHE（架构 §4）：只补缺，不覆盖别人已经挂好的实例 */
function exposeNamespace() {
  if (typeof window === 'undefined') return;
  const ns = window.XINGHE || (window.XINGHE = {});
  if (!ns.config) ns.config = config;
  if (!ns.bus) ns.bus = bus;
  if (!ns.store) ns.store = store;
  if (!ns.log) ns.log = log;
  if (!ns.api) ns.api = api;
  if (!ns.gate) ns.gate = gate;
  ns.statusApp = statusApp;
}

/* ============================================================================
 * 启动
 * ========================================================================== */

function bootstrap() {
  if (bootPromise) return bootPromise;

  bootPromise = (async () => {
    // 版本与构建时间进控制台：线上出问题时，第一句就能确认跑的是哪一版
    console.info(`[XINGHE] 状态总览 v${APP_VERSION} · 构建 ${BUILD_TIME}`);
    appLog.info(`状态总览启动 v${APP_VERSION}（build ${BUILD_TIME}）`, {
      demo: config.demo,
      modules: MODULE_DEFS.length,
      pollMs: pollIntervalMs(),
    });

    installErrorHandlers();

    // 1) 主题：必须最先。initTheme 把 data-theme 落到 <html> 上，
    //    晚一步用户就会先看到浅色再闪成深色。
    try {
      initTheme({ emit: true });
  // 页脚备案信息：子页面不走站点模块，这里补一次 /meta（闸机就绪后自动重试）
  refreshSiteMeta();
    } catch (err) {
      appLog.warn('主题初始化失败，沿用默认外观', err);
    }

    // 2) 闸机 UI 立即挂载（此刻还没有发出任何请求）。
    //    放在 domReady 之前是刻意的：挂载函数自己会等 body 就绪，
    //    越早调用越不可能漏掉闸机最早的状态迁移。
    mountGateUi();
    subscribeGate();

    // 3) 闸机静默启动：不 await，让页面先渲染
    startGate();

    await domReady();

    // 4) 骨架屏：先给用户一个「在加载」的确定信号，再谈数据
    paintSkeleton();

    // 5) 业务模块（动态 import，缺文件就跳过；全程不等闸机）
    await initModules();

    // 6) 顶部按钮接线
    wireButtons();

    // 7) 轮询与页面生命周期
    bindLifecycle();
    startPolling();

    // 8) 数据：内部会等闸机就绪；失败则红色横幅 + 保留旧数据（demo 模式回落离线快照）
    loadSummary().catch(() => { /* 失败已由横幅与日志呈现，这里只防止 UnhandledRejection */ });

    appLog.info('状态页首屏已就绪，等待安全通道', {
      modules: moduleRecords.size,
      polling: pollState.mode,
    });

    return statusApp;
  })();

  return bootPromise;
}

/** 页面卸载时收掉定时器：单页跳转走真实导航，泄漏只影响 bfcache 恢复那一次 */
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    clearBuiltinPoll();
  }, { once: true });
}

/* ============================================================================
 * 导出
 * ========================================================================== */

export const statusApp = {
  version: APP_VERSION,
  buildTime: BUILD_TIME,
  /** 启动完成的 Promise（调试时 `await XINGHE.statusApp.ready` 可等首屏就绪，不含闸机） */
  get ready() { return bootPromise; },
  refresh,
  getState,
  // 调试时最常用的几个引用，省得再 import 一遍
  load: loadSummary,
  onSummary,
  gate,
  api,
  store,
  bus,
  log,
};

exposeNamespace();
bootstrap().catch((err) => handleError(err, '状态页启动'));

export default statusApp;
