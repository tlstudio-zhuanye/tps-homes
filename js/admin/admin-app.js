// @module admin/admin-app
// @depends core/api,core/bus,core/config,core/dom,core/icons,core/log,core/router,core/storage,core/store,core/theme,core/ui,core/utils,gate/gate,gate/ui,gate/turnstile,admin/auth,admin/login,admin/admin-api
//
// 后台管理端的唯一入口（web/admin/index.html 里只加载这一个 module）。
//
// 本模块**不创建布局**：admin/index.html 已经把两种状态（#login-shell / #admin-shell）
// 与全部钩子写好了，并把钩子清单登记在文件头注释里。这里只做四件事：
//   1. 开关两种状态（hidden 属性）+ 维护页头、面包屑、侧栏高亮、闸机胶囊；
//   2. 路由守卫 + 视图懒加载 + 视图卸载（leave()）；
//   3. 把会话（admin/auth.js）与视图数据层（admin/admin-api.js）接起来；
//   4. 全局 toast、错误兜底、键盘可达性。
//
// 启动顺序是硬约束，改之前先想清楚代价：
//   错误兜底 → 主题 → 闸机 UI 与订阅 → 等 DOM → 登录卡片先出现 → 闸机静默启动
//   → 恢复既有会话（最多等 12s）→ 绑路由 → 渲染视图。
//
// 六条不能违反的原则：
//  1. **首屏不等闸机**。指纹采集（canvas/webgl/audio）会占满主线程数秒；串行等待等于白屏。
//     登录卡片先出，闸机在背后跑，用户点提交时才 await（见 admin/auth.js）。
//  2. **先订阅再启动**。闸机一开跑就连续发 GATE_STATE；胶囊与会话失效提示的订阅必须在此之前挂好。
//  3. **没有会话就一定在登录页**。auth.isLoggedIn() 是唯一判据 —— 本地自说自话的"已登录"不算数。
//  4. **视图懒加载且可缺失**。视图是 `./view-<id>.js`，由别的子智能体并行开发；
//     缺文件只显示"尚未实现"的空状态，绝不能让整个后台挂掉。
//  5. **hash 只认以 / 开头的路径**：`#admin-main` 这类页内锚点（HTML 的「跳到主要内容」）
//     不是路由，直接放行给浏览器，绝不能触发重渲染。
//  6. **token 由 admin-api.js 从 auth 读取**（bindSession），视图不用关心 Authorization 头。

import { api } from '../core/api.js';
import { bus, EVT } from '../core/bus.js';
import { config, refreshSiteMeta } from '../core/config.js';
import { $$, h, clear, setText, show, hide, domReady } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { log } from '../core/log.js';
import { router } from '../core/router.js';
import { store } from '../core/store.js';
import * as storage from '../core/storage.js';
import { initTheme, getTheme, getResolvedTheme, cycleTheme } from '../core/theme.js';
import { toast, confirm, spinner, destroyUI } from '../core/ui.js';
import { withTimeout } from '../core/utils.js';
import { gate } from '../gate/gate.js';
import { mountDemoBadge } from '../gate/ui.js';
import { loadTurnstile, isLoaded as isTurnstileLoaded } from '../gate/turnstile.js';
import { auth } from './auth.js';
import { mount as mountLogin } from './login.js';
import { adminApi } from './admin-api.js';

const appLog = log.child('admin');

/* ============================================================================
 * 常量
 * ========================================================================== */

const APP_VERSION = '1.0.0';

/** core/bus.js 没有 GATE_FAIL 常量；与 gate.js、gate/ui.js 用同一个兜底字符串 */
const EVT_GATE_FAIL = EVT.GATE_FAIL || 'gate:fail';
const ADMIN_EVENTS = auth.ADMIN_EVENTS;

/** 侧栏折叠偏好（与主题键一样走 core/storage.js 的命名空间） */
const KEY_SIDEBAR = 'admin:sidebar';
/** 抽屉断点，必须与 admin.css §13 的 @media (max-width: 1023px) 保持一致 */
const NAV_DRAWER_QUERY = '(max-width: 1023px)';
/** 桌面宽度：只有在这个宽度下才恢复"折叠"偏好 */
const NAV_DESKTOP_QUERY = '(min-width: 1024px)';

const LOGIN_PATH = '/login';
const DEFAULT_PATH = '/overview';

/** 恢复会话的总预算：超时就用缓存身份进控制台，校验在后台继续 */
const SESSION_RESTORE_TIMEOUT_MS = 12_000;
/** 同一错误在这个窗口内只完整记一次，防止轮询把 400 条日志缓冲刷满 */
const ERROR_DEDUPE_MS = 5_000;
const MAX_ERROR_BUCKETS = 60;

/* ============================================================================
 * 页面表
 * ========================================================================== */

/**
 * 页面表：id 同时是视图模块名（./view-<id>.js）与路由（#/<id>）。
 * label 与 HTML 里的菜单文案保持一致（组件状态 / 事件管理 …），
 * 这样页头标题、面包屑、导航三者读起来是同一个词。
 */
const PAGES = Object.freeze([
  {
    id: 'overview', label: '概览', navLabel: '概览', group: '控制台', source: '/api/v1/admin/overview',
    desc: '关键指标、闸机通过率与最近事件。左侧菜单切换页面，右上角可搜索或切换主题。',
    keywords: ['概览', '首页', '控制台', '指标', 'overview', 'dashboard'],
  },
  {
    id: 'components', label: '组件状态', navLabel: '组件状态', group: '监控', source: '/api/v1/admin/components',
    desc: '状态页上每个组件都对应一行：改状态、停用或编辑描述，保存后立即反映到前台。',
    keywords: ['组件', '状态', '服务', '节点', 'component', 'status'],
  },
  {
    id: 'incidents', label: '事件管理', navLabel: '事件管理', group: '运营', source: '/api/v1/admin/incidents',
    desc: '发布故障事件与计划维护，追加进展说明；每条状态变更都会留痕。',
    keywords: ['事件', '故障', '维护', '通告', 'incident', 'maintenance'],
  },
  {
    id: 'announcements', label: '公告管理', navLabel: '公告管理', group: '运营', source: '/api/v1/admin/announcements',
    desc: '站点公告的发布与下线，公告会出现在官网首页横幅。',
    keywords: ['公告', '通知', '横幅', 'announcement', 'notice'],
  },
  {
    id: 'users', label: '用户中心', navLabel: '用户中心', group: '运营', source: '/api/v1/admin/users',
    desc: '用户中心账号列表，QQ / 微信绑定情况一览（OAuth 仍为预留）。',
    keywords: ['用户', '账号', '绑定', 'qq', '微信', 'user', 'account'],
  },
  {
    id: 'security', label: '闸机与安全', navLabel: '闸机与安全', group: '系统', source: '/api/v1/admin/audit',
    desc: '闸机会话、浏览器指纹与 Turnstile 状态，以及后台访问的审计线索。',
    keywords: ['闸机', '安全', '指纹', '人机验证', 'turnstile', 'pow', 'security', 'key'],
  },
  {
    id: 'settings', label: '系统设置', navLabel: '系统设置', group: '系统', source: '本地配置（xinghe:* 存储键）',
    desc: '站点基础配置、外观与调试开关。改动默认只保存在本机浏览器。',
    keywords: ['设置', '配置', '外观', '主题', '深色', 'setting', 'config', 'theme'],
  },
  {
    id: 'audit', label: '操作审计', navLabel: '操作审计', group: '系统', source: '/api/v1/admin/audit',
    desc: '后台操作的完整审计轨迹，可按时间、账号与动作筛选，并导出留档。',
    keywords: ['审计', '日志', '操作记录', 'audit', 'log'],
  },
]);

/** 视图模块的导出名（动态 import 的说明符必须是字面量，所以这里写成函数表） */
const VIEW_LOADERS = Object.freeze({
  overview: () => import('./view-overview.js'),
  components: () => import('./view-components.js'),
  incidents: () => import('./view-incidents.js'),
  announcements: () => import('./view-announcements.js'),
  users: () => import('./view-users.js'),
  security: () => import('./view-security.js'),
  settings: () => import('./view-settings.js'),
  audit: () => import('./view-audit.js'),
});

