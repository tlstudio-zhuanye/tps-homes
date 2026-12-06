// @module status/component-card
// @depends core/dom,core/format,core/log,status/uptime-bars
/**
 * 单个组件行（状态页与 services 页共用）。
 *
 * 三条不可动摇的设计约束：
 * 1) 行本体是 <button>，天然键盘可达；展开面板放在按钮「外面」，
 *    否则读屏会把详情正文算进按钮名，且面板里的链接/按钮无法获得焦点。
 * 2) 数据刷新走字段级 diff（updateComponentRow），绝不整块重建：
 *    重建会丢掉展开状态、焦点位置、图表尺寸和滚动位置。
 * 3) 90 天柱条优先调用 status/uptime-bars.js；该模块尚未落地时退回本文件内置渲染，
 *    保证状态页在模块缺失时仍然可用（降级而不是白屏）。
 */

import { h, svg, clear, setText } from '../core/dom.js';
import {
  statusText,
  dateTime as fmtDateTime,
  relative as relativeTime,
  latency as fmtLatency,
  latencyLevel,
  uptime as fmtUptime,
  timeHm,
  monthDay,
} from '../core/format.js';
import { log } from '../core/log.js';

const cardLog = log.child('status/card');

/* ------------------------------------------------------------------ *
 * 常量
 * ------------------------------------------------------------------ */

const STATUS_VALUES = Object.freeze([
  'operational',
  'degraded_performance',
  'partial_outage',
  'major_outage',
  'under_maintenance',
]);
const STATUS_SET = new Set(STATUS_VALUES);

/** 接口约定 history 固定 90 条；多给的旧数据没有展示价值 */
const HISTORY_DAYS = 90;
/** 一个展开面板最多列 5 条事件，再多就该去事件页看 */
const MAX_EVENTS = 5;
/** 本页采样环：30s 轮询下约等于最近 30 分钟 */
const MAX_LATENCY_POINTS = 60;
/** 后端若直接给了延迟序列，最多取 120 点（足够画满 160px 高的图） */
const MAX_PROVIDED_POINTS = 120;
const SAMPLE_MIN_GAP_MS = 12000;
const MAX_TRACKED_COMPONENTS = 300;

/** 与 assets/css/status.css 的 .rt-chart canvas 高度保持一致，避免画完再被 CSS 拉伸 */
const CHART_HEIGHT = 160;

/** 事件状态中文名。format.js 的 STATUS_TEXT 只覆盖「组件状态」，两者枚举不同，不能混用 */
const INCIDENT_TEXT = Object.freeze({
  investigating: '调查中',
  identified: '已定位',
  monitoring: '监控中',
  resolved: '已解决',
  scheduled: '已计划',
  in_progress: '处理中',
  verifying: '验证中',
  completed: '已完成',
});

/** 可用率四段（顺序即展示顺序） */
const METRIC_PERIODS = Object.freeze([
  ['today', '今日'],
  ['week', '近 7 天'],
  ['month', '近 30 天'],
  ['ninety', '近 90 天'],
]);

/**
 * 只抽取本文件真正用到的 Lucide 形状（v0.469.0，ISC），
 * 不引 CDN、不整包引入 vendor/lucide.js（那个文件 600KB，只是图标定义）。
 */
const ICON_SHAPES = Object.freeze({
  'chevron-down': '<path d="m6 9 6 6 6-6"/>',
  'chevron-up': '<path d="m18 15-6-6-6 6"/>',
});

/* ------------------------------------------------------------------ *
 * 图标：自解析形状标记
 * 不用 innerHTML —— SVG 元素的 innerHTML 在各浏览器行为有过差异，
 * 用 createElementNS 逐个建节点最稳，也顺手避开 CSP 的 inline 限制。
 * ------------------------------------------------------------------ */

// 属性名要允许数字后缀（x1 / x2 / cx / r 之类），否则 <line>、<rect> 会被整条丢掉
const SHAPE_RE = /<([a-z]+)((?:\s+[a-zA-Z][a-zA-Z0-9-]*="[^"]*")*)\s*\/>/g;
const ATTR_RE = /([a-zA-Z][a-zA-Z0-9-]*)="([^"]*)"/g;

/** 注意：SVGElement.className 是只读的 SVGAnimatedString，
 *  所以 class 一律走 setAttribute，不能交给 applyAttrs 的 'class' 分支。 */
