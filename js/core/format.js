// @module core/format
// @depends (none)
// 展示格式化：时间、相对时间、数字、可用率、字节、延迟等级。

const DAY = 86400000;

export function pad2(n) { return String(n).padStart(2, '0'); }

/** 2026-11-01 08:30 */
export function dateTime(ts) {
  if (!ts) return '--';
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} ${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 08:30 */
export function timeHm(ts) {
  if (!ts) return '--';
  const d = new Date(ts);
  return `${pad2(d.getHours())}:${pad2(d.getMinutes())}`;
}

/** 11-01 */
export function monthDay(ts) {
  const d = new Date(ts);
  return `${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

export function isoDay(ts) {
  const d = new Date(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())}`;
}

/** 相对时间：刚刚 / 3 分钟前 / 2 小时前 / 3 天前 */
export function relative(ts, now = Date.now()) {
  if (!ts) return '--';
  const diff = Math.max(0, now - ts);
  if (diff < 45e3) return '刚刚';
  if (diff < 60e3) return `${Math.round(diff / 1000)} 秒前`;
  if (diff < 3600e3) return `${Math.floor(diff / 60000)} 分钟前`;
  if (diff < DAY) return `${Math.floor(diff / 3600000)} 小时前`;
  if (diff < 30 * DAY) return `${Math.floor(diff / DAY)} 天前`;
  return dateTime(ts).slice(0, 10);
}

/** 时长：1 天 3 小时 12 分钟 */
export function duration(ms) {
  if (!ms || ms < 0) return '0 分钟';
  const d = Math.floor(ms / DAY);
  const h = Math.floor((ms % DAY) / 3600000);
  const m = Math.floor((ms % 3600000) / 60000);
  const parts = [];
  if (d) parts.push(`${d} 天`);
  if (h) parts.push(`${h} 小时`);
  if (m || parts.length === 0) parts.push(`${m} 分钟`);
  return parts.join(' ');
}

/** 倒计时 mm:ss */
export function countdown(ms) {
  const total = Math.max(0, Math.ceil(ms / 1000));
  const m = Math.floor(total / 60);
  const s = total % 60;
  return `${pad2(m)}:${pad2(s)}`;
}

export function number(n, digits = 0) {
  if (n == null || Number.isNaN(n)) return '--';
  return Number(n).toLocaleString('zh-CN', { minimumFractionDigits: digits, maximumFractionDigits: digits });
}

export function compact(n) {
  if (n == null) return '--';
  const v = Number(n);
  if (v < 1000) return String(v);
  if (v < 1e6) return `${(v / 1e3).toFixed(v < 1e4 ? 1 : 0)}k`;
  if (v < 1e9) return `${(v / 1e6).toFixed(1)}M`;
  return `${(v / 1e9).toFixed(1)}B`;
}

/** 可用率：99.971% */
export function uptime(n) {
  if (n == null || Number.isNaN(n)) return '--';
  const v = Number(n);
  return `${v >= 99.995 ? '100' : v.toFixed(3)}%`;
}

export function percent(n, digits = 0) {
  if (n == null || Number.isNaN(n)) return '--';
  return `${(Number(n) * (Number(n) <= 1 ? 100 : 1)).toFixed(digits)}%`;
}

export function bytes(n) {
  if (n == null) return '--';
  const u = ['B', 'KB', 'MB', 'GB', 'TB'];
  let v = Number(n);
  let i = 0;
  while (v >= 1024 && i < u.length - 1) { v /= 1024; i++; }
  return `${v.toFixed(v < 10 && i > 0 ? 1 : 0)} ${u[i]}`;
}

export function latency(ms) {
  if (ms == null || Number.isNaN(ms)) return '--';
  const v = Math.round(ms);
  return v > 9999 ? `${(v / 1000).toFixed(1)}s` : `${v} ms`;
}

/** 延迟等级（用于染色）：good <120 / fair <250 / poor <600 / bad */
export function latencyLevel(ms) {
  if (ms == null) return 'unknown';
  if (ms < 120) return 'good';
  if (ms < 250) return 'fair';
  if (ms < 600) return 'poor';
  return 'bad';
}

/** 状态 → 中文 */
export const STATUS_TEXT = Object.freeze({
  operational: '正常运行',
  degraded_performance: '性能下降',
  partial_outage: '部分中断',
  major_outage: '严重中断',
  under_maintenance: '维护中',
  unknown: '未知',
});

export function statusText(s) { return STATUS_TEXT[s] || STATUS_TEXT.unknown; }

/** 状态严重度排序（越大越严重） */
export const STATUS_SEVERITY = Object.freeze({
  operational: 0,
  under_maintenance: 1,
  degraded_performance: 2,
  partial_outage: 3,
  major_outage: 4,
  unknown: 5,
});

export function worstStatus(list) {
  let worst = 'operational';
  for (const s of list) {
    if ((STATUS_SEVERITY[s] ?? 0) > (STATUS_SEVERITY[worst] ?? 0)) worst = s;
  }
  return worst;
}

export function titleCase(s) {
  return String(s || '').replace(/[-_]/g, ' ').replace(/\b\w/g, (c) => c.toUpperCase());
}

/** 文本截断 */
export function truncate(str, max = 80) {
  const s = String(str || '');
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

/** 从 MOTD 的 JSON 描述里抽纯文本 */
export function plainMotd(motd) {
  if (!motd) return '';
  if (typeof motd === 'string') return motd;
  const walk = (node, acc) => {
    if (!node) return acc;
    if (typeof node === 'string') { acc.push(node); return acc; }
    if (Array.isArray(node)) { node.forEach((n) => walk(n, acc)); return acc; }
    if (node.text) acc.push(node.text);
    if (node.extra) walk(node.extra, acc);
    if (node.translate && !node.text) acc.push(node.translate);
    return acc;
  };
  return walk(motd, []).join('');
}

export default {
  dateTime, timeHm, monthDay, isoDay, relative, duration, countdown, number, compact, uptime,
  percent, bytes, latency, latencyLevel, statusText, worstStatus, titleCase, truncate, plainMotd,
  STATUS_TEXT, STATUS_SEVERITY, pad2,
};
