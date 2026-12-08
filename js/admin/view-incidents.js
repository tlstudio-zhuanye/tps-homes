// @module admin/view-incidents
// @depends core/api,core/bus,core/dom,core/format,core/icons,core/log,core/ui,core/utils,admin/view-support
//
// 后台「事件管理」视图：进行中 / 已解决两个列表、新建事件、追加进展更新、标记已解决、时间线预览。
//
// 五条实现取舍（为什么这么写）：
//  1. 列表用卡片而不是表格：事件正文是长文本，表格列会被撑爆；但外框仍复用 .data-grid 的
//     工具条与滚动容器，视觉与其他后台页保持同一套皮肤。
//  2. 写入只有两条路径：demo 模式 → 本地镜像（core/storage 持久化，docs/STATUS-MODEL.md §8
//     要求 demo 下发布/删除不发请求）；否则 → /admin/incidents。两条路径都会给出明确的提示文案，
//     绝不在「没真正发出去」时告诉用户已发布。
//  3. 组件多选允许手填 ID：/admin/components 未上线时清单是空的，而事件必须能挂到组件上。
//     手填值按 slug 规则校验，不猜任何文档里没有出现过的名字。
//  4. 展开/收起时间线只切 hidden，不重建 DOM：否则用户刚敲了一半的更新正文会被冲掉。
//  5. 重建列表前记录 data-focus-key，重建后还回去：否则每次发布后键盘用户都会被踢回 <body>。

import { api } from '../core/api.js';
import { bus, EVT } from '../core/bus.js';
import { h, clear } from '../core/dom.js';
import { dateTime, duration, relative } from '../core/format.js';
import { icon } from '../core/icons.js';
import { log } from '../core/log.js';
import { confirm, tabs as createTabs, toast } from '../core/ui.js';
import { demoMode, field, loadCollection, newId, saveCollection, upsertItem } from './view-support.js';

const incLog = log.child('admin-incidents');

/* ────────────────────────────── 常量 ────────────────────────────── */

const COLLECTION = 'incidents';
const MAX_ITEMS = 200;
const TITLE_MAX = 120;
const BODY_MAX = 2000;
/** 组件 slug 规则：与 docs/STATUS-MODEL.md §2 的示例（mc-main / api-gateway）一致 */
const SLUG_RE = /^[a-z0-9][a-z0-9-]{0,63}$/i;
const LOCAL_AUTHOR = '运维组';

/** 事件状态枚举（docs/API.md §2.3）。tone 对应 overlays.css 的 .timeline-item 圆点配色类 */
const STATUS_META = Object.freeze({
  investigating: { text: '调查中', badge: 'badge-danger', icon: 'search', tone: 'is-down' },
  identified: { text: '已定位', badge: 'badge-warn', icon: 'alert-circle', tone: 'is-degraded' },
  monitoring: { text: '观察中', badge: 'badge-brand', icon: 'eye', tone: 'is-warn' },
  resolved: { text: '已恢复', badge: 'badge-success', icon: 'check-circle', tone: 'is-ok' },
  scheduled: { text: '已计划', badge: 'badge-info', icon: 'calendar', tone: 'is-maint' },
  in_progress: { text: '进行中', badge: 'badge-warn', icon: 'wrench', tone: 'is-warn' },
  verifying: { text: '验证中', badge: 'badge-brand', icon: 'loader-circle', tone: 'is-maint' },
  completed: { text: '已完成', badge: 'badge-success', icon: 'check-circle', tone: 'is-ok' },
});

/** 影响等级枚举（docs/API.md §2.3） */
const IMPACT_META = Object.freeze({
  none: { text: '无影响', badge: '' },
  minor: { text: '轻微', badge: 'badge-warn' },
  major: { text: '重大', badge: 'badge-danger' },
  critical: { text: '严重', badge: 'badge-danger' },
  maintenance: { text: '计划维护', badge: 'badge-info' },
});

/** 新建时可选的状态：终态（resolved/completed）只能通过「标记已解决」进入 */
const CREATE_STATUSES = Object.freeze(['investigating', 'identified', 'monitoring', 'scheduled', 'in_progress']);
/** 追加更新时可选的状态：全量枚举，允许直接收尾 */
const UPDATE_STATUSES = Object.freeze(Object.keys(STATUS_META));
/** 终态集合：判定「已解决」用，docs/STATUS-MODEL.md §7 */
const TERMINAL_STATUS = new Set(['resolved', 'completed']);

/**
 * 组件清单兜底：只收录契约文档里明确出现过的 slug
 * （components.json 的 mc-cn2 / mc-edge / mc-jd / api-gateway）。
 * 宁可只给几个真名字，也不编造可能对不上的 id。
 */
const FALLBACK_COMPONENTS = Object.freeze([
  { id: 'mc-cn2', name: '美国 CN2 GIA' },
  { id: 'mc-edge', name: '移动线路' },
  { id: 'mc-jd', name: '京东云 BGP' },
  { id: 'api-gateway', name: 'API 网关' },
]);

/* ────────────────────────────── 模块状态 ────────────────────────────── */

/**
 * @typedef {Object} IncidentCtx
 * @property {HTMLElement} root
 * @property {HTMLElement} host
 * @property {Array<() => void>} offs
 * @property {Object<string, HTMLElement>} els
 * @property {Object<string, any>} fields
 * @property {any} tabsCtl
 * @property {Array<any>} list
 * @property {Array<{id:string,name:string}>} components
 * @property {'server'|'local'} source
 * @property {boolean} loading
 * @property {Error|null} error
 * @property {Set<string>} expanded
 * @property {string} pendingFocus
 */

/** @type {IncidentCtx|null} */
let ctx = null;

/* ────────────────────────────── 小工具 ────────────────────────────── */

function safeDomId(value) {
  return String(value ?? '').replace(/[^\w-]/g, '-').replace(/-+/g, '-').replace(/^-|-$/g, '') || 'x';
}

