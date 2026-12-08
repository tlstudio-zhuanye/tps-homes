// @module site/gallery
// @depends core/config,core/dom,core/icons,core/log
//
// 玩家作品网格 + 灯箱。
//
// 三个设计取舍（为什么不是别的写法）：
//  1. 懒加载用原生 loading="lazy"，不自己上 IntersectionObserver：
//     6~9 张图这个量级，IO 只是把浏览器已经做好的事再做一遍；更糟的是 JS 一旦
//     报错，自研懒加载会让图片永久停在未加载状态（整块空白），原生属性不会。
//  2. 图片缺失时必须留下"可识别"的占位，而不是破图图标：占位阶段 work-N.webp
//     必然 404，所以失败分支才是这条路径的主路径 —— 占位块同时给出图标与文件名，
//     网格不会塌陷，运维也能一眼看出缺的是哪张图。
//  3. 灯箱自建而不复用 core/ui.js 的 modal：modal 的尺寸/内边距是给文本对话框
//     设计的，大图需要贴边、可滚动、带左右切换；但 ESC 语义、焦点陷阱、滚动锁
//     仍复用底座（core/dom.js 的 trapFocus + 本文件的滚动锁），不重复造。

import { h, clear, trapFocus } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { log } from '../core/log.js';
import { assetUrl } from '../core/config.js';

const gLog = log.child('gallery');

const GALLERY_DIR = 'assets/img/gallery';

/**
 * 默认作品清单。caption 是给读屏与灯箱共用的说明文字，
 * 所以写成"地点 · 建筑"的可朗读格式，而不是纯文件名。
 */
const DEFAULT_WORKS = Object.freeze([
  { file: 'work-1.webp', caption: '星河主城 · 钟楼广场' },
  { file: 'work-2.webp', caption: '星河港湾 · 暮色码头' },
  { file: 'work-3.webp', caption: '浮空岛链 · 风车群' },
  { file: 'work-4.webp', caption: '红石实验室 · 自动农场' },
  { file: 'work-5.webp', caption: '雪原列车 · 环形车站' },
  { file: 'work-6.webp', caption: '地下城遗迹 · 熔岩回廊' },
  { file: 'work-7.webp', caption: '樱花庭院 · 茶室' },
  { file: 'work-8.webp', caption: '终界要塞 · 黑曜石塔' },
  { file: 'work-9.webp', caption: '阶梯农田 · 稻香村' },
]);

/** 滑动判定阈值：小于这个位移算误触（触屏点击时手指几乎都会抖几个像素） */
const SWIPE_MIN_PX = 45;
/** 一次有效滑动的时间上限：超过就是"慢慢拖"，不该翻页 */
const SWIPE_MAX_MS = 800;

/* ────────────────────────────── 小工具 ────────────────────────────── */

/** 从 URL 里取文件名，失败占位块要用它告诉人"缺的是哪张" */
function fileName(src) {
  const clean = String(src || '').split('?')[0].split('#')[0];
  const cut = clean.lastIndexOf('/');
  return cut >= 0 ? clean.slice(cut + 1) : clean;
}

/** 已经是绝对地址/相对路径就原样用，纯文件名则补上相册目录 */
function toSrc(value) {
  const raw = String(value || '').trim();
  if (!raw) return '';
  if (/^(?:https?:|data:|\/|\.\/|\.\.\/)/i.test(raw)) return raw;
  return assetUrl(`${GALLERY_DIR}/${raw}`);
}

/** 归一化外部传入的作品列表；容忍 string 与 {file|src, caption} 两种写法 */
function normalizeWorks(input) {
  const list = Array.isArray(input) && input.length > 0 ? input : DEFAULT_WORKS;
  return list
    .map((raw, index) => {
      const isString = typeof raw === 'string';
      const src = toSrc(isString ? raw : raw && (raw.src || raw.file));
      if (!src) return null;
      const caption = (!isString && raw && raw.caption) || `作品 ${index + 1}`;
      const alt = (!isString && raw && raw.alt) || `玩家作品：${caption}`;
      return { src, caption, alt };
    })
    .filter(Boolean);
}

