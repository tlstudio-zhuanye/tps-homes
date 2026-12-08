// @module site/players
// @depends core/config,core/api,core/bus,core/store,core/log,core/utils
//
// Minecraft 节点在线状态（docs/API.md §2.6）：拉取 → 归一 → 写 store.players → 广播
// EVT.PLAYERS_UPDATED。官网首页状态卡（site/status-cards.js）消费这一份数据。
//
// 为什么这样写：
//  1. 轮询用「一次性 setTimeout 链」而不是 setInterval：setInterval 在页面隐藏后照跑，
//     上一次请求没回来时还会叠加请求；而这里要的语义是「上一次结束之后再等 30s」。
//  2. 失败不丢数据（stale-while-error）：请求失败时保留上一次的 nodes，只把 error/stale
//     写进 store，UI 才能同时显示旧数字与数据时间。
//  3. 结果按 epoch 丢弃：手动重试、回到前台都会并发触发 refresh，晚回来的旧请求不能覆盖
//     新数据，否则界面会「倒着更新」。
//  4. GATE_NOT_READY 不算失败：那只是 key 还没拿到，等 GATE_READY 再拉一次即可，
//     否则首页会先闪一下「获取失败」再变回「在线」。

import { config } from '../core/config.js';
import { api } from '../core/api.js';
import { bus, EVT } from '../core/bus.js';
import { store } from '../core/store.js';
import { log } from '../core/log.js';
import { sleep, mulberry32 } from '../core/utils.js';

const playersLog = log.child('players');

/* ────────────────────────────── 常量 ────────────────────────────── */

/** 首次失败后最多再试 3 次（任务契约：指数退避，最多 3 次） */
const RETRY_LIMIT = 3;
const BACKOFF_BASE_MS = 800;
const BACKOFF_MAX_MS = 8000;
/** 抖动：多个标签页同时重试时错开，避免形成同相位的尖峰 */
const BACKOFF_JITTER = 0.25;
/** 轮询下限：防止部署时把 playersMs 配成 0 导致刷爆限流（API.md §7 是 300 次/分钟/IP） */
const MIN_INTERVAL_MS = 5000;
const DEFAULT_INTERVAL_MS = 30000;
const DAY_MS = 86400000;

/** 离线快照（docs/STATUS-MODEL.md §8）用的固定版本号与容量上限 */
const DEMO_VERSION = 'Velocity 1.7.2-26.2';
const DEMO_PLAYERS_MAX = 2026;

/* ────────────────────────────── 节点花名册 ────────────────────────────── */

/**
 * 官网首页固定展示的 3 条 Java 接入线路（对应 components.json 的 mc-cn2 / mc-edge / mc-jd）。
 *
 * aliases 存在的原因：组件 slug 契约以 components.json 为准，这里按「id → aliases → name」
 * 三级匹配，后端换 slug 时卡片不会集体变成「获取失败」。
 */
export const PLAYER_NODES = Object.freeze([
  Object.freeze({
    id: 'mc-cn2',
    name: '美国 CN2 GIA',
    region: '美国',
    kind: 'java',
    aliases: Object.freeze(['cn2', 'cn2gia', 'cn2-gia', 'us', 'usa', '美国']),
  }),
  Object.freeze({
    id: 'mc-edge',
    name: '移动线路',
    region: '移动',
    kind: 'java',
    aliases: Object.freeze(['edge', 'cmcc', 'mobile', 'edgeofcd', '移动']),
  }),
  Object.freeze({
    id: 'mc-jd',
    name: '京东云 BGP',
    region: '京东云',
    kind: 'java',
    aliases: Object.freeze(['jd', 'jdcloud', 'bgp', '京东云']),
  }),
]);

/** alias/name → 花名册 id。一次构建，多次匹配（轮询 30s 一次，没必要每次重建） */
const ROSTER_INDEX = buildRosterIndex();

function buildRosterIndex() {
  const map = new Map();
  for (const node of PLAYER_NODES) {
    for (const key of [node.id, node.name, ...node.aliases]) {
      const k = normalizeKey(key);
      // 先写入者优先：id 与 name 排在 aliases 前面，避免别名抢走正式 slug
      if (k && !map.has(k)) map.set(k, node.id);
    }
  }
  return map;
}

