// @module status/services-app
// @depends core/api,core/bus,core/config,core/dom,core/format,core/icons,core/log,core/theme,core/ui,core/utils,gate/gate,gate/ui,status/component-card,status/demo-data,status/poller
//
// 服务明细页入口（web/services/index.html 只加载这一个 module）。
//
// 页面骨架（表头、工具条、页脚）是静态 HTML，本文件只做三件事：
//   1) 取数：/status/services + /status/incidents 一次拉全，搜索 / 筛选 / 排序全部在内存里做。
//      20 个组件 × 90 天历史一次就够，本地过滤比「每敲一个字打一次接口」快一个数量级；
//   2) 过滤：搜索（200ms 防抖，命中处 <mark> 高亮）+ 状态 chips（全部 / 仅异常 / 维护中）+ 表头排序；
//   3) 渲染：表格本体是 .services-table 的 9 列结构，行内容复用 status/component-card.js 的行渲染器
//      （密集模式 = showBars:false + wide:false）。该渲染器只负责行与卡片状态，展开面板里
//      「90 天柱条 / 响应时间折线 / 最近事件」三块由本文件按它的类名契约自行补齐。
//
// 七个不能违反的原则：
//  1. **首屏不等闸机**。gate.boot() 绝不 await：指纹采集 + PoW 会占主线程数秒，串行等待等于白屏。
//  2. **先订阅再启动**。GateManager 一开跑就连续发 GATE_STATE，晚订阅会漏掉最早的迁移。
//  3. **筛选不重建 DOM**。组结构不变时只切 tr[hidden]，展开面板、焦点、图表尺寸全部保留；
//     只有排序 / 组件集合变化才重建，并在重建后把焦点还给同一个控件。
//  4. **展开状态只有一份**。component-card 的行是 <button> 且自带 click 处理器，它只认识卡片内部的
//     面板，不认识表格里独占一行的详情行。本文件在 tr 的**捕获阶段**接管点击：先 stopPropagation
//     阻止它自己翻转，再统一调用 setComponentExpanded，让箭头、aria-expanded、详情行三者永远同步。
//  5. **所有取数只走一个入口**（load → fetchAll）。手动刷新与轮询共用同一个序号守卫，
//     迟到的旧响应一律丢弃，避免「慢回来的旧数据」盖掉「已经更新的新数据」。
//  6. **手动刷新不被吞**。在途时点「刷新」会排队补跑一轮（队列最多排 1 次），并且一定带 force。
//  7. **提示条与统计卡只增不减**。renderTable 负责重建表格，但绝不清理挂在它外面的提示条，
//     否则排序一次就会把「离线快照 / 刷新失败」的警示抹掉。

import { config, refreshSiteMeta } from '../core/config.js';
import { bus, EVT } from '../core/bus.js';
import { log } from '../core/log.js';
import { $, $$, h, clear, setText, domReady, debounce } from '../core/dom.js';
import { icon, hasIcon } from '../core/icons.js';
import { statusText, uptime as fmtUptime, latency as fmtLatency, latencyLevel, dateTime, timeHm, monthDay } from '../core/format.js';
import { initTheme, cycleTheme, getTheme } from '../core/theme.js';
import { toast } from '../core/ui.js';
import { clamp, withTimeout } from '../core/utils.js';
import { api } from '../core/api.js';
import { gate } from '../gate/gate.js';
import { mountDemoBadge, mountGateOverlay } from '../gate/ui.js';
import {
  renderComponentRow,
  updateComponentRow,
  destroyComponentRow,
  isComponentExpanded,
  setComponentExpanded,
} from './component-card.js';
import { renderUptimeBars } from './uptime-bars.js';
import { createPoller } from './poller.js';

const appLog = log.child('services');

/* ============================================================================
 * 常量
 * ========================================================================== */

const APP_VERSION = '1.0.0';

/** 搜索防抖：短于 200ms 的连续输入不重建表格，否则每敲一个字都要动 20 行 DOM */
const SEARCH_DEBOUNCE_MS = 200;
/** 等闸机的上限：超过就当「安全通道建立失败」，骨架不能无限转下去 */
const GATE_WAIT_MS = 20000;
/** 刷新按钮 loading 的最短展示时间：真实请求常常 <100ms，一闪而过反而像没反应 */
const REFRESH_MIN_FEEDBACK_MS = 360;
/** 事件列表一次取多少条：够覆盖 90 天里的全部事件，也不至于让首屏太重 */
const INCIDENT_LIMIT = 50;
/** 「最近事件」列的预览长度 */
const EVENT_PREVIEW_CHARS = 14;
/** 展开区「最近事件」最多列几条 */
const MAX_DETAIL_EVENTS = 5;
/** 响应时间曲线最多取多少个采样点 */
const MAX_LATENCY_POINTS = 120;
/** 轮询间隔的合理区间，与 status-app 保持一致 */
const POLL_MIN_MS = 5000;
const POLL_MAX_MS = 300000;
/** 折叠的分组记在 localStorage（键前缀与 core/storage.js 保持一致） */
const COLLAPSED_KEY = 'xinghe:services:collapsed-groups';

/** 组件状态枚举（docs/STATUS-MODEL.md §1） */
const STATUS_SET = new Set([
  'operational',
  'degraded_performance',
  'partial_outage',
  'major_outage',
  'under_maintenance',
]);

/**
 * 严重度排序（按 docs/STATUS-MODEL.md §1：维护中比性能下降更「重」）。
 * core/format.js 的 STATUS_SEVERITY 把这两项排反了，排序用那边的常量会得到「异常 2 个」却
 * 排到维护中之后的结果，所以本文件自持一份。
 */
const SEVERITY = Object.freeze({
  operational: 0,
  degraded_performance: 1,
  under_maintenance: 2,
  partial_outage: 3,
  major_outage: 4,
  unknown: 5,
});

/** 筛选 chip 的预设：静态 HTML 里已有的 data-filter 优先，缺失时按这份清单补齐 */
const FILTER_PRESETS = Object.freeze([
  { id: 'all', label: '全部' },
  { id: 'issues', label: '仅异常' },
  { id: 'under_maintenance', label: '维护中' },
]);
const FILTER_IDS = new Set(FILTER_PRESETS.map((p) => p.id));

/** 事件状态中文（与 component-card.js 的 INCIDENT_TEXT 保持同一口径） */
const INCIDENT_TEXT = Object.freeze({
  investigating: '调查中',
  identified: '已定位',
  monitoring: '监控中',
  resolved: '已解决',
  scheduled: '已计划',
  in_progress: '进行中',
  verifying: '验证中',
  completed: '已完成',
});

const MAINTENANCE_STATUSES = new Set(['scheduled', 'in_progress', 'verifying']);

/** 「空状态」图标：icons.js 没有 search-x 时退到已收录的 search，避免出现方块占位 */
const EMPTY_ICON = hasIcon('search-x') ? 'search-x' : 'search';

/** 表格列（顺序即 DOM 顺序，共 9 列；展开面板占满一整行） */
const COLUMNS = Object.freeze([
  { key: 'name', label: '组件', className: 'services-table__col-name', sortable: true },
  { key: 'status', label: '状态', className: 'services-table__col-status', sortable: true },
  { key: 'latency', label: '延迟', className: 'services-table__col-latency', sortable: true },
  { key: 'today', label: '今日', className: 'services-table__col-num', sortable: true },
  { key: 'week', label: '7 天', className: 'services-table__col-num', sortable: true },
  { key: 'month', label: '30 天', className: 'services-table__col-num', sortable: true },
  { key: 'ninety', label: '90 天', className: 'services-table__col-num', sortable: true },
  { key: 'events', label: '最近事件', className: 'services-table__col-events', sortable: false },
  { key: 'action', label: '展开', className: 'services-table__col-action', sortable: false },
]);

const SEL = Object.freeze({
  mount: ['#services-table', '[data-role="services-table"]'],
  toolbar: ['.services-toolbar', '[data-role="services-toolbar"]'],
  search: ['[data-role="search"]', '#service-search'],
  filter: ['[data-role="filter"]'],
  filterGroup: ['[data-role="filter-group"]', '.services-filters'],
  filterCount: ['[data-role="filter-count"]'],
  updated: ['[data-role="updated-time"]'],
  refresh: ['[data-role="refresh"]'],
  announcer: ['#services-announcer', '[data-role="announcer"]'],
});

/**
 * 本文件自己生成的类名（不在公共样式表里，样式以内联 <style> 注入）。
 * 列表页（组标题行 / 统计卡 / 展开面板的图块）是「表格 + 卡片」的混合结构，
 * 公共样式表没有对应规则；改别人的 CSS 文件会影响状态页，所以就近注入一份最小皮肤。
 * 颜色一律走 tokens.css 的 var(--xxx) —— 全局「CSS 禁止颜色字面量」的约束同样适用于这里。
 */
const STYLE_ID = 'services-app-style';
const STYLE_TEXT = `
[data-role="services-stats"]{display:flex;flex-wrap:wrap;gap:var(--sp-2) var(--sp-4);margin:0 0 var(--sp-3);padding:var(--sp-2) var(--sp-4);border:1px solid var(--border);border-radius:var(--radius-lg);background:var(--surface-card);box-shadow:var(--shadow-1);font-size:var(--fs-xs);color:var(--text-muted)}
.services-stat{display:inline-flex;align-items:baseline;gap:var(--sp-1)}
.services-stat__value{font-family:var(--font-mono);font-size:var(--fs-md);font-weight:var(--fw-semibold);color:var(--text-strong);font-variant-numeric:tabular-nums}
.services-stat[data-tone="warn"] .services-stat__value{color:var(--status-warn)}
.services-stat[data-tone="bad"] .services-stat__value{color:var(--status-down)}
.services-group-toggle{display:inline-flex;align-items:center;gap:var(--sp-1);margin-inline-end:var(--sp-2);padding:2px 4px;border:0;border-radius:var(--radius-xs);background:none;color:inherit;font:inherit;font-weight:var(--fw-semibold);cursor:pointer}
.services-group-toggle:hover{background:var(--surface-hover);color:var(--text)}
.services-group-toggle:focus-visible{outline:2px solid var(--brand-600);outline-offset:1px}
.services-group-toggle svg{width:14px;height:14px;transition:transform var(--dur-fast) var(--ease-out)}
[data-action="toggle-group"][aria-expanded="true"] svg{transform:rotate(180deg)}
.services-group-count{margin-inline-start:var(--sp-2);font-weight:var(--fw-normal);color:var(--text-subtle)}
.services-row .component-card,.services-row .component-card .component-row{display:flex}
.services-row .component-row{gap:var(--sp-2);padding:var(--sp-2) 0;border:0;border-radius:0}
.services-detail-row > td{padding:0;border-bottom:0}
.services-table [data-role="detail-cell"]{padding:0;border-bottom:0}
.services-detail-row .component-card .component-detail{border-bottom:0}
.services-detail{display:flex;flex-direction:column;gap:var(--sp-5);padding:var(--sp-5);background:var(--bg-subtle);border-block:1px solid var(--border-subtle)}
.services-detail__head{display:flex;flex-wrap:wrap;align-items:baseline;justify-content:space-between;gap:var(--sp-2) var(--sp-4)}
.services-detail__title{margin:0;font-size:var(--fs-sm);font-weight:var(--fw-semibold);color:var(--text)}
.services-detail__hint{font-size:var(--fs-2xs);color:var(--text-subtle)}
.services-detail__block{display:flex;flex-direction:column;gap:var(--sp-3);min-width:0}
.services-detail__events{display:flex;flex-direction:column;gap:var(--sp-2);margin:0;padding:0;list-style:none}
.services-detail__event{display:flex;align-items:baseline;gap:var(--sp-3);padding:var(--sp-2) var(--sp-3);border:1px solid var(--border-subtle);border-radius:var(--radius-sm);background:var(--surface-card);font-size:var(--fs-xs);min-width:0}
.services-detail__event-time{flex:0 0 auto;color:var(--text-subtle);font-variant-numeric:tabular-nums}
.services-detail__event-title{min-width:0;color:var(--text);overflow-wrap:anywhere}
.services-detail__event-badge{margin-inline-start:auto;flex:0 0 auto}
.services-detail__chart{width:100%;min-width:0;padding:var(--sp-2) var(--sp-3) var(--sp-1);border:1px solid var(--border);border-radius:var(--radius-md);background:var(--surface-card)}
.services-detail__chart canvas{display:block;width:100%;height:140px}
.services-detail__foot{display:flex;flex-wrap:wrap;gap:var(--sp-1) var(--sp-4);margin-top:var(--sp-1);font-size:var(--fs-2xs);color:var(--text-muted);font-variant-numeric:tabular-nums}
.services-hit{padding:0 1px;border-radius:var(--radius-xs);background:var(--status-warn-soft);color:var(--text);font-weight:var(--fw-semibold)}
.services-hit--strong{background:var(--status-maintenance-soft)}
.services-table__num[data-empty="true"]{color:var(--text-subtle)}
@media (forced-colors:active){.services-hit{outline:1px solid Highlight}}
`;

