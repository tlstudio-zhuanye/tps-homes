// @module admin/view-announcements
// @depends core/api,core/bus,core/dom,core/format,core/icons,core/log,core/ui,core/utils,admin/view-support
//
// 后台「公告管理」视图：列表 + 新建（标题 / 正文 / 级别 / 置顶 / 生效时间段）+ 删除（二次确认）
// + 官网顶部公告条的真实预览。
//
// 五条实现取舍：
//  1. 预览不是「仿一张图」，而是直接复用官网的 .announcement-bar 标记结构
//     （site.css §2：__icon / __text / __link / __close），所以字色、渐变、暗色模式都和线上一模一样。
//  2. 生效时间段用 datetime-local：浏览器原生控件自带键盘与读屏支持，且格式就是本地时间，
//     不做任何时区猜测 —— 提交时转成毫秒时间戳，与公告消费端（site/announcements.js）的时间戳口径一致。
//  3. 风险分级提示：danger 会长期霸占官网顶部，published 后改不了；所以提交前对比「当前是否
//     已经有生效中的风险更高的公告」，让操作者知道自己的公告会不会被遮住。
//  4. 删除必须过二次确认，且按钮本身带 aria-label（含标题），键盘用户不必靠视觉定位。
//  5. demo 模式下写入/删除只落在本地镜像，并在提示里明说「未发送请求」。

import { api } from '../core/api.js';
import { bus, EVT } from '../core/bus.js';
import { h, clear } from '../core/dom.js';
import { dateTime, relative } from '../core/format.js';
import { icon } from '../core/icons.js';
import { log } from '../core/log.js';
import { confirm, toast } from '../core/ui.js';
import { demoMode, field, loadCollection, newId, removeItem, saveCollection, upsertItem } from './view-support.js';

const annLog = log.child('admin-announcements');

/* ────────────────────────────── 常量 ────────────────────────────── */

const COLLECTION = 'announcements';
const MAX_ITEMS = 200;
const TITLE_MAX = 80;
const BODY_MAX = 300;

/** 级别枚举与官网一致：info / warn / danger（site/announcements.js 的 LEVEL_ALIAS） */
const LEVEL_META = Object.freeze({
  info: { text: '通知', desc: '日常公告，蓝色公告条', badge: 'badge-info', icon: 'info' },
  warn: { text: '重要', desc: '维护提醒等，需要玩家注意', badge: 'badge-warn', icon: 'alert-triangle' },
  danger: { text: '紧急', desc: '故障通告，会长期占据官网顶部', badge: 'badge-danger', icon: 'alert-circle' },
});
/** 危险程度排序：用来提示「你的公告会不会被更高优先级的公告遮住」 */
const LEVEL_RANK = Object.freeze({ info: 0, warn: 1, danger: 2 });

/** 与 site/announcements.js 的 LEVEL_ALIAS 对齐：老数据里可能有 warning / error 这类写法 */
const LEVEL_ALIAS = Object.freeze({
  info: 'info', notice: 'info', normal: 'info', default: 'info',
  warn: 'warn', warning: 'warn', important: 'warn',
  danger: 'danger', error: 'danger', critical: 'danger', urgent: 'danger',
});

/* ────────────────────────────── 模块状态 ────────────────────────────── */

/** @type {Object|null} */
let ctx = null;

/* ────────────────────────────── 小工具 ────────────────────────────── */

