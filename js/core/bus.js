// @module core/bus
// @depends (none)
// 极简事件总线：跨模块唯一允许的耦合方式。

class EventBus {
  constructor() {
    /** @type {Map<string, Set<Function>>} */
    this._map = new Map();
    this._debug = false;
  }

  on(event, handler) {
    if (typeof handler !== 'function') throw new TypeError('handler must be a function');
    let set = this._map.get(event);
    if (!set) { set = new Set(); this._map.set(event, set); }
    set.add(handler);
    return () => this.off(event, handler);
  }

  once(event, handler) {
    const off = this.on(event, (payload) => { off(); handler(payload); });
    return off;
  }

  off(event, handler) {
    const set = this._map.get(event);
    if (!set) return;
    set.delete(handler);
    if (set.size === 0) this._map.delete(event);
  }

  emit(event, payload) {
    const set = this._map.get(event);
    if (this._debug) console.debug('[bus]', event, payload);
    if (!set) return;
    for (const h of Array.from(set)) {
      try { h(payload); } catch (e) { console.error(`[bus] handler for "${event}" threw`, e); }
    }
  }

  /** 等待某个事件一次，返回 Promise；超时 reject */
  waitFor(event, timeoutMs = 30000) {
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { off(); reject(new Error(`bus.waitFor("${event}") timeout`)); }, timeoutMs);
      const off = this.once(event, (p) => { clearTimeout(timer); resolve(p); });
    });
  }

  clear() { this._map.clear(); }

  debug(on = true) { this._debug = on; }
}

export const bus = new EventBus();

/** 事件名常量（统一在这里登记，避免拼写漂移） */
export const EVT = Object.freeze({
  POW_START: 'pow:start',
  POW_PROGRESS: 'pow:progress',
  POW_DONE: 'pow:done',
  POW_FAIL: 'pow:fail',
  GATE_STATE: 'gate:state',
  GATE_READY: 'gate:ready',
  GATE_FAIL: 'gate:fail',
  GATE_EXPIRED: 'gate:expired',
  GATE_TURNSTILE_NEEDED: 'gate:turnstile-needed',
  API_ERROR: 'api:error',
  THEME_CHANGED: 'theme:changed',
  ROUTE_CHANGED: 'route:changed',
  TOAST: 'ui:toast',
  STATUS_UPDATED: 'status:updated',
  PLAYERS_UPDATED: 'players:updated',
  VIEWER_LOADED: 'viewer:loaded',
  VIEWER_PROGRESS: 'viewer:progress',
});

export default bus;
