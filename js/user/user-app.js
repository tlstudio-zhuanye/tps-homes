// @module user/user-app
// @depends core/api,core/bus,core/config,core/dom,core/icons,core/log,core/store,core/theme,core/ui,gate/gate,gate/ui,user/oauth
//
// 用户中心唯一入口（web/user/index.html 只加载这一个 module）。
//
// 启动顺序是硬约束，改之前先想清楚代价：
//   主题 → 主题按钮 → DOM 钩子 → 订阅闸机 → 静默启动闸机 → 读登录方式 → 处理回调 → 读账号
//
// 六条不能违反的原则（用户中心是「半成品页面」，所以比首页更需要克制）：
//  1. **不假装能用**：QQ / 微信 在当前后端一定不可用，按钮必须 disabled，旁边写明「即将开放」。
//     「点了才告诉你没开」的交互是欺骗。
//  2. **不伪造账号**：没有 /user/me（后端未实现）时绝不拿离线快照冒充已登录用户，
//     统一停在未登录态，并如实说明原因。
//  3. **首屏不等闸机**：登录卡片的文案与皮肤站入口不依赖任何接口，gate.boot() 绝不 await。
//     本页刻意不挂全屏闸机遮罩 —— 遮罩会盖住「功能开发中」这句最关键的说明，
//     而本页首屏内容并不需要 key（详见 renderGateNote 的注释）。
//  4. **闸机失败不算致命**：没拿到 key 时只写一行状态，登录方式回落到内置默认值。
//  5. **回调先于账号**：从授权页回来时地址栏带 code/state，必须先走 oauth.handleCallback()
//     再决定壳层，否则会出现「登录成功」一闪而过的画面抖动。
//  6. **旧响应不许回写**：重试、退出、切壳层都会并发请求，用 generation 计数器丢弃过期结果。

import { config, refreshSiteMeta } from '../core/config.js';
import { bus, EVT } from '../core/bus.js';
import { store } from '../core/store.js';
import { log } from '../core/log.js';
import { $, h, clear, setText, domReady } from '../core/dom.js';
import { hydrateIcons } from '../core/icons.js';
import {
  initTheme, cycleTheme, getTheme, setTheme, getDensity, setDensity, THEMES, DENSITIES,
} from '../core/theme.js';
import { api } from '../core/api.js';
import { modal, toast } from '../core/ui.js';
import { gate } from '../gate/gate.js';
import { mountDemoBadge } from '../gate/ui.js';
import {
  loadProviders,
  startOAuth,
  handleCallback,
  isCallbackQuery,
  getProvider,
  OAUTH_TEXT,
} from './oauth.js';

const appLog = log.child('user');

/* ============================================================================
 * 常量
 * ========================================================================== */

/** 前端包版本，仅用于排障时确认线上跑的是哪一版（与后端 apiVersion 无关） */
const APP_VERSION = '1.0.0';

/** core/bus.js 目前没有 GATE_FAIL 常量；与 gate.js / gate/ui.js 用同一个兜底字符串 */
const EVT_GATE_FAIL = EVT.GATE_FAIL || 'gate:fail';
/** core/bus.js 没有「账号变化」事件；用户中心独占这个命名空间 */
const EVT_ACCOUNT = 'user:account';

/** 皮肤站（站内登录的唯一可用入口）。从 config 取，部署时不必改代码 */
const SKIN_URL = (config.links && config.links.skin) || config.skinUrl || 'https://skin.tlstudio.top/';

/** 同一个错误在 5 秒内只完整记一次日志，防止重复失败把日志缓冲刷满 */
const ERROR_DEDUPE_MS = 5000;
const MAX_ERROR_BUCKETS = 40;

/** 「我的服务器角色」只看游戏与认证两组（docs/STATUS-MODEL.md §3） */
const ROLE_GROUPS = Object.freeze(['game', 'auth']);
/** 分组 id → 展示名：后端没给 name 时的兜底，与 STATUS-MODEL §3 一致 */
const GROUP_LABELS = Object.freeze({
  game: '游戏服务器',
  auth: '认证与皮肤',
  web: '网站与 API',
  infra: '基础设施',
  community: '社区服务',
});

/* ============================================================================
 * 图标（形状数据从 assets/vendor/lucide.js 内联抽取；不引 CDN、不自己画插画）
 * 只收本页用到的；根 <svg> 由本文件的 drawIcon() 统一生成，保证描边与端点一致。
 * ========================================================================== */

const ICON_SHAPES = Object.freeze({
  'circle-check': [
    ['circle', { cx: '12', cy: '12', r: '10' }],
    ['path', { d: 'm9 12 2 2 4-4' }],
  ],
  'circle-alert': [
    ['circle', { cx: '12', cy: '12', r: '10' }],
    ['line', { x1: '12', x2: '12', y1: '8', y2: '12' }],
    ['line', { x1: '12', x2: '12.01', y1: '16', y2: '16' }],
  ],
  construction: [
    ['rect', { x: '2', y: '6', width: '20', height: '8', rx: '1' }],
    ['path', { d: 'M17 14v7' }],
    ['path', { d: 'M7 14v7' }],
    ['path', { d: 'M17 3v3' }],
    ['path', { d: 'M7 3v3' }],
    ['path', { d: 'M10 14 2.3 6.3' }],
    ['path', { d: 'm14 6 7.7 7.7' }],
    ['path', { d: 'm8 6 8 8' }],
  ],
  'external-link': [
    ['path', { d: 'M15 3h6v6' }],
    ['path', { d: 'M10 14 21 3' }],
    ['path', { d: 'M18 13v6a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2V8a2 2 0 0 1 2-2h6' }],
  ],
  hammer: [
    ['path', { d: 'm15 12-8.373 8.373a1 1 0 1 1-3-3L12 9' }],
    ['path', { d: 'm18 15 4-4' }],
    ['path', { d: 'm21.5 11.5-1.914-1.914A2 2 0 0 1 19 8.172V7l-2.26-2.26a6 6 0 0 0-4.202-1.756L9 2.96l.92.82A6.18 6.18 0 0 1 12 8.4V10l2 2h1.172a2 2 0 0 1 1.414.586L18.5 14.5' }],
  ],
  info: [
    ['circle', { cx: '12', cy: '12', r: '10' }],
    ['path', { d: 'M12 16v-4' }],
    ['path', { d: 'M12 8h.01' }],
  ],
  'layout-grid': [
    ['rect', { width: '7', height: '7', x: '3', y: '3', rx: '1' }],
    ['rect', { width: '7', height: '7', x: '14', y: '3', rx: '1' }],
    ['rect', { width: '7', height: '7', x: '14', y: '14', rx: '1' }],
    ['rect', { width: '7', height: '7', x: '3', y: '14', rx: '1' }],
  ],
  lock: [
    ['rect', { width: '18', height: '11', x: '3', y: '11', rx: '2', ry: '2' }],
    ['path', { d: 'M7 11V7a5 5 0 0 1 10 0v4' }],
  ],
  'log-out': [
    ['path', { d: 'M9 21H5a2 2 0 0 1-2-2V5a2 2 0 0 1 2-2h4' }],
    ['polyline', { points: '16 17 21 12 16 7' }],
    ['line', { x1: '21', x2: '9', y1: '12', y2: '12' }],
  ],
  'message-circle': [
    ['path', { d: 'M7.9 20A9 9 0 1 0 4 16.1L2 22Z' }],
  ],
  'message-square': [
    ['path', { d: 'M21 15a2 2 0 0 1-2 2H7l-4 4V5a2 2 0 0 1 2-2h14a2 2 0 0 1 2 2z' }],
  ],
  monitor: [
    ['rect', { width: '20', height: '14', x: '2', y: '3', rx: '2' }],
    ['line', { x1: '8', x2: '16', y1: '21', y2: '21' }],
    ['line', { x1: '12', x2: '12', y1: '17', y2: '21' }],
  ],
  moon: [
    ['path', { d: 'M12 3a6 6 0 0 0 9 9 9 9 0 1 1-9-9Z' }],
  ],
  palette: [
    ['circle', { cx: '13.5', cy: '6.5', r: '.5', fill: 'currentColor' }],
    ['circle', { cx: '17.5', cy: '10.5', r: '.5', fill: 'currentColor' }],
    ['circle', { cx: '8.5', cy: '7.5', r: '.5', fill: 'currentColor' }],
    ['circle', { cx: '6.5', cy: '12.5', r: '.5', fill: 'currentColor' }],
    ['path', { d: 'M12 2C6.5 2 2 6.5 2 12s4.5 10 10 10c.926 0 1.648-.746 1.648-1.688 0-.437-.18-.835-.437-1.125-.29-.289-.438-.652-.438-1.125a1.64 1.64 0 0 1 1.668-1.668h1.996c3.051 0 5.555-2.503 5.555-5.554C21.965 6.012 17.461 2 12 2z' }],
  ],
  refresh: [
    ['path', { d: 'M3 12a9 9 0 0 1 9-9 9.75 9.75 0 0 1 6.74 2.74L21 8' }],
    ['path', { d: 'M21 3v5h-5' }],
    ['path', { d: 'M21 12a9 9 0 0 1-9 9 9.75 9.75 0 0 1-6.74-2.74L3 16' }],
    ['path', { d: 'M8 16H3v5' }],
  ],
  server: [
    ['rect', { width: '20', height: '8', x: '2', y: '2', rx: '2', ry: '2' }],
    ['rect', { width: '20', height: '8', x: '2', y: '14', rx: '2', ry: '2' }],
    ['line', { x1: '6', x2: '6.01', y1: '6', y2: '6' }],
    ['line', { x1: '6', x2: '6.01', y1: '18', y2: '18' }],
  ],
  'shield-check': [
    ['path', { d: 'M20 13c0 5-3.5 7.5-7.66 8.95a1 1 0 0 1-.67-.01C7.5 20.5 4 18 4 13V6a1 1 0 0 1 1-1c2 0 4.5-1.2 6.24-2.72a1.17 1.17 0 0 1 1.52 0C14.51 3.81 17 5 19 5a1 1 0 0 1 1 1z' }],
    ['path', { d: 'm9 12 2 2 4-4' }],
  ],
  sun: [
    ['circle', { cx: '12', cy: '12', r: '4' }],
    ['path', { d: 'M12 2v2' }],
    ['path', { d: 'M12 20v2' }],
    ['path', { d: 'm4.93 4.93 1.41 1.41' }],
    ['path', { d: 'm17.66 17.66 1.41 1.41' }],
    ['path', { d: 'M2 12h2' }],
    ['path', { d: 'M20 12h2' }],
    ['path', { d: 'm6.34 17.66-1.41 1.41' }],
    ['path', { d: 'm19.07 4.93-1.41 1.41' }],
  ],
});

