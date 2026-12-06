// @module status/maintenance
// @depends core/api,core/bus,core/dom,core/format,core/icons,core/log,core/store
//
// 状态页「计划维护」区块：把计划窗口、影响组件、维护状态和实时倒计时渲染成维护卡。
//
// 标记契约（只填内容，不重画皮肤，不写颜色）：
//   assets/css/status.css §10：.maintenance-card / __head / __icon / __title / __window /
//   __countdown / __body / --past；状态染色统一走 [data-status]（status.css §1），
//   scheduled / in_progress / verifying / completed 四个状态在那里已映射到 --st / --st-soft。
//
// 三个和事件卡不同的设计点：
//  1. 维护有「计划窗口」（开始 ~ 结束两个时刻），而 docs/API.md §2.3 的 Incident 只有 startedAt。
//     因此额外探测 scheduledStartAt / scheduledEndAt / startsAt / endsAt / startAt / endAt /
//     window{start,end} / plannedWindow{start,end} 这几种写法（见 extractWindow）——这是对契约的
//     **增量兼容**（新增可选字段，不改动任何已有字段），需要补进 docs/API.md 的变更记录。
//  2. 倒计时只用一个模块级定时器刷新文本，卡片 DOM 建好后不再重建：重建会丢焦点，
//     也会让读屏在每次刷新时把整块内容重念一遍。
//  3. 倒计时按「有意义的单位」说话（还有 2 天 / 剩余 3 小时 20 分钟），不做秒表。
//     维护窗口以小时为粒度调度，用户要的是「什么时候轮到」，不是秒在跳。

import { api } from '../core/api.js';
import { bus, EVT } from '../core/bus.js';
import { h, clear } from '../core/dom.js';
import { dateTime, duration, monthDay, timeHm } from '../core/format.js';
import { icon } from '../core/icons.js';
import { log } from '../core/log.js';
import { store } from '../core/store.js';

const maintLog = log.child('maintenance');

/* ────────────────────────────── 常量 ────────────────────────────── */

const MINUTE_MS = 60000;
const HOUR_MS = 3600000;
const DAY_MS = 86400000;
/** 倒计时刷新间隔：分钟级文案不需要按秒刷，15s 足够让「还有 1 分钟」及时出现 */
const TICK_MS = 15000;
/** 后端没给计划结束时间时的兜底时长（由开始时间推算），避免倒计时整块空着 */
const DEFAULT_WINDOW_MS = 2 * HOUR_MS;
/** 自取延后时间，给页面自己的首屏请求留出 api.js 的 300ms 去重窗口 */
const GRACE_MS = 1500;
/** 一次拉取的上限：与 status/incidents 用同一组参数，两个模块的请求可被去重合并 */
const FETCH_LIMIT = 50;

const CONTAINER_SELECTORS = Object.freeze([
  '#scheduled-maintenance',
  '[data-role="scheduled-maintenance"]',
  '#scheduled-maintenance-list',
  '#maintenance',
]);

/** 四种维护状态文案（docs/STATUS-MODEL.md §7 维护生命周期） */
const MAINT_STATUS_TEXT = Object.freeze({
  scheduled: '已计划',
  in_progress: '维护中',
  verifying: '验证中',
  completed: '已完成',
});

const MAINT_STATUS_ICON = Object.freeze({
  scheduled: 'calendar',
  in_progress: 'wrench',
  verifying: 'loader-circle',
  completed: 'check-circle',
});

/** 倒计时前缀：「还没开始」和「已经开始」用不同的词，否则维护中读起来像还没轮到 */
const COUNTDOWN_WORD = Object.freeze({
  scheduled: '还有',
  in_progress: '剩余',
  verifying: '剩余',
  completed: '',
});

/**
 * 组件 slug → 中文名兜底。只收录 components.json 里明确存在的组件（mc-cn2 / mc-edge / mc-jd / api-gateway），其余等 /status/summary 的 groups
 * 给出真实名称；宁可先显示原始 id，也不猜一个可能错的名字。
 */
const COMPONENT_LABELS = Object.freeze({
  'mc-cn2': '美国 CN2 GIA',
  'mc-edge': '移动线路',
  'mc-jd': '京东云 BGP',
  'api-gateway': 'API 网关',
});

/* ────────────────────────────── 模块状态 ────────────────────────────── */

