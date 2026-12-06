// @module core/config
// @depends core/compliance
// 站点静态配置。所有模块通过 import { config } 使用，禁止各自硬编码。

import { DEFAULT_COMPLIANCE, normalizeCompliance, syncComplianceDom } from './compliance.js';

/** @type {Readonly<Object>} */
export let config = Object.freeze({
  siteName: '星河 NEWWORK',
  siteShort: '星河',
  siteSlogan: '一个充满创意与冒险的 Minecraft 服务器',
  siteOrigin: 'https://www.tlstudio.top',
  // 生产：官网 www.tlstudio.top，API 走 www.tlstudio.top（同一套后端，nginx 按 server_name 分流）
  apiBase: '',
  apiPrefix: '/api/v1',
  skinUrl: 'https://skin.tlstudio.top',
  gameAddress: 'mc.tps.homes',  // 两个服共用的 Java 版入口；客户端按 SRV 记录选择端口
  // 状态页地址：默认站内相对路径（跟随当前域名），后台「设置 → 站点信息 → 状态页 URL」
  // 可以覆盖成任意绝对地址（例如 https://www.tlstudio.top/status/）。
  statusUrl: '/status/',

  turnstile: {
    siteKey: '',
    script: 'https://challenges.cloudflare.com/turnstile/v0/api.js?render=explicit',
    enabled: false,
  },

  pow: {
    difficulty: 20,
    algorithm: 'sha256-multi-round',
    rounds: 3,
    workerUrl: new URL('../pow/worker.js', import.meta.url).href,
  },

  keyTtlSec: 600,
  keyRefreshLeadSec: 60,

  // 生产环境：不再有离线模式分支（/meta 的 demo=false 时后端也不会返回离线快照）
  demo: false,

  // 备案信息：默认「未填写」，拿到 /meta 后由 applyRemoteSiteLinks 覆盖
  compliance: DEFAULT_COMPLIANCE,
  // 后台配置的人物介绍（空数组 = 用首页内置成员）
  remoteTeam: [],

  // 社交 / 外链
  links: {
    qqGroup: '',
    qqGroupNumber: '1130934610',
    qqGroup2: '',
    qqGroup2Number: '',
    bilibili: 'https://space.bilibili.com/3493274618694180',
    douyin: '',
    github: 'https://github.com/OCE-MTXF',
    partner: 'https://tlstudio.top/',
    skin: 'https://skin.tlstudio.top/',
    // 可被后台设置覆盖（见 applyRemoteSiteLinks）
    status: '/status/',
  },

  // 状态页轮询
  poll: {
    statusMs: 30000,
    playersMs: 30000,
    incidentsMs: 60000,
  },

  // 投影预览
  viewer: {
    textureBase: 'https://skin.tlstudio.top/',
    textureFallback: 'https://skin.tps.homes/',
    maxLocalBytes: 2 * 1024 * 1024,
    maxUploadBytes: 8 * 1024 * 1024,
    maxBlocks: 2_000_000,
  },

  /** 运行时覆盖：window.__XINGHE_CONFIG__ 可覆盖同名字段（部署时免改源码） */
  ...(typeof window !== 'undefined' && window.__XINGHE_CONFIG__ ? window.__XINGHE_CONFIG__ : {}),
});

/**
 * API 域名按「当前页面所在域名」自适应，而不是写死一个。
 *
 * 目标形态：官网 www.tlstudio.top → 调用 www.tlstudio.top。
 * 但迁移期间 www.tlstudio.top 可能还没解析（EdgeOne 里只有 CNAME，没有 A 记录），
 * 写死就会让线上整站挂掉。所以：
 *   1. xinghe.cn 家族 → https://www.tlstudio.top（国内正式域名）
 *   2. tps.homes 家族 → https://www.tlstudio.top（当前线上，Cloudflare 代理）
 *   3. 其它/本地 → 同源（相对路径 /api/v1，打到同一个 nginx）或本机 8787
 * 想强制覆盖：页面里更早地设置 window.__XINGHE_API_BASE__。
 */
const API_BASE_BY_HOST = Object.freeze({
  'www.tlstudio.top': '',
  'tlstudio.top': '',
  'tps.homes': '',
  'www.tps.homes': '',
});

if (typeof window !== 'undefined') {
  const host = String(window.location.hostname || '').toLowerCase();
  const isLocal = host === 'localhost' || host === '127.0.0.1' || host === '::1' || host.endsWith('.local');
  const override = typeof window.__XINGHE_API_BASE__ === 'string' ? window.__XINGHE_API_BASE__.trim() : '';
  const mapped = API_BASE_BY_HOST[host] || '';

  if (override) {
    config = Object.freeze({ ...config, apiBase: override.replace(/\/+$/, '') });
  } else if (isLocal) {
    const port = window.__XINGHE_API_PORT__ || '8787';
    config = Object.freeze({ ...config, apiBase: `${window.location.protocol}//${host}:${port}`, local: true });
  } else if (mapped) {
    config = Object.freeze({ ...config, apiBase: mapped });
  } else {
    // 未知域名（例如直接用 IP 访问）：走同源，最稳
    config = Object.freeze({ ...config, apiBase: '' });
  }
}