const SVG_NS = 'http://www.w3.org/2000/svg';
/** 缺图标只警告一次，避免列表渲染时刷屏 */
const missingIconWarned = new Set();

/**
 * 生成一个 Lucide 描边图标。
 * 形状表里没有的名字不会崩：退回 core/icons.js 的方块占位，并记一条日志。
 * @param {string} name
 * @param {{size?: number, className?: string, label?: string}} [options]
 * @returns {SVGElement}
 */
function drawIcon(name, { size = 16, className = '', label = '' } = {}) {
  const shapes = ICON_SHAPES[name];
  if (!shapes && !missingIconWarned.has(name)) {
    missingIconWarned.add(name);
    appLog.warn(`未收录的图标 "${name}"，已用方块占位`);
  }
  const root = document.createElementNS(SVG_NS, 'svg');
  root.setAttribute('xmlns', SVG_NS);
  root.setAttribute('viewBox', '0 0 24 24');
  root.setAttribute('width', String(size));
  root.setAttribute('height', String(size));
  root.setAttribute('fill', 'none');
  root.setAttribute('stroke', 'currentColor');
  root.setAttribute('stroke-width', '2');
  root.setAttribute('stroke-linecap', 'round');
  root.setAttribute('stroke-linejoin', 'round');
  root.setAttribute('focusable', 'false');
  root.setAttribute('class', className ? `mc-icon ${className}` : 'mc-icon');
  if (label) {
    root.setAttribute('role', 'img');
    root.setAttribute('aria-label', label);
    const title = document.createElementNS(SVG_NS, 'title');
    title.textContent = label;
    root.appendChild(title);
  } else {
    // 纯装饰：从无障碍树里摘掉，读屏不会念出一堆空节点
    root.setAttribute('aria-hidden', 'true');
  }
  for (const [tag, attrs] of (shapes || [['rect', { x: '3', y: '3', width: '18', height: '18', rx: '3' }]])) {
    const node = document.createElementNS(SVG_NS, tag);
    for (const [k, v] of Object.entries(attrs)) node.setAttribute(k, String(v));
    root.appendChild(node);
  }
  return root;
}

/* ============================================================================
 * 运行状态
 * ========================================================================== */

const state = {
  /** 'boot' | 'anonymous' | 'authenticated' */
  phase: 'boot',
  /** 已登录时的账号快照（只有 /user/me 返回后才有值） */
  account: null,
  /** 登录方式列表（oauth.loadProviders 的结果，永不 reject） */
  providers: [],
  /** 'pending' | 'server' | 'fallback' | 'empty' | 'unknown' */
  providersSource: 'pending',
  /** 当前常驻提示 { tone, title, desc } */
  notice: null,
  /** 闸机失败信息（用于底部状态行） */
  gateError: null,
  /** 回调处理结果（oauth.handleCallback 的返回值） */
  callback: null,
  /** 每次切换壳层 +1，用于丢弃过期响应 */
  generation: 0,
  roles: { status: 'idle', groups: [], error: null },
  works: { status: 'ready', items: [], error: null },
  destroyed: false,
};

/** DOM 钩子缓存：一次性取好，避免每次渲染都查一遍 */
const el = {
  loginShell: null,
  accountShell: null,
  oauthGrid: null,
  oauthHint: null,
  gateNote: null,
  loginNotice: null,
  announcer: null,
  themeToggle: null,
  avatar: null,
  name: null,
  uid: null,
  tags: null,
  actions: null,
  bindList: null,
  bindNote: null,
  roles: null,
  works: null,
  settings: null,
};

/** @type {Array<() => void>} 订阅/监听解绑函数，页面卸载时统一调用 */
const cleanups = [];

let bootPromise = null;
let accountInflight = null;
let firstReadyHandled = false;
let gateFailed = false;
let themeToggleHandler = null;
let announceTimer = 0;

/* ============================================================================
 * 错误记账 + 全局兜底
 * ========================================================================== */

const errorBuckets = new Map();
let errorCount = 0;

function recordError(err, context) {
  errorCount += 1;
  const e = err instanceof Error ? err : new Error(typeof err === 'string' ? err : String(err));
  const key = `${e.name}:${e.message}`;
  const now = Date.now();
  const prev = errorBuckets.get(key);
  if (prev && now - prev < ERROR_DEDUPE_MS) return;
  if (errorBuckets.size >= MAX_ERROR_BUCKETS) {
    const oldest = Array.from(errorBuckets.entries()).sort((a, b) => a[1] - b[1]).slice(0, MAX_ERROR_BUCKETS / 2);
    for (const [k] of oldest) errorBuckets.delete(k);
  }
  errorBuckets.set(key, now);
  appLog.error(`${context}：${e.message}`, {
    code: e.code || '',
    stack: (e.stack || '').split('\n').slice(0, 5).join('\n'),
  });
}

/**
 * 装全局兜底。window.onerror 抓同步错误，unhandledrejection 抓没被 await 的异步失败
 * —— 本页所有数据加载都在跑 Promise，只挂前者会漏掉一大半。
 */
function installErrorHandlers() {
  if (typeof window === 'undefined') return;
  if (window.__XINGHE_USER_ERRORS__) return;
  window.__XINGHE_USER_ERRORS__ = true;
  window.addEventListener('error', (event) => {
    if (event && event.error) recordError(event.error, '未捕获异常');
  });
  window.addEventListener('unhandledrejection', (event) => {
    recordError(event.reason, '未处理的 Promise 拒绝');
  });
}

