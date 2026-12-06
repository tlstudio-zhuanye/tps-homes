// @module user/oauth
// @depends core/api,core/config,core/http,core/log,core/storage,core/utils
//
// 第三方登录（QQ / 微信）的**预留接口层**：界面、状态与跳转逻辑全部就位，
// 但当前后端没有实现授权端点，所以任何一个入口都必须在「真正发请求之前」就停住，
// 并明确告诉用户「该登录方式尚未开放」——而不是让人点完按钮等一个 404。
//
// 五个决定性设计（改之前先看这里）：
//  1. providers 一定返回结果，不抛错。后端没上线时回落到本地默认（qq/wechat 均不可用），
//     这样登录界面的渲染逻辑只有一条路径：永远拿到一个结构合法的数组。
//  2. 「能不能用」只认服务端的三件事：enabled === true、configured === true、
//     loginUrl 是 http(s) 绝对地址（或站内 / 开头路径）。只要缺一条就判定不可用。
//     不做「enabled 就放行」的宽松判断 —— 那正是用户点到空白页的根源。
//  3. startOAuth 用**同步抛错**报告「未配置」：它必须能在一个 click 回调里被调用，
//     而浏览器的「允许弹出窗口」只在这一次同步执行期间有效。所有异步检查都提前做完。
//  4. state 用 crypto.randomUUID + 本地存储 + 5 分钟 TTL；校验失败一律按 CSRF 处理，
//     不使用「先放行后提示」的宽松模式（登录态被伪造的代价远高于多一次报错）。
//  5. 本模块只负责「鉴权/回调」这一段。openid → 站内账号的绑定关系是后端的职责，
//     前端不猜测、不缓存 token 明文。

import { api } from '../core/api.js';
import { config } from '../core/config.js';
import { getJSON, postJSON, HttpError } from '../core/http.js';
import { log } from '../core/log.js';
import * as storage from '../core/storage.js';
import { withTimeout, clamp } from '../core/utils.js';

const oauthLog = log.child('user/oauth');

/* ────────────────────────────── 常量 ────────────────────────────── */

/** 受支持的第三方渠道（顺序 = 界面展示顺序）。新增渠道时后端与前端同步登记。 */
export const PROVIDER_IDS = Object.freeze(['qq', 'wechat']);

/** providers 接口失败时的本地默认值：结构与 docs/API.md §5.1 完全一致 */
const DEFAULT_PROVIDERS = Object.freeze([
  { id: 'qq', name: 'QQ', enabled: false, configured: false, loginUrl: '/user/oauth/qq/start' },
  { id: 'wechat', name: '微信', enabled: false, configured: false, loginUrl: '/user/oauth/wechat/start' },
]);

/** providers 列表缓存时长：用户不会在 1 分钟内反复改后端配置 */
const PROVIDERS_TTL_MS = 60_000;
/** 列表请求预算：拿不到就用默认值，不能让登录卡片停在「加载中」 */
const PROVIDERS_TIMEOUT_MS = 12_000;
/** state 有效期。授权页停留时间通常 < 3 分钟，5 分钟足够且不会留太久的窗口 */
const STATE_TTL_MS = 5 * 60_000;
/** 单次换取 token 的预算 */
const EXCHANGE_TIMEOUT_MS = 20_000;
/** state 前缀：同一个 storage 里还存着 theme 等键，前缀让排障时一眼能认出 */
const STATE_KEY_PREFIX = 'oauth.state.';

/** 回调里可能出现的临时参数：处理完必须从地址栏抹掉，避免被收藏或误分享 */
const CALLBACK_PARAMS = new Set([
  'code', 'state', 'error', 'error_code', 'error_description', 'errmsg', 'errcode', 'provider', 'channel',
]);

/** 用户可见文案只在本表维护，避免同一句话在两处写法不同 */
export const OAUTH_TEXT = Object.freeze({
  disabled: '该登录方式尚未开放',
  disabledDetail(configuring) {
    return configuring
      ? '管理员正在配置，完成后这里会自动变成可点击。'
      : '功能开发中，配置完成后会自动开放。';
  },
  /**
   * 绑定前的说明。后端未配置时 startOAuth 会直接给出「尚未开放」，
   * 所以这里的文案必须解释「为什么现在不能点」，而不是催用户去点。
   */
  bindBlocked: '该登录方式尚未开放，暂时无法绑定。',
  bindPending: '绑定流程尚在开发中，开放后会在本页提供入口。',
  stateMismatch: '安全校验未通过：回调参数与本次登录不匹配，请重新发起登录。',
  providerUnknown: '回调里缺少可识别的登录渠道，请重新发起登录。',
  denied: '你取消了授权，登录未完成。',
  codeMissing: '授权回调缺少 code，登录未完成。',
  notImplemented: '服务端尚未实现该登录渠道的回调接口，请稍后再试。',
  network: '网络连接失败，请检查网络后重试。',
  expired: '授权已过期，请重新发起登录。',
});

