// @module status/incidents
// @depends core/api,core/bus,core/dom,core/format,core/icons,core/log,core/store
//
// 状态页「事件」区块：活动事件卡（#active-incidents）+ 过去 7 天按天分组的事件摘要（#past-incidents）。
//
// 标记契约（只填内容，不重画皮肤，不写任何颜色字面量）：
//   - assets/css/status.css §9：.incident-card / __head / __title / __meta / __components /
//     __body / __foot、.incident-badge、.incident-card__timeline、.incident-update[data-state]；
//   - assets/css/overlays.css §5：.timeline / .timeline-item（通用时间线，供独立展示用）；
//   - assets/css/status.css §1：状态与影响等级都通过 data-status / data-impact 属性染色。
//
// 三条实现取舍（为什么这样写）：
//  1. 数据三路并存：页面推送（renderIncidents / EVT.STATUS_UPDATED）、store 快照、模块自取
//     （GET /status/incidents）。自取延后 GRACE_MS 才发，给页面自己的首屏请求留出时间，
//     api.js 的 300ms 去重窗口才有机会把两次同 URL 请求合并成一次。
//  2. 展开状态放在模块内（expanded 集合）而不是只留在 DOM 上：轮询每 60s 会整块重建卡片，
//     状态若只存在于 DOM，用户刚展开的更新列表会被下一次刷新折叠回去。
//  3. 重建前记录焦点所在的控件（data-focus-key），重建后把焦点还回去，否则键盘用户
//     每次轮询都会被踢到 <body>，Tab 序从头开始。

import { api } from '../core/api.js';
import { bus, EVT } from '../core/bus.js';
import { h, clear, setText } from '../core/dom.js';
import { dateTime, duration, isoDay, relative, timeHm } from '../core/format.js';
import { icon } from '../core/icons.js';
import { log } from '../core/log.js';
import { store } from '../core/store.js';

const incLog = log.child('incidents');

/* ────────────────────────────── 常量 ────────────────────────────── */

const DAY_MS = 86400000;
/** 状态页只展示最近 7 天的已解决事件（docs/STATUS-MODEL.md §7） */
const WINDOW_DAYS = 7;
/** /status/incidents 的 limit 上限是 200；50 条足够覆盖 7 天，也不至于让首屏太重 */
const FETCH_LIMIT = 50;
/** 页面自己的首屏请求通常 300ms 内就发出去了，等一会儿再自取可避免同一份数据请求两遍 */
const GRACE_MS = 1500;
/** 影响等级色条的高度（视觉细节，颜色来自 --impact，见下方 buildIncidentCard） */
const IMPACT_BAR_HEIGHT = '3px';

/** 容器选择器：按优先级尝试，HTML 侧只要命中任意一个即可接管 */
const ACTIVE_SELECTORS = Object.freeze([
  '#active-incidents',
  '[data-role="active-incidents"]',
  '#incidents-active',
]);
const PAST_SELECTORS = Object.freeze([
  '#past-incidents',
  '[data-role="past-incidents"]',
  '#incidents-past',
]);

/** 事件生命周期文案（docs/STATUS-MODEL.md §7） */
const INCIDENT_STATUS_TEXT = Object.freeze({
  investigating: '调查中',
  identified: '已定位',
  monitoring: '观察中',
  resolved: '已恢复',
  scheduled: '已计划',
  in_progress: '进行中',
  verifying: '验证中',
  completed: '已完成',
});

/** 每种状态配一个 Lucide 图标（图标名取自 core/icons.js 的 ICON_NAMES） */
const INCIDENT_STATUS_ICON = Object.freeze({
  investigating: 'search',
  identified: 'alert-circle',
  monitoring: 'eye',
  resolved: 'check-circle',
  scheduled: 'calendar',
  in_progress: 'wrench',
  verifying: 'loader-circle',
  completed: 'check-circle',
});

/** 影响等级文案（docs/STATUS-MODEL.md §1 的影响枚举） */
const IMPACT_TEXT = Object.freeze({
  none: '无影响',
  minor: '轻微影响',
  major: '重大影响',
  critical: '严重中断',
  maintenance: '计划维护',
});

/**
 * 组件 slug → 中文名兜底。
 * 只收录 components.json 里明确存在的组件（mc-cn2 / mc-edge / mc-jd / api-gateway）。其余 slug 一律等 /status/summary 的 groups
 * 给出真实名称，宁可先显示原始 id，也不猜一个可能错的名字。
 */
const COMPONENT_LABELS = Object.freeze({
  'mc-cn2': '美国 CN2 GIA',
  'mc-edge': '移动线路',
  'mc-jd': '京东云 BGP',
  'api-gateway': 'API 网关',
});

/* ────────────────────────────── 模块状态 ────────────────────────────── */