function findPage(id) {
  return PAGES.find((page) => page.id === id) || null;
}

/**
 * 视图模块缺失时的一次性告警。
 *
 * 为什么在**启动时**就预判，而不是等第一个 import 失败再处理：
 * 浏览器会把失败的动态 import 记进模块映射（module map）并按 URL 缓存失败结果，
 * 网络抖一下就永久变成"这个页面没实现"，只有刷新才能恢复。
 * 先用一次同步 HEAD 探测把"文件不存在"与"网络抖动"分开：
 *   - 404 / 405（静态服务器不允许 HEAD）→ 视为未交付，直接走空状态，不碰 import；
 *   - 2xx 或网络错误 → 照常 import，失败就按真错误处理，并允许重试。
 * 探测结果是 Promise，import 之前 await 它，因此不会出现"先 import 失败"的竞态。
 *
 * @type {Map<string, Promise<boolean>>}
 */
const viewAvailability = new Map();

/** @param {string} id @returns {Promise<boolean>} 是否值得尝试 import */
function ensureViewAvailable(id) {
  const cached = viewAvailability.get(id);
  if (cached) return cached;
  const probe = (async () => {
    if (typeof fetch !== 'function') return true;
    try {
      const response = await fetch(new URL(`./view-${id}.js`, import.meta.url).href, {
        method: 'HEAD',
        cache: 'no-store',
      });
      if (response.status === 404 || response.status === 410) return false;
      return true;
    } catch {
      // file:// 或离线环境拿不到响应：交给 import 去暴露真实错误
      return true;
    }
  })();
  viewAvailability.set(id, probe);
  return probe;
}

/* ============================================================================
 * 运行时状态
 * ========================================================================== */

const runtime = {
  startedAt: Date.now(),
  errors: 0,
  /** @type {{at:number, context:string, code:string, message:string}|null} */
  lastError: null,
  /** @type {Map<string, {count:number, at:number}>} */
  errorBuckets: new Map(),
};

/** @type {Promise<any>|null} */
let bootPromise = null;

/** 从 HTML 抓到的宿主（setupHosts 之后有效） */
const ui = {
  loginShell: null,
  adminShell: null,
  main: null,
  view: null,
  pageTitle: null,
  pageEyebrow: null,
  pageDesc: null,
  pageActions: null,
  pageMeta: null,
  breadcrumb: null,
  announcer: null,
  userMenu: null,
  userMenuButton: null,
  userName: null,
  userAvatar: null,
  userMenuName: null,
  userMenuMeta: null,
  navToggle: null,
  navBackdrop: null,
  sidebar: null,
  gateDot: null,
  gateText: null,
  gatePill: null,
  gatePillTime: null,
  gatePillSr: null,
  logoutButtons: [],
  collapseButton: null,
  searchInput: null,
  searchClear: null,
  themeToggle: null,
};

/** @type {{id:string, handle:any}|null} */
let activeView = null;
/** 每次切页自增：懒加载回来时用它判断"用户是不是已经走开了" */
let viewToken = 0;
/** 是否已经渲染过至少一个视图（决定切页后要不要抢焦点） */
let hasRenderedView = false;
/** @type {Map<string, Promise<any>>} */
const moduleCache = new Map();

/** @type {ReturnType<typeof mountLogin>|null} */
let loginView = null;
/** @type {{destroy:Function}|null} */
let navMediaQuery = null;
/** @type {Promise<any>|null} */
let turnstilePreload = null;

/** 未登录时用户想去的页面：登录成功后回到这里 */
let pendingPath = '';
let sessionRestoreStarted = false;
let gateFailed = false;
let gateReadyLogged = false;
/** 视图模块缺失的一次性告警，避免每次切页都刷一遍 */
const missingViewLogged = new Set();

/* ============================================================================
 * 图标
 * ========================================================================== */

/** 统一走 core/icons.js：path 数据来自本地 lucide.js，不引 CDN、不自绘 */
function glyph(name, size = 18) {
  return icon(name, { size });
}

/* ============================================================================
 * 错误兜底
 * ========================================================================== */

function errorBucketKey(err) {
  return `${(err && err.name) || 'Error'}:${(err && err.message) || String(err)}`;
}

/** @returns {boolean} true 表示值得完整记一条日志 */
function shouldRecordError(err) {
  runtime.errors += 1;
  runtime.lastError = {
    at: Date.now(),
    context: '',
    code: (err && err.code) || '',
    message: (err && err.message) || String(err),
  };
  const key = errorBucketKey(err);
  const now = Date.now();
  const prev = runtime.errorBuckets.get(key);
  if (prev && now - prev.at < ERROR_DEDUPE_MS) {
    prev.count += 1;
    prev.at = now;
    return false;
  }
  if (runtime.errorBuckets.size >= MAX_ERROR_BUCKETS) {
    const entries = Array.from(runtime.errorBuckets.entries()).sort((a, b) => a[1].at - b[1].at);
    for (const [k] of entries.slice(0, Math.ceil(entries.length / 2))) runtime.errorBuckets.delete(k);
  }
  runtime.errorBuckets.set(key, { count: 1, at: now });
  return true;
}

/**
 * 统一错误处理：进日志缓冲（后台可下载）+ 开发模式额外打印原始对象。
 * @param {any} err
 * @param {string} context 出错位置的人类可读描述
 */
function handleError(err, context) {
  const error = err instanceof Error ? err : new Error(typeof err === 'string' ? err : String(err));
  const worth = shouldRecordError(error);
  if (runtime.lastError) runtime.lastError.context = context;
  if (!worth) return;
  appLog.error(`${context}：${error.message}`, {
    name: error.name,
    code: typeof error.code === 'string' ? error.code : '',
    stack: (error.stack || '').split('\n').slice(0, 6).join('\n'),
  });
}

function installErrorHandlers() {
  if (typeof window === 'undefined') return;
  if (window.__XINGHE_ADMIN_ERRORS__) return;
  window.__XINGHE_ADMIN_ERRORS__ = true;

  window.onerror = (message, source, lineno, colno, error) => {
    const err = error instanceof Error ? error : new Error(String(message || '未知脚本错误'));
    handleError(err, `未捕获异常 ${source || 'inline'}:${lineno || 0}:${colno || 0}`);
    // 返回 false：保留浏览器默认的控制台输出，排障时信息越全越好
    return false;
  };

  window.addEventListener('unhandledrejection', (event) => {
    const reason = event.reason;
    const err = reason instanceof Error
      ? reason
      : new Error(typeof reason === 'string' ? reason : '未处理的 Promise 拒绝');
    handleError(err, '未处理的 Promise 拒绝');
  });

  // api.js 的失败会广播到这里：后台任何一次请求挂掉都要在界面上有回声。
  // 视图自己会渲染错误态，所以只对"没人接管"的几类给 toast，避免同一件事弹两次。
  bus.on(EVT.API_ERROR, (err) => {
    if (!err) return;
    if (err.code === 'ABORTED' || err.code === 'GATE_NOT_READY' || err.code === 'UNAUTHORIZED') return;
    if (!ui.adminShell || ui.adminShell.hidden) return;
    toast(`请求失败：${(err && err.message) || '未知错误'}`, { type: 'error', duration: 5000 });
  });
}

/* ============================================================================
 * 状态面板
 * ========================================================================== */

/**
 * 标准状态（加载中 / 未实现 / 错误）。
 * 全部用 DOM 构造而不是 innerHTML：文案里可能有后端返回的任意字符。
 *
 * @param {{tone?:'loading'|'missing'|'error', icon?:string, title:string,
 *          desc?:string|string[], actions?:Array<{label:string, onClick?:Function, variant?:string, icon?:string}>}} [options]
 */