function toTs(value) {
  if (value === undefined || value === null || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function levelOf(value) {
  const key = String(value ?? 'info').toLowerCase();
  return LEVEL_ALIAS[key] || 'info';
}

function pad2(n) { return String(n).padStart(2, '0'); }

/** 时间戳 → datetime-local 的 value（本地时间，不带时区） */
function toLocalInput(ts) {
  if (!ts) return '';
  const d = new Date(ts);
  if (Number.isNaN(d.getTime())) return '';
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}T${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** datetime-local 的 value → 时间戳；非法值返回 NaN 让调用方给出错误，而不是悄悄当成「立即生效」 */
function fromLocalInput(value) {
  const raw = String(value || '').trim();
  if (!raw) return 0;
  const parsed = Date.parse(raw);
  return Number.isFinite(parsed) ? parsed : Number.NaN;
}

function gateReady() {
  try { return api.getGateState().ready === true; } catch { return false; }
}

function localWrites() {
  return demoMode();
}

function safeDomId(value) {
  return String(value ?? '').replace(/[^\w-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'x';
}

/* ────────────────────────────── 归一化 ────────────────────────────── */

function normalizeAnnouncement(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title ?? raw.subject ?? '').trim();
  const body = String(raw.body ?? raw.text ?? raw.content ?? raw.message ?? '').trim();
  if (!title && !body) return null;
  const linkUrl = String(raw.linkUrl ?? raw.href ?? raw.link ?? raw.url ?? '').trim();
  return {
    id: String(raw.id ?? raw._id ?? raw.key ?? '').trim() || `local-${index}`,
    title: title || body.slice(0, 24),
    body,
    level: levelOf(raw.level ?? raw.type ?? raw.severity),
    pinned: raw.pinned === true || raw.pin === true || raw.top === true,
    startsAt: toTs(raw.startsAt ?? raw.startAt ?? raw.from),
    endsAt: toTs(raw.endsAt ?? raw.endAt ?? raw.expiresAt ?? raw.to),
    linkUrl: /^https?:\/\//i.test(linkUrl) || linkUrl.startsWith('/') ? linkUrl : '',
    createdAt: toTs(raw.createdAt ?? raw.at ?? raw.ts),
    demo: raw.demo === true,
  };
}

function extractAnnouncements(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  for (const key of ['announcements', 'items', 'list', 'notices', 'data']) {
    const value = payload[key];
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object' && Array.isArray(value.announcements)) return value.announcements;
  }
  return [];
}

/** 生效状态：前后端都按「左闭右开」判断，与 site/announcements.js 的口径保持一致 */
function phaseOf(item, now = Date.now()) {
  if (item.startsAt && now < item.startsAt) return 'scheduled';
  if (item.endsAt && now > item.endsAt) return 'expired';
  return 'active';
}

const PHASE_META = Object.freeze({
  active: { text: '生效中', badge: 'badge-success' },
  scheduled: { text: '未开始', badge: 'badge-info' },
  expired: { text: '已过期', badge: '' },
});

/* ────────────────────────────── 本地镜像 ────────────────────────────── */

function readLocal() {
  return loadCollection(COLLECTION, { max: MAX_ITEMS })
    .map((raw, index) => normalizeAnnouncement(raw, index))
    .filter(Boolean);
}

function seedLocal() {
  const now = Date.now();
  const seed = [
    {
      id: 'ann_demo_welcome',
      title: '官网重构上线',
      body: '状态监测、投影预览与后台管理端已上线，欢迎体验。',
      level: 'info',
      pinned: false,
      startsAt: now - 6 * 3600000,
      endsAt: 0,
      createdAt: now - 6 * 3600000,
      demo: true,
    },
    {
      id: 'ann_demo_maint',
      title: '主服线例行维护',
      body: '今晚 23:00 起对主服线做存档压缩，预计 20 分钟，期间可能短暂断线。',
      level: 'warn',
      pinned: true,
      startsAt: now - 2 * 3600000,
      endsAt: now + 10 * 3600000,
      createdAt: now - 2 * 3600000,
      demo: true,
    },
    {
      id: 'ann_demo_past',
      title: '国庆双倍经验',
      body: '10 月 1 日至 10 月 7 日全服双倍经验已结束，感谢参与。',
      level: 'info',
      pinned: false,
      startsAt: now - 30 * 86400000,
      endsAt: now - 24 * 86400000,
      createdAt: now - 30 * 86400000,
      demo: true,
    },
  ];
  saveCollection(COLLECTION, seed, { max: MAX_ITEMS });
  return seed.map((raw, index) => normalizeAnnouncement(raw, index)).filter(Boolean);
}

/** 消费端最多展示 3 条（site/announcements.js 的 MAX_ITEMS），预览按同一口径截断 */
const PREVIEW_MAX = 3;

/**
 * 官网公告条到底会显示哪几条：只取生效中的，置顶优先，再按级别、创建时间排序。
 * 这是预览区唯一的真相来源，避免「预览和线上不是同一条」这种最难排查的问题。
 * 草稿（id === '__draft__'）也走同一套规则，所以边写边看到的顺序就是上线后的顺序。
 */
function pickForPreview(list, now = Date.now()) {
  return list
    .filter((item) => phaseOf(item, now) === 'active')
    .sort((a, b) => {
      if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
      const rank = (LEVEL_RANK[b.level] ?? 0) - (LEVEL_RANK[a.level] ?? 0);
      if (rank !== 0) return rank;
      return (b.createdAt || 0) - (a.createdAt || 0);
    })
    .slice(0, PREVIEW_MAX);
}

/* ────────────────────────────── 视觉小件 ────────────────────────────── */

function emptyState({ iconName, title, desc }) {
  return h('div', { class: 'empty-state empty-state-sm' }, [
    h('span', { class: 'empty-state-icon' }, [icon(iconName, { size: 20 })]),
    h('p', { class: 'empty-state-title', text: title }),
    desc ? h('p', { class: 'empty-state-desc', text: desc }) : null,
  ]);
}

function announce(text) {
  if (!ctx || !ctx.els.live) return;
  ctx.els.live.textContent = String(text ?? '');
}

/**
 * 官网顶部公告条（标记结构照抄 site.css §2）。
 * 图标只在预览里保留（真实条也会渲染），关闭按钮用 disabled —— 预览里点它没有意义，
 * 但保留按钮能让运营看到「真的存在关闭入口」。
 */
function announcementBar({ level, text, href = '', linkText = '' }) {
  const levelKey = levelOf(level);
  return h('div', {
    class: 'announcement-bar',
    'data-level': levelKey,
    role: 'status',
  }, [
    h('span', { class: 'announcement-bar__icon', 'aria-hidden': 'true' }, [
      icon(LEVEL_META[levelKey].icon, { size: 16 }),
    ]),
    h('p', { class: 'announcement-bar__text', text }),
    href
      ? h('a', {
        class: 'announcement-bar__link',
        href,
        target: href.startsWith('http') ? '_blank' : null,
        rel: href.startsWith('http') ? 'noopener noreferrer' : null,
      }, [linkText || '查看详情', icon('arrow-right', { size: 14 })])
      : null,
    h('button', {
      class: 'announcement-bar__close',
      type: 'button',
      disabled: true,
      tabindex: '-1',
      'aria-label': '关闭公告（预览中不可用）',
    }, [icon('x', { size: 16 })]),
  ]);
}

/* ────────────────────────────── 骨架 ────────────────────────────── */

function buildSkeleton() {
  const { root } = ctx;

  const refreshBtn = h('button', {
    class: 'btn btn-outline btn-sm', type: 'button', 'data-role': 'refresh',
    onclick: () => { loadAll({ force: true }); },
  }, [icon('refresh-cw', { size: 16 }), '刷新']);

  root.appendChild(h('div', { class: 'admin-page-header' }, [
    h('div', { class: 'admin-page-header__main' }, [
      h('p', { class: 'admin-page-header__eyebrow', text: '运营' }),
      h('h1', { class: 'admin-page-header__title', text: '公告管理' }),
      h('p', {
        class: 'admin-page-header__desc',
        text: '公告会出现在官网与状态页顶部的公告条。置顶优先，其次按级别、发布时间排序；最多同时展示 3 条。',
      }),
    ]),
    h('div', { class: 'admin-page-header__actions' }, [refreshBtn]),
  ]));

  const sourceNote = h('div', { 'data-role': 'source-note' });
  const live = h('p', { class: 'sr-only', 'aria-live': 'polite', 'data-role': 'live' });
  root.appendChild(sourceNote);
  root.appendChild(live);

  /* ---- 预览区 ----
   * 预览放在 .chart-card 里，但内层不套 .chart-card__body：
   * 那层自带 20px 内边距，会把公告条衬出灰边，看起来不像「贴顶通栏」。 */
  const previewHost = h('div', {
    'data-role': 'preview-host',
    style: {
      overflow: 'hidden',
      borderBottom: '1px solid var(--border-subtle)',
    },
  });
  const previewNote = h('p', {
    class: 'field-hint',
    'data-role': 'preview-note',
    style: { margin: '0', padding: 'var(--sp-3) var(--sp-4)' },
  });

  const previewCard = h('div', { class: 'chart-card' }, [
    h('div', { class: 'chart-card__head' }, [
      h('div', { class: 'chart-card__heading' }, [
        h('h2', { class: 'chart-card__title', text: '官网顶部公告条预览' }),
        h('p', {
          class: 'chart-card__subtitle',
          text: '与 www.tlstudio.top 首屏公告条同一套样式；表单里的草稿会实时顶在最上面。',
        }),
      ]),
    ]),
    previewHost,
    previewNote,
  ]);

  /* ---- 列表 ---- */
  const listHost = h('div', {
    'data-role': 'list-host',
    style: { display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)' },
  });
  const countEl = h('span', { class: 'data-grid__count', 'data-role': 'count', text: '' });
  const listCard = h('div', { class: 'data-grid', 'data-role': 'list-card' }, [
    h('div', { class: 'data-grid__toolbar' }, [
      h('h2', { class: 'data-grid__title', text: '全部公告' }),
      countEl,
    ]),
    h('div', { style: { padding: 'var(--sp-4)' } }, [listHost]),
  ]);

  const createCard = buildCreateCard();

  const grid = h('div', { class: 'admin-grid admin-grid--aside' }, [
    h('div', { class: 'admin-section' }, [previewCard, listCard]),
    h('aside', { class: 'admin-section', 'aria-label': '新建公告' }, [createCard]),
  ]);
  root.appendChild(grid);

  ctx.els = {
    sourceNote,
    live,
    previewHost,
    previewNote,
    listHost,
    countEl,
    listCard,
    refreshBtn,
  };
}

/* ────────────────────────────── 新建表单 ────────────────────────────── */

function buildCreateCard() {
  const titleInput = h('input', {
    class: 'input', type: 'text', maxlength: TITLE_MAX, autocomplete: 'off',
    placeholder: '例：主服线例行维护',
    oninput: () => renderPreview(),
  });

  const bodyInput = h('textarea', {
    class: 'textarea', rows: '3', maxlength: BODY_MAX,
    placeholder: '例：今晚 23:00 起对主服线做存档压缩，预计 20 分钟。',
    oninput: () => renderPreview(),
  });

  const levelSelect = h('select', {
    class: 'select',
    onchange: () => { renderLevelHint(); renderPreview(); },
  }, Object.entries(LEVEL_META).map(([value, meta]) => h('option', { value, text: `${meta.text}（${meta.desc}）` })));
  levelSelect.value = 'info';

  const pinnedInput = h('input', {
    class: 'switch', type: 'checkbox', role: 'switch', id: 'ann-create-pinned-input',
    onchange: () => { renderPreview(); },
  });

  const startInput = h('input', {
    class: 'input', type: 'datetime-local', oninput: () => renderPreview(),
  });
  const endInput = h('input', {
    class: 'input', type: 'datetime-local', oninput: () => renderPreview(),
  });

  const linkInput = h('input', {
    class: 'input', type: 'url', autocomplete: 'off', placeholder: '可选，https:// 或站内 /status/',
  });

  const titleField = field({
    id: 'ann-create-title', label: '公告标题', required: true, full: true,
    hint: `展示在公告条正文前，建议 20 字以内（≤${TITLE_MAX} 字）`,
    control: titleInput,
  });
  const bodyField = field({
    id: 'ann-create-body', label: '公告正文', required: true, full: true,
    hint: `公告条只显示这一行文字，不要放换行（≤${BODY_MAX} 字）`,
    control: bodyInput,
  });
  const levelField = field({
    id: 'ann-create-level', label: '级别', required: true, control: levelSelect, full: true,
    // 提示文案随后由 renderLevelHint() 按所选级别改写，这里给初始值即可
    hint: LEVEL_META.info.desc,
  });

  // 复用 field() 生成的那一个 .field-hint 节点，避免出现两条提示
  const levelHint = levelField.el.querySelector('.field-hint');

  // 标签文字放进 <label> 的可点区，读屏也能念出「置顶显示」；field() 的 group 模式
  // 只负责外框与提示文案，不再额外套一层 <label for>（<label> 不能指向另一个 <label>）。
  const pinnedField = field({
    id: 'ann-create-pinned', label: '置顶', full: true,
    hint: '置顶公告排在其他公告之前；同一时间建议只置顶一条',
    control: h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center' } }, [
      h('label', { class: 'check', for: 'ann-create-pinned-input' }, [pinnedInput, '置顶显示']),
    ]),
    group: true,
  });

  const startField = field({
    id: 'ann-create-start', label: '生效开始', control: startInput, hint: '留空表示立即生效',
  });
  const endField = field({
    id: 'ann-create-end', label: '生效结束', control: endInput, hint: '留空表示长期有效',
  });

  const linkField = field({
    id: 'ann-create-link', label: '跳转链接', full: true,
    hint: '可选。官网页会渲染成「查看详情」按钮，必须是 http(s) 地址或站内路径',
    control: linkInput,
  });

  const submitBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, [icon('send', { size: 16 }), '发布公告']);
  const resetBtn = h('button', {
    class: 'btn btn-ghost', type: 'button',
    onclick: () => resetForm(),
  }, [icon('rotate-ccw', { size: 16 }), '重置']);

  const form = h('form', {
    class: 'form-grid',
    novalidate: 'novalidate',
    'aria-label': '新建公告',
    onsubmit: (event) => { event.preventDefault(); createAnnouncement(); },
  }, [
    h('div', { class: 'form-grid__legend' }, [
      '新建公告',
      h('span', { class: 'form-grid__legend-desc', text: '发布后在生效时间段内自动上线' }),
    ]),
    titleField.el,
    bodyField.el,
    levelField.el,
    pinnedField.el,
    startField.el,
    endField.el,
    linkField.el,
    h('div', { class: 'form-grid__actions' }, [
      h('span', { class: 'form-grid__actions-hint', text: '写入 /admin/announcements' }),
      resetBtn,
      submitBtn,
    ]),
  ]);

  ctx.fields = {
    title: titleField,
    body: bodyField,
    level: levelField,
    pinned: pinnedField,
    start: startField,
    end: endField,
    link: linkField,
  };
  ctx.els.levelHint = levelHint;
  ctx.els.createSubmit = submitBtn;

  return h('div', { class: 'card' }, [
    h('div', { class: 'card-header' }, [
      h('h2', { style: { margin: '0', fontSize: 'var(--fs-md)' }, text: '发布新公告' }),
    ]),
    h('div', { class: 'card-body' }, [form]),
  ]);
}

/* ────────────────────────────── 渲染 ────────────────────────────── */

function renderLevelHint() {
  if (!ctx) return;
  const level = levelOf(ctx.fields.level.control.value);
  const hint = ctx.els.levelHint;
  if (!hint) return;
  hint.textContent = level === 'danger'
    ? '紧急公告会长期占据官网顶部，务必在问题解决后及时删除。'
    : LEVEL_META[level].desc;
}

/** 草稿条目：只要有内容就参与预览，让运营边写边看到线上效果 */
function draftFromForm() {
  if (!ctx) return null;
  const title = String(ctx.fields.title.control.value || '').trim();
  const body = String(ctx.fields.body.control.value || '').trim();
  if (!title && !body) return null;
  const startsAt = fromLocalInput(ctx.fields.start.control.value);
  const endsAt = fromLocalInput(ctx.fields.end.control.value);
  return {
    id: '__draft__',
    title: title || '（未填写标题）',
    body: body || '（未填写正文）',
    level: levelOf(ctx.fields.level.control.value),
    pinned: ctx.fields.pinned.control.querySelector
      ? Boolean(ctx.fields.pinned.control.querySelector('input[type="checkbox"]')?.checked)
      : false,
    startsAt: Number.isNaN(startsAt) ? 0 : startsAt,
    endsAt: Number.isNaN(endsAt) ? 0 : endsAt,
    createdAt: Date.now(),
    linkUrl: String(ctx.fields.link.control.value || '').trim(),
    draft: true,
  };
}

function renderPreview() {
  if (!ctx) return;
  renderLevelHint();
  const host = ctx.els.previewHost;
  clear(host);

  const draft = draftFromForm();
  const pool = draft ? [draft, ...ctx.list] : ctx.list;
  const shown = pickForPreview(pool);

  // 草稿未到生效时间时不该显示，否则运营会误以为已经上线
  if (draft && phaseOf(draft) !== 'active') {
    ctx.els.previewNote.textContent = '草稿不在生效时间段内，不会出现在官网公告条上。';
  } else if (draft) {
    ctx.els.previewNote.textContent = '第一条是你的草稿（实时预览），保存后会替换成线上数据。';
  } else if (!shown.length) {
    ctx.els.previewNote.textContent = '当前没有任何生效中的公告，官网不会显示公告条。';
  } else {
    ctx.els.previewNote.textContent = `当前官网会显示 ${shown.length} 条公告（最多 3 条，关闭后按浏览器记住 7 天）。`;
  }

  if (!shown.length) {
    host.appendChild(h('div', {
      style: {
        padding: 'var(--sp-4)',
        background: 'var(--bg-subtle)',
        color: 'var(--text-muted)',
        fontSize: 'var(--fs-sm)',
        textAlign: 'center',
      },
      text: '公告条为空',
    }));
    return;
  }

  for (const item of shown) {
    const text = item.title && item.body ? `${item.title}：${item.body}` : (item.title || item.body);
    host.appendChild(announcementBar({
      level: item.level,
      text,
      href: item.linkUrl,
      linkText: '查看详情',
    }));
  }
}

function renderSourceNote() {
  if (!ctx) return;
  const box = ctx.els.sourceNote;
  clear(box);

  if (ctx.source === 'server') return;

  const reason = ctx.error && ctx.error.message ? ctx.error.message : '安全通道尚未就绪';
  box.appendChild(h('div', { class: 'permission-hint' }, [
    h('span', { class: 'permission-hint__icon' }, [icon('alert-triangle', { size: 16 })]),
    h('div', { class: 'permission-hint__text' }, [
      h('strong', { class: 'permission-hint__title', text: '当前显示本地镜像' }),
      `${reason}。闸机就绪后会自动重新拉取。`,
    ]),
    h('button', {
      class: 'btn btn-ghost btn-sm', type: 'button',
      onclick: () => { loadAll({ force: true }); },
    }, [icon('refresh-cw', { size: 14 }), '重试']),
  ]));
}

function renderList() {
  if (!ctx) return;
  const host = ctx.els.listHost;
  clear(host);

  const now = Date.now();
  const list = ctx.list.slice().sort((a, b) => {
    if (a.pinned !== b.pinned) return a.pinned ? -1 : 1;
    const phaseA = phaseOf(a, now) === 'active' ? 0 : 1;
    const phaseB = phaseOf(b, now) === 'active' ? 0 : 1;
    if (phaseA !== phaseB) return phaseA - phaseB;
    return (b.createdAt || b.startsAt || 0) - (a.createdAt || a.startsAt || 0);
  });

  ctx.els.countEl.textContent = list.length
    ? `共 ${list.length} 条，生效中 ${list.filter((item) => phaseOf(item, now) === 'active').length} 条`
    : '';

  if (!list.length) {
    host.appendChild(emptyState({
      iconName: 'newspaper',
      title: '还没有公告',
      desc: '用右侧表单发布第一条，公告会在生效时间段内自动出现在官网顶部。',
    }));
    return;
  }

  for (const item of list) host.appendChild(announcementRow(item, now));
}

function announcementRow(item, now) {
  const meta = LEVEL_META[item.level] || LEVEL_META.info;
  const phase = phaseOf(item, now);
  const phaseMeta = PHASE_META[phase];
  const titleId = `ann-${safeDomId(item.id)}-title`;

  const timeText = (() => {
    if (item.startsAt && item.endsAt) return `${dateTime(item.startsAt)} → ${dateTime(item.endsAt)}`;
    if (item.startsAt) return `${dateTime(item.startsAt)} 起长期有效`;
    if (item.endsAt) return `立即生效，至 ${dateTime(item.endsAt)}`;
    return '长期有效（无时间限制）';
  })();

  const deleteBtn = h('button', {
    class: 'btn btn-outline btn-sm',
    type: 'button',
    'data-focus-key': `${item.id}:delete`,
    'aria-label': `删除公告「${item.title}」`,
    style: { color: 'var(--adm-danger-fg, var(--danger-600))' },
    onclick: () => { deleteAnnouncement(item, deleteBtn); },
  }, [icon('trash-2', { size: 16 }), '删除']);

  return h('article', {
    class: 'card',
    'data-announcement-id': item.id,
    'aria-labelledby': titleId,
    style: { boxShadow: 'none', opacity: phase === 'expired' ? '0.72' : '1' },
  }, [
    h('div', {
      class: 'card-header',
      style: { alignItems: 'flex-start', gap: 'var(--sp-2)' },
    }, [
      h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: 'var(--sp-1)', minWidth: '0', flex: '1 1 240px' },
      }, [
        h('h3', {
          id: titleId,
          tabindex: '-1',
          'data-focus-key': `${item.id}:title`,
          style: {
            margin: '0', fontSize: 'var(--fs-md)', fontWeight: 'var(--fw-semibold)',
            lineHeight: 'var(--lh-snug)', color: 'var(--text-strong)', overflowWrap: 'anywhere',
          },
          text: item.title,
        }),
        h('div', { style: { display: 'flex', flexWrap: 'wrap', gap: 'var(--sp-1)' } }, [
          h('span', { class: `badge ${meta.badge}` }, [icon(meta.icon, { size: 12 }), meta.text]),
          phaseMeta.badge
            ? h('span', { class: `badge ${phaseMeta.badge}`, text: phaseMeta.text })
            : h('span', { class: 'badge', text: phaseMeta.text }),
          item.pinned ? h('span', { class: 'badge badge-brand' }, [icon('bookmark', { size: 12 }), '置顶']) : null,
              ]),
      ]),
      h('div', { style: { display: 'flex', gap: 'var(--sp-1)' } }, [deleteBtn]),
    ]),
    h('div', { class: 'card-body', style: { display: 'flex', flexDirection: 'column', gap: 'var(--sp-2)' } }, [
      item.body ? h('p', {
        style: { margin: '0', fontSize: 'var(--fs-sm)', lineHeight: 'var(--lh-base)', color: 'var(--text)' },
        text: item.body,
      }) : null,
      h('p', {
        style: {
          margin: '0', display: 'flex', flexWrap: 'wrap', gap: 'var(--sp-1) var(--sp-3)',
          fontSize: 'var(--fs-xs)', color: 'var(--text-subtle)',
        },
      }, [
        h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } }, [
          icon('calendar', { size: 13 }), timeText,
        ]),
        item.createdAt
          ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } }, [
            icon('clock', { size: 13 }), `创建于 ${relative(item.createdAt)}`,
          ])
          : null,
        item.linkUrl
          ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } }, [
            icon('link', { size: 13 }), item.linkUrl,
          ])
          : null,
      ]),
    ]),
  ]);
}