/* ============================================================================
 * 运行时状态
 * ========================================================================== */

const runtime = {
  /** @type {'idle'|'loading'|'ready'|'demo'|'error'} */
  phase: 'idle',
  demo: false,
  updatedAt: 0,
  /** 取数序号：只有最新一次的结果会被采用 */
  seq: 0,
  errors: 0,
};

const view = {
  /** @type {string} 'all' | 'issues' | 'under_maintenance' | 具体状态枚举 */
  filter: 'all',
  /** 已提交的关键字（防抖之后的那个值，已小写） */
  query: '',
  /** @type {string|null} */
  sortKey: null,
  /** @type {'asc'|'desc'} */
  sortDir: 'asc',
};

/** @type {null | {groups:Array<{id:string,name:string,components:Array}>, updatedAt:number}} */
let data = null;
/** @type {Array<object>} 全量事件（含已解决），用于「最近事件」列与展开区 */
let incidents = [];
/** @type {Map<string, Array<object>>} 组件 id → 影响它的事件（按时间倒序） */
let incidentsByComponent = new Map();
/** 上一次渲染用到的结构签名：一样就原地更新，不一样才重建 */
let lastSignature = '';

let mountEl = null;
let searchEl = null;
let countEl = null;
let updatedEl = null;
let announcerEl = null;
let refreshBtn = null;
let filterBtns = [];

/** @type {Array<{componentId:string, groupId:string, row:HTMLElement, groupRow:HTMLElement, detailRow:HTMLElement, card:HTMLElement, cells:object, detail:object|null, visible:boolean}>} */
let rowEntries = [];

let alertEl = null;
let statsEl = null;
let wrapEl = null;
/** @type {ReturnType<typeof createPoller>|null} */
let poller = null;
let gateReadyPromise = null;
let gateSettled = false;
let gateFailed = false;
let firstReadyHandled = false;
let booted = false;
let styleInjected = false;

/** 取数在途时是否还有一次「手动刷新」在排队 */
let refreshQueued = false;
/** @type {Promise<void>|null} */
let refreshInflight = null;

/** 折叠的分组（默认全部展开，和 cloudflarestatus 的服务页一致） */
const collapsedGroups = new Set();

/* ============================================================================
 * 小工具
 * ========================================================================== */

function isPlainObject(v) {
  return Boolean(v) && typeof v === 'object' && !Array.isArray(v);
}

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function isPageHidden() {
  return typeof document !== 'undefined' && document.visibilityState === 'hidden';
}

function firstMatch(selectors) {
  for (const sel of selectors) {
    try {
      const el = $(sel);
      if (el) return el;
    } catch (err) {
      appLog.debug(`选择器无效，已跳过：${sel}`, err);
    }
  }
  return null;
}

/** aria-live 节点连续写同一句话不会再次播报，所以先清空再写 */
function notify(message) {
  if (!announcerEl || !announcerEl.isConnected) return;
  const text = String(message || '');
  announcerEl.textContent = '';
  const write = () => { if (announcerEl && announcerEl.isConnected) announcerEl.textContent = text; };
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(write);
  else setTimeout(write, 0);
}

function friendlyError(err) {
  const code = (err && err.code) || '';
  switch (code) {
    case 'GATE_NOT_READY': return '安全通道尚未建立，请稍候重试。';
    case 'POW_FAILED':
    case 'TURNSTILE_FAILED':
    case 'FINGERPRINT_MISMATCH': return '安全校验未通过，请点击重试。';
    case 'NETWORK': return '网络连接失败，请检查网络后重试。';
    case 'TIMEOUT': return '请求超时，请稍后重试。';
    case 'RATE_LIMITED': return '请求过于频繁，请等一分钟再试。';
    case 'NOT_FOUND': return '服务明细接口暂不可用（404）。';
    default: return (err && err.message) || '未知错误，请稍后重试。';
  }
}

function pollIntervalMs() {
  const raw = config && config.poll ? Number(config.poll.statusMs) : NaN;
  return clamp(Number.isFinite(raw) && raw > 0 ? raw : 30000, POLL_MIN_MS, POLL_MAX_MS);
}

function readStored(key) {
  try {
    const raw = localStorage.getItem(key);
    if (!raw) return null;
    const box = JSON.parse(raw);
    return isPlainObject(box) && 'v' in box ? box.v : box;
  } catch (err) {
    appLog.debug(`读取本地存储失败：${key}`, err);
    return null;
  }
}

function writeStored(key, value) {
  try {
    localStorage.setItem(key, JSON.stringify({ v: value, e: 0 }));
  } catch (err) {
    // 隐私模式下写不进去是正常的：这些偏好只在当前页面生命周期内有效
    appLog.debug(`写入本地存储失败：${key}`, err);
  }
}

/** 注入本文件自带的样式（幂等）。样式表是公共资产，改它会影响别人的页面，所以就近注入 */
function injectStyles() {
  if (styleInjected || typeof document === 'undefined') return;
  styleInjected = true;
  if (document.getElementById(STYLE_ID)) return;
  const style = document.createElement('style');
  style.id = STYLE_ID;
  style.textContent = STYLE_TEXT;
  (document.head || document.documentElement).appendChild(style);
}

/* ============================================================================
 * 主题
 * ========================================================================== */

const THEME_LABEL = Object.freeze({ light: '浅色', dark: '深色', system: '跟随系统' });

/** 页面自带主题按钮只切图标与 aria-label；具体配色由 tokens.css 的 data-theme 决定 */
function renderThemeButton() {
  const btn = $('[data-theme-toggle]');
  if (!btn) return;
  const pref = getTheme();
  const label = THEME_LABEL[pref] || THEME_LABEL.system;
  btn.setAttribute('aria-label', `切换主题（当前：${label}）`);
  btn.setAttribute('title', `当前主题：${label}`);
  btn.dataset.theme = pref;
}

function wireThemeToggle() {
  const btn = $('[data-theme-toggle]');
  if (!btn) return;
  if (!btn.dataset.wired) {
    btn.dataset.wired = 'theme';
    if (btn.tagName === 'BUTTON' && !btn.getAttribute('type')) btn.setAttribute('type', 'button');
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      cycleTheme();
      renderThemeButton();
    });
    bus.on(EVT.THEME_CHANGED, renderThemeButton);
  }
  renderThemeButton();
}

/* ============================================================================
 * 闸机
 * ========================================================================== */

function gateReady() {
  if (gate.isReady()) return Promise.resolve();
  if (gateReadyPromise) return gateReadyPromise;

  gateReadyPromise = new Promise((resolve, reject) => {
    gateSettled = false;
    const offReady = bus.on(EVT.GATE_STATE, (payload) => {
      if (!payload || payload.state !== 'ready' || gateSettled) return;
      gateSettled = true;
      offReady();
      offFail();
      resolve();
    });
    const offFail = bus.on(EVT.GATE_FAIL || 'gate:fail', (err) => {
      if (gateSettled) return;
      gateSettled = true;
      offReady();
      offFail();
      // 置空：用户重试成功后 gateReady() 能开一条新的等待
      gateReadyPromise = null;
      reject(Object.assign(new Error('安全通道建立失败'), { code: (err && err.code) || 'GATE_ERROR' }));
    });
  });
  // 超时后调用方会放弃等待，先挂空 catch 防止 UnhandledRejection
  gateReadyPromise.catch(() => {});
  return gateReadyPromise;
}

/* ============================================================================
 * 数据归一化
 * ========================================================================== */

function normalizeHistory(raw) {
  if (!Array.isArray(raw)) return [];
  const out = [];
  for (const item of raw) {
    if (!isPlainObject(item)) continue;
    const day = typeof item.day === 'string' ? item.day.slice(0, 10) : '';
    if (!/^\d{4}-\d{2}-\d{2}$/.test(day)) continue;
    const value = toNumber(item.uptime);
    out.push({
      day,
      uptime: value === null ? null : clamp(value, 0, 100),
      status: STATUS_SET.has(item.status) ? item.status : '',
      incidentIds: Array.isArray(item.incidentIds) ? item.incidentIds.map(String) : [],
      incidents: Array.isArray(item.incidents) ? item.incidents : [],
    });
  }
  out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  return out;
}

function meanUptime(days) {
  let sum = 0;
  let counted = 0;
  for (const day of days) {
    if (day.uptime === null) continue;
    sum += day.uptime;
    counted += 1;
  }
  return counted > 0 ? round3(sum / counted) : null;
}

/** 四个口径：后端给了就用后端的，没给就从 history 现算，保证每一列都有数 */
function normalizeUptime(raw, history) {
  const block = isPlainObject(raw) ? raw : {};
  const last = history.length ? history[history.length - 1] : null;
  const pick = (value, fallback) => {
    const n = toNumber(value);
    const v = n === null ? fallback : n;
    return v === null || v === undefined ? null : clamp(v, 0, 100);
  };
  return {
    today: pick(block.today, last ? last.uptime : null),
    week: pick(block.week, history.length ? meanUptime(history.slice(-7)) : null),
    month: pick(block.month, history.length ? meanUptime(history.slice(-30)) : null),
    ninety: pick(block.ninety, history.length ? meanUptime(history) : null),
  };
}

function normalizeComponent(raw, group) {
  const history = normalizeHistory(raw.history);
  const latencyHistory = Array.isArray(raw.latencyHistory)
    ? raw.latencyHistory
      .map((p) => (isPlainObject(p) ? { t: toNumber(p.t) || 0, ms: toNumber(p.ms) } : null))
      .filter((p) => p && p.ms !== null)
      .slice(0, MAX_LATENCY_POINTS)
    : [];
  const uptime = normalizeUptime(raw.uptime, history);
  return {
    id: String(raw.id || '').trim(),
    name: String(raw.name || '').trim() || String(raw.id || '未命名组件'),
    description: String(raw.description || '').trim(),
    groupId: group.id,
    groupName: group.name,
    status: STATUS_SET.has(raw.status) ? raw.status : 'unknown',
    latencyMs: toNumber(raw.latencyMs) ?? (isPlainObject(raw.metrics) ? toNumber(raw.metrics.latencyMs) : null),
    uptime90d: toNumber(raw.uptime90d) ?? uptime.ninety,
    updatedAt: toNumber(raw.updatedAt),
    history,
    latencyHistory,
    uptime,
    raw,
  };
}

/**
 * 归一化 /status/services 响应。
 * api.js 的 unwrap 已经拆过 { ok, data }，这里再兜一层：离线快照与将来可能的直连调用
 * 都可能塞完整响应包进来，边界只在一个地方收口。
 */
function normalizeServices(raw) {
  if (!isPlainObject(raw)) throw new TypeError('服务明细响应不是对象');
  const box = raw.groups === undefined && isPlainObject(raw.data) ? raw.data : raw;
  if (!Array.isArray(box.groups)) throw new TypeError('服务明细响应缺少 groups 数组');

  const groups = [];
  const seen = new Set();
  for (const g of box.groups) {
    if (!isPlainObject(g) || g.id === undefined || g.id === null) continue;
    const group = { id: String(g.id), name: String(g.name || g.id || '未命名分组') };
    const components = [];
    for (const c of Array.isArray(g.components) ? g.components : []) {
      if (!isPlainObject(c)) continue;
      const component = normalizeComponent(c, group);
      // 组件 id 是展开面板的锚点与行 key，重复会让两行互相覆盖，直接丢弃后出现的
      if (!component.id || seen.has(component.id)) continue;
      seen.add(component.id);
      components.push(component);
    }
    groups.push({ ...group, components });
  }

  return { groups, updatedAt: toNumber(box.updatedAt) || Date.now() };
}