/* ────────────────────────────── 灯箱 ────────────────────────────── */

/**
 * 创建一个灯箱实例（与作品列表绑定）。
 * @param {Array<{src:string, caption:string, alt:string}>} works
 */
function createLightbox(works) {
  const total = works.length;

  const img = h('img', { class: 'gallery-lightbox__img', alt: '', decoding: 'async' });

  // 失败占位：与网格里同款"图标 + 文件名"，只是换了深底上的排版
  const failName = h('span', {
    class: 'gallery-lightbox__caption',
    style: { fontFamily: 'var(--font-mono)', wordBreak: 'break-all' },
  });
  const failBox = h('div', {
    style: {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 'var(--sp-3)',
      minWidth: 'min(520px, 76vw)',
      minHeight: '36vh',
      padding: 'var(--sp-8)',
      borderRadius: 'var(--radius-lg)',
      backgroundColor: 'var(--bg-muted)',
      textAlign: 'center',
    },
  }, [icon('image', { size: 44 }), failName]);
  failBox.style.display = 'none';

  const caption = h('figcaption', {
    class: 'gallery-lightbox__caption',
    // 翻页时读屏需要知道"换到第几张"，但整段文案由本节点承担，不能再用 aria-live=assertive
    'aria-live': 'polite',
    'aria-atomic': 'true',
  });

  const figure = h('figure', { class: 'gallery-lightbox__figure' }, [img, failBox, caption]);

  const closeBtn = h('button', {
    class: 'gallery-lightbox__close',
    type: 'button',
    'aria-label': '关闭大图',
    title: '关闭（Esc）',
  }, [icon('x', { size: 20 })]);

  // 左右切换复用 __close 的圆形外观，只把定位改成垂直居中：
  // 颜色一律来自 CSS，这里只写布局，深色模式才不会失配。
  const navStyle = {
    position: 'absolute',
    top: '50%',
    transform: 'translateY(-50%)',
    zIndex: '1',
  };
  const prevBtn = h('button', {
    class: 'gallery-lightbox__close',
    type: 'button',
    'aria-label': '上一张作品',
    title: '上一张（←）',
    style: { ...navStyle, insetInlineStart: 'clamp(8px, 2.5vw, 24px)', insetInlineEnd: 'auto' },
  }, [icon('chevron-left', { size: 22 })]);
  const nextBtn = h('button', {
    class: 'gallery-lightbox__close',
    type: 'button',
    'aria-label': '下一张作品',
    title: '下一张（→）',
    style: { ...navStyle, insetInlineEnd: 'clamp(8px, 2.5vw, 24px)', insetInlineStart: 'auto' },
  }, [icon('chevron-right', { size: 22 })]);

  const root = h('div', {
    class: 'gallery-lightbox',
    role: 'dialog',
    'aria-modal': 'true',
    'aria-label': '作品大图查看器',
    hidden: true,
  }, [closeBtn, total > 1 ? prevBtn : null, total > 1 ? nextBtn : null, figure].filter(Boolean));

  let index = 0;
  let opened = false;
  let prevFocus = null;
  let releaseTrap = null;
  let savedBodyOverflow = '';
  let scrollLocked = false;
  let swipe = null;

  /** 预取相邻两张：翻页时不用等网络，也避免用户连按两次看到空白 */
  function preload(i) {
    if (total < 2) return;
    for (const offset of [-1, 1]) {
      const target = works[(i + offset + total) % total];
      if (!target) continue;
      const probe = new Image();
      probe.src = target.src;
    }
  }

  function paint() {
    const item = works[index];
    if (!item) return;
    img.style.display = '';
    failBox.style.display = 'none';
    img.alt = item.alt;
    caption.textContent = total > 1
      ? `${index + 1} / ${total} · ${item.caption}`
      : item.caption;
    img.src = item.src;

    // 图片已经缓存失败过时不会再触发 error，需要主动兜一次
    if (img.complete && img.naturalWidth === 0) showFail(item);
    preload(index);
  }

  function showFail(item) {
    img.style.display = 'none';
    failBox.style.display = 'flex';
    failName.textContent = fileName(item.src);
  }

  img.addEventListener('load', () => {
    img.style.display = '';
    failBox.style.display = 'none';
  });
  img.addEventListener('error', () => {
    const item = works[index];
    if (item) showFail(item);
  });

  function go(next) {
    if (total === 0) return;
    index = ((next % total) + total) % total;
    paint();
  }

  function step(delta) {
    if (total < 2) return;
    go(index + delta);
  }

  /* ---------- 手势 ---------- */

  function onPointerDown(e) {
    if (e.pointerType === 'mouse' && e.button !== 0) return;
    if (e.target instanceof Element && e.target.closest('button')) return;
    swipe = { x: e.clientX, y: e.clientY, t: Date.now(), id: e.pointerId };
  }

  function onPointerUp(e) {
    if (!swipe || swipe.id !== e.pointerId) { swipe = null; return; }
    const dx = e.clientX - swipe.x;
    const dy = e.clientY - swipe.y;
    const elapsed = Date.now() - swipe.t;
    swipe = null;
    if (elapsed > SWIPE_MAX_MS) return;
    // 纵向位移占优说明用户在滚页面，不是想翻图
    if (Math.abs(dx) < SWIPE_MIN_PX || Math.abs(dx) < Math.abs(dy) * 1.4) return;
    step(dx < 0 ? 1 : -1);
  }

  function onPointerCancel() { swipe = null; }

  /* ---------- 键盘 ---------- */

  function onKeydown(e) {
    if (!opened) return;
    let handled = true;
    switch (e.key) {
      case 'Escape': close('escape'); break;
      case 'ArrowLeft': step(-1); break;
      case 'ArrowRight': step(1); break;
      case 'Home': go(0); break;
      case 'End': go(total - 1); break;
      default: handled = false;
    }
    if (!handled) return;
    e.preventDefault();
    // 灯箱开着时左右键属于灯箱，不能被页面上的轮播/表格同时响应
    e.stopPropagation();
  }

  /* ---------- 开关 ---------- */

  function lockScroll() {
    if (scrollLocked) return;
    scrollLocked = true;
    savedBodyOverflow = document.body.style.overflow;
    document.body.style.overflow = 'hidden';
  }

  function unlockScroll() {
    if (!scrollLocked) return;
    scrollLocked = false;
    document.body.style.overflow = savedBodyOverflow;
    savedBodyOverflow = '';
  }

  function open(startIndex = 0) {
    if (opened) { go(startIndex); return; }
    opened = true;
    index = Math.max(0, Math.min(total - 1, Number(startIndex) || 0));
    prevFocus = document.activeElement instanceof HTMLElement ? document.activeElement : null;
    root.hidden = false;
    paint();
    lockScroll();
    document.addEventListener('keydown', onKeydown, true);
    root.addEventListener('pointerdown', onPointerDown);
    root.addEventListener('pointerup', onPointerUp);
    root.addEventListener('pointercancel', onPointerCancel);
    releaseTrap = trapFocus(root);
    // 焦点落在关闭按钮：读屏会先念"关闭大图"，且不会一按回车就误触翻页
    closeBtn.focus({ preventScroll: true });
  }

  function close() {
    if (!opened) return;
    opened = false;
    root.hidden = true;
    swipe = null;
    document.removeEventListener('keydown', onKeydown, true);
    root.removeEventListener('pointerdown', onPointerDown);
    root.removeEventListener('pointerup', onPointerUp);
    root.removeEventListener('pointercancel', onPointerCancel);
    if (releaseTrap) { releaseTrap(); releaseTrap = null; }
    unlockScroll();
    if (prevFocus && prevFocus.isConnected) prevFocus.focus({ preventScroll: true });
    prevFocus = null;
  }

  closeBtn.addEventListener('click', () => close());
  if (total > 1) {
    prevBtn.addEventListener('click', () => step(-1));
    nextBtn.addEventListener('click', () => step(1));
  }

  // 点空白处关闭：只认"在遮罩上按下、也在遮罩上抬起"，避免从图上拖出去误关
  let downOnBackdrop = false;
  root.addEventListener('pointerdown', (e) => {
    downOnBackdrop = e.target === root;
  });
  root.addEventListener('click', (e) => {
    if (downOnBackdrop && e.target === root) close();
    downOnBackdrop = false;
  });

  return {
    el: root,
    open,
    close,
    get isOpen() { return opened; },
    destroy() {
      close();
      root.remove();
    },
  };
}

