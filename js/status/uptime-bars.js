// @module status/uptime-bars
// @depends core/dom,core/format,core/utils
// 90 天可用率柱条（口径见 docs/STATUS-MODEL.md §5）。
//
// 几个刻意的取舍：
//  - 柱条同时写 class(u-*) 和 data-level：status.css 用 [data-level] 染色、overlays.css 用 .u-*，
//    两份样式表都可能被页面引入，双写才能保证任意组合下颜色都正确。
//  - 悬停浮层用 fixed 定位的单例节点，而不是 data-tip 的 ::after：::after 会被 .group-card 的
//    overflow:hidden 和移动端横向滚动容器裁掉，fixed 节点可以贴边翻转、跨容器显示。
//  - 键盘走 roving tabindex：整条柱条只占 1 个 Tab 位，进入后用左右键逐日查看，
//    避免 90 个可聚焦节点把 Tab 序列打爆。

import { h } from '../core/dom.js';
import { isoDay, statusText, uptime as fmtUptime } from '../core/format.js';
import { clamp } from '../core/utils.js';

/** 事件（incident）状态的中文，STATUS-MODEL §7 的生命周期 */
const INCIDENT_STATUS_TEXT = Object.freeze({
  investigating: '调查中',
  identified: '已定位',
  monitoring: '观察中',
  resolved: '已解决',
  scheduled: '已计划',
  in_progress: '进行中',
  verifying: '验证中',
  completed: '已完成',
});

const WEEKDAYS = ['周日', '周一', '周二', '周三', '周四', '周五', '周六'];

/** 分档 → CSS 类名（overlays.css 的 .u-* 约定） */
const LEVEL_CLASS = Object.freeze({
  ok: 'u-ok',
  warn: 'u-warn',
  degraded: 'u-degraded',
  down: 'u-down',
  maint: 'u-maint',
  empty: 'u-empty',
});

/** 触摸点开浮层后的自动收起时间：够读完一行，又不会一直挡着下一根柱条 */
const TOUCH_HIDE_MS = 4000;

/** 柱条 → 浮层文本。WeakMap 而不是 dataset：90 条长文本挂在 DOM 上会白白拖慢重排 */
const TIP_TEXT = new WeakMap();

/* ------------------------------------------------------------------ *
 * 数据归一化
 * ------------------------------------------------------------------ */

/** 宽松数字：'99.98' → 99.98；null/undefined/''/NaN → null（null 表示「无采样」） */
function toFinite(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  return Number.isFinite(n) ? n : null;
}

/**
 * 一天的分档（docs/STATUS-MODEL.md §5 的颜色口径）。
 * 维护日是 §5 没覆盖的情况：维护中的蓝柱比「按可用率染成橙色」更能说明问题，所以单独一档。
 * @param {{status?:string, uptime?:number|null}|null} entry
 * @returns {'ok'|'warn'|'degraded'|'down'|'maint'|'empty'}
 */
export function levelOf(entry) {
  if (!entry) return 'empty';
  if (entry.status === 'under_maintenance') return 'maint';
  const value = toFinite(entry.uptime);
  if (value === null) return 'empty';
  const v = clamp(value, 0, 100);
  if (v >= 99.5) return 'ok';
  if (v >= 98) return 'warn';
  if (v >= 90) return 'degraded';
  return 'down';
}

/** 当天事件 → 短标题数组（兼容 incidents/events/incidentIds 三种写法，见 API.md §2.5） */
function collectEvents(item) {
  const out = [];
  const push = (value) => {
    if (value === null || value === undefined) return;
    if (typeof value === 'string') {
      const s = value.trim();
      if (s) out.push(s);
      return;
    }
    if (typeof value !== 'object') return;
    const title = value.title || value.name || value.summary || value.id;
    if (!title) return;
    const status = value.status ? INCIDENT_STATUS_TEXT[value.status] || statusText(value.status) : '';
    out.push(status ? `${title}（${status}）` : String(title));
  };
  if (Array.isArray(item.incidents)) item.incidents.forEach(push);
  if (Array.isArray(item.events)) item.events.forEach(push);
  if (Array.isArray(item.incidentIds)) item.incidentIds.forEach(push);
  push(item.incident);
  return Array.from(new Set(out));
}

/** 一天的浮层文本 + 读屏文本 */
function describeDay(item, key, date) {
  const head = `${key} ${WEEKDAYS[date.getDay()] || ''}`.trim();
  if (!item) return { tip: `${head}\n无采样数据`, aria: `${head}，无采样数据` };
  const value = toFinite(item.uptime);
  const pct = value === null ? '无采样数据' : `可用率 ${fmtUptime(clamp(value, 0, 100))}`;
  const events = collectEvents(item);
  const eventLine = events.length ? `事件：${events.join('、')}` : '';
  const parts = [head, pct, eventLine].filter(Boolean);
  return { tip: parts.join('\n'), aria: parts.join('，') };
}