function toTs(value) {
  if (value === undefined || value === null || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function statusOf(value) {
  const raw = String(value ?? '').trim();
  return Object.prototype.hasOwnProperty.call(STATUS_META, raw) ? raw : 'investigating';
}

function impactOf(value) {
  const raw = String(value ?? '').trim();
  return Object.prototype.hasOwnProperty.call(IMPACT_META, raw) ? raw : 'minor';
}

function isResolved(incident) {
  return TERMINAL_STATUS.has(incident.status) || incident.resolvedAt > 0;
}

function lastUpdateAt(incident) {
  let max = incident.startedAt || 0;
  for (const update of incident.updates) if (update.at > max) max = update.at;
  return max;
}

function gateReady() {
  try { return api.getGateState().ready === true; } catch { return false; }
}

/** demo 模式下一切写入都留在本地，绝不影响服务端 */
function localWrites() {
  return demoMode();
}

/* ────────────────────────────── 归一化 ────────────────────────────── */

function normalizeUpdates(raw) {
  const list = Array.isArray(raw) ? raw : [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const at = toTs(item.at ?? item.createdAt ?? item.time ?? item.ts);
    const body = String(item.body ?? item.message ?? item.text ?? item.content ?? '').trim();
    if (!at && !body) continue;
    out.push({
      at,
      status: item.status ? statusOf(item.status) : '',
      body,
      author: String(item.author ?? item.by ?? '').trim(),
    });
  }
  // 时间线按时间升序保存，渲染时再倒序：这样「追加」永远是 push，不会插错位置
  return out.sort((a, b) => a.at - b.at);
}

function normalizeIncident(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const title = String(raw.title ?? raw.name ?? '').trim();
  if (!title) return null;
  const componentsRaw = Array.isArray(raw.affectedComponents)
    ? raw.affectedComponents
    : (Array.isArray(raw.components) ? raw.components : []);
  const affectedComponents = componentsRaw
    .map((item) => (typeof item === 'string' ? item : String(item && (item.id ?? item.slug ?? ''))))
    .map((item) => item.trim())
    .filter(Boolean);

  return {
    id: String(raw.id ?? raw.incidentId ?? raw.slug ?? '').trim() || `local-${index}`,
    title,
    status: statusOf(raw.status),
    impact: impactOf(raw.impact),
    affectedComponents: Array.from(new Set(affectedComponents)),
    startedAt: toTs(raw.startedAt ?? raw.startAt ?? raw.createdAt),
    resolvedAt: toTs(raw.resolvedAt ?? raw.endAt ?? raw.endedAt),
    updates: normalizeUpdates(raw.updates),
    demo: raw.demo === true,
  };
}

/** 接口返回可能是 {incidents,total} / {items} / 数组，全部收敛成数组 */
function extractIncidents(payload) {
  if (Array.isArray(payload)) return payload;
  if (!payload || typeof payload !== 'object') return [];
  for (const key of ['incidents', 'items', 'list', 'data']) {
    const value = payload[key];
    if (Array.isArray(value)) return value;
    if (value && typeof value === 'object' && Array.isArray(value.incidents)) return value.incidents;
  }
  return [];
}

/** 组件清单同样可能被包成 groups / components / items 三种形状 */
function flattenComponents(payload) {
  const out = [];
  const seen = new Set();

  const push = (raw, group) => {
    if (!raw) return;
    if (typeof raw === 'string') {
      const id = raw.trim();
      if (!id || seen.has(id)) return;
      seen.add(id);
      out.push({ id, name: id, group: group || '' });
      return;
    }
    if (typeof raw !== 'object') return;
    const id = String(raw.id ?? raw.slug ?? raw.key ?? '').trim();
    if (!id || seen.has(id)) return;
    seen.add(id);
    out.push({
      id,
      name: String(raw.name ?? raw.label ?? id).trim() || id,
      group: String(raw.group ?? group ?? '').trim(),
    });
  };

  const walk = (value, group) => {
    if (Array.isArray(value)) { value.forEach((item) => walk(item, group)); return; }
    if (!value || typeof value !== 'object') return;
    if (Array.isArray(value.groups)) { value.groups.forEach((item) => walk(item, group)); return; }
    if (Array.isArray(value.components)) {
      const name = String(value.name ?? value.id ?? group ?? '').trim();
      value.components.forEach((item) => push(item, name));
      return;
    }
    if (Array.isArray(value.items)) { value.items.forEach((item) => walk(item, group)); return; }
    push(value, group);
  };

  walk(payload, '');
  return out;
}

/* ────────────────────────────── 本地镜像 ────────────────────────────── */

function readLocal() {
  return loadCollection(COLLECTION, { max: MAX_ITEMS })
    .map((raw, index) => normalizeIncident(raw, index))
    .filter(Boolean);
}

/** 离线快照：只在 demo 模式且本地为空时播种，带 demo 标记，界面上会明确写「离线快照」 */
function seedLocal() {
  const now = Date.now();
  const HOUR = 3600000;
  const seed = [
    {
      id: 'inc_demo_zz',
      title: '美国 CN2 GIA 线路抖动',
      status: 'monitoring',
      impact: 'minor',
      affectedComponents: ['mc-cn2'],
      startedAt: now - 2 * HOUR,
      resolvedAt: 0,
      updates: [
        { at: now - 2 * HOUR, status: 'investigating', body: '监控发现美国线路延迟升高，正在排查上游线路。', author: LOCAL_AUTHOR },
        { at: now - 95 * 60000, status: 'identified', body: '定位为上游运营商链路抖动，已联系机房切换备用线路。', author: LOCAL_AUTHOR },
        { at: now - 40 * 60000, status: 'monitoring', body: '备用线路已生效，延迟恢复正常，继续观察 30 分钟。', author: LOCAL_AUTHOR },
      ],
      demo: true,
    },
    {
      id: 'inc_demo_main',
      title: '主服线例行维护',
      status: 'scheduled',
      impact: 'maintenance',
      affectedComponents: ['mc-cn2'],
      startedAt: now - 6 * HOUR,
      resolvedAt: 0,
      updates: [
        { at: now - 6 * HOUR, status: 'scheduled', body: '今晚 23:00 起对主服线做存档压缩，预计 20 分钟，期间可能短暂断线。', author: LOCAL_AUTHOR },
      ],
      demo: true,
    },
    {
      id: 'inc_demo_gateway',
      title: 'API 网关 502 已恢复',
      status: 'resolved',
      impact: 'major',
      affectedComponents: ['api-gateway'],
      startedAt: now - 26 * HOUR,
      resolvedAt: now - 24 * HOUR,
      updates: [
        { at: now - 26 * HOUR, status: 'investigating', body: '部分用户反馈 API 返回 502，正在确认影响范围。', author: LOCAL_AUTHOR },
        { at: now - 25 * HOUR, status: 'identified', body: '上游进程崩溃导致，已拉起进程并补上健康检查。', author: LOCAL_AUTHOR },
        { at: now - 24 * HOUR, status: 'resolved', body: '服务恢复，错误率回到 0，事件关闭。', author: LOCAL_AUTHOR },
      ],
      demo: true,
    },
  ];
  saveCollection(COLLECTION, seed, { max: MAX_ITEMS });
  return seed.map((raw, index) => normalizeIncident(raw, index)).filter(Boolean);
}

function localUpdate(incident, status, body) {
  const now = Date.now();
  const next = {
    ...incident,
    status,
    resolvedAt: TERMINAL_STATUS.has(status) ? (incident.resolvedAt || now) : incident.resolvedAt,
    updates: [...incident.updates, { at: now, status, body, author: LOCAL_AUTHOR }],
    demo: true,
  };
  upsertItem(COLLECTION, next, { max: MAX_ITEMS });
  return next;
}

function localCreate(values) {
  const now = Date.now();
  const incident = {
    id: newId('inc_local'),
    title: values.title,
    status: values.status,
    impact: values.impact,
    affectedComponents: values.components,
    startedAt: now,
    resolvedAt: TERMINAL_STATUS.has(values.status) ? now : 0,
    updates: [{ at: now, status: values.status, body: values.body, author: LOCAL_AUTHOR }],
    demo: true,
  };
  upsertItem(COLLECTION, incident, { max: MAX_ITEMS });
  return incident;
}

/* ────────────────────────────── 视觉小件 ────────────────────────────── */

function badge(text, variant = '', iconName = '') {
  return h('span', { class: variant ? `badge ${variant}` : 'badge' }, [
    iconName ? icon(iconName, { size: 12 }) : null,
    text,
  ]);
}

function metaItem(iconName, text) {
  return h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } }, [
    icon(iconName, { size: 13 }),
    text,
  ]);
}

