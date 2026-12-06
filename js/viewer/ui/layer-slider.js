// @module viewer/ui/layer-slider
// @depends core/dom,core/utils
//
// 层范围双滑块（起始层 / 结束层）。
//
// 为什么用「两条原生 range 叠在同一轨道」而不是自绘拖拽：
//   1. 原生 range 自带完整的键盘语义（方向键 / Home / End / PageUp）与朗读器支持，
//      自绘手柄要把这一套全部复刻一遍，还得处理各平台朗读器的差异；
//   2. viewer.css 已经把 input 的 pointer-events 关掉、只给 ::-*-thumb 打开，
//      两条输入框因此不会互相抢指针事件，只有拇指可点，轨道区域由本模块接管。
//
// 事件契约：onChange(min, max) 以 60ms 节流（首次立即触发，末值一定补发），
// 拖动过程中不会因为每像素一次 input 事件把渲染器打爆。

import { h } from '../../core/dom.js';
import { clamp } from '../../core/utils.js';

const DEFAULT_THROTTLE_MS = 60;
/** Shift + 方向键一次跨多少层（普通方向键仍是原生步长 1） */
const SHIFT_STEP = 10;
/** 气泡离两端多近时切换到贴边对齐，避免被容器裁掉 */
const BUBBLE_EDGE_PCT = 8;

let seq = 0;

/** 宽松转整数：NaN / undefined / 字符串数字都能落到一个确定值 */
function toInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/**
 * 层范围双滑块。
 *
 * 既能接管 viewer/index.html 里已经写好的结构（.layer-slider__control + 两个
 * [data-role="layer-from|layer-to"]），也能在空容器里自建整套 DOM，方便复用。
 */
export class LayerSlider {
  /**
   * @param {HTMLElement} container 带 .layer-slider 的容器
   * @param {{
   *   total?: number, min?: number, max?: number, throttleMs?: number,
   *   onChange?: (min: number, max: number) => void,
   *   formatValue?: (min: number, max: number, total: number) => string,
   *   disabled?: boolean
   * }} [options]
   */
  constructor(container, options = {}) {
    if (!container || typeof container.querySelector !== 'function') {
      throw new TypeError('LayerSlider 需要一个 DOM 容器元素');
    }
    const opt = options && typeof options === 'object' ? options : {};

    this.el = container;
    this.options = {
      throttleMs: DEFAULT_THROTTLE_MS,
      onChange: null,
      formatValue: null,
    };
    if (Number.isFinite(Number(opt.throttleMs)) && Number(opt.throttleMs) >= 0) {
      this.options.throttleMs = Number(opt.throttleMs);
    }
    if (typeof opt.onChange === 'function') this.options.onChange = opt.onChange;
    if (typeof opt.formatValue === 'function') this.options.formatValue = opt.formatValue;

    this._total = 0;
    this._min = 0;
    this._max = 0;
    this._enabled = opt.disabled !== true;
    this._activeHandle = null;
    this._drag = null;
    this._timer = 0;
    this._lastEmitAt = 0;
    /** 本实例新建的节点，destroy() 时一并移除，重复构造不会堆 DOM */
    this._created = [];
    this._off = [];

    this._mount();
    this._bind();
    this.setRange(opt.min, opt.max, opt.total);
  }

  /* ====================================================================== */
  /* 结构                                                                   */
  /* ====================================================================== */

  _mount() {
    this._from = this.el.querySelector('[data-role="layer-from"]');
    this._to = this.el.querySelector('[data-role="layer-to"]');
    if (!this._from || !this._to) this._buildControl();

    // 容器里没有 .layer-slider__control 时退化成容器本身：轨道命中区会偏大，
    // 但功能完整，好过直接抛错让整页工具条挂掉。
    this._control = this.el.querySelector('.layer-slider__control') || this.el;
    this._fill = this.el.querySelector('[data-role="layer-fill"]');
    this._value = this.el.querySelector('[data-role="layer-value"]');
    this._maxLabel = this.el.querySelector('[data-role="layer-max"]');

    this._ensureOutput();
    this._ensureBubbles();
    this._ensureIds();

    // 构造前可能已经有 disabled 之类的外部状态，先按默认值压一遍
    this._syncInputs();
    this._paint();
  }

