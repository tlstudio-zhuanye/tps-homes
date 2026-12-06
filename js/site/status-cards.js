// @module site/status-cards
// @depends core/dom,core/bus,core/format,core/log,core/utils,site/players
//
// 官网首页的 3 张线路状态卡（美国 CN2 GIA / 移动线路 / 京东云 BGP）。
//
// 标记契约来自 assets/css/site.css §8，本文件只负责「填内容」：
//   .status-cards > .status-card[data-status] >
//     __head(__title + __badge) / __metrics(.status-metric) / __foot
// 布局、配色、响应式（<768 单列 → 2 → 3 列）全部在 CSS 里，JS 不写颜色。
//
// 为什么「局部更新」而不是整块重建：轮询 30s 一次，重建会让 3 张卡同时闪、丢焦点、
// 丢文本选择，骨架屏也来不及过渡。所以卡片 DOM 只创建一次，之后只改 textContent、
// 属性；唯一的节点替换是脚注里「查看详情 ⇄ 重试」的显隐切换。

import { h, clear, setText } from '../core/dom.js';
import { bus, EVT } from '../core/bus.js';
import { latency, latencyLevel, relative, timeHm, truncate } from '../core/format.js';
import { log } from '../core/log.js';
import { PLAYER_NODES, destroyPlayers, getPlayers, initPlayers, refreshPlayers } from './players.js';

/* ────────────────────────────── 常量 ────────────────────────────── */

/** 超过这个时长还拿不到数据就停止转骨架屏：闸机失败时不能让用户对着 3 个灰条等下去 */
const LOADING_TIMEOUT_MS = 12000;
const STATUS_PAGE_HREF = '/status/';

/** 4 个徽章态（任务契约） */
const BADGE_TEXT = Object.freeze({
  loading: '加载中',
  online: '在线',
  offline: '离线',
  error: '获取失败',
});

/** 卡片态 → docs/STATUS-MODEL.md §1 的状态枚举（颜色由 CSS 的 [data-status] 映射） */
const STATE_TO_STATUS = Object.freeze({
  loading: 'unknown',
  online: 'operational',
  offline: 'major_outage',
  error: 'unknown',
});

const KIND_TEXT = Object.freeze({ java: 'Java', bedrock: '基岩版' });

/** 骨架条宽度：按各列常见文本长度取，避免加载时整行灰块宽度跳动 */
const SKELETON_WIDTH = Object.freeze({
  latency: '3.4em',
  version: '5em',
  players: '4.2em',
});

/**
 * 把 <button> 还原成文字链接外观（纯布局/排版属性，不含任何颜色；
 * 颜色、下划线、focus-visible 焦点环仍由 .status-card__link 提供）。
 * 这样做是为了不额外注入 <style>，避免和 site.css 抢同一批选择器。
 */
const UNBUTTON_STYLE = Object.freeze({
  background: 'none',
  border: '0',
  padding: '0',
  margin: '0',
  fontFamily: 'inherit',
  fontSize: 'inherit',
  lineHeight: 'inherit',
  cursor: 'pointer',
});

/* ────────────────────────────── 模块状态 ────────────────────────────── */

/** @type {HTMLElement|null} */
let containerEl = null;
/** @type {HTMLElement|null} 唯一的读屏播报区：3 张卡各自 aria-live 会吵成一团 */
let liveEl = null;
let loadingTimer = 0;
let loaded = false;
let addedLabel = false;
/** @type {Map<string, {rosterNode:Object, root:HTMLElement, els:Object}>} */
const cards = new Map();
/** @type {Array<() => void>} */
const unsubs = [];
let activeController = null;
/** 轮询的持有者：'self' 表示本模块启动了轮询，destroy 时才有权把它停掉 */
let pollingOwnedBy = null;

/* ────────────────────────────── 小工具 ────────────────────────────── */

function metricRow(label, valueEl) {
  return h('li', { class: 'status-metric' }, [
    h('span', { class: 'status-metric__label', text: label }),
    valueEl,
  ]);
}

/**
 * 往一个槽位里写文本或骨架条。只动这个槽位的子节点，卡片其余部分保持原样。
 * @param {HTMLElement} el
 * @param {string} baseClass
 * @param {{text?:string, className?:string, skeleton?:string}} [opts]
 */
