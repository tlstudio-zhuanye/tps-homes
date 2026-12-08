// @module core/ui
// @depends core/dom,core/bus,core/log,core/utils
//
// 通用 UI 层（纯 DOM，无第三方库）：toast / modal / confirm / tabs / dropdown /
// tooltip / spinner / skeleton。
//
// 三条约定（为什么这样定）：
//  1. 样式一律来自 assets/css：overlays.css 的 .toast/.modal/.dropdown/.dropdown-backdrop，
//     components.css 的 .tabs/.tab/.skeleton/.btn/.sr-only。本文件只写布局性质的
//     内联样式（display/flex/gap/宽高），**不写任何颜色**，否则深色模式会失配。
//  2. 组件的开合状态同时接受 class 与 data-* 属性（见 overlays.css 注释），这里统一
//     走属性，避免拼 class 字符串时把别人的类名覆盖掉。
//  3. ESC 用统一的「浮层栈」派发，而不是每个组件各挂一个 document 监听：嵌套时
//     （Modal 里开 Dropdown）只有最上层响应，否则一次 ESC 会连关两层。

import { h, svg, trapFocus, rafThrottle } from './dom.js';
import { bus, EVT } from './bus.js';
import { log } from './log.js';
import { prefersReducedMotion, uid } from './utils.js';

const uiLog = log.child('ui');

/** 可聚焦元素选择器：与 core/dom.js 的 trapFocus 保持同一份，避免两套口径 */
const FOCUSABLE = 'a[href],button:not([disabled]),textarea,input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';

/** 判断元素是否真的能被看到（隐藏的菜单项不能被 Tab/箭头键选中） */
function isVisible(el) {
  if (!el || !el.isConnected || el.hasAttribute('hidden')) return false;
  const rect = el.getBoundingClientRect();
  if (rect.width === 0 && rect.height === 0) return false;
  return getComputedStyle(el).visibility !== 'hidden';
}

function focusables(root) {
  return Array.from(root.querySelectorAll(FOCUSABLE)).filter(isVisible);
}

function isDisabled(el) {
  return el.disabled === true || el.getAttribute('aria-disabled') === 'true';
}

/**
 * 关闭动画结束后执行一次 done。
 * 降级动效时 CSS 里的 animation 是 none，animationend 永远不触发，
 * 所以必须用定时器兜底，否则节点会留在 DOM 里挡住点击。
 */
function afterExitAnimation(el, done, fallbackMs = 240) {
  let finished = false;
  const finish = () => {
    if (finished) return;
    finished = true;
    clearTimeout(timer);
    el.removeEventListener('animationend', finish);
    done();
  };
  const timer = setTimeout(finish, prefersReducedMotion() ? 0 : fallbackMs);
  el.addEventListener('animationend', finish);
}

/* ============================================================================
 * 浮层 ESC 栈
 * ========================================================================== */

/** @type {Array<{id:string, handler:Function}>} */
const escStack = [];
let escBound = false;

function onEscKeydown(e) {
  if (e.key !== 'Escape' || escStack.length === 0) return;
  const top = escStack[escStack.length - 1];
  e.preventDefault();
  // 阻止继续冒泡：外层 Modal 不应该被同一次 ESC 关掉
  e.stopPropagation();
  top.handler(e);
}

function pushEsc(id, handler) {
  escStack.push({ id, handler });
  if (escBound) return;
  escBound = true;
  document.addEventListener('keydown', onEscKeydown, true);
}

function popEsc(id) {
  const i = escStack.findIndex((x) => x.id === id);
  if (i >= 0) escStack.splice(i, 1);
}

/* ============================================================================
 * 图标（Lucide v0.469.0 的 path 数据，与 web/assets/vendor/lucide.js 一致）
 * 只抽用到的几个，内联成常量，避免为了几个图标去加载整个 vendor 包。
 * ========================================================================== */

