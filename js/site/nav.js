// @module site/nav
// @depends core/config,core/dom,core/bus,core/utils,core/theme,core/icons,core/log
//
// 首页顶部导航：吸顶毛玻璃状态、锚点平滑滚动、移动端抽屉（焦点陷阱 / ESC / 滚动锁）、
// 滚动高亮当前区块、主题切换。
//
// 三个决定，改之前先看这里：
// 1. 抽屉优先复用 HTML 里的 .nav-drawer；HTML 没写时按 .site-nav__menu 的链接现场生成。
//    抽屉内容完全由菜单推导，HTML 作者不必再抄一份导航链接，也就不会出现两份链接走样。
// 2. 锚点点击在 document 上统一代理，遇到 event.defaultPrevented 直接让位：
//    hero.js 的 CTA 也滚到同一批锚点，谁先处理谁负责，绝不滚两次。
// 3. 滚动偏移优先读目标元素自己的 scroll-margin-top（site.css 已写成
//    calc(var(--nav-h) + var(--sp-4))），这样 CSS 调整间距时 JS 不用跟着改。

import { $, $$, h, on, clear, rafThrottle, debounce, trapFocus } from '../core/dom.js';
import { bus, EVT } from '../core/bus.js';
import { clamp, prefersReducedMotion } from '../core/utils.js';
import { initTheme, cycleTheme, getTheme, THEMES } from '../core/theme.js';
import { icon, hydrateIcons } from '../core/icons.js';
import { config } from '../core/config.js';
import { log } from '../core/log.js';

const navLog = log.child('nav');

/** 滚动超过这个距离才认为「已离开首屏」，和 site.css 的 .is-scrolled 配合 */
const SCROLLED_AT = 8;
/** 与 site.css 收起桌面菜单的断点保持一致，改一处必须改两处 */
const MOBILE_MQ = '(max-width: 1023px)';
const DRAWER_ID = 'site-nav-drawer';
/** scroll-margin-top 取不到时的兜底余量 */
const FALLBACK_OFFSET = 16;
const CLOSE_SELECTOR = '[data-nav-close], .nav-drawer__backdrop, .nav-drawer__close';

const THEME_META = Object.freeze({
  light: { icon: 'sun', label: '浅色' },
  dark: { icon: 'moon', label: '深色' },
  system: { icon: 'monitor', label: '跟随系统' },
});

/** 模块级单例：重复调用 initNav 不重复绑事件 */
let activeCleanup = null;

/* ------------------------------------------------------------------ *
 * 通用小工具
 * ------------------------------------------------------------------ */

function noop() {}

/** 读数值型 CSS 变量（--nav-h 之类），拿不到就用兜底值 */
function readPxVar(name, fallback) {
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    const n = parseFloat(raw);
    return Number.isFinite(n) ? n : fallback;
  } catch {
    return fallback;
  }
}

/**
 * 吸顶导航的实际高度。优先量真实 DOM：导航里的品牌名换行、移动端压缩都会改变高度，
 * 只读 --nav-h 会让锚点落点被遮住一截。
 */
function navHeight(navEl) {
  if (navEl && typeof navEl.getBoundingClientRect === 'function') {
    const height = navEl.getBoundingClientRect().height;
    if (height > 0) return height;
  }
  return readPxVar('--nav-h', 68);
}