/* ────────────────────────────── 工具 ────────────────────────────── */

function normalizeKey(value) {
  return String(value ?? '')
    .trim()
    .toLowerCase()
    .replace(/[\s_]+/g, '-');
}

/** 非负整数；非法值返回 null，让 UI 能区分「0 人」与「没有数据」 */
function toCount(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.trunc(n);
}

function toLatency(value) {
  if (value === null || value === undefined || value === '') return null;
  const n = Number(value);
  if (!Number.isFinite(n) || n < 0) return null;
  return Math.round(n);
}

function makeError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function isHidden() {
  return typeof document !== 'undefined' && document.hidden === true;
}

/** 归一单个节点；缺 id 的脏数据直接丢弃（否则卡片会挂到一个不存在的 key 上） */
function normalizeNode(raw) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim() : '';
  if (!id) return null;

  const online = raw.online === true;
  return {
    id,
    rosterId: null,
    name: typeof raw.name === 'string' && raw.name.trim() ? raw.name.trim() : id,
    online,
    playersOnline: toCount(raw.playersOnline),
    playersMax: toCount(raw.playersMax),
    version: typeof raw.version === 'string' ? raw.version.trim() : '',
    motd: typeof raw.motd === 'string' ? raw.motd : '',
    latencyMs: toLatency(raw.latencyMs),
    // 只接受内联图：服务端若给出外链，会被浏览器当成第三方图片去加载（隐私 + 失败风险）
    icon: typeof raw.icon === 'string' && raw.icon.startsWith('data:image/') ? raw.icon : '',
    checkedAt: Number.isFinite(Number(raw.checkedAt)) ? Number(raw.checkedAt) : 0,
    // 与 docs/STATUS-MODEL.md §1 的枚举对齐，状态页/状态卡共用同一套颜色映射
    status: online ? 'operational' : 'major_outage',
  };
}

/**
 * 把服务端 nodes 归一成「花名册顺序 + 未知节点追加」的结构。
 * 不静默丢弃未知节点：后端多配一个节点时，诊断信息比"看起来正常"更有价值。
 */
function composeNodes(rawNodes) {
  const matched = new Map();
  const extras = [];

  for (const raw of rawNodes) {
    const node = normalizeNode(raw);
    if (!node) continue;
    const rosterId = ROSTER_INDEX.get(normalizeKey(node.id))
      || ROSTER_INDEX.get(normalizeKey(node.name))
      || null;

    if (!rosterId) {
      extras.push(node);
      continue;
    }
    // 同一节点重复出现时保留「在线」的那条：顺序不该决定展示结果
    const prev = matched.get(rosterId);
    if (prev && (prev.online || !node.online)) continue;
    matched.set(rosterId, { ...node, rosterId });
  }

  const list = [];
  for (const rosterNode of PLAYER_NODES) {
    const hit = matched.get(rosterNode.id);
    if (hit) list.push(hit);
  }
  list.push(...extras);

  return { list, byId: indexById(list), extras };
}

function indexById(list) {
  const out = Object.create(null);
  for (const node of list) out[node.rosterId || node.id] = node;
  return out;
}

function sumOnline(list) {
  let total = 0;
  for (const node of list) {
    if (node.online && typeof node.playersOnline === 'number') total += node.playersOnline;
  }
  return total;
}

function latestCheckedAt(list, fallback) {
  let max = 0;
  for (const node of list) if (node.checkedAt > max) max = node.checkedAt;
  return max || fallback;
}

/* ────────────────────────────── 模块状态 ────────────────────────────── */

const state = {
  started: false,
  stopped: false,
  timer: 0,
  inflight: null,
  /** 每次 refresh 自增；异步分支用它判断自己是否已经过期 */
  epoch: 0,
  /** @type {AbortController|null} */
  abort: null,
  awaitingGate: false,
  gateBound: false,
  visibilityBound: false,
  intervalMs: DEFAULT_INTERVAL_MS,
  consecutiveFailures: 0,
};

function readInterval() {
  const raw = Number(config?.poll?.playersMs);
  if (!Number.isFinite(raw) || raw <= 0) return DEFAULT_INTERVAL_MS;
  return Math.max(MIN_INTERVAL_MS, Math.trunc(raw));
}

