// @module status/overview
// @depends core/dom,core/icons,core/bus,core/store,core/format,core/log
//
// 状态页顶部「整体状态横幅」（#status-hero）的渲染层。
//
// 数据契约：docs/API.md §2.1（GET /status/summary）与 docs/STATUS-MODEL.md §1/§5。
//   overall ∈ operational | degraded_performance | partial_outage | major_outage（+ under_maintenance 兜底）
//   groups[].components[].status / uptime90d
//
// 为什么只做局部更新：状态页每 30s 轮询一次，整块重建会让标题闪、丢焦点、丢文本选择，
// 也会把 .is-fresh 的呼吸动画打断；所以 DOM 只在首次建一次，之后只改 textContent、
// data-status 和横幅里那一个图标节点（图标名没变时连 svg 都不重建）。
//
// 与样式层的分工（assets/css/status.css §3）：本模块只写类名与 data-status，
// 颜色/间距/响应式全部由 CSS 的状态令牌（--st / --st-soft）驱动，JS 不写任何颜色；
// 只使用 status.css 里已经存在的类名，纯 JS 钩子一律走 data-role，避免和 CSS 契约漂移。

import { h, clear, setText } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { bus, EVT } from '../core/bus.js';
import { store } from '../core/store.js';
import { dateTime, relative, truncate, uptime, worstStatus } from '../core/format.js';
import { log } from '../core/log.js';
import { clamp } from '../core/utils.js';

const overviewLog = log.child('status-overview');

/* ────────────────────────────── 常量 ────────────────────────────── */

const HERO_SELECTOR = '#status-hero';
const HERO_FALLBACK_SELECTOR = '[data-role="status-hero"]';
const HERO_CLASS = 'status-hero';

/** 「更新于 3 分钟前」这句相对时间每 30s 自刷新一次（与轮询间隔同量级，肉眼不会觉得卡） */
const RELATIVE_TICK_MS = 30000;
/** .is-fresh 呼吸动画的保留时长，略长于 status.css 的 status-pulse 时长 */
const FRESH_HOLD_MS = 1600;
/** 错误信息塞进副标题时的截断长度：副标题是 62ch 的一行，太长会撑成三行 */
const ERROR_DETAIL_MAX = 60;

const UPTIME_LABEL = '90 天整体可用率';
const UPTIME_EMPTY = '--';

/** docs/STATUS-MODEL.md §1 的组件状态枚举（under_maintenance 也会出现在 worstStatus 结果里） */
const STATUS_ENUM = new Set([
  'operational',
  'degraded_performance',
  'partial_outage',
  'major_outage',
  'under_maintenance',
]);

/** 整体状态 → 标题（任务契约里明确指定了这四句，其余为枚举兜底） */
const OVERALL_TITLE = Object.freeze({
  operational: '所有系统正常运行',
  degraded_performance: '部分服务性能下降',
  partial_outage: '部分服务中断',
  major_outage: '服务大面积中断',
  under_maintenance: '部分服务维护中',
  unknown: '整体状态未知',
});

/** 整体状态 → 横幅里的短标签（标题已经说了完整句子，胶囊里再放一遍会长到换行） */
const OVERALL_LABEL = Object.freeze({
  operational: '运行正常',
  degraded_performance: '性能下降',
  partial_outage: '部分中断',
  major_outage: '大面积中断',
  under_maintenance: '维护中',
  unknown: '状态未知',
});

/** 整体状态 → 一句解释。重复标题没意义，这里补的是「接下来会怎样」 */
const OVERALL_DESC = Object.freeze({
  operational: '全部已启用服务均按预期响应，当前没有进行中的事件。',
  degraded_performance: '部分服务响应变慢或吞吐下降，尚未影响可用性，我们正在持续观察。',
  partial_outage: '部分服务当前不可用，我们已介入处理，其余服务不受影响。',
  major_outage: '多数服务不可用，我们正在紧急处理，请关注下方的事件更新。',
  under_maintenance: '部分服务处于计划内维护窗口，维护完成后会自动恢复。',
  unknown: '暂时无法判断整体状态，请查看下方服务列表或稍后重试。',
});