function emptyState({ iconName, title, desc }) {
  return h('div', { class: 'empty-state' }, [
    h('span', { class: 'empty-state-icon' }, [icon(iconName, { size: 28 })]),
    h('p', { class: 'empty-state-title', text: title }),
    desc ? h('p', { class: 'empty-state-desc', text: desc }) : null,
  ]);
}

function componentLabel(id) {
  if (!ctx) return id;
  const hit = ctx.components.find((item) => item.id === id);
  return hit && hit.name && hit.name !== hit.id ? `${hit.name}（${id}）` : id;
}

/* ────────────────────────────── 骨架 ────────────────────────────── */

function buildSkeleton() {
  const { root } = ctx;

  const refreshBtn = h('button', {
    class: 'btn btn-outline btn-sm',
    type: 'button',
    'data-role': 'refresh',
    onclick: () => { loadAll({ force: true }); },
  }, [icon('refresh-cw', { size: 16 }), '刷新']);

  const header = h('div', { class: 'admin-page-header' }, [
    h('div', { class: 'admin-page-header__main' }, [
      h('p', { class: 'admin-page-header__eyebrow', text: '运营' }),
      h('h1', { class: 'admin-page-header__title', text: '事件管理' }),
      h('p', {
        class: 'admin-page-header__desc',
        text: '发布服务事件与进展更新。状态页「最近事件」会在下一次轮询（≤30 秒）后同步。',
      }),
    ]),
    h('div', { class: 'admin-page-header__actions' }, [refreshBtn]),
  ]);

  const sourceNote = h('div', { 'data-role': 'source-note' });
  const live = h('p', { class: 'sr-only', 'aria-live': 'polite', 'data-role': 'live' });

  /* ---- 列表卡：tab 条 + 两个面板 ---- */
  const countActive = h('span', { class: 'badge', 'data-role': 'count-active', text: '0' });
  const countResolved = h('span', { class: 'badge', 'data-role': 'count-resolved', text: '0' });
  const countTotal = h('span', { class: 'data-grid__count', 'data-role': 'count-total', text: '' });

  const tabActive = h('button', {
    class: 'tab', type: 'button', role: 'tab', id: 'inc-tab-active',
    'aria-controls': 'inc-panel-active', 'aria-selected': 'true', 'data-tab': 'active',
  }, ['进行中 ', countActive]);
  const tabResolved = h('button', {
    class: 'tab', type: 'button', role: 'tab', id: 'inc-tab-resolved',
    'aria-controls': 'inc-panel-resolved', 'aria-selected': 'false', 'data-tab': 'resolved',
  }, ['已解决 ', countResolved]);

  const tablist = h('div', { class: 'tabs', role: 'tablist', 'aria-label': '事件分组' }, [tabActive, tabResolved]);

  const listBody = (id, labelledBy) => h('div', {
    class: 'tab-panel', role: 'tabpanel', id, 'aria-labelledby': labelledBy,
  }, [
    h('div', {
      'data-role': 'panel-host',
      style: { display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)', padding: 'var(--sp-4)' },
    }),
  ]);

  const panelActive = listBody('inc-panel-active', 'inc-tab-active');
  const panelResolved = listBody('inc-panel-resolved', 'inc-tab-resolved');

  const listCard = h('div', { class: 'data-grid', 'data-role': 'list-card' }, [
    h('div', { class: 'data-grid__toolbar' }, [
      tablist,
      h('div', { class: 'data-grid__filters' }, [countTotal]),
    ]),
    h('div', { class: 'data-grid__scroll' }, [panelActive, panelResolved]),
  ]);

  /* ---- 右侧：新建事件表单 ---- */
  const formCard = buildCreateCard();

  const grid = h('div', { class: 'admin-grid admin-grid--aside' }, [
    h('div', { class: 'admin-section' }, [listCard]),
    h('aside', { class: 'admin-section', 'aria-label': '新建事件' }, [formCard]),
  ]);

  root.appendChild(header);
  root.appendChild(sourceNote);
  root.appendChild(live);
  root.appendChild(grid);

  ctx.els.sourceNote = sourceNote;
  ctx.els.live = live;
  ctx.els.listCard = listCard;
  ctx.els.panelActive = panelActive;
  ctx.els.panelResolved = panelResolved;
  ctx.els.countActive = countActive;
  ctx.els.countResolved = countResolved;
  ctx.els.countTotal = countTotal;
  ctx.els.refreshBtn = refreshBtn;

  ctx.tabsCtl = createTabs(tablist, {
    onChange: ({ value }) => {
      announce(value === 'resolved'
        ? `已切换到已解决事件，共 ${countResolved.textContent} 条`
        : `已切换到进行中事件，共 ${countActive.textContent} 条`);
    },
  });
}