function isResolvedIncident(inc) {
  return inc.status === 'resolved' || inc.status === 'completed';
}

function isMaintenanceIncident(inc) {
  return inc.impact === 'maintenance' || MAINTENANCE_STATUSES.has(inc.status);
}

/** 事件列表归一化（docs/API.md §2.3 / §2.4）：兼容裸数组与 { incidents, total } 两种包法 */
function normalizeIncidents(raw) {
  const list = Array.isArray(raw) ? raw : (isPlainObject(raw) && Array.isArray(raw.incidents) ? raw.incidents : []);
  const out = [];
  for (const item of list) {
    if (!isPlainObject(item)) continue;
    out.push({
      id: String(item.id || ''),
      title: String(item.title || '').trim() || '未命名事件',
      status: typeof item.status === 'string' ? item.status : '',
      impact: typeof item.impact === 'string' ? item.impact : '',
      affectedComponents: Array.isArray(item.affectedComponents) ? item.affectedComponents.map(String) : [],
      startedAt: toNumber(item.startedAt) || 0,
      resolvedAt: toNumber(item.resolvedAt),
    });
  }
  out.sort((a, b) => b.startedAt - a.startedAt);
  return out;
}

function indexIncidents(list) {
  incidents = list;
  incidentsByComponent = new Map();
  for (const inc of list) {
    for (const id of inc.affectedComponents) {
      let bucket = incidentsByComponent.get(id);
      if (!bucket) { bucket = []; incidentsByComponent.set(id, bucket); }
      bucket.push(inc);
    }
  }
}

function incidentsFor(componentId) {
  return incidentsByComponent.get(componentId) || [];
}

/** 该组件当前是否有「进行中」事件（用于「最近事件」列的徽章） */
function activeIncidentFor(componentId) {
  for (const inc of incidentsFor(componentId)) {
    if (!isResolvedIncident(inc) && !isMaintenanceIncident(inc)) return inc;
  }
  return null;
}

/* ============================================================================
 * 统计
 * ========================================================================== */

function computeStats(groups) {
  let total = 0;
  let ok = 0;
  let abnormal = 0;
  let maintenance = 0;
  let uptimeSum = 0;
  let uptimeCount = 0;
  for (const group of groups) {
    for (const component of group.components) {
      total += 1;
      if (component.status === 'operational') ok += 1;
      else if (component.status === 'under_maintenance') maintenance += 1;
      else abnormal += 1;
      if (component.uptime.ninety !== null) {
        uptimeSum += component.uptime.ninety;
        uptimeCount += 1;
      }
    }
  }
  return {
    total,
    ok,
    // 口径说明：顶部「异常」只统计真故障（中断 / 性能下降），维护中单独一项；
    // 筛选 chip「仅异常」则是「非正常运行」的并集（含维护中），两处文案与含义都对得上各自的标题。
    abnormal,
    maintenance,
    // 按组件等权平均：契约里没有采样次数权重，缺数据的组件不参与（否则会被当成 0% 拉低整体）
    avgUptime: uptimeCount > 0 ? round3(uptimeSum / uptimeCount) : null,
  };
}

/* ============================================================================
 * 过滤 / 排序
 * ========================================================================== */

function normalizeText(text) {
  return String(text || '').trim().toLowerCase();
}

function matchesFilter(component, filter) {
  if (filter === 'issues') return component.status !== 'operational';
  if (STATUS_SET.has(filter)) return component.status === filter;
  return true;
}

/** 搜索命中：名称 / 描述 / id / 分组名，任一包含即可（不区分大小写） */
function matchesQuery(component, query) {
  if (!query) return true;
  const haystack = [component.name, component.description, component.id, component.groupName]
    .map(normalizeText)
    .join('\u0000');
  return haystack.includes(query);
}

function sortValue(component, key) {
  switch (key) {
    case 'name': return component.name;
    case 'status': return SEVERITY[component.status] ?? 9;
    case 'latency': return component.latencyMs === null ? Number.POSITIVE_INFINITY : component.latencyMs;
    case 'today':
    case 'week':
    case 'month':
    case 'ninety': return component.uptime[key] === null ? -1 : component.uptime[key];
    default: return 0;
  }
}

function compareComponents(a, b) {
  const dir = view.sortDir === 'desc' ? -1 : 1;
  const va = sortValue(a, view.sortKey);
  const vb = sortValue(b, view.sortKey);
  if (typeof va === 'string' || typeof vb === 'string') {
    return String(va).localeCompare(String(vb), 'zh-CN') * dir;
  }
  if (va === vb) return 0;
  return (va < vb ? -1 : 1) * dir;
}

/**
 * 把数据投影成「分组 + 每个组件是否可见」，数组顺序即渲染顺序。
 * 分组始终完整保留（顺序与后端一致），可见性由 hidden 决定 ——
 * 这样筛选时不需要重建 DOM，展开状态与焦点都能保住。
 */
function projectView() {
  if (!data) return [];
  return data.groups.map((group) => {
    const items = group.components.map((component) => ({
      component,
      visible: matchesFilter(component, view.filter) && matchesQuery(component, view.query),
    }));
    if (view.sortKey) items.sort((x, y) => compareComponents(x.component, y.component));
    return {
      id: group.id,
      name: group.name,
      items,
      visible: items.some((item) => item.visible),
    };
  });
}

/* ============================================================================
 * 高亮
 * ========================================================================== */