/* ────────────────────────────── 网格 ────────────────────────────── */

/** 生成"图标 + 文件名"占位块，替换掉失败的 <img> */
function buildFallback(work) {
  return h('span', {
    class: 'gallery-item__fallback',
    style: {
      display: 'flex',
      flexDirection: 'column',
      alignItems: 'center',
      justifyContent: 'center',
      gap: 'var(--sp-2)',
      aspectRatio: '4 / 3',
      padding: 'var(--sp-4)',
      lineHeight: 'var(--lh-snug)',
      textAlign: 'center',
      color: 'var(--text-subtle)',
    },
  }, [
    icon('image', { size: 28 }),
    h('span', {
      style: { fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-2xs)', wordBreak: 'break-all' },
      text: fileName(work.src),
    }),
  ]);
}

function buildItem(work, index, onOpen) {
  const img = h('img', {
    src: work.src,
    alt: work.alt,
    loading: 'lazy',
    decoding: 'async',
    // 显式宽高让浏览器在图片到达前就按 4:3 预留空间，避免整页 CLS
    width: 800,
    height: 600,
    fetchpriority: 'low',
  });

  const overlay = h('span', { class: 'gallery-item__overlay', 'aria-hidden': 'true' }, [
    h('span', { class: 'gallery-item__caption', text: work.caption }),
  ]);

  const btn = h('button', {
    class: 'gallery-item',
    type: 'button',
    'aria-label': `查看大图：${work.caption}`,
    'data-index': String(index),
  }, [img, overlay]);

  img.addEventListener('error', () => {
    const box = buildFallback(work);
    img.replaceWith(box);
  }, { once: true });

  btn.addEventListener('click', () => onOpen(index));
  return btn;
}

