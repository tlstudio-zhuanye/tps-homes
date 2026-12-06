// @module core/log
// @depends core/bus
// 统一日志：控制台 + 内存环形缓冲（后台可下载）。日志内容会脱敏（去掉 key/token）。

import { bus, EVT } from './bus.js';

const MAX = 400;
/** @type {Array<{t:number, level:string, scope:string, msg:string, data?:any}>} */
const buffer = [];

const SENSITIVE = [
  /(X-XINGHE-Key["':\s]+)([A-Za-z0-9._-]{8,})/gi,
  /(turnstileToken["':\s]+)([A-Za-z0-9._-]{8,})/gi,
  /(powToken["':\s]+)([A-Za-z0-9._-]{8,})/gi,
  /(cf-turnstile-response)([^&,\s"]*)/gi,
];

function scrub(text) {
  let out = String(text);
  for (const re of SENSITIVE) out = out.replace(re, '$1***');
  return out;
}

function push(level, scope, msg, data) {
  const entry = {
    t: Date.now(),
    level,
    scope,
    msg: scrub(msg),
    data: data === undefined ? undefined : safeData(data),
  };
  buffer.push(entry);
  if (buffer.length > MAX) buffer.splice(0, buffer.length - MAX);
  return entry;
}

function safeData(data) {
  try {
    if (data instanceof Error) return { name: data.name, message: scrub(data.message), stack: scrub(data.stack || '') };
    const s = JSON.stringify(data);
    return s.length > 4000 ? scrub(s.slice(0, 4000)) + '…' : JSON.parse(scrub(s));
  } catch {
    return scrub(String(data));
  }
}

function fmt(entry) {
  const d = new Date(entry.t);
  const hh = String(d.getHours()).padStart(2, '0');
  const mm = String(d.getMinutes()).padStart(2, '0');
  const ss = String(d.getSeconds()).padStart(2, '0');
  const ms = String(d.getMilliseconds()).padStart(3, '0');
  return `${hh}:${mm}:${ss}.${ms} [${entry.level}] ${entry.scope}: ${entry.msg}`;
}

function make(scope) {
  const write = (level, fn) => (msg, data) => {
    const e = push(level, scope, msg, data);
    if (level === 'error') fn(fmt(e), data ?? '');
    else fn(fmt(e), data ?? '');
    return e;
  };
  return {
    debug: write('debug', (...a) => { if (globalThis.__XINGHE_DEBUG__) console.debug(...a); }),
    info: write('info', console.info.bind(console)),
    warn: write('warn', console.warn.bind(console)),
    error: write('error', console.error.bind(console)),
    child: (sub) => make(`${scope}/${sub}`),
  };
}

export const log = make('app');

/** 导出全部日志为文本（供后台上传/下载） */
export function dumpLogs() {
  const head = [
    `# XINGHE frontend log`,
    `# ua: ${typeof navigator !== 'undefined' ? navigator.userAgent : 'n/a'}`,
    `# url: ${typeof location !== 'undefined' ? location.href : 'n/a'}`,
    `# time: ${new Date().toISOString()}`,
    `# entries: ${buffer.length}`,
    '',
  ].join('\n');
  return head + buffer.map(fmt).join('\n');
}

export function clearLogs() { buffer.length = 0; }

export function getLogs() { return buffer.slice(); }

export function reportLogs() {
  bus.emit(EVT.TOAST, { type: 'info', message: `已导出 ${buffer.length} 条日志` });
  return dumpLogs();
}

export default log;