/** 整体状态 → 图标名（取自 core/icons.js 的 ICON_NAMES，全部是已收录的 Lucide 形状） */
const OVERALL_ICON = Object.freeze({
  operational: 'check-circle',
  degraded_performance: 'gauge',
  partial_outage: 'alert-triangle',
  major_outage: 'x-circle',
  under_maintenance: 'wrench',
  unknown: 'circle-help',
});

/* ────────────────────────────── 模块状态 ────────────────────────────── */

/** @type {HTMLElement|null} */
let heroEl = null;

/** @type {null | {bannerIcon:HTMLElement, bannerText:HTMLElement, title:HTMLElement, subtitle:HTMLElement,
 *   updated:HTMLElement, updatedText:HTMLElement, countText:HTMLElement,
 *   uptimeItem:HTMLElement, uptimeValue:HTMLElement, uptimeLabel:HTMLElement, live:HTMLElement}} */
let refs = null;

/** @type {Array<() => void>} */
const unsubs = [];
let busBound = false;
let tickTimer = 0;
let freshTimer = 0;
let tickListening = false;
let addedHeroClass = false;

/** 上一次的时间戳，用来判断「这次是不是真的换了数据」，避免重复播报和重复闪动 */
let lastUpdatedAt = -1;
/** 上一次播报过的 phase:overall，读屏器只在状态真正变化时说话 */
let lastAnnounced = '';

/* ────────────────────────────── 小工具 ────────────────────────────── */

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

/** 取第一个有限数字；空串/null/NaN 都跳过（后端偶尔会用 null 表示「没采样」） */
function firstFinite(...values) {
  for (const value of values) {
    if (value === null || value === undefined || value === '') continue;
    const n = Number(value);
    if (Number.isFinite(n)) return n;
  }
  return null;
}

/** 时间戳只认正数：0 表示「未知」，不能让 new Date(0) 变成 1970 年 */
function toTimestamp(value) {
  const n = firstFinite(value);
  return n !== null && n > 0 ? n : 0;
}

/* ────────────────────────────── 数据归一 ────────────────────────────── */

function isSummaryLike(value) {
  return isObject(value) && (Array.isArray(value.groups) || typeof value.overall === 'string');
}

/**
 * 兼容三种写入方，避免「数据明明有、横幅却一直是加载中」：
 *   1) /status/summary 的 data 本体：{ overall, groups, updatedAt, ... }
 *   2) 数据层包装体：{ ok, data, fetchedAt, demo, error }（site/players.js 的风格）
 *   3) 其它模块顺手塞的 { summary: {...} }
 */
function pickPayload(input) {
  if (!isObject(input)) return null;
  for (const candidate of [input.data, input.summary, input]) {
    if (isSummaryLike(candidate)) return { raw: candidate, wrapper: input };
  }
  return null;
}

/**
 * 90 天可用率。
 * 契约里只有「组件级 uptime90d」，没有采样次数权重，因此按组件等权平均；
 * 缺数据的组件不参与平均——把「没采样」当成 0% 会把整体数字拖成一片红。
 */
function pickUptime(raw, components) {
  const declared = firstFinite(raw.uptime90d, isObject(raw.uptime) ? raw.uptime.ninety : undefined);
  if (declared !== null) return clamp(declared, 0, 100);

  let sum = 0;
  let counted = 0;
  for (const component of components) {
    const value = firstFinite(
      component.uptime90d,
      isObject(component.uptime) ? component.uptime.ninety : undefined,
    );
    if (value === null) continue;
    sum += value;
    counted += 1;
  }
  return counted > 0 ? clamp(sum / counted, 0, 100) : null;
}

/**
 * 把任意输入收敛成渲染需要的字段；无法识别时返回 null（由 toView 决定显示加载还是失败）。
 * @returns {null | {overall:string, updatedAt:number, componentCount:number, uptime:number|null, demo:boolean}}
 */
