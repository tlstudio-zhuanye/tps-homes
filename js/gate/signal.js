// @module gate/fingerprint
// @depends core/storage,core/utils,core/log
//
// 浏览器指纹采集：把一组「弱信号」规范化成稳定字符串后做 SHA-256，得到 64 位 hex。
//
// 设计取舍（为什么这么做）：
//  1. 闸机的 key 与指纹绑定，服务端只比对 hash，所以这里的目标是「同一台机器尽量恒定」，
//     而不是「全局唯一」。因此每一项都做了降噪（取整 / toFixed / 排序 / 只存摘要），
//     避免同一台机器两次采集得到不同 hash 而触发 FINGERPRINT_MISMATCH。
//  2. 任何一项失败只把该字段置 null 并把 stable 置 false，绝不让整次采集失败：
//     隐私模式、无 WebGL、无手势等场景非常常见，闸机不能因此卡死。
//  3. 采集按段切分，段间 await 让出主线程，避免首屏绘制被阻塞。
//  4. 结果缓存 24h。AudioContext 依赖用户手势，若每次重采，hash 会在「手势前后」漂移，
//     缓存让同一台机器在 TTL 内 hash 恒定（详见 collectAudio 的注释）。

import { get as storageGet, set as storageSet, remove as storageRemove } from '../core/storage.js';
import { sha256Hex, sleep } from '../core/utils.js';
import { log } from '../core/log.js';

/** 采集算法版本。改动任何采集项都必须 +1，否则缓存里的旧 hash 会和新算法混在一起。 */
export const FP_VERSION = 1;

const CACHE_KEY = 'fp';
const CACHE_TTL_MS = 24 * 60 * 60 * 1000;
const HASH_RE = /^[0-9a-f]{64}$/;

/** Canvas 指纹画布尺寸：足够放下阴影+渐变+多种字体，又小到 toDataURL 只要几毫秒 */
const CANVAS_W = 320;
const CANVAS_H = 90;

/** 音频探测参数 */
const AUDIO_TONE_HZ = 10000;         // 高频三角波，人耳几乎听不到（且下面整条链路被静音）
const AUDIO_RESUME_TIMEOUT_MS = 300; // 自动播放策略下 resume() 可能永不 resolve
const AUDIO_SETTLE_MS = 100;         // 等分析器攒够采样帧

/** 字体探测候选（中英混合，>= 20 个）。名字必须能作为 CSS font-family 使用。 */
const FONT_CANDIDATES = Object.freeze([
  // 拉丁
  'Arial', 'Arial Black', 'Arial Narrow', 'Calibri', 'Cambria', 'Candara',
  'Comic Sans MS', 'Consolas', 'Courier New', 'Franklin Gothic Medium',
  'Garamond', 'Georgia', 'Helvetica', 'Helvetica Neue', 'Impact',
  'Lucida Console', 'Lucida Sans Unicode', 'Menlo', 'Monaco',
  'Palatino Linotype', 'Segoe UI', 'Tahoma', 'Times New Roman',
  'Trebuchet MS', 'Verdana', 'MS Gothic', 'MS PGothic',
  // 中日韩
  'Microsoft YaHei', 'Microsoft YaHei UI', 'Microsoft JhengHei', 'SimSun',
  'SimHei', 'NSimSun', 'KaiTi', 'FangSong', 'DengXian', 'YouYuan', 'LiSu',
  'STHeiti', 'STKaiti', 'STSong', 'PingFang SC', 'Hiragino Sans GB',
  'Source Han Sans SC', 'Noto Sans CJK SC', 'WenQuanYi Micro Hei',
]);

/** 字体探测用的取样字符串：拉丁 + CJK 混排，能同时区分两类字体的字形宽度 */
const FONT_PROBE_TEXT = 'mmmmmmmmmmlli1|WwQ@# 汉字测试国国国国';

const GESTURE_EVENTS = Object.freeze(['pointerdown', 'keydown', 'touchstart', 'click']);

// ---------------------------------------------------------------------------
// 模块内状态
// ---------------------------------------------------------------------------

const fps = {
  /** @type {null | ReturnType<typeof makeFingerprint>} */
  cached: null,
  /** @type {null | Promise<any>} */
  inflight: null,
  /** resetFingerprint 递增；用来丢弃重置前发起、重置后才完成的采集结果 */
  generation: 0,
};

let gestureSeen = false;
let gestureBound = false;
/** @type {null | (() => void)} */
let gestureHandler = null;

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function errorMessage(e) {
  if (e == null) return 'unknown';
  if (typeof e === 'string') return e.slice(0, 120);
  const msg = typeof e.message === 'string' ? e.message : String(e);
  return msg.slice(0, 120) || (e.name ? String(e.name) : 'unknown');
}

function toInt(v) {
  return Number.isFinite(v) ? Math.round(v) : null;
}