/** @type {HTMLElement|null} */
let rootEl = null;
/** @type {HTMLElement|null} 唯一的读屏播报区 */
let liveEl = null;
/** @type {Object|null} */
let controller = null;
let loaded = false;
/** @type {Promise<any>|null} 单飞：并发入口只发一次请求 */
let loadPromise = null;
let loadTimer = 0;
/** 0 表示定时器没在跑 */
let tickTimer = 0;
/** @type {Array<{el:HTMLElement, card:Object}>} 需要定时刷新文案的节点 */
let tickNodes = [];
/** @type {Array<() => void>} */
const unsubs = [];
/** 最近一次渲染的维护条目：refresh 时用来判断要不要真去打接口 */
let lastItems = null;
let lastRenderAt = 0;
/**
 * 刷新间隔下限。页面轮询 30s 一次，但维护计划的变化以天计；跟着轮询打接口纯属浪费，
 * 还会撞上 docs/API.md §7 的 300 次/分钟/IP 限流。用户主动刷新不受此限。
 */
const MIN_REFRESH_MS = 5 * 60000;

/* ────────────────────────────── 通用小工具 ────────────────────────────── */

function toTs(value) {
  const n = Number(value);
  return Number.isFinite(n) && n > 0 ? n : 0;
}

function timeAttrs(ts) {
  return ts > 0 ? { datetime: new Date(ts).toISOString() } : {};
}

function statusLabel(status) {
  return MAINT_STATUS_TEXT[status] || (status ? String(status) : '状态未知');
}

function isMaintenanceStatus(status) {
  return typeof status === 'string' && Object.prototype.hasOwnProperty.call(MAINT_STATUS_TEXT, status);
}

/** 维护条目判定：状态是四种维护态之一，或影响级别显式标了 maintenance */
function isMaintenanceRaw(raw) {
  if (!raw || typeof raw !== 'object') return false;
  const status = typeof raw.status === 'string' ? raw.status.trim() : '';
  const impact = typeof raw.impact === 'string' ? raw.impact.trim() : '';
  return isMaintenanceStatus(status) || impact === 'maintenance';
}

/* ────────────────────────────── 组件名 ────────────────────────────── */

/** @type {Map<string, string>|null} */
let groupIndex = null;
/** @type {any} 上一次建索引用的 groups 引用：引用没变就不重建 */
let groupIndexSource = null;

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
      const name = typeof comp.name === 'string' ? comp.name.trim() : '';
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

/** affectedComponents 兼容字符串 id 与 {id,name} 对象混排 */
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

/* ────────────────────────────── 计划窗口 ────────────────────────────── */

/**
 * 抽出维护窗口 [start, end]。
 * 按「越具体越优先」探测，最后才回落到契约里唯一的 startedAt：
 *   scheduledStartAt/scheduledEndAt → startsAt/endsAt → startAt/endAt → window{start,end}
 *   → plannedWindow{start,end} → startedAt（+ 默认时长）。
 * declared 记录结束时间是否由后端给出：推算值必须在 UI 上标注「预计」，
 * 不能让用户把兜底值当成官方承诺的结束时刻。
 */
function extractWindow(raw) {
  const nested = raw && typeof raw === 'object' ? (raw.window || raw.plannedWindow || null) : null;

  const start = toTs(raw && raw.scheduledStartAt)
    || toTs(raw && raw.startsAt)
    || toTs(raw && raw.startAt)
    || toTs(nested && nested.start)
    || toTs(raw && raw.startedAt);

  const declaredEnd = toTs(raw && raw.scheduledEndAt)
    || toTs(raw && raw.endsAt)
    || toTs(raw && raw.endAt)
    || toTs(nested && nested.end);

  return {
    start,
    end: declaredEnd || (start > 0 ? start + DEFAULT_WINDOW_MS : 0),
    declared: declaredEnd > 0,
  };
}

/**
 * 维护阶段。以显式状态为主，只在「窗口已经明显越过」时纠正：
 * 窗口结束后后端还可能把状态停在 in_progress，用户会对着一个早该结束的窗口看倒计时。
 * verifying 不纠正 —— 验证阶段本来就常常跑过预定窗口。
 */
function resolvePhase(status, window) {
  const now = Date.now();
  if (status === 'completed') return 'completed';
  if (window.end > 0 && now >= window.end && status !== 'verifying') return 'completed';
  if (status === 'in_progress' || status === 'verifying') return status;
  if (window.start > 0 && now >= window.start) return 'in_progress';
  return 'scheduled';
}

