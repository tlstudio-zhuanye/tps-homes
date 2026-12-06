// @module admin/view-overview
// @depends core/api,core/config,core/dom,core/format,core/log,core/storage,core/ui,core/utils,gate/gate,status/demo-data,status/graph,admin/widgets
//
// 后台「概览」视图：4 张统计卡 + 2 张图表卡 + 异常组件 + 最近事件，60s 自动刷新。
//
// 为什么 mount 进去的是 DocumentFragment 而不是一个根 <div>：
//   后台外壳把内容放在 main.admin-content 里，它本身是「flex 列 + 固定 gap」的容器。
//   再包一层 div，main 的直接子项就只剩一个，gap 变成零，几张卡片会糊成一片。
//   用 fragment 插入后，卡片的父元素仍是 .admin-content，间距由外壳统一负责。
//
// 数据来源与降级（顺序即优先级）：
//   1. GET /admin/overview —— 契约字段优先（docs/API.md §4.3）
//   2. 概览接口缺字段 → 用 GET /status/summary + /viewer/stats 补齐
//   3. 两者都不可用且 config.demo === true → status/demo-data.js 的确定性离线快照 + 「离线快照」提示条
//   4. 什么都没有 → 各块显示空态，绝不把「没有数据」显示成 0
//
// 刷新策略：
//   - 60s 定时器 + 页面重新可见时立即补一次（隐藏标签页里定时器会被压到 1/min 以下）；
//   - 同一时刻只跑一个请求（loading 闸门），慢网络下不会堆叠；
//   - 只有数据摘要真的变了才重绘并播报（aria-live），否则静默更新 ——
//     读屏用户不应该每 60 秒被同一句话打断一次。

import { api } from '../core/api.js';
import { config } from '../core/config.js';
import { h, on, clear, hide, show } from '../core/dom.js';
import { compact, dateTime, relative } from '../core/format.js';
import { log } from '../core/log.js';
import { get as storageGet, set as storageSet } from '../core/storage.js';
import { toast } from '../core/ui.js';
import { withTimeout } from '../core/utils.js';
import { gate } from '../gate/gate.js';
import { buildDemoSummary } from '../status/demo-data.js';
import { renderLineChart } from '../status/graph.js';
import {
  emptyState,
  fmtLatency,
  fmtNumber,
  fmtPercent,
  fmtUptime,
  icon,
  incidentLabel,
  incidentTone,
  isIncidentActive,
  isKnownStatus,
  monthDay,
  renderTimeline,
  skeletonBlock,
  skeletonTile,
  statusDot,
  statusLabel,
  statusPill,
  worstStatus,
} from './widgets.js';

const viewLog = log.child('admin/overview');

/* ============================================================================
 * 常量
 * ========================================================================== */

/** 自动刷新间隔：任务口径 60s */
const REFRESH_MS = 60000;
/** 自动刷新开关持久化键（按浏览器记住用户选择） */
const REFRESH_PREF_KEY = 'admin:overview:auto-refresh';
/** 单次加载的整体上限：闸机卡住时不能让页面永远停在骨架屏 */
const LOAD_TIMEOUT_MS = 20000;
/** 趋势图固定 14 天（任务口径）；缺采样的日期留空洞，不压缩 x 轴 */
const TREND_DAYS = 14;
const DAY_MS = 86400000;
/** 影响级别 → 中文（docs/API.md §2.3） */
const IMPACT_TEXT = Object.freeze({
  none: '无',
  minor: '轻微',
  major: '严重',
  critical: '致命',
  maintenance: '维护',
});

/** 异常组件清单最多内联显示 6 条，其余引导到组件页 */
const ABNORMAL_INLINE = 6;
/** 时间线最多 8 条 */
const EVENTS_MAX = 8;

/** 需要盯的组件状态（比 operational 严重；维护中也算，它同样要人确认） */
const ABNORMAL = new Set(['degraded_performance', 'partial_outage', 'major_outage', 'under_maintenance']);

/* ============================================================================
 * 模块状态
 * ========================================================================== */

let root = null;
let mounted = false;
let destroyed = false;

let timer = null;
let tickTimer = null;
let loading = false;
let loadToken = 0;
let autoRefresh = true;
let nextAt = 0;
let lastSignature = '';

/**
 * 视图内引用的节点。**只放卸载时需要摘除的顶层节点**：
 * 卡片内部的引用不放这里，因为 render() 会整块替换卡片，留着的旧引用既没人用也会拖住整棵子树。
 */
const refs = {
  banner: null,
  bannerText: null,
  header: null,
  tiles: null,
  chartGrid: null,
  lowerGrid: null,
  live: null,
  refreshBtn: null,
  autoToggle: null,
  stamp: null,
  countdownEl: null,
};

/** 图表实例：卸载必须 destroy，否则 ResizeObserver 会一直盯着已移除的 canvas */
let visitChart = null;
let powChart = null;

/** 事件委托的解除句柄 */
let disposers = [];
/** 可见性监听 */
let onVisibility = null;

/** @type {Object} 归一后的数据快照（渲染只吃这一份） */
let state = blankState();

function blankState() {
  return {
    overview: null,
    summary: null,
    viewer: null,
    stats: null,
    incidents: [],
    trend: null,
    pow: null,
    demo: false,
    error: null,
    updatedAt: 0,
  };
}

/* ============================================================================
 * 数据归一工具
 * ========================================================================== */

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/** 取第一个存在的键：后端字段偶有别名，一个名字对不上不该让整块空白 */
function pick(obj, keys, fallback = null) {
  if (!obj || typeof obj !== 'object') return fallback;
  for (const key of keys) {
    const value = obj[key];
    if (value !== undefined && value !== null) return value;
  }
  return fallback;
}

/**
 * 取一个数字：先按别名找，再按关键词兜底扫描（后端字段命名漂移时不至于整张卡空着）。
 * 两轮都取不到返回 null —— 界面显示「--」，比显示 0 诚实。
 */
function pickNumber(obj, keys, keyword) {
  const direct = toNumber(pick(obj, keys, null));
  if (direct !== null) return direct;
  if (!obj || typeof obj !== 'object' || !keyword) return null;
  let re = null;
  try { re = new RegExp(keyword, 'i'); } catch { return null; }
  for (const [key, value] of Object.entries(obj)) {
    if (!re.test(key)) continue;
    const n = toNumber(value);
    if (n !== null) return n;
  }
  return null;
}

function parseTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'string') {
    // 'YYYY-MM-DD' 直接交给 Date 会按 UTC 解析，补 T00:00 强制走本地时区
    const text = /^\d{4}-\d{2}-\d{2}$/.test(value) ? `${value}T00:00:00` : value;
    const parsed = Date.parse(text);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/** 把 summary 的分组拍平成组件数组。脏数据直接跳过，不让一个坏字段毁掉整页 */
function flattenComponents(summary) {
  const out = [];
  const groups = summary && Array.isArray(summary.groups) ? summary.groups : [];
  for (const group of groups) {
    if (!group || typeof group !== 'object') continue;
    const list = Array.isArray(group.components) ? group.components : [];
    for (const component of list) {
      if (!component || typeof component !== 'object' || !component.id) continue;
      out.push({
        id: String(component.id),
        name: String(component.name || component.id),
        groupId: String(component.group || group.id || ''),
        groupName: String(component.groupName || group.name || group.id || ''),
        kind: typeof component.kind === 'string' ? component.kind : '',
        status: isKnownStatus(component.status) ? component.status : 'unknown',
        enabled: component.enabled !== false,
        latencyMs: toNumber(component.latencyMs),
        uptime90d: toNumber(component.uptime90d),
        description: typeof component.description === 'string' ? component.description : '',
      });
    }
  }
  return out;
}

/**
 * 组件状态统计。
 * 契约里 overview 可能已经算好总数/正常数，能用就直接用；
 * 需要重算时以 summary 为准，并且 **只统计 enabled 的组件** ——
 * 停用的组件不参与整体状态推导（STATUS-MODEL.md §1），算进「异常」会让人白跑一趟。
 */
function computeComponentStats(overview, summary) {
  const src = overview && typeof overview === 'object' ? overview : {};
  const explicitTotal = pickNumber(src, ['componentsTotal', 'totalComponents', 'componentTotal'], 'component.*total');
  const explicitOk = pickNumber(src, ['componentsOperational', 'componentsUp', 'operationalComponents'], 'operational');

  const components = flattenComponents(summary).filter((c) => c.enabled);
  if (!components.length) {
    if (explicitTotal === null && explicitOk === null) return null;
    const total = explicitTotal ?? 0;
    const ok = Math.min(explicitOk ?? 0, total);
    return { total, ok, abnormal: Math.max(0, total - ok), byStatus: {} };
  }

  const byStatus = {};
  for (const c of components) byStatus[c.status] = (byStatus[c.status] || 0) + 1;
  const ok = byStatus.operational || 0;
  return { total: components.length, ok, abnormal: components.length - ok, byStatus };
}

/** 统计卡 1：今日访问 */
function computeVisits(overview) {
  const src = overview || {};
  const today = pickNumber(src, ['visitsToday', 'todayVisits', 'pvToday', 'pageviewsToday'], 'today')
    ?? pickNumber(src, ['pv'], '^pv$');
  const pv = pickNumber(src, ['pv', 'pageviews', 'totalPageviews'], '^pv$|pageview');
  const uv = pickNumber(src, ['uv', 'visitors', 'uniqueVisitors'], '^uv$|visitor|unique');
  const rawDelta = pickNumber(src, ['visitsDeltaPct', 'todayDeltaPct', 'pvDeltaPct', 'visitsDelta'], 'delta');
  // 后端可能给比例（0.12）也可能给百分数（12）：绝对值 > 1 一律当百分数
  const delta = rawDelta === null ? null : (Math.abs(rawDelta) <= 1 ? rawDelta * 100 : rawDelta);
  return { today, pv, uv, delta };
}

/** 统计卡 2：闸机通过率 */
function computeGate(overview) {
  const src = overview || {};
  const rawRate = pickNumber(src, ['gatePassRate', 'gateSuccessRate', 'passRate', 'turnstilePassRate'], 'pass|success|^rate$');
  const passed = pickNumber(src, ['gatePassed', 'gatePass', 'passCount'], 'passed|^pass');
  const failed = pickNumber(src, ['gateFailed', 'gateFail', 'failCount', 'gateRejected'], 'fail|reject');
  const blocked = pickNumber(src, ['rateLimited', 'rateLimitedCount', 'blockedCount'], 'ratelimit|blocked');

  let rate = null;
  if (rawRate !== null) rate = Math.abs(rawRate) <= 1 ? rawRate * 100 : rawRate;
  else if (passed !== null && failed !== null && passed + failed > 0) rate = (passed / (passed + failed)) * 100;
  if (rate !== null && !Number.isFinite(rate)) rate = null;
  if (rate !== null) rate = Math.min(100, Math.max(0, rate));
  return { rate, passed, failed, blocked };
}

/** 统计卡 4：预览次数（/admin/overview 与 /viewer/stats 合并，前者优先） */
function computePreview(overview, viewer) {
  const fromOverview = pickNumber(overview, ['previewCount', 'previews', 'previewTotal'], 'preview');
  return {
    count: fromOverview ?? toNumber(pick(viewer, ['totalViews'], null)),
    files: toNumber(pick(viewer, ['totalFiles'], null)),
    blocks: toNumber(pick(viewer, ['totalBlocks'], null)),
  };
}

/**
 * PoW 指标。契约没有规定字段，所以扁平写法与嵌套 pow{}/gate.pow{} 都要认。
 * 一个都取不到时返回 null（界面显示「暂无采样」），而不是画一条编出来的曲线。
 */
function computePow(overview) {
  const src = overview || {};
  const gateObj = src.gate && typeof src.gate === 'object' ? src.gate : {};
  const nested = src.pow && typeof src.pow === 'object' ? src.pow : (gateObj.pow && typeof gateObj.pow === 'object' ? gateObj.pow : {});

  const avgMs = pickNumber(nested, ['avgMs', 'avgTimeMs', 'avgElapsedMs', 'avg'], null)
    ?? pickNumber(src, ['powAvgMs', 'powAvgTimeMs', 'powAvgElapsedMs'], 'pow.*avg');
  const p95Ms = pickNumber(nested, ['p95Ms', 'p95'], null) ?? pickNumber(src, ['powP95Ms'], 'p95');
  const difficulty = pickNumber(nested, ['difficulty'], null) ?? pickNumber(src, ['powDifficulty', 'difficulty'], 'difficulty');
  const solved = pickNumber(nested, ['solved', 'solvedCount'], null) ?? pickNumber(src, ['powSolved', 'powSolvedCount'], 'pow.*solved');
  const failed = pickNumber(nested, ['failed', 'failedCount'], null) ?? pickNumber(src, ['powFailed', 'powFailedCount'], 'pow.*fail');

  const candidates = [src.powSeries, src.powSamples, nested.series, nested.samples, nested.history];
  const series = candidates.find((item) => Array.isArray(item)) || null;

  if (avgMs === null && difficulty === null && p95Ms === null && !series) return null;
  return { avgMs, p95Ms, difficulty, solved, failed, series };
}

/**
 * 近 14 天访问趋势 → 严格 14 个点（缺的日期是 null，折线会断开而不是连成假直线）。
 * 锚点用「今天的本地零点」而不是「现在减 N×24h」：后者在夏令时切换那周会错位一天。
 */
function computeTrend(overview, now) {
  const src = overview || {};
  const raw = pick(src, ['visitsSeries', 'trend', 'dailyVisits', 'visits14d', 'visitTrend', 'pvSeries'], null);

  const todayStart = new Date(now);
  todayStart.setHours(0, 0, 0, 0);
  const startMs = todayStart.getTime() - (TREND_DAYS - 1) * DAY_MS;

  const dayKeyOf = (ts) => {
    const d = new Date(ts);
    d.setHours(0, 0, 0, 0);
    return d.getTime();
  };

  /** @type {Map<number, {v:number|null, t:number, label:string}>} */
  const byDay = new Map();
  const put = (ts, value, label) => {
    if (ts === null) return;
    if (ts < startMs || ts > todayStart.getTime() + DAY_MS) return; // 区间外的点直接丢弃
    byDay.set(dayKeyOf(ts), { v: toNumber(value), t: ts, label: label || '' });
  };

  if (Array.isArray(raw)) {
    raw.forEach((item, index) => {
      if (item === null || item === undefined) return;
      const fallbackTs = todayStart.getTime() - (raw.length - 1 - index) * DAY_MS;
      if (typeof item === 'number') {
        put(fallbackTs, item, '');
        return;
      }
      if (typeof item !== 'object') return;
      const ts = parseTimestamp(item.t ?? item.ts ?? item.time ?? item.date ?? item.day) ?? fallbackTs;
      const value = item.v ?? item.value ?? item.y ?? item.count ?? item.pv ?? item.visits ?? item.total;
      put(ts, value, typeof item.label === 'string' ? item.label : '');
    });
  } else if (raw && typeof raw === 'object') {
    // { '2026-10-20': 1234, ... }
    for (const [key, value] of Object.entries(raw)) {
      put(parseTimestamp(key), value, '');
    }
  }

  const points = [];
  for (let i = 0; i < TREND_DAYS; i += 1) {
    const ts = startMs + i * DAY_MS;
    const hit = byDay.get(dayKeyOf(ts));
    points.push({ t: ts, v: hit ? hit.v : null, label: hit ? hit.label : '' });
  }
  return { points, hasData: points.some((p) => p.v !== null) };
}

/** 异常组件：只列 enabled 且有问题的，按严重度 → 延迟倒序 */
function computeAbnormal(summary) {
  return flattenComponents(summary)
    .filter((c) => c.enabled && ABNORMAL.has(c.status))
    .sort((a, b) => {
      const sa = WORST_ORDER[a.status] ?? 0;
      const sb = WORST_ORDER[b.status] ?? 0;
      if (sa !== sb) return sb - sa;
      return (b.latencyMs || 0) - (a.latencyMs || 0);
    });
}

/** 与 STATUS-MODEL §1 对齐的严重度（只在本文件排序用） */
const WORST_ORDER = Object.freeze({
  operational: 0,
  degraded_performance: 1,
  under_maintenance: 2,
  partial_outage: 3,
  major_outage: 4,
  unknown: 5,
});

/** 最近事件：未解决的排前面，其余按「最近一次动作」倒序 */
function computeEvents(incidents) {
  return (Array.isArray(incidents) ? incidents : [])
    .filter((inc) => inc && typeof inc === 'object' && inc.id)
    .slice()
    .sort((a, b) => {
      const activeA = isIncidentActive(a.status) ? 1 : 0;
      const activeB = isIncidentActive(b.status) ? 1 : 0;
      if (activeA !== activeB) return activeB - activeA;
      const at = toNumber(a.resolvedAt) || toNumber(a.startedAt) || 0;
      const bt = toNumber(b.resolvedAt) || toNumber(b.startedAt) || 0;
      return bt - at;
    })
    .slice(0, EVENTS_MAX);
}

/** 同一事件可能同时出现在 activeIncidents 与 scheduledMaintenances 里，按 id 去重 */
function mergeIncidents(summary) {
  const list = []
    .concat(summary && Array.isArray(summary.activeIncidents) ? summary.activeIncidents : [])
    .concat(summary && Array.isArray(summary.scheduledMaintenances) ? summary.scheduledMaintenances : []);
  const seen = new Set();
  const out = [];
  for (const inc of list) {
    if (!inc || typeof inc !== 'object' || !inc.id) continue;
    const key = String(inc.id);
    if (seen.has(key)) continue;
    seen.add(key);
    out.push(inc);
  }
  return out;
}

/* ============================================================================
 * 数据拉取
 * ========================================================================== */

/**
 * 三个接口并行拉取，任何一个失败都不让整页失败：
 * 概览接口挂了还能靠状态接口兜住统计卡，这正是「后端没上全也能开发」的前提。
 */
async function fetchAll() {
  const results = await Promise.allSettled([
    api.admin.overview({ force: true, timeout: LOAD_TIMEOUT_MS }),
    api.status.summary({ cacheMs: 0, force: true, timeout: LOAD_TIMEOUT_MS }),
    api.viewer.stats({ cacheMs: 0, force: true, timeout: LOAD_TIMEOUT_MS }),
  ]);
  const [overviewR, summaryR, viewerR] = results;
  const errors = [];
  for (const r of results) if (r.status === 'rejected') errors.push(r.reason);
  const okValue = (r) => (r.status === 'fulfilled' && r.value && typeof r.value === 'object' ? r.value : null);
  return {
    overview: okValue(overviewR),
    summary: okValue(summaryR),
    viewer: okValue(viewerR),
    errors,
  };
}

/**
 * 演示快照。只在「所有接口都不可用 + config.demo」时使用。
 * 访问趋势与 PoW 都没有演示来源，所以留空让图表显示空态 —— 编一条曲线比留空更有害。
 * 事件与组件直接取自 status/demo-data.js 的 summary，保证与状态页看到的是同一套数据。
 */
function buildDemoSnapshot() {
  const now = Date.now();
  return {
    overview: { updatedAt: now },
    summary: buildDemoSummary(now),
    viewer: null,
    demo: true,
    error: null,
    updatedAt: now,
  };
}

/* ============================================================================
 * 统计卡
 * ========================================================================== */

/**
 * 一张 .stat-tile。aria-labelledby 同时指向标签与数值：
 * 读屏逐卡朗读时不会只念出一个孤零零的数字。
 */
function buildTile({ id, label, iconName, value, unit = '', foot = [], status = '', interactive = false }) {
  const labelId = `ov-tile-${id}-label`;
  const valueId = `ov-tile-${id}-value`;

  const children = [
    h('p', { class: 'stat-tile-label', id: labelId }, [
      iconName ? h('span', { class: 'stat-tile-icon', 'aria-hidden': 'true' }, [icon(iconName, { size: 14 })]) : null,
      h('span', { text: label }),
    ]),
    h('p', { class: 'stat-tile-value', id: valueId }, [
      h('span', { text: value }),
      unit ? h('span', { class: 'stat-tile-unit', text: unit }) : null,
    ]),
    h('div', { class: 'stat-tile-foot' }, foot),
  ];

  const className = `stat-tile${interactive ? ' stat-tile--interactive' : ''}${status ? ' stat-tile--accent' : ''}`;
  const attrs = { class: className, 'data-tile': id, 'aria-labelledby': `${labelId} ${valueId}` };
  if (status) attrs['data-status'] = status;

  // 可点卡片用 <a>：键盘默认可达、读屏播报「链接」，比给 div 加 role=link 可靠。
  // 只压掉下划线：:where(a):hover 与 .stat-tile 特异性相同，谁后加载谁赢，
  // 行内声明保证悬停时不会在整块卡片下面画一条线。
  if (!interactive) return h('div', attrs, children);
  return h('a', { ...attrs, href: '#/components', style: { textDecoration: 'none' } }, children);
}

function buildTiles(snapshot) {
  const visits = computeVisits(snapshot.overview);
  const gate = computeGate(snapshot.overview);
  const preview = computePreview(snapshot.overview, snapshot.viewer);
  const stats = snapshot.stats;

  /* 1) 今日访问 */
  const visitsFoot = [];
  if (visits.uv !== null) visitsFoot.push(h('span', { text: `独立访客 ${fmtNumber(visits.uv)}` }));
  if (visits.delta !== null) {
    const trend = Math.abs(visits.delta) < 0.05 ? 'flat' : visits.delta > 0 ? 'up' : 'down';
    visitsFoot.push(h('span', {
      class: `stat-tile-trend is-${trend}`,
      text: `较昨日 ${visits.delta > 0 ? '+' : ''}${visits.delta.toFixed(1)}%`,
    }));
  }
  if (!visitsFoot.length) visitsFoot.push(h('span', { text: '较昨日数据待接入' }));

  /* 2) 闸机通过率 */
  const gateFoot = [];
  if (gate.passed !== null) gateFoot.push(h('span', { text: `通过 ${compact(gate.passed)}` }));
  if (gate.failed !== null) gateFoot.push(h('span', { text: `拦截 ${compact(gate.failed)}` }));
  if (gate.blocked !== null) gateFoot.push(h('span', { text: `限流 ${compact(gate.blocked)}` }));
  if (!gateFoot.length) gateFoot.push(h('span', { text: '近 24 小时统计待接入' }));

  /* 3) 状态组件 */
  const statsFoot = [];
  if (stats) {
    statsFoot.push(h('span', { text: `异常 ${stats.abnormal} 个` }));
    const maint = stats.byStatus.under_maintenance || 0;
    if (maint) statsFoot.push(h('span', { text: `维护中 ${maint} 个` }));
    statsFoot.push(h('span', { text: '点击查看明细' }));
  } else {
    statsFoot.push(h('span', { text: '组件状态接口不可达' }));
  }

  /* 4) 预览次数 */
  const previewFoot = [];
  if (preview.files !== null) previewFoot.push(h('span', { text: `文件 ${compact(preview.files)} 个` }));
  if (preview.blocks !== null) previewFoot.push(h('span', { text: `累计 ${compact(preview.blocks)} 方块` }));
  if (!previewFoot.length) previewFoot.push(h('span', { text: '累计预览次数' }));

  const tileStatus = stats && stats.abnormal > 0
    ? worstStatus(Object.keys(stats.byStatus).filter((key) => ABNORMAL.has(key)))
    : (stats ? 'operational' : '');

  return h('div', { class: 'stat-tiles', role: 'group', 'aria-label': '关键指标' }, [
    buildTile({
      id: 'visits',
      label: '今日访问',
      iconName: 'activity',
      value: fmtNumber(visits.today),
      unit: visits.today === null ? '' : '次',
      foot: visitsFoot,
    }),
    buildTile({
      id: 'gate',
      label: '闸机通过率',
      iconName: 'shield-check',
      value: gate.rate === null ? '--' : fmtPercent(gate.rate, gate.rate > 99.9 ? 2 : 1).replace('%', ''),
      unit: gate.rate === null ? '' : '%',
      foot: gateFoot,
    }),
    buildTile({
      id: 'components',
      label: '状态组件',
      iconName: 'gauge',
      // 「正常/总数」是本卡的语义核心：分母永远显示，即使总数为 0
      value: stats ? `${stats.ok}/${stats.total}` : '--',
      foot: statsFoot,
      status: tileStatus,
      interactive: true,
    }),
    buildTile({
      id: 'preview',
      label: '预览次数',
      iconName: 'eye',
      value: fmtNumber(preview.count),
      unit: preview.count === null ? '' : '次',
      foot: previewFoot,
    }),
  ]);
}

/* ============================================================================
 * 图表卡
 * ========================================================================== */

let cardSeq = 0;

/**
 * 图表卡外壳（admin.css §7 的 .chart-card 标记契约）。
 * 返回 { el, canvas }：canvas 由调用方交给 renderLineChart。
 */
function buildChartCard({ title, subtitle = '', value = '', legend = [], foot = [], actions = [] }) {
  cardSeq += 1;
  const titleId = `ov-chart-${cardSeq}`;
  const canvas = h('canvas', { class: 'chart-card__canvas', role: 'img', tabindex: '0' });

  const el = h('section', { class: 'chart-card', 'aria-labelledby': titleId }, [
    h('header', { class: 'chart-card__head' }, [
      h('div', { class: 'chart-card__heading' }, [
        h('h2', { class: 'chart-card__title', id: titleId, text: title }),
        subtitle ? h('p', { class: 'chart-card__subtitle', text: subtitle }) : null,
      ]),
      value ? h('p', { class: 'chart-card__value', text: value }) : null,
      actions.length ? h('div', { class: 'chart-card__actions' }, actions) : null,
    ]),
    h('div', { class: 'chart-card__body' }, [
      h('div', { class: 'chart-card__plot' }, [canvas]),
    ]),
    legend.length
      ? h('div', { class: 'chart-card__body', style: { paddingTop: '0' } }, [
        h('ul', { class: 'chart-card__legend' }, legend.map((item) => h('li', {
          class: 'chart-card__legend-item',
          'data-series': item.series || '',
        }, [
          h('span', { class: 'chart-card__legend-dot', 'aria-hidden': 'true' }),
          h('span', { text: item.text }),
        ]))),
      ])
      : null,
    foot.length ? h('footer', { class: 'chart-card__foot' }, foot) : null,
  ]);

  return { el, canvas };
}

/** 用空态替掉画布（保持同样的高度，避免刷新时页面跳动） */
function replacePlotWithEmpty(card, options) {
  const plot = card.el.querySelector('.chart-card__plot');
  if (!plot) return;
  clear(plot);
  plot.style.height = 'auto';
  plot.appendChild(emptyState(options));
}

/** 近 14 天访问趋势 */
function buildVisitsCard(snapshot) {
  const trend = snapshot.trend || computeTrend(snapshot.overview, Date.now());
  const visits = computeVisits(snapshot.overview);
  const card = buildChartCard({
    title: '近 14 天访问趋势',
    subtitle: '每日页面访问量（PV），缺少采样的日期留空',
    value: visits.today !== null ? `今日 ${fmtNumber(visits.today)}` : '',
    legend: [{ series: 'pv', text: '每日访问量' }],
    foot: [
      h('span', { text: `统计区间 ${monthDay(trend.points[0].t)} ~ ${monthDay(trend.points[trend.points.length - 1].t)}` }),
      h('span', { text: trend.hasData ? '数据来源 /admin/overview' : '暂无数据' }),
    ],
  });

  if (!trend.hasData) {
    replacePlotWithEmpty(card, {
      iconName: 'trending-up',
      title: '暂无访问趋势数据',
      desc: '后端在 /admin/overview 返回 visitsSeries（近 14 天每日访问量）后，这里会显示趋势曲线。',
      small: true,
    });
    return card;
  }

  const points = trend.points.map((p) => ({ t: p.t, v: p.v }));
  // 只标首/中/末三个日期：14 个标签在窄屏上必然重叠，graph.js 也会自动跳过重叠项
  const mid = Math.floor(points.length / 2);
  visitChart = renderLineChart(card.canvas, points, {
    color: '--brand-600',
    ariaLabel: '近 14 天访问趋势',
    xLabels: [
      { at: 0, text: monthDay(points[0].t) },
      { at: mid / (points.length - 1), text: monthDay(points[mid].t) },
      { at: 1, text: monthDay(points[points.length - 1].t) },
    ],
    yFormatter: (v) => compact(v),
  });
  return card;
}

/** 闸机 PoW 难度与平均耗时 */
function buildPowCard(snapshot) {
  const pow = snapshot.pow;
  const foot = [];
  if (pow) {
    if (pow.avgMs !== null) foot.push(h('span', { text: `平均 ${fmtLatency(pow.avgMs)}` }));
    if (pow.p95Ms !== null) foot.push(h('span', { text: `P95 ${fmtLatency(pow.p95Ms)}` }));
    if (pow.solved !== null) foot.push(h('span', { text: `近 24h 解出 ${compact(pow.solved)}` }));
    if (pow.failed !== null) foot.push(h('span', { text: `失败 ${compact(pow.failed)}` }));
  }
  if (!foot.length) foot.push(h('span', { text: '暂无采样' }));

  const card = buildChartCard({
    title: '闸机 PoW 难度与平均耗时',
    subtitle: pow && pow.difficulty !== null
      ? `当前难度 ${fmtNumber(pow.difficulty)} bit（前导零），曲线为单次求解耗时`
      : '浏览器静默 PoW 的求解耗时走势',
    value: pow && pow.avgMs !== null ? `平均 ${fmtLatency(pow.avgMs)}` : '',
    legend: [{ series: 'uv', text: '平均耗时' }],
    foot,
  });

  const raw = pow && Array.isArray(pow.series) ? pow.series : [];
  const values = raw.slice(-24).map((item) => {
    if (item === null || item === undefined) return null;
    if (typeof item === 'number') return Number.isFinite(item) ? item : null;
    if (typeof item !== 'object') return null;
    return toNumber(item.avgMs ?? item.ms ?? item.value ?? item.elapsedMs ?? item.v);
  });

  if (!values.length || values.every((v) => v === null)) {
    replacePlotWithEmpty(card, {
      iconName: 'hourglass',
      title: '暂无 PoW 耗时采样',
      desc: '后端返回 pow.series（每次挑战的平均耗时）后，这里会显示难度与耗时的走势。',
      small: true,
    });
    return card;
  }

  powChart = renderLineChart(card.canvas, values, {
    color: '--accent-500',
    ariaLabel: '闸机 PoW 平均耗时趋势',
    xLabels: [{ at: 0, text: '较早' }, { at: 1, text: '最新' }],
    yFormatter: (v) => `${Math.round(v)}ms`,
  });
  return card;
}

/* ============================================================================
 * 异常组件 / 事件时间线
 * ========================================================================== */

function buildAbnormalSection(abnormal) {
  const body = h('div', { class: 'card-body' }, []);

  if (abnormal.length) {
    const list = h('ul', { class: 'adm-plain-list' }, abnormal.slice(0, ABNORMAL_INLINE).map((component) => {
      const detail = [
        component.groupName,
        component.latencyMs !== null ? `延迟 ${fmtLatency(component.latencyMs)}` : '',
        component.uptime90d !== null ? `90 天 ${fmtUptime(component.uptime90d)}` : '',
      ].filter(Boolean).join(' · ');
      return h('li', {
        class: 'adm-plain-list__item',
        style: { borderBottom: '1px solid var(--border-subtle)' },
      }, [
        h('a', {
          class: 'adm-plain-list__link',
          href: '#/components',
          'data-component': component.id,
          style: { display: 'flex', alignItems: 'center', gap: 'var(--sp-3)', padding: 'var(--sp-2) 0', color: 'inherit', textDecoration: 'none' },
          'aria-label': `${component.name}，当前${statusLabel(component.status)}，前往组件管理`,
        }, [
          statusDot(component.status, { pulsing: true }),
          h('span', { style: { display: 'flex', flexDirection: 'column', minWidth: '0', flex: '1 1 auto' } }, [
            h('span', { style: { fontWeight: 'var(--fw-medium)', color: 'var(--text-strong)' }, text: component.name }),
            detail ? h('span', { style: { fontSize: 'var(--fs-xs)', color: 'var(--text-subtle)' }, text: detail }) : null,
          ]),
          statusPill(component.status, { sm: true }),
        ]),
      ]);
    }));
    body.appendChild(list);

    if (abnormal.length > ABNORMAL_INLINE) {
      body.appendChild(h('p', { style: { margin: 'var(--sp-2) 0 0', fontSize: 'var(--fs-xs)', color: 'var(--text-muted)' } }, [
        `另有 ${abnormal.length - ABNORMAL_INLINE} 个异常组件，`,
        h('a', { href: '#/components', text: '前往组件管理查看全部' }),
      ]));
    }
  } else {
    body.appendChild(emptyState({
      iconName: 'check-circle',
      title: '没有异常组件',
      desc: '所有启用的组件当前均为正常运行。',
      small: true,
    }));
  }

  return h('section', { class: 'card', 'aria-labelledby': 'ov-abnormal-title' }, [
    h('header', { class: 'card-header' }, [
      h('h2', {
        id: 'ov-abnormal-title',
        style: { margin: 0, fontSize: 'var(--fs-lg)', display: 'flex', alignItems: 'center', gap: 'var(--sp-2)' },
      }, [
        '当前异常组件',
        abnormal.length
          ? h('span', { class: 'badge badge-danger badge-pill', text: String(abnormal.length) })
          : h('span', { class: 'badge badge-success badge-pill', text: '全部正常' }),
      ]),
      h('a', { class: 'btn btn-ghost btn-sm', href: '#/components' }, ['组件管理', icon('arrow-right', { size: 14 })]),
    ]),
    body,
  ]);
}

function buildEventsSection(incidents) {
  const list = h('div', {});
  const card = h('section', { class: 'card', 'aria-labelledby': 'ov-events-title' }, [
    h('header', { class: 'card-header' }, [
      h('h2', { id: 'ov-events-title', style: { margin: 0, fontSize: 'var(--fs-lg)' }, text: '最近事件' }),
      h('div', { style: { display: 'flex', alignItems: 'center', gap: 'var(--sp-2)' } }, [
        h('a', { class: 'btn btn-ghost btn-sm', href: '#/components' }, ['处理事件', icon('arrow-right', { size: 14 })]),
      ]),
    ]),
    h('div', { class: 'card-body' }, [list]),
  ]);

  renderTimeline(list, incidents.map((incident) => ({
    title: incident.title || '未命名事件',
    time: incident.resolvedAt ? dateTime(incident.resolvedAt) : (incident.startedAt ? dateTime(incident.startedAt) : ''),
    body: Array.isArray(incident.updates) && incident.updates.length
      ? String(incident.updates[incident.updates.length - 1].body || '')
      : '',
    status: incidentTone(incident),
    tags: [
      incidentLabel(incident.status),
      `影响：${IMPACT_TEXT[incident.impact] || '未知'}`,
      Array.isArray(incident.affectedComponents) && incident.affectedComponents.length
        ? `${incident.affectedComponents.length} 个组件受影响`
        : '',
    ],
    live: isIncidentActive(incident.status),
  })), {
    emptyTitle: '暂无事件记录',
    emptyDesc: '没有进行中的事件，也没有计划中的维护。',
    emptyIcon: 'check-circle',
  });

  return card;
}


/* ============================================================================
 * 渲染
 * ========================================================================== */

/**
 * 用 newNode 顶替 DOM 里的 oldNode。
 * oldNode 已脱离文档（或从未插入）时退化为「追加到容器末尾」，
 * 这样即使 mount 之后发生过整块替换，刷新也不会把某一块渲染丢。
 */
function swapNode(oldNode, newNode) {
  if (oldNode && oldNode.isConnected && oldNode.parentElement) {
    oldNode.replaceWith(newNode);
    return;
  }
  if (root && root.host) root.host.appendChild(newNode);
}

function announce(text) {
  const live = refs.live;
  if (!live) return;
  // 同一句话重复写入不会被读屏重播，所以先清空再写
  live.textContent = '';
  const message = String(text || '');
  requestAnimationFrame(() => {
    if (refs.live && refs.live.isConnected) refs.live.textContent = message;
  });
}

function updateBanner() {
  if (!refs.banner) return;
  const problems = [];
  if (state.demo) problems.push('后端概览接口暂不可用，当前数字不代表真实流量。');
  else if (state.error) problems.push(`数据来源异常：${state.error.message || '未知错误'}。部分卡片可能为空。`);
  if (!state.summary && !state.demo) problems.push('状态接口不可达，组件与事件区域为空。');

  if (!problems.length) {
    hide(refs.banner);
    if (refs.bannerText) refs.bannerText.textContent = '';
    return;
  }
  show(refs.banner);
  refs.banner.className = `permission-hint permission-hint--${state.demo ? 'info' : 'danger'} permission-hint--block`;
  refs.banner.dataset.variant = state.demo ? 'demo' : 'warn';
  if (refs.bannerText) refs.bannerText.textContent = problems.join(' ');
}

/** 数据摘要：判断「值真的变了没」，决定重绘与播报 */
function signatureOf(snapshot) {
  const visits = computeVisits(snapshot.overview);
  const gate = computeGate(snapshot.overview);
  return JSON.stringify({
    demo: snapshot.demo,
    updatedAt: Math.floor((snapshot.updatedAt || 0) / 1000),
    visits: visits.today,
    pv: visits.pv,
    uv: visits.uv,
    gate: gate.rate === null ? null : Math.round(gate.rate * 100) / 100,
    stats: snapshot.stats ? `${snapshot.stats.ok}/${snapshot.stats.total}` : null,
    abnormal: computeAbnormal(snapshot.summary).map((c) => `${c.id}:${c.status}`),
    events: computeEvents(snapshot.incidents).map((e) => `${e.id}:${e.status}:${e.resolvedAt || 0}`),
    pow: snapshot.pow ? [snapshot.pow.avgMs, snapshot.pow.difficulty] : null,
  });
}

/** 全量重绘：概览只有几十个节点，重建比维护两套增量更新逻辑便宜 */
function render({ changed }) {
  if (!mounted) return;

  destroyCharts();
  updateBanner();

  const visitsCard = buildVisitsCard(state);
  const powCard = buildPowCard(state);
  const abnormalSection = buildAbnormalSection(computeAbnormal(state.summary));
  const eventsSection = buildEventsSection(computeEvents(state.incidents));

  // 统计卡与两个网格是整块替换：避免逐节点打补丁时漏字段。
  // replaceWith 要求旧节点已在文档里；早于 mount 首次 render 或重渲染时若拿不到位置，
  // 就退回 insertBefore（插到自己的位置之前），保证节点不会凭空消失。
  if (refs.tiles && root && root.host) {
    const nextTiles = buildTiles(state);
    swapNode(refs.tiles, nextTiles);
    refs.tiles = nextTiles;
  }
  if (refs.chartGrid && root && root.host) {
    const nextGrid = h('div', { class: 'grid' }, [
      h('div', { class: 'col-12 col-lg-6' }, [visitsCard.el]),
      h('div', { class: 'col-12 col-lg-6' }, [powCard.el]),
    ]);
    swapNode(refs.chartGrid, nextGrid);
    refs.chartGrid = nextGrid;
  }
  if (refs.lowerGrid && root && root.host) {
    const nextLower = h('div', { class: 'grid' }, [
      h('div', { class: 'col-12 col-lg-7' }, [abnormalSection]),
      h('div', { class: 'col-12 col-lg-5' }, [eventsSection]),
    ]);
    swapNode(refs.lowerGrid, nextLower);
    refs.lowerGrid = nextLower;
  }
  if (refs.stamp) {
    refs.stamp.textContent = state.updatedAt ? dateTime(state.updatedAt) : '未知时间';
    refs.stamp.title = state.updatedAt ? relative(state.updatedAt) : '';
  }

  // 只有内容真的变了才播报：60s 定时刷新对读屏用户应当是「无声」的
  if (changed) {
    const parts = [];
    if (state.stats) parts.push(`正常组件 ${state.stats.ok}/${state.stats.total}`);
    const abnormal = computeAbnormal(state.summary).length;
    if (abnormal) parts.push(`异常 ${abnormal} 个`);
    announce(`概览已更新：${parts.join('，') || '数据已刷新'}`);
  }
}

/* ============================================================================
 * 加载
 * ========================================================================== */

function setButtonBusy(btn, busy) {
  if (!btn) return;
  btn.classList.toggle('is-loading', busy);
  if (busy) btn.setAttribute('aria-busy', 'true');
  else btn.removeAttribute('aria-busy');
  btn.disabled = busy;
}

/**
 * 全部请求都因「闸机未就绪」失败时，先启动闸机（静默 PoW）再重试一次。
 * 后台外壳可能还没来得及 boot（例如直接刷新到 #/overview），
 * 不补这一步就会把「只是缺 key」误判成「后端不可用」，进而错误地掉进离线快照。
 */
async function isGateBlocked(result) {
  if (!result || !result.errors || !result.errors.length) return false;
  if (result.overview || result.summary || result.viewer) return false;
  return result.errors.every((err) => err && err.code === 'GATE_NOT_READY');
}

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

async function load({ manual = false } = {}) {
  if (!mounted || destroyed || loading) return;
  loading = true;
  const token = ++loadToken;
  setButtonBusy(refs.refreshBtn, true);

  let snapshot;
  try {
    let result = await fetchAll();
    if (token !== loadToken || destroyed) return;

    if (await isGateBlocked(result)) {
      viewLog.info('闸机未就绪，启动后重试一次');
      const ready = await ensureGateReady();
      if (token !== loadToken || destroyed) return;
      if (ready) result = await fetchAll();
      if (token !== loadToken || destroyed) return;
    }

    const anyOk = Boolean(result.overview || result.summary || result.viewer);
    if (!anyOk && config.demo) {
      snapshot = buildDemoSnapshot();
    } else {
      const updatedAt = toNumber(pick(result.overview, ['updatedAt', 'ts'], null))
        ?? toNumber(pick(result.summary, ['updatedAt'], null))
        ?? Date.now();
      snapshot = {
        overview: result.overview,
        summary: result.summary,
        viewer: result.viewer,
        demo: false,
        updatedAt,
        error: !anyOk && result.errors.length ? result.errors[0] : null,
      };
    }
    if (result.errors.length) {
      const first = result.errors[0];
      viewLog.warn(`概览部分数据源不可用（${result.errors.length} 个）：${(first && first.code) || '未知'}`);
    }
  } catch (err) {
    // fetchAll 内部已 allSettled，这里兜的是意料之外的同步异常（例如 api 模块未初始化）
    viewLog.error('概览加载失败', err);
    if (token !== loadToken || destroyed) return;
    snapshot = config.demo
      ? buildDemoSnapshot()
      : { ...blankState(), error: err, updatedAt: Date.now() };
  } finally {
    loading = false;
    setButtonBusy(refs.refreshBtn, false);
  }

  if (token !== loadToken || destroyed) return;

  const incidents = snapshot.summary ? mergeIncidents(snapshot.summary) : [];
  const summaryForStats = snapshot.summary || null;

  const next = {
    overview: snapshot.overview || null,
    summary: summaryForStats,
    viewer: snapshot.viewer || null,
    stats: computeComponentStats(snapshot.overview, summaryForStats),
    incidents,
    trend: computeTrend(snapshot.overview, Date.now()),
    pow: computePow(snapshot.overview),
    demo: Boolean(snapshot.demo),
    error: snapshot.error || null,
    updatedAt: snapshot.updatedAt || Date.now(),
  };

  const signature = signatureOf(next);
  const changed = signature !== lastSignature;
  state = next;
  render({ changed });
  lastSignature = signature;
  scheduleNext();

  if (manual) {
    // 外壳顶栏的刷新按钮也走 manual：只在「什么数据都没拿到」时报警，
    // 其余情况用低调的提示，免得每次点刷新都弹一条打断阅读
    if (!next.overview && !next.summary && !next.viewer) {
      toast('刷新失败：没有拿到任何数据', { type: 'error' });
    } else {
      toast(changed ? '概览已刷新' : '概览已是最新', { type: 'info', duration: 1600 });
    }
  }
}

/* ============================================================================
 * 刷新调度
 * ========================================================================== */

function clearTimers() {
  if (timer) clearTimeout(timer);
  if (tickTimer) clearInterval(tickTimer);
  timer = null;
  tickTimer = null;
}

function formatCountdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

function updateCountdown() {
  const el = refs.countdownEl;
  if (!el) return;
  if (!autoRefresh) {
    el.textContent = '· 自动刷新已暂停';
    return;
  }
  if (!nextAt) {
    el.textContent = '';
    return;
  }
  el.textContent = `· ${formatCountdown(nextAt - Date.now())} 后自动刷新`;
}

function scheduleNext() {
  if (!mounted) return;
  if (timer) clearTimeout(timer);
  timer = null;
  if (!autoRefresh) {
    nextAt = 0;
    updateCountdown();
    return;
  }
  nextAt = Date.now() + REFRESH_MS;
  timer = setTimeout(() => {
    timer = null;
    if (!mounted || destroyed) return;
    // 隐藏标签页不发请求（省流量也避免撞限流），回到前台由 visibilitychange 补一次
    if (document.visibilityState === 'hidden') {
      scheduleNext();
      return;
    }
    load().catch((err) => viewLog.error('自动刷新失败', err));
  }, REFRESH_MS);
  updateCountdown();
}

function startTick() {
  if (tickTimer) return;
  tickTimer = setInterval(() => {
    if (document.visibilityState !== 'hidden') updateCountdown();
  }, 1000);
}

function setAutoRefresh(enabled, { persist = true } = {}) {
  autoRefresh = Boolean(enabled);
  if (refs.autoToggle) {
    refs.autoToggle.setAttribute('aria-pressed', autoRefresh ? 'true' : 'false');
    refs.autoToggle.classList.toggle('is-active', autoRefresh);
  }
  if (persist) storageSet(REFRESH_PREF_KEY, autoRefresh);
  if (autoRefresh) startTick();
  scheduleNext();
}

/* ============================================================================
 * 图表实例管理
 * ========================================================================== */

function destroyCharts() {
  if (visitChart) {
    try { visitChart.destroy(); } catch (err) { viewLog.warn('访问趋势图销毁失败', err); }
    visitChart = null;
  }
  if (powChart) {
    try { powChart.destroy(); } catch (err) { viewLog.warn('PoW 图表销毁失败', err); }
    powChart = null;
  }
}

/* ============================================================================
 * 生命周期
 * ========================================================================== */

function buildSkeletonTiles() {
  return h('div', { class: 'stat-tiles', 'aria-hidden': 'true' }, [
    skeletonTile(), skeletonTile(), skeletonTile(), skeletonTile(),
  ]);
}

function buildSkeletonChart(title) {
  const id = `ov-skel-${Math.random().toString(36).slice(2, 8)}`;
  return h('section', { class: 'chart-card', 'aria-labelledby': id }, [
    h('header', { class: 'chart-card__head' }, [
      h('div', { class: 'chart-card__heading' }, [
        h('h2', { class: 'chart-card__title', id, text: title }),
        skeletonBlock({ width: '42%', height: 10 }),
      ]),
    ]),
    h('div', { class: 'chart-card__body' }, [skeletonBlock({ width: '100%', height: 220 })]),
  ]);
}

function buildSkeletonCard(title, idSuffix) {
  const id = `ov-skel-${idSuffix}`;
  return h('section', { class: 'card', 'aria-labelledby': id }, [
    h('header', { class: 'card-header' }, [
      h('h2', { id, style: { margin: 0, fontSize: 'var(--fs-lg)' }, text: title }),
    ]),
    h('div', { class: 'card-body' }, [
      skeletonBlock({ width: '100%', height: 14 }),
      skeletonBlock({ width: '92%', height: 14 }),
      skeletonBlock({ width: '72%', height: 14 }),
    ]),
  ]);
}

function onAutoToggleClick() {
  setAutoRefresh(!autoRefresh);
  toast(autoRefresh ? '已开启每 60 秒自动刷新' : '已暂停自动刷新', { type: 'info', duration: 2000 });
}

/**
 * 挂载视图。
 * 具名导出带视图前缀（mountOverviewView 而不是 mount）：ARCHITECTURE §7 要求
 * 「不允许两个文件定义同名导出」，而骨架统一约定每个视图都导出 mount/unmount。
 * 冲突在这里由前缀解决；同名的 mount/unmount 只作为本模块的默认导出成员出现。
 * @param {HTMLElement} el 容器（通常是 main.admin-content）
 * @returns {{unmount: () => void, reload: () => Promise<void>}}
 */
export function mountOverviewView(el) {
  if (!el || !(el instanceof Element)) {
    throw new TypeError('view-overview.mount(el): 需要一个 Element 容器');
  }
  if (mounted) unmountOverviewView();

  mounted = true;
  destroyed = false;
  state = blankState();
  lastSignature = '';
  loading = false;
  loadToken += 1;

  const pref = storageGet(REFRESH_PREF_KEY, true);
  autoRefresh = pref !== false;

  const fragment = document.createDocumentFragment();
  // 记录插入顺序：卸载时按这个顺序把自己创建的节点摘掉，不碰宿主自己的节点
  const inserted = [];

  /* 1) 提示条：默认隐藏，只有离线快照 / 数据源异常时才展开 */
  refs.bannerText = h('span', { class: 'permission-hint__text', 'data-role': 'overview-banner-text' });
  refs.banner = h('div', {
    class: 'permission-hint permission-hint--info permission-hint--block',
    'data-role': 'overview-banner',
  }, [
    h('span', { class: 'permission-hint__icon', 'aria-hidden': 'true' }, [icon('triangle-alert', { size: 16 })]),
    refs.bannerText,
  ]);
  // 用 hide() 而不是 hidden 属性：.permission-hint 自带 display:flex，
  // 会盖掉 UA 样式表里 [hidden]{display:none}，只设属性是关不掉的
  hide(refs.banner);
  fragment.appendChild(refs.banner);
  inserted.push(refs.banner);

  /* 2) 页头：标题 + 更新时间 + 倒计时 + 自动刷新开关 + 手动刷新 */
  refs.stamp = h('span', { text: '尚未加载' });
  refs.countdownEl = h('span', { 'data-role': 'countdown' });

  refs.autoToggle = h('button', {
    class: `chip${autoRefresh ? ' is-active' : ''}`,
    type: 'button',
    'aria-pressed': autoRefresh ? 'true' : 'false',
    title: '每 60 秒自动刷新概览数据',
  }, ['自动刷新']);
  refs.autoToggle.addEventListener('click', onAutoToggleClick);

  refs.refreshBtn = h('button', {
    class: 'btn btn-outline btn-sm',
    type: 'button',
    onclick: () => { load({ manual: true }).catch(() => {}); },
  }, [icon('refresh-cw', { size: 14 }), h('span', { text: '刷新' })]);

  const header = h('header', { class: 'admin-page-header' }, [
    h('div', { class: 'admin-page-header__main' }, [
      h('p', { class: 'admin-page-header__eyebrow', text: 'OVERVIEW' }),
      h('h1', { class: 'admin-page-header__title', text: '概览' }),
      h('p', { class: 'admin-page-header__desc', text: '站点访问、闸机健康度、组件状态与最近事件的实时汇总。' }),
      h('div', { class: 'admin-page-header__meta' }, [
        h('span', {}, ['数据更新于 ', refs.stamp]),
        refs.countdownEl,
      ]),
    ]),
    h('div', { class: 'admin-page-header__actions' }, [refs.autoToggle, refs.refreshBtn]),
  ]);
  refs.header = header;
  fragment.appendChild(header);
  inserted.push(header);

  /* 3) 统计卡（先骨架，数据回来后整块替换） */
  refs.tiles = buildSkeletonTiles();
  fragment.appendChild(refs.tiles);
  inserted.push(refs.tiles);

  /* 4) 图表区 */
  refs.chartGrid = h('div', { class: 'grid' }, [
    h('div', { class: 'col-12 col-lg-6' }, [buildSkeletonChart('近 14 天访问趋势')]),
    h('div', { class: 'col-12 col-lg-6' }, [buildSkeletonChart('闸机 PoW 难度与平均耗时')]),
  ]);
  fragment.appendChild(refs.chartGrid);
  inserted.push(refs.chartGrid);

  /* 5) 下区：异常组件 + 最近事件 */
  refs.lowerGrid = h('div', { class: 'grid' }, [
    h('div', { class: 'col-12 col-lg-7' }, [buildSkeletonCard('当前异常组件', 'abnormal')]),
    h('div', { class: 'col-12 col-lg-5' }, [buildSkeletonCard('最近事件', 'events')]),
  ]);
  fragment.appendChild(refs.lowerGrid);
  inserted.push(refs.lowerGrid);

  /* 6) 读屏播报区（视觉隐藏；polite 不打断用户当前朗读） */
  refs.live = h('div', { class: 'sr-only', role: 'status', 'aria-live': 'polite', 'aria-atomic': 'true' });
  fragment.appendChild(refs.live);
  inserted.push(refs.live);

  // host 只用来在极端情况下（旧节点已脱离文档）把新块接回页面，不作为清空容器的依据
  root = { host: el, inserted };
  el.appendChild(fragment);

  // 卡片内的组件链接必须能真正跳转：宿主路由接管 hash，这里只保证缺口时有反馈。
  // 必须显式传 { capture: false }：core/dom.js 的 on() 直接把第三个参数转给 addEventListener，
  // 而这里传的是对象字面量，省掉这个字段就会因为 {capture: undefined} 变成非捕获监听却难以判断。
  disposers.push(on(el, 'click', 'a[data-component]', (event, link) => {
    if (!link.getAttribute('href')) {
      event.preventDefault();
      toast('组件管理入口不可用', { type: 'warn' });
    }
  }, { capture: false }));

  // 键盘用户 Tab 到图表画布时需要可见焦点环（canvas 不继承 .btn 的焦点样式）。
  // 焦点事件不冒泡，但 focusin/focusout 会冒泡，所以委托到容器上是成立的。
  disposers.push(on(el, 'focusin', 'canvas.chart-card__canvas', (event, canvas) => {
    canvas.style.outline = 'var(--ui-ring-w, 2px) solid var(--ui-focus, var(--brand-600))';
    canvas.style.outlineOffset = '2px';
  }));
  disposers.push(on(el, 'focusout', 'canvas.chart-card__canvas', (event, canvas) => {
    canvas.style.outline = '';
    canvas.style.outlineOffset = '';
  }));

  onVisibility = () => {
    if (!mounted || destroyed) return;
    if (document.visibilityState === 'visible') {
      // 回到前台：定时器可能已被节流到很久之后，立即补一次
      if (autoRefresh) load().catch((err) => viewLog.error('可见性刷新失败', err));
      updateCountdown();
    }
  };
  document.addEventListener('visibilitychange', onVisibility);

  if (autoRefresh) startTick();
  scheduleNext();

  load().catch((err) => {
    viewLog.error('首屏加载失败', err);
    renderLoadFailure(err);
  });

  // 句柄键名与其余后台视图一致（admin-app.js 的 resolveHandle 认 refresh / destroy / leave）：
  // 少了这三个键，外壳会把本视图当成「无句柄」，顶栏刷新就退化成整页重挂。
  return {
    refresh: () => load({ manual: true }),
    destroy: unmountOverviewView,
    leave: unmountOverviewView,
    // 任务契约要求的导出名，单独用（不经外壳）时也能直接调
    unmount: unmountOverviewView,
    reload: () => load({ manual: true }),
  };
}

/** 首屏彻底失败时的兜底界面：给出原因与重试入口，而不是一直停在骨架屏 */
function renderLoadFailure(err) {
  if (!mounted || !refs.tiles) return;
  const failed = h('div', { class: 'card' }, [
    h('div', { class: 'card-body' }, [
      emptyState({
        iconName: 'triangle-alert',
        title: '概览加载失败',
        desc: (err && err.message) ? `原因：${err.message}` : '请检查网络与闸机状态后重试。',
        actions: [h('button', {
          class: 'btn btn-outline btn-sm',
          type: 'button',
          onclick: () => { load({ manual: true }).catch(() => {}); },
        }, ['重试'])],
      }),
    ]),
  ]);
  swapNode(refs.tiles, failed);
  refs.tiles = failed;
}

/**
 * 卸载视图：定时器、监听、图表实例全部断开，切页后不留后台任务。
 * 只移除 mount 时插入的节点，宿主自己的内容（面包屑、页脚）保持原样。
 */
export function unmountOverviewView() {
  destroyed = true;
  mounted = false;
  loadToken += 1;

  clearTimers();
  destroyCharts();

  for (const off of disposers) {
    try { off(); } catch (err) { viewLog.warn('事件监听解除失败', err); }
  }
  disposers = [];

  if (onVisibility) {
    document.removeEventListener('visibilitychange', onVisibility);
    onVisibility = null;
  }
  if (refs.autoToggle) refs.autoToggle.removeEventListener('click', onAutoToggleClick);

  if (root) {
    // refs 里这几个位置始终指向「当前在文档里的那个节点」（render 换块时同步更新），
    // 所以按引用删就是删干净；宿主自己的内容（面包屑、页脚）完全不受影响
    for (const node of [refs.banner, refs.header, refs.tiles, refs.chartGrid, refs.lowerGrid, refs.live]) {
      if (node && node.isConnected) node.remove();
    }
  }
  root = null;

  for (const key of Object.keys(refs)) refs[key] = null;
  state = blankState();
  lastSignature = '';
  nextAt = 0;
  loading = false;
}

/** 只读快照，供外壳调试或测试断言（不含 DOM） */
export function getOverviewViewState() {
  return {
    mounted,
    demo: state.demo,
    updatedAt: state.updatedAt,
    stats: state.stats,
    autoRefresh,
    nextRefreshAt: nextAt,
  };
}

export default { mount: mountOverviewView, unmount: unmountOverviewView, getState: getOverviewViewState };