function setSlot(el, baseClass, { text = '', className = '', skeleton = '' } = {}) {
  // setAttribute 而非 className：传入 SVG 节点时 className 是只读的（会抛 TypeError）
  el.setAttribute('class', className ? `${baseClass} ${className}` : baseClass);
  clear(el);
  if (skeleton) {
    el.appendChild(h('span', {
      class: 'skeleton skeleton-text',
      'aria-hidden': 'true',
      // 骨架条是纯装饰：读屏靠 .sr-only 播报区，不靠这根灰条
      style: { display: 'inline-block', width: skeleton, verticalAlign: 'middle' },
    }));
    return;
  }
  el.textContent = text;
}

/** 延迟染色：good/fair 用成功色，poor 警告色，bad 危险色（映射见 site.css §8） */
function latencyTone(node) {
  if (!node || !node.online || node.latencyMs === null || node.latencyMs === undefined) return '';
  const level = latencyLevel(node.latencyMs);
  if (level === 'poor') return 'is-warn';
  if (level === 'bad') return 'is-bad';
  if (level === 'good' || level === 'fair') return 'is-good';
  return '';
}

function playersText(node) {
  if (!node || node.playersOnline === null || node.playersOnline === undefined) return '—';
  return `${node.playersOnline} 人`;
}

function toIso(ts) {
  return ts ? new Date(ts).toISOString() : '';
}

/* ────────────────────────────── 卡片 ────────────────────────────── */

function createCard(rosterNode) {
  const titleId = `status-card-${rosterNode.id}-title`;

  const title = h('h3', { class: 'status-card__title', id: titleId, text: rosterNode.name });
  const badge = h('span', { class: 'status-card__badge', text: BADGE_TEXT.loading });
  const head = h('div', { class: 'status-card__head' }, [title, badge]);

  const kindValue = h('span', { class: 'status-metric__value', text: KIND_TEXT[rosterNode.kind] || KIND_TEXT.java });
  const latencyValue = h('span', { class: 'status-metric__value' });
  const versionValue = h('span', { class: 'status-metric__value' });
  const playersValue = h('span', { class: 'status-metric__value' });

  const metrics = h('ul', { class: 'status-card__metrics' }, [
    metricRow('类型', kindValue),
    metricRow('延迟', latencyValue),
    metricRow('版本', versionValue),
    metricRow('在线玩家', playersValue),
  ]);

  const footTime = h('time', { class: 'status-card__time', text: '正在获取…' });
  const link = h('a', { class: 'status-card__link', href: STATUS_PAGE_HREF, text: '查看详情' });
  const retry = h('button', {
    class: 'status-card__link',
    type: 'button',
    text: '重试',
    'aria-label': `重新获取${rosterNode.name}的状态`,
    style: UNBUTTON_STYLE,
  });
  retry.hidden = true;
  retry.addEventListener('click', () => {
    if (retry.disabled) return;
    retry.disabled = true;
    retry.setAttribute('aria-busy', 'true');
    setText(liveEl, `正在重新获取${rosterNode.name}的状态`);
    const done = () => {
      retry.disabled = false;
      retry.removeAttribute('aria-busy');
    };
    // refreshPlayers 内部已吞掉所有失败（写进 store + 广播），这里只需复位按钮
    refreshPlayers({ force: true }).then(done, done);
  });

  const action = h('span', { class: 'status-card__action' }, [link, retry]);
  const foot = h('div', { class: 'status-card__foot' }, [footTime, action]);

  const root = h('article', {
    // card-hover 来自 components.css：hover 时 translateY(-2px) 抬升 + 阴影加深，
    // 并且已经在 @media (hover:none) / prefers-reduced-motion 里做了降级
    class: 'status-card card-hover',
    'data-node-id': rosterNode.id,
    'data-state': 'loading',
    'data-status': STATE_TO_STATUS.loading,
    'aria-labelledby': titleId,
    'aria-busy': 'true',
  }, [head, metrics, foot]);

  return {
    rosterNode,
    root,
    els: {
      badge,
      latencyValue,
      versionValue,
      playersValue,
      footTime,
      link,
      retry,
    },
  };
}