/**
 * 倒计时文案。
 * 单位按剩余时长选：>1 天带天数，>1 小时带小时+分钟，否则只报分钟（<1 分钟报「不到 1 分钟」）。
 * 分钟向上取整：剩 1 分 1 秒时说「1 分钟」会让人以为正好还剩一分钟，取整更保守。
 */
function countdownText(ms, phase) {
  const word = COUNTDOWN_WORD[phase] || COUNTDOWN_WORD.scheduled;
  const remaining = Math.max(0, ms);
  if (remaining < MINUTE_MS) return `${word}不到 1 分钟`;

  const totalMinutes = Math.ceil(remaining / MINUTE_MS);
  const days = Math.floor(totalMinutes / 1440);
  const hours = Math.floor((totalMinutes % 1440) / 60);
  const minutes = totalMinutes % 60;

  if (days > 0) return `${word} ${days} 天${hours > 0 ? ` ${hours} 小时` : ''}`;
  if (hours > 0) return `${word} ${hours} 小时${minutes > 0 ? ` ${minutes} 分钟` : ''}`;
  return `${word} ${minutes} 分钟`;
}

/** 当前阶段下的倒计时文案（唯一的文案来源，窗口行与定时刷新都用它） */
function countdownFor(window, phase, now) {
  if (phase === 'completed') return '维护已结束';
  if (phase === 'scheduled') {
    return window.start > 0 ? countdownText(window.start - now, 'scheduled') : '开始时间待定';
  }
  if (window.end > 0) return countdownText(window.end - now, phase);
  return phase === 'verifying' ? '验证中' : '进行中';
}

/** 窗口区间文案：同一天写「YYYY-MM-DD HH:mm ~ HH:mm」，跨天写完整起止 */
function rangeText(window, { declared = true } = {}) {
  if (!window.start && !window.end) return '维护窗口待定';
  const startText = window.start > 0 ? dateTime(window.start) : '待定';
  const endText = window.end > 0 ? dateTime(window.end) : '待定';
  const sameDay = window.start > 0 && window.end > 0
    && monthDay(window.start) === monthDay(window.end)
    && new Date(window.start).getFullYear() === new Date(window.end).getFullYear();
  const range = sameDay ? `${startText} ~ ${timeHm(window.end)}` : `${startText} ~ ${endText}`;
  return declared ? range : `${range}（预计）`;
}

/* ────────────────────────────── 数据归一 ────────────────────────────── */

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
 * 单条维护归一。id 缺失时用计划窗口起点拼一个稳定 id，跨轮询保持展开/聚焦语义。
 * @returns {Object|null}
 */
function normalizeMaintenance(raw, index = 0) {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;

  const window = extractWindow(raw);
  const updates = normalizeUpdates(raw.updates);
  // 未知状态（例如误把 investigating 传进来）一律按「已计划」处理：维护卡不该显示事件态
  const status = isMaintenanceStatus(raw.status) ? raw.status : 'scheduled';
  const startedAt = toTs(raw.startedAt) || window.start;
  const id = typeof raw.id === 'string' && raw.id.trim()
    ? raw.id.trim()
    : `maint_${window.start || startedAt || 0}_${index}`;
  const title = typeof raw.title === 'string' && raw.title.trim() ? raw.title.trim() : '计划维护';

  // 正文：维护条目通常没有 updates，body / description / summary / 最新 update 都要兜住
  const body = (typeof raw.body === 'string' && raw.body.trim())
    || (typeof raw.description === 'string' && raw.description.trim())
    || (typeof raw.summary === 'string' && raw.summary.trim())
    || (updates.length ? updates[0].body : '')
    || '';

  return {
    id,
    title,
    status,
    phase: resolvePhase(status, window),
    impact: typeof raw.impact === 'string' && raw.impact.trim() ? raw.impact.trim() : 'maintenance',
    window,
    startedAt,
    resolvedAt: toTs(raw.resolvedAt),
    components: normalizeComponents(raw.affectedComponents),
    updates,
    body,
  };
}

function normalizeList(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (let i = 0; i < list.length; i += 1) {
    const item = normalizeMaintenance(list[i], i);
    if (item) out.push(item);
  }
  return out;
}

