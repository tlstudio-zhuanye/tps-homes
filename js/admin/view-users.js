// @module admin/view-users
// @depends core/bus.js,core/dom.js,core/format.js,core/icons.js,core/log.js,core/storage.js,core/utils.js
// 后台「用户中心账号」视图：账号列表（来源 QQ / 微信 / 站内）、OAuth 未配置说明卡、空态。
//
// 三条设计决定（为什么）：
//  1. 不 import core/api.js（B5 尚未落地）也不直接 fetch：数据源通过 mount(el, ctx) 注入，
//     缺省走 localGet/localSet + demo 种子。这样视图今天就能跑，等 api.js 就绪后由后台
//     外壳把 adminApi 传进来即可，不需要改这个文件。
//  2. 换页 / 筛选 / 点击行之后焦点会随 DOM 一起消失。表格放进一个 tabindex="-1" 的滚动容器里，
//     重绘后把焦点还给容器或对应的行按钮，键盘用户不会被扔回页面顶部。
//  3. 头像地址只接受 http(s) / data:image，并且一律加 referrerpolicy=no-referrer；
//     境外 CDN 头像是常见情况，带 Referer 过去很多会被 403 或者直接空图。

import { bus, EVT } from '../core/bus.js';
import { $, clear, h, on } from '../core/dom.js';
import { dateTime, number, relative } from '../core/format.js';
import { icon as iconEl, hasIcon } from '../core/icons.js';
import { log } from '../core/log.js';
import { get as localGet, set as localSet } from '../core/storage.js';
import { downloadBlob } from '../core/utils.js';

const viewLog = log.child('admin/users');

/** 最近一次 mount 的清理函数（见文件末尾的 unmount()） */
let lastUnmount = null;

/** 本地模拟数据与表格偏好的命名空间（core/storage 会再加 xinghe: 前缀） */
const STORE_USERS = 'admin:users:sim';
const STORE_PREF = 'admin:users:pref';
const STORE_OAUTH = 'admin:users:oauth';

/** 行高 56px 左右的估算值：超出 24 行就开虚拟滚动窗口，避免几百行时白屏卡顿 */
const VIRTUAL_THRESHOLD = 24;
const WINDOW_ROWS = 40;

const PAGE_SIZES = [20, 50, 100];

/**
 * QQ / 微信 OAuth 的未配置标记。
 * 服务端一旦实现 `GET /user/oauth/providers` 并返回 configured:true，这里就会被覆盖；
 * 在那之前它是唯一的真值来源，所以既用于顶部说明卡，也用于行内「未配置」小标。
 */
const OAUTH_PROVIDERS = Object.freeze([
  {
    id: 'qq',
    name: 'QQ',
    configured: false,
    requiredKeys: ['AppID', 'AppSecret'],
    note: 'QQ 互联开放平台 · 网站应用',
    docs: 'https://connect.qq.com/',
  },
  {
    id: 'wechat',
    name: '微信',
    configured: false,
    requiredKeys: ['AppID', 'AppSecret'],
    note: '微信开放平台 · 网站应用授权登录',
    docs: 'https://open.weixin.qq.com/',
  },
]);

const SOURCE_META = Object.freeze({
  qq: { label: 'QQ', cls: 'badge-brand', icon: 'qq' },
  wechat: { label: '微信', cls: 'badge-success', icon: 'wechat' },
  site: { label: '站内', cls: 'badge', icon: 'site' },
});

const STATUS_META = Object.freeze({
  active: { label: '正常', cls: 'badge-success', dot: 'ok' },
  pending: { label: '待验证', cls: 'badge-warn', dot: 'warn' },
  disabled: { label: '已停用', cls: 'badge-danger', dot: 'danger' },
  unbound: { label: '未绑定', cls: 'badge', dot: 'unknown' },
});

/* ============================================================================
 * 图标
 * --------------------------------------------------------------------------
 * 形状来自 core/icons.js（数据源 assets/vendor/lucide.js，ISC），不在本文件重复抄一份。
 * 这里只做「语义名 → 图标键」的映射：调用点写 users / chat / alert 这类业务名，
 * 以后换图标只改这张表，不必在几十处调用点上逐个替换。
 * ========================================================================== */

const ICON_ALIAS = Object.freeze({
  users: 'users',
  alert: 'alert-triangle',
  check: 'check-circle',
  key: 'key-round',
  link: 'link',
  refresh: 'refresh-cw',
  chevronLeft: 'chevron-left',
  chevronRight: 'chevron-right',
  download: 'download',
  chat: 'message-circle',
  globe: 'globe',
  sliders: 'sliders-horizontal',
});

/** 语义名 → <svg>；未知图标退回 help-circle，宁可显示占位也不让布局塌掉 */
function icon(name, { size = 16, cls = '' } = {}) {
  const key = ICON_ALIAS[name] || name;
  return iconEl(hasIcon(key) ? key : 'circle-help', { size, class: cls });
}