/** @type {HTMLElement|null} */
let activeEl = null;
/** @type {HTMLElement|null} */
let pastEl = null;
/** @type {HTMLElement|null} 唯一的读屏播报区 */
let liveEl = null;
/** @type {Object|null} */
let controller = null;
let loaded = false;
let loading = false;
/** @type {Promise<any>|null} 单飞：多个入口同时触发 load 时只发一次请求 */
let loadPromise = null;
let loadTimer = 0;
/** 已展开的事件 id；跨轮询保留 */
const expanded = new Set();
/** @type {Array<() => void>} */
const unsubs = [];
/** 一轮渲染内已占用的 DOM id，避免脏数据造成重复 id */
const usedDomIds = new Set();
/** 上一次渲染出来的「过去 7 天」条数：summary 只推送活动事件时，播报里仍要用到它 */
let lastPastCount = 0;
/** 最近一次成功拿到的事件数据（refresh 时先看它够不够新，避免为一份没变的数据再打一次接口） */
let lastPayload = null;
let lastLoadedAt = 0;
/**
 * 自动刷新间隔下限。
 * 页面轮询是 30s 一次，但「过去 7 天的事件」变化极慢；跟着轮询打接口纯属浪费，
 * 还会撞上后端 300 次/分钟/IP 的限流（docs/API.md §7）。用户主动点重试不受此限。
 */
const MIN_REFRESH_MS = 5 * 60000;

/* ────────────────────────────── 通用小工具 ────────────────────────────── */

/** 时间戳归一：非数字、负数、NaN 一律当「没有」 */
function toTs(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

/** <time datetime> 只在有时间时挂，避免出现 datetime="" 这种无效值 */
function timeAttrs(ts) {
  return ts > 0 ? { datetime: new Date(ts).toISOString() } : {};
}

function statusLabel(status) {
  if (!status) return '状态未知';
  return INCIDENT_STATUS_TEXT[status] || String(status);
}

function impactLabel(impact) {
  if (!impact) return '影响未知';
  return IMPACT_TEXT[impact] || String(impact);
}

/** 未解决 = 既没写 resolved/completed，也没有 resolvedAt */
function isResolved(incident) {
  if (!incident) return false;
  if (incident.resolvedAt > 0) return true;
  return incident.status === 'resolved' || incident.status === 'completed';
}

/**
 * 事件「结束时刻」：优先 resolvedAt；缺失时退到最后一条 update 的时间，再退到开始时间。
 * 后端偶发漏写 resolvedAt 时，按天分组仍然能落进正确的桶里，不会全挤到「今天」。
 */
function resolveEndAt(incident) {
  if (!incident) return 0;
  if (incident.resolvedAt > 0) return incident.resolvedAt;
  const latest = incident.updates && incident.updates[0];
  if (latest && latest.at > 0) return latest.at;
  return incident.startedAt;
}

/* ────────────────────────────── 组件名解析 ────────────────────────────── */

/** @type {Map<string, string>|null} */
let groupIndex = null;
/** @type {any} 上一次建索引用的 groups 引用，引用没变就不重建 */
let groupIndexSource = null;

/**
 * 从 store.status.groups 建 id → 名称索引。
 * 状态页每 30s 换一份 summary 对象，引用变了才重建；否则每次渲染都白遍历一遍。
 */
function ensureGroupIndex() {
  const status = store.get('status');
  const groups = status && Array.isArray(status.groups) ? status.groups : null;
  if (!groups) {
    groupIndex = null;
    groupIndexSource = null;
    return;
  }
  if (groups === groupIndexSource) return;
  const map = new Map();
  for (const group of groups) {
    if (!group || !Array.isArray(group.components)) continue;
    for (const comp of group.components) {
      if (!comp || typeof comp.id !== 'string') continue;
      const name = typeof comp.name === 'string' && comp.name.trim() ? comp.name.trim() : '';
      if (name) map.set(comp.id, name);
    }
  }
  groupIndex = map;
  groupIndexSource = groups;
}

function componentName(id) {
  const key = String(id || '').trim();
  if (!key) return '';
  ensureGroupIndex();
  if (groupIndex && groupIndex.has(key)) return groupIndex.get(key);
  return COMPONENT_LABELS[key] || key;
}

/**
 * affectedComponents 兼容三种写法：字符串 id、{id,name} 对象、以及两者混排。
 * 名称优先用后端给的 name（最权威），其次 summary 里的名称，最后才是兜底表 / 原始 id。
 */
function normalizeComponents(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  const seen = new Set();
  for (const item of raw) {
    let id = '';
    let name = '';
    if (typeof item === 'string') id = item.trim();
    else if (item && typeof item === 'object') {
      id = typeof item.id === 'string' ? item.id.trim() : '';
      name = typeof item.name === 'string' ? item.name.trim() : '';
    }
    if (!id && !name) continue;
    const key = id || name;
    if (seen.has(key)) continue;
    seen.add(key);
    out.push({ id, name: name || componentName(id) });
  }
  return out;
}

/* ────────────────────────────── 数据归一 ────────────────────────────── */

/** update 列表：丢掉既没时间又没正文的脏条目，按时间倒序（最新在前） */
function normalizeUpdates(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const at = toTs(item.at);
    const body = typeof item.body === 'string' ? item.body.trim() : '';
    if (!at && !body) continue;
    out.push({
      at,
      status: typeof item.status === 'string' ? item.status : '',
      body,
      author: typeof item.author === 'string' ? item.author.trim() : '',
    });
  }
  out.sort((a, b) => b.at - a.at);
  return out;
}