function statusPanel({ tone = 'missing', icon: iconName = 'info', title, desc = '', actions = [] } = {}) {
  const descLines = (Array.isArray(desc) ? desc : [desc]).filter(Boolean);

  const actionRow = h('div', { class: 'empty-state-actions' });
  for (const action of actions) {
    const button = h('button', {
      type: 'button',
      class: `btn ${action.variant || 'btn-outline'}`,
    }, [action.icon ? glyph(action.icon, 16) : null, action.label]);
    button.addEventListener('click', () => {
      try {
        const out = action.onClick && action.onClick();
        if (out && typeof out.catch === 'function') out.catch((err) => handleError(err, `动作「${action.label}」`));
      } catch (err) {
        handleError(err, `动作「${action.label}」`);
      }
    });
    actionRow.appendChild(button);
  }

  return h('div', {
    // 只用 components.css 里真实存在的类：empty-state / empty-state-sm / 各 *_title
    class: 'empty-state empty-state-sm',
    role: tone === 'error' ? 'alert' : null,
  }, [
    h('span', { class: 'empty-state-icon', 'aria-hidden': 'true' }, [
      tone === 'loading' ? spinner(22) : glyph(iconName, 22),
    ]),
    h('p', { class: 'empty-state-title', text: title }),
    ...descLines.map((line) => h('p', { class: 'empty-state-desc', text: String(line) })),
    actions.length ? actionRow : null,
  ]);
}

/* ============================================================================
 * 宿主
 * ========================================================================== */

/** 按 id 取 HTML 里的节点（找不到不算错误，只记一条 debug） */
function byId(id) {
  const el = document.getElementById(id);
  if (!el) appLog.debug(`HTML 缺少 #${id}，相关功能会降级`);
  return el instanceof HTMLElement ? el : null;
}

function setupHosts() {
  ui.loginShell = byId('login-shell') || document.querySelector('[data-role="login-shell"]');
  ui.adminShell = byId('admin-shell') || document.querySelector('[data-role="admin-shell"]');
  ui.main = byId('admin-main') || document.querySelector('.admin-content');
  ui.view = byId('admin-view') || document.querySelector('[data-role="admin-view"]');
  ui.pageTitle = document.querySelector('[data-role="page-title"]');
  ui.pageEyebrow = document.querySelector('[data-role="page-eyebrow"]');
  ui.pageDesc = document.querySelector('[data-role="page-desc"]');
  ui.pageActions = document.querySelector('[data-role="page-actions"]');
  ui.pageMeta = document.querySelector('[data-role="page-meta"]');
  ui.breadcrumb = byId('admin-breadcrumb') || document.querySelector('[data-role="breadcrumb"]');
  ui.announcer = byId('admin-route-announcer') || document.querySelector('[data-role="route-announcer"]');

  ui.userMenu = byId('admin-user-menu') || document.querySelector('.admin-user-menu');
  ui.userMenuButton = document.querySelector('[data-role="user-menu-button"]');
  ui.userName = document.querySelector('[data-role="user-name"]');
  ui.userAvatar = document.querySelector('[data-role="user-avatar"]');
  ui.userMenuName = document.querySelector('[data-role="user-menu-name"]');
  ui.userMenuMeta = document.querySelector('[data-role="user-menu-meta"]');

  ui.navToggle = document.querySelector('[data-role="nav-toggle"]');
  ui.navBackdrop = document.querySelector('[data-role="nav-backdrop"]');
  ui.sidebar = byId('admin-sidebar') || document.querySelector('.admin-sidebar');
  ui.gateDot = document.querySelector('[data-role="gate-state-dot"]');
  ui.gateText = document.querySelector('[data-role="gate-state-text"]');
  ui.gatePill = byId('admin-gate-pill') || document.querySelector('[data-role="gate-key-pill"]');
  ui.gatePillTime = document.querySelector('[data-role="gate-key-time"]');
  ui.gatePillSr = document.querySelector('[data-role="gate-key-sr"]');
  ui.collapseButton = document.querySelector('[data-role="sidebar-collapse"]');
  ui.searchInput = byId('admin-search-input') || document.querySelector('[data-role="search-input"]');
  ui.searchClear = document.querySelector('[data-role="search-clear"]');
  ui.themeToggle = document.querySelector('[data-role="theme-toggle"]');
  ui.logoutButtons = $$('[data-role="logout"]');
}

/* ============================================================================
 * 两种状态：登录 / 控制台
 * ========================================================================== */

/** 显示登录态、隐藏控制台（HTML 注释里的切换契约） */
function showLoginState() {
  teardownView();
  if (ui.adminShell) hide(ui.adminShell);
  if (ui.loginShell) show(ui.loginShell);
  document.body.dataset.adminState = 'login';
  document.body.style.overflow = '';
  document.title = `登录 · ${config.siteShort} 后台`;

  if (!loginView && ui.loginShell) {
    loginView = mountLogin({ go: (path) => go(path) });
  } else if (loginView) {
    loginView.focus();
  }
  // 登录页才需要 Turnstile；进控制台后再预加载毫无意义
  preloadTurnstile();
}

/** 显示控制台、隐藏登录态 */
function showConsoleState() {
  if (loginView) {
    try {
      loginView.leave();
    } catch (err) {
      handleError(err, '登录视图卸载');
    }
    loginView = null;
  }
  if (ui.loginShell) hide(ui.loginShell);
  if (ui.adminShell) show(ui.adminShell);
  document.body.dataset.adminState = 'console';

  syncUserChrome();
  syncSidebarGate(gate.isReady() ? 'ready' : gate.getState());
  gatePillTick();
  // 折叠偏好只在桌面宽度下恢复：窄屏折叠只会让菜单变成一排看不懂的图标
  const desktop = typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia(NAV_DESKTOP_QUERY).matches
    : true;
  setCollapsed(desktop && readCollapsedPreference());
  setNavOpen(false);
}

/* ============================================================================
 * 顶栏 / 侧栏 chrome
 * ========================================================================== */

function syncUserChrome() {
  const user = auth.getUser() || {};
  const name = user.name || '管理员';
  const role = user.role || '';
  const initial = String(name).slice(0, 1) || '管';

  setText(ui.userName, name);
  setText(ui.userAvatar, initial);
  setText(ui.userMenuName, name);
  setText(ui.userMenuMeta, role ? `${user.id || name} · ${role}` : `${user.id || name}`);
}

function isCollapsed() {
  return Boolean(ui.adminShell && ui.adminShell.classList.contains('is-collapsed'));
}

function readCollapsedPreference() {
  try {
    return storage.get(KEY_SIDEBAR, null) === 'collapsed';
  } catch {
    return false;
  }
}

function setCollapsed(collapsed) {
  if (!ui.adminShell) return;
  ui.adminShell.classList.toggle('is-collapsed', collapsed);
  if (ui.collapseButton) {
    ui.collapseButton.setAttribute('aria-expanded', collapsed ? 'false' : 'true');
    ui.collapseButton.title = collapsed ? '展开侧栏' : '收起侧栏';
  }
  try {
    storage.set(KEY_SIDEBAR, collapsed ? 'collapsed' : 'expanded');
  } catch (err) {
    appLog.debug('侧栏偏好写入失败', err);
  }
}

function isNavOpen() {
  return Boolean(ui.adminShell && ui.adminShell.classList.contains('is-nav-open'));
}

function setNavOpen(open) {
  if (!ui.adminShell) return;
  ui.adminShell.classList.toggle('is-nav-open', open);
  // admin.css 的注释约定：JS 同时切换 data-nav-open 与 body 上的 .is-admin-nav-open
  ui.adminShell.dataset.navOpen = open ? 'true' : 'false';
  document.body.classList.toggle('is-admin-nav-open', open);
  document.body.style.overflow = open ? 'hidden' : '';
  if (ui.navToggle) ui.navToggle.setAttribute('aria-expanded', open ? 'true' : 'false');
  if (ui.navBackdrop) ui.navBackdrop.tabIndex = open ? 0 : -1;
}

function focusNavFirstItem() {
  const first = ui.sidebar && ui.sidebar.querySelector('.admin-nav__link');
  if (first) {
    try { first.focus({ preventScroll: true }); } catch { /* noop */ }
  }
}

/** 侧栏底部的闸机状态点（颜色由 admin.css 的 [data-state] 决定） */
function syncSidebarGate(state) {
  if (ui.gateDot) ui.gateDot.dataset.state = state === 'ready' ? 'ready' : state === 'error' ? 'error' : 'pending';
  if (!ui.gateText) return;
  setText(ui.gateText, state === 'ready'
    ? `闸机就绪 ${gatePillCountdown()}`
    : state === 'error' ? '闸机校验失败，可点击顶栏胶囊重试' : '闸机校验中…');
}

