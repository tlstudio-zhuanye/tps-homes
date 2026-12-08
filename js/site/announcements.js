// @module site/announcements
// @depends core/api,core/config,core/dom,core/icons,core/log,core/storage,core/utils
//
// 顶部公告条：拉取 → 归一 → 轮播 → 可关闭（7 天内不再显示同一条）。
//
// 四条取舍：
//  1. 先渲染内置静态公告，再异步用 api.meta() 的结果覆盖：
//     闸机没就绪时 api 会直接 reject(GATE_NOT_READY)，若等它回来再渲染，
//     首屏会先空出一块再弹出来（CLS）。公告条是页面最顶上的元素，抖动最刺眼。
//     静态公告永远只是"兜底内容"，接口一旦给了非空列表就让位。
//  2. 关闭记的是"这一条"，不是"整条 bar"：多条公告时关掉当前那条应自动轮播到下一条，
//     全部关完才收起整条 bar。否则用户为了跳过第 1 条会把 2、3 条一起关掉。
//  3. 关闭状态按 id 存 7 天 TTL（core/storage.js 自带过期清理），
//     用 id 而不是下标 —— 服务端调整顺序后下标会错位，把"没关过的"也一起藏了。
//  4. 轮播只在有多条时开启，且 hover / 焦点进入 / 标签页隐藏时暂停。
//     读屏用户的 aria-live 只在单条时打开：每 4 秒播报一次是干扰，不是无障碍。

import { h, clear } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { log } from '../core/log.js';
import { config, applyRemoteSiteLinks } from '../core/config.js';
import { api } from '../core/api.js';
import storage from '../core/storage.js';
import { prefersReducedMotion } from '../core/utils.js';

const aLog = log.child('announcements');

/** 单条公告的关闭记忆时长：7 天 */
const DISMISS_TTL_MS = 7 * 24 * 60 * 60 * 1000;
/** 轮播间隔 */
const ROTATE_MS = 4000;
/** 淡入淡出时长，与 CSS 无关（这里只动 opacity，不涉及颜色） */
const FADE_MS = 160;
/** 一次最多展示几条，防止后端误发几十条把顶部刷屏 */
const MAX_ITEMS = 6;

const LEVEL_ICON = Object.freeze({
  info: 'info',
  warn: 'alert-triangle',
  success: 'check-circle',
});

const LEVEL_ALIAS = Object.freeze({
  info: 'info',
  notice: 'info',
  default: 'info',
  warn: 'warn',
  warning: 'warn',
  danger: 'warn',
  error: 'warn',
  success: 'success',
  ok: 'success',
});

/* ────────────────────────────── 数据归一 ────────────────────────────── */

/** 稳定的短 id：服务端没给 id 时用文案哈希，保证"同一条"每次算出来一样 */
function hashId(text) {
  let hash = 5381;
  const src = String(text);
  for (let i = 0; i < src.length; i += 1) hash = ((hash << 5) + hash + src.charCodeAt(i)) | 0;
  return `h${(hash >>> 0).toString(36)}`;
}

function toTimestamp(value) {
  if (value === undefined || value === null || value === '') return 0;
  if (typeof value === 'number') return Number.isFinite(value) ? value : 0;
  const parsed = Date.parse(String(value));
  return Number.isFinite(parsed) ? parsed : 0;
}

function normalizeLevel(value) {
  return LEVEL_ALIAS[String(value || 'info').toLowerCase()] || 'info';
}

/** 把后端一条公告收敛成 { id, level, text, href, linkText }；无正文的条目直接丢掉 */
function normalizeItem(raw, index) {
  if (raw === null || raw === undefined) return null;
  if (typeof raw === 'string') {
    const text = raw.trim();
    return text ? { id: hashId(text), level: 'info', text, href: '', linkText: '' } : null;
  }
  if (typeof raw !== 'object') return null;

  const text = String(
    raw.text || raw.content || raw.body || raw.message || raw.title || '',
  ).trim();
  if (!text) return null;

  const href = String(raw.href || raw.link || raw.url || '').trim();
  const id = String(raw.id || raw._id || raw.key || '').trim() || hashId(text);

  return {
    id,
    level: normalizeLevel(raw.level || raw.type || raw.severity),
    text,
    href,
    linkText: String(raw.linkText || raw.cta || raw.link_text || '').trim() || (href ? '查看详情' : ''),
    startsAt: toTimestamp(raw.startsAt ?? raw.startAt ?? raw.from),
    endsAt: toTimestamp(raw.endsAt ?? raw.endAt ?? raw.expiresAt ?? raw.to),
    order: Number.isFinite(Number(raw.priority)) ? Number(raw.priority) : index,
  };
}

