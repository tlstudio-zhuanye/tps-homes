// @module admin/view-components
// @depends core/api,core/config,core/dom,core/log,core/ui,core/utils,gate/gate,status/demo-data,admin/widgets
//
// 后台「组件状态管理」视图。
//
// 表格：名称 / 分组 / 类型 / 当前状态 / 延迟 / 90 天可用率 / 操作
//   - 操作列的行内下拉直接改状态，但**不立即提交**：先弹出确认框，确认后才 PUT，
//     成功后 toast + 重新拉取列表。运维误触一下把生产节点标成「严重中断」的代价太大。
//   - 每行的启用/停用开关同样走确认（停用会让组件从前台状态页消失）。
// 顶部筛选：搜索（名称/id/描述/目标）、分组、状态。三个条件是「与」关系。
// 排序：点击表头切换，aria-sort 同步，键盘可操作（th 里放 button）。
//
// 三条可靠性约束：
//  1. **乐观更新的回滚必须完整**。开关先翻转再发请求（用户要即时反馈），失败时
//     连同 aria/disabled 一起复原，否则界面会卡在一个不存在的中间态。
//  2. **同时只有一个写操作**。写操作共用 busyIds 集合，避免同一行连点两次发两份 PUT。
//  3. **刷新不清筛选、不丢焦点**。search/sort/filter 存在模块状态里，
//     重新渲染后把焦点还给同一个控件（读屏用户不会在输入时被踢回页首）。

import { api } from '../core/api.js';
import { config } from '../core/config.js';
import { clear, h, hide, on, setText, show } from '../core/dom.js';
import { log } from '../core/log.js';
import { confirm as confirmDialog, toast } from '../core/ui.js';
import { withTimeout } from '../core/utils.js';
import { gate } from '../gate/gate.js';
import { buildDemoSummary, DEMO_GROUPS } from '../status/demo-data.js';
import {
  STATUS_LABELS,
  STATUS_SEVERITY,
  emptyState,
  fmtLatency,
  fmtNumber,
  fmtUptime,
  icon,
  isKnownStatus,
  latencyTone,
  skeletonBlock,
  statusDot,
  uptimeBadgeClass,
} from './widgets.js';

const viewLog = log.child('admin/components');

/* ============================================================================
 * 常量
 * ========================================================================== */

/** 行内下拉可选的五个状态（任务口径，与 docs/STATUS-MODEL.md §1 一致） */
const STATUS_OPTIONS = Object.freeze([
  'operational',
  'degraded_performance',
  'partial_outage',
  'major_outage',
  'under_maintenance',
]);

/** 类型枚举 → 中文（契约无中文名，集中一处维护） */
const KIND_TEXT = Object.freeze({
  minecraft: 'Minecraft',
  http: 'HTTP',
  tcp: 'TCP',
  internal: '内部',
});

/** 分组兜底名称：后端没给分组名时（/admin/components 可能只有 group id） */
const GROUP_FALLBACK = Object.freeze(
  Object.fromEntries((Array.isArray(DEMO_GROUPS) ? DEMO_GROUPS : []).map((g) => [g.id, g.name])),
);

/** 排序：字段 → 取值函数（null 一律排最后，避免「没有数据」挤到最前面） */
const SORTERS = Object.freeze({
  name: (c) => String(c.name || c.id || ''),
  group: (c) => String(c.groupName || c.group || ''),
  kind: (c) => String(c.kind || ''),
  status: (c) => STATUS_SEVERITY[isKnownStatus(c.status) ? c.status : 'unknown'] ?? 5,
  latency: (c) => (c.latencyMs === null || c.latencyMs === undefined ? null : Number(c.latencyMs)),
  uptime: (c) => (c.uptime90d === null || c.uptime90d === undefined ? null : Number(c.uptime90d)),
  enabled: (c) => (c.enabled ? 1 : 0),
});

/** 表头定义：key 与 SORTERS 对齐；width 只是提示，真正的换行交给 CSS */
const COLUMNS = Object.freeze([
  { key: 'name', label: '名称', sortable: true },
  { key: 'group', label: '分组', sortable: true },
  { key: 'kind', label: '类型', sortable: true },
  { key: 'status', label: '当前状态', sortable: true },
  { key: 'latency', label: '延迟', sortable: true, numeric: true },
  { key: 'uptime', label: '90 天可用率', sortable: true, numeric: true },
  { key: 'enabled', label: '启用', sortable: true },
  { key: 'actions', label: '操作', sortable: false },
]);

const LOAD_TIMEOUT_MS = 20000;

/* ============================================================================
 * 模块状态
 * ========================================================================== */

let root = null;
let mounted = false;
let destroyed = false;
let loading = false;
let loadToken = 0;

/** @type {Array<object>} 归一后的完整组件列表（筛选只影响渲染，不改这份） */
let components = [];
let demoMode = false;

const filters = {
  query: '',
  group: '',
  status: '',
  sortKey: 'name',
  sortDir: 'asc',
};

/** 正在提交中的组件 id：用来禁用该行的所有写操作入口 */
const busyIds = new Set();

/** 视图内节点引用 */
const refs = {
  banner: null,
  bannerText: null,
  toolbar: null,
  searchInput: null,
  groupSelect: null,
  statusSelect: null,
  resetBtn: null,
  refreshBtn: null,
  countEl: null,
  tbody: null,
  table: null,
  grid: null,
  footerMeta: null,
  live: null,
};

let disposers = [];
/** 待恢复焦点的选择器（重渲染后调用 restoreFocus） */
let pendingFocus = null;

/* ============================================================================
 * 数据归一
 * ========================================================================== */

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function toBool(value, fallback = true) {
  if (typeof value === 'boolean') return value;
  if (value === 'true' || value === 1 || value === '1') return true;
  if (value === 'false' || value === 0 || value === '0') return false;
  return fallback;
}