  /** 容器里没有 range 时补一整套（轨道 / 填充 / 两个输入框） */
  _buildControl() {
    const control = h('div', { class: 'layer-slider__control' }, [
      h('span', { class: 'layer-slider__track', 'aria-hidden': 'true' }),
      h('span', { class: 'layer-slider__fill', 'data-role': 'layer-fill', 'aria-hidden': 'true' }),
      h('input', {
        class: 'layer-slider__range',
        type: 'range',
        step: '1',
        'data-role': 'layer-from',
        'data-handle': 'from',
        min: '0',
        max: '0',
        value: '0',
        disabled: true,
        'aria-label': '起始层',
      }),
      h('input', {
        class: 'layer-slider__range',
        type: 'range',
        step: '1',
        'data-role': 'layer-to',
        'data-handle': 'to',
        min: '0',
        max: '0',
        value: '0',
        disabled: true,
        'aria-label': '结束层',
      }),
    ]);
    this.el.appendChild(control);
    this._created.push(control);
    this._from = control.querySelector('[data-role="layer-from"]');
    this._to = control.querySelector('[data-role="layer-to"]');
  }

  /** 数值文本位缺失时补一个 <output>，放在标题行里（没有标题行就贴在最前面） */
  _ensureOutput() {
    if (this._value) return;
    const out = h('output', { class: 'layer-slider__value', 'data-role': 'layer-value' });
    const head = this.el.querySelector('.layer-slider__head');
    if (head) head.appendChild(out);
    else this.el.insertBefore(out, this.el.firstChild);
    this._created.push(out);
    this._value = out;
  }

  /**
   * 数值气泡：跟随各自手柄，只在聚焦 / 拖动时出现。
   * 一直显示会把 260px 宽的工具条压得很挤，而区间文本已经常驻在标题行。
   */
  _ensureBubbles() {
    const make = (role) => h('span', {
      class: 'layer-slider__bubble',
      'data-role': role,
      'aria-hidden': 'true',
      hidden: true,
    });

    this._bFrom = this.el.querySelector('[data-role="layer-bubble-from"]');
    if (!this._bFrom) {
      this._bFrom = make('layer-bubble-from');
      this._control.appendChild(this._bFrom);
      this._created.push(this._bFrom);
    }
    this._bTo = this.el.querySelector('[data-role="layer-bubble-to"]');
    if (!this._bTo) {
      this._bTo = make('layer-bubble-to');
      this._control.appendChild(this._bTo);
      this._created.push(this._bTo);
    }
  }

  _ensureIds() {
    if (!this._from.id) this._from.id = `layer-slider-${++seq}-from`;
    if (!this._to.id) this._to.id = `layer-slider-${seq}-to`;
    if (!this._from.hasAttribute('aria-label')) this._from.setAttribute('aria-label', '起始层');
    if (!this._to.hasAttribute('aria-label')) this._to.setAttribute('aria-label', '结束层');
    if (this._value && String(this._value.tagName).toUpperCase() === 'OUTPUT') {
      this._value.setAttribute('for', `${this._from.id} ${this._to.id}`);
    }
  }

  /* ====================================================================== */
  /* 绑定                                                                   */
  /* ====================================================================== */

  _bind() {
    const listen = (el, type, fn, opts) => {
      if (!el) return;
      el.addEventListener(type, fn, opts);
      this._off.push(() => el.removeEventListener(type, fn, opts));
    };

    listen(this._from, 'input', () => this._onInput('from'));
    listen(this._to, 'input', () => this._onInput('to'));
    listen(this._from, 'change', () => this._onCommit('from'));
    listen(this._to, 'change', () => this._onCommit('to'));

    listen(this._from, 'keydown', (e) => this._onKeyDown('from', e));
    listen(this._to, 'keydown', (e) => this._onKeyDown('to', e));

    listen(this._from, 'focus', () => this._raiseActive('from'));
    listen(this._to, 'focus', () => this._raiseActive('to'));
    listen(this._from, 'blur', () => this._releaseActive('from'));
    listen(this._to, 'blur', () => this._releaseActive('to'));
    listen(this._from, 'pointerdown', () => this._raiseActive('from'));
    listen(this._to, 'pointerdown', () => this._raiseActive('to'));

    // 轨道点击 / 拖动：拇指之外的所有指针事件都落在容器上
    listen(this._control, 'pointerdown', (e) => this._onTrackDown(e));
    listen(this._control, 'pointermove', (e) => this._onTrackMove(e));
    listen(this._control, 'pointerup', (e) => this._onTrackUp(e));
    listen(this._control, 'pointercancel', (e) => this._onTrackUp(e));
  }