/* ────────────────────────────── 小工具 ────────────────────────────── */

/**
 * 从任意异常里取出 best-effort 的错误码。
 * 兼容 http.js 的 HttpError（code 在顶层）、统一响应包（code 在 data.error.code）、
 * 以及包体里直接给的 data.reason。
 */
function codeOf(err) {
  if (!err || typeof err !== 'object') return '';
  if (typeof err.code === 'string' && err.code) return err.code;
  const payload = err.data;
  if (payload && typeof payload === 'object') {
    if (payload.error && typeof payload.error.code === 'string') return payload.error.code;
    if (typeof payload.code === 'string') return payload.code;
  }
  return '';
}

/** 取出包体里的 reason（docs/API.md §5.2 用 data.reason 表示「未配置」） */
function reasonOf(err) {
  if (!err || typeof err !== 'object') return '';
  const payload = err.data;
  if (!payload || typeof payload !== 'object') return '';
  if (typeof payload.reason === 'string') return payload.reason;
  if (payload.data && typeof payload.data.reason === 'string') return payload.data.reason;
  if (payload.error && typeof payload.error.reason === 'string') return payload.error.reason;
  return '';
}

/** 站内路径或绝对 http(s) 地址才允许跳转；javascript: / data: 一律拒绝 */
function isSafeLoginUrl(url) {
  if (typeof url !== 'string') return false;
  const value = url.trim();
  if (!value) return false;
  if (value.startsWith('/') && !value.startsWith('//')) return true;
  return /^https?:\/\/[^\s]+$/i.test(value);
}

/** 把服务端给的 loginUrl 解析成绝对地址；站内路径拼到站点根上（不是 API 域） */
function absoluteLoginUrl(loginUrl, providerId) {
  if (isSafeLoginUrl(loginUrl) && !loginUrl.startsWith('/')) return loginUrl.trim();
  if (isSafeLoginUrl(loginUrl)) {
    const base = siteOrigin();
    try {
      return new URL(loginUrl.trim(), base).href;
    } catch (err) {
      oauthLog.warn('loginUrl 拼接失败，回落到约定路径', err);
    }
  }
  return `${siteOrigin()}/user/oauth/${encodeURIComponent(providerId)}/start`;
}

/** 站点根地址：config.siteOrigin，异常配置时回落到当前源，再不行用 www.tlstudio.top */
function siteOrigin() {
  const declared = typeof config.siteOrigin === 'string' ? config.siteOrigin.trim().replace(/\/+$/, '') : '';
  if (/^https?:\/\/[^\s]+$/i.test(declared)) return declared;
  if (typeof location !== 'undefined' && /^https?:$/.test(location.protocol)) return location.origin;
  return 'https://www.tlstudio.top';
}

/** 与 core/api.js 的基址保持一致（本地开发可能调过 setBase） */
function apiBase() {
  try {
    if (api && typeof api.getBase === 'function') {
      const info = api.getBase();
      if (info && typeof info.url === 'string' && info.url) return info.url.replace(/\/+$/, '');
    }
  } catch (err) {
    oauthLog.debug('读取 API 基址失败，回落 config', err);
  }
  return `${config.apiBase}${config.apiPrefix}`.replace(/\/+$/, '');
}

/**
 * 发一个「不需要闸机 key」的请求。
 * 为什么绕开 api.user.*：api.js 的业务请求在闸机未就绪时直接 reject(GATE_NOT_READY)，
 * 而我们希望登录方式的可用性不依赖 PoW —— 一个纯展示的配置接口不该被闸机拦住。
 * 返回统一响应包里的 data；网络/HTTP 失败原样抛出 HttpError。
 */
