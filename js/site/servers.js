// @module site/servers
// @depends core/dom,core/animate,core/config,core/utils,core/ui,core/log
//
// 首页「服务器介绍」区块（2 个服务器，图文左右交替）。
//
// 标记依据 site.css §7 的契约：
//   .server-showcase > .server-item
//     > .server-item__media(img)
//     > .server-item__body > __eyebrow / __title / __desc / __meta(li) / __actions
//   `.server-item:nth-child(even)` 由 CSS 负责图文互换，JS 不写 order，否则两处都改会翻两次。
//
// 图片地址一律经 serverItemMedia() 补成站内绝对路径：页面可能挂在 /status/ 之类的
// 子目录下，相对路径会随页面 URL 漂移；要换图床只改这一个常量。

import { $$, h, clear } from '../core/dom.js';
import { staggerIn } from '../core/animate.js';
import { config } from '../core/config.js';
import { copyText, prefersReducedMotion } from '../core/utils.js';
import { toast } from '../core/ui.js';
import { log } from '../core/log.js';

const srvLog = log.child('site/servers');

/** 站内图片根目录（nginx 以 web/ 为站点根，所以用绝对路径） */
const IMAGE_BASE = '/assets/img';

/** 条目之间的入场间隔：块头大，间隔太小会糊成一片 */
const STAGGER_MS = 120;
/** 复制成功的提示停留时间：够看一眼，又不会一直挂着旧状态 */
const COPY_FEEDBACK_MS = 1600;
/** 图片加载失败的日志最多打几条，避免整页刷屏 */
const MAX_IMAGE_WARNINGS = 4;

let imageWarningCount = 0;

export const SERVERS = Object.freeze([
  Object.freeze({
    id: 'survival',
    name: '生存服',
    tag: '核心服',
    image: 'server-survival.webp',
    alt: '生存服游戏画面：自动化农场与红石机械之间的基地',
    desc: '服务器的主世界，原版生存 + Carpet 等生电组件。可以造红石机械、全自动农场，也能找个山谷安静盖房子；'
      + '地图长期不删档，世界的每一块地都是玩家自己攒出来的。',
    features: Object.freeze(['原版生存', '生电组件', '长期不删档', '1.21.6']),
    address: config.gameAddress,
    link: null,
  }),
  Object.freeze({
    id: 'creative',
    name: '创造服',
    tag: '自由建造',
    image: 'server-creative.webp',
    alt: '创造服游戏画面：开阔建造平台上的大型建筑',
    desc: '无限方块与飞行权限，专门用来折腾大型建筑和红石原型。规划中的作品可以先在这里搭出骨架，'
      + '满意了再搬到生存服，不影响生存服的地图与性能。',
    features: Object.freeze(['无限方块', '飞行权限', '独立地图', '作品可迁移']),
    address: config.gameAddress,
    link: null,
  }),
]);

/**
 * 把配置里的图片文件名补成站内绝对路径；已经是绝对路径或完整 URL 的原样返回。
 * @param {string} file
 * @returns {string}
 */
export function serverItemMedia(file) {
  const name = String(file || '').trim();
  if (!name) return '';
  if (/^(?:[a-z][a-z0-9+.-]*:|\/)/i.test(name)) return name;
  return `${IMAGE_BASE}/${name.replace(/^\.?\//, '')}`;
}

/** 懒加载图片失败时给出底色占位，而不是浏览器默认的破图图标 */
function markImageBroken(img, media) {
  media.classList.add('is-broken');
  img.setAttribute('aria-hidden', 'true');
  if (imageWarningCount < MAX_IMAGE_WARNINGS) {
    imageWarningCount += 1;
    srvLog.info(`服务器配图缺失或加载失败，已改用底色占位：${img.getAttribute('src')}`);
  }
}

/**
 * 服务器地址按钮：点一下复制到剪贴板。
 * 没有地址时返回 null —— 宁可少一个按钮，也不给一个点了没反应的禁用态。
 *
 * 复制结果用 core/ui 的 toast 反馈（它自带 role=status 的 live region，读屏会播报），
 * 而不是在按钮里塞一段文字：按钮宽度变化会把整行按钮推来推去。
 * @param {string} address
 * @returns {HTMLElement|null}
 */