  /* ====================================================================== */
  /* 取值                                                                   */
  /* ====================================================================== */

  /** @returns {{min:number, max:number, total:number}} */
  getRange() {
    return { min: this._min, max: this._max, total: this._total };
  }

  getTotal() { return this._total; }

  isEnabled() { return this._enabled; }

  _valueOf(handle) {
    return handle === 'from' ? this._min : this._max;
  }

  /* ====================================================================== */
  /* 写入                                                                   */
  /* ====================================================================== */

  /**
   * 初始化 / 重置区间。
   * @param {number} min 起始层（0 基）
   * @param {number} max 结束层（0 基，含）
   * @param {number} [total] 总层数；省略时沿用当前总层数（只改区间时别把总数清零）
   * @param {{emit?: boolean}} [opts] emit=true 时立即回调一次 onChange
   */
  setRange(min, max, total, opts = {}) {
    const t = total === undefined
      ? this._total
      : Math.max(0, toInt(total, 0));
    const last = Math.max(0, t - 1);

    let lo = clamp(toInt(min, 0), 0, last);
    let hi = clamp(toInt(max, last), 0, last);
    if (hi < lo) { const tmp = lo; lo = hi; hi = tmp; }

    this._total = t;
    this._min = lo;
    this._max = hi;

    this._syncInputs();
    this._paint();
    if (t <= 0) {
      this._activeHandle = null;
      this._showBubble('from', false);
      this._showBubble('to', false);
    }
    if (opts && opts.emit === true) this._flush();
    return this;
  }

  /** 只改总层数，保留当前区间（越界部分自动收拢） */
  setTotal(total) {
    return this.setRange(this._min, this._max, total);
  }

  setEnabled(on) {
    this._enabled = !!on;
    this._syncInputs();
    if (!this._enabled) {
      this._activeHandle = null;
      this._showBubble('from', false);
      this._showBubble('to', false);
    }
    this._applyZOrder();
    return this;
  }

  destroy() {
    for (const off of this._off) {
      try { off(); } catch { /* 节点已被移除时解绑会抛，忽略 */ }
    }
    this._off.length = 0;
    if (this._timer) { clearTimeout(this._timer); this._timer = 0; }
    for (const node of this._created) {
      if (node && node.parentNode) node.parentNode.removeChild(node);
    }
    this._created.length = 0;
    this._drag = null;
  }

  /* ====================================================================== */
  /* 交互                                                                   */
  /* ====================================================================== */

  _onInput(handle) {
    const el = handle === 'from' ? this._from : this._to;
    if (!el) return;
    const last = Math.max(0, this._total - 1);
    const raw = clamp(toInt(el.value, 0), 0, last);

    if (handle === 'from') {
      this._min = Math.min(raw, this._max);
      if (raw > this._max) el.value = String(this._min);   // 手柄不交叉
    } else {
      this._max = Math.max(raw, this._min);
      if (raw < this._min) el.value = String(this._max);
    }

    this._raiseActive(handle);
    this._paint();
    this._emitThrottled();
  }

  _onCommit(handle) {
    this._flush();
    const el = handle === 'from' ? this._from : this._to;
    // 松开后如果焦点已经离开，气泡就该收了；还聚焦着就留着，方便继续按方向键
    if (document.activeElement !== el) {
      this._activeHandle = null;
      this._showBubble(handle, false);
      this._applyZOrder();
    }
  }

