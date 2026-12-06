// @module status/groups
// @depends core/dom,core/bus,core/store,core/log,core/format,status/component-card
/**
 * 状态页分组卡片列表（#status-groups）。
 *
 * 分工：
 *  - 本文件只管「分组」这一层：组标题、聚合状态、排序、折叠、空态、增量更新。
 *  - 单行的渲染与字段级更新全部交给 status/component-card.js，避免两份 diff 逻辑漂移。
 *
 * 增量策略（对应需求里的「订阅 STATUS_UPDATED 增量更新」）：
 *  - 组的集合或顺序变化 → 该组重建卡片，但展开状态与焦点按 id 迁移回去；
 *  - 组内组件只是数值变化 → 逐行 updateComponentRow，DOM 不动；
 *  - 组内组件增删/换序 → 只重建这一组的 body。
 */

import { h, $, clear, setText, domReady } from '../core/dom.js';
import { bus, EVT } from '../core/bus.js';
import { store } from '../core/store.js';
import { log } from '../core/log.js';
import { STATUS_SEVERITY, statusText } from '../core/format.js';
import {
  renderComponentRow,
  updateComponentRow,
  destroyComponentRow,
  isComponentExpanded,
} from './component-card.js';

const groupLog = log.child('status/groups');

const MOUNT_SELECTOR = '#status-groups';
/** 组件状态里没有「未知」这一档，聚合时跳过它，否则一个未采集的组件会把整组染成灰色 */
const IGNORED_FOR_AGGREGATE = new Set(['unknown', '']);

/**
 * 只抽本文件用到的 Lucide 形状（v0.469.0，ISC）。
 * 属性名允许数字后缀，否则 <line x1=…> 这类会被解析器整条丢掉。
 */
const ICON_SHAPES = Object.freeze({
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  'chevron-up': '<path d="m18 15-6-6-6 6"/>',
  'server': '<rect width="20" height="8" x="2" y="2" rx="2" ry="2"/>'
    + '<rect width="20" height="8" x="2" y="14" rx="2" ry="2"/>'
    + '<line x1="6" x2="6.01" y1="6" y2="6"/><line x1="6" x2="6.01" y1="18" y2="18"/>',
});

const SHAPE_RE = /<([a-z]+)((?:\s+[a-zA-Z][a-zA-Z0-9-]*="[^"]*")*)\s*\/>/g;
const ATTR_RE = /([a-zA-Z][a-zA-Z0-9-]*)="([^"]*)"/g;

/** SVGElement.className 只读，class 必须走 setAttribute */
function svgShape(tag, attrs = {}, className = '') {
  const el = document.createElementNS('http://www.w3.org/2000/svg', tag);
  for (const [key, value] of Object.entries(attrs)) el.setAttribute(key, String(value));
  if (className) el.setAttribute('class', className);
  return el;
}

function appendShapes(parent, markup) {
  SHAPE_RE.lastIndex = 0;
  let match;
  while ((match = SHAPE_RE.exec(markup)) !== null) {
    const attrs = {};
    ATTR_RE.lastIndex = 0;
    let attr;
    while ((attr = ATTR_RE.exec(match[2])) !== null) attrs[attr[1]] = attr[2];
    parent.appendChild(svgShape(match[1], attrs));
  }
  return parent;
}

