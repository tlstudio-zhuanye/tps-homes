// @module status/demo-data
// @depends core/utils,core/format
//
// 后端不可达（或 config.demo 且拿不到真实数据）时的确定性离线快照，
// 口径见 docs/STATUS-MODEL.md §8 与 docs/API.md §2.1 / §2.2 / §2.3 / §2.6。
//
// 三条设计原则：
//  1) **确定性**：所有随机数都来自 mulberry32(固定种子 ^ 作用域哈希)，同一份代码在任何机器、
//     任何时刻都产出同一套数值。用 Math.random 会让「刷新一次数字就变」看起来像后端在抖动，
//     离线快照反而会误导人。
//  2) **单一数据源**：四个 build* 都从同一个内部数据集投影出来，所以 summary / services /
//     incidents / players 之间的组件、可用率、事件编号永远自洽 —— 对不上的离线快照比没有更糟。
//  3) **只让时间戳贴墙钟**：日期桶按「本地零点 − N 天」算，事件按相对偏移算，页面永远显示
//     「3 小时前」这种新鲜时间；数值本身与调用时刻无关（同一天内两次调用完全一致）。
//
// 数据规模（任务口径）：5 个分组 / 20 个组件 / 每个组件 90 天 history（其中 2~3 天有故障）/
// 3 条已解决事件 + 1 条进行中事件 + 1 条计划维护。状态分布：2 个 degraded_performance、
// 1 个 under_maintenance、其余 operational。

import { mulberry32, clamp } from '../core/utils.js';
import { isoDay } from '../core/format.js';

/* ────────────────────────────── 常量 ────────────────────────────── */

/** 固定种子：换掉它就等于换一整套离线快照（数值会整体变化，但依然可复现） */
export const DEMO_SEED = 20261101;

const MINUTE_MS = 60 * 1000;
const HOUR_MS = 60 * MINUTE_MS;
const DAY_MS = 24 * HOUR_MS;

/** 契约要求 history 固定 90 条（docs/API.md §2.2） */
const HISTORY_DAYS = 90;
/** 延迟区间：低于 20ms 不像跨机房，高于 600ms 会让人以为全挂了 */
const LATENCY_MIN = 20;
const LATENCY_MAX = 600;
/** 响应时间曲线的点数与步长（12 小时的采样，足够画出「一天内的抖动」） */
const LATENCY_POINTS = 24;
const LATENCY_STEP_MS = 30 * MINUTE_MS;
/** 90 天里出现故障的天数（任务口径：2~3 天） */
const BAD_DAYS_MIN = 2;
const BAD_DAYS_MAX = 3;
/** 事件时间线最多展示的更新条数（离线快照不需要 20 条更新） */
const MAX_UPDATES = 6;

/** 分组定义，与 docs/STATUS-MODEL.md §3 完全一致（id 不得改动） */
export const DEMO_GROUPS = Object.freeze([
  { id: 'game', name: '游戏服务器' },
  { id: 'auth', name: '认证与皮肤' },
  { id: 'web', name: '网站与 API' },
  { id: 'infra', name: '基础设施' },
  { id: 'community', name: '社区服务' },
]);

/**
 * 整体状态文案。docs/STATUS-MODEL.md §1 规定「取最严重的一个」，
 * 所以 2 个性能下降 + 1 个维护中的组合，整体会落在 under_maintenance 上。
 */
const OVERALL_TEXT = Object.freeze({
  operational: '所有系统正常运行',
  degraded_performance: '部分服务性能下降',
  partial_outage: '部分服务中断',
  major_outage: '服务大面积中断',
  under_maintenance: '部分服务维护中',
  unknown: '整体状态未知',
});

/**
 * 严重度排序（**按 docs/STATUS-MODEL.md §1 的口径**：major > partial > maintenance > degraded > ok）。
 * 注意 core/format.js 的 STATUS_SEVERITY 把 under_maintenance 排在 degraded_performance 之下，
 * 与本文件遵循的数据模型契约不一致；这里以契约为准，不复用那个常量。
 */
