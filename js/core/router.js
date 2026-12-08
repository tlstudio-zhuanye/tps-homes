// @module core/router
// @depends core/bus
// 极简路由：hash 路由（静态站无需服务端重写）。支持参数占位 :id、query、前进后退。

import { bus, EVT } from './bus.js';

/**
 * @typedef {{path:string, title?:string, handler:Function, leave?:Function}} Route
 */

export class Router {
  constructor({ mode = 'hash', base = '' } = {}) {
    this.mode = mode;
    this.base = base;
    /** @type {Route[]} */
    this.routes = [];
    this.current = null;
    this._onHash = this._onHash.bind(this);
    this.started = false;
  }

  add(path, handler, { title, leave } = {}) {
    this.routes.push({ path, handler, title, leave });
    return this;
  }

  addAll(list) {
    list.forEach((r) => this.add(r.path, r.handler, r));
    return this;
  }

  start() {
    if (this.started) return;
    this.started = true;
    window.addEventListener('hashchange', this._onHash);
    this._onHash();
  }

  stop() {
    this.started = false;
    window.removeEventListener('hashchange', this._onHash);
  }

  navigate(path, { replace = false } = {}) {
    const target = `#${path.startsWith('/') ? path : `/${path}`}`;
    if (replace) window.history.replaceState(null, '', target);
    else window.location.hash = target;
    this._onHash();
  }

  parse() {
    const raw = this.mode === 'hash' ? (window.location.hash.slice(1) || '/') : (window.location.pathname.slice(this.base.length) || '/');
    const [pathPart, queryPart] = raw.split('?');
    const query = Object.fromEntries(new URLSearchParams(queryPart || ''));
    return { path: pathPart || '/', query };
  }

  match(path) {
    for (const r of this.routes) {
      const params = matchPath(r.path, path);
      if (params) return { route: r, params };
    }
    return null;
  }

  async _onHash() {
    const { path, query } = this.parse();
    const found = this.match(path);
    if (this.current && typeof this.current.route.leave === 'function') {
      try { this.current.route.leave(); } catch (e) { console.error(e); }
    }
    if (!found) {
      bus.emit(EVT.ROUTE_CHANGED, { path, query, route: null });
      return;
    }
    this.current = { route: found.route, params: found.params, path, query };
    if (found.route.title) document.title = found.route.title;
    document.body.dataset.route = found.route.path;
    bus.emit(EVT.ROUTE_CHANGED, this.current);
    try {
      await found.route.handler({ params: found.params, query, path });
    } catch (e) {
      console.error('[router] handler error', e);
    }
  }
}

export function matchPath(pattern, path) {
  const pp = pattern.split('/').filter(Boolean);
  const ap = path.split('/').filter(Boolean);
  if (!pattern.includes('*') && pp.length !== ap.length) return null;
  const params = {};
  for (let i = 0; i < pp.length; i++) {
    const seg = pp[i];
    if (seg === '*') { params['*'] = ap.slice(i).join('/'); return params; }
    if (seg.startsWith(':')) { params[seg.slice(1)] = decodeURIComponent(ap[i] || ''); continue; }
    if (seg !== ap[i]) return null;
  }
  return params;
}

export const router = new Router({ mode: 'hash' });

export default router;