async function publicRequest(path, { method = 'GET', body, timeout = PROVIDERS_TIMEOUT_MS, headers } = {}) {
  const url = `${apiBase()}${path}`;
  const payload = method === 'GET'
    ? await getJSON(url, { timeout })
    : await postJSON(url, body || {}, { timeout, headers });
  if (payload && typeof payload === 'object' && payload.ok === false) {
    const e = payload.error || {};
    throw new HttpError(e.message || '请求失败', {
      code: e.code || 'INTERNAL',
      status: 200,
      data: payload,
      url,
    });
  }
  if (payload && typeof payload === 'object' && 'data' in payload) return payload.data;
  return payload;
}

/* ────────────────────────────── 规整 ────────────────────────────── */

/**
 * 把服务端返回的一条 provider 规整成界面可直接用的形状。
 * 只对真的对象生效，其余一律丢弃 —— 渲染层不应再判空。
 * @param {any} raw
 * @param {{source: string, reachable: boolean}} meta
 */
function normalizeProvider(raw, meta) {
  if (!raw || typeof raw !== 'object') return null;
  const id = typeof raw.id === 'string' ? raw.id.trim().toLowerCase() : '';
  if (!id) return null;

  const enabled = raw.enabled === true;
  const configured = raw.configured === true;
  const loginUrlOk = isSafeLoginUrl(raw.loginUrl);
  const usable = enabled && configured && loginUrlOk;

  const name = typeof raw.name === 'string' && raw.name.trim()
    ? raw.name.trim().slice(0, 24)
    : id.toUpperCase();

  return Object.freeze({
    id,
    name,
    enabled,
    configured,
    usable,
    loginUrl: usable ? absoluteLoginUrl(raw.loginUrl, id) : '',
    /** 界面按钮的补充说明；null 表示无需额外提示 */
    reason: usable
      ? null
      : (enabled && !configured ? '尚未完成配置' : (enabled && configured ? '登录地址无效' : '尚未开放')),
    source: meta.source,
    reachable: meta.reachable,
  });
}

/**
 * 把任意来源的数据规整成 provider 数组。
 * 接受 { providers: [...] }、数组本身、以及 null/undefined（→ 空数组）。
 * @returns {Array<object>}
 */
function normalizeList(data, meta) {
  const list = Array.isArray(data) ? data : (data && Array.isArray(data.providers) ? data.providers : []);
  const seen = new Set();
  const out = [];
  for (const raw of list) {
    const item = normalizeProvider(raw, meta);
    if (!item || seen.has(item.id)) continue;
    seen.add(item.id);
    out.push(item);
  }
  return out;
}

/** 默认列表（结构固定，直接复用上面的规整逻辑，保证字段形状一致） */
function defaultList(reason = 'default') {
  return normalizeList({ providers: DEFAULT_PROVIDERS.map((p) => ({ ...p })) }, {
    source: reason,
    reachable: false,
  });
}

/* ────────────────────────────── 缓存 ────────────────────────────── */

/**
 * @type {{list: Array<object>, at: number, source: string, error: any}|null}
 * 缓存命中时直接返回同一个数组引用 —— 调用方只读不写（对象已 freeze）。
 */
let cache = null;
/** 进行中的请求，避免登录卡片重绘时连发两次 */
let inflight = null;

/** 清空缓存（管理员改完配置后想让前端立即生效时，控制台里调一下即可） */
export function clearProviderCache() {
  cache = null;
}

/* ────────────────────────────── 提供商列表 ────────────────────────────── */

/**
 * 读取可用的登录方式。
 *
 * **永不 reject**：后端未实现、闸机未就绪、断网、字段缺漏，都会回落到内置默认
 * （qq / wechat 均 enabled:false），调用方永远拿到结构合法的数组。
 *
 * @param {{force?: boolean, ttlMs?: number}} [options]
 *        force=true 跳过缓存，强制重新请求（用户点「重试」时用）
 * @returns {Promise<Array<{id:string,name:string,enabled:boolean,configured:boolean,
 *   usable:boolean,loginUrl:string,reason:string|null,source:string,reachable:boolean}>>}
 */