/**
 * 归一一个组件。
 * /admin/components 与 /status/summary 的组件形状不完全一样（后者带 group 在父节点上），
 * 这里统一成渲染需要的形状，缺失字段一律 null，不伪造 0。
 */
function normalizeComponent(raw, groupHint = null) {
  if (!raw || typeof raw !== 'object' || !raw.id) return null;
  const groupId = String(raw.group || (groupHint && groupHint.id) || '');
  const groupName = String(
    raw.groupName
    || (groupHint && groupHint.name)
    || GROUP_FALLBACK[groupId]
    || groupId
    || '未分组',
  );
  const history = Array.isArray(raw.history) ? raw.history : null;
  // 可用率优先取 uptime90d；没有就从 90 天历史里现算（服务端两种口径都出现过）
  let uptime90d = toNumber(raw.uptime90d);
  if (uptime90d === null && history && history.length) {
    const values = history.map((day) => (day && day.uptime !== undefined ? toNumber(day.uptime) : null))
      .filter((v) => v !== null);
    if (values.length) uptime90d = values.reduce((sum, v) => sum + v, 0) / values.length;
  } else if (uptime90d === null && raw.uptime && typeof raw.uptime === 'object') {
    uptime90d = toNumber(raw.uptime.ninety);
  }

  return {
    id: String(raw.id),
    name: String(raw.name || raw.id),
    group: groupId,
    groupName,
    kind: typeof raw.kind === 'string' ? raw.kind : '',
    description: typeof raw.description === 'string' ? raw.description : '',
    status: isKnownStatus(raw.status) ? raw.status : 'unknown',
    enabled: toBool(raw.enabled, true),
    latencyMs: toNumber(raw.latencyMs) ?? toNumber(raw.metrics && raw.metrics.latencyMs),
    uptime90d,
    updatedAt: toNumber(raw.updatedAt),
    target: raw.target && typeof raw.target === 'object' ? raw.target : null,
  };
}

/** 从任意接口响应里找出组件数组 + 分组信息 */
function extractList(payload) {
  if (!payload) return { list: [], groups: [] };
  if (Array.isArray(payload)) return { list: payload, groups: [] };
  const groups = Array.isArray(payload.groups) ? payload.groups : [];

  // 1) { groups:[{id,name,components:[]}] } —— /status/summary 与 /status/services 的形状
  const nested = [];
  for (const group of groups) {
    if (!group || !Array.isArray(group.components)) continue;
    for (const component of group.components) nested.push(normalizeComponent(component, group));
  }
  if (nested.length) return { list: nested, groups };

  // 2) { components: [...] } —— /admin/components 的形状
  for (const key of ['components', 'items', 'list', 'data']) {
    const value = payload[key];
    if (Array.isArray(value)) {
      return { list: value.map((c) => normalizeComponent(c)).filter(Boolean), groups };
    }
  }
  return { list: [], groups };
}

/* ============================================================================
 * 数据拉取
 * ========================================================================== */

async function fetchComponents() {
  // /admin/components 是权威来源（含 enabled），失败时退到 /status/services 只为「看得见」
  try {
    const payload = await api.admin.components({ force: true, timeout: LOAD_TIMEOUT_MS });
    const { list } = extractList(payload);
    if (list.length) return { list, groups: payload && Array.isArray(payload.groups) ? payload.groups : [], source: 'admin' };
    throw new Error('组件配置为空');
  } catch (err) {
    viewLog.warn(`组件配置接口不可用：${(err && err.message) || '未知原因'}`);
    const payload = await api.status.services({ cacheMs: 0, force: true, timeout: LOAD_TIMEOUT_MS });
    const { list, groups } = extractList(payload);
    return { list, groups, source: 'status' };
  }
}

function demoComponents() {
  const summary = buildDemoSummary(Date.now());
  const groups = Array.isArray(summary.groups) ? summary.groups : [];
  const list = [];
  for (const group of groups) {
    for (const component of Array.isArray(group.components) ? group.components : []) {
      // summary 的组件投影不带 kind/enabled：离线快照里补上常见值，避免整列空白
      list.push(normalizeComponent({ ...component, enabled: true }, group));
    }
  }
  return list.filter(Boolean);
}

/** 闸机未就绪时先启动再重试（同 view-overview：缺 key 不等于后端挂了） */
async function ensureGateReady() {
  if (gate.isReady()) return true;
  try {
    await withTimeout(gate.boot(), LOAD_TIMEOUT_MS, '闸机启动');
    return gate.isReady();
  } catch (err) {
    viewLog.warn(`闸机启动失败：${(err && err.message) || '未知原因'}`);
    return false;
  }
}

async function load() {
  if (!mounted || destroyed || loading) return;
  loading = true;
  const token = ++loadToken;
  setBusyIndicator(true);

  try {
    let result;
    try {
      result = await fetchComponents();
    } catch (err) {
      if (err && err.code === 'GATE_NOT_READY' && await ensureGateReady()) {
        result = await fetchComponents();
      } else {
        throw err;
      }
    }
    if (token !== loadToken || destroyed) return;

    components = result.list;
    demoMode = false;
    updateBanner(null);
    renderTable();
  } catch (err) {
    if (token !== loadToken || destroyed) return;
    viewLog.error('组件列表加载失败', err);
    if (config.demo) {
      // 离线模式：用状态页同一套确定性数据，不至于整个页面空白
      components = demoComponents();
      demoMode = true;
      updateBanner(err);
      renderTable();
    } else {
      components = [];
      renderLoadFailure(err);
    }
  } finally {
    loading = false;
    if (token === loadToken) setBusyIndicator(false);
  }
}