/* ────────────────────────────── 数据加载 ────────────────────────────── */

function applyList(list, source, error) {
  if (!ctx) return;
  ctx.list = list;
  ctx.source = source;
  ctx.error = error || null;
  renderSourceNote();
  renderList();
  renderPreview();
}

async function loadAll() {
  if (!ctx) return;
  // 加载中再来的刷新排队补跑：发布/删除后必须看到新列表，不能被旧快照盖回去
  if (ctx.loading) { ctx.reloadQueued = true; return; }
  ctx.loading = true;
  ctx.els.listCard.setAttribute('aria-busy', 'true');
  if (ctx.els.refreshBtn) ctx.els.refreshBtn.disabled = true;

  try {
    if (!demoMode() && gateReady()) {
      try {
        const payload = await api.admin.announcements();
        const list = extractAnnouncements(payload)
          .map((raw, index) => normalizeAnnouncement(raw, index))
          .filter(Boolean);
        saveCollection(COLLECTION, list, { max: MAX_ITEMS });
        applyList(list, 'server', null);
        return;
      } catch (err) {
        annLog.warn('拉取公告列表失败，改用本地镜像', err);
        applyList(readLocal(), 'local', err);
        return;
      }
    }

    let list = readLocal();
    if (!list.length && demoMode()) list = seedLocal();
    applyList(list, 'local', null);
  } finally {
    if (ctx) {
      ctx.loading = false;
      ctx.els.listCard.setAttribute('aria-busy', 'false');
      if (ctx.els.refreshBtn) ctx.els.refreshBtn.disabled = false;
      if (ctx.reloadQueued) {
        ctx.reloadQueued = false;
        loadAll();
      }
    }
  }
}