export async function loadProviders(options = {}) {
  const force = options.force === true;
  const ttl = Number.isFinite(Number(options.ttlMs)) ? Math.max(0, Number(options.ttlMs)) : PROVIDERS_TTL_MS;
  const now = Date.now();

  if (!force && cache && now - cache.at < ttl) return cache.list;
  if (inflight) return inflight;

  const task = (async () => {
    try {
      let data;
      try {
        data = await withTimeout(
          publicRequest('/user/oauth/providers', { timeout: PROVIDERS_TIMEOUT_MS }),
          PROVIDERS_TIMEOUT_MS + 1000,
          '登录方式列表',
        );
      } catch (directErr) {
        // 直连失败（网络/CORS/404）→ 再试一次业务客户端。
        // 原因：部署后 www.tlstudio.top 的 CORS 只放行 API 域自身的调用方，本页直连可能被拦；
        // 而 api.js 的 user.providers() 走的是同一条通路，但会带上统一的错误归一与日志，
        // 也便于将来接入网关层的鉴权头。两次都失败才算真正不可用。
        const client = api && api.user && typeof api.user.providers === 'function' ? api.user : null;
        if (!client) throw directErr;
        oauthLog.debug(`直连登录方式失败（${codeOf(directErr) || 'NETWORK'}），改用 api.user.providers() 重试`);
        data = await client.providers({ cacheMs: 0, force: true });
        data = await withTimeout(Promise.resolve(data), PROVIDERS_TIMEOUT_MS, '登录方式列表');
      }
      const list = normalizeList(data, { source: 'server', reachable: true });
      if (!list.length) {
        // 后端返回了空列表也是一种「没配好」：用默认值兜住，界面才不会出现空白区
        oauthLog.warn('服务端未返回任何登录渠道，使用内置默认值');
        cache = { list: defaultList('empty'), at: Date.now(), source: 'empty', error: null };
      } else {
        cache = { list, at: Date.now(), source: 'server', error: null };
      }
      oauthLog.info(`登录方式：${cache.list.map((p) => `${p.name}=${p.usable ? '可用' : p.reason}`).join('，')}`);
    } catch (err) {
      const code = codeOf(err) || 'UNKNOWN';
      // 404 / NOT_FOUND = 后端还没做这个接口，属于预期内，用 info 级别记日志；
      // 其余（网络、限流）才值得 warn。
      const expected = code === 'NOT_FOUND' || code === 'HTTP_404' || reasonOf(err) === 'not_implemented';
      oauthLog[expected ? 'info' : 'warn'](`登录方式接口不可用（${code}），使用内置默认值`);
      cache = { list: defaultList('fallback'), at: Date.now(), source: 'fallback', error: err };
    }
    return cache.list;
  })().finally(() => {
    if (inflight === task) inflight = null;
  });

  inflight = task;
  return task;
}

/**
 * 按 id 取一个渠道。列表里没有时返回一个「不可用」的占位对象，
 * 这样 startOAuth('qq') 在接口全挂的情况下也只会得到「尚未开放」，而不是抛 undefined。
 * @param {string} id
 * @param {{force?: boolean}} [options]
 */
export async function getProvider(id, options = {}) {
  const key = String(id || '').trim().toLowerCase();
  if (!key) return null;
  const list = await loadProviders(options);
  const hit = list.find((p) => p.id === key);
  if (hit) return hit;
  const fallback = DEFAULT_PROVIDERS.find((p) => p.id === key);
  return Object.freeze({
    id: key,
    name: fallback ? fallback.name : key.toUpperCase(),
    enabled: false,
    configured: false,
    usable: false,
    loginUrl: '',
    reason: '尚未开放',
    source: 'unknown',
    reachable: false,
  });
}

/* ────────────────────────────── state（CSRF） ────────────────────────────── */

/** 生成 state：优先用 crypto.randomUUID（无需额外熵源），缺失时退回 32 字节 hex */
function randomState() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.randomUUID === 'function') {
      return crypto.randomUUID().replace(/-/g, '');
    }
  } catch (err) {
    oauthLog.debug('randomUUID 不可用，改用 getRandomValues', err);
  }
  const bytes = new Uint8Array(16);
  if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
    crypto.getRandomValues(bytes);
  } else {
    // 极老的浏览器：Math.random 不是密码学安全的，但 state 只用于防「跨站回调」，
    // 配合 5 分钟 TTL 与一次性的服务端校验，风险可接受。
    for (let i = 0; i < bytes.length; i += 1) bytes[i] = Math.floor(Math.random() * 256);
  }
  return Array.from(bytes, (b) => b.toString(16).padStart(2, '0')).join('');
}

function stateKey(provider) {
  return `${STATE_KEY_PREFIX}${provider}`;
}