const SEVERITY = Object.freeze({
  operational: 0,
  degraded_performance: 1,
  under_maintenance: 2,
  partial_outage: 3,
  major_outage: 4,
  unknown: 5,
});

/* ────────────────────────────── 组件蓝图 ────────────────────────────── */

/**
 * 组件静态信息（名称 / 分组 / 探测目标）。状态与历史全部由种子推导，
 * 只有确实需要「固定剧本」的三个组件才写 status。
 */
const COMPONENT_BLUEPRINTS = Object.freeze([
  /* ── 游戏服务器 ── */
  {
    id: 'mc-cn2', name: '美国 CN2 GIA', group: 'game', kind: 'minecraft',
    description: '美国 CN2 GIA 线路接入，推荐海外与电信玩家使用',
    target: { host: 'cn2.tps.homes', port: 25565, srv: false },
    baseLatency: 154, playersMax: 20, version: 'Paper 26.3', protocol: 767, playerShare: 0.46,
  },
  {
    id: 'mc-edge', name: '移动线路', group: 'game', kind: 'minecraft',
    description: '移动优化线路，中国移动用户延迟更低',
    target: { host: 'edge.of.cd', port: 10011 },
    baseLatency: 88, playersMax: 20, version: 'Paper 26.3', protocol: 767, playerShare: 0.3,
  },
  {
    id: 'mc-jd', name: '京东云 BGP', group: 'game', kind: 'minecraft',
    description: '京东云 BGP 线路，国内三网通用',
    target: { host: 'ad.rainplay.cn', port: 60000 },
    baseLatency: 66, playersMax: 20, version: 'Paper 26.3', protocol: 767, playerShare: 0.24,
  },

  /* ── 认证与皮肤 ── */  /* ── 认证与皮肤 ── */
  {
    id: 'skin-web', name: '皮肤站', group: 'auth', kind: 'http',
    description: '皮肤浏览、上传与披风预览',
    target: { host: 'skin.tlstudio.top', port: 443, url: 'https://skin.tlstudio.top/' },
    baseLatency: 156,
  },
  {
    id: 'auth-yggdrasil', name: '外置登录', group: 'auth', kind: 'http',
    description: 'Yggdrasil 协议认证（外置登录）',
    target: { host: 'skin.tlstudio.top', port: 443, url: 'https://skin.tlstudio.top/api/yggdrasil' },
    baseLatency: 128,
  },
  {
    id: 'skin-api', name: '皮肤站 API', group: 'auth', kind: 'http',
    description: '皮肤纹理与披风资源接口',
    target: { host: 'skin.tlstudio.top', port: 443, url: 'https://skin.tlstudio.top/api/textures' },
    baseLatency: 188,
  },

  /* ── 网站与 API ── */
  {
    id: 'web-main', name: '官网首页', group: 'web', kind: 'http',
    description: 'www.tlstudio.top 静态站与资源',
    target: { host: 'www.tlstudio.top', port: 443, url: 'https://www.tlstudio.top/' },
    baseLatency: 62,
  },
  {
    id: 'web-status', name: '状态页', group: 'web', kind: 'http',
    description: 'www.tlstudio.top/status 状态监测与事件公示',
    target: { host: 'www.tlstudio.top/status', port: 443, url: 'https://www.tlstudio.top/status/' },
    baseLatency: 58,
  },
  {
    id: 'api-gateway', name: 'API 网关', group: 'web', kind: 'http',
    description: '/api/v1 统一入口（Cloudflare 代理）',
    target: { host: 'www.tlstudio.top', port: 443, url: 'https://www.tlstudio.top/api/v1/health' },
    baseLatency: 96,
  },
  {
    id: 'gate-service', name: '闸机服务', group: 'web', kind: 'http',
    description: '指纹校验 + Turnstile + 10 分钟 key 签发',
    target: { host: 'www.tlstudio.top', port: 443, url: 'https://www.tlstudio.top/api/v1/gate/config' },
    baseLatency: 142,
  },
  {
    id: 'pow-service', name: 'PoW 服务', group: 'web', kind: 'tcp',
    description: 'SHA-256 挑战签发与校验队列',
    target: { host: 'www.tlstudio.top', port: 443 },
    baseLatency: 468,
    status: 'degraded_performance',
  },

  /* ── 基础设施 ── */
  {
    id: 'db-primary', name: '数据库主库', group: 'infra', kind: 'tcp',
    description: '状态、账号与事件数据（PostgreSQL）',
    target: { host: '10.0.0.12', port: 5432 },
    baseLatency: 22,
    status: 'under_maintenance',
  },
  {
    id: 'backup-cron', name: '备份任务', group: 'infra', kind: 'internal',
    description: '每日全量备份与异地同步',
    baseLatency: 320,
  },
  {
    id: 'oss-bucket', name: '对象存储', group: 'infra', kind: 'tcp',
    description: '投影文件与皮肤纹理存储',
    target: { host: 'cn2.tps.homes', port: 443 },
    baseLatency: 214,
  },

  /* ── 社区服务 ── */
  {
    id: 'qq-bot', name: 'QQ 群机器人', group: 'community', kind: 'tcp',
    description: '群消息、账号绑定与状态播报',
    target: { host: 'cn2.tps.homes', port: 8080 },
    baseLatency: 124,
  },
  {
    id: 'voice-server', name: '语音服务', group: 'community', kind: 'tcp',
    description: '语音频道中继（UDP 转发）',
    target: { host: 'cn2.tps.homes', port: 24454 },
    baseLatency: 84,
  },
  {
    id: 'user-center', name: '用户中心', group: 'community', kind: 'http',
    description: 'QQ / 微信绑定（预留）',
    target: { host: 'www.tlstudio.top', port: 443, url: 'https://www.tlstudio.top/user/' },
    baseLatency: 168,
  },
]);