function setBusyIndicator(busy) {
  if (refs.grid) {
    refs.grid.classList.toggle('is-loading', busy);
    if (busy) refs.grid.setAttribute('aria-busy', 'true');
    else refs.grid.removeAttribute('aria-busy');
  }
  if (refs.refreshBtn) {
    refs.refreshBtn.classList.toggle('is-loading', busy);
    refs.refreshBtn.disabled = busy;
  }
}

/* ============================================================================
 * 筛选与排序
 * ========================================================================== */

/** 搜索：名称 / id / 描述 / 目标主机，大小写不敏感 */
function matchQuery(component, query) {
  if (!query) return true;
  const needle = query.trim().toLowerCase();
  if (!needle) return true;
  const haystack = [
    component.name,
    component.id,
    component.description,
    component.groupName,
    component.target && component.target.host,
    component.target && component.target.url,
  ].filter(Boolean).join(' ').toLowerCase();
  return haystack.includes(needle);
}

function visibleComponents() {
  const filtered = components.filter((component) => {
    if (filters.group && component.group !== filters.group) return false;
    if (filters.status && component.status !== filters.status) return false;
    return matchQuery(component, filters.query);
  });

  const getter = SORTERS[filters.sortKey] || SORTERS.name;
  const dir = filters.sortDir === 'desc' ? -1 : 1;
  filtered.sort((a, b) => {
    const va = getter(a);
    const vb = getter(b);
    // null 永远排最后，且不受升降序影响：否则「无采样」的组件会霸占首屏
    const an = va === null || va === undefined || va === '';
    const bn = vb === null || vb === undefined || vb === '';
    if (an && bn) return String(a.name).localeCompare(String(b.name), 'zh-CN');
    if (an) return 1;
    if (bn) return -1;
    if (typeof va === 'number' && typeof vb === 'number') return (va - vb) * dir;
    return String(va).localeCompare(String(vb), 'zh-CN') * dir;
  });
  return filtered;
}

/** 分组下拉选项：从现有数据里收集，而不是硬编码（后端加了分组也能出现） */
function groupOptions() {
  const map = new Map();
  for (const component of components) {
    if (!component.group) continue;
    if (!map.has(component.group)) map.set(component.group, component.groupName || component.group);
  }
  return Array.from(map.entries()).sort((a, b) => a[1].localeCompare(b[1], 'zh-CN'));
}

/** 状态下拉选项只列实际出现的状态，外加「全部」 */
function statusOptions() {
  const present = new Set(components.map((c) => c.status));
  return STATUS_OPTIONS.filter((key) => present.has(key));
}

/* ============================================================================
 * 写操作
 * ========================================================================== */

/**
 * 改状态。确认 → PUT → toast → 重新拉取。
 * 不直接改本地状态并渲染：状态变更会连带影响整体状态、可用率与前端状态页，
 * 必须以后端返回为准（出错时界面才不会显示一个并不存在的状态）。
 */
async function changeStatus(component, nextStatus) {
  if (!component || !nextStatus || nextStatus === component.status) return;
  if (busyIds.has(component.id)) return;

  const from = component.status;
  const ok = await confirmDialog({
    title: '确认修改组件状态',
    danger: STATUS_SEVERITY[nextStatus] >= STATUS_SEVERITY.partial_outage,
    confirmText: '确认修改',
    cancelText: '取消',
    message: h('div', {}, [
      h('p', { style: { margin: '0 0 var(--sp-2)' } }, [
        '组件 ',
        h('strong', { text: component.name }),
        '（',
        h('code', { text: component.id }),
        '）的状态将修改为：',
      ]),
      h('p', { style: { margin: '0', display: 'flex', alignItems: 'center', gap: 'var(--sp-2)' } }, [
        statusDot(from),
        h('span', { text: STATUS_LABELS[from] || '未知' }),
        icon('arrow-right', { size: 14 }),
        statusDot(nextStatus),
        h('strong', { text: STATUS_LABELS[nextStatus] }),
      ]),
      h('p', {
        style: { margin: 'var(--sp-3) 0 0', fontSize: 'var(--fs-xs)', color: 'var(--text-muted)' },
        text: '该状态会立即显示在前台状态页，观众会看到本次变更。',
      }),
    ]),
  });
  if (!ok) return;

  busyIds.add(component.id);
  // 先占位再提交：渲染后把焦点还给这一行的下拉，键盘用户不会掉回页面顶部
  pendingFocus = { id: component.id, role: 'status-select', action: 'status' };
  renderTable();

  let committed = false;
  try {
    // 离线模式必须能完整走通流程，但**不发请求**（STATUS-MODEL.md §8）：
    // 只改本地对象并重绘，提示条会继续说明这是离线快照
    if (demoMode) {
      component.status = nextStatus;
      component.updatedAt = Date.now();
      committed = true;
      renderTable();
    } else {
      await api.admin.updateComponent(component.id, { status: nextStatus });
      committed = true;
      demoMode = false;
      updateBanner(null);
    }
    toast(`${component.name} 已改为「${STATUS_LABELS[nextStatus]}」`, { type: 'success' });
  } catch (err) {
    viewLog.error('修改组件状态失败', err);
    toast(`修改失败：${(err && err.message) || '请稍后重试'}`, { type: 'error', duration: 5000 });
    // 闸机过期时补跑一次静默验证，避免用户再点一次还是同样失败
    if (err && err.code === 'GATE_NOT_READY') ensureGateReady().catch(() => {});
  } finally {
    busyIds.delete(component.id);
  }

  if (!committed) {
    renderTable();
    return;
  }
  // 提交成功后重新拉取：整体状态、可用率都可能连带变化，必须以服务端为准
  pendingFocus = { id: component.id, role: 'status-select', action: 'status' };
  await load();
}

