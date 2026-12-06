// @module core/http
// @depends core/config core/log core/utils core/bus
// 底层 fetch 封装：超时、JSON、错误归一、重试。带 key 的业务请求见 core/api.js。

import { config, apiUrl } from './config.js';
import { log } from './log.js';
import { withTimeout, retry } from './utils.js';
import { bus, EVT } from './bus.js';

const httpLog = log.child('http');

export class HttpError extends Error {
  constructor(message, { code = 'INTERNAL', status = 0, data = null, url = '' } = {}) {
    super(message);
    this.name = 'HttpError';
    this.code = code;
    this.status = status;
    this.data = data;
    this.url = url;
  }
}

const DEFAULT_TIMEOUT = 15000;

/**
 * @param {string} url
 * @param {RequestInit & {timeout?:number, retries?:number, label?:string, raw?:boolean}} opts
 */
export async function request(url, opts = {}) {
  const {
    timeout = DEFAULT_TIMEOUT,
    retries = 0,
    label = url,
    raw = false,
    headers = {},
    body,
    ...rest
  } = opts;

  const finalHeaders = {
    Accept: 'application/json',
    ...(body && !(body instanceof FormData) && !(body instanceof Blob) ? { 'Content-Type': 'application/json' } : {}),
    ...headers,
  };

  const doFetch = async () => {
    const controller = new AbortController();
    const ac = rest.signal;
    if (ac) {
      if (ac.aborted) controller.abort();
      else ac.addEventListener('abort', () => controller.abort(), { once: true });
    }
    const res = await withTimeout(
      fetch(url, { ...rest, body: typeof body === 'object' && !(body instanceof FormData) && !(body instanceof Blob) ? JSON.stringify(body) : body, headers: finalHeaders, signal: controller.signal, credentials: rest.credentials || 'omit', mode: 'cors', cache: rest.cache || 'no-store' }),
      timeout,
      label,
    );
    if (raw) return res;
    let payload = null;
    const ct = res.headers.get('content-type') || '';
    try {
      payload = ct.includes('json') ? await res.json() : await res.text();
    } catch { payload = null; }
    return { res, payload };
  };

  try {
    const out = retries > 0
      ? await retry(doFetch, { attempts: retries + 1, delay: 350 })
      : await doFetch();
    if (raw) return out;
    const { res, payload } = out;
    if (!res.ok) {
      const err = new HttpError(
        (payload && payload.error && payload.error.message) || `HTTP ${res.status}`,
        { code: (payload && payload.error && payload.error.code) || `HTTP_${res.status}`, status: res.status, data: payload, url },
      );
      throw err;
    }
    return payload;
  } catch (e) {
    // 跨域 API 域名还没配好（例如 www.tlstudio.top 只有 CNAME、没有 A 记录）时，
    // fetch 会抛网络错误。这时退到同源重试一次：nginx 在同一域名下也提供
    // /api/v1，站点因此不会因为「新域名没生效」而整体不可用。
    // 只在网络层失败时触发，业务错误（4xx/5xx）不会走这条路。
    const isNetwork = !(e instanceof HttpError);
    if (isNetwork && config.apiBase && isCrossOrigin(url)) {
      try {
        const sameOriginUrl = new URL(url).pathname + new URL(url).search;
        httpLog.warn(`${label} 跨域不可达，改用同源重试`, { from: config.apiBase });
        const retryOut = await request(sameOriginUrl, { ...opts, retries: 0 });
        return retryOut;
      } catch (fallbackErr) {
        httpLog.warn(`${label} 同源兜底也失败`, { message: fallbackErr && fallbackErr.message });
      }
    }
    const err = e instanceof HttpError ? e : new HttpError(e.message || '网络错误', { code: 'NETWORK', url });
    httpLog.warn(`${label} 失败: ${err.code}`, { status: err.status, message: err.message });
    throw err;
  }
}

/** url 是否指向与当前页面不同的源（跨域） */
function isCrossOrigin(url) {
  try {
    const u = new URL(url, typeof location !== 'undefined' ? location.href : undefined);
    return u.origin !== (typeof location !== 'undefined' ? location.origin : '');
  } catch {
    return false;
  }
}

/** GET JSON */
export function getJSON(path, { query, ...opts } = {}) {
  const url = path.startsWith('http') ? path : apiUrl(path);
  const qs = query ? `?${new URLSearchParams(cleanQuery(query)).toString()}` : '';
  return request(url + qs, { method: 'GET', ...opts });
}

/** POST JSON */
export function postJSON(path, body, opts = {}) {
  const url = path.startsWith('http') ? path : apiUrl(path);
  return request(url, { method: 'POST', body, ...opts });
}

function cleanQuery(q) {
  const out = {};
  for (const [k, v] of Object.entries(q)) {
    if (v === undefined || v === null || v === '' || (Array.isArray(v) && v.length === 0)) continue;
    out[k] = Array.isArray(v) ? v.join(',') : String(v);
  }
  return out;
}

/** 上传 Blob（带进度） */
export function uploadBlob(path, blob, { headers = {}, onProgress, timeout = 60000, method = 'POST' } = {}) {
  const url = path.startsWith('http') ? path : apiUrl(path);
  if (typeof XMLHttpRequest === 'undefined') {
    return request(url, { method, body: blob, headers, timeout });
  }
  return new Promise((resolve, reject) => {
    const xhr = new XMLHttpRequest();
    xhr.open(method, url, true);
    xhr.timeout = timeout;
    xhr.responseType = 'text';
    for (const [k, v] of Object.entries(headers)) xhr.setRequestHeader(k, v);
    if (onProgress && xhr.upload) {
      xhr.upload.onprogress = (e) => { if (e.lengthComputable) onProgress(e.loaded / e.total); };
    }
    xhr.onload = () => {
      let payload = null;
      try { payload = JSON.parse(xhr.responseText); } catch { payload = xhr.responseText; }
      if (xhr.status >= 200 && xhr.status < 300) resolve(payload);
      else reject(new HttpError((payload && payload.error && payload.error.message) || `HTTP ${xhr.status}`, {
        code: (payload && payload.error && payload.error.code) || `HTTP_${xhr.status}`, status: xhr.status, data: payload, url,
      }));
    };
    xhr.onerror = () => reject(new HttpError('网络错误', { code: 'NETWORK', url }));
    xhr.ontimeout = () => reject(new HttpError('请求超时', { code: 'TIMEOUT', url }));
    xhr.send(blob);
  });
}

export function emitApiError(err) { bus.emit(EVT.API_ERROR, err); }

export default { request, getJSON, postJSON, uploadBlob, HttpError, emitApiError };