/**
 * 各种入参 → 维护数组；**载荷里没有维护数据时返回 null**（与「空数组」语义不同）。
 * 支持：数组 / { scheduledMaintenances } / { maintenances } / { incidents } / 统一响应包 { ok, data }。
 *
 * 从 incidents 混合列表里取数据时先按维护状态过滤：/status/incidents 返回的是全部事件，
 * 不过滤的话一条 investigating 的事件会被渲染成一张「已计划维护」卡。
 */
function normalizePayload(data) {
  if (!data) return null;
  if (Array.isArray(data)) return normalizeList(data);
  if (typeof data !== 'object') return null;

  const body = data.data && typeof data.data === 'object' && !Array.isArray(data.data) ? data.data : data;
  const dedicated = Array.isArray(body.scheduledMaintenances) ? body.scheduledMaintenances
    : Array.isArray(body.maintenances) ? body.maintenances
      : null;
  if (dedicated) return normalizeList(dedicated);
  if (Array.isArray(body.incidents)) return normalizeList(body.incidents.filter(isMaintenanceRaw));
  return null;
}

/** store 里的快照：页面先拿到 summary 就先渲染，不必等网络 */
function readSnapshot() {
  const status = store.get('status');
  const fromStatus = status && typeof status === 'object' && Array.isArray(status.scheduledMaintenances)
    ? status.scheduledMaintenances
    : null;
  const stored = store.get('maintenances');
  const fromStore = Array.isArray(stored)
    ? stored
    : (stored && typeof stored === 'object' && Array.isArray(stored.maintenances) ? stored.maintenances : null);
  const source = fromStore || fromStatus;
  return source ? normalizeList(source) : null;
}

/* ────────────────────────────── 视觉小件 ────────────────────────────── */

function emptyState() {
  return h('div', { class: 'status-empty' }, [
    h('span', { class: 'status-empty__icon' }, [icon('calendar', { size: 20 })]),
    h('p', { class: 'status-empty__title', text: '暂无计划维护' }),
    h('p', {
      class: 'status-empty__text',
      text: '目前没有已排期的维护作业。若需停机升级，我们会提前在这里公布维护窗口。',
    }),
  ]);
}

function noteLine(iconName, text, { error = false, action = null } = {}) {
  return h('div', {
    class: error ? 'status-note status-note--error' : 'status-note',
    role: error ? 'alert' : 'status',
  }, [icon(iconName, { size: 16 }), h('span', { text }), action]);
}

function statusBadge(maint) {
  return h('span', {
    class: 'incident-badge',
    'data-status': maint.status,
  }, [
    icon(MAINT_STATUS_ICON[maint.status] || 'calendar', { size: 12 }),
    statusLabel(maint.status),
  ]);
}

function componentChips(components) {
  if (!components.length) return null;
  return h('ul', { class: 'incident-card__components', 'aria-label': '影响组件' },
    components.map((comp) => h('li', { class: 'incident-card__component', text: comp.name })));
}

/* ────────────────────────────── 卡片 ────────────────────────────── */

/**
 * 一张维护卡。
 * 窗口行 = [日历图标] 区间文案 ……… 倒计时（.maintenance-card__countdown 自带 margin-inline-start:auto）。
 * 倒计时节点登记到 tickNodes，由模块级定时器改文本，卡片结构建好之后不再重建。
 */
