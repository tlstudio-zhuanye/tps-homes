// @module core/storage
// @depends core/utils
// localStorage 封装：命名空间前缀、TTL、异常降级（隐私模式下不抛）。

const NS = 'xinghe:';
const mem = new Map();
let available = null;

function probe() {
  if (available !== null) return available;
  try {
    const k = `${NS}__probe`;
    localStorage.setItem(k, '1');
    localStorage.removeItem(k);
    available = true;
  } catch {
    available = false;
  }
  return available;
}

function key(k) { return NS + k; }

export function get(k, fallback = null) {
  const full = key(k);
  if (!probe()) {
    if (!mem.has(full)) return fallback;
    try {
      const box = JSON.parse(mem.get(full));
      if (box && typeof box === 'object' && 'v' in box) {
        if (box.e && Date.now() > box.e) { mem.delete(full); return fallback; }
        return box.v;
      }
      return box;
    } catch { return fallback; }
  }
  try {
    const raw = localStorage.getItem(full);
    if (raw == null) return fallback;
    const box = JSON.parse(raw);
    if (box && typeof box === 'object' && 'v' in box) {
      if (box.e && Date.now() > box.e) { localStorage.removeItem(full); return fallback; }
      return box.v;
    }
    return box;
  } catch {
    return fallback;
  }
}

export function set(k, v, ttlMs = 0) {
  const full = key(k);
  const box = { v, e: ttlMs > 0 ? Date.now() + ttlMs : 0 };
  const raw = JSON.stringify(box);
  if (!probe()) { mem.set(full, raw); return true; }
  try { localStorage.setItem(full, raw); return true; } catch { mem.set(full, raw); return false; }
}

export function remove(k) {
  const full = key(k);
  mem.delete(full);
  if (!probe()) return;
  try { localStorage.removeItem(full); } catch { /* noop */ }
}

export function clear() {
  mem.clear();
  if (!probe()) return;
  try {
    const keys = Object.keys(localStorage).filter((x) => x.startsWith(NS));
    keys.forEach((x) => localStorage.removeItem(x));
  } catch { /* noop */ }
}

export function keys() {
  if (!probe()) return Array.from(mem.keys()).map((k) => k.slice(NS.length));
  try {
    return Object.keys(localStorage).filter((x) => x.startsWith(NS)).map((x) => x.slice(NS.length));
  } catch { return []; }
}

/** sessionStorage 版本（key 只在当前标签页复用） */
export const session = {
  get(k, fallback = null) {
    try {
      const raw = sessionStorage.getItem(key(k));
      return raw == null ? fallback : JSON.parse(raw);
    } catch { return fallback; }
  },
  set(k, v) {
    try { sessionStorage.setItem(key(k), JSON.stringify(v)); return true; } catch { return false; }
  },
  remove(k) { try { sessionStorage.removeItem(key(k)); } catch { /* noop */ } },
};

export default { get, set, remove, clear, keys, session, isAvailable: probe };