/** mm:ss 倒计时（胶囊与侧栏共用） */
function gatePillCountdown() {
  const total = Math.max(0, Math.ceil(gate.remainingMs() / 1000));
  return `${String(Math.floor(total / 60)).padStart(2, '0')}:${String(total % 60).padStart(2, '0')}`;
}

const PILL_TONE_BY_STATE = Object.freeze({
  ready: 'badge-success',
  error: 'badge-danger',
  pending: 'badge-warn',
});

/**
 * 顶栏闸机胶囊：每秒刷新剩余秒数；点击手动续期。
 * 颜色档位靠换 .badge-* 类（HTML 注释里的约定），不写任何内联颜色。
 *
 * 为什么在 admin-app 里自己实现而不复用 gate/ui.js 的 mountGateStatusPill：
 * 那个胶囊是按前台导航栏设计的（.status-pill 外观 + 固定文案），
 * 后台顶栏的胶囊在 HTML 里已经写死了结构与 data-role 钩子。
 */
function gatePillTick() {
  const state = gate.isReady() ? 'ready' : gate.getState();
  const visualState = state === 'ready' ? 'ready' : state === 'error' ? 'error' : 'pending';

  if (ui.gatePill) {
    const tone = PILL_TONE_BY_STATE[visualState];
    // 只摘掉上一个档位类，保留 .badge / .badge-pill / .admin-gate-pill（HTML 给的类名要留着）
    for (const name of Array.from(ui.gatePill.classList)) {
      if (/^badge-(success|danger|warn|info|brand)$/.test(name)) ui.gatePill.classList.remove(name);
    }
    ui.gatePill.classList.add(tone);
    ui.gatePill.dataset.state = visualState;
    if (visualState === 'ready') {
      const sec = Math.ceil(gate.remainingMs() / 1000);
      ui.gatePill.title = sec <= (Number(config.keyRefreshLeadSec) || 60)
        ? '闸机 key 即将自动续期，点击可立即续期'
        : '闸机 key 剩余有效期，点击立即续期';
    } else {
      ui.gatePill.title = visualState === 'error'
        ? '闸机校验失败，点击重试'
        : '正在进行闸机校验';
    }
  }

  if (ui.gatePillTime) {
    setText(ui.gatePillTime, visualState === 'ready' ? gatePillCountdown() : '--:--');
  }
  // 读屏文案只在状态切换时更新：每秒改一次会把读屏用户折磨疯
  if (ui.gatePillSr && ui.gatePillSr.dataset.state !== visualState) {
    ui.gatePillSr.dataset.state = visualState;
    setText(ui.gatePillSr, visualState === 'ready'
      ? '闸机 key 剩余有效期'
      : visualState === 'error' ? '闸机校验失败' : '闸机校验进行中');
  }
  syncSidebarGate(visualState);
}

/** 胶囊点击：已就绪 → 续期；失败 → 重试；未启动 → 启动 */
async function onGatePillClick() {
  if (ui.gatePill && ui.gatePill.dataset.busy === 'true') return;
  if (ui.gatePill) ui.gatePill.dataset.busy = 'true';
  const state = gate.getState();
  try {
    if (gate.isReady()) await gate.refresh();
    else if (state === 'error') await gate.retry();
    else await gate.boot();
    toast('闸机 key 已续期', { type: 'success', duration: 2000 });
  } catch (err) {
    const message = err && err.code === 'RATE_LIMITED'
      ? '续期过于频繁，请稍后再试'
      : `续期失败：${(err && err.message) || '未知错误'}`;
    toast(message, { type: 'error' });
    appLog.warn(`手动续期失败：${(err && err.code) || ''} ${(err && err.message) || ''}`);
  } finally {
    if (ui.gatePill) ui.gatePill.dataset.busy = 'false';
    gatePillTick();
  }
}

/** 面包屑：后台 > 分组 > 当前页 */
function renderBreadcrumb(page) {
  if (!ui.breadcrumb) return;
  clear(ui.breadcrumb);
  const trail = [
    { text: '后台', href: `#${DEFAULT_PATH}` },
    ...(page && page.group !== '控制台' ? [{ text: page.group }] : []),
    { text: page ? page.navLabel : '控制台' },
  ];
  trail.forEach((item, index) => {
    const last = index === trail.length - 1;
    ui.breadcrumb.appendChild(h('li', {}, [
      last || !item.href
        ? h('span', { ...(last ? { 'aria-current': 'page' } : {}), text: item.text })
        : h('a', { href: item.href, text: item.text }),
    ]));
  });
}

/** 页头：标题 / 眉题 / 说明 / 操作区 / 数据来源 */
function renderPageHeader(page) {
  if (!page) return;
  setText(ui.pageTitle, page.label);
  setText(ui.pageEyebrow, page.group);
  if (ui.pageDesc) {
    setText(ui.pageDesc, page.desc);
    ui.pageDesc.hidden = false;
  }
  if (ui.pageActions) clear(ui.pageActions);
  if (ui.pageMeta) {
    clear(ui.pageMeta);
    ui.pageMeta.appendChild(h('span', {}, [
      '数据来源：',
      h('code', { text: page.source }),
    ]));
  }
  renderBreadcrumb(page);
}

/** 当前路由在菜单里的高亮（HTML 用 aria-current="page" 表达当前项） */
function syncNavActive(id) {
  if (!ui.sidebar) return;
  for (const link of $$('.admin-nav__link', ui.sidebar)) {
    const isActive = link.dataset.route === id;
    link.classList.toggle('is-active', isActive);
    if (isActive) link.setAttribute('aria-current', 'page');
    else link.removeAttribute('aria-current');
  }
}

/* ============================================================================
 * 视图生命周期
 * ========================================================================== */

/** 卸载当前视图：离开时调 leave()，没有就调 unmount()；异常只记日志 */
function teardownView() {
  const record = activeView;
  activeView = null;
  if (record) {
    try {
      if (record.handle && typeof record.handle.leave === 'function') record.handle.leave();
      else if (record.handle && typeof record.handle.destroy === 'function') record.handle.destroy();
    } catch (err) {
      handleError(err, `视图 ${record.id} 卸载`);
    }
  }
  // #admin-view 是视图独占的出口（HTML 注释：admin-app.js 只替换这个节点内部）：
  // 视图没清干净的残留一律由这里收掉，否则切回来会看到上一个页面的残影
  if (ui.view) clear(ui.view);
}

/**
 * 视图上下文。
 * 注意 `adminApi`：view-audit / view-settings / view-users 是第二个参数（ctx）约定的；
 * view-overview / view-components / view-incidents / view-announcements / view-security
 * 直接 import core/api.js 的 api.admin.*（由 auth.installApiBridge 注入 token）。
 */
function makeViewContext({ id, page, el }) {
  return {
    id,
    page,
    root: el,
    config,
    api,
    adminApi,
    auth,
    gate,
    store,
    bus,
    log: appLog.child(`view/${id}`),
    toast,
    confirm,
    go,
    refresh: () => refreshActiveView({ force: true }),
    isGateReady: () => gate.isReady(),
    whenGateReady: (options) => auth.ensureGateReady(options),
    /** 视图可以用它按需加载自己的子模块（相对路径相对本模块目录） */
    importModule: (spec) => import(spec),
  };
}

/** 视图导出 → 挂载函数（mount / init / render / default） */
function resolveMountFn(mod) {
  for (const target of [mod, mod && mod.default]) {
    if (!target) continue;
    if (typeof target === 'function') return target;
    for (const name of ['mount', 'init', 'render', 'create']) {
      if (typeof target[name] === 'function') return target[name].bind(target);
    }
  }
  return null;
}

/** 配套的卸载函数（与 mount 同模块，供 handle 缺失时兜底） */
function resolveUnmountFn(mod) {
  for (const target of [mod, mod && mod.default]) {
    if (!target || typeof target !== 'object') continue;
    for (const name of ['unmount', 'destroy', 'leave']) {
      if (typeof target[name] === 'function') return target[name].bind(target);
    }
  }
  return null;
}

