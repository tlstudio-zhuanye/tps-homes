// @module admin/view-support
// @depends core/config,core/dom,core/log,core/storage,core/utils
//
// 后台三个视图（事件 / 公告 / 闸机）共用的支撑层，只做两件事：
//   1. 「本地镜像」读写：docs/STATUS-MODEL.md §8 规定 demo 模式下发布/删除类操作不发请求，
//      那写入就必须落到一个能读回来的地方；接口不可达时界面也要有降级数据。
//   2. 表单字段构造器：三处表单的标签 / 必填星号 / 提示 / 错误文案必须长得一样，
//      aria-describedby 与 .field.is-invalid 的接线也只该写一遍。
//
// 为什么不放进 core/：这些约定只属于后台，前台页面不该被牵连；
// 也不做成组件库，因为它只服务于本目录下三个视图。

import { config } from '../core/config.js';
import { h } from '../core/dom.js';
import { log } from '../core/log.js';
import * as storage from '../core/storage.js';
import { uid } from '../core/utils.js';

const supportLog = log.child('admin-view');

/** 单个集合的默认上限：后台列表最长也就 200 条，再多的部分用分页，不塞进 localStorage */
export const DEFAULT_MAX = 200;

/** demo 模式开关（唯一判定入口，避免各处自己读 config.demo 造成口径漂移） */
export function demoMode() {
  return config.demo === true;
}

function storageKey(name) {
  return `admin.${String(name)}`;
}