/**
 * 启用/停用。开关先翻转（即时反馈），失败时连同 checked/aria/disabled 一起复原。
 * 停用是破坏性操作（组件会从前台消失），因此要走确认；启用则直接提交。
 */
async function toggleEnabled(component, input, nextEnabled) {
  if (!component || busyIds.has(component.id)) return;
  if (nextEnabled === component.enabled) return;

  if (!nextEnabled) {
    const ok = await confirmDialog({
      title: '确认停用组件',
      danger: true,
      confirmText: '停用',
      cancelText: '取消',
      message: h('div', {}, [
        h('p', { style: { margin: '0 0 var(--sp-2)' } }, [
          '停用后 ',
          h('strong', { text: component.name }),
          ' 将不再显示在前台状态页，也不再参与整体状态推导，且不再产生可用率采样。',
        ]),
        h('p', { style: { margin: '0', fontSize: 'var(--fs-xs)', color: 'var(--text-muted)' }, text: '历史数据会保留，重新启用后可继续使用。' }),
      ]),
    });
    if (!ok) {
      // 用户取消：把开关拨回去，否则界面会一直显示「已停用」
      if (input) input.checked = component.enabled;
      return;
    }
  }

  busyIds.add(component.id);
  if (input) {
    input.checked = nextEnabled;
    input.disabled = true;
    input.setAttribute('aria-busy', 'true');
    input.setAttribute('aria-label', `${component.name}：正在${nextEnabled ? '启用' : '停用'}`);
  }

  try {
    // 离线模式下同样只改本地状态，不发请求（STATUS-MODEL.md §8）
    if (!demoMode) await api.admin.updateComponent(component.id, { enabled: nextEnabled });
    component.enabled = nextEnabled;
    component.updatedAt = Date.now();
    toast(`${component.name} 已${nextEnabled ? '启用' : '停用'}`, { type: 'success' });
    updateRow(component);
    syncToolbar();
  } catch (err) {
    viewLog.error('切换组件启用状态失败', err);
    component.enabled = !nextEnabled;
    if (input) input.checked = component.enabled;
    toast(`操作失败：${(err && err.message) || '请稍后重试'}`, { type: 'error', duration: 5000 });
  } finally {
    busyIds.delete(component.id);
    if (input && input.isConnected) {
      input.disabled = false;
      input.removeAttribute('aria-busy');
    }
    if (input) {
      // 停用后开关本身要保留可点性，标签必须跟着真实状态走
      input.setAttribute('aria-label', `${component.name}：${component.enabled ? '已启用，点击停用' : '已停用，点击启用'}`);
    }
  }
}


/**
 * 重渲染后把焦点还给用户原来所在的那个控件。
 * 排序表头不在 tr[data-id] 里，必须单独分支；先取出 pendingFocus 再判断，
 * 否则排序路径会因为找不到行提前 return，焦点就永远回不来。
 */
function restoreFocus() {
  if (!pendingFocus) return;
  const focus = pendingFocus;
  pendingFocus = null;

  if (focus.role === 'sort') {
    const btn = refs.table && refs.table.querySelector(`[data-sort="${cssEscape(focus.action)}"]`);
    if (btn && typeof btn.focus === 'function') btn.focus({ preventScroll: true });
    return;
  }

  const row = refs.tbody && refs.tbody.querySelector(`tr[data-id="${cssEscape(focus.id)}"]`);
  if (!row) return;
  let target = null;
  if (focus.role === 'status-select') target = row.querySelector('select[data-role="status-select"]');
  else if (focus.role === 'toggle') target = row.querySelector('input[data-role="toggle"]');
  else if (focus.role === 'action') target = row.querySelector(`[data-action="${cssEscape(focus.action)}"]`);
  else target = row.querySelector('button, input, select');
  if (target && typeof target.focus === 'function') target.focus({ preventScroll: true });
}