/* ────────────────────────────── 表单动作 ────────────────────────────── */

function resetForm() {
  if (!ctx) return;
  ctx.fields.title.control.value = '';
  ctx.fields.body.control.value = '';
  ctx.fields.level.control.value = 'info';
  const checkbox = ctx.fields.pinned.control.querySelector('input[type="checkbox"]');
  if (checkbox) checkbox.checked = false;
  ctx.fields.start.control.value = '';
  ctx.fields.end.control.value = '';
  ctx.fields.link.control.value = '';
  for (const key of Object.keys(ctx.fields)) ctx.fields[key].clearError();
  renderLevelHint();
  renderPreview();
}

function collectValues() {
  const startsAt = fromLocalInput(ctx.fields.start.control.value);
  const endsAt = fromLocalInput(ctx.fields.end.control.value);
  const checkbox = ctx.fields.pinned.control.querySelector('input[type="checkbox"]');
  return {
    title: String(ctx.fields.title.control.value || '').trim(),
    body: String(ctx.fields.body.control.value || '').trim(),
    level: levelOf(ctx.fields.level.control.value),
    pinned: Boolean(checkbox && checkbox.checked),
    startsAt,
    endsAt,
    linkUrl: String(ctx.fields.link.control.value || '').trim(),
  };
}