function createAddressButton(address) {
  const value = String(address || '').trim();
  if (!value) return null;

  const btn = h('button', {
    class: 'btn btn-outline btn-sm server-address',
    type: 'button',
    'data-address': value,
    'aria-label': `复制服务器地址 ${value}`,
  }, [h('code', { text: value })]);

  let busy = false;

  btn.addEventListener('click', async () => {
    if (busy) return;
    busy = true;

    let ok = false;
    try {
      ok = await copyText(value);
    } catch (e) {
      srvLog.warn('复制服务器地址失败', e);
    }
    busy = false;

    if (ok) {
      btn.setAttribute('data-copied', 'true');
      try { toast(`已复制服务器地址 ${value}`, { type: 'success', duration: 2000 }); } catch { /* 提示失败不影响复制结果 */ }
    } else {
      // 复制失败时地址本身仍可手动选中，把焦点放回按钮方便键盘用户重试
      btn.focus({ preventScroll: true });
      try { toast('浏览器拒绝了剪贴板访问，请手动选中地址复制', { type: 'warn' }); } catch { /* 同上 */ }
    }

    // data-copied 只作为 CSS 钩子（当前没有对应规则），1.6s 后复位避免状态残留
    if (btn.hasAttribute('data-copied')) {
      setTimeout(() => btn.removeAttribute('data-copied'), COPY_FEEDBACK_MS);
    }
  });

  return btn;
}

function buildActions(item) {
  const actions = [];
  const addressBtn = createAddressButton(item.address);
  if (addressBtn) actions.push(addressBtn);

  const link = item.link && item.link.href && item.link.href !== '#' ? item.link : null;
  if (link) {
    const external = /^(?:[a-z][a-z0-9+.-]*:|\/\/)/i.test(link.href);
    const attrs = {
      class: 'btn btn-ghost btn-sm',
      href: link.href,
      'aria-label': `${link.label || '查看详情'}：${item.name}`,
    };
    if (external) {
      attrs.target = '_blank';
      attrs.rel = 'noopener noreferrer';
    }
    actions.push(h('a', attrs, [link.label || '查看详情']));
  }

  return actions.length ? h('div', { class: 'server-item__actions' }, actions) : null;
}

function buildMedia(item) {
  const src = serverItemMedia(item.image);
  const media = h('div', {
    class: 'server-item__media',
    // 图片懒加载期间这块是空的；role=img + aria-label 让读屏也能拿到画面描述
    role: 'img',
    'aria-label': item.alt || `${item.name}游戏画面`,
  });

  if (!src) {
    media.classList.add('is-broken');
    return media;
  }

  const img = h('img', {
    src,
    // 描述已经挂在 __media 的 aria-label 上，img 再给一遍会被读屏重复播报
    alt: '',
    loading: 'lazy',
    decoding: 'async',
    width: 1200,
    height: 750,      // 16:10，与 CSS 的 aspect-ratio 一致，减少首帧布局跳动
    draggable: 'false',
  });
  img.addEventListener('error', () => markImageBroken(img, media), { once: true });
  media.appendChild(img);
  return media;
}

function buildServerItem(item) {
  const titleId = `server-${item.id}-title`;
  const features = Array.isArray(item.features) ? item.features.filter(Boolean) : [];

  const body = h('div', { class: 'server-item__body' }, [
    item.tag ? h('span', { class: 'server-item__eyebrow', text: item.tag }) : null,
    h('h3', { class: 'server-item__title', id: titleId, text: item.name }),
    h('p', { class: 'server-item__desc', text: item.desc }),
    features.length
      // 纯展示，不是可点选的过滤片，所以用 li 而不是 components.css 的 button.chip：
      // 键盘用户不该 Tab 进一组点不动的假按钮。
      ? h('ul', { class: 'server-item__meta', 'aria-label': `${item.name}特性` },
        features.map((text) => h('li', { text: String(text) })))
      : null,
    buildActions(item),
  ]);

  return h('article', {
    class: 'server-item',
    'data-server-id': item.id,
    // 每段是独立条目，用标题作为它的可访问名，读屏才不会把 4 段念成一大坨
    'aria-labelledby': titleId,
  }, [buildMedia(item), body]);
}

/**
 * 构建整组服务器条目（不挂载）。
 * @param {ReadonlyArray<Object>} [items]
 * @returns {DocumentFragment}
 */
export function buildServerItems(items = SERVERS) {
  const frag = document.createDocumentFragment();
  for (const item of Array.isArray(items) ? items : []) {
    if (!item || !item.id || !item.name) continue;
    frag.appendChild(buildServerItem(item));
  }
  return frag;
}

/**
 * 条目滚入视口时错峰淡入。
 * 只动透明度和很小的位移：这段本身就是图文并排的大块内容，幅度一大就像页面在抖。
 * @param {Element[]} nodes
 * @returns {() => void}
 */