/** 把技术错误翻译成用户能看懂的一句话（不直接抛服务端文案） */
function friendlyMessage(err) {
  const code = (err && err.code) || '';
  const map = {
    GATE_NOT_READY: '安全通道尚未建立，请稍候重试',
    KEY_EXPIRED: '安全校验已过期，请重试',
    KEY_MISSING: '安全校验已过期，请重试',
    KEY_INVALID: '安全校验已失效，请重试',
    FINGERPRINT_MISMATCH: '浏览器环境发生变化，请重试',
    NETWORK: '网络连接失败，请检查网络后重试',
    TIMEOUT: '请求超时，请稍后重试',
    RATE_LIMITED: '请求过于频繁，请稍等一分钟再试',
    NOT_FOUND: '该功能尚未上线',
    UNAUTHORIZED: '登录已失效，请重新登录',
    FORBIDDEN: '当前账号无权访问',
    INTERNAL: '服务器开小差了，请稍后重试',
  };
  if (map[code]) return map[code];
  return (err && err.message) || '未知错误，请稍后重试';
}

/* ============================================================================
 * 播报 / Toast
 * ========================================================================== */

/**
 * 写状态播报。
 * 读屏用户看不到壳层的显隐切换，必须用 aria-live 主动播报「已进入 / 已退出账号态」。
 * 先清空再写入：浏览器只对「文本真的变了」的 live region 播报。
 */
function announce(text) {
  if (!el.announcer || !text) return;
  clearTimeout(announceTimer);
  setText(el.announcer, '');
  announceTimer = setTimeout(() => setText(el.announcer, text), 60);
}

function notify(message, options = {}) {
  try {
    toast(message, options);
  } catch (err) {
    appLog.warn('Toast 不可用，改为写入日志', err);
    appLog.info(message);
  }
}

/* ============================================================================
 * 提示条（.permission-hint：常驻状态说明，不是一次性通知）
 * ========================================================================== */

const NOTICE_ICONS = Object.freeze({
  info: 'info',
  success: 'circle-check',
  warn: 'construction',
  error: 'circle-alert',
});

function buildNotice({ tone = 'warn', title = '', desc = '', action = null } = {}) {
  const cls = tone === 'info' || tone === 'success'
    ? 'permission-hint permission-hint--info'
    : (tone === 'error' ? 'permission-hint permission-hint--danger' : 'permission-hint');
  const box = h('div', { class: `${cls} permission-hint--block`, role: 'status' }, [
    h('span', { class: 'permission-hint__icon' }, [drawIcon(NOTICE_ICONS[tone] || 'info', { size: 14 })]),
    h('span', { class: 'permission-hint__text' }, [
      title ? h('strong', { class: 'permission-hint__title', text: title }) : null,
      desc ? h('span', { text: desc }) : null,
    ].filter(Boolean)),
  ]);
  if (action && typeof action.onClick === 'function') {
    const btn = h('button', {
      type: 'button',
      class: 'btn btn-ghost btn-sm',
      style: { marginLeft: 'auto', flex: 'none', minHeight: '28px' },
    }, [drawIcon('refresh', { size: 14 }), action.label || '重试']);
    btn.addEventListener('click', action.onClick);
    box.appendChild(btn);
  }
  return box;
}

/** 把提示渲染进容器；notice 为 null 时隐藏容器（不留空占位） */
function renderNotice(container, notice) {
  if (!container) return;
  clear(container);
  if (!notice) {
    container.hidden = true;
    return;
  }
  container.hidden = false;
  container.appendChild(buildNotice(notice));
}

function renderNotices() {
  renderNotice(el.loginNotice, state.notice);
}

/* ============================================================================
 * 主题按钮
 * ========================================================================== */

const THEME_META = Object.freeze({
  light: { icon: 'sun', label: '浅色' },
  dark: { icon: 'moon', label: '深色' },
  system: { icon: 'monitor', label: '跟随系统' },
});

function renderThemeToggle() {
  const btn = el.themeToggle;
  if (!btn) return;
  const pref = getTheme();
  const current = THEME_META[pref] || THEME_META.system;
  const next = THEME_META[THEMES[(THEMES.indexOf(pref) + 1) % THEMES.length]] || THEME_META.light;
  clear(btn);
  btn.appendChild(drawIcon(current.icon, { size: 18 }));
  btn.setAttribute('aria-label', `切换主题（当前：${current.label}，点击切换到${next.label}）`);
  btn.setAttribute('title', `当前主题：${current.label}`);
  btn.dataset.theme = pref;
}

function wireThemeToggle() {
  const btn = el.themeToggle;
  if (!btn) return;
  if (!themeToggleHandler) {
    themeToggleHandler = () => {
      try {
        cycleTheme();
      } catch (err) {
        recordError(err, '切换主题');
      }
      renderThemeToggle();
    };
    btn.addEventListener('click', themeToggleHandler);
    cleanups.push(() => {
      btn.removeEventListener('click', themeToggleHandler);
      themeToggleHandler = null;
    });
  }
  cleanups.push(bus.on(EVT.THEME_CHANGED, () => {
    renderThemeToggle();
    syncSettingsInputs();
  }));
  renderThemeToggle();
}

/* ============================================================================
 * 登录方式（QQ / 微信）
 * ========================================================================== */

/**
 * 重建登录按钮区。
 *
 * 关键：不可用的渠道用 `disabled` 而不是隐藏 —— 需求要求「预留但置灰」，
 * 用户需要看到这两个入口「将来会有」，只是现在还不能点。同时用 aria-describedby
 * 指向说明文字，读屏用户能直接听到「即将开放」。
 */
function renderProviders() {
  const grid = el.oauthGrid;
  if (!grid) return;
  // 还没拿到任何配置：保留 HTML 里的静态兜底按钮，别先渲染成「没有登录方式」
  if (!state.providers.length && state.providersSource === 'pending') return;

  clear(grid);
  for (const p of state.providers) {
    const usable = p.usable === true;
    const btn = h('button', {
      type: 'button',
      class: `btn ${usable ? 'btn-primary' : 'btn-outline'} btn-lg oauth-btn`,
      dataset: { provider: p.id },
      'aria-describedby': 'oauth-hint',
    }, [
      drawIcon(p.id === 'wechat' ? 'message-square' : 'message-circle', { size: 20 }),
      h('span', { text: `使用 ${p.name} 登录` }),
    ]);

    if (usable) {
      btn.addEventListener('click', () => onOAuthClick(p.id));
    } else {
      // 原生 disabled：既不可 Tab 聚焦，也不会触发 click，更不会被误认为「点了会有反应」
      btn.disabled = true;
      btn.setAttribute('aria-disabled', 'true');
      btn.setAttribute('title', `${p.name} 登录即将开放`);
    }
    grid.appendChild(btn);
  }

  // 一个按钮都没有的登录卡片是坏掉的卡片，必须给一句解释
  if (!grid.childElementCount) {
    grid.appendChild(h('p', { class: 'text-muted', text: '暂未配置任何登录方式，请使用皮肤站账号登录。' }));
  }
}

/** 更新说明文字：区分「没开放」「正在配置」「列表拉取失败」三种情况 */
function renderOAuthHint() {
  const hint = el.oauthHint;
  if (!hint) return;
  if (state.providersSource === 'pending') return; // 静态兜底文案已经是对的
  clear(hint);
  hint.appendChild(drawIcon('lock', { size: 14 }));

  const usable = state.providers.filter((p) => p.usable);
  const configuring = state.providers.some((p) => p.enabled && !p.configured);
  let text;
  if (usable.length) {
    text = `${usable.map((p) => p.name).join(' / ')} 登录已开放；其余方式仍在开发中。`;
  } else if (configuring) {
    text = 'QQ / 微信 登录正在配置中，完成后会自动开放。当前仅支持皮肤站账号。';
  } else {
    text = `${OAUTH_TEXT.disabled}（功能开发中）。当前仅支持皮肤站账号。`;
  }
  if (state.providersSource === 'fallback') {
    text += '（未能读取服务端配置，已按「未开放」处理）';
  }
  hint.appendChild(h('span', { text }));
}