function toNum(v, digits = 3) {
  if (!Number.isFinite(v)) return null;
  return Number(v.toFixed(digits));
}

/** 同步采集项的统一包装：失败只登记，不抛出 */
function safeGet(label, fn, errors) {
  try {
    const v = fn();
    return v === undefined ? null : v;
  } catch (e) {
    errors.push({ key: label, message: errorMessage(e) });
    return null;
  }
}

/** 异步采集项的统一包装：失败只登记，不抛出 */
async function safeAsync(label, fn, errors) {
  try {
    const v = await fn();
    return v === undefined ? null : v;
  } catch (e) {
    errors.push({ key: label, message: errorMessage(e) });
    return null;
  }
}

/**
 * 让出主线程。
 * 用 MessageChannel 而不是 setTimeout：定时器在后台标签页会被钳到 1s，
 * 而消息通道是普通宏任务，浏览器可以在它之间插入绘制与输入处理。
 */
function yieldToMain() {
  return new Promise((resolve) => {
    const sch = typeof globalThis.scheduler === 'object' && globalThis.scheduler ? globalThis.scheduler : null;
    if (sch && typeof sch.yield === 'function') {
      try {
        sch.yield().then(resolve, resolve);
        return;
      } catch { /* 退回消息通道 */ }
    }
    if (typeof MessageChannel === 'function') {
      const ch = new MessageChannel();
      ch.port1.onmessage = () => {
        try { ch.port1.close(); } catch { /* noop */ }
        resolve();
      };
      ch.port2.postMessage(0);
      return;
    }
    setTimeout(resolve, 0);
  });
}

/**
 * 稳定序列化：对象 key 递归排序、跳过 undefined、非有限数变 null。
 * 这是 hash 可复现的前提——对象字面量的 key 顺序在两次运行之间并不保证一致。
 */
function stableStringify(value) {
  if (value === null || value === undefined) return 'null';
  const t = typeof value;
  if (t === 'number') return Number.isFinite(value) ? String(value) : 'null';
  if (t === 'boolean') return value ? 'true' : 'false';
  if (t === 'string') return JSON.stringify(value);
  if (t === 'bigint') return JSON.stringify(String(value));
  if (Array.isArray(value)) return `[${value.map(stableStringify).join(',')}]`;
  if (t === 'object') {
    const keys = Object.keys(value).filter((k) => value[k] !== undefined).sort();
    return `{${keys.map((k) => `${JSON.stringify(k)}:${stableStringify(value[k])}`).join(',')}}`;
  }
  return 'null'; // function / symbol 之类不可序列化
}

// ---------------------------------------------------------------------------
// SHA-256 兜底实现
// ---------------------------------------------------------------------------
//
// 为什么需要它：crypto.subtle 只在安全上下文（https / localhost）可用。
// 内网 http 调试、file:// 直接打开页面时 crypto.subtle 是 undefined，
// 此时若没有兜底，整个闸机会因为算不出 hash 而彻底不可用。

const SHA256_K = new Uint32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

function rotr(x, n) {
  return ((x >>> n) | (x << (32 - n))) >>> 0;
}

/** 纯 JS SHA-256（UTF-8 字符串 → 64 位小写 hex） */
function sha256HexFallback(text) {
  const bytes = new TextEncoder().encode(String(text));
  const bitLen = bytes.length * 8;
  // 补 0x80 + 若干 0 + 8 字节大端长度，凑成 64 字节整数倍
  const total = ((bytes.length + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(total);
  buf.set(bytes);
  buf[bytes.length] = 0x80;
  const view = new DataView(buf.buffer);
  view.setUint32(total - 8, Math.floor(bitLen / 4294967296));
  view.setUint32(total - 4, bitLen >>> 0);

  const w = new Uint32Array(64);
  const h = new Uint32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);

  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) w[i] = view.getUint32(off + i * 4);
    for (let i = 16; i < 64; i++) {
      const x = w[i - 15];
      const y = w[i - 2];
      const s0 = (rotr(x, 7) ^ rotr(x, 18) ^ (x >>> 3)) >>> 0;
      const s1 = (rotr(y, 17) ^ rotr(y, 19) ^ (y >>> 10)) >>> 0;
      w[i] = (w[i - 16] + s0 + w[i - 7] + s1) >>> 0;
    }
    let a = h[0], b = h[1], c = h[2], d = h[3], e = h[4], f = h[5], g = h[6], hh = h[7];
    for (let i = 0; i < 64; i++) {
      const S1 = (rotr(e, 6) ^ rotr(e, 11) ^ rotr(e, 25)) >>> 0;
      const ch = ((e & f) ^ (~e & g)) >>> 0;
      const t1 = (hh + S1 + ch + SHA256_K[i] + w[i]) >>> 0;
      const S0 = (rotr(a, 2) ^ rotr(a, 13) ^ rotr(a, 22)) >>> 0;
      const maj = ((a & b) ^ (a & c) ^ (b & c)) >>> 0;
      const t2 = (S0 + maj) >>> 0;
      hh = g; g = f; f = e; e = (d + t1) >>> 0;
      d = c; c = b; b = a; a = (t1 + t2) >>> 0;
    }
    h[0] = (h[0] + a) >>> 0;
    h[1] = (h[1] + b) >>> 0;
    h[2] = (h[2] + c) >>> 0;
    h[3] = (h[3] + d) >>> 0;
    h[4] = (h[4] + e) >>> 0;
    h[5] = (h[5] + f) >>> 0;
    h[6] = (h[6] + g) >>> 0;
    h[7] = (h[7] + hh) >>> 0;
  }

  let hex = '';
  for (let i = 0; i < 8; i++) hex += h[i].toString(16).padStart(8, '0');
  return hex;
}