function normalizeSummary(input) {
  const picked = pickPayload(input);
  if (!picked) return null;

  const { raw, wrapper } = picked;

  const groups = Array.isArray(raw.groups) ? raw.groups.filter(isObject) : [];
  const components = [];
  for (const group of groups) {
    if (!Array.isArray(group.components)) continue;
    for (const component of group.components) {
      if (isObject(component)) components.push(component);
    }
  }
  const enabled = components.filter((component) => component.enabled !== false);

  // 只把契约内的枚举计入推导：缺 status 的组件不该让整站被判成「未知」
  const statuses = enabled.map((component) => component.status).filter((status) => STATUS_ENUM.has(status));
  const declared = STATUS_ENUM.has(raw.overall) ? raw.overall : null;
  const overall = declared || (statuses.length > 0 ? worstStatus(statuses) : 'unknown');

  return {
    overall,
    updatedAt: toTimestamp(raw.updatedAt) || toTimestamp(wrapper.fetchedAt) || toTimestamp(wrapper.at),
    componentCount: enabled.length,
    uptime: pickUptime(raw, enabled),
    demo: wrapper.demo === true,
  };
}

/* ────────────────────────────── 视图模型 ────────────────────────────── */

function loadingView() {
  return {
    phase: 'loading',
    overall: 'unknown',
    icon: 'loader-circle',
    label: '加载中',
    title: '正在获取整体状态',
    desc: '正在加载最新的服务状态数据…',
    updatedAt: 0,
    uptime: null,
    componentCount: 0,
  };
}

function errorView(message) {
  const text = typeof message === 'string' ? message.trim() : '';
  const detail = text ? `：${truncate(text, ERROR_DETAIL_MAX)}` : '';
  return {
    phase: 'error',
    overall: 'unknown',
    icon: 'wifi-off',
    label: '获取失败',
    title: '暂时无法获取整体状态',
    desc: `状态数据获取失败${detail}。稍后会自动重试。`,
    updatedAt: 0,
    uptime: null,
    componentCount: 0,
  };
}

function readyView(summary) {
  const { overall } = summary;

  // 一个组件都没有时不能照抄后端的 overall：没有任何探测对象还说「所有系统正常运行」是假绿，
  // 用户会把它当成「服务健康」的证据。宁可显式说明「暂无数据」。
  if (summary.componentCount === 0) {
    return {
      phase: 'ready',
      overall: 'unknown',
      icon: 'info',
      label: '暂无数据',
      title: '暂无状态数据',
      desc: '后端还没有上报任何组件状态，稍后再看看。',
      updatedAt: summary.updatedAt,
      uptime: null,
      componentCount: 0,
    };
  }

  return {
    phase: 'ready',
    overall,
    icon: OVERALL_ICON[overall] || OVERALL_ICON.unknown,
    label: OVERALL_LABEL[overall] || OVERALL_LABEL.unknown,
    title: OVERALL_TITLE[overall] || OVERALL_TITLE.unknown,
    desc: OVERALL_DESC[overall] || OVERALL_DESC.unknown,
    updatedAt: summary.updatedAt,
    uptime: summary.uptime,
    componentCount: summary.componentCount,
  };
}

function toView(input) {
  if (input === null || input === undefined) return loadingView();

  const summary = normalizeSummary(input);
  if (summary) return readyView(summary);

  if (isObject(input)) {
    const error = isObject(input.error) ? input.error : null;
    return errorView(error ? (error.message || error.code) : '');
  }
  return errorView('');
}

/* ────────────────────────────── 可用率分档 ────────────────────────────── */

/**
 * 与 docs/STATUS-MODEL.md §5 的柱条分档对齐，再映射到状态枚举，
 * 这样能直接复用 status.css 里 .metrics-grid__item[data-status] 的染色规则，不用另写颜色。
 */