/**
 * 点击「使用 QQ / 微信 登录」。
 * startOAuth 用**同步抛错**报告「未配置」，所以这里必须 try/catch 而不是 .catch()：
 * 只有同步处理，提示才落在同一次用户手势里，弹窗拦截也才解释得清楚。
 */
function onOAuthClick(providerId) {
  const provider = state.providers.find((p) => p.id === providerId) || null;
  if (!provider || !provider.usable) {
    notify(OAUTH_TEXT.disabled, { type: 'warn' });
    return;
  }
  try {
    const result = startOAuth(providerId, { providers: state.providers });
    appLog.info(`已发起 ${provider.name} 登录（${result.opened}）`);
  } catch (err) {
    const code = err && err.code;
    if (code === 'OAUTH_NOT_AVAILABLE') {
      notify(OAUTH_TEXT.disabled, { type: 'warn' });
      return;
    }
    if (code === 'OAUTH_NOT_READY') {
      notify('登录方式仍在加载，请稍后再试', { type: 'info' });
      return;
    }
    recordError(err, '发起第三方登录');
    notify(`无法打开登录页：${friendlyMessage(err)}`, { type: 'error' });
  }
}

/** 加载登录方式并重绘；loadProviders 永不 reject，最差也拿到内置默认值 */
async function refreshProviders({ force = false } = {}) {
  const list = await loadProviders({ force });
  if (state.destroyed) return;
  state.providers = list;
  state.providersSource = list.length && list[0].source ? list[0].source : 'unknown';
  renderProviders();
  renderOAuthHint();
  renderGateNote();
}

/* ============================================================================
 * 闸机
 * ========================================================================== */

/** 闸机状态行文案：只说「现在怎样」，不暴露内部阶段名 */
const GATE_STATE_TEXT = Object.freeze({
  idle: '正在校验浏览器环境…',
  fingerprint: '正在采集浏览器特征…',
  pow: '正在完成安全校验（本地计算，不上传页面数据）…',
  turnstile: '等待人机验证…',
  session: '正在建立安全通道…',
  error: '安全校验未通过',
});

/**
 * 渲染底部状态行。
 * 为什么失败时不弹 toast：闸机会自动退避重试，失败提示一闪一闪只会让人焦虑；
 * 一个常驻状态行 +「重新校验」按钮更诚实，也不打断用户读登录说明。
 */
function renderGateNote() {
  const note = el.gateNote;
  if (!note) return;
  clear(note);

  const gateState = gate && typeof gate.getState === 'function' ? gate.getState() : (store.get('gate') || 'idle');
  const ready = gate && typeof gate.isReady === 'function' ? gate.isReady() : gateState === 'ready';

  if (state.gateError) {
    note.hidden = false;
    note.appendChild(h('span', { text: '安全校验未通过：账号状态暂时无法查询。' }));
    note.appendChild(h('button', {
      type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'gate-retry',
    }, [drawIcon('refresh', { size: 14 }), '重新校验']));
    return;
  }

  if (!ready) {
    note.hidden = false;
    note.appendChild(h('span', { text: GATE_STATE_TEXT[gateState] || GATE_STATE_TEXT.idle }));
    return;
  }

  // 已就绪：只在「登录方式没拿到服务端数据」时提示，否则这一行没有信息量
  if (state.providersSource === 'fallback' || state.providersSource === 'empty') {
    note.hidden = false;
    note.appendChild(h('span', { text: '登录方式列表暂时无法获取，已按默认配置展示。' }));
    note.appendChild(h('button', {
      type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'providers-retry',
    }, [drawIcon('refresh', { size: 14 }), '重试']));
    return;
  }

  note.hidden = true;
}

function retryGate() {
  if (!gate || typeof gate.retry !== 'function') return;
  state.gateError = null;
  renderGateNote();
  Promise.resolve(gate.retry()).catch((err) => appLog.warn(`闸机重试失败：${(err && err.code) || ''}`));
}

function subscribeGate() {
  cleanups.push(bus.on(EVT.GATE_STATE, (payload) => {
    if (!payload) return;
    if (payload.state === 'ready') {
      onGateReady();
      return;
    }
    if (payload.state === 'error') {
      onGateError(store.get('gateError'));
      return;
    }
    // 离开失败态 = 新一轮流程开始：清掉旧错误，并允许再次记录失败。
    // 不重置 gateFailed 的话，自动重试再次失败时 onGateError 会被当成重复事件丢掉，
    // 底部状态行就会永远停在「正在校验」。
    state.gateError = null;
    gateFailed = false;
    renderGateNote();
  }));
  cleanups.push(bus.on(EVT_GATE_FAIL, (err) => onGateError(err)));
}

function onGateReady() {
  gateFailed = false;
  state.gateError = null;
  renderGateNote();

  // 首次就绪才补拉：续期成功也会再发一次 ready，不能重复请求
  if (firstReadyHandled) return;
  firstReadyHandled = true;

  // 登录方式之前没拿到服务端数据的话，趁现在再试一次（此时闸机已放行）
  if (state.providersSource !== 'server') void refreshProviders({ force: true });

  if (state.phase !== 'authenticated') void loadAccount({ silent: true });
  else void loadRoles();
}

function onGateError(err) {
  if (gateFailed) return;
  gateFailed = true;
  state.gateError = {
    code: (err && err.code) || 'GATE_ERROR',
    message: (err && err.message) || '安全校验未通过',
  };
  appLog.warn(`闸机失败：${state.gateError.code}`);
  renderGateNote();
  // 启动阶段就失败：不要停在「加载中」，直接给未登录态（登录方式说明本身不需要 key）
  if (state.phase === 'boot') showAnonymous({ keepNotice: true });
}

/**
 * 静默启动闸机。
 * 不 await，并推迟到首帧之后：指纹采集是同步重活，和首屏渲染抢主线程会直接拖垮 FCP。
 */
function startGate() {
  const run = () => {
    try {
      Promise.resolve(gate.boot()).catch((err) => {
        appLog.warn(`闸机启动未完成：${(err && err.code) || ''} ${(err && err.message) || ''}`);
      });
    } catch (err) {
      recordError(err, '闸机启动');
    }
  };
  if (typeof requestAnimationFrame === 'function') {
    requestAnimationFrame(() => requestAnimationFrame(run));
  } else {
    setTimeout(run, 16);
  }
}

/* ============================================================================
 * 账号：头像 / 标签 / 动作
 * ========================================================================== */

function initials(name) {
  const text = String(name || '玩').trim();
  return text ? text.slice(0, 2).toUpperCase() : '玩';
}

/**
 * 头像。
 * 只用后端返回的 avatar 字段：皮肤站的取头像地址不在 API 契约里，猜一个 URL
 * 只会给每个访客多造一次 404。没有就退化成首字母色块。
 */
function renderAvatar(account) {
  const box = el.avatar;
  if (!box) return;
  clear(box);
  const name = account && (account.name || account.nickname) ? String(account.name || account.nickname) : '';
  const url = account && typeof account.avatar === 'string' ? account.avatar.trim() : '';

  const fallback = () => {
    clear(box);
    box.appendChild(h('span', { class: 'avatar avatar-square', 'aria-hidden': 'true', text: initials(name) }));
  };

  if (!url) {
    fallback();
    return;
  }
  const img = h('img', { src: url, alt: '', width: '64', height: '64', loading: 'lazy', decoding: 'async' });
  // 图挂了就退化成首字母，而不是留一个破图
  img.addEventListener('error', fallback, { once: true });
  box.appendChild(img);
}

/** 账号标签：角色 / 来源 / 已验证。没有就不画，不留空框 */
function renderTags(account) {
  const box = el.tags;
  if (!box) return;
  clear(box);
  const tags = [];
  if (account && account.role) tags.push({ text: String(account.role), tone: 'brand' });
  if (account && account.source) {
    const source = String(account.source);
    tags.push({ text: source === 'site' ? '皮肤站账号' : source, tone: 'info' });
  }
  if (account && account.verified === true) tags.push({ text: '已验证', tone: 'success' });
  for (const t of tags) {
    box.appendChild(h('span', { class: `badge badge-${t.tone}`, text: t.text.slice(0, 24) }));
  }
}

