// @module status/graph
// @depends core/dom,core/format,core/utils
// 响应时间折线图 + 迷你趋势图（纯 canvas，无第三方库）。
//
// 为什么自己画：项目硬约束「不装包、不引 CDN」，而状态页只需要这一种图，引一个图表库
// 反而要维护一套主题变量映射。颜色全部在每次绘制时从 tokens.css 的 CSS 变量现读
// （getComputedStyle），主题切换由 MutationObserver 监听 html[data-theme] 触发重绘，
// 所以不存在「缓存了浅色颜色、切到暗色后线还是旧的」这类问题。
//
// 悬停浮层画在 canvas 里而不是叠 DOM：canvas 内部不受任何祖先 overflow 裁剪，
// 也不用为了一个 tooltip 再去依赖某个页面的 CSS 类。

import { h, rafThrottle } from '../core/dom.js';
import { number, timeHm } from '../core/format.js';
import { clamp } from '../core/utils.js';

/**
 * 兜底色：只在样式表还没生效（首屏极早期）或令牌被删时用。
 * 这是 JS 常量而不是 CSS，不受「CSS 禁止颜色字面量」约束；升级令牌时要同步这里。
 */
const FALLBACK = Object.freeze({
  line: '#2563eb',
  grid: '#e2e8f0',
  axisText: '#94a3b8',
  surface: '#ffffff',
  text: '#0f172a',
  cross: '#cbd5e1',
  font: 'monospace',
});

const DEFAULTS = Object.freeze({
  height: null,           // number → 写死 canvas 高度；null → 用样式表里的高度
  color: '--brand-600',   // 令牌名（'--xxx'）或任意 CSS 颜色字符串
  fillGradient: true,     // 折线下方渐变填充
  yFormatter: null,       // (value) => string
  xFormatter: null,       // (point, index) => string，优先于 xLabels 的逐点文本
  xLabels: undefined,     // undefined 自动 / false 关闭 / string[] / {at,text}[]
  sparkline: false,       // 内部用：去掉刻度、标签与交互
  ariaLabel: '响应时间趋势图',
});

const HEX_RE = /^#([0-9a-f]{3}|[0-9a-f]{6})$/i;
const RGB_RE = /^rgba?\(([^)]+)\)$/i;

/* ------------------------------------------------------------------ *
 * 颜色
 * ------------------------------------------------------------------ */

/** 读 CSS 变量；拿不到就回退（SSR / 样式表缺失 / 非法属性名都会走到这里） */
function readToken(name, fallback) {
  if (typeof window === 'undefined' || typeof window.getComputedStyle !== 'function') return fallback;
  const root = document.documentElement;
  if (!root) return fallback;
  try {
    const value = window.getComputedStyle(root).getPropertyValue(name).trim();
    return value || fallback;
  } catch {
    return fallback;
  }
}

/** '--status-ok' → 令牌值；其他字符串按 CSS 颜色原样使用 */
function resolveColor(value, token, fallback) {
  const raw = typeof value === 'string' ? value.trim() : '';
  if (!raw) return readToken(token, fallback);
  return raw.startsWith('--') ? readToken(raw, fallback) : raw;
}

/**
 * 给颜色加透明度（渐变填充需要）。
 * canvas 的渐变 stop 不接受 color-mix，只能自己拼 rgba；解析不了（oklch/命名色）时返回空串，
 * 由调用方退回 globalAlpha 的纯色填充。
 */
function withAlpha(color, alpha) {
  const text = String(color || '').trim();
  const hex = HEX_RE.exec(text);
  if (hex) {
    const digits = hex[1].length === 3
      ? hex[1].split('').map((c) => c + c).join('')
      : hex[1];
    const r = parseInt(digits.slice(0, 2), 16);
    const g = parseInt(digits.slice(2, 4), 16);
    const b = parseInt(digits.slice(4, 6), 16);
    return `rgba(${r}, ${g}, ${b}, ${alpha})`;
  }
  const rgb = RGB_RE.exec(text);
  if (rgb) {
    const parts = rgb[1].split(/[,\s/]+/).filter(Boolean).map(Number);
    if (parts.length >= 3 && parts.slice(0, 3).every((n) => Number.isFinite(n))) {
      return `rgba(${Math.round(parts[0])}, ${Math.round(parts[1])}, ${Math.round(parts[2])}, ${alpha})`;
    }
  }
  return '';
}