function escapeRegExp(text) {
  return text.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

/**
 * 把命中的子串包成 <mark>。
 * 用 DOM 节点而不是 innerHTML：组件名与描述来自接口（离线快照里也可能有 HTML 特殊字符），
 * 拼接字符串等于开了一个持久化的 XSS 口子。
 */
function highlight(text, query, strong = false) {
  const source = String(text || '');
  const wrapper = h('span');
  if (!query || !source) {
    wrapper.textContent = source;
    return wrapper;
  }
  const re = new RegExp(`(${escapeRegExp(query)})`, 'gi');
  let cursor = 0;
  let match;
  let guard = 0;
  while ((match = re.exec(source)) !== null && guard < 200) {
    guard += 1;
    if (match[0] === '') { re.lastIndex += 1; continue; }
    if (match.index > cursor) wrapper.appendChild(document.createTextNode(source.slice(cursor, match.index)));
    wrapper.appendChild(h('mark', { class: strong ? 'services-hit services-hit--strong' : 'services-hit', text: match[0] }));
    cursor = match.index + match[0].length;
  }
  if (cursor < source.length) wrapper.appendChild(document.createTextNode(source.slice(cursor)));
  return wrapper;
}

/** 把高亮写回 component-card 渲染出的名称 / 描述节点（它自己不认关键字） */
function refreshHighlights(entry) {
  const list = entry ? [entry] : rowEntries;
  for (const item of list) {
    const component = findComponent(item.componentId);
    if (!component) continue;
    const row = item.card.querySelector('.component-row');
    if (!row) continue;
    const nameEl = row.querySelector('.component-row__name');
    const descEl = row.querySelector('.component-row__desc');
    if (nameEl) {
      clear(nameEl);
      nameEl.appendChild(highlight(component.name, view.query, true));
    }
    if (descEl) {
      clear(descEl);
      descEl.appendChild(highlight(component.description, view.query, false));
      descEl.hidden = component.description === '';
    }
  }
}

/* ============================================================================
 * 单元格渲染
 * ========================================================================== */

function pillNode(status) {
  return h('span', { class: 'status-pill status-pill--sm', dataset: { status } }, [
    h('span', { class: 'status-pill__text', text: statusText(status) }),
  ]);
}

function uptimeNode(value, strong = false) {
  const el = h('span', {
    class: strong ? 'services-table__num services-table__num--strong' : 'services-table__num',
    text: fmtUptime(value),
  });
  if (value === null) {
    el.title = '当天没有采样';
    el.dataset.empty = 'true';
  }
  return el;
}

function latencyCellNode(component) {
  if (component.latencyMs === null) {
    return h('span', { class: 'services-table__num', text: '--', title: '当前没有延迟采样' });
  }
  // 借 component-card 的 .component-row__latency[data-level] 上色：延迟分级的口径只来自 format.js
  return h('span', {
    class: 'component-row__latency',
    dataset: { level: latencyLevel(component.latencyMs) },
    text: fmtLatency(component.latencyMs),
  });
}

/** 「最近事件」列：优先展示进行中的事件，其次展示最近一次历史事件 */
function recentEventNode(component) {
  const active = activeIncidentFor(component.id);
  if (active) {
    return h('span', {
      class: 'incident-badge',
      dataset: { status: active.status || 'monitoring' },
      text: INCIDENT_TEXT[active.status] || '事件',
      title: active.title,
    });
  }
  const last = component.history
    .slice()
    .reverse()
    .find((day) => day.incidentIds.length > 0 || day.incidents.length > 0);
  if (!last) return h('span', { class: 'services-table__num', text: '—', title: '最近 90 天没有影响该组件的事件' });
  const first = last.incidents[0];
  const label = (first && first.title) || last.incidentIds[0] || '事件';
  const preview = label.length > EVENT_PREVIEW_CHARS ? `${label.slice(0, EVENT_PREVIEW_CHARS)}…` : label;
  const el = h('span', { class: 'services-table__num', text: preview });
  // 预览被截断时把完整标题放进 title 与读屏名；未截断时可见文字本身就是完整信息，
  // 再挂 aria-label 反而会触发「Label in Name」告警
  el.title = `${last.day} · ${label}`;
  if (preview !== label) el.setAttribute('aria-label', `最近事件：${label}（${last.day}）`);
  return el;
}

/** 形状取自 Lucide ChevronDown（vendor 副本里同一条 path） */
function chevronNode(flip = false) {
  const ns = 'http://www.w3.org/2000/svg';
  const el = document.createElementNS(ns, 'svg');
  for (const [k, v] of Object.entries({
    viewBox: '0 0 24 24',
    width: '16',
    height: '16',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '2',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  })) el.setAttribute(k, v);
  const path = document.createElementNS(ns, 'path');
  path.setAttribute('d', 'm6 9 6 6 6-6');
  el.appendChild(path);
  if (flip) el.style.transform = 'rotate(180deg)';
  return el;
}

/**
 * 把 component-card 的行放进表格单元格。
 *
 * 为什么要在行内做「减法」：
 *  - component-card 的行自带状态胶囊 / 延迟 / 90 天可用率 / 箭头，而表格把这些信息拆成了独立列，
 *    原样保留会出现两套重复信息，所以只留「状态点 + 名称 + 描述」，其余节点隐藏；
 *  - 行是 <button>，按钮的 aria-label 只含部分可见文字会违反 WCAG 2.5.3，
 *    表格里改由按钮内容承担语义（状态点 aria-hidden，剩名称 + 描述），信息完整且不重复。
 */
function buildRowCells(component, card, expanded) {
  const row = card.firstElementChild;
  if (row && row.classList.contains('component-row')) {
    row.removeAttribute('aria-label');
    const meta = row.querySelector('.component-row__meta');
    const chevron = row.querySelector('.component-row__chevron');
    if (meta) meta.hidden = true;
    if (chevron) chevron.hidden = true;
  }

  const detailId = `detail-${component.id}`;
  const nameCell = h('td', {
    class: 'services-table__col-name',
    // 行按钮自己已有内边距，单元格再去一份会造成双重留白
    style: { padding: '0' },
  }, [card]);

  const actionBtn = h('button', {
    type: 'button',
    class: 'services-table__action',
    'aria-expanded': String(expanded),
    'aria-label': expanded ? `收起 ${component.name} 的明细` : `展开 ${component.name} 的明细`,
    // 动作按钮与行按钮控制同一个面板：把 controls 补上，读屏才知道「展开的是什么」
    'aria-controls': detailId,
    title: expanded ? '收起明细' : '展开明细',
    // 行按钮已经是键盘入口，这里只给鼠标一个明确的点击区，不额外占用 Tab 位
    tabindex: '-1',
  }, [chevronNode(expanded)]);

  const statusCell = h('td', { class: 'services-table__col-status services-table__status' }, [pillNode(component.status)]);
  const latencyCell = h('td', { class: 'services-table__col-latency' }, [latencyCellNode(component)]);
  const todayCell = h('td', { class: 'services-table__col-num' }, [uptimeNode(component.uptime.today)]);
  const weekCell = h('td', { class: 'services-table__col-num' }, [uptimeNode(component.uptime.week)]);
  const monthCell = h('td', { class: 'services-table__col-num' }, [uptimeNode(component.uptime.month)]);
  const ninetyCell = h('td', { class: 'services-table__col-num services-table__col-uptime' }, [uptimeNode(component.uptime.ninety, true)]);
  const eventsCell = h('td', { class: 'services-table__col-events' }, [recentEventNode(component)]);
  const actionCell = h('td', { class: 'services-table__col-action services-table__actions' }, [actionBtn]);

  const cells = [
    nameCell, statusCell, latencyCell, todayCell, weekCell, monthCell, ninetyCell, eventsCell, actionCell,
  ];
  // 首屏的单元格也算「已经画过一遍」，签名沿用了 patchRowCells 的口径，
  // 这样第一次轮询时没有变化的格子不会被重画
  todayCell.dataset.sig = `t:${component.uptime.today}`;
  weekCell.dataset.sig = `w:${component.uptime.week}`;
  monthCell.dataset.sig = `m:${component.uptime.month}`;
  ninetyCell.dataset.sig = `n:${component.uptime.ninety}`;
  latencyCell.dataset.sig = `l:${component.latencyMs}`;
  eventsCell.dataset.sig = eventCellSignature(component);
  statusCell.dataset.status = component.status;
  return {
    cells,
    refs: {
      statusCell,
      latencyCell,
      todayCell,
      weekCell,
      monthCell,
      ninetyCell,
      eventsCell,
      actionBtn,
    },
  };
}

/**
 * 原地刷新一行里「由本文件渲染的单元格」。
 * 轮询命中「结构没变」分支时走这里：component-card 的 updateComponentRow 只认识它自己的
 * 行内元素（状态胶囊等已被表格隐藏），五列数值必须由本文件自己同步，否则数字会停在首屏。
 * 每个单元格记一个签名，签名没变就不碰 DOM —— 30s 一次的轮询不该无谓地重建 20×5 个节点。
 */
function patchRowCells(entry) {
  const component = findComponent(entry.componentId);
  if (!component) return;
  const { refs } = entry;

  if (refs.statusCell && refs.statusCell.dataset.status !== component.status) {
    refs.statusCell.dataset.status = component.status;
    clear(refs.statusCell);
    refs.statusCell.appendChild(pillNode(component.status));
  }

  const swap = (cell, signature, build) => {
    if (!cell || cell.dataset.sig === signature) return;
    cell.dataset.sig = signature;
    clear(cell);
    cell.appendChild(build());
  };

  swap(refs.latencyCell, `l:${component.latencyMs}`, () => latencyCellNode(component));
  swap(refs.todayCell, `t:${component.uptime.today}`, () => uptimeNode(component.uptime.today));
  swap(refs.weekCell, `w:${component.uptime.week}`, () => uptimeNode(component.uptime.week));
  swap(refs.monthCell, `m:${component.uptime.month}`, () => uptimeNode(component.uptime.month));
  swap(refs.ninetyCell, `n:${component.uptime.ninety}`, () => uptimeNode(component.uptime.ninety, true));
  swap(refs.eventsCell, eventCellSignature(component), () => recentEventNode(component));

  if (entry.row.dataset.status !== component.status) entry.row.dataset.status = component.status;
}

/** 「最近事件」单元格的签名：决定它要不要重画，避免每轮轮询都重建一次徽章 */
function eventCellSignature(component) {
  const active = activeIncidentFor(component.id);
  if (active) return `a:${active.id}:${active.status}`;
  const last = component.history
    .slice()
    .reverse()
    .find((day) => day.incidentIds.length > 0 || day.incidents.length > 0);
  if (!last) return 'none';
  const first = last.incidents[0];
  return `h:${last.day}:${(first && first.title) || last.incidentIds[0] || ''}`;
}

/* ============================================================================
 * 展开面板（90 天柱条 / 响应时间 / 最近事件）
 * ========================================================================== */

/**
 * 组件自己的「最近事件」：接口里有全量事件就用全量（含 90 天前的已解决事件），
 * 接口缺失时退回 history 里的 incidentId + 标题。
 */
function componentIncidents(component) {
  const fromApi = incidentsFor(component.id);
  if (fromApi.length) return fromApi.slice(0, MAX_DETAIL_EVENTS);
  const out = [];
  const seen = new Set();
  for (let i = component.history.length - 1; i >= 0 && out.length < MAX_DETAIL_EVENTS; i -= 1) {
    const day = component.history[i];
    const list = day.incidents.length ? day.incidents : day.incidentIds.map((id) => ({ id, title: id }));
    for (const inc of list) {
      const id = String(inc.id || inc.title || '');
      if (!id || seen.has(id)) continue;
      seen.add(id);
      out.push({
        id,
        title: String(inc.title || id),
        status: typeof inc.status === 'string' ? inc.status : 'resolved',
        startedAt: toTimestamp(day.day),
      });
    }
  }
  return out;
}

function toTimestamp(day) {
  if (!day) return 0;
  const ms = Date.parse(`${day}T00:00:00`);
  return Number.isFinite(ms) ? ms : 0;
}

function latencySeriesOf(component) {
  if (component.latencyHistory.length >= 2) return component.latencyHistory;
  // 没有延迟序列时退化成「延迟 vs 当天可用率」没有意义，直接不画
  return [];
}

/**
 * 构造展开面板的内容。
 * root 挂进详情行；后续刷新统一走 paintDetailPanel(root → panel)，只改数值与图，不重建 DOM。
 */
function buildDetailPanel(component) {
  const root = h('div', {
    class: 'services-detail',
    role: 'region',
    'aria-label': `${component.name} 运行明细`,
  });

  const hint = h('span', { class: 'services-detail__hint' });
  root.appendChild(h('div', { class: 'services-detail__head' }, [
    h('h3', { class: 'services-detail__title', text: `${component.name} · 运行明细` }),
    hint,
  ]));

  // 1) 可用率四段
  const metrics = h('ul', { class: 'metrics-grid' });
  const metricRefs = {};
  for (const [key, label] of [['today', '今日'], ['week', '近 7 天'], ['month', '近 30 天'], ['ninety', '近 90 天']]) {
    const value = h('span', { class: 'metrics-grid__value', text: fmtUptime(component.uptime[key]) });
    const item = h('li', { class: 'metrics-grid__item' }, [
      value,
      h('span', { class: 'metrics-grid__label', text: label }),
    ]);
    const status = uptimeToStatus(component.uptime[key]);
    if (status) item.dataset.status = status;
    metricRefs[key] = { item, value };
    metrics.appendChild(item);
  }
  root.appendChild(h('div', { class: 'services-detail__block' }, [
    h('h4', { class: 'services-detail__title', text: '可用率' }),
    metrics,
  ]));

  // 2) 90 天柱条（口径见 docs/STATUS-MODEL.md §5，渲染交给 status/uptime-bars.js）
  const barsHost = h('div', { class: 'services-detail__block' });
  root.appendChild(barsHost);

  // 3) 响应时间折线（canvas 由本文件画；graph.js 的渲染器在展开时按需加载）
  const chartFoot = h('div', { class: 'services-detail__foot' });
  const chartWrap = h('div', { class: 'services-detail__chart' }, [chartFoot]);
  root.appendChild(h('div', { class: 'services-detail__block' }, [
    h('h4', { class: 'services-detail__title', text: '响应时间（最近 12 小时）' }),
    chartWrap,
  ]));

  // 4) 最近事件
  const events = h('ul', { class: 'services-detail__events' });
  const eventsEmpty = h('p', {
    class: 'services-detail__hint',
    text: '最近 90 天没有影响该组件的事件。',
    hidden: true,
  });
  root.appendChild(h('div', { class: 'services-detail__block' }, [
    h('h4', { class: 'services-detail__title', text: '最近事件' }),
    events,
    eventsEmpty,
  ]));

  const panel = {
    root,
    refs: { hint, metricRefs, barsHost, chartWrap, chartFoot, events, eventsEmpty },
    chart: null,
    barsSignature: '',
    eventSignature: '',
  };

  paintDetailPanel(panel, component);
  return panel;
}

function uptimeToStatus(value) {
  if (value === null) return null;
  if (value >= 99.5) return null;
  if (value >= 98) return 'degraded_performance';
  if (value >= 90) return 'partial_outage';
  return 'major_outage';
}

function detailHint(component) {
  if (!component.updatedAt) return '最后检查时间未知';
  return `最后检查 ${dateTime(component.updatedAt)}`;
}

/** 面板内容：数值原地更新，柱条与事件只在签名变化时重建，折线走 graph.js 的 update */
function paintDetailPanel(panel, component) {
  setText(panel.refs.hint, detailHint(component));

  for (const [key, entry] of Object.entries(panel.refs.metricRefs)) {
    setText(entry.value, fmtUptime(component.uptime[key]));
    const status = uptimeToStatus(component.uptime[key]);
    if (status) entry.item.dataset.status = status;
    else delete entry.item.dataset.status;
  }

  const barsSig = `${component.history.length}|${component.history.length ? component.history[component.history.length - 1].day : ''}`;
  if (barsSig !== panel.barsSignature) {
    panel.barsSignature = barsSig;
    clear(panel.refs.barsHost);
    panel.refs.barsHost.appendChild(h('h4', { class: 'services-detail__title', text: '近 90 天可用率' }));
    if (component.history.length) {
      try {
        panel.refs.barsHost.appendChild(renderUptimeBars(component.history, { compact: false }));
      } catch (err) {
        appLog.warn('柱条渲染失败，已跳过', err);
        panel.refs.barsHost.appendChild(h('p', { class: 'services-detail__hint', text: '柱条暂时无法渲染。' }));
      }
    } else {
      panel.refs.barsHost.appendChild(h('p', { class: 'services-detail__hint', text: '暂无 90 天历史数据。' }));
    }
  }

  const eventSig = componentIncidents(component).map((inc) => `${inc.id}:${inc.status}`).join('|');
  if (eventSig !== panel.eventSignature) {
    panel.eventSignature = eventSig;
    renderDetailEvents(panel, component);
  }

  paintLatencyChart(panel, component);
}

function renderDetailEvents(panel, component) {
  const list = componentIncidents(component);
  clear(panel.refs.events);
  panel.refs.events.hidden = list.length === 0;
  panel.refs.eventsEmpty.hidden = list.length > 0;
  for (const inc of list) {
    const time = h('span', {
      class: 'services-detail__event-time',
      text: inc.startedAt ? `${monthDay(inc.startedAt)} ${timeHm(inc.startedAt)}` : '--',
    });
    panel.refs.events.appendChild(h('li', { class: 'services-detail__event' }, [
      time,
      h('span', { class: 'services-detail__event-title', text: inc.title }),
      h('span', {
        class: 'incident-badge services-detail__event-badge',
        dataset: { status: inc.status || 'monitoring' },
        text: INCIDENT_TEXT[inc.status] || inc.status || '事件',
      }),
    ]));
  }
}

/**
 * 折线图：优先用 status/graph.js 的 canvas 渲染器（颜色现读令牌、带主题重绘与键盘逐点查看）；
 * 模块缺失或 canvas 不可用时退化为文字摘要 —— 展开面板仍然可用，只是没有曲线。
 */
function paintLatencyChart(panel, component) {
  const series = latencySeriesOf(component);
  const values = series.map((p) => p.ms);
  clear(panel.refs.chartFoot);

  if (values.length < 2) {
    if (panel.chart) { panel.chart.destroy(); panel.chart = null; }
    const canvas = panel.refs.chartWrap.querySelector('canvas');
    if (canvas) canvas.remove();
    let empty = panel.refs.chartWrap.querySelector('.services-detail__hint');
    if (!empty) {
      empty = h('p', { class: 'services-detail__hint', text: '样本不足，暂无响应时间曲线。' });
      panel.refs.chartWrap.insertBefore(empty, panel.refs.chartFoot);
    }
    return;
  }

  const min = Math.min(...values);
  const max = Math.max(...values);
  const avg = values.reduce((sum, v) => sum + v, 0) / values.length;
  panel.refs.chartFoot.appendChild(h('span', { text: `最低 ${Math.round(min)} ms` }));
  panel.refs.chartFoot.appendChild(h('span', { text: `平均 ${Math.round(avg)} ms` }));
  panel.refs.chartFoot.appendChild(h('span', { text: `最高 ${Math.round(max)} ms` }));
  panel.refs.chartFoot.appendChild(h('span', { text: `${values.length} 次采样` }));

  if (panel.chart) {
    panel.chart.update(series.map((p) => ({ v: p.ms, t: p.t || null })));
    return;
  }

  let canvas = panel.refs.chartWrap.querySelector('canvas');
  if (!canvas) {
    canvas = h('canvas', { class: 'rt-chart__canvas', 'aria-label': `${component.name} 响应时间趋势图` });
    panel.refs.chartWrap.insertBefore(canvas, panel.refs.chartFoot);
  }

  const pending = canvas;
  import('./graph.js')
    .then((mod) => {
      if (!pending.isConnected) return;
      if (!mod || typeof mod.renderLineChart !== 'function') {
        pending.remove();
        return;
      }
      panel.chart = mod.renderLineChart(pending, series.map((p) => ({ v: p.ms, t: p.t || null })), {
        color: '--st',
        fillGradient: true,
        yFormatter: (v) => `${Math.round(v)}`,
        xFormatter: (point) => (point && point.t ? timeHm(point.t) : ''),
        ariaLabel: `${component.name} 响应时间走势`,
      });
    })
    .catch((err) => {
      appLog.warn('status/graph.js 不可用，响应时间只显示数值摘要', err && err.message ? err.message : err);
      pending.remove();
    });
}

function destroyDetailPanel(panel) {
  if (!panel) return;
  if (panel.chart) { panel.chart.destroy(); panel.chart = null; }
}

/* ============================================================================
 * 表格骨架
 * ========================================================================== */

function buildThead() {
  const thead = h('thead');
  const tr = h('tr');
  for (const col of COLUMNS) {
    const th = h('th', { scope: 'col', class: col.className, id: `services-col-${col.key}` });
    if (col.sortable) {
      const btn = h('button', {
        type: 'button',
        class: 'services-table__sort',
        dataset: { sort: col.key },
        'aria-label': `按${col.label}排序`,
        title: `按${col.label}排序`,
      }, [col.label]);
      th.appendChild(btn);
      th.setAttribute('aria-sort', 'none');
    } else {
      th.textContent = col.label;
    }
    tr.appendChild(th);
  }
  thead.appendChild(tr);
  return thead;
}

function buildGroupRow(groupId, groupName, shown, total) {
  const open = !collapsedGroups.has(groupId);
  const btn = h('button', {
    type: 'button',
    class: 'services-group-toggle',
    'aria-expanded': String(open),
    'aria-label': `${open ? '折叠' : '展开'}${groupName}`,
    dataset: { action: 'toggle-group', groupId },
  }, [chevronNode(!open)]);
  const count = h('span', {
    class: 'services-group-count',
    text: shown === total ? `${total} 个组件` : `${shown} / ${total} 个组件`,
  });
  // docs/ARCHITECTURE.md 的表格契约：分组行是 th[scope="colgroup"]，整行一个标题
  return h('tr', { class: 'services-table__group-row', dataset: { groupId } }, [
    h('th', { scope: 'colgroup', colspan: String(COLUMNS.length) }, [
      btn,
      h('span', { class: 'services-group-name', text: groupName }),
      count,
    ]),
  ]);
}

function buildTable() {
  const table = h('table', { class: 'services-table services-table--sticky-first' });
  table.appendChild(h('caption', { class: 'sr-only', text: '服务状态明细表：按分组列出每个组件的状态、延迟与可用率' }));
  table.appendChild(buildThead());
  const tbody = h('tbody');
  table.appendChild(tbody);
  // 表格滚动容器：是横向滚动区，必须可聚焦（键盘用户才能用方向键滚动）
  const wrap = h('div', {
    class: 'services-table-wrap',
    tabindex: '0',
    role: 'region',
    'aria-label': '服务明细表格，可滚动',
  }, [table]);
  return { table, tbody, wrap };
}
/* ============================================================================
 * 渲染
 * ========================================================================== */

function ensureStatsHost() {
  if (statsEl && statsEl.isConnected) return statsEl;
  if (!mountEl || !mountEl.parentNode) return null;
  statsEl = h('div', {
    'data-role': 'services-stats',
    // 只写布局（栅格与间距），皮肤见 STYLE_TEXT
    style: {
      display: 'grid',
      gridTemplateColumns: 'repeat(auto-fit, minmax(150px, 1fr))',
      gap: 'var(--sp-2) var(--sp-4)',
      marginBlockEnd: 'var(--sp-3)',
    },
  });
  mountEl.parentNode.insertBefore(statsEl, mountEl);
  return statsEl;
}

function ensureAlertHost() {
  if (alertEl && alertEl.isConnected) return alertEl;
  if (!mountEl || !mountEl.parentNode) return null;
  alertEl = h('div', {
    'data-role': 'services-alerts',
    // 只写布局，颜色全部来自 status.css 的 .status-note--demo / --error
    style: { display: 'flex', flexDirection: 'column', gap: 'var(--sp-3)', marginBlockEnd: 'var(--sp-3)' },
  });
  // 提示条排在统计卡之上：先看「这是离线快照」，再看数字，顺序反了容易被当成真实数据
  const anchor = ensureStatsHost() || mountEl;
  mountEl.parentNode.insertBefore(alertEl, anchor);
  return alertEl;
}

function showNote({ tone, text, detail }) {
  const host = ensureAlertHost();
  if (!host) return;
  clear(host);
  const isDemo = tone === 'demo';
  host.appendChild(h('div', {
    class: `status-note ${isDemo ? 'status-note--demo' : 'status-note--error'}`,
    'data-role': isDemo ? 'services-demo' : 'services-error',
    role: isDemo ? 'note' : 'alert',
  }, [
    icon(isDemo ? 'info' : 'alert-triangle', { size: 16 }),
    h('div', { style: { flex: '1 1 auto', minWidth: '0' } }, [
      h('strong', { text }),
      detail ? h('p', { class: 'text-muted', style: { margin: '2px 0 0', fontSize: 'var(--fs-xs)' }, text: detail }) : null,
    ]),
    h('button', {
      type: 'button',
      class: 'btn btn-outline btn-sm',
      'data-role': 'services-retry',
      onclick: (event) => { event.preventDefault(); requestRefresh({ manual: true }); },
    }, [icon('refresh-cw', { size: 15 }), '重试']),
  ]));
}

function hideNotes() {
  if (alertEl && alertEl.isConnected) clear(alertEl);
}

function buildSkeleton() {
  const bar = (mod) => h('div', { class: `status-skeleton__bar status-skeleton__bar--${mod}`, 'aria-hidden': 'true' });
  const row = (...children) => h('div', { class: 'status-skeleton__row', 'aria-hidden': 'true' }, children);
  return h('div', { class: 'status-skeleton', 'aria-hidden': 'true' }, [
    row(bar('title'), h('div', { class: 'status-skeleton__spacer' }), bar('pill'), bar('num')),
    row(bar('bars')),
    row(bar('line')),
    row(bar('line')),
    row(bar('line')),
  ]);
}

function showSkeleton() {
  if (!mountEl) return;
  mountEl.setAttribute('aria-busy', 'true');
  const existing = $('.status-skeleton', mountEl);
  if (existing) {
    existing.hidden = false;
    return;
  }
  clear(mountEl);
  mountEl.appendChild(buildSkeleton());
  mountEl.appendChild(h('p', { class: 'sr-only', text: '正在加载服务明细…' }));
}

function clearSkeleton() {
  if (!mountEl) return;
  mountEl.setAttribute('aria-busy', 'false');
  const node = $('.status-skeleton', mountEl);
  if (node) node.remove();
}

function buildEmptyState() {
  const hasFilter = Boolean(view.query) || view.filter !== 'all';
  const node = h('div', {
    id: 'services-empty',
    class: 'status-empty',
    'data-role': 'services-empty',
    role: 'status',
  }, [
    h('span', { class: 'status-empty__icon', 'aria-hidden': 'true' }, [icon(EMPTY_ICON, { size: 20 })]),
    h('p', { class: 'status-empty__title', text: hasFilter ? '没有匹配的组件' : '暂无可展示的组件' }),
    h('p', {
      class: 'status-empty__text',
      text: hasFilter ? '试试换个关键字，或把状态筛选切回「全部」。' : '后端还没有为这个页面配置任何组件。',
    }),
  ]);
  if (hasFilter) {
    node.appendChild(h('button', {
      type: 'button',
      class: 'btn btn-outline btn-sm',
      'data-role': 'services-clear',
      onclick: (event) => { event.preventDefault(); resetFilters(); },
    }, [icon('rotate-ccw', { size: 15 }), '清除筛选']));
  }
  return node;
}

function destroyEntries() {
  for (const entry of rowEntries) {
    try { destroyComponentRow(entry.card); } catch (err) { appLog.debug('销毁组件行失败', err); }
    try { destroyDetailPanel(entry.detail); } catch (err) { appLog.debug('销毁详情面板失败', err); }
  }
  rowEntries = [];
}

/**
 * 完整重建表格。
 * 只在「结构变了」（首次渲染 / 排序 / 组件集合或顺序变化）时调用；
 * 搜索与筛选走 updateVisibility，避免把展开状态和焦点冲掉。
 * 注意：这里**不清理**提示条（alertEl），它挂在表格容器外面，归 showNote/hideNotes 管。
 */
function renderTable({ restoreFocus = null } = {}) {
  if (!mountEl || !data) return;
  const projection = projectView();

  destroyEntries();
  clear(mountEl);
  wrapEl = null;

  const { table, tbody, wrap } = buildTable();

  for (const group of projection) {
    const total = group.items.length;
    const shown = group.items.filter((item) => item.visible).length;
    const groupRow = buildGroupRow(group.id, group.name, shown, total);
    groupRow.hidden = !group.visible;
    tbody.appendChild(groupRow);

    for (const item of group.items) {
      const component = item.component;
      const expandedByHash = location.hash === `#/component/${encodeURIComponent(component.id)}`;
      const card = renderComponentRow(component.raw, {
        expandable: true,
        // 密集模式：行内不再画 90 天柱条；展开面板里的完整柱条由本文件渲染
        showBars: false,
        wide: false,
        expanded: expandedByHash,
        headingLevel: 2,
        incidents: incidentsFor(component.id),
      });

      const expanded = isComponentExpanded(card);
      const tr = h('tr', {
        // 不要用 .component-row：那是 display:grid 的卡片行，套在 <tr> 上会把表格布局压塌
        class: 'services-row',
        dataset: { status: component.status, componentId: component.id, role: 'services-row' },
      });
      const { cells, refs } = buildRowCells(component, card, expanded);
      for (const cell of cells) tr.appendChild(cell);

      // 把卡片里的面板换成「本文件的面板」：component-card 的面板只含可用率/折线/事件，
      // 而需求要求展开行同时有 90 天柱条，所以内容自己拼，行与卡片状态仍由它托管。
      const cardDetail = card.querySelector('.component-detail');
      if (cardDetail) cardDetail.remove();

      const panel = buildDetailPanel(component);
      const detailRow = h('tr', {
        class: 'services-detail-row',
        dataset: { componentId: component.id },
        hidden: !expanded,
      });
      const detailCell = h('td', { colspan: String(COLUMNS.length), 'data-role': 'detail-cell' });
      panel.root.id = `detail-${component.id}`;
      detailCell.appendChild(panel.root);
      detailRow.appendChild(detailCell);

      const rowButton = card.querySelector('.component-row');
      if (rowButton) {
        rowButton.id = `component-${component.id}`;
        rowButton.setAttribute('aria-controls', panel.root.id);
        panel.root.setAttribute('aria-labelledby', rowButton.id);
      }

      bindRowEvents(tr, detailRow, component.id);

      const entry = {
        componentId: component.id,
        groupId: group.id,
        row: tr,
        groupRow,
        detailRow,
        card,
        detail: panel,
        refs,
        visible: item.visible,
      };
      tr.hidden = !item.visible || collapsedGroups.has(group.id);
      rowEntries.push(entry);

      tbody.appendChild(tr);
      tbody.appendChild(detailRow);
    }
  }

  wrapEl = wrap;
  mountEl.appendChild(wrapEl);
  mountEl.setAttribute('aria-busy', 'false');

  if (!rowEntries.some((entry) => entry.visible)) mountEl.appendChild(buildEmptyState());

  applyCollapsedState();
  refreshHighlights();
  updateSortIndicators();
  updateCount();

  if (restoreFocus) {
    const target = findEntry(restoreFocus.id);
    const node = target ? target.row.querySelector('.component-row') : null;
    if (node && typeof node.focus === 'function') node.focus({ preventScroll: true });
    else if (restoreFocus.selector) {
      const btn = mountEl.querySelector(restoreFocus.selector);
      if (btn && typeof btn.focus === 'function') btn.focus({ preventScroll: true });
    }
  }
}

/**
 * 行内事件。
 * 捕获阶段接管点击：component-card 的行按钮自带 click 处理器（它只翻转卡片内部的面板，
 * 不认识表格里独占一行的详情行），先 stopPropagation 再统一走 toggleRow，
 * 才能保证箭头方向、aria-expanded、详情行三者永远一致。
 */
function bindRowEvents(tr, detailRow, componentId) {
  tr.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    // 链接、输入框自己处理；其余位置（行按钮、展开图标、行内空白）都算「切换展开」
    if (target && target.closest('a, input, select, textarea')) return;
    event.preventDefault();
    event.stopPropagation();
    toggleRow(componentId);
  }, true);

  // Esc 收起：面板在另一行，卡片自己的监听（挂在 wrap 上）收不到这里的键盘事件
  for (const host of [tr, detailRow]) {
    host.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      const entry = findEntry(componentId);
      if (!entry || !isComponentExpanded(entry.card)) return;
      event.preventDefault();
      event.stopPropagation();
      collapseRow(componentId, { focus: true });
    }, true);
  }
}

