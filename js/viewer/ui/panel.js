// @module viewer/ui/panel
// @depends core/bus,core/dom,core/format,core/utils,viewer/ui/layer-slider,viewer/voxel/blockcolors
//
// 投影预览页的界面层：左侧工具栏（视角 / 渲染模式 / 显示选项 / 截图 / 重置）
// 与右侧信息面板（文件属性 / 每层柱状图 / 方块统计）。
//
// 设计要点：
//   - 不 import scene.js / controls.js，只按鸭子类型调用注入的实例（setAngles /
//     reset / fitToBox / screenshot / getBounds / setOptions），渲染侧改实现不会连累本模块；
//   - 所有对外动作都先经过 options 里的回调（onView / onRenderMode / onOption /
//     onLayerRange / onPickLayer / onReset），回调返回 false 表示「外部接管，别自己动手」；
//   - 颜色一律来自 voxel/blockcolors.js，本文件与 CSS 都不写字面量颜色。

import { bus, EVT } from '../../core/bus.js';
import { $$, h, svg, clear, setText, show, hide, on } from '../../core/dom.js';
import { bytes, number, percent, pad2, truncate } from '../../core/format.js';
import { clamp, downloadBlob } from '../../core/utils.js';
import { colorForBlock } from '../voxel/blockcolors.js';
import { LayerSlider } from './layer-slider.js';

/* ==========================================================================
 * 常量
 * ========================================================================== */

const DEG = Math.PI / 180;
const DEFAULT_BLOCK_LIMIT = 30;
/** 层数超过这个值时压掉柱间空隙，否则 300px 宽的面板装不下 */
const DENSE_LAYER_COUNT = 96;

/**
 * 视角预设。OrbitControls 的球坐标约定（见 render/controls.js）：
 *   position = target + r * (sinφ·sinθ, cosφ, sinφ·cosθ)
 * 所以 θ=0 是 +Z（正面），θ=π/2 是 +X（右面），φ 越小越接近俯视。
 */
export const VIEW_PRESETS = Object.freeze({
  iso: { theta: 45 * DEG, phi: 54.7356 * DEG, label: '等距' },
  front: { theta: 0, phi: 90 * DEG, label: '正面' },
  back: { theta: 180 * DEG, phi: 90 * DEG, label: '背面' },
  left: { theta: -90 * DEG, phi: 90 * DEG, label: '左面' },
  right: { theta: 90 * DEG, phi: 90 * DEG, label: '右面' },
  // 贴住 OrbitControls 默认的极角上下限（1° / 179°），避免预设值被钳位后视角漂移
  top: { theta: 0, phi: 1 * DEG, label: '俯视' },
  bottom: { theta: 0, phi: 179 * DEG, label: '仰视' },
});

const MODE_LABELS = Object.freeze({ texture: '贴图', solid: '纯色' });

const SOURCE_LABELS = Object.freeze({
  local: '本地文件',
  server: '服务端解析',
  sample: '示例文件',
});

/** 显示选项的默认值：与 viewer/index.html 里各控件的初始状态保持一致 */
const DEFAULT_OPTIONS = Object.freeze({ grid: true, axes: false, outline: false, ambient: 0.6 });

/* ==========================================================================
 * 小工具
 * ========================================================================== */

/** 取第一个非空字符串（文件名可能来自文件对象，也可能只有模型里的 name） */
function firstText(...values) {
  for (const v of values) {
    if (typeof v === 'string' && v.trim()) return v.trim();
    if (typeof v === 'number' && Number.isFinite(v)) return String(v);
  }
  return '';
}

function toInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/** 占比文本：占比越小保留越多小数，避免出现一列 0.0% */
function percentText(ratio) {
  const r = Number(ratio);
  if (!Number.isFinite(r) || r <= 0) return '0%';
  const digits = r >= 0.1 ? 0 : r >= 0.01 ? 1 : 2;
  return percent(r, digits);
}