function iconEl(name, size = 16) {
  const el = svgShape('svg', {
    xmlns: 'http://www.w3.org/2000/svg',
    viewBox: '0 0 24 24',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': 2,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  }, 'mc-icon');
  appendShapes(el, ICON_SHAPES[name] || '');
  return el;
}

function replaceIcon(host, name, size = 16) {
  if (!host) return;
  clear(host);
  host.appendChild(iconEl(name, size));
}

/* ------------------------------------------------------------------ *
 * 工具
 * ------------------------------------------------------------------ */

function sanitizeId(value) {
  return String(value || '').trim().replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
}

function cssEscape(value) {
  const s = String(value);
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(s);
  return s.replace(/["\\]/g, '\\$&');
}

let mountWarned = false;

function resolveMount(options) {
  if (options && options.mount && options.mount.nodeType === 1) return options.mount;
  if (typeof document === 'undefined') return null;
  const el = $(MOUNT_SELECTOR);
  if (!el) {
    // services 页没有这个容器，属于正常情况；只提醒一次，别每次轮询都刷日志
    if (!mountWarned) {
      mountWarned = true;
      groupLog.warn(`未找到 ${MOUNT_SELECTOR}，分组列表未渲染（该页面不需要分组列表时可忽略）`);
    }
    return null;
  }
  return el;
}

/* ------------------------------------------------------------------ *
 * 数据归一化
 * ------------------------------------------------------------------ */

function readComponentBrief(raw) {
  const c = raw && typeof raw === 'object' ? raw : {};
  return {
    id: String(c.id ?? '').trim(),
    name: String(c.name ?? '').trim(),
    status: typeof c.status === 'string' ? c.status : 'unknown',
    enabled: c.enabled !== false,
    raw: c,
  };
}

function severityOf(status) {
  const value = STATUS_SEVERITY[status];
  return typeof value === 'number' ? value : 0;
}

/** 异常在前：严重度降序，同级按名称排序（中文按拼音，避免「宁波」排在「湖北」后面这种随机顺序） */
function sortComponents(briefs) {
  return briefs.slice().sort((a, b) => {
    const diff = severityOf(b.status) - severityOf(a.status);
    if (diff !== 0) return diff;
    return a.name.localeCompare(b.name, 'zh');
  });
}

function aggregateStatus(briefs) {
  let worst = null;
  for (const brief of briefs) {
    const status = brief.status;
    if (IGNORED_FOR_AGGREGATE.has(status)) continue;
    if (!(status in STATUS_SEVERITY)) continue;
    if (worst === null || severityOf(status) > severityOf(worst)) worst = status;
  }
  return worst || 'unknown';
}

function normalizeGroup(raw) {
  const g = raw && typeof raw === 'object' ? raw : null;
  if (!g) return null;
  const id = String(g.id ?? g.slug ?? '').trim() || String(g.name ?? '').trim();
  if (!id) return null;

  const briefs = [];
  const components = Array.isArray(g.components) ? g.components : [];
  for (const item of components) {
    const brief = readComponentBrief(item);
    // 没有 id 的组件无法定位、无法增量更新，渲染出来只会是死节点
    if (!brief.id) continue;
    if (!brief.enabled) continue;
    briefs.push(brief);
  }

  return {
    id,
    name: String(g.name ?? id).trim() || id,
    components: sortComponents(briefs),
  };
}

/** 兼容 {data:{groups}} / {groups} / groups / {status:{groups}} 四种投递姿势 */
function extractGroups(payload) {
  let node = payload;
  for (let depth = 0; depth < 4; depth += 1) {
    if (!node) return [];
    if (Array.isArray(node)) return node;
    if (Array.isArray(node.groups)) return node.groups;
    if (node.data && typeof node.data === 'object') { node = node.data; continue; }
    if (node.status && typeof node.status === 'object') { node = node.status; continue; }
    if (node.payload && typeof node.payload === 'object') { node = node.payload; continue; }
    return [];
  }
  return [];
}

function extractIncidents(payload, fallback) {
  const raw = [];
  const push = (value) => { if (Array.isArray(value)) raw.push(...value); };
  if (payload && typeof payload === 'object' && !Array.isArray(payload)) {
    push(payload.activeIncidents);
    push(payload.scheduledMaintenances);
    push(payload.incidents);
    if (payload.data && typeof payload.data === 'object') {
      push(payload.data.activeIncidents);
      push(payload.data.scheduledMaintenances);
      push(payload.data.incidents);
    }
  }
  if (!raw.length) return Array.isArray(fallback) ? fallback : [];

  const seen = new Set();
  const out = [];
  for (const incident of raw) {
    if (!incident || typeof incident !== 'object') continue;
    const id = String(incident.id ?? '');
    if (id) {
      if (seen.has(id)) continue;
      seen.add(id);
    }
    out.push(incident);
  }
  return out;
}

function incidentsFor(componentId, incidents) {
  if (!componentId || !Array.isArray(incidents) || incidents.length === 0) return [];
  const out = [];
  for (const incident of incidents) {
    if (!incident || typeof incident !== 'object') continue;
    const affected = Array.isArray(incident.affectedComponents) ? incident.affectedComponents : [];
    if (affected.includes(componentId)) out.push(incident);
  }
  return out;
}

function readGroups(payload, options = {}) {
  const list = [];
  for (const raw of extractGroups(payload)) {
    const group = normalizeGroup(raw);
    if (group) list.push(group);
  }
  return { list, incidents: extractIncidents(payload, options.incidents) };
}

/* ------------------------------------------------------------------ *
 * 展开状态 / 焦点迁移
 * ------------------------------------------------------------------ */

function readGroupExpanded(root) {
  const map = new Map();
  for (const card of root.querySelectorAll('.group-card')) {
    const toggle = card.querySelector('[data-role="group-toggle"]');
    if (toggle) map.set(card.dataset.groupId || '', toggle.getAttribute('aria-expanded') === 'true');
  }
  return map;
}

function readExpandedRows(root) {
  const set = new Set();
  for (const card of root.querySelectorAll('.component-card')) {
    if (isComponentExpanded(card)) set.add(card.dataset.componentId || '');
  }
  return set;
}

function captureFocus(root) {
  if (typeof document === 'undefined') return null;
  const active = document.activeElement;
  if (!active || active.nodeType !== 1 || !root.contains(active)) return null;
  const row = active.closest('.component-card');
  const toggle = active.closest('[data-role="group-toggle"]');
  return {
    componentId: row ? (row.dataset.componentId || '') : '',
    isGroupToggle: toggle !== null,
    groupId: toggle ? (toggle.closest('.group-card')?.dataset.groupId || '') : '',
  };
}

function restoreFocus(info, root) {
  if (!info) return;
  let target = null;
  if (info.componentId) {
    for (const card of root.querySelectorAll('.component-card')) {
      if (card.dataset.componentId === info.componentId) { target = card.querySelector('.component-row'); break; }
    }
  } else if (info.isGroupToggle && info.groupId) {
    const card = findCard(root, info.groupId);
    if (card) target = card.querySelector('[data-role="group-toggle"]');
  }
  if (!target || typeof target.focus !== 'function') return;
  try { target.focus({ preventScroll: true }); } catch { /* 老浏览器不支持 options，焦点不是致命问题 */ }
}

function destroyRows(root) {
  for (const card of root.querySelectorAll('.component-card')) destroyComponentRow(card);
}

function findCard(root, groupId) {
  if (!root || !groupId) return null;
  return root.querySelector(`.group-card[data-group-id="${cssEscape(groupId)}"]`);
}

/* ------------------------------------------------------------------ *
 * 构建
 * ------------------------------------------------------------------ */

function buildEmptyState() {
  return h('div', { class: 'empty-state empty-state-sm', dataset: { role: 'groups-empty' } }, [
    h('span', { class: 'empty-state-icon' }, [iconEl('server', 20)]),
    h('p', { class: 'empty-state-title', text: '暂无监测组件' }),
    h('p', { class: 'empty-state-desc', text: '状态数据到达后会自动出现在这里；若长时间为空，请稍后刷新或检查接口。' }),
  ]);
}

function buildGroupEmpty() {
  return h('div', { class: 'empty-state empty-state-sm', dataset: { role: 'group-empty' } }, [
    h('p', { class: 'empty-state-title', text: '该分组暂无组件' }),
  ]);
}

function setGroupOpen(card, open) {
  const toggle = card.querySelector('[data-role="group-toggle"]');
  const body = card.querySelector('.group-card__body');
  if (!toggle || !body) return;
  const name = card.dataset.groupName || '';
  toggle.setAttribute('aria-expanded', String(open));
  toggle.setAttribute('aria-label', `${open ? '折叠' : '展开'}${name}`);
  toggle.setAttribute('title', `${open ? '折叠' : '展开'}${name}`);
  body.hidden = !open;
  replaceIcon(toggle, open ? 'chevron-up' : 'chevron-down');
}

function buildGroupCard(group, options, incidents, expandedGroups, expandedRows) {
  const safeId = sanitizeId(group.id) || 'group';
  const cardId = `group-${safeId}`;
  const titleId = `${cardId}-title`;
  const bodyId = `${cardId}-body`;
  const aggregate = aggregateStatus(group.components);
  const open = expandedGroups.has(group.id) ? expandedGroups.get(group.id) : true;

  const title = h('h3', { class: 'group-card__title', id: titleId, text: group.name });
  const count = h('span', {
    class: 'group-card__count',
    text: group.components.length ? `${group.components.length} 个组件` : '暂无组件',
  });
  const titleWrap = h('div', { class: 'group-card__title-wrap' }, [title, count]);

  const pill = h('span', {
    class: 'status-pill status-pill--sm',
    dataset: { status: aggregate },
  }, [h('span', { class: 'status-pill__text', text: statusText(aggregate) })]);
  const statusWrap = h('div', { class: 'group-card__status' }, [pill]);

  const toggle = h('button', {
    class: 'btn btn-ghost btn-sm btn-icon',
    type: 'button',
    'aria-expanded': String(open),
    'aria-controls': bodyId,
    'aria-label': `${open ? '折叠' : '展开'}${group.name}`,
    title: `${open ? '折叠' : '展开'}${group.name}`,
    dataset: { role: 'group-toggle' },
  }, [iconEl(open ? 'chevron-up' : 'chevron-down')]);

  const head = h('div', { class: 'group-card__head' }, [titleWrap, statusWrap, toggle]);

  const body = h('div', { class: 'group-card__body', id: bodyId, hidden: !open });
  if (group.components.length === 0) {
    body.appendChild(buildGroupEmpty());
  } else {
    for (const brief of group.components) {
      body.appendChild(renderComponentRow(brief.raw, {
        expandable: options.expandable !== false,
        showBars: options.showBars !== false,
        wide: options.wide !== false,
        expanded: expandedRows.has(brief.id),
        incidents: incidentsFor(brief.id, incidents),
      }));
    }
  }

  const card = h('section', {
    class: 'group-card',
    id: cardId,
    'aria-labelledby': titleId,
    dataset: { groupId: group.id, groupName: group.name, status: aggregate },
  }, [head, body]);

  toggle.addEventListener('click', () => {
    const isOpen = toggle.getAttribute('aria-expanded') === 'true';
    setGroupOpen(card, !isOpen);
  });

  return card;
}

/* ------------------------------------------------------------------ *
 * 增量更新
 * ------------------------------------------------------------------ */

function patchGroupCard(card, group, options, incidents) {
  const aggregate = aggregateStatus(group.components);

  if (card.dataset.status !== aggregate) card.dataset.status = aggregate;
  if (card.dataset.groupName !== group.name) card.dataset.groupName = group.name;

  const pill = card.querySelector('.group-card__status .status-pill');
  if (pill && pill.dataset.status !== aggregate) {
    pill.dataset.status = aggregate;
    const text = pill.querySelector('.status-pill__text');
    if (text) setText(text, statusText(aggregate));
  }

  const titleEl = card.querySelector('.group-card__title');
  if (titleEl) setText(titleEl, group.name);

  const countEl = card.querySelector('.group-card__count');
  if (countEl) setText(countEl, group.components.length ? `${group.components.length} 个组件` : '暂无组件');

  const toggle = card.querySelector('[data-role="group-toggle"]');
  if (toggle) {
    const open = toggle.getAttribute('aria-expanded') === 'true';
    const label = `${open ? '折叠' : '展开'}${group.name}`;
    if (toggle.getAttribute('aria-label') !== label) {
      toggle.setAttribute('aria-label', label);
      toggle.setAttribute('title', label);
    }
  }

  const body = card.querySelector('.group-card__body');
  if (!body) return;

  const rows = Array.from(body.querySelectorAll('.component-card'));
  const currentIds = rows.map((row) => row.dataset.componentId || '');
  const nextIds = group.components.map((brief) => brief.id);
  const sameStructure = currentIds.length === nextIds.length
    && nextIds.every((id, index) => currentIds[index] === id);

  if (sameStructure) {
    // 只有数值变化：逐行 diff，展开状态、焦点、图表全部原地保留
    group.components.forEach((brief, index) => {
      updateComponentRow(rows[index], brief.raw, { incidents: incidentsFor(brief.id, incidents) });
    });
    return;
  }

  const expandedRows = readExpandedRows(body);
  const focused = captureFocus(card);
  destroyRows(body);
  clear(body);

  if (group.components.length === 0) {
    body.appendChild(buildGroupEmpty());
  } else {
    for (const brief of group.components) {
      body.appendChild(renderComponentRow(brief.raw, {
        expandable: options.expandable !== false,
        showBars: options.showBars !== false,
        wide: options.wide !== false,
        expanded: expandedRows.has(brief.id),
        incidents: incidentsFor(brief.id, incidents),
      }));
    }
  }
  restoreFocus(focused, card);
}

function ensureOrder(mount, list) {
  const cards = Array.from(mount.querySelectorAll('.group-card'));
  const current = cards.map((card) => card.dataset.groupId || '');
  const wanted = list.map((group) => group.id).filter((id) => current.includes(id));
  const same = current.length === wanted.length && current.every((id, index) => id === wanted[index]);
  if (same) return;

  const focused = captureFocus(mount);
  for (const group of list) {
    const card = findCard(mount, group.id);
    if (card) mount.appendChild(card);
  }
  restoreFocus(focused, mount);
}

/* ------------------------------------------------------------------ *
 * 渲染入口
 * ------------------------------------------------------------------ */

function renderInto(mount, list, incidents, options) {
  const expandedGroups = readGroupExpanded(mount);
  const expandedRows = readExpandedRows(mount);
  const focused = captureFocus(mount);

  // 必须先断开图表观察器并清空，再创建新行：
  // component-card 用 document.getElementById 判重，旧行还在时新行会被迫加 -2 后缀，锚点就废了。
  destroyRows(mount);
  clear(mount);

  const hasAny = list.some((group) => group.components.length > 0);
  if (!hasAny) {
    mount.appendChild(buildEmptyState());
  } else {
    const frag = document.createDocumentFragment();
    for (const group of list) {
      frag.appendChild(buildGroupCard(group, options, incidents, expandedGroups, expandedRows));
    }
    mount.appendChild(frag);
  }

  mount.dataset.updatedAt = String(Date.now());
  restoreFocus(focused, mount);
  return mount;
}

/**
 * 全量渲染分组列表。
 * @param {Array|Object} groups 分组数组，或任意包含 groups 的响应体
 * @param {{mount?:HTMLElement, incidents?:Array, expandable?:boolean, showBars?:boolean, wide?:boolean}} [options]
 * @returns {HTMLElement|null} 容器（找不到 #status-groups 时返回 null）
 */
export function renderGroups(groups, options = {}) {
  const mount = resolveMount(options);
  if (!mount) return null;
  const { list, incidents } = readGroups(groups, options);
  return renderInto(mount, list, incidents, options);
}

/**
 * 增量更新。结构没变就只改文字/属性，结构变了才重建那一组。
 * @param {Object|Array} payload STATUS_UPDATED 的载荷，或 /status/summary 的 data
 * @param {{mount?:HTMLElement, incidents?:Array}} [options]
 * @returns {HTMLElement|null}
 */
export function updateGroups(payload, options = {}) {
  const mount = resolveMount(options);
  if (!mount) return null;
  const { list, incidents } = readGroups(payload, options);

  const hasCards = mount.querySelector('.group-card') !== null;
  if (!hasCards) return renderInto(mount, list, incidents, options);

  const seen = new Set();
  for (const group of list) {
    seen.add(group.id);
    const card = findCard(mount, group.id);
    if (!card) {
      mount.appendChild(buildGroupCard(group, options, incidents, new Map(), new Set()));
      continue;
    }
    patchGroupCard(card, group, options, incidents);
  }

  for (const card of Array.from(mount.querySelectorAll('.group-card'))) {
    if (seen.has(card.dataset.groupId || '')) continue;
    destroyRows(card);
    card.remove();
  }

  // 全空的组全部消失后要退回空态，否则会留下一个没有卡片的空容器
  if (!mount.querySelector('.group-card')) mount.appendChild(buildEmptyState());

  ensureOrder(mount, list);
  mount.dataset.updatedAt = String(Date.now());
  return mount;
}

/** @type {null | (() => void)} */
let disposer = null;

/**
 * 初始化：订阅 EVT.STATUS_UPDATED 增量更新，并用 store 里已有的 status 打首屏。
 * 幂等：重复调用返回同一个解绑函数。
 * @param {{mount?:HTMLElement, incidents?:Array}} [options]
 * @returns {() => void} 解绑
 */
export function initGroups(options = {}) {
  if (disposer) return disposer;

  const off = bus.on(EVT.STATUS_UPDATED, (payload) => {
    try {
      updateGroups(payload, options);
    } catch (err) {
      groupLog.error('状态增量更新失败', err);
    }
  });

  const start = () => {
    const status = store.get('status');
    if (!status) return;
    try {
      updateGroups(status, options);
    } catch (err) {
      groupLog.error('首屏渲染分组失败', err);
    }
  };

  if (typeof document !== 'undefined' && document.readyState === 'loading') domReady().then(start);
  else start();

  disposer = () => {
    off();
    disposer = null;
  };
  return disposer;
}

/** 供页面模块判断是否需要渲染分组（services 页没有这个容器） */
export function getGroupsMount(options) {
  return resolveMount(options);
}

export default { initGroups, renderGroups, updateGroups, getGroupsMount };