function findEntry(componentId) {
  return rowEntries.find((entry) => entry.componentId === componentId) || null;
}

function findComponent(componentId) {
  if (!data) return null;
  for (const group of data.groups) {
    const hit = group.components.find((component) => component.id === componentId);
    if (hit) return hit;
  }
  return null;
}

/** 展开 / 收起：状态只写一处（setComponentExpanded），再把派生 UI（详情行、箭头、地址栏）同步过去 */
function setRowExpanded(componentId, next, { focus = false, updateHash = true } = {}) {
  const entry = findEntry(componentId);
  if (!entry) return false;
  const component = findComponent(componentId);
  const name = component ? component.name : '组件';

  // 先让详情行可见，再展开面板：图表要量真实宽度，隐藏时量到的是 0
  entry.detailRow.hidden = !next;
  setComponentExpanded(entry.card, next);
  if (next && entry.detail && component) paintDetailPanel(entry.detail, component);

  const btn = entry.refs.actionBtn;
  if (btn) {
    btn.setAttribute('aria-expanded', String(next));
    btn.setAttribute('aria-label', `${next ? '收起' : '展开'} ${name} 的明细`);
    btn.title = next ? '收起明细' : '展开明细';
    clear(btn);
    btn.appendChild(chevronNode(next));
  }

  if (updateHash) syncHash(componentId, next);
  if (focus) {
    const row = entry.row.querySelector('.component-row');
    if (row && typeof row.focus === 'function') row.focus({ preventScroll: true });
  }
  return true;
}

