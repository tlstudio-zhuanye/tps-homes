// @module status/poller
// @depends core/log,core/utils
//
// 状态页各模块（总览 / 分组 / 事件 / 在线人数）共用的通用轮询器。
//
// 设计取舍（为什么不是简单 setInterval）：
//   1) setTimeout 链：退避、手动 trigger、隐藏/恢复都要「改变下一次的时间点」。
//      setInterval 只能停掉重建，而且慢请求会叠着排队，最终把后端打成一堆并发。
//   2) 单实例重入保护：上一轮没回来就跳过本轮（不排队、不并发）。状态页一个后端抖动，
//      三十秒一次 × 五个模块 = 请求雪崩，跳过比排队安全。
//   3) 结果按 requestId 认领：超时/销毁后迟到的 Promise 一律丢弃，
//      否则「慢回来的旧数据」会盖掉「已经更新的新数据」，界面上表现为数字来回跳。
//   4) 全局钩子只装一次：visibilitychange / online / pagehide / pageshow 统一驱动注册表。
//      每个轮询器各挂一份监听，状态页上会叠出十几份重复监听。
//
// 与业务层的边界：本模块不认识 HTTP、不认识 DOM，只负责「什么时候调用 fetcher」。
// 数据怎么写进 store、怎么渲染，由 onData / onError 的调用方决定。

import { log } from '../core/log.js';
import { clamp } from '../core/utils.js';

const pollerLog = log.child('poller');

/** 基础间隔下限：防止有人写 intervalMs: 10 把后端打穿 */
const MIN_INTERVAL_MS = 1000;
/** 基础间隔上限：一天一次，再大就没有「轮询」的意义了 */
const MAX_INTERVAL_MS = 24 * 60 * 60 * 1000;
const DEFAULT_INTERVAL_MS = 30000;
/** 失败退避上限：契约要求「1x,2x,4x 最大 5 分钟」 */
const MAX_BACKOFF_MS = 5 * 60 * 1000;
/** 指数位上限：防止 2 ** n 溢出成 Infinity 之后再被 Math.min 悄悄变成 5 分钟 */
const MAX_BACKOFF_EXP = 16;
/** 停滞判定下限：阈值太短会把正常的慢请求误判成超时，反复丢弃已经快回来的响应 */
const MIN_STALL_MS = 30000;

/** @type {Map<string, Poller>} */
const registry = new Map();

let pollerSeq = 0;
let hooksInstalled = false;

/**
 * 轮询器自身产生的错误（fetcher 抛出的业务错误原样透传，不做包装）。
 * 调用方可以靠 code 区分「请求失败」和「本轮被放弃」。
 */
export class PollerError extends Error {
  /**
   * @param {string} message
   * @param {string} [code]
   * @param {unknown} [cause]
   */
  constructor(message, code = 'POLLER_ERROR', cause) {
    super(message);
    this.name = 'PollerError';
    this.code = code;
    if (cause !== undefined) this.cause = cause;
  }
}

/* ────────────────────────────── 环境探测 ────────────────────────────── */

function isHidden() {
  if (typeof document === 'undefined') return false;
  return document.visibilityState === 'hidden' || document.hidden === true;
}

function newAbortController() {
  if (typeof AbortController === 'undefined') return null;
  try {
    return new AbortController();
  } catch {
    return null;
  }
}

function messageOf(err) {
  if (err && typeof err.message === 'string' && err.message !== '') return err.message;
  return String(err);
}

function normalizeInterval(ms) {
  const n = Number(ms);
  if (!Number.isFinite(n) || n <= 0) return DEFAULT_INTERVAL_MS;
  return clamp(Math.round(n), MIN_INTERVAL_MS, MAX_INTERVAL_MS);
}

/* ────────────────────────────── 轮询器 ────────────────────────────── */

