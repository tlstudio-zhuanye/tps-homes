// @module gate/ui
// @depends core/bus,core/config,core/dom,core/format,core/log,core/store,core/utils,gate/turnstile
// 闸机 UI：全屏遮罩 / DEMO 角标 / 人机验证弹层 / 导航栏状态胶囊。
//
// 约束与取舍：
//  1. 本文件**不 import gate.js**（gate.js 已经 import 了本文件）。GateManager 实例
//     通过参数传入，缺省时读 window.XINGHE.gate —— 架构 §4 保证它在模块求值时就挂好了。
//     这样依赖是单向的 gate → ui，不会出现循环导入的 TDZ 问题。
//  2. 样式全部复用 assets/css 里已有的类（overlays.css 的 .gate-*、.modal-*、
//     .status-pill，components.css 的 .btn、.badge）。本文件只写内联的几何属性
//     （宽度/最小高度），不写任何颜色字面量。
//  3. 遮罩延迟到首帧绘制之后才插入 DOM，保证页面内容（骨架）先出，不被闸机脚本拖住 FCP。
//  4. 图标用 Lucide 的 path 数据内联，不引 CDN、不自己画插画。

import { config } from '../core/config.js';
import { bus, EVT } from '../core/bus.js';
import { store } from '../core/store.js';
import { log, dumpLogs } from '../core/log.js';
import { h, clear, setText, trapFocus, toggleClass, domReady } from '../core/dom.js';
import { compact } from '../core/format.js';
import { prefersReducedMotion, downloadBlob, clamp } from '../core/utils.js';
import * as turnstile from './turnstile.js';

const uiLog = log.child('gate/ui');

/** core/bus.js 目前没有 GATE_FAIL 常量；与 gate.js 用同一个兜底字符串 */
const EVT_GATE_FAIL = EVT.GATE_FAIL || 'gate:fail';

/* ============================================================================
 * 图标（取自 assets/vendor/lucide.js，只内联用到的 path 数据）
 * ========================================================================== */