/** 区分「模块不存在」与「模块里有真错误」：前者降级为空状态，后者必须冒出来 */
function isMissingModuleError(err) {
  if (!(err instanceof TypeError)) return false;
  const message = String(err.message || '');
  return /dynamically imported module/i.test(message)
    || /Importing a module script failed/i.test(message)
    || /Failed to fetch/i.test(message)
    || /MIME type/i.test(message);
}

/**
 * 懒加载视图模块。
 * @param {string} id
 * @returns {Promise<any|null>} 模块不存在时返回 null（不是错误）
 */
async function loadViewModule(id) {
  const cached = moduleCache.get(id);
  if (cached) return cached;
  const loader = VIEW_LOADERS[id];
  if (!loader) return null;

  const task = (async () => {
    const available = await ensureViewAvailable(id);
    if (!available) {
      if (!missingViewLogged.has(id)) {
        missingViewLogged.add(id);
        appLog.info(`视图 ${id} 尚未提供（view-${id}.js 不存在）`);
      }
      return null;
    }
    try {
      return await loader();
    } catch (err) {
      if (isMissingModuleError(err)) {
        // 探测说存在、import 却说没有：网络或部署问题，不要永久缓存这个失败
        moduleCache.delete(id);
        if (!missingViewLogged.has(id)) {
          missingViewLogged.add(id);
          appLog.warn(`视图 ${id} 的模块加载失败（可能是网络或部署问题）`);
        }
        return null;
      }
      throw err;
    }
  })();

  moduleCache.set(id, task);
  return task;
}

/**
 * 把视图渲染进 #admin-view。
 * @param {string} id
 * @param {{path:string, query:Object}} routeInfo
 */
async function renderView(id, routeInfo = {}) {
  if (!ui.view) return;
  const token = ++viewToken;
  const page = findPage(id);

  if (!page) {
    ui.view.replaceChildren(statusPanel({
      tone: 'missing',
      icon: 'circle-help',
      title: '页面不存在',
      desc: `后台没有「${id}」这个页面。`,
      actions: [{ label: '回到概览', variant: 'btn-primary', onClick: () => go(DEFAULT_PATH) }],
    }));
    return;
  }

  teardownView();
  syncNavActive(id);
  renderPageHeader(page);

  // 先进骨架：懒加载可能跨洋几百毫秒，空白容器会让用户以为页面坏了
  ui.view.replaceChildren(statusPanel({ tone: 'loading', title: `正在加载「${page.label}」…` }));
  ui.view.setAttribute('aria-busy', 'true');

  let mod = null;
  try {
    mod = await loadViewModule(id);
  } catch (err) {
    if (token !== viewToken) return;
    handleError(err, `视图 ${id} 模块加载失败`);
    ui.view.removeAttribute('aria-busy');
    ui.view.replaceChildren(statusPanel({
      tone: 'error',
      icon: 'alert-triangle',
      title: `「${page.label}」加载失败`,
      desc: (err && err.message) || '模块加载出错',
      actions: [
        { label: '重试', variant: 'btn-primary', icon: 'refresh-cw', onClick: () => renderView(id, routeInfo) },
        { label: '回到概览', onClick: () => go(DEFAULT_PATH) },
      ],
    }));
    return;
  }

  // 加载期间用户已经切走了
  if (token !== viewToken) return;

  if (!mod) {
    ui.view.removeAttribute('aria-busy');
    ui.view.replaceChildren(statusPanel({
      tone: 'missing',
      icon: 'box',
      title: `「${page.label}」尚未实现`,
      desc: [
        `该页面的视图模块（web/js/admin/view-${id}.js）还没有交付，其余功能不受影响。`,
        page.desc,
      ],
      actions: [{ label: '回到概览', variant: 'btn-primary', onClick: () => go(DEFAULT_PATH) }],
    }));
    announceRoute(`「${page.label}」尚未实现`);
    return;
  }

  const mountFn = resolveMountFn(mod);
  if (!mountFn) {
    appLog.warn(`视图 ${id} 的模块没有导出 mount()，已降级为空状态`);
    ui.view.removeAttribute('aria-busy');
    ui.view.replaceChildren(statusPanel({
      tone: 'missing',
      icon: 'box',
      title: `「${page.label}」接口不完整`,
      desc: '模块已加载，但没有导出 mount(el) 函数。',
    }));
    return;
  }

  // 视图直接渲染进 #admin-view：HTML 里的 #admin-view 是 flex-column + gap，
  // 各视图都是"若干卡片竖排"的写法，多套一层 wrapper 会把这条 gap 吃掉。
  // 先清掉加载骨架 —— 视图是 append 进容器的，不清就会排在骨架后面。
  clear(ui.view);
  const context = makeViewContext({ id, page, el: ui.view });
  const fallbackUnmount = resolveUnmountFn(mod);

  activeView = { id, handle: null };
  try {
    // 两种签名并存：mount(el, ctx)（audit/settings/users）与 mount(el)（其余视图）
    const result = await mountFn(ui.view, context);
    if (token !== viewToken) {
      // 用户已经走开：这时候才回来的视图要立刻卸载，否则它的定时器会一直跑
      teardownLateView(id, result, fallbackUnmount);
      return;
    }
    activeView = {
      id,
      handle: (result && typeof result === 'object' && (typeof result.leave === 'function' || typeof result.destroy === 'function'))
        ? result
        : (fallbackUnmount ? { leave: fallbackUnmount } : null),
    };
  } catch (err) {
    if (token !== viewToken) return;
    handleError(err, `视图 ${id} 初始化失败`);
    ui.view.replaceChildren(statusPanel({
      tone: 'error',
      icon: 'alert-triangle',
      title: `「${page.label}」初始化失败`,
      desc: (err && err.message) || '未知错误',
      actions: [{ label: '重试', variant: 'btn-primary', icon: 'refresh-cw', onClick: () => renderView(id, routeInfo) }],
    }));
  } finally {
    if (token === viewToken && ui.view) ui.view.removeAttribute('aria-busy');
  }

  // 切页后把焦点送进内容区：读屏用户才知道"页面变了"，键盘用户 Tab 也不会从头开始
  if (token === viewToken) {
    announceRoute(page.label);
    if (hasRenderedView && ui.view) {
      try { ui.view.focus({ preventScroll: true }); } catch { /* noop */ }
    }
    hasRenderedView = true;
  }
}

/** 迟到的视图：按约定卸载，异常只记日志 */
function teardownLateView(id, result, fallbackUnmount) {
  try {
    if (result && typeof result.leave === 'function') result.leave();
    else if (result && typeof result.destroy === 'function') result.destroy();
    else if (fallbackUnmount) fallbackUnmount();
  } catch (err) {
    handleError(err, `视图 ${id} 延迟卸载`);
  }
}

/** 读屏播报：hash 路由不会触发页面加载，靠 live region 告知 */
function announceRoute(text) {
  if (!ui.announcer) return;
  // 先清空再写入：同样的文案连续写两次，读屏不会重新播报
  setText(ui.announcer, '');
  requestAnimationFrame(() => setText(ui.announcer, String(text || '')));
}

/** 刷新当前视图：优先用视图自己的 refresh()，没有就整页重挂 */
function refreshActiveView({ force = false } = {}) {
  const record = activeView;
  if (!record) return undefined;
  if (record.handle && typeof record.handle.refresh === 'function') {
    try {
      const out = record.handle.refresh({ force });
      if (out && typeof out.catch === 'function') out.catch((err) => handleError(err, `视图 ${record.id} 刷新`));
      return out;
    } catch (err) {
      handleError(err, `视图 ${record.id} 刷新`);
    }
  }
  return renderView(record.id, { path: `/${record.id}`, query: {} });
}

/* ============================================================================
 * 路由
 * ========================================================================== */

/**
 * 读路由。
 * 关键：`#admin-main` 这类以字母开头的锚点是**页内跳转**（HTML 里的「跳到主要内容」），
 * 不能被当成路由，否则点了跳转链接整个页面会被重渲染成概览。
 * @returns {{path:string, isRoute:boolean}}
 */
