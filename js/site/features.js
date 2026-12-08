// @module site/features
// @depends core/dom,core/icons,core/animate,core/utils,core/log
//
// 首页「服务器特色」区块（6 张卡）。
//
// 为什么文案放在文件顶部而不是 HTML：这些内容以后要改，放在数据里能一眼看全，
// index.html 也就只剩骨架；同时渲染前可以统一校验（图标名、锚点是否存在）。
//
// 与 site.css §6 的标记契约一一对应：
//   .feature-grid > .feature-card > .feature-card__icon / __title / __desc / __link

import { $$, h, clear } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { staggerIn } from '../core/animate.js';
import { prefersReducedMotion } from '../core/utils.js';
import { log } from '../core/log.js';

const featLog = log.child('site/features');

/**
 * 六张特色卡。
 * `link` 为 null 表示这张卡不提供跳转——宁可没有链接，也不给一个点了没反应的死链。
 */
export const FEATURES = Object.freeze([
  Object.freeze({
    id: 'redstone',
    icon: 'zap',
    title: '生电友好',
    desc: '原版生电设备（刷铁机、刷怪塔、全自动农场等）长期开放，红石、实体与漏斗行为不做魔改，工程量再大也跑得起来。',
    link: null,
  }),
  Object.freeze({
    id: 'uptime',
    icon: 'activity',
    title: '稳定在线',
    desc: '实时监测美国 CN2 GIA、移动与京东云 BGP 三条线路；每天本地快照，每周异地备份。',
    link: Object.freeze({ href: '#status', label: '查看实时状态' }),
  }),
  Object.freeze({
    id: 'security',
    icon: 'shield-check',
    title: '安全保障',
    desc: '外置登录 + 自建皮肤站，注册需邀请码；反作弊与 NDP 类保护常开，误封可申诉复核，不会一棍子打死。',
    link: null,
  }),
  Object.freeze({
    id: 'voice',
    icon: 'message-circle',
    title: '语音服务',
    desc: '内置游戏内语音，进服即用、不用额外装客户端；支持分队频道，开一场小游戏也不打扰挂机的人。',
    link: null,
  }),
  Object.freeze({
    id: 'staff',
    icon: 'users',
    title: '活跃管理',
    desc: '管理组每天在线，投诉与建议在 QQ 群里当天回；处理结果会公示，规则不是写在纸上的一句话。',
    link: Object.freeze({ href: '#team', label: '认识管理组' }),
  }),
  Object.freeze({
    id: 'events',
    icon: 'trophy',
    title: '丰富活动',
    desc: '节假日建筑赛、PVP 周赛、寻宝与跑酷，赢家进服务器纪念墙；活动预告提前一周发在群里。',
    link: null,
  }),
]);

/** 每张卡之间的错峰间隔：6 张共 360ms，再长就有"排队出场"的拖沓感 */
const STAGGER_MS = 60;

/**
 * 判断站内锚点是否指向真实存在的元素。
 * 用 getElementById 而不是 querySelector：id 里带冒号/点号时（如 "a:b"）选择器会直接抛错。
 */
function hashTargetExists(href) {
  if (typeof href !== 'string' || !href.startsWith('#') || href.length < 2) return false;
  return Boolean(document.getElementById(href.slice(1)));
}

/**
 * 解析卡片链接。
 * 目标不存在的锚点会被降级成纯文本——首页少一个区块时，这张卡不该跟着变成死链。
 */
function resolveLink(link) {
  if (!link || !link.href) return null;
  const href = String(link.href).trim();
  if (!href || href === '#') return null;
  if (href.startsWith('#')) {
    if (!hashTargetExists(href)) {
      featLog.warn(`特色卡链接目标不存在，已降级为纯文本：${href}`);
      return null;
    }
    return { href, external: false };
  }
  // 带协议或 // 开头的都是外链；其余按相对路径处理，同站不新开标签页
  return { href, external: /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(href) };
}

/** 箭头是纯装饰，文字已经说明了去向，不能让它被读屏重复念一遍 */
function buildLinkIcon() {
  const el = icon('arrow-right', { size: 14, strokeWidth: 2 });
  el.setAttribute('aria-hidden', 'true');
  return el;
}

function buildCard(item) {
  const titleId = `feature-${item.id}-title`;

  const iconBox = h('span', { class: 'feature-card__icon', 'aria-hidden': 'true' }, [
    icon(item.icon, { size: 22, strokeWidth: 2 }),
  ]);

  const title = h('h3', { class: 'feature-card__title', id: titleId, text: item.title });
  const desc = h('p', { class: 'feature-card__desc', text: item.desc });

  const resolved = resolveLink(item.link);
  let linkEl = null;
  if (resolved) {
    const label = item.link.label || '了解更多';
    const attrs = {
      class: 'feature-card__link',
      href: resolved.href,
      // 光念"了解更多"不知道了解什么，把卡片标题并进可访问名；
      // 不再挂 aria-describedby，否则焦点一到链接就先念完整段描述，太吵
      'aria-label': `${label}：${item.title}`,
    };
    if (resolved.external) {
      attrs.target = '_blank';
      attrs.rel = 'noopener noreferrer';
    }
    linkEl = h('a', attrs, [label, buildLinkIcon()]);
  }

  return h('article', {
    class: 'feature-card',
    // JS 接管滚入视口的错峰入场；没有 JS 时卡片本来就是可见的，不会留下空白区块
    'data-reveal': '',
    'data-feature-id': item.id,
    'aria-labelledby': titleId,
  }, [iconBox, title, desc, linkEl]);
}