  /**
   * Shift + 方向键一次跨 10 层。
   * 不按 Shift 时完全交给原生 range（步长 1），这样 Home/End/PageUp 也都是系统行为。
   */
  _onKeyDown(handle, event) {
    if (!this._enabled || this._total <= 0) return;
    if (event.altKey || event.ctrlKey || event.metaKey) return;   // 不抢浏览器快捷键
    if (!event.shiftKey) return;

    const cur = this._valueOf(handle);
    let next = null;
    switch (event.key) {
      case 'ArrowLeft':
      case 'ArrowDown':
      case 'PageDown':
        next = cur - SHIFT_STEP;
        break;
      case 'ArrowRight':
      case 'ArrowUp':
      case 'PageUp':
        next = cur + SHIFT_STEP;
        break;
      default:
        return;
    }

    event.preventDefault();
    this._setHandle(handle, next);
    this._flush();          // 键盘是离散操作，等 60ms 反而不跟手
    this._raiseActive(handle);
  }

  _onTrackDown(event) {
    if (!this._enabled || this._total <= 0) return;
    if (event.button != null && event.button !== 0) return;
    // 拇指自己处理自己的拖拽，别在这里抢
    if (event.target === this._from || event.target === this._to) return;

    const value = this._valueFromClientX(event.clientX);
    if (value == null) return;

    const handle = this._nearestHandle(value);
    this._drag = { pointerId: event.pointerId, handle };
    try { this._control.setPointerCapture(event.pointerId); } catch { /* 合成事件没有可捕获指针 */ }

    const el = handle === 'from' ? this._from : this._to;
    try { el.focus({ preventScroll: true }); } catch { el.focus(); }

    this._raiseActive(handle);
    this._setHandle(handle, value);
    event.preventDefault();
  }

  _onTrackMove(event) {
    if (!this._drag || this._drag.pointerId !== event.pointerId) return;
    const value = this._valueFromClientX(event.clientX);
    if (value == null) return;
    this._setHandle(this._drag.handle, value);
  }

  _onTrackUp(event) {
    if (!this._drag || this._drag.pointerId !== event.pointerId) return;
    const { handle } = this._drag;
    this._drag = null;
    try { this._control.releasePointerCapture(event.pointerId); } catch { /* 已释放 */ }
    this._flush();
    const el = handle === 'from' ? this._from : this._to;
    if (document.activeElement !== el) {
      this._activeHandle = null;
      this._showBubble(handle, false);
      this._applyZOrder();
    }
  }

  /** 屏幕横坐标 → 层号；容器不可见（宽度 0）时返回 null，避免除零 */
  _valueFromClientX(clientX) {
    const rect = this._control.getBoundingClientRect();
    if (!rect || rect.width <= 0) return null;
    const ratio = clamp((clientX - rect.left) / rect.width, 0, 1);
    const last = Math.max(0, this._total - 1);
    return Math.round(ratio * last);
  }

  /** 点哪边近就动哪个手柄；完全重叠时默认动「终点」，这样往右拖是扩大区间 */
  _nearestHandle(value) {
    const dFrom = Math.abs(value - this._min);
    const dTo = Math.abs(value - this._max);
    if (dFrom < dTo) return 'from';
    if (dTo < dFrom) return 'to';
    return value >= this._max ? 'to' : 'from';
  }

  _setHandle(handle, value) {
    const last = Math.max(0, this._total - 1);
    const v = clamp(toInt(value, 0), 0, last);
    if (handle === 'from') this._min = Math.min(v, this._max);
    else this._max = Math.max(v, this._min);
    this._syncInputs();
    this._paint();
    this._emitThrottled();
  }

  _raiseActive(handle) {
    if (!this._enabled || this._total <= 0) return;
    this._activeHandle = handle;
    this._showBubble(handle, true);
    this._applyZOrder();
  }

  _releaseActive(handle) {
    if (this._activeHandle !== handle) return;
    this._activeHandle = null;
    this._showBubble(handle, false);
    this._applyZOrder();
  }

  /* ====================================================================== */
  /* 渲染                                                                   */
  /* ====================================================================== */

  _syncInputs() {
    const last = Math.max(0, this._total - 1);
    const disabled = !this._enabled || this._total <= 0;
    const pairs = [[this._from, this._min], [this._to, this._max]];
    for (const [el, value] of pairs) {
      if (!el) continue;
      // 先改 max 再写 value：value 超出旧上限时浏览器会自己钳位，顺序反了会丢值
      el.min = '0';
      el.max = String(last);
      el.disabled = disabled;
      const next = String(value);
      if (el.value !== next) el.value = next;
    }
  }