function announce(text) {
  if (!ctx || !ctx.els.live) return;
  ctx.els.live.textContent = String(text ?? '');
}

/* ────────────────────────────── 新建事件表单 ────────────────────────────── */

function buildCreateCard() {
  const titleInput = h('input', {
    class: 'input', type: 'text', maxlength: TITLE_MAX, autocomplete: 'off',
    placeholder: '例：移动线路例行维护',
  });

  const impactSelect = h('select', { class: 'select' },
    Object.entries(IMPACT_META).map(([value, meta]) => h('option', { value, text: meta.text })));
  impactSelect.value = 'minor';

  const statusSelect = h('select', { class: 'select' },
    CREATE_STATUSES.map((value) => h('option', { value, text: STATUS_META[value].text })));
  statusSelect.value = 'investigating';

  const pickerHost = h('div', {
    'data-role': 'component-picker',
    style: { maxHeight: '220px', overflowY: 'auto', paddingRight: 'var(--sp-1)' },
  });

  const extraInput = h('input', {
    class: 'input', type: 'text', autocomplete: 'off',
    placeholder: '可选：mc-cn2, mc-edge（英文逗号或空格分隔）',
  });

  const bodyInput = h('textarea', {
    class: 'textarea', rows: '4', maxlength: BODY_MAX,
    placeholder: '例：今晚 23:00 起对主服线做存档压缩，预计 20 分钟。',
  });

  const titleField = field({
    id: 'inc-create-title', label: '事件标题', required: true, full: true,
    hint: `对用户可见，写清受影响的服务与范围（≤${TITLE_MAX} 字）`,
    control: titleInput,
  });
  const impactField = field({
    id: 'inc-create-impact', label: '影响等级', required: true,
    control: impactSelect,
  });
  const statusField = field({
    id: 'inc-create-status', label: '初始状态', required: true,
    hint: '新建只能从非终态开始；收尾请用「标记已解决」',
    control: statusSelect,
  });
  const componentsField = field({
    id: 'inc-create-components', label: '影响组件', full: true, group: true,
    hint: '不勾选表示整体影响（状态页会显示为全局事件）',
    control: pickerHost,
  });
  const extraField = field({
    id: 'inc-create-extra', label: '额外组件 ID', full: true,
    hint: '组件清单里没有的 id 可以手填，仅允许小写字母、数字与连字符',
    control: extraInput,
  });
  const bodyField = field({
    id: 'inc-create-body', label: '首条更新正文', required: true, full: true,
    hint: `会作为第一条 updates 出现在状态页（≤${BODY_MAX} 字）`,
    control: bodyInput,
  });

  const submitBtn = h('button', { class: 'btn btn-primary', type: 'submit' }, [icon('send', { size: 16 }), '发布事件']);
  const resetBtn = h('button', {
    class: 'btn btn-ghost', type: 'button',
    onclick: () => resetCreateForm(),
  }, [icon('rotate-ccw', { size: 16 }), '重置']);

  const form = h('form', {
    class: 'form-grid',
    novalidate: 'novalidate',
    'aria-label': '新建事件',
    onsubmit: (event) => { event.preventDefault(); createIncident(); },
  }, [
    h('div', { class: 'form-grid__legend' }, [
      '新建事件',
      h('span', { class: 'form-grid__legend-desc', text: '发布后立即出现在「进行中」列表' }),
    ]),
    titleField.el,
    impactField.el,
    statusField.el,
    componentsField.el,
    extraField.el,
    bodyField.el,
    h('div', { class: 'form-grid__actions' }, [
      h('span', { class: 'form-grid__actions-hint', text: '写入 /admin/incidents' }),
      resetBtn,
      submitBtn,
    ]),
  ]);

  ctx.fields = {
    title: titleField,
    impact: impactField,
    status: statusField,
    components: componentsField,
    extra: extraField,
    body: bodyField,
  };
  ctx.els.pickerHost = pickerHost;
  ctx.els.createSubmit = submitBtn;

  return h('div', { class: 'card' }, [
    h('div', { class: 'card-header' }, [
      h('h2', { style: { margin: '0', fontSize: 'var(--fs-md)' }, text: '发布新事件' }),
    ]),
    h('div', { class: 'card-body' }, [form]),
  ]);
}

/* ────────────────────────────── 组件选择器 ────────────────────────────── */

function readPickerSelection() {
  if (!ctx || !ctx.els.pickerHost) return [];
  return Array.from(ctx.els.pickerHost.querySelectorAll('[data-role="component-checkbox"]'))
    .filter((input) => input.checked)
    .map((input) => input.value);
}

function renderPicker() {
  if (!ctx || !ctx.els.pickerHost) return;
  const host = ctx.els.pickerHost;
  const previous = readPickerSelection();
  clear(host);

  if (!ctx.components.length) {
    host.appendChild(h('p', {
      class: 'field-hint',
      text: '组件清单尚未加载，可在下方「额外组件 ID」手填（如 mc-main）。',
    }));
    return;
  }

  const grid = h('div', {
    style: {
      display: 'grid',
      gridTemplateColumns: 'repeat(auto-fill, minmax(min(100%, 200px), 1fr))',
      gap: '0 var(--sp-2)',
    },
  });

  for (const comp of ctx.components) {
    const input = h('input', {
      class: 'checkbox', type: 'checkbox', value: comp.id, 'data-role': 'component-checkbox',
    });
    input.checked = previous.includes(comp.id);
    const label = comp.name && comp.name !== comp.id ? `${comp.name}（${comp.id}）` : comp.id;
    grid.appendChild(h('label', { class: 'check' }, [input, h('span', { text: label })]));
  }

  host.appendChild(grid);
}

function deriveComponentsFromIncidents() {
  const seen = new Map();
  for (const comp of FALLBACK_COMPONENTS) seen.set(comp.id, { id: comp.id, name: comp.name });
  for (const incident of ctx ? ctx.list : []) {
    for (const id of incident.affectedComponents) if (!seen.has(id)) seen.set(id, { id, name: id });
  }
  return Array.from(seen.values());
}

/* ────────────────────────────── 渲染 ────────────────────────────── */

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
      `${reason}。闸机就绪后会自动重新拉取，也可以手动重试。`,
    ]),
    h('button', {
      class: 'btn btn-ghost btn-sm', type: 'button',
      onclick: () => { loadAll({ force: true }); },
    }, [icon('refresh-cw', { size: 14 }), '重试']),
  ]));
}