/**
 * 把后端 history 铺成连续的 N 天（缺的天补 null），按日期升序。
 * 导出是为了让别的模块（表格、导出、测试）复用同一套口径，避免各写一份。
 * @param {Array<{day?:string, date?:string, status?:string, uptime?:number|null}>} history
 * @param {number} days
 * @returns {Array<{key:string, date:Date, item:object|null, level:string, text:{tip:string, aria:string}}>}
 */
export function buildDays(history, days = 90) {
  const total = clamp(Math.floor(Number(days) || 90), 1, 400);
  const byDay = new Map();
  let dropped = 0;
  for (const item of Array.isArray(history) ? history : []) {
    if (!item || typeof item !== 'object') { dropped += 1; continue; }
    const key = String(item.day ?? item.date ?? '').slice(0, 10);
    if (!/^\d{4}-\d{2}-\d{2}$/.test(key)) { dropped += 1; continue; }
    // 同一天重复出现时取后一条：后端按时间升序追加，末条是最新快照
    byDay.set(key, item);
  }
  // 一条都没认出来基本是调用方传错了形状（比如把 buildDays 的结果又喂回来），
  // 静默渲染成 90 个灰柱会很难查，所以留一条明确的告警。
  if (dropped && byDay.size === 0) {
    console.warn('[uptime-bars] history 条目缺少 day 字段（YYYY-MM-DD），已全部按「无采样」渲染');
  }

  const today = new Date();
  today.setHours(0, 0, 0, 0);
  const out = [];
  for (let i = total - 1; i >= 0; i -= 1) {
    // 用「年月日减 i 天」构造，避免 86400000 毫秒叠加在夏令时/闰秒边界上偏移一天
    const date = new Date(today.getFullYear(), today.getMonth(), today.getDate() - i);
    const key = isoDay(date.getTime());
    const item = byDay.get(key) ?? null;
    out.push({ key, date, item, level: levelOf(item), text: describeDay(item, key, date) });
  }
  return out;
}

/* ------------------------------------------------------------------ *
 * 悬停浮层（模块级单例：一页可能有几十条柱条，共用同一个节点）
 * ------------------------------------------------------------------ */

let tipEl = null;
let tipOwner = null;
let touchTimer = 0;
let scrollBound = false;

/** 样式表没提供 .uptime-tip 皮肤时（只有 status.css 的页面）用令牌兜底，避免浮层退化成裸文本 */
function applyFallbackSkin(el) {
  el.style.background = 'var(--bg-elevated)';
  el.style.color = 'var(--text)';
  el.style.border = '1px solid var(--border)';
  el.style.borderRadius = 'var(--radius-sm)';
  el.style.padding = 'var(--sp-2) var(--sp-3)';
  el.style.boxShadow = 'var(--shadow-2)';
  el.style.fontSize = 'var(--fs-2xs)';
  el.style.lineHeight = 'var(--lh-snug)';
  el.style.zIndex = 'var(--z-overlay)';
}

function ensureTip() {
  if (tipEl && tipEl.isConnected) return tipEl;
  tipEl = document.createElement('div');
  tipEl.className = 'uptime-tip';
  tipEl.setAttribute('aria-hidden', 'true');
  // 只覆盖定位与换行：皮肤留给 .uptime-tip，避免颜色字面量散落在 JS 里
  tipEl.style.cssText =
    'position:fixed;left:0;top:0;right:auto;bottom:auto;transform:none;' +
    'white-space:pre-line;pointer-events:none;visibility:hidden;max-width:260px';
  (document.body || document.documentElement).appendChild(tipEl);
  const bg = window.getComputedStyle(tipEl).backgroundColor;
  if (!bg || bg === 'transparent' || bg === 'rgba(0, 0, 0, 0)') applyFallbackSkin(tipEl);
  return tipEl;
}

/** 贴边翻转：优先放柱条上方，顶不下就翻到下方，水平方向夹在视口内 */
function positionTip(el, bar) {
  const barRect = bar.getBoundingClientRect();
  const tipRect = el.getBoundingClientRect();
  const vw = window.innerWidth || document.documentElement.clientWidth || 0;
  const vh = window.innerHeight || document.documentElement.clientHeight || 0;
  const gap = 8;
  const maxLeft = Math.max(gap, vw - tipRect.width - gap);
  const left = clamp(barRect.left + barRect.width / 2 - tipRect.width / 2, gap, maxLeft);
  let top = barRect.top - tipRect.height - gap;
  if (top < gap) top = Math.min(barRect.bottom + gap, Math.max(gap, vh - tipRect.height - gap));
  el.style.left = `${Math.round(left)}px`;
  el.style.top = `${Math.round(top)}px`;
}

