// @module site/hero
// @depends core/dom,core/bus,core/format,core/utils,core/animate,core/log
//
// 首页首屏：渐显 + 打字机入场、在线总人数、CTA、canvas 粒子背景。
//
// 三条硬规矩，改之前先看：
// 1. 打字机只改文本节点的字符，不碰元素结构 —— 标题里的 .hero__title-accent
//    靠 background-clip:text 出渐变，重建 textContent 会把那个 span 一起抹掉。
// 2. 逐字期间标题的真实文字是残缺的，aria-label 全程带完整文案，
//    读屏器不会听到「-MCS」「-MCSE」「-XINGHE」这种半句话。
// 3. 粒子层只负责好看：没有 canvas / 没有 2d 上下文 / 用户要求减少动效时静默退出，
//    绝不影响 CTA 与在线人数这类真功能。

import { $, $$, setText, rafThrottle } from '../core/dom.js';
import { bus, EVT } from '../core/bus.js';
import { number } from '../core/format.js';
import { clamp, prefersReducedMotion } from '../core/utils.js';
import { countUp } from '../core/animate.js';
import { log } from '../core/log.js';

const heroLog = log.child('hero');

/** 每个字符之间的间隔（ms）。中文标题字少，75ms/字大约两三秒念完一句话。 */
const TYPE_INTERVAL = 75;
/** 打第一个字之前的停顿，让渐显先铺开一层底 */
const TYPE_DELAY = 220;
/** 渐显错峰的起点与上限：元素再多也不让最后一个等太久 */
const STAGGER_STEP = 70;
const STAGGER_MAX = 520;

/** 粒子上限。再多在低端机上每帧的填充开销会盖过收益。 */
const MAX_PARTICLES = 300;
const MIN_PARTICLES = 24;
/** 每 100 万 CSS 像素配多少粒子 */
const DENSITY = 165;
const MIN_SIZE = 0.9;
const MAX_SIZE = 2.2;
/** 颜色令牌：品牌蓝为主、金色点缀，深色模式下会自动换成更亮的一档 */
const PARTICLE_TOKENS = Object.freeze(['--brand-500', '--accent-500', '--text-strong']);

/** CTA 的发现顺序：显式钩子优先，其次语义 id，最后退回裸锚点链接 */
const CTA_SPECS = Object.freeze([
  { id: 'join', selectors: ['[data-hero-scroll="join"]', '[data-hero-cta="join"]', '#hero-cta-join', 'a[href="#join"]'] },
  { id: 'features', selectors: ['[data-hero-scroll="features"]', '[data-hero-cta="features"]', '#hero-cta-features', 'a[href="#features"]'] },
]);

function noop() {}

/* ------------------------------------------------------------------ *
 * 锚点偏移：口径必须和 nav.js 一致，否则同一个区块会有两个落点
 * ------------------------------------------------------------------ */

function pxFrom(el, prop) {
  if (!el) return 0;
  try {
    const n = parseFloat(getComputedStyle(el)[prop]);
    return Number.isFinite(n) && n > 0 ? n : 0;
  } catch {
    return 0;
  }
}

function navFallbackOffset() {
  try {
    const raw = parseFloat(getComputedStyle(document.documentElement).getPropertyValue('--nav-h'));
    return (Number.isFinite(raw) ? raw : 68) + 16;
  } catch {
    return 84;
  }
}

/** scroll-margin-top + html 的 scroll-padding-top，和浏览器原生跳转的落点一致 */
function scrollOffsetFor(target) {
  const total = pxFrom(target, 'scrollMarginTop') + pxFrom(document.documentElement, 'scrollPaddingTop');
  return total > 0 ? total : navFallbackOffset();
}