/** 优先 WebCrypto，失败（非安全上下文 / 被策略禁用）再走纯 JS 实现 */
async function digestHex(text) {
  try {
    const hex = await sha256Hex(text);
    if (typeof hex === 'string' && HASH_RE.test(hex)) return hex;
  } catch { /* 落到下面的兜底 */ }
  return sha256HexFallback(text);
}

// ---------------------------------------------------------------------------
// 各采集项
// ---------------------------------------------------------------------------

/** navigator 上的标量项。每一项单独 try/catch，互不牵连。 */
function collectBasic(errors) {
  const nav = typeof navigator === 'undefined' ? null : navigator;
  if (!nav) {
    errors.push({ key: 'navigator', message: '当前环境没有 navigator' });
    return {
      userAgent: null, platform: null, languages: null, hardwareConcurrency: null,
      deviceMemory: null, touch: null, cookies: null, doNotTrack: null,
      pdfViewerEnabled: null, plugins: null,
    };
  }
  const win = typeof window === 'undefined' ? null : window;

  return {
    userAgent: safeGet('userAgent', () => String(nav.userAgent ?? ''), errors),
    platform: safeGet('platform', () => String(nav.platform ?? ''), errors),
    languages: safeGet('languages', () => {
      if (Array.isArray(nav.languages) && nav.languages.length) return nav.languages.join(',');
      return String(nav.language ?? '');
    }, errors),
    hardwareConcurrency: safeGet('hardwareConcurrency', () => toInt(nav.hardwareConcurrency), errors),
    deviceMemory: safeGet('deviceMemory', () => toNum(nav.deviceMemory, 2), errors),
    touch: safeGet('touch', () => ({
      supported: win ? 'ontouchstart' in win : false,
      maxTouchPoints: toInt(nav.maxTouchPoints) ?? 0,
    }), errors),
    cookies: safeGet('cookies', () => (typeof nav.cookieEnabled === 'boolean' ? nav.cookieEnabled : null), errors),
    doNotTrack: safeGet('doNotTrack', () => {
      const d = nav.doNotTrack ?? (win ? win.doNotTrack : null) ?? nav.msDoNotTrack;
      return d == null ? null : String(d);
    }, errors),
    pdfViewerEnabled: safeGet('pdfViewerEnabled',
      () => (typeof nav.pdfViewerEnabled === 'boolean' ? nav.pdfViewerEnabled : null), errors),
    // plugins 已被废弃，但仍在所有主流浏览器里可读，是廉价的一点点熵
    plugins: safeGet('plugins', () => (nav.plugins ? nav.plugins.length : 0), errors),
  };
}

function collectScreen() {
  if (typeof window === 'undefined' || !window.screen) throw new Error('screen 不可用');
  const s = window.screen;
  return {
    width: toInt(s.width),
    height: toInt(s.height),
    colorDepth: toInt(s.colorDepth),
    pixelRatio: toNum(window.devicePixelRatio, 3),
    availWidth: toInt(s.availWidth),
    availHeight: toInt(s.availHeight),
  };
}

/**
 * Canvas 2D 指纹：渐变 + 阴影 + 三种字体 + 弧线，放大各平台字形/抗锯齿差异。
 * 只把 dataURL 的摘要写进 components——原始 PNG 有几十 KB，塞进缓存会把 localStorage 撑爆。
 *
 * 注意：下面这些颜色字面量是「画到像素里的指纹源数据」，不是界面样式，
 * 不适用 tokens.css 的 var(--x) 约束。
 */