function uptimeLevel(pct) {
  if (pct === null || !Number.isFinite(pct)) return 'unknown';
  if (pct >= 99.5) return 'operational';
  if (pct >= 98) return 'degraded_performance';
  if (pct >= 90) return 'partial_outage';
  return 'major_outage';
}

/* ────────────────────────────── 建 DOM（只建一次） ────────────────────────────── */

function matchesHero(el) {
  if (!el || typeof el !== 'object') return false;
  if (el.id === 'status-hero') return true;
  if (typeof el.matches !== 'function') return false;
  return el.matches(HERO_SELECTOR) || el.matches(HERO_FALLBACK_SELECTOR);
}

/**
 * 找到横幅宿主元素。
 * @param {{root?:HTMLElement, container?:HTMLElement, els?:HTMLElement[]}} [options]
 * @returns {HTMLElement|null}
 */
function resolveHero(options = {}) {
  const explicit = options.root || options.container || (Array.isArray(options.els) ? options.els[0] : null);
  if (explicit && typeof explicit.querySelector === 'function') {
    if (matchesHero(explicit)) return explicit;
    const inner = explicit.querySelector(HERO_SELECTOR) || explicit.querySelector(HERO_FALLBACK_SELECTOR);
    if (inner) return inner;
  }
  return document.querySelector(HERO_SELECTOR) || document.querySelector(HERO_FALLBACK_SELECTOR);
}

function buildHero(el) {
  // HTML 里的静态占位（骨架屏、写死的「所有系统正常」）由本模块接管，先清空再建
  clear(el);

  if (!el.classList.contains(HERO_CLASS)) {
    el.classList.add(HERO_CLASS);
    addedHeroClass = true;
  }

  const titleId = el.id ? `${el.id}-title` : 'status-hero-title';

  const bannerIcon = h('span', { 'data-role': 'banner-icon', 'aria-hidden': 'true' });
  const bannerText = h('span', { class: 'status-hero__banner-text' });
  const banner = h('div', { class: 'status-hero__banner' }, [bannerIcon, bannerText]);

  const title = h('h1', { class: 'status-hero__title', id: titleId });
  const subtitle = h('p', { class: 'status-hero__subtitle' });

  const updatedText = h('span', { 'data-role': 'updated-text' });
  const updated = h('time', { class: 'status-hero__updated' }, [icon('clock', { size: 14 }), updatedText]);

  const countText = h('span', { 'data-role': 'coverage' });
  const meta = h('div', { class: 'status-hero__meta' }, [updated, countText]);

  // 大数字复用 components/status 已有的 .metrics-grid 块：它本来就是「可用率数字」的容器，
  // 顺带把响应式（<768 两列、<480 单列）和 data-status 染色一起拿到，不用新造 CSS 类。
  const uptimeValue = h('span', { class: 'metrics-grid__value', text: UPTIME_EMPTY });
  const uptimeLabel = h('span', { class: 'metrics-grid__label', text: UPTIME_LABEL });
  const uptimeItem = h('div', {
    class: 'metrics-grid__item',
    'data-role': 'uptime',
    'data-status': 'unknown',
  }, [uptimeValue, uptimeLabel]);
  const uptimeGrid = h('div', { class: 'metrics-grid', 'data-role': 'uptime-grid' }, [uptimeItem]);

  // 唯一播报区：整块横幅挂 aria-live 会在每次轮询后把标题重念一遍
  const live = h('p', { class: 'sr-only', 'aria-live': 'polite', 'aria-atomic': 'true' });

  el.setAttribute('aria-labelledby', titleId);
  el.setAttribute('aria-busy', 'true');
  el.dataset.status = 'unknown';

  el.appendChild(banner);
  el.appendChild(title);
  el.appendChild(subtitle);
  el.appendChild(meta);
  el.appendChild(uptimeGrid);
  el.appendChild(live);

  refs = {
    bannerIcon,
    bannerText,
    title,
    subtitle,
    updated,
    updatedText,
    countText,
    uptimeItem,
    uptimeValue,
    uptimeLabel,
    live,
  };
}

/* ────────────────────────────── 绘制 ────────────────────────────── */