function saveState(provider, state) {
  // 以 provider 为键：同时开两个渠道的授权页时，后发起的会覆盖前一个，
  // 这在实践中只会发生在「用户连点两个按钮」，覆盖比同归于尽更好。
  storage.remove(stateKey(provider));
  storage.set(stateKey(provider), { state, at: Date.now() }, STATE_TTL_MS);
}

/** @returns {{state:string, at:number}|null} 已过期或不合法时返回 null 并顺手清掉 */
function readState(provider) {
  const box = storage.get(stateKey(provider), null);
  if (!box || typeof box !== 'object' || typeof box.state !== 'string') return null;
  if (!Number.isFinite(box.at) || Date.now() - box.at > STATE_TTL_MS) {
    storage.remove(stateKey(provider));
    return null;
  }
  return box;
}

function dropState(provider) {
  storage.remove(stateKey(provider));
}

/* ────────────────────────────── 发起登录 ────────────────────────────── */

/**
 * 发起一次第三方登录。
 *
 * 契约（调用方必须遵守）：
 *   - **在 click 回调里同步调用**：如果浏览器拦截了新窗口（弹出拦截器），
 *     我们会用返回值里的 `url` 做同标签页跳转作为兜底；这需要一个用户手势上下文。
 *   - 失败以**同步异常**报告（`err.code` 为 `'OAUTH_NOT_AVAILABLE'`），不是 Promise reject：
 *     这样调用方不必把「弹 toast」推迟到下一个微任务，也就不会丢掉用户手势。
 *
 * @param {'qq'|'wechat'|string} providerId
 * @param {{forceReload?: boolean, providers?: Array<object>}} [options]
 *        providers 传入已经加载好的列表，避免重复请求
 * @returns {{provider: object, url: string, opened: 'popup'|'navigate'}}
 * @throws {Error & {code:string, provider?:object}} 渠道未开放 / 参数非法 / 无浏览器环境
 */
export function startOAuth(providerId, options = {}) {
  const id = String(providerId || '').trim().toLowerCase();
  if (!id) {
    const err = new Error('缺少登录渠道');
    err.code = 'OAUTH_BAD_PROVIDER';
    throw err;
  }
  if (typeof window === 'undefined' || typeof document === 'undefined') {
    const err = new Error('当前环境不支持跳转授权页');
    err.code = 'OAUTH_UNSUPPORTED';
    throw err;
  }

  const list = Array.isArray(options.providers) && options.providers.length
    ? options.providers
    : (cache ? cache.list : null);

  // 列表还没加载完：不给用户一个「点了没反应」的按钮，明确让他稍候再试。
  // （界面在 loading 期间本来就会禁用按钮，这里是第二道防线。）
  if (!list) {
    const err = new Error('登录方式仍在加载，请稍后重试');
    err.code = 'OAUTH_NOT_READY';
    throw err;
  }

  const provider = list.find((p) => p.id === id) || null;
  const available = provider && provider.usable && provider.loginUrl;
  if (!available) {
    const err = new Error(OAUTH_TEXT.disabled);
    err.code = 'OAUTH_NOT_AVAILABLE';
    err.provider = provider;
    throw err;
  }

  const state = randomState();
  let url;
  try {
    const target = new URL(provider.loginUrl);
    target.searchParams.set('state', state);
    // 部分服务商要求 redirect_uri 精确匹配；由服务端在配置里决定，前端不追加多余参数
    url = target.href;
  } catch (err) {
    oauthLog.error('loginUrl 无法解析，拒绝跳转', { url: provider.loginUrl });
    const bad = new Error('登录地址无效，请联系管理员');
    bad.code = 'OAUTH_BAD_URL';
    throw bad;
  }

  saveState(id, state);
  oauthLog.info(`发起 ${provider.name} 登录（state ${state.slice(0, 6)}…）`);

  // 新标签页打开：用户回到本站时原页面还在，回调结果能写在同一个标签里。
  // 用 noopener 阻止授权页操作 window.opener（第三方页面绝不拿得到本站上下文）。
  let popup = null;
  try {
    popup = window.open(url, `xinghe-oauth-${id}`, 'noopener,width=560,height=680');
  } catch (err) {
    oauthLog.warn('window.open 抛错，改为同标签页跳转', err);
  }

  // 被拦截或环境不允许弹窗：退化为同标签页跳转。这不会丢数据 ——
  // state 存在 localStorage，回调落回本页时仍然能校验。
  if (!popup) {
    oauthLog.info('新窗口被拦截，改为同标签页跳转');
    try {
      window.location.assign(url);
    } catch (err) {
      const failed = new Error('无法跳转到授权页面，请检查浏览器设置');
      failed.code = 'OAUTH_NAVIGATE_FAILED';
      failed.url = url;
      throw failed;
    }
    return { provider, url, opened: 'navigate' };
  }

  return { provider, url, opened: 'popup' };
}