function renderBusy(busy) {
  if (!ctx) return;
  ctx.els.listCard.setAttribute('aria-busy', busy ? 'true' : 'false');
  if (ctx.els.refreshBtn) ctx.els.refreshBtn.disabled = busy;
}

function renderList() {
  if (!ctx) return;
  const active = [];
  const resolved = [];
  for (const incident of ctx.list) (isResolved(incident) ? resolved : active).push(incident);

  active.sort((a, b) => (lastUpdateAt(b) - lastUpdateAt(a)));
  resolved.sort((a, b) => ((b.resolvedAt || lastUpdateAt(b)) - (a.resolvedAt || lastUpdateAt(a))));

  const focusKey = captureFocusKey();
  renderPanel(ctx.els.panelActive, active, 'active');
  renderPanel(ctx.els.panelResolved, resolved, 'resolved');
  restoreFocus(focusKey);

  ctx.els.countActive.textContent = String(active.length);
  ctx.els.countResolved.textContent = String(resolved.length);
  ctx.els.countTotal.textContent = `共 ${active.length + resolved.length} 条`;
}

function captureFocusKey() {
  const el = document.activeElement;
  if (!(el instanceof Element) || !ctx || !ctx.root.contains(el)) return '';
  const holder = el.closest('[data-focus-key]');
  return holder ? String(holder.getAttribute('data-focus-key') || '') : '';
}

function restoreFocus(key) {
  if (!ctx) return;
  const target = key || ctx.pendingFocus;
  ctx.pendingFocus = '';
  if (!target) return;
  const escaped = target.replace(/["\\]/g, '\\$&');
  const el = ctx.root.querySelector(`[data-focus-key="${escaped}"]`);
  if (el instanceof HTMLElement) requestAnimationFrame(() => el.focus({ preventScroll: true }));
}

function renderPanel(panelEl, list, kind) {
  const host = panelEl.querySelector('[data-role="panel-host"]');
  if (!host) return;
  clear(host);

  if (!list.length) {
    host.appendChild(kind === 'resolved'
      ? emptyState({
        iconName: 'archive',
        title: '还没有已解决的事件',
        desc: '事件在「进行中」里点「标记已解决」后会归档到这里，状态页保留最近 7 天的记录。',
      })
      : emptyState({
        iconName: 'check-circle',
        title: '当前没有进行中的事件',
        desc: '一切正常。需要对外通告时，用右侧表单发布一条事件。',
      }));
    return;
  }

  for (const incident of list) host.appendChild(incidentCard(incident));
}

function incidentCard(incident) {
  const resolved = isResolved(incident);
  const statusMeta = STATUS_META[incident.status] || STATUS_META.investigating;
  const impactMeta = IMPACT_META[incident.impact] || IMPACT_META.minor;
  const domId = safeDomId(incident.id);
  const titleId = `inc-${domId}-title`;
  const detailId = `inc-${domId}-detail`;
  const open = ctx.expanded.has(incident.id);

  const titleEl = h('h3', {
    id: titleId,
    // 标题可被程序聚焦，但不能进入 Tab 序列：用 -1 而不是 0
    tabindex: '-1',
    'data-focus-key': `${incident.id}:title`,
    style: {
      margin: '0',
      fontSize: 'var(--fs-md)',
      fontWeight: 'var(--fw-semibold)',
      lineHeight: 'var(--lh-snug)',
      color: 'var(--text-strong)',
      overflowWrap: 'anywhere',
    },
    text: incident.title,
  });

  const badges = h('div', {
    style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--sp-1)' },
  }, [
    badge(statusMeta.text, statusMeta.badge, statusMeta.icon),
    impactMeta.text ? badge(impactMeta.text, impactMeta.badge) : null,
    resolved ? badge(`恢复于 ${dateTime(incident.resolvedAt || lastUpdateAt(incident))}`, 'badge-success') : null,
  ]);

  /* ---- 元信息 ---- */
  const metaRow = h('div', {
    style: {
      display: 'flex',
      flexWrap: 'wrap',
      alignItems: 'center',
      gap: 'var(--sp-1) var(--sp-3)',
      fontSize: 'var(--fs-xs)',
      color: 'var(--text-subtle)',
    },
  }, [
    metaItem('clock', incident.startedAt ? `开始于 ${dateTime(incident.startedAt)}` : '开始时间未知'),
    incident.startedAt
      ? metaItem('activity', resolved
        ? `持续 ${duration((incident.resolvedAt || lastUpdateAt(incident)) - incident.startedAt)}`
        : `已持续 ${duration(Date.now() - incident.startedAt)}`)
      : null,
    metaItem('refresh-cw', `最近更新 ${relative(lastUpdateAt(incident))}`),
    metaItem('message-square', `更新 ${incident.updates.length} 条`),
  ]);

  /* ---- 影响组件 ---- */
  const componentRow = incident.affectedComponents.length
    ? h('ul', {
      'aria-label': '影响组件',
      style: {
        display: 'flex', flexWrap: 'wrap', gap: 'var(--sp-1)',
        margin: 'var(--sp-2) 0 0', padding: '0', listStyle: 'none',
      },
    }, incident.affectedComponents.map((id) => h('li', { class: 'tag', text: componentLabel(id) })))
    : h('p', {
      style: { margin: 'var(--sp-2) 0 0', fontSize: 'var(--fs-xs)', color: 'var(--text-subtle)' },
      text: '未指定受影响组件（状态页会按整体影响展示）',
    });

  /* ---- 详情区：时间线 + 追加更新表单 ---- */
  const detailEl = h('div', { id: detailId, hidden: !open });

  const timelineBlock = h('div', { style: { marginTop: 'var(--sp-4)' } }, [
    h('p', {
      style: {
        margin: '0 0 var(--sp-2)', fontSize: 'var(--fs-xs)',
        fontWeight: 'var(--fw-semibold)', letterSpacing: 'var(--tracking-wide)',
        color: 'var(--text-subtle)', textTransform: 'uppercase',
      },
      text: '时间线预览',
    }),
    incidentTimeline(incident),
  ]);

  detailEl.appendChild(timelineBlock);
  detailEl.appendChild(incidentUpdateForm(incident));

  /* ---- 操作按钮 ---- */
  const toggleLabel = h('span', { 'data-role': 'toggle-label', text: open ? '收起时间线' : '时间线预览' });
  const toggleBtn = h('button', {
    class: 'btn btn-ghost btn-sm', type: 'button',
    'data-focus-key': `${incident.id}:toggle`,
    'aria-expanded': open ? 'true' : 'false',
    'aria-controls': detailId,
    onclick: () => { setDetailOpen(incident, toggleBtn, detailEl, detailEl.hidden, { focusField: false }); },
  }, [icon('list', { size: 16 }), toggleLabel]);

  const actions = [toggleBtn];

  if (!resolved) {
    actions.push(h('button', {
      class: 'btn btn-outline btn-sm', type: 'button',
      'data-focus-key': `${incident.id}:update`,
      onclick: () => { setDetailOpen(incident, toggleBtn, detailEl, true, { focusField: true }); },
    }, [icon('edit-3', { size: 16 }), '追加更新']));

    actions.push(h('button', {
      class: 'btn btn-outline btn-sm', type: 'button',
      'data-focus-key': `${incident.id}:resolve`,
      onclick: () => { resolveIncident(incident); },
    }, [icon('check-circle', { size: 16 }), '标记已解决']));
  } else {
    actions.push(h('button', {
      class: 'btn btn-ghost btn-sm', type: 'button',
      'data-focus-key': `${incident.id}:update`,
      onclick: () => { setDetailOpen(incident, toggleBtn, detailEl, true, { focusField: true }); },
    }, [icon('plus', { size: 16 }), '补充说明']));
  }

  // 删除：清理误报 / 离线快照。与「标记已解决」语义不同（那条会留在历史里），
  // 所以永远放在最后、用危险色，并且必须二次确认。
  actions.push(h('button', {
    class: 'btn btn-danger btn-sm', type: 'button',
    'data-focus-key': `${incident.id}:delete`,
    'data-role': 'delete-incident',
    title: '永久删除这条事件（不影响组件状态）',
    onclick: () => { deleteIncident(incident); },
  }, [icon('trash-2', { size: 16 }), '删除事件']));

  return h('article', {
    class: 'card',
    'data-incident-id': incident.id,
    'aria-labelledby': titleId,
    style: { boxShadow: 'none' },
  }, [
    h('div', { class: 'card-header' }, [
      h('div', {
        style: { display: 'flex', flexDirection: 'column', gap: 'var(--sp-1)', minWidth: '0', flex: '1 1 240px' },
      }, [titleEl, badges]),
      h('div', {
        style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--sp-1)' },
      }, actions),
    ]),
    h('div', { class: 'card-body' }, [metaRow, componentRow, detailEl]),
  ]);
}

