// @module core/animate
// @depends core/utils,core/format
// 动效工具：只依赖 Web Animations API，不引第三方库。
// 统一约定：所有函数都尊重 prefers-reduced-motion —— 直接落到终态、不产生动画，
// 并且动画结束后一定把内联样式还原，避免 fill:'both' 把元素永久钉在关键帧上。

import { clamp, prefersReducedMotion } from './utils.js';
import { number } from './format.js';

/** 与 tokens.css 的 --ease-out 保持一致 */
const EASE_OUT = 'cubic-bezier(.16, 1, .3, 1)';
/** 入场用：稍带回弹，不要用力过猛，否则后台表格会显得轻浮 */
const EASE_IN = 'cubic-bezier(.4, 0, 1, 1)';
const SPRING_EASE = 'cubic-bezier(.34, 1.56, .64, 1)';

const MAX_DURATION = 5000;

/** 同一元素上的 rAF 数字动画（countUp）只保留最后一个 */
const rafJobs = new WeakMap();
/** 每个元素记住上一次 springTo 的目标，便于分次设置 x / y 时叠加而不是互相清零 */
const springState = new WeakMap();
/** 水波纹会临时给宿主加 position/overflow，用计数保证并发波纹不会互相撤销 */
const rippleHosts = new WeakMap();

/* ------------------------------------------------------------------ *
 * 内部工具
 * ------------------------------------------------------------------ */

function reduced() {
  return prefersReducedMotion();
}

function asElement(input) {
  if (!input) return null;
  if (typeof input === 'string') {
    if (typeof document === 'undefined') return null;
    return document.querySelector(input);
  }
  if (typeof Element !== 'undefined' && input instanceof Element) return input;
  return null;
}

function duration(ms, fallback) {
  const n = Number(ms);
  return Number.isFinite(n) ? clamp(n, 0, MAX_DURATION) : fallback;
}

function toNumber(value, fallback) {
  const n = Number(value);
  return Number.isFinite(n) ? n : fallback;
}

function snapshot(node, props) {
  const out = {};
  for (const p of props) out[p] = node.style[p];
  return out;
}

function restore(node, prev) {
  for (const [p, v] of Object.entries(prev)) node.style[p] = v;
}

function showElement(node) {
  if (node.hidden) node.hidden = false;
  // 只清理我们可能写下的 display:none，不动样式表里的布局规则
  if (node.style.display === 'none') node.style.display = '';
}

function hideElement(node) {
  node.hidden = true;
  node.style.display = 'none';
}

/**
 * 跑一段 WAAPI 动画。不支持 animate() 的环境（或元素已脱离文档）返回 null，
 * 调用方按「已经到达终态」处理，不让动效失败阻断业务。
 * @returns {Promise<Animation|null>}
 */
function run(node, frames, options) {
  if (!node || typeof node.animate !== 'function') return Promise.resolve(null);
  let anim;
  try {
    anim = node.animate(frames, options);
  } catch {
    return Promise.resolve(null);
  }
  if (!anim || !anim.finished || typeof anim.finished.then !== 'function') return Promise.resolve(anim || null);
  // finished 在 cancel() 时以 AbortError reject，属于正常中断
  return anim.finished.then(() => anim, () => anim);
}

/* ------------------------------------------------------------------ *
 * 淡入淡出
 * ------------------------------------------------------------------ */

/**
 * 淡入。
 * @param {Element|string} el
 * @param {number} [ms=220]
 * @returns {Promise<Animation|null>}
 */
export function fadeIn(el, ms = 220) {
  const node = asElement(el);
  if (!node) return Promise.resolve(null);

  showElement(node);
  const prevOpacity = node.style.opacity;
  const prevPointer = node.style.pointerEvents;
  node.style.pointerEvents = '';

  if (reduced()) {
    node.style.opacity = prevOpacity;
    return Promise.resolve(null);
  }

  return run(node, [{ opacity: 0 }, { opacity: 1 }], {
    duration: duration(ms, 220),
    easing: EASE_OUT,
    fill: 'both',
  }).then((anim) => {
    node.style.opacity = prevOpacity;
    node.style.pointerEvents = prevPointer;
    if (anim) anim.cancel();
    return anim;
  });
}

/**
 * 淡出，默认结束后把元素移出渲染树（display:none + hidden），便于 fadeIn 再次复用。
 * @param {Element|string} el
 * @param {number} [ms=220]
 * @param {{hide?:boolean}} [opts]
 * @returns {Promise<Animation|null>}
 */