/* ────────────────────────────── 回调处理 ────────────────────────────── */

/** @typedef {{ok:true, provider:string, status:'bound'|'exchanged'|'pending', account?:object, message:string}} OAuthCallbackOk */
/** @typedef {{ok:false, provider:string|null, status:'error'|'denied'|'not-implemented'|'cancelled', code:string, message:string}} OAuthCallbackErr */

/**
 * 在回调地址里找渠道名。
 * 依次尝试：路径段（/user/oauth/qq/callback、/user/callback/qq）、
 * `?provider=` / `?channel=`。找不到返回 null —— 由调用方决定报错还是静默忽略。
 *
 * @param {string} [rawUrl] 省略时用 location.href
 * @param {URLSearchParams|Record<string,string>|string} [query]
 *        省略时读 rawUrl（或当前地址）自带的查询串
 * @returns {string|null}
 */
export function detectProvider(rawUrl, query) {
  let url;
  try {
    url = new URL(rawUrl || (typeof location !== 'undefined' ? location.href : ''), siteOrigin());
  } catch {
    return null;
  }

  // 查询串可能来自 search，也可能来自 hash 路由（#/callback?code=…），两处都收
  let params;
  if (query != null) {
    params = toSearchParams(query) || new URLSearchParams();
  } else {
    params = new URLSearchParams(url.searchParams);
    const mark = url.hash.indexOf('?');
    if (mark >= 0) {
      for (const [k, v] of new URLSearchParams(url.hash.slice(mark + 1)).entries()) {
        if (!params.has(k)) params.append(k, v);
      }
    }
  }

  const path = url.pathname.toLowerCase();
  const segments = path.split('/').filter(Boolean);
  for (const id of PROVIDER_IDS) {
    // 整段匹配优先：避免 "qq" 出现在 "qqq" 这类无关键里被误判
    if (segments.includes(id)) return id;
  }
  // 兼容 /user/oauth_qq_callback 这类用下划线拼接的写法
  for (const id of PROVIDER_IDS) {
    if (segments.some((seg) => seg === `oauth_${id}` || seg === `callback_${id}`)) return id;
  }

  const fromQuery = (params.get('provider') || params.get('channel') || '').trim().toLowerCase();
  if (!fromQuery) return null;
  return fromQuery.slice(0, 32) || null;
}

/**
 * 把 code / state / error 这类一次性参数从地址栏抹掉。
 *
 * 为什么必须做：授权码留在 URL 里会被浏览器历史、书签、截图、聊天记录带走；
 * 刷新页面还会拿同一个 code 再换一次 token（服务端多半已作废，用户只会看到报错）。
 *
 * 同时处理 search 与 hash 两处：回调地址可能是 `/user/?code=…`，
 * 也可能是 hash 路由形态的 `/user/#/callback?code=…`。
 *
 * @param {string} [rawUrl] 省略时用 location.href
 * @returns {boolean} 是否真的改写了地址
 */
export function stripCallbackParams(rawUrl) {
  if (typeof history === 'undefined' || typeof location === 'undefined') return false;
  try {
    const url = new URL(rawUrl || location.href);
    let changed = false;

    const nextSearch = new URLSearchParams();
    for (const [key, value] of url.searchParams.entries()) {
      if (CALLBACK_PARAMS.has(key)) { changed = true; continue; }
      nextSearch.append(key, value);
    }

    let hash = url.hash;
    const mark = hash.indexOf('?');
    if (mark >= 0) {
      const hashPath = hash.slice(0, mark);
      const nextHash = new URLSearchParams(hash.slice(mark + 1));
      for (const key of Array.from(nextHash.keys())) {
        if (CALLBACK_PARAMS.has(key)) { nextHash.delete(key); changed = true; }
      }
      const rest = nextHash.toString();
      hash = rest ? `${hashPath}?${rest}` : hashPath;
    }

    if (!changed) return false;
    const query = nextSearch.toString();
    const clean = `${url.origin}${url.pathname}${query ? `?${query}` : ''}${hash}`;
    history.replaceState(history.state, '', clean);
    oauthLog.debug('已从地址栏移除回调参数');
    return true;
  } catch (err) {
    // 沙箱 iframe / file:// 下 replaceState 可能被拒；地址栏脏一点不影响登录结果
    oauthLog.debug('清理回调参数失败（不影响登录结果）', err);
    return false;
  }
}