function onViewportScroll() {
  if (tipOwner && tipOwner.isConnected && tipEl) positionTip(tipEl, tipOwner);
  else hideTip();
}

function bindScroll() {
  if (scrollBound) return;
  scrollBound = true;
  window.addEventListener('scroll', onViewportScroll, { passive: true });
}

function unbindScroll() {
  if (!scrollBound) return;
  scrollBound = false;
  window.removeEventListener('scroll', onViewportScroll);
}

function clearTouchTimer() {
  if (touchTimer) { clearTimeout(touchTimer); touchTimer = 0; }
}

/**
 * 浮层开着时按 Esc 收起。
 * 必须挂 window 捕获阶段：keydown 的 target 是柱条，bar.closest 永远选不到它的后代，
 * 委托式监听会漏掉这种情况。
 */
function onWindowKeydown(event) {
  if (event.key === 'Escape' && tipOwner) hideTip();
}

function showTip(bar, { autoHide = false } = {}) {
  const text = TIP_TEXT.get(bar);
  if (!text) return;
  const el = ensureTip();
  clearTouchTimer();
  if (!tipOwner) window.addEventListener('keydown', onWindowKeydown, true);
  el.textContent = text;
  el.style.visibility = 'hidden';
  el.style.display = 'block';
  positionTip(el, bar);
  el.style.visibility = 'visible';
  tipOwner = bar;
  bindScroll();
  if (autoHide) touchTimer = setTimeout(hideTip, TOUCH_HIDE_MS);
}

function hideTip() {
  clearTouchTimer();
  if (tipEl) tipEl.style.visibility = 'hidden';
  if (tipOwner) window.removeEventListener('keydown', onWindowKeydown, true);
  tipOwner = null;
  unbindScroll();
}

/* ------------------------------------------------------------------ *
 * 交互
 * ------------------------------------------------------------------ */

const BARS_SELECTOR = '.uptime-bars__bar';

function barsOf(track) {
  return Array.prototype.slice.call(track.querySelectorAll(BARS_SELECTOR));
}

function focusBar(bars, index) {
  const bar = bars[index];
  if (!bar) return;
  // roving tabindex：同时只有一个柱条在 Tab 序列里
  for (const b of bars) b.tabIndex = b === bar ? 0 : -1;
  bar.focus();
}

function bindInteractions(track) {
  track.addEventListener('pointerover', (event) => {
    if (event.pointerType === 'touch') return; // 触摸交给 click，避免抬起手指后又立刻弹一次
    const bar = event.target instanceof Element ? event.target.closest(BARS_SELECTOR) : null;
    if (bar && track.contains(bar)) showTip(bar);
  });

  track.addEventListener('pointerout', (event) => {
    if (event.pointerType === 'touch') return;
    const bar = event.target instanceof Element ? event.target.closest(BARS_SELECTOR) : null;
    if (!bar) return;
    const next = event.relatedTarget;
    if (next instanceof Node && bar.contains(next)) return;
    if (tipOwner === bar) hideTip();
  });

  track.addEventListener('focusin', (event) => {
    const bar = event.target instanceof Element ? event.target.closest(BARS_SELECTOR) : null;
    if (bar && track.contains(bar)) showTip(bar);
  });

  track.addEventListener('focusout', (event) => {
    const bar = event.target instanceof Element ? event.target.closest(BARS_SELECTOR) : null;
    if (bar && tipOwner === bar) hideTip();
  });

  // 触摸设备没有 hover：点一下柱条即开浮层，再点一下收起
  let lastPointerType = 'mouse';
  track.addEventListener('pointerdown', (event) => { lastPointerType = event.pointerType || 'mouse'; }, { passive: true });
  track.addEventListener('click', (event) => {
    const bar = event.target instanceof Element ? event.target.closest(BARS_SELECTOR) : null;
    if (!bar || !track.contains(bar)) return;
    if (lastPointerType === 'touch') {
      if (tipOwner === bar) hideTip();
      else showTip(bar, { autoHide: true });
      return;
    }
    // 键盘 Enter/Space 激活柱条时也要能收起浮层（纯键盘用户没有 pointerout）
    if (tipOwner === bar && event.detail === 0) hideTip();
  });

  track.addEventListener('keydown', (event) => {
    const key = event.key;
    if (key !== 'ArrowLeft' && key !== 'ArrowRight' && key !== 'Home' && key !== 'End') return;
    const bars = barsOf(track);
    if (!bars.length) return;
    const current = bars.indexOf(document.activeElement);
    let next;
    if (key === 'Home') next = 0;
    else if (key === 'End') next = bars.length - 1;
    else if (current < 0) next = key === 'ArrowLeft' ? bars.length - 1 : 0; // 从外部进入时先落到最近一天
    else next = clamp(current + (key === 'ArrowLeft' ? -1 : 1), 0, bars.length - 1);
    event.preventDefault();
    focusBar(bars, next);
  });

  // 横向滚动时浮层跟着柱条走，否则 fixed 浮层会飘在旧位置
  const scroller = track.parentElement;
  if (scroller) {
    scroller.addEventListener('scroll', () => {
      if (tipOwner && tipEl && track.contains(tipOwner)) positionTip(tipEl, tipOwner);
    }, { passive: true });
  }
}

