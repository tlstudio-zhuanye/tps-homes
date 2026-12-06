// @module admin/widgets
// @depends core/dom
//
// 后台两个视图（概览 / 组件管理）共用的零件。单独成文件的原因：
// 硬约束「不允许两个文件定义同名导出」，而 view-overview.js 与 view-components.js
// 都要用状态徽章、状态点、骨架块、空态、时间线 —— 只能放一份，放这里。
//
// 边界：
//  - DOM 工厂不自己写，统一走 core/dom.js 的 h()/svg()/clear()（ARCHITECTURE §7）；
//  - 颜色一律由 CSS 类（status-pill / status-dot / badge / skeleton）从 tokens.css 取，
//    本文件不写任何颜色字面量，也不写行内颜色；
//  - 类名用 adm-/ov-/cmp- 前缀或严格复用既有组件类，避免与 admin.css 的类名域冲突。

import { h, svg, clear } from '../core/dom.js';

/* ────────────────────────────── 常量 ────────────────────────────── */

/** 组件状态枚举，口径见 docs/STATUS-MODEL.md §1 */
export const STATUS_KEYS = Object.freeze([
  'operational',
  'degraded_performance',
  'partial_outage',
  'major_outage',
  'under_maintenance',
]);

/** 状态 → 中文（与 core/format.js 的 STATUS_TEXT 同口径；此处不 import 以保持零件层轻量） */
export const STATUS_LABELS = Object.freeze({
  operational: '正常运行',
  degraded_performance: '性能下降',
  partial_outage: '部分中断',
  major_outage: '严重中断',
  under_maintenance: '维护中',
  unknown: '未知',
});

/**
 * 严重度排序。**以 docs/STATUS-MODEL.md §1 为准**：
 * major > partial > maintenance > degraded > ok。
 * （core/format.js 的 STATUS_SEVERITY 把 maintenance 排在 degraded 之后，与契约口径不同，
 *  概览页的「最严重组件」必须按契约算，所以这里自带一份。）
 */
export const STATUS_SEVERITY = Object.freeze({
  operational: 0,
  degraded_performance: 1,
  under_maintenance: 2,
  partial_outage: 3,
  major_outage: 4,
  unknown: 5,
});

export function statusLabel(status) {
  return STATUS_LABELS[status] ?? STATUS_LABELS.unknown;
}

export function isKnownStatus(status) {
  return STATUS_KEYS.includes(status);
}

/** 归一：枚举外的值（后端新增状态、脏数据）一律降级成 unknown，不能显示成通绿 */
export function normalizeStatus(status) {
  return isKnownStatus(status) ? status : 'unknown';
}

/** 多个状态里最严重的一个 */
export function worstStatus(list) {
  let worst = 'operational';
  let severity = -1;
  for (const item of Array.isArray(list) ? list : []) {
    const key = normalizeStatus(item);
    const value = STATUS_SEVERITY[key] ?? 0;
    if (value > severity) {
      severity = value;
      worst = key;
    }
  }
  return worst;
}

/** 影响级别 → 中文（docs/API.md §2.3） */
export const IMPACT_LABELS = Object.freeze({
  none: '无影响',
  minor: '轻微',
  major: '严重',
  critical: '致命',
  maintenance: '维护',
});

export function impactLabel(impact) {
  return IMPACT_LABELS[impact] ?? '未知影响';
}

/**
 * 事件状态 → 中文（docs/STATUS-MODEL.md §7）。
 * 维护流程的四个状态也在表里：时间线不区分「事件」与「维护」，只按状态染色。
 */
export const INCIDENT_LABELS = Object.freeze({
  investigating: '调查中',
  identified: '已定位',
  monitoring: '观察中',
  resolved: '已解决',
  scheduled: '已计划',
  in_progress: '维护进行中',
  verifying: '验证中',
  completed: '已完成',
});

export function incidentLabel(status) {
  return INCIDENT_LABELS[status] ?? '状态未知';
}

/** 与 Incident 生命周期对齐的「活跃」判定：resolved/completed 才算落定 */
export function isIncidentActive(status) {
  return status !== 'resolved' && status !== 'completed';
}