/* ============================================================================
 * 数据与校验
 * ========================================================================== */

/**
 * 只允许 https / data:image。
 * 这里刻意不接受 http：页面是 https 的，http 头像会被浏览器判成混合内容直接不渲染。
 */
function safeAvatar(url) {
  const s = String(url || '').trim();
  if (!s) return '';
  if (/^https:\/\//i.test(s)) return s;
  if (/^data:image\/(png|jpe?g|webp|gif|svg\+xml);/i.test(s)) return s;
  return '';
}

function normalizeSource(src) {
  const s = String(src || '').toLowerCase();
  if (s === 'qq' || s === 'wechat') return s;
  return 'site';
}

function normalizeUser(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const id = String(raw.id || raw.uid || `u_${index}`);
  const status = STATUS_META[raw.status] ? raw.status : (raw.source === 'site' ? 'active' : 'pending');
  return {
    id,
    nickname: String(raw.nickname || raw.name || '未命名账号').slice(0, 64),
    avatar: safeAvatar(raw.avatar || raw.avatarUrl),
    uid: raw.uid ? String(raw.uid) : '',
    source: normalizeSource(raw.source || raw.provider),
    boundAt: Number(raw.boundAt || raw.createdAt || 0) || 0,
    lastLoginAt: Number(raw.lastLoginAt || raw.lastSeenAt || 0) || 0,
    lastLoginIp: String(raw.lastLoginIp || ''),
    status,
  };
}

/* ---- 本地模拟（后端未接入时的确定性数据） ---------------------------------- */

function seedUsers(count = 24) {
  // 多源 PRNG：时间戳做种，保证「重新生成」能得到另一批看起来真实的离线快照
  let seed = Date.now() >>> 0;
  const rnd = () => {
    seed = (seed + 0x6d2b79f5) >>> 0;
    let t = seed;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const nick = ['初域', '零刻', 'Mossy', 'Crafty_Wolf', '竹影', 'Nova', '红石狂人', 'Aurora', '方块君', 'Karst',
    '凌晨三点', 'SilentRain', 'MineFox', '橘猫', 'Enderman', '雪原', 'Obsidian', '早八人', 'Lantern', 'Echo'];
  const now = Date.now();
  const day = 86400000;
  const sources = ['qq', 'qq', 'wechat', 'site', 'site', 'wechat'];

  return Array.from({ length: count }, (_, i) => {
    const source = pick(sources);
    const boundAt = now - Math.floor(rnd() * 200) * day - Math.floor(rnd() * day);
    const lastLoginAt = now - Math.floor(rnd() * 100000 * 60) * 60;
    const status = rnd() < 0.08 ? 'disabled' : (source === 'site' ? 'active' : 'pending');
    return {
      id: `demo_${(i + 1).toString().padStart(3, '0')}`,
      nickname: `${pick(nick)}${rnd() < 0.35 ? String(Math.floor(rnd() * 90) + 10) : ''}`,
      avatar: '',
      uid: source === 'site' ? `mc_${Math.floor(rnd() * 9e8 + 1e8)}` : String(Math.floor(rnd() * 9e9 + 1e9)),
      source,
      boundAt,
      lastLoginAt,
      lastLoginIp: `${Math.floor(rnd() * 200) + 20}.${Math.floor(rnd() * 255)}.${Math.floor(rnd() * 255)}.${Math.floor(rnd() * 254) + 1}`,
      status,
    };
  });
}

/* ============================================================================
 * 视图
 * ========================================================================== */

export function mount(el, ctx = {}) {
  if (!el || typeof el.appendChild !== 'function') {
    throw new TypeError('[admin/view-users] mount(el) 需要一个元素容器');
  }
  const api = ctx.adminApi || null;

  const st = {
    users: [],
    providers: OAUTH_PROVIDERS.map((p) => ({ ...p })),
    loading: false,
    error: null,
    source: 'all',
    status: 'all',
    keyword: '',
    page: 1,
    pageSize: readPageSize(),
    sim: false, // true = 当前展示的是本地模拟数据
      destroyed: false,
    virtual: false,
    windowStart: 0,
  };

  /* ---- 骨架：页头 + 说明卡 + 数据表（一次性建好，之后只换内容） ---- */

  const liveRegion = h('p', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });

  const header = h('header', { class: 'admin-page-header' }, [
    h('div', { class: 'admin-page-header__main' }, [
      h('p', { class: 'admin-page-header__eyebrow', text: '用户中心' }),
      h('h1', { class: 'admin-page-header__title', id: 'admin-users-title', text: '账号管理' }),
      h('p', {
        class: 'admin-page-header__desc',
        text: '站内账号与 QQ / 微信第三方登录的绑定关系。OAuth 尚未配置，第三方来源目前只做展示与预留。',
      }),
    ]),
    h('div', { class: 'admin-page-header__actions' }, [
      h('a', {
        class: 'btn btn-outline btn-sm',
        href: '#/settings',
        'aria-describedby': 'admin-users-oauth-note',
      }, [icon('sliders', { size: 14 }), '去配置第三方登录']),
      h('button', {
        type: 'button',
        class: 'btn btn-outline btn-sm',
        'data-action': 'export',
        'aria-describedby': 'admin-users-foot-note',
      }, [icon('download', { size: 14 }), '导出 CSV']),
      h('button', {
        type: 'button',
        class: 'btn btn-primary btn-sm',
        'data-action': 'reload',
      }, [icon('refresh', { size: 14 }), '刷新']),
    ]),
  ]);

  /**
   * 顶部说明卡：OAuth 未配置是本视图的核心背景信息，不能让用户盯着「来源=QQ」的列表发懵。
   * 两个 provider 的状态由 renderProviderChips() 渲染，
   * 在收到 admin:settings:changed 或跨标签页的 storage 事件时刷新。
   */
  const oauthTitle = h('h2', {
    id: 'admin-users-oauth-title',
    class: 'user-center-card__placeholder-title',
    style: { fontSize: 'var(--fs-md)', margin: '0 0 var(--sp-1)' },
    text: 'QQ / 微信 OAuth 尚未配置',
  });

  const providerList = h('ul', {
    class: 'cluster',
    style: { listStyle: 'none', margin: '0', padding: '0', gap: 'var(--sp-2)' },
  });

  const hintCard = h('section', {
    class: 'card',
    'aria-labelledby': 'admin-users-oauth-title',
    dataset: { role: 'oauth-hint' },
  }, [
    h('div', { class: 'card-body' }, [
      h('div', { class: 'cluster', style: { alignItems: 'flex-start', gap: 'var(--sp-3)' } }, [
        h('span', { class: 'user-center-card__placeholder-icon', 'aria-hidden': 'true' }, [icon('alert', { size: 20 })]),
        h('div', { style: { flex: '1 1 260px', minWidth: '0' } }, [
          oauthTitle,
          h('p', {
            id: 'admin-users-oauth-note',
            class: 'user-center-card__placeholder-desc',
            style: { maxWidth: '68ch', textAlign: 'start', margin: '0 0 var(--sp-3)' },
            text: '需要先在「系统设置 → 第三方登录」里填入 AppID 与 AppSecret 并启用。配置完成前，第三方账号只能导入或手工登记，不能走授权登录与绑定。',
          }),
          providerList,
        ]),
        h('a', {
          class: 'btn btn-primary btn-sm',
          href: '#/settings',
          style: { alignSelf: 'center' },
        }, [icon('key', { size: 14 }), '前往配置']),
      ]),
    ]),
  ]);

  function renderProviderChips() {
    clear(providerList);
    for (const p of st.providers) {
      providerList.appendChild(h('li', {
        class: `permission-hint ${p.configured ? 'permission-hint--info' : 'permission-hint--block'}`.trim(),
        dataset: { provider: p.id },
        style: { alignItems: 'center' },
      }, [
        h('span', { class: 'permission-hint__icon' }, [icon(p.id === 'qq' ? 'chat' : 'link', { size: 14 })]),
        h('span', { class: 'permission-hint__text' }, [
          h('strong', { text: `${p.name} OAuth` }),
          p.configured ? ' · 已配置' : ' · 未配置',
        ]),
      ]));
    }
    const anyConfigured = st.providers.some((p) => p.configured);
    oauthTitle.textContent = anyConfigured
      ? '第三方登录部分已配置'
      : 'QQ / 微信 OAuth 尚未配置';
  }

  /* ---- 数据表 ---- */

  const COLS = [
    { key: 'user', label: '昵称 / 头像' },
    { key: 'source', label: '来源' },
    { key: 'boundAt', label: '绑定时间' },
    { key: 'lastLoginAt', label: '最后登录' },
    { key: 'status', label: '状态' },
  ];

  const sourceOptions = [
    ['all', '全部来源'],
    ['qq', 'QQ'],
    ['wechat', '微信'],
    ['site', '站内'],
  ];
  const statusOptions = [
    ['all', '全部状态'],
    ['active', '正常'],
    ['pending', '待验证'],
    ['disabled', '已停用'],
  ];

  const toolbar = h('div', { class: 'data-grid__toolbar' }, [
    h('h2', { class: 'data-grid__title', id: 'admin-users-table-title', text: '账号列表' }),
    h('span', { class: 'data-grid__count', dataset: { role: 'count' }, text: '—' }),
    h('div', { class: 'data-grid__filters' }, [
      h('label', { class: 'sr-only', for: 'admin-users-source', text: '按来源筛选' }),
      h('select', {
        class: 'select',
        id: 'admin-users-source',
        dataset: { filter: 'source' },
      }, sourceOptions.map(([v, label]) => h('option', { value: v, text: label }))),
      h('label', { class: 'sr-only', for: 'admin-users-status', text: '按状态筛选' }),
      h('select', {
        class: 'select',
        id: 'admin-users-status',
        dataset: { filter: 'status' },
      }, statusOptions.map(([v, label]) => h('option', { value: v, text: label }))),
      h('label', { class: 'sr-only', for: 'admin-users-keyword', text: '按昵称或 UID 搜索' }),
      h('input', {
        class: 'input',
        id: 'admin-users-keyword',
        type: 'search',
        placeholder: '昵称 / UID / IP',
        autocomplete: 'off',
        dataset: { filter: 'keyword' },
      }),
      h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'reset-filters', hidden: true, text: '清除筛选' }),
    ]),
  ]);

  const tbody = h('tbody');
  const thead = h('thead', {}, [
    h('tr', {}, COLS.map((c) => h('th', {
      scope: 'col',
      id: `admin-users-col-${c.key}`,
      text: c.label,
    }))),
  ]);
  const table = h('table', { class: 'data-grid__table', 'aria-labelledby': 'admin-users-table-title' }, [thead, tbody]);
  const scroll = h('div', {
    class: 'data-grid__scroll',
    tabindex: '-1',
    dataset: { role: 'scroll' },
    style: { maxHeight: 'min(62vh, 720px)' },
  }, [table]);

  const meta = h('p', { class: 'data-grid__meta', dataset: { role: 'meta' }, text: '' });
  const pager = h('div', { class: 'data-grid__pager' }, [
    h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'prev', 'aria-label': '上一页' }, [icon('chevronLeft', { size: 14 })]),
    h('span', { class: 'data-grid__count', dataset: { role: 'pageinfo' }, 'aria-live': 'off', text: '第 1 / 1 页' }),
    h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'next', 'aria-label': '下一页' }, [icon('chevronRight', { size: 14 })]),
    h('label', { class: 'data-grid__pagesize' }, [
      h('span', { text: '每页' }),
      h('select', { class: 'select', dataset: { role: 'pagesize' }, 'aria-label': '每页显示条数' },
        PAGE_SIZES.map((n) => h('option', { value: String(n), text: `${n} 行` }))),
    ]),
  ]);

  const grid = h('section', {
    class: 'data-grid data-grid--sticky-first',
    'aria-labelledby': 'admin-users-table-title',
    dataset: { role: 'grid' },
  }, [
    toolbar,
    scroll,
    h('div', { class: 'data-grid__footer' }, [meta, pager]),
  ]);

  const note = h('p', {
    class: 'form-grid__hint',
    id: 'admin-users-foot-note',
    dataset: { role: 'data-note' },
    style: { paddingInline: 'var(--sp-1)' },
    text: '',
  });

  const root = h('div', { class: 'stack', lang: 'zh-CN' }, [header, hintCard, grid, note, liveRegion]);
  el.appendChild(root);

  /* ---- 派生数据 ---- */

  function filtered() {
    const kw = st.keyword.trim().toLowerCase();
    return st.users.filter((u) => {
      if (st.source !== 'all' && u.source !== st.source) return false;
      if (st.status !== 'all' && u.status !== st.status) return false;
      if (!kw) return true;
      return u.nickname.toLowerCase().includes(kw)
        || u.uid.toLowerCase().includes(kw)
        || u.id.toLowerCase().includes(kw)
        || u.lastLoginIp.includes(kw);
    });
  }

  function pageCount(total) {
    return Math.max(1, Math.ceil(total / st.pageSize));
  }

  /* ---- 渲染 ---- */

  function announce(msg) {
    // 同一句话连续出现时读屏不会重复播报，加一个零宽字符强制它认为是新消息
    liveRegion.textContent = msg ? `${msg}\u200b` : '';
  }

  function avatarNode(user) {
    const src = user.avatar;
    if (src) {
      const img = h('img', {
        src,
        alt: '',
        width: '32',
        height: '32',
        loading: 'lazy',
        decoding: 'async',
        referrerpolicy: 'no-referrer',
        class: 'avatar avatar-sm',
        onerror: (e) => { e.currentTarget.replaceWith(fallbackAvatar(user)); },
      });
      return img;
    }
    return fallbackAvatar(user);
  }

  function fallbackAvatar(user) {
    // avatar 组件用首字母兜底：中英文都能取到第一个字符，不依赖任何外部图片
    const first = (user.nickname.trim()[0] || '?').toUpperCase();
    return h('span', {
      class: 'avatar avatar-sm',
      'aria-hidden': 'true',
      title: user.nickname,
      text: first,
    });
  }

  function sourceBadge(user) {
    const meta2 = SOURCE_META[user.source] || SOURCE_META.site;
    const provider = st.providers.find((p) => p.id === user.source);
    const badge = h('span', { class: `badge ${meta2.cls}` }, [
      icon(user.source === 'site' ? 'globe' : 'chat', { size: 12 }),
      h('span', { text: meta2.label }),
    ]);
    if (provider && !provider.configured && user.source !== 'site') {
      return h('span', { class: 'cluster', style: { gap: 'var(--sp-1)', flexWrap: 'nowrap' } }, [
        badge,
        h('span', {
          class: 'badge badge-warn',
          title: `${meta2.label} OAuth 未配置，此账号为预留数据`,
          text: '未配置',
        }),
      ]);
    }
    return badge;
  }

  function statusBadge(user) {
    const meta2 = STATUS_META[user.status] || STATUS_META.active;
    // .badge-dot 在 components.css 里是「点本身的类」（6×6 的 span），不是徽章的修饰类，
    // 所以点要作为子元素放进去，否则徽章会被压成 6px。
    return h('span', { class: `badge ${meta2.cls}` }, [
      h('span', { class: 'badge-dot', 'aria-hidden': 'true' }),
      h('span', { text: meta2.label }),
    ]);
  }

  function renderRow(user) {
    const statusName = (STATUS_META[user.status] || STATUS_META.active).label;
    return h('tr', {
      class: 'data-grid__row',
      dataset: { uid: user.id },
    }, [
      h('th', { scope: 'row' }, [
        h('div', { class: 'data-grid__cell-user' }, [
          avatarNode(user),
          h('div', { style: { minWidth: '0' } }, [
            h('span', { class: 'data-grid__cell-title', text: user.nickname }),
            h('span', { class: 'data-grid__cell-sub', text: user.uid ? `UID ${user.uid}` : `ID ${user.id}` }),
          ]),
        ]),
      ]),
      h('td', { class: 'data-grid__cell--nowrap' }, [sourceBadge(user)]),
      h('td', {
        class: 'data-grid__cell--nowrap',
        title: user.boundAt ? dateTime(user.boundAt) : '未知',
      }, [
        h('span', { text: user.boundAt ? relative(user.boundAt) : '—' }),
        h('span', { class: 'data-grid__cell-sub', text: user.boundAt ? dateTime(user.boundAt).slice(0, 10) : '' }),
      ]),
      h('td', {
        class: 'data-grid__cell--nowrap',
        title: user.lastLoginIp
          ? `${user.lastLoginAt ? dateTime(user.lastLoginAt) : '无记录'} · ${user.lastLoginIp}`
          : (user.lastLoginAt ? dateTime(user.lastLoginAt) : '无记录'),
      }, [
        h('span', { text: user.lastLoginAt ? relative(user.lastLoginAt) : '从未登录' }),
        h('span', { class: 'data-grid__cell-sub', text: user.lastLoginIp || '' }),
      ]),
      h('td', { class: 'data-grid__cell--nowrap' }, [statusBadge(user)]),
    ]);
  }

  function renderEmpty(message, { withActions = true } = {}) {
    const cell = h('td', { colspan: String(COLS.length) }, [
      h('div', { class: 'empty-state' }, [
        h('span', { class: 'empty-state-icon', 'aria-hidden': 'true' }, [icon(st.error ? 'alert' : 'users', { size: 26 })]),
        h('p', { class: 'empty-state-title', text: st.error ? '账号数据加载失败' : '暂无账号' }),
        h('p', { class: 'empty-state-desc', text: message }),
        withActions ? h('div', { class: 'empty-state-actions' }, [
          st.error
            ? h('button', { type: 'button', class: 'btn btn-primary btn-sm', 'data-action': 'reload', text: '重新加载' })
            : h('a', { class: 'btn btn-outline btn-sm', href: '#/settings', text: '配置第三方登录' }),
          h('button', {
            type: 'button',
            class: 'btn btn-ghost btn-sm',
            'data-action': st.sim ? 'clear-sim' : 'reload',
            text: st.sim ? '清空本地模拟数据' : '刷新',
          }),
        ]) : null,
      ]),
    ]);
    return h('tr', { class: 'data-grid__row data-grid__row--empty' }, [cell]);
  }

  function syncFilterControls() {
    const sS = $('#admin-users-source', toolbar);
    const sT = $('#admin-users-status', toolbar);
    const kw = $('#admin-users-keyword', toolbar);
    if (sS) sS.value = st.source;
    if (sT) sT.value = st.status;
    if (kw && kw.value !== st.keyword) kw.value = st.keyword;
    $('[data-action="reset-filters"]', toolbar).hidden = !(st.source !== 'all' || st.status !== 'all' || st.keyword);
  }

  function syncFrame() {
    const rows = filtered();
    const total = rows.length;
    const pages = pageCount(total);
    if (st.page > pages) st.page = pages;
    const start = (st.page - 1) * st.pageSize;
    const slice = rows.slice(start, start + st.pageSize);

    // 虚拟窗口：只渲染可见段，其余用上下两个占位行撑开滚动高度
    st.virtual = slice.length > VIRTUAL_THRESHOLD;
    const view = st.virtual
      ? slice.slice(st.windowStart, st.windowStart + WINDOW_ROWS)
      : slice;

    clear(tbody);
    if (!slice.length) {
      tbody.appendChild(renderEmpty(
        st.error
          ? `${st.error}。检查 adminApi 注入或网络后重试。`
          : (st.keyword || st.source !== 'all' || st.status !== 'all'
            ? '没有符合当前筛选条件的账号，试试清除筛选。'
            : '还没有账号。用户中心上线后，用户绑定 QQ / 微信或注册站内账号会出现在这里。'),
      ));
    } else {
      if (st.virtual && st.windowStart > 0) {
        tbody.appendChild(h('tr', { 'aria-hidden': 'true' }, [
          h('td', { colspan: String(COLS.length), style: { padding: '0', height: `${st.windowStart * 56}px`, border: '0' } }),
        ]));
      }
      for (const u of view) tbody.appendChild(renderRow(u));
      if (st.virtual) {
        const rest = slice.length - st.windowStart - view.length;
        tbody.appendChild(h('tr', { 'aria-hidden': 'true' }, [
          h('td', { colspan: String(COLS.length), style: { padding: '0', height: `${Math.max(0, rest) * 56}px`, border: '0' } }),
        ]));
      }
    }

    // 计数与分页
    const filteredOut = st.users.length - total;
    $('[data-role="count"]', toolbar).textContent = st.loading
      ? '加载中…'
      : st.users.length
        ? `共 ${number(total)} 个账号${filteredOut > 0 ? `（已筛掉 ${number(filteredOut)}）` : ''}`
        : '暂无数据';

    const from = total ? start + 1 : 0;
    const to = Math.min(start + st.pageSize, total);
    meta.textContent = total
      ? `显示第 ${number(from)}–${number(to)} 条，共 ${number(total)} 条${st.sim ? ' · 本地模拟数据' : ''}`
      : (st.loading ? '正在读取账号列表…' : '');

    $('[data-role="pageinfo"]', pager).textContent = `第 ${st.page} / ${pages} 页`;
    $('[data-action="prev"]', pager).disabled = st.page <= 1 || st.loading;
    $('[data-action="next"]', pager).disabled = st.page >= pages || st.loading;
    $('[data-role="pagesize"]', pager).value = String(st.pageSize);

    grid.setAttribute('aria-busy', st.loading ? 'true' : 'false');
    syncFilterControls();
  }

  function syncNote() {
    const cfg = st.providers.filter((p) => p.configured).map((p) => p.name);
    note.textContent = cfg.length
      ? `已配置的登录方式：${cfg.join('、')}。未配置的方式不会出现在用户中心的绑定入口。`
      : '所有第三方登录方式均未配置。列表中的 QQ / 微信账号为预留或历史导入数据，无法登录。';
  }

  function render() {
    if (st.destroyed) return;
    syncFrame();
    syncNote();
  }

  /* ---- 数据加载 ---- */

  function readLocal() {
    const box = localGet(STORE_USERS, null);
    if (!box || !Array.isArray(box.users)) return null;
    return box.users.map(normalizeUser).filter(Boolean);
  }

  function writeLocal(users) {
    localSet(STORE_USERS, { users, savedAt: Date.now() });
  }

  function persistProviders() {
    localSet(STORE_OAUTH, st.providers.map((p) => ({ id: p.id, configured: !!p.configured })));
  }

  function restoreProviders() {
    const saved = localGet(STORE_OAUTH, null);
    if (!Array.isArray(saved)) return;
    for (const p of st.providers) {
      const hit = saved.find((x) => x && x.id === p.id);
      if (hit && typeof hit.configured === 'boolean') p.configured = hit.configured;
    }
  }

  async function load({ silent = false } = {}) {
    if (st.loading) return;
    st.loading = true;
    st.error = null;
    if (!silent) render();

    try {
      // 1) 后端：优先用注入的 adminApi，其次看 window.XINGHE.adminApi
      const remote = await fetchRemote();
      if (st.destroyed) return;

      if (remote.kind === 'ok') {
        st.users = remote.users;
        st.sim = false;
        st.page = 1;
        viewLog.info(`账号列表已加载 ${st.users.length} 条`);
        announce(`已加载 ${st.users.length} 个账号`);
      } else if (remote.kind === 'error') {
        st.error = remote.message;
        st.users = [];
        st.sim = false;
        announce('账号列表加载失败');
      } else {
        // 2) 接口层未接上：用本地模拟数据，保证筛选/分页/导出的口径能真的跑一遍
        let local = readLocal();
        if (!local) {
          local = seedUsers().map(normalizeUser).filter(Boolean);
          writeLocal(local);
        }
        st.users = local;
        st.sim = true;
        st.page = 1;
        announce(local.length
          ? `接口未接入，已展示 ${local.length} 条本地模拟账号`
          : '接口未接入，本地模拟数据已清空');
      }
    } catch (e) {
      if (st.destroyed) return;
      st.error = e && e.message ? e.message : String(e);
      st.users = [];
      st.sim = false;
      viewLog.warn('账号列表加载失败', e);
      announce('账号列表加载失败');
    } finally {
      if (!st.destroyed) {
        st.loading = false;
        render();
      }
    }
  }

  /** 取可用的账号接口客户端：外壳注入的 adminApi 优先，其次全局 XINGHE.adminApi */
  function pickClient() {
    if (api && (typeof api.users === 'function' || typeof api.getUsers === 'function')) return api;
    const g = typeof window !== 'undefined' ? window.XINGHE : null;
    const c = g && g.adminApi;
    if (c && (typeof c.users === 'function' || typeof c.getUsers === 'function')) return c;
    return null;
  }

  /**
   * 返回 {kind:'ok'|'error'|'unavailable'}。
   * admin-api.js 的 toResult() 把失败收敛成 {ok:false, message}，不再抛异常 ——
   * 所以「接口层在不在」和「这次请求成没成」必须分开判断，否则会把 500 显示成「未接入」。
   */
  async function fetchRemote() {
    const client = pickClient();
    if (!client) return { kind: 'unavailable' };

    const res = typeof client.users === 'function'
      ? await client.users({ limit: 500 })
      : await client.getUsers();

    if (res && res.ok === false) {
      return { kind: 'error', message: String(res.message || res.code || '账号接口返回失败') };
    }
    const data = res && typeof res === 'object' && 'ok' in res && 'data' in res ? res.data : res;
    if (!data || typeof data !== 'object') {
      return { kind: 'error', message: '账号接口返回了无法识别的数据' };
    }
    const items = Array.isArray(data)
      ? data
      : (data.items || data.users || data.list || data.rows || []);
    return { kind: 'ok', users: (Array.isArray(items) ? items : []).map(normalizeUser).filter(Boolean) };
  }

  /* ---- 交互 ---- */

  function goPage(next) {
    const pages = pageCount(filtered().length);
    const clamped = Math.min(pages, Math.max(1, next));
    if (clamped === st.page) return;
    st.page = clamped;
    st.windowStart = 0;
    render();
    // 焦点交给滚动容器：读屏会重读表格结构，视觉用户也不会被扔回页面顶部
    scroll.focus({ preventScroll: true });
    scroll.scrollTop = 0;
    announce(`第 ${st.page} 页`);
  }

  function exportCsv() {
    const rows = filtered();
    if (!rows.length) {
      announce('没有可导出的数据');
      bus.emit(EVT.TOAST, { type: 'warn', message: '没有可导出的账号数据' });
      return;
    }
    const head = ['昵称', 'UID', '来源', '绑定时间', '最后登录', '最后登录 IP', '状态'];
    const lines = [head.join(',')].concat(rows.map((u) => [
      u.nickname,
      u.uid || u.id,
      (SOURCE_META[u.source] || SOURCE_META.site).label,
      u.boundAt ? dateTime(u.boundAt) : '',
      u.lastLoginAt ? dateTime(u.lastLoginAt) : '',
      u.lastLoginIp,
      (STATUS_META[u.status] || STATUS_META.active).label,
    ].map(csvCell).join(',')));
    // BOM：Excel 打开 UTF-8 CSV 不加 BOM 会按 GBK 解，中文全乱
    const blob = new Blob([`\ufeff${lines.join('\r\n')}\r\n`], { type: 'text/csv;charset=utf-8' });
    downloadBlob(blob, `xinghe-users-${new Date().toISOString().slice(0, 10)}.csv`);
    announce(`已导出 ${rows.length} 条账号`);
    bus.emit(EVT.TOAST, { type: 'success', message: `已导出 ${rows.length} 条账号` });
  }

  const off = [];

  off.push(on(root, 'click', '[data-action]', (e, btn) => {
    const action = btn.dataset.action;
    if (action === 'reload') { load(); return; }
    if (action === 'export') { exportCsv(); return; }
    if (action === 'prev') { goPage(st.page - 1); return; }
    if (action === 'next') { goPage(st.page + 1); return; }
    if (action === 'reset-filters') {
      st.source = 'all';
      st.status = 'all';
      st.keyword = '';
      st.page = 1;
      st.windowStart = 0;
      render();
      announce('已清除筛选');
      return;
    }
    if (action === 'clear-sim') {
      localSet(STORE_USERS, { users: [], savedAt: Date.now() });
      st.users = [];
      st.sim = true;
      st.page = 1;
      render();
      announce('本地模拟账号已清空');
      return;
    }
    if (action === 'toggle-status') {
      // 行内按钮当前是 disabled，正常点不到；保留兜底是为了将来放开时不会静默失败
      bus.emit(EVT.TOAST, { type: 'info', message: '接口待接入：账号状态修改尚未实现' });
    }
  }));

  off.push(on(toolbar, 'change', 'select[data-filter]', (e, sel) => {
    if (sel.dataset.filter === 'source') st.source = sel.value;
    if (sel.dataset.filter === 'status') st.status = sel.value;
    st.page = 1;
    st.windowStart = 0;
    render();
  }));

  let kwTimer = null;
  off.push(on(toolbar, 'input', 'input[data-filter="keyword"]', (e, input) => {
    const value = input.value;
    clearTimeout(kwTimer);
    // 边打边筛：120ms 足够合并一次按键，又不会让人觉得卡
    kwTimer = setTimeout(() => {
      st.keyword = value.trim();
      st.page = 1;
      st.windowStart = 0;
      render();
    }, 120);
  }));

  off.push(on(toolbar, 'keydown', 'input[data-filter="keyword"]', (e) => {
    if (e.key === 'Escape' && e.currentTarget.value) {
      e.currentTarget.value = '';
      st.keyword = '';
      st.page = 1;
      render();
    }
  }));

  off.push(on(pager, 'change', '[data-role="pagesize"]', (e, sel) => {
    const n = Number(sel.value);
    if (!PAGE_SIZES.includes(n)) return;
    st.pageSize = n;
    st.page = 1;
    savePageSize(n);
    render();
  }));

  // 虚拟滚动：只在开了窗口时监听，避免常态下的滚动回调开销
  let rafPending = false;
  const onScroll = () => {
    if (!st.virtual || rafPending) return;
    rafPending = true;
    requestAnimationFrame(() => {
      rafPending = false;
      const rows = filtered();
      const sliceLen = Math.min(st.pageSize, Math.max(0, rows.length - (st.page - 1) * st.pageSize));
      const maxStart = Math.max(0, sliceLen - WINDOW_ROWS);
      const nextStart = Math.min(maxStart, Math.max(0, Math.floor(scroll.scrollTop / 56) - 8));
      if (nextStart !== st.windowStart) {
        st.windowStart = nextStart;
        syncFrame();
      }
    });
  };
  scroll.addEventListener('scroll', onScroll, { passive: true });
  off.push(() => scroll.removeEventListener('scroll', onScroll));

  off.push(() => clearTimeout(kwTimer));

  // 设置页保存过 OAuth 配置后，说明卡与行内「未配置」小标要跟着变
  off.push(bus.on('admin:settings:changed', () => {
    restoreProviders();
    renderProviderChips();
    render();
  }));

  // 多标签页：另一页改了 provider 配置，这里同步（storage 事件只能挂在 window 上，不能用事件委托）
  const onStorage = (e) => {
    if (!e || !e.key || !String(e.key).endsWith(STORE_OAUTH)) return;
    restoreProviders();
    renderProviderChips();
    render();
  };
  window.addEventListener('storage', onStorage);
  off.push(() => window.removeEventListener('storage', onStorage));

  /* ---- 启动 ---- */

  restoreProviders();
  renderProviderChips();
  render(); // 先出骨架与空态，避免空白一帧
  load();

  const teardown = () => {
    if (st.destroyed) return;
    st.destroyed = true;
    for (const fn of off) {
      try { fn(); } catch (err) { viewLog.debug('unmount 清理失败', err); }
    }
    off.length = 0;
    if (root.parentNode) root.parentNode.removeChild(root);
    viewLog.debug('view-users 已卸载');
  };

  lastUnmount = teardown;
  return teardown;
}

/**
 * 模块级 unmount：后台外壳在拿不到 mount() 返回值时会回退到调用它
 * （admin-app.js 的 resolveUnmountFn 只认模块导出，不认返回值）。
 * 与 mount() 返回的清理函数是同一个，重复调用无副作用。
 */
export function unmount() {
  const fn = lastUnmount;
  lastUnmount = null;
  if (fn) fn();
}

/* ---- 小工具 ---------------------------------------------------------------- */

function csvCell(value) {
  const s = value == null ? '' : String(value);
  // 含逗号 / 引号 / 换行的字段必须加引号；以 = + - @ 开头的内容前面补单引号，
  // 否则 Excel 会把昵称当公式执行（CSV 注入）
  const guarded = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
  return /[",\r\n]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
}

function readPageSize() {
  const n = Number(localGet(STORE_PREF, 0));
  return PAGE_SIZES.includes(n) ? n : PAGE_SIZES[0];
}

function savePageSize(n) {
  localSet(STORE_PREF, n);
}

export default { mount, unmount };