/**
 * 构建整组卡片（不挂载）。每次都新建节点，重复调用不会搬走已有 DOM。
 * @param {ReadonlyArray<Object>} [items]
 * @returns {DocumentFragment}
 */
export function buildFeatureCards(items = FEATURES) {
  const frag = document.createDocumentFragment();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || !item.id || !item.title) continue;
    frag.appendChild(buildCard(item));
  }
  return frag;
}

/**
 * 逐张错峰淡入。
 *
 * 这里没有用 core/dom.js 的 observeReveal()：它只负责给元素加一个 `is-visible` 类、
 * 交给 CSS 播放同一条 keyframes，拿不到"哪几张同时进来了"的信息，也就做不出组内错峰。
 * 所以自己观察卡片，把**同一批**进入视口的卡片交给 staggerIn() 排时间差：
 * 首屏一次出现的 3 张和滚动后陆续出现的 3 张各自成组，节奏才自然。
 *
 * @param {Element[]} nodes
 * @returns {() => void} 取消观察
 */
function revealOnScroll(nodes) {
  const list = Array.isArray(nodes) ? nodes : [];
  if (!list.length) return () => {};

  const show = (batch) => {
    // staggerIn 内部已处理 prefers-reduced-motion（直接落终态），失败不应影响内容可见性
    staggerIn(batch, STAGGER_MS, { duration: 360, offset: 12, maxDelay: 360 })
      .catch((e) => featLog.warn('特色卡入场动画失败（内容不受影响）', e));
  };

  if (typeof IntersectionObserver === 'undefined' || prefersReducedMotion()) {
    show(list);
    return () => {};
  }

  const io = new IntersectionObserver((entries) => {
    const batch = [];
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      batch.push(entry.target);
      io.unobserve(entry.target);
    }
    if (batch.length) show(batch);
  }, { threshold: 0.08, rootMargin: '0px 0px -8% 0px' });

  for (const node of list) io.observe(node);
  return () => io.disconnect();
}

/**
 * 找到特色区块的挂载点（越具体的规则越靠前，避免误伤页面里别的网格）。
 * root 自己就是 `.feature-grid` 时直接用它——site/app.js 传进来的 ctx.root
 * 往往就是命中的那个元素，而不是 document。
 * @param {ParentNode} root
 * @returns {Element|null}
 */
function resolveGrid(root) {
  if (root instanceof Element && root.matches('.feature-grid')) return root;

  const host = root.querySelector?.('[data-role="features"]') || null;
  if (host) {
    if (host.matches('.feature-grid')) return host;
    const inner = host.querySelector('.feature-grid');
    if (inner) return inner;
  }

  const scoped = root.querySelector('.site-inner > .feature-grid');
  if (scoped) return scoped;

  const all = Array.from(root.querySelectorAll('.feature-grid'));
  if (all.length === 1) return all[0];
  if (all.length > 1) {
    featLog.warn('页面里有多个 .feature-grid 且没有 [data-role="features"]，无法确定挂载点，已跳过渲染');
  }
  return null;
}

/**
 * 最近一次挂载的实例。
 * site/app.js 的 refresh() 只拿得到模块本身、拿不到 init() 的返回值，
 * 所以在这里留一个引用给它（页面只有一个首页区块，单例足够）。
 * @type {{refresh: () => void}|null}
 */
let current = null;

/**
 * 渲染并挂载特色区块。可重复调用（会先清空自己上次渲染的内容）。
 *
 * 参数形态按 site/app.js 的区块约定对齐：既接受 app.js 传进来的区块上下文
 * （带 root/els），也接受自己写的 `{ root, items }` 直接调用。
 *
 * @param {{root?: ParentNode, els?: Element[], items?: ReadonlyArray<Object>}} [ctx]
 * @returns {{grid: Element|null, cards: Element[], destroyed: boolean, refresh: () => void, destroy: () => void}}
 */
export function initFeatures(ctx = {}) {
  const options = ctx && typeof ctx === 'object' ? ctx : {};
  const root = options.root instanceof Element ? options.root : document;
  const items = Array.isArray(options.items) ? options.items : FEATURES;
  const grid = resolveGrid(root);

  const api = {
    grid,
    cards: [],
    destroyed: false,
    refresh: () => {},
    destroy: () => {},
  };

  if (!grid) {
    featLog.warn('initFeatures(): 找不到特色区块挂载点（.feature-grid），未渲染');
    return api;
  }

  let stopReveal = () => {};

  api.refresh = () => {
    if (api.destroyed) return;
    stopReveal();
    stopReveal = () => {};
    // HTML 里可能手写了占位卡，先清空，否则会渲染出两套内容
    clear(grid);
    grid.appendChild(buildFeatureCards(items));

    const cards = $$('[data-feature-id]', grid);
    api.cards = cards;
    if (!cards.length) {
      featLog.warn('initFeatures(): 卡片数据为空，区块保持为空容器');
      return;
    }

    stopReveal = revealOnScroll(cards);
  };

  api.destroy = () => {
    if (api.destroyed) return;
    api.destroyed = true;
    stopReveal();
    stopReveal = () => {};
    api.cards = [];
  };

  api.refresh();
  current = api;
  return api;
}

/**
 * site/app.js 的区块入口约定：模块导出 `init(ctx)` 即可被自动接管。
 * ctx.root 是命中的那个元素（可能是 .feature-grid，也可能是它的容器），两种形态都认。
 * @param {object} [ctx]
 */
export function init(ctx) {
  return initFeatures(ctx || {});
}
/** site/app.js 的 window.XINGHE.app.refresh() 会调用这个钩子 */
export function refresh() {
  if (current && !current.destroyed) current.refresh();
}

export default { FEATURES, init, initFeatures, refresh, buildFeatureCards };