/**
 * 把一份视图状态写进已存在的卡片。
 * @param {{rosterNode:Object, root:HTMLElement, els:Object}} card
 * @param {{state:'loading'|'online'|'offline'|'error', node?:Object|null, demo?:boolean,
 *   fetchedAt?:number, reason?:string, error?:{code:string,message:string}|null}} view
 */
function applyView(card, view) {
  const { root, els } = card;
  const state = view.state;
  const node = view.node || null;
  const loading = state === 'loading';

  root.dataset.state = state;
  root.dataset.status = STATE_TO_STATUS[state] || 'unknown';
  if (loading) root.setAttribute('aria-busy', 'true');
  else root.removeAttribute('aria-busy');

  // 徽章：错误态与加载态不挂 data-status，让 CSS 回落到 --status-unknown 的灰
  els.badge.textContent = BADGE_TEXT[state] || BADGE_TEXT.loading;
  if (loading || state === 'error') els.badge.removeAttribute('data-status');
  else els.badge.setAttribute('data-status', STATE_TO_STATUS[state]);

  /* ---------- 指标行 ---------- */
  if (loading) {
    setSlot(els.latencyValue, 'status-metric__value', { skeleton: SKELETON_WIDTH.latency });
    setSlot(els.versionValue, 'status-metric__value', { skeleton: SKELETON_WIDTH.version });
    setSlot(els.playersValue, 'status-metric__value', { skeleton: SKELETON_WIDTH.players });
  } else {
    setSlot(els.latencyValue, 'status-metric__value', {
      text: node ? latency(node.latencyMs) : '—',
      className: latencyTone(node),
    });

    const version = node && node.version ? node.version : '';
    setSlot(els.versionValue, 'status-metric__value', { text: version ? truncate(version, 20) : '—' });
    if (version) els.versionValue.setAttribute('title', version);
    else els.versionValue.removeAttribute('title');

    setSlot(els.playersValue, 'status-metric__value', { text: playersText(node) });
  }

  /* ---------- 脚注：数据新鲜度 + 动作 ---------- */
  let footText = '';
  let footTitle = '';
  let footIso = '';

  if (loading) {
    footText = '正在获取…';
  } else if (view.demo) {
    footText = '离线快照 · 后端不可达';
    footTitle = '当前展示的是本地离线快照，不是实时在线人数';
  } else if (state === 'error') {
    // 有数据但没时间戳（例如别的模块直接塞了原始 API 包）时，别谎报「暂无数据」
    footText = view.fetchedAt
      ? `数据时间 ${timeHm(view.fetchedAt)}`
      : (node ? '数据时间未知' : '暂无数据');
    footTitle = view.reason || (view.error && view.error.message) || '获取失败';
    footIso = toIso(view.fetchedAt);
  } else {
    footText = `更新于 ${relative(view.fetchedAt || Date.now())}`;
    footIso = toIso(view.fetchedAt);
  }

  setText(els.footTime, footText);
  if (footIso) els.footTime.setAttribute('datetime', footIso);
  else els.footTime.removeAttribute('datetime');
  if (footTitle) els.footTime.setAttribute('title', footTitle);
  else els.footTime.removeAttribute('title');

  // 错误态优先给「重试」，其余给「查看详情」：同一时刻只暴露一个可聚焦动作，Tab 序不膨胀
  els.link.hidden = state === 'error';
  els.retry.hidden = state !== 'error';
}

/* ────────────────────────────── 视图解析 ────────────────────────────── */

/**
 * 兼容两种数据写入方：
 *   1. site/players.js 的归一结构（带 ok / byId / fetchedAt / stale / demo）；
 *   2. 其它模块（如 site/app.js 的数据层）直接把原始 API 包写进 store.players 的情形
 *      —— 那种包只有 { nodes, totalOnline }，没有 ok/byId。
 * 不兼容的后果很实际：拿到原始包时若按 ok===false 判定，3 张卡会集体显示「获取失败」。
 */
function normalizeInput(players) {
  if (!players || typeof players !== 'object') return null;
  const nodes = Array.isArray(players.nodes) ? players.nodes : [];
  const byId = players.byId && typeof players.byId === 'object' ? players.byId : buildLookup(nodes);
  return {
    nodes,
    byId,
    // 只有显式 ok:false 才算失败；缺字段的原始包按成功处理（数据确实在 nodes 里）
    ok: players.ok !== false,
    stale: players.stale === true,
    demo: players.demo === true,
    fetchedAt: Number(players.fetchedAt) || 0,
    totalOnline: Number(players.totalOnline) || 0,
    error: players.error || null,
  };
}