function renderActions() {
  const box = el.actions;
  if (!box) return;
  clear(box);

  box.appendChild(h('a', {
    class: 'btn btn-outline btn-sm',
    href: SKIN_URL,
    target: '_blank',
    rel: 'noopener noreferrer',
  }, [drawIcon('external-link', { size: 14 }), '皮肤站', h('span', { class: 'sr-only', text: '（在新窗口打开）' })]));

  const signOut = h('button', { type: 'button', class: 'btn btn-ghost btn-sm' }, [
    drawIcon('log-out', { size: 14 }),
    '退出登录',
  ]);
  signOut.addEventListener('click', () => openSignOutDialog());
  box.appendChild(signOut);
}

/**
 * 退出登录的说明弹层。
 * 站内会话由皮肤站（skin.tlstudio.top，不同源）持有，前端清不掉 —— 只能引导用户过去退出，
 * 并清掉本地缓存的账号快照。说清楚这一点比给一个假按钮重要。
 */
function openSignOutDialog() {
  modal({
    title: '退出登录',
    size: 'sm',
    body: h('div', { class: 'stack' }, [
      h('p', {
        style: { margin: '0', fontSize: 'var(--fs-sm)', lineHeight: 'var(--lh-base)', color: 'var(--text-muted)' },
        text: '站内登录状态保存在皮肤站（skin.tlstudio.top）的会话里，本站无法直接注销。'
          + '请前往皮肤站退出，然后回到本页刷新即可。',
      }),
      h('p', {
        style: { margin: '0', fontSize: 'var(--fs-xs)', color: 'var(--text-subtle)' },
        text: '点击「知道了」会同时清除本页缓存的账号信息。',
      }),
    ]),
    actions: [
      { label: '取消', variant: 'outline', autofocus: true },
      {
        label: '前往皮肤站',
        variant: 'primary',
        onClick: () => {
          window.open(SKIN_URL, '_blank', 'noopener');
          showAnonymous();
          notify('已清除本页缓存的账号信息', { type: 'info' });
        },
      },
    ],
  });
}

/* ============================================================================
 * 绑定状态（QQ / 微信）
 * ========================================================================== */

const PROVIDER_BLURB = Object.freeze({
  qq: '使用 QQ 账号快速登录，免去记额外密码。',
  wechat: '使用微信扫码登录，适合手机端。',
});

function bindingOf(account, providerId) {
  const bindings = account && account.bindings && typeof account.bindings === 'object' ? account.bindings : null;
  if (!bindings || !bindings[providerId]) return null;
  const value = bindings[providerId];
  if (value === true) return {};
  return typeof value === 'object' ? value : null;
}

/**
 * 渲染 QQ / 微信 绑定行。
 *
 * 三种状态：已绑定（昵称 + 解绑）／已配置未绑定（可绑定）／未配置（虚线 + 「即将开放」）。
 * 但**绑定动作本身**后端没有实现（docs/API.md §5.2 明确返回 FORBIDDEN + not_configured），
 * 所以即使 configured 也不发请求 —— 发一个注定失败的请求只会制造错误日志和误导。
 */
function renderBindings() {
  const list = el.bindList;
  if (!list) return;
  clear(list);

  const account = state.account;
  const providers = state.providers.length
    ? state.providers
    : [
      { id: 'qq', name: 'QQ', configured: false },
      { id: 'wechat', name: '微信', configured: false },
    ];

  for (const p of providers) {
    const bound = bindingOf(account, p.id);
    const rowState = bound ? 'bound' : (p.configured ? 'idle' : 'disabled');
    const stateBox = h('div', { class: 'bind-row__state' });

    if (bound) {
      stateBox.appendChild(h('span', { class: 'badge badge-success' }, [
        drawIcon('circle-check', { size: 12 }), '已绑定',
      ]));
      const unbind = h('button', { type: 'button', class: 'bind-row__action' }, '解绑');
      unbind.addEventListener('click', () => notify(OAUTH_TEXT.bindPending, { type: 'info' }));
      stateBox.appendChild(unbind);
    } else {
      stateBox.appendChild(h('span', {
        class: `badge ${p.configured ? 'badge-warn' : 'badge'}`,
        text: p.configured ? '未绑定' : '即将开放',
      }));
      const bind = h('button', { type: 'button', class: 'bind-row__action' }, '绑定');
      bind.disabled = true;
      bind.setAttribute('aria-disabled', 'true');
      bind.setAttribute('aria-describedby', 'bind-note');
      bind.title = p.configured ? OAUTH_TEXT.bindPending : OAUTH_TEXT.bindBlocked;
      stateBox.appendChild(bind);
    }

    list.appendChild(h('li', { class: 'bind-row', dataset: { provider: p.id, state: rowState } }, [
      h('span', { class: 'bind-row__icon', 'aria-hidden': 'true' }, [
        drawIcon(p.id === 'wechat' ? 'message-square' : 'message-circle', { size: 20 }),
      ]),
      h('div', { class: 'bind-row__body' }, [
        h('span', { class: 'bind-row__name', text: `${p.name} 账号` }),
        h('span', {
          class: 'bind-row__desc',
          text: bound && bound.nickname ? `已绑定：${bound.nickname}` : (PROVIDER_BLURB[p.id] || '第三方账号'),
        }),
      ]),
      stateBox,
    ]));
  }

  if (el.bindNote) {
    setText(el.bindNote, providers.some((p) => bindingOf(account, p.id)) ? '已绑定账号可用于登录' : '第三方登录开发中');
  }
}

/* ============================================================================
 * 我的服务器角色
 * ========================================================================== */

function placeholderPanel(iconName, title, desc, actions = null) {
  const panel = h('div', { class: 'user-center-card__placeholder', role: 'note' }, [
    h('span', { class: 'user-center-card__placeholder-icon', 'aria-hidden': 'true' }, [drawIcon(iconName, { size: 20 })]),
    h('p', { class: 'user-center-card__placeholder-title', text: title }),
    h('p', { class: 'user-center-card__placeholder-desc', text: desc }),
  ]);
  if (actions) panel.appendChild(actions);
  return panel;
}

function renderRoles() {
  const box = el.roles;
  if (!box) return;
  clear(box);

  const rec = state.roles;
  if (rec.status === 'loading') {
    box.appendChild(h('p', {
      class: 'text-muted', style: { margin: '0', fontSize: 'var(--fs-xs)' }, text: '正在读取服务器信息…',
    }));
    return;
  }

  if (rec.status === 'error') {
    box.appendChild(buildNotice({
      tone: 'error',
      title: '服务器信息暂时无法加载',
      desc: friendlyMessage(rec.error),
      action: { label: '重试', onClick: () => void loadRoles({ force: true }) },
    }));
    return;
  }

  // 有数据：列出游戏/认证分组里的节点可用性。后端没有「我的权限」接口，
  // 所以这里只做只读展示，并明确标注「不代表个人权限」——不编造权限数据。
  if (rec.status === 'ready' && rec.groups.length) {
    const list = h('ul', { class: 'bind-list', 'aria-label': '服务器节点可用性' });
    let shown = 0;
    for (const group of rec.groups) {
      for (const comp of group.components) {
        if (shown >= 8) break;
        shown += 1;
        const ok = comp.status === 'operational';
        list.appendChild(h('li', { class: 'bind-row', dataset: { state: ok ? 'bound' : 'idle' } }, [
          h('span', { class: 'bind-row__icon', 'aria-hidden': 'true' }, [drawIcon('server', { size: 20 })]),
          h('div', { class: 'bind-row__body' }, [
            h('span', { class: 'bind-row__name', text: String(comp.name || comp.id || '节点').slice(0, 40) }),
            h('span', { class: 'bind-row__desc', text: String(comp.description || group.name || '—').slice(0, 80) }),
          ]),
          h('div', { class: 'bind-row__state' }, [
            h('span', { class: `badge ${ok ? 'badge-success' : 'badge-warn'}`, text: ok ? '可进入' : '状态异常' }),
          ]),
        ]));
      }
    }
    box.appendChild(list);
    box.appendChild(h('p', {
      style: { margin: 'var(--sp-2) 0 0', fontSize: 'var(--fs-xs)', color: 'var(--text-subtle)' },
      text: '以上是各节点的公开状态，不代表个人权限；个人角色与权限会在账号系统上线后显示。',
    }));
    return;
  }

  box.appendChild(placeholderPanel(
    'shield-check',
    '个人角色与权限开发中',
    '账号系统上线后，这里会显示你在各服务器里的身份组、可进入的节点与封禁 / 申诉状态。'
      + '现在可以先在状态页确认节点是否在线。',
  ));
}