/** 文件名安全化：去掉扩展名与各平台非法字符，并限长 */
function safeBaseName(raw) {
  const noExt = String(raw || '').replace(/\.[a-z0-9]{1,8}$/i, '');
  const cleaned = noExt
    .replace(/[\\/:*?"<>|]+/g, '-')
    // eslint-disable-next-line no-control-regex
    .replace(/[\u0000-\u001f\u007f]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/-{2,}/g, '-')
    .replace(/^[-.]+|[-.]+$/g, '');
  return (cleaned || 'projection').slice(0, 64);
}

/** 20261101-063012：本地时间，便于按时间排序 */
function stampNow(date = new Date()) {
  return `${date.getFullYear()}${pad2(date.getMonth() + 1)}${pad2(date.getDate())}`
    + `-${pad2(date.getHours())}${pad2(date.getMinutes())}${pad2(date.getSeconds())}`;
}

/** dataURL → Blob。走 Blob 而不是直接给 <a href> 是因为部分浏览器对超长 data URL 有长度限制 */
function dataUrlToBlob(dataUrl) {
  const text = String(dataUrl || '');
  const comma = text.indexOf(',');
  if (comma < 0) throw new Error('截图数据格式异常');
  const meta = text.slice(0, comma);
  const payload = text.slice(comma + 1);
  if (!payload) throw new Error('截图内容为空');
  const mimeMatch = /data:([^;,]+)/.exec(meta);
  const mime = mimeMatch ? mimeMatch[1] : 'image/png';
  const binary = meta.includes(';base64') ? atob(payload) : decodeURIComponent(payload);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) out[i] = binary.charCodeAt(i) & 0xff;
  return new Blob([out], { type: mime });
}

/** CSV 单元格：含分隔符/引号/换行时加引号；顺手挡掉公式注入 */
function csvCell(value) {
  let s = String(value ?? '');
  if (/^[=+\-@]/.test(s)) s = `'${s}`;
  if (/[",\r\n]/.test(s)) s = `"${s.replace(/"/g, '""')}"`;
  return s;
}

/**
 * MC 版本展示。
 * 投影文件里只有数字（litematic 的 Version 是格式版本，MinecraftDataVersion 是数据版本），
 * 硬编码「数据版本 → 1.21.x」对照表会在新版本发布后立刻说谎，所以这里只做诚实呈现：
 * 有文本就用文本，否则标出它是哪种数字。
 */
function versionLabel(meta) {
  const m = meta && typeof meta === 'object' ? meta : {};
  const explicit = firstText(m.mcVersionText, m.version, typeof m.mcVersion === 'string' ? m.mcVersion : '');
  if (explicit) return { text: explicit, title: '投影文件记录的版本信息' };

  const dataVersion = toInt(m.dataVersion, 0);
  if (dataVersion > 0) {
    return {
      text: `数据版本 ${dataVersion}`,
      title: 'Minecraft 数据版本号（DataVersion），需按官方版本对照表换算成游戏版本',
    };
  }

  const mcVersion = toInt(m.mcVersion, 0);
  if (mcVersion >= 100) {
    return { text: `数据版本 ${mcVersion}`, title: 'Minecraft 数据版本号（DataVersion）' };
  }
  if (mcVersion > 0) {
    return { text: `格式 v${mcVersion}`, title: '投影文件格式版本，不是游戏版本' };
  }
  return { text: '—', title: '' };
}

/** Lucide Download 图标（path 数据取自 assets/vendor/lucide.js，不引 CDN） */
function downloadIcon() {
  return svg('svg', {
    viewBox: '0 0 24 24',
    fill: 'none',
    stroke: 'currentColor',
    'stroke-width': '2',
    'stroke-linecap': 'round',
    'stroke-linejoin': 'round',
    'aria-hidden': 'true',
    focusable: 'false',
  }, [
    svg('path', { d: 'M21 15v4a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2v-4' }),
    svg('polyline', { points: '7 10 12 15 17 10' }),
    svg('line', { x1: '12', x2: '12', y1: '15', y2: '3' }),
  ]);
}

/* ==========================================================================
 * ViewerUI
 * ========================================================================== */

export class ViewerUI {
  /**
   * @param {{
   *   root?: Document|HTMLElement,
   *   scene?: object|(() => object|null)|null,
   *   controls?: object|(() => object|null)|null,
   *   model?: object|(() => object|null)|null,
   *   fileMeta?: object|(() => object|null)|null,
   *   canvas?: HTMLCanvasElement|null,
   *   onView?: (name: string, preset: object) => (boolean|void),
   *   onRenderMode?: (mode: string) => void,
   *   onOption?: (key: string, value: any, all: object) => void,
   *   onLayerRange?: (min: number, max: number) => void,
   *   onPickLayer?: (layer: number) => void,
   *   onReset?: () => void,
   *   onBeforeCapture?: () => void,
   *   onNotice?: (message: string, type: string) => void
   * }} [options]
   */
  constructor(options = {}) {
    const opt = options && typeof options === 'object' ? options : {};

    this.options = {
      root: null,
      scene: null,
      controls: null,
      model: null,
      fileMeta: null,
      canvas: null,
      onView: null,
      onRenderMode: null,
      onOption: null,
      onLayerRange: null,
      onPickLayer: null,
      onReset: null,
      onBeforeCapture: null,
      onNotice: null,
    };
    for (const key of Object.keys(this.options)) {
      if (opt[key] !== undefined) this.options[key] = opt[key];
    }

    this.root = opt.root && typeof opt.root.querySelector === 'function' ? opt.root : document;

    /** 工具栏 / 面板的即时状态，与 DOM 双向同步 */
    this.state = {
      view: '',
      mode: 'texture',
      options: { ...DEFAULT_OPTIONS },
    };

    this._lastModel = null;
    this._lastFileMeta = null;
    this._statsModel = null;
    this._ready = false;
    this._expanded = false;
    this._bars = [];
    this._layerCounts = [];
    this._elCache = new Map();
    this._off = [];
    this._announceTimer = 0;

    this._viewBtns = $$('[data-role="view"][data-view]', this.root);
    this._modeBtns = $$('[data-role="mode"][data-mode]', this.root);
    this._optionInputs = $$('[data-option]', this.root);
    this._shotBtn = this._el('screenshot');
    this._resetBtn = this._el('reset-view');

    this._readStateFromDom();
    this._mountStatusRegion();
    this._mountLayerSlider();
    this._bindToolbar();
    this._bindHistogram();
    this._bindViewport();

    // 首帧就把 HTML 里声明的初始状态推给渲染器，避免「界面显示网格已开、画面却没有」
    this._applySceneOptions(this.getOptions());
    this._paintViewButtons(this.state.view);
    this._paintModeButtons(this.state.mode);
    this._ensureExportButton();
    this.setReady(false);
  }

  /* ====================================================================== */
  /* 挂载与销毁                                                             */
  /* ====================================================================== */

  _el(role) {
    if (!this._elCache.has(role)) {
      this._elCache.set(role, this.root.querySelector(`[data-role="${role}"]`));
    }
    return this._elCache.get(role);
  }

  _readStateFromDom() {
    for (const btn of this._viewBtns) {
      if (btn.getAttribute('aria-pressed') === 'true') this.state.view = btn.dataset.view || '';
    }
    for (const btn of this._modeBtns) {
      if (btn.getAttribute('aria-pressed') === 'true') this.state.mode = btn.dataset.mode || 'texture';
    }
    for (const input of this._optionInputs) {
      const key = input.dataset.option;
      if (!key) continue;
      this.state.options[key] = String(input.type).toLowerCase() === 'range'
        ? clamp(Number(input.value) / 100, 0, 1)
        : !!input.checked;
    }
  }

  /** 朗读器播报区：截图成功/失败、视角切换这类「没有视觉变化但需要知道」的结果 */
  _mountStatusRegion() {
    const existing = this._el('ui-status');
    if (existing) { this._status = existing; return; }
    const el = h('p', {
      class: 'viewer-sr-only',
      'data-role': 'ui-status',
      role: 'status',
      'aria-live': 'polite',
      'aria-atomic': 'true',
    });
    const host = document.body || this.root;
    if (host && host.appendChild) host.appendChild(el);
    this._status = el;
  }

  _mountLayerSlider() {
    const host = this.root.querySelector('[data-role="layer-slider"]');
    if (!host) { this.layerSlider = null; return; }
    try {
      this.layerSlider = new LayerSlider(host, {
        onChange: (min, max) => this._onLayerRange(min, max),
      });
    } catch (err) {
      // 滑块坏掉不应该让整个面板罢工：其余功能照常，问题写进控制台
      console.error('[panel] 层范围滑块初始化失败', err);
      this.layerSlider = null;
    }
  }

  _bindToolbar() {
    const listen = (el, type, fn, opts) => {
      if (!el || typeof el.addEventListener !== 'function') return;
      el.addEventListener(type, fn, opts);
      this._off.push(() => el.removeEventListener(type, fn, opts));
    };

    for (const btn of this._viewBtns) {
      listen(btn, 'click', () => this.setView(btn.dataset.view));
    }
    for (const btn of this._modeBtns) {
      listen(btn, 'click', () => this.setRenderMode(btn.dataset.mode));
    }
    for (const input of this._optionInputs) {
      const key = input.dataset.option;
      if (!key) continue;
      if (String(input.type).toLowerCase() === 'range') {
        // 滑块给的是 0–100 的整数，内部统一用 0–1 的比例，避免两套单位来回换算
        const read = () => (key === 'ambient' ? Number(input.value) / 100 : Number(input.value));
        listen(input, 'input', () => this.setOption(key, read()));
        listen(input, 'change', () => this.setOption(key, read()));
      } else {
        listen(input, 'change', () => this.setOption(key, !!input.checked));
      }
    }
    listen(this._shotBtn, 'click', () => { this.screenshot(); });
    listen(this._resetBtn, 'click', () => this.resetView());
  }

  /** 柱状图用事件委托：柱子每次载入都会重建，逐个绑定会漏解绑 */
  _bindHistogram() {
    const chart = this._el('histogram-chart');
    if (!chart) return;

    const offClick = on(chart, 'click', '.layer-histogram__bar', (event, bar) => {
      event.preventDefault();
      this._pickLayer(this._layerOf(bar));
    });
    this._off.push(offClick);

    const offKey = on(chart, 'keydown', '.layer-histogram__bar', (event, bar) => {
      this._onBarKeyDown(event, bar);
    });
    this._off.push(offKey);

    const offOver = on(chart, 'pointerover', '.layer-histogram__bar', (event, bar) => {
      this._showTip(bar);
    });
    this._off.push(offOver);

    const offOut = on(chart, 'pointerout', '.layer-histogram__bar', () => {
      this._hideTip();
    });
    this._off.push(offOut);

    const offIn = on(chart, 'focusin', '.layer-histogram__bar', (event, bar) => {
      this._showTip(bar);
    });
    this._off.push(offIn);

    const offFocusOut = on(chart, 'focusout', '.layer-histogram__bar', () => {
      this._hideTip();
    });
    this._off.push(offFocusOut);
  }

  /** 窄屏抽屉：视口回到三栏布局时把抽屉状态清掉，否则 data-open 会一直挂着 */
  _bindViewport() {
    if (typeof window === 'undefined' || typeof window.matchMedia !== 'function') return;
    const mq = window.matchMedia('(min-width: 1024px)');
    const handler = (event) => { if (event.matches) this.closeDrawers(); };
    if (typeof mq.addEventListener === 'function') {
      mq.addEventListener('change', handler);
      this._off.push(() => mq.removeEventListener('change', handler));
    } else if (typeof mq.addListener === 'function') {
      mq.addListener(handler);   // Safari < 14
      this._off.push(() => mq.removeListener(handler));
    }

    // Esc 关抽屉：幂等操作，即使外部也绑了同一个键也不会互相打架
    const onKey = (event) => {
      if (event.key !== 'Escape') return;
      this.closeDrawers();
    };
    document.addEventListener('keydown', onKey);
    this._off.push(() => document.removeEventListener('keydown', onKey));
  }

  destroy() {
    for (const off of this._off) {
      try { off(); } catch { /* 节点已移除 */ }
    }
    this._off.length = 0;
    if (this._announceTimer) { clearTimeout(this._announceTimer); this._announceTimer = 0; }
    if (this.layerSlider) { this.layerSlider.destroy(); this.layerSlider = null; }
    for (const node of [this._status, this._statsToggle, this._exportBtn]) {
      if (node && node.parentNode) node.parentNode.removeChild(node);
    }
    this._status = null;
    this._statsToggle = null;
    this._exportBtn = null;
    this._elCache.clear();
  }

  /* ====================================================================== */
  /* 渲染器代理                                                             */
  /* ====================================================================== */

  /** 允许传实例，也允许传返回实例的函数（渲染器常常晚于 UI 创建） */
  _resolve(name) {
    const value = this.options[name];
    if (typeof value === 'function') {
      try { return value() || null; } catch (err) {
        console.error(`[panel] ${name} 取值失败`, err);
        return null;
      }
    }
    return value && typeof value === 'object' ? value : null;
  }

  _model() { return this._resolve('model') || this._lastModel; }

  _fileMeta() { return this._resolve('fileMeta') || this._lastFileMeta || {}; }

  _applySceneOptions(patch) {
    const scene = this._resolve('scene');
    if (!scene || typeof scene.setOptions !== 'function') return;
    try { scene.setOptions(patch); } catch (err) {
      console.error('[panel] scene.setOptions 失败', err);
    }
  }

  /* ====================================================================== */
  /* 工具栏：视角 / 模式 / 显示选项                                          */
  /* ====================================================================== */

  /**
   * 切换预设视角。
   * onView 返回 false 表示「视角动画由外部负责」，此时不再直接改控制器。
   */
  setView(name) {
    const key = String(name || '').toLowerCase();
    const preset = VIEW_PRESETS[key];
    if (!preset) return false;

    let external = false;
    if (typeof this.options.onView === 'function') {
      try { external = this.options.onView(key, preset) === false; } catch (err) {
        console.error('[panel] onView 回调抛错', err);
      }
    }

    if (!external) {
      const controls = this._resolve('controls');
      if (controls && typeof controls.setAngles === 'function') {
        try { controls.setAngles(preset.theta, preset.phi); } catch (err) {
          console.error('[panel] 切换视角失败', err);
        }
      }
    }

    this.state.view = key;
    this._paintViewButtons(key);
    this.announce(`视角：${preset.label}`);
    return true;
  }

  getView() { return this.state.view; }

  _paintViewButtons(active) {
    for (const btn of this._viewBtns) {
      const isActive = !!active && btn.dataset.view === active;
      btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      btn.classList.toggle('is-active', isActive);
    }
  }

  /** 渲染模式由几何构建方（mesher）决定，这里只负责状态、按钮与通知 */
  setRenderMode(mode) {
    const key = String(mode || '').toLowerCase();
    if (!MODE_LABELS[key]) return false;
    this.state.mode = key;
    this._paintModeButtons(key);
    if (typeof this.options.onRenderMode === 'function') {
      try { this.options.onRenderMode(key); } catch (err) {
        console.error('[panel] onRenderMode 回调抛错', err);
      }
    }
    this.announce(`渲染模式：${MODE_LABELS[key]}`);
    return true;
  }

  getRenderMode() { return this.state.mode; }

  _paintModeButtons(active) {
    for (const btn of this._modeBtns) {
      const isActive = btn.dataset.mode === active;
      btn.setAttribute('aria-pressed', isActive ? 'true' : 'false');
      btn.classList.toggle('is-active', isActive);
    }
  }

  /**
   * 显示选项。ambient 一律按 0–1 的比例收（DOM 上的 0–100 在事件里已经除过 100）。
   * @param {'grid'|'axes'|'outline'|'ambient'} key
   * @param {boolean|number} value
   */
  setOption(key, value) {
    const name = String(key || '');
    if (!name) return false;

    let next;
    if (name === 'ambient') {
      const n = Number(value);
      next = Number.isFinite(n) ? clamp(n, 0, 1) : DEFAULT_OPTIONS.ambient;
    } else {
      next = !!value;
    }

    this.state.options[name] = next;
    this._syncOptionInput(name, next);
    this._applySceneOptions({ [name]: next });

    if (typeof this.options.onOption === 'function') {
      try { this.options.onOption(name, next, this.getOptions()); } catch (err) {
        console.error('[panel] onOption 回调抛错', err);
      }
    }
    return true;
  }

  getOptions() { return { ...this.state.options }; }

  /**
   * 恢复显示选项到初始值。
   * 「重置」按钮如果只复位相机，用户改了网格/环境光后再点重置会觉得没重置干净，
   * 所以这里把视图状态和显示选项一起收回到初始态，且每个选项都走同一套 setOption 通道，
   * 保证场景、DOM、外部回调三者不会有一方漏掉。
   */
  resetOptions() {
    for (const [key, value] of Object.entries(DEFAULT_OPTIONS)) this.setOption(key, value);
    this.state.mode = 'texture';
    this._paintModeButtons('texture');
    return this;
  }

  _syncOptionInput(key, value) {
    const input = this._optionInputs.find((el) => el.dataset.option === key);
    if (input) {
      if (String(input.type).toLowerCase() === 'range') {
        const v = String(Math.round(Number(value) * 100));
        if (input.value !== v) input.value = v;
      } else if (input.checked !== !!value) {
        input.checked = !!value;
      }
    }
    if (key === 'ambient') {
      const out = this._el('ambient-value');
      if (out) setText(out, `${Math.round(Number(value) * 100)}%`);
    }
  }

  /* ====================================================================== */
  /* 工具栏：重置 / 截图 / 导出                                             */
  /* ====================================================================== */

  resetView() {
    const controls = this._resolve('controls');
    let done = false;

    if (controls && typeof controls.reset === 'function') {
      try { controls.reset(); done = true; } catch (err) {
        console.error('[panel] 复位视角失败', err);
      }
    }
    if (!done && controls && typeof controls.fitToBox === 'function') {
      const scene = this._resolve('scene');
      const bounds = scene && typeof scene.getBounds === 'function' ? scene.getBounds() : null;
      if (bounds) {
        try { controls.fitToBox(bounds); done = true; } catch (err) {
          console.error('[panel] 重新取景失败', err);
        }
      }
    }

    // 复位点未必等于某个预设角度，所以清掉所有预设的选中态，而不是硬标成「等距」
    this.state.view = '';
    this._paintViewButtons('');
    this.resetOptions();

    if (typeof this.options.onReset === 'function') {
      try { this.options.onReset(); } catch (err) {
        console.error('[panel] onReset 回调抛错', err);
      }
    }
    this.announce('已重置视角');
    return done;
  }

  /**
   * 截图并下载 PNG，文件名带结构名与时间戳。
   * 优先走 scene.screenshot()：它会先重绘一帧再读像素，
   * preserveDrawingBuffer 为 false 时直接 canvas.toDataURL() 只会拿到空白图。
   * @returns {Promise<boolean>}
   */
  async screenshot() {
    const btn = this._shotBtn;
    if (btn) {
      btn.disabled = true;
      btn.setAttribute('aria-busy', 'true');
    }
    try {
      if (typeof this.options.onBeforeCapture === 'function') {
        try { this.options.onBeforeCapture(); } catch (err) {
          console.error('[panel] onBeforeCapture 回调抛错', err);
        }
      }
      const dataUrl = this._capture();
      const filename = `${this._baseName()}-${stampNow()}.png`;
      downloadBlob(dataUrlToBlob(dataUrl), filename);
      this._notice(`截图已保存：${filename}`, 'success');
      return true;
    } catch (err) {
      const reason = err && err.message ? err.message : String(err);
      this._notice(`截图失败：${reason}`, 'error');
      return false;
    } finally {
      if (btn) {
        btn.disabled = !this._ready;
        btn.removeAttribute('aria-busy');
      }
    }
  }

  _capture() {
    const scene = this._resolve('scene');
    if (scene && typeof scene.screenshot === 'function') {
      const url = scene.screenshot({ opaque: true });
      if (url) return url;
    }
    const canvas = this.options.canvas
      || (scene && scene.canvas)
      || this.root.querySelector('canvas');
    if (!canvas || typeof canvas.toDataURL !== 'function') throw new Error('找不到画布');
    if (!canvas.width || !canvas.height) throw new Error('画布尺寸为 0');
    const url = canvas.toDataURL('image/png');
    if (!url || url === 'data:,') throw new Error('画布尚未渲染出内容');
    return url;
  }

  _baseName() {
    const meta = this._fileMeta();
    const model = this._model();
    return safeBaseName(firstText(meta.name, model && model.name, 'projection'));
  }

  /**
   * 导出方块统计为 CSV（Excel 可直接打开）。
   * 信息面板只能看，导出让用户能把统计带进表格做对比。
   */
  exportBlockStats() {
    const model = this._model();
    const stats = model && model.stats;
    const byBlock = stats && Array.isArray(stats.byBlock) ? stats.byBlock : [];
    if (!byBlock.length) {
      this._notice('还没有方块统计数据可导出', 'warn');
      return false;
    }
    const total = Number(stats.totalBlocks) || 0;
    const rows = [['方块', '数量', '占比(%)']];
    for (const row of byBlock) {
      const ratio = total > 0 ? (Number(row.count) / total) * 100 : 0;
      rows.push([csvCell(row.name), String(toInt(row.count, 0)), ratio.toFixed(3)]);
    }
    // 带 BOM 的 UTF-8：否则 Excel 打开中文表头是乱码
    const text = `\uFEFF${rows.map((line) => line.join(',')).join('\r\n')}\r\n`;
    try {
      const blob = new Blob([text], { type: 'text/csv;charset=utf-8' });
      downloadBlob(blob, `${this._baseName()}-blocks-${stampNow()}.csv`);
      this._notice(`已导出 ${byBlock.length} 种方块统计`, 'success');
      return true;
    } catch (err) {
      this._notice(`导出失败：${err && err.message ? err.message : err}`, 'error');
      return false;
    }
  }

  _ensureExportButton() {
    if (this._exportBtn) return this._exportBtn;
    const shot = this._shotBtn;
    const group = shot && shot.closest ? shot.closest('.tool-group') : null;
    if (!group) return null;

    const btn = h('button', {
      type: 'button',
      class: 'tool-btn',
      'data-role': 'export-stats',
      title: '把方块统计导出为 CSV 表格',
    }, [
      downloadIcon(),
      h('span', { class: 'tool-btn__label', text: '导出统计' }),
    ]);
    btn.addEventListener('click', () => { this.exportBlockStats(); });
    group.appendChild(btn);
    this._exportBtn = btn;
    return btn;
  }

  /* ====================================================================== */
  /* 文件信息                                                               */
  /* ====================================================================== */

  /**
   * 渲染右栏的基本属性。
   * @param {object|null} model VoxelModel（docs/STATUS-MODEL.md §4）
   * @param {object} [fileMeta] { name, sizeBytes, source, lastModified }
   */
  renderFileInfo(model, fileMeta = {}) {
    const meta = (model && model.meta) || {};
    const fm = fileMeta && typeof fileMeta === 'object' ? fileMeta : {};
    const size = model && model.size ? model.size : null;
    const stats = (model && model.stats) || null;
    const regions = model && Array.isArray(model.regions) ? model.regions : [];

    const name = firstText(fm.name, model && model.name, '未命名投影');
    this._setMeta('file-name', name, name);

    const sizeBytes = Number(fm.sizeBytes);
    if (Number.isFinite(sizeBytes) && sizeBytes >= 0) {
      this._setMeta('file-bytes', bytes(sizeBytes), `${number(sizeBytes)} 字节`);
    } else {
      this._setMeta('file-bytes', '—', '');
    }

    if (size) {
      const sx = toInt(size.x, 0);
      const sy = toInt(size.y, 0);
      const sz = toInt(size.z, 0);
      this._setMeta('file-size', `${sx} × ${sy} × ${sz}`, '宽 × 高 × 长（单位：方块）');
    } else {
      this._setMeta('file-size', '—', '');
    }

    if (stats) {
      const tip = `体积 ${number(stats.volume)}，其中空气 ${number(stats.airBlocks)}`;
      this._setMeta('block-total', number(stats.totalBlocks), tip);
    } else {
      this._setMeta('block-total', '—', '');
    }

    if (regions.length) {
      const names = regions.map((r) => (r && r.name) || '未命名').join('、');
      this._setMeta('region-total', String(regions.length), truncate(names, 200));
    } else {
      this._setMeta('region-total', '—', '');
    }

    const version = versionLabel(meta);
    this._setMeta('mc-version', version.text, version.title);

    // 作者 / 描述在 HTML 里没有预留节点，有值时才插进去，没值就删掉，避免留空行
    this._setExtraMeta('file-author', '作者', firstText(meta.author));
    this._setExtraMeta('file-desc', '描述', firstText(meta.description));

    this._renderSourceBadge(fm);

    // 只要渲染过真实模型，截图/重置就该可用；外部只调 render* 时也不会漏掉
    this.setReady(!!model);
    return this;
  }

  _setMeta(role, text, title) {
    const el = this._el(role);
    if (!el) return;
    setText(el, text);
    if (title) el.setAttribute('title', title);
    else el.removeAttribute('title');
  }

  _setExtraMeta(role, label, value) {
    const nameEl = this._el('file-name');
    const dl = nameEl && (nameEl.closest ? nameEl.closest('dl') : null);
    if (!dl) return;

    let dd = dl.querySelector(`dd[data-role="${role}"]`);
    if (!value) {
      if (dd) {
        const dt = dd.previousElementSibling;
        if (dt && dt.tagName === 'DT') dt.remove();
        dd.remove();
      }
      return;
    }
    if (!dd) {
      const dt = h('dt', { class: 'viewer-meta__key', text: label });
      dd = h('dd', { class: 'viewer-meta__value', 'data-role': role });
      dl.appendChild(dt);
      dl.appendChild(dd);
    }
    setText(dd, value);
    dd.setAttribute('title', value);
  }

  _renderSourceBadge(fileMeta) {
    const badge = this._el('source-badge');
    if (!badge) return;
    const label = SOURCE_LABELS[String(fileMeta.source || '').toLowerCase()];
    if (!label) { hide(badge); return; }
    setText(badge, label);
    badge.setAttribute('title', `数据来源：${label}`);
    show(badge);
  }

  /* ====================================================================== */
  /* 方块统计                                                               */
  /* ====================================================================== */

  /**
   * 色块 + 名称 + 数量 + 占比条。
   * @param {object|null} model
   * @param {{limit?: number}} [options] limit 默认 30，超出部分折叠
   */
  renderBlockStats(model, options = {}) {
    const list = this._el('block-stats');
    const head = this._el('block-stats-head');
    const empty = this._el('block-stats-empty');
    const kinds = this._el('block-kinds');
    if (!list) return this;

    // 换模型时收起折叠状态，否则上一个文件的「展开」会莫名其妙带到新文件
    if (model !== this._statsModel) {
      this._statsModel = model;
      this._expanded = false;
    }

    const stats = model && model.stats ? model.stats : null;
    const byBlock = stats && Array.isArray(stats.byBlock) ? stats.byBlock : [];
    const total = stats ? Number(stats.totalBlocks) || 0 : 0;
    const limit = toInt(options && options.limit, DEFAULT_BLOCK_LIMIT) > 0
      ? toInt(options.limit, DEFAULT_BLOCK_LIMIT)
      : DEFAULT_BLOCK_LIMIT;

    if (!byBlock.length) {
      clear(list);
      hide(list);
      if (head) hide(head);
      if (empty) show(empty);
      if (kinds) setText(kinds, '—');
      if (this._statsToggle) hide(this._statsToggle);
      return this;
    }

    const cap = this._expanded ? byBlock.length : Math.min(limit, byBlock.length);
    const frag = document.createDocumentFragment();
    for (let i = 0; i < cap; i++) frag.appendChild(this._buildBlockRow(byBlock[i], total));

    clear(list);
    list.appendChild(frag);
    show(list);
    if (head) show(head);
    if (empty) hide(empty);

    if (kinds) {
      const totalKinds = toInt(stats.blockTypes, byBlock.length);
      const truncated = !!stats.byBlockTruncated;
      setText(kinds, truncated ? `${totalKinds} 种（仅统计前 ${byBlock.length}）` : `${totalKinds} 种`);
    }

    const toggle = this._ensureStatsToggle();
    if (toggle) {
      if (byBlock.length > limit) {
        setText(toggle, this._expanded ? '收起' : `显示全部 ${byBlock.length} 种`);
        toggle.setAttribute('aria-expanded', this._expanded ? 'true' : 'false');
        show(toggle);
      } else {
        hide(toggle);
      }
    }
    return this;
  }

  _buildBlockRow(row, total) {
    const count = toInt(row && row.count, 0);
    const name = firstText(row && row.name, 'unknown');
    const ratio = total > 0 ? count / total : 0;
    const pctText = percentText(ratio);

    let color = '';
    try { color = colorForBlock(name, 'hex'); } catch { /* 取色失败就交给 CSS 兜底 */ }

    // 自定义属性只能走 style 字符串：Object.assign 到 CSSStyleDeclaration 不认 --x
    const style = `--ratio:${(ratio * 100).toFixed(2)}${color ? `;--swatch:${color}` : ''}`;

    return h('li', {
      class: 'block-stat',
      tabindex: '0',
      style,
      title: `${name} · ${number(count)} 个 · ${pctText}`,
    }, [
      h('span', { class: 'block-stat__fill', 'aria-hidden': 'true' }),
      h('span', { class: 'block-stat__swatch', 'aria-hidden': 'true' }),
      h('span', { class: 'block-stat__name', text: name }),
      h('span', { class: 'block-stat__count', text: number(count) }),
      h('span', { class: 'block-stat__pct', text: pctText }),
    ]);
  }

  _ensureStatsToggle() {
    if (this._statsToggle) return this._statsToggle;
    const list = this._el('block-stats');
    if (!list || !list.parentNode) return null;

    const btn = h('button', {
      type: 'button',
      class: 'btn btn-sm btn-ghost',
      'data-role': 'block-stats-toggle',
      'aria-expanded': 'false',
      hidden: true,
    });
    btn.addEventListener('click', () => {
      this._expanded = !this._expanded;
      this.renderBlockStats(this._model());
    });
    list.parentNode.insertBefore(btn, list.nextSibling);
    this._statsToggle = btn;
    return btn;
  }

  /* ====================================================================== */
  /* 每层柱状图                                                             */
  /* ====================================================================== */

  /**
   * 每层方块数柱状图。点某一层 → 只显示该层。
   * @param {object|null} model
   * @param {{onPick?: (layer: number) => void}} [options]
   */
  renderLayerHistogram(model, options = {}) {
    const chart = this._el('histogram-chart');
    const empty = this._el('histogram-empty');
    const axis = this._el('histogram-axis');
    if (!chart) return this;

    this._tip = this._el('histogram-tip');
    this._pickHandler = options && typeof options.onPick === 'function' ? options.onPick : null;

    const stats = model && model.stats ? model.stats : null;
    const byLayer = stats && Array.isArray(stats.byLayer) ? stats.byLayer : [];
    const totalLayers = byLayer.length;

    // 只清柱子，tip 是 HTML 里的常驻节点，一起清掉就再也找不回来了
    for (const child of Array.from(chart.children)) {
      if (child !== this._tip) child.remove();
    }
    this._bars = [];
    this._layerCounts = byLayer;

    const totalLabel = this._el('layer-total');
    if (!totalLayers) {
      if (totalLabel) setText(totalLabel, '—');
      hide(chart);
      if (axis) hide(axis);
      if (empty) show(empty);
      return this;
    }

    let maxCount = 0;
    for (let i = 0; i < totalLayers; i++) {
      const v = Number(byLayer[i]) || 0;
      if (v > maxCount) maxCount = v;
    }

    const dense = totalLayers > DENSE_LAYER_COUNT;
    chart.style.gap = dense ? '0' : '';

    const frag = document.createDocumentFragment();
    for (let y = 0; y < totalLayers; y++) {
      const count = Number(byLayer[y]) || 0;
      const height = maxCount > 0 ? (count / maxCount) * 100 : 0;
      const bar = h('div', {
        class: `layer-histogram__bar${count === 0 ? ' is-empty' : ''}`,
        // 层数很多时 2px 的最小宽度会把面板撑爆，改用 0 让它按可用宽度均分
        style: `--bar-height:${height.toFixed(2)}%${dense ? ';min-width:0' : ''}`,
        role: 'button',
        // 384 个柱子全进 Tab 序列会毁掉键盘体验，用漫游 tabindex：整组只有一个 Tab 停靠点
        tabindex: y === 0 ? '0' : '-1',
        dataset: { layer: String(y) },
        'aria-pressed': 'false',
        'aria-label': `第 ${y} 层，${number(count)} 个方块`,
      });
      this._bars.push(bar);
      frag.appendChild(bar);
    }
    chart.appendChild(frag);

    show(chart);
    if (empty) hide(empty);
    if (axis) {
      const minLabel = this._el('histogram-axis-min');
      const maxLabel = this._el('histogram-axis-max');
      if (minLabel) setText(minLabel, 'Y 0');
      if (maxLabel) setText(maxLabel, `Y ${totalLayers - 1}`);
      show(axis);
    }
    if (totalLabel) setText(totalLabel, `${totalLayers} 层`);

    // 新柱子要继承当前滑块区间，否则「已排除的层」会重新变亮
    if (this.layerSlider) {
      const { min, max } = this.layerSlider.getRange();
      this._markRange(min, max);
    }
    return this;
  }

  _onBarKeyDown(event, bar) {
    const bars = this._bars;
    if (!bars.length) return;
    const index = bars.indexOf(bar);
    if (index < 0) return;

    let target = -1;
    switch (event.key) {
      case 'ArrowRight':
      case 'ArrowDown':
        target = Math.min(bars.length - 1, index + 1);
        break;
      case 'ArrowLeft':
      case 'ArrowUp':
        target = Math.max(0, index - 1);
        break;
      case 'Home':
        target = 0;
        break;
      case 'End':
        target = bars.length - 1;
        break;
      case 'Enter':
      case ' ':
      case 'Spacebar':
        event.preventDefault();
        this._pickLayer(this._layerOf(bar));
        return;
      default:
        return;
    }
    event.preventDefault();
    this._focusBar(target);
  }

  /** 柱子的层号：优先读 dataset，读不到再退回属性，最后用本次渲染的柱序兜底 */
  _layerOf(bar) {
    if (!bar) return -1;
    const direct = toInt(bar.dataset && bar.dataset.layer, NaN);
    if (Number.isFinite(direct)) return direct;
    const attr = toInt(bar.getAttribute ? bar.getAttribute('data-layer') : NaN, NaN);
    if (Number.isFinite(attr)) return attr;
    return this._bars.indexOf(bar);
  }

  _focusBar(index) {    const bars = this._bars;
    if (!bars.length) return;
    const i = clamp(toInt(index, 0), 0, bars.length - 1);
    for (let k = 0; k < bars.length; k++) bars[k].tabIndex = k === i ? 0 : -1;
    try { bars[i].focus({ preventScroll: true }); } catch { bars[i].focus(); }
  }

  _pickLayer(layer) {
    if (!Number.isFinite(layer) || layer < 0 || layer >= this._bars.length) return;
    for (let i = 0; i < this._bars.length; i++) {
      const active = i === layer;
      this._bars[i].classList.toggle('is-active', active);
      this._bars[i].setAttribute('aria-pressed', active ? 'true' : 'false');
    }

    const handler = this._pickHandler
      || (typeof this.options.onPickLayer === 'function' ? this.options.onPickLayer : null);

    if (typeof handler === 'function') {
      try { handler(layer); } catch (err) {
        console.error('[panel] onPickLayer 回调抛错', err);
      }
      // 外部既然只显示这一层，滑块也要跟着收成单层，否则界面和画面对不上。
      // 这里不触发 onLayerRange：真正的动作已经通过 onPickLayer 传达，重复回调会让外部渲染两次。
      this.setLayerRange(layer, layer);
    }
    this.announce(`只显示第 ${layer} 层`);
  }

  _showTip(bar) {
    const tip = this._tip;
    if (!tip || !bar) return;
    const layer = this._layerOf(bar);
    if (layer < 0) return;
    const count = Number(this._layerCounts[layer]) || 0;
    const n = this._bars.length || 1;
    setText(tip, `Y ${layer} · ${number(count)} 方块`);
    tip.style.setProperty('--tip-x', (((layer + 0.5) / n) * 100).toFixed(2));
    tip.hidden = false;
  }

  _hideTip() {
    if (this._tip) this._tip.hidden = true;
  }

  /** 把滑块区间映射到柱子上：区间外的层变淡，保留形状以便看清分布 */
  _markRange(min, max) {
    if (!this._bars.length) return;
    const lo = toInt(min, 0);
    const hi = toInt(max, this._bars.length - 1);
    for (let i = 0; i < this._bars.length; i++) {
      this._bars[i].classList.toggle('is-out-of-range', i < lo || i > hi);
    }
  }

  /* ====================================================================== */
  /* 层范围                                                                 */
  /* ====================================================================== */

  _onLayerRange(min, max) {
    this._markRange(min, max);
    if (typeof this.options.onLayerRange === 'function') {
      try { this.options.onLayerRange(min, max); } catch (err) {
        console.error('[panel] onLayerRange 回调抛错', err);
      }
    }
  }

  /** 外部（如「只看一层」按钮）设定区间；不会触发 onLayerRange */
  setLayerRange(min, max) {
    if (!this.layerSlider) return this;
    const { total } = this.layerSlider.getRange();
    this.layerSlider.setRange(min, max, total);
    this._markRange(min, max);
    return this;
  }

  getLayerRange() {
    return this.layerSlider ? this.layerSlider.getRange() : { min: 0, max: 0, total: 0 };
  }

  /* ====================================================================== */
  /* 整体状态                                                               */
  /* ====================================================================== */

  /**
   * 一次性渲染整份模型：属性 + 统计 + 柱状图 + 滑块范围。
   * @param {object|null} model
   * @param {object} [fileMeta]
   */
  setModel(model, fileMeta = {}) {
    if (!model) { this.clear(); return this; }

    this._lastModel = model;
    this._lastFileMeta = fileMeta && typeof fileMeta === 'object' ? fileMeta : {};

    const layers = model.stats && Array.isArray(model.stats.byLayer) ? model.stats.byLayer.length : 0;

    this.renderFileInfo(model, fileMeta);
    this.renderBlockStats(model);
    this.renderLayerHistogram(model);

    if (this.layerSlider) this.layerSlider.setRange(0, Math.max(0, layers - 1), layers);
    this._markRange(0, Math.max(0, layers - 1));
    this.setReady(true);
    return this;
  }

  /** 回到「未载入」空状态（解析失败、用户清空文件时用） */
  clear() {
    this._lastModel = null;
    this._lastFileMeta = null;
    this._statsModel = null;
    this._expanded = false;

    this._setMeta('file-name', '未载入', '');
    this._setMeta('file-bytes', '—', '');
    this._setMeta('file-size', '—', '');
    this._setMeta('block-total', '—', '');
    this._setMeta('region-total', '—', '');
    this._setMeta('mc-version', '—', '');
    this._setExtraMeta('file-author', '作者', '');
    this._setExtraMeta('file-desc', '描述', '');
    this._renderSourceBadge({});

    this.renderBlockStats(null);
    this.renderLayerHistogram(null);
    if (this.layerSlider) this.layerSlider.setRange(0, 0, 0);
    this.setReady(false);
    return this;
  }

  /**
   * 工具栏可用态。没有模型时截图/重置/层范围都点不动，
   * 视角与显示选项仍然可用——它们对下一次载入同样生效。
   */
  setReady(ready) {
    this._ready = !!ready;
    for (const btn of [this._shotBtn, this._resetBtn, this._exportBtn]) {
      if (btn) btn.disabled = !this._ready;
    }
    if (this.layerSlider) this.layerSlider.setEnabled(this._ready);
    return this;
  }

  /* ====================================================================== */
  /* 抽屉（<1024px 的贴边面板）                                              */
  /* ====================================================================== */

  /**
   * 开/关侧边抽屉。viewer.css 认 data-open / is-open 两套写法，这里都写上，
   * 免得样式改了一处就失灵。
   * @param {'toolbar'|'info'} side
   * @param {boolean} open
   */
  setDrawer(side, open) {
    const isLeft = side !== 'info';
    const panel = this.root.querySelector(isLeft ? '[data-role="toolbar"]' : '[data-role="info-panel"]');
    if (!panel) return this;

    const value = open ? 'true' : 'false';
    panel.dataset.open = value;
    panel.classList.toggle('is-open', !!open);

    const shell = panel.closest ? panel.closest('[data-role="viewer-shell"]') : null;
    if (shell) {
      shell.classList.toggle(isLeft ? 'is-toolbar-open' : 'is-info-open', !!open);
    }

    const toggle = this.root.querySelector(`[data-role="${isLeft ? 'toggle-toolbar' : 'toggle-info'}"]`);
    if (toggle) toggle.setAttribute('aria-expanded', value);

    this._syncScrim();
    return this;
  }

  toggleDrawer(side) {
    const isLeft = side !== 'info';
    const panel = this.root.querySelector(isLeft ? '[data-role="toolbar"]' : '[data-role="info-panel"]');
    const open = !(panel && panel.dataset.open === 'true');
    return this.setDrawer(isLeft ? 'toolbar' : 'info', open);
  }

  closeDrawers() {
    this.setDrawer('toolbar', false);
    this.setDrawer('info', false);
    return this;
  }

  /** 任一侧打开就显示遮罩；两侧都关就收掉 */
  _syncScrim() {
    const scrim = this.root.querySelector('[data-role="scrim"]');
    if (!scrim) return;
    const toolbar = this.root.querySelector('[data-role="toolbar"]');
    const info = this.root.querySelector('[data-role="info-panel"]');
    const anyOpen = (toolbar && toolbar.dataset.open === 'true') || (info && info.dataset.open === 'true');
    scrim.dataset.open = anyOpen ? 'true' : 'false';
    scrim.classList.toggle('is-open', !!anyOpen);
  }

  /* ====================================================================== */
  /* 播报 / 提示                                                            */
  /* ====================================================================== */

  /** 只给朗读器：视觉上已有反馈时用它补充，不打扰视力用户 */
  announce(message) {
    if (!this._status) return;
    const text = String(message || '');
    if (!text) return;
    // 先清空再写入，同一句话连续出现两次也能重新播报
    this._status.textContent = '';
    if (this._announceTimer) clearTimeout(this._announceTimer);
    this._announceTimer = setTimeout(() => {
      this._announceTimer = 0;
      if (this._status) this._status.textContent = text;
    }, 30);
  }

  /** 可见提示：走全局 Toast，同时保证朗读器也能听到 */
  _notice(message, type = 'info') {
    const text = String(message || '');
    if (!text) return;
    this.announce(text);
    bus.emit(EVT.TOAST, { type, message: text });
    if (typeof this.options.onNotice === 'function') {
      try { this.options.onNotice(text, type); } catch (err) {
        console.error('[panel] onNotice 回调抛错', err);
      }
    }
  }
}

export default ViewerUI;