/** 原始包没有 byId 时现建一份：id / name 都能命中，避免后端换 slug 后卡片空白 */
function buildLookup(nodes) {
  const out = Object.create(null);
  for (const node of nodes) {
    if (!node || typeof node !== 'object') continue;
    if (node.rosterId) out[node.rosterId] = node;
    if (node.id) out[node.id] = node;
    if (node.name) out[node.name] = node;
  }
  return out;
}

function resolveView(rosterNode, data) {
  if (!data) return { state: 'loading' };

  const hit = data.byId[rosterNode.id] || data.byId[rosterNode.name] || null;

  if (data.demo) {
    // 离线快照：徽章按节点自身状态，脚注必须标明「离线快照」，不能让假数字冒充真实人数
    return hit
      ? { state: hit.online ? 'online' : 'offline', node: hit, demo: true, fetchedAt: data.fetchedAt }
      : { state: 'error', reason: '离线快照缺少该节点', fetchedAt: 0 };
  }

  if (data.ok) {
    return hit
      ? { state: hit.online ? 'online' : 'offline', node: hit, fetchedAt: data.fetchedAt }
      : { state: 'error', reason: '服务端未返回该节点', fetchedAt: data.fetchedAt };
  }

  // 失败：有旧数据就是 stale-while-error，保留数字并标注数据时间；没有就只显示失败
  return {
    state: 'error',
    node: hit,
    error: data.error,
    fetchedAt: hit ? data.fetchedAt : 0,
  };
}

/* ────────────────────────────── 渲染 ────────────────────────────── */

function renderAll(players) {
  const data = normalizeInput(players);
  for (const card of cards.values()) {
    applyView(card, resolveView(card.rosterNode, data));
  }
  announce(data);
}

/** 只播报一句汇总：3 张卡各自 aria-live 会在每次轮询后连念 3 遍 */
function announce(data) {
  if (!liveEl) return;
  let text;
  if (!data) {
    text = '正在获取服务器节点状态';
  } else if (data.demo) {
    text = `离线快照：${data.nodes.length} 个节点，共 ${data.totalOnline} 人在线`;
  } else if (data.ok) {
    text = `服务器节点状态已更新：${data.nodes.length} 个节点，共 ${data.totalOnline} 人在线`;
  } else {
    text = data.stale
      ? '服务器节点状态获取失败，当前显示的是上一次的数据'
      : '服务器节点状态获取失败，可点击卡片上的重试';
  }
  setText(liveEl, text);
}

function clearLoadingTimer() {
  if (!loadingTimer) return;
  clearTimeout(loadingTimer);
  loadingTimer = 0;
}

/** 首屏保护：闸机卡住时别让骨架屏一直转下去 */
function armLoadingTimer() {
  clearLoadingTimer();
  loadingTimer = setTimeout(() => {
    loadingTimer = 0;
    if (!loaded || getPlayers()) return;
    const reason = '安全校验未完成或网络不可达';
    for (const card of cards.values()) applyView(card, { state: 'error', reason, fetchedAt: 0 });
    setText(liveEl, '服务器节点状态获取失败，可点击卡片上的重试');
    // 超时说明轮询链没把数据带回来（闸机卡住、页面一直隐藏等），
    // 这里补一次强制刷新，让「重试」按钮真的能自救
    void refreshPlayers({ force: true });
  }, LOADING_TIMEOUT_MS);
}

/* ────────────────────────────── 公开 API ────────────────────────────── */

/**
 * 从区块上下文给的根元素里挑出真正的卡片网格。
 * root 本身就是 .status-cards 时直接用；否则往里找一层。
 * @returns {HTMLElement|null}
 */
function pickGrid(el) {
  if (!el || typeof el.querySelector !== 'function') return null;
  if (typeof el.matches === 'function' && el.matches('.status-cards')) return el;
  return el.querySelector('.status-cards') || el.querySelector('[data-role="status-cards"]') || null;
}