class Poller {
  /**
   * @param {Object} spec
   * @param {string} [spec.name]            注册表里的唯一名，也用于日志
   * @param {number} [spec.intervalMs]      正常轮询间隔
   * @param {(ctx:{name:string, attempt:number, reason:string, signal?:AbortSignal}) => Promise<any>} spec.fetcher
   * @param {(data:any, meta:Object) => void} [spec.onData]
   * @param {(error:Error, meta:Object) => void} [spec.onError]
   * @param {boolean} [spec.immediate]      首轮是否立刻拉取（默认 true）
   * @param {boolean} [spec.backoff]        失败是否指数退避（默认 true）
   * @param {boolean} [spec.autostart]      创建后是否立即 start()（默认 true）
   * @param {number} [spec.stallMs]         单轮停滞阈值；0 = 关闭保护
   */
  constructor(spec) {
    const {
      name,
      intervalMs,
      fetcher,
      onData,
      onError,
      immediate = true,
      backoff = true,
      autostart = true,
      stallMs,
    } = spec || {};

    if (typeof fetcher !== 'function') throw new TypeError('createPoller: fetcher 必须是函数');

    pollerSeq += 1;
    this.name = typeof name === 'string' && name.trim() !== '' ? name.trim() : `poller_${pollerSeq}`;
    this.intervalMs = normalizeInterval(intervalMs);
    this.fetcher = fetcher;
    this.onData = typeof onData === 'function' ? onData : null;
    this.onError = typeof onError === 'function' ? onError : null;
    this.immediate = immediate !== false;
    this.backoff = backoff !== false;
    this.autostart = autostart !== false;
    // 依赖 this.intervalMs，必须在它之后算
    this.stallMs = this._resolveStall(stallMs);

    this._log = pollerLog.child(this.name);

    this._timer = 0;
    this._stallTimer = 0;
    this._running = false;
    this._paused = false;
    this._inFlight = false;
    this._destroyed = false;

    this._seq = 0;
    this._activeId = 0;
    this._controller = null;

    this._failures = 0;
    this._lastAt = 0;
    this._lastError = null;
    this._startedAt = 0;
    this._nextAt = 0;
  }

  /* ---------- 生命周期 ---------- */

  start() {
    if (this._destroyed || this._running) return this;
    this._running = true;
    this._paused = isHidden();

    if (this._paused) {
      // 后台标签页里打开的状态页不该抢带宽：首次拉取推迟到页面可见时
      this._log.debug('页面不可见，首次拉取推迟到可见时');
      return this;
    }
    if (this.immediate) this._safeRun('start');
    else this._schedule(this.intervalMs);
    return this;
  }

  stop() {
    if (this._destroyed) return this;
    this._running = false;
    this._paused = false;
    this._clearTimer();
    // 在途请求不打断：数据本身仍然有效，结果照常交给 onData（排期已停，不会再继续轮询）
    return this;
  }

  /** 立刻执行一轮（不打断在途请求）；正在运行时顺带重置排期 */
  trigger() {
    if (this._destroyed) return this;
    this._clearTimer();
    if (this._inFlight) {
      this._log.debug('上一轮尚未返回，trigger 已跳过');
      return this;
    }
    this._safeRun('trigger', { force: true });
    return this;
  }

  destroy() {
    if (this._destroyed) return;
    this._destroyed = true;
    this._running = false;
    this._paused = false;
    this._clearTimer();
    this._clearStall();
    // 先让在途结果失效，再 abort：即使 fetcher 忽略 signal，迟到的 resolve 也会被丢弃
    this._activeId = 0;
    this._inFlight = false;
    this._abort('destroy');
    if (registry.get(this.name) === this) registry.delete(this.name);
    this._log.debug('已销毁');
  }

  /** 供后台调试面板/日志用的快照（不含 fetcher 与 DOM 引用） */
  getState() {
    return Object.freeze({
      name: this.name,
      running: this._running,
      paused: this._paused,
      inFlight: this._inFlight,
      destroyed: this._destroyed,
      failures: this._failures,
      intervalMs: this.intervalMs,
      nextDelayMs: this._nextDelay(),
      nextAt: this._nextAt,
      lastAt: this._lastAt,
      lastError: this._lastError ? messageOf(this._lastError) : null,
    });
  }

  /* ---------- 单轮执行 ---------- */

  /**
   * @param {string} reason start|tick|trigger|resume|online|stall
   * @param {{force?: boolean}} [opts] force 允许「未 start / 页面隐藏」时也执行一轮
   */
  async _run(reason, { force = false } = {}) {
    if (this._destroyed) return;
    if (!this._running && !force) return;
    if (this._paused && !force) return;

    if (this._inFlight) {
      // 重入保护：上一轮还没回来就跳过本轮，不排队
      this._log.debug('上一轮尚未返回，跳过本轮');
      this._schedule(this._nextDelay());
      return;
    }

    const id = ++this._seq;
    this._activeId = id;
    this._inFlight = true;
    this._startedAt = Date.now();
    const controller = newAbortController();
    this._controller = controller;
    this._armStall(id);

    const ctx = Object.freeze({
      name: this.name,
      attempt: this._failures + 1,
      reason,
      signal: controller ? controller.signal : undefined,
    });

    let value;
    let error = null;
    try {
      value = await this.fetcher(ctx);
    } catch (err) {
      error = err;
    }

    // destroy 之后不再回调、不再排期：此时 DOM 可能已经拆掉了
    if (this._destroyed) return;
    // 停滞判定已经把 activeId 置零：迟到的结果不能覆盖新一轮的数据
    if (id !== this._activeId) return;

    this._complete(error, value, Date.now() - this._startedAt, reason);
  }