/** 图标名没变就不重建 svg：每次轮询都换节点会白掉一帧，也会让图标重新播放入场 */
function setBannerIcon(name) {
  const holder = refs && refs.bannerIcon;
  if (!holder || holder.dataset.icon === name) return;
  holder.dataset.icon = name;
  clear(holder);
  holder.appendChild(icon(name, { size: 16 }));
}

function paintUpdated(updatedAt) {
  lastUpdatedAt = updatedAt;
  if (!refs) return;

  if (!updatedAt) {
    setText(refs.updatedText, '更新时间未知');
    refs.updated.removeAttribute('datetime');
    refs.updated.removeAttribute('title');
    return;
  }

  setText(refs.updatedText, `更新于 ${relative(updatedAt)}`);
  const iso = new Date(updatedAt).toISOString();
  if (refs.updated.getAttribute('datetime') !== iso) refs.updated.setAttribute('datetime', iso);
  refs.updated.setAttribute('title', `最后更新于 ${dateTime(updatedAt)}`);
}

/** 数据刚刷新时闪一下（status.css 的 .status-hero__updated.is-fresh），让用户确信是新的 */
function flashUpdated() {
  const el = refs && refs.updated;
  if (!el) return;
  el.classList.remove('is-fresh');
  // 连续两次更新要重放同一个动画：读一次 offsetWidth 强制重排，让浏览器重新开始算动画
  void el.offsetWidth;
  el.classList.add('is-fresh');
  if (freshTimer) clearTimeout(freshTimer);
  freshTimer = setTimeout(() => {
    freshTimer = 0;
    if (refs) refs.updated.classList.remove('is-fresh');
  }, FRESH_HOLD_MS);
}

function announce(view) {
  if (!refs || !refs.live) return;
  const key = `${view.phase}:${view.overall}`;
  if (key === lastAnnounced) return;
  lastAnnounced = key;

  if (view.phase === 'ready') setText(refs.live, `整体状态：${view.title}`);
  else if (view.phase === 'error') setText(refs.live, '状态数据获取失败');
  else setText(refs.live, '正在获取整体状态');
}

function paint(view) {
  if (!heroEl || !refs) return;

  // data-status 驱动 --st / --st-soft：横幅底色、左侧状态条、胶囊颜色全靠它
  heroEl.dataset.status = view.overall;
  if (view.phase === 'loading') heroEl.setAttribute('aria-busy', 'true');
  else heroEl.removeAttribute('aria-busy');

  setBannerIcon(view.icon);
  setText(refs.bannerText, view.label);
  setText(refs.title, view.title);
  setText(refs.subtitle, view.desc);

  const changed = view.updatedAt !== lastUpdatedAt;
  paintUpdated(view.updatedAt);
  if (view.phase === 'ready' && changed && view.updatedAt > 0) flashUpdated();

  const pct = view.uptime;
  setText(refs.uptimeValue, pct === null || !Number.isFinite(pct) ? UPTIME_EMPTY : uptime(pct));
  refs.uptimeItem.dataset.status = uptimeLevel(pct);
  setText(refs.uptimeLabel, UPTIME_LABEL);

  setText(
    refs.countText,
    view.phase === 'ready' && view.componentCount > 0 ? `覆盖 ${view.componentCount} 个组件` : '',
  );

  announce(view);
}

/* ────────────────────────────── 相对时间自刷新 ────────────────────────────── */

function stopTickTimer() {
  if (tickTimer) clearInterval(tickTimer);
  tickTimer = 0;
}

function startTickTimer() {
  stopTickTimer();
  tickTimer = setInterval(() => {
    // 只重算「更新于 N 分钟前」这一句，其余 DOM 不动
    if (refs) paintUpdated(lastUpdatedAt);
  }, RELATIVE_TICK_MS);
}

function onTickVisibility() {
  if (document.hidden) {
    stopTickTimer();
    return;
  }
  // 回到前台先把「3 分钟前」刷新掉，再恢复 30s 一跳
  paintUpdated(lastUpdatedAt);
  startTickTimer();
}