/** 只保留当前时间窗内的条目，按优先级排序后截断 */
function selectActive(items, now = Date.now()) {
  return items
    .filter((item) => (!item.startsAt || now >= item.startsAt) && (!item.endsAt || now <= item.endsAt))
    .sort((a, b) => (a.order - b.order))
    .slice(0, MAX_ITEMS);
}

/** 从 /meta 的任意合理形状里捞出公告数组 */
function extractFromMeta(meta) {
  if (!meta || typeof meta !== 'object') return [];
  const bucket = meta.announcements ?? meta.notices ?? meta.notice ?? meta.bulletins ?? null;
  if (!bucket) return [];
  const list = Array.isArray(bucket) ? bucket : [bucket];
  return list.map(normalizeItem).filter(Boolean);
}

/**
 * 内置兜底公告。
 * id 固定不变：这样"用户关过欢迎语"这件事在接口恢复后依然成立。
 */
function staticItems() {
  const items = [
    {
      id: 'static-welcome',
      level: 'info',
      text: '欢迎来到 星河 NEWWORK：服务状态、投影预览与玩家作品页均已上线。',
      href: '/status/',
      linkText: '查看服务状态',
      startsAt: 0,
      endsAt: 0,
      order: 0,
    },
    {
      id: 'static-qq',
      level: 'info',
      text: '想一起开荒？加入 QQ 群获取服务器地址与外置登录指引。',
      href: (config.links && config.links.qqGroup) || '',
      linkText: '加入 QQ 群',
      startsAt: 0,
      endsAt: 0,
      order: 1,
    },
  ];

  if (config.demo) {
    items.push({
      id: 'static-demo',
      level: 'warn',
      text: '当前为离线快照：数据来自本地缓存，不代表实时状态。',
      href: '',
      linkText: '',
      startsAt: 0,
      endsAt: 0,
      order: 2,
    });
  }

  return items;
}

/* ────────────────────────────── 关闭记忆 ────────────────────────────── */

function dismissKey(id) { return `announce:${id}`; }

function isDismissed(id) {
  if (!id) return false;
  try {
    return storage.get(dismissKey(id), false) === true;
  } catch (e) {
    aLog.warn('读取公告关闭状态失败', e);
    return false;
  }
}

function rememberDismiss(id) {
  if (!id) return;
  try {
    storage.set(dismissKey(id), true, DISMISS_TTL_MS);
  } catch (e) {
    aLog.warn('写入公告关闭状态失败', e);
  }
}

/* ────────────────────────────── 挂载点 ────────────────────────────── */

function resolveHost(input) {
  if (input instanceof Element) return input;
  if (typeof input === 'string' && input.trim()) return document.querySelector(input.trim());
  return document.querySelector('[data-role="announcement"]')
    || document.getElementById('announcement-bar')
    || document.querySelector('.announcement-bar')
    || null;
}

/* ────────────────────────────── 主体 ────────────────────────────── */

let active = null;

function destroyActive() {
  if (!active) return;
  try { active.destroy(); } catch (e) { aLog.error('销毁公告条失败', e); }
  active = null;
}

/**
 * 初始化顶部公告条。
 * @param {{root?: Element|string, items?: Array<any>, source?: 'static'|'auto'}} [options]
 *        items 传入时跳过接口拉取（测试/预览用）；source:'static' 强制只用内置公告
 * @returns {{el: HTMLElement, refresh: () => Promise<void>, destroy: () => void} | null}
 */