/**
 * 单条事件归一。字段名严格按 docs/API.md §2.3，不自创。
 * 缺 id 时用 startedAt + 下标拼一个稳定的替代 id，保证同一份数据重复渲染时
 * 「展开状态」不会因为 id 每次都变而丢失。
 * @returns {Object|null}
 */
function normalizeIncident(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const updates = normalizeUpdates(raw.updates);
  const startedAt = toTs(raw.startedAt) || (updates.length ? updates[updates.length - 1].at : 0);
  const id = typeof raw.id === 'string' && raw.id.trim()
    ? raw.id.trim()
    : `anon_${startedAt || 0}_${index}`;
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : '未命名事件';

  return {
    id,
    title,
    status: typeof raw.status === 'string' && raw.status.trim() ? raw.status.trim() : '',
    impact: typeof raw.impact === 'string' && raw.impact.trim() ? raw.impact.trim() : '',
    startedAt,
    resolvedAt: toTs(raw.resolvedAt),
    updates,
    components: normalizeComponents(raw.affectedComponents),
  };
}

/** @returns {Object[]} */
function normalizeList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const incident = normalizeIncident(list[i], i);
    if (incident) out.push(incident);
  }
  return out;
}

/**
 * 把任意一种入参收敛成 { active, past, updatedAt, hasIncidentList }。
 * 支持：数组 / { incidents } / { activeIncidents, pastIncidents } / { data: {...} }（统一响应包）。
 * 已解决的事件无论从哪个入口进来都归到 past，避免「活动事件」里混进已恢复的条目。
 */
function normalizePayload(data) {
  const out = { active: [], past: [], updatedAt: 0, hasIncidentList: false };
  if (!data) return out;

  const seen = new Set();
  const push = (raw, index) => {
    const incident = normalizeIncident(raw, index);
    if (!incident || seen.has(incident.id)) return;
    seen.add(incident.id);
    if (isResolved(incident)) out.past.push(incident);
    else out.active.push(incident);
  };

  if (Array.isArray(data)) {
    data.forEach(push);
    return out;
  }
  if (typeof data !== 'object') return out;

  // 统一响应包 { ok, data, ts } 与裸数据都能吃
  const body = data.data && typeof data.data === 'object' && !Array.isArray(data.data) ? data.data : data;

  if (Array.isArray(body.activeIncidents)) body.activeIncidents.forEach(push);
  if (Array.isArray(body.pastIncidents)) {
    out.hasIncidentList = true;
    body.pastIncidents.forEach(push);
  }
  if (Array.isArray(body.incidents)) {
    out.hasIncidentList = true;
    body.incidents.forEach(push);
  }
  out.updatedAt = toTs(body.updatedAt) || toTs(body.ts) || 0;
  return out;
}

/** store 里的快照：页面（status/summary 数据层）先到就先渲染，不用等网络 */
function readSnapshot() {
  const out = {};
  const status = store.get('status');
  if (status && typeof status === 'object') {
    if (Array.isArray(status.activeIncidents)) out.activeIncidents = status.activeIncidents;
    if (Array.isArray(status.incidents)) out.incidents = status.incidents;
  }
  const stored = store.get('incidents');
  if (Array.isArray(stored)) out.incidents = stored;
  else if (stored && typeof stored === 'object' && Array.isArray(stored.incidents)) out.incidents = stored.incidents;
  return out.activeIncidents || out.incidents ? out : null;
}

/* ────────────────────────────── 视觉小件 ────────────────────────────── */

function statusBadge(status) {
  return h('span', {
    class: 'incident-badge',
    'data-status': status || null,
  }, [
    icon(INCIDENT_STATUS_ICON[status] || 'alert-circle', { size: 12 }),
    statusLabel(status),
  ]);
}

function impactBadge(impact) {
  return h('span', {
    class: 'incident-badge incident-badge--impact',
    'data-impact': impact || null,
    text: impactLabel(impact),
  });
}

/** 元信息项：图标 + 任意内容（<time> / 纯文本） */
function metaItem(iconName, children) {
  return h('span', { class: 'incident-card__meta-item' }, [icon(iconName, { size: 13 }), ...children]);
}

function componentChips(components) {
  if (!components.length) return null;
  return h('ul', { class: 'incident-card__components', 'aria-label': '影响组件' },
    components.map((comp) => h('li', { class: 'incident-card__component', text: comp.name })));
}

function emptyState({ iconName, title, text, action = null }) {
  return h('div', { class: 'status-empty' }, [
    h('span', { class: 'status-empty__icon' }, [icon(iconName, { size: 20 })]),
    h('p', { class: 'status-empty__title', text: title }),
    text ? h('p', { class: 'status-empty__text', text }) : null,
    action,
  ]);
}

function noteLine(iconName, text, { error = false, action = null } = {}) {
  return h('div', {
    class: error ? 'status-note status-note--error' : 'status-note',
    role: error ? 'alert' : 'status',
  }, [icon(iconName, { size: 16 }), h('span', { text }), action]);
}

/* ────────────────────────────── 时间线 ────────────────────────────── */

/** update 在时间线里的节点状态：最新一条是 current（已恢复则一律 done） */
function updateState(index, resolved) {
  if (index > 0) return 'done';
  return resolved ? 'done' : 'current';
}