function scrollToId(id, { smooth = true } = {}) {
  const target = document.getElementById(id);
  if (!target) return false;
  const top = window.scrollY + target.getBoundingClientRect().top - scrollOffsetFor(target);
  const max = Math.max(0, (document.documentElement.scrollHeight || 0) - window.innerHeight);
  const y = clamp(Math.round(top), 0, max);
  try {
    window.scrollTo({ top: y, left: 0, behavior: smooth ? 'smooth' : 'auto' });
  } catch {
    // 老 Safari 不接受 options 形式
    window.scrollTo(0, y);
  }
  let currentId = '';
  try {
    currentId = location.hash ? decodeURIComponent(location.hash.slice(1)) : '';
  } catch {
    currentId = location.hash.slice(1);
  }
  if (currentId !== id) {
    try {
      history.pushState(null, '', `#${encodeURIComponent(id)}`);
    } catch {
      // 沙箱 / file:// 下禁止改历史，滚动本身不受影响
    }
  }
  return true;
}

/* ------------------------------------------------------------------ *
 * 打字机
 * ------------------------------------------------------------------ */

/** 按文档顺序收集文本节点；元素结构原样保留 */
function collectTextNodes(root) {
  const out = [];
  if (typeof document.createTreeWalker === 'function') {
    const walker = document.createTreeWalker(root, NodeFilter.SHOW_TEXT, null);
    let node = walker.nextNode();
    while (node) {
      if (node.data) out.push(node);
      node = walker.nextNode();
    }
    return out;
  }
  // 极端兜底：只处理直接文本子节点
  for (const node of Array.from(root.childNodes)) {
    if (node.nodeType === 3 && node.data) out.push(node);
  }
  return out;
}

/**
 * 逐字显示元素里的文字。
 * @returns {{cancel: () => void, finished: Promise<void>}}
 */
function typewriter(el, { interval = TYPE_INTERVAL, delay = TYPE_DELAY } = {}) {
  const nodes = collectTextNodes(el);
  const originals = nodes.map((n) => n.data);
  const full = originals.join('');
  // 按码位切分，避免 emoji / 生僻字被拆成半个代理对；offsets 记录每个码位结束时的码元位置
  const chars = Array.from(full);
  const offsets = [];
  let units = 0;
  for (const ch of chars) {
    units += ch.length;
    offsets.push(units);
  }

  let resolveFinished;
  const finished = new Promise((resolve) => { resolveFinished = resolve; });

  if (!chars.length) {
    resolveFinished();
    return { cancel: noop, finished };
  }

  let timer = null;
  let shown = 0;
  let settled = false;

  // 逐字期间标题会换行、行高会变，先把最终高度占住，下面的副标题和按钮不会上下弹
  const reserved = el.offsetHeight;
  const hadMinHeight = el.style.minHeight;
  const hadLabel = el.getAttribute('aria-label');
  if (reserved > 0) el.style.minHeight = `${reserved}px`;

  el.setAttribute('aria-label', full);
  el.setAttribute('aria-busy', 'true');
  for (const node of nodes) node.data = '';

  function restoreAll() {
    for (let i = 0; i < nodes.length; i++) nodes[i].data = originals[i];
  }

  function finish() {
    if (settled) return;
    settled = true;
    if (timer) clearTimeout(timer);
    timer = null;
    restoreAll();
    el.style.minHeight = hadMinHeight;
    el.removeAttribute('aria-busy');
    // 回到作者写的原始状态：原来没有 aria-label 的就摘掉，有的就还原
    if (hadLabel == null) el.removeAttribute('aria-label');
    else el.setAttribute('aria-label', hadLabel);
    resolveFinished();
  }

  /** 把前 count 个字符按顺序写回各自的文本节点（count 以码元计） */
  function paint(count) {
    let remain = count;
    for (let i = 0; i < nodes.length; i++) {
      const take = Math.min(remain, originals[i].length);
      nodes[i].data = originals[i].slice(0, take);
      remain -= take;
      if (remain <= 0) break;
    }
  }

  function step() {
    shown += 1;
    paint(shown >= chars.length ? full.length : offsets[shown - 1]);
    if (shown >= chars.length) {
      finish();
      return;
    }
    // 标点后多停一拍，节奏更像真的在敲字
    const prev = chars[shown - 1];
    const pause = /[，。！？、；：,.!?;:]/.test(prev) ? interval * 4 : interval;
    timer = setTimeout(step, pause);
  }

  // 后台标签页里 setTimeout 会被节流到秒级，逐字要拖几十秒，直接给终态
  if (document.hidden || typeof setTimeout !== 'function') {
    finish();
    return { cancel: noop, finished };
  }

  paint(0);
  timer = setTimeout(step, delay);

  return {
    cancel() {
      finish();
    },
    finished,
  };
}