const ICONS = Object.freeze({
  info: [['circle', { cx: 12, cy: 12, r: 10 }], ['path', { d: 'M12 16v-4' }], ['path', { d: 'M12 8h.01' }]],
  success: [['circle', { cx: 12, cy: 12, r: 10 }], ['path', { d: 'm9 12 2 2 4-4' }]],
  warn: [['path', { d: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3' }], ['path', { d: 'M12 9v4' }], ['path', { d: 'M12 17h.01' }]],
  error: [['circle', { cx: 12, cy: 12, r: 10 }], ['path', { d: 'm15 9-6 6' }], ['path', { d: 'm9 9 6 6' }]],
  close: [['path', { d: 'M18 6 6 18' }], ['path', { d: 'm6 6 12 12' }]],
  spinner: [['path', { d: 'M21 12a9 9 0 1 1-6.219-8.56' }]],
});

/**
 * 构造一个描边图标节点。
 * 尺寸交给 CSS（.toast-icon svg / .btn > svg 等），这里只给 24×24 的坐标系。
 */
function icon(name) {
  const parts = ICONS[name] || ICONS.info;
  const el = svg('svg', {
    viewBox: '0 0 24 24',
    width: 24,
    height: 24,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 2,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  });
  for (const [tag, attrs] of parts) el.appendChild(svg(tag, attrs));
  return el;
}

/* ============================================================================
 * 滚动锁（body.modal-open 由 overlays.css 提供）
 * 滚动条消失会让页面横向抖一下，这里按实际 gutter 宽度补 padding。
 * ========================================================================== */

let lockCount = 0;
let savedPaddingRight = '';

function lockBodyScroll() {
  lockCount += 1;
  if (lockCount > 1) return;
  savedPaddingRight = document.body.style.paddingRight;
  const gap = window.innerWidth - document.documentElement.clientWidth;
  if (gap > 0) document.body.style.paddingRight = `${gap}px`;
  document.body.classList.add('modal-open');
}

function unlockBodyScroll() {
  if (lockCount === 0) return;
  lockCount -= 1;
  if (lockCount > 0) return;
  document.body.classList.remove('modal-open');
  document.body.style.paddingRight = savedPaddingRight;
  savedPaddingRight = '';
}

/** 计数器被外部打断（例如有人直接 remove 了弹窗节点）时的兜底复位 */
function resetBodyScrollLock() {
  lockCount = 0;
  document.body.classList.remove('modal-open');
  document.body.style.paddingRight = savedPaddingRight;
  savedPaddingRight = '';
}

/* ============================================================================
 * Toast
 * ========================================================================== */

const MAX_TOASTS = 4;
const TOAST_TYPES = new Set(['info', 'success', 'warn', 'error']);

/** 兼容口语化写法：warning→warn、danger→error，其余非法值一律回落到 info */
function normalizeToastType(type) {
  if (type === 'warning') return 'warn';
  if (type === 'danger') return 'error';
  return TOAST_TYPES.has(type) ? type : 'info';
}

/** @type {Set<{id:string, el:HTMLElement, close:Function}>} */
const activeToasts = new Set();

let stackEl = null;
let stackOwned = false;

/**
 * 取（必要时创建）全局唯一的 Toast 容器。
 * 懒创建的原因：绝大多数页面一次 toast 都不会弹，不该为此多一个空节点。
 * @returns {HTMLElement}
 */
export function toastStack() {
  if (stackEl && stackEl.isConnected) return stackEl;
  let el = document.getElementById('toast-stack');
  stackOwned = !el;
  if (!el) {
    el = h('div', {
      id: 'toast-stack',
      class: 'toast-stack',
      // 容器本身不是 live region：每条 toast 自带 role=status/alert，
      // 两层都开会导致读屏重复播报
      role: 'region',
      'aria-label': '通知',
    });
  }
  const parent = document.body || document.documentElement;
  if (!el.isConnected) parent.appendChild(el);
  stackEl = el;
  ensureBusBridge();
  return el;
}

let bridgeInstalled = false;

/**
 * 让其他模块用 bus.emit(EVT.TOAST, { type, message }) 就能弹提示
 * （core/log.js 的 reportLogs 就是这么用的）。
 * 本模块自己广播的 TOAST 带 source:'ui'，这里跳过，否则会自激成死循环。
 */
function ensureBusBridge() {
  if (bridgeInstalled) return;
  bridgeInstalled = true;
  bus.on(EVT.TOAST, (payload) => {
    if (!payload || payload.source === 'ui') return;
    const text = payload.message ?? payload.text ?? '';
    if (!text) return;
    toast(text, {
      type: payload.type || 'info',
      duration: payload.duration,
      title: payload.title,
    });
  });
}

/**
 * 弹一条提示。
 * @param {string} message 正文
 * @param {{type?:'info'|'success'|'warn'|'error'|'warning'|'danger', duration?:number, title?:string}} [options]
 *        duration <= 0 表示不自动消失（必须手动关）
 * @returns {{id:string, el:HTMLElement, close:()=>void}}
 */
export function toast(message, { type = 'info', duration = 3200, title } = {}) {
  const stack = toastStack();
  const kind = normalizeToastType(type);
  const text = String(message ?? '');
  const total = Number(duration);
  const autoClose = Number.isFinite(total) && total > 0 ? total : 0;
  const id = uid('toast');
  const titleText = title == null ? '' : String(title);

  const closeBtn = h('button', { class: 'toast-close', type: 'button', 'aria-label': '关闭提示' }, [icon('close')]);

  const el = h('div', {
    class: autoClose > 0 ? 'toast toast--pausable' : 'toast',
    'data-type': kind,
    'data-toast-id': id,
    // 报错用 alert（打断当前朗读），其余用 status（排队朗读）
    role: kind === 'error' || kind === 'warn' ? 'alert' : 'status',
    'aria-atomic': 'true',
  }, [
    h('span', { class: 'toast-icon' }, [icon(kind)]),
    h('div', { class: 'toast-body' }, [
      titleText ? h('p', { class: 'toast-title', text: titleText }) : null,
      h('p', { class: 'toast-msg', text }),
    ]),
    closeBtn,
    autoClose > 0 ? h('span', { class: 'toast-progress', 'aria-hidden': 'true' }) : null,
  ]);

  // 进度条的动画时长与 JS 定时器必须用同一个值，否则视觉上"走完了却不消失"
  if (autoClose > 0) el.style.setProperty('--toast-duration', `${autoClose}ms`);

  let closed = false;
  let timer = null;
  let remaining = autoClose;
  let startedAt = 0;

  function arm(ms) {
    if (ms <= 0) return;
    startedAt = Date.now();
    timer = setTimeout(() => close('timeout'), ms);
  }

  function pause() {
    if (!timer) return;
    clearTimeout(timer);
    timer = null;
    remaining = Math.max(0, remaining - (Date.now() - startedAt));
  }

  function resume() {
    if (closed || timer || remaining <= 0) return;
    // 焦点还在 toast 里时不要恢复计时：读屏用户可能正在读关闭按钮
    if (el.contains(document.activeElement)) return;
    arm(remaining);
  }

  function close(reason = 'api') {
    if (closed) return;
    closed = true;
    if (timer) {
      clearTimeout(timer);
      timer = null;
    }
    el.removeEventListener('pointerenter', pause);
    el.removeEventListener('pointerleave', resume);
    el.removeEventListener('focusin', pause);
    el.removeEventListener('focusout', onFocusOut);
    closeBtn.removeEventListener('click', onCloseClick);
    activeToasts.delete(entry);
    el.classList.add('is-closing');
    bus.emit(EVT.TOAST, {
      source: 'ui',
      phase: 'close',
      reason,
      id,
      type: kind,
      title: titleText,
      message: text,
    });
    afterExitAnimation(el, () => {
      el.remove();
      // 最后一条消失后连容器一起撤掉，否则页面上永远留着一个空的 fixed 层
      if (stackOwned && stackEl && activeToasts.size === 0 && stackEl.childElementCount === 0) {
        stackEl.remove();
        stackEl = null;
        stackOwned = false;
      }
    }, 200);
  }

  function onCloseClick() {
    close('button');
  }

  function onFocusOut(e) {
    if (el.contains(e.relatedTarget)) return;
    resume();
  }

  const entry = { id, el, close };
  activeToasts.add(entry);
  stack.appendChild(el);

  // 超出上限时挤掉最旧的一条，避免刷屏把整屏盖住
  while (activeToasts.size > MAX_TOASTS) {
    const oldest = activeToasts.values().next().value;
    if (!oldest || oldest === entry) break;
    oldest.close('overflow');
  }

  closeBtn.addEventListener('click', onCloseClick);
  if (autoClose > 0) {
    el.addEventListener('pointerenter', pause);
    el.addEventListener('pointerleave', resume);
    el.addEventListener('focusin', pause);
    el.addEventListener('focusout', onFocusOut);
    arm(autoClose);
  }

  bus.emit(EVT.TOAST, {
    source: 'ui',
    phase: 'show',
    id,
    type: kind,
    title: titleText,
    message: text,
    duration: autoClose,
  });

  return entry;
}

/* ============================================================================
 * Modal
 * ========================================================================== */

/** @type {Array<{id:string, close:Function}>} */
const modalStack = [];
const MODAL_SIZES = new Set(['sm', 'md', 'lg']);

const VARIANT_CLASS = Object.freeze({
  primary: 'btn-primary',
  danger: 'btn-danger',
  outline: 'btn-outline',
  ghost: 'btn-ghost',
  secondary: '',
  default: '',
});

function buttonClass(variant) {
  const extra = VARIANT_CLASS[String(variant || 'default').toLowerCase()] ?? '';
  return extra ? `btn ${extra}` : 'btn';
}

/**
 * 打开一个模态框。
 *
 * body 传字符串时按**纯文本**渲染（防 XSS）；需要富内容请传 Node，
 * 用 core/dom.js 的 h()/html() 构造。
 *
 * @param {{
 *   title?: string,
 *   description?: string,
 *   body?: Node|string,
 *   actions?: Array<{label:string, variant?:string, onClick?:(e:Event, api:{el:HTMLElement, close:Function})=>any, closeOnClick?:boolean, autofocus?:boolean, attrs?:Object}>,
 *   size?: 'sm'|'md'|'lg',
 *   onClose?: (reason:string)=>void,
 *   dismissible?: boolean,
 *   className?: string,
 *   initialFocus?: HTMLElement,
 * }} [options]
 * @returns {{id:string, el:HTMLElement, panel:HTMLElement, close:(reason?:string)=>void, isOpen:()=>boolean}}
 */
export function modal(options = {}) {
  const {
    title,
    description,
    body,
    actions = [],
    size = 'md',
    onClose,
    dismissible = true,
    className = '',
    initialFocus,
  } = options;

  if (typeof document === 'undefined' || !document.body) {
    throw new Error('modal(): 只能在浏览器环境、且 document.body 已存在时调用');
  }

  const id = uid('modal');
  const titleId = `${id}-title`;
  const bodyId = `${id}-body`;
  const titleText = title == null ? '' : String(title);
  const prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;

  let closed = false;

  // 传给 onClick 的控制器：动作回调里可以读 el / 主动 close。
  // 用 getter 而不是写死引用，是为了 close 定义在后面也能拿到最新实现。
  const api = {
    get el() { return root; },
    close: (reason) => close(reason),
  };

  const actionEls = actions.map((action, index) => {
    const btn = h('button', {
      class: buttonClass(action.variant),
      type: 'button',
      ...(action.autofocus ? { 'data-autofocus': '' } : {}),
      ...(action.attrs || {}),
    }, [action.label == null ? '确定' : String(action.label)]);

    btn.addEventListener('click', async (event) => {
      let result;
      try {
        result = action.onClick ? action.onClick(event, api) : undefined;
        if (result && typeof result.then === 'function') result = await result;
      } catch (err) {
        // 动作失败不关闭对话框，让用户看到错误后重试
        uiLog.error(`modal 动作「${action.label ?? index}」执行失败`, err);
        return;
      }
      if (result === false) return;
      if (action.closeOnClick !== false) close('action');
    });
    return btn;
  });

  const headingChildren = [];
  if (titleText) headingChildren.push(h('h2', { class: 'modal-title', id: titleId, text: titleText }));
  if (description) headingChildren.push(h('p', { class: 'modal-desc', text: String(description) }));

  const closeBtn = dismissible
    ? h('button', { class: 'modal-close', type: 'button', 'aria-label': '关闭对话框' }, [icon('close')])
    : null;
  if (closeBtn) closeBtn.addEventListener('click', () => close('button'));

  const header = headingChildren.length || closeBtn
    ? h('div', { class: 'modal-header' }, [
      h('div', { class: 'modal-heading' }, headingChildren),
      closeBtn,
    ])
    : null;

  const bodyEl = h('div', { class: 'modal-body', id: bodyId });
  if (body != null) {
    if (typeof body === 'string') bodyEl.appendChild(h('p', { text: body }));
    else bodyEl.appendChild(body);
  }

  const footer = actionEls.length
    ? h('div', { class: 'modal-footer' }, [h('div', { class: 'modal-actions' }, actionEls)])
    : null;

  const panel = h('div', {
    class: 'modal-panel',
    role: 'dialog',
    'aria-modal': 'true',
    ...(titleText ? { 'aria-labelledby': titleId } : { 'aria-label': '对话框' }),
    ...(body != null ? { 'aria-describedby': bodyId } : {}),
    tabindex: '-1',
  }, [header, bodyEl, footer].filter(Boolean));

  const backdrop = h('div', { class: 'modal-backdrop', 'aria-hidden': 'true' });

  const root = h('div', {
    class: ['modal', MODAL_SIZES.has(size) ? `modal-${size}` : 'modal-md', className].filter(Boolean).join(' '),
    'data-modal-id': id,
  }, [backdrop, panel]);

  if (closeBtn) closeBtn.addEventListener('click', () => close('button'));

  // 遮罩点击：记录 pointerdown 的位置，避免"面板内起手、面板外松手"的拖拽误关
  let downOnBackdrop = false;
  function onPointerDown(e) {
    downOnBackdrop = e.target === root || e.target === backdrop;
  }
  function onClick(e) {
    if (!dismissible || !downOnBackdrop) return;
    if (e.target !== root && e.target !== backdrop) return;
    close('backdrop');
  }

  root.addEventListener('pointerdown', onPointerDown);
  root.addEventListener('click', onClick);

  const releaseTrap = trapFocus(panel);

  // instance 必须在入栈前定义：close() 里要用它把自己从栈中摘掉
  const instance = {
    id,
    el: root,
    panel,
    close: (reason) => close(reason),
    isOpen: () => !closed,
  };

  document.body.appendChild(root);
  lockBodyScroll();
  modalStack.push(instance);
  pushEsc(id, () => { if (dismissible) close('escape'); });

  // 初始焦点：显式指定 > [data-autofocus] > 正文里第一个**可见**的可聚焦元素 > 对话框本身。
  // 默认落在面板上（而不是关闭按钮）——读屏会先播报标题，也不会一按回车就误关。
  const target = (initialFocus instanceof HTMLElement ? initialFocus : null)
    || panel.querySelector('[data-autofocus]')
    || focusables(bodyEl)[0]
    || panel;
  requestAnimationFrame(() => {
    if (closed) return;
    target.focus({ preventScroll: true });
  });

  function close(reason = 'api') {
    if (closed) return;
    closed = true;
    const idx = modalStack.indexOf(instance);
    if (idx >= 0) modalStack.splice(idx, 1);
    popEsc(id);
    releaseTrap();
    root.removeEventListener('pointerdown', onPointerDown);
    root.removeEventListener('click', onClick);
    unlockBodyScroll();
    root.classList.add('is-closing');
    // 关闭动画期间禁止交互，避免"已经关了"的对话框还能被点到
    panel.style.pointerEvents = 'none';
    afterExitAnimation(panel, () => root.remove(), 260);

    // 只有没有别的对话框接管焦点时才归还焦点，否则会把用户扔到背景页
    if (modalStack.length === 0 && prevFocus && prevFocus !== document.body && prevFocus.isConnected) {
      requestAnimationFrame(() => prevFocus.focus({ preventScroll: true }));
    }

    try {
      onClose?.(reason);
    } catch (err) {
      uiLog.error('modal onClose 回调抛错', err);
    }
  }

  return instance;
}

/**
 * 二次确认。返回 Promise<boolean>：确定 → true，取消/遮罩/ESC → false。
 * 默认把焦点放在「取消」上，破坏性操作需要用户主动 Tab 过去再回车。
 *
 * @param {{title?:string, message?:Node|string, confirmText?:string, cancelText?:string, danger?:boolean}} [options]
 * @returns {Promise<boolean>}
 */
export function confirm(options = {}) {
  const {
    title = '确认操作',
    message = '',
    confirmText = '确定',
    cancelText = '取消',
    danger = false,
  } = options;

  return new Promise((resolve) => {
    let settled = false;
    const finish = (value) => {
      if (settled) return;
      settled = true;
      resolve(value);
    };

    modal({
      title,
      body: message instanceof Node ? message : h('p', { text: String(message ?? '') }),
      size: 'sm',
      actions: [
        { label: cancelText, variant: 'outline', autofocus: true, onClick: () => finish(false) },
        { label: confirmText, variant: danger ? 'danger' : 'primary', onClick: () => finish(true) },
      ],
      // 任何关闭路径（ESC / 遮罩 / 关闭按钮 / 外部 close）都要给出结果，否则调用方会一直挂着
      onClose: () => finish(false),
    });
  });
}

/* ============================================================================
 * Tabs
 * ========================================================================== */

const TAB_SELECTOR = '[role="tab"], [data-tab], .tab';

/**
 * 接管一个标签页容器：roving tabindex、左右箭头/Home/End 切换、面板显隐同步。
 *
 * 初始化时**不触发** onChange（初始选中状态由 HTML 的 aria-selected 决定）；
 * 只有当容器里一个选中项都没有、被迫补选第一个时才需要页面自己去加载数据。
 *
 * @param {HTMLElement} root [data-tabs] 容器，或直接是 [role="tablist"]
 * @param {{onChange?: (detail:{index:number, tab:HTMLElement, panel:HTMLElement|null, value:string})=>void}} [options]
 */
export function tabs(root, { onChange } = {}) {
  if (!root || typeof root.querySelectorAll !== 'function') {
    throw new TypeError('tabs(root): 需要一个容器元素');
  }

  const list = root.getAttribute('role') === 'tablist'
    ? root
    : (root.querySelector('[role="tablist"]') || root);

  /** @type {HTMLElement[]} */
  let items = [];
  /** @type {HTMLElement|null} */
  let current = null;

  function panelFor(tab) {
    const ref = tab.getAttribute('aria-controls');
    if (!ref) return null;
    return document.getElementById(ref);
  }

  function valueOf(tab) {
    return tab.dataset.tab
      ?? tab.getAttribute('data-value')
      ?? tab.getAttribute('aria-controls')
      ?? String(items.indexOf(tab));
  }

  function select(tab, { focus = false, silent = false } = {}) {
    if (!tab || !items.includes(tab) || isDisabled(tab)) return;
    const prev = current;
    current = tab;

    for (const t of items) {
      const on = t === tab;
      t.setAttribute('aria-selected', on ? 'true' : 'false');
      t.tabIndex = on ? 0 : -1;
      const panel = panelFor(t);
      if (!panel) continue;
      panel.hidden = !on;
      if (on) panel.setAttribute('aria-labelledby', t.id);
    }

    if (focus) tab.focus({ preventScroll: false });
    if (silent || prev === tab) return;

    const detail = { index: items.indexOf(tab), tab, panel: panelFor(tab), value: valueOf(tab) };
    try {
      onChange?.(detail);
    } catch (err) {
      uiLog.error('tabs onChange 回调抛错', err);
    }
    root.dispatchEvent(new CustomEvent('tabchange', { detail, bubbles: true }));
  }

  function onKeydown(e) {
    // IME 组字期间的 Enter/空格是"选词"不是"确认"，拦下来会吞掉输入法候选
    if (e.isComposing || e.keyCode === 229) return;
    const tab = e.target instanceof Element ? e.target.closest(TAB_SELECTOR) : null;
    if (!tab || !list.contains(tab)) return;

    const enabled = items.filter((t) => !isDisabled(t));
    if (!enabled.length) return;
    const i = enabled.indexOf(tab);
    if (i < 0) return;

    // RTL 下左右箭头语义相反，用计算样式判断而不是读 document.dir
    const rtl = getComputedStyle(list).direction === 'rtl';
    const step = rtl ? -1 : 1;
    let next = null;

    switch (e.key) {
      case 'ArrowRight': next = enabled[(i + step + enabled.length) % enabled.length]; break;
      case 'ArrowLeft': next = enabled[(i - step + enabled.length) % enabled.length]; break;
      case 'Home': next = enabled[0]; break;
      case 'End': next = enabled[enabled.length - 1]; break;
      case 'Enter':
      case ' ':
        // <button> 原生就会把 Enter/空格转成 click，这里再处理会重复触发 onChange
        if (tab.tagName === 'BUTTON' || tab.tagName === 'A') return;
        next = tab;
        break;
      default:
        return;
    }

    // 空格默认会滚动页面，必须拦下来
    e.preventDefault();
    select(next, { focus: true });
  }

  function onClick(e) {
    const tab = e.target instanceof Element ? e.target.closest(TAB_SELECTOR) : null;
    if (!tab || !list.contains(tab) || isDisabled(tab)) return;
    // <a href="#"> 形态的标签不能跳走
    e.preventDefault();
    select(tab);
  }

  function refresh() {
    items = Array.from(list.querySelectorAll(TAB_SELECTOR)).filter((el) => {
      const owner = el.closest('[role="tablist"]');
      return !owner || owner === list;
    });

    for (const tab of items) {
      if (!tab.hasAttribute('role')) tab.setAttribute('role', 'tab');
      if (!tab.id) tab.id = uid('tab');
      const panel = panelFor(tab);
      if (!panel) continue;
      if (!panel.hasAttribute('role')) panel.setAttribute('role', 'tabpanel');
      // 面板里没有可聚焦元素时给它自己一个 tabindex，键盘用户才能滚读内容
      if (!panel.hasAttribute('tabindex') && !panel.querySelector(FOCUSABLE)) {
        panel.setAttribute('tabindex', '0');
      }
    }

    const next = items.find((t) => t === current)
      || items.find((t) => t.getAttribute('aria-selected') === 'true' && !isDisabled(t))
      || items.find((t) => !isDisabled(t))
      || null;

    if (!next) {
      current = null;
      return;
    }
    select(next, { silent: true });
  }

  list.addEventListener('keydown', onKeydown);
  list.addEventListener('click', onClick);
  refresh();

  return {
    el: list,
    get value() { return current ? valueOf(current) : null; },
    get tabs() { return items.slice(); },
    refresh,
    selectIndex(index, opts) {
      select(items[index], opts);
    },
    selectValue(value, opts) {
      const hit = items.find((t) => String(valueOf(t)) === String(value));
      if (hit) select(hit, opts);
      return Boolean(hit);
    },
    destroy() {
      list.removeEventListener('keydown', onKeydown);
      list.removeEventListener('click', onClick);
      items = [];
      current = null;
    },
  };
}

/* ============================================================================
 * Dropdown
 * ========================================================================== */

const MENU_ITEM_SELECTOR = '[role="menuitem"], .menu-item, button:not([disabled]), a[href]';

/**
 * 把「触发按钮 + 菜单」绑成一个下拉。菜单既可以放在 .dropdown 容器里
 * （overlays.css 靠 .dropdown[data-open] 控制显隐），也可以是游离在外的浮层
 * （此时这里用 fixed 定位贴到触发器下方，适合表格等 overflow 裁剪场景）。
 *
 * @param {HTMLElement} triggerEl
 * @param {HTMLElement} menuEl
 * @param {{align?:'left'|'right'|'start'|'end', closeOnSelect?:boolean, offset?:number}} [options]
 */
export function dropdown(triggerEl, menuEl, { align = 'left', closeOnSelect = true, offset = 6 } = {}) {
  if (!triggerEl || !menuEl) {
    throw new TypeError('dropdown(triggerEl, menuEl): 两个元素都必须存在');
  }

  const container = triggerEl.closest('.dropdown');
  const menuInContainer = Boolean(container && container.contains(menuEl));
  const baseAlign = align === 'right' || align === 'end' ? 'right' : 'left';
  const originalStyle = menuEl.getAttribute('style') || '';
  const id = uid('dd');

  let open = false;
  let typeBuffer = '';
  let typeTimer = null;

  const backdrop = h('div', { class: 'dropdown-backdrop', 'aria-hidden': 'true' });

  function menuItems() {
    return Array.from(menuEl.querySelectorAll(MENU_ITEM_SELECTOR)).filter((el) => isVisible(el) && !isDisabled(el));
  }

  /**
   * 菜单项常常是 <div class="menu-item">，本身不可聚焦。
   * 统一补 tabindex="-1"：能被 .focus() 点到，又不会混进页面的 Tab 顺序。
   */
  function ensureItemFocusable() {
    for (const el of menuItems()) {
      if (!el.hasAttribute('tabindex') && !el.matches('a[href], button, input, select, textarea')) {
        el.setAttribute('tabindex', '-1');
      }
    }
  }

  function focusItem(el) {
    if (el) el.focus({ preventScroll: true });
  }

  function resetAlign() {
    menuEl.classList.toggle('dropdown-menu--right', baseAlign === 'right');
    menuEl.classList.remove('dropdown-menu--up');
  }

  /** 贴边翻转：视口右侧/底部放不下就翻到另一侧，避免菜单被裁掉 */
  function flipIfNeeded() {
    if (!menuInContainer) return;
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    let rect = menuEl.getBoundingClientRect();
    if (rect.right > vw - 8) {
      menuEl.classList.add('dropdown-menu--right');
      rect = menuEl.getBoundingClientRect();
    }
    if (rect.bottom > vh - 8 && rect.top > rect.height) {
      menuEl.classList.add('dropdown-menu--up');
    }
  }

  function positionFloating() {
    const r = triggerEl.getBoundingClientRect();
    const vw = document.documentElement.clientWidth;
    const vh = document.documentElement.clientHeight;
    menuEl.style.position = 'fixed';
    menuEl.style.top = `${Math.round(r.bottom + offset)}px`;
    menuEl.style.left = `${Math.round(r.left)}px`;
    menuEl.style.right = 'auto';
    menuEl.style.minWidth = `${Math.round(r.width)}px`;
    menuEl.style.zIndex = 'var(--z-overlay)';

    const rect = menuEl.getBoundingClientRect();
    if (rect.right > vw - 8) {
      menuEl.style.left = 'auto';
      menuEl.style.right = `${Math.max(8, Math.round(vw - r.right))}px`;
    }
    if (rect.bottom > vh - 8 && r.top > rect.height) {
      menuEl.style.top = `${Math.round(r.top - rect.height - offset)}px`;
    }
  }

  function onBackdropClick() {
    closeMenu('backdrop');
  }

  function onDocumentPointerDown(e) {
    const t = e.target;
    if (t === triggerEl || triggerEl.contains(t)) return;
    if (t === menuEl || menuEl.contains(t)) return;
    closeMenu('outside');
  }

  function onMenuKeydown(e) {
    const list = menuItems();
    if (!list.length) return;
    const i = list.indexOf(document.activeElement);

    switch (e.key) {
      case 'ArrowDown':
        e.preventDefault();
        focusItem(list[(i + 1 + list.length) % list.length]);
        return;
      case 'ArrowUp':
        e.preventDefault();
        focusItem(list[(i - 1 + list.length) % list.length]);
        return;
      case 'Home':
        e.preventDefault();
        focusItem(list[0]);
        return;
      case 'End':
        e.preventDefault();
        focusItem(list[list.length - 1]);
        return;
      case 'Tab':
        // Tab 是离开菜单的意图，让它自然移动焦点，只把菜单收起来
        closeMenu('tab');
        return;
      default:
        break;
    }

    // 首字母跳转（菜单较长时比一路按箭头快）
    if (e.key.length === 1 && !e.ctrlKey && !e.metaKey && !e.altKey) {
      typeBuffer += e.key.toLowerCase();
      clearTimeout(typeTimer);
      typeTimer = setTimeout(() => { typeBuffer = ''; }, 600);
      const hit = list.find((el) => (el.textContent || '').trim().toLowerCase().startsWith(typeBuffer));
      if (hit) focusItem(hit);
    }
  }

  function onTriggerKeydown(e) {
    if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
      e.preventDefault();
      if (!open) openMenu();
      const list = menuItems();
      focusItem(e.key === 'ArrowDown' ? list[0] : list[list.length - 1]);
      return;
    }
    if (e.key === 'Escape' && open) {
      e.preventDefault();
      closeMenu('escape');
    }
  }

  function onTriggerClick(e) {
    e.preventDefault();
    e.stopPropagation();
    if (open) closeMenu('trigger');
    else openMenu();
  }

  function onMenuClick(e) {
    const item = e.target instanceof Element ? e.target.closest(MENU_ITEM_SELECTOR) : null;
    if (!item || !menuEl.contains(item)) return;
    if (isDisabled(item)) {
      e.preventDefault();
      return;
    }
    if (closeOnSelect) closeMenu('select');
  }

  function openMenu() {
    if (open) return;
    open = true;

    resetAlign();
    if (container) container.setAttribute('data-open', 'true');
    menuEl.hidden = false;
    triggerEl.setAttribute('aria-expanded', 'true');

    if (menuInContainer) {
      flipIfNeeded();
    } else {
      menuEl.style.display = 'block';
      positionFloating();
      // 滚动/缩放后 fixed 坐标就过期了，跟着触发器重算
      window.addEventListener('resize', positionFloating);
      window.addEventListener('scroll', positionFloating, true);
    }

    // 遮罩层负责"点外面关掉"；再补一个 document 监听，
    // 因为遮罩在更高的层叠上下文（比如 Modal 里）可能被压在下面
    document.body.appendChild(backdrop);
    backdrop.addEventListener('click', onBackdropClick);
    document.addEventListener('pointerdown', onDocumentPointerDown, true);

    pushEsc(id, () => closeMenu('escape'));
    ensureItemFocusable();
    focusItem(menuItems()[0]);
  }

  function closeMenu(reason = 'api') {
    if (!open) return;
    open = false;
    const hadFocusInside = menuEl.contains(document.activeElement);

    popEsc(id);
    document.removeEventListener('pointerdown', onDocumentPointerDown, true);
    backdrop.removeEventListener('click', onBackdropClick);
    backdrop.remove();
    window.removeEventListener('resize', positionFloating);
    window.removeEventListener('scroll', positionFloating, true);

    if (container) container.setAttribute('data-open', 'false');
    // 打开时写过 hidden=false，关闭必须还原，否则浮层形态下会被内联 display 顶住
    menuEl.hidden = true;
    restoreMenuStyle();
    triggerEl.setAttribute('aria-expanded', 'false');
    clearTimeout(typeTimer);
    typeBuffer = '';

    // 只有 ESC / 焦点在菜单内时才把焦点还给触发器；
    // 选中或点外部关闭时用户已经在别处了，抢焦点反而打断操作
    if (reason === 'escape' || (hadFocusInside && reason !== 'select' && reason !== 'destroy')) {
      triggerEl.focus({ preventScroll: true });
    }
  }

  /** 把游离菜单还原成创建时的内联样式，别把调用方的自定义样式擦掉 */
  function restoreMenuStyle() {
    if (menuInContainer) return;
    if (originalStyle) menuEl.setAttribute('style', originalStyle);
    else menuEl.removeAttribute('style');
  }

  triggerEl.setAttribute('aria-haspopup', menuEl.getAttribute('role') === 'menu' ? 'menu' : 'true');
  triggerEl.setAttribute('aria-expanded', 'false');
  // 先按调用方要求的方向摆好，别等第一次打开才对齐（首帧会看到菜单闪一下位置）
  resetAlign();
  triggerEl.addEventListener('click', onTriggerClick);
  triggerEl.addEventListener('keydown', onTriggerKeydown);
  menuEl.addEventListener('keydown', onMenuKeydown);
  menuEl.addEventListener('click', onMenuClick);

  return {
    open: openMenu,
    close: closeMenu,
    toggle: () => (open ? closeMenu('api') : openMenu()),
    isOpen: () => open,
    destroy() {
      closeMenu('destroy');
      triggerEl.removeEventListener('click', onTriggerClick);
      triggerEl.removeEventListener('keydown', onTriggerKeydown);
      menuEl.removeEventListener('keydown', onMenuKeydown);
      menuEl.removeEventListener('click', onMenuClick);
      triggerEl.removeAttribute('aria-expanded');
      triggerEl.removeAttribute('aria-haspopup');
    },
  };
}

/* ============================================================================
 * Tooltip
 * ========================================================================== */

/**
 * 给 [data-tooltip] 元素补上无障碍能力。
 *
 * 气泡本体由 components.css 的 [data-tooltip]::after 纯 CSS 画，这里不重复建 DOM
 * （否则会和 CSS 那份叠成两个气泡）。JS 负责三件 CSS 做不到的事：
 *   1. 不可聚焦的元素补 tabindex="0" —— 否则键盘用户永远看不到气泡（CSS 只认 :focus-visible）；
 *   2. 用 aria-describedby 指向一个 .sr-only 文本节点 —— 部分读屏不读 CSS 生成内容；
 *   3. ESC 收起 —— 纯 CSS 气泡无法用类名关闭，只能临时摘掉 data-tooltip 属性。
 *
 * @param {string} [selector]
 * @param {{root?:ParentNode, observe?:boolean}} [options]
 */
export function tooltip(selector = '[data-tooltip]', { root = document, observe = true } = {}) {
  /** @type {Map<string, HTMLElement>} 同一段文案共用一份描述节点，避免几百个重复节点 */
  const descByText = new Map();
  /** @type {Set<HTMLElement>} WeakMap 不能遍历，销毁时需要这份集合 */
  const boundEls = new Set();
  const stateByEl = new WeakMap();

  function descNode(text) {
    let node = descByText.get(text);
    if (!node) {
      node = h('span', { class: 'sr-only', id: uid('tt'), 'data-role': 'tooltip-desc', text });
      document.body.appendChild(node);
      descByText.set(text, node);
    }
    return node;
  }

  function bind(el) {
    if (stateByEl.has(el)) return;

    const state = { addedTabindex: false, descId: '', hiddenText: null, hover: false, focused: false };

    // 已经被别处赋过 tabindex 的元素不要覆盖它的取值
    if (!el.matches(FOCUSABLE)) {
      el.setAttribute('tabindex', '0');
      state.addedTabindex = true;
    }

    function sync() {
      const text = el.getAttribute('data-tooltip');
      if (!text) return;
      const node = descNode(text);
      if (state.descId === node.id) return;
      // 文案变了就换描述节点，顺手把旧 id 摘掉，否则读屏会把新旧两句都念出来
      const keep = (el.getAttribute('aria-describedby') || '').split(/\s+/)
        .filter((x) => x && x !== state.descId);
      state.descId = node.id;
      if (!keep.includes(node.id)) keep.push(node.id);
      el.setAttribute('aria-describedby', keep.join(' '));
    }

    function onKeydown(e) {
      if (e.key !== 'Escape') return;
      const text = el.getAttribute('data-tooltip');
      if (!text) return;
      // 摘掉属性让 CSS 气泡消失；指针移开或焦点离开后再挂回去
      state.hiddenText = text;
      el.removeAttribute('data-tooltip');
    }

    function restore() {
      if (state.hiddenText == null) return;
      if (!el.hasAttribute('data-tooltip')) el.setAttribute('data-tooltip', state.hiddenText);
      state.hiddenText = null;
    }

    // 鼠标与焦点是两个独立入口：只有都离开时才恢复，
    // 否则"鼠标还悬停着、焦点移走"会把刚按 ESC 关掉的气泡立刻弹回来
    function onEnter() { state.hover = true; sync(); }
    function onLeave() { state.hover = false; if (!state.focused) restore(); }
    function onFocus() { state.focused = true; sync(); }
    function onBlur() { state.focused = false; if (!state.hover) restore(); }

    el.addEventListener('pointerenter', onEnter);
    el.addEventListener('pointerleave', onLeave);
    el.addEventListener('focusin', onFocus);
    el.addEventListener('blur', onBlur);
    el.addEventListener('keydown', onKeydown);

    stateByEl.set(el, { state, onEnter, onLeave, onFocus, onBlur, onKeydown, restore });
    boundEls.add(el);
    sync();
  }

  function unbind(el) {
    const rec = stateByEl.get(el);
    if (!rec) return;
    el.removeEventListener('pointerenter', rec.onEnter);
    el.removeEventListener('pointerleave', rec.onLeave);
    el.removeEventListener('focusin', rec.onFocus);
    el.removeEventListener('blur', rec.onBlur);
    el.removeEventListener('keydown', rec.onKeydown);
    if (rec.state.addedTabindex) el.removeAttribute('tabindex');
    if (rec.state.hiddenText != null) el.setAttribute('data-tooltip', rec.state.hiddenText);
    if (rec.state.descId) {
      const rest = (el.getAttribute('aria-describedby') || '').split(/\s+/)
        .filter((x) => x && x !== rec.state.descId);
      if (rest.length) el.setAttribute('aria-describedby', rest.join(' '));
      else el.removeAttribute('aria-describedby');
    }
    stateByEl.delete(el);
    boundEls.delete(el);
  }

  function scan() {
    const scope = root || document;
    scope.querySelectorAll(selector).forEach(bind);
  }

  const scanThrottled = rafThrottle(scan);

  /** 页面是动态渲染的，属性后加的元素也要能生效；只监听属性与新增节点，成本很低 */
  const mo = observe && typeof MutationObserver !== 'undefined'
    ? new MutationObserver((records) => {
      for (const r of records) {
        if (r.type === 'attributes' || r.addedNodes.length) {
          scanThrottled();
          return;
        }
      }
    })
    : null;
  mo?.observe(root || document, {
    childList: true,
    subtree: true,
    attributes: true,
    attributeFilter: ['data-tooltip'],
  });

  scan();

  return {
    refresh: scan,
    destroy() {
      mo?.disconnect();
      for (const el of Array.from(boundEls)) unbind(el);
      for (const node of descByText.values()) node.remove();
      descByText.clear();
    },
  };
}

/* ============================================================================
 * Spinner / Skeleton
 * ========================================================================== */

/**
 * 加载指示器。
 * 旋转用的是 components.css 里的 ui-spin 关键帧；内联 animation 会盖掉媒体查询，
 * 所以降级动效必须在 JS 里判断——否则 prefers-reduced-motion 用户仍会看到旋转。
 *
 * @param {number|string} [size] 数字按 px，字符串原样使用（可传 '1.2em'）
 * @param {{label?:string}} [options]
 * @returns {HTMLElement}
 */
export function spinner(size = 20, { label = '加载中' } = {}) {
  const box = typeof size === 'number' ? `${size}px` : String(size || '20px');
  const el = h('span', {
    class: 'spinner',
    role: 'status',
    'aria-label': label,
    style: {
      display: 'inline-flex',
      alignItems: 'center',
      justifyContent: 'center',
      width: box,
      height: box,
      flex: 'none',
      verticalAlign: 'middle',
    },
  }, [icon('spinner')]);

  const g = el.firstElementChild;
  // viewBox 固定 24×24，宽高按容器 100% 缩放；不写死像素宽度是为了让 em 单位也成立
  Object.assign(g.style, { width: '100%', height: '100%', display: 'block' });
  // 旋转用 components.css 的 ui-spin；内联 animation 会盖掉媒体查询里的
  // animation:none，所以降级动效必须在这里判断，否则用户仍然会看到转圈
  if (!prefersReducedMotion()) {
    el.style.animation = 'ui-spin 700ms linear infinite';
    el.style.transformOrigin = '50% 50%';
  }
  return el;
}

/**
 * 骨架屏占位。
 * 容器 aria-busy="true"、占位块 aria-hidden="true"（components.css §12 的口径），
 * 再补一句 .sr-only 文案，读屏用户才知道这里在等什么。
 *
 * @param {number} [rows] 总行数（1–20）；开启 avatar 时头像行算掉 2 行
 * @param {{avatar?:boolean, block?:boolean, height?:number, label?:string}} [options]
 * @returns {HTMLElement}
 */
export function skeleton(rows = 3, { avatar = false, block = false, height = 0, label = '内容加载中' } = {}) {
  const count = Math.max(1, Math.min(20, Math.trunc(Number(rows)) || 3));
  // 想同时要头像行与正文行时，头像用掉两行，否则总行数会悄悄翻倍
  const textRows = avatar ? Math.max(0, count - 2) : count;

  const box = h('div', {
    class: 'skeleton-stack',
    // aria-busy 让读屏知道这块内容还在加载；占位块本身 aria-hidden，
    // 所以只靠 CSS 的话读屏用户会听到一片空白
    'aria-busy': 'true',
    style: {
      display: 'flex',
      flexDirection: 'column',
      gap: 'var(--sp-2)',
      width: '100%',
      minWidth: '0',
    },
  });

  box.appendChild(h('span', { class: 'sr-only', text: label }));

  if (avatar) {
    const col = h('div', {
      style: { display: 'flex', flexDirection: 'column', gap: 'var(--sp-2)', flex: '1 1 auto', minWidth: '0' },
    }, [
      h('div', { class: 'skeleton skeleton-text', 'aria-hidden': 'true' }),
      h('div', { class: 'skeleton skeleton-text', 'aria-hidden': 'true' }),
    ]);
    box.appendChild(h('div', {
      style: { display: 'flex', alignItems: 'center', gap: 'var(--sp-3)' },
    }, [h('div', { class: 'skeleton skeleton-avatar', 'aria-hidden': 'true' }), col]));
  }

  if (block) {
    box.appendChild(h('div', {
      class: 'skeleton skeleton-block',
      'aria-hidden': 'true',
      style: height > 0 ? { height: `${Number(height)}px` } : {},
    }));
  }

  for (let i = 0; i < textRows; i += 1) {
    box.appendChild(h('div', { class: 'skeleton skeleton-text', 'aria-hidden': 'true' }));
  }

  return box;
}

/* ============================================================================
 * 全局清理
 * ========================================================================== */

/**
 * 关闭所有浮层并拆掉容器（SPA 切页时调用，防止上一个页面的 toast/modal 残留）。
 */
export function destroyUI() {
  for (const entry of Array.from(activeToasts)) entry.close('destroy');
  for (const item of modalStack.slice().reverse()) item.close('destroy');
  escStack.length = 0;

  // 注意：close() 只是挂上 .is-closing，节点要等动画结束才移除。
  // 所以这里不能等"子节点为空"再删容器，否则会留下一个空的 fixed 层。
  const leftover = stackEl || document.getElementById('toast-stack');
  if (leftover) {
    if (stackOwned) {
      leftover.remove();
    } else {
      // 页面自己写在 HTML 里的容器只清空，不替它做主删节点
      while (leftover.firstChild) leftover.removeChild(leftover.firstChild);
    }
  }
  stackEl = null;
  stackOwned = false;
  resetBodyScrollLock();
}

// 尽早挂上 TOAST 桥：这样即便页面一次都没主动弹过 toast，
// 其他模块（core/log.js、闸机）广播的提示也不会被丢掉。
if (typeof document !== 'undefined') ensureBusBridge();

export default {
  toast,
  toastStack,
  modal,
  confirm,
  tabs,
  dropdown,
  tooltip,
  spinner,
  skeleton,
  destroyUI,
};