function revealOnScroll(nodes) {
  if (!nodes.length) return () => {};

  const show = (batch) => {
    staggerIn(batch, STAGGER_MS, { duration: 420, offset: 10, maxDelay: 480 })
      .catch((e) => srvLog.warn('服务器条目入场动画失败（内容不受影响）', e));
  };

  if (typeof IntersectionObserver === 'undefined' || prefersReducedMotion()) {
    show(nodes);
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
  }, { threshold: 0.12, rootMargin: '0px 0px -6% 0px' });

  for (const node of nodes) io.observe(node);
  return () => io.disconnect();
}

/**
 * 找展示区块的挂载点（越具体的规则越靠前）。
 * root 自己就是 `.server-showcase` 时直接用它——site/app.js 传进来的 ctx.root
 * 往往就是命中的那个元素，而不是 document。
 * @param {ParentNode} root
 * @returns {Element|null}
 */
function resolveShowcase(root) {
  if (root instanceof Element && root.matches('.server-showcase')) return root;

  const host = root.querySelector?.('[data-role="servers"]') || null;
  if (host) {
    if (host.matches('.server-showcase')) return host;
    const inner = host.querySelector('.server-showcase');
    if (inner) return inner;
  }

  const scoped = root.querySelector('.site-inner > .server-showcase');
  if (scoped) return scoped;

  const all = Array.from(root.querySelectorAll('.server-showcase'));
  if (all.length === 1) return all[0];
  if (all.length > 1) {
    srvLog.warn('页面里有多个 .server-showcase 且没有 [data-role="servers"]，无法确定挂载点，已跳过渲染');
  }
  return null;
}

/**
 * 最近一次挂载的实例。
 * site/app.js 的 refresh() 只拿得到模块本身、拿不到 init() 的返回值，
 * 所以在这里留一个引用给它（首页只有一个服务器区块，单例足够）。
 * @type {{refresh: () => void}|null}
 */
let current = null;

/**
 * 渲染并挂载服务器介绍区块。可重复调用（会先清空自己上次渲染的内容）。
 *
 * 参数形态与 site/app.js 的区块约定对齐：`ctx.root` 可以是文档、区块容器，
 * 也可以直接是 `.server-showcase` 本身。
 *
 * @param {{root?: ParentNode, items?: ReadonlyArray<Object>}} [ctx]
 * @returns {{showcase: Element|null, items: Element[], destroyed: boolean, refresh: () => void, destroy: () => void}}
 */
export function initServers(ctx = {}) {
  const options = ctx && typeof ctx === 'object' ? ctx : {};
  const root = options.root instanceof Element ? options.root : document;
  const items = Array.isArray(options.items) ? options.items : SERVERS;
  const showcase = resolveShowcase(root);

  const api = {
    showcase,
    items: [],
    destroyed: false,
    refresh: () => {},
    destroy: () => {},
  };

  if (!showcase) {
    srvLog.warn('initServers(): 找不到服务器区块挂载点（.server-showcase），未渲染');
    return api;
  }

  let stopReveal = () => {};

  api.refresh = () => {
    if (api.destroyed) return;
    stopReveal();
    stopReveal = () => {};
    // HTML 里可能手写了占位条目，先清空，否则会渲染出两套内容
    clear(showcase);
    showcase.appendChild(buildServerItems(items));

    const nodes = $$('[data-server-id]', showcase);
    api.items = nodes;
    if (!nodes.length) {
      srvLog.warn('initServers(): 服务器数据为空，区块保持为空容器');
      return;
    }
    if (!showcase.hasAttribute('aria-label') && !showcase.hasAttribute('aria-labelledby')) {
      showcase.setAttribute('role', 'list');
      for (const node of nodes) node.setAttribute('role', 'listitem');
    }
    stopReveal = revealOnScroll(nodes);
  };

  api.destroy = () => {
    if (api.destroyed) return;
    api.destroyed = true;
    stopReveal();
    stopReveal = () => {};
    api.items = [];
  };

  api.refresh();
  current = api;
  return api;
}

/**
 * site/app.js 的区块入口约定：模块导出 `init(ctx)` 即可被自动接管。
 * ctx.root 是命中的那个元素（可能是 .server-showcase，也可能是它的容器），两种形态都认。
 * @param {object} [ctx]
 */
export function init(ctx) {
  return initServers(ctx || {});
}

/** site/app.js 的 window.XINGHE.app.refresh() 会调用这个钩子 */
export function refresh() {
  if (current && !current.destroyed) current.refresh();
}

export default { SERVERS, init, initServers, refresh, buildServerItems, serverItemMedia };
