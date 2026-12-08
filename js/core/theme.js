// @module core/theme
// @depends core/bus,core/storage,core/log,core/store
// 主题与密度管理。
// 必须在 <head> 内最早同步调用 initTheme()：先把 data-theme 落到 <html>，页面才不会先渲染浅色再翻黑。
// 关键设计：用户「偏好」(light|dark|system) 与「解析结果」(light|dark) 分开保存 —— html[data-theme]
// 只写解析结果，因为 tokens.css 仅在 [data-theme="dark"] 下覆盖变量，把 "system" 写进属性会让系统深色失效。

import { bus, EVT } from './bus.js';
import * as storage from './storage.js';
import { log } from './log.js';
import store from './store.js';

const themeLog = log.child('theme');

const KEY_THEME = 'theme';
const KEY_DENSITY = 'density';
const DARK_QUERY = '(prefers-color-scheme: dark)';

/** 主题偏好枚举；顺序即 cycleTheme() 的循环顺序 */
export const THEMES = Object.freeze(['light', 'dark', 'system']);
/** 密度枚举；compact 才有 [data-density] 属性，normal 依赖 tokens.css 的默认值 */
export const DENSITIES = Object.freeze(['normal', 'compact']);

// tokens.css 中 --bg 的镜像值。样式表尚未生效（首屏 <head> 阶段）或读取失败时兜底，
// 避免 meta[theme-color] 为空导致浏览器地址栏颜色跳变。
// 这是 JS 常量而非 CSS，不在「CSS 禁用颜色字面量」约束内；升级令牌时需同步这两处。
const FALLBACK_BG = Object.freeze({ light: '#ffffff', dark: '#0b1220' });

/** @type {MediaQueryList|null} */
let mediaQuery = null;
let initialized = false;
let preference = 'system';
let resolved = 'light';
let density = 'normal';

/* ------------------------------------------------------------------ *
 * 内部工具
 * ------------------------------------------------------------------ */

function isDocumentReady() {
  return typeof document !== 'undefined' && !!document.documentElement;
}

/** 当前系统是否深色；matchMedia 缺失（旧环境/SSR）时按浅色处理 */
function systemPrefersDark() {
  if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return false;
  try {
    return window.matchMedia(DARK_QUERY).matches;
  } catch (e) {
    themeLog.warn('读取系统主题失败，回退浅色', e);
    return false;
  }
}

/**
 * 读持久化值。storage.js 在 localStorage 不可用（隐私模式/被禁用）时走内存回退，
 * 这条路径返回的是 {v,e} 包装体而不是内层值，这里统一解包，保证主题偏好在两种环境下行为一致。
 */
function readStored(key, fallback) {
  const raw = storage.get(key, fallback);
  if (raw && typeof raw === 'object' && 'v' in raw) return raw.v ?? fallback;
  return raw ?? fallback;
}

function normalizeTheme(value) {
  return THEMES.includes(value) ? value : null;
}

function normalizeDensity(value) {
  return DENSITIES.includes(value) ? value : null;
}

/** 偏好 → 实际生效的 light|dark */
function resolve(pref) {
  if (pref === 'light' || pref === 'dark') return pref;
  return systemPrefersDark() ? 'dark' : 'light';
}

/** 读 CSS 变量（自定义属性返回的是未展开的原始值，所以只用于 --bg 这类直接写色值的变量） */
function readToken(name, fallback) {
  if (!isDocumentReady() || typeof getComputedStyle !== 'function') return fallback;
  try {
    const raw = getComputedStyle(document.documentElement).getPropertyValue(name).trim();
    return raw || fallback;
  } catch {
    return fallback;
  }
}

/** 让浏览器 UI（地址栏、滚动条、系统控件）跟随页面背景色 */
function syncMetaThemeColor() {
  if (!isDocumentReady()) return;
  const color = readToken('--bg', FALLBACK_BG[resolved] || FALLBACK_BG.light);
  let meta = document.querySelector('meta[name="theme-color"]');
  if (!meta) {
    meta = document.createElement('meta');
    meta.setAttribute('name', 'theme-color');
    const head = document.head || document.documentElement;
    if (head) head.appendChild(meta);
    else return;
  }
  if (meta.getAttribute('content') !== color) meta.setAttribute('content', color);
}

/**
 * 把当前状态写到 DOM / store / 事件总线。
 * @param {{persist?:boolean, emit?:boolean, source?:string}} [opts]
 */
function apply({ persist = false, emit = true, source = 'theme' } = {}) {
  resolved = resolve(preference);

  if (isDocumentReady()) {
    const root = document.documentElement;
    if (root.dataset.theme !== resolved) root.dataset.theme = resolved;
    // 供样式/调试区分「用户选了 dark」与「跟随系统得到 dark」
    if (root.dataset.themePreference !== preference) root.dataset.themePreference = preference;
    if (density === 'compact') {
      if (root.dataset.density !== 'compact') root.dataset.density = 'compact';
    } else if ('density' in root.dataset) {
      delete root.dataset.density;
    }
    syncMetaThemeColor();
  }

  if (persist) {
    storage.set(KEY_THEME, preference);
    storage.set(KEY_DENSITY, density);
  }

  // store 里存的是「偏好」而不是解析结果，订阅方据此渲染三选一控件
  try {
    store.set('theme', preference);
  } catch (e) {
    themeLog.warn('写入 store.theme 失败', e);
  }

  if (emit) {
    bus.emit(EVT.THEME_CHANGED, { theme: preference, resolved, density, source });
  }
}