/* ────────────────────────────── 事件剧本 ────────────────────────────── */

/**
 * 事件剧本。时间锚点三种写法：
 *   daysAgo + hour/minute → 那天的本地时刻（已解决事件，写进历史）
 *   minutesAgo            → 相对现在的偏移（进行中事件，永远显示「3 小时前」）
 *   startInHours          → 未来的计划窗口（计划维护）
 */
const INCIDENT_SPECS = Object.freeze([
  {
    id: 'inc_demo_20260825_01',
    title: '美国 CN2 GIA 线路抖动，部分玩家掉线',
    status: 'resolved',
    impact: 'minor',
    components: ['mc-cn2', 'mc-edge'],
    daysAgo: 68,
    hour: 21,
    minute: 12,
    durationMin: 74,
    updates: [
      { offsetMin: 0, status: 'investigating', body: '监控发现美国节点丢包率升至 6%，已开始排查上游链路。', author: '运维组' },
      { offsetMin: 18, status: 'identified', body: '定位为运营商侧光路抖动，已联系机房切换备用路由。', author: '运维组' },
      { offsetMin: 42, status: 'monitoring', body: '备用路由生效，丢包率回落到 0.3%，继续观察。', author: '运维组' },
      { offsetMin: 74, status: 'resolved', body: '链路稳定 30 分钟无异常，事件结束。', author: '运维组' },
    ],
  },
  {
    id: 'inc_demo_20260921_01',
    title: 'API 网关 502，状态页数据刷新失败',
    status: 'resolved',
    impact: 'major',
    components: ['api-gateway', 'gate-service', 'web-main'],
    daysAgo: 41,
    hour: 9,
    minute: 46,
    durationMin: 38,
    updates: [
      { offsetMin: 0, status: 'investigating', body: '上游返回 502，状态页与官网的接口请求大面积失败。', author: '运维组' },
      { offsetMin: 11, status: 'identified', body: '网关进程句柄耗尽，触发内核限流，正在滚动重启。', author: '运维组' },
      { offsetMin: 26, status: 'monitoring', body: '网关已全部重启完成，错误率回落到 0.02%。', author: '运维组' },
      { offsetMin: 38, status: 'resolved', body: '连续 12 分钟无 5xx，事件结束。', author: '运维组' },
    ],
  },
  {
    id: 'inc_demo_20261020_01',
    title: '皮肤站 API 证书链不完整',
    status: 'resolved',
    impact: 'minor',
    components: ['skin-api', 'oss-bucket'],
    daysAgo: 12,
    hour: 15,
    minute: 5,
    durationMin: 51,
    updates: [
      { offsetMin: 0, status: 'investigating', body: '部分客户端报证书错误，纹理加载失败。', author: '运维组' },
      { offsetMin: 22, status: 'identified', body: '续期脚本只写了站点证书，漏掉中间证书，已补全证书链。', author: '运维组' },
      { offsetMin: 51, status: 'resolved', body: '全平台复验通过，事件结束。', author: '运维组' },
    ],
  },
  {
    id: 'inc_demo_active_01',
    title: 'PoW 校验队列积压，闸机校验变慢',
    status: 'monitoring',
    impact: 'minor',
    components: ['pow-service', 'mc-cn2'],
    minutesAgo: 192,
    updates: [
      { offsetMin: 0, status: 'investigating', body: 'PoW 校验耗时中位数从 0.8s 升到 2.4s，队列开始积压。', author: '运维组' },
      { offsetMin: 46, status: 'identified', body: '单机并发上限过低，Worker 线程池被打满。', author: '运维组' },
      { offsetMin: 128, status: 'monitoring', body: '已扩容到 4 个校验进程，耗时回落到 1.1s，继续观察队列水位。', author: '运维组' },
    ],
  },
  {
    id: 'inc_demo_maint_01',
    title: '数据库主库例行升级（PostgreSQL 小版本）',
    status: 'scheduled',
    impact: 'maintenance',
    components: ['db-primary'],
    startInHours: 6,
    windowHours: 2,
    updates: [
      { offsetMin: 0, status: 'scheduled', body: '计划窗口内主库只读，状态写入会排队，页面数据刷新可能延迟 30~60 秒。', author: '运维组' },
    ],
  },
]);