/**
 * 影响级别/事件状态 → 时间线节点的 data-status。
 * 只是借用 overlays.css 的圆点配色（事件状态枚举与组件状态枚举不同名，必须映射一次）。
 */
export function incidentTone(incident) {
  if (!incident || typeof incident !== 'object') return 'unknown';
  const active = isIncidentActive(incident.status);
  if (incident.impact === 'maintenance') return 'under_maintenance';
  if (!active) return 'operational';
  if (incident.impact === 'critical') return 'major_outage';
  if (incident.impact === 'major') return 'partial_outage';
  return 'degraded_performance';
}

/* ────────────────────────────── 数值格式化 ────────────────────────────── */

/** null/NaN 显示「--」而不是 0：把「没有数据」谎报成「0 次」比留空更糟 */
export function fmtNumber(value, digits = 0) {
  if (value === null || value === undefined || value === '') return '--';
  const n = Number(value);
  if (!Number.isFinite(n)) return '--';
  return n.toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

/** 可用率：99.971% / 100% */
export function fmtUptime(value) {
  if (value === null || value === undefined || value === '') return '--';
  const n = Number(value);
  if (!Number.isFinite(n)) return '--';
  return `${n >= 99.995 ? '100' : n.toFixed(3)}%`;
}

/** 延迟：42 ms / 12.3 s —— 超过 1 秒后毫秒数已没有信息量 */
export function fmtLatency(ms) {
  if (ms === null || ms === undefined || ms === '') return '--';
  const n = Number(ms);
  if (!Number.isFinite(n) || n < 0) return '--';
  return n > 9999 ? `${(n / 1000).toFixed(1)} s` : `${Math.round(n)} ms`;
}

/** 可用率分档（STATUS-MODEL.md §5）：good/fair/poor/bad/empty */
export function uptimeTone(value) {
  if (value === null || value === undefined || value === '') return 'empty';
  const n = Number(value);
  if (!Number.isFinite(n)) return 'empty';
  if (n >= 99.5) return 'good';
  if (n >= 98) return 'fair';
  if (n >= 90) return 'poor';
  return 'bad';
}

/**
 * 延迟分档：good <120ms / fair <250ms / poor <600ms / bad。
 * 阈值与 core/format.js 的 latencyLevel 一致，但这里返回本项目自己的四档名，
 * 便于和 uptimeTone 用同一套渲染分支。
 */
export function latencyTone(ms) {
  if (ms === null || ms === undefined || ms === '') return 'unknown';
  const n = Number(ms);
  if (!Number.isFinite(n)) return 'unknown';
  if (n < 120) return 'good';
  if (n < 250) return 'fair';
  if (n < 600) return 'poor';
  return 'bad';
}

/** 百分比：12.3% / 99.99% —— 与 fmtUptime 分开，因为可用率有「≥99.995 显示 100」的特殊口径 */
export function fmtPercent(value, digits = 1) {
  if (value === null || value === undefined || value === '') return '--';
  const n = Number(value);
  if (!Number.isFinite(n)) return '--';
  return `${n.toFixed(digits)}%`;
}

/** 访问趋势 x 轴用的 MM-DD（不依赖 core/format，避免视图再多一个 import） */
export function monthDay(ts) {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return '--';
  return `${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`;
}

/** 可用率 → badge 变体类（复用 components.css 的语义色，不新造颜色） */
export function uptimeBadgeClass(value) {
  const tone = uptimeTone(value);
  if (tone === 'good') return 'badge badge-success';
  if (tone === 'fair') return 'badge badge-warn';
  if (tone === 'poor' || tone === 'bad') return 'badge badge-danger';
  return 'badge';
}

/* ────────────────────── 图标：从 vendor/lucide.js 内联抽取 ────────────────────── */
//
// 硬约束：用现成 Lucide path，不引 CDN、不自画插画。
// 只收录后台真正用到的形状，数据原样抄自 web/assets/vendor/lucide.js（v0.469.0，ISC）。
// 表里存 [tag, attrs] 元组，根 <svg> 由 icon() 统一生成，保证 viewBox / 描边全局一致。

const ICON_SHAPES = Object.freeze({
  // Activity
  activity: [['path', { d: 'M22 12h-2.48a2 2 0 0 0-1.93 1.46l-2.35 8.36a.25.25 0 0 1-.48 0L9.24 2.18a.25.25 0 0 0-.48 0l-2.35 8.36A2 2 0 0 1 4.49 12H2' }]],
  // ShieldCheck
  'shield-check': [
    ['path', { d: 'M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z' }],
    ['path', { d: 'm9 12 2 2 4-4' }],
  ],
  // CircleGauge
  gauge: [
    ['path', { d: 'M15.6 2.7a10 10 0 1 0 5.7 5.7' }],
    ['circle', { cx: 12, cy: 12, r: 2 }],
    ['path', { d: 'M13.4 10.6 19 5' }],
  ],
  // Eye
  eye: [
    ['path', { d: 'M2.062 12.348a1 1 0 0 1 0-.696 10.75 10.75 0 0 1 19.876 0 1 1 0 0 1 0 .696 10.75 10.75 0 0 1-19.876 0' }],
    ['circle', { cx: 12, cy: 12, r: 3 }],
  ],
  // Hourglass
  hourglass: [
    ['path', { d: 'M5 22h14' }],
    ['path', { d: 'M5 2h14' }],
    ['path', { d: 'M17 22v-4.172a2 2 0 0 0-.586-1.414L12 12l-4.414 4.414A2 2 0 0 0 7 17.828V22' }],
    ['path', { d: 'M7 2v4.172a2 2 0 0 0 .586 1.414L12 12l4.414-4.414A2 2 0 0 0 17 6.172V2' }],
  ],
  // TrendingUp
  'trending-up': [
    ['polyline', { points: '22 7 13.5 15.5 8.5 10.5 2 17' }],
    ['polyline', { points: '16 7 22 7 22 13' }],
  ],
  // TriangleAlert
  'triangle-alert': [
    ['path', { d: 'm21.73 18-8-14a2 2 0 0 0-3.48 0l-8 14A2 2 0 0 0 4 21h16a2 2 0 0 0 1.73-3' }],
    ['path', { d: 'M12 9v4' }],
    ['path', { d: 'M12 17h.01' }],
  ],
  // ArrowRight
  'arrow-right': [['path', { d: 'M5 12h14' }], ['path', { d: 'm12 5 7 7-7 7' }]],
  // CircleCheck
  'check-circle': [['path', { d: 'M21.801 10A10 10 0 1 1 17 3.335' }], ['path', { d: 'm9 11 3 3L22 4' }]],
  // Clock
  clock: [['circle', { cx: 12, cy: 12, r: 10 }], ['polyline', { points: '12 6 12 12 16 14' }]],
  // RefreshCw
  'refresh-cw': [
    ['path', { d: 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8' }],
    ['path', { d: 'M21 3v5h-5' }],
    ['path', { d: 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16' }],
    ['path', { d: 'M8 16H3v5' }],
  ],
  // Server
  server: [
    ['rect', { width: 20, height: 8, x: 2, y: 2, rx: 2, ry: 2 }],
    ['rect', { width: 20, height: 8, x: 2, y: 14, rx: 2, ry: 2 }],
    ['line', { x1: 6, x2: 6.01, y1: 6, y2: 6 }],
    ['line', { x1: 6, x2: 6.01, y1: 18, y2: 18 }],
  ],
  // Info
  info: [['circle', { cx: 12, cy: 12, r: 10 }], ['path', { d: 'M12 16v-4' }], ['path', { d: 'M12 8h.01' }]],
  // Wrench
  wrench: [['path', { d: 'M14.7 6.3a1 1 0 0 0 0 1.4l1.6 1.6a1 1 0 0 0 1.4 0l3.77-3.77a6 6 0 0 1-7.94 7.94l-6.91 6.91a2.12 2.12 0 0 1-3-3l6.91-6.91a6 6 0 0 1 7.94-7.94l-3.76 3.76z' }]],
  // ChevronDown
  'chevron-down': [['path', { d: 'm6 9 6 6 6-6' }]],
  // ChevronUp
  'chevron-up': [['path', { d: 'm18 15-6-6-6 6' }]],
  // Filter
  filter: [['polygon', { points: '22 3 2 3 10 12.46 10 19 14 21 14 12.46 22 3' }]],
});

/** 同一缺失图标只警告一次：列表渲染时否则会刷满控制台 */
const warnedIcons = new Set();

/**
 * 生成 SVG 图标节点。未收录的名字不抛错（少一个图标不该让整页挂掉），返回空占位。
 * @param {string} name
 * @param {{size?:number, strokeWidth?:number, className?:string}} [options]
 * @returns {SVGElement}
 */
export function icon(name, { size = 16, strokeWidth = 2, className = '' } = {}) {
  const root = svg('svg', {
    viewBox: '0 0 24 24',
    width: size,
    height: size,
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': strokeWidth,
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
    class: className ? `mc-icon ${className}` : 'mc-icon',
  });
  const shapes = ICON_SHAPES[name];
  if (!shapes) {
    if (!warnedIcons.has(name)) {
      warnedIcons.add(name);
      console.warn(`[admin/widgets] 未收录的图标 "${name}"，已渲染为空占位`);
    }
    return root;
  }
  for (const [tag, attrs] of shapes) root.appendChild(svg(tag, attrs));
  return root;
}

/** 该图标是否已收录（调用方需要在渲染前兜底判断时用） */
export function hasIcon(name) {
  return Object.prototype.hasOwnProperty.call(ICON_SHAPES, name);
}

/* ────────────────────────────── 状态零件 ────────────────────────────── */

/**
 * 状态点。颜色由 overlays.css 的 .status-dot[data-status] 驱动。
 * @param {string} status
 * @param {{lg?:boolean, pulsing?:boolean}} [options]
 */
export function statusDot(status, { lg = false, pulsing = false } = {}) {
  const key = normalizeStatus(status);
  return h('span', {
    class: `status-dot${lg ? ' status-dot--lg' : ''}${pulsing ? ' is-pulsing' : ''}`,
    'data-status': key,
    'aria-hidden': 'true',
  });
}

/**
 * 状态徽章：圆点 + 中文。读屏读到的是文本，圆点 aria-hidden。
 * @param {string} status
 * @param {{sm?:boolean, className?:string, pulsing?:boolean}} [options]
 */
export function statusPill(status, { sm = false, className = '', pulsing = null } = {}) {
  const key = normalizeStatus(status);
  const animate = pulsing === null ? (key !== 'operational' && key !== 'unknown') : pulsing;
  return h('span', {
    class: `status-pill${sm ? ' status-pill--sm' : ''}${className ? ` ${className}` : ''}`,
    'data-status': key,
  }, [
    statusDot(key, { pulsing: animate }),
    h('span', { class: 'status-pill-text', text: statusLabel(key) }),
  ]);
}

/* ────────────────────────────── 骨架 / 空态 ────────────────────────────── */

/**
 * 骨架块。宽度可用百分比字符串，这样骨架与真实内容的高度差不会把页面推来推去。
 * @param {{width?:number|string, height?:number|string, radius?:string}} [options]
 */
export function skeletonBlock({ width = '100%', height = 16, radius = '' } = {}) {
  const style = {
    width: typeof width === 'number' ? `${width}px` : String(width),
    height: typeof height === 'number' ? `${height}px` : String(height),
  };
  if (radius) style.borderRadius = radius;
  return h('div', { class: 'skeleton', 'aria-hidden': 'true', style });
}

/** 统计卡骨架：结构与真实 .stat-tile 对齐（三行：标签/大数字/脚注） */
export function skeletonTile() {
  return h('div', { class: 'stat-tile', 'aria-hidden': 'true' }, [
    skeletonBlock({ width: '42%', height: 12 }),
    h('div', { style: { marginTop: 'var(--sp-3)' } }, [skeletonBlock({ width: '58%', height: 30 })]),
    h('div', { style: { marginTop: 'var(--sp-3)' } }, [skeletonBlock({ width: '72%', height: 10 })]),
  ]);
}

/**
 * 空状态（components.css 的 .empty-state 契约）。
 * 参数名 iconName 而不是 icon：避免遮蔽本文件的 icon() 工厂。
 * @param {{iconName?:string, title?:string, desc?:string, actions?:HTMLElement[], small?:boolean}} [options]
 */
export function emptyState({ iconName = 'info', title = '暂无数据', desc = '', actions = [], small = false } = {}) {
  return h('div', { class: `empty-state${small ? ' empty-state-sm' : ''}` }, [
    h('span', { class: 'empty-state-icon', 'aria-hidden': 'true' }, [icon(iconName, { size: small ? 20 : 28 })]),
    h('p', { class: 'empty-state-title', text: title }),
    desc ? h('p', { class: 'empty-state-desc', text: desc }) : null,
    actions.length ? h('div', { class: 'empty-state-actions' }, actions) : null,
  ]);
}

/* ────────────────────────────── 事件时间线 ────────────────────────────── */

/**
 * 一条时间线节点（overlays.css §5 标记契约）。
 * 时间既放在 head 右侧（与标题同行），也放进 meta —— 窄屏时 head 会折成两行，
 * 那时 meta 里的那份保证时间信息不会跑丢。
 * @param {{title:string, time?:string, body?:string, status?:string, tags?:string[], live?:boolean}} entry
 */
function timelineItem(entry) {
  const tone = normalizeStatus(entry.status);
  const tags = (entry.tags || []).filter(Boolean);
  return h('li', {
    class: `timeline-item${entry.live ? ' is-live' : ''}`,
    'data-status': tone,
  }, [
    h('div', { class: 'timeline-head' }, [
      h('p', { class: 'timeline-title', text: entry.title }),
      entry.time ? h('span', { class: 'timeline-time', text: entry.time }) : null,
    ]),
    entry.body ? h('p', { class: 'timeline-body', text: entry.body }) : null,
    (entry.time || tags.length)
      ? h('div', { class: 'timeline-meta' }, [
        entry.time ? h('span', { class: 'timeline-tag', text: entry.time }) : null,
        ...tags.map((tag) => h('span', { class: 'timeline-tag', text: tag })),
      ])
      : null,
  ]);
}

/**
 * 渲染时间线。容器会被清空；没有条目时渲染空态而不是留一片空白。
 * @param {HTMLElement} host
 * @param {Array<Object>} entries
 * @param {{emptyTitle?:string, emptyDesc?:string, emptyIcon?:string, emptyActions?:HTMLElement[]}} [options]
 */
export function renderTimeline(host, entries, {
  emptyTitle = '暂无事件记录',
  emptyDesc = '',
  emptyIcon = 'check-circle',
  emptyActions = [],
} = {}) {
  if (!host) return host;
  clear(host);
  const list = (Array.isArray(entries) ? entries : []).filter(Boolean);
  if (!list.length) {
    host.appendChild(emptyState({
      iconName: emptyIcon,
      title: emptyTitle,
      desc: emptyDesc,
      actions: emptyActions,
      small: true,
    }));
    return host;
  }
  host.appendChild(h('ol', { class: 'timeline timeline--compact' }, list.map(timelineItem)));
  return host;
}

export default {
  STATUS_KEYS,
  STATUS_LABELS,
  STATUS_SEVERITY,
  IMPACT_LABELS,
  INCIDENT_LABELS,
  statusLabel,
  isKnownStatus,
  normalizeStatus,
  worstStatus,
  impactLabel,
  incidentLabel,
  isIncidentActive,
  incidentTone,
  fmtNumber,
  fmtUptime,
  fmtLatency,
  uptimeTone,
  uptimeBadgeClass,
  icon,
  hasIcon,
  statusDot,
  statusPill,
  skeletonBlock,
  skeletonTile,
  emptyState,
  renderTimeline,
};