/* ------------------------------------------------------------------ *
 * 入场：渐显 + 打字机
 * ------------------------------------------------------------------ */

/** 出场顺序即阅读顺序：徽章 → 标题 → 副标题 → 按钮 → 数据条 */
function collectEntranceItems(inner) {
  const groups = [
    $$('[data-hero-reveal]', inner),
    $$('.hero__title', inner),
    $$('.hero__subtitle', inner),
    $$('.hero__actions', inner),
    $$('.hero__hint', inner),
    $$('.hero__stats', inner),
  ];
  const seen = new Set();
  const out = [];
  for (const group of groups) {
    for (const el of group) {
      if (seen.has(el)) continue;
      seen.add(el);
      out.push(el);
    }
  }
  return out;
}

function runEntrance(inner, { reduced }) {
  const titleEl = $('.hero__title', inner);
  const items = collectEntranceItems(inner);

  if (reduced) {
    // 减少动效：一个字都不要延迟出现，标题保持原样（本来就没清空）
    for (const el of items) {
      el.style.opacity = '';
      el.style.transform = '';
    }
    return noop;
  }

  let cancelled = false;
  const animations = [];
  let typing = null;

  items.forEach((el, index) => {
    // 标题交给打字机，不再叠一层淡入，否则文字一边浮现一边变长
    if (el === titleEl) return;
    if (typeof el.animate !== 'function') return;
    const delay = Math.min(((index + 1) * STAGGER_STEP) + TYPE_DELAY, STAGGER_MAX);
    try {
      animations.push(el.animate(
        [
          { opacity: 0, transform: 'translate3d(0, 14px, 0)' },
          { opacity: 1, transform: 'translate3d(0, 0, 0)' },
        ],
        { duration: 520, delay, easing: 'cubic-bezier(.16, 1, .3, 1)', fill: 'both' },
      ));
    } catch {
      // 元素脱离文档时个别内核会抛错，跳过即可：内容本来就是可见的
    }
  });

  if (titleEl) typing = typewriter(titleEl, { interval: TYPE_INTERVAL, delay: TYPE_DELAY });

  // 播完必须 cancel：fill:'both' 会把元素永久钉在最后一帧，
  // 之后任何靠 CSS 改透明度的逻辑（比如主题切换的重绘）都会被行内动画值压住。
  Promise.all(animations.map((anim) => (
    anim.finished && typeof anim.finished.then === 'function'
      ? anim.finished.then(noop, noop)
      : Promise.resolve()
  ))).then(() => {
    if (cancelled) return;
    for (const anim of animations) {
      try {
        anim.cancel();
      } catch {
        // cancel 失败只是留下一个已播完的动画对象，不影响视觉
      }
    }
    animations.length = 0;
  });

  return function cancelEntrance() {
    if (cancelled) return;
    cancelled = true;
    if (typing) typing.cancel();
    for (const anim of animations) {
      try {
        anim.cancel();
      } catch {
        // 同上
      }
    }
    animations.length = 0;
  };
}

/* ------------------------------------------------------------------ *
 * 在线总人数
 * ------------------------------------------------------------------ */

function sumNodes(nodes) {
  let total = 0;
  for (const node of nodes) {
    if (!node || node.online === false) continue;
    const n = Number(node.playersOnline);
    if (Number.isFinite(n) && n > 0) total += n;
  }
  return total;
}

/** 宽容地把字段转成非负整数；空串、null、布尔值一律当「没有数据」 */
function toCount(value) {
  if (value == null || typeof value === 'boolean') return null;
  if (typeof value === 'string' && value.trim() === '') return null;
  const n = Number(value);
  return Number.isFinite(n) && n >= 0 ? n : null;
}