function readRoute() {
  const raw = String(window.location.hash || '').replace(/^#/, '');
  if (!raw || !raw.startsWith('/')) return { path: '', isRoute: false };
  return { path: raw.split('?')[0], isRoute: true };
}

/** 只改地址栏、不触发 hashchange（避免路由被自己触发两次） */
function replaceHash(path) {
  try {
    window.history.replaceState(null, '', `#${path}`);
  } catch (err) {
    appLog.debug('replaceState 失败，退回 hash 赋值', err);
    try { window.location.hash = `#${path}`; } catch { /* 无计可施 */ }
  }
}

/**
 * 统一跳转入口（登录成功后 login.js 也是调它回概览）。
 * @param {string} path 形如 '/components'
 */
function go(path) {
  const target = path.startsWith('/') ? path : `/${path}`;
  // 被拦截去登录的用户，优先回到他原本要去的页面
  const finalTarget = (target === DEFAULT_PATH && pendingPath) ? pendingPath : target;
  pendingPath = '';
  if (readRoute().path === finalTarget) {
    route();
    return;
  }
  try {
    window.location.hash = `#${finalTarget}`;
  } catch (err) {
    appLog.warn('修改 hash 失败，手动切页', err);
    route();
  }
}

function pageIdOf(path) {
  return String(path || '').replace(/^\/+/, '').split('/')[0];
}

/**
 * 路由守卫：首次加载、hashchange、程序跳转都只经过这里。
 * 未登录 → 登录态；已登录 → 对应视图；未知路径 → 概览。
 */
function route() {
  if (!ui.view && !ui.loginShell) return;
  const { path, isRoute } = readRoute();

  if (!auth.isLoggedIn()) {
    if (isRoute && path !== LOGIN_PATH) pendingPath = path;
    if (path !== LOGIN_PATH) replaceHash(LOGIN_PATH);
    showLoginState();
    return;
  }

  // 已登录：地址栏归一化到合法路径（空 / #/login / 拼错的路径都回概览）
  const id = pageIdOf(path);
  const known = isRoute && Boolean(findPage(id));
  const target = known ? path : DEFAULT_PATH;
  if (path !== target) replaceHash(target);

  if (!ui.adminShell || ui.adminShell.hidden) showConsoleState();

  // body[data-route] 是排障用的钩子：core/router.js 写的是匹配到的模式（兜底路由会是 /*），
  // 这里改成真实路径，控制台一眼能看出当前在哪个页面
  document.body.dataset.route = target;

  const page = findPage(pageIdOf(target));
  if (activeView && page && activeView.id === page.id && ui.view && ui.view.childElementCount > 0) {
    syncNavActive(page.id);
    return;
  }
  const query = Object.fromEntries(new URLSearchParams(String(window.location.hash || '').split('?')[1] || ''));
  void renderView(page ? page.id : pageIdOf(target), { path: target, query, params: {} });
}

/** 路由命中回调：忽略 router 传来的参数，统一走 route()，避免两套解析逻辑漂移 */
function onRouteHit() {
  route();
}

function wireRouter() {
  const title = (label) => `${label} · ${config.siteShort} 后台`;
  router.add(LOGIN_PATH, onRouteHit, { title: title('登录'), leave: () => {} });
  for (const page of PAGES) {
    router.add(`/${page.id}`, onRouteHit, { title: title(page.label), leave: () => {} });
  }
  // 兜底路由：没有它，未知 hash 会让 router 直接放弃派发（页面停在上一屏）
  router.add('/*', onRouteHit, { title: title('控制台'), leave: () => {} });
}

/* ============================================================================
 * 会话
 * ========================================================================== */

/**
 * 校验本地会话。
 * 失败分两类：401（会话真失效，auth.js 已清 token 并广播）与其它（网络/闸机问题）。
 * 后者绝不能把用户踢回登录页 —— 一场网络抖动不该等于"重新登录"。
 */
async function restoreSession() {
  if (sessionRestoreStarted) return auth.isLoggedIn();
  sessionRestoreStarted = true;
  if (!auth.isLoggedIn()) return false;

  appLog.info('检测到本地会话，正在校验…');
  try {
    await auth.ensureGateReady({ timeoutMs: SESSION_RESTORE_TIMEOUT_MS });
    const user = await auth.me();
    appLog.info(`会话有效（${user && user.name}）`);
    return true;
  } catch (err) {
    if (err && (err.code === 'UNAUTHORIZED' || err.status === 401)) {
      appLog.warn('本地会话已失效');
      return false;
    }
    appLog.warn(`会话校验未完成，保留本地会话：${(err && err.code) || ''} ${(err && err.message) || ''}`);
    return auth.isLoggedIn();
  }
}

async function performLogout() {
  const ok = await confirm({
    title: '退出登录',
    message: '退出后需要重新完成闸机校验与登录，确定继续吗？',
    confirmText: '退出登录',
    cancelText: '取消',
    danger: true,
  });
  if (!ok) return;
  setUserMenuOpen(false);
  try {
    await auth.logout();
  } catch (err) {
    handleError(err, '退出登录');
  }
  sessionRestoreStarted = false;
  showLoginState();
  toast('已退出登录', { type: 'info', duration: 2000 });
}

/** 会话失效（401）：切回登录态并说明原因 */
function onSessionExpired() {
  if (ui.adminShell && !ui.adminShell.hidden) {
    teardownView();
    showLoginState();
    toast('登录状态已失效，请重新登录', { type: 'warn', duration: 4000 });
  } else {
    showLoginState();
  }
}

function subscribeSession() {
  bus.on(ADMIN_EVENTS.LOGIN, () => {
    // 登录视图自己会 go('/overview') 完成切换；这里只处理"没有登录视图"的场景
    // （例如另一个标签页登录、或会话由外部脚本写入）
    if (loginView) {
      syncUserChrome();
      return;
    }
    if (!auth.isLoggedIn()) return;
    if (!ui.adminShell || ui.adminShell.hidden) showConsoleState();
    go(DEFAULT_PATH);
  });

  bus.on(ADMIN_EVENTS.SESSION_EXPIRED, () => onSessionExpired());

  bus.on(ADMIN_EVENTS.LOGOUT, () => {
    // performLogout 已经收尾过；这里兜"别处直接调了 auth.logout()"
    if (auth.isLoggedIn()) return;
    if (ui.adminShell && !ui.adminShell.hidden) showLoginState();
  });

  bus.on(ADMIN_EVENTS.USER, (payload) => {
    if (!payload || !payload.user) return;
    if (ui.adminShell && !ui.adminShell.hidden) syncUserChrome();
  });

  // admin-api.js 自己的 401 事件：与 auth 的广播并存，谁先到都能把用户送回登录页
  bus.on('admin:unauthorized', () => onSessionExpired());
}

/* ============================================================================
 * 闸机订阅
 * ========================================================================== */

function subscribeGate() {
  bus.on(EVT.GATE_STATE, (payload) => {
    if (!payload || !payload.state) return;
    if (ui.adminShell && !ui.adminShell.hidden) gatePillTick();
    if (payload.state === 'ready') {
      gateFailed = false;
      if (!gateReadyLogged) {
        gateReadyLogged = true;
        appLog.info('闸机 key 已就绪');
      }
      return;
    }
    if (payload.state === 'error') onGateError(store.get('gateError'));
  });

  bus.on(EVT_GATE_FAIL, (err) => onGateError(err));

  bus.on(EVT.GATE_READY, () => {
    if (ui.adminShell && !ui.adminShell.hidden) gatePillTick();
  });
}

/** 闸机失败：登录页由登录表单自己解释原因，这里只处理"已经在控制台里"的场景 */
function onGateError(detail) {
  if (gateFailed) return;
  gateFailed = true;
  appLog.warn(`闸机故障：${(detail && detail.code) || 'GATE_ERROR'}`);
  if (!auth.isLoggedIn() || !ui.adminShell || ui.adminShell.hidden) return;
  gatePillTick();
  toast('闸机校验失败，部分数据可能无法加载；可点击顶栏胶囊重试', {
    type: 'warn',
    title: '安全校验失败',
    duration: 6000,
  });
}

/* ============================================================================
 * 顶栏交互
 * ========================================================================== */

let userMenuOpen = false;

function setUserMenuOpen(open) {
  if (!ui.userMenu || !ui.userMenuButton) return;
  userMenuOpen = Boolean(open);
  // admin.css 只认 data-open 的 true/false 两个字面量
  ui.userMenu.dataset.open = userMenuOpen ? 'true' : 'false';
  ui.userMenuButton.setAttribute('aria-expanded', userMenuOpen ? 'true' : 'false');
  if (userMenuOpen) {
    document.addEventListener('pointerdown', onDocumentPointerDown, true);
    document.addEventListener('keydown', onUserMenuKeydown, true);
  } else {
    document.removeEventListener('pointerdown', onDocumentPointerDown, true);
    document.removeEventListener('keydown', onUserMenuKeydown, true);
  }
}

function userMenuItems() {
  if (!ui.userMenu) return [];
  return $$('.admin-user-menu__item', ui.userMenu);
}

function focusUserMenuItem(index) {
  const items = userMenuItems();
  if (items.length === 0) return;
  const target = items[(index + items.length) % items.length];
  try { target.focus({ preventScroll: true }); } catch { /* noop */ }
}

function onDocumentPointerDown(event) {
  if (!ui.userMenu) return;
  if (ui.userMenu.contains(event.target)) return;
  setUserMenuOpen(false);
}

function onUserMenuKeydown(event) {
  if (!userMenuOpen) return;
  const items = userMenuItems();
  const index = items.indexOf(document.activeElement);
  switch (event.key) {
    case 'Escape':
      event.preventDefault();
      setUserMenuOpen(false);
      if (ui.userMenuButton) ui.userMenuButton.focus({ preventScroll: true });
      break;
    case 'ArrowDown':
      event.preventDefault();
      focusUserMenuItem(index < 0 ? 0 : index + 1);
      break;
    case 'ArrowUp':
      event.preventDefault();
      focusUserMenuItem(index < 0 ? items.length - 1 : index - 1);
      break;
    case 'Home':
      event.preventDefault();
      focusUserMenuItem(0);
      break;
    case 'End':
      event.preventDefault();
      focusUserMenuItem(items.length - 1);
      break;
    case 'Tab':
      // Tab 是"离开菜单"的意图：收起，但不拦默认行为
      setUserMenuOpen(false);
      break;
    default:
      break;
  }
}

/**
 * 顶栏搜索：在后台页面里找目标并跳转。
 *
 * 为什么不做"全站数据搜索"：顶栏只有 34px 高，没有结果下拉的样式契约（admin.css 里
 * 没有 .admin-search__results 之类），而各页面的数据筛选框本来就在页面里。
 * 所以这里做的是**导航搜索**：按页面名、分组、关键词与 id 匹配，回车直达。
 * 这也是 HTML 里 aria-keyshortcuts 声明的 Ctrl/⌘+K 的用途。
 *
 * @param {string} keyword
 * @returns {typeof PAGES[number][]}
 */
function searchPages(keyword) {
  const q = String(keyword || '').trim().toLowerCase();
  if (!q) return [];
  return PAGES.filter((page) => {
    const haystack = [
      page.id,
      page.label,
      page.navLabel,
      page.group,
      page.desc,
      ...(page.keywords || []),
    ].join(' ').toLowerCase();
    return haystack.includes(q);
  });
}

function onSearchSubmit() {
  if (!ui.searchInput) return;
  const keyword = String(ui.searchInput.value || '').trim();
  if (!keyword) {
    toast('输入页面名或关键词后回车跳转，例如「组件」「审计」', { type: 'info', duration: 2600 });
    return;
  }
  const hits = searchPages(keyword);
  if (hits.length === 0) {
    toast(`没有匹配「${keyword}」的页面`, { type: 'warn', duration: 2600 });
    return;
  }
  const target = hits[0];
  ui.searchInput.value = '';
  toast(hits.length > 1 ? `找到 ${hits.length} 个页面，先跳到「${target.label}」` : `跳转到「${target.label}」`, {
    type: 'info',
    duration: 1800,
  });
  go(`/${target.id}`);
}

function wireChrome() {
  if (ui.navToggle) {
    ui.navToggle.addEventListener('click', () => {
      setNavOpen(!isNavOpen());
      if (isNavOpen()) focusNavFirstItem();
    });
  }
  if (ui.navBackdrop) ui.navBackdrop.addEventListener('click', () => setNavOpen(false));

  if (ui.sidebar) {
    // Escape 关抽屉：焦点在侧栏里时也要生效
    ui.sidebar.addEventListener('keydown', (event) => {
      if (event.key !== 'Escape' || !isNavOpen()) return;
      event.preventDefault();
      setNavOpen(false);
      if (ui.navToggle) ui.navToggle.focus({ preventScroll: true });
    });
  }
  // 点击菜单项后关抽屉：否则移动端切页后菜单还盖在内容上
  if (ui.adminShell) {
    ui.adminShell.addEventListener('click', (event) => {
      const link = event.target instanceof Element ? event.target.closest('.admin-nav__link') : null;
      if (link && isNavOpen()) setNavOpen(false);
    });
  }

  if (ui.collapseButton) {
    ui.collapseButton.addEventListener('click', () => setCollapsed(!isCollapsed()));
  }

  if (ui.userMenuButton) {
    ui.userMenuButton.addEventListener('click', () => setUserMenuOpen(!userMenuOpen));
    ui.userMenuButton.addEventListener('keydown', (event) => {
      if (event.key !== 'ArrowDown' && event.key !== 'ArrowUp') return;
      event.preventDefault();
      setUserMenuOpen(true);
      focusUserMenuItem(event.key === 'ArrowDown' ? 0 : -1);
    });
  }

  for (const button of ui.logoutButtons) {
    button.addEventListener('click', () => { void performLogout(); });
  }

  if (ui.themeToggle) {
    ui.themeToggle.addEventListener('click', () => {
      const next = cycleTheme();
      const text = next === 'system' ? '跟随系统' : next === 'dark' ? '深色' : '浅色';
      toast(`外观已切换为${text}`, { type: 'info', duration: 1800 });
    });
  }

  if (ui.gatePill) {
    ui.gatePill.addEventListener('click', () => { void onGatePillClick(); });
    ui.gatePill.addEventListener('keydown', (event) => {
      if (event.key !== 'Enter' && event.key !== ' ') return;
      event.preventDefault();
      void onGatePillClick();
    });
    // HTML 里胶囊是 <span>：不补 role/tabindex 的话键盘用户永远点不到它
    if (!ui.gatePill.hasAttribute('tabindex')) ui.gatePill.tabIndex = 0;
    if (!ui.gatePill.getAttribute('role')) ui.gatePill.setAttribute('role', 'button');
  }

  if (ui.searchInput) {
    ui.searchInput.addEventListener('keydown', (event) => {
      if (event.key === 'Enter') {
        event.preventDefault();
        onSearchSubmit();
      }
      if (event.key === 'Escape') ui.searchInput.value = '';
    });
  }
  if (ui.searchClear) {
    ui.searchClear.addEventListener('click', () => {
      if (!ui.searchInput) return;
      ui.searchInput.value = '';
      ui.searchInput.focus({ preventScroll: true });
    });
  }

  // Ctrl/⌘ + K 聚焦搜索框：HTML 的 aria-keyshortcuts 已经声明了这个组合
  document.addEventListener('keydown', (event) => {
    if (!(event.ctrlKey || event.metaKey) || event.key.toLowerCase() !== 'k') return;
    if (!ui.searchInput || !ui.adminShell || ui.adminShell.hidden) return;
    event.preventDefault();
    ui.searchInput.focus({ preventScroll: true });
    ui.searchInput.select();
  });

  // 窄屏变宽时残留的抽屉状态会挡住内容，跟着媒体查询复位
  if (typeof window !== 'undefined' && typeof window.matchMedia === 'function') {
    try {
      const query = window.matchMedia(NAV_DRAWER_QUERY);
      const onChange = () => { if (!query.matches) setNavOpen(false); };
      if (typeof query.addEventListener === 'function') query.addEventListener('change', onChange);
      else if (typeof query.addListener === 'function') query.addListener(onChange);
      navMediaQuery = {
        destroy() {
          if (typeof query.removeEventListener === 'function') query.removeEventListener('change', onChange);
          else if (typeof query.removeListener === 'function') query.removeListener(onChange);
        },
      };
    } catch (err) {
      appLog.debug('监听抽屉断点失败', err);
    }
  }

  // 闸机胶囊每秒刷新（页面隐藏时不空转，回前台再补一次）
  setInterval(() => {
    if (ui.adminShell && !ui.adminShell.hidden) gatePillTick();
  }, 1000);
}

/* ============================================================================
 * 闸机启动 / Turnstile 预取
 * ========================================================================== */

function startGate() {
  const run = () => {
    try {
      const task = gate.boot();
      Promise.resolve(task).catch((err) => {
        // gate.js 内部已经消化过 rejection 并写进 store；这里只为日志可读
        appLog.warn(`闸机启动未完成：${(err && err.code) || ''} ${(err && err.message) || ''}`);
      });
    } catch (err) {
      handleError(err, '闸机启动');
    }
  };
  // 双 rAF ≈ 首帧绘制之后：指纹采集是同步重活，不该和登录卡片抢主线程
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => requestAnimationFrame(run));
  } else {
    setTimeout(run, 16);
  }
}