function setDetailOpen(incident, toggleBtn, detailEl, open, { focusField = false } = {}) {
  detailEl.hidden = !open;
  toggleBtn.setAttribute('aria-expanded', open ? 'true' : 'false');
  const label = toggleBtn.querySelector('[data-role="toggle-label"]');
  if (label) label.textContent = open ? '收起时间线' : '时间线预览';
  if (open) ctx.expanded.add(incident.id);
  else ctx.expanded.delete(incident.id);
  if (!open || !focusField) return;
  const textarea = detailEl.querySelector('[data-role="update-body"]');
  if (textarea instanceof HTMLElement) requestAnimationFrame(() => textarea.focus({ preventScroll: true }));
}

function incidentTimeline(incident) {
  const updates = incident.updates.slice().sort((a, b) => b.at - a.at);
  if (!updates.length) {
    return h('p', {
      style: { margin: '0', fontSize: 'var(--fs-sm)', color: 'var(--text-muted)' },
      text: '这条事件还没有任何更新记录。',
    });
  }

  const list = h('ol', { class: 'timeline timeline--compact' });
  updates.forEach((update, index) => {
    const meta = update.status ? STATUS_META[update.status] : null;
    const classes = ['timeline-item'];
    if (meta && meta.tone) classes.push(meta.tone);
    // 只有「未解决事件的最新一条」才脉冲：已解决的再闪会让人误以为还在处理
    if (index === 0 && !isResolved(incident)) classes.push('is-live');

    list.appendChild(h('li', { class: classes.join(' ') }, [
      h('div', { class: 'timeline-head' }, [
        h('p', { class: 'timeline-title', text: meta ? meta.text : '进展更新' }),
        h('time', { class: 'timeline-time', text: update.at ? dateTime(update.at) : '时间未知' }),
      ]),
      update.body ? h('p', { class: 'timeline-body', text: update.body }) : null,
      update.author ? h('div', { class: 'timeline-meta' }, [h('span', { class: 'timeline-tag', text: update.author })]) : null,
    ]));
  });
  return list;
}

function incidentUpdateForm(incident) {
  const domId = safeDomId(incident.id);
  const statusSelect = h('select', { class: 'select', 'data-role': 'update-status' },
    UPDATE_STATUSES.map((value) => h('option', { value, text: STATUS_META[value].text })));
  statusSelect.value = incident.status;

  const bodyInput = h('textarea', {
    class: 'textarea', rows: '3', maxlength: BODY_MAX, 'data-role': 'update-body',
    placeholder: '例：已切换到备用线路，延迟恢复正常，继续观察。',
  });

  const statusField = field({
    id: `inc-${domId}-upd-status`, label: '新状态', required: true, control: statusSelect,
  });
  const bodyField = field({
    id: `inc-${domId}-upd-body`, label: '更新正文', required: true, full: true,
    hint: '以「运维组」身份追加到状态页时间线',
    control: bodyInput,
  });

  const submitBtn = h('button', { class: 'btn btn-primary btn-sm', type: 'submit' }, [icon('send', { size: 16 }), '发布更新']);

  return h('form', {
    class: 'form-grid',
    novalidate: 'novalidate',
    'aria-label': `为「${incident.title}」追加更新`,
    style: { marginTop: 'var(--sp-4)', paddingTop: 'var(--sp-3)', borderTop: '1px solid var(--border-subtle)' },
    onsubmit: (event) => {
      event.preventDefault();
      submitUpdate(incident, { statusSelect, bodyInput, statusField, bodyField, submitBtn });
    },
  }, [
    h('div', { class: 'form-grid__legend', text: '追加一条进展更新' }),
    statusField.el,
    bodyField.el,
    h('div', { class: 'form-grid__actions' }, [submitBtn]),
  ]);
}