export function fadeOut(el, ms = 220, { hide = true } = {}) {
  const node = asElement(el);
  if (!node) return Promise.resolve(null);

  const prevOpacity = node.style.opacity;

  if (reduced()) {
    if (hide) hideElement(node);
    node.style.opacity = prevOpacity;
    return Promise.resolve(null);
  }

  return run(node, [{ opacity: 1 }, { opacity: 0 }], {
    duration: duration(ms, 220),
    easing: EASE_IN,
    fill: 'both',
  }).then((anim) => {
    if (hide) hideElement(node);
    node.style.opacity = prevOpacity;
    if (anim) anim.cancel();
    return anim;
  });
}

/* ------------------------------------------------------------------ *
 * 高度展开 / 收起
 * ------------------------------------------------------------------ */

/**
 * 展开（高度 + 透明度）。内容高度按 scrollHeight 现算，不依赖 CSS transition。
 * @param {Element|string} el
 * @param {number} [ms=260]
 * @returns {Promise<Animation|null>}
 */
export function slideDown(el, ms = 260) {
  const node = asElement(el);
  if (!node) return Promise.resolve(null);

  const prev = snapshot(node, ['height', 'overflow', 'opacity']);
  showElement(node);

  if (reduced()) {
    restore(node, prev);
    return Promise.resolve(null);
  }

  // 先量高度再归零，否则 scrollHeight 会因为已经被压成 0 而读不到内容高度
  node.style.overflow = 'hidden';
  node.style.height = 'auto';
  const target = node.scrollHeight;
  node.style.height = '0px';
  node.style.opacity = '0';

  return run(node, [
    { height: '0px', opacity: 0 },
    { height: `${target}px`, opacity: 1 },
  ], {
    duration: duration(ms, 260),
    easing: EASE_OUT,
    fill: 'both',
  }).then((anim) => {
    if (anim) anim.cancel();
    restore(node, prev);
    return anim;
  });
}

/**
 * 收起（高度 + 透明度），结束后隐藏。
 * @param {Element|string} el
 * @param {number} [ms=260]
 * @param {{hide?:boolean}} [opts]
 * @returns {Promise<Animation|null>}
 */
export function slideUp(el, ms = 260, { hide = true } = {}) {
  const node = asElement(el);
  if (!node) return Promise.resolve(null);

  const prev = snapshot(node, ['height', 'overflow', 'opacity']);

  if (reduced()) {
    if (hide) hideElement(node);
    restore(node, prev);
    return Promise.resolve(null);
  }

  const current = node.scrollHeight;
  node.style.overflow = 'hidden';
  node.style.height = `${current}px`;

  return run(node, [
    { height: `${current}px`, opacity: 1 },
    { height: '0px', opacity: 0 },
  ], {
    duration: duration(ms, 260),
    easing: EASE_IN,
    fill: 'both',
  }).then((anim) => {
    if (anim) anim.cancel();
    restore(node, prev);
    if (hide) hideElement(node);
    return anim;
  });
}

/* ------------------------------------------------------------------ *
 * 数字滚动
 * ------------------------------------------------------------------ */

/** 小数位数：整数不显示小数，小数最多保留 3 位 */
function inferDecimals(value) {
  if (Number.isInteger(value)) return 0;
  const frac = String(value).split('.')[1] || '';
  return clamp(frac.length, 0, 3);
}

/**
 * 数字从 from 滚到 to。
 * 页面在后台标签页时 rAF 会被暂停，这里直接落终态，避免用户切回来看到卡住的中间值。
 * @param {Element|string} el 目标元素（会写 textContent）
 * @param {number} from
 * @param {number} to
 * @param {{duration?:number, formatter?:(v:number)=>string, decimals?:number}} [opts]
 * @returns {Promise<number>} 终值
 */