/** 预取 Turnstile 脚本：用户在登录卡片上思考的几秒足够把脚本拉完 */
function preloadTurnstile() {
  if (turnstilePreload) return turnstilePreload;
  turnstilePreload = loadTurnstile().catch((err) => {
    appLog.warn(`Turnstile 预加载失败，提交时会重试：${(err && err.code) || ''} ${(err && err.message) || ''}`);
    return null;
  });
  return turnstilePreload;
}

function mountGateUi() {
  try {
    // STATUS-MODEL §8：任何页面都不能漏 DEMO 角标（HTML 已写死一个，这里只兜缺）
    mountDemoBadge();
  } catch (err) {
    appLog.warn('DEMO 角标挂载失败', err);
  }
  // 刻意**不**挂 gate/ui.js 的全屏遮罩：后台首屏就是登录卡片，遮罩会在闸机跑完前
  // 把它整块盖住（前台页面用它表达"正在校验"，后台有自己的进度表达：胶囊 + 侧栏状态点 +
  // 登录按钮的阶段文案）。闸机需要用户点 Turnstile 时会自己弹 mountTurnstileModal，不依赖遮罩。
}

/* ============================================================================
 * 会话桥：把 auth 的令牌交给 admin-api.js
 * ========================================================================== */

function bridgeSession() {
  // 以磁盘为准重读一次会话：admin-api.js 有自己的内存镜像，两边必须先对齐
  try {
    auth.refreshSession();
  } catch (err) {
    appLog.warn('重读本地会话失败', err);
  }
  try {
    adminApi.bindSession({
      getToken: () => auth.getToken(),
      onUnauthorized: (payload) => {
        auth.handleUnauthorized(`admin-api:${(payload && payload.code) || 'UNAUTHORIZED'}`);
      },
    });
    appLog.debug('admin-api 已接管会话令牌');
  } catch (err) {
    appLog.warn('绑定 admin-api 会话失败，视图将改用 api.admin.*', err);
  }
  try {
    auth.installApiBridge();
  } catch (err) {
    appLog.warn('接管 api.admin 失败，视图需要改用 auth.call()', err);
  }
}