/* ────────────────────────────── 写入 store ────────────────────────────── */

function commitSuccess(data) {
  const { list, byId, extras } = composeNodes(Array.isArray(data.nodes) ? data.nodes : []);
  const now = Date.now();
  const serverTotal = toCount(data.totalOnline);

  const payload = {
    ok: true,
    nodes: list,
    byId,
    extras,
    // 服务端自带 totalOnline 时以它为准：它可能统计了不在花名册里的节点
    totalOnline: serverTotal === null ? sumOnline(list) : serverTotal,
    fetchedAt: now,
    checkedAt: latestCheckedAt(list, now),
    error: null,
    stale: false,
    demo: false,
    source: 'api',
  };

  state.consecutiveFailures = 0;
  state.awaitingGate = false;

  if (list.length === 0) {
    playersLog.warn('服务端返回的 nodes 为空，状态卡会显示「获取失败」');
  }

  store.set('players', payload);
  bus.emit(EVT.PLAYERS_UPDATED, payload);
  return payload;
}

function commitFailure(err) {
  const now = Date.now();
  const prev = store.get('players');
  const prevNodes = Array.isArray(prev?.nodes) ? prev.nodes : [];
  const hasData = prevNodes.length > 0;

  // 没有旧数据又处于离线模式：按 docs/STATUS-MODEL.md §8 用确定性假数据兜底，
  // 并由 UI 打「离线快照」角标——不能让它看起来像真实在线人数。
  const useDemo = !hasData && config.demo === true;
  const nodes = useDemo ? demoNodes(now) : prevNodes;
  const totalOnline = useDemo
    ? sumOnline(nodes)
    : (hasData ? Number(prev.totalOnline) || 0 : 0);

  const payload = {
    ok: false,
    nodes,
    byId: hasData && !useDemo ? (prev.byId || indexById(nodes)) : indexById(nodes),
    extras: hasData ? (prev.extras || []) : [],
    totalOnline,
    fetchedAt: hasData ? Number(prev.fetchedAt) || 0 : 0,
    checkedAt: hasData ? Number(prev.checkedAt) || 0 : 0,
    error: {
      code: (err && err.code) || 'INTERNAL',
      message: (err && err.message) || '获取在线人数失败',
      at: now,
      attempts: Number(err && err.attempts) || 0,
    },
    stale: hasData && !useDemo,
    demo: useDemo,
    source: useDemo ? 'demo' : 'api',
  };

  store.set('players', payload);
  bus.emit(EVT.PLAYERS_UPDATED, payload);
  return payload;
}

/* ────────────────────────────── 离线快照 ────────────────────────────── */

/**
 * 确定性离线快照：同一个自然日内结果稳定（刷新不会跳数字），跨天换一批。
 * 种子只依赖日期与节点下标，不用 Math.random，避免两次渲染对不上。
 */
function demoNodes(now) {
  const seed = (Math.floor(now / DAY_MS) * 2654435761) >>> 0;
  const rand = mulberry32(seed);
  return PLAYER_NODES.map((rosterNode) => {
    const online = rand() > 0.15;
    const playersOnline = online ? Math.floor(rand() * 42) : 0;
    return {
      id: rosterNode.id,
      rosterId: rosterNode.id,
      name: rosterNode.name,
      online,
      playersOnline,
      playersMax: DEMO_PLAYERS_MAX,
      version: DEMO_VERSION,
      motd: '',
      latencyMs: online ? 18 + Math.floor(rand() * 70) : null,
      icon: '',
      checkedAt: now,
      status: online ? 'operational' : 'major_outage',
      demo: true,
    };
  });
}

/* ────────────────────────────── 请求 ────────────────────────────── */

/** 可重试的错误：网络层、超时、限流、5xx、以及 api.js 归一出来的 INTERNAL */
const RETRYABLE_CODES = new Set([
  'NETWORK',
  'TIMEOUT',
  'RATE_LIMITED',
  'INTERNAL',
  'HTTP_429',
  'HTTP_500',
  'HTTP_502',
  'HTTP_503',
  'HTTP_504',
]);