async function collectCanvas() {
  if (typeof document === 'undefined') throw new Error('document 不可用');
  const canvas = document.createElement('canvas');
  canvas.width = CANVAS_W;
  canvas.height = CANVAS_H;
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D 上下文不可用');

  const grad = ctx.createLinearGradient(0, 0, CANVAS_W, CANVAS_H);
  grad.addColorStop(0, '#2563eb');
  grad.addColorStop(0.45, '#f59e0b');
  grad.addColorStop(1, '#16a34a');
  ctx.fillStyle = grad;
  ctx.fillRect(0, 0, CANVAS_W, CANVAS_H);

  ctx.shadowColor = 'rgba(0, 0, 0, 0.72)';
  ctx.shadowBlur = 6;
  ctx.shadowOffsetX = 3;
  ctx.shadowOffsetY = 4;
  ctx.textBaseline = 'alphabetic';
  ctx.fillStyle = '#ffffff';

  ctx.font = '600 18px "Arial", sans-serif';
  ctx.fillText('XINGHE 指纹 0123456789', 8, 26);

  ctx.font = 'italic 16px "Times New Roman", serif';
  ctx.fillText('初域·零刻 𝄞 A@#$%^&*()', 8, 52);

  ctx.font = '14px "Courier New", monospace';
  ctx.fillText('{}|~`<>?/\\ 汉字测试', 8, 74);

  ctx.shadowBlur = 0;
  ctx.strokeStyle = 'rgba(255, 255, 255, 0.55)';
  ctx.lineWidth = 1.5;
  ctx.beginPath();
  ctx.arc(284, 45, 22, 0, Math.PI * 2);
  ctx.stroke();

  // 混合模式再叠一层，进一步放大合成器差异
  ctx.globalCompositeOperation = 'multiply';
  ctx.fillStyle = 'rgba(37, 99, 235, 0.35)';
  ctx.fillRect(220, 6, 90, 26);
  ctx.globalCompositeOperation = 'source-over';

  const dataUrl = canvas.toDataURL('image/png');
  return {
    hash: await digestHex(dataUrl),
    bytes: dataUrl.length,
  };
}

/** WebGL：优先 WEBGL_debug_renderer_info（真实显卡串），拿不到就退到 VERSION。 */
function collectWebgl() {
  if (typeof document === 'undefined') throw new Error('document 不可用');
  const canvas = document.createElement('canvas');
  canvas.width = 1;
  canvas.height = 1;

  let gl = null;
  try { gl = canvas.getContext('webgl') || canvas.getContext('experimental-webgl'); } catch { gl = null; }
  if (!gl) {
    try { gl = canvas.getContext('webgl2'); } catch { gl = null; }
  }
  if (!gl) throw new Error('WebGL 不可用');

  try {
    let vendor = '';
    let renderer = '';
    let unmasked = false;

    const ext = gl.getExtension('WEBGL_debug_renderer_info');
    if (ext) {
      try {
        vendor = String(gl.getParameter(ext.UNMASKED_VENDOR_WEBGL) ?? '');
        renderer = String(gl.getParameter(ext.UNMASKED_RENDERER_WEBGL) ?? '');
        unmasked = !!(vendor || renderer);
      } catch { unmasked = false; }
    }
    if (!unmasked) {
      // 隐私模式 / 被浏览器屏蔽时退回普通参数
      try { vendor = String(gl.getParameter(gl.VENDOR) ?? ''); } catch { vendor = ''; }
      try { renderer = String(gl.getParameter(gl.RENDERER) ?? ''); } catch { renderer = ''; }
    }

    let version = '';
    try { version = String(gl.getParameter(gl.VERSION) ?? ''); } catch { version = ''; }

    let maxTexture = null;
    try { maxTexture = toInt(gl.getParameter(gl.MAX_TEXTURE_SIZE)); } catch { maxTexture = null; }

    return { vendor, renderer, version, unmasked, maxTexture };
  } finally {
    // 主动释放：浏览器对同时存活的 WebGL 上下文有硬上限（通常 16 个），
    // 泄漏会让后续页面（尤其是投影预览）拿不到上下文。
    try {
      const lose = gl.getExtension('WEBGL_lose_context');
      if (lose && typeof lose.loseContext === 'function') lose.loseContext();
    } catch { /* noop */ }
  }
}

/**
 * 字体探测：逐个候选字体与三种基准字体比对 measureText 宽度。
 * 字体未安装时宽度会精确等于基准字体，因此「有差异」即视为已安装。
 * 结果排序，保证同一台机器两次采集得到同一个数组。
 */
function collectFonts() {
  if (typeof document === 'undefined') throw new Error('document 不可用');
  const canvas = document.createElement('canvas');
  const ctx = canvas.getContext('2d');
  if (!ctx) throw new Error('2D 上下文不可用');

  const size = 72;
  const baselines = ['monospace', 'serif', 'sans-serif'];
  const baseWidths = baselines.map((b) => {
    ctx.font = `${size}px ${b}`;
    return ctx.measureText(FONT_PROBE_TEXT).width;
  });

  const found = [];
  for (const name of FONT_CANDIDATES) {
    const quoted = `"${name}"`;
    let hit = false;
    for (let i = 0; i < baselines.length; i++) {
      ctx.font = `${size}px ${quoted}, ${baselines[i]}`;
      const width = ctx.measureText(FONT_PROBE_TEXT).width;
      if (Math.abs(width - baseWidths[i]) > 0.01) { hit = true; break; }
    }
    if (hit) found.push(name);
  }
  return found.sort();
}

