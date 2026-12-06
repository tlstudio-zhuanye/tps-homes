// @module site/app
// @depends core/api,core/bus,core/config,core/dom,core/log,core/store,core/theme,core/ui,gate/gate,gate/ui
//
// 官网首页的唯一入口（web/index.html 里只加载这一个 module）。
//
// 启动顺序是硬约束，改之前先想清楚代价：
//   主题 → 闸机 UI（角标/遮罩/胶囊）→ 订阅闸机事件 → 内容区块 init → 数据骨架 → gate.boot() 静默启动
//
// 三条不能违反的原则：
//  1. **首屏不等闸机**。gate.boot() 绝不 await：指纹采集（canvas/webgl/audio）会占满主线程数秒，
//     一旦串行等待，用户看到的就是白屏而不是骨架。骨架先出，数据后填。
//  2. **先订阅再启动**。GateManager 一开跑就连续发 GATE_STATE，遮罩和本模块的订阅必须在此之前挂好，
//     否则最早的 fingerprint/pow 迁移直接丢失，遮罩会一直停在 boot 文案上。
//  3. **区块可缺失**。各内容区块由 C2 的其它模块实现，本文件用动态 import + 404 兜底加载它们；
//     少一个文件只是少一块内容，绝不能让整页脚本挂掉。

import { config } from '../core/config.js';
import { bus, EVT } from '../core/bus.js';
import { store } from '../core/store.js';
import { log } from '../core/log.js';
import { $, $$, h, svg, domReady, observeReveal } from '../core/dom.js';
import { initTheme, getTheme, getResolvedTheme } from '../core/theme.js';
import { api } from '../core/api.js';
import { skeleton, toast } from '../core/ui.js';
import { gate } from '../gate/gate.js';
import { mountDemoBadge, mountGateOverlay, mountGateStatusPill } from '../gate/ui.js';

const appLog = log.child('site');

/* ============================================================================
 * 版本 / 环境
 * ========================================================================== */

/** 前端包版本，仅用于排障时确认线上跑的是哪一版（与后端 apiVersion 无关） */
const APP_VERSION = '1.0.0';

/**
 * 构建时间。源码里不写死真实时间（否则每次打包都要改源码）：
 * 打包脚本可以注入 window.__XINGHE_BUILD__.time，或在 HTML 里写 <meta name="xinghe-build" content="...">。
 * 两者都没有时回落成 'dev'，一眼就能看出这是没走打包的产物。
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

/**
 * 开发模式：决定「是否额外往控制台打原始对象」。
 * 用域名判断而不是 NODE_ENV —— 这里没有构建步骤，运行时唯一可靠的信号就是地址栏。
 */
function detectDevMode() {
  try {
    if (globalThis.__XINGHE_DEBUG__) return true;
    const params = new URLSearchParams(location.search);
    if (params.has('debug')) return true;
    const { protocol, hostname } = location;
    if (protocol === 'file:') return true;
    return hostname === 'localhost'
      || hostname === '127.0.0.1'
      || hostname === '0.0.0.0'
      || hostname === '[::1]'
      || hostname.endsWith('.localhost')
      || hostname.endsWith('.test');
  } catch {
    return false;
  }
}

const DEV = detectDevMode();

/** core/bus.js 还没有 GATE_FAIL 常量；与 gate.js、gate/ui.js 用同一个兜底字符串 */
const EVT_GATE_FAIL = EVT.GATE_FAIL || 'gate:fail';
/** core/bus.js 没有公告事件；这里用带命名空间的自定义事件，避免和别人的事件名撞车 */
const EVT_ANNOUNCEMENTS = 'site:announcements';

/** 同一错误在这个窗口内只完整记一次，防止循环抛错把 400 条日志缓冲刷满 */
const ERROR_DEDUPE_MS = 5000;
const MAX_ERROR_BUCKETS = 60;

/* ============================================================================
 * 运行时状态
 * ========================================================================== */

const runtime = {
  startedAt: Date.now(),
  errors: 0,
  /** @type {{at:number, context:string, name:string, message:string, code:string}|null} */
  lastError: null,
  /** @type {Map<string, {count:number, at:number}>} */
  errorBuckets: new Map(),
};

/** 每个数据源的状态机，getState() 与骨架/错误态渲染都读它 */
const dataState = {
  players: { status: 'idle', at: 0, error: null },
  announcements: { status: 'idle', at: 0, error: null },
};

/** 同一数据源的在途请求（并发调用共享同一个 Promise，不重复打后端） */
const inflight = new Map();

/** 我们注入的骨架节点：数据回来时只撤自己插的那一个，不动区块渲染的内容 */
const injectedSkeleton = new WeakMap();

/** @type {Map<string, {id:string, state:string, mod:any, ctx:any, els:HTMLElement[], handle:any, refresh:Function|null, error:string|null}>} */
const blockRecords = new Map();

/** 闸机就绪后要跑的任务（区块注册的 + 本模块自己的刷新） */
const gateQueue = [];

/** @type {Promise<void>|null} */
let gateReadyPromise = null;
/** @type {((v?: any) => void)|null} */
let gateReadyResolve = null;
/** @type {((e:any) => void)|null} */
let gateReadyReject = null;
/** 首次就绪才预取数据；续期也会发 ready，不能重复拉 */
let firstReadyHandled = false;
/** 闸机进 error 时只处理一次，避免 GATE_STATE 与 GATE_FAIL 双触发 */
let gateFailed = false;