/** status.css §9 口径：.incident-card__timeline + .incident-update[data-state] */
function cardUpdateItem(update, state) {
  return h('li', {
    class: 'incident-update',
    'data-status': update.status || null,
    'data-state': state,
  }, [
    h('div', { class: 'incident-update__head' }, [
      update.status ? h('span', { class: 'incident-update__status', text: statusLabel(update.status) }) : null,
      h('time', {
        class: 'incident-update__time',
        text: update.at > 0 ? dateTime(update.at) : '时间未知',
        ...timeAttrs(update.at),
      }),
      update.author ? h('span', { class: 'incident-update__author', text: update.author }) : null,
    ]),
    update.body ? h('p', { class: 'incident-update__body', text: update.body }) : null,
  ]);
}

/** overlays.css §5 口径：.timeline + .timeline-item[data-status] */
function timelineItem(update, state) {
  const classes = state === 'current' ? 'timeline-item is-live' : 'timeline-item';
  return h('li', { class: classes, 'data-status': update.status || null }, [
    h('div', { class: 'timeline-head' }, [
      h('p', { class: 'timeline-title', text: update.status ? statusLabel(update.status) : '进展更新' }),
      h('time', {
        class: 'timeline-time',
        text: update.at > 0 ? dateTime(update.at) : '时间未知',
        ...timeAttrs(update.at),
      }),
    ]),
    update.body ? h('p', { class: 'timeline-body', text: update.body }) : null,
    update.author
      ? h('div', { class: 'timeline-meta' }, [h('span', { class: 'timeline-tag', text: update.author })])
      : null,
  ]);
}

/**
 * 事件更新列表 → 时间线 DOM（<ol>，最新在前）。
 *
 * 两种版式共用同一份数据，因为两处 CSS 各自存在：
 *   variant 'timeline'（默认）→ overlays.css 的通用 .timeline，适合独立展示（如详情弹层）；
 *   variant 'card'          → status.css 的 .incident-card__timeline，事件卡内部用这一套，
 *                             它的圆点有 done/current 两态，和卡片的状态色是同一套令牌。
 *
 * @param {Object} incident 原始或已归一的事件对象
 * @param {{variant?: 'timeline'|'card'}} [options]
 * @returns {HTMLOListElement}
 */
export function renderIncidentTimeline(incident, options = {}) {
  const variant = options && options.variant === 'card' ? 'card' : 'timeline';
  const list = h('ol', { class: variant === 'card' ? 'incident-card__timeline' : 'timeline timeline--compact' });
  const normalized = normalizeIncident(incident);
  if (!normalized) return list;

  const resolved = isResolved(normalized);
  normalized.updates.forEach((update, index) => {
    const state = updateState(index, resolved);
    list.appendChild(variant === 'card' ? cardUpdateItem(update, state) : timelineItem(update, state));
  });
  return list;
}

/* ────────────────────────────── 事件卡 ────────────────────────────── */