/** Math 超越函数指纹：不同 JS 引擎的 libm 实现有可测差异。toPrecision(17) 保留完整尾数。 */
function collectMath() {
  const probes = [
    Math.sin(1), Math.cos(1), Math.tan(1), Math.acos(0.5), Math.asin(0.5),
    Math.atan(1), Math.atan2(1, 2), Math.exp(1), Math.log(2), Math.log10(10),
    Math.sqrt(2), Math.cbrt(3), Math.sinh(1), Math.tanh(1), Math.pow(2, 1 / 3),
    Math.E, Math.PI,
  ];
  return probes.map((n) => (Number.isFinite(n) ? n.toPrecision(17) : String(n))).join('|');
}

// ---------------------------------------------------------------------------
// 手势跟踪（AudioContext 的前置条件）
// ---------------------------------------------------------------------------

function hasUserActivation() {
  try {
    const ua = typeof navigator === 'undefined' ? null : navigator.userActivation;
    return !!(ua && ua.hasBeenActive === true);
  } catch { return false; }
}

/**
 * 只在需要音频探测时才挂全局监听，且命中一次就摘掉。
 * 不在这里创建 AudioContext——没有手势就创建，浏览器会在控制台刷警告，
 * 而且这个上下文对指纹毫无贡献（永远是 suspended）。
 */
function armGestureWatch() {
  if (gestureBound) return;
  if (typeof window === 'undefined' || typeof window.addEventListener !== 'function') return;
  gestureBound = true;
  gestureHandler = () => { gestureSeen = true; disarmGestureWatch(); };
  for (const ev of GESTURE_EVENTS) {
    try { window.addEventListener(ev, gestureHandler, { passive: true, capture: true }); } catch { /* noop */ }
  }
}

function disarmGestureWatch() {
  if (!gestureBound || !gestureHandler) return;
  const handler = gestureHandler;
  gestureBound = false;
  gestureHandler = null;
  if (typeof window === 'undefined' || typeof window.removeEventListener !== 'function') return;
  for (const ev of GESTURE_EVENTS) {
    try { window.removeEventListener(ev, handler, { capture: true }); } catch { /* noop */ }
  }
}

// ---------------------------------------------------------------------------
// 音频指纹
// ---------------------------------------------------------------------------

/**
 * OscillatorNode + DynamicsCompressor 的频域数据求和。
 *
 * 为什么要手势：自动播放策略下，没有用户交互时 AudioContext 一定是 suspended，
 * 图不跑，分析器读到的全是静音。这里不去硬闯策略（硬闯只会得到一堆 -Infinity，
 * 反而制造不稳定），而是直接标记 blocked 并把 stable 置 false，让上层知道少了一项。
 *
 * 为什么静音：振荡器经压缩器后接到一个 gain=0 的节点再进 destination。
 * AnalyserNode 在增益之前，读数完整，但用户听不到任何声音。
 */
async function collectAudio() {
  if (typeof window === 'undefined') throw new Error('window 不可用');
  const Ctor = window.AudioContext || window.webkitAudioContext;
  if (typeof Ctor !== 'function') return { status: 'unsupported' };

  armGestureWatch();
  if (!gestureSeen && !hasUserActivation()) {
    return { status: 'blocked', reason: 'no-gesture' };
  }

  let ctx = null;
  try {
    ctx = new Ctor();
  } catch {
    return { status: 'blocked', reason: 'ctor-failed' };
  }

  try {
    if (ctx.state === 'suspended') {
      try {
        await Promise.race([ctx.resume(), sleep(AUDIO_RESUME_TIMEOUT_MS)]);
      } catch { /* resume 被拒就按 blocked 处理 */ }
    }
    if (ctx.state !== 'running') return { status: 'blocked', reason: 'suspended' };

    const osc = ctx.createOscillator();
    osc.type = 'triangle';
    osc.frequency.value = AUDIO_TONE_HZ;

    const comp = ctx.createDynamicsCompressor();
    // 这组参数不是随便取的：阈值/拐点/压缩比会进入压缩器的内部状态，
    // 不同实现的浮点误差在这里被放大，正是我们想要的熵。
    if (comp.threshold) comp.threshold.value = -50;
    if (comp.knee) comp.knee.value = 40;
    if (comp.ratio) comp.ratio.value = 12;
    if (comp.attack) comp.attack.value = 0;
    if (comp.release) comp.release.value = 0.25;

    const analyser = ctx.createAnalyser();
    analyser.fftSize = 2048;
    analyser.smoothingTimeConstant = 0;

    const mute = ctx.createGain();
    mute.gain.value = 0;

    osc.connect(comp);
    comp.connect(analyser);
    analyser.connect(mute);
    mute.connect(ctx.destination);

    osc.start(0);
    await sleep(AUDIO_SETTLE_MS);

    const bins = new Float32Array(analyser.frequencyBinCount);
    analyser.getFloatFrequencyData(bins);

    let sum = 0;
    let finite = 0;
    for (let i = 0; i < bins.length; i++) {
      const v = bins[i];
      if (Number.isFinite(v)) { sum += Math.abs(v); finite++; }
    }

    try { osc.stop(0); } catch { /* 已经停了 */ }
    try { osc.disconnect(); comp.disconnect(); analyser.disconnect(); mute.disconnect(); } catch { /* noop */ }

    // 只保留 3 位小数：浮点末位在不同帧之间会抖，稳定性优先于分辨率
    return {
      status: 'ok',
      sum: Number(sum.toFixed(3)),
      bins: finite,
      sampleRate: toInt(ctx.sampleRate),
    };
  } finally {
    try { await ctx.close(); } catch { /* noop */ }
  }
}