function buildMaintenanceCard(maint, index) {
  const safeId = String(maint.id).replace(/[^\w-]/g, '-').replace(/^-+|-+$/g, '');
  const cardId = `maintenance-${safeId || index}`;
  const titleId = `${cardId}-title`;
  const now = Date.now();
  const phase = maint.phase;
  const range = rangeText(maint.window, { declared: maint.window.declared });
  const countdown = countdownFor(maint.window, phase, now);

  const head = h('div', { class: 'maintenance-card__head' }, [
    h('span', { class: 'maintenance-card__icon', 'aria-hidden': 'true' }, [
      icon(MAINT_STATUS_ICON[maint.status] || 'calendar', { size: 16 }),
    ]),
    h('h3', { class: 'maintenance-card__title', id: titleId, text: maint.title }),
    statusBadge(maint),
  ]);

  const countdownEl = h('span', {
    class: 'maintenance-card__countdown',
    // 倒计时每 15s 变一次，不该被读屏反复念；整块维护区由 liveEl 做一次性汇总播报
    'aria-hidden': 'true',
    text: countdown,
  });

  const windowEl = h('div', { class: 'maintenance-card__window' }, [
    icon('calendar', { size: 14 }),
    h('span', { text: range }),
    countdownEl,
  ]);
  // 读屏读不到 aria-hidden 的倒计时，窗口整体给一句完整描述
  windowEl.setAttribute('aria-label', `${range}；${countdown}`);

  const body = maint.body
    ? h('div', {
      class: 'maintenance-card__body',
      // 后端正文常带换行，默认会被折叠成空格
      style: { whiteSpace: 'pre-line' },
      text: maint.body,
    })
    : null;

  const foot = h('div', { class: 'incident-card__foot' }, [
    h('span', {
      class: 'incident-card__meta-item',
      ...(maint.startedAt > 0 ? { title: dateTime(maint.startedAt) } : {}),
    }, [
      icon('clock', { size: 13 }),
      h('span', {
        text: phase === 'completed'
          ? `已于 ${maint.resolvedAt > 0 ? dateTime(maint.resolvedAt) : (maint.window.end > 0 ? dateTime(maint.window.end) : '—')} 结束`
          : phase === 'scheduled'
            ? `计划时长 ${duration(Math.max(0, maint.window.end - maint.window.start))}`
            : `已进行 ${duration(Math.max(0, now - (maint.startedAt || now)))}`,
      }),
    ]),
    maint.updates.length > 1
      ? h('span', { class: 'incident-card__meta-item', text: `${maint.updates.length} 条维护更新` })
      : null,
  ]);

  const card = h('article', {
    class: phase === 'completed' ? 'maintenance-card maintenance-card--past' : 'maintenance-card',
    id: cardId,
    'data-status': maint.status,
    'data-impact': maint.impact || 'maintenance',
    'aria-labelledby': titleId,
  }, [head, windowEl, componentChips(maint.components), body, foot]);

  tickNodes.push({
    el: countdownEl,
    card: {
      window: maint.window,
      declared: maint.window.declared,
      phase,
      windowEl,
      range,
    },
  });

  return card;
}

/* ────────────────────────────── 倒计时定时器 ────────────────────────────── */

/**
 * 刷新所有倒计时节点的文本。只改 textContent 与 aria-label，不动结构：
 * 卡片可能正被键盘用户聚焦，重建节点会让焦点掉到 <body>。
 */
function refreshTicks() {
  if (!tickNodes.length) {
    stopTicking();
    return;
  }
  const now = Date.now();
  for (const node of tickNodes) {
    const { card } = node;
    // 窗口已过：阶段推进到 completed，倒计时不再往负数走，文案也不再骗人
    if (card.phase !== 'completed' && card.window.end > 0 && now >= card.window.end) {
      card.phase = 'completed';
    }
    const countdown = countdownFor(card.window, card.phase, now);
    if (node.el.textContent !== countdown) node.el.textContent = countdown;
    const label = `${card.range}；${countdown}`;
    if (card.windowEl.getAttribute('aria-label') !== label) card.windowEl.setAttribute('aria-label', label);
  }
}

function startTicking() {
  if (tickTimer || typeof setInterval !== 'function') return;
  tickTimer = setInterval(refreshTicks, TICK_MS);
}

function stopTicking() {
  if (!tickTimer) return;
  clearInterval(tickTimer);
  tickTimer = 0;
}

/* ────────────────────────────── 播报 ────────────────────────────── */

function ensureLive() {
  if (liveEl && liveEl.isConnected) return liveEl;
  if (typeof document === 'undefined' || !document.body) return null;
  liveEl = h('p', {
    class: 'sr-only',
    role: 'status',
    'aria-live': 'polite',
    'aria-atomic': 'true',
  });
  (rootEl && rootEl.parentNode ? rootEl.parentNode : document.body).appendChild(liveEl);
  return liveEl;
}

function announce(text) {
  if (!text) return;
  ensureLive();
  if (!liveEl || liveEl.textContent === text) return;
  liveEl.textContent = text;
}

function describe(items) {
  if (!items.length) return '计划维护已更新：暂无计划维护';
  const upcoming = items.filter((item) => item.phase === 'scheduled').length;
  const running = items.filter((item) => item.phase === 'in_progress' || item.phase === 'verifying').length;
  const parts = [];
  if (running) parts.push(`${running} 项进行中`);
  if (upcoming) parts.push(`${upcoming} 项待开始`);
  if (!parts.length) parts.push(`共 ${items.length} 项已结束`);
  return `计划维护已更新：${parts.join('，')}`;
}