function collapseRow(componentId, { focus = false } = {}) {
  return setRowExpanded(componentId, false, { focus });
}

/** 滚动到刚展开的详情：滚动容器是 .services-table-wrap，不是整个窗口 */
function scrollDetailIntoView(entry) {
  if (!wrapEl || !wrapEl.isConnected) return;
  const rowRect = entry.detailRow.getBoundingClientRect();
  const wrapRect = wrapEl.getBoundingClientRect();
  const overflows = rowRect.bottom > wrapRect.bottom || rowRect.top < wrapRect.top;
  if (!overflows) return;
  const targetTop = wrapEl.scrollTop + (rowRect.top - wrapRect.top) - 8;
  try {
    wrapEl.scrollTo({ top: Math.max(0, targetTop), behavior: 'smooth' });
  } catch {
    wrapEl.scrollTop = Math.max(0, targetTop);
  }
}

function toggleRow(componentId) {
  const entry = findEntry(componentId);
  if (!entry) return;
  const next = !isComponentExpanded(entry.card);
  if (!setRowExpanded(componentId, next)) return;
  if (next) {
    scrollDetailIntoView(entry);
    const component = findComponent(componentId);
    notify(`已展开 ${component ? component.name : '组件'} 的明细`);
  }
}

/**
 * 原地更新可见性（搜索 / 筛选 / 折叠都走这里）。
 * 不重建 DOM：展开面板、焦点、图表尺寸全部保留，这也是「筛完还能接着看明细」的前提。
 */
function updateVisibility() {
  if (!data) return;
  const projection = projectView();
  const byGroup = new Map(projection.map((group) => [group.id, group]));
  let visibleCount = 0;

  for (const entry of rowEntries) {
    const group = byGroup.get(entry.groupId);
    if (!group) continue;
    const item = group.items.find((i) => i.component.id === entry.componentId);
    const visible = Boolean(item && item.visible);
    const collapsed = collapsedGroups.has(entry.groupId);
    entry.visible = visible;
    entry.row.hidden = !visible || collapsed;
    // 折叠或筛掉时收起详情行，但保留卡片自身的展开状态：
    // 用户把筛选切回来时，刚才看的那一行还是展开的
    entry.detailRow.hidden = !visible || collapsed || !isComponentExpanded(entry.card);
    refreshHighlights(entry);
    if (visible) visibleCount += 1;
  }

  for (const group of projection) {
    const groupRow = rowEntries.find((entry) => entry.groupId === group.id)?.groupRow;
    if (!groupRow) continue;
    groupRow.hidden = !group.visible;
    const countNode = groupRow.querySelector('.services-group-count');
    if (countNode) {
      const total = group.items.length;
      const shown = group.items.filter((item) => item.visible).length;
      setText(countNode, shown === total ? `${total} 个组件` : `${shown} / ${total} 个组件`);
    }
  }

  const empty = mountEl ? $('#services-empty', mountEl) : null;
  if (visibleCount === 0) {
    if (!empty && mountEl) mountEl.appendChild(buildEmptyState());
  } else if (empty) {
    empty.remove();
  }

  updateCount({ visible: visibleCount });
}

function resetFilters() {
  view.query = '';
  view.filter = 'all';
  if (searchEl && 'value' in searchEl) searchEl.value = '';
  syncFilterButtons();
  updateVisibility();
  notify('已清除筛选条件');
}

/* ============================================================================
 * 工具条
 * ========================================================================== */

function updateCount({ visible } = {}) {
  if (!countEl) return;
  const stats = data ? computeStats(data.groups) : null;
  if (!stats) {
    setText(countEl, '正在统计组件…');
    return;
  }
  const shown = visible === undefined ? rowEntries.filter((entry) => entry.visible).length : visible;
  const parts = [`共 ${stats.total} 个组件`, `正常 ${stats.ok}`, `异常 ${stats.abnormal}`];
  if (stats.maintenance > 0) parts.push(`维护中 ${stats.maintenance}`);
  parts.push(`平均可用率 ${fmtUptime(stats.avgUptime)}`);
  const filtered = shown === stats.total ? '' : `（当前显示 ${shown} 个）`;
  setText(countEl, parts.join(' · ') + filtered);
}

function updateUpdatedTime() {
  if (!updatedEl) return;
  if (!runtime.updatedAt) {
    setText(updatedEl, '--:--');
    updatedEl.removeAttribute('datetime');
    updatedEl.removeAttribute('title');
    return;
  }
  setText(updatedEl, timeHm(runtime.updatedAt));
  updatedEl.setAttribute('datetime', new Date(runtime.updatedAt).toISOString());
  updatedEl.title = dateTime(runtime.updatedAt);
}

/** 顶部统计卡（组件总数 / 正常运行 / 异常 / 平均可用率） */
function renderStats() {
  const host = ensureStatsHost();
  if (!host || !data) return;
  const stats = computeStats(data.groups);
  const items = [
    { key: 'total', label: '组件总数', value: String(stats.total), tone: 'neutral' },
    { key: 'ok', label: '正常运行', value: String(stats.ok), tone: 'ok' },
    { key: 'abnormal', label: '异常', value: String(stats.abnormal), tone: stats.abnormal > 0 ? 'warn' : 'ok' },
    {
      key: 'uptime',
      label: '平均可用率',
      value: fmtUptime(stats.avgUptime),
      tone: stats.avgUptime !== null && stats.avgUptime < 99.5 ? 'warn' : 'ok',
    },
  ];
  clear(host);
  for (const item of items) {
    host.appendChild(h('div', { class: 'services-stat', dataset: { tone: item.tone, key: item.key } }, [
      h('span', { class: 'services-stat__value', text: item.value }),
      h('span', { class: 'services-stat__label', text: item.label }),
    ]));
  }
}

function applySearch(rawValue) {
  const next = normalizeText(rawValue);
  if (next === view.query) return;
  view.query = next;
  updateVisibility();
  const shown = rowEntries.filter((entry) => entry.visible).length;
  notify(view.query ? `搜索「${view.query}」，找到 ${shown} 个组件` : '已清空搜索');
}

function syncFilterButtons() {
  for (const btn of filterBtns) {
    const id = btn.dataset.filter || 'all';
    const pressed = id === view.filter;
    btn.setAttribute('aria-pressed', String(pressed));
    btn.classList.toggle('is-active', pressed);
  }
}

function applyFilter(next) {
  const id = FILTER_IDS.has(next) || STATUS_SET.has(next) ? next : 'all';
  if (id === view.filter) return;
  view.filter = id;
  syncFilterButtons();
  updateVisibility();
  const shown = rowEntries.filter((entry) => entry.visible).length;
  notify(`筛选已切换，当前显示 ${shown} 个组件`);
}

/**
 * 页面自带的 chips 是「按具体状态」细分的（严重中断 / 部分中断 / 性能下降 / 维护中），
 * 缺少「一次看全部异常」的入口。这里补一个 `issues` chip 插在「全部」右边：
 * 只增不改，页面原有的筛选口径完全保留。
 */
function ensureIssuesChip() {
  if (filterBtns.some((btn) => (btn.dataset.filter || '') === 'issues')) return;
  const allBtn = filterBtns.find((btn) => (btn.dataset.filter || 'all') === 'all');
  const host = allBtn ? allBtn.parentElement : firstMatch(SEL.filterGroup);
  if (!host) return;
  const chip = h('button', {
    type: 'button',
    class: 'chip',
    dataset: { role: 'filter', filter: 'issues' },
    'aria-pressed': 'false',
    'aria-controls': 'services-table',
  }, ['仅异常']);
  if (allBtn && allBtn.nextSibling) host.insertBefore(chip, allBtn.nextSibling);
  else host.appendChild(chip);
  filterBtns = $$(SEL.filter.join(','));
}