// ---------------------------------------------------------------------------
// 结果对象 / 缓存
// ---------------------------------------------------------------------------

/**
 * 统一构造返回对象。
 * toString 返回 hash：调用方若误把 fp 拼进模板字符串，拿到的是 hash 而不是 "[object Object]"。
 */
function makeFingerprint(data) {
  const fp = {
    hash: data.hash,
    components: data.components,
    stable: data.stable === true,
    errors: Array.isArray(data.errors) ? data.errors : [],
    version: Number.isFinite(data.version) ? data.version : FP_VERSION,
    collectedAt: Number.isFinite(data.collectedAt) ? data.collectedAt : Date.now(),
    tookMs: Number.isFinite(data.tookMs) ? data.tookMs : 0,
  };
  Object.defineProperty(fp, 'toString', {
    value: () => fp.hash,
    enumerable: false,
    configurable: false,
    writable: false,
  });
  return Object.freeze(fp);
}

/** 校验从存储读回来的东西，形状不对或算法版本过期就当没有 */
function normalizeCached(raw) {
  if (!raw || typeof raw !== 'object') return null;
  if (raw.v !== FP_VERSION) return null;
  if (typeof raw.hash !== 'string' || !HASH_RE.test(raw.hash)) return null;
  if (!raw.components || typeof raw.components !== 'object' || Array.isArray(raw.components)) return null;
  return makeFingerprint({
    hash: raw.hash,
    components: raw.components,
    stable: raw.stable === true,
    errors: raw.errors,
    version: raw.v,
    collectedAt: raw.collectedAt,
    tookMs: raw.tookMs,
  });
}

function readCache() {
  if (fps.cached) return fps.cached;
  let raw = null;
  try { raw = storageGet(CACHE_KEY, null); } catch { raw = null; }
  const fp = normalizeCached(raw);
  if (!fp) {
    // 过期/损坏的条目顺手清掉，避免它一直占着存储
    if (raw) { try { storageRemove(CACHE_KEY); } catch { /* noop */ } }
    return null;
  }
  fps.cached = fp;
  return fp;
}

function writeCache(fp) {
  try {
    storageSet(CACHE_KEY, {
      v: fp.version,
      hash: fp.hash,
      components: fp.components,
      stable: fp.stable,
      errors: fp.errors,
      collectedAt: fp.collectedAt,
      tookMs: fp.tookMs,
    }, CACHE_TTL_MS);
  } catch (e) {
    // 存储写不进去（配额/隐私模式）不影响本次使用，内存里还有 fps.cached
    log.warn('指纹缓存写入失败', errorMessage(e));
  }
}

// ---------------------------------------------------------------------------
// 采集主流程
// ---------------------------------------------------------------------------