/* ────────────────────────────── 挂载点 ────────────────────────────── */

function resolveHost(input) {
  if (input instanceof Element) return input;
  if (typeof input === 'string' && input.trim()) return document.querySelector(input.trim());
  return document.querySelector('[data-role="gallery"]')
    || document.getElementById('gallery')
    || document.querySelector('.gallery-grid')?.closest('section')
    || null;
}

/**
 * 把 page/app.js 传进来的 ctx 变成挂载点判定。
 * app.js 的 hooks 里 .gallery-grid 排第一，于是 ctx.root 就是**网格本身**；
 * 若直接把网格当区块根，下面的 ensureGrid 会因为找不到子 .gallery-grid 而再套一层。
 * 所以这里先识别"根已经是网格"的形态，返回 { grid } 而不是 { host }。
 * @param {any} ctx
 * @returns {{host?: Element, grid?: Element}}
 */
function resolveFromContext(ctx) {
  if (!ctx || typeof ctx !== 'object') return {};
  const root = ctx.root instanceof Element ? ctx.root : null;
  const els = Array.isArray(ctx.els) ? ctx.els : [];

  // 1) 根就是容器网格：直接拿它当网格，避免再套一层
  if (root && root.matches && root.matches('.gallery-grid')) return { grid: root };
  // 2) 根下面已经有网格（区块 section / [data-role="gallery"] 挂载点）
  if (root && typeof root.querySelector === 'function' && root.querySelector('.gallery-grid')) {
    return { host: root };
  }
  // 3) 传入的是散落的网格元素：取第一个
  const stray = els.find((el) => el instanceof Element && el.matches && el.matches('.gallery-grid'));
  if (stray) return { grid: stray };
  return root ? { host: root } : {};
}