function wireToolbar() {
  searchEl = firstMatch(SEL.search);
  countEl = firstMatch(SEL.filterCount);
  updatedEl = firstMatch(SEL.updated);
  announcerEl = firstMatch(SEL.announcer);
  refreshBtn = firstMatch(SEL.refresh);

  if (searchEl) {
    const runSearch = debounce((value) => applySearch(value), SEARCH_DEBOUNCE_MS);
    searchEl.addEventListener('input', (event) => runSearch(event.target.value));
    // Esc 清空：type=search 的原生清除按钮在部分内核里不触发 input
    searchEl.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape') return;
      event.preventDefault();
      if ('value' in searchEl) searchEl.value = '';
      runSearch.cancel();
      applySearch('');
    });
    // Safari 的 type=search 点原生清除按钮时会派发 search 事件
    searchEl.addEventListener('search', (event) => applySearch(event.target.value));
  } else {
    appLog.debug('页面没有搜索框，搜索功能不可用');
  }

  filterBtns = $$(SEL.filter.join(','));
  if (filterBtns.length === 0) {
    // 静态 HTML 没给 chips（例如页面结构改了）时补一组，功能不能因为标记缺失就消失
    const group = firstMatch(SEL.filterGroup) || firstMatch(SEL.toolbar);
    if (group) {
      for (const preset of FILTER_PRESETS) {
        group.appendChild(h('button', {
          type: 'button',
          class: 'chip',
          dataset: { role: 'filter', filter: preset.id },
          'aria-pressed': String(preset.id === 'all'),
          'aria-controls': 'services-table',
        }, [preset.label]));
      }
      filterBtns = $$(SEL.filter.join(','));
    }
  } else {
    ensureIssuesChip();
  }
  for (const btn of filterBtns) {
    if (btn.dataset.wired === 'filter') continue;
    btn.dataset.wired = 'filter';
    btn.addEventListener('click', (event) => {
      event.preventDefault();
      applyFilter(btn.dataset.filter || 'all');
    });
  }
  syncFilterButtons();

  if (refreshBtn) {
    if (refreshBtn.tagName === 'BUTTON' && !refreshBtn.getAttribute('type')) refreshBtn.setAttribute('type', 'button');
    refreshBtn.addEventListener('click', (event) => {
      event.preventDefault();
      requestRefresh({ manual: true });
    });
  }
}

/* ============================================================================
 * 排序
 * ========================================================================== */

function updateSortIndicators() {
  // aria-sort 只对 columnheader（th）有效：写到按钮上不但无效，还会让 CSS 的箭头规则失配
  for (const btn of $$('.services-table__sort[data-sort]')) {
    const key = btn.dataset.sort;
    const th = btn.closest('th');
    const active = key === view.sortKey;
    const state = active ? (view.sortDir === 'asc' ? 'ascending' : 'descending') : 'none';
    if (th) th.setAttribute('aria-sort', state);
    btn.dataset.sortState = state;
    btn.setAttribute('aria-label', active
      ? `按${btn.textContent}排序（当前${view.sortDir === 'asc' ? '升序' : '降序'}，再次点击切换）`
      : `按${btn.textContent}排序`);
  }
}

function toggleSort(key) {
  if (!data) return;
  if (view.sortKey === key) {
    // 升 → 降 → 取消（回到后端给的顺序）
    if (view.sortDir === 'asc') view.sortDir = 'desc';
    else { view.sortKey = null; view.sortDir = 'asc'; }
  } else {
    view.sortKey = key;
    view.sortDir = key === 'name' ? 'asc' : 'desc';
  }
  // 重建会换掉整个 thead，焦点会掉到 body：记下排序按钮，重建后还回去
  renderTable({ restoreFocus: { selector: `.services-table__sort[data-sort="${key}"]` } });
  const col = COLUMNS.find((c) => c.key === key);
  notify(view.sortKey
    ? `已按${col ? col.label : key}${view.sortDir === 'asc' ? '升序' : '降序'}排列`
    : '已恢复默认顺序');
}

/* ============================================================================
 * 分组折叠
 * ========================================================================== */

function loadCollapsed() {
  const list = readStored(COLLAPSED_KEY);
  if (!Array.isArray(list)) return;
  for (const id of list) collapsedGroups.add(String(id));
}

function persistCollapsed() {
  writeStored(COLLAPSED_KEY, Array.from(collapsedGroups));
}

function applyCollapsedState() {
  for (const entry of rowEntries) {
    const collapsed = collapsedGroups.has(entry.groupId);
    entry.row.hidden = collapsed || !entry.visible;
    entry.detailRow.hidden = collapsed || !entry.visible || !isComponentExpanded(entry.card);
  }
  for (const btn of $$('[data-action="toggle-group"]')) {
    const groupId = btn.dataset.groupId || '';
    const open = !collapsedGroups.has(groupId);
    const name = groupNameOf(groupId);
    btn.setAttribute('aria-expanded', String(open));
    btn.setAttribute('aria-label', `${open ? '折叠' : '展开'}${name}`);
    btn.title = `${open ? '折叠' : '展开'}${name}`;
    clear(btn);
    btn.appendChild(chevronNode(!open));
  }
}

function groupNameOf(groupId) {
  if (!data) return '分组';
  const hit = data.groups.find((group) => group.id === groupId);
  return hit ? hit.name : '分组';
}

function toggleGroup(groupId) {
  if (!groupId) return;
  if (collapsedGroups.has(groupId)) collapsedGroups.delete(groupId);
  else collapsedGroups.add(groupId);
  persistCollapsed();
  applyCollapsedState();
  notify(`${groupNameOf(groupId)}已${collapsedGroups.has(groupId) ? '折叠' : '展开'}`);
}

/* ============================================================================
 * URL 同步：#/component/<id>
 * ========================================================================== */

function safeDecode(segment) {
  try {
    return decodeURIComponent(segment);
  } catch {
    // 畸形百分号编码（用户手改地址栏）不该让整页报错，原样返回
    return segment;
  }
}