/** 读一个长度型 CSS 属性，解析失败或非正数一律当 0（auto 这类关键字会变成 NaN） */
function pxFrom(el, prop) {
  if (!el) return 0;
  try {
    const n = parseFloat(getComputedStyle(el)[prop]);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

/**
 * 锚点落点要避开的高度。
 * 只读 scroll-margin-top 会算少：site.css 给 section[id] 写了 scroll-margin-top，
 * base.css 又给 html 写了 scroll-padding-top，浏览器原生跳转是两者相加的效果。
 * 手工计算必须把两份都算进来，否则「JS 滚动」和「禁用 JS 时的原生跳转」落点会差一截。
 */
function scrollOffsetFor(target, navEl) {
  const margin = pxFrom(target, 'scrollMarginTop');
  const padding = pxFrom(document.documentElement, 'scrollPaddingTop');
  const total = margin + padding;
  return total > 0 ? total : navHeight(navEl) + FALLBACK_OFFSET;
}

function scrollToY(top, smooth) {
  const max = Math.max(0, (document.documentElement.scrollHeight || 0) - window.innerHeight);
  const y = clamp(Math.round(top), 0, max);
  try {
    window.scrollTo({ top: y, left: 0, behavior: smooth ? 'smooth' : 'auto' });
  } catch {
    // 老 Safari 不接受 options 形式，退化为瞬时跳转
    window.scrollTo(0, y);
  }
}

function scrollToTarget(target, navEl, { smooth = true } = {}) {
  if (!target) {
    scrollToY(0, smooth);
    return;
  }
  const top = window.scrollY + target.getBoundingClientRect().top - scrollOffsetFor(target, navEl);
  scrollToY(top, smooth);
}

/**
 * 把 <a href> 解析成本页锚点。
 * @returns {{id:string, target:Element|null}|null} null 表示「不是本页锚点，别拦」
 */
function resolveAnchor(anchor) {
  const href = anchor.getAttribute('href');
  if (!href) return null;

  let rawHash = '';
  if (href.charAt(0) === '#') {
    rawHash = href;
  } else {
    let url;
    try {
      url = new URL(href, location.href);
    } catch {
      return null;
    }
    // 跨站、跨页的链接照常交给浏览器导航
    if (url.origin !== location.origin) return null;
    if (url.pathname !== location.pathname) return null;
    rawHash = url.hash;
  }

  let id = '';
  if (rawHash && rawHash !== '#') {
    try {
      id = decodeURIComponent(rawHash.slice(1));
    } catch {
      id = rawHash.slice(1);
    }
  }
  if (!id) return { id: '', target: null };

  const target = document.getElementById(id);
  // #top 是「回顶部」的约定写法，页面上没有对应元素时按回顶部处理
  if (!target && id === 'top') return { id: '', target: null };
  return { id, target };
}

/** 只在锚点真的发生变化时压历史，避免连点同一个链接堆出一串记录 */
function pushHash(id) {
  let currentId = '';
  try {
    currentId = location.hash ? decodeURIComponent(location.hash.slice(1)) : '';
  } catch {
    currentId = location.hash.slice(1);
  }
  if (currentId === id) return;
  const next = `${location.pathname}${location.search}#${encodeURIComponent(id)}`;
  try {
    // 用 pushState 而不是改 location.hash：后者会触发浏览器默认跳转，
    // 和我们算好的 --nav-h 偏移打架，还会先跳一下再被拉回来。
    history.pushState(null, '', next);
  } catch {
    // file:// 或沙箱环境可能禁止改历史，退化为不记录，滚动本身照常
  }
}

/** 键盘激活锚点后把焦点交给目标，读屏用户不会停在原来的位置 */
function focusTarget(el) {
  if (!el || typeof el.focus !== 'function') return;
  const hadTabindex = el.hasAttribute('tabindex');
  if (!hadTabindex) el.setAttribute('tabindex', '-1');
  try {
    el.focus({ preventScroll: true });
  } catch {
    el.focus();
  }
  if (!hadTabindex) {
    // 焦点离开后立刻摘掉临时 tabindex，不污染作者写的标记
    el.addEventListener('blur', () => el.removeAttribute('tabindex'), { once: true });
  }
}

/* ------------------------------------------------------------------ *
 * 移动端抽屉
 * ------------------------------------------------------------------ */

/**
 * 从桌面菜单推导一个抽屉。只有在 HTML 没提供 .nav-drawer 时才会走到这里。
 * @returns {Element|null}
 */
function buildDrawer(navEl) {
  const menuLinks = $$('.site-nav__menu a[href]', navEl);
  if (!menuLinks.length) return null;

  const drawer = h('div', { class: 'nav-drawer', id: DRAWER_ID, dataset: { navDrawer: 'true' } });
  const backdrop = h('div', {
    class: 'nav-drawer__backdrop',
    dataset: { navClose: 'true' },
    'aria-hidden': 'true',
  });
  const panel = h('div', {
    class: 'nav-drawer__panel',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': '站点导航',
  });

  const closeBtn = h('button', {
    type: 'button',
    class: 'nav-drawer__close',
    'aria-label': '关闭导航',
    dataset: { navClose: 'true' },
  }, [icon('x', { size: 20 })]);

  const head = h('div', { class: 'nav-drawer__head' });
  const brand = $('.site-nav__brand', navEl);
  if (brand) {
    // 克隆品牌排版（logo + 名称），但换成非链接容器：抽屉里不需要「点自己」
    const holder = h('div', { class: 'site-nav__brand' });
    const clone = brand.cloneNode(true);
    while (clone.firstChild) holder.appendChild(clone.firstChild);
    head.appendChild(holder);
  } else {
    head.appendChild(h('span', { class: 'site-nav__name', text: config.siteName }));
  }
  head.appendChild(closeBtn);

  const navList = h('nav', { class: 'nav-drawer__nav', 'aria-label': '站内导航' });
  for (const link of menuLinks) {
    const label = (link.textContent || '').trim();
    const href = link.getAttribute('href');
    if (!label || !href) continue;
    navList.appendChild(h('a', { class: 'nav-drawer__link', href }, [
      h('span', { text: label }),
      icon('chevron-right', { size: 16 }),
    ]));
  }

  const foot = h('div', { class: 'nav-drawer__foot' });
  const cta = $('.site-nav__cta', navEl);
  if (cta) {
    // 桌面 CTA 在 <1024px 被隐藏，抽屉底部必须补一个同样的入口
    const ctaClone = cta.cloneNode(true);
    ctaClone.removeAttribute('id');
    for (const node of Array.from(ctaClone.querySelectorAll('[id]'))) node.removeAttribute('id');
    if (!ctaClone.classList.contains('btn-block')) ctaClone.classList.add('btn-block');
    foot.appendChild(ctaClone);
  }

  panel.appendChild(head);
  panel.appendChild(navList);
  panel.appendChild(foot);
  drawer.appendChild(backdrop);
  drawer.appendChild(panel);
  document.body.appendChild(drawer);
  return drawer;
}

/**
 * 抽屉控制器：开合、焦点陷阱、ESC、滚动锁、断点切换时自动收起。
 * 抽屉结构缺失时返回一组空实现，调用方不必到处判空。
 */
function createDrawer(navEl) {
  const preexisting = document.querySelector('.nav-drawer, [data-nav-drawer]');
  let drawer = preexisting;
  let created = false;
  if (!drawer) {
    drawer = buildDrawer(navEl);
    created = !!drawer;
  }
  if (!drawer) {
    navLog.warn('抽屉结构不可用：既没有 .nav-drawer，也没有可推导的菜单链接');
    return {
      open: noop, close: noop, toggle: noop, isOpen: () => false,
      links: [], el: null, destroy: noop,
    };
  }

  const panel = $('.nav-drawer__panel', drawer) || drawer;
  const toggleBtn = $('.site-nav__toggle', navEl) || $('[data-nav-toggle]', navEl);
  const links = $$('.nav-drawer__link', drawer);
  const supportsInert = typeof HTMLElement !== 'undefined' && 'inert' in HTMLElement.prototype;

  const state = {
    open: false,
    lastFocus: null,
    releaseTrap: null,
    bodyPadding: '',
  };

  if (!drawer.id) drawer.id = DRAWER_ID;

  if (toggleBtn) {
    // aria-controls 指错了（HTML 里手写了一个不存在的 id）会直接把读屏用户带沟里，这里纠正
    const controls = toggleBtn.getAttribute('aria-controls');
    if (!controls || !document.getElementById(controls)) toggleBtn.setAttribute('aria-controls', drawer.id);
    if (!toggleBtn.hasAttribute('aria-haspopup')) toggleBtn.setAttribute('aria-haspopup', 'dialog');
    toggleBtn.setAttribute('aria-expanded', 'false');
  }
  if (supportsInert) drawer.setAttribute('inert', '');

  function lockScroll() {
    // 先量滚动条宽度再上锁：overflow:hidden 之后 clientWidth 会变化，量出来就是 0
    const gap = Math.max(0, window.innerWidth - document.documentElement.clientWidth);
    state.bodyPadding = document.body.style.paddingRight;
    if (gap > 0) document.body.style.paddingRight = `${gap}px`;
    document.body.classList.add('is-nav-open');
  }

  function unlockScroll() {
    document.body.classList.remove('is-nav-open');
    document.body.style.paddingRight = state.bodyPadding || '';
    state.bodyPadding = '';
  }

  function onKeydown(event) {
    if (event.key !== 'Escape' && event.key !== 'Esc') return;
    if (!state.open) return;
    event.preventDefault();
    event.stopPropagation();
    close();
  }

  function focusNode(node) {
    if (!node || typeof node.focus !== 'function') return false;
    try {
      node.focus({ preventScroll: true });
    } catch {
      node.focus();
    }
    return document.activeElement === node || node.contains(document.activeElement);
  }

  /**
   * 把焦点送进抽屉。
   * 为什么不在 open() 里同步聚焦：site.css 用 visibility 控制开合，关闭态是 hidden，
   * hidden 元素同样不可聚焦。is-open 刚加上时部分环境还没完成样式重算，
   * 这一次聚焦会安静失败、也不抛错；这里验证一次，失败就等下一帧重试，
   * 再失败就把面板本身设为可聚焦目标，保证键盘用户不会困在背景内容里。
   */
  function focusDrawer(attempt = 0) {
    if (!state.open) return;
    const preferred = $('.nav-drawer__close', drawer) || panel;
    if (focusNode(preferred)) return;
    if (attempt === 0) {
      requestAnimationFrame(() => focusDrawer(attempt + 1));
      return;
    }
    if (!panel.hasAttribute('tabindex')) panel.setAttribute('tabindex', '-1');
    focusNode(panel);
  }

  function open(trigger) {
    if (state.open) return;
    state.open = true;
    state.lastFocus = trigger || document.activeElement;
    drawer.classList.add('is-open');
    if (supportsInert) drawer.removeAttribute('inert');
    if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'true');
    lockScroll();
    // 焦点先进抽屉，陷阱才有意义：Tab 不该从背景的第一个链接开始走
    focusDrawer();
    state.releaseTrap = trapFocus(panel);
    document.addEventListener('keydown', onKeydown, true);
    // 键盘激活汉堡时，浏览器在 click 派发完之后才替我们把焦点放到按钮上，会盖掉上面那次聚焦。
    // 两帧之后再校验一次：此时点按带来的副作用都已结束，发现焦点不在抽屉里就补一次。
    requestAnimationFrame(() => requestAnimationFrame(() => {
      if (!state.open) return;
      if (drawer.contains(document.activeElement)) return;
      if (!panel.hasAttribute('tabindex')) panel.setAttribute('tabindex', '-1');
      focusNode($('.nav-drawer__close', drawer) || panel);
    }));
  }

  function close({ restoreFocus = true } = {}) {
    if (!state.open) return;
    state.open = false;
    drawer.classList.remove('is-open');
    if (supportsInert) drawer.setAttribute('inert', '');
    if (toggleBtn) toggleBtn.setAttribute('aria-expanded', 'false');
    unlockScroll();
    if (state.releaseTrap) {
      state.releaseTrap();
      state.releaseTrap = null;
    }
    document.removeEventListener('keydown', onKeydown, true);

    const back = state.lastFocus;
    state.lastFocus = null;
    if (!restoreFocus) return;
    // 抽屉收起后焦点不能留在 visibility:hidden 的区域里，否则键盘用户直接丢失位置
    focusNode(back && back.isConnected ? back : toggleBtn);
  }

  function toggle(trigger) {
    if (state.open) close();
    else open(trigger || toggleBtn);
  }

  const onClick = (event) => {
    const target = event.target instanceof Element ? event.target : null;
    const closer = target ? target.closest(CLOSE_SELECTOR) : null;
    if (!closer || !drawer.contains(closer)) return;
    event.preventDefault();
    close();
  };

  const onToggleClick = (event) => {
    event.preventDefault();
    toggle(toggleBtn);
  };

  drawer.addEventListener('click', onClick);
  if (toggleBtn) toggleBtn.addEventListener('click', onToggleClick);

  // 旋转屏幕 / 拉宽窗口到桌面布局时抽屉会变成「看不见但锁着页面」的幽灵，必须自动收起
  let mq = null;
  const onMqChange = () => {
    if (mq && !mq.matches && state.open) close({ restoreFocus: false });
  };
  try {
    mq = window.matchMedia(MOBILE_MQ);
    if (typeof mq.addEventListener === 'function') mq.addEventListener('change', onMqChange);
    else if (typeof mq.addListener === 'function') mq.addListener(onMqChange);
  } catch {
    mq = null;
  }

  function destroy() {
    if (state.open) close({ restoreFocus: false });
    drawer.removeEventListener('click', onClick);
    if (toggleBtn) toggleBtn.removeEventListener('click', onToggleClick);
    if (mq) {
      if (typeof mq.removeEventListener === 'function') mq.removeEventListener('change', onMqChange);
      else if (typeof mq.removeListener === 'function') mq.removeListener(onMqChange);
    }
    if (created) drawer.remove();
  }

  return {
    open: () => open(toggleBtn),
    close,
    toggle: () => toggle(toggleBtn),
    isOpen: () => state.open,
    links,
    el: drawer,
    destroy,
  };
}

/* ------------------------------------------------------------------ *
 * 滚动高亮
 * ------------------------------------------------------------------ */

/**
 * 用 IntersectionObserver 观察导航里每个锚点指向的区块。
 * 观察区间取「导航下沿 → 视口 45%」，谁在这个窄带里谁就是当前区块：
 * 带宽窄一点，长区块之间切换才不会来回跳。
 */
function createScrollSpy(navEl, drawer) {
  /** @type {Map<string, Element[]>} id → 指向它的所有链接（桌面 + 抽屉） */
  const linkMap = new Map();
  /** @type {Array<{id:string, target:Element}>} 按文档顺序排列 */
  const sections = [];

  const anchors = [...$$('.site-nav__menu a[href]', navEl), ...(drawer.links || [])];
  for (const anchor of anchors) {
    const resolved = resolveAnchor(anchor);
    if (!resolved) continue;
    const { id, target } = resolved;
    if (!id || !target) continue;
    const known = linkMap.get(id);
    if (known) {
      if (!known.includes(anchor)) known.push(anchor);
      continue;
    }
    linkMap.set(id, [anchor]);
    sections.push({ id, target });
  }

  if (!sections.length) {
    return { setActive: noop, onScroll: noop, refresh: noop, destroy: noop };
  }

  sections.sort((a, b) => (
    a.target.compareDocumentPosition(b.target) & Node.DOCUMENT_POSITION_FOLLOWING ? -1 : 1
  ));

  const visible = new Set();
  let io = null;
  let current = null;

  function setActive(id) {
    if (id === current) return;
    current = id;
    for (const [key, links] of linkMap) {
      const active = key === id;
      for (const link of links) {
        link.classList.toggle('is-active', active);
        if (active) link.setAttribute('aria-current', 'location');
        else link.removeAttribute('aria-current');
      }
    }
  }

  /** 没有 IO 时的同步扫描：顶端已经越过导航下沿的最后一个区块就是当前区块 */
  function scan() {
    const band = navHeight(navEl) + 8;
    let found = null;
    for (const section of sections) {
      if (section.target.getBoundingClientRect().top - band <= 0) found = section.id;
    }
    setActive(found);
  }

  function build() {
    if (typeof IntersectionObserver !== 'function') {
      scan();
      return;
    }
    if (io) io.disconnect();
    visible.clear();
    const top = -(navHeight(navEl) + 8);
    io = new IntersectionObserver((entries) => {
      for (const entry of entries) {
        if (entry.isIntersecting) visible.add(entry.target.id);
        else visible.delete(entry.target.id);
      }
      for (const section of sections) {
        if (visible.has(section.id)) {
          setActive(section.id);
          return;
        }
      }
      // 窄带里一个都没有：保留上一个高亮，避免滚过区块间隙时闪一下全灭
    }, { rootMargin: `${top}px 0px -55% 0px`, threshold: 0 });
    for (const section of sections) io.observe(section.target);
    // IO 回调是异步的，先同步扫一次把首屏（含带 hash 直接打开）的状态定下来
    scan();
  }

  function onScroll() {
    const doc = document.documentElement;
    // 只有页面真的能滚动时才谈「到底」，否则首屏就把最后一项点亮了
    const scrollable = doc.scrollHeight > window.innerHeight + 4;
    const atBottom = scrollable && window.innerHeight + window.scrollY >= doc.scrollHeight - 4;
    if (atBottom) {
      // 页面滚到底时最后一个区块可能永远进不了窄带，这里补一刀
      setActive(sections[sections.length - 1].id);
      return;
    }
    if (!io) scan();
  }

  function refresh() {
    build();
  }

  build();

  return {
    setActive,
    onScroll,
    refresh,
    destroy() {
      if (io) io.disconnect();
      io = null;
      visible.clear();
    },
  };
}

/* ------------------------------------------------------------------ *
 * 主题切换
 * ------------------------------------------------------------------ */

function createThemeToggle(navEl) {
  const btn = $('[data-theme-toggle]', navEl) || $('.site-nav__icon-btn', navEl);
  if (!btn) {
    navLog.warn('未找到主题切换按钮（.site-nav__icon-btn / [data-theme-toggle]）');
    return { destroy: noop };
  }
  try {
    // 幂等：HTML 的 <head> 里没跑过的话这里补一次，否则 getTheme() 读到的只是模块默认值
    initTheme();
  } catch (e) {
    navLog.warn('主题初始化失败', e);
  }

  function render() {
    const pref = getTheme();
    const current = THEME_META[pref] || THEME_META.system;
    const index = THEMES.indexOf(pref);
    const next = THEME_META[THEMES[(index + 1) % THEMES.length]] || THEME_META.light;
    clear(btn);
    btn.appendChild(icon(current.icon, { size: 18 }));
    btn.setAttribute('aria-label', `切换主题（当前：${current.label}，点击切换到${next.label}）`);
    btn.setAttribute('title', `当前主题：${current.label}`);
    btn.dataset.theme = pref;
  }

  const onClick = (event) => {
    event.preventDefault();
    try {
      cycleTheme();
    } catch (e) {
      navLog.warn('切换主题失败', e);
    }
    // 系统主题变化 / 其它标签页改主题都走总线，这里只在点击后立即回显一次
    render();
  };

  btn.addEventListener('click', onClick);
  const offBus = bus.on(EVT.THEME_CHANGED, render);
  render();

  return {
    destroy() {
      btn.removeEventListener('click', onClick);
      offBus();
    },
  };
}

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

function onAnchorClick(event, anchor, navEl, drawer, spy) {
  // 已经被别的模块处理过（hero.js 的 CTA）就别抢，否则会滚两下
  if (event.defaultPrevented) return;
  if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
  if (anchor.hasAttribute('download')) return;
  const targetAttr = (anchor.getAttribute('target') || '').toLowerCase();
  if (targetAttr && targetAttr !== '_self') return;

  const resolved = resolveAnchor(anchor);
  if (!resolved) return;
  const { id, target } = resolved;

  if (id && !target) {
    navLog.warn(`锚点 #${id} 不存在，交回浏览器默认行为`);
    return;
  }

  event.preventDefault();
  drawer.close();
  scrollToTarget(target, navEl, { smooth: !prefersReducedMotion() });
  if (id) {
    pushHash(id);
    spy.setActive(id);
  }
  // 键盘激活（Enter 触发时 detail 为 0）才搬焦点，鼠标点击搬焦点反而会让人困惑
  if (event.detail === 0 && target) focusTarget(target);
}

function start({ root = document } = {}) {
  // root 可能是 document，也可能是 app.js 从 hooks 里挑出来的 .site-nav 本身；
  // 后者再 querySelector('.site-nav') 会返回 null，所以两种都要认。
  const navEl = (root && typeof root.matches === 'function' && root.matches('.site-nav'))
    ? root
    : root.querySelector('.site-nav');
  if (!navEl) {
    navLog.warn('未找到 .site-nav，导航模块跳过初始化');
    return noop;
  }

  /** @type {Array<() => void>} */
  const teardown = [];
  const drawer = createDrawer(navEl);
  teardown.push(drawer.destroy);

  const spy = createScrollSpy(navEl, drawer);
  teardown.push(spy.destroy);

  let scrolled = null;
  const onScroll = rafThrottle(() => {
    const y = window.scrollY || window.pageYOffset || 0;
    const next = y > SCROLLED_AT;
    if (next !== scrolled) {
      scrolled = next;
      navEl.classList.toggle('is-scrolled', next);
    }
    spy.onScroll();
  });
  window.addEventListener('scroll', onScroll, { passive: true });
  teardown.push(() => window.removeEventListener('scroll', onScroll));

  // 窗口尺寸变化会同时改变导航高度和 IO 的观察区间，两件事都要重算
  const onResize = debounce(() => spy.refresh(), 180);
  window.addEventListener('resize', onResize);
  teardown.push(() => {
    onResize.cancel();
    window.removeEventListener('resize', onResize);
  });

  const offAnchor = on(root, 'click', 'a[href]', (event, anchor) => {
    onAnchorClick(event, anchor, navEl, drawer, spy);
  });
  teardown.push(offAnchor);

  const theme = createThemeToggle(navEl);
  teardown.push(theme.destroy);

  // HTML 里用 <span data-icon="menu"> 占位的图标统一在这里落地
  try {
    hydrateIcons(navEl);
    if (drawer.el) hydrateIcons(drawer.el);
  } catch (e) {
    navLog.warn('导航图标渲染失败', e);
  }

  // 刷新页面时浏览器可能已经停在半路，初始化必须立刻同步一次状态
  onScroll();

  navLog.debug('导航初始化完成', { drawerLinks: drawer.links.length });

  return function destroyNav() {
    for (const fn of teardown.splice(0)) {
      try {
        fn();
      } catch (e) {
        navLog.warn('导航清理失败', e);
      }
    }
    activeCleanup = null;
  };
}

/**
 * 初始化顶部导航。可重复调用（第二次直接返回同一个销毁函数）。
 * 若在 DOM 还在解析时调用，会等到 DOMContentLoaded 再真正开始。
 * @param {{root?: Document|Element}} [options]
 * @returns {() => void} 销毁函数
 */
export function initNav(options = {}) {
  if (activeCleanup) return activeCleanup;
  if (typeof document === 'undefined') return noop;

  if (document.readyState === 'loading') {
    let cancelled = false;
    const onReady = () => {
      document.removeEventListener('DOMContentLoaded', onReady);
      if (!cancelled) start(options);
    };
    document.addEventListener('DOMContentLoaded', onReady);
    activeCleanup = () => {
      cancelled = true;
      document.removeEventListener('DOMContentLoaded', onReady);
      activeCleanup = null;
    };
    return activeCleanup;
  }

  const destroy = start(options);
  activeCleanup = destroy === noop ? null : destroy;
  return destroy;
}

export default { initNav };