/* ────────────────────────────── 数据加载 ────────────────────────────── */

function applyList(list, source, error) {
  if (!ctx) return;
  ctx.list = list;
  ctx.source = source;
  ctx.error = error || null;
  renderSourceNote();
  renderPicker();
  renderList();
}

async function loadAll({ force = false } = {}) {
  if (!ctx) return;
  // 加载中再来的刷新请求不能直接丢掉：发布/解决事件后必须看到新数据，
  // 否则会被上一次请求的旧快照盖回去。排一个队，在本轮 finally 里补跑。
  if (ctx.loading) { ctx.reloadQueued = true; return; }
  ctx.loading = true;
  renderBusy(true);

  try {
    if (!demoMode() && gateReady()) {
      try {
        const payload = await api.admin.incidents({ limit: MAX_ITEMS, status: 'all' });
        const list = extractIncidents(payload)
          .map((raw, index) => normalizeIncident(raw, index))
          .filter(Boolean);
        // 服务端是唯一真相，但本地留一份镜像：闸机掉线时至少还能看到上一次的数据
        saveCollection(COLLECTION, list, { max: MAX_ITEMS });
        ctx.components = await loadComponents(list);
        applyList(list, 'server', null);
        return;
      } catch (err) {
        incLog.warn('拉取事件列表失败，改用本地镜像', err);
        const list = readLocal();
        ctx.components = deriveComponentsFromIncidents();
        applyList(list, 'local', err);
        return;
      }
    }

    // demo 模式或闸机未就绪：只读本地镜像（demo 下首次进入会播种离线快照）
    let list = readLocal();
    if (!list.length && demoMode()) list = seedLocal();
    ctx.components = deriveComponentsFromIncidents();
    applyList(list, 'local', null);
  } finally {
    if (ctx) {
      ctx.loading = false;
      renderBusy(false);
      if (ctx.reloadQueued) {
        ctx.reloadQueued = false;
        loadAll({ force: true });
      }
    }
  }
}

async function loadComponents(fallbackList) {
  const local = () => {
    const map = new Map();
    for (const comp of FALLBACK_COMPONENTS) map.set(comp.id, { id: comp.id, name: comp.name });
    for (const incident of (ctx ? ctx.list : []).concat(fallbackList || [])) {
      for (const id of incident.affectedComponents) if (!map.has(id)) map.set(id, { id, name: id });
    }
    return Array.from(map.values());
  };

  try {
    const payload = await api.admin.components();
    const list = flattenComponents(payload);
    return list.length ? list : local();
  } catch (err) {
    incLog.warn('/admin/components 不可用，组件清单回落到文档内 slug', err);
    return local();
  }
}

/* ────────────────────────────── 表单动作 ────────────────────────────── */

function resetCreateForm() {
  if (!ctx) return;
  ctx.fields.title.control.value = '';
  ctx.fields.impact.control.value = 'minor';
  ctx.fields.status.control.value = 'investigating';
  ctx.fields.extra.control.value = '';
  ctx.fields.body.control.value = '';
  for (const input of ctx.els.pickerHost.querySelectorAll('[data-role="component-checkbox"]')) input.checked = false;
  for (const key of Object.keys(ctx.fields)) ctx.fields[key].clearError();
}

function collectCreateValues() {
  const extraRaw = String(ctx.fields.extra.control.value || '');
  const extra = extraRaw.split(/[\s,，;；]+/).map((item) => item.trim()).filter(Boolean);
  const invalid = extra.filter((item) => !SLUG_RE.test(item));
  const picked = readPickerSelection();
  return {
    title: String(ctx.fields.title.control.value || '').trim(),
    impact: String(ctx.fields.impact.control.value || ''),
    status: String(ctx.fields.status.control.value || ''),
    body: String(ctx.fields.body.control.value || '').trim(),
    components: Array.from(new Set([...picked, ...extra.filter((item) => SLUG_RE.test(item))])),
    invalid,
  };
}

function validateCreate(values) {
  const errors = {};
  if (!values.title) errors.title = '请填写事件标题';
  else if (values.title.length > TITLE_MAX) errors.title = `标题不能超过 ${TITLE_MAX} 字`;

  if (!Object.prototype.hasOwnProperty.call(IMPACT_META, values.impact)) errors.impact = '请选择影响等级';
  if (!CREATE_STATUSES.includes(values.status)) errors.status = '请选择初始状态';

  if (values.invalid.length) {
    errors.extra = `以下 ID 不合法：${values.invalid.join('、')}（只允许字母、数字与连字符）`;
  }

  if (!values.body) errors.body = '请填写首条更新正文，用户需要知道发生了什么';
  else if (values.body.length > BODY_MAX) errors.body = `正文不能超过 ${BODY_MAX} 字`;

  return errors;
}