/** 拼接 API 绝对地址 */
export function apiUrl(path) {
  const p = path.startsWith('/') ? path : `/${path}`;
  // 幂等：调用方若已带 /api/v1 前缀（例如 api.js 的 buildUrl 产出），不再重复拼接
  if (config.apiPrefix && p.startsWith(`${config.apiPrefix}/`)) return `${config.apiBase}${p}`;
  return `${config.apiBase}${config.apiPrefix}${p}`;
}

/** 站点内相对资源地址 */
export function assetUrl(path) {
  const p = path.startsWith('/') ? path : `/${path}`;
  return p;
}

/**
 * 应用后端 /meta 返回的站点链接（后台「设置 → 站点信息」里的值）。
 * 状态页地址优先取 site.statusUrl，其次 links.status；两者都可为空。
 * 拿到新地址后同步重写页面上所有 [data-status-link] 链接，
 * 这样"状态页指向哪里"完全由后台决定，前端不再写死域名。
 * @param {{site?:Object, links?:Object}|null} meta
 * @returns {string} 生效的状态页地址
 */
export function applyRemoteSiteLinks(meta) {
  if (!meta || typeof meta !== 'object') return config.statusUrl;
  const site = meta.site && typeof meta.site === 'object' ? meta.site : {};
  const links = meta.links && typeof meta.links === 'object' ? meta.links : {};
  const pickText = (...values) => {
    for (const v of values) {
      if (typeof v === 'string' && v.trim()) return v.trim();
    }
    return '';
  };

  const statusUrl = pickText(site.statusUrl, links.status, config.statusUrl);
  const skinUrl = pickText(site.skinUrl, links.skin, config.skinUrl);
  const mergedLinks = {
    ...config.links,
    ...Object.fromEntries(
      Object.entries(links).filter(([, v]) => typeof v === 'string' && v.trim()),
    ),
    status: pickText(links.status, statusUrl),
  };

  config = Object.freeze({
    ...config,
    statusUrl,
    skinUrl,
    links: Object.freeze(mergedLinks),
    // /meta 的 demo 字段是后端事实来源
    demo: meta.site && meta.site.demo === true,
    // 备案信息（后台可填：展示在页脚下方）
    compliance: normalizeCompliance(site.compliance),
    // 人物介绍（后台可填：首页管理组区块）
    remoteTeam: Array.isArray(site.team) ? site.team : [],
  });

  if (typeof document !== 'undefined') {
    for (const node of document.querySelectorAll('[data-status-link]')) {
      if (node instanceof HTMLAnchorElement) node.href = statusUrl;
    }
    // 统一刷新所有 [data-compliance] 容器（页脚、后台、404 页共用）
    try {
      syncComplianceDom(normalizeCompliance(site.compliance));
    } catch {
      /* 备案信息渲染失败不影响页面 */
    }
  }
  return statusUrl;
}

/**
 * 任何页面都可以调用：拉一次 /meta，把页脚备案信息与站内链接换成后台配置。
 *
 * 存在的意义：状态页 / 服务页 / 投影页 / 用户中心都不是站点首页模块，
 * 它们不加载 site/announcements.js，如果不主动补这一枪，
 * 后台填了 ICP 备案号后这些页面的页脚会一直停在静态占位文案。
 *
 * 闸机未就绪时 api.meta() 会以 GATE_NOT_READY 拒绝，所以这里同时订阅
 * GATE_READY 再补一次；成功后就退订，避免每次开门都重复请求。
 *
 * @returns {void}
 */
export function refreshSiteMeta() {
  if (typeof document === 'undefined') return;
  // 页面上没有任何需要 /meta 的占位时，一个请求都不发
  if (!document.querySelector('[data-compliance], [data-status-link]')) return;

  let done = false;
  /** @type {(() => void)|null} */
  let unsubscribe = null;

  const finish = () => {
    done = true;
    if (typeof unsubscribe === 'function') {
      try {
        unsubscribe();
      } catch {
        /* 退订失败无关紧要 */
      }
      unsubscribe = null;
    }
  };

  const run = () => {
    if (done) return;
    import('./api.js')
      .then((mod) => mod.api.meta())
      .then((meta) => {
        applyRemoteSiteLinks(meta);
        finish();
      })
      .catch(() => {
        // 闸机没就绪 / 网络错误：等 GATE_READY 再试，或保持静态占位
      });
  };

  import('./bus.js')
    .then(({ bus, EVT }) => {
      if (done) return;
      const handler = () => run();
      bus.on(EVT.GATE_READY, handler);
      unsubscribe = () => bus.off(EVT.GATE_READY, handler);
    })
    .catch(() => {});

  run();
}

export default config;
