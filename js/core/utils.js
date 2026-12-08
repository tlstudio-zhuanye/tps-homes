// @module core/utils
// @depends (none)
// 通用工具：时间、数字、颜色、节流、深拷贝、safe JSON。

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function clamp(n, min, max) { return Math.min(max, Math.max(min, n)); }

export function lerp(a, b, t) { return a + (b - a) * t; }

/** 安全 JSON 解析 */
export function parseJSON(text, fallback = null) {
  try { return JSON.parse(text); } catch { return fallback; }
}

/** 深拷贝（结构化克隆优先） */
export function deepClone(v) {
  if (v == null || typeof v !== 'object') return v;
  if (typeof structuredClone === 'function') {
    try { return structuredClone(v); } catch { /* fallthrough */ }
  }
  return JSON.parse(JSON.stringify(v));
}

/** 简易 SHA-256（WebCrypto），输入 string | Uint8Array → hex */
export async function sha256Hex(input) {
  const data = typeof input === 'string' ? new TextEncoder().encode(input) : input;
  const buf = await crypto.subtle.digest('SHA-256', data);
  return bytesToHex(new Uint8Array(buf));
}

export function bytesToHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += bytes[i].toString(16).padStart(2, '0');
  return s;
}

export function hexToBytes(hex) {
  const clean = hex.replace(/[^0-9a-f]/gi, '');
  const out = new Uint8Array(clean.length / 2);
  for (let i = 0; i < out.length; i++) out[i] = parseInt(clean.substr(i * 2, 2), 16);
  return out;
}

export function randomHex(bytes = 16) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return bytesToHex(arr);
}

export function uid(prefix = 'id') {
  return `${prefix}_${Date.now().toString(36)}_${randomHex(4)}`;
}

/** 并发限制映射 */
export async function mapLimit(items, limit, fn) {
  const out = new Array(items.length);
  let i = 0;
  const workers = Array.from({ length: Math.min(limit, items.length) }, async () => {
    while (i < items.length) {
      const idx = i++;
      try { out[idx] = await fn(items[idx], idx); } catch (e) { out[idx] = { error: e }; }
    }
  });
  await Promise.all(workers);
  return out;
}

/** 超时包装 */
export function withTimeout(promise, ms, label = 'operation') {
  let timer;
  return Promise.race([
    promise,
    new Promise((_, rej) => { timer = setTimeout(() => rej(new Error(`${label} 超时(${ms}ms)`)), ms); }),
  ]).finally(() => clearTimeout(timer));
}

/** 重试 */
export async function retry(fn, { attempts = 3, delay = 400, backoff = 2 } = {}) {
  let lastErr;
  let wait = delay;
  for (let i = 0; i < attempts; i++) {
    try { return await fn(i); } catch (e) {
      lastErr = e;
      if (i < attempts - 1) { await sleep(wait); wait *= backoff; }
    }
  }
  throw lastErr;
}

/** 是否移动端 */
export function isMobile() {
  if (typeof window === 'undefined') return false;
  return window.matchMedia('(max-width: 768px)').matches || /Mobi|Android/i.test(navigator.userAgent);
}

/** 是否减少动效 */
export function prefersReducedMotion() {
  return typeof window !== 'undefined' && window.matchMedia('(prefers-reduced-motion: reduce)').matches;
}

/** 空闲时执行（浏览器空闲回调；Safari 回退 setTimeout） */
export function onIdle(fn, timeout = 2000) {
  if (typeof requestIdleCallback === 'function') return requestIdleCallback(fn, { timeout });
  return setTimeout(fn, 1);
}

/** 复制文本 */
export async function copyText(text) {
  try {
    if (navigator.clipboard && window.isSecureContext) { await navigator.clipboard.writeText(text); return true; }
  } catch { /* fallback */ }
  const ta = document.createElement('textarea');
  ta.value = text;
  ta.style.cssText = 'position:fixed;left:-9999px;top:0';
  document.body.appendChild(ta);
  ta.select();
  let ok = false;
  try { ok = document.execCommand('copy'); } catch { ok = false; }
  ta.remove();
  return ok;
}

/** 触发浏览器下载 */
export function downloadBlob(blob, filename) {
  const url = URL.createObjectURL(blob);
  const a = document.createElement('a');
  a.href = url;
  a.download = filename;
  document.body.appendChild(a);
  a.click();
  a.remove();
  setTimeout(() => URL.revokeObjectURL(url), 4000);
}

/** hex 颜色 → rgb 元组 */
export function hexToRgb(hex) {
  const h = hex.replace('#', '');
  const n = h.length === 3 ? h.split('').map((c) => c + c).join('') : h;
  return [parseInt(n.slice(0, 2), 16), parseInt(n.slice(2, 4), 16), parseInt(n.slice(4, 6), 16)];
}

/** 确定性伪随机（同一 seed 结果一致，用于骨架/离线快照） */
export function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

export default {
  sleep, clamp, lerp, parseJSON, deepClone, sha256Hex, bytesToHex, hexToBytes, randomHex, uid,
  mapLimit, withTimeout, retry, isMobile, prefersReducedMotion, onIdle, copyText, downloadBlob,
  hexToRgb, mulberry32,
};