/* ============================================================================
 * 启动
 * ========================================================================== */

async function bootstrap() {
  installErrorHandlers();
  appLog.info(`后台启动 v${APP_VERSION}`, { demo: config.demo, theme: getTheme() });

  // 0) 页脚备案信息：后台页脚也有 [data-compliance]，补一次 /meta。
  //    失败不影响任何功能（保持静态占位文案），所以完全不 await。
  refreshSiteMeta();

  // 1) 主题：必须最先，否则用户会先看到浅色再闪成深色
  try {
    initTheme({ emit: true });
  } catch (err) {
    appLog.warn('主题初始化失败，沿用默认外观', err);
  }

  // 2) 会话桥：必须在任何视图发请求之前接好
  bridgeSession();

  // 3) 闸机 UI 与订阅：此刻还没有任何网络请求；订阅必须在 boot() 之前挂好
  mountGateUi();
  subscribeGate();
  subscribeSession();

  // 4) 等 DOM 就绪再接管：登录卡片需要 body 已存在
  await domReady();
  setupHosts();
  wireChrome();

  // 5) 首屏：有会话也先显示登录卡片（HTML 注释里的约定：永远不白屏），
  //    校验通过后再切到控制台；没有会话就停在登录卡片。
  if (!ui.loginShell || !ui.adminShell) {
    appLog.warn('后台骨架缺失（#login-shell / #admin-shell），只能以降级模式运行');
  }
  if (ui.adminShell) hide(ui.adminShell);
  showLoginState();

  // 6) 闸机静默启动：不 await，让首屏先画出来
  startGate();

  // 7) 恢复既有会话：最多等 12s，超时就用缓存身份进控制台，校验在后台继续
  if (auth.isLoggedIn()) {
    const restored = await withTimeout(restoreSession(), SESSION_RESTORE_TIMEOUT_MS + 1500)
      .catch((err) => {
        appLog.warn('会话校验超时或异常，按已登录继续', err);
        return auth.isLoggedIn();
      });
    if (restored && auth.isLoggedIn()) showConsoleState();
  }

  // 8) 路由接线：先注册再 start；start() 会立刻派发一次，route() 负责首次渲染
  wireRouter();
  router.start();

  appLog.info(`后台首屏已就绪（${auth.isLoggedIn() ? '已登录' : '未登录'}）`);
  return app;
}

export function boot() {
  if (bootPromise) return bootPromise;
  bootPromise = bootstrap().catch((err) => {
    handleError(err, '后台启动');
    throw err;
  });
  // 启动失败已经记进日志缓冲；挂一个空 catch 防止 UnhandledRejection 噪音
  bootPromise.catch(() => {});
  return bootPromise;
}

/* ============================================================================
 * 对外 API
 * ========================================================================== */

function getState() {
  const session = auth.getSession();
  return {
    version: APP_VERSION,
    demo: config.demo,
    loggedIn: auth.isLoggedIn(),
    user: auth.getUser(),
    session: session
      ? { expiresAt: session.expiresAt, remainingMs: session.remainingMs, source: session.source }
      : null,
    route: {
      hash: readRoute().path,
      view: activeView ? activeView.id : null,
      loginMounted: Boolean(loginView),
      pending: pendingPath || null,
    },
    gate: {
      state: gate.getState(),
      ready: gate.isReady(),
      remainingMs: gate.remainingMs(),
      error: store.get('gateError'),
      api: api.getGateState(),
    },
    turnstile: { loaded: isTurnstileLoaded(), preloading: Boolean(turnstilePreload) },
    theme: { preference: getTheme(), resolved: getResolvedTheme() },
    views: PAGES.map((page) => ({ id: page.id, loaded: moduleCache.has(page.id) })),
    errors: { count: runtime.errors, last: runtime.lastError },
    startedAt: runtime.startedAt,
    uptimeMs: Date.now() - runtime.startedAt,
  };
}

export const app = {
  version: APP_VERSION,
  get ready() { return bootPromise; },
  route,
  go,
  refresh: () => refreshActiveView({ force: true }),
  logout: () => performLogout(),
  getState,
  pages: PAGES,
  auth,
  adminApi,
  gate,
  api,
  store,
  bus,
  log,
};

/** 挂到 window.XINGHE（架构 §4）：只补缺，不覆盖别人已经挂好的实例 */
function exposeNamespace() {
  if (typeof window === 'undefined') return;
  const ns = window.XINGHE || (window.XINGHE = {});
  if (!ns.config) ns.config = config;
  if (!ns.bus) ns.bus = bus;
  if (!ns.store) ns.store = store;
  if (!ns.log) ns.log = log;
  if (!ns.api) ns.api = api;
  if (!ns.gate) ns.gate = gate;
  ns.admin = app;
}

/** 页面卸载：收掉定时器与浮层，避免 bfcache 恢复时出现两份遮罩 */
if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', () => {
    teardownView();
    try { destroyUI(); } catch { /* 卸载阶段不值得再报错 */ }
  });
}

/* ============================================================================
 * 引导
 * ========================================================================== */

// 先把命名空间与服务对象准备好再启动：反过来的话，启动过程中任何同步代码
// 访问 window.XINGHE.admin 都会拿到 undefined。
exposeNamespace();
boot();

export default app;