/** 拉取状态分组（只读，用于「我的服务器角色」） */
async function loadRoles({ force = false } = {}) {
  if (state.destroyed || state.roles.status === 'loading') return;
  const gen = state.generation;
  state.roles = { status: 'loading', groups: [], error: null };
  renderRoles();

  try {
    const data = await api.status.summary({ cacheMs: force ? 0 : 30000, force });
    if (state.destroyed || gen !== state.generation) return;
    const groups = Array.isArray(data && data.groups) ? data.groups : [];
    const filtered = groups
      .filter((g) => g && ROLE_GROUPS.includes(g.id))
      .map((g) => ({
        id: String(g.id),
        name: String(g.name || GROUP_LABELS[g.id] || g.id),
        components: Array.isArray(g.components) ? g.components.filter((c) => c && c.id) : [],
      }))
      .filter((g) => g.components.length);
    state.roles = { status: 'ready', groups: filtered, error: null };
  } catch (err) {
    if (state.destroyed || gen !== state.generation) return;
    if ((err && err.code) === 'GATE_NOT_READY') {
      // 闸机还没好：不是错误，保持「开发中」的说明，等 ready 后再拉
      state.roles = { status: 'idle', groups: [], error: null };
    } else {
      state.roles = { status: 'error', groups: [], error: err };
      appLog.warn(`服务器角色加载失败：${(err && err.code) || ''}`);
    }
  }
  renderRoles();
}

/* ============================================================================
 * 我的作品
 * ========================================================================== */

function renderWorks() {
  const box = el.works;
  if (!box) return;
  clear(box);

  if (state.works.items.length) {
    const list = h('ul', {
      class: 'cluster',
      style: { listStyle: 'none', margin: '0', padding: '0', gap: 'var(--sp-2)' },
      'aria-label': '我的作品',
    });
    for (const item of state.works.items.slice(0, 12)) {
      list.appendChild(h('li', { class: 'bind-row', style: { flex: '1 1 200px' } }, [
        h('span', { class: 'bind-row__icon', 'aria-hidden': 'true' }, [drawIcon('layout-grid', { size: 20 })]),
        h('div', { class: 'bind-row__body' }, [
          h('span', { class: 'bind-row__name', text: String(item.title || item.name || '未命名作品').slice(0, 48) }),
          h('span', { class: 'bind-row__desc', text: String(item.description || '').slice(0, 80) || '—' }),
        ]),
      ]));
    }
    box.appendChild(list);
    return;
  }

  box.appendChild(placeholderPanel(
    'hammer',
    '作品上传开发中',
    '投稿与作品管理还在开发。现在可以在投影预览里查看 .litematic 结构，'
      + '或到首页玩家作品看看社区里其他人的建筑。',
    h('div', { class: 'cluster', style: { justifyContent: 'center', marginTop: 'var(--sp-1)' } }, [
      h('a', { class: 'btn btn-outline btn-sm', href: '../viewer/' }, [drawIcon('layout-grid', { size: 14 }), '去投影预览']),
      h('a', { class: 'btn btn-ghost btn-sm', href: '../index.html#gallery' }, [drawIcon('palette', { size: 14 }), '看看别人的作品']),
    ]),
  ));
}

/**
 * 「我的作品」目前没有后端接口（docs/API.md 里没有按用户查作品的端点），
 * 所以不做任何请求，直接以空列表渲染占位说明。后端上线后只需在这里补一次 api 调用。
 */
function loadWorks() {
  state.works = { status: 'ready', items: [], error: null };
  renderWorks();
}

/* ============================================================================
 * 设置
 * ========================================================================== */

/** 通知方式是唯一需要后端的设置项，先占位并明确标注不可用 */
const NOTIFY_OPTIONS = Object.freeze([
  ['in_app', '仅页内提示'],
  ['qq', 'QQ 群通知'],
  ['none', '不接收'],
]);

/**
 * 渲染设置区。
 * 主题与界面密度是真的生效的（core/theme.js 会写 html[data-theme] / [data-density] 并持久化），
 * 通知方式需要后端偏好接口，整组 disabled 并说明原因 —— 给一个能点但什么都不做的开关比不给更糟。
 */
function renderSettings() {
  const box = el.settings;
  if (!box) return;
  clear(box);

  /* 1) 外观主题（真实生效） */
  const themeField = h('fieldset', { class: 'user-fieldset' }, [
    h('legend', { class: 'user-fieldset__legend', text: '外观主题' }),
    h('div', { class: 'user-setting-row' }, THEMES.map((value) => {
      const meta = THEME_META[value] || THEME_META.system;
      const input = h('input', {
        type: 'radio',
        class: 'radio',
        id: `user-theme-${value}`,
        name: 'user-theme',
        value,
        dataset: { setting: 'theme' },
      });
      input.checked = getTheme() === value;
      input.addEventListener('change', () => {
        if (input.checked) setTheme(value);
      });
      return h('label', { class: 'check', for: `user-theme-${value}` }, [input, meta.label]);
    })),
  ]);

  /* 2) 界面密度（真实生效，tokens.css 的 html[data-density="compact"]） */
  const DENSITY_LABEL = Object.freeze({ normal: '舒适', compact: '紧凑' });
  const densityField = h('fieldset', { class: 'user-fieldset' }, [
    h('legend', { class: 'user-fieldset__legend', text: '界面密度（全站生效）' }),
    h('div', { class: 'user-setting-row' }, DENSITIES.map((value) => {
      const input = h('input', {
        type: 'radio',
        class: 'radio',
        id: `user-density-${value}`,
        name: 'user-density',
        value,
        dataset: { setting: 'density' },
      });
      input.checked = getDensity() === value;
      input.addEventListener('change', () => {
        if (input.checked) setDensity(value);
      });
      return h('label', { class: 'check', for: `user-density-${value}` }, [input, DENSITY_LABEL[value] || value]);
    })),
  ]);

  /* 3) 通知方式（需要后端，整组 disabled） */
  const notifyField = h('fieldset', { class: 'user-fieldset', disabled: true }, [
    h('legend', { class: 'user-fieldset__legend', text: '通知方式（开发中，暂不可用）' }),
    h('div', { class: 'user-setting-row' }, NOTIFY_OPTIONS.map(([value, label]) => {
      const input = h('input', {
        type: 'radio',
        class: 'radio',
        id: `user-notify-${value}`,
        name: 'user-notify',
        value,
      });
      input.checked = value === 'in_app';
      return h('label', { class: 'check', for: `user-notify-${value}` }, [input, label]);
    })),
  ]);

  box.appendChild(themeField);
  box.appendChild(densityField);
  box.appendChild(notifyField);
  box.appendChild(h('p', {
    style: { margin: 'var(--sp-1) 0 0', fontSize: 'var(--fs-xs)', color: 'var(--text-subtle)' },
    text: '主题与密度保存在本机浏览器；通知方式需要账号偏好接口，后端尚未实现。',
  }));
}

/** 主题/密度可能在别处被改（导航栏按钮、其它标签页），把单选状态同步过来 */
function syncSettingsInputs() {
  if (!el.settings) return;
  const theme = getTheme();
  const density = getDensity();
  for (const input of el.settings.querySelectorAll('input[data-setting="theme"]')) {
    input.checked = input.value === theme;
  }
  for (const input of el.settings.querySelectorAll('input[data-setting="density"]')) {
    input.checked = input.value === density;
  }
}

/* ============================================================================
 * 壳层切换
 * ========================================================================== */