async function runCollect(options, generation) {
  const startedAt = Date.now();
  /** @type {Array<{key:string,message:string}>} */
  const errors = [];
  const components = { v: FP_VERSION };

  // —— 第一段：纯属性读取，微秒级 ——
  let basic = null;
  try {
    basic = collectBasic(errors);
  } catch (e) {
    errors.push({ key: 'basic', message: errorMessage(e) });
  }
  if (basic) Object.assign(components, basic);

  components.screen = safeGet('screen', collectScreen, errors);
  components.timezone = safeGet('timezone',
    () => String(Intl.DateTimeFormat().resolvedOptions().timeZone || ''), errors);
  components.timezoneOffset = safeGet('timezoneOffset', () => new Date().getTimezoneOffset(), errors);
  components.math = safeGet('math', collectMath, errors);

  // 让出主线程，首屏可以在这之后立刻绘制
  await yieldToMain();

  // —— 第二段：画布 / WebGL ——
  components.canvas = await safeAsync('canvas', collectCanvas, errors);
  components.webgl = safeGet('webgl', collectWebgl, errors);

  await yieldToMain();

  // —— 第三段：字体（几十次 measureText） ——
  components.fonts = safeGet('fonts', collectFonts, errors);

  // —— 第四段：音频（异步，且依赖手势；失败只标记） ——
  if (options.audio === false) {
    components.audio = { status: 'skipped' };
  } else {
    const audio = await safeAsync('audio', collectAudio, errors);
    components.audio = audio || { status: 'error' };
  }

  const canonical = stableStringify(components);
  let hash;
  try {
    hash = await digestHex(canonical);
  } catch (e) {
    // 走到这里说明 WebCrypto 与纯 JS 兜底同时失效（极罕见，通常是内存耗尽）。
    // 没有 hash 闸机就无法继续，只能让调用方拿到明确的错误。
    log.error('指纹哈希计算失败', errorMessage(e));
    throw e;
  }
  if (!HASH_RE.test(hash)) throw new Error('指纹哈希格式异常');

  const audioOk = !!components.audio && components.audio.status === 'ok';
  // stable 的语义是「所有采集项都拿到了，没有被浏览器策略拦掉」。
  // 它只是给上层做诊断用的提示，不参与 hash。
  const stable = errors.length === 0 && audioOk;

  const fp = makeFingerprint({
    hash,
    components,
    stable,
    errors,
    version: FP_VERSION,
    collectedAt: Date.now(),
    tookMs: Date.now() - startedAt,
  });

  // 采集期间发生过 resetFingerprint 的话，这份结果已经「过时」，不能写回缓存
  if (generation === fps.generation) {
    fps.cached = fp;
    writeCache(fp);
  }

  if (errors.length) {
    log.warn(`指纹有 ${errors.length} 项采集失败`, errors.map((e) => e.key));
  }
  log.debug(`指纹采集完成 ${hash.slice(0, 12)}…`, {
    stable,
    ms: fp.tookMs,
    audio: components.audio ? components.audio.status : 'none',
  });

  return fp;
}

// ---------------------------------------------------------------------------
// 公开 API
// ---------------------------------------------------------------------------

/**
 * 采集浏览器指纹。
 * @param {{ force?: boolean, audio?: boolean }} [options]
 *   force 为 true 时忽略缓存重新采集；audio 为 false 时跳过 AudioContext 探测。
 * @returns {Promise<{hash:string, components:object, stable:boolean, errors:Array, version:number, collectedAt:number, tookMs:number}>}
 */
export function collectFingerprint(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const force = opts.force === true;

  if (!force) {
    const cached = readCache();
    if (cached) return Promise.resolve(cached);
    if (fps.inflight) return fps.inflight;
  }

  const generation = fps.generation;
  const task = runCollect(opts, generation);
  fps.inflight = task;
  const settle = () => { if (fps.inflight === task) fps.inflight = null; };
  task.then(settle, settle);
  return task;
}

/** 同步取上次结果（内存 → 24h 缓存），没有就返回 null。 */
export function getCachedFingerprint() {
  try {
    return readCache();
  } catch {
    return null;
  }
}

/** 清掉内存与存储里的指纹，下次 collectFingerprint() 会重新采集。 */
export function resetFingerprint() {
  fps.generation += 1;
  fps.cached = null;
  fps.inflight = null;
  try { storageRemove(CACHE_KEY); } catch { /* noop */ }
  disarmGestureWatch();
  return true;
}

// ---------------------------------------------------------------------------
// 调试文本
// ---------------------------------------------------------------------------

function pad2(n) { return String(n).padStart(2, '0'); }

function formatTime(ts) {
  const d = new Date(ts);
  if (!Number.isFinite(d.getTime())) return String(ts);
  return `${d.getFullYear()}-${pad2(d.getMonth() + 1)}-${pad2(d.getDate())} `
    + `${pad2(d.getHours())}:${pad2(d.getMinutes())}:${pad2(d.getSeconds())}`;
}

function show(v) {
  if (v === null || v === undefined) return '（不可用）';
  if (typeof v === 'boolean') return v ? '是' : '否';
  if (Array.isArray(v)) return v.length ? v.join('、') : '（无）';
  if (typeof v === 'object') {
    try { return JSON.stringify(v); } catch { return '（不可序列化）'; }
  }
  return String(v);
}

function showTouch(touch) {
  if (!touch || typeof touch !== 'object') return '（不可用）';
  const on = touch.supported ? '支持' : '不支持';
  return `${on}（最大触点 ${show(touch.maxTouchPoints)}）`;
}

function showAudio(audio) {
  if (!audio || typeof audio !== 'object') return '（不可用）';
  switch (audio.status) {
    case 'ok':
      return `已采集（频域求和 ${show(audio.sum)}，采样率 ${show(audio.sampleRate)} Hz，有效频点 ${show(audio.bins)}）`;
    case 'blocked':
      return `已跳过：需要用户手势后才能启动 AudioContext（原因 ${show(audio.reason)}）`;
    case 'unsupported':
      return '已跳过：当前浏览器不支持 AudioContext';
    case 'skipped':
      return '已跳过：调用方关闭了音频探测';
    default:
      return `采集失败（状态 ${show(audio.status)}）`;
  }
}

