// @module site/team
// @depends core/dom,core/animate,core/utils,core/config,core/log
//
// 首页「管理组」区块。
//
// 头像走 QQ 官方头像接口（真实可用，不是自画图）：
//   https://q1.qlogo.cn/g?b=qq&nk=<QQ号>&s=140
// 该接口在 QQ 号不存在时返回一张默认灰头像而不是 404，所以判断"加载成功"要同时看
// naturalWidth —— 低于 MIN_AVATAR_PX 的一律当失败，统一回退成首字母色块，
// 免得出现一堆一模一样的灰色 QQ 小人。
//
// 与 site.css §9 的标记契约对应：
//   .team-grid > .team-card > __avatar(img 或 __avatar-initial) / __name / __role /
//     __bio / __socials > li > a.team-card__social

import { $$, svg, h, clear } from '../core/dom.js';
import { staggerIn } from '../core/animate.js';
import { prefersReducedMotion } from '../core/utils.js';
import { config } from '../core/config.js';
import { log } from '../core/log.js';

const teamLog = log.child('site/team');

const SVG_NS = 'http://www.w3.org/2000/svg';

/** 社区账号统一从 config 取，避免文案与链接在两处各写一份（ARCHITECTURE §3） */
const LINKS = config.links || {};

/** QQ 头像尺寸档位：140 是接口给出的最大常规尺寸，再大也不会更清晰 */
const AVATAR_SIZE = 140;
const AVATAR_HOST = 'https://q1.qlogo.cn';
/** 小于这个宽度的头像视为"接口返回的默认灰图"，直接走首字母回退 */
const MIN_AVATAR_PX = 32;
/** QQ 号只允许数字，既防越权拼 URL，也避免接口收到脏参数 */
const QQ_RE = /^\d{5,12}$/;
/** 微信/QQ 号之外的自定义协议一律不认，只放行 http(s) 与站内绝对路径 */
const URL_RE = /^(?:https?:\/\/|\/)/i;

/**
 * 管理组成员。
 *
 * 头像优先级：`avatar`（自定义地址，http(s) 或站内绝对路径）→ `qq`（QQ 官方头像接口）→ 首字母回退。
 *
 * 两条数据约定：
 *   - `qq` 只用来取头像，必须是纯数字；留空则直接走首字母回退（推荐给占位成员）。
 *   - `socials[].value` 对 qq 类型可以是 QQ 号或完整 URL；其它类型必须是 http(s) 或站内绝对路径。
 *     值留空的那一条会被静默跳过，不会渲染成 href="" 的幽灵链接。
 */
export const TEAM = Object.freeze([
  Object.freeze({
    id: 'owner',
    name: 'OCE_MTXF',
    role: '服主',
    bio: '星河 NEWWORK 服主，负责服务器运营、硬件维护与线路接入，也管着那一堆插件配置。',
    qq: '',
    // 服主头像直接从 GitHub 取；加载失败时回退成首字母
    avatar: 'https://github.com/OCE-MTXF.png?size=200',
    socials: Object.freeze([
      Object.freeze({ type: 'github', value: LINKS.github || 'https://github.com/OCE-MTXF' }),
      Object.freeze({ type: 'bilibili', value: LINKS.bilibili || 'https://space.bilibili.com/3493274618694180' }),
    ]),
  }),
  Object.freeze({
    id: 'tl-tzr',
    name: 'TL tzr',
    role: 'TLSTUDIO · 合作',
    bio: 'TLSTUDIO 合作成员，参与本服的基础设施与技术支持。',
    qq: '',
    avatar: '/assets/img/team-tzr.webp',
    socials: Object.freeze([]),
  }),
  Object.freeze({
    id: 'tl-ljr',
    name: 'TL ljr',
    role: 'TLSTUDIO · 合作',
    bio: 'TLSTUDIO 合作成员，参与本服的内容与社区建设。',
    qq: '',
    avatar: '/assets/img/team-ljr.webp',
    socials: Object.freeze([]),
  }),
]);

/**
 * 社交平台图标。全部取自 web/assets/vendor/lucide.js（ISC）：
 *   qq      ← MessageCircle
 *   github  ← Github
 *   bilibili← MessageSquareCode（B 站没有官方 Lucide 图标，这里用"方框 + 代码"的通用形状，
 *             并在 aria-label 里写清楚是 B 站，不依赖图形本身传达品牌）
 * 只抽需要的那几个 path 内联成常量，不为两个图标去加载整个 vendor 包。
 */