/** 系统主题变化时只在「跟随系统」下生效，否则用户显式选择会被系统设置覆盖 */
function onSystemChange() {
  if (!initialized || preference !== 'system') return;
  const next = systemPrefersDark() ? 'dark' : 'light';
  if (next === resolved) return;
  apply({ source: 'system' });
}

/** 其它标签页改了主题时同步过来；不写 storage，避免 ping-pong */
function onStorageChange() {
  if (!initialized) return;
  const nextPref = normalizeTheme(readStored(KEY_THEME, preference)) || preference;
  const nextDensity = normalizeDensity(readStored(KEY_DENSITY, density)) || density;
  if (nextPref === preference && nextDensity === density) return;
  preference = nextPref;
  density = nextDensity;
  apply({ persist: false, source: 'storage' });
}

/* ------------------------------------------------------------------ *
 * 公开 API
 * ------------------------------------------------------------------ */

/**
 * 初始化主题。幂等：重复调用只返回当前偏好。
 * 建议在 <head> 里以同步脚本调用，避免首屏闪烁。
 * @param {{emit?:boolean}} [opts] emit=true 时初始化完成后也广播一次（供后加载模块兜底）
 * @returns {'light'|'dark'|'system'} 当前偏好
 */
export function initTheme({ emit = false } = {}) {
  if (initialized) return preference;

  preference = normalizeTheme(readStored(KEY_THEME, 'system')) || 'system';
  density = normalizeDensity(readStored(KEY_DENSITY, 'normal')) || 'normal';

  apply({ persist: false, emit: false });
  initialized = true;

  if (typeof window !== 'undefined') {
    if (typeof window.matchMedia === 'function') {
      try {
        mediaQuery = window.matchMedia(DARK_QUERY);
        if (typeof mediaQuery.addEventListener === 'function') {
          mediaQuery.addEventListener('change', onSystemChange);
        } else if (typeof mediaQuery.addListener === 'function') {
          // Safari 13 及更早只有 addListener
          mediaQuery.addListener(onSystemChange);
        }
      } catch (e) {
        themeLog.warn('无法监听系统主题变化，跟随系统将不会自动刷新', e);
      }
    }
    window.addEventListener('storage', onStorageChange);
  }

  // 首屏执行时样式表可能还没生效（读不到 --bg），DOM 就绪后再校准一次 meta 颜色
  if (isDocumentReady() && document.readyState === 'loading') {
    document.addEventListener('DOMContentLoaded', syncMetaThemeColor, { once: true });
  } else {
    syncMetaThemeColor();
  }

  themeLog.debug('主题初始化', { preference, resolved, density });
  if (emit) bus.emit(EVT.THEME_CHANGED, { theme: preference, resolved, density, source: 'init' });
  return preference;
}

/**
 * 设置主题偏好并持久化。
 * 非法值只告警不抛错（UI 传参不该炸掉整个页面），返回当前实际生效的主题。
 * @param {'light'|'dark'|'system'} next
 * @returns {'light'|'dark'} 解析后的实际主题
 */
export function setTheme(next) {
  const value = normalizeTheme(next);
  if (!value) {
    themeLog.warn(`setTheme 收到未知主题 "${String(next)}"，已忽略`);
    return resolved;
  }
  if (!initialized) initTheme();
  if (value === preference) return resolved;
  preference = value;
  apply({ persist: true, source: 'user' });
  themeLog.debug('主题切换', { preference, resolved });
  return resolved;
}

/** 当前主题偏好（用户选择的那个值，可能是 system） */
export function getTheme() {
  return preference;
}

/** 当前实际生效的主题（一定是 light 或 dark） */
export function getResolvedTheme() {
  return resolved;
}

/** 在 light → dark → system → light 之间循环，返回切换后的偏好 */
export function cycleTheme() {
  const idx = THEMES.indexOf(preference);
  const next = THEMES[(idx + 1) % THEMES.length] || 'light';
  setTheme(next);
  return preference;
}

/**
 * 设置界面密度并持久化。compact 会压缩 tokens.css 里的间距/字号。
 * @param {'normal'|'compact'} next
 * @returns {'normal'|'compact'} 当前密度
 */
export function setDensity(next) {
  const value = normalizeDensity(next);
  if (!value) {
    themeLog.warn(`setDensity 收到未知密度 "${String(next)}"，已忽略`);
    return density;
  }
  if (!initialized) initTheme();
  if (value === density) return density;
  density = value;
  apply({ persist: true, source: 'density' });
  return density;
}

/** 当前密度 */
export function getDensity() {
  return density;
}

/** 取消监听（SPA 卸载/测试用）；之后可再次 initTheme() */
export function disposeTheme() {
  if (mediaQuery) {
    try {
      if (typeof mediaQuery.removeEventListener === 'function') mediaQuery.removeEventListener('change', onSystemChange);
      else if (typeof mediaQuery.removeListener === 'function') mediaQuery.removeListener(onSystemChange);
    } catch { /* 老浏览器可能没有对应方法，忽略 */ }
    mediaQuery = null;
  }
  if (typeof window !== 'undefined') window.removeEventListener('storage', onStorageChange);
  initialized = false;
}

export default {
  initTheme, setTheme, getTheme, getResolvedTheme, cycleTheme,
  setDensity, getDensity, disposeTheme, THEMES, DENSITIES,
};