function isRetryable(err) {
  if (!err) return false;
  if (err.code === 'ABORTED' || err.code === 'INVALID_PAYLOAD') return false;
  // 闸机问题要靠「等 GATE_READY」，重试只会白打 /pow 的限流
  if (err.code === 'GATE_NOT_READY') return false;
  if (RETRYABLE_CODES.has(err.code)) return true;
  return Number(err.status) >= 500;
}

function backoffDelay(retryIndex) {
  const base = Math.min(BACKOFF_MAX_MS, BACKOFF_BASE_MS * (2 ** retryIndex));
  const jitter = 1 + (Math.random() * 2 - 1) * BACKOFF_JITTER;
  return Math.round(base * jitter);
}

function isStaleRequest(myEpoch) {
  return state.stopped || myEpoch !== state.epoch;
}

/**
 * 拉一次在线人数，失败按指数退避重试。
 * @param {{signal?:AbortSignal, myEpoch:number, force:boolean}} ctx
 * @returns {Promise<{data:any, attempts:number}>}
 */
async function fetchWithRetry({ signal, myEpoch, force }) {
  let lastError = null;
  let attempts = 0;

  for (let i = 0; i <= RETRY_LIMIT; i += 1) {
    if (isStaleRequest(myEpoch)) throw makeError('ABORTED', '请求已被新的刷新取代');
    attempts += 1;
    try {
      const data = await api.status.players({
        cacheMs: 0,
        // 重试必须绕过 api.js 的 300ms 去重窗口，否则可能直接拿到刚才那份失败结果
        force: force || i > 0,
        ...(signal ? { signal } : {}),
      });
      if (!data || !Array.isArray(data.nodes)) {
        throw makeError('INVALID_PAYLOAD', '响应缺少 nodes 数组');
      }
      return { data, attempts };
    } catch (err) {
      lastError = err;
      if (!isRetryable(err) || i === RETRY_LIMIT) break;
      const wait = backoffDelay(i);
      playersLog.warn(
        `在线人数拉取失败（${(err && err.code) || 'INTERNAL'}），${wait}ms 后第 ${i + 1} 次重试`,
        { message: err && err.message },
      );
      await sleep(wait);
    }
  }

  const err = lastError instanceof Error ? lastError : makeError('INTERNAL', '在线人数拉取失败');
  err.attempts = attempts;
  throw err;
}

/* ────────────────────────────── 公开 API ────────────────────────────── */

/**
 * 当前在线人数快照（即 store.players）。
 * @returns {null|{ok:boolean, nodes:Array, byId:Object, extras:Array, totalOnline:number,
 *   fetchedAt:number, checkedAt:number, error:null|{code:string,message:string,at:number},
 *   stale:boolean, demo:boolean, source:'api'|'demo'}}
 */
export function getPlayers() {
  return store.get('players') || null;
}

/**
 * 立刻拉一次（并发调用共享同一个 Promise，不会重复打服务端）。
 * 失败不会 reject：失败信息写进 store.players.error 并广播事件，
 * 这样调用方（轮询、按钮、订阅者）只需处理一种结果形态。
 * @param {{force?:boolean}} [options]
 * @returns {Promise<Object>} store.players 的当前快照
 */
export function refreshPlayers(options = {}) {
  if (state.inflight) return state.inflight;

  const force = options.force === true;
  state.epoch += 1;
  const myEpoch = state.epoch;

  const ctl = typeof AbortController === 'function' ? new AbortController() : null;
  state.abort = ctl;

  let task;
  task = (async () => {
    try {
      const { data } = await fetchWithRetry({ signal: ctl ? ctl.signal : undefined, myEpoch, force });
      if (isStaleRequest(myEpoch)) return getPlayers();
      return commitSuccess(data);
    } catch (err) {
      if (isStaleRequest(myEpoch) || (err && err.code === 'ABORTED')) return getPlayers();
      if (err && err.code === 'GATE_NOT_READY') {
        // 闸机还没就绪：保持「加载中」，等 GATE_READY 再拉，不弹失败
        state.awaitingGate = true;
        playersLog.info('闸机未就绪，等待 GATE_READY 后再拉取在线人数');
        return getPlayers();
      }
      state.consecutiveFailures += 1;
      playersLog.warn(
        `在线人数获取失败（连续第 ${state.consecutiveFailures} 次）：${(err && err.code) || 'INTERNAL'}`,
        { message: err && err.message },
      );
      return commitFailure(err);
    } finally {
      if (state.abort === ctl) state.abort = null;
      if (state.inflight === task) state.inflight = null;
    }
  })();

  state.inflight = task;
  return task;
}