/** CSS.escape 的兜底：组件 id 允许出现 dash/dot，拼进选择器前必须转义 */
function cssEscape(value) {
  const text = String(value);
  if (typeof CSS !== 'undefined' && typeof CSS.escape === 'function') return CSS.escape(text);
  return text.replace(/["\\\]]/g, '\\$&');
}

/* ============================================================================
 * 渲染：工具条
 * ========================================================================== */

function syncToolbar() {
  if (refs.searchInput && refs.searchInput.value !== filters.query) refs.searchInput.value = filters.query;

  if (refs.groupSelect) {
    const current = filters.group;
    clear(refs.groupSelect);
    refs.groupSelect.appendChild(h('option', { value: '', text: '全部分组' }));
    for (const [id, name] of groupOptions()) {
      refs.groupSelect.appendChild(h('option', { value: id, text: name }));
    }
    refs.groupSelect.value = optionsHas(refs.groupSelect, current) ? current : '';
    if (refs.groupSelect.value !== current) filters.group = refs.groupSelect.value;
  }

  if (refs.statusSelect) {
    const current = filters.status;
    clear(refs.statusSelect);
    refs.statusSelect.appendChild(h('option', { value: '', text: '全部状态' }));
    for (const key of statusOptions()) {
      refs.statusSelect.appendChild(h('option', { value: key, text: STATUS_LABELS[key] || key }));
    }
    refs.statusSelect.value = optionsHas(refs.statusSelect, current) ? current : '';
    if (refs.statusSelect.value !== current) filters.status = refs.statusSelect.value;
  }

  if (refs.resetBtn) {
    const active = Boolean(filters.query || filters.group || filters.status);
    refs.resetBtn.disabled = !active;
    refs.resetBtn.classList.toggle('is-active', active);
  }

  const total = components.length;
  const shown = visibleComponents().length;
  if (refs.countEl) {
    setText(refs.countEl, activeFilterText() ? `筛出 ${fmtNumber(shown)} / 共 ${fmtNumber(total)}` : `共 ${fmtNumber(total)} 个组件`);
  }
  if (refs.footerMeta) {
    const enabled = components.filter((c) => c.enabled).length;
    const abnormal = components.filter((c) => c.enabled && c.status !== 'operational').length;
    setText(refs.footerMeta, `启用 ${fmtNumber(enabled)} · 停用 ${fmtNumber(total - enabled)} · 非正常 ${fmtNumber(abnormal)}`);
  }
}

function optionsHas(selectEl, value) {
  if (!value) return true;
  return Array.from(selectEl.options).some((option) => option.value === value);
}

function activeFilterText() {
  const parts = [];
  if (filters.query) parts.push(`关键词「${filters.query}」`);
  if (filters.group) parts.push(`分组「${GROUP_FALLBACK[filters.group] || filters.group}」`);
  if (filters.status) parts.push(`状态「${STATUS_LABELS[filters.status] || filters.status}」`);
  return parts.join('、');
}

/* ============================================================================
 * 渲染：行与表
 * ========================================================================== */

/**
 * 状态单元格：行内下拉 + 色点。
 * 下拉「选中项 = 服务端当前状态」，用户挑一个新值后立刻拨回去，
 * 真正的切换要等确认框 + 后端返回；否则用户点「取消」会看到一个已经改过的界面。
 */
function statusSelectCell(component) {
  const busy = busyIds.has(component.id);
  const select = h('select', {
    class: 'select',
    id: `cmp-status-${component.id}`,
    'data-role': 'status-select',
    'data-action': 'status',
    'aria-label': `${component.name} 的当前状态：${STATUS_LABELS[component.status] || '未知'}，可在此修改`,
    disabled: busy,
    style: { minWidth: '132px', minHeight: '32px', fontSize: 'var(--fs-sm)' },
  }, STATUS_OPTIONS.map((key) => h('option', {
    value: key,
    text: STATUS_LABELS[key],
    selected: key === component.status,
  })));
  select.value = component.status;

  select.addEventListener('change', () => {
    const next = select.value;
    if (next === component.status) return;
    select.value = component.status;
    changeStatus(component, next).catch((err) => viewLog.error('改状态流程异常', err));
  });

  return h('div', {
    style: { display: 'flex', alignItems: 'center', gap: 'var(--sp-2)' },
  }, [statusDot(component.status), select]);
}

function toggleCell(component) {
  const input = h('input', {
    class: 'switch',
    type: 'checkbox',
    id: `cmp-enabled-${component.id}`,
    role: 'switch',
    'data-role': 'toggle',
    'data-action': 'toggle',
    checked: component.enabled,
    disabled: busyIds.has(component.id),
    'aria-label': `${component.name}：${component.enabled ? '已启用，点击停用' : '已停用，点击启用'}`,
  });
  input.addEventListener('change', () => {
    toggleEnabled(component, input, input.checked).catch((err) => {
      viewLog.error('切换启用状态异常', err);
      input.checked = component.enabled;
    });
  });
  // .switch 自带 24px 外观 + ::after 补到 40px 命中区，不需要额外包一层 label
  return input;
}

function buildRow(component) {
  const busy = busyIds.has(component.id);
  const row = h('tr', {
    class: `data-grid__row${component.enabled ? '' : ' is-disabled'}`,
    'data-id': component.id,
    'data-status': component.status,
  });

  // 名称：主名 + 描述/id 副标题（id 是排障时唯一可靠的标识，必须可见）
  row.appendChild(h('td', { class: 'data-grid__cell--wrap' }, [
    h('span', { class: 'data-grid__cell-title', text: component.name }),
    h('span', { class: 'data-grid__cell-sub' }, [
      h('code', { style: { fontFamily: 'var(--font-mono)' }, text: component.id }),
      component.description ? ` · ${component.description}` : '',
    ]),
    component.target && (component.target.host || component.target.url)
      ? h('span', { class: 'data-grid__cell-sub' }, [
        icon('server', { size: 12 }),
        ' ',
        String(component.target.url || `${component.target.host}${component.target.port ? `:${component.target.port}` : ''}`),
      ])
      : null,
  ]));

  row.appendChild(h('td', { class: 'data-grid__cell--nowrap' }, [
    h('span', { class: 'badge', text: component.groupName || '未分组' }),
  ]));

  row.appendChild(h('td', { class: 'data-grid__cell--nowrap' }, [
    h('span', { style: { color: 'var(--text-muted)' }, text: KIND_TEXT[component.kind] || component.kind || '—' }),
  ]));

  row.appendChild(h('td', { class: 'data-grid__cell--nowrap' }, [statusSelectCell(component)]));

  row.appendChild(latencyCell(component));

  row.appendChild(h('td', { class: 'data-grid__cell--num' }, [
    h('span', {
      class: uptimeBadgeClass(component.uptime90d),
      'data-role': 'uptime',
      text: fmtUptime(component.uptime90d),
      title: component.uptime90d === null ? '暂无 90 天采样数据' : `近 90 天可用率 ${fmtUptime(component.uptime90d)}`,
    }),
  ]));

  row.appendChild(h('td', { class: 'data-grid__cell--nowrap' }, [toggleCell(component)]));

  row.appendChild(h('td', { class: 'data-grid__cell--actions' }, [
    h('div', { class: 'data-grid__actions' }, [
      h('button', {
        class: 'data-grid__action',
        type: 'button',
        'data-action': 'edit',
        'data-role': 'action',
        disabled: busy,
        title: '把该组件状态标记为「正常运行」',
        'aria-label': `恢复 ${component.name} 为正常运行`,
        onclick: () => { changeStatus(component, 'operational').catch(() => {}); },
      }, [icon('check-circle', { size: 16 })]),
      h('button', {
        class: 'data-grid__action',
        type: 'button',
        'data-action': 'maintenance',
        'data-role': 'action',
        disabled: busy,
        title: '把该组件标记为维护中',
        'aria-label': `将 ${component.name} 标记为维护中`,
        onclick: () => { changeStatus(component, 'under_maintenance').catch(() => {}); },
      }, [icon('wrench', { size: 16 })]),
    ]),
  ]));

  // 停用的组件整行压暗（.is-disabled 由 admin.css 提供），同时给出读屏可感知的说明
  if (!component.enabled) row.setAttribute('aria-label', `${component.name}（已停用）`);
  return row;
}

/** 延迟单元格：只有 poor/bad 才染色（每个数字都挂徽章会让整列花掉） */
function latencyCell(component) {
  const text = fmtLatency(component.latencyMs);
  const tone = latencyTone(component.latencyMs);
  const badgeClass = tone === 'bad' ? 'badge badge-danger' : tone === 'poor' ? 'badge badge-warn' : '';
  return h('td', { class: 'data-grid__cell--num', 'data-role': 'latency' }, [
    badgeClass ? h('span', { class: badgeClass, text }) : h('span', { text }),
  ]);
}

/** 只更新一行里会随写操作变化的部分（避免整表重建导致焦点丢失） */
function updateRow(component) {
  if (!refs.tbody) return;
  const row = refs.tbody.querySelector(`tr[data-id="${cssEscape(component.id)}"]`);
  if (!row) return;
  row.classList.toggle('is-disabled', !component.enabled);
  row.setAttribute('data-status', component.status);
  if (component.enabled) row.removeAttribute('aria-label');
  else row.setAttribute('aria-label', `${component.name}（已停用）`);
  const select = row.querySelector('select[data-role="status-select"]');
  if (select) select.value = component.status;
  const toggle = row.querySelector('input[data-role="toggle"]');
  if (toggle) toggle.checked = component.enabled;
  const uptime = row.querySelector('[data-role="uptime"]');
  if (uptime) {
    uptime.textContent = fmtUptime(component.uptime90d);
    uptime.className = uptimeBadgeClass(component.uptime90d);
  }
}

function buildThead() {
  const headRow = h('tr', {});
  for (const column of COLUMNS) {
    if (!column.sortable) {
      headRow.appendChild(h('th', {
        scope: 'col',
        class: column.key === 'actions' ? 'data-grid__cell--actions' : '',
        text: column.label,
      }));
      continue;
    }
    const isActive = filters.sortKey === column.key;
    const ariaSort = isActive ? (filters.sortDir === 'asc' ? 'ascending' : 'descending') : 'none';
    const button = h('button', {
      class: 'data-grid__sort',
      type: 'button',
      'data-sort': column.key,
      title: `按${column.label}排序`,
    }, [
      h('span', { text: column.label }),
      icon(isActive && filters.sortDir === 'desc' ? 'chevron-down' : 'chevron-up', { size: 12 }),
    ]);
    button.addEventListener('click', () => toggleSort(column.key));
    headRow.appendChild(h('th', {
      scope: 'col',
      'aria-sort': ariaSort,
      class: column.numeric ? 'data-grid__cell--num' : '',
      style: { whiteSpace: 'nowrap' },
    }, [button]));
  }
  return h('thead', {}, [headRow]);
}

function toggleSort(key) {
  if (!SORTERS[key]) return;
  if (filters.sortKey === key) {
    filters.sortDir = filters.sortDir === 'asc' ? 'desc' : 'asc';
  } else {
    filters.sortKey = key;
    // 状态/可用率这类「越大越好」的列，默认从高到低更有用
    filters.sortDir = key === 'status' || key === 'uptime' ? 'desc' : 'asc';
  }
  pendingFocus = { id: '', role: 'sort', action: key };
  renderTable();
}

function buildEmptyRow() {
  const hasFilter = Boolean(filters.query || filters.group || filters.status);
  const cell = h('td', { colspan: String(COLUMNS.length) });
  cell.appendChild(emptyState({
    iconName: hasFilter ? 'filter' : 'server',
    title: hasFilter ? '没有匹配的组件' : '还没有配置任何组件',
    desc: hasFilter
      ? `当前筛选：${activeFilterText()}。换个关键词或清除筛选后再看。`
      : '后端 /admin/components 返回空列表。配置组件后这里会列出全部服务。',
    small: true,
    actions: hasFilter ? [h('button', {
      class: 'btn btn-outline btn-sm',
      type: 'button',
      onclick: () => resetFilters(),
    }, ['清除筛选'])] : [h('button', {
      class: 'btn btn-outline btn-sm',
      type: 'button',
      onclick: () => { load().catch(() => {}); },
    }, ['重新加载'])],
  }));
  return h('tr', { class: 'data-grid__row--empty' }, [cell]);
}

function renderTable() {
  if (!mounted || !refs.tbody) return;

  const rows = visibleComponents();
  clear(refs.tbody);

  if (!rows.length) {
    refs.tbody.appendChild(buildEmptyRow());
  } else {
    const frag = document.createDocumentFragment();
    for (const component of rows) frag.appendChild(buildRow(component));
    refs.tbody.appendChild(frag);
  }

  // thead 需要重建以同步 aria-sort
  if (refs.table) {
    const oldThead = refs.table.querySelector('thead');
    const newThead = buildThead();
    if (oldThead) oldThead.replaceWith(newThead);
    else refs.table.insertBefore(newThead, refs.tbody);
  }

  syncToolbar();
  restoreFocus();
}

/* ============================================================================
 * 渲染：提示条 / 失败态 / 骨架
 * ========================================================================== */

function updateBanner(err) {
  if (!refs.banner) return;
  const problems = [];
  if (demoMode) problems.push('组件配置接口暂不可用，当前展示的是状态页同步来的组件。修改操作不会发送到后端。');
  else if (err) problems.push(`组件配置接口异常：${(err && err.message) || '未知错误'}。当前显示的是状态接口的只读数据，修改可能失败。`);

  if (!problems.length) {
    hide(refs.banner);
    if (refs.bannerText) refs.bannerText.textContent = '';
    return;
  }
  show(refs.banner);
  refs.banner.className = `permission-hint permission-hint--${demoMode ? 'info' : 'danger'} permission-hint--block`;
  if (refs.bannerText) refs.bannerText.textContent = problems.join(' ');
}

function renderLoadFailure(err) {
  if (!refs.tbody) return;
  clear(refs.tbody);
  const cell = h('td', { colspan: String(COLUMNS.length) });
  cell.appendChild(emptyState({
    iconName: 'triangle-alert',
    title: '组件列表加载失败',
    desc: (err && err.message) ? `原因：${err.message}` : '请检查网络与闸机状态后重试。',
    actions: [h('button', {
      class: 'btn btn-outline btn-sm',
      type: 'button',
      onclick: () => { load().catch(() => {}); },
    }, ['重试'])],
  }));
  refs.tbody.appendChild(h('tr', { class: 'data-grid__row--empty' }, [cell]));
  syncToolbar();
}

/* ============================================================================
 * 筛选交互
 * ========================================================================== */

function resetFilters() {
  filters.query = '';
  filters.group = '';
  filters.status = '';
  if (refs.searchInput) refs.searchInput.value = '';
  renderTable();
  if (refs.searchInput) refs.searchInput.focus({ preventScroll: true });
}

/** 搜索防抖：每敲一个字就重建整张表在几十行规模下也够快，但会让读屏反复播报 */
function debounce(fn, wait = 180) {
  let timer = null;
  const wrapped = (...args) => {
    clearTimeout(timer);
    timer = setTimeout(() => fn(...args), wait);
  };
  wrapped.cancel = () => clearTimeout(timer);
  return wrapped;
}

/* ============================================================================
 * 挂载
 * ========================================================================== */

function buildToolbar() {
  refs.searchInput = h('input', {
    class: 'input',
    type: 'search',
    'data-role': 'search',
    placeholder: '搜索名称 / ID / 主机',
    'aria-label': '搜索组件',
    autocomplete: 'off',
    spellcheck: 'false',
    value: filters.query,
  });

  const onSearch = debounce(() => {
    filters.query = refs.searchInput ? refs.searchInput.value : '';
    renderTable();
  }, 180);
  refs.searchInput.addEventListener('input', onSearch);
  refs.searchInput.addEventListener('keydown', (event) => {
    if (event.key === 'Escape' && refs.searchInput.value) {
      event.preventDefault();
      refs.searchInput.value = '';
      onSearch.cancel();
      filters.query = '';
      renderTable();
    }
  });

  refs.groupSelect = h('select', {
    class: 'select',
    'data-role': 'group-filter',
    'aria-label': '按分组筛选',
  });
  refs.groupSelect.addEventListener('change', () => {
    filters.group = refs.groupSelect.value;
    renderTable();
  });

  refs.statusSelect = h('select', {
    class: 'select',
    'data-role': 'status-filter',
    'aria-label': '按状态筛选',
  });
  refs.statusSelect.addEventListener('change', () => {
    filters.status = refs.statusSelect.value;
    renderTable();
  });

  refs.resetBtn = h('button', {
    class: 'btn btn-ghost btn-sm',
    type: 'button',
    'data-role': 'reset',
    onclick: () => resetFilters(),
  }, ['清除筛选']);

  refs.refreshBtn = h('button', {
    class: 'btn btn-outline btn-sm',
    type: 'button',
    'data-role': 'refresh',
    onclick: () => { load().catch(() => {}); },
  }, [icon('refresh-cw', { size: 14 }), h('span', { text: '刷新' })]);

  refs.countEl = h('span', { class: 'data-grid__count', 'data-role': 'count' });

  return h('div', { class: 'data-grid__toolbar' }, [
    h('h2', { class: 'data-grid__title', text: '全部组件' }),
    refs.countEl,
    h('div', { class: 'data-grid__filters' }, [
      refs.searchInput,
      refs.groupSelect,
      refs.statusSelect,
      refs.resetBtn,
      refs.refreshBtn,
    ]),
  ]);
}

function buildTableSkeleton() {
  const rows = [0, 1, 2, 3, 4].map(() => h('tr', { class: 'data-grid__row', 'aria-hidden': 'true' }, [
    h('td', {}, [skeletonBlock({ width: '70%', height: 14 })]),
    h('td', {}, [skeletonBlock({ width: '48%', height: 14 })]),
    h('td', {}, [skeletonBlock({ width: '40%', height: 14 })]),
    h('td', {}, [skeletonBlock({ width: '80%', height: 20 })]),
    h('td', {}, [skeletonBlock({ width: '40%', height: 14 })]),
    h('td', {}, [skeletonBlock({ width: '52%', height: 14 })]),
    h('td', {}, [skeletonBlock({ width: '36px', height: 20 })]),
    h('td', {}, [skeletonBlock({ width: '56px', height: 20 })]),
  ]));
  return rows;
}

/**
 * 挂载视图。
 * @param {HTMLElement} el 容器（通常是 main.admin-content）
 * @returns {{unmount: () => void, reload: () => Promise<void>}}
 */
export function mountComponentsView(el) {
  if (!el || !(el instanceof Element)) {
    throw new TypeError('view-components.mount(el): 需要一个 Element 容器');
  }
  if (mounted) unmountComponentsView();

  mounted = true;
  destroyed = false;
  components = [];
  demoMode = false;
  filters.query = '';
  filters.group = '';
  filters.status = '';
  filters.sortKey = 'name';
  filters.sortDir = 'asc';
  busyIds.clear();
  pendingFocus = null;
  loadToken += 1;

  const inserted = [];
  const fragment = document.createDocumentFragment();

  /* 1) 提示条 */
  refs.bannerText = h('span', { class: 'permission-hint__text' });
  refs.banner = h('div', {
    class: 'permission-hint permission-hint--info permission-hint--block',
    hidden: true,
  }, [
    h('span', { class: 'permission-hint__icon', 'aria-hidden': 'true' }, [icon('triangle-alert', { size: 16 })]),
    refs.bannerText,
  ]);
  // .permission-hint 自带 display:flex，hidden 属性会被它盖掉，必须用行内 display:none
  refs.banner.style.display = 'none';
  fragment.appendChild(refs.banner);
  inserted.push(refs.banner);

  /* 2) 页头 */
  const header = h('header', { class: 'admin-page-header' }, [
    h('div', { class: 'admin-page-header__main' }, [
      h('p', { class: 'admin-page-header__eyebrow', text: 'COMPONENTS' }),
      h('h1', { class: 'admin-page-header__title', text: '组件状态管理' }),
      h('p', {
        class: 'admin-page-header__desc',
        text: '修改各服务的运行状态与启用开关。状态变更会立即反映到前台状态页，请谨慎操作。',
      }),
    ]),
    h('div', { class: 'admin-page-header__actions' }, [
      h('a', { class: 'btn btn-ghost btn-sm', href: '#/overview' }, [icon('arrow-right', { size: 14 }), h('span', { text: '返回概览' })]),
    ]),
  ]);
  fragment.appendChild(header);
  inserted.push(header);

  /* 3) 数据表 */
  refs.tbody = h('tbody', {});
  const skeletonRows = buildTableSkeleton();
  for (const row of skeletonRows) refs.tbody.appendChild(row);

  refs.table = h('table', { class: 'data-grid__table', id: 'components-table' }, [
    // thead 首帧只放静态表头，真正的排序状态由 renderTable 重建
    h('thead', {}, [h('tr', {}, COLUMNS.map((column) => h('th', {
      scope: 'col',
      class: column.numeric ? 'data-grid__cell--num' : '',
    }, [h('span', { text: column.label })])))]),
    refs.tbody,
  ]);

  refs.footerMeta = h('span', { class: 'data-grid__meta', 'data-role': 'footer-meta', text: '加载中…' });

  refs.grid = h('div', { class: 'data-grid' }, [
    buildToolbar(),
    h('div', { class: 'data-grid__scroll' }, [refs.table]),
    h('div', { class: 'data-grid__footer' }, [
      refs.footerMeta,
      h('span', { class: 'data-grid__meta', text: '状态变更立即生效，可随时再次修改' }),
    ]),
  ]);
  fragment.appendChild(refs.grid);
  inserted.push(refs.grid);

  /* 4) 读屏播报区 */
  refs.live = h('div', { class: 'sr-only', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
  fragment.appendChild(refs.live);
  inserted.push(refs.live);

  root = { host: el, inserted };
  el.appendChild(fragment);

  // 行内下拉的键盘快捷键：Alt+↑/↓ 直接切状态（给高频运维用，普通用户不会误触）
  disposers.push(on(el, 'keydown', 'select[data-role="status-select"]', (event, select) => {
    if (!event.altKey || (event.key !== 'ArrowUp' && event.key !== 'ArrowDown')) return;
    event.preventDefault();
    const index = STATUS_OPTIONS.indexOf(select.value);
    const nextIndex = event.key === 'ArrowDown'
      ? Math.min(STATUS_OPTIONS.length - 1, index + 1)
      : Math.max(0, index - 1);
    const next = STATUS_OPTIONS[nextIndex];
    if (!next || next === select.value) return;
    const id = select.closest('tr') && select.closest('tr').dataset.id;
    const component = components.find((c) => c.id === id);
    select.value = component ? component.status : select.value;
    if (component) changeStatus(component, next).catch(() => {});
  }));

  renderTable();
  load().catch((err) => {
    viewLog.error('首屏加载失败', err);
    renderLoadFailure(err);
  });

  // 句柄键名与其余后台视图一致（admin-app.js 认 refresh / destroy / leave），
  // 否则外壳会把本视图当成「无句柄」，顶栏刷新会退化成整页重挂
  return {
    refresh: () => load(),
    destroy: unmountComponentsView,
    leave: unmountComponentsView,
    unmount: unmountComponentsView,
    reload: () => load(),
  };
}

/** 卸载：解除委托监听，摘掉自己插入的节点（宿主的其它内容保持不动） */
export function unmountComponentsView() {
  destroyed = true;
  mounted = false;
  loadToken += 1;

  for (const off of disposers) {
    try { off(); } catch (err) { viewLog.warn('事件监听解除失败', err); }
  }
  disposers = [];

  if (root && Array.isArray(root.inserted)) {
    for (let i = root.inserted.length - 1; i >= 0; i -= 1) {
      const node = root.inserted[i];
      if (node && node.isConnected) node.remove();
    }
  }
  root = null;

  for (const key of Object.keys(refs)) refs[key] = null;
  components = [];
  busyIds.clear();
  pendingFocus = null;
  loading = false;
}

/** 只读快照，供外壳调试或测试断言（不含 DOM） */
export function getComponentsViewState() {
  return {
    mounted,
    demo: demoMode,
    total: components.length,
    visible: mounted ? visibleComponents().length : 0,
    filters: { ...filters },
    busy: Array.from(busyIds),
  };
}

export default { mount: mountComponentsView, unmount: unmountComponentsView, getState: getComponentsViewState };