/* ────────────────────────────── 渲染 ────────────────────────────── */

/**
 * 排序：进行中/验证中 → 待开始（按开始时间升序）→ 已完成（按结束时间倒序）。
 * 用户先关心「正在影响我的」和「马上要来的」，历史折叠到最后。
 */
function compareCards(a, b) {
  const rank = { in_progress: 0, verifying: 1, scheduled: 2, completed: 3 };
  const ra = rank[a.phase] ?? 2;
  const rb = rank[b.phase] ?? 2;
  if (ra !== rb) return ra - rb;
  if (ra === 3) return (b.window.end || 0) - (a.window.end || 0);
  return (a.window.start || 0) - (b.window.start || 0);
}

function renderList(items) {
  if (!rootEl) return 0;

  const sorted = items.slice().sort(compareCards);

  stopTicking();
  tickNodes = [];
  clear(rootEl);
  lastItems = sorted;
  lastRenderAt = Date.now();

  if (!sorted.length) {
    rootEl.appendChild(emptyState());
    announce(describe([]));
    return 0;
  }

  const fragment = document.createDocumentFragment();
  sorted.forEach((maint, index) => fragment.appendChild(buildMaintenanceCard(maint, index)));
  rootEl.appendChild(fragment);

  // 全部已完成时没必要每 15s 空转
  if (tickNodes.some((node) => node.card.phase !== 'completed')) startTicking();

  announce(describe(sorted));
  return sorted.length;
}

function renderLoading() {
  // 页面 HTML 自带骨架屏（.status-skeleton）时保留它：那是设计好的首屏占位，
  // 用一行文字把它顶掉反而更差。只有容器空着才补提示。
  if (!rootEl || rootEl.firstChild) return;
  rootEl.appendChild(noteLine('loader-circle', '正在加载计划维护…'));
}