/* ------------------------------------------------------------------ *
 * 刻度
 * ------------------------------------------------------------------ */

/** 1 / 2 / 5 × 10^n 的「好看」步长 */
function niceStep(raw) {
  const value = Math.abs(raw);
  if (!Number.isFinite(value) || value <= 0) return 1;
  const exponent = Math.floor(Math.log10(value));
  const base = Math.pow(10, exponent);
  const fraction = value / base;
  const nice = fraction <= 1 ? 1 : fraction <= 2 ? 2 : fraction <= 5 ? 5 : 10;
  return nice * base;
}

/** 生成覆盖 [min,max] 的刻度值；返回的 min/max 会向外扩到刻度边界，绘图域以它为准 */
function niceTicks(min, max, count = 4) {
  const span = Math.max(1e-9, max - min);
  const step = niceStep(span / Math.max(1, count - 1));
  const start = Math.floor(min / step) * step;
  const end = Math.ceil(max / step) * step;
  const decimals = Math.max(0, -Math.floor(Math.log10(step)) + 1);
  const values = [];
  for (let i = 0; i < 16; i += 1) {
    const value = start + step * i;
    if (value > end + step * 1e-6) break;
    values.push(Number(value.toFixed(Math.min(6, decimals))));
  }
  return { values, min: start, max: end };
}

/* ------------------------------------------------------------------ *
 * 几何
 * ------------------------------------------------------------------ */

function roundRect(ctx, x, y, w, h2, r) {
  const radius = Math.min(r, w / 2, h2 / 2);
  ctx.beginPath();
  ctx.moveTo(x + radius, y);
  ctx.arcTo(x + w, y, x + w, y + h2, radius);
  ctx.arcTo(x + w, y + h2, x, y + h2, radius);
  ctx.arcTo(x, y + h2, x, y, radius);
  ctx.arcTo(x, y, x + w, y, radius);
  ctx.closePath();
}

/* ------------------------------------------------------------------ *
 * 数据归一化
 * ------------------------------------------------------------------ */

function toTimestamp(value) {
  if (value === null || value === undefined || value === '') return null;
  if (typeof value === 'number') return Number.isFinite(value) ? value : null;
  if (value instanceof Date) return Number.isFinite(value.getTime()) ? value.getTime() : null;
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : null;
  }
  return null;
}

/**
 * 支持 number[]、{v|value|y|latencyMs|ms}[]，null/NaN 保留成空洞（折线断开，不连成假直线）。
 * x 轴按数组下标等距排布，不用时间戳：采样间隔本来就不保证均匀，按下标才不会被长空档压扁。
 */
function normalizePoints(series) {
  const list = Array.isArray(series)
    ? series
    : (series && Array.isArray(series.data) ? series.data : []);
  return list.map((item, index) => {
    if (item === null || item === undefined) return { v: null, t: null, label: '', index };
    if (typeof item === 'number') {
      return { v: Number.isFinite(item) ? item : null, t: null, label: '', index };
    }
    if (typeof item !== 'object') return { v: null, t: null, label: '', index };
    const raw = item.v ?? item.value ?? item.y ?? item.latencyMs ?? item.ms ?? null;
    const parsed = raw === null || raw === '' ? NaN : Number(raw);
    return {
      v: Number.isFinite(parsed) ? parsed : null,
      t: toTimestamp(item.t ?? item.ts ?? item.time ?? item.date ?? null),
      label: typeof item.label === 'string' ? item.label : (typeof item.name === 'string' ? item.name : ''),
      index,
    };
  });
}

function makeStub(canvas) {
  return {
    canvas,
    redraw() {},
    update() {},
    destroy() {},
    get points() { return []; },
  };
}