function validate(values) {
  const errors = {};
  if (!values.title) errors.title = '请填写公告标题';
  else if (values.title.length > TITLE_MAX) errors.title = `标题不能超过 ${TITLE_MAX} 字`;

  if (!values.body) errors.body = '请填写公告正文';
  else if (values.body.length > BODY_MAX) errors.body = `正文不能超过 ${BODY_MAX} 字`;
  else if (values.body.includes('\n')) errors.body = '公告条只显示一行，请不要换行（可用「；」分隔句子）';

  if (!Object.prototype.hasOwnProperty.call(LEVEL_META, values.level)) errors.level = '请选择级别';

  if (Number.isNaN(values.startsAt)) errors.start = '开始时间格式不正确';
  if (Number.isNaN(values.endsAt)) errors.end = '结束时间格式不正确';
  if (!Number.isNaN(values.startsAt) && !Number.isNaN(values.endsAt)
    && values.startsAt && values.endsAt && values.endsAt <= values.startsAt) {
    errors.end = '结束时间必须晚于开始时间';
  }

  if (values.linkUrl && !/^https?:\/\//i.test(values.linkUrl) && !values.linkUrl.startsWith('/')) {
    errors.link = '链接必须以 http://、https:// 或 / 开头';
  }

  return errors;
}