function applyCreateErrors(errors) {
  const keys = ['title', 'impact', 'status', 'extra', 'body'];
  let firstInvalid = null;
  for (const key of keys) {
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

async function createIncident() {
  if (!ctx || ctx.els.createSubmit.disabled) return;
  const values = collectCreateValues();
  const firstInvalid = applyCreateErrors(validateCreate(values));
  if (firstInvalid) {
    firstInvalid.focus();
    toast('请先修正表单中的问题', { type: 'warn' });
    return;
  }

  const submitBtn = ctx.els.createSubmit;
  submitBtn.disabled = true;
  submitBtn.classList.add('is-loading');
  try {
    if (localWrites()) {
      const created = localCreate(values);
      toast('接口暂不可用，已写入本地缓存（未发送请求）', { type: 'warn' });
      ctx.pendingFocus = `${created.id}:title`;
    } else {
      await api.admin.createIncident({
        title: values.title,
        status: values.status,
        impact: values.impact,
        affectedComponents: values.components,
        body: values.body,
      });
      toast('事件已发布', { type: 'success' });
    }
    resetCreateForm();
    announce('事件已创建');
    await loadAll({ force: true });
  } catch (err) {
    incLog.error('发布事件失败', err);
    toast(`发布失败：${describeError(err)}`, { type: 'error' });
  } finally {
    if (ctx) {
      submitBtn.disabled = false;
      submitBtn.classList.remove('is-loading');
    }
  }
}

async function submitUpdate(incident, ui) {
  const status = String(ui.statusSelect.value || '');
  const body = String(ui.bodyInput.value || '').trim();

  let invalid = false;
  if (!Object.prototype.hasOwnProperty.call(STATUS_META, status)) {
    ui.statusField.setError('请选择新状态');
    invalid = true;
  } else {
    ui.statusField.clearError();
  }

  if (!body) {
    ui.bodyField.setError('请填写更新正文');
    invalid = true;
  } else if (body.length > BODY_MAX) {
    ui.bodyField.setError(`正文不能超过 ${BODY_MAX} 字`);
    invalid = true;
  } else {
    ui.bodyField.clearError();
  }

  if (invalid) {
    (body ? ui.statusSelect : ui.bodyInput).focus();
    return;
  }

  ui.submitBtn.disabled = true;
  ui.submitBtn.classList.add('is-loading');
  try {
    if (localWrites()) {
      localUpdate(incident, status, body);
      toast('接口暂不可用，已写入本地缓存（未发送请求）', { type: 'warn' });
    } else {
      await api.admin.updateIncident(incident.id, { status, body });
      toast('更新已发布', { type: 'success' });
    }
    ctx.pendingFocus = `${incident.id}:title`;
    announce('更新已发布');
    await loadAll({ force: true });
  } catch (err) {
    incLog.error('追加更新失败', err);
    toast(`发布失败：${describeError(err)}`, { type: 'error' });
  } finally {
    ui.submitBtn.disabled = false;
    ui.submitBtn.classList.remove('is-loading');
  }
}

async function resolveIncident(incident) {
  if (!ctx) return;
  const body = '服务已恢复正常，事件关闭。';
  const ok = await confirm({
    title: '标记为已解决？',
    message: `「${incident.title}」将被标记为已恢复，并向时间线追加一条说明。已解决的事件会移到「已解决」标签页。`,
    confirmText: '标记已解决',
    cancelText: '再想想',
  });
  if (!ok || !ctx) return;

  try {
    if (localWrites()) {
      localUpdate(incident, 'resolved', body);
      toast('接口暂不可用，已在本地标记为已解决', { type: 'warn' });
    } else {
      await api.admin.updateIncident(incident.id, { status: 'resolved', body });
      toast('事件已标记为已解决', { type: 'success' });
    }
    ctx.expanded.delete(incident.id);
    announce('事件已标记为已解决');
    await loadAll({ force: true });
  } catch (err) {
    incLog.error('标记已解决失败', err);
    toast(`操作失败：${describeError(err)}`, { type: 'error' });
  }
}

function describeError(err) {
  if (!err) return '未知错误';
  if (err.code === 'GATE_NOT_READY') return '安全通道尚未就绪，请稍后重试';
  if (err.code === 'RATE_LIMITED') return '操作过于频繁，请稍后再试';
  return err.message || String(err);
}

/**
 * 删除事件（不可撤销）。
 * 适用场景：测试/离线快照、误报事件。想让用户看到「已恢复」请用「标记已解决」。
 */
async function deleteIncident(incident) {
  if (!ctx) return;
  const ok = await confirm({
    title: '删除这条事件？',
    message: `「${incident.title}」将被永久删除，状态页与历史里都不再出现。`
      + '如果只是想让它显示为「已恢复」，请改用「标记已解决」。',
    confirmText: '删除',
    cancelText: '取消',
    danger: true,
  });
  if (!ok || !ctx) return;

  try {
    if (localWrites()) {
      const list = loadCollection(COLLECTION, { max: MAX_ITEMS });
      saveCollection(COLLECTION, list.filter((item) => item.id !== incident.id), { max: MAX_ITEMS });
      toast('接口暂不可用，已在本地删除', { type: 'warn' });
    } else {
      await api.admin.deleteIncident(incident.id);
      toast('事件已删除', { type: 'success' });
    }
    ctx.expanded.delete(incident.id);
    announce('事件已删除');
    await loadAll({ force: true });
  } catch (err) {
    incLog.error('删除事件失败', err);
    toast(`删除失败：${describeError(err)}`, { type: 'error' });
  }
}

/* ────────────────────────────── 生命周期 ────────────────────────────── */

/**
 * 兼容两种挂载入参：Element（本文件约定的契约），或外壳的 context 对象（{ root }）。
 * 后台外壳的 makeViewContext() 把容器放在 root 上，顺手兼容可以省掉一层适配代码。
 * @param {any} input
 * @returns {Element|null}
 */
function resolveHost(input) {
  if (input instanceof Element) return input;
  if (input && input.root instanceof Element) return input.root;
  if (input && input.el instanceof Element) return input.el;
  return null;
}

/**
 * 挂载视图。
 * @param {HTMLElement} el 宿主容器（后台外壳提供的路由出口）
 * @returns {{refresh:()=>void, destroy:()=>void, leave:()=>void}} 便于外壳主动刷新/卸载
 */
export function mount(el) {
  const host = resolveHost(el);
  if (!host) throw new TypeError('view-incidents.mount(el): 需要一个容器元素');
  unmount();

  const root = h('div', { class: 'admin-view', 'data-view': 'incidents' });
  host.appendChild(root);

  ctx = {
    root,
    host,
    offs: [],
    els: {},
    fields: {},
    tabsCtl: null,
    list: [],
    components: [],
    source: 'local',
    loading: false,
    reloadQueued: false,
    error: null,
    expanded: new Set(),
    pendingFocus: '',
  };

  buildSkeleton();
  renderPicker();

  // 闸机就绪后从本地镜像自动切回服务端数据，用户不需要手动刷新
  ctx.offs.push(bus.on(EVT.GATE_READY, () => {
    if (ctx && !demoMode() && ctx.source !== 'server') loadAll({ force: true });
  }));

  loadAll({ force: true });

  // 同时提供 destroy 与 leave：admin-app.js 的 resolveHandle 认这两个键，切页时必须真的卸载，
  // 否则 bus 订阅与定时器会跨页残留
  return {
    refresh: () => loadAll({ force: true }),
    destroy: () => unmount(),
    leave: () => unmount(),
  };
}

/** 卸载视图：解绑事件、销毁 tab 控件、移除 DOM，避免路由切换后残留监听 */
export function unmount() {
  if (!ctx) return;
  for (const off of ctx.offs) {
    try { off(); } catch { /* 单个解绑失败不影响其余清理 */ }
  }
  ctx.offs = [];
  try { ctx.tabsCtl?.destroy(); } catch { /* noop */ }
  ctx.root.remove();
  ctx = null;
}

export default { mount, unmount };