/**
 * 是否看起来像一次 OAuth 回调（有 code/state/error 之一）。
 * 同时有 code 与 state 才是正常回调；只有 error 时交给 handleCallback 区分「用户拒绝」。
 * @param {URLSearchParams|Record<string, any>|string} [query]
 */
export function isCallbackQuery(query) {
  const params = toSearchParams(query);
  if (!params) return false;
  return ['code', 'state', 'error', 'errcode', 'error_code'].some((k) => params.has(k));
}

function toSearchParams(query) {
  if (!query) {
    // 不传参 = 「读当前地址」：search 与 hash 路由里的查询串合并，
    // 这样 /user/?code=… 与 /user/#/callback?code=… 两种回调形态都成立
    try {
      const merged = new URLSearchParams(typeof location !== 'undefined' ? location.search : '');
      const hash = typeof location !== 'undefined' ? String(location.hash || '') : '';
      const mark = hash.indexOf('?');
      if (mark >= 0) {
        for (const [k, v] of new URLSearchParams(hash.slice(mark + 1)).entries()) {
          if (!merged.has(k)) merged.append(k, v);
        }
      }
      return merged;
    } catch {
      return null;
    }
  }
  if (query instanceof URLSearchParams) return query;
  if (typeof query === 'string') {
    const raw = query.startsWith('?') ? query.slice(1) : query;
    if (!raw) return null;
    try {
      return new URLSearchParams(raw);
    } catch {
      return null;
    }
  }
  if (typeof query === 'object') {
    const params = new URLSearchParams();
    for (const [k, v] of Object.entries(query)) {
      if (v === undefined || v === null) continue;
      params.set(k, String(v));
    }
    return params;
  }
  return null;
}

/**
 * 处理 OAuth 回调：校验 state → 换取站内会话 → 清理地址栏。
 *
 * **不抛错**：所有失败都收敛成 `{ ok:false, status, code, message }`，
 * 调用方只需要按 status 决定「弹 toast / 显示内联错误 / 直接回登录卡片」。
 *
 * 后端 `/user/oauth/:provider/callback` 尚未实现时，返回 status:'not-implemented'，
 * message 写明原因，**绝不伪造一个登录成功**。
 *
 * @param {URLSearchParams|Record<string,string>|string} query 回调参数（默认读 location.search）
 * @param {{timeoutMs?: number, cleanupUrl?: boolean, apiClient?: object}} [options]
 *        apiClient：测试用，注入带 user.oauthCallback 的客户端
 * @returns {Promise<{ok:boolean, provider:string|null, status:string, code:string, message:string, account?:object}>}
 */