function applyErrors(errors) {
  let firstInvalid = null;
  for (const key of ['title', 'body', 'level', 'start', 'end', 'link']) {
    const handle = ctx.fields[key];
    if (!handle) continue;
    const message = errors[key];
    if (message) {
      handle.setError(message);
      if (!firstInvalid) firstInvalid = handle;
    } else {
      handle.clearError();
    }
  }
  return firstInvalid;
}

/** 提交前告诉运营：这条公告上线后会不会被别的公告挤下去 */
function conflictWarning(values) {
  if (values.startsAt && values.startsAt > Date.now()) return '';
  const others = pickForPreview(ctx.list).filter((item) => item.id !== '__draft__');
  const blocker = others.find((item) => (LEVEL_RANK[item.level] ?? 0) > (LEVEL_RANK[values.level] ?? 0)
    || (item.pinned && !values.pinned && (LEVEL_RANK[item.level] ?? 0) >= (LEVEL_RANK[values.level] ?? 0)));
  if (!blocker) return '';
  const meta = LEVEL_META[blocker.level] || LEVEL_META.info;
  return `注意：当前已有一条${meta.text}公告「${blocker.title}」${blocker.pinned ? '（置顶）' : ''}，`
    + '它的优先级更高，你的公告可能不会显示在公告条第一位。';
}