/** 切到未登录态。会作废在途请求，避免「退出后又被旧响应拉回已登录」 */
function showAnonymous({ keepNotice = false } = {}) {
  const prevPhase = state.phase;
  state.generation += 1;
  state.account = null;
  state.phase = 'anonymous';
  if (!keepNotice) state.notice = null;
  state.roles = { status: 'idle', groups: [], error: null };

  if (el.loginShell) el.loginShell.hidden = false;
  if (el.accountShell) el.accountShell.hidden = true;
  renderNotices();
  renderProviders();
  renderOAuthHint();
  renderGateNote();
  bus.emit(EVT_ACCOUNT, { account: null });
  if (prevPhase !== 'anonymous') announce('当前未登录，显示登录方式');
}

/**
 * 切到已登录态。
 * @param {object} account 至少要有 id 或 name
 */
function showAuthenticated(account) {
  if (!account || typeof account !== 'object') {
    showAnonymous();
    return;
  }
  const prevPhase = state.phase;
  state.generation += 1;
  state.account = account;
  state.phase = 'authenticated';
  state.notice = null;

  if (el.loginShell) el.loginShell.hidden = true;
  if (el.accountShell) el.accountShell.hidden = false;
  renderNotices();

  const name = String(account.name || account.nickname || account.id || '玩家');
  if (el.name) setText(el.name, name);
  if (el.uid) {
    const id = account.id || account.uid || '';
    setText(el.uid, id ? String(id) : 'ID 未提供');
  }
  renderAvatar(account);
  renderTags(account);
  renderActions();
  renderBindings();
  renderRoles();
  // loadWorks() 内部会先定状态再渲染：作品接口还没有，直接画「开发中」占位
  loadWorks();
  renderSettings();

  bus.emit(EVT_ACCOUNT, { account });
  if (prevPhase !== 'authenticated') announce(`已进入用户中心，当前账号 ${name}`);
}

/* ---- 账号接口 ---- */

async function fetchAccount() {
  if (!api || !api.user || typeof api.user.me !== 'function') {
    const err = new Error('账号接口尚未接入');
    err.code = 'NOT_IMPLEMENTED';
    throw err;
  }
  // 没有登录态就别打接口：未登录时后端会正常回 401，但那会在控制台留一条红色
  // 网络错误，看起来像"页面坏了"。这里直接返回 null，UI 走未登录分支。
  try {
    const { session, get: storageGet } = await import('../core/storage.js');
    const token = session.get('userToken') || storageGet('userToken', null);
    if (!token) return null;
  } catch { /* storage 不可用时照常请求 */ }
  return api.user.me({ cacheMs: 0, force: true });
}

/**
 * 拉取当前账号并决定壳层。
 * 并发调用共享同一个 Promise：启动流程与闸机就绪回调都会触发它。
 * @param {{render?: boolean}} [options]
 *        render=false 时只更新 state.notice，不碰 DOM —— 回调阶段要先把地址栏清理掉、
 *        壳层定下来，再统一渲染，否则会出现「先画未登录再跳到已登录」的闪烁。
 * @returns {Promise<object|null>} 成功时返回账号，否则 null
 */
function loadAccount(options = {}) {
  if (accountInflight) return accountInflight;
  accountInflight = doLoadAccount(options).finally(() => {
    accountInflight = null;
  });
  return accountInflight;
}

async function doLoadAccount({ silent = false, render = true } = {}) {
  if (state.destroyed) return null;
  const gen = state.generation;

  let account = null;
  let error = null;
  try {
    account = await fetchAccount();
  } catch (err) {
    error = err;
  }
  if (state.destroyed) return null;

  const identifiable = account && typeof account === 'object' && Boolean(account.id || account.name || account.nickname);
  if (identifiable && gen === state.generation) {
    if (render) showAuthenticated(account);
    // 拿到账号就顺带刷新角色：放在这里而不是调用方，reloadAccount() 才能一并更新
    void loadRoles();
    return account;
  }

  const code = (error && error.code) || (account ? 'EMPTY' : 'UNKNOWN');
  if (render) showAnonymous({ keepNotice: true });

  // 回调失败的具体原因（state 不匹配 / 后端未实现 / 用户取消）比「未登录」精确得多，
  // 不能被随后的账号探测覆盖，否则用户看不到自己刚才那次登录为什么没成功。
  const keepCallbackNotice = Boolean(state.callback && state.callback.ok === false);

  if (keepCallbackNotice) {
    // 保留 processCallback 写入的提示
  } else if (code === 'GATE_NOT_READY' || code === 'GATE_FAILED') {
    // 闸机还在跑 / 已失败：底部状态行已经在说明，这里不再叠一条提示
    state.notice = null;
  } else if (code === 'NOT_FOUND' || code === 'HTTP_404' || code === 'NOT_IMPLEMENTED') {
    state.notice = {
      tone: 'info',
      title: '站内账号系统开发中',
      desc: '后端还没有实现账号接口（GET /user/me 暂不可用），因此无法显示登录后的资料。'
        + '游戏登录请使用皮肤站账号，上面的第三方入口只是界面预留。',
    };
  } else if (code === 'UNAUTHORIZED' || code === 'FORBIDDEN' || code === 'EMPTY') {
    state.notice = {
      tone: 'info',
      title: '尚未登录站内账号',
      desc: '当前浏览器没有站内会话。请使用皮肤站账号登录游戏；站内登录方式仍在开发中。',
    };
  } else {
    state.notice = {
      tone: 'warn',
      title: '暂时无法确认登录状态',
      desc: `${friendlyMessage(error)}。`,
    };
    if (!silent) notify(friendlyMessage(error), { type: 'warn' });
    recordError(error, '读取当前账号');
  }

  if (render) renderNotices();
  return null;
}

/* ============================================================================
 * OAuth 回调
 * ========================================================================== */

/**
 * 处理授权回调。
 * 顺序：先校验并换取会话（oauth.handleCallback），再决定壳层 ——
 * 反过来的话用户会先看到登录卡片闪一下再跳到账号态。
 */
async function processCallback() {
  // 用 isCallbackQuery（有 code/error 即可）而不是更严格的判定：
  // 回调里缺渠道信息时也要给出明确报错，而不是静默忽略一个带 code 的地址。
  if (!isCallbackQuery()) return null;

  appLog.info('检测到 OAuth 回调参数，开始处理');
  let result;
  try {
    result = await handleCallback();
  } catch (err) {
    // handleCallback 设计上不抛错；这里兜底只为不中断启动流程
    recordError(err, '处理登录回调');
    result = { ok: false, provider: null, status: 'error', code: 'OAUTH_UNKNOWN', message: friendlyMessage(err) };
  }
  state.callback = result;
  if (!result || result.status === 'cancelled') return result;

  // 这里只写 state.notice，不碰 DOM：壳层要等账号探测结束后一次性渲染，
  // 否则会先闪一下「未登录」再跳到「已登录」。
  if (result.ok) {
    state.notice = { tone: 'success', title: '登录成功', desc: '正在读取账号信息…' };
    notify('登录成功，正在读取账号信息', { type: 'success' });
    return result;
  }

  if (result.status === 'not-implemented') {
    state.notice = {
      tone: 'warn',
      title: '服务端尚未实现第三方登录',
      desc: `${result.message}当前的第三方登录入口只是界面预留，开放前请继续使用皮肤站账号。`,
    };
  } else if (result.status === 'denied') {
    state.notice = { tone: 'info', title: '未完成登录', desc: result.message };
  } else if (result.code === 'OAUTH_STATE_MISSING' || result.code === 'OAUTH_STATE_MISMATCH') {
    // state 校验失败本身就是一道安全边界：必须明确说「没有登录成功」，
    // 不能用「授权已过期」这类含糊说法让用户以为只是超时。
    state.notice = {
      tone: 'error',
      title: '安全校验未通过，未登录',
      desc: result.code === 'OAUTH_STATE_MISMATCH'
        ? '回调里的 state 与本次登录不匹配（可能是诱导点击或旧链接），本次登录已被拒绝。请重新发起登录。'
        : '没有找到本次登录的 state（超过 5 分钟、已在其它标签页完成，或链接被篡改），本次登录已被拒绝。请重新发起登录。',
    };
  } else {
    state.notice = { tone: 'error', title: '登录未完成', desc: result.message || '请重新发起登录。' };
  }
  notify(result.message || '登录未完成', { type: result.status === 'denied' ? 'info' : 'warn' });
  return result;
}