function parseHashRoute() {
  const raw = String(location.hash || '').replace(/^#/, '');
  if (!raw) return null;
  const [pathPart] = raw.split('?');
  const seg = pathPart.split('/').filter(Boolean);
  if (seg[0] === 'component' && seg[1]) return { id: safeDecode(seg[1]) };
  if (seg[0] === 'group' && seg[1]) return { group: safeDecode(seg[1]) };
  if (seg.length === 1) return { id: safeDecode(seg[0]) };
  return null;
}

/**
 * 写回地址栏。用 replaceState 而不是改 location.hash：展开几次不该攒出一串历史记录。
 * replaceState 不触发 hashchange，所以不需要「抑制 hashchange」的开关。
 */
function syncHash(componentId, expanded) {
  if (typeof history === 'undefined' || !history.replaceState) return;
  // 地址栏里记录的永远是「最近一次展开」的那一行；收起它时才清空
  const current = parseHashRoute();
  let target = null;
  if (expanded) target = `#/component/${encodeURIComponent(componentId)}`;
  else if (current && current.id === componentId) target = `${location.pathname}${location.search}`;
  if (target === null) return;
  try {
    history.replaceState(null, '', target);
  } catch (err) {
    appLog.debug('写入地址栏失败', err);
  }
}

/** 深链：把地址栏里的组件 / 分组应用一次（首次渲染后与 hashchange 时调用） */
function applyHashRoute({ scroll = true } = {}) {
  const route = parseHashRoute();
  if (!route) return;

  if (route.group) {
    if (collapsedGroups.delete(route.group)) persistCollapsed();
    applyCollapsedState();
    const entry = rowEntries.find((row) => row.groupId === route.group);
    if (entry && scroll) entry.groupRow.scrollIntoView({ block: 'start', behavior: 'smooth' });
    return;
  }

  const entry = findEntry(route.id);
  if (!entry) {
    appLog.debug(`地址栏里的组件 ${route.id} 不在当前数据里`);
    return;
  }

  // 深链指向的组件可能被当前筛选隐藏：收起筛选，否则「链接打不开」
  if (!entry.visible) resetFilters();
  if (collapsedGroups.delete(entry.groupId)) {
    persistCollapsed();
    applyCollapsedState();
  }
  if (!isComponentExpanded(entry.card)) {
    setRowExpanded(entry.componentId, true, { updateHash: false });
  }
  if (scroll) {
    entry.row.scrollIntoView({ block: 'center', behavior: 'smooth' });
    const focusable = entry.row.querySelector('.component-row');
    if (focusable && typeof focusable.focus === 'function') focusable.focus({ preventScroll: true });
  }
}

/* ============================================================================
 * 数据加载
 * ========================================================================== */

function isMissingModuleError(err) {
  if (!(err instanceof TypeError)) return false;
  const msg = String(err.message || '');
  return /dynamically imported module/i.test(msg)
    || /Importing a module script failed/i.test(msg)
    || /Failed to fetch/i.test(msg)
    || /MIME type/i.test(msg);
}

/** @type {any} */
let demoModule = null;
let demoTried = false;

function importDemoModule() {
  if (demoTried) return Promise.resolve(demoModule);
  demoTried = true;
  return import('./demo-data.js')
    .then((mod) => { demoModule = mod; return mod; })
    .catch((err) => {
      // 离线快照是「可选兜底」：文件缺失只记 debug，真语法错误才 warn
      if (isMissingModuleError(err)) appLog.debug('demo-data.js 不可用');
      else appLog.warn('demo-data.js 加载失败', err);
      demoModule = null;
      return null;
    });
}

/** 离线回落：每次都重算「今天」，事件与历史才会互相对得上 */
async function loadDemoPayload() {
  if (!config.demo) return null;
  const mod = await importDemoModule();
  if (!mod || typeof mod.buildDemoServices !== 'function') {
    appLog.warn('demo-data.js 没有导出 buildDemoServices，离线回落不可用');
    return null;
  }
  const services = mod.buildDemoServices();
  const incidentsRaw = typeof mod.buildDemoIncidents === 'function' ? mod.buildDemoIncidents() : [];
  return { services, incidents: incidentsRaw, incidentsOk: true };
}

/**
 * 唯一的取数入口。
 * @returns {Promise<{kind:'ok'|'demo'|'error', services?:any, incidents?:any, incidentsOk?:boolean, error?:any}>}
 *   永不 reject：调用方只需看 kind。
 */
async function fetchAll({ force = false, signal } = {}) {
  const signalOpt = signal ? { signal } : {};
  try {
    await withTimeout(gateReady(), GATE_WAIT_MS, '等待安全通道');
    let incidentsOk = true;
    const [services, incidentsRaw] = await Promise.all([
      api.status.services({ cacheMs: 0, force, ...signalOpt }),
      api.status.incidents({ limit: INCIDENT_LIMIT, status: 'all' }, { cacheMs: 0, force, ...signalOpt })
        .catch((err) => {
          incidentsOk = false;
          appLog.warn(`事件列表获取失败（不影响表格）：${(err && err.code) || ''}`);
          return null;
        }),
    ]);
    return { kind: 'ok', services, incidents: incidentsRaw, incidentsOk };
  } catch (err) {
    appLog.warn(`服务明细加载失败：${(err && err.code) || ''} ${friendlyError(err)}`);
    try {
      const demo = await loadDemoPayload();
      if (demo) {
        appLog.warn(`后端不可达，已回落到离线快照：${(err && err.code) || 'INTERNAL'}`);
        return { kind: 'demo', ...demo };
      }
    } catch (demoErr) {
      appLog.warn('离线快照构造失败，已放弃回落', demoErr);
    }
    return { kind: 'error', error: err };
  }
}

/**
 * 取数 + 落地。手动刷新与轮询共用：同一个序号守卫，迟到的旧结果一律丢弃。
 * @param {{force:boolean, manual:boolean, signal?:AbortSignal}} options
 */
async function load({ force, manual, signal }) {
  const startedAt = Date.now();
  if (manual) setRefreshLoading(true);

  const result = await fetchAll({ force, signal });

  // 迟到的旧响应一律丢弃：否则「慢回来的旧数据」会盖掉「已经更新的新数据」
  if (result.kind !== 'error' && signal && signal.aborted) {
    if (manual) setRefreshLoading(false);
    return;
  }

  if (manual) {
    // 请求常常 <100ms 就回来，给一个最短 loading 时长，否则按钮像没被点过
    const elapsed = Date.now() - startedAt;
    if (elapsed < REFRESH_MIN_FEEDBACK_MS) {
      await new Promise((resolve) => setTimeout(resolve, REFRESH_MIN_FEEDBACK_MS - elapsed));
    }
    setRefreshLoading(false);
  }

  if (result.kind === 'error') {
    handleLoadFailure(result.error);
    return;
  }

  let next;
  try {
    next = normalizeServices(result.services);
  } catch (err) {
    appLog.error('服务明细数据格式不正确', err);
    handleLoadFailure(err, '服务明细数据格式不正确');
    return;
  }

  // 事件列表失败时保留上一次的事件索引，而不是把「最近事件」列清空
  if (result.incidentsOk) indexIncidents(normalizeIncidents(result.incidents));
  else if (!incidents.length) indexIncidents([]);

  applyData(next, { demo: result.kind === 'demo' });

  if (result.kind === 'demo') {
    showNote({
      tone: 'demo',
      text: '后端接口暂不可达，当前展示内置离线快照',
      detail: '数据由本地内置快照生成，仅用于界面占位。',
    });
  } else {
    hideNotes();
  }

  runtime.phase = result.kind === 'demo' ? 'demo' : 'ready';
  if (manual) toast(result.kind === 'demo' ? '已切换到离线快照' : '服务明细已更新', { type: result.kind === 'demo' ? 'warn' : 'success' });
  notify(result.kind === 'demo' ? '已加载离线快照' : '服务明细已更新');
  appLog.info('服务明细已更新', {
    demo: result.kind === 'demo',
    durationMs: Date.now() - startedAt,
    groups: next.groups.length,
  });
}

function handleLoadFailure(error, title = '') {
  runtime.phase = 'error';
  runtime.errors += 1;
  if (!data) {
    if (mountEl) {
      clear(mountEl);
      wrapEl = null;
      mountEl.setAttribute('aria-busy', 'false');
      mountEl.appendChild(buildEmptyState());
    }
    showNote({ tone: 'error', text: title || '服务明细暂时无法加载', detail: friendlyError(error) });
  } else {
    showNote({ tone: 'error', text: title || '服务明细刷新失败，正在显示上次的数据', detail: friendlyError(error) });
  }
  updateUpdatedTime();
  notify('服务明细加载失败');
}

/**
 * 触发一次刷新。
 * 手动刷新永远带 force；若已有请求在途，则排队补跑一轮（最多排 1 次），不会被静默吞掉。
 * @param {{manual?:boolean}} [options]
 */
function requestRefresh(options = {}) {
  const manual = options.manual === true;
  if (refreshInflight) {
    if (manual) refreshQueued = true;
    return refreshInflight;
  }

  const task = (async () => {
    await load({ force: true, manual });
    // 在途期间用户又点了刷新：补跑一轮，避免「点了没反应」
    if (refreshQueued) {
      refreshQueued = false;
      if (manual) setRefreshLoading(true);
      await load({ force: true, manual: true });
    }
  })().catch((err) => {
    appLog.error('刷新流程异常', err);
    setRefreshLoading(false);
  }).finally(() => {
    refreshInflight = null;
    refreshQueued = false;
  });

  refreshInflight = task;
  return task;
}

/**
 * 落地新数据。
 * 结构一致 → 逐行 updateComponentRow + 单元格原地刷新（保住展开状态、焦点、图表）；
 * 结构变化 → 重建，但把焦点还到同一个组件上。
 */
function applyData(next, { demo }) {
  const nextSig = next.groups
    .map((group) => `${group.id}:${group.components.map((c) => c.id).join(',')}`)
    .join('|');
  const sameStructure = Boolean(lastSignature) && lastSignature === nextSig && rowEntries.length > 0;
  const focusedId = document.activeElement && document.activeElement.closest
    ? document.activeElement.closest('tr[data-component-id]')?.dataset.componentId || null
    : null;

  data = next;
  runtime.demo = demo;
  runtime.updatedAt = next.updatedAt || Date.now();
  lastSignature = nextSig;

  if (sameStructure) {
    for (const entry of rowEntries) {
      const component = findComponent(entry.componentId);
      if (!component) continue;
      updateComponentRow(entry.card, component.raw, { incidents: incidentsFor(component.id) });
      patchRowCells(entry);
      refreshHighlights(entry);
      if (entry.detail && isComponentExpanded(entry.card)) paintDetailPanel(entry.detail, component);
    }
  } else {
    renderTable({ restoreFocus: focusedId ? { id: focusedId } : null });
  }

  renderStats();
  updateCount();
  updateUpdatedTime();
}

/* ============================================================================
 * 轮询 / 生命周期
 * ========================================================================== */

function setRefreshLoading(on) {
  if (!refreshBtn || !refreshBtn.isConnected) return;
  refreshBtn.disabled = Boolean(on);
  refreshBtn.setAttribute('aria-busy', on ? 'true' : 'false');
  if (!refreshBtn.classList.contains('btn')) refreshBtn.classList.toggle('is-loading', Boolean(on));
}

function startPolling() {
  if (poller) return;
  poller = createPoller({
    name: 'services',
    intervalMs: pollIntervalMs(),
    // 首轮由 requestRefresh() 自己拉，避免开两条并发的同 URL 请求
    immediate: false,
    /**
     * 轮询与手动刷新共用 fetchAll（同一个 api.js 去重窗口 + 同一套离线回落），
     * 但失败必须 throw 出去：poller 的指数退避与 onError 都挂在「fetcher 抛错」上，
     * 在这里把错误吞掉会让后端挂掉时仍然每 30s 准时重试。
     */
    fetcher: async (ctx) => {
      const result = await fetchAll({ force: false, signal: ctx.signal });
      if (result.kind === 'error') throw result.error || new Error('服务明细加载失败');
      return result;
    },
    onData: (result) => {
      if (!result || result.kind === 'error') return;
      let next;
      try {
        next = normalizeServices(result.services);
      } catch (err) {
        appLog.warn('轮询返回的数据格式不正确，已忽略', err);
        return;
      }
      if (result.incidentsOk) indexIncidents(normalizeIncidents(result.incidents));
      applyData(next, { demo: result.kind === 'demo' });
      if (result.kind === 'demo') {
        showNote({ tone: 'demo', text: '后端接口暂不可达，当前展示内置离线快照', detail: '数据由本地内置快照生成，仅用于界面占位。' });
      } else {
        hideNotes();
      }
      runtime.phase = result.kind === 'demo' ? 'demo' : 'ready';
    },
    // 后端不可达属于常态：只在日志里留一条，不弹提示打扰用户
    onError: (err) => appLog.warn(`轮询失败：${(err && err.code) || ''} ${friendlyError(err)}`),
  });
  poller.start();
}

function bindLifecycle() {
  document.addEventListener('visibilitychange', () => {
    // 轮询的暂停/恢复由 poller 自己处理（它恢复时会立刻补拉一轮）。
    // 这里只在「数据已过期」时补一次，且优先让 poller 去拉，避免两条线路同时打接口。
    if (isPageHidden()) return;
    updateUpdatedTime();
    if (!runtime.updatedAt) return;
    if (Date.now() - runtime.updatedAt <= pollIntervalMs()) return;
    if (poller) poller.trigger();
    else void requestRefresh();
  });
  window.addEventListener('hashchange', () => applyHashRoute());
}

/* ============================================================================
 * 启动
 * ========================================================================== */

function subscribeGate() {
  bus.on(EVT.GATE_STATE, (payload) => {
    if (!payload || payload.state !== 'ready' || firstReadyHandled) return;
    firstReadyHandled = true;
    appLog.info('闸机就绪，开始加载服务明细');
    showSkeleton();
    void requestRefresh();
    startPolling();
  });
  bus.on(EVT.GATE_FAIL || 'gate:fail', (err) => {
    if (gateFailed) return;
    gateFailed = true;
    appLog.warn(`闸机未就绪：${(err && err.code) || 'GATE_ERROR'}`);
    if (data) return;
    clearSkeleton();
    showNote({ tone: 'error', text: '安全校验未通过，暂时无法获取服务明细', detail: friendlyError(err) });
    if (mountEl) {
      clear(mountEl);
      wrapEl = null;
      mountEl.setAttribute('aria-busy', 'false');
      mountEl.appendChild(buildEmptyState());
    }
  });
}

function startGate() {
  const run = () => {
    try {
      Promise.resolve(gate.boot()).catch((err) => {
        appLog.warn(`闸机启动未完成：${(err && err.code) || ''} ${(err && err.message) || ''}`);
      });
    } catch (err) {
      appLog.error('闸机启动异常', err);
    }
  };
  // 双 rAF ≈ 首帧之后：指纹采集是同步重活，和首屏渲染抢主线程会直接拖垮 FCP
  if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => requestAnimationFrame(run));
  else setTimeout(run, 16);
}

function installErrorHandlers() {
  if (typeof window === 'undefined' || window.__XINGHE_SERVICES_ERRORS__) return;
  window.__XINGHE_SERVICES_ERRORS__ = true;
  window.addEventListener('error', (event) => {
    runtime.errors += 1;
    appLog.error('未捕获异常', { message: event.message, file: event.filename, line: event.lineno });
  });
  window.addEventListener('unhandledrejection', (event) => {
    runtime.errors += 1;
    const reason = event.reason;
    appLog.error('未处理的 Promise 拒绝', reason instanceof Error ? reason : { reason: String(reason) });
  });
}

async function bootstrap() {
  if (booted) return;
  booted = true;

  console.info(`[XINGHE] 服务明细 v${APP_VERSION}`);

  try { initTheme({ emit: true }); } catch (err) { appLog.warn('主题初始化失败', err); }
  // 页脚备案信息：子页面不走站点模块，这里补一次 /meta（闸机就绪后自动重试）
  refreshSiteMeta();
  // DEMO 角标：docs/STATUS-MODEL.md §8 要求任何页面都不能漏
  try { mountDemoBadge(); } catch (err) { appLog.warn('DEMO 角标挂载失败', err); }
  try { mountGateOverlay({ manager: gate }); } catch (err) { appLog.warn('闸机遮罩挂载失败', err); }

  subscribeGate();
  startGate();

  await domReady();

  installErrorHandlers();
  injectStyles();

  mountEl = firstMatch(SEL.mount);
  if (!mountEl) {
    appLog.error('页面缺少 #services-table 挂载点，服务明细无法渲染');
    return;
  }

  loadCollapsed();
  wireToolbar();
  wireThemeToggle();
  bindLifecycle();

  // 表头排序与分组折叠走事件委托：重建表格后不必重新绑定
  mountEl.addEventListener('click', (event) => {
    const target = event.target instanceof Element ? event.target : null;
    if (!target) return;
    const sortBtn = target.closest('.services-table__sort[data-sort]');
    if (sortBtn) { event.preventDefault(); toggleSort(sortBtn.dataset.sort); return; }
    const groupBtn = target.closest('[data-action="toggle-group"]');
    if (groupBtn) { event.preventDefault(); toggleGroup(groupBtn.dataset.groupId || ''); }
  });

  showSkeleton();

  if (gate.isReady() && !firstReadyHandled) {
    firstReadyHandled = true;
    void requestRefresh();
    startPolling();
  }

  appLog.info('服务明细页已就绪，等待安全通道', { pollMs: pollIntervalMs(), demo: config.demo });
}

/* ============================================================================
 * 对外句柄
 * ========================================================================== */

export const servicesApp = {
  version: APP_VERSION,
  refresh: requestRefresh,
  setFilter: applyFilter,
  setQuery: (value) => {
    if (searchEl && 'value' in searchEl) searchEl.value = String(value ?? '');
    applySearch(value);
  },
  expand: (componentId) => {
    const entry = findEntry(String(componentId));
    if (!entry) return false;
    if (!isComponentExpanded(entry.card)) toggleRow(entry.componentId);
    return true;
  },
  getState: () => ({
    phase: runtime.phase,
    demo: runtime.demo,
    updatedAt: runtime.updatedAt,
    errors: runtime.errors,
    filter: view.filter,
    query: view.query,
    sort: { key: view.sortKey, dir: view.sortDir },
    components: data ? data.groups.reduce((sum, group) => sum + group.components.length, 0) : 0,
    visible: rowEntries.filter((entry) => entry.visible).length,
    expanded: rowEntries.filter((entry) => isComponentExpanded(entry.card)).map((entry) => entry.componentId),
    collapsedGroups: Array.from(collapsedGroups),
    poller: poller ? poller.getState() : null,
  }),
};

function exposeNamespace() {
  if (typeof window === 'undefined') return;
  const ns = window.XINGHE || (window.XINGHE = {});
  ns.servicesApp = servicesApp;
}

exposeNamespace();
bootstrap().catch((err) => appLog.error('服务明细页启动失败', err));

export default servicesApp;