/* ------------------------------------------------------------------ *
 * 渲染
 * ------------------------------------------------------------------ */

/**
 * 渲染 90 天可用率柱条。
 * @param {Array<{day?:string, status?:string, uptime?:number|null, incidents?:any[], incidentIds?:string[]}>} history
 * @param {{days?:number, compact?:boolean}} [options]
 *        compact=true → 高度 24px、无刻度，适合塞进表格单元格
 * @returns {HTMLElement}
 */
export function renderUptimeBars(history, options = {}) {
  const opts = options || {};
  const compact = opts.compact === true;
  const total = clamp(Math.floor(Number(opts.days) || 90), 1, 400);
  const days = buildDays(history, total);

  const track = h('div', {
    class: compact ? 'uptime-bars uptime-bars--dense' : 'uptime-bars',
    role: 'group',
    'aria-label': `最近 ${total} 天可用率，可用左右方向键逐日查看`,
    dataset: { days: String(total) },
  });

  const frag = document.createDocumentFragment();
  days.forEach((day, index) => {
    const bar = h('span', {
      class: `uptime-bars__bar ${LEVEL_CLASS[day.level] || LEVEL_CLASS.empty}`,
      'data-level': day.level,
      'data-day': day.key,
      role: 'img',
      'aria-label': day.text.aria,
      tabindex: index === days.length - 1 ? '0' : '-1',
    });
    // status.css 只认 data-status 才把维护日染成蓝色；其余档位走 data-level，两份样式表都能对上
    if (day.level === 'maint') bar.setAttribute('data-status', 'under_maintenance');
    TIP_TEXT.set(bar, day.text.tip);
    frag.appendChild(bar);
  });
  track.appendChild(frag);

  if (compact) {
    track.style.height = '24px'; // 表格里的紧凑高度，压过样式表里的 32/34px
    bindInteractions(track);
    return track;
  }

  const scroller = h('div', {
    class: 'uptime-bars-scroll',
    // 只写布局，不写颜色：皮肤仍在样式表里。padding/负 margin 给 hover 放大的柱条留出空间，
    // 否则 overflow:hidden 会把放大后的顶部切掉。
    style: 'overflow-x:auto;overflow-y:hidden;overscroll-behavior-x:contain;' +
      'padding:6px 0;margin:-6px 0;scrollbar-width:thin',
  });
  scroller.appendChild(track);
  // 必须在 track 有了滚动容器父节点之后再绑定：交互层要靠 parentElement 找到横向滚动容器
  bindInteractions(track);

  const axis = h('div', { class: 'uptime-bars__axis uptime-axis' }, [
    h('span', { class: 'uptime-axis-item uptime-axis-item--start', text: `${total} 天前` }),
    h('span', { class: 'uptime-axis-item', text: `${Math.round((total * 2) / 3)} 天前` }),
    h('span', { class: 'uptime-axis-item', text: `${Math.round(total / 3)} 天前` }),
    h('span', { class: 'uptime-axis-item uptime-axis-item--end', text: '今天' }),
  ]);

  const root = h('div', { class: 'uptime-bars-block' }, [scroller, axis]);

  // 窄屏下让每根柱条至少 5px：90 根放不下就交给外层横向滚动，
  // 而不是压成 1px 宽、看不出哪天出过问题。桌面端清掉 min-width，柱条继续 flex 自适应铺满。
  const mq = typeof window.matchMedia === 'function' ? window.matchMedia('(max-width: 639px)') : null;
  const syncTrackWidth = () => {
    track.style.minWidth = mq && mq.matches ? `${total * 5}px` : '';
  };
  syncTrackWidth();
  if (mq) {
    const onResize = () => {
      if (!root.isConnected) { window.removeEventListener('resize', onResize); return; }
      syncTrackWidth();
    };
    window.addEventListener('resize', onResize, { passive: true });
  }

  return root;
}

export default renderUptimeBars;