/**
 * 渲染并接管首页状态卡。
 * @param {{container?:HTMLElement, root?:HTMLElement, autostart?:boolean}} [options]
 *   container/root：显式容器（site/app.js 的区块上下文里叫 root）；
 *   省略时自动找 `[data-role="status-cards"]` 或 `.status-cards`；
 *   autostart=false 时只渲染，不启动轮询（由页面自己调 initPlayers）。
 * @returns {null|{id:string, el:()=>HTMLElement|null, refresh:()=>Promise<Object>, render:()=>void, destroy:()=>void}}
 *   找不到容器时返回 null（首页可能没有这一区块，不应因此抛错中断其他模块）
 */
export function initStatusCards(options = {}) {
  if (typeof document === 'undefined') return null;
  if (loaded) return activeController;

  // app.js 的区块上下文把命中的元素放在 ctx.els / ctx.root，这里一并接受：
  // 命中的可能是整块 section，真正要接管的是里面的 .status-cards 网格。
  let target = null;
  for (const candidate of [options.container, options.root, Array.isArray(options.els) ? options.els[0] : null]) {
    target = pickGrid(candidate);
    if (target) break;
  }
  // 显式传了容器但里面没有 .status-cards：尊重调用方意图，直接把它当网格用
  if (!target && options.container && typeof options.container.appendChild === 'function') {
    target = options.container;
  }
  if (!target) {
    target = document.querySelector('[data-role="status-cards"]') || document.querySelector('.status-cards');
  }

  if (!target) {
    log.warn('未找到状态卡容器（.status-cards 或 [data-role="status-cards"]），首页状态卡未渲染');
    return null;
  }

  containerEl = target;
  if (!containerEl.hasAttribute('aria-label')) {
    containerEl.setAttribute('aria-label', 'Minecraft 服务器节点状态');
    addedLabel = true;
  }

  // 容器内容由本模块全权负责：清掉 HTML 里的占位节点，再按花名册顺序建 3 张卡
  clear(containerEl);
  for (const rosterNode of PLAYER_NODES) {
    const card = createCard(rosterNode);
    cards.set(rosterNode.id, card);
    containerEl.appendChild(card.root);
  }

  liveEl = h('p', { class: 'sr-only', 'aria-live': 'polite', 'aria-atomic': 'true' });
  containerEl.appendChild(liveEl);

  unsubs.push(bus.on(EVT.PLAYERS_UPDATED, (payload) => {
    clearLoadingTimer();
    renderAll(payload || getPlayers());
  }));

  const snapshot = getPlayers();
  renderAll(snapshot);
  if (!snapshot) armLoadingTimer();

  // 组件自带轮询：initPlayers 幂等，页面（index.js / app.js）若已启动过不会重复排定时器。
  // 记下「轮询是我起的」，卸载时只停自己起的那个，避免把页面的轮询一起关掉。
  if (options.autostart !== false) {
    initPlayers();
    pollingOwnedBy = 'self';
  }

  loaded = true;
  activeController = {
    id: 'status',
    el: () => containerEl,
    refresh: () => refreshPlayers({ force: true }),
    render: () => renderAll(getPlayers()),
    destroy: destroyStatusCards,
  };
  return activeController;
}

/** 卸载：退订、停表、移除自己创建的节点（不碰容器以外的 DOM） */
export function destroyStatusCards() {
  clearLoadingTimer();

  for (const off of unsubs.splice(0)) {
    try { off(); } catch { /* 退订失败不应阻断清理流程 */ }
  }

  for (const card of cards.values()) card.root.remove();
  cards.clear();

  if (liveEl) {
    liveEl.remove();
    liveEl = null;
  }

  if (pollingOwnedBy === 'self') {
    destroyPlayers();
    pollingOwnedBy = null;
  }

  if (containerEl && addedLabel) containerEl.removeAttribute('aria-label');
  addedLabel = false;
  containerEl = null;
  loaded = false;
  activeController = null;
}

/**
 * site/app.js 区块加载器的入口约定（BLOCK_DEFS 里 id='status'，调用 init(ctx)）。
 * ctx 里只用到 root / els：卡片网格由本模块全权渲染。
 */
export function init(ctx = {}) {
  return initStatusCards({
    container: ctx.container,
    root: ctx.root,
    els: ctx.els,
  });
}

/** 区块刷新入口：window.XINGHE.app.refresh() 会调它 */
export function refresh() {
  return refreshPlayers({ force: true });
}

export default { initStatusCards, destroyStatusCards, init, refresh };