/** 维护生命周期状态（docs/STATUS-MODEL.md §7） */
const MAINTENANCE_STATUSES = new Set(['scheduled', 'in_progress', 'verifying']);

/* ────────────────────────────── 确定性随机 ────────────────────────────── */

/** FNV-1a：把字符串作用域映射成 32 位种子，保证「同 id 永远同一串随机数」 */
function fnv1a(text) {
  let hash = 0x811c9dc5;
  for (let i = 0; i < text.length; i += 1) {
    hash ^= text.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return hash >>> 0;
}

/** 按作用域取随机数发生器：组件 A 的随机序列不会因为组件 B 增减而改变 */
function rngFor(scope) {
  return mulberry32((DEMO_SEED ^ fnv1a(scope)) >>> 0);
}

/* ────────────────────────────── 小工具 ────────────────────────────── */

function round3(n) {
  return Math.round(n * 1000) / 1000;
}

function clampLatency(n) {
  return clamp(Math.round(n), LATENCY_MIN, LATENCY_MAX);
}

/** 本地零点偏移 N 天。用「年月日减 N」构造，避免 86400000 叠加在夏令时边界上偏移一天 */
function dayStart(now, daysAgo = 0) {
  const d = new Date(now);
  return new Date(d.getFullYear(), d.getMonth(), d.getDate() - daysAgo).getTime();
}

/** 可用率 → 组件状态（docs/STATUS-MODEL.md §5 的分档，映射到 §1 的枚举） */
function statusForUptime(value) {
  if (value >= 99.5) return 'operational';
  if (value >= 98) return 'degraded_performance';
  if (value >= 90) return 'partial_outage';
  return 'major_outage';
}

function worstStatus(list) {
  let worst = 'operational';
  for (const value of list) {
    if ((SEVERITY[value] ?? 0) > (SEVERITY[worst] ?? 0)) worst = value;
  }
  return worst;
}

function isResolvedLike(status) {
  return status === 'resolved' || status === 'completed';
}

function isMaintenanceIncident(inc) {
  return inc.impact === 'maintenance' || MAINTENANCE_STATUSES.has(inc.status);
}

function isActiveIncident(inc) {
  return !isResolvedLike(inc.status) && !isMaintenanceIncident(inc);
}

/* ────────────────────────────── 事件构造 ────────────────────────────── */

function resolveIncidentStart(spec, now) {
  if (Number.isFinite(spec.minutesAgo)) return now - spec.minutesAgo * MINUTE_MS;
  if (Number.isFinite(spec.startInHours)) return now + spec.startInHours * HOUR_MS;
  const base = dayStart(now, Number.isFinite(spec.daysAgo) ? spec.daysAgo : 0);
  return base + (Number(spec.hour) || 0) * HOUR_MS + (Number(spec.minute) || 0) * MINUTE_MS;
}

/** @returns {{inc: object, spec: object}} 事件对象与它的剧本（历史需要剧本里的 daysAgo） */
function buildIncidentEntry(spec, now) {
  const startedAt = resolveIncidentStart(spec, now);
  const resolved = isResolvedLike(spec.status);
  const durationMs = (Number(spec.durationMin) || 0) * MINUTE_MS;

  const updates = (Array.isArray(spec.updates) ? spec.updates : [])
    .slice(0, MAX_UPDATES)
    .map((item) => ({
      at: startedAt + (Number(item.offsetMin) || 0) * MINUTE_MS,
      status: String(item.status || spec.status || 'investigating'),
      body: String(item.body || ''),
      author: String(item.author || '运维组'),
    }));

  const inc = {
    id: spec.id,
    title: spec.title,
    status: spec.status,
    impact: spec.impact,
    affectedComponents: Array.isArray(spec.components) ? spec.components.slice() : [],
    startedAt,
    resolvedAt: resolved ? startedAt + durationMs : null,
    updates,
  };

  // 维护窗口：maintenance.js 会优先读这两个字段（对 API §2.3 的增量兼容，不改动既有字段）
  if (isMaintenanceIncident(inc)) {
    inc.scheduledStartAt = startedAt;
    inc.scheduledEndAt = startedAt + (Number(spec.windowHours) || 2) * HOUR_MS;
  }

  return { inc, spec };
}

/* ────────────────────────────── 历史构造 ────────────────────────────── */

/**
 * 90 天逐日历史。
 *
 * 故障日的来源有两层，顺序不能反：
 *  1) 事件日：被已解决事件点名的组件，那天必须是故障日。否则会出现「柱条 100%、事件说中断」
 *     这种自相矛盾的离线快照，比没有数据更让人困惑。
 *  2) 补充日：为满足「每个组件 2~3 天有故障」再随机挑 0~1 天，避开最近 2 天 ——
 *     最近两天要留给「当前状态」，否则首页状态与柱条打架。
 */
function buildHistory(bp, rng, entries, now) {
  const total = HISTORY_DAYS;
  const lastIndex = total - 1;
  /** @type {Array<{day:string, status:string, uptime:number|null, incidentIds:string[], incidents:Array}>} */
  const days = [];
  for (let i = 0; i < total; i += 1) {
    const offset = lastIndex - i;
    days.push({ day: isoDay(dayStart(now, offset)), status: 'operational', uptime: 100, incidentIds: [], incidents: [] });
  }

  /* 1) 事件日 */
  const badIndexes = new Set();
  const linkedByIndex = new Map();
  for (const entry of entries) {
    if (!isResolvedLike(entry.inc.status)) continue;
    if (!entry.inc.affectedComponents.includes(bp.id)) continue;
    const idx = lastIndex - (Number(entry.spec.daysAgo) || 0);
    // 太靠近今天的事件会与「当前状态」重复表达同一件事，直接跳过
    if (idx < 2 || idx > lastIndex - 2) continue;
    badIndexes.add(idx);
    linkedByIndex.set(idx, entry.inc);
  }

  /* 2) 补足到 2~3 天。
        预算要把「当前状态的最近两天」算进去：性能下降的组件本来就会在最近两天各留一个
        非 100% 的桶，再补满 3 天会变成 5 天，与「每个组件 2~3 天有故障」的口径不符。 */
  const currentWindow = bp.status === 'degraded_performance' ? 2 : 0;
  const target = clamp(BAD_DAYS_MIN + (rng() < 0.45 ? 1 : 0), BAD_DAYS_MIN, BAD_DAYS_MAX);
  let guard = 0;
  while (badIndexes.size + currentWindow < target && guard < 400) {
    guard += 1;
    const idx = 3 + Math.floor(rng() * (total - 6));
    if (idx > lastIndex - 2) continue;
    badIndexes.add(idx);
  }

  for (const idx of badIndexes) {
    const linked = linkedByIndex.get(idx) || null;
    // 有事件的那天按事件影响程度给数：约 1/3 是「真断」，其余是「明显变慢」
    const severe = rng() < 0.34;
    const value = severe ? round3(86 + rng() * 3.8) : round3(92 + rng() * 7.3);
    const day = days[idx];
    day.uptime = value;
    day.status = statusForUptime(value);
    if (linked) {
      day.incidentIds = [linked.id];
      // incidentIds 保持契约原样（字符串数组）；incidents 是给柱条悬停提示的冗余字段，
      // 否则提示里只会出现一串 inc_demo_xxx 这样的内部编号。
      day.incidents = [{ id: linked.id, title: linked.title, status: linked.status }];
    }
  }

  /* 3) 当前状态：维护中 / 性能下降要落在最近 1~2 天的桶上，否则「现在」与「历史」对不上 */
  const last = days[lastIndex];
  if (bp.status === 'under_maintenance') {
    const maint = entries.find((e) => isMaintenanceIncident(e.inc) && e.inc.affectedComponents.includes(bp.id));
    last.status = 'under_maintenance';
    // 维护窗口内没有采样 → uptime 为 null，前端按 STATUS-MODEL §5 画灰色空柱
    last.uptime = null;
    last.incidentIds = maint ? [maint.inc.id] : [];
    last.incidents = maint ? [{ id: maint.inc.id, title: maint.inc.title, status: maint.inc.status }] : [];
  } else if (bp.status === 'degraded_performance') {
    const active = entries.find((e) => isActiveIncident(e.inc) && e.inc.affectedComponents.includes(bp.id));
    for (const idx of [lastIndex - 1, lastIndex]) {
      // 96.9~98.4：低于 99.5 才会被画成非绿柱，又不至于夸张成「中断」
      const value = round3(96.9 + rng() * 1.5);
      days[idx].uptime = value;
      days[idx].status = 'degraded_performance';
      if (active) {
        days[idx].incidentIds = [active.inc.id];
        days[idx].incidents = [{ id: active.inc.id, title: active.inc.title, status: active.inc.status }];
      }
    }
  }

  return days;
}

/** 可用率四段（今日 / 7 天 / 30 天 / 90 天）；无采样的日子不参与平均 */
function summarizeUptime(days) {
  const meanOf = (size) => {
    const slice = size > 0 ? days.slice(-size) : days;
    let sum = 0;
    let counted = 0;
    for (const day of slice) {
      if (day.uptime === null) continue;
      sum += day.uptime;
      counted += 1;
    }
    return counted > 0 ? round3(sum / counted) : null;
  };
  const last = days[days.length - 1];
  return {
    today: last && last.uptime !== null ? last.uptime : null,
    week: meanOf(7),
    month: meanOf(30),
    ninety: meanOf(0),
  };
}

/* ────────────────────────────── 延迟构造 ────────────────────────────── */

function currentLatency(bp, rng) {
  // 0.72~1.32 的抖动：同一组件每次调用都是同一个值，但看起来像「刚测出来的一次」
  return clampLatency(bp.baseLatency * (0.72 + rng() * 0.6));
}

function buildLatencySeries(baseLatency, rng, now) {
  const points = [];
  for (let i = LATENCY_POINTS - 1; i >= 0; i -= 1) {
    // 正弦做慢漂移、随机做细抖动：纯随机会画出锯齿，不像真实响应时间
    const drift = 1 + Math.sin(i / 3.2) * 0.16;
    const noise = 0.9 + rng() * 0.2;
    points.push({ t: now - i * LATENCY_STEP_MS, ms: clampLatency(baseLatency * drift * noise) });
  }
  return points;
}

/* ────────────────────────────── 组件构造 ────────────────────────────── */

function buildComponent(bp, entries, now) {
  const rng = rngFor(`component:${bp.id}`);
  const history = buildHistory(bp, rng, entries, now);
  const uptime = summarizeUptime(history);
  const status = bp.status || 'operational';
  const inMaintenance = status === 'under_maintenance';

  // 维护中的组件不产出延迟采样：显示「--」比显示一个假数字更诚实
  const latencyMs = inMaintenance ? null : currentLatency(bp, rng);
  const latencyHistory = inMaintenance || latencyMs === null
    ? []
    : buildLatencySeries(latencyMs, rng, now);

  const metrics = { latencyMs };
  if (bp.kind === 'minecraft') {
    metrics.playersMax = bp.playersMax;
    metrics.playersOnline = inMaintenance ? 0 : Math.round(bp.playersMax * bp.playerShare * (0.35 + rng() * 0.4));
    metrics.version = bp.version;
    metrics.protocol = bp.protocol;
  }

  return {
    id: bp.id,
    name: bp.name,
    group: bp.group,
    description: bp.description,
    enabled: true,
    kind: bp.kind,
    target: bp.target ? { ...bp.target } : undefined,
    status,
    latencyMs,
    uptime90d: uptime.ninety === null ? 100 : uptime.ninety,
    updatedAt: now,
    metrics,
    uptime,
    history,
    latencyHistory,
  };
}

/* ────────────────────────────── 数据集 ────────────────────────────── */

/** 四个 build* 的唯一数据源；同一 now 下结果完全一致 */
function buildDataset(now) {
  const entries = INCIDENT_SPECS.map((spec) => buildIncidentEntry(spec, now));
  const components = COMPONENT_BLUEPRINTS.map((bp) => buildComponent(bp, entries, now));
  const byGroup = new Map(DEMO_GROUPS.map((g) => [g.id, []]));
  for (const component of components) {
    const bucket = byGroup.get(component.group);
    if (bucket) bucket.push(component);
  }
  const groups = DEMO_GROUPS.map((g) => ({
    id: g.id,
    name: g.name,
    status: worstStatus((byGroup.get(g.id) || []).map((c) => c.status)),
    components: byGroup.get(g.id) || [],
  }));
  return {
    groups,
    components,
    incidents: entries.map((e) => e.inc),
    updatedAt: now,
  };
}

/* ────────────────────────────── 投影 ────────────────────────────── */

/** GET /status/summary 的组件形状（docs/API.md §2.1） */
function toSummaryComponent(component) {
  return {
    id: component.id,
    name: component.name,
    status: component.status,
    description: component.description,
    latencyMs: component.latencyMs,
    uptime90d: component.uptime90d,
    updatedAt: component.updatedAt,
  };
}

/** GET /status/services 的组件形状（docs/API.md §2.2） */
function toServiceComponent(component) {
  return {
    id: component.id,
    name: component.name,
    group: component.group,
    status: component.status,
    description: component.description,
    enabled: component.enabled,
    kind: component.kind,
    target: component.target,
    latencyMs: component.latencyMs,
    uptime90d: component.uptime90d,
    updatedAt: component.updatedAt,
    metrics: component.metrics,
    uptime: component.uptime,
    history: component.history,
    // 约定之外的扩展字段：90 天逐日可用率画不出「响应时间」，给前端一条可用的采样序列
    latencyHistory: component.latencyHistory,
  };
}

/* ────────────────────────────── 公开 API ────────────────────────────── */

/**
 * 状态总览（docs/API.md §2.1）。
 * @param {number} [now] 时间锚点，默认当前时刻（测试可传固定值）
 * @returns {object}
 */
export function buildDemoSummary(now = Date.now()) {
  const data = buildDataset(now);
  const overall = worstStatus(data.components.filter((c) => c.enabled !== false).map((c) => c.status));
  return {
    overall,
    overallText: OVERALL_TEXT[overall] || OVERALL_TEXT.unknown,
    updatedAt: data.updatedAt,
    groups: data.groups.map((g) => ({
      id: g.id,
      name: g.name,
      status: g.status,
      components: g.components.map(toSummaryComponent),
    })),
    activeIncidents: data.incidents.filter(isActiveIncident),
    scheduledMaintenances: data.incidents.filter(isMaintenanceIncident),
  };
}

/**
 * 服务明细（docs/API.md §2.2），每个组件带 90 天 history。
 * @param {number} [now]
 * @returns {object}
 */
export function buildDemoServices(now = Date.now()) {
  const data = buildDataset(now);
  return {
    groups: data.groups.map((g) => ({
      id: g.id,
      name: g.name,
      components: g.components.map(toServiceComponent),
    })),
    updatedAt: data.updatedAt,
  };
}

/**
 * 事件列表（docs/API.md §2.3）：3 条已解决 + 1 条进行中 + 1 条计划维护。
 * 按 startedAt 倒序；调用方按 status / impact 自行分组（summary 需要 active / maintenance 两路）。
 * @param {number} [now]
 * @returns {Array<object>}
 */
export function buildDemoIncidents(now = Date.now()) {
  return buildDataset(now).incidents
    .slice()
    .sort((a, b) => b.startedAt - a.startedAt);
}

/**
 * 各节点在线人数（docs/API.md §2.6）。只有游戏分组有在线人数，其余组件不参与。
 * @param {number} [now]
 * @returns {{nodes:Array<object>, totalOnline:number}}
 */
export function buildDemoPlayers(now = Date.now()) {
  const data = buildDataset(now);
  const nodes = data.components
    .filter((c) => c.kind === 'minecraft')
    .map((component) => {
      const online = component.status !== 'major_outage' && component.status !== 'under_maintenance';
      const playersOnline = online ? (component.metrics.playersOnline || 0) : 0;
      return {
        id: component.id,
        name: component.name,
        online,
        playersOnline,
        playersMax: component.metrics.playersMax || 0,
        version: `Velocity 1.7.2-26.2 · ${component.metrics.version || '1.21.6'}`,
        motd: '-XINGHE- 初域·零刻\n与好友一起冒险',
        latencyMs: component.latencyMs,
        icon: '',
        checkedAt: data.updatedAt,
      };
    });
  const totalOnline = nodes.reduce((sum, node) => sum + (node.online ? node.playersOnline : 0), 0);
  return { nodes, totalOnline };
}

/** 调试用：把当前种子下的关键数字打出来，方便核对「是不是同一套数据」 */
export function describeDemoData(now = Date.now()) {
  const data = buildDataset(now);
  const counts = data.components.reduce((acc, c) => {
    acc[c.status] = (acc[c.status] || 0) + 1;
    return acc;
  }, {});
  return {
    seed: DEMO_SEED,
    groups: data.groups.length,
    components: data.components.length,
    days: HISTORY_DAYS,
    incidents: data.incidents.length,
    statusCounts: counts,
    updatedAt: data.updatedAt,
    spanDays: Math.round((data.updatedAt - dayStart(now, HISTORY_DAYS - 1)) / DAY_MS),
  };
}

export default {
  buildDemoSummary,
  buildDemoServices,
  buildDemoIncidents,
  buildDemoPlayers,
  describeDemoData,
  DEMO_SEED,
  DEMO_GROUPS,
};