function svgShape(tag, attrs = {}, className = '') {
  const el = svg(tag, attrs);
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
    parent.appendChild(svg(match[1], attrs));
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

/* ------------------------------------------------------------------ *
 * 数据规整：接口可能少字段，渲染层不允许因此抛错
 * ------------------------------------------------------------------ */

function toNumber(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

function clampUptime(n) {
  return Math.min(100, Math.max(0, n));
}

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function normalizeHistory(raw) {
  if (!Array.isArray(raw) || raw.length === 0) return [];
  const out = [];
  for (const item of raw) {
    if (!item || typeof item !== 'object') continue;
    const day = typeof item.day === 'string' ? item.day.slice(0, 10) : '';
    if (!day) continue;
    const up = toNumber(item.uptime);
    const incidents = Array.isArray(item.incidents)
      ? item.incidents
      : (Array.isArray(item.incidentIds) ? item.incidentIds : []);
    out.push({
      day,
      uptime: up === null ? null : clampUptime(up),
      status: typeof item.status === 'string' ? item.status : '',
      incidents,
    });
  }
  out.sort((a, b) => (a.day < b.day ? -1 : a.day > b.day ? 1 : 0));
  return out.length > HISTORY_DAYS ? out.slice(out.length - HISTORY_DAYS) : out;
}

/** 无采样日（uptime=null）不参与平均，否则会把「没数据」算成 0% */
function meanUptime(history, size = 0) {
  const slice = size > 0 && size < history.length ? history.slice(history.length - size) : history;
  let sum = 0;
  let count = 0;
  for (const day of slice) {
    if (day.uptime === null) continue;
    sum += day.uptime;
    count += 1;
  }
  return count === 0 ? null : round3(sum / count);
}

function normalizeUptime(raw, history, fallbackNinety) {
  const block = raw && typeof raw === 'object' ? raw : {};
  const last = history.length ? history[history.length - 1].uptime : null;
  const pick = (value, fallback) => {
    const n = toNumber(value);
    const v = n === null ? fallback : n;
    return v === null || v === undefined ? null : clampUptime(v);
  };
  return {
    today: pick(block.today, last),
    week: pick(block.week, meanUptime(history, 7)),
    month: pick(block.month, meanUptime(history, 30)),
    ninety: pick(block.ninety, fallbackNinety !== null ? fallbackNinety : meanUptime(history, 0)),
  };
}

function normalizeIncidents(list) {
  if (!Array.isArray(list)) return [];
  const out = [];
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    out.push({
      id: String(item.id ?? ''),
      title: String(item.title ?? '').trim() || '未命名事件',
      status: typeof item.status === 'string' ? item.status : '',
      impact: typeof item.impact === 'string' ? item.impact : '',
      startedAt: toNumber(item.startedAt) ?? 0,
      resolvedAt: toNumber(item.resolvedAt),
    });
  }
  out.sort((a, b) => b.startedAt - a.startedAt);
  return out.slice(0, MAX_EVENTS);
}

function normalizeComponent(raw, incidents) {
  const c = raw && typeof raw === 'object' ? raw : {};
  const metrics = c.metrics && typeof c.metrics === 'object' ? c.metrics : {};
  const history = normalizeHistory(c.history);
  const latencyMs = toNumber(c.latencyMs) ?? toNumber(metrics.latencyMs);
  const uptime90d = toNumber(c.uptime90d)
    ?? toNumber(c.uptime && c.uptime.ninety)
    ?? meanUptime(history, 0);
  return {
    id: String(c.id ?? '').trim(),
    name: String(c.name ?? '').trim() || String(c.id ?? '未命名组件'),
    description: String(c.description ?? '').trim(),
    status: STATUS_SET.has(c.status) ? c.status : 'unknown',
    latencyMs,
    uptime90d: uptime90d === null ? null : clampUptime(uptime90d),
    updatedAt: toNumber(c.updatedAt),
    history,
    uptime: normalizeUptime(c.uptime, history, uptime90d),
    incidents: normalizeIncidents(Array.isArray(c.incidents) ? c.incidents : incidents),
    raw: c,
  };
}

function historySignature(history) {
  if (!history.length) return '0';
  let sum = 0;
  for (const day of history) sum += day.uptime === null ? -1 : day.uptime;
  return `${history.length}|${history[0].day}|${history[history.length - 1].day}|${sum.toFixed(3)}`;
}

function incidentSignature(list) {
  if (!list.length) return '0';
  return list.map((i) => `${i.id}:${i.status}:${i.startedAt}`).join('|');
}

/* ------------------------------------------------------------------ *
 * 元素 id：既要能当锚点（#mc-main）用，又不能在同一页出现重复 id
 * ------------------------------------------------------------------ */

function sanitizeId(value) {
  return String(value || '').trim().replace(/[^A-Za-z0-9_-]+/g, '-').replace(/^-+|-+$/g, '');
}

/**
 * 行 id 优先用组件 slug，锚点（#mc-main）和 aria-controls 才能稳定指向同一行。
 * 只有「文档里已经存在同 id 元素」时才加后缀 —— 同一组件被两个模块同时渲染时才会发生。
 *
 * 注意：不能用「本批次已分配」的集合去判重。两个渲染批次落在同一个任务里时，
 * 那个集合还没清空，第二次渲染会拿到 -2 后缀，锚点和 aria 引用就全废了。
 * 调用方只要遵守「先移除旧行、再创建新行」，这里的 document 查询就是准确的。
 */
function allocateId(componentId) {
  const base = sanitizeId(componentId) || 'component';
  if (typeof document === 'undefined') return base;
  if (document.getElementById(base) === null) return base;
  for (let n = 2; n <= 999; n += 1) {
    const candidate = `${base}-${n}`;
    if (document.getElementById(candidate) === null) return candidate;
  }
  return `${base}-${Date.now().toString(36)}`;
}

/* ------------------------------------------------------------------ *
 * 90 天柱条：优先用 uptime-bars.js，缺失时用内置实现
 * ------------------------------------------------------------------ */

const BARS_EXPORTS = ['renderUptimeBars', 'renderBars', 'uptimeBars', 'createUptimeBars', 'render', 'default'];

/** @type {null | ((history:Array, opts:Object) => Element)} */
let barsRenderer = null;
let barsLoad = null;

function pickBarsRenderer(mod) {
  if (!mod) return null;
  for (const key of BARS_EXPORTS) {
    const value = key === 'default' ? mod.default : mod[key];
    if (typeof value === 'function') return value;
    if (key === 'default' && value && typeof value.renderUptimeBars === 'function') {
      return value.renderUptimeBars.bind(value);
    }
  }
  return null;
}

/**
 * 动态 import 而不是静态 import：uptime-bars.js 由状态页的其他模块维护，
 * 静态 import 一旦文件名/导出名对不上，整个模块图会链接失败，页面直接白屏。
 * 动态加载失败只会降级成内置柱条，错误也只进日志。
 */
function ensureBarsRenderer() {
  if (barsLoad) return barsLoad;
  barsLoad = import('./uptime-bars.js')
    .then((mod) => {
      const fn = pickBarsRenderer(mod);
      if (!fn) {
        cardLog.warn('status/uptime-bars.js 没有导出可用的渲染函数，改用内置柱条');
        return null;
      }
      barsRenderer = fn;
      return fn;
    })
    .catch((err) => {
      cardLog.warn('status/uptime-bars.js 暂不可用，改用内置柱条', err && err.message ? err.message : err);
      return null;
    });
  return barsLoad;
}

// 模块加载即预取：等第一屏数据回来时，柱条渲染器通常已经就绪
ensureBarsRenderer();

/** 只认「看起来确实是柱条」的返回值，防止导出名猜错时把一段错误结构塞进页面 */
function isBarsNode(el) {
  if (!el || typeof el !== 'object' || el.nodeType !== 1) return false;
  if (typeof el.classList === 'object' && el.classList.contains('uptime-bars')) return true;
  return typeof el.querySelector === 'function' && el.querySelector('.uptime-bars') !== null;
}

/** 口径见 docs/STATUS-MODEL.md §5 */
function levelForUptime(value) {
  if (value === null || value === undefined) return 'empty';
  if (value >= 99.5) return 'ok';
  if (value >= 98) return 'warn';
  if (value >= 90) return 'degraded';
  return 'down';
}

function uptimeText(value) {
  return value === null || value === undefined ? '无采样' : `${value.toFixed(3)}%`;
}

function dayLabel(day) {
  return typeof day === 'string' && day.length >= 10 ? day.slice(5) : '--';
}

function summarizeHistory(history) {
  const valid = history.filter((day) => day.uptime !== null);
  const empty = history.length - valid.length;
  const parts = [`近 ${history.length} 天`];
  if (valid.length) {
    const sum = valid.reduce((acc, day) => acc + day.uptime, 0);
    parts.push(`平均可用率 ${(sum / valid.length).toFixed(3)}%`);
  }
  const bad = valid.filter((day) => day.uptime < 100);
  if (bad.length) {
    const tail = bad.slice(-3).map((day) => dayLabel(day.day)).join('、');
    parts.push(`${bad.length} 天低于 100%（${tail}）`);
  } else if (valid.length) {
    parts.push('没有低于 100% 的日子');
  }
  if (empty > 0) parts.push(`${empty} 天无采样`);
  return parts.join('，');
}

function fallbackBars(history) {
  const list = h('ul', { class: 'uptime-bars', 'aria-hidden': 'true' });
  const last = history.length - 1;
  history.forEach((day, index) => {
    const level = levelForUptime(day.uptime);
    let tip = `${day.day}\n可用率 ${uptimeText(day.uptime)}`;
    if (STATUS_SET.has(day.status)) tip += `\n状态 ${statusText(day.status)}`;
    const bar = h('li', {
      class: 'uptime-bars__bar',
      dataset: { level, tip },
    });
    // .group-card 有 overflow:hidden，首末柱条的 CSS tooltip 会被卡片边缘裁掉
    if (index < 6) bar.dataset.tipAlign = 'start';
    else if (index > last - 6) bar.dataset.tipAlign = 'end';
    list.appendChild(bar);
  });

  const axis = h('div', { class: 'uptime-bars__axis', 'aria-hidden': 'true' }, [
    h('span', { text: dayLabel(history[0].day) }),
    h('span', { text: '今天' }),
  ]);

  // 柱条本身没有文字，键盘也不该在 90 个格子上逐个 Tab，所以整体交给一段读屏摘要
  const sr = h('p', { class: 'sr-only', text: summarizeHistory(history) });

  return h('div', { class: 'uptime-bars-wrap' }, [list, axis, sr]);
}

function buildBars(history, model) {
  if (barsRenderer) {
    try {
      const el = barsRenderer(history, { compact: false, axis: false, name: model.name });
      if (isBarsNode(el)) return el;
      cardLog.warn('status/uptime-bars.js 返回值不是柱条结构，改用内置柱条');
    } catch (err) {
      cardLog.warn('status/uptime-bars.js 渲染抛错，改用内置柱条', err && err.message ? err.message : err);
    }
  }
  return fallbackBars(history);
}

/* ------------------------------------------------------------------ *
 * 延迟采样：后端没有 90 天延迟序列，只能靠本页轮询累积
 * ------------------------------------------------------------------ */

/** @type {Map<string, Array<{t:number, ms:number}>>} */
const SESSION_SAMPLES = new Map();

function readSessionSamples(id) {
  const arr = SESSION_SAMPLES.get(id);
  return arr ? arr.slice() : [];
}

function recordSample(model) {
  if (!model.id || model.latencyMs === null) return;
  let arr = SESSION_SAMPLES.get(model.id);
  if (!arr) {
    if (SESSION_SAMPLES.size >= MAX_TRACKED_COMPONENTS) SESSION_SAMPLES.clear();
    arr = [];
    SESSION_SAMPLES.set(model.id, arr);
  }
  const last = arr[arr.length - 1];
  const now = Date.now();
  // 30s 轮询下 12s 内重复的同一个值没有信息量，只会把曲线压平
  if (last && now - last.t < SAMPLE_MIN_GAP_MS && last.ms === model.latencyMs) return;
  arr.push({ t: now, ms: model.latencyMs });
  if (arr.length > MAX_LATENCY_POINTS) arr.splice(0, arr.length - MAX_LATENCY_POINTS);
}

/** 外部（例如 WebSocket 推送）也可以往曲线上补点 */
export function recordLatencySample(componentId, ms) {
  const id = String(componentId || '').trim();
  const value = toNumber(ms);
  if (!id || value === null) return false;
  recordSample({ id, latencyMs: value });
  return true;
}

export function clearLatencySamples(componentId) {
  if (componentId === undefined) { SESSION_SAMPLES.clear(); return; }
  SESSION_SAMPLES.delete(String(componentId));
}

/** 后端若在组件上带了延迟序列（约定之外的扩展字段），优先用真实历史 */
function readProvidedSeries(raw) {
  if (!raw || typeof raw !== 'object') return [];
  const candidates = [raw.latencyHistory, raw.latencySeries, raw.history];
  for (const list of candidates) {
    if (!Array.isArray(list) || list.length < 2) continue;
    const points = [];
    for (const item of list) {
      if (item === null || item === undefined) continue;
      if (typeof item === 'number') {
        if (Number.isFinite(item)) points.push({ t: 0, ms: item });
        continue;
      }
      if (typeof item !== 'object') continue;
      const ms = toNumber(item.ms) ?? toNumber(item.latencyMs) ?? toNumber(item.latency) ?? toNumber(item.value);
      if (ms === null) continue;
      const t = toNumber(item.t) ?? toNumber(item.at) ?? toNumber(item.ts) ?? toNumber(item.updatedAt) ?? 0;
      points.push({ t, ms });
    }
    if (points.length >= 2) {
      points.sort((a, b) => a.t - b.t);
      return points.slice(-MAX_PROVIDED_POINTS);
    }
  }
  return [];
}

function latencySeries(model) {
  const provided = readProvidedSeries(model.raw);
  if (provided.length >= 2) return { points: provided, source: 'history' };
  return { points: readSessionSamples(model.id), source: 'session' };
}

/** graph.js 的懒加载：同样用动态 import，缺文件时只降级成数值摘要，不影响整行渲染 */
let graphLoad = null;

function loadGraph() {
  if (graphLoad) return graphLoad;
  graphLoad = import('./graph.js')
    .then((mod) => (mod && typeof mod.renderLineChart === 'function' ? mod : null))
    .catch((err) => {
      cardLog.warn('status/graph.js 暂不可用，延迟图改用数值摘要', err && err.message ? err.message : err);
      return null;
    });
  return graphLoad;
}

/**
 * 延迟折线图。
 *
 * 有 status/graph.js 就用它的 renderLineChart（纯 canvas、颜色现读令牌、带主题重绘、
 * hover/键盘逐点查看、自带 ResizeObserver）。本文件不再自绘一份，避免两套图表逻辑漂移。
 * graph.js 缺失时退化成数字摘要 + 空图提示 —— 展开面板仍然可用，只是没有曲线。
 */
function createChart(state) {
  const { plot, foot } = state.detailRefs;
  let chart = null;
  let failed = false;
  let installed = false;

  const paintFallback = () => {
    if (installed) return;
    installed = true;
    clear(plot);
    clear(foot);
    const series = latencySeries(state.model);
    const values = series.points.map((p) => p.ms);
    plot.appendChild(h('div', {
      class: 'rt-chart__empty',
      text: values.length >= 2 ? '图表模块不可用，仅显示数值摘要' : '样本不足，等待更多采样…',
    }));
    if (values.length >= 2) {
      const avg = values.reduce((acc, v) => acc + v, 0) / values.length;
      foot.appendChild(h('span', { text: `最低 ${Math.round(Math.min(...values))} ms` }));
      foot.appendChild(h('span', { text: `平均 ${Math.round(avg)} ms` }));
      foot.appendChild(h('span', { text: `最高 ${Math.round(Math.max(...values))} ms` }));
    }
  };

  const draw = async () => {
    const series = latencySeries(state.model);
    if (series.points.length < 2) {
      if (chart) { chart.destroy(); chart = null; }
      installed = false;
      clear(plot);
      clear(foot);
      plot.removeAttribute('role');
      plot.removeAttribute('aria-label');
      plot.appendChild(h('div', { class: 'rt-chart__empty', text: '样本不足，等待更多采样…' }));
      return;
    }
    if (failed) { paintFallback(); return; }

    if (!chart) {
      const mod = await loadGraph();
      if (!mod) { failed = true; paintFallback(); return; }
      if (installed) { installed = false; clear(plot); }
      try {
        const canvas = h('canvas', {
          class: 'rt-chart__canvas',
          width: 640,
          height: CHART_HEIGHT,
          'aria-label': `${state.model.name} 响应时间趋势图`,
        });
        plot.removeAttribute('role');
        clear(plot);
        plot.appendChild(canvas);
        chart = mod.renderLineChart(canvas, series.points.map((p) => ({ v: p.ms, t: p.t || null })), {
          height: CHART_HEIGHT,
          color: '--st',
          fillGradient: true,
          yFormatter: (v) => `${Math.round(v)}`,
          xFormatter: (point) => (point && point.t ? timeHm(point.t) : ''),
        });
      } catch (err) {
        cardLog.warn('renderLineChart 初始化失败，改用数值摘要', err && err.message ? err.message : err);
        failed = true;
        paintFallback();
        return;
      }
    } else {
      chart.update(series.points.map((p) => ({ v: p.ms, t: p.t || null })));
    }

    clear(foot);
    const values = series.points.map((p) => p.ms);
    const avg = values.reduce((acc, v) => acc + v, 0) / values.length;
    foot.appendChild(h('span', { text: `最低 ${Math.round(Math.min(...values))} ms` }));
    foot.appendChild(h('span', { text: `平均 ${Math.round(avg)} ms` }));
    foot.appendChild(h('span', { text: `最高 ${Math.round(Math.max(...values))} ms` }));
    foot.appendChild(h('span', {
      text: `${values.length} 次采样 · ${series.source === 'history' ? '服务端历史' : '本页采样'}`,
    }));
  };

  return {
    draw,
    destroy() {
      if (chart) { chart.destroy(); chart = null; }
      installed = false;
    },
  };
}

function scheduleDraw(state) {
  if (!state.chart) return;
  const raf = typeof requestAnimationFrame === 'function'
    ? requestAnimationFrame
    : (fn) => setTimeout(fn, 16);
  raf(() => { if (state.chart) state.chart.draw(); });
}

/* ------------------------------------------------------------------ *
 * 行状态
 * ------------------------------------------------------------------ */

/** @type {WeakMap<Element, Object>} */
const ROW_STATE = new WeakMap();

function clampHeading(level) {
  const n = Number(level);
  // 详情标题是「组标题」的子级，最高只能到 5，给 h6 留一级
  return Number.isInteger(n) && n >= 2 && n <= 5 ? n : 4;
}

function normalizeOptions(options) {
  const o = options && typeof options === 'object' ? options : {};
  return {
    expandable: o.expandable !== false,
    showBars: o.showBars !== false,
    wide: o.wide !== false,
    expanded: o.expanded === true,
    headingLevel: clampHeading(o.headingLevel),
    incidents: Array.isArray(o.incidents) ? o.incidents : [],
  };
}

function hintText(model) {
  if (!model.updatedAt) return '最后检查时间未知';
  return `最后检查 ${fmtDateTime(model.updatedAt)}（${relativeTime(model.updatedAt)}）`;
}

/**
 * 行本体是 <button>，而按钮的名字默认「来自内容」—— 里面 90 根柱条各自带 aria-label，
 * 拼起来会让读屏念上半分钟。所以显式给一个紧凑名字，
 * 并把所有可见文字（名称/描述/状态/延迟/可用率）都包含进去，满足 WCAG 2.5.3 Label in Name。
 */
function rowLabel(model) {
  const parts = [model.name];
  if (model.description) parts.push(model.description);
  parts.push(statusText(model.status));
  if (model.latencyMs !== null) parts.push(`延迟 ${fmtLatency(model.latencyMs)}`);
  if (model.uptime90d !== null) parts.push(`近 90 天可用率 ${fmtUptime(model.uptime90d)}`);
  return parts.join('，');
}

/**
 * 柱条模块给每根柱子都加了 tabindex（表格里需要 roving tabindex 逐日浏览）。
 * 但行内是 <button>，按钮里不允许出现可聚焦后代，否则 Tab 会钻进按钮内部。
 * 行内只保留鼠标悬停提示，键盘逐日查看交给展开面板。
 */
function stripBarFocus(host) {
  if (!host || typeof host.querySelectorAll !== 'function') return;
  for (const el of host.querySelectorAll('[tabindex]')) el.removeAttribute('tabindex');
}

/** 可用率 → 指标卡的状态色（CSS 只认这五个 data-status 值） */
function statusForUptime(value) {
  const level = levelForUptime(value);
  if (level === 'warn') return 'degraded_performance';
  if (level === 'degraded') return 'partial_outage';
  if (level === 'down') return 'major_outage';
  return null;
}

function matchesHash(rowId, componentId) {
  if (typeof location === 'undefined' || !location.hash) return false;
  const hash = location.hash.slice(1);
  return hash === rowId || (componentId !== '' && hash === componentId);
}

/* ------------------------------------------------------------------ *
 * 展开 / 收起
 * ------------------------------------------------------------------ */

function setExpanded(state, next, { focus = false } = {}) {
  if (!state.options.expandable) return;
  const expanded = !!next;
  state.expanded = expanded;
  state.refs.row.setAttribute('aria-expanded', String(expanded));
  state.refs.detail.hidden = !expanded;

  // 箭头方向没有对应的 CSS 规则，直接换形状比加一条内联 transform 更可靠
  if (state.refs.chevron) {
    clear(state.refs.chevron);
    appendShapes(state.refs.chevron, ICON_SHAPES[expanded ? 'chevron-up' : 'chevron-down']);
  }

  if (expanded) {
    // 先让面板可见再建内容：图表要量真实宽度，隐藏时量到的是 0
    if (!state.detailBuilt) buildDetail(state);
    else refreshDetail(state);
    scheduleDraw(state);
  }

  if (focus) state.refs.row.focus();
}

export function isComponentExpanded(element) {
  const state = ROW_STATE.get(element);
  return state ? state.expanded : false;
}

export function setComponentExpanded(element, expanded) {
  const state = ROW_STATE.get(element);
  if (!state) return false;
  setExpanded(state, expanded);
  return true;
}

/* ------------------------------------------------------------------ *
 * 详情面板
 * ------------------------------------------------------------------ */

function buildDetail(state) {
  const { model, options, refs } = state;
  const detail = refs.detail;
  const level = options.headingLevel;
  clear(detail);

  const hint = h('span', { class: 'component-detail__hint', text: hintText(model) });
  detail.appendChild(h('div', { class: 'component-detail__head' }, [
    h(`h${level}`, { class: 'component-detail__title', text: `${model.name} · 运行明细` }),
    hint,
  ]));

  // 1) 可用率四段
  const metrics = h('ul', { class: 'metrics-grid' });
  const metricRefs = Object.create(null);
  for (const [key, label] of METRIC_PERIODS) {
    const value = h('span', { class: 'metrics-grid__value', text: fmtUptime(model.uptime[key]) });
    const item = h('li', { class: 'metrics-grid__item' }, [
      value,
      h('span', { class: 'metrics-grid__label', text: label }),
    ]);
    const status = statusForUptime(model.uptime[key]);
    if (status) item.dataset.status = status;
    metricRefs[key] = { item, value };
    metrics.appendChild(item);
  }
  detail.appendChild(h('div', { class: 'component-detail__block' }, [
    h(`h${clampHeading(level + 1)}`, { class: 'component-detail__title', text: '可用率' }),
    metrics,
  ]));

  // 2) 延迟折线
  const plot = h('div', { class: 'rt-chart__plot' });
  const foot = h('div', { class: 'rt-chart__foot' });
  detail.appendChild(h('div', { class: 'component-detail__block' }, [
    h(`h${clampHeading(level + 1)}`, { class: 'component-detail__title', text: '响应时间' }),
    h('div', { class: 'rt-chart' }, [plot, foot]),
  ]));

  // 3) 最近事件
  const events = h('ul', { class: 'component-detail__events' });
  const eventsEmpty = h('p', {
    class: 'component-detail__hint',
    text: '最近 90 天没有影响该组件的事件。',
    hidden: true,
  });
  detail.appendChild(h('div', { class: 'component-detail__block' }, [
    h(`h${clampHeading(level + 1)}`, { class: 'component-detail__title', text: '最近事件' }),
    events,
    eventsEmpty,
  ]));

  state.detailRefs = { hint, metrics: metricRefs, events, eventsEmpty, plot, foot };
  state.detailBuilt = true;
  state.eventSig = incidentSignature(model.incidents);
  renderEvents(state);
  state.chart = createChart(state);
  state.chart.draw();
}

function renderEvents(state) {
  const refs = state.detailRefs;
  if (!refs) return;
  const list = state.model.incidents;
  clear(refs.events);
  refs.events.hidden = list.length === 0;
  refs.eventsEmpty.hidden = list.length > 0;
  if (!list.length) return;

  for (const incident of list) {
    const time = h('time', {
      class: 'component-detail__event-time',
      text: incident.startedAt ? `${monthDay(incident.startedAt)} ${timeHm(incident.startedAt)}` : '--',
    });
    if (incident.startedAt) {
      try { time.setAttribute('datetime', new Date(incident.startedAt).toISOString()); } catch { /* 时间戳越界时省略机器可读值 */ }
    }
    const badge = h('span', {
      class: 'incident-badge component-detail__event-badge',
      dataset: { status: incident.status || 'monitoring' },
      text: INCIDENT_TEXT[incident.status] || incident.status || '事件',
    });
    refs.events.appendChild(h('li', { class: 'component-detail__event' }, [
      time,
      h('span', { class: 'component-detail__event-title', text: incident.title }),
      badge,
    ]));
  }
}

function refreshDetail(state) {
  const refs = state.detailRefs;
  if (!refs) return;
  const model = state.model;

  setText(refs.hint, hintText(model));

  for (const [key] of METRIC_PERIODS) {
    const entry = refs.metrics[key];
    if (!entry) continue;
    setText(entry.value, fmtUptime(model.uptime[key]));
    const status = statusForUptime(model.uptime[key]);
    if (status) entry.item.dataset.status = status;
    else delete entry.item.dataset.status;
  }

  const sig = incidentSignature(model.incidents);
  if (sig !== state.eventSig) {
    state.eventSig = sig;
    renderEvents(state);
  }

  scheduleDraw(state);
}

/* ------------------------------------------------------------------ *
 * 公开 API
 * ------------------------------------------------------------------ */

/**
 * 渲染一行组件。返回的是「行 + 展开面板」的包裹元素（.component-card），
 * 调用方把它 append 到容器即可；后续数据刷新请交给 updateComponentRow。
 *
 * @param {object} component 组件对象（字段见 docs/STATUS-MODEL.md §2）
 * @param {{expandable?:boolean, showBars?:boolean, wide?:boolean, expanded?:boolean,
 *          headingLevel?:number, incidents?:Array}} [options]
 * @returns {HTMLElement}
 */
export function renderComponentRow(component, options = {}) {
  const opts = normalizeOptions(options);
  const model = normalizeComponent(component, opts.incidents);
  const rowId = allocateId(model.id);
  const detailId = `${rowId}-detail`;

  const dot = h('span', { class: 'status-dot', 'aria-hidden': 'true' });
  const nameEl = h('span', { class: 'component-row__name', text: model.name });
  const descEl = h('span', {
    class: 'component-row__desc',
    text: model.description,
    hidden: model.description === '',
  });
  const text = h('span', { class: 'component-row__text' }, [nameEl, descEl]);

  let chevron = null;
  const main = h('span', { class: 'component-row__main' }, [dot, text]);
  if (opts.expandable) {
    chevron = iconEl('chevron-down');
    main.appendChild(h('span', { class: 'component-row__chevron', 'aria-hidden': 'true' }, [chevron]));
  }

  const pillText = h('span', { class: 'status-pill__text', text: statusText(model.status) });
  const pill = h('span', { class: 'status-pill', dataset: { status: model.status } }, [pillText]);
  const latencyEl = h('span', {
    class: 'component-row__latency',
    dataset: { level: latencyLevel(model.latencyMs) },
    text: fmtLatency(model.latencyMs),
  });
  const uptimeEl = h('span', {
    class: 'component-row__uptime',
    title: '近 90 天可用率',
    text: fmtUptime(model.uptime90d),
  });
  const meta = h('span', { class: 'component-row__meta' }, [pill, latencyEl, uptimeEl]);

  const rowClass = `component-row${opts.showBars && opts.wide ? ' component-row--wide' : ''}`;
  const expanded = opts.expandable && (opts.expanded || matchesHash(rowId, model.id));
  const rowAttrs = {
    class: rowClass,
    id: rowId,
    dataset: { role: 'component-row', componentId: model.id },
  };
  const row = opts.expandable
    ? h('button', {
      ...rowAttrs,
      type: 'button',
      'aria-expanded': String(expanded),
      'aria-controls': detailId,
      'aria-label': rowLabel(model),
    }, [main, meta])
    : h('div', rowAttrs, [main, meta]);

  let barsHost = null;
  if (opts.showBars) {
    barsHost = h('span', { class: 'component-row__bars' });
    row.appendChild(barsHost);
  }

  const detail = opts.expandable
    ? h('div', {
      class: 'component-detail',
      id: detailId,
      role: 'region',
      'aria-labelledby': rowId,
      hidden: !expanded,
    })
    : null;

  // 状态色由 .component-card 上的 data-status 决定：行和详情面板都在它下面，
  // 一处赋值两边同时拿到 --st / --st-soft。
  const wrap = h('div', {
    class: 'component-card',
    dataset: { componentId: model.id, status: model.status },
  }, [row, detail]);

  // 状态变化对读屏要可感知，但对鼠标用户不能闪 —— 用只读屏可见的 live region
  const live = h('span', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });
  wrap.appendChild(live);

  const state = {
    model,
    options: opts,
    ids: { row: rowId, detail: detailId },
    refs: {
      row, dot, nameEl, descEl, chevron, pill, pillText, latencyEl, uptimeEl, barsHost, detail, live,
    },
    expanded,
    detailBuilt: false,
    detailRefs: null,
    chart: null,
    historySig: historySignature(model.history),
    eventSig: incidentSignature(model.incidents),
  };

  ROW_STATE.set(wrap, state);

  if (barsHost) {
    if (model.history.length) {
      barsHost.appendChild(buildBars(model.history, model));
      stripBarFocus(barsHost);
    } else {
      barsHost.appendChild(h('span', { class: 'component-detail__hint', text: '暂无 90 天历史数据' }));
    }
  }

  if (opts.expandable) {
    row.addEventListener('click', () => setExpanded(state, !state.expanded));
    wrap.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !state.expanded) return;
      event.preventDefault();
      setExpanded(state, false, { focus: true });
    });
  }

  recordSample(model);
  if (expanded) setExpanded(state, true);

  return wrap;
}