  _paint() {
    const last = Math.max(0, this._total - 1);
    let fromPct = 0;
    let toPct = 0;
    if (this._total > 0) {
      if (last === 0) {
        fromPct = 0;
        toPct = 100;                 // 只有一层：整条轨道都是选中区
      } else {
        fromPct = (this._min / last) * 100;
        toPct = (this._max / last) * 100;
      }
    }

    if (this._fill) {
      this._fill.style.setProperty('--from', fromPct.toFixed(2));
      this._fill.style.setProperty('--to', toPct.toFixed(2));
    }

    if (this._value) this._value.textContent = this._formatValue();
    if (this._maxLabel) this._maxLabel.textContent = this._total > 0 ? `Y ${last}` : 'Y —';

    this._paintBubble(this._bFrom, fromPct, this._min);
    this._paintBubble(this._bTo, toPct, this._max);

    // 原生 range 只会念数字，补一句「第 N 层」让朗读器有单位
    if (this._from) this._from.setAttribute('aria-valuetext', this._total > 0 ? `第 ${this._min} 层` : '无数据');
    if (this._to) this._to.setAttribute('aria-valuetext', this._total > 0 ? `第 ${this._max} 层` : '无数据');

    this._applyZOrder();
  }

  _paintBubble(bubble, pct, value) {
    if (!bubble) return;
    bubble.textContent = `Y ${value}`;
    bubble.style.setProperty('--bubble-x', pct.toFixed(2));
    bubble.classList.toggle('layer-slider__bubble--start', pct <= BUBBLE_EDGE_PCT);
    bubble.classList.toggle('layer-slider__bubble--end', pct >= 100 - BUBBLE_EDGE_PCT);
  }

  _showBubble(which, on) {
    const bubble = which === 'from' ? this._bFrom : this._bTo;
    if (!bubble) return;
    const visible = !!on && this._enabled && this._total > 0;
    if (bubble.hidden !== !visible) bubble.hidden = !visible;
  }

  /**
   * 两个手柄重叠时，viewer.css 里「起点在上」会让终点抓不到。
   * 这里按状态临时抬高层级：正在操作的手柄最高，其次是重叠时的终点。
   */
  _applyZOrder() {
    if (!this._from || !this._to) return;
    this._from.style.zIndex = '';
    this._to.style.zIndex = '';
    if (this._activeHandle === 'from') this._from.style.zIndex = '6';
    else if (this._activeHandle === 'to') this._to.style.zIndex = '6';
    else if (this._total > 0 && this._min === this._max) this._to.style.zIndex = '5';
  }

  _formatValue() {
    const fn = this.options.formatValue;
    if (typeof fn === 'function') {
      try { return String(fn(this._min, this._max, this._total)); } catch { /* 落到默认格式 */ }
    }
    if (this._total <= 0) return '未载入';
    if (this._min === this._max) return `Y ${this._min}`;
    return `Y ${this._min} – ${this._max}`;
  }

  /* ====================================================================== */
  /* 节流回调                                                               */
  /* ====================================================================== */

  /**
   * 前沿 + 后沿节流：第一次立刻回调（拖动起步要跟手），
   * 之后每 throttleMs 最多一次，末值一定会补发（松手时的最终区间不能丢）。
   */
  _emitThrottled() {
    const gap = Date.now() - this._lastEmitAt;
    const wait = this.options.throttleMs - gap;
    if (wait <= 0) { this._flush(); return; }
    if (this._timer) return;          // 已排队，触发时读最新状态即可
    this._timer = setTimeout(() => {
      this._timer = 0;
      this._flush();
    }, wait);
  }

  _flush() {
    this._lastEmitAt = Date.now();
    const fn = this.options.onChange;
    if (typeof fn !== 'function') return;
    try {
      fn(this._min, this._max);
    } catch (err) {
      // 回调里出错不能把滑块卡在半路：记下来继续跑
      console.error('[layer-slider] onChange 回调抛错', err);
    }
  }
}

export default LayerSlider;