async function createAnnouncement() {
  if (!ctx || ctx.els.createSubmit.disabled) return;
  const values = collectValues();
  const firstInvalid = applyErrors(validate(values));
  if (firstInvalid) {
    firstInvalid.focus();
    toast('请先修正表单中的问题', { type: 'warn' });
    return;
  }

  const warning = conflictWarning(values);
  if (warning) {
    const ok = await confirm({ title: '确认发布？', message: warning, confirmText: '仍然发布', cancelText: '返回修改' });
    if (!ok || !ctx) return;
  }

  const submitBtn = ctx.els.createSubmit;
  submitBtn.disabled = true;
  submitBtn.classList.add('is-loading');
  try {
    if (localWrites()) {
      const created = {
        id: newId('ann_local'),
        ...values,
        createdAt: Date.now(),
        demo: true,
      };
      upsertItem(COLLECTION, created, { max: MAX_ITEMS });
      toast('接口暂不可用，已写入本地缓存（未发送请求）', { type: 'warn' });
    } else {
      await api.admin.createAnnouncement({
        title: values.title,
        body: values.body,
        level: values.level,
        pinned: values.pinned,
        startsAt: Number.isNaN(values.startsAt) ? 0 : values.startsAt,
        endsAt: Number.isNaN(values.endsAt) ? 0 : values.endsAt,
        ...(values.linkUrl ? { linkUrl: values.linkUrl } : {}),
      });
      toast('公告已发布', { type: 'success' });
    }
    resetForm();
    announce('公告已创建');
    await loadAll();
  } catch (err) {
    annLog.error('发布公告失败', err);
    toast(`发布失败：${describeError(err)}`, { type: 'error' });
  } finally {
    if (ctx) {
      submitBtn.disabled = false;
      submitBtn.classList.remove('is-loading');
    }
  }
}