export function countUp(el, from, to, { duration: ms = 900, formatter, decimals } = {}) {
  const node = asElement(el);
  const start = toNumber(from, 0);
  const end = toNumber(to, start);
  if (!node) return Promise.resolve(end);

  const digits = Number.isFinite(decimals) ? clamp(Number(decimals), 0, 6) : inferDecimals(end);
  const format = typeof formatter === 'function' ? formatter : (v) => number(v, digits);

  // 同一元素上的旧动画让位，避免两个 rAF 抢着写 textContent
  const pending = rafJobs.get(node);
  if (pending) {
    cancelAnimationFrame(pending);
    rafJobs.delete(node);
  }

  const jumpToEnd = () => {
    node.textContent = format(end);
    return Promise.resolve(end);
  };

  if (reduced() || ms <= 0) return jumpToEnd();
  if (typeof requestAnimationFrame !== 'function') return jumpToEnd();
  if (typeof document !== 'undefined' && document.hidden) return jumpToEnd();

  return new Promise((resolve) => {
    let t0 = 0;
    const step = (now) => {
      if (!t0) t0 = now;
      const p = Math.min(1, (now - t0) / ms);
      // easeOutCubic：开头快、结尾稳，数字不会在末尾拖泥带水
      const eased = 1 - (1 - p) ** 3;
      node.textContent = format(p >= 1 ? end : start + (end - start) * eased);
      if (p < 1) {
        rafJobs.set(node, requestAnimationFrame(step));
      } else {
        rafJobs.delete(node);
        resolve(end);
      }
    };
    rafJobs.set(node, requestAnimationFrame(step));
  });
}

/* ------------------------------------------------------------------ *
 * 位移 / 弹簧
 * ------------------------------------------------------------------ */

function toTransform({ x, y, scale, rotate }) {
  return `translate3d(${x}px, ${y}px, 0) scale(${scale}) rotate(${rotate}deg)`;
}

/**
 * 带一点回弹地把元素移到目标位移/缩放。
 * 分多次调用时未传的轴沿用上一次的目标值（先设 x 再设 y 不会把 x 清零）。
 * @param {Element|string} el
 * @param {{x?:number,y?:number,scale?:number,rotate?:number,duration?:number,easing?:string}} [opts]
 * @returns {Promise<string|null>} 最终 transform 字符串
 */
export function springTo(el, { x, y, scale, rotate, duration: ms = 420, easing = SPRING_EASE } = {}) {
  const node = asElement(el);
  if (!node) return Promise.resolve(null);

  const state = springState.get(node) || { x: 0, y: 0, scale: 1, rotate: 0 };
  const next = {
    x: toNumber(x, state.x),
    y: toNumber(y, state.y),
    scale: toNumber(scale, state.scale),
    rotate: toNumber(rotate, state.rotate),
  };
  springState.set(node, next);
  const target = toTransform(next);

  if (reduced()) {
    node.style.transform = target;
    return Promise.resolve(target);
  }

  // 从当前计算值起步，连点两次也能顺滑接管而不是跳回起点
  let from = 'none';
  try {
    if (typeof getComputedStyle === 'function') from = getComputedStyle(node).transform || 'none';
  } catch { /* 取不到就按 none（identity）处理 */ }

  return run(node, [{ transform: from }, { transform: target }], {
    duration: duration(ms, 420),
    easing,
    fill: 'both',
  }).then((anim) => {
    node.style.transform = target;
    if (anim) anim.cancel();
    return target;
  });
}

/* ------------------------------------------------------------------ *
 * 按钮水波纹
 * ------------------------------------------------------------------ */

function acquireRippleHost(host) {
  let st = rippleHosts.get(host);
  if (!st) {
    const inline = { position: host.style.position, overflow: host.style.overflow };
    st = { count: 0, ...inline };
    rippleHosts.set(host, st);
    try {
      const cs = getComputedStyle(host);
      // 静态定位的按钮无法承载 absolute 波纹，临时改成 relative
      if (cs.position === 'static') host.style.position = 'relative';
      if (cs.overflow !== 'hidden') host.style.overflow = 'hidden';
    } catch { /* 取不到计算样式就保持原样，波纹可能溢出但不影响功能 */ }
  }
  st.count += 1;
  return st;
}

function releaseRippleHost(host) {
  const st = rippleHosts.get(host);
  if (!st) return;
  st.count -= 1;
  if (st.count > 0) return;
  host.style.position = st.position;
  host.style.overflow = st.overflow;
  rippleHosts.delete(host);
}

/**
 * 点击水波纹。直接当事件处理器用：`btn.addEventListener('pointerdown', ripple)`。
 * 颜色用 currentColor，自动跟随按钮文字色，不写死任何色值。
 * @param {MouseEvent|PointerEvent|KeyboardEvent} event
 * @param {{duration?:number, color?:string, opacity?:number, size?:number}} [opts]
 * @returns {Animation|null}
 */