/** 没有现成挂载点时自建一整段（含标题组），保证模块可独立工作 */
function createHost() {
  const section = h('section', {
    class: 'site-section',
    id: 'gallery',
    'data-role': 'gallery',
  }, [
    h('div', { class: 'site-inner' }, [
      h('div', { class: 'section-head' }, [
        h('span', { class: 'section-eyebrow', text: '玩家作品' }),
        h('h2', { class: 'section-title', text: '社区里的方块美学' }),
        h('p', { class: 'section-desc', text: '来自玩家的建筑与红石作品。点击任意一张可放大查看，支持键盘左右方向键与手势滑动。' }),
      ]),
    ]),
  ]);
  const mount = document.querySelector('main') || document.body;
  mount.appendChild(section);
  return section;
}

function ensureGrid(host) {
  const existing = host.querySelector('.gallery-grid');
  if (existing) return existing;
  const grid = h('div', { class: 'gallery-grid gallery-grid--uniform' });
  (host.querySelector('.site-inner') || host).appendChild(grid);
  return grid;
}

/* ────────────────────────────── 对外 API ────────────────────────────── */

let active = null;

/** 销毁当前实例（重复初始化时用，避免两份灯箱抢同一组键盘事件） */
function destroyActive() {
  if (!active) return;
  try { active.destroy(); } catch (e) { gLog.error('销毁相册实例失败', e); }
  active = null;
}

/**
 * 初始化玩家作品网格与灯箱。
 * options 既可以是本模块自己的选项，也可以是 site/app.js 传进来的区块上下文
 * （它有 root / els / items 字段，两者形状不冲突）。
 *
 * @param {{
 *   root?: Element|string,
 *   els?: Element[],
 *   items?: Array<string|{file?:string, src?:string, caption?:string, alt?:string}>,
 * }} [options]
 * @returns {{el: HTMLElement, grid: HTMLElement, lightbox: object, destroy: () => void} | null}
 */
export function initGallery(options = {}) {
  if (typeof document === 'undefined' || !document.body) {
    gLog.error('initGallery 需要在浏览器环境、document.body 存在后调用');
    return null;
  }

  destroyActive();

  const works = normalizeWorks(options.items);
  if (works.length === 0) {
    gLog.warn('相册没有可用作品，已跳过渲染');
    return null;
  }

  const fromCtx = resolveFromContext(options);
  let grid = fromCtx.grid || null;
  let host = fromCtx.host || null;

  if (!grid && !host) {
    host = resolveHost(options.root) || createHost();
  }
  if (host && !grid) {
    if (!host.classList.contains('site-section') && !host.classList.contains('join-section')) {
      // 裸容器补上区块留白，否则内容会贴着上一段
      host.classList.add('site-section');
    }
    grid = ensureGrid(host);
  }
  if (!grid) {
    gLog.error('找不到相册挂载点，已跳过渲染');
    return null;
  }

  // 网格由本模块接管：补齐布局所需的类与 ARIA 语义
  grid.classList.add('gallery-grid');
  if (!grid.hasAttribute('role')) grid.setAttribute('role', 'list');
  if (!grid.hasAttribute('aria-label')) grid.setAttribute('aria-label', '玩家作品');

  const lightbox = createLightbox(works);
  document.body.appendChild(lightbox.el);

  clear(grid);
  works.forEach((work, index) => {
    const item = buildItem(work, index, (i) => lightbox.open(i));
    // role=list 要求子元素是 listitem；按钮本身不能同时是 listitem，
    // 所以交给外层包装，键盘与读屏都不受影响
    const cell = h('div', { role: 'listitem', style: { breakInside: 'avoid' } }, [item]);
    grid.appendChild(cell);
  });

  gLog.debug(`相册已渲染 ${works.length} 张作品`);

  const rootEl = host || grid.closest('section') || grid;
  active = {
    el: rootEl,
    grid,
    lightbox,
    /** app.js 在闸机就绪/手动刷新时会调它；作品图不需要 key，这里只保证灯箱可用 */
    refresh() { return Promise.resolve({ count: works.length }); },
    destroy() {
      lightbox.destroy();
      clear(grid);
    },
  };
  return active;
}

export default initGallery;