function startTick() {
  if (tickListening) return;
  tickListening = true;
  document.addEventListener('visibilitychange', onTickVisibility);
  startTickTimer();
}

function stopTick() {
  stopTickTimer();
  if (!tickListening) return;
  tickListening = false;
  document.removeEventListener('visibilitychange', onTickVisibility);
}

/* ────────────────────────────── 订阅 ────────────────────────────── */

function bindBus() {
  if (busBound) return;
  busBound = true;
  unsubs.push(bus.on(EVT.STATUS_UPDATED, (payload) => {
    // payload 缺省时回落到 store.status：有些模块只写 store 不带数据
    renderOverview(payload === undefined ? store.get('status') : payload);
  }));
}

/* ────────────────────────────── 公开 API ────────────────────────────── */

function controller() {
  return {
    id: 'status-hero',
    el: () => heroEl,
    render: renderOverview,
    destroy: destroyOverview,
  };
}

/**
 * 接管 #status-hero 并渲染整体状态横幅。
 * 幂等：重复调用不会重复建 DOM、不会重复订阅。
 *
 * @param {{root?:HTMLElement, container?:HTMLElement, els?:HTMLElement[], data?:any}} [options]
 *   root/container/els：显式容器（状态页 app 的区块上下文）；省略时自动找 #status-hero；
 *   data：初始数据；不传则回落到 store.status。
 * @returns {null | {id:string, el:() => HTMLElement|null, render: Function, destroy: Function}}
 *   找不到容器时返回 null（页面可能没有这一区块，不应因此抛错中断其它模块）
 */
export function initOverview(options = {}) {
  if (typeof document === 'undefined') return null;

  const el = resolveHero(options);
  if (!el) {
    overviewLog.warn('未找到整体状态横幅容器（#status-hero 或 [data-role="status-hero"]），横幅未渲染');
    return null;
  }

  if (heroEl === el && refs) return controller();

  destroyOverview();
  heroEl = el;
  buildHero(el);
  bindBus();
  startTick();

  renderOverview('data' in options ? options.data : store.get('status'));
  return controller();
}

/**
 * 用一份 /status/summary 数据局部更新横幅（不重建 DOM）。
 * 也可以在没调用 initOverview 的情况下直接调用：会自动找到容器并建好。
 *
 * @param {any} [data] 省略时读 store.status；显式传 null 表示「回到加载中」
 * @returns {null | Object} 本次渲染的视图模型（调试/测试用）
 */
export function renderOverview(data = store.get('status')) {
  if (typeof document === 'undefined') return null;

  if (!heroEl || !heroEl.isConnected) {
    const el = resolveHero({});
    if (!el) {
      overviewLog.warn('未找到整体状态横幅容器（#status-hero 或 [data-role="status-hero"]），横幅未渲染');
      return null;
    }
    heroEl = el;
    buildHero(el);
    bindBus();
    startTick();
  }

  const view = toView(data);
  paint(view);
  return view;
}

/** 卸载：退订、停表、清掉自己建的内容（宿主元素本身留给页面，不由本模块移除） */
export function destroyOverview() {
  for (const off of unsubs.splice(0)) {
    try {
      off();
    } catch {
      /* 退订失败不应阻断清理流程 */
    }
  }
  busBound = false;

  stopTick();
  if (freshTimer) {
    clearTimeout(freshTimer);
    freshTimer = 0;
  }

  if (heroEl) {
    if (refs) refs.updated.classList.remove('is-fresh');
    clear(heroEl);
    heroEl.removeAttribute('aria-busy');
    heroEl.removeAttribute('aria-labelledby');
    heroEl.removeAttribute('data-status');
    if (addedHeroClass) heroEl.classList.remove(HERO_CLASS);
  }

  heroEl = null;
  refs = null;
  addedHeroClass = false;
  lastUpdatedAt = -1;
  lastAnnounced = '';
}

export default { initOverview, renderOverview, destroyOverview };