function renderError(error) {
  if (!rootEl) return;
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
  clear(rootEl);
  rootEl.appendChild(noteLine('alert-triangle', `计划维护获取失败：${message}`, { error: true, action: retry }));
  announce(`计划维护获取失败：${message}`);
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

function load({ force = false } = {}) {
  if (loadPromise) {
    // 已有请求在飞：普通调用复用；强制刷新（用户点了重试）在它结束后补一次，
    // 否则这次点击会被静默吞掉，用户看到的是「点了没反应」
    if (!force) return loadPromise;
    return loadPromise.catch(() => null).then(() => load({ force: true }));
  }

  const task = (async () => {
    try {
      const result = await api.status.incidents(
        { limit: FETCH_LIMIT, status: 'all' },
        { cacheMs: 0, force },
      );
      loaded = true;
      const items = normalizePayload(result);
      renderList(items || []);
      return result;
    } catch (error) {
      if (error && error.code === 'GATE_NOT_READY') {
        maintLog.debug('计划维护等待闸机就绪');
        return null;
      }
      maintLog.warn(`计划维护获取失败: ${error && error.code} ${error && error.message}`);
      renderError(error);
      throw error;
    } finally {
      if (loadPromise === task) loadPromise = null;
    }
  })();

  loadPromise = task;
  // 页面可能不接这个 Promise（例如重试按钮自己吞掉失败），这里兜一下避免 unhandledrejection
  task.catch(() => {});
  return task;
}

/* ────────────────────────────── 总线 ────────────────────────────── */

function onStatusUpdated(payload) {
  const data = payload && typeof payload === 'object' ? payload : store.get('status');
  if (!data) return;
  const items = normalizePayload(data);
  // null = 这份载荷里根本没有维护数据（例如只推了活动事件），保持现状而不是清空列表
  if (items === null) return;
  cancelScheduledLoad();
  loaded = true;
  renderList(items);
}

function onGateReady() {
  if (loaded || loadTimer) return;
  void load();
}

/* ────────────────────────────── 公开 API ────────────────────────────── */

function resolveContainer(explicit, contextRoots = []) {
  const direct = asElement(explicit);
  if (direct) return direct;

  for (const root of contextRoots) {
    const el = asElement(root);
    if (!el) continue;
    if (typeof el.matches === 'function' && CONTAINER_SELECTORS.some((sel) => el.matches(sel))) return el;
    const inner = typeof el.querySelector === 'function' ? el.querySelector(CONTAINER_SELECTORS.join(',')) : null;
    if (inner) return inner;
  }

  for (const selector of CONTAINER_SELECTORS) {
    const found = document.querySelector(selector);
    if (found) return found;
  }
  return null;
}

/** 把「元素 / 选择器 / 其它」收敛成元素，非元素返回 null */
function asElement(value) {
  if (!value) return null;
  if (typeof value === 'string') return document.querySelector(value);
  return value.nodeType === 1 ? value : null;
}

/**
 * 渲染计划维护列表（严格只接受数组）。
 * @param {Object[]} list docs/API.md §2.3 口径的维护条目
 * @returns {number} 实际渲染的卡片数
 */
export function renderScheduled(list) {
  return renderList(normalizeList(list));
}

/**
 * 渲染计划维护，入参更宽松：数组、{ scheduledMaintenances }、{ incidents }、
 * 统一响应包 { ok, data } 都能吃。载荷里没有维护数据时渲染空态并返回 0。
 * @returns {number}
 */
export function renderMaintenance(data) {
  return renderList(normalizePayload(data) || []);
}

/**
 * 接管计划维护区块。幂等：重复调用返回同一个控制器。
 *
 * 两种接法（status-app.js 用第一种：它拉 summary 后广播 EVT.STATUS_UPDATED，
 * 载荷里自带 scheduledMaintenances，本模块不必再请求）：
 *   1. initMaintenance({ autofetch: false }) —— 只渲染；
 *   2. initMaintenance()                    —— 自己取一份事件列表兜底。
 *
 * @param {{container?:HTMLElement|string, root?:HTMLElement, els?:any, autofetch?:boolean}} [options]
 * @returns {null|{id:string, el:()=>HTMLElement|null, render:(list:any)=>number, refresh:()=>Promise<any>,
 *   pause:()=>void, resume:()=>void, destroy:()=>void}}
 *   页面没有该区块时返回 null —— 并非所有页面都要展示维护计划，不该因此抛错。
 */
export function initMaintenance(options = {}) {
  if (typeof document === 'undefined') return null;
  if (controller) return controller;
  const opts = options && typeof options === 'object' ? options : {};

  const contextRoots = [opts.container, opts.root, ...(Array.isArray(opts.els) ? opts.els : [])].filter(Boolean);
  rootEl = resolveContainer(opts.container, contextRoots);
  if (!rootEl) {
    maintLog.warn('未找到 #scheduled-maintenance，计划维护区块未接管');
    return null;
  }

  unsubs.push(bus.on(EVT.STATUS_UPDATED, onStatusUpdated));
  unsubs.push(bus.on(EVT.GATE_READY, onGateReady));

  const snapshot = readSnapshot();
  if (snapshot) {
    loaded = true;
    renderList(snapshot);
  } else {
    renderLoading();
  }

  if (opts.autofetch !== false && !loaded) scheduleLoad();

  controller = {
    id: 'maintenance',
    el: () => rootEl,
    render: renderMaintenance,
    // 数据还新鲜时直接返回上一份结果，不为了「刷新」两个字白打一次接口
    refresh: () => (Date.now() - lastRenderAt < MIN_REFRESH_MS && lastItems
      ? Promise.resolve(lastItems)
      : load({ force: true })),
    // 标签页隐藏时停掉倒计时：没人看的时候每 15s 改一次文本毫无意义
    pause: () => stopTicking(),
    resume: () => {
      if (tickNodes.some((node) => node.card.phase !== 'completed')) {
        refreshTicks();
        startTicking();
      }
    },
    destroy: destroyMaintenance,
  };
  return controller;
}

/** 卸载：退订、停表、清掉自己渲染的节点（不碰容器以外的 DOM） */
export function destroyMaintenance() {
  cancelScheduledLoad();
  stopTicking();
  for (const off of unsubs.splice(0)) {
    try { off(); } catch { /* 退订失败不阻断清理流程 */ }
  }
  if (rootEl) clear(rootEl);
  if (liveEl) {
    liveEl.remove();
    liveEl = null;
  }
  tickNodes = [];
  lastItems = null;
  lastRenderAt = 0;
  rootEl = null;
  controller = null;
  loaded = false;
  loadPromise = null;
}

/** 手动刷新（页面上的刷新按钮 / 调试面板） */
export function refreshMaintenance() {
  return load({ force: true });
}

export default {
  initMaintenance,
  destroyMaintenance,
  refreshMaintenance,
  renderScheduled,
  renderMaintenance,
};