function domId(raw, index) {
  const base = String(raw || '').replace(/[^\w-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '');
  return base || `idx-${index}`;
}

function uniqueDomId(raw, index) {
  const base = domId(raw, index);
  let candidate = base;
  let n = 1;
  while (usedDomIds.has(candidate)) {
    candidate = `${base}-${n}`;
    n += 1;
  }
  usedDomIds.add(candidate);
  return candidate;
}

function toggleLabel(open, count) {
  return open ? '收起更新' : `查看全部 ${count} 条更新`;
}

/**
 * 展开/收起按钮。
 * 只切 hidden 与 aria-expanded，不整块重建卡片：重建会丢焦点，
 * 也会让「刚刚展开」这个动作的动画/滚动位置全部跳一下。
 */
function buildToggle(incident, count, open, updatesId, wrap) {
  const label = h('span', { text: toggleLabel(open, count) });
  let chevron = icon(open ? 'chevron-up' : 'chevron-down', { size: 14 });
  const button = h('button', {
    class: 'btn btn-ghost btn-sm',
    type: 'button',
    'aria-expanded': open ? 'true' : 'false',
    'aria-controls': updatesId,
    'data-focus-key': `toggle:${incident.id}`,
  }, [label, chevron]);

  button.addEventListener('click', () => {
    const next = !expanded.has(incident.id);
    if (next) expanded.add(incident.id);
    else expanded.delete(incident.id);

    wrap.hidden = !next;
    button.setAttribute('aria-expanded', next ? 'true' : 'false');
    setText(label, toggleLabel(next, count));
    const nextIcon = icon(next ? 'chevron-up' : 'chevron-down', { size: 14 });
    chevron.replaceWith(nextIcon);
    chevron = nextIcon;
  });

  return button;
}

/**
 * 单张事件卡。
 * 结构顺序对应 status.css §9 的块元素；影响等级用两条通道表达，避免只靠颜色：
 *   1. 顶部 3px 色条（--impact，纯装饰，aria-hidden）；
 *   2. 带文字的 .incident-badge--impact（读屏与色觉障碍用户读得到具体等级）。
 */
function buildIncidentCard(incident, index) {
  const cardId = `incident-${uniqueDomId(incident.id, index)}`;
  const titleId = `${cardId}-title`;
  const updatesId = `${cardId}-updates`;
  const resolved = isResolved(incident);
  const endAt = resolveEndAt(incident);
  const now = Date.now();
  const open = expanded.has(incident.id);
  const updates = incident.updates;
  const latest = updates.length ? updates[0] : null;

  const impactBar = h('div', {
    class: 'incident-card__impact',
    'aria-hidden': 'true',
    style: {
      height: IMPACT_BAR_HEIGHT,
      borderRadius: 'var(--radius-pill)',
      // 只引用令牌，不写颜色字面量：深色模式下 --impact 会跟着 tokens.css 自动翻牌
      background: 'var(--impact, var(--status-unknown))',
    },
  });

  const head = h('div', { class: 'incident-card__head' }, [
    statusBadge(incident.status),
    h('h3', { class: 'incident-card__title', id: titleId, text: incident.title }),
  ]);

  const startedText = incident.startedAt > 0 ? dateTime(incident.startedAt) : '开始时间未知';
  const elapsedMs = incident.startedAt > 0
    ? Math.max(0, (resolved ? endAt : now) - incident.startedAt)
    : 0;
  const elapsedText = incident.startedAt > 0
    ? (resolved ? `历时 ${duration(elapsedMs)}` : `已持续 ${duration(elapsedMs)}`)
    : '持续时长未知';

  const meta = h('div', { class: 'incident-card__meta' }, [
    impactBadge(incident.impact),
    metaItem('clock', [
      h('span', { text: '开始于 ' }),
      h('time', { text: startedText, ...timeAttrs(incident.startedAt) }),
    ]),
    metaItem('clock', [h('span', { text: elapsedText })]),
  ]);

  const body = latest && latest.body
    ? h('div', {
      class: 'incident-card__body',
      // 后端正文常带换行，卡片正文默认会折叠成空格，这里保留换行
      style: { whiteSpace: 'pre-line' },
      text: latest.body,
    })
    : null;

  const lastAt = latest ? latest.at : 0;
  const foot = h('div', { class: 'incident-card__foot' }, [
    h('span', { class: 'incident-card__meta-item', ...(lastAt > 0 ? { title: dateTime(lastAt) } : {}) }, [
      icon('refresh-cw', { size: 13 }),
      h('span', { text: lastAt > 0 ? `更新于 ${relative(lastAt)}` : '暂无进展更新' }),
    ]),
  ]);

  // 只有一条更新时展开没有意义，就不给按钮，减少一次无用的 Tab 停留
  if (updates.length > 1) {
    const wrap = h('div', {
      id: updatesId,
      class: 'incident-card__updates',
      hidden: !open,
    }, [renderIncidentTimeline(incident, { variant: 'card' })]);
    foot.appendChild(buildToggle(incident, updates.length, open, updatesId, wrap));
    return assembleCard({ incident, cardId, titleId, resolved, impactBar, head, meta, body, foot, wrap });
  }

  return assembleCard({ incident, cardId, titleId, resolved, impactBar, head, meta, body, foot, wrap: null });
}

function assembleCard({ incident, cardId, titleId, resolved, impactBar, head, meta, body, foot, wrap }) {
  return h('article', {
    class: resolved ? 'incident-card incident-card--resolved' : 'incident-card',
    id: cardId,
    'data-status': incident.status || null,
    'data-impact': incident.impact || null,
    'aria-labelledby': titleId,
  }, [
    impactBar,
    head,
    meta,
    componentChips(incident.components),
    body,
    foot,
    wrap,
  ]);
}

/* ────────────────────────────── 焦点与播报 ────────────────────────────── */

function captureFocus(container) {
  const el = document.activeElement;
  if (!container || !el || !container.contains(el)) return '';
  return el.getAttribute ? el.getAttribute('data-focus-key') || '' : '';
}

function escapeAttrValue(value) {
  if (typeof CSS !== 'undefined' && CSS && typeof CSS.escape === 'function') return CSS.escape(value);
  return String(value).replace(/["\\]/g, '\\$&');
}

function restoreFocus(container, focusKey) {
  if (!container || !focusKey) return;
  const next = container.querySelector(`[data-focus-key="${escapeAttrValue(focusKey)}"]`);
  if (next && typeof next.focus === 'function') next.focus({ preventScroll: true });
}

function ensureLive() {
  if (liveEl && liveEl.isConnected) return liveEl;
  if (typeof document === 'undefined' || !document.body) return null;
  liveEl = h('p', {
    class: 'sr-only',
    role: 'status',
    'aria-live': 'polite',
    'aria-atomic': 'true',
  });
  const host = (activeEl && activeEl.parentNode) || (pastEl && pastEl.parentNode) || document.body;
  host.appendChild(liveEl);
  return liveEl;
}

/** 汇总只播报一句：每张卡各自 aria-live 会在轮询后连念好几遍 */
function announce(text) {
  if (!text) return;
  ensureLive();
  if (!liveEl || liveEl.textContent === text) return;
  setText(liveEl, text);
}

function describeResult(activeCount, pastCount) {
  if (!activeCount && !pastCount) return '事件列表已更新：过去 7 天没有发生任何事件';
  const parts = [];
  if (activeCount) parts.push(`${activeCount} 个进行中的事件`);
  if (pastCount) parts.push(`过去 7 天 ${pastCount} 条已解决事件`);
  return `事件列表已更新：${parts.join('，')}`;
}

/* ────────────────────────────── 渲染 ────────────────────────────── */

function renderActiveCards(items) {
  if (!activeEl) return 0;
  const focusKey = captureFocus(activeEl);
  const list = items
    .filter((incident) => !isResolved(incident))
    .sort((a, b) => b.startedAt - a.startedAt);

  clear(activeEl);
  if (!list.length) {
    activeEl.appendChild(emptyState({
      iconName: 'shield-check',
      title: '当前没有正在发生的事件',
      text: '所有服务运行正常。一旦出现异常，这里会显示事件进展与影响范围。',
    }));
  } else {
    list.forEach((incident, index) => activeEl.appendChild(buildIncidentCard(incident, index)));
  }
  restoreFocus(activeEl, focusKey);
  return list.length;
}

function dayLabel(dayIso, now) {
  const today = isoDay(now);
  if (dayIso === today) return '今天';
  if (dayIso === isoDay(now - DAY_MS)) return '昨天';
  const year = Number(dayIso.slice(0, 4));
  // 跨年的事件只写 MM-DD 会让人误以为是今年，补上年份
  return year === new Date(now).getFullYear() ? dayIso.slice(5) : dayIso;
}

function pastRow(incident, endAt) {
  const meta = h('div', { class: 'timeline-meta' }, [
    statusBadge(incident.status),
    incident.impact ? impactBadge(incident.impact) : null,
    incident.startedAt > 0
      ? h('span', { class: 'timeline-tag', text: `历时 ${duration(Math.max(0, endAt - incident.startedAt))}` })
      : null,
    ...incident.components.map((comp) => h('span', { class: 'timeline-tag', text: comp.name })),
  ]);

  return h('li', { class: 'timeline-item', 'data-status': incident.status || null }, [
    h('div', { class: 'timeline-head' }, [
      h('p', { class: 'timeline-title', text: incident.title }),
      h('time', {
        class: 'timeline-time',
        text: endAt > 0 ? timeHm(endAt) : '--:--',
        ...timeAttrs(endAt),
      }),
    ]),
    meta,
  ]);
}

function renderPastRows(items) {
  if (!pastEl) return 0;
  const now = Date.now();
  const cutoff = now - WINDOW_DAYS * DAY_MS;
  const rows = items
    .filter(isResolved)
    .map((incident) => ({ incident, endAt: resolveEndAt(incident) }))
    .filter((row) => row.endAt > 0 && row.endAt >= cutoff)
    .sort((a, b) => b.endAt - a.endAt);

  clear(pastEl);
  if (!rows.length) {
    lastPastCount = 0;
    pastEl.appendChild(emptyState({
      iconName: 'check-circle',
      title: '过去 7 天没有发生任何事件',
      text: '最近 7 天内所有服务保持正常运行，没有影响可用性的记录。',
    }));
    return 0;
  }

  // 同一天的事件合成一个 .status-section：标题用「今天 / 昨天 / MM-DD」
  let current = null;
  const groups = [];
  for (const row of rows) {
    const day = isoDay(row.endAt);
    if (!current || current.day !== day) {
      current = { day, rows: [] };
      groups.push(current);
    }
    current.rows.push(row);
  }

  for (const group of groups) {
    pastEl.appendChild(h('section', { class: 'status-section' }, [
      h('div', { class: 'status-section__head' }, [
        h('h3', { class: 'status-section__title', text: dayLabel(group.day, now) }),
        h('span', { class: 'status-section__meta', text: `${group.rows.length} 条` }),
      ]),
      h('ol', { class: 'timeline timeline--compact' },
        group.rows.map((row) => pastRow(row.incident, row.endAt))),
    ]));
  }
  lastPastCount = rows.length;
  return rows.length;
}

/** 归一结果 → DOM。所有入口（页面推送 / store / 自取）最终都走这里，渲染路径只有一条 */
function applyPayload(payload) {
  usedDomIds.clear();
  const activeCount = renderActiveCards(payload.active);
  const pastCount = renderPastRows(payload.past);
  lastPastCount = pastCount;
  lastPayload = payload;
  lastLoadedAt = Date.now();
  announce(describeResult(activeCount, pastCount));
  return { active: activeCount, past: pastCount };
}

/**
 * 只刷新活动事件那一块（summary 推送的场景）。
 * 为什么不用 applyPayload({ active, past: [] })：那会把「过去 7 天」整块清成空态，
 * 而 summary 里的 activeIncidents 从来不含已解决事件 —— 表现为每次轮询后历史记录都消失。
 */
function applyActiveOnly(payload) {
  usedDomIds.clear();
  const activeCount = renderActiveCards(payload.active);
  announce(describeResult(activeCount, lastPastCount));
  return { active: activeCount, past: lastPastCount };
}

/* ────────────────────────────── 加载态 / 错误态 ────────────────────────────── */

function setBusy(busy) {
  for (const el of [activeEl, pastEl]) {
    if (!el) continue;
    if (busy) el.setAttribute('aria-busy', 'true');
    else el.removeAttribute('aria-busy');
  }
}

function renderLoading() {
  // 页面 HTML 里已经放了骨架屏（status/index.html 的 .status-skeleton）时不要覆盖它：
  // 那是设计好的首屏占位，比一行「正在加载」文字更贴合视觉稿。只有容器空着才补提示。
  if (activeEl && !activeEl.firstChild) {
    activeEl.appendChild(noteLine('loader-circle', '正在加载事件…'));
  }
  if (pastEl && !pastEl.firstChild) {
    pastEl.appendChild(noteLine('loader-circle', '正在加载最近 7 天的事件记录…'));
  }
}

function renderError(error) {
  const message = (error && error.message) || '网络异常';
  const retry = h('button', { class: 'btn btn-outline btn-sm', type: 'button', text: '重试' });
  retry.addEventListener('click', () => {
    retry.disabled = true;
    retry.setAttribute('aria-busy', 'true');
    const done = () => {
      retry.disabled = false;
      retry.removeAttribute('aria-busy');
    };
    load({ force: true }).then(done, done);
  });

  const line = noteLine('alert-triangle', `事件数据获取失败：${message}`, { error: true, action: retry });
  if (activeEl) {
    clear(activeEl);
    activeEl.appendChild(line);
  }
  if (pastEl) {
    clear(pastEl);
    pastEl.appendChild(emptyState({
      iconName: 'alert-triangle',
      title: '暂时无法加载事件记录',
      text: message,
    }));
  }
  announce(`事件数据获取失败：${message}`);
}

/* ────────────────────────────── 网络 ────────────────────────────── */

function cancelScheduledLoad() {
  if (!loadTimer) return;
  clearTimeout(loadTimer);
  loadTimer = 0;
}

function scheduleLoad() {
  cancelScheduledLoad();
  loadTimer = setTimeout(() => {
    loadTimer = 0;
    if (loaded) return;
    void load();
  }, GRACE_MS);
}

/**
 * 拉取事件列表（GET /status/incidents?status=all）。
 * 闸机没就绪时静默返回：那不是故障，等 EVT.GATE_READY 再补一次即可，
 * 否则用户会先看到一条「获取失败」再被刷新掉。
 */
function load({ force = false } = {}) {
  if (loadPromise) {
    // 已有请求在飞：普通调用直接复用；强制刷新（用户点了「重试」）则在它结束后再补一次，
    // 否则点击会被静默吞掉，用户看到的是「点了没反应」。
    if (!force) return loadPromise;
    return loadPromise.catch(() => null).then(() => load({ force: true }));
  }

  loading = true;
  setBusy(true);
  const task = (async () => {
    try {
      const result = await api.status.incidents(
        { limit: FETCH_LIMIT, status: 'all' },
        { cacheMs: 0, force },
      );
      loaded = true;
      applyPayload(normalizePayload(result));
      return result;
    } catch (error) {
      if (error && error.code === 'GATE_NOT_READY') {
        incLog.debug('事件列表等待闸机就绪');
        return null;
      }
      incLog.warn(`事件列表获取失败: ${error && error.code} ${error && error.message}`);
      renderError(error);
      throw error;
    } finally {
      loading = false;
      setBusy(false);
      if (loadPromise === task) loadPromise = null;
    }
  })();

  loadPromise = task;
  // 页面可能没接住这个 Promise（例如没给重试按钮绑 catch），这里兜一下，避免 unhandledrejection
  task.catch(() => {});
  return task;
}

/* ────────────────────────────── 总线 ────────────────────────────── */

function onStatusUpdated(payload) {
  const data = payload && typeof payload === 'object' ? payload : readSnapshot();
  if (!data) return;

  const body = data.data && typeof data.data === 'object' && !Array.isArray(data.data) ? data.data : data;
  const normalized = normalizePayload(data);

  // 页面已经自己取过事件列表（载荷里带 incidents / pastIncidents）时，取消自取，避免重复请求
  if (normalized.hasIncidentList) {
    cancelScheduledLoad();
    loaded = true;
    applyPayload(normalized);
    return;
  }

  // 只有 summary：活动事件以 summary 为准（可能是空数组 = 事件已全部恢复），
  // 但过去 7 天的记录必须保持原样，不能跟着被清空。
  if (Array.isArray(body.activeIncidents)) applyActiveOnly(normalized);
}

function onGateReady() {
  if (loaded || loading || loadTimer) return;
  void load();
}

/* ────────────────────────────── 公开 API ────────────────────────────── */

/** 把「元素 / 选择器 / 其它」收敛成元素，非元素返回 null */
function asElement(value) {
  if (!value) return null;
  if (typeof value === 'string') return document.querySelector(value);
  return value.nodeType === 1 ? value : null;
}

/**
 * 找容器。顺序：显式传入 → 页面框架给的 hook 命中点（ctx.container/root/els）→ 页面全局选择器。
 * 为什么中间那一步不能省：status-app.js 的 hook 选择器（如 [data-block="incidents"]）与
 * 真正的容器 id 不是同一个，模块既可能收到整块 section，也可能什么都收不到，两条路都要能走通。
 */
function resolveContainer(explicit, selectors, contextRoots = []) {
  const direct = asElement(explicit);
  if (direct) return direct;

  for (const root of contextRoots) {
    const el = asElement(root);
    if (!el) continue;
    if (typeof el.matches === 'function' && selectors.some((sel) => el.matches(sel))) return el;
    const inner = typeof el.querySelector === 'function' ? el.querySelector(selectors.join(',')) : null;
    if (inner) return inner;
  }

  for (const selector of selectors) {
    const found = document.querySelector(selector);
    if (found) return found;
  }
  return null;
}

/**
 * 渲染活动事件（#active-incidents）。
 * @param {Object[]} list docs/API.md §2.3 的 Incident 数组（未解决部分）
 * @returns {number} 实际渲染的卡片数
 */
export function renderActiveIncidents(list) {
  usedDomIds.clear();
  return renderActiveCards(normalizeList(list));
}

/**
 * 渲染过去 7 天的已解决事件（#past-incidents），按天分组。
 * @param {Object[]} list Incident 数组（已解决部分）
 * @returns {number} 实际渲染的行数（超出 7 天窗口的条目会被丢弃）
 */
export function renderPastIncidents(list) {
  return renderPastRows(normalizeList(list));
}

/**
 * 渲染事件区块的入口：数组、{ incidents }、{ activeIncidents, pastIncidents }、
 * 统一响应包 { ok, data } 都能吃。
 * @returns {{active:number, past:number}}
 */
export function renderIncidents(data) {
  return applyPayload(normalizePayload(data));
}

/**
 * 接管事件区块。幂等：重复调用返回同一个控制器。
 *
 * 两种接法（页面编排器 status-app.js 会用第一种，它会自己拉 summary 并广播 EVT.STATUS_UPDATED）：
 *   1. initIncidents({ autofetch: false })  —— 只渲染，数据由 status-app 推过来；
 *   2. initIncidents()                      —— 自己取一份 /status/incidents 兜底。
 * 无论哪种，都不跟随 30s 轮询重复打接口：本模块只在首屏与用户主动刷新时请求。
 *
 * @param {{active?:HTMLElement|string, past?:HTMLElement|string, autofetch?:boolean,
 *          container?:HTMLElement, root?:HTMLElement, els?:any}} [options]
 *   container/root/els 只是为了让 status-app.js 的通用 ctx 能直接透传进来（hook 命中点），
 *   真正要接管的是其中/页面里的 #active-incidents 与 #past-incidents。
 * @returns {null|{id:string, el:()=>HTMLElement|null, render:(data:any)=>Object, refresh:()=>Promise<any>, destroy:()=>void}}
 *   页面上没有对应容器时返回 null —— 事件区块可能不存在，不应因此抛错中断整页初始化。
 */
export function initIncidents(options = {}) {
  if (typeof document === 'undefined') return null;
  if (controller) return controller;
  const opts = options && typeof options === 'object' ? options : {};

  const contextRoots = [opts.container, opts.root, ...(Array.isArray(opts.els) ? opts.els : [])].filter(Boolean);
  activeEl = resolveContainer(opts.active, ACTIVE_SELECTORS, contextRoots);
  pastEl = resolveContainer(opts.past, PAST_SELECTORS, contextRoots);
  if (!activeEl && !pastEl) {
    incLog.warn('未找到 #active-incidents / #past-incidents，事件区块未接管');
    return null;
  }

  unsubs.push(bus.on(EVT.STATUS_UPDATED, onStatusUpdated));
  unsubs.push(bus.on(EVT.GATE_READY, onGateReady));

  const snapshot = readSnapshot();
  if (snapshot) applyPayload(normalizePayload(snapshot));
  else renderLoading();

  // 快照里只有活动事件时，过去 7 天的记录仍然要自己取；因此快照存在也照样排一次自取
  if (opts.autofetch !== false && !loaded) scheduleLoad();

  controller = {
    id: 'incidents',
    el: () => activeEl || pastEl,
    render: renderIncidents,
    // 刷新是「用户点了刷新」的语义，所以允许强制重取；但数据还新鲜时不白打一次接口
    refresh: () => (Date.now() - lastLoadedAt < MIN_REFRESH_MS && lastPayload
      ? Promise.resolve(lastPayload)
      : load({ force: true })),
    destroy: destroyIncidents,
  };
  return controller;
}

/** 卸载：退订、停表、清掉自己渲染的节点（不碰容器以外的 DOM） */
export function destroyIncidents() {
  cancelScheduledLoad();
  for (const off of unsubs.splice(0)) {
    try { off(); } catch { /* 退订失败不阻断清理流程 */ }
  }
  if (activeEl) clear(activeEl);
  if (pastEl) clear(pastEl);
  if (liveEl) {
    liveEl.remove();
    liveEl = null;
  }
  expanded.clear();
  usedDomIds.clear();
  lastPayload = null;
  lastLoadedAt = 0;
  lastPastCount = 0;
  activeEl = null;
  pastEl = null;
  controller = null;
  loaded = false;
  loading = false;
  loadPromise = null;
}

/** 手动刷新（供页面上的「刷新」按钮或 window.XINGHE 调试面板调用） */
export function refreshIncidents() {
  return load({ force: true });
}

export default {
  initIncidents,
  destroyIncidents,
  refreshIncidents,
  renderIncidents,
  renderActiveIncidents,
  renderPastIncidents,
  renderIncidentTimeline,
};