const ICONS = Object.freeze({
  refresh: [
    ['path', { d: 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8' }],
    ['path', { d: 'M21 3v5h-5' }],
    ['path', { d: 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16' }],
    ['path', { d: 'M8 16H3v5' }],
  ],
  download: [
    ['path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }],
    ['polyline', { points: '7 10 12 15 17 10' }],
    ['line', { x1: '12', x2: '12', y1: '15', y2: '3' }],
  ],
  close: [
    ['path', { d: 'M18 6 6 18' }],
    ['path', { d: 'm6 6 12 12' }],
  ],
  shieldAlert: [
    ['path', { d: 'M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z' }],
    ['path', { d: 'M12 8v4' }],
    ['path', { d: 'M12 16h.01' }],
  ],
  clock: [
    ['circle', { cx: '12', cy: '12', r: '10' }],
    ['polyline', { points: '12 6 12 12 16.5 12' }],
  ],
});

let uidSeq = 0;
/** 生成 DOM id：多个页面可能同时挂两个弹层，必须保证唯一 */
function nextId(prefix) {
  uidSeq += 1;
  return `${prefix}-${uidSeq}`;
}

/**
 * 内联一个 Lucide 图标。
 * @param {keyof typeof ICONS} name
 * @param {{size?: number, className?: string}} [options]
 */
function icon(name, { size = 16, className = '' } = {}) {
  const shapes = ICONS[name];
  if (!shapes) return null;
  const root = document.createElementNS('http://www.w3.org/2000/svg', 'svg');
  root.setAttribute('viewBox', '0 0 24 24');
  root.setAttribute('width', String(size));
  root.setAttribute('height', String(size));
  root.setAttribute('fill', 'none');
  root.setAttribute('stroke', 'currentColor');
  root.setAttribute('stroke-width', '2');
  root.setAttribute('stroke-linecap', 'round');
  root.setAttribute('stroke-linejoin', 'round');
  root.setAttribute('aria-hidden', 'true');
  root.setAttribute('focusable', 'false');
  if (className) root.setAttribute('class', className);
  for (const [tag, attrs] of shapes) {
    const node = document.createElementNS('http://www.w3.org/2000/svg', tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    root.appendChild(node);
  }
  return root;
}

/** 取 GateManager：优先显式传入，其次全局命名空间（架构 §4） */
function resolveManager(explicit) {
  if (explicit) return explicit;
  const ns = typeof window !== 'undefined' ? window.XINGHE : null;
  return (ns && ns.gate) || null;
}

/* ============================================================================
 * 文案
 * ========================================================================== */

/** 阶段 → 遮罩文案与进度基线。progress 是 0..1 的基线，pow 阶段会叠加真实进度 */
const STAGE_TEXT = Object.freeze({
  idle: {
    state: 'boot',
    title: '正在校验浏览器环境…',
    text: '正在准备安全连接，请稍候。',
    progress: 0.02,
  },
  fingerprint: {
    state: 'boot',
    title: '正在校验浏览器环境…',
    text: '正在采集浏览器特征，用于把本次访问与你的设备绑定。',
    progress: 0.1,
  },
  pow: {
    state: 'pow',
    title: '正在完成安全校验…',
    text: '正在本地计算工作量证明，不会上传任何页面数据。',
    progress: 0.2,
  },
  turnstile: {
    state: 'turnstile',
    title: '需要一次人机验证',
    text: '为保护服务，请在弹出的窗口中完成一次验证，完成后会自动继续。',
    progress: 0.9,
  },
  session: {
    state: 'session',
    title: '正在建立安全通道…',
    text: '正在向服务端换取 10 分钟有效的访问凭证。',
    progress: 0.95,
  },
  ready: {
    state: 'ready',
    title: '验证完成',
    text: '安全通道已建立，正在进入页面…',
    progress: 1,
  },
  error: {
    state: 'error',
    title: '安全校验未通过',
    text: '暂时无法建立安全连接。可以重试，或下载诊断日志反馈给我们。',
    progress: 1,
  },
});

/** 错误码 → 用户能看懂的中文说明（不直接抛服务端文案） */
const ERROR_TEXT = Object.freeze({
  TURNSTILE_UNAVAILABLE: '人机验证组件加载失败。国内网络访问 challenges.cloudflare.com 常被拦截，请检查网络或代理后重试。',
  TURNSTILE_TIMEOUT: '人机验证超时，请重新点一次验证。',
  TURNSTILE_EXPIRED: '人机验证已过期，请重新验证。',
  TURNSTILE_FAILED: '人机验证未通过，请重试。',
  TURNSTILE_CANCELLED: '你取消了人机验证，安全校验未完成。',
  TURNSTILE_DISABLED: '当前部署未启用人机验证，但服务端仍要求验证，请联系管理员检查配置。',
  TURNSTILE_BAD_CONTAINER: '人机验证容器异常，请刷新页面重试。',
  POW_FAILED: '工作量证明校验失败，请重试。',
  FINGERPRINT_FAILED: '无法采集浏览器指纹，请关闭隐私插件或换一个浏览器后重试。',
  NETWORK: '无法连接验证服务，请检查网络后重试。',
  TIMEOUT: '连接验证服务超时，请检查网络后重试。',
  RATE_LIMITED: '请求过于频繁，请等待 1 分钟后再试。',
  GATE_DESTROYED: '安全校验已被取消，请刷新页面。',
  GATE_NOT_READY: '安全通道尚未建立，请稍候重试。',
  KEY_MISSING: '服务端未签发访问凭证，请重试。',
});

/** @param {any} err @returns {string} */
function errorText(err) {
  if (!err) return STAGE_TEXT.error.text;
  const code = typeof err === 'string' ? err : err.code;
  const mapped = ERROR_TEXT[code];
  if (mapped) return mapped;
  const message = typeof err === 'string' ? '' : (err.message || '');
  return message || STAGE_TEXT.error.text;
}

/** 1234 → "1.2 kH/s" */
function hashRateText(perSec) {
  if (!Number.isFinite(perSec) || perSec <= 0) return '';
  if (perSec < 1000) return `${Math.round(perSec)} H/s`;
  if (perSec < 1e6) return `${compact(Math.round(perSec))} H/s`;
  return `${(perSec / 1e6).toFixed(1)} MH/s`;
}

/** 毫秒 → "预计剩余 8 秒" */
function etaText(ms) {
  if (!Number.isFinite(ms) || ms < 0) return '';
  if (ms < 1000) return '即将完成';
  if (ms < 60000) return `预计剩余 ${Math.ceil(ms / 1000)} 秒`;
  return `预计剩余 ${Math.ceil(ms / 60000)} 分钟`;
}

/* ============================================================================
 * 闸机全屏遮罩
 * ========================================================================== */

/** @type {ReturnType<typeof mountGateOverlay>|null} */
let overlayHandle = null;

/**
 * 挂载全屏闸机遮罩。
 * 幂等：重复调用返回同一个句柄。已经就绪时返回 null（不遮页面）。
 *
 * @param {{manager?: any, force?: boolean}} [options]
 * @returns {{el: HTMLElement|null, setStage: Function, destroy: Function}|null}
 */
export function mountGateOverlay(options = {}) {
  if (typeof document === 'undefined') return null;
  if (overlayHandle) return overlayHandle;
  const manager = resolveManager(options.manager);
  const current = store.get('gate') || 'idle';
  if (current === 'ready' && !options.force) return null;

  const titleId = nextId('gate-title');
  const descId = nextId('gate-desc');

  /* ---- DOM 骨架（类名与 overlays.css §13 严格对应） ---- */
  const spinner = h('div', { class: 'gate-spinner', 'aria-hidden': 'true' });
  const titleEl = h('h2', { class: 'gate-title', id: titleId }, STAGE_TEXT.idle.title);
  const textEl = h('p', { class: 'gate-text', id: descId }, STAGE_TEXT.idle.text);

  const barEl = h('div', { class: 'gate-progress-bar' });
  const progressEl = h('div', {
    class: 'gate-progress',
    role: 'progressbar',
    'aria-valuemin': '0',
    'aria-valuemax': '100',
    'aria-valuenow': '2',
    'aria-labelledby': titleId,
    'aria-describedby': descId,
  }, [barEl]);

  const statusTextEl = h('span', { class: 'gate-status-text' }, '正在启动…');
  const statusEl = h('div', {
    class: 'gate-status',
    // 阶段变化/哈希率由这里播报；polite 不打断读屏正在读的正文
    'aria-live': 'polite',
    'aria-atomic': 'true',
  }, [h('span', { class: 'gate-status-dot', 'aria-hidden': 'true' }), statusTextEl]);

  const errorEl = h('p', { class: 'gate-error', hidden: true, role: 'alert' });

  const retryBtn = h('button', {
    type: 'button',
    class: 'btn btn-primary btn-sm',
    hidden: true,
  }, [icon('refresh'), '重试']);
  const logBtn = h('button', {
    type: 'button',
    class: 'btn btn-ghost btn-sm',
    title: '下载前端诊断日志，便于反馈问题',
  }, [icon('download'), '下载日志']);
  const actionsEl = h('div', { class: 'gate-actions' }, [retryBtn, logBtn]);

  const cardEl = h('div', { class: 'gate-card' }, [
    spinner, titleEl, textEl, progressEl, statusEl, errorEl, actionsEl,
  ]);

  const root = h('div', {
    class: 'gate-overlay',
    'data-state': 'boot',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': titleId,
    'aria-describedby': descId,
    'aria-busy': 'true',
    tabindex: '-1',
  }, [cardEl]);

  /* ---- 内部状态 ---- */
  let destroyed = false;
  let attached = false;
  let closing = false;
  let stage = current;
  let lastFocused = null;
  let releaseTrap = null;
  /** @type {Array<Function>} 订阅解绑函数；destroy() 里统一调用 */
  const subscriptions = [];

  /** @param {number} ratio */
  function paintProgress(ratio) {
    const value = clamp(Number(ratio) || 0, 0, 1);
    // 进度走 CSS 自定义属性：overlays.css 用 transform: scaleX(var(--progress)) 驱动，
    // 这样动画在合成层跑，不会触发布局
    barEl.style.setProperty('--progress', String(value));
    progressEl.setAttribute('aria-valuenow', String(Math.round(value * 100)));
  }

  /** 根据当前阶段与 PoW 详情刷新状态行 */
  function paintStatus(extra = null) {
    if (stage === 'pow') {
      const parts = [];
      if (extra && extra.hashesPerSec) parts.push(hashRateText(extra.hashesPerSec));
      if (extra && Number.isFinite(extra.etaMs)) {
        const eta = etaText(extra.etaMs);
        if (eta) parts.push(eta);
      }
      if (extra && Number.isFinite(extra.progress)) {
        parts.push(`${Math.round(clamp(extra.progress, 0, 1) * 100)}%`);
      }
      setText(statusTextEl, parts.length ? parts.join(' · ') : '正在启动计算线程…');
      return;
    }
    if (stage === 'fingerprint') { setText(statusTextEl, '正在采集设备特征…'); return; }
    if (stage === 'turnstile') { setText(statusTextEl, '等待人机验证…'); return; }
    if (stage === 'session') { setText(statusTextEl, '正在换取访问凭证…'); return; }
    if (stage === 'error') { setText(statusTextEl, '已停止'); return; }
    if (stage === 'ready') { setText(statusTextEl, '安全通道已建立'); return; }
    setText(statusTextEl, '正在启动…');
  }

  /**
   * 切换阶段。
   * @param {string} next
   * @param {{ratio?: number, extra?: any}} [detail]
   */
  function setStage(next, detail = {}) {
    if (destroyed) return;
    const cfg = STAGE_TEXT[next] || STAGE_TEXT.idle;
    stage = next;
    root.setAttribute('data-state', cfg.state);
    setText(titleEl, cfg.title);
    setText(textEl, cfg.text);
    paintProgress(detail.ratio != null ? detail.ratio : cfg.progress);
    paintStatus(detail.extra || null);

    const failed = next === 'error';
    root.setAttribute('aria-busy', failed || next === 'ready' ? 'false' : 'true');
    // 需要用户动手（人机验证）或已经失败时，细进度条不够用了，升级成全屏
    if ((failed || next === 'turnstile') && typeof promote === 'function') promote();
    toggleClass(cardEl, 'gate-card--error', failed);
    retryBtn.hidden = !failed;
    if (failed) {
      // 失败后焦点落到「重试」：键盘用户不用 Tab 找
      requestAnimationFrame(() => {
        if (!destroyed && retryBtn.isConnected) retryBtn.focus({ preventScroll: true });
      });
    }
  }

  /** 显示错误详情 */
  function showError(err) {
    setStage('error');
    errorEl.hidden = false;
    setText(errorEl, errorText(err));
    const code = err && typeof err === 'object' ? err.code : err;
    if (code) errorEl.dataset.code = String(code);
    uiLog.warn(`闸机遮罩进入失败态：${code || 'UNKNOWN'}`);
  }

  /** 成功后淡出并移除 */
  function finish() {
    if (destroyed || closing) return;
    closing = true;
    setStage('ready');
    root.classList.add('is-closing');
    const reduce = prefersReducedMotion();
    const remove = () => destroy();
    if (reduce) {
      // 减少动效时没有 animationend，直接下一帧移除
      setTimeout(remove, 0);
      return;
    }
    let done = false;
    const once = () => {
      if (done) return;
      done = true;
      remove();
    };
    root.addEventListener('animationend', once, { once: true });
    // 兜底：某些浏览器在元素不可见时不会派发 animationend
    setTimeout(once, 420);
  }

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    if (compactTimer) { clearTimeout(compactTimer); compactTimer = null; }
    for (const off of subscriptions) {
      try { off(); } catch { /* noop */ }
    }
    subscriptions.length = 0;
    if (releaseTrap) {
      try { releaseTrap(); } catch { /* noop */ }
      releaseTrap = null;
    }
    document.body.classList.remove('gate-open');
    if (root.parentNode) root.parentNode.removeChild(root);
    clear(root);
    if (lastFocused && typeof lastFocused.focus === 'function' && lastFocused.isConnected) {
      try { lastFocused.focus({ preventScroll: true }); } catch { /* noop */ }
    }
    if (overlayHandle && overlayHandle.el === root) overlayHandle = null;
    uiLog.debug('闸机遮罩已移除');
  }

  /* ---- 交互 ---- */
  retryBtn.addEventListener('click', () => {
    if (!manager || typeof manager.retry !== 'function') {
      uiLog.error('缺少 GateManager，无法重试');
      return;
    }
    retryBtn.disabled = true;
    errorEl.hidden = true;
    setStage('idle');
    Promise.resolve(manager.retry())
      .catch((err) => { showError(err); })
      .finally(() => { if (!destroyed) retryBtn.disabled = false; });
  });

  logBtn.addEventListener('click', () => {
    try {
      const text = dumpLogs();
      downloadBlob(
        new Blob([text], { type: 'text/plain;charset=utf-8' }),
        `xinghe-gate-${new Date().toISOString().replace(/[:.]/g, '-')}.txt`,
      );
    } catch (e) {
      uiLog.error('诊断日志导出失败', e);
    }
  });

  /* ---- 订阅 ---- */
  subscriptions.push(bus.on(EVT.GATE_STATE, (payload) => {
    if (!payload || destroyed) return;
    if (payload.state === 'ready') { finish(); return; }
    if (payload.state === 'error') { showError(store.get('gateError')); return; }
    setStage(payload.state);
  }));

  subscriptions.push(bus.on(EVT.POW_START, () => {
    if (destroyed) return;
    setStage('pow', { ratio: STAGE_TEXT.pow.progress });
  }));

  subscriptions.push(bus.on(EVT.POW_PROGRESS, (payload) => {
    if (destroyed || !payload || payload.stage !== 'pow') return;
    if (stage !== 'pow') setStage('pow');
    const cfg = STAGE_TEXT.pow;
    // PoW 阶段把 0.2~0.9 留给真实进度，避免进度条在 20% 处卡死
    paintProgress(cfg.progress + clamp(payload.progress, 0, 1) * (STAGE_TEXT.turnstile.progress - cfg.progress - 0.02));
    paintStatus(payload);
  }));

  subscriptions.push(bus.on(EVT_GATE_FAIL, (err) => {
    if (!destroyed) showError(err);
  }));

  /**
   * 静默优先：先只显示顶部一条细进度条（不锁滚动、不抢焦点、不挡内容），
   * 只有闸机超过 compactDelayMs 还没好、或者失败了，才升级成全屏遮罩。
   * 这样「打开页面静默过 PoW」不会变成「打开页面先看两秒遮罩」。
   * 注意：必须声明在首次 setStage() 之前 —— setStage 会调 promote()，早于声明会踩 TDZ。
   */
  const compactDelayMs = Number.isFinite(options.compactDelayMs) ? options.compactDelayMs : 1800;
  let compact = true;
  let compactTimer = null;

  /* ---- 首次渲染 ---- */
  setStage(stage);

  /** 升级成全屏遮罩（挡内容 + 锁滚动 + 焦点陷阱） */
  function promote() {
    if (destroyed || !compact) return;
    compact = false;
    if (compactTimer) { clearTimeout(compactTimer); compactTimer = null; }
    root.removeAttribute('data-compact');
    root.setAttribute('aria-modal', 'true');
    if (attached) {
      document.body.classList.add('gate-open');
      releaseTrap = trapFocus(root);
      try { root.focus({ preventScroll: true }); } catch { /* 老 Safari */ }
    }
  }

  /** 首帧之后再插入 DOM：让页面内容先画出来，遮罩不要抢 FCP */
  function attach() {
    if (destroyed || attached) return;
    if (store.get('gate') === 'ready') { destroy(); return; }
    attached = true;
    lastFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    if (compact) {
      root.setAttribute('data-compact', 'true');
      root.setAttribute('aria-modal', 'false');
    }
    document.body.appendChild(root);
    if (compact) {
      compactTimer = setTimeout(promote, compactDelayMs);
    } else {
      document.body.classList.add('gate-open');
      releaseTrap = trapFocus(root);
      try { root.focus({ preventScroll: true }); } catch { /* 老 Safari 不支持 preventScroll，忽略 */ }
    }
  }

  const schedule = () => {
    if (typeof requestAnimationFrame === 'function') {
      // 双 rAF ≈ 首帧绘制之后，保证内容先出
      requestAnimationFrame(() => requestAnimationFrame(attach));
    } else {
      setTimeout(attach, 16);
    }
  };
  if (document.body) schedule();
  else domReady().then(schedule).catch(() => schedule());

  overlayHandle = { el: root, setStage, showError, finish, destroy };
  return overlayHandle;
}

/* ============================================================================
 * DEMO 角标
 * ========================================================================== */

/** @type {HTMLElement|null} */
let demoBadgeEl = null;

/**
 * 右下角 DEMO 角标（STATUS-MODEL §8 强制）。只在 config.demo === true 时挂载。
 * 幂等：重复调用返回同一个元素；页面里已有同类元素时直接复用。
 * @returns {HTMLElement|null}
 */
export function mountDemoBadge() {
  if (typeof document === 'undefined') return null;
  if (!config.demo) return null;
  if (demoBadgeEl && demoBadgeEl.isConnected) return demoBadgeEl;

  const existing = document.querySelector('.demo-badge, [data-role="demo-badge"]');
  if (existing instanceof HTMLElement) {
    demoBadgeEl = existing;
    return existing;
  }

  const el = h('span', {
    class: 'demo-badge',
    'data-role': 'demo-badge',
    // role=note：读屏会念出来，但不会像 alert 那样打断；
    // 视觉上是英文 DEMO，aria-label 给出中文全称。
    role: 'note',
    'aria-label': '离线环境',
    title: '离线环境',
  }, 'DEMO');

  const attach = () => {
    if (!document.body) return;
    document.body.appendChild(el);
  };
  if (document.body) attach();
  else domReady().then(attach).catch(() => {});

  demoBadgeEl = el;
  return el;
}

/* ============================================================================
 * 人机验证弹层
 * ========================================================================== */

/**
 * 弹出人机验证层。
 * 返回同步句柄：{ close(), done }。done 在用户完成验证后 resolve(token)，
 * 取消/失败时 reject(带 code 的 Error)。
 * 成功后**不自动关闭** —— 调用方要先把 token 交给服务端，再 close()，
 * 否则一次性 token 有被提前作废的风险。
 *
 * @param {{purpose?: string, manager?: any}} [options]
 * @returns {{close: Function, done: Promise<string>, el: HTMLElement}|null}
 */
export function mountTurnstileModal(options = {}) {
  if (typeof document === 'undefined' || !document.body) return null;

  const purpose = String(options.purpose || 'gate');
  const titleId = nextId('gate-ts-title');
  const descId = nextId('gate-ts-desc');

  /* ---- DOM ---- */
  const closeBtn = h('button', {
    type: 'button',
    class: 'modal-close',
    'aria-label': '关闭安全验证',
  }, [icon('close', { size: 16 })]);
  const cancelBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, '取消');
  const retryBtn = h('button', { type: 'button', class: 'btn btn-outline btn-sm', hidden: true }, [icon('refresh'), '重新加载']);
  const errorEl = h('p', { class: 'gate-error', hidden: true, role: 'alert' });
  const hintEl = h('p', { class: 'gate-hint' }, '验证通过后会自动继续。若长时间无响应，请检查网络是否能访问 challenges.cloudflare.com。');

  // Cloudflare 需要一个有尺寸的容器；overlays.css 的 .gate-turnstile:empty 会把
  // 高度压到 0，这里用内联 min-height 顶住（纯几何属性，不涉及颜色）
  const tsContainer = h('div', {
    class: 'gate-turnstile',
    style: { minHeight: '66px' },
  });

  const panel = h('div', {
    class: 'modal-panel',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-labelledby': titleId,
    'aria-describedby': descId,
    tabindex: '-1',
  }, [
    h('div', { class: 'modal-header' }, [
      h('div', { class: 'modal-heading' }, [
        h('h2', { class: 'modal-title', id: titleId }, '安全验证'),
        h('p', { class: 'modal-desc', id: descId }, '为保护服务，请完成一次人机验证'),
      ]),
      closeBtn,
    ]),
    h('div', { class: 'modal-body' }, [tsContainer, errorEl, hintEl]),
    h('div', { class: 'modal-footer' }, [
      h('div', { class: 'modal-actions' }, [retryBtn, cancelBtn]),
    ]),
  ]);

  const root = h('div', { class: 'modal modal-sm' }, [
    h('div', { class: 'modal-backdrop' }),
    panel,
  ]);

  /* ---- 状态 ---- */
  let settled = false;
  let closed = false;
  let widgetId = null;
  let attempt = 0;
  let releaseTrap = null;
  let lastFocused = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  let resolveDone;
  let rejectDone;
  const done = new Promise((resolve, reject) => {
    resolveDone = resolve;
    rejectDone = reject;
  });
  // 调用方可能只关心「弹过」，这里挂一个空 catch 防止 UnhandledRejection
  done.catch(() => {});

  /** @param {string} message @param {string} code */
  function makeError(message, code) {
    const err = new Error(message);
    err.code = code;
    return err;
  }

  function settle(err, token) {
    if (settled) return;
    settled = true;
    if (err) rejectDone(err);
    else resolveDone(token);
  }

  function setBusy(busy) {
    cancelBtn.disabled = busy;
    closeBtn.disabled = busy;
    panel.setAttribute('aria-busy', busy ? 'true' : 'false');
  }

  function showError(err) {
    const code = (err && err.code) || 'TURNSTILE_FAILED';
    errorEl.hidden = false;
    setText(errorEl, errorText(err));
    errorEl.dataset.code = code;
    // 只有「组件没加载起来」才给重新加载按钮；验证被拒/过期应该让用户重新点挑战
    retryBtn.hidden = !['TURNSTILE_UNAVAILABLE', 'TURNSTILE_BAD_CONTAINER', 'TURNSTILE_RENDER_FAILED'].includes(code);
    hintEl.hidden = true;
    uiLog.warn(`人机验证失败：${code}`);
  }

  function clearError() {
    errorEl.hidden = true;
    delete errorEl.dataset.code;
    hintEl.hidden = false;
    retryBtn.hidden = true;
  }

  /** 执行一次挑战 */
  async function run() {
    if (closed || settled) return;
    attempt += 1;
    const myAttempt = attempt;
    clearError();
    setBusy(true);
    setText(hintEl, '正在加载人机验证组件…');

    try {
      await turnstile.loadTurnstile();
      if (closed || settled || myAttempt !== attempt) return;
      clear(tsContainer);
      // 等一帧确保容器已经有布局尺寸，Cloudflare 对 0 尺寸容器会直接抛错
      await new Promise((resolve) => requestAnimationFrame(() => resolve()));
      if (closed || settled || myAttempt !== attempt) return;

      setText(hintEl, '请在下方完成验证，通过后会自动继续。');
      const token = await turnstile.execute(tsContainer, {
        action: purpose,
        theme: 'auto',
        language: 'zh-cn',
        onWidget: (id) => { widgetId = id; },
      });
      if (closed || settled) return;
      // 成功：停在「验证通过」态，等调用方 close()
      setBusy(false);
      setText(hintEl, '验证通过，正在继续…');
      setText(errorEl, '');
      settle(null, token);
    } catch (err) {
      if (closed || settled) return;
      setBusy(false);
      showError(err);
      settle(err);
    }
  }

  /**
   * 关闭弹层。
   * @param {{cancel?: boolean}} [opts] cancel=true（默认）时若还没拿到 token，done 会被 reject
   */
  function close(opts = {}) {
    if (closed) return;
    closed = true;
    const cancel = opts.cancel !== false;
    if (cancel && !settled) {
      settle(makeError('人机验证已取消', 'TURNSTILE_CANCELLED'));
    }
    if (releaseTrap) {
      try { releaseTrap(); } catch { /* noop */ }
      releaseTrap = null;
    }
    document.body.classList.remove('modal-open');
    // 先把 widget 摘掉，再移除 DOM，避免 Cloudflare 的 iframe 泄漏
    if (widgetId != null) {
      try { turnstile.remove(widgetId); } catch { /* noop */ }
      widgetId = null;
    }
    root.classList.add('is-closing');
    const remove = () => { if (root.parentNode) root.parentNode.removeChild(root); };
    if (prefersReducedMotion()) {
      setTimeout(remove, 0);
    } else {
      let removed = false;
      const once = () => { if (!removed) { removed = true; remove(); } };
      root.addEventListener('animationend', once, { once: true });
      setTimeout(once, 300);
    }
    if (lastFocused && typeof lastFocused.focus === 'function' && lastFocused.isConnected) {
      try { lastFocused.focus({ preventScroll: true }); } catch { /* noop */ }
    }
  }

  /* ---- 交互 ---- */
  closeBtn.addEventListener('click', () => close());
  cancelBtn.addEventListener('click', () => close());
  retryBtn.addEventListener('click', () => { run(); });
  // Esc 关闭：modal 的通用约定
  const onKeyDown = (event) => {
    if (event.key === 'Escape' && !settled) {
      event.preventDefault();
      close();
    }
  };
  root.addEventListener('keydown', onKeyDown);
  // 点遮罩关闭（面板内部不关）
  root.addEventListener('click', (event) => {
    if (event.target === root || (event.target instanceof Element && event.target.classList.contains('modal-backdrop'))) {
      close();
    }
  });

  /* ---- 挂载 ---- */
  document.body.appendChild(root);
  document.body.classList.add('modal-open');
  releaseTrap = trapFocus(panel);
  try {
    panel.focus({ preventScroll: true });
  } catch { /* noop */ }

  // 首帧后再渲染挑战，确保面板已完成布局；run() 内部已经处理了所有失败路径，
  // 这里再挂一个空 catch 只为防止极端情况下漏网的 rejection。
  requestAnimationFrame(() => { run().catch(() => { /* 由 showError/settle 处理 */ }); });

  return {
    el: root,
    close,
    done,
    /** 手动复位当前 widget（提交 token 之后调用更安全，见文件头注释） */
    reset() {
      if (widgetId != null) turnstile.reset(widgetId);
    },
  };
}

/* ============================================================================
 * 导航栏状态胶囊
 * ========================================================================== */

/** @type {ReturnType<typeof mountGateStatusPill>|null} */
let pillHandle = null;

/**
 * 导航栏右侧的闸机状态胶囊：倒计时 + 点击手动续期。
 * 找不到挂载点时返回 null（这是可选项，页面没放容器就不挂）。
 *
 * @param {{manager?: any, container?: Element|string}} [options]
 * @returns {{el: HTMLElement, destroy: Function}|null}
 */
export function mountGateStatusPill(options = {}) {
  if (typeof document === 'undefined') return null;
  if (pillHandle) return pillHandle;

  let container = options.container || null;
  if (typeof container === 'string') container = document.querySelector(container);
  if (!container) container = document.querySelector('[data-gate-pill], [data-gate-status-pill]');
  if (!(container instanceof Element)) return null;

  const manager = resolveManager(options.manager);

  const dot = h('span', { class: 'status-pill-dot', 'aria-hidden': 'true' });
  const label = h('span', { class: 'status-pill-text' }, '安全校验中');
  const btn = h('button', {
    type: 'button',
    class: 'status-pill',
    'data-status': 'under_maintenance',
    // 倒计时每秒变化，交给 aria-label 在状态切换时播报，不做 aria-live 刷屏
    'aria-live': 'off',
    title: '点击重新校验安全通道',
  }, [dot, label]);
  // .status-pill 是为 <span> 设计的，套在 <button> 上需要补两条非颜色属性
  btn.style.fontFamily = 'inherit';
  btn.style.cursor = 'pointer';

  container.appendChild(btn);

  let destroyed = false;
  let timer = 0;
  let lastState = '';

  function statusFor(state) {
    if (state === 'ready') return 'operational';
    if (state === 'error') return 'major_outage';
    return 'under_maintenance';
  }

  function render() {
    if (destroyed) return;
    const state = (manager && typeof manager.getState === 'function') ? manager.getState() : (store.get('gate') || 'idle');
    const ready = manager && typeof manager.isReady === 'function' ? manager.isReady() : state === 'ready';
    const remaining = manager && typeof manager.remainingMs === 'function' ? manager.remainingMs() : 0;

    btn.setAttribute('data-status', statusFor(ready ? 'ready' : state));

    if (ready) {
      const total = Math.max(0, Math.ceil(remaining / 1000));
      const mm = String(Math.floor(total / 60)).padStart(2, '0');
      const ss = String(total % 60).padStart(2, '0');
      setText(label, `已验证 ${mm}:${ss}`);
      if (lastState !== 'ready') btn.setAttribute('aria-label', '安全通道已就绪，点击可立即续期');
      btn.title = '安全通道已就绪，点击立即续期';
    } else if (state === 'error') {
      setText(label, '验证失败 · 点击重试');
      if (lastState !== 'error') btn.setAttribute('aria-label', '安全校验失败，点击重试');
      btn.title = '安全校验失败，点击重试';
    } else {
      setText(label, '安全校验中');
      if (lastState !== state) btn.setAttribute('aria-label', '正在进行安全校验');
      btn.title = '正在进行安全校验';
    }
    lastState = ready ? 'ready' : state;
  }

  function onClick() {
    if (!manager) return;
    const state = typeof manager.getState === 'function' ? manager.getState() : 'idle';
    const ready = typeof manager.isReady === 'function' && manager.isReady();
    const task = (state === 'error' || !ready)
      ? (typeof manager.retry === 'function' ? manager.retry() : Promise.resolve())
      : (typeof manager.refresh === 'function' ? manager.refresh() : manager.onKeyExpired());
    Promise.resolve(task).catch(() => { /* 失败态由 store/事件驱动 UI 更新 */ });
    render();
  }

  btn.addEventListener('click', onClick);

  const offs = [
    bus.on(EVT.GATE_STATE, render),
    bus.on(EVT.GATE_READY, render),
    bus.on(EVT.GATE_EXPIRED, render),
    bus.on(EVT_GATE_FAIL, render),
  ];

  render();
  // 倒计时每秒刷新；元素被外部移除时自动停表，避免定时器泄漏
  timer = setInterval(() => {
    if (destroyed) return;
    if (!btn.isConnected) { destroy(); return; }
    render();
  }, 1000);

  function destroy() {
    if (destroyed) return;
    destroyed = true;
    clearInterval(timer);
    for (const off of offs) {
      try { off(); } catch { /* noop */ }
    }
    if (btn.parentNode) btn.parentNode.removeChild(btn);
    if (pillHandle && pillHandle.el === btn) pillHandle = null;
  }

  pillHandle = { el: btn, render, destroy };
  return pillHandle;
}

/* ============================================================================
 * 统一清理
 * ========================================================================== */

/** 页面切换/卸载时一次性收掉本模块挂的所有 UI */
export function unmountGateUi() {
  if (overlayHandle) {
    try { overlayHandle.destroy(); } catch { /* noop */ }
    overlayHandle = null;
  }
  if (pillHandle) {
    try { pillHandle.destroy(); } catch { /* noop */ }
    pillHandle = null;
  }
  if (demoBadgeEl) {
    if (demoBadgeEl.parentNode) demoBadgeEl.parentNode.removeChild(demoBadgeEl);
    demoBadgeEl = null;
  }
}

export default {
  mountGateOverlay,
  mountDemoBadge,
  mountTurnstileModal,
  mountGateStatusPill,
  unmountGateUi,
};