/** @type {Promise<any>|null} */
let bootPromise = null;
/** @type {(() => void)|null} */
let releaseReveal = null;

/* ============================================================================
 * 图标（Lucide v0.469.0 的 path 数据，取自 web/assets/vendor/lucide.js）
 * 只内联用到的两个，不为两个图标去加载 600KB 的 vendor 包。
 * ========================================================================== */

const ICONS = Object.freeze({
  alert: [
    ['circle', { cx: '12', cy: '12', r: '10' }],
    ['line', { x1: '12', x2: '12', y1: '8', y2: '12' }],
    ['line', { x1: '12', x2: '12.01', y1: '16', y2: '16' }],
  ],
  refresh: [
    ['path', { d: 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8' }],
    ['path', { d: 'M21 3v5h-5' }],
    ['path', { d: 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16' }],
    ['path', { d: 'M8 16H3v5' }],
  ],
});

/**
 * 内联一个描边图标。
 * @param {'alert'|'refresh'} name
 * @param {number} [size]
 * @returns {SVGElement|null}
 */
function icon(name, size = 16) {
  const shapes = ICONS[name];
  if (!shapes) return null;
  const root = svg('svg', {
    viewBox: '0 0 24 24',
    width: String(size),
    height: String(size),
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '2',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  for (const [tag, attrs] of shapes) root.appendChild(svg(tag, attrs));
  return root;
}

/* ============================================================================
 * 全局错误兜底
 * ========================================================================== */

/** 同一错误的归并键：只按「类型 + 文案」，行号会随压缩/改动漂移，不适合当键 */
function errorBucketKey(err) {
  const name = (err && err.name) || 'Error';
  const message = (err && err.message) || String(err);
  return `${name}:${message}`;
}

/**
 * 记账 + 去重。
 * @returns {boolean} true 表示值得完整记一条日志
 */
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

/**
 * 统一的错误上报：进日志缓冲（后台可下载）+ 开发模式下额外打原始对象。
 * @param {any} err
 * @param {string} context 出错位置的人类可读描述
 */
function handleGlobalError(err, context) {
  const error = err instanceof Error ? err : new Error(typeof err === 'string' ? err : String(err));
  const worth = shouldRecordError(error);
  if (runtime.lastError) runtime.lastError.context = context;
  if (!worth) return;

  appLog.error(`${context}：${error.message}`, {
    name: error.name,
    code: typeof error.code === 'string' ? error.code : '',
    stack: (error.stack || '').split('\n').slice(0, 6).join('\n'),
  });
  // log.error 已经往控制台打过一行格式化文本；开发模式再给一个可点开堆栈的原始对象
  if (DEV) console.error(`[XINGHE] ${context}`, error);
}

/**
 * 装全局兜底。
 * window.onerror 捕获同步脚本错误，unhandledrejection 捕获没被 await 的异步失败
 * —— 闸机、区块、数据加载都在跑 Promise，只挂前者会漏掉一大半。
 */
function installGlobalErrorHandlers() {
  if (typeof window === 'undefined') return;
  // 模块被重复加载时只装一次，否则同一个错误会被记两遍
  if (window.__XINGHE_APP_ERRORS__) return;
  window.__XINGHE_APP_ERRORS__ = true;

  window.onerror = (message, source, lineno, colno, error) => {
    const err = error instanceof Error ? error : new Error(String(message || '未知脚本错误'));
    handleGlobalError(err, `未捕获异常 ${source || 'inline'}:${lineno || 0}:${colno || 0}`);
    // 返回 false：保留浏览器默认的控制台输出，排障时信息越全越好
    return false;
  };

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    const err = reason instanceof Error
      ? reason
      : new Error(typeof reason === 'string' ? reason : '未处理的 Promise 拒绝');
    handleGlobalError(err, '未处理的 Promise 拒绝');
    // 不调用 preventDefault：devtools 里要能看到原始 rejection 才方便定位
  });
}

installGlobalErrorHandlers();

/* ============================================================================
 * 闸机就绪等待
 * ========================================================================== */

/**
 * 返回「闸机就绪」的 Promise。
 * 失败时 reject 而不是永远挂着：闸机进 error 后遮罩会给用户重试入口，
 * 数据层如果一直 pending，区块就会永远停在骨架态且没有任何线索。
 * @returns {Promise<void>}
 */
function gateReady() {
  if (gate.isReady()) return Promise.resolve();
  if (gateReadyPromise) return gateReadyPromise;
  gateReadyPromise = new Promise((resolve, reject) => {
    gateReadyResolve = resolve;
    gateReadyReject = reject;
  });
  // 可能没人 await（例如页面已经卸载），先挂一个空 catch 防止 UnhandledRejection
  gateReadyPromise.catch(() => {});
  return gateReadyPromise;
}

function settleGateReady() {
  if (gateReadyResolve) {
    gateReadyResolve();
    gateReadyResolve = null;
    gateReadyReject = null;
  }
}

function settleGateFailed(err) {
  if (gateReadyReject) {
    gateReadyReject(err);
    gateReadyReject = null;
    gateReadyResolve = null;
  }
  // 置空，让用户重试成功后 gateReady() 能开一个新的 Promise。
  // 已经拿着旧 Promise 的调用方会收到 reject —— 那正是「这一轮失败了」的正确语义。
  gateReadyPromise = null;
}

/**
 * 注册一个「闸机就绪后再跑」的任务。
 * 已经就绪时立即执行 —— 区块在 ready 之后才 init 的极端情况也不会漏。
 * @param {() => any} fn
 * @param {string} [label]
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
    if (out && typeof out.then === 'function') {
      out.catch((err) => handleGlobalError(err, `闸机就绪任务「${label}」`));
    }
  } catch (err) {
    handleGlobalError(err, `闸机就绪任务「${label}」`);
  }
}

function flushGateQueue() {
  const queued = gateQueue.splice(0, gateQueue.length);
  for (const item of queued) runGateTask(item.fn, item.label);
}

/* ============================================================================
 * 数据层（players / announcements）
 * ========================================================================== */

/**
 * 需要闸机 key 的两块数据。
 * 契约：docs/API.md §2.6（/status/players）、§6（/meta 里的公告）。
 *
 * 注意 `owner`：这两块数据实际上由 C2 的区块模块自己抓取并渲染
 * （site/players.js 有完整的分页/轮询/退避，site/announcements.js 自己覆盖静态公告）。
 * 本模块只做兜底：区块缺失或没接管时才自己发请求，避免同一次首屏打两遍同一接口、
 * 也避免两边用不同结构互相覆盖 store。
 */
const DATA_DEFS = Object.freeze({
  players: {
    label: '在线人数',
    owner: 'players',
    storeKey: 'players',
    event: EVT.PLAYERS_UPDATED,
    domEvent: 'xinghe:players',
    rows: 3,
    // data-block 是给 HTML 的显式挂载点；data-players 是简写，两者都认
    hooks: ['[data-block="players"]', '[data-players]'],
    fetch: ({ force }) => api.status.players({ cacheMs: 0, force }),
    normalize(data) {
      if (!data || !Array.isArray(data.nodes)) throw new TypeError('在线人数响应缺少 nodes 数组');
      return data;
    },
  },
  announcements: {
    label: '站点公告',
    owner: 'announcements',
    storeKey: 'announcements',
    event: EVT_ANNOUNCEMENTS,
    domEvent: 'xinghe:announcements',
    rows: 2,
    hooks: ['[data-block="announcements"]', '[data-block="announcement"]', '[data-announcements]'],
    fetch: ({ force }) => api.meta({ cacheMs: 0, force }),
    normalize(data) {
      const safe = data && typeof data === 'object' && !Array.isArray(data) ? data : {};
      // 公告是 /meta 的可选字段：缺失按空数组处理，不能当失败
      const list = Array.isArray(safe.announcements) ? safe.announcements : [];
      return { ...safe, announcements: list };
    },
  },
});

/**
 * 数据源是否已经被某个区块接管。
 * 接管了就把加载与渲染都交给区块，本模块既不铺骨架也不画错误态。
 * @param {string} key
 */
function isOwnedByBlock(key) {
  const owner = DATA_DEFS[key] && DATA_DEFS[key].owner;
  if (!owner) return false;
  const rec = blockRecords.get(owner);
  return Boolean(rec && rec.state === 'ready');
}

/**
 * 取数据源拥有者的刷新函数（区块把 refresh 挂在 init 返回的句柄上）。
 * @param {string} key
 * @returns {((opts:{force:boolean}) => Promise<any>)|null}
 */
function ownerRefresher(key) {
  const owner = DATA_DEFS[key] && DATA_DEFS[key].owner;
  if (!owner) return null;
  const rec = blockRecords.get(owner);
  if (!rec || rec.state !== 'ready' || typeof rec.refresh !== 'function') return null;
  return (opts) => rec.refresh(opts);
}

/** @param {string} key */
function containersFor(key) {
  const def = DATA_DEFS[key];
  if (!def) return [];
  const out = [];
  for (const selector of def.hooks) {
    for (const el of $$(selector)) {
      if (el instanceof HTMLElement && !out.includes(el)) out.push(el);
    }
  }
  return out;
}

/** 撤掉本模块注入的骨架，并把容器的加载态属性复位 */
function releaseSkeleton(el) {
  const node = injectedSkeleton.get(el);
  if (node) {
    if (node.parentNode === el) el.removeChild(node);
    injectedSkeleton.delete(el);
  }
}

/**
 * 给还没有内容的挂载点铺骨架。
 * 只处理「空的」容器：区块模块自己渲染过内容就一律不碰，避免骨架和真内容叠在一起。
 */
function paintSkeletons() {
  let count = 0;
  for (const key of Object.keys(DATA_DEFS)) {
    const def = DATA_DEFS[key];
    // 已经拿到数据、或者已经被区块接管：都不该再铺骨架
    if (dataState[key].status === 'ready') continue;
    if (isOwnedByBlock(key)) continue;
    for (const el of containersFor(key)) {
      if (el.childElementCount > 0) continue;
      // 页面可以显式 opt-out（例如这块钱由别的脚本负责）
      if (el.dataset.skeleton === 'off') continue;
      if (injectedSkeleton.has(el)) continue;

      const node = skeleton(def.rows, { label: `${def.label}加载中` });
      el.appendChild(node);
      injectedSkeleton.set(el, node);
      el.dataset.load = 'skeleton';
      // aria-busy 交给读屏：占位块本身 aria-hidden，没有它读屏用户听到的是一片空白
      el.setAttribute('aria-busy', 'true');
      count += 1;
    }
  }
  if (count > 0) appLog.debug(`已为 ${count} 个数据区块铺骨架`);
}

function markContainers(key, state) {
  for (const el of containersFor(key)) {
    el.dataset.load = state;
    if (state === 'full' || state === 'error') el.removeAttribute('aria-busy');
    else el.setAttribute('aria-busy', 'true');
  }
}

/** 把技术错误翻译成用户能看懂的一句话（不直接抛服务端文案） */
function friendlyError(err) {
  const code = (err && err.code) || '';
  if (code === 'GATE_NOT_READY') return '安全通道尚未建立，请稍候重试。';
  if (code === 'NETWORK') return '网络连接失败，请检查网络后重试。';
  if (code === 'TIMEOUT') return '请求超时，请稍后重试。';
  if (code === 'RATE_LIMITED') return '请求过于频繁，请稍等一分钟再试。';
  if (code === 'ABORTED') return '请求已取消。';
  return (err && err.message) || '未知错误，请稍后重试。';
}

/**
 * 数据加载失败时的就地错误态（只在容器空着时插入，不覆盖区块自己的错误 UI）。
 * @param {string} key
 * @param {any} err
 */
function paintErrorState(key, err) {
  const def = DATA_DEFS[key];
  // 区块接管了这一块：它自己有错误 UI，别在这里再叠一份
  if (isOwnedByBlock(key)) return;
  for (const el of containersFor(key)) {
    releaseSkeleton(el);
    if (el.childElementCount > 0) continue;
    if (el.dataset.skeleton === 'off') continue;

    const box = h('div', { class: 'empty-state empty-state-sm', role: 'alert' });

    const iconWrap = h('span', { class: 'empty-state-icon', 'aria-hidden': 'true' });
    const glyph = icon('alert', 20);
    if (glyph) iconWrap.appendChild(glyph);
    box.appendChild(iconWrap);

    box.appendChild(h('p', { class: 'empty-state-title', text: `${def.label}暂时无法加载` }));
    box.appendChild(h('p', { class: 'empty-state-desc', text: friendlyError(err) }));

    const actions = h('div', { class: 'empty-state-actions' });
    const retryBtn = h('button', { type: 'button', class: 'btn btn-outline btn-sm' }, [
      icon('refresh', 16),
      '重试',
    ]);
    retryBtn.addEventListener('click', () => {
      retryBtn.disabled = true;
      retryBtn.setAttribute('aria-busy', 'true');
      loadData(key, { force: true, silent: true })
        .catch((e) => handleGlobalError(e, `${def.label}重试`))
        .finally(() => {
          // 元素可能已经在重试期间被替换掉，先判断再复位
          if (retryBtn.isConnected) {
            retryBtn.disabled = false;
            retryBtn.removeAttribute('aria-busy');
          }
        });
    });
    actions.appendChild(retryBtn);
    box.appendChild(actions);

    el.appendChild(box);
    // 也登记进 injectedSkeleton：下一次加载成功时 releaseSkeleton() 会顺手把错误态撤掉，
    // 否则「失败 → 重试成功」之后页面上会留着一条过期的红字
    injectedSkeleton.set(el, box);
    el.dataset.load = 'error';
    el.removeAttribute('aria-busy');
  }
}

/**
 * 拉一块数据。
 * @param {'players'|'announcements'} key
 * @param {{force?:boolean, silent?:boolean}} [options] silent=true 时失败不抛，只记日志并渲染错误态
 * @returns {Promise<any>}
 */
function loadData(key, { force = false, silent = false } = {}) {
  const def = DATA_DEFS[key];
  if (!def) return Promise.reject(new Error(`未知数据源：${key}`));

  const running = inflight.get(key);
  if (running) return running;

  // 注意：inflight 必须在同步阶段就写进去。
  // 如果等到 await 之后再写，同一 tick 里的第二个调用会拿到空值，两个请求一起打到后端。
  const task = runLoad(key, def, { force, silent })
    .finally(() => {
      if (inflight.get(key) === task) inflight.delete(key);
    });
  inflight.set(key, task);
  return task;
}

async function runLoad(key, def, { force, silent }) {
  const rec = dataState[key];
  rec.status = 'loading';
  rec.error = null;
  markContainers(key, 'loading');

  // 闸机没就绪时在这里等，而不是发一个注定被 GATE_NOT_READY 拦下的请求。
  // 这一轮闸机失败要单独处理：它不是「数据坏了」，区块应当留在骨架态，
  // 由遮罩引导用户重试；重试成功后 onGateReady 会自动补拉。
  try {
    await gateReady();
  } catch (err) {
    rec.status = 'idle';
    rec.error = null;
    if (silent) return null;
    throw err;
  }

  try {
    // 区块已经接管：调它的刷新入口，别自己再打一遍同一个接口
    const owned = ownerRefresher(key);
    let data;
    if (owned) {
      data = await owned({ force });
      // 拥有者返回的是它自己归一化后的快照，并且已经写过 store / 发过事件，
      // 这里只更新本模块的状态机与骨架，不再重复广播
      rec.status = 'ready';
      rec.at = Date.now();
      rec.error = null;
      for (const el of containersFor(key)) releaseSkeleton(el);
      markContainers(key, 'full');
      appLog.debug(`${def.label}已由区块 ${def.owner} 刷新`);
      return data;
    }

    const raw = await def.fetch({ force });
    data = def.normalize(raw);

    rec.status = 'ready';
    rec.at = Date.now();
    rec.error = null;

    store.set(def.storeKey, data);
    bus.emit(def.event, data);
    // 除了事件总线，再派发一个 DOM 事件：页面里如果有非 module 的小脚本也能接
    try {
      document.dispatchEvent(new CustomEvent(def.domEvent, { detail: data }));
    } catch (err) {
      appLog.debug('派发 DOM 事件失败', err);
    }

    for (const el of containersFor(key)) releaseSkeleton(el);
    markContainers(key, 'full');
    appLog.info(`${def.label}已更新`);
    return data;
  } catch (err) {
    rec.status = 'error';
    rec.error = {
      code: (err && err.code) || 'INTERNAL',
      message: (err && err.message) || '请求失败',
    };
    // 闸机没就绪导致的失败不是「数据坏了」，别在区块里画红条
    if (rec.error.code !== 'GATE_NOT_READY') paintErrorState(key, err);
    appLog.warn(`${def.label}加载失败：${rec.error.code} ${rec.error.message}`);
    if (silent) return null;
    throw err;
  }
}

/* ============================================================================
 * 内容区块
 * ========================================================================== */

/**
 * 首页内容区块表。
 *
 * 约定（C2 的其它模块就是按这个写的）：
 *   - 文件位置 `web/js/site/<id>.js`，导出 `init()` 或 `init<驼峰id>()`（也接受 mount/setup/default）；
 *   - `init()` 可以返回一个句柄 `{ refresh?, destroy? }`，有 refresh 就会在
 *     `app.refresh()` 和闸机就绪时被调用 —— 这是「闸机就绪后再拉数据」的挂钩点；
 *   - 每个模块自己守卫根节点，页面里没有这块内容它自己会跳过；
 *   - 缺文件/缺导出只跳过，不影响其它区块。
 *
 * `hooks` 只用于给区块上下文传 els 以及诊断，不再作为「要不要加载」的门槛：
 * 区块自带守卫，靠选择器猜它们的行为反而容易漏加载。
 *
 * 需要写死别的路径时，在 HTML 里给 window.__XINGHE_BLOCKS__ 赋一个 { id: url } 映射即可覆盖。
 */
const BLOCK_DEFS = Object.freeze([
  { id: 'nav', hooks: ['.site-nav', '[data-role="site-nav"]', '[data-block="nav"]'] },
  { id: 'announcements', hooks: ['.announcement-bar', '[data-role="announcement"]', '[data-role="announcements"]', '[data-block="announcements"]'] },
  { id: 'hero', hooks: ['.hero', '[data-role="hero"]', '[data-block="hero"]'] },
  { id: 'features', hooks: ['.feature-grid', '[data-block="features"]'] },
  { id: 'servers', hooks: ['.server-showcase', '[data-block="servers"]'] },
  { id: 'status-cards', hooks: ['.status-cards', '[data-role="status-cards"]', '[data-block="status"]'] },
  { id: 'players', hooks: ['[data-block="players"]', '[data-players]'] },
  { id: 'team', hooks: ['.team-grid', '[data-block="team"]'] },
  { id: 'gallery', hooks: ['.gallery-grid', '[data-role="gallery"]', '[data-block="gallery"]'] },
  { id: 'join', hooks: ['.join-section', '.join-card', '[data-role="join"]', '[data-block="join"]'] },
  { id: 'footer', hooks: ['.site-footer', '[data-role="site-footer"]', '[data-block="footer"]'] },
]);

/** @returns {Record<string, string>} */
function readBlockOverrides() {
  try {
    const raw = typeof window !== 'undefined' ? window.__XINGHE_BLOCKS__ : null;
    if (!raw || typeof raw !== 'object') return {};
    const out = {};
    for (const [id, url] of Object.entries(raw)) {
      if (typeof url === 'string' && url) out[id] = url;
    }
    return out;
  } catch {
    return {};
  }
}

const BLOCK_OVERRIDES = readBlockOverrides();

/**
 * 区分「模块不存在」和「模块里有真错误」。
 * 浏览器对前者抛 TypeError（Failed to fetch / MIME type / Importing a module script failed），
 * 后者是 SyntaxError 之类，必须冒出来，否则一个语法错误会伪装成"这个区块没做"。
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

/**
 * 按候选路径依次尝试加载区块模块。
 * @param {{id:string}} def
 * @returns {Promise<any|null>} 全都不存在时返回 null
 */
async function importBlockModule(def) {
  const candidates = [];
  const override = BLOCK_OVERRIDES[def.id];
  if (override) candidates.push(override);
  candidates.push(`./${def.id}.js`);

  let lastMissing = null;
  for (const spec of candidates) {
    try {
      return await import(spec);
    } catch (err) {
      if (isMissingModuleError(err)) {
        lastMissing = err;
        continue;
      }
      throw err;
    }
  }
  if (lastMissing) appLog.debug(`区块 ${def.id} 暂无模块：${candidates.join(' / ')}`);
  return null;
}

/** 'status-cards' → 'StatusCards'，用于拼 initXxx / refreshXxx */
function pascalCase(id) {
  return String(id)
    .split(/[^a-zA-Z0-9]+/)
    .filter(Boolean)
    .map((part) => part.charAt(0).toUpperCase() + part.slice(1))
    .join('');
}

/** 从模块（或其 default 导出）里挑一个初始化函数 */
function resolveInit(mod, id) {
  const names = ['init', 'mount', 'setup'];
  const pick = (target) => {
    if (!target || typeof target !== 'object') return null;
    const candidates = [`init${pascalCase(id)}`, `mount${pascalCase(id)}`, ...names];
    for (const name of candidates) {
      if (typeof target[name] === 'function') return target[name];
    }
    return null;
  };
  const direct = pick(mod);
  if (direct) return direct;
  if (typeof mod.default === 'function') return mod.default;
  return pick(mod.default);
}

/**
 * 找区块的刷新入口。
 * 优先用 init() 返回句柄上的 refresh（announcements / players 都是这种形态），
 * 其次找模块级导出 refresh / refreshXxx。
 * @param {any} mod
 * @param {any} handle init() 的返回值
 * @param {string} id 区块 id
 */
function resolveRefresh(mod, handle, id) {
  if (handle && typeof handle.refresh === 'function') return handle.refresh.bind(handle);
  const names = ['refresh', `refresh${pascalCase(id)}`];
  for (const name of names) {
    if (mod && typeof mod[name] === 'function') return mod[name];
  }
  if (mod && mod.default && typeof mod.default === 'object') {
    for (const name of names) {
      if (typeof mod.default[name] === 'function') return mod.default[name];
    }
  }
  return null;
}

function findEls(hooks) {
  const out = [];
  for (const selector of hooks) {
    for (const el of $$(selector)) {
      if (el instanceof HTMLElement && !out.includes(el)) out.push(el);
    }
  }
  return out;
}

/**
 * 交给区块的上下文。只给能力，不给内部状态：区块读数据一律走 load()/事件，避免互相耦合。
 * @param {{id:string}} def
 * @param {HTMLElement[]} els
 */
function createBlockContext(def, els) {
  return {
    id: def.id,
    els,
    root: els[0],
    config,
    bus,
    EVT,
    store,
    api,
    gate,
    log: appLog.child(`block/${def.id}`),
    // DOM 工具透传：区块不该各自再写一份 h()/esc()
    h,
    $,
    $$,
    icon,
    isGateReady: () => gate.isReady(),
    whenGateReady: (fn) => whenGateReady(fn, def.id),
    load: (key, opts) => loadData(key, opts),
  };
}

/**
 * 初始化单个区块。任何失败都收敛成一条记录，绝不向外抛。
 * @returns {Promise<{id:string, state:'missing'|'ready'|'error', error?:string}>}
 */
async function initBlock(def) {
  const els = findEls(def.hooks);

  let mod = null;
  try {
    mod = await importBlockModule(def);
  } catch (err) {
    handleGlobalError(err, `区块 ${def.id} 模块加载失败`);
    return { id: def.id, state: 'error', error: (err && err.message) || '模块加载失败' };
  }

  if (!mod) return { id: def.id, state: 'missing' };

  const init = resolveInit(mod, def.id);
  if (!init) {
    appLog.warn(`区块 ${def.id} 的模块没有导出 init()，已跳过`);
    return { id: def.id, state: 'error', error: '模块未导出 init()' };
  }

  const ctx = createBlockContext(def, els);
  let handle = null;
  try {
    // init 可能是 async，也可能同步返回句柄（announcements/players 都返回 { refresh, destroy }）
    handle = await init(ctx);
  } catch (err) {
    handleGlobalError(err, `区块 ${def.id} 初始化失败`);
    return { id: def.id, state: 'error', error: (err && err.message) || '初始化失败' };
  }

  const refresh = resolveRefresh(mod, handle, def.id);
  blockRecords.set(def.id, {
    id: def.id,
    state: 'ready',
    mod,
    ctx,
    els,
    handle: handle && typeof handle === 'object' ? handle : null,
    refresh,
    error: null,
  });
  return { id: def.id, state: 'ready' };
}

async function initBlocks() {
  // 并行加载：区块之间没有依赖，串行只会把首屏拖长
  const results = await Promise.all(BLOCK_DEFS.map((def) => initBlock(def)));

  for (const item of results) {
    if (item.state === 'ready') continue;
    // 非 ready 的也登记下来，getState() 才能解释「这块为什么没内容」
    const def = BLOCK_DEFS.find((d) => d.id === item.id);
    blockRecords.set(item.id, {
      id: item.id,
      state: item.state,
      mod: null,
      ctx: null,
      els: def ? findEls(def.hooks) : [],
      handle: null,
      refresh: null,
      error: item.error || null,
    });
  }

  const ready = results.filter((r) => r.state === 'ready').length;
  const missing = results.filter((r) => r.state === 'missing').length;
  const failed = results.filter((r) => r.state === 'error').length;
  appLog.info(`内容区块：${ready} 个已接管，${missing} 个暂无模块，${failed} 个失败（共 ${results.length} 项）`);
  return results;
}

/**
 * 调一个区块的刷新入口。返回 Promise，失败只记日志。
 * @param {string} id
 * @param {any} [arg] 传给 refresh 的参数
 * @returns {Promise<boolean>} 是否真的调到了
 */
async function refreshBlock(id, arg) {
  const rec = blockRecords.get(id);
  if (!rec || rec.state !== 'ready' || typeof rec.refresh !== 'function') return false;
  try {
    await rec.refresh(arg);
    return true;
  } catch (err) {
    handleGlobalError(err, `区块 ${id} 刷新失败`);
    return false;
  }
}

/* ============================================================================
 * 闸机接线
 * ========================================================================== */

/** 挂载闸机 UI。顺序有讲究：遮罩必须在 boot() 之前挂好，否则会漏掉最早的几个阶段 */
function mountGateUi() {
  // DEMO 角标：STATUS-MODEL §8 要求任何页面都不能漏。放最前面，后面全挂它也得在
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

  // 导航栏胶囊是可选项：页面没放 [data-gate-pill] 就返回 null，不是错误
  try {
    mountGateStatusPill({ manager: gate });
  } catch (err) {
    appLog.warn('闸机状态胶囊挂载失败', err);
  }
}

function subscribeGate() {
  bus.on(EVT.GATE_STATE, (payload) => {
    if (!payload || !payload.state) return;

    if (payload.state === 'ready') {
      onGateReady(payload);
      return;
    }
    if (payload.state === 'error') {
      onGateError(store.get('gateError'));
      return;
    }
    if (payload.state === 'turnstile') {
      appLog.debug('闸机等待用户完成人机验证');
    }
  });

  // 闸机的失败事件与 state=error 会先后到达，onGateError 内部做了幂等
  bus.on(EVT_GATE_FAIL, (err) => onGateError(err));
}

/**
 * 闸机就绪：先放行阻塞在 gateReady() 上的加载，再跑区块注册的任务，
 * 最后让所有区块刷新一次（它们的数据都需要 key），本模块只负责还没被接管的兜底源。
 * 续期成功也会发 ready，所以用 firstReadyHandled 把这块限制在第一次。
 */
function onGateReady(payload) {
  gateFailed = false;
  settleGateReady();
  flushGateQueue();

  if (firstReadyHandled) {
    // 续期之后：只补拉还没接管的兜底源，区块自己会跟着 store/事件更新
    reloadOwnedSources();
    return;
  }
  firstReadyHandled = true;

  appLog.info('闸机就绪，开始加载需要 key 的数据', {
    elapsedMs: payload && payload.elapsedMs,
  });

  reloadOwnedSources();

  // 所有拿出 refresh 的区块刷一次：它们的数据全都要 key，这里才是它们真正的加载时机
  for (const [id, rec] of blockRecords) {
    if (rec.state === 'ready' && typeof rec.refresh === 'function') {
      void refreshBlock(id, { force: false });
    }
  }
}

/**
 * 补拉「上一轮失败/还没开始」的数据源。
 * silent：失败已经在区块里画了错误态，这里再抛一次只会变成噪音。
 */
function reloadOwnedSources() {
  for (const key of Object.keys(DATA_DEFS)) {
    const status = dataState[key].status;
    if (status === 'ready' || inflight.has(key)) continue;
    void loadData(key, { silent: true });
  }
}

/**
 * 闸机失败：数据层要立刻从「等待」变成「可解释」，
 * 否则 gateReady() 永远 pending，骨架会一直转下去，用户以为页面卡死。
 */
function onGateError(detail) {
  if (gateFailed) return;
  gateFailed = true;
  const code = (detail && detail.code) || 'GATE_ERROR';
  settleGateFailed(Object.assign(new Error('安全校验未通过'), { code }));
  for (const key of Object.keys(DATA_DEFS)) {
    const rec = dataState[key];
    if (rec.status === 'ready') continue; // 已有数据就别破坏
    rec.status = 'error';
    rec.error = { code, message: '安全通道建立失败' };
    paintErrorState(key, { code, message: '安全通道建立失败' });
  }
}

/**
 * 静默启动闸机。
 * 不 await、并且推迟到首帧之后：指纹采集是同步重活，和首屏渲染抢主线程会直接拖垮 FCP。
 */
function startGate() {
  const run = () => {
    try {
      // boot() 内部已消化 rejection（_start 里挂了 catch），这里再兜一层只为日志可读
      const task = gate.boot();
      Promise.resolve(task).catch((err) => {
        appLog.warn(`闸机启动未完成：${(err && err.code) || ''} ${(err && err.message) || ''}`);
      });
    } catch (err) {
      handleGlobalError(err, '闸机启动');
    }
  };

  if (typeof requestAnimationFrame === 'function') {
    // 双 rAF ≈ 首帧绘制之后，和 gate/ui.js 里遮罩的插入时机保持一致
    requestAnimationFrame(() => requestAnimationFrame(run));
  } else {
    setTimeout(run, 16);
  }
}

/* ============================================================================
 * 对外 API
 * ========================================================================== */

/**
 * 重新拉一遍首页数据（导航栏刷新按钮 / 控制台调试 / 定时轮询都用它）。
 * @param {{force?:boolean}} [options]
 * @returns {Promise<object>} 刷新后的状态快照
 */
async function refresh({ force = true } = {}) {
  appLog.info('手动刷新首页数据');

  const tasks = [];

  // 1) 区块自己的刷新入口（announcements/players 的 handle.refresh、features/servers 的 refresh 导出）
  for (const [id, rec] of blockRecords) {
    if (rec.state !== 'ready' || typeof rec.refresh !== 'function') continue;
    tasks.push(refreshBlock(id, { force }));
  }

  // 2) 没有区块接管的兜底数据源：闸机没就绪就排队，就绪后立刻跑，避免拿一堆 GATE_NOT_READY
  const reload = () => {
    for (const key of Object.keys(DATA_DEFS)) {
      if (isOwnedByBlock(key)) continue;
      tasks.push(loadData(key, { force, silent: true }));
    }
  };
  if (gate.isReady()) reload();
  else whenGateReady(reload, 'refresh');

  await Promise.allSettled(tasks);

  // 只有兜底数据源的失败需要提示：区块自己会渲染错误态
  const failed = Object.keys(DATA_DEFS).filter((key) => dataState[key].status === 'error');
  if (failed.length > 0) {
    toast(`${failed.map((k) => DATA_DEFS[k].label).join('、')}刷新失败，可稍后重试`, { type: 'warn' });
  }
  return getState();
}

/**
 * 调试快照。故意不含 key 本身：这个对象会被复制到工单、日志、控制台里。
 * @returns {object}
 */
function getState() {
  const data = {};
  for (const [key, rec] of Object.entries(dataState)) {
    data[key] = { status: rec.status, at: rec.at, error: rec.error };
  }

  return {
    version: APP_VERSION,
    buildTime: BUILD_TIME,
    dev: DEV,
    demo: config.demo,
    startedAt: runtime.startedAt,
    uptimeMs: Date.now() - runtime.startedAt,
    theme: { preference: getTheme(), resolved: getResolvedTheme() },
    gate: {
      state: gate.getState(),
      ready: gate.isReady(),
      expiresAt: gate.getExpiresAt(),
      remainingMs: gate.remainingMs(),
      error: store.get('gateError'),
      queuedTasks: gateQueue.length,
      api: api.getGateState(),
    },
    data,
    blocks: Array.from(blockRecords.values()).map((rec) => ({
      id: rec.id,
      state: rec.state,
      error: rec.error,
      containers: rec.els.length,
      refreshable: typeof rec.refresh === 'function',
    })),
    errors: { count: runtime.errors, last: runtime.lastError },
  };
}

/** 把入口挂到 window.XINGHE（架构 §4），只补缺、不覆盖别人已经挂好的实例 */
function exposeNamespace() {
  if (typeof window === 'undefined') return;
  const ns = window.XINGHE || (window.XINGHE = {});
  if (!ns.config) ns.config = config;
  if (!ns.bus) ns.bus = bus;
  if (!ns.store) ns.store = store;
  if (!ns.log) ns.log = log;
  if (!ns.api) ns.api = api;
  ns.app = app;
}

/* ============================================================================
 * 启动
 * ========================================================================== */

function bootstrap() {
  if (bootPromise) return bootPromise;

  bootPromise = (async () => {
    appLog.info(`星河 NEWWORK 官网启动 v${APP_VERSION}（build ${BUILD_TIME}）`, {
      demo: config.demo,
      dev: DEV,
      blocks: BLOCK_DEFS.length,
    });

    // 1) 主题：必须最先。initTheme 把 data-theme 落到 <html> 上，
    //    晚一步用户就会先看到浅色再闪成深色。
    try {
      initTheme({ emit: true });
    } catch (err) {
      appLog.warn('主题初始化失败，沿用默认外观', err);
    }

    // 2) 闸机 UI 立即挂载（此刻还没有发出任何请求）。
    //    放在 domReady 之前是刻意的：两个挂载函数自己会等 body 就绪，
    //    越早调用越不可能漏掉闸机最早的状态迁移。
    mountGateUi();

    await domReady();

    // 3) 先订阅再启动，否则会漏掉最早几次状态迁移
    subscribeGate();

    // 4) 内容区块（动态 import，缺文件就跳过；全程不等闸机）
    await initBlocks();

    // 5) 数据区块先铺骨架。放在区块 init 之后：区块自己渲染过内容就不重复铺
    paintSkeletons();

    // 6) 滚动进场动效（core/dom.js 的公共实现，页面用 [data-reveal] 标记）
    try {
      releaseReveal = observeReveal(document);
    } catch (err) {
      appLog.warn('进场动效初始化失败', err);
    }

    // 7) 闸机静默启动：不 await，让页面先渲染
    startGate();

    appLog.info('首屏已就绪，等待安全通道', {
      blocks: blockRecords.size,
      dataContainers: containersFor('players').length + containersFor('announcements').length,
    });

    return app;
  })();

  return bootPromise;
}

// 页面卸载时收掉观察器：单页跳转走的是真实导航，泄漏只影响 bfcache 恢复那一次
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    if (releaseReveal) {
      try { releaseReveal(); } catch { /* 卸载阶段不值得再报错 */ }
      releaseReveal = null;
    }
  }, { once: true });
}

// 先把命名空间与服务对象准备好，再启动 —— 反过来的话，启动过程中
// 任何同步代码访问 window.XINGHE.app 都会拿到 undefined。
export const app = {
  version: APP_VERSION,
  buildTime: BUILD_TIME,
  /** 启动完成的 Promise（调试时 `await XINGHE.app.ready` 可等首屏就绪，不含闸机） */
  get ready() { return bootPromise; },
  refresh,
  getState,
  whenGateReady,
  load: loadData,
  // 调试时最常用的几个引用，省得再 import 一遍
  gate,
  api,
  store,
  bus,
  log,
};

exposeNamespace();

bootstrap().catch((err) => handleGlobalError(err, '首页启动'));

export default app;