/* ------------------------------------------------------------------ *
 * 折线图
 * ------------------------------------------------------------------ */

/**
 * 在给定 canvas 上画响应时间折线图。
 * @param {HTMLCanvasElement} canvas
 * @param {Array<number|{v?:number,value?:number,y?:number,latencyMs?:number,t?:number,label?:string}>} series
 * @param {{
 *   height?:number, color?:string, fillGradient?:boolean,
 *   yFormatter?:(v:number)=>string, xFormatter?:(point:object,i:number)=>string,
 *   xLabels?:false|string[]|Array<{at:number,text:string}>,
 *   ariaLabel?:string
 * }} [options]
 * @returns {{canvas:HTMLCanvasElement|null, redraw:Function, update:Function, destroy:Function, points:Array}}
 */
export function renderLineChart(canvas, series, options = {}) {
  if (!canvas || canvas.tagName !== 'CANVAS') {
    console.warn('[graph] renderLineChart 需要一个 <canvas> 元素，已忽略');
    return makeStub(null);
  }
  const ctx = canvas.getContext('2d');
  if (!ctx) {
    console.warn('[graph] 当前环境拿不到 2d 上下文，图表不可用');
    return makeStub(canvas);
  }

  let opts = { ...DEFAULTS, ...(options || {}) };
  let points = normalizePoints(series);
  let hover = -1;
  let geom = null;
  let cssW = 0;
  let cssH = 0;
  let dpr = 0;
  let destroyed = false;
  let ro = null;
  let themeObserver = null;

  /* ---------------- 尺寸 ---------------- */

  function applyHeight() {
    const value = Number(opts.height);
    if (Number.isFinite(value) && value > 0) canvas.style.height = `${Math.round(value)}px`;
  }

  /** 只在 CSS 尺寸或 DPR 真的变了时才重置位图，否则每次重绘都会闪一下并丢掉抗锯齿缓存 */
  function syncSize() {
    const rect = canvas.getBoundingClientRect();
    const width = Math.max(0, Math.round(rect.width));
    const height = Math.max(0, Math.round(rect.height));
    const ratio = Math.min(window.devicePixelRatio || 1, 2); // 封顶 2x：3x 屏上内存翻倍但肉眼无差
    if (width === cssW && height === cssH && ratio === dpr) return false;
    cssW = width;
    cssH = height;
    dpr = ratio;
    canvas.width = Math.max(1, Math.round(width * ratio));
    canvas.height = Math.max(1, Math.round(height * ratio));
    return true;
  }

  /* ---------------- 文本 ---------------- */

  function fmtY(value) {
    if (typeof opts.yFormatter === 'function') {
      try {
        const text = opts.yFormatter(value);
        if (text !== null && text !== undefined) return String(text);
      } catch {
        // 调用方格式化抛错不该让整张图挂掉，退回默认格式
      }
    }
    return number(value, Math.abs(value) < 10 ? 1 : 0);
  }

  function labelFor(index) {
    const point = points[index];
    if (!point) return '';
    if (typeof opts.xFormatter === 'function') {
      try {
        const text = opts.xFormatter(point, index);
        if (text !== null && text !== undefined) return String(text);
      } catch {
        // 同上：格式化失败退回默认
      }
    }
    if (point.label) return point.label;
    if (point.t !== null) return timeHm(point.t);
    const labels = opts.xLabels;
    if (Array.isArray(labels) && labels.length === points.length) {
      const item = labels[index];
      if (typeof item === 'string') return item;
      if (item && typeof item === 'object' && item.text) return String(item.text);
    }
    return `#${index + 1}`;
  }

  /** 底部刻度：调用方给了 xLabels 就按它的规则铺，否则用采样时间取首/中/末 */
  function axisLabels(count) {
    const labels = opts.xLabels;
    if (labels === false) return [];
    if (Array.isArray(labels) && labels.length) {
      const even = labels.length !== count;
      const out = [];
      labels.forEach((item, k) => {
        let text = '';
        let frac = labels.length === 1 ? 0 : k / (labels.length - 1);
        if (typeof item === 'string') text = item;
        else if (item && typeof item === 'object') {
          text = String(item.text ?? item.label ?? '');
          if (Number.isFinite(item.at)) frac = clamp(Number(item.at), 0, 1);
        }
        if (!text) return;
        out.push({ frac: even ? frac : (count <= 1 ? 1 : k / (count - 1)), text });
      });
      return out;
    }
    if (count < 2) return [];
    const indexes = count === 2 ? [0, 1] : [0, Math.floor((count - 1) / 2), count - 1];
    const out = [];
    for (const index of indexes) {
      const point = points[index];
      if (!point || point.t === null) continue;
      out.push({ frac: index / (count - 1), text: timeHm(point.t) });
    }
    return out;
  }

  function updateAria(count, min, max, sum, last) {
    if (opts.sparkline) {
      canvas.setAttribute('aria-hidden', 'true');
      return;
    }
    if (!count) {
      canvas.setAttribute('aria-label', `${opts.ariaLabel}：暂无数据`);
      return;
    }
    const avg = sum / count;
    canvas.setAttribute(
      'aria-label',
      `${opts.ariaLabel}：共 ${count} 个采样，最低 ${fmtY(min)}，平均 ${fmtY(avg)}，最高 ${fmtY(max)}，最新 ${fmtY(last)}`,
    );
  }

  /* ---------------- 绘制 ---------------- */

  function drawTooltip(x, y, boxLines, colors, font) {
    const lines = boxLines.filter(Boolean);
    if (!lines.length) return;
    ctx.font = font;
    let textWidth = 0;
    for (const line of lines) textWidth = Math.max(textWidth, ctx.measureText(line).width);
    const padX = 8;
    const padY = 6;
    const lineH = 15;
    const boxW = Math.ceil(textWidth) + padX * 2;
    const boxH = lines.length * lineH + padY * 2 - 4;
    const gap = 12;
    let boxX = x + gap;
    if (boxX + boxW > cssW - 2) boxX = x - gap - boxW;
    boxX = clamp(boxX, 2, Math.max(2, cssW - boxW - 2));
    const boxY = clamp(y - boxH / 2, 2, Math.max(2, cssH - boxH - 2));

    roundRect(ctx, boxX, boxY, boxW, boxH, 6);
    ctx.fillStyle = colors.surface;
    ctx.fill();
    ctx.lineWidth = 1;
    ctx.strokeStyle = colors.cross;
    ctx.stroke();

    ctx.fillStyle = colors.text;
    ctx.textAlign = 'left';
    ctx.textBaseline = 'middle';
    lines.forEach((line, i) => {
      ctx.fillText(line, boxX + padX, boxY + padY + lineH * i + lineH / 2 - 2);
    });
  }

  function paint() {
    ctx.setTransform(dpr, 0, 0, dpr, 0, 0);
    ctx.clearRect(0, 0, cssW, cssH);
    geom = null;
    if (cssW < 8 || cssH < 8) return; // 还没布局出尺寸，等 ResizeObserver 再来

    const color = resolveColor(opts.color, '--brand-600', FALLBACK.line);
    const colors = {
      grid: readToken('--border', FALLBACK.grid),
      axis: readToken('--text-subtle', FALLBACK.axisText),
      surface: readToken('--bg-elevated', FALLBACK.surface),
      text: readToken('--text', FALLBACK.text),
      cross: readToken('--border-strong', FALLBACK.cross),
    };
    const mono = readToken('--font-mono', FALLBACK.font);
    const sans = readToken('--font-sans', FALLBACK.font);
    const tickFont = `10px ${mono}`;

    let min = Infinity;
    let max = -Infinity;
    let sum = 0;
    let count = 0;
    let last = 0;
    let nonNegative = true;
    for (const point of points) {
      if (point.v === null) continue;
      if (point.v < min) min = point.v;
      if (point.v > max) max = point.v;
      if (point.v < 0) nonNegative = false;
      sum += point.v;
      count += 1;
      last = point.v;
    }
    updateAria(count, min, max, sum, last);

    if (!count) {
      if (!opts.sparkline) {
        ctx.font = `12px ${sans}`;
        ctx.fillStyle = colors.axis;
        ctx.textAlign = 'center';
        ctx.textBaseline = 'middle';
        ctx.fillText('暂无数据', cssW / 2, cssH / 2);
      }
      return;
    }

    // 值域：紧贴数据（上下各留 15%），这样 40~60ms 的抖动才看得出来；
    // 全是单点时人为撑开一段，避免除零。
    let lo = min;
    let hi = max;
    if (lo === hi) {
      const pad = Math.abs(lo) * 0.1 || 1;
      lo -= pad;
      hi += pad;
    }
    const rawSpan = hi - lo;
    lo -= rawSpan * 0.15;
    hi += rawSpan * 0.15;
    if (nonNegative) lo = Math.max(0, lo);

    let tickValues = [];
    if (!opts.sparkline) {
      const ticks = niceTicks(lo, hi, 4);
      tickValues = ticks.values;
      lo = ticks.min;
      hi = ticks.max;
    }

    const padTop = opts.sparkline ? 3 : 8;
    const showXAxis = !opts.sparkline && opts.xLabels !== false;
    const padBottom = opts.sparkline ? 3 : (showXAxis ? 18 : 6);
    const padRight = opts.sparkline ? 3 : 6;
    let padLeft = opts.sparkline ? 3 : 4;
    if (!opts.sparkline && tickValues.length) {
      ctx.font = tickFont;
      let labelWidth = 0;
      for (const value of tickValues) labelWidth = Math.max(labelWidth, ctx.measureText(fmtY(value)).width);
      padLeft = Math.ceil(labelWidth) + 8;
    }

    const plotW = Math.max(1, cssW - padLeft - padRight);
    const plotH = Math.max(1, cssH - padTop - padBottom);
    const n = points.length;
    const xOf = (i) => (n <= 1 ? padLeft + plotW : padLeft + (i / (n - 1)) * plotW);
    const domain = hi - lo || 1;
    const yOf = (v) => padTop + plotH * (1 - (v - lo) / domain);
    geom = { padLeft, plotW, n };

    // 横向网格 + y 轴刻度文字
    if (!opts.sparkline) {
      ctx.font = tickFont;
      ctx.textAlign = 'right';
      ctx.textBaseline = 'middle';
      for (const value of tickValues) {
        const y = Math.round(yOf(value)) + 0.5;
        ctx.beginPath();
        ctx.moveTo(padLeft, y);
        ctx.lineTo(padLeft + plotW, y);
        ctx.lineWidth = 1;
        ctx.strokeStyle = colors.grid;
        ctx.stroke();
        ctx.fillStyle = colors.axis;
        ctx.fillText(fmtY(value), padLeft - 6, y);
      }
    }

    // 连续段：null 会把折线切成多段，缺采样不连成假直线
    const segments = [];
    let current = [];
    for (let i = 0; i < n; i += 1) {
      const value = points[i].v;
      if (value === null) {
        if (current.length) segments.push(current);
        current = [];
        continue;
      }
      current.push({ x: xOf(i), y: yOf(value), v: value });
    }
    if (current.length) segments.push(current);

    if (opts.fillGradient !== false) {
      const top = withAlpha(color, 0.26);
      const bottom = withAlpha(color, 0);
      if (top && bottom) {
        const gradient = ctx.createLinearGradient(0, padTop, 0, padTop + plotH);
        gradient.addColorStop(0, top);
        gradient.addColorStop(1, bottom);
        ctx.fillStyle = gradient;
        ctx.globalAlpha = 1;
      } else {
        ctx.fillStyle = color;
        ctx.globalAlpha = 0.16;
      }
      ctx.beginPath();
      for (const segment of segments) {
        if (segment.length < 2) continue;
        ctx.moveTo(segment[0].x, padTop + plotH);
        for (const point of segment) ctx.lineTo(point.x, point.y);
        ctx.lineTo(segment[segment.length - 1].x, padTop + plotH);
        ctx.closePath();
      }
      ctx.fill();
      ctx.globalAlpha = 1;
    }

    ctx.beginPath();
    for (const segment of segments) {
      if (segment.length < 2) continue;
      ctx.moveTo(segment[0].x, segment[0].y);
      for (let k = 1; k < segment.length; k += 1) ctx.lineTo(segment[k].x, segment[k].y);
    }
    ctx.lineWidth = opts.sparkline ? 1.5 : 2;
    ctx.lineJoin = 'round';
    ctx.lineCap = 'round';
    ctx.strokeStyle = color;
    ctx.stroke();

    // 孤立点（前后都是空采样 / 只有一个采样）单独点一个圆，否则它连线段都没有、看不见
    for (const segment of segments) {
      if (segment.length !== 1) continue;
      ctx.beginPath();
      ctx.arc(segment[0].x, segment[0].y, opts.sparkline ? 1.8 : 2.5, 0, Math.PI * 2);
      ctx.fillStyle = color;
      ctx.fill();
    }

    // x 轴刻度
    if (showXAxis) {
      const labels = axisLabels(n);
      if (labels.length) {
        ctx.font = tickFont;
        ctx.textBaseline = 'middle';
        const labelY = padTop + plotH + 10;
        let prevRight = -Infinity;
        for (const entry of labels) {
          const x = padLeft + entry.frac * plotW;
          const align = entry.frac < 0.15 ? 'left' : entry.frac > 0.85 ? 'right' : 'center';
          ctx.textAlign = align;
          const width = ctx.measureText(entry.text).width;
          const left = align === 'left' ? x : align === 'right' ? x - width : x - width / 2;
          if (left < prevRight + 6) continue; // 会和上一个标签叠在一起就跳过，宁缺勿挤
          ctx.fillStyle = colors.axis;
          ctx.fillText(entry.text, x, labelY);
          prevRight = left + width;
        }
      }
    }

    // 悬停十字线 + 数值浮层
    if (!opts.sparkline && hover >= 0 && hover < n) {
      const point = points[hover];
      if (point.v !== null) {
        const x = xOf(hover);
        const y = yOf(point.v);
        ctx.save();
        ctx.setLineDash([3, 3]);
        ctx.lineWidth = 1;
        ctx.strokeStyle = colors.cross;
        ctx.beginPath();
        ctx.moveTo(Math.round(x) + 0.5, padTop);
        ctx.lineTo(Math.round(x) + 0.5, padTop + plotH);
        ctx.moveTo(padLeft, Math.round(y) + 0.5);
        ctx.lineTo(padLeft + plotW, Math.round(y) + 0.5);
        ctx.stroke();
        ctx.restore();

        ctx.beginPath();
        ctx.arc(x, y, 3.5, 0, Math.PI * 2);
        ctx.fillStyle = color;
        ctx.fill();
        ctx.lineWidth = 2;
        ctx.strokeStyle = colors.surface;
        ctx.stroke();

        drawTooltip(x, y, [labelFor(hover), fmtY(point.v)], colors, tickFont);
      }
    }
  }

  function draw() {
    if (destroyed) return;
    syncSize();
    paint();
  }

  /* ---------------- 交互 ---------------- */

  /** 鼠标横坐标 → 最近的数据点下标（超出绘图区就贴边，不返回 -1，免得边缘没反馈） */
  function indexAt(clientX) {
    if (!geom || !geom.n) return -1;
    if (geom.n === 1) return 0;
    const rect = canvas.getBoundingClientRect();
    const x = clientX - rect.left;
    const ratio = clamp((x - geom.padLeft) / Math.max(1, geom.plotW), 0, 1);
    return Math.round(ratio * (geom.n - 1));
  }

  const onPointerMove = rafThrottle((event) => {
    if (destroyed || opts.sparkline) return;
    const index = indexAt(event.clientX);
    if (index === hover) return;
    hover = index;
    draw();
  });

  function onPointerLeave() {
    if (destroyed || hover < 0) return;
    hover = -1;
    draw();
  }

  function onKeyDown(event) {
    if (destroyed || opts.sparkline) return;
    const n = points.length;
    if (!n) return;
    const key = event.key;
    if (key === 'Escape') {
      if (hover < 0) return;
      hover = -1;
      draw();
      return;
    }
    if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return;
    event.preventDefault();
    let next;
    if (key === 'Home') next = 0;
    else if (key === 'End') next = n - 1;
    else if (hover < 0) next = key === 'ArrowLeft' ? n - 1 : 0;
    else next = clamp(hover + (key === 'ArrowLeft' ? -1 : 1), 0, n - 1);
    hover = next;
    draw();
  }

  function onWindowResize() {
    draw();
  }

  /* ---------------- 生命周期 ---------------- */

  canvas.setAttribute('role', 'img');
  if (!opts.sparkline) canvas.tabIndex = 0;
  canvas.addEventListener('pointermove', onPointerMove);
  canvas.addEventListener('pointerleave', onPointerLeave);
  canvas.addEventListener('keydown', onKeyDown);

  if (typeof ResizeObserver === 'function') {
    ro = new ResizeObserver(() => { if (!destroyed) draw(); });
    ro.observe(canvas);
  } else {
    window.addEventListener('resize', onWindowResize);
  }

  // 主题/密度切换后重画：颜色是每次绘制现读的，这里只需要触发一次
  if (typeof MutationObserver === 'function' && document.documentElement) {
    themeObserver = new MutationObserver(() => { if (!destroyed) draw(); });
    themeObserver.observe(document.documentElement, {
      attributes: true,
      attributeFilter: ['data-theme', 'data-density'],
    });
  }

  applyHeight();
  draw();

  return {
    canvas,
    redraw() { if (!destroyed) draw(); },
    update(nextSeries, nextOptions) {
      if (destroyed) return;
      if (nextOptions && typeof nextOptions === 'object') opts = { ...opts, ...nextOptions };
      if (nextSeries !== undefined) points = normalizePoints(nextSeries);
      hover = -1;
      applyHeight();
      draw();
    },
    destroy() {
      if (destroyed) return;
      destroyed = true;
      if (ro) { ro.disconnect(); ro = null; }
      if (themeObserver) { themeObserver.disconnect(); themeObserver = null; }
      window.removeEventListener('resize', onWindowResize);
      canvas.removeEventListener('pointermove', onPointerMove);
      canvas.removeEventListener('pointerleave', onPointerLeave);
      canvas.removeEventListener('keydown', onKeyDown);
      try {
        ctx.setTransform(1, 0, 0, 1, 0, 0);
        ctx.clearRect(0, 0, canvas.width, canvas.height);
      } catch {
        // 上下文已失效时清空会抛错，忽略即可
      }
    },
    get points() { return points; },
  };
}