/**
 * 就地更新一行。只改真正变化的字段 —— 展开状态、焦点、图表尺寸全部保留。
 * @param {HTMLElement} element renderComponentRow 的返回值
 * @param {object} component 新数据
 * @param {{incidents?:Array}} [options]
 * @returns {boolean} 是否更新成功（传入非本模块创建的元素时返回 false）
 */
export function updateComponentRow(element, component, options = {}) {
  const state = ROW_STATE.get(element);
  if (!state) {
    cardLog.warn('updateComponentRow 收到非本模块创建的元素，已忽略');
    return false;
  }

  const nextIncidents = options && options.incidents !== undefined
    ? options.incidents
    : state.options.incidents;
  const next = normalizeComponent(component, nextIncidents);
  const prev = state.model;
  const refs = state.refs;

  const statusChanged = prev.status !== next.status;
  const latencyChanged = prev.latencyMs !== next.latencyMs;
  const historyChanged = historySignature(next.history) !== state.historySig;
  const eventsChanged = incidentSignature(next.incidents) !== state.eventSig;
  const updatedAtChanged = prev.updatedAt !== next.updatedAt;
  const metricsChanged = METRIC_PERIODS.some(([key]) => prev.uptime[key] !== next.uptime[key]);

  // 先落模型，后面的渲染函数（柱条、图表）都从 state.model 读
  state.model = next;
  state.options = { ...state.options, incidents: Array.isArray(nextIncidents) ? nextIncidents : [] };

  if (statusChanged) {
    element.dataset.status = next.status;
    refs.pill.dataset.status = next.status;
    setText(refs.pillText, statusText(next.status));
    if (refs.live) refs.live.textContent = `${next.name} 状态变为${statusText(next.status)}`;
  }
  if (statusChanged || latencyChanged || prev.name !== next.name || prev.uptime90d !== next.uptime90d) {
    // 按钮名字是显式 aria-label，改内容不会自动跟着变，必须重算
    if (refs.row.getAttribute('aria-label') !== null) refs.row.setAttribute('aria-label', rowLabel(next));
  }
  if (prev.name !== next.name) setText(refs.nameEl, next.name);
  if (prev.description !== next.description) {
    setText(refs.descEl, next.description);
    refs.descEl.hidden = next.description === '';
  }
  if (latencyChanged) {
    setText(refs.latencyEl, fmtLatency(next.latencyMs));
    refs.latencyEl.dataset.level = latencyLevel(next.latencyMs);
  }
  if (prev.uptime90d !== next.uptime90d) setText(refs.uptimeEl, fmtUptime(next.uptime90d));

  if (historyChanged && refs.barsHost) {
    state.historySig = historySignature(next.history);
    clear(refs.barsHost);
    if (next.history.length) {
      refs.barsHost.appendChild(buildBars(next.history, next));
      stripBarFocus(refs.barsHost);
    } else {
      refs.barsHost.appendChild(h('span', { class: 'component-detail__hint', text: '暂无 90 天历史数据' }));
    }
  }

  if (state.detailBuilt && (updatedAtChanged || metricsChanged || eventsChanged || latencyChanged)) {
    // refreshDetail 内部对事件列表和图表都做了签名比对，这里只做一次门控
    refreshDetail(state);
  }

  recordSample(next);
  return true;
}

/** 行被移出 DOM 前调用：断开图表观察器，避免 ResizeObserver 持有已卸载节点 */
export function destroyComponentRow(element) {
  const state = ROW_STATE.get(element);
  if (!state) return false;
  if (state.chart) {
    state.chart.destroy();
    state.chart = null;
  }
  ROW_STATE.delete(element);
  return true;
}

/** 供其他模块读取某一行的组件 id（例如滚动定位） */
export function getComponentId(element) {
  const state = ROW_STATE.get(element);
  return state ? state.model.id : '';
}

export default {
  renderComponentRow,
  updateComponentRow,
  destroyComponentRow,
  isComponentExpanded,
  setComponentExpanded,
  getComponentId,
  recordLatencySample,
  clearLatencySamples,
};