function isRecord(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

/**
 * 读取本地镜像集合。
 * 存储里可能残留旧版本结构或被用户手改过的脏值，这里统一过滤成「对象数组」，
 * 读不出来就返回空数组 —— 让调用方走「空态」，而不是让整个视图因为一次 JSON 异常崩掉。
 */
export function loadCollection(name, { max = DEFAULT_MAX } = {}) {
  const key = storageKey(name);
  let raw = null;
  try {
    raw = storage.get(key, null);
  } catch (err) {
    supportLog.warn(`读取 ${key} 失败`, err);
    return [];
  }
  if (raw == null) return [];
  if (!Array.isArray(raw)) {
    supportLog.warn(`${key} 不是数组，已丢弃`);
    try { storage.remove(key); } catch { /* 清理失败不影响读取 */ }
    return [];
  }
  return raw.filter(isRecord).slice(0, max);
}

/** 写入本地镜像集合；返回是否落盘成功（隐私模式下 storage 会退化成内存） */
export function saveCollection(name, list, { max = DEFAULT_MAX } = {}) {
  const key = storageKey(name);
  const safe = (Array.isArray(list) ? list : []).filter(isRecord).slice(0, max);
  try {
    storage.set(key, safe);
    return true;
  } catch (err) {
    supportLog.error(`写入 ${key} 失败`, err);
    return false;
  }
}

/**
 * 按 id 覆盖或插入，返回写入后的集合。
 * prepend=true 时新条目排在前面：后台列表按「最新在前」展示，用户刚发布的那条应该立刻可见。
 */
export function upsertItem(name, item, { max = DEFAULT_MAX, prepend = true } = {}) {
  if (!isRecord(item)) return loadCollection(name, { max });
  const list = loadCollection(name, { max: max * 2 });
  const id = String(item.id ?? '');
  const index = id ? list.findIndex((row) => String(row.id ?? '') === id) : -1;
  if (index >= 0) list[index] = { ...list[index], ...item };
  else if (prepend) list.unshift(item);
  else list.push(item);
  const next = list.slice(0, max);
  saveCollection(name, next, { max });
  return next;
}

/** 按 id 删除，返回删除后的集合 */
export function removeItem(name, id, { max = DEFAULT_MAX } = {}) {
  const target = String(id ?? '');
  const next = loadCollection(name, { max }).filter((row) => String(row.id ?? '') !== target);
  saveCollection(name, next, { max });
  return next;
}

/** 清空某个集合（「重置本地镜像」这类运维操作使用） */
export function clearCollection(name) {
  try { storage.remove(storageKey(name)); } catch (err) { supportLog.warn('清理本地镜像失败', err); }
}

/** 本地条目的 id 前缀统一带 local，服务端 id（inc_20261101_01 之类）不会被误判为本地数据 */
export function newId(prefix = 'local') {
  return uid(prefix);
}

/* ============================================================================
 * 表单字段
 * ========================================================================== */

/**
 * 构造一个 .field 表单字段（结构见 components.css §6）。
 *
 * @param {Object} options
 * @param {string} options.id                 控件 id，同时用作错误/提示文案的 id 前缀
 * @param {string} options.label              标签文案
 * @param {HTMLElement} options.control       真正接收输入的控件
 * @param {string} [options.hint]             常驻提示（会进 aria-describedby）
 * @param {boolean} [options.required]        必填：视觉星号 + 语义 aria-required
 * @param {boolean} [options.full]            跨满 .form-grid 整行
 * @param {boolean} [options.group]           control 是容器（多选组），用 role="group" 而非 <label for>
 * @returns {{id:string, el:HTMLElement, control:HTMLElement, setError:(m?:string)=>string, clearError:()=>void, focus:()=>void}}
 */
export function field(options = {}) {
  const {
    id,
    label,
    control,
    hint = '',
    required = false,
    full = false,
    group = false,
  } = options;

  if (!id || typeof id !== 'string') throw new TypeError('field({ id }): 缺少 id');
  if (!control || typeof control.setAttribute !== 'function') {
    throw new TypeError(`field(${id}): control 必须是元素`);
  }

  const errorId = `${id}-error`;
  const hintId = `${id}-hint`;
  const describedBy = hint ? `${hintId} ${errorId}` : errorId;

  const errorEl = h('p', { class: 'field-error', id: errorId });
  const hintEl = hint ? h('p', { class: 'field-hint', id: hintId, text: hint }) : null;

  const star = required
    ? h('span', { class: 'field-required', 'aria-hidden': 'true', text: '*' })
    : null;

  // 组容器不能被 <label for> 关联（label 只能指向 labelable element），
  // 所以走 aria-labelledby；这也是唯一能同时满足视觉与读屏的写法。
  const labelEl = group
    ? h('span', { class: 'field-label', id: `${id}-label` }, [label, star])
    : h('label', { class: 'field-label', for: id }, [label, star]);

  if (!control.id) control.id = id;
  control.setAttribute('aria-describedby', describedBy);
  if (group) {
    if (!control.getAttribute('role')) control.setAttribute('role', 'group');
    control.setAttribute('aria-labelledby', `${id}-label`);
  } else if (required) {
    control.setAttribute('aria-required', 'true');
  }

  const el = h('div', { class: full ? 'field form-grid__full' : 'field' }, [labelEl, control, hintEl, errorEl]);

  function setError(message) {
    const text = message == null ? '' : String(message);
    errorEl.textContent = text;
    el.classList.toggle('is-invalid', text !== '');
    // aria-invalid 只对表单控件合法；组容器改用 data-* 标记，样式靠 .is-invalid 已足够
    if (group) {
      if (text) control.setAttribute('data-invalid', 'true');
      else control.removeAttribute('data-invalid');
    } else if (text) {
      control.setAttribute('aria-invalid', 'true');
    } else {
      control.removeAttribute('aria-invalid');
    }
    return text;
  }

  return {
    id,
    el,
    control,
    labelEl,
    setError,
    clearError: () => { setError(''); },
    focus() {
      try { control.focus({ preventScroll: false }); } catch { /* 元素可能已被移除 */ }
    },
  };
}

export default {
  DEFAULT_MAX,
  demoMode,
  loadCollection,
  saveCollection,
  upsertItem,
  removeItem,
  clearCollection,
  newId,
  field,
};