/* ============================================================================
 * DOM 绑定
 * ========================================================================== */

const HOOKS = Object.freeze({
  loginShell: '[data-shell="login"]',
  accountShell: '[data-shell="account"]',
  oauthGrid: '[data-role="oauth-grid"]',
  oauthHint: '#oauth-hint',
  gateNote: '[data-role="gate-note"]',
  loginNotice: '[data-role="login-notice"]',
  announcer: '[data-role="announcer"]',
  themeToggle: '[data-role="theme-toggle"]',
  avatar: '[data-role="avatar"]',
  name: '[data-role="account-name"]',
  uid: '[data-role="account-uid"]',
  tags: '[data-role="account-tags"]',
  actions: '[data-role="account-actions"]',
  bindList: '[data-role="bind-list"]',
  bindNote: '#bind-note',
  roles: '[data-role="roles"]',
  works: '[data-role="works"]',
  settings: '[data-role="settings"]',
});

/** 取齐所有钩子；缺一两处不致命，渲染函数各自判空 */
function collectHooks() {
  for (const [key, selector] of Object.entries(HOOKS)) {
    const node = $(selector);
    el[key] = node instanceof HTMLElement ? node : null;
  }
}

/** 在 <main> 上做事件委托：状态行里的「重试」按钮都是动态生成的 */
function bindDelegatedActions() {
  const root = $('main') || document.body;
  const onClick = (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-action]') : null;
    if (!target || !root.contains(target)) return;
    const action = target.getAttribute('data-action');
    if (action === 'gate-retry') {
      event.preventDefault();
      retryGate();
      return;
    }
    if (action === 'providers-retry') {
      event.preventDefault();
      target.disabled = true;
      refreshProviders({ force: true }).finally(() => {
        if (target.isConnected) target.disabled = false;
      });
    }
  };
  root.addEventListener('click', onClick);
  cleanups.push(() => root.removeEventListener('click', onClick));
}

/** 页脚年份：标签页开一整夜跨年后也要翻年份 */
function bindFooterYear() {
  const node = $('[data-role="footer-year"]');
  if (!node) return;
  // setTimeout 上限约 24.8 天，跨年等待必须分片
  const MAX_DELAY = 2 ** 31 - 1;
  let timer = 0;
  const tick = () => {
    setText(node, String(new Date().getFullYear()));
    const nextYear = new Date(new Date().getFullYear() + 1, 0, 1, 0, 0, 5).getTime();
    const remain = nextYear - Date.now();
    if (remain <= 0) return;
    timer = setTimeout(tick, Math.min(remain, MAX_DELAY));
  };
  tick();
  cleanups.push(() => clearTimeout(timer));
}

/* ============================================================================
 * 启动
 * ========================================================================== */

function bootstrap() {
  if (bootPromise) return bootPromise;

  bootPromise = (async () => {
    installErrorHandlers();
    appLog.info(`用户中心启动 v${APP_VERSION}`, { demo: config.demo });

    // 1) 主题必须最先：initTheme 把 data-theme 落到 <html>，晚一步就会先闪浅色
    try {
      initTheme({ emit: true });
  // 页脚备案信息：子页面不走站点模块，这里补一次 /meta（闸机就绪后自动重试）
  refreshSiteMeta();
    } catch (err) {
      appLog.warn('主题初始化失败，沿用默认外观', err);
    }

    // 2) DEMO 角标：STATUS-MODEL §8 要求任何页面都不能漏。
    //    刻意不挂全屏闸机遮罩 —— 它会盖住「功能开发中」这句最关键的说明，
    //    而本页首屏（登录方式 + 皮肤站入口）并不需要 key。
    try {
      mountDemoBadge();
    } catch (err) {
      appLog.warn('DEMO 角标挂载失败', err);
    }

    await domReady();
    if (state.destroyed) return;

    // 3) DOM 钩子 + 静态图标（HTML 里的 <span data-icon> 由 core/icons.js 落地）
    collectHooks();
    try {
      hydrateIcons(document);
    } catch (err) {
      appLog.warn('静态图标渲染失败', err);
    }

    // 4) 先订阅再启动闸机，否则会漏掉最早几次状态迁移
    subscribeGate();
    bindDelegatedActions();
    bindFooterYear();
    wireThemeToggle();
    renderGateNote();

    // 5) 闸机静默启动：不 await，首屏不等 PoW
    startGate();

    // 6) 登录方式：失败也一定拿到默认值（loadProviders 永不 reject）
    try {
      await refreshProviders({ force: false });
    } catch (err) {
      recordError(err, '加载登录方式');
      state.providers = [];
      state.providersSource = 'fallback';
      renderProviders();
      renderOAuthHint();
    }

    // 7) 有回调先处理回调（只写状态，不渲染）
    const callback = await processCallback();

    // 8) 回调里直接带回了账号快照 → 不必再等 /user/me；否则静默读一次。
    //    render:false 是为了让壳层只画一次，避免「未登录 → 已登录」的闪烁。
    let account = callback && callback.ok && callback.account ? callback.account : null;
    if (!account) account = await loadAccount({ silent: true, render: false });

    // 9) 壳层只渲染一次。角色数据由 doLoadAccount 在拿到账号后自己补拉，
    //    这里不再重复触发（loadRoles 内部虽有并发守卫，但没必要多绕一层）。
    if (account) {
      showAuthenticated(account);
    } else {
      showAnonymous({ keepNotice: true });
    }

    appLog.info('用户中心首屏已就绪', {
      phase: state.phase,
      providers: state.providers.length,
      providersSource: state.providersSource,
    });
  })().catch((err) => {
    recordError(err, '用户中心启动');
    // 启动失败也要给用户一个可用的页面：停在未登录态
    try {
      showAnonymous();
    } catch (inner) {
      appLog.error('进入未登录态失败', inner);
    }
  });

  return bootPromise;
}

/** 页面卸载前收掉订阅与定时器（bfcache 恢复时不要拆，否则恢复后是死的） */
function teardown() {
  state.destroyed = true;
  clearTimeout(announceTimer);
  for (const off of cleanups.splice(0)) {
    try {
      off();
    } catch (err) {
      appLog.warn('清理监听失败', err);
    }
  }
}

if (typeof window !== 'undefined') {
  window.addEventListener('pagehide', (event) => {
    // persisted=true 表示进 bfcache，页面还会回来：拆了就再也接不上了
    if (!event || !event.persisted) teardown();
  });
}

/* ============================================================================
 * 对外 API（调试用）
 * ========================================================================== */

export const userApp = {
  version: APP_VERSION,
  get ready() { return bootPromise; },
  getState() {
    return {
      version: APP_VERSION,
      phase: state.phase,
      account: state.account ? { id: state.account.id || '', name: state.account.name || '' } : null,
      providers: state.providers.map((p) => ({
        id: p.id, enabled: p.enabled, configured: p.configured, usable: p.usable, source: p.source,
      })),
      providersSource: state.providersSource,
      gate: { state: gate.getState(), ready: gate.isReady(), error: state.gateError },
      callback: state.callback ? { ok: state.callback.ok, status: state.callback.status, code: state.callback.code } : null,
      roles: state.roles.status,
      works: state.works.status,
      errorCount,
    };
  },
  /** 重新读取账号（控制台排查登录状态时用） */
  reloadAccount: () => loadAccount({ silent: false }),
  reloadProviders: () => refreshProviders({ force: true }),
  /** 只解析回调、不改地址栏：userApp.parseCallback('?code=x&state=y') */
  parseCallback: (query, options) => handleCallback(query, { cleanupUrl: false, ...options }),
  resolveProvider: (id) => getProvider(id),
};

/** 挂到 window.XINGHE（架构 §4）：只补缺，不覆盖别的模块已经挂好的实例 */
function exposeNamespace() {
  if (typeof window === 'undefined') return;
  const ns = window.XINGHE || (window.XINGHE = {});
  if (!ns.config) ns.config = config;
  if (!ns.bus) ns.bus = bus;
  if (!ns.store) ns.store = store;
  if (!ns.log) ns.log = log;
  if (!ns.api) ns.api = api;
  ns.user = userApp;
}

exposeNamespace();
void bootstrap();

export default userApp;