  /**
   * 统一收口：复位在途状态 → 记失败/成功 → 回调 → 排下一轮。
   * 只在「这一轮的结果仍然有效」时调用，所以排期只有这一个出口。
   */
  _complete(error, value, durationMs, reason) {
    this._inFlight = false;
    this._activeId = 0;
    this._controller = null;
    this._clearStall();

    if (error) {
      this._failures += 1;
      this._lastError = error;
      const nextDelayMs = this._nextDelay();
      const meta = Object.freeze({
        name: this.name,
        failures: this._failures,
        durationMs,
        reason,
        nextDelayMs,
        willRetry: this._running && !this._paused,
      });

      // 连续失败只在第一次记 warn：日志缓冲只有 400 条，长时间断网会被刷满
      if (this._failures === 1) {
        this._log.warn(`拉取失败，${Math.round(nextDelayMs / 1000)}s 后重试：${messageOf(error)}`);
      } else {
        this._log.debug(`第 ${this._failures} 次连续失败：${messageOf(error)}`);
      }

      this._safeCall(this.onError, error, meta);
      if (this._running && !this._paused) this._schedule(nextDelayMs);
      return;
    }

    if (this._failures > 0) this._log.info(`已恢复（此前连续失败 ${this._failures} 次）`);
    this._failures = 0;
    this._lastError = null;
    this._lastAt = Date.now();

    this._safeCall(this.onData, value, Object.freeze({
      name: this.name,
      fetchedAt: this._lastAt,
      durationMs,
      reason,
    }));

    // 成功后回到基础间隔（退避重置）
    if (this._running && !this._paused) this._schedule(this.intervalMs);
  }

  /** _run 自身的异常（不是 fetcher 的）：兜住它，别让一个框架 bug 让轮询永久停摆 */
  _safeRun(reason, opts) {
    this._run(reason, opts).catch((err) => {
      this._log.error(`轮询框架异常（${reason}）`, err);
      this._inFlight = false;
      this._activeId = 0;
      this._controller = null;
      this._clearStall();
      if (this._running && !this._paused) this._schedule(this._nextDelay());
    });
  }

  _safeCall(fn, ...args) {
    if (typeof fn !== 'function') return;
    try {
      fn(...args);
    } catch (err) {
      // 回调抛错不能带崩轮询：否则一次渲染 bug 会让数据永远停止更新
      this._log.error('轮询回调抛错', err);
    }
  }

  /* ---------- 排期 / 退避 ---------- */

  _nextDelay() {
    if (!this.backoff || this._failures <= 0) return this.intervalMs;
    const exp = Math.min(this._failures - 1, MAX_BACKOFF_EXP);
    const grown = this.intervalMs * 2 ** exp;
    // 退避只允许「变慢」：intervalMs 本身大于 5 分钟时，不能被上限反过来缩短
    return Math.max(this.intervalMs, Math.min(grown, MAX_BACKOFF_MS));
  }

  _schedule(delayMs) {
    this._clearTimer();
    if (this._destroyed || !this._running || this._paused) return;
    const wait = Math.max(0, Math.round(delayMs));
    this._nextAt = Date.now() + wait;
    this._timer = setTimeout(() => {
      this._timer = 0;
      this._nextAt = 0;
      this._safeRun('tick');
    }, wait);
  }

  _clearTimer() {
    if (this._timer) clearTimeout(this._timer);
    this._timer = 0;
    this._nextAt = 0;
  }

  /* ---------- 停滞保护 ---------- */

  _resolveStall(value) {
    const n = Number(value);
    if (Number.isFinite(n)) {
      if (n <= 0) return 0; // 显式关闭
      return Math.max(n, MIN_STALL_MS);
    }
    // 默认给 4 个基础间隔的余量，但不低于 30s
    return Math.max(this.intervalMs * 4, MIN_STALL_MS);
  }

  _armStall(id) {
    this._clearStall();
    if (!(this.stallMs > 0)) return;
    this._stallTimer = setTimeout(() => {
      this._stallTimer = 0;
      this._onStall(id);
    }, this.stallMs);
  }

  _clearStall() {
    if (this._stallTimer) clearTimeout(this._stallTimer);
    this._stallTimer = 0;
  }

  _onStall(id) {
    if (this._destroyed || id !== this._activeId) return;
    const seconds = Math.round(this.stallMs / 1000);
    const error = new PollerError(`请求超过 ${seconds}s 未返回，已放弃本轮`, 'POLLER_STALL');
    const durationMs = this._startedAt ? Date.now() - this._startedAt : 0;

    // 先把 activeId 置零：abort 之后 fetcher 可能仍然 resolve，那个结果必须被丢弃
    this._activeId = 0;
    this._inFlight = false;
    this._abort('stall');
    this._log.warn(`请求停滞 ${seconds}s，已中止并计入失败`);
    this._complete(error, undefined, durationMs, 'stall');
  }