export function ripple(event, { duration: ms = 560, color, opacity = 0.22, size } = {}) {
  if (!event || typeof document === 'undefined') return null;
  if (reduced()) return null;

  const raw = event.currentTarget;
  const host = typeof Element !== 'undefined' && raw instanceof Element
    ? raw
    : (event.target instanceof Element ? event.target.closest('button, a, [data-ripple]') : null);
  if (!host || typeof host.animate !== 'function') return null;

  const rect = host.getBoundingClientRect();
  if (!rect.width || !rect.height) return null;

  const hasPoint = Number.isFinite(event.clientX) && Number.isFinite(event.clientY)
    && (event.clientX !== 0 || event.clientY !== 0);
  const cx = hasPoint ? event.clientX - rect.left : rect.width / 2;
  const cy = hasPoint ? event.clientY - rect.top : rect.height / 2;
  const radius = Number.isFinite(size) ? Number(size) : Math.max(cx, cy, rect.width - cx, rect.height - cy);

  const dot = document.createElement('span');
  dot.className = 'mc-ripple';
  dot.setAttribute('aria-hidden', 'true');
  const styles = {
    position: 'absolute',
    left: `${cx - radius}px`,
    top: `${cy - radius}px`,
    width: `${radius * 2}px`,
    height: `${radius * 2}px`,
    borderRadius: '50%',
    background: color || 'currentColor',
    opacity: String(clamp(opacity, 0, 1)),
    pointerEvents: 'none',
    transform: 'scale(0)',
    willChange: 'transform, opacity',
  };
  Object.assign(dot.style, styles);

  acquireRippleHost(host);
  host.appendChild(dot);

  let anim;
  try {
    anim = dot.animate([
      { transform: 'scale(0)', opacity: clamp(opacity, 0, 1) },
      { transform: 'scale(1)', opacity: 0 },
    ], { duration: duration(ms, 560), easing: 'cubic-bezier(.2, .6, .3, 1)' });
  } catch {
    dot.remove();
    releaseRippleHost(host);
    return null;
  }

  const cleanup = () => {
    dot.remove();
    releaseRippleHost(host);
  };
  // finish() 不保证所有实现都返回 Promise，统一用 Promise.resolve 包一层
  Promise.resolve(anim.finished).then(cleanup, cleanup);
  return anim;
}

/* ------------------------------------------------------------------ *
 * 列表错峰入场
 * ------------------------------------------------------------------ */

function toNodeList(input) {
  if (!input) return [];
  if (typeof input === 'string') {
    if (typeof document === 'undefined') return [];
    return Array.from(document.querySelectorAll(input));
  }
  if (typeof Element !== 'undefined' && input instanceof Element) return [input];
  if (typeof input.length === 'number' && typeof input !== 'function') {
    return Array.from(input).filter((n) => typeof Element !== 'undefined' && n instanceof Element);
  }
  return [];
}

/**
 * 列表逐个淡入 + 上移。
 * @param {Element|Element[]|NodeList|string} nodes
 * @param {number} [delay=40] 每个元素之间的间隔（ms）
 * @param {{duration?:number, offset?:number, maxDelay?:number}} [opts] maxDelay 防止长列表最后一项等太久
 * @returns {Promise<Array<Animation|null>>}
 */
export function staggerIn(nodes, delay = 40, { duration: ms = 320, offset = 8, maxDelay = 480 } = {}) {
  const list = toNodeList(nodes);
  if (!list.length) return Promise.resolve([]);

  const gap = Math.max(0, toNumber(delay, 40));
  const span = Math.max(0, toNumber(maxDelay, 480));

  if (reduced()) {
    for (const node of list) {
      node.style.opacity = '';
      node.style.transform = '';
    }
    return Promise.resolve(list.map(() => null));
  }

  const jobs = list.map((node, i) => {
    const prevOpacity = node.style.opacity;
    const prevTransform = node.style.transform;
    return run(node, [
      { opacity: 0, transform: `translate3d(0, ${offset}px, 0)` },
      { opacity: 1, transform: 'translate3d(0, 0, 0)' },
    ], {
      duration: duration(ms, 320),
      delay: Math.min(i * gap, span),
      easing: EASE_OUT,
      fill: 'both',
    }).then((anim) => {
      node.style.opacity = prevOpacity;
      node.style.transform = prevTransform;
      if (anim) anim.cancel();
      return anim;
    });
  });

  return Promise.all(jobs);
}

export default {
  fadeIn, fadeOut, slideDown, slideUp, countUp, springTo, ripple, staggerIn,
};