/**
 * 从 payload 里尽量稳地取总人数。
 * 契约是 data.totalOnline，但 api.js 可能把整个响应包转给订阅方，这里都兜住。
 * @returns {number|null} null 表示「还没有可用数据」
 */
function extractTotal(payload) {
  if (payload == null) return null;
  if (typeof payload !== 'object') return toCount(payload);

  const candidates = [payload, payload.data];
  for (const box of candidates) {
    if (!box || typeof box !== 'object') continue;
    const direct = toCount(box.totalOnline);
    if (direct != null) return direct;
    if (Array.isArray(box.nodes)) return sumNodes(box.nodes);
  }
  return toCount(payload.total);
}

function createPlayerCounter() {
  const el = $('#hero-total-players') || $('[data-role="hero-total-players"]');
  if (!el) {
    heroLog.warn('未找到 #hero-total-players，在线人数不会渲染');
    return { destroy: noop };
  }

  const badge = el.closest('.hero__badge') || el;
  const srNode = $('[data-role="hero-players-sr"]', badge);

  // 徽章本身已经写了「当前在线 N 人」时不再加 aria-label，否则读屏器会把这句话念两遍
  const badgeText = (badge.textContent || '').replace(el.textContent || '', '');
  const needOwnLabel = !srNode && !/在线/.test(badgeText);

  let lastValue = null;

  function paint(value, { animate = false } = {}) {
    const safe = Number.isFinite(value) && value >= 0 ? Math.round(value) : null;
    setText(el, safe == null ? '--' : number(safe));
    el.dataset.value = safe == null ? '' : String(safe);
    // 未加载时保持中性（CSS 只处理 false），0 人才变红点
    badge.dataset.online = safe == null ? 'unknown' : (safe > 0 ? 'true' : 'false');

    if (srNode) {
      srNode.textContent = safe == null ? '在线人数暂未获取' : `当前在线 ${number(safe)} 人`;
    } else if (needOwnLabel) {
      el.setAttribute('aria-label', safe == null ? '在线人数暂未获取' : `当前在线 ${number(safe)} 人`);
    }

    if (animate && safe != null && lastValue != null && safe !== lastValue && !prefersReducedMotion()) {
      countUp(el, lastValue, safe, { duration: 600 }).catch(noop);
    }
    lastValue = safe;
  }

  // 打开页面先复位成「未加载」，上一次会话残留的数字不能当成本次结果
  paint(null);

  const offBus = bus.on(EVT.PLAYERS_UPDATED, (payload) => {
    const total = extractTotal(payload);
    if (total == null) {
      heroLog.warn('PLAYERS_UPDATED 里没有可用的 totalOnline，保持 --', payload);
      return;
    }
    // 0 人必须原样显示 0，不能被当成「没数据」吞掉
    paint(total, { animate: true });
  });

  return {
    destroy() {
      offBus();
      el.removeAttribute('aria-busy');
    },
  };
}

/* ------------------------------------------------------------------ *
 * CTA
 * ------------------------------------------------------------------ */

function findCtaElements(root) {
  const pairs = [];
  const used = new Set();
  for (const spec of CTA_SPECS) {
    for (const selector of spec.selectors) {
      const el = root.querySelector(selector);
      if (!el || used.has(el)) continue;
      used.add(el);
      pairs.push({ id: spec.id, el });
      break;
    }
  }
  return pairs;
}