export async function handleCallback(query, options = {}) {
  const cleanup = options.cleanupUrl !== false;
  const params = toSearchParams(query);

  // 回调地址里必然带渠道名（路径段或 ?provider=）：前端不往回调 URL 里塞自定义参数，
  // 避免与服务商的参数名冲突。所以渠道只从当前地址推断，不从入参读。
  const provider = detectProvider();

  const fail = (status, code, message) => {
    if (cleanup) stripCallbackParams();
    return { ok: false, provider, status, code, message };
  };

  if (!params) return fail('error', 'OAUTH_BAD_CALLBACK', '无法解析登录回调参数。');
  if (!isCallbackQuery(params)) {
    // 不是回调：什么都不用提示，调用方据 status 直接忽略即可
    return { ok: false, provider, status: 'cancelled', code: 'OAUTH_NO_CALLBACK', message: '' };
  }

  const code = (params.get('code') || '').trim();
  const state = (params.get('state') || '').trim();
  const errorCode = (params.get('error') || params.get('errcode') || params.get('error_code') || '').trim();
  const errorText = (params.get('error_description') || params.get('errmsg') || '').trim();

  // 1) 用户在授权页点了「拒绝」
  if (!code && errorCode) {
    oauthLog.info(`用户在授权页取消：${errorCode} ${errorText}`.trim());
    // 用户主动拒绝时也把 state 作废，避免它被重放
    if (provider) dropState(provider);
    return fail('denied', 'OAUTH_DENIED', OAUTH_TEXT.denied);
  }

  if (!code) return fail('error', 'OAUTH_CODE_MISSING', OAUTH_TEXT.codeMissing);
  if (!provider) return fail('error', 'OAUTH_PROVIDER_UNKNOWN', OAUTH_TEXT.providerUnknown);

  // 2) state 校验（CSRF）。顺序在换 token 之前：绝不把未经校验的 code 发给服务端。
  const saved = readState(provider);
  if (!saved) return fail('error', 'OAUTH_STATE_MISSING', OAUTH_TEXT.expired);
  if (!state || state !== saved.state) {
    oauthLog.warn(`state 不匹配（收到 ${state ? state.slice(0, 6) : '空'}…）`);
    dropState(provider);
    return fail('error', 'OAUTH_STATE_MISMATCH', OAUTH_TEXT.stateMismatch);
  }
  // 一次性：无论后续成败都先作废，防止同一个 code 被重复提交
  dropState(provider);

  // 3) 换取站内会话
  const client = options.apiClient
    || (api && api.user && typeof api.user.oauthCallback === 'function' ? api.user : null);

  if (!client) {
    oauthLog.warn('api.user.oauthCallback 不存在：后端回调接口尚未实现，登录未完成');
    return fail('not-implemented', 'OAUTH_NOT_IMPLEMENTED', OAUTH_TEXT.notImplemented);
  }

  const timeout = Number.isFinite(Number(options.timeoutMs)) ? clamp(Number(options.timeoutMs), 3000, 120000) : EXCHANGE_TIMEOUT_MS;

  try {
    const data = await withTimeout(
      client.oauthCallback({ provider, code, state }),
      timeout,
      '换取登录会话',
    );
    const account = data && typeof data === 'object' && data.user && typeof data.user === 'object' ? data.user : null;
    oauthLog.info(`${provider} 登录回调处理完成`);
    if (cleanup) stripCallbackParams();
    return {
      ok: true,
      provider,
      status: account ? 'exchanged' : 'pending',
      code: '',
      message: '登录成功',
      ...(account ? { account } : {}),
    };
  } catch (err) {
    const errCode = codeOf(err) || 'NETWORK';
    const reason = reasonOf(err);
    oauthLog.warn(`换取会话失败：${errCode}${reason ? ` / ${reason}` : ''}`);

    if (errCode === 'NOT_FOUND' || errCode === 'HTTP_404' || reason === 'not_configured' || reason === 'not_implemented') {
      return fail('not-implemented', 'OAUTH_NOT_IMPLEMENTED', OAUTH_TEXT.notImplemented);
    }
    if (errCode === 'UNAUTHORIZED' || errCode === 'FORBIDDEN') {
      return fail('error', errCode, '该账号暂无访问权限，或授权已失效，请重新登录。');
    }
    if (errCode === 'NETWORK' || errCode === 'TIMEOUT' || errCode === 'HTTP_500' || errCode === 'INTERNAL') {
      return fail('error', errCode, OAUTH_TEXT.network);
    }
    return fail('error', errCode, (err && err.message) || '登录回调处理失败，请重试。');
  }
}

/**
 * 判断当前地址栏是否是一次未处理的回调。
 * 供 user-app.js 启动时决定「是否要等这一轮回调」。
 */
export function hasPendingCallback() {
  if (typeof location === 'undefined') return false;
  const search = toSearchParams(location.search);
  if (search && isCallbackQuery(search)) return Boolean(detectProvider());
  // hash 路由形态：/#/callback?code=…
  const hash = String(location.hash || '');
  const mark = hash.indexOf('?');
  if (mark < 0) return false;
  const fromHash = toSearchParams(hash.slice(mark + 1));
  return Boolean(fromHash && isCallbackQuery(fromHash) && detectProvider());
}

export default {
  PROVIDER_IDS,
  OAUTH_TEXT,
  loadProviders,
  getProvider,
  clearProviderCache,
  startOAuth,
  handleCallback,
  detectProvider,
  isCallbackQuery,
  hasPendingCallback,
  stripCallbackParams,
  siteOrigin,
};
