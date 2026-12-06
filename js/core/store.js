// @module core/store
// @depends (none)
// 轻量响应式状态存储。get/set/patch/subscribe，浅层不可变更新。

class Store {
  constructor(initial = {}) {
    this._state = Object.assign(Object.create(null), initial);
    /** @type {Map<string, Set<Function>>} */
    this._subs = new Map();
    this._global = new Set();
  }

  get(key) { return key === undefined ? this._state : this._state[key]; }

  has(key) { return Object.prototype.hasOwnProperty.call(this._state, key); }

  set(key, value) {
    if (Object.is(this._state[key], value)) return value;
    const prev = this._state[key];
    this._state[key] = value;
    this._notify(key, value, prev);
    return value;
  }

  /** 批量更新，只通知变更过的 key */
  patch(obj) {
    const changed = [];
    for (const [k, v] of Object.entries(obj)) {
      if (!Object.is(this._state[k], v)) { changed.push([k, v, this._state[k]]); this._state[k] = v; }
    }
    for (const [k, v, prev] of changed) this._notify(k, v, prev);
    return this._state;
  }

  /** 函数式更新 */
  update(key, fn) { return this.set(key, fn(this._state[key])); }

  subscribe(key, handler, { immediate = false } = {}) {
    if (typeof key === 'function') { // 全局订阅
      this._global.add(key);
      if (immediate) key(this._state, null);
      return () => this._global.delete(key);
    }
    let set = this._subs.get(key);
    if (!set) { set = new Set(); this._subs.set(key, set); }
    set.add(handler);
    if (immediate) {
      try { handler(this._state[key], undefined); } catch (e) { console.error(e); }
    }
    return () => {
      const s = this._subs.get(key);
      if (!s) return;
      s.delete(handler);
      if (s.size === 0) this._subs.delete(key);
    };
  }

  _notify(key, value, prev) {
    const set = this._subs.get(key);
    if (set) for (const h of Array.from(set)) {
      try { h(value, prev); } catch (e) { console.error(`[store] subscriber for "${key}" threw`, e); }
    }
    for (const h of Array.from(this._global)) {
      try { h(this._state, key); } catch (e) { console.error('[store] global subscriber threw', e); }
    }
  }

  snapshot() { return { ...this._state }; }

  reset() {
    for (const k of Object.keys(this._state)) delete this._state[k];
    for (const h of Array.from(this._global)) { try { h(this._state, null); } catch (_) { /* noop */ } }
  }
}

export const store = new Store({
  gate: 'idle',            // idle|fingerprint|pow|turnstile|session|ready|error
  gateError: null,
  powProgress: 0,          // 0..1
  powDifficulty: 0,
  keyExpiresAt: 0,
  theme: 'system',
  route: '/',
  status: null,
  players: null,
  toast: null,
});

export default store;