function createCta(hero) {
  const pairs = findCtaElements(hero);
  if (!pairs.length) {
    heroLog.warn('首屏没有找到可接管的 CTA（[data-hero-scroll] / a[href="#join"] 等）');
    return { destroy: noop };
  }

  const handlers = [];
  for (const { id, el } of pairs) {
    const onClick = (event) => {
      // nav.js 在 document 上还有一层代理，它看到 defaultPrevented 会直接让位，
      // 所以这里自己处理完就行，不会出现滚两次。
      if (event.defaultPrevented) return;
      if (event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      if (!document.getElementById(id)) {
        heroLog.warn(`CTA 目标 #${id} 不存在，交回浏览器默认行为`);
        return;
      }
      event.preventDefault();
      scrollToId(id, { smooth: !prefersReducedMotion() });

      // 键盘激活（Enter 触发时 detail 为 0）才搬焦点，鼠标点击搬焦点只会让人困惑
      if (event.detail === 0) {
        const target = document.getElementById(id);
        if (!target) return;
        const had = target.hasAttribute('tabindex');
        if (!had) target.setAttribute('tabindex', '-1');
        try {
          target.focus({ preventScroll: true });
        } catch {
          target.focus();
        }
        if (!had) target.addEventListener('blur', () => target.removeAttribute('tabindex'), { once: true });
      }
    };
    el.addEventListener('click', onClick);
    handlers.push([el, onClick]);
  }

  return {
    destroy() {
      for (const [el, fn] of handlers.splice(0)) el.removeEventListener('click', fn);
    },
  };
}

/* ------------------------------------------------------------------ *
 * canvas 粒子层
 * ------------------------------------------------------------------ */

/**
 * 把 tokens 里的颜色解析成 canvas 能用的具体色值。
 * 直接读自定义属性会拿到 "var(--gray-950)" 这种未展开的字符串，canvas 不认；
 * 用探针元素让浏览器算一遍，得到的一定是 rgb()/oklch() 这类具体值。
 */
function resolveTokenColor(name, probe) {
  let raw = '';
  try {
    raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
  } catch {
    return '';
  }
  // 变量不存在时把 color 设成 var(--nope) 只会退化成继承色，靠这一步提前拦掉
  if (!raw) return '';
  try {
    probe.style.color = `var(${name})`;
    const resolved = getComputedStyle(probe).color;
    probe.style.color = '';
    return resolved || '';
  } catch {
    return '';
  }
}

function createParticleLayer(host) {
  const idle = { start: noop, stop: noop, destroy: noop, disabled: true };

  if (!host) return idle;
  // 减少动效时整层都不渲染：静态星点同样属于「多余装饰」，不如给 CSS 渐变让路
  if (prefersReducedMotion()) {
    heroLog.debug('用户偏好减少动效，跳过粒子层');
    return idle;
  }
  if (typeof requestAnimationFrame !== 'function') return idle;

  const canvas = document.createElement('canvas');
  canvas.className = 'hero__particles';
  canvas.setAttribute('aria-hidden', 'true');
  canvas.setAttribute('role', 'presentation');
  // site.css 没有 .hero__particles 的规则，定位与层叠只能由本模块自己交代：
  // 铺满 .hero（isolation:isolate 已建立层叠上下文），压在背景伪元素之上、内容之下。
  // 用 top/right/bottom/left 而不是 inset：后者在旧内核的 CSSOM 里没有对应属性。
  Object.assign(canvas.style, {
    position: 'absolute',
    top: '0',
    right: '0',
    bottom: '0',
    left: '0',
    display: 'block',
    width: '100%',
    height: '100%',
    zIndex: '0',
    pointerEvents: 'none',
  });

  const ctx = typeof canvas.getContext === 'function' ? canvas.getContext('2d', { alpha: true }) : null;
  if (!ctx) {
    heroLog.warn('canvas 2d 上下文不可用，首屏背景退化为纯 CSS 渐变');
    return idle;
  }

  const probe = document.createElement('span');
  probe.setAttribute('aria-hidden', 'true');
  probe.style.cssText = 'position:absolute;left:-9999px;top:0;width:0;height:0;pointer-events:none';
  document.body.appendChild(probe);
  const palette = PARTICLE_TOKENS.map((name) => resolveTokenColor(name, probe)).filter(Boolean);
  probe.remove();

  if (!palette.length) {
    heroLog.warn('没能从 tokens 解析出粒子颜色，跳过粒子层');
    return idle;
  }

  host.insertBefore(canvas, host.firstChild);

  const particles = [];
  let width = 0;
  let height = 0;
  let dpr = 1;
  let rafId = 0;
  let running = false;
  let lastFrame = 0;
  let resizeTimer = null;
  let themeMode = document.documentElement.dataset.theme || 'light';

  function buildParticles() {
    particles.length = 0;
    const area = (width * height) / 1e6;
    // 高 DPR 屏像素总量更大，同密度会明显更耗电，按一档回缩
    const penalty = dpr > 1.5 ? 0.7 : 1;
    const count = clamp(Math.round(DENSITY * area * penalty), MIN_PARTICLES, MAX_PARTICLES);
    const kinds = ['star', 'star', 'snow', 'cross'];
    for (let i = 0; i < count; i++) {
      const kind = kinds[i % kinds.length];
      particles.push({
        kind,
        x: Math.random() * width,
        y: Math.random() * height,
        size: MIN_SIZE + Math.random() * (MAX_SIZE - MIN_SIZE),
        speed: 6 + Math.random() * 18,
        drift: -6 + Math.random() * 12,
        phase: Math.random() * Math.PI * 2,
        twinkle: 0.35 + Math.random() * 0.65,
        opacity: 0.25 + Math.random() * 0.55,
        color: palette[i % palette.length],
      });
    }
  }

  /** @returns {boolean} 尺寸是否真的变了（变了才需要重建粒子） */
  function measure() {
    const rect = host.getBoundingClientRect();
    const nextWidth = Math.max(1, Math.round(rect.width));
    const nextHeight = Math.max(1, Math.round(rect.height));
    const nextDpr = clamp(window.devicePixelRatio || 1, 1, 2);
    if (nextWidth === width && nextHeight === height && nextDpr === dpr) return false;

    width = nextWidth;
    height = nextHeight;
    dpr = nextDpr;
    canvas.width = Math.round(width * dpr);
    canvas.height = Math.round(height * dpr);
    // 按设备像素放大画布后把坐标系缩回 CSS 像素，后面全部按布局尺寸算坐标
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    buildParticles();
    return true;
  }

  function drawFrame(now) {
    if (!running) return;
    // 切回标签页时 now 会跳一大截，限幅避免粒子瞬移
    const dt = lastFrame ? Math.min(0.05, (now - lastFrame) / 1000) : 0.016;
    lastFrame = now;
    const t = now / 1000;

    ctx.clearRect(0, 0, width, height);
    ctx.globalCompositeOperation = 'source-over';

    for (const p of particles) {
      // 雪花往下飘、星点微微上浮，两种方向混在一起才有「空气感」
      const direction = p.kind === 'snow' ? 1 : -0.45;
      p.y += p.speed * direction * dt;
      p.x += Math.sin(t * 0.6 + p.phase) * p.drift * dt;

      if (p.y > height + 4) { p.y = -4; p.x = Math.random() * width; }
      else if (p.y < -4) { p.y = height + 4; p.x = Math.random() * width; }
      if (p.x < -4) p.x = width + 4;
      else if (p.x > width + 4) p.x = -4;

      ctx.globalAlpha = clamp(p.opacity * (0.72 + 0.28 * Math.sin(t * p.twinkle + p.phase)), 0, 1);
      ctx.fillStyle = p.color;

      if (p.kind === 'cross') {
        // 十字星芒：两个互相垂直的细条，比圆点更像星空
        const arm = p.size * 2.6;
        ctx.fillRect(p.x - arm / 2, p.y - 0.35, arm, 0.7);
        ctx.fillRect(p.x - 0.35, p.y - arm / 2, 0.7, arm);
      } else if (p.kind === 'snow') {
        ctx.beginPath();
        ctx.ellipse(p.x, p.y, p.size * 0.5, p.size * 1.9, 0, 0, Math.PI * 2);
        ctx.fill();
      } else {
        ctx.beginPath();
        ctx.arc(p.x, p.y, p.size, 0, Math.PI * 2);
        ctx.fill();
      }
    }

    ctx.globalAlpha = 1;
    rafId = requestAnimationFrame(drawFrame);
  }

  function start() {
    if (running || document.hidden) return;
    measure();
    running = true;
    lastFrame = 0;
    rafId = requestAnimationFrame(drawFrame);
  }

  function stop() {
    running = false;
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    if (width && height) ctx.clearRect(0, 0, width, height);
  }

  function onVisibility() {
    // 页面不可见时 rAF 本就会停，但已排进队列的那一帧还会跑；
    // 主动停掉并清屏，回到前台再重来，动画时间轴不会跳。
    if (document.hidden) stop();
    else start();
  }

  const onResize = rafThrottle(() => {
    if (resizeTimer) clearTimeout(resizeTimer);
    resizeTimer = setTimeout(() => {
      resizeTimer = null;
      if (measure()) ctx.clearRect(0, 0, width, height);
    }, 160);
  });

  const offTheme = bus.on(EVT.THEME_CHANGED, () => {
    const next = document.documentElement.dataset.theme || 'light';
    if (next === themeMode) return;
    themeMode = next;
    // 深色模式换的是同一批令牌的值，颜色对象里存的是解析后的字符串，必须重取
    const nextProbe = document.createElement('span');
    nextProbe.style.cssText = 'position:absolute;left:-9999px;top:0;width:0;height:0;pointer-events:none';
    document.body.appendChild(nextProbe);
    const nextPalette = PARTICLE_TOKENS.map((name) => resolveTokenColor(name, nextProbe)).filter(Boolean);
    nextProbe.remove();
    if (nextPalette.length) {
      palette.length = 0;
      palette.push(...nextPalette);
    }
    buildParticles();
  });

  document.addEventListener('visibilitychange', onVisibility);
  window.addEventListener('resize', onResize);

  measure();
  start();

  return {
    start,
    stop,
    destroy() {
      stop();
      if (resizeTimer) clearTimeout(resizeTimer);
      document.removeEventListener('visibilitychange', onVisibility);
      window.removeEventListener('resize', onResize);
      offTheme();
      canvas.remove();
      particles.length = 0;
    },
  };
}

/* ------------------------------------------------------------------ *
 * 入口
 * ------------------------------------------------------------------ */

let activeCleanup = null;

function start() {
  const hero = $('.hero');
  const inner = $('.hero__inner', hero || document) || hero;
  if (!inner) {
    heroLog.warn('未找到 .hero 区块，首屏模块跳过初始化');
    return noop;
  }

  const reduced = prefersReducedMotion();
  const teardown = [];

  teardown.push(runEntrance(inner, { reduced }));
  teardown.push(createPlayerCounter().destroy);
  teardown.push(createCta(hero || document).destroy);
  // 粒子层必须挂在 .hero 上：挂进 .hero__inner 会多出一个 flex 子项，把排版挤歪
  teardown.push(createParticleLayer(hero).destroy);

  heroLog.debug('首屏初始化完成', { reduced });

  return function destroyHero() {
    for (const fn of teardown.splice(0)) {
      try {
        fn();
      } catch (e) {
        heroLog.warn('首屏清理失败', e);
      }
    }
    activeCleanup = null;
  };
}

/**
 * 初始化首屏。可重复调用，第二次直接返回同一个销毁函数。
 * DOM 尚未解析完成时排队到 DOMContentLoaded。
 * @returns {() => void}
 */
export function initHero() {
  if (activeCleanup) return activeCleanup;
  if (typeof document === 'undefined') return noop;

  if (document.readyState === 'loading') {
    let cancelled = false;
    const onReady = () => {
      document.removeEventListener('DOMContentLoaded', onReady);
      if (!cancelled) start();
    };
    document.addEventListener('DOMContentLoaded', onReady);
    activeCleanup = () => {
      cancelled = true;
      document.removeEventListener('DOMContentLoaded', onReady);
      activeCleanup = null;
    };
    return activeCleanup;
  }

  const destroy = start();
  activeCleanup = destroy === noop ? null : destroy;
  return destroy;
}

export default { initHero };