export function initAnnouncements(options = {}) {
  if (typeof document === 'undefined' || !document.body) {
    aLog.error('initAnnouncements 需要在浏览器环境、document.body 存在后调用');
    return null;
  }

  destroyActive();

  const useStaticOnly = options.source === 'static' || Array.isArray(options.items);

  // app.js 的 hooks 里有 [data-block="announcement"] 这类容器，它未必就是公告条本身。
  // 认错会导致把按钮塞进一个普通 div、还挂着 announcement-bar 的 flex 布局 ——
  // 所以先判断"命中元素本身或它的祖先是不是公告条"，再决定复用还是新建。
  const existing = resolveHost(options.root);
  const barAncestor = existing
    ? (existing.classList.contains('announcement-bar') ? existing : existing.closest('.announcement-bar'))
    : null;
  const anchor = barAncestor || null;
  const createdByUs = !anchor;

  const iconEl = h('span', { class: 'announcement-bar__icon', 'aria-hidden': 'true' });
  const textEl = h('p', { class: 'announcement-bar__text' });
  const linkEl = h('a', {
    class: 'announcement-bar__link',
    target: '_blank',
    rel: 'noopener noreferrer',
  });
  const closeBtn = h('button', {
    class: 'announcement-bar__close',
    type: 'button',
    'aria-label': '关闭这条公告',
    title: '关闭这条公告',
  }, [icon('x', { size: 16 })]);

  const bar = anchor || h('div', {
    class: 'announcement-bar',
    'data-role': 'announcement',
    role: 'region',
    'aria-label': '站点公告',
  });
  bar.classList.add('announcement-bar');
  bar.setAttribute('data-role', 'announcement');
  if (!bar.hasAttribute('role')) bar.setAttribute('role', 'region');
  if (!bar.hasAttribute('aria-label')) bar.setAttribute('aria-label', '站点公告');
  clear(bar);
  bar.appendChild(iconEl);
  bar.appendChild(textEl);
  bar.appendChild(linkEl);
  bar.appendChild(closeBtn);

  if (createdByUs) {
    if (existing && existing.isConnected) {
      // 页面给了占位容器（[data-block="announcement"] 之类）：原地换成公告条，保住文档顺序
      existing.replaceWith(bar);
    } else {
      // 什么都没有：公告条必须在文档流最顶上，插到 body 第一个子元素之前
      document.body.insertBefore(bar, document.body.firstChild);
    }
  }

  /** @type {Array<object>} 当前待展示队列（已过滤关闭过的） */
  let queue = [];
  let index = 0;
  let timer = 0;
  let swapTimer = 0;
  let paused = false;
  let disposed = false;

  const reduceMotion = prefersReducedMotion();

  function applyItem(item) {
    if (disposed || !item) return;
    // 不用 `level in LEVEL_ICON`：in 会命中原型链（'toString' 之类）导致图标取错
    const level = LEVEL_ICON[item.level] ? item.level : 'info';
    clear(iconEl);
    iconEl.appendChild(icon(LEVEL_ICON[level], { size: 16 }));

    textEl.textContent = item.text;

    if (item.href) {
      linkEl.href = item.href;
      linkEl.textContent = item.linkText || '查看详情';
      // 站内链接不加 target，避免站内跳转也开新标签
      const internal = item.href.startsWith('/') || item.href.startsWith('#') || item.href.startsWith(location.origin);
      if (internal) {
        linkEl.removeAttribute('target');
        linkEl.removeAttribute('rel');
      } else {
        linkEl.setAttribute('target', '_blank');
        linkEl.setAttribute('rel', 'noopener noreferrer');
      }
      linkEl.style.display = '';
    } else {
      linkEl.removeAttribute('href');
      linkEl.style.display = 'none';
    }
  }

  function show(nextIndex, { animate = false } = {}) {
    if (disposed || queue.length === 0) return;
    index = ((nextIndex % queue.length) + queue.length) % queue.length;
    const item = queue[index];
    clearTimeout(swapTimer);
    if (!animate || reduceMotion) {
      textEl.style.opacity = '1';
      applyItem(item);
      return;
    }
    // 只动 opacity：不改布局，也就不会让吸顶导航跟着抖
    textEl.style.transition = `opacity ${FADE_MS}ms linear`;
    textEl.style.opacity = '0';
    swapTimer = setTimeout(() => {
      if (disposed) return;
      applyItem(item);
      textEl.style.opacity = '1';
    }, FADE_MS);
  }

  function stopTimer() {
    if (!timer) return;
    clearInterval(timer);
    timer = 0;
  }

  function syncTimer() {
    stopTimer();
    if (disposed || queue.length < 2) return;
    timer = setInterval(() => {
      // hover / 焦点 / 后台标签页都不该继续切
      if (paused || document.hidden) return;
      show(index + 1, { animate: true });
    }, ROTATE_MS);
  }

  function hideBar() {
    stopTimer();
    bar.hidden = true;
  }

  function showBar() {
    bar.hidden = false;
  }

  /** 用新列表替换队列（保留当前关闭状态），返回是否还有可展示内容 */
  function setQueue(items) {
    const list = Array.isArray(items) ? items : [];
    queue = selectActive(list).filter((item) => !isDismissed(item.id));
    // 多条轮播时关掉 aria-live：每 4 秒播报一次对读屏用户是干扰而非帮助
    textEl.setAttribute('aria-live', queue.length > 1 ? 'off' : 'polite');
    textEl.setAttribute('aria-atomic', 'true');

    if (queue.length === 0) {
      hideBar();
      return false;
    }
    showBar();
    show(0);
    syncTimer();
    return true;
  }

  function onClose() {
    const item = queue[index];
    if (item) rememberDismiss(item.id);
    queue = queue.filter((entry, i) => i !== index);
    if (queue.length === 0) {
      hideBar();
      aLog.debug('公告已全部关闭');
      return;
    }
    if (index >= queue.length) index = 0;
    show(index, { animate: true });
    syncTimer();
  }

  function onEnter() { paused = true; }
  function onLeave() { paused = false; }
  function onFocusIn() { paused = true; }
  function onFocusOut() { paused = false; }

  closeBtn.addEventListener('click', onClose);
  bar.addEventListener('pointerenter', onEnter);
  bar.addEventListener('pointerleave', onLeave);
  bar.addEventListener('focusin', onFocusIn);
  bar.addEventListener('focusout', onFocusOut);

  // 首屏立刻出内容（接口只是后续增强）
  setQueue(Array.isArray(options.items) ? options.items.map(normalizeItem).filter(Boolean) : staticItems());

  async function refresh() {
    if (disposed || useStaticOnly) return;
    let meta = null;
    try {
      meta = await api.meta();
    } catch (err) {
      // 闸机未就绪 / 网络不可达都走内置公告，这里只记 debug，不进错误面板
      aLog.debug('拉取站点公告失败，沿用内置公告', { code: err && err.code });
      return;
    }
    if (disposed) return;
    // 顺带把后台「站点信息」里配置的链接（状态页 / 皮肤站等）应用到页面：
    // 状态页地址由后台决定，前端不再写死域名。
    try {
      applyRemoteSiteLinks(meta);
    } catch (linkErr) {
      aLog.debug('应用站点链接失败（沿用默认地址）', linkErr);
    }
    const remote = extractFromMeta(meta);
    if (remote.length === 0) {
      aLog.debug('接口未返回公告，沿用内置公告');
      return;
    }
    aLog.debug(`已用接口公告替换内置公告（${remote.length} 条）`);
    setQueue(remote);
  }

  // 不 await：首屏不等接口
  refresh();

  active = {
    el: bar,
    refresh,
    destroy() {
      disposed = true;
      stopTimer();
      clearTimeout(swapTimer);
      closeBtn.removeEventListener('click', onClose);
      bar.removeEventListener('pointerenter', onEnter);
      bar.removeEventListener('pointerleave', onLeave);
      bar.removeEventListener('focusin', onFocusIn);
      bar.removeEventListener('focusout', onFocusOut);
      queue = [];
      if (createdByUs) bar.remove();
      else { bar.hidden = true; clear(bar); }
    },
  };
  return active;
}

export default initAnnouncements;