function truncate(text, max) {
  const s = String(text);
  return s.length > max ? `${s.slice(0, max)}…` : s;
}

/**
 * 生成人类可读的指纹调试文本（后台/控制台排查用）。
 * @param {object|string|null} fp collectFingerprint 的返回值，或直接给一个 hash 字符串
 * @returns {string}
 */
export function describeFingerprint(fp) {
  const data = typeof fp === 'string' ? { hash: fp, components: null } : (fp && typeof fp === 'object' ? fp : null);
  if (!data) return '（暂无指纹数据：请先调用 collectFingerprint()）';

  const rule = '─'.repeat(38);
  const lines = ['XINGHE 浏览器指纹调试信息', rule];
  lines.push(`哈希（SHA-256）：${data.hash || '（无）'}`);
  if (Number.isFinite(data.version)) lines.push(`算法版本：${data.version}`);
  if (Number.isFinite(data.collectedAt)) {
    const cost = Number.isFinite(data.tookMs) && data.tookMs > 0 ? `（耗时 ${data.tookMs} ms）` : '';
    lines.push(`采集时间：${formatTime(data.collectedAt)}${cost}`);
  }
  if (typeof data.stable === 'boolean') {
    lines.push(`稳定度：${data.stable ? '稳定（全部采集项均可用）' : '不稳定（存在被策略限制或失败的采集项）'}`);
  }

  const c = data.components;
  if (!c || typeof c !== 'object') {
    lines.push(rule, '只提供了哈希，没有明细数据。');
    return lines.join('\n');
  }

  lines.push(rule, '【环境】');
  lines.push(`  用户代理：${show(c.userAgent)}`);
  lines.push(`  平台：${show(c.platform)}`);
  lines.push(`  语言：${show(c.languages)}`);
  lines.push(`  逻辑核心数：${show(c.hardwareConcurrency)}`);
  lines.push(`  设备内存：${show(c.deviceMemory)} GB`);
  lines.push(`  时区：${show(c.timezone)}（UTC 偏移 ${show(c.timezoneOffset)} 分钟）`);
  lines.push(`  Cookie：${show(c.cookies)}　请勿追踪：${c.doNotTrack == null ? '（浏览器未提供该字段）' : show(c.doNotTrack)}　PDF 阅读器：${show(c.pdfViewerEnabled)}`);
  lines.push(`  插件数量：${show(c.plugins)}　触摸：${showTouch(c.touch)}`);

  lines.push(rule, '【屏幕】');
  if (c.screen && typeof c.screen === 'object') {
    const s = c.screen;
    lines.push(`  可视区域：${show(s.width)} × ${show(s.height)} @ ${show(s.pixelRatio)}x`);
    lines.push(`  可用区域：${show(s.availWidth)} × ${show(s.availHeight)}　色深：${show(s.colorDepth)} 位`);
  } else {
    lines.push('  （不可用）');
  }

  lines.push(rule, '【图形】');
  if (c.canvas && typeof c.canvas === 'object') {
    lines.push(`  Canvas：${truncate(show(c.canvas.hash), 16)}（PNG 长度 ${show(c.canvas.bytes)}）`);
  } else {
    lines.push('  Canvas：（不可用）');
  }
  if (c.webgl && typeof c.webgl === 'object') {
    const g = c.webgl;
    lines.push(`  WebGL 厂商：${show(g.vendor)}`);
    lines.push(`  WebGL 渲染器：${show(g.renderer)}${g.unmasked ? '' : '（未脱敏信息不可用，已退回普通参数）'}`);
    lines.push(`  WebGL 版本：${show(g.version)}　最大纹理：${show(g.maxTexture)}`);
  } else {
    lines.push('  WebGL：（不可用）');
  }

  lines.push(rule, `【字体】已探测到 ${Array.isArray(c.fonts) ? c.fonts.length : 0} 项`);
  lines.push(`  ${show(c.fonts)}`);

  lines.push(rule, '【音频】');
  lines.push(`  ${showAudio(c.audio)}`);

  lines.push(rule, '【数学函数】');
  lines.push(`  ${truncate(show(c.math), 96)}`);

  lines.push(rule, '【失败项】');
  if (Array.isArray(data.errors) && data.errors.length) {
    for (const e of data.errors) lines.push(`  ${show(e && e.key)}：${show(e && e.message)}`);
  } else {
    lines.push('  无');
  }

  return lines.join('\n');
}

export default {
  collectFingerprint,
  getCachedFingerprint,
  resetFingerprint,
  describeFingerprint,
  FP_VERSION,
};