async function deleteAnnouncement(item, button) {
  if (!ctx) return;
  const ok = await confirm({
    title: '删除这条公告？',
    message: `「${item.title}」将从官网公告条移除，删除后不可恢复。`,
    confirmText: '删除',
    cancelText: '取消',
    danger: true,
  });
  if (!ok || !ctx) return;

  button.disabled = true;
  button.classList.add('is-loading');
  try {
    if (localWrites()) {
      removeItem(COLLECTION, item.id, { max: MAX_ITEMS });
      toast('接口暂不可用，已从本地缓存删除', { type: 'warn' });
    } else {
      await api.admin.deleteAnnouncement(item.id);
      toast('公告已删除', { type: 'success' });
    }
    announce('公告已删除');
    await loadAll();
  } catch (err) {
    annLog.error('删除公告失败', err);
    toast(`删除失败：${describeError(err)}`, { type: 'error' });
    if (ctx) {
      button.disabled = false;
      button.classList.remove('is-loading');
    }
  }
}

function describeError(err) {
  if (!err) return '未知错误';
  if (err.code === 'GATE_NOT_READY') return '安全通道尚未就绪，请稍后重试';
  if (err.code === 'RATE_LIMITED') return '操作过于频繁，请稍后再试';
  return err.message || String(err);
}

/* ────────────────────────────── 生命周期 ────────────────────────────── */

/** 兼容 Element 与外壳 context（{ root }）两种入参 */
function resolveHost(input) {
  if (input instanceof Element) return input;
  if (input && input.root instanceof Element) return input.root;
  if (input && input.el instanceof Element) return input.el;
  return null;
}

export function mount(el) {
  const host = resolveHost(el);
  if (!host) throw new TypeError('view-announcements.mount(el): 需要一个容器元素');
  unmount();

  const root = h('div', { class: 'admin-view', 'data-view': 'announcements' });
  host.appendChild(root);

  ctx = {
    root,
    host,
    offs: [],
    els: {},
    fields: {},
    list: [],
    source: 'local',
    loading: false,
    reloadQueued: false,
    error: null,
  };

  buildSkeleton();
  renderLevelHint();
  renderPreview();

  ctx.offs.push(bus.on(EVT.GATE_READY, () => {
    if (ctx && !demoMode() && ctx.source !== 'server') loadAll();
  }));

  loadAll();

  // destroy / leave 同时提供：外壳按哪个键卸载都能真正清掉监听
  return {
    refresh: () => loadAll(),
    destroy: () => unmount(),
    leave: () => unmount(),
  };
}

export function unmount() {
  if (!ctx) return;
  for (const off of ctx.offs) {
    try { off(); } catch { /* 单个解绑失败不影响其余清理 */ }
  }
  ctx.offs = [];
  ctx.root.remove();
  ctx = null;
}

export default { mount, unmount };