/**
 * 启动轮询。幂等：重复调用只会补一次刷新，不会叠加定时器。
 * @param {{immediate?:boolean, intervalMs?:number}} [options]
 * @returns {{refresh:()=>Promise<Object>, stop:()=>void, getPlayers:()=>Object|null, isRunning:()=>boolean}}
 */
export function initPlayers(options = {}) {
  const { immediate = true } = options;

  if (state.started) {
    if (immediate) void refreshPlayers();
    return controller;
  }

  const custom = Number(options.intervalMs);
  state.intervalMs = Number.isFinite(custom) && custom > 0
    ? Math.max(MIN_INTERVAL_MS, Math.trunc(custom))
    : readInterval();
  state.started = true;
  state.stopped = false;

  bindVisibility();
  bindGate();

  if (immediate) runAndReschedule();
  else scheduleNext();

  return controller;
}

/** 停止轮询并解绑监听（SPA 切页 / 组件销毁时用） */
export function destroyPlayers() {
  state.stopped = true;
  state.started = false;
  clearTimer();
  unbindVisibility();
  unbindGate();
  if (state.abort) {
    try { state.abort.abort(); } catch { /* 已经结束的请求，abort 会静默失败 */ }
    state.abort = null;
  }
  state.inflight = null;
  state.awaitingGate = false;
  state.epoch += 1;
}

/* ────────────────────────────── 轮询调度 ────────────────────────────── */

const controller = Object.freeze({
  refresh: () => refreshPlayers({ force: true }),
  stop: destroyPlayers,
  getPlayers,
  isRunning: () => state.started && !state.stopped,
});

function clearTimer() {
  if (!state.timer) return;
  clearTimeout(state.timer);
  state.timer = 0;
}

function scheduleNext() {
  clearTimer();
  if (!state.started || state.stopped) return;
  state.timer = setTimeout(tick, state.intervalMs);
}

/** 刷新结束（无论成败）都排下一次，保证「上一次结束之后再等 interval」 */
function runAndReschedule() {
  // 后台标签页里连「首屏那一次」都不发：visible 事件会把轮询链重新接上
  if (isHidden()) return;
  refreshPlayers().then(scheduleNext, scheduleNext);
}

function tick() {
  state.timer = 0;
  if (!state.started || state.stopped) return;
  // 页面不可见时不该发请求，也不排下一次；回到前台由 visibilitychange 重新接上链
  if (isHidden()) return;
  runAndReschedule();
}

function bindVisibility() {
  if (state.visibilityBound || typeof document === 'undefined') return;
  state.visibilityBound = true;
  document.addEventListener('visibilitychange', onVisibilityChange);
}

function unbindVisibility() {
  if (!state.visibilityBound || typeof document === 'undefined') return;
  state.visibilityBound = false;
  document.removeEventListener('visibilitychange', onVisibilityChange);
}

function onVisibilityChange() {
  if (!state.started || state.stopped) return;
  if (isHidden()) {
    // 暂停：清掉定时器，后台一次请求都不发
    clearTimer();
    return;
  }
  // 回到前台：立刻刷新一次（数据可能已经过期几分钟），然后重新排链
  runAndReschedule();
}

function bindGate() {
  if (state.gateBound) return;
  state.gateBound = true;
  bus.on(EVT.GATE_READY, onGateReady);
}

function unbindGate() {
  if (!state.gateBound) return;
  state.gateBound = false;
  bus.off(EVT.GATE_READY, onGateReady);
}

function onGateReady() {
  if (!state.started || state.stopped || !state.awaitingGate) return;
  state.awaitingGate = false;
  playersLog.info('闸机就绪，补一次在线人数拉取');
  runAndReschedule();
}

export default { initPlayers, refreshPlayers, getPlayers, destroyPlayers, PLAYER_NODES };
