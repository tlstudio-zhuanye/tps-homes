// @module core/dom
// @depends (none)
// DOM 工具：选择、创建、属性批处理、事件委托、安全 HTML。禁止其他模块各写一份。

/** @param {string} sel @param {ParentNode} [root] */
export function $(sel, root = document) { return root.querySelector(sel); }

/** @param {string} sel @param {ParentNode} [root] */
export function $$(sel, root = document) { return Array.from(root.querySelectorAll(sel)); }

/**
 * 创建元素。
 * h('div', { class:'a b', dataset:{x:1}, onclick: fn, style:{color:'red'}, text:'hi' }, [child...])
 */
export function h(tag, attrs = {}, children = []) {
  const el = document.createElement(tag);
  applyAttrs(el, attrs);
  append(el, children);
  return el;
}

export function svg(tag, attrs = {}, children = []) {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  applyAttrs(el, attrs);
  append(el, children);
  return el;
}

function append(el, children) {
  const list = Array.isArray(children) ? children : (children == null ? [] : [children]);
  for (const c of list) {
    if (c == null || c === false) continue;
    el.appendChild(typeof c === 'string' || typeof c === 'number' ? document.createTextNode(String(c)) : c);
  }
}

export function applyAttrs(el, attrs) {
  for (const [k, v] of Object.entries(attrs || {})) {
    if (v == null || v === false) continue;
    // 用 setAttribute 而不是 el.className：SVGElement 的 className 是只读的
    // SVGAnimatedString，直接赋值会抛 "Cannot set property className of #<SVGElement>"，
    // 而 icon() 正是用 svg() 创建图标节点并传 class。HTML 元素上两者等价。
    if (k === 'class' || k === 'className') el.setAttribute('class', v);
    else if (k === 'text') el.textContent = String(v);
    else if (k === 'html') el.innerHTML = v;            // 调用方必须已 sanitize
    else if (k === 'dataset') Object.assign(el.dataset, v);
    else if (k === 'style') {
      if (typeof v === 'string') el.setAttribute('style', v);
      else Object.assign(el.style, v);
    } else if (k.startsWith('on') && typeof v === 'function') {
      el.addEventListener(k.slice(2).toLowerCase(), v);
    } else if (k === 'value' || k === 'checked' || k === 'disabled' || k === 'selected') {
      el[k] = v;
      if (k === 'value') el.setAttribute('value', v);
    } else if (k === 'ref' && typeof v === 'function') v(el);
    else el.setAttribute(k, v === true ? '' : String(v));
  }
  return el;
}

/** 事件委托：on(root,'click','[data-x]',(e,el)=>...) */
export function on(root, type, selector, handler, opts) {
  const listener = (e) => {
    const target = e.target instanceof Element ? e.target.closest(selector) : null;
    if (target && root.contains(target)) handler(e, target);
  };
  root.addEventListener(type, listener, opts);
  return () => root.removeEventListener(type, listener, opts);
}

export function clear(el) { while (el.firstChild) el.removeChild(el.firstChild); return el; }

export function setText(el, text) {
  if (!el) return;
  const s = String(text ?? '');
  if (el.textContent !== s) el.textContent = s;
}

export function toggleClass(el, name, force) {
  if (!el) return;
  if (force === undefined) el.classList.toggle(name);
  else el.classList.toggle(name, !!force);
}

export function show(el, display = '') { if (el) { el.hidden = false; el.style.display = display; } }
export function hide(el) { if (el) { el.hidden = true; el.style.display = 'none'; } }

/** HTML 转义（拼接 innerHTML 前必须调用） */
export function esc(str) {
  return String(str ?? '')
    .replace(/&/g, '&amp;')
    .replace(/</g, '&lt;')
    .replace(/>/g, '&gt;')
    .replace(/"/g, '&quot;')
    .replace(/'/g, '&#39;');
}

/** 模板字符串标签：自动转义插值 ${} */
export function html(strings, ...vals) {
  return strings.reduce((acc, s, i) => {
    const v = vals[i - 1];
    const safe = v == null ? '' : (typeof v === 'object' && v.__raw ? v.value : esc(v));
    return acc + safe + s;
  });
}

/** 标记为可信 HTML（只给内部确定安全的字符串用） */
export function raw(value) { return { __raw: true, value: String(value) }; }

/** 等待 DOMContentLoaded（已触发则立即 resolve） */
export function domReady() {
  if (document.readyState !== 'loading') return Promise.resolve();
  return new Promise((r) => document.addEventListener('DOMContentLoaded', r, { once: true }));
}

/** requestAnimationFrame 节流 */
export function rafThrottle(fn) {
  let queued = false;
  let lastArgs;
  return (...args) => {
    lastArgs = args;
    if (queued) return;
    queued = true;
    requestAnimationFrame(() => { queued = false; fn(...lastArgs); });
  };
}

/** 防抖 */
export function debounce(fn, wait = 200) {
  let t = null;
  const wrapped = (...args) => {
    clearTimeout(t);
    t = setTimeout(() => fn(...args), wait);
  };
  wrapped.cancel = () => clearTimeout(t);
  return wrapped;
}

/** IntersectionObserver 进入视口时加 class（用于滚动动效） */
export function observeReveal(root = document, cls = 'is-visible') {
  if (typeof IntersectionObserver === 'undefined') {
    $$('[data-reveal]', root).forEach((el) => el.classList.add(cls));
    return () => {};
  }
  const io = new IntersectionObserver((entries) => {
    for (const e of entries) {
      if (e.isIntersecting) { e.target.classList.add(cls); io.unobserve(e.target); }
    }
  }, { rootMargin: '0px 0px -10% 0px', threshold: 0.08 });
  $$('[data-reveal]', root).forEach((el) => io.observe(el));
  return () => io.disconnect();
}

/** 焦点陷阱（Modal 用） */
export function trapFocus(container) {
  const SEL = 'a[href],button:not([disabled]),textarea,input:not([disabled]),select:not([disabled]),[tabindex]:not([tabindex="-1"])';
  const onKey = (e) => {
    if (e.key !== 'Tab') return;
    const items = $$(SEL, container).filter((el) => el.offsetParent !== null || el === document.activeElement);
    if (!items.length) return;
    const first = items[0];
    const last = items[items.length - 1];
    if (e.shiftKey && document.activeElement === first) { e.preventDefault(); last.focus(); }
    else if (!e.shiftKey && document.activeElement === last) { e.preventDefault(); first.focus(); }
  };
  container.addEventListener('keydown', onKey);
  return () => container.removeEventListener('keydown', onKey);
}

export default { $, $$, h, svg, on, clear, setText, toggleClass, show, hide, esc, html, raw, domReady, rafThrottle, debounce, observeReveal, trapFocus };