/**
 * 迷你趋势图：塞进表格单元格/卡片角落的一根线，无刻度、无交互。
 * @param {HTMLElement|HTMLCanvasElement} el 容器（内部复用/新建 canvas）或现成的 canvas
 * @param {Array<number|object>} data
 * @param {{height?:number, color?:string, fillGradient?:boolean, ariaLabel?:string}} [options]
 */
export function renderSparkline(el, data, options = {}) {
  if (!el) return makeStub(null);
  const opts = options || {};

  let canvas;
  let host = null;
  if (el.tagName === 'CANVAS') {
    canvas = el;
  } else {
    host = el;
    canvas = el.querySelector('canvas[data-sparkline]');
    if (!canvas) {
      canvas = h('canvas', {
        'data-sparkline': 'true',
        'aria-hidden': 'true',
        style: 'display:block;width:100%;height:100%',
      });
      el.appendChild(canvas);
    }
  }

  const explicit = Number(opts.height);
  const height = Number.isFinite(explicit) && explicit > 0
    ? explicit
    : (canvas.clientHeight || (host && host.clientHeight) || 32);

  return renderLineChart(canvas, data, {
    xLabels: false,
    fillGradient: true,
    ...opts,
    height,
    sparkline: true,
  });
}

export default { renderLineChart, renderSparkline };