const SOCIAL_ICONS = Object.freeze({
  qq: {
    label: 'QQ',
    shapes: [['path', { d: 'M7.9 20A9 9 0 1 0 4 16.1L2 22Z' }]],
  },
  github: {
    label: 'GitHub',
    shapes: [
      ['path', { d: 'M15 22v-4a4.8 4.8 0 0 0-1-3.5c3 0 6-2 6-5.5.08-1.25-.27-2.48-1-3.5.28-1.15.28-2.35 0-3.5 0 0-1 0-3 1.5-2.64-.5-5.36-.5-8 0C6 2 5 2 5 2c-.3 1.15-.3 2.35 0 3.5A5.403 5.403 0 0 0 4 9c0 3.5 3 5.5 6 5.5-.39.49-.68 1.05-.85 1.65-.17.6-.22 1.23-.15 1.85v4' }],
      ['path', { d: 'M9 18c-4.51 2-5-2-7-2' }],
    ],
  },
  bilibili: {
    label: '哔哩哔哩',
    shapes: [
      ['path', { d: 'M10 7.5 8 10l2 2.5' }],
      ['path', { d: 'm14 7.5 2 2.5-2 2.5' }],
      ['path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }],
    ],
  },
});

/**
 * 社交图标直接建 SVG 节点，而不是走 core/icons.js 的 icon()。
 * 原因：icons.js 的形状表里没有 QQ / B 站这两个品牌图标，用 icon() 只会画方块占位；
 * 而这里的数据同样来自 Lucide 的 path，符合"只内联现成图标 path"的约束。
 * 节点创建仍然走 core/dom.js 的 svg()，不自己另写一套属性批处理。
 */
function buildSocialIcon(type) {
  const def = SOCIAL_ICONS[type];
  if (!def) return null;

  const root = svg('svg', {
    xmlns: SVG_NS,
    viewBox: '0 0 24 24',
    width: 16,
    height: 16,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 2,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    // 图标是纯装饰，语义由外层 <a> 的 aria-label 给出
    'aria-hidden': 'true',
    focusable: 'false',
  });

  for (const [tag, attrs] of def.shapes) root.appendChild(svg(tag, attrs));
  return root;
}

/**
 * 把 socials 里的值解析成可点击的地址。
 * 返回 null 表示这条社交项没有可用地址（占位成员常常只有空串），
 * 此时整条不渲染，避免出现 href="" 的幽灵链接。
 */
function resolveSocial(type, value) {
  const raw = String(value || '').trim();
  if (!raw) return null;

  if (type === 'qq') {
    if (URL_RE.test(raw)) return raw;
    if (!QQ_RE.test(raw)) {
      teamLog.warn(`QQ 号格式不合法，已跳过该社交项：${raw}`);
      return null;
    }
    // 官方"发起临时会话"入口：桌面端点开会拉起 QQ，移动端会引导到 QQ 内打开
    return `https://wpa.qq.com/msgrd?v=3&uin=${encodeURIComponent(raw)}&site=qq&menu=yes`;
  }

  if (!URL_RE.test(raw)) {
    teamLog.warn(`社交链接不是合法地址，已跳过：${type} → ${raw}`);
    return null;
  }
  return raw;
}

/** QQ 头像地址；qq 为空或格式不对时返回空串（走首字母回退） */
function qqAvatarUrl(qq, size = AVATAR_SIZE) {
  const id = String(qq || '').trim();
  if (!QQ_RE.test(id)) return '';
  const px = Number(size);
  const safeSize = Number.isFinite(px) ? Math.min(640, Math.max(40, Math.round(px))) : AVATAR_SIZE;
  return `${AVATAR_HOST}/g?b=qq&nk=${encodeURIComponent(id)}&s=${safeSize}`;
}

/** 首字母：拉丁字母取首字，中文取首字，其余（emoji 等）取第一个码点 */
function initialOf(name) {
  const chars = Array.from(String(name || '').trim());
  if (!chars.length) return '?';
  const first = chars[0];
  return /[a-z]/i.test(first) ? first.toUpperCase() : first;
}

/**
 * 头像加载失败 / 返回默认灰图时，把 img 换成首字母块。
 * 两个节点的尺寸都由 CSS 拉满（100%×100%），替换不会引起布局跳动。
 */
function swapToInitial(avatarBox, name) {
  if (avatarBox.querySelector('.team-card__avatar-initial')) return;
  const img = avatarBox.querySelector('img');
  if (img) img.remove();
  avatarBox.appendChild(h('span', {
    class: 'team-card__avatar-initial',
    'aria-hidden': 'true',
    text: initialOf(name),
  }));
  avatarBox.setAttribute('data-avatar', 'initial');
}

/**
 * 建头像盒子。
 *
 * 盒子同一时刻只放一个子元素：`.team-card__avatar` 是 88×88 的 grid，
 * 同时塞 <img> 和首字母块会被拆成两行、各占一半高度，头像会被挤成两半。
 * 所以加载失败时才把 img 换成首字母块，而不是一开始就叠着放。
 */
function buildAvatar(member) {
  const box = h('div', {
    class: 'team-card__avatar',
    'data-avatar': 'initial',
    // 头像本身是装饰（卡片标题已经念出名字），不进无障碍树，免得读屏重复
    'aria-hidden': 'true',
  });

  // 自定义头像优先（站内资源或 GitHub 等外部地址），其次 QQ 头像接口，最后首字母
  const src = String(member.avatar || '').trim() || qqAvatarUrl(member.qq);
  if (!src) {
    box.appendChild(h('span', { class: 'team-card__avatar-initial', text: initialOf(member.name) }));
    return box;
  }

  const img = h('img', {
    src,
    alt: '',
    width: AVATAR_SIZE,
    height: AVATAR_SIZE,
    loading: 'lazy',
    decoding: 'async',
    // 头像接口不校验 Referer，但没必要把它带给第三方
    referrerpolicy: 'no-referrer',
  });

  let settled = false;

  const fail = () => {
    if (settled) return;
    settled = true;
    img.removeEventListener('load', success);
    swapToInitial(box, member.name);
  };

  const success = () => {
    if (settled) return;
    // QQ 对不存在的号码返回的是小尺寸默认灰图，尺寸不够就当失败
    if (img.naturalWidth && img.naturalWidth < MIN_AVATAR_PX) {
      fail();
      return;
    }
    settled = true;
    img.removeEventListener('error', fail);
    box.setAttribute('data-avatar', 'image');
  };

  img.addEventListener('load', success);
  img.addEventListener('error', fail, { once: true });
  box.appendChild(img);

  // 缓存命中时 load 可能在监听器挂上之前就结束了，补一次判断
  if (img.complete && img.naturalWidth > 0) success();

  return box;
}

function buildSocials(member) {
  const links = [];
  for (const item of Array.isArray(member.socials) ? member.socials : []) {
    const type = String(item?.type || '').toLowerCase();
    const href = resolveSocial(type, item?.value);
    if (!href) continue;

    const def = SOCIAL_ICONS[type];
    const label = def ? def.label : type.toUpperCase();
    // 变量名不能叫 svg：会遮蔽从 core/dom.js 导入的 svg() 工厂
    const iconEl = buildSocialIcon(type);
    if (!iconEl) continue;

    links.push(h('li', {}, [
      h('a', {
        class: 'team-card__social',
        href,
        target: '_blank',
        rel: 'noopener noreferrer',
        // 卡片里会同时出现多个平台图标，可访问名必须带上人名
        'aria-label': `${member.name} 的 ${label}`,
        // components.css §15 的纯 CSS 气泡；图标本身没有文字，靠它补一个可见标签
        'data-tooltip': label,
      }, [iconEl]),
    ]));
  }
  return links.length ? h('ul', { class: 'team-card__socials' }, links) : null;
}

function buildCard(member) {
  const nameId = `team-${member.id}-name`;

  // 不给 <li> 设 aria-labelledby：列表项一旦有了可访问名，读屏会先念一遍名字、
  // 再念一遍同名标题，等于每张卡都把名字读两遍。名字交给 h3 就够了。
  return h('li', { class: 'team-card', 'data-member-id': member.id }, [
    buildAvatar(member),
    h('h3', { class: 'team-card__name', id: nameId, text: member.name }),
    member.role ? h('p', { class: 'team-card__role', text: member.role }) : null,
    member.bio ? h('p', { class: 'team-card__bio', text: member.bio }) : null,
    buildSocials(member),
  ]);
}

/**
 * 构建整组成员卡（不挂载）。
 * @param {ReadonlyArray<Object>} [members]
 * @returns {DocumentFragment}
 */
export function buildTeamCards(members = TEAM) {
  const frag = document.createDocumentFragment();
  for (const member of Array.isArray(members) ? members : []) {
    if (!member || !member.id || !member.name) continue;
    frag.appendChild(buildCard(member));
  }
  return frag;
}

/**
 * 滚动进入时逐张入场。
 * @param {Element[]} nodes
 * @returns {() => void}
 */
function revealOnScroll(nodes) {
  if (!nodes.length) return () => {};

  const show = (batch) => {
    staggerIn(batch, 80, { duration: 360, offset: 12, maxDelay: 400 })
      .catch((e) => teamLog.warn('成员卡入场动画失败（内容不受影响）', e));
  };

  if (typeof IntersectionObserver === 'undefined' || prefersReducedMotion()) {
    show(nodes);
    return () => {};
  }

  // 团队成员通常是列表最后一块内容，用户滚动到这里才渲染动画，首屏不会白等
  const io = new IntersectionObserver((entries) => {
    const batch = [];
    for (const entry of entries) {
      if (!entry.isIntersecting) continue;
      batch.push(entry.target);
      io.unobserve(entry.target);
    }
    if (batch.length) show(batch);
  }, { threshold: 0.1, rootMargin: '0px 0px -8% 0px' });

  for (const node of nodes) io.observe(node);
  return () => io.disconnect();
}

/**
 * 找团队网格的挂载点（越具体的规则越靠前）。
 * root 自己就是 `.team-grid` 时直接用它——site/app.js 传进来的 ctx.root
 * 往往就是命中的那个元素，而不是 document。
 * @param {ParentNode} root
 * @returns {Element|null}
 */
function resolveGrid(root) {
  if (root instanceof Element && root.matches('.team-grid')) return root;

  const host = root.querySelector?.('[data-role="team"]') || null;
  if (host) {
    if (host.matches('.team-grid')) return host;
    const inner = host.querySelector('.team-grid');
    if (inner) return inner;
  }

  const scoped = root.querySelector('.site-inner > .team-grid');
  if (scoped) return scoped;

  const all = Array.from(root.querySelectorAll('.team-grid'));
  if (all.length === 1) return all[0];
  if (all.length > 1) {
    teamLog.warn('页面里有多个 .team-grid 且没有 [data-role="team"]，无法确定挂载点，已跳过渲染');
  }
  return null;
}

/**
 * 最近一次挂载的实例。
 * site/app.js 的 refresh() 只拿得到模块本身、拿不到 init() 的返回值，
 * 所以在这里留一个引用给它（首页只有一个团队区块，单例足够）。
 * @type {{refresh: () => void}|null}
 */
let current = null;

/**
 * 渲染并挂载管理组区块。可重复调用（会先清空自己上次渲染的内容）。
 *
 * 参数形态与 site/app.js 的区块约定对齐：`ctx.root` 可以是文档、区块容器，
 * 也可以直接是 `.team-grid` 本身。
 *
 * @param {{root?: ParentNode, members?: ReadonlyArray<Object>}} [ctx]
 * @returns {{grid: Element|null, cards: Element[], destroyed: boolean, refresh: () => void, destroy: () => void}}
 */
export function initTeam(ctx = {}) {
  const options = ctx && typeof ctx === 'object' ? ctx : {};
  const root = options.root instanceof Element ? options.root : document;
  const members = Array.isArray(options.members) ? options.members : TEAM;
  const grid = resolveGrid(root);

  const api = {
    grid,
    cards: [],
    destroyed: false,
    refresh: () => {},
    destroy: () => {},
  };

  if (!grid) {
    teamLog.warn('initTeam(): 找不到团队区块挂载点（.team-grid），未渲染');
    return api;
  }

  let stopReveal = () => {};

  api.refresh = () => {
    if (api.destroyed) return;
    stopReveal();
    stopReveal = () => {};
    clear(grid);
    grid.appendChild(buildTeamCards(members));

    const cards = $$('[data-member-id]', grid);
    api.cards = cards;
    if (!cards.length) {
      teamLog.warn('initTeam(): 团队成员数据为空，区块保持为空容器');
      return;
    }
    if (grid.tagName !== 'UL' && grid.tagName !== 'OL') {
      // 卡片是 <li>，挂在不支持 li 的容器里时补上 list 语义，否则读屏不会播报条目数
      grid.setAttribute('role', 'list');
      for (const card of cards) card.setAttribute('role', 'listitem');
    }
    if (!grid.hasAttribute('aria-label') && !grid.hasAttribute('aria-labelledby')) {
      grid.setAttribute('aria-label', '管理组成员');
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
  // 先用内置成员出首屏，再异步问一次后台有没有自定义人物介绍（有就整块替换）
  loadRemoteTeamOnce();
  return api;
}

/**
 * site/app.js 的区块入口约定：模块导出 `init(ctx)` 即可被自动接管。
 * ctx.root 是命中的那个元素（可能是 .team-grid，也可能是它的容器），两种形态都认。
 * @param {object} [ctx]
 */
export function init(ctx) {
  return initTeam(ctx || {});
}

/** site/app.js 的 window.XINGHE.app.refresh() 会调用这个钩子 */
export function refresh() {
  if (current && !current.destroyed) current.refresh();
}

/* ============================================================================
 * 后台自定义人物介绍
 * ========================================================================== */

/** 只在首次 init 时拉一次 /meta，避免每个页面都重复请求 */
let remoteLoaded = false;

/**
 * 把后台「设置 → 站点信息 → 人物介绍」配置的成员归一化成 TEAM 同款结构。
 * 后台格式是每行「名字 | 职位 | 简介 | QQ号」，后端已解析成对象数组，
 * 这里再收紧一次字段（长度、QQ 纯数字），越界的一律丢弃。
 * @param {Array<Object>} members
 * @returns {Array<Object>}
 */
function normalizeRemoteMembers(members) {
  const out = [];
  for (const raw of Array.isArray(members) ? members : []) {
    if (!raw || typeof raw !== 'object') continue;
    const name = String(raw.name || '').trim().slice(0, 24);
    if (!name) continue;
    const qq = /^\d{5,12}$/.test(String(raw.qq || '')) ? String(raw.qq) : '';
    out.push({
      id: `remote-${out.length}-${name}`,
      name,
      role: String(raw.role || '').trim().slice(0, 24),
      bio: String(raw.bio || '').trim().slice(0, 200),
      qq,
      // 远程成员只保证 QQ 头像；社区链接沿用站点配置（与内置成员一致的做法）
      socials: qq ? [{ type: 'qq', value: qq }] : [],
    });
    if (out.length >= 12) break;
  }
  return out;
}

/**
 * 用后台配置的成员替换首页管理组。
 * 后台没填（空数组）时保持内置成员不动。
 * @param {Array<Object>} members /meta 的 site.team
 * @returns {boolean} 是否真的替换了
 */
export function applyRemoteTeam(members) {
  const normalized = normalizeRemoteMembers(members);
  if (normalized.length === 0) return false;
  if (typeof document === 'undefined') return false;
  try {
    initTeam({ members: normalized });
    teamLog.debug(`已应用后台人物介绍：${normalized.length} 位成员`);
    return true;
  } catch (err) {
    teamLog.warn('应用后台人物介绍失败（沿用内置成员）', err);
    return false;
  }
}

/**
 * 首屏渲染后异步补一次后台配置。
 * 动态 import core/api.js：既避免 team → api → config → … 的静态依赖链，
 * 也保证 /meta 失败时首页照常显示内置成员。
 */
function loadRemoteTeamOnce() {
  if (remoteLoaded) return;
  remoteLoaded = true;
  import('../core/api.js')
    .then((mod) => mod.api.meta())
    .then((meta) => {
      const members = meta && meta.site && meta.site.team;
      if (Array.isArray(members) && members.length) applyRemoteTeam(members);
    })
    .catch((err) => {
      teamLog.debug('读取后台人物介绍失败（沿用内置成员）', err && err.code);
    });
}

export default { TEAM, init, initTeam, refresh, buildTeamCards, applyRemoteTeam };