  _abort(reason) {
    const controller = this._controller;
    this._controller = null;
    if (!controller) return;
    try {
      controller.abort(new PollerError(`轮询中止：${reason}`, 'POLLER_ABORTED'));
    } catch {
      // 老浏览器不支持带 reason 的 abort()
      try {
        controller.abort();
      } catch {
        /* 已经中止过 */
      }
    }
  }

  /* ---------- 全局钩子入口 ---------- */

  _handleVisibility(hidden) {
    if (this._destroyed || !this._running) return;

    if (hidden) {
      if (this._paused) return;
      this._paused = true;
      this._clearTimer(); // 在途请求不打断，只是不再排下一轮
      this._log.debug('页面隐藏，轮询暂停');
      return;
    }

    if (!this._paused) return;
    this._paused = false;
    this._clearTimer();
    // 回到前台立刻拉一次：用户要看到的是「现在」，不是离开前那一份
    this._safeRun('resume');
  }

  _handleOnline() {
    if (this._destroyed || !this._running || this._paused) return;
    this._clearTimer();
    this._safeRun('online');
  }
}

/* ────────────────────────────── 全局钩子 ────────────────────────────── */

function eachPoller(fn) {
  for (const poller of Array.from(registry.values())) {
    try {
      fn(poller);
    } catch (err) {
      pollerLog.error('全局轮询钩子处理失败', err);
    }
  }
}

function onVisibilityChange() {
  const hidden = isHidden();
  eachPoller((poller) => poller._handleVisibility(hidden));
}

function onOnline() {
  eachPoller((poller) => poller._handleOnline());
}

function onPageHide(event) {
  // bfcache 只是冻结页面，pageshow 恢复后还要接着轮询，不能真销毁
  if (event && event.persisted) {
    eachPoller((poller) => poller._handleVisibility(true));
    return;
  }
  destroyAllPollers('pagehide');
}

function onPageShow(event) {
  if (!event || !event.persisted) return;
  const hidden = isHidden();
  eachPoller((poller) => poller._handleVisibility(hidden));
}

function installGlobalHooks() {
  if (hooksInstalled) return;
  if (typeof document === 'undefined' || typeof window === 'undefined') return;
  hooksInstalled = true;
  document.addEventListener('visibilitychange', onVisibilityChange);
  window.addEventListener('online', onOnline);
  // pagehide 比 unload/beforeunload 可靠（bfcache 下也会触发，移动端 Safari 也不忽略）
  window.addEventListener('pagehide', onPageHide);
  window.addEventListener('pageshow', onPageShow);
}

/* ────────────────────────────── 公开 API ────────────────────────────── */

/**
 * 创建一个轮询器并登记到全局注册表。
 *
 * 默认会在创建后立刻 start()（autostart）。这样做是为了「少一次静默失败」：
 * 调用方忘了 start() 时，轮询会彻底不动且没有任何报错，排查成本极高；
 * 需要延后启动（例如等闸机 ready）时传 `autostart: false`，之后手动 start()。
 *
 * @param {Object} spec 见 Poller 构造函数
 * @returns {Poller}
 */
export function createPoller(spec = {}) {
  const poller = new Poller(spec);
  const prev = registry.get(poller.name);
  if (prev && prev !== poller) {
    // 同名通常是页面重新初始化留下的旧实例：留着它会继续打接口
    pollerLog.warn(`同名轮询器 ${poller.name} 已存在，旧实例将被销毁`);
    prev.destroy();
  }
  registry.set(poller.name, poller);
  installGlobalHooks();
  if (poller.autostart) poller.start();
  return poller;
}

/**
 * 销毁全部轮询器（页面卸载、路由整体切换时调用）。
 * @param {string} [reason] 只用于日志
 * @returns {number} 销毁的数量
 */
export function destroyAllPollers(reason = 'manual') {
  const list = Array.from(registry.values());
  registry.clear();
  for (const poller of list) {
    try {
      poller.destroy();
    } catch (err) {
      pollerLog.error(`销毁轮询器 ${poller.name} 失败`, err);
    }
  }
  if (list.length > 0) pollerLog.debug(`已销毁 ${list.length} 个轮询器（${reason}）`);
  return list.length;
}

/** 当前注册表快照（调试面板用） */
export function listPollers() {
  return Array.from(registry.values()).map((poller) => poller.getState());
}

export default { createPoller, destroyAllPollers, listPollers, PollerError };
