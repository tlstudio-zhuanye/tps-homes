// @module viewer/render/scene
// @depends core/bus,core/log
//
// WebGL2 体素渲染器（WebGL1 自动降级）。不依赖 three.js：整个预览只需要
// 「一堆三角面 + 一张图集 + 网格/坐标轴/描边」，自己写能省掉几百 KB 的库。
//
// 深度用负视锥（Reverse-Z）：近 1 远 0，gl.depthFunc(GREATER)。
// 对外的 perspective()/perspectiveDeg() 仍是标准约定，供其他模块安全复用。
//
// 约定（供 voxel 网格生成器与 UI 层对接）：
//   mesh = {
//     positions: Float32Array  // 必需，xyz 连续排列
//     normals?:  Float32Array  // 缺失时按三角形自动生成（非索引网格即平面着色）
//     uvs?:      Float32Array  // 缺失时强制纯色模式
//     colors?:   Uint8Array(RGBA) | Float32Array(RGB|RGBA)  // 缺失时全白
//     indices?:  Uint16Array | Uint32Array | number[]       // 缺失时自动生成 0..n-1
//     mode?:     'texture' | 'color'                        // 覆盖自动判断
//     bounds?:   {min,max} | [x0,y0,z0,x1,y1,z1]
//   }
// UV 采用图片坐标（v 向下），对应 UNPACK_FLIP_Y_WEBGL = false。
//
// camera 形状（与 controls.js 共用同一契约）：
//   { position:{x,y,z}, target:{x,y,z}, fov?:50(度), near?:0.05, far?:4000, up?:[0,1,0] }

import { bus, EVT } from '../../core/bus.js';
import { log } from '../../core/log.js';

const rlog = log.child('viewer/render');
const DEG2RAD = Math.PI / 180;

/* ============================================================================
 * §1 mat4 —— 列主序，可直接喂给 uniformMatrix4fv
 *     所有函数都同时支持「带 out」与「不带 out（返回新矩阵）」两种调用形式。
 * ========================================================================== */

function pickOut(out, size = 16) {
  return out && typeof out.length === 'number' && out.length >= size ? out : new Float32Array(size);
}

/** 单位矩阵 */
export function identity(out) {
  const m = pickOut(out);
  m[0] = 1; m[1] = 0; m[2] = 0; m[3] = 0;
  m[4] = 0; m[5] = 1; m[6] = 0; m[7] = 0;
  m[8] = 0; m[9] = 0; m[10] = 1; m[11] = 0;
  m[12] = 0; m[13] = 0; m[14] = 0; m[15] = 1;
  return m;
}

/**
 * 矩阵乘：multiply(out, a, b) 或 multiply(a, b)。out === a/b 的别名调用是安全的，
 * 因为 a 会被整体读进局部变量后才写 out。
 */
export function multiply(a, b, c) {
  const hasOut = c !== undefined;
  const out = hasOut ? pickOut(a) : new Float32Array(16);
  const x = hasOut ? b : a;
  const y = hasOut ? c : b;

  const a00 = x[0], a01 = x[1], a02 = x[2], a03 = x[3];
  const a10 = x[4], a11 = x[5], a12 = x[6], a13 = x[7];
  const a20 = x[8], a21 = x[9], a22 = x[10], a23 = x[11];
  const a30 = x[12], a31 = x[13], a32 = x[14], a33 = x[15];

  let b0 = y[0], b1 = y[1], b2 = y[2], b3 = y[3];
  out[0] = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30;
  out[1] = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31;
  out[2] = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32;
  out[3] = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33;

  b0 = y[4]; b1 = y[5]; b2 = y[6]; b3 = y[7];
  out[4] = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30;
  out[5] = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31;
  out[6] = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32;
  out[7] = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33;

  b0 = y[8]; b1 = y[9]; b2 = y[10]; b3 = y[11];
  out[8] = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30;
  out[9] = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31;
  out[10] = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32;
  out[11] = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33;

  b0 = y[12]; b1 = y[13]; b2 = y[14]; b3 = y[15];
  out[12] = b0 * a00 + b1 * a10 + b2 * a20 + b3 * a30;
  out[13] = b0 * a01 + b1 * a11 + b2 * a21 + b3 * a31;
  out[14] = b0 * a02 + b1 * a12 + b2 * a22 + b3 * a32;
  out[15] = b0 * a03 + b1 * a13 + b2 * a23 + b3 * a33;

  return out;
}

/**
 * 透视投影：perspective(out, fovYRad, aspect, near, far) 或 perspective(fovYRad, aspect, near, far)
 * 注意 fovY 单位是**弧度**；想直接传角度用 perspectiveDeg()。
 */
export function perspective(a, b, c, d, e) {
  const hasOut = e !== undefined;
  const out = hasOut ? pickOut(a) : new Float32Array(16);
  const fovY = hasOut ? b : a;
  const aspect = hasOut ? c : b;
  const near = hasOut ? d : c;
  const far = hasOut ? e : d;

  const f = 1 / Math.tan(fovY / 2);
  const ar = Number.isFinite(aspect) && aspect > 1e-6 ? aspect : 1;

  out[0] = f / ar; out[1] = 0; out[2] = 0; out[3] = 0;
  out[4] = 0; out[5] = f; out[6] = 0; out[7] = 0;
  out[8] = 0; out[9] = 0; out[10] = (far + near) / (near - far); out[11] = -1;
  out[12] = 0; out[13] = 0; out[14] = (2 * far * near) / (near - far); out[15] = 0;
  return out;
}

/** 角度版透视：perspectiveDeg(out?, fovDeg, aspect, near, far) */
export function perspectiveDeg(a, b, c, d, e) {
  const hasOut = e !== undefined;
  const fovDeg = hasOut ? b : a;
  return hasOut
    ? perspective(a, fovDeg * DEG2RAD, c, d, e)
    : perspective(fovDeg * DEG2RAD, b, c, d);
}

/**
 * 负视锥（Reverse-Z）透视，仅渲染器内部使用：近端深度 1、远端 0，配合 gl.GREATER。
 * 24 位定点深度在近处天然更密，反过来映射等于把这套精度让给远处，
 * 几十格大小的模型前后相邻的方块面不会互相打架（z-fighting）。
 * 对外的 perspective()/perspectiveDeg() 仍是标准约定，不会让其他模块踩坑。
 */
function perspectiveReverseZ(out, fovY, aspect, near, far) {
  const m = pickOut(out);
  const f = 1 / Math.tan(fovY / 2);
  const ar = Number.isFinite(aspect) && aspect > 1e-6 ? aspect : 1;
  m[0] = f / ar; m[1] = 0; m[2] = 0; m[3] = 0;
  m[4] = 0; m[5] = f; m[6] = 0; m[7] = 0;
  m[8] = 0; m[9] = 0; m[10] = near / (far - near); m[11] = -1;
  m[12] = 0; m[13] = 0; m[14] = (far * near) / (far - near); m[15] = 0;
  return m;
}

/** 把 {x,y,z} / [x,y,z] / TypedArray 统一成 [x,y,z] */
export function vec3(v, fallback = [0, 0, 0]) {
  if (v == null) return fallback.slice();
  if (Array.isArray(v) || ArrayBuffer.isView(v)) {
    return [Number(v[0]) || 0, Number(v[1]) || 0, Number(v[2]) || 0];
  }
  if (typeof v === 'object') {
    return [Number(v.x) || 0, Number(v.y) || 0, Number(v.z) || 0];
  }
  return fallback.slice();
}

/**
 * 观察矩阵：lookAt(out, eye, center, up) 或 lookAt(eye, center, up)
 * eye 与 center 重合时会沿 z 轴后退一点，避免退化矩阵把画面刷成空白。
 */
export function lookAt(a, b, c, d) {
  const hasOut = d !== undefined;
  const out = hasOut ? pickOut(a) : new Float32Array(16);
  const eye = vec3(hasOut ? b : a);
  const center = vec3(hasOut ? c : b);
  const up = vec3(hasOut ? d : c, [0, 1, 0]);

  let zx = eye[0] - center[0];
  let zy = eye[1] - center[1];
  let zz = eye[2] - center[2];
  let len = Math.hypot(zx, zy, zz);
  if (len < 1e-6) {
    // 相机贴在目标上：给一个确定的兜底方向，而不是让矩阵变成 NaN
    zx = 0; zy = 0; zz = 1; len = 1;
  }
  zx /= len; zy /= len; zz /= len;

  let xx = up[1] * zz - up[2] * zy;
  let xy = up[2] * zx - up[0] * zz;
  let xz = up[0] * zy - up[1] * zx;
  len = Math.hypot(xx, xy, xz);
  if (len < 1e-6) {
    // up 与视线平行：换一个参考轴重新求右向量
    xx = 1; xy = 0; xz = 0;
    const dot = zx * xx + zy * xy + zz * xz;
    xx -= zx * dot; xy -= zy * dot; xz -= zz * dot;
    len = Math.hypot(xx, xy, xz) || 1;
  }
  xx /= len; xy /= len; xz /= len;

  const yx = zy * xz - zz * xy;
  const yy = zz * xx - zx * xz;
  const yz = zx * xy - zy * xx;

  out[0] = xx; out[1] = yx; out[2] = zx; out[3] = 0;
  out[4] = xy; out[5] = yy; out[6] = zy; out[7] = 0;
  out[8] = xz; out[9] = yz; out[10] = zz; out[11] = 0;
  out[12] = -(xx * eye[0] + xy * eye[1] + xz * eye[2]);
  out[13] = -(yx * eye[0] + yy * eye[1] + yz * eye[2]);
  out[14] = -(zx * eye[0] + zy * eye[1] + zz * eye[2]);
  out[15] = 1;
  return out;
}

/** 平移：translate(out, m, [x,y,z]) 或 translate(m, [x,y,z]) */
export function translate(a, b, c) {
  const hasOut = c !== undefined;
  const out = hasOut ? pickOut(a) : new Float32Array(16);
  const m = hasOut ? b : a;
  const v = vec3(hasOut ? c : b);

  const x = v[0], y = v[1], z = v[2];
  // 先把平移列算好再写回：out === m 的别名调用也不会读到被覆盖的旧值
  const t12 = m[0] * x + m[4] * y + m[8] * z + m[12];
  const t13 = m[1] * x + m[5] * y + m[9] * z + m[13];
  const t14 = m[2] * x + m[6] * y + m[10] * z + m[14];
  const t15 = m[3] * x + m[7] * y + m[11] * z + m[15];
  if (out !== m) { for (let i = 0; i < 16; i++) out[i] = m[i]; }
  out[12] = t12;
  out[13] = t13;
  out[14] = t14;
  out[15] = t15;
  return out;
}

/** 缩放：scale(out, m, [x,y,z]) 或 scale(m, [x,y,z]) */
export function scale(a, b, c) {
  const hasOut = c !== undefined;
  const out = hasOut ? pickOut(a) : new Float32Array(16);
  const m = hasOut ? b : a;
  const v = vec3(hasOut ? c : b, [1, 1, 1]);
  const x = v[0], y = v[1], z = v[2];

  out[0] = m[0] * x; out[1] = m[1] * x; out[2] = m[2] * x; out[3] = m[3] * x;
  out[4] = m[4] * y; out[5] = m[5] * y; out[6] = m[6] * y; out[7] = m[7] * y;
  out[8] = m[8] * z; out[9] = m[9] * z; out[10] = m[10] * z; out[11] = m[11] * z;
  out[12] = m[12]; out[13] = m[13]; out[14] = m[14]; out[15] = m[15];
  return out;
}

/* ============================================================================
 * §2 小工具：颜色解析 / 包围盒归一化
 * ========================================================================== */

/** CSS 颜色 → [r,g,b]（0..1）。color-mix() 之类解析不了的值返回 null 交给兜底。 */
export function parseColor(value) {
  if (!value) return null;
  const s = String(value).trim();
  if (!s) return null;
  if (s[0] === '#') {
    let hex = s.slice(1);
    if (hex.length === 3 || hex.length === 4) hex = hex.split('').map((ch) => ch + ch).join('');
    if (hex.length < 6) return null;
    const n = Number.parseInt(hex.slice(0, 6), 16);
    if (!Number.isFinite(n)) return null;
    return [((n >> 16) & 255) / 255, ((n >> 8) & 255) / 255, (n & 255) / 255];
  }
  const m = s.match(/^rgba?\(([^)]*)\)$/i);
  if (m) {
    const parts = m[1].split(/[,\s/]+/).filter(Boolean).map(Number);
    if (parts.length >= 3 && parts.slice(0, 3).every((n) => Number.isFinite(n))) {
      return [parts[0] / 255, parts[1] / 255, parts[2] / 255];
    }
  }
  return null;
}

/**
 * 包围盒归一化。接受：
 *   {min:{x,y,z}, max:{x,y,z}} / {min:[x,y,z], max:[...]} / Box3
 *   {center:{...}, size:{...}} / {center, radius}
 *   [x0,y0,z0,x1,y1,z1]
 * 返回 { min, max, center, size, radius }，全部是普通对象；无效输入返回 null。
 */
export function normalizeBounds(bounds) {
  if (!bounds) return null;
  let min = null;
  let max = null;

  if (Array.isArray(bounds) || ArrayBuffer.isView(bounds)) {
    if (bounds.length >= 6) {
      min = vec3([bounds[0], bounds[1], bounds[2]]);
      max = vec3([bounds[3], bounds[4], bounds[5]]);
    }
  } else if (typeof bounds === 'object') {
    if (bounds.min && bounds.max) {
      min = vec3(bounds.min);
      max = vec3(bounds.max);
    } else if (bounds.center && bounds.size) {
      const c = vec3(bounds.center);
      const s = vec3(bounds.size);
      min = [c[0] - s[0] / 2, c[1] - s[1] / 2, c[2] - s[2] / 2];
      max = [c[0] + s[0] / 2, c[1] + s[1] / 2, c[2] + s[2] / 2];
    } else if (bounds.center && Number.isFinite(bounds.radius)) {
      const c = vec3(bounds.center);
      const r = Math.abs(Number(bounds.radius));
      min = [c[0] - r, c[1] - r, c[2] - r];
      max = [c[0] + r, c[1] + r, c[2] + r];
    }
  }
  if (!min || !max) return null;

  // 允许 min/max 传反（外部数据经常不保证顺序）
  const lo = { x: Math.min(min[0], max[0]), y: Math.min(min[1], max[1]), z: Math.min(min[2], max[2]) };
  const hi = { x: Math.max(min[0], max[0]), y: Math.max(min[1], max[1]), z: Math.max(min[2], max[2]) };
  if (!Number.isFinite(lo.x + lo.y + lo.z + hi.x + hi.y + hi.z)) return null;

  const size = { x: hi.x - lo.x, y: hi.y - lo.y, z: hi.z - lo.z };
  const center = { x: (lo.x + hi.x) / 2, y: (lo.y + hi.y) / 2, z: (lo.z + hi.z) / 2 };
  const radius = Math.hypot(size.x, size.y, size.z) / 2;
  return { min: lo, max: hi, center, size, radius };
}

function toF32(src) {
  if (!src) return null;
  if (src instanceof Float32Array) return src;
  if (Array.isArray(src) || ArrayBuffer.isView(src)) return Float32Array.from(src);
  return null;
}

/* ============================================================================
 * §3 常量
 * ========================================================================== */

const DEFAULTS = {
  grid: true,
  axes: false,
  outline: false,
  ambient: 1,
  background: null,      // null → 读 CSS 令牌；字符串 → 直接用
  fog: true,
  cull: 'back',          // 'back' | 'front' | 'none'：网格绕序与生成器不一致时改这里
  maxPixelRatio: 2,
  preserveDrawingBuffer: true,  // 截图需要；关掉可以省一点显存带宽
  sizeElement: null,     // 观察尺寸的元素，默认 canvas.parentElement
  onNotice: null,
};

// 主题色的兜底值。正常情况下颜色一律从 tokens.css 的 CSS 变量读（见 refreshTheme），
// 这里只在样式表还没加载 / 元素已脱离文档 / 令牌被写成 color-mix() 解析不了时兜底，
// 取值与 tokens.css 里对应的变量保持一致。
const FALLBACK_COLORS = {
  background: '#060b16',   // --viewer-canvas-bg → --gray-950
  grid: '#60a5fa',         // --brand-400
  gridMajor: '#93c5fd',    // --brand-300
  axisX: '#ef4444',        // --danger-500
  axisY: '#22c55e',        // --success-500
  axisZ: '#3b82f6',        // --brand-500
  outline: '#05080f',      // 比 --gray-950 再深一点，描边才压得住亮面
};

// 两盏方向光 + 环境光：主光偏暖打亮朝上的面，补光偏冷勾出侧面，避免方块看起来像一张纸片
const LIGHT = {
  ambient: [0.28, 0.31, 0.38],
  mainDir: [0.42, 0.78, 0.46],
  mainColor: [0.74, 0.72, 0.66],
  fillDir: [-0.55, 0.26, -0.62],
  fillColor: [0.15, 0.19, 0.28],
};

/* ============================================================================
 * §4 着色器
 * ========================================================================== */

const MESH_VS = `
precision highp float;

attribute vec3 aPosition;
attribute vec3 aNormal;
attribute vec2 aUV;
attribute vec3 aColor;

uniform mat4 uMVP;
uniform mat4 uModel;
uniform vec3 uCameraPos;

varying vec3 vNormal;
varying vec2 vUV;
varying vec3 vColor;
varying float vDepth;
varying vec3 vWorldPos;

void main() {
  vec4 world = uModel * vec4(aPosition, 1.0);
  vWorldPos = world.xyz;
  // uModel 只允许旋转/平移/等比缩放，所以直接用 mat3 变换法线，省掉逆转置矩阵
  vNormal = mat3(uModel) * aNormal;
  vUV = aUV;
  vColor = aColor;
  vDepth = distance(world.xyz, uCameraPos);
  gl_Position = uMVP * vec4(aPosition, 1.0);
}
`;

const MESH_FS = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform sampler2D uAtlas;
uniform int uMode;            // 0 = 纯色，1 = 贴图
uniform vec3 uLightDir;
uniform vec3 uLightColor;
uniform vec3 uFillDir;
uniform vec3 uFillColor;
uniform vec3 uAmbientColor;
uniform vec3 uFogColor;
uniform vec2 uFogRange;
uniform float uFogAmount;
uniform vec3 uAoParams;       // x = 最低点 y，y = 高度跨度，z = 强度

varying vec3 vNormal;
varying vec2 vUV;
varying vec3 vColor;
varying float vDepth;
varying vec3 vWorldPos;

void main() {
  vec4 base = vec4(vColor, 1.0);
  if (uMode == 1) {
    vec4 texel = texture2D(uAtlas, vUV);
    // 图集里预留的空位是全透明像素，直接丢弃比让它变成黑块好看
    if (texel.a < 0.05) discard;
    base *= texel;
  }

  vec3 n = normalize(vNormal);
  float key = max(dot(n, uLightDir), 0.0);
  float fill = max(dot(n, uFillDir), 0.0);
  // 半球环境光：朝上的面稍亮、朝下的面稍暗，方块之间才有体积感
  float hemi = 0.5 + 0.5 * n.y;
  vec3 lit = uAmbientColor * mix(0.74, 1.0, hemi) + uLightColor * key + uFillColor * fill;

  // 极轻的假 AO：位置越低、法线越朝下越暗（真 AO 需要 SSAO，这个够用且零成本）
  float heightT = clamp((vWorldPos.y - uAoParams.x) / max(uAoParams.y, 0.0001), 0.0, 1.0);
  float ao = mix(1.0, mix(0.66, 1.0, heightT), uAoParams.z);
  ao *= mix(1.0, 0.88, clamp(-n.y, 0.0, 1.0) * uAoParams.z);

  vec3 color = base.rgb * lit * ao;
  float fog = smoothstep(uFogRange.x, uFogRange.y, vDepth) * uFogAmount;
  color = mix(color, uFogColor, fog);
  gl_FragColor = vec4(color, 1.0);
}
`;

const OUTLINE_VS = `
precision highp float;

attribute vec3 aPosition;
attribute vec3 aNormal;

uniform mat4 uMVP;
uniform float uExpand;

void main() {
  // 反向外壳：沿法线把模型整体撑大一圈，只画背面就能得到一圈描边
  gl_Position = uMVP * vec4(aPosition + aNormal * uExpand, 1.0);
}
`;

const OUTLINE_FS = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform vec3 uColor;

void main() {
  gl_FragColor = vec4(uColor, 1.0);
}
`;

const LINE_VS = `
precision highp float;

attribute vec3 aPosition;
attribute vec3 aColor;

uniform mat4 uMVP;
uniform vec2 uFadeRange;   // 网格：离原点多远开始/完成淡出
uniform vec2 uFadeCenter;  // 网格中心，避免模型不在原点时网格被误淡出
uniform float uFadeEnable; // 坐标轴不需要淡出

varying vec3 vColor;
varying float vFade;

void main() {
  vColor = aColor;
  float r = length(aPosition.xz - uFadeCenter);
  float fade = 1.0 - smoothstep(uFadeRange.x, uFadeRange.y, r);
  vFade = mix(1.0, fade, uFadeEnable);
  gl_Position = uMVP * vec4(aPosition, 1.0);
}
`;

const LINE_FS = `
#ifdef GL_FRAGMENT_PRECISION_HIGH
precision highp float;
#else
precision mediump float;
#endif

uniform float uOpacity;

varying vec3 vColor;
varying float vFade;

void main() {
  float a = uOpacity * vFade;
  if (a < 0.004) discard;
  gl_FragColor = vec4(vColor, a);
}
`;

/* ============================================================================
 * §5 ViewerScene
 * ========================================================================== */

export class ViewerScene {
  constructor(canvas, options = {}) {
    if (!canvas || typeof canvas.getContext !== 'function') {
      throw new TypeError('ViewerScene 需要一个 <canvas> 元素');
    }
    this.canvas = canvas;
    this.options = { ...DEFAULTS, ...(options || {}) };
    this.options.maxPixelRatio = Math.max(1, Number(this.options.maxPixelRatio) || 1);

    this.gl = null;
    this.isWebGL2 = false;
    this.ready = false;
    this.notice = null;

    this._contextLost = false;
    this._disposed = false;
    this._needsResize = true;
    this._colorsResolved = false;

    this._prog = null;
    this._outlineProg = null;
    this._lineProg = null;
    this._u = {};
    this._uOutline = {};
    this._uLine = {};

    this._meshVAO = null;
    this._meshBufs = null;
    this._mesh = null;          // 保留原始数据用于上下文恢复后重新上传
    this._drawCount = 0;
    this._indexType = 0;
    this._hasUV = false;
    this._bounds = null;

    this._grid = null;
    this._axes = null;

    this._atlas = null;
    this._whiteTex = null;

    this._model = identity();
    this._mvp = identity();
    this._view = identity();
    this._proj = identity();
    this._lastCamera = null;

    this._bgColor = parseColor(FALLBACK_COLORS.background) || [0.02, 0.04, 0.08];
    this._fogColor = this._bgColor;
    this._clearAlpha = 0;   // 默认透明清屏，让容器上的 CSS 网格背景透出来
    this._colors = {
      grid: parseColor(FALLBACK_COLORS.grid),
      gridMajor: parseColor(FALLBACK_COLORS.gridMajor),
      axisX: parseColor(FALLBACK_COLORS.axisX),
      axisY: parseColor(FALLBACK_COLORS.axisY),
      axisZ: parseColor(FALLBACK_COLORS.axisZ),
      outline: parseColor(FALLBACK_COLORS.outline),
    };

    this._stats = { vertices: 0, triangles: 0, drawCalls: 0, width: 0, height: 0, dpr: 1 };

    this._onContextLost = this._handleContextLost.bind(this);
    this._onContextRestored = this._handleContextRestored.bind(this);
    this._onWindowResize = () => { this._needsResize = true; };
    this._offTheme = null;
  }

  /* ---------------------------------------------------------------- 生命周期 */

  /** 初始化 GL 资源。可重复调用（已初始化则直接返回）。 */
  init() {
    if (this._disposed) throw new Error('ViewerScene 已销毁，请重新创建实例');
    if (this.gl) return this;

    const attrs = {
      alpha: true,                       // 透明清屏 → 让容器上的 CSS 网格背景透出来
      antialias: true,
      depth: true,
      stencil: false,
      premultipliedAlpha: true,
      preserveDrawingBuffer: !!this.options.preserveDrawingBuffer,
      powerPreference: 'high-performance',
      failIfMajorPerformanceCaveat: false,
    };

    let gl = null;
    let isWebGL2 = false;
    try {
      gl = this.canvas.getContext('webgl2', attrs);
      isWebGL2 = !!gl;
    } catch (err) {
      rlog.warn('获取 WebGL2 上下文失败，尝试 WebGL1', err);
      gl = null;
    }
    if (!gl) {
      // 老 Safari / 部分软件渲染环境只有 WebGL1；先降级保证能看，再提示用户
      try {
        gl = this.canvas.getContext('webgl', attrs) || this.canvas.getContext('experimental-webgl', attrs);
      } catch (err) {
        rlog.warn('获取 WebGL1 上下文失败', err);
        gl = null;
      }
    }
    if (!gl) {
      throw new Error('当前浏览器或显卡驱动不支持 WebGL，无法显示投影预览');
    }

    this.gl = gl;
    this.isWebGL2 = isWebGL2;

    if (!isWebGL2) {
      this._notify('warn', '当前浏览器只支持 WebGL1，已自动降级渲染（描边与大网格可能略有差异）');
    }

    this._initPrograms();
    this._initTextures();
    this._bindEvents();
    this._applyBackground();

    this.ready = true;
    this.resize(true);
    return this;
  }

  /** 释放全部 GPU 资源与监听。销毁后实例不可再用。 */
  destroy() {
    if (this._disposed) return;
    this._disposed = true;
    this._unbindEvents();

    const gl = this.gl;
    if (gl) {
      this._freeMesh();
      this._freeOverlay(this._grid);
      this._freeOverlay(this._axes);
      this._grid = null;
      this._axes = null;
      if (this._atlas) { gl.deleteTexture(this._atlas); this._atlas = null; }
      if (this._whiteTex) { gl.deleteTexture(this._whiteTex); this._whiteTex = null; }
      if (this._prog) gl.deleteProgram(this._prog);
      if (this._outlineProg) gl.deleteProgram(this._outlineProg);
      if (this._lineProg) gl.deleteProgram(this._lineProg);
      this._prog = null;
      this._outlineProg = null;
      this._lineProg = null;
      // 主动丢弃上下文：浏览器对 WebGL 上下文有数量上限，SPA 反复进出预览页会耗尽
      const lose = gl.getExtension('WEBGL_lose_context');
      if (lose) { try { lose.loseContext(); } catch { /* 某些实现会抛 */ } }
    }

    this.gl = null;
    this.ready = false;
    this._mesh = null;
    this._lastCamera = null;
    this._stats = { vertices: 0, triangles: 0, drawCalls: 0, width: 0, height: 0, dpr: 1 };
  }

  _notify(level, message) {
    this.notice = { level, message };
    rlog[level === 'error' ? 'error' : level === 'warn' ? 'warn' : 'info'](message);
    bus.emit(EVT.TOAST, { type: level, message });
    if (typeof this.options.onNotice === 'function') {
      try { this.options.onNotice({ level, message }); } catch (e) { rlog.warn('onNotice 回调抛错', e); }
    }
  }

  _bindEvents() {
    this.canvas.addEventListener('webglcontextlost', this._onContextLost, false);
    this.canvas.addEventListener('webglcontextrestored', this._onContextRestored, false);
    if (typeof window !== 'undefined') window.addEventListener('resize', this._onWindowResize, { passive: true });

    if (typeof ResizeObserver === 'function') {
      const host = this.options.sizeElement || this.canvas.parentElement || this.canvas;
      this._ro = new ResizeObserver(() => { this._needsResize = true; });
      this._ro.observe(host);
    }
    // 主题切换后令牌颜色会变，雾色/网格色要跟着换
    this._offTheme = bus.on(EVT.THEME_CHANGED, () => this.refreshTheme());
  }

  _unbindEvents() {
    this.canvas.removeEventListener('webglcontextlost', this._onContextLost, false);
    this.canvas.removeEventListener('webglcontextrestored', this._onContextRestored, false);
    if (typeof window !== 'undefined') window.removeEventListener('resize', this._onWindowResize);
    if (this._ro) { this._ro.disconnect(); this._ro = null; }
    if (typeof this._offTheme === 'function') { this._offTheme(); this._offTheme = null; }
  }

  _handleContextLost(event) {
    // 阻止默认行为浏览器才会尝试恢复上下文
    event.preventDefault();
    this._contextLost = true;
    // 上下文丢了以后所有 GL 句柄都失效，delete 也没意义，直接丢弃引用；
    // 网格/图集的 CPU 侧数据仍然保留，恢复后重新上传。
    this._meshVAO = null;
    this._meshBufs = null;
    this._grid = null;
    this._axes = null;
    this._atlas = null;
    this._whiteTex = null;
    this._prog = null;
    this._outlineProg = null;
    this._lineProg = null;
    rlog.warn('WebGL 上下文丢失，等待浏览器恢复');
  }

  _handleContextRestored() {
    if (this._disposed) return;
    rlog.info('WebGL 上下文已恢复，重建 GPU 资源');
    this._contextLost = false;
    try {
      this._initPrograms();
      this._initTextures();
      if (this._mesh) this.setMesh(this._mesh);
      if (this._atlasImage) this.setAtlas(this._atlasImage, this._atlasOpts);
      this._overlayBuiltKey = null;
      this._rebuildOverlay(true);
      this._needsResize = true;
    } catch (err) {
      rlog.error('上下文恢复后重建资源失败', err);
      this._notify('error', '渲染资源恢复失败，请刷新页面重试');
    }
  }

  /* ------------------------------------------------------------------ 程序 */

  _compileShader(type, source) {
    const gl = this.gl;
    const shader = gl.createShader(type);
    if (!shader) throw new Error('创建着色器对象失败');
    gl.shaderSource(shader, source);
    gl.compileShader(shader);
    if (!gl.getShaderParameter(shader, gl.COMPILE_STATUS)) {
      const info = gl.getShaderInfoLog(shader) || '(无日志)';
      gl.deleteShader(shader);
      const kind = type === gl.VERTEX_SHADER ? '顶点' : '片元';
      throw new Error(`${kind}着色器编译失败：${info}`);
    }
    return shader;
  }

  _createProgram(vsSource, fsSource, attribs = {}) {
    const gl = this.gl;
    const vs = this._compileShader(gl.VERTEX_SHADER, vsSource);
    const fs = this._compileShader(gl.FRAGMENT_SHADER, fsSource);
    const prog = gl.createProgram();
    if (!prog) throw new Error('创建着色器程序失败');
    gl.attachShader(prog, vs);
    gl.attachShader(prog, fs);
    // 显式绑定位置：主程序与描边程序共用同一份 VAO，位置必须一致
    for (const [name, loc] of Object.entries(attribs)) gl.bindAttribLocation(prog, loc, name);
    gl.linkProgram(prog);
    gl.deleteShader(vs);
    gl.deleteShader(fs);
    if (!gl.getProgramParameter(prog, gl.LINK_STATUS)) {
      const info = gl.getProgramInfoLog(prog) || '(无日志)';
      gl.deleteProgram(prog);
      throw new Error(`着色器链接失败：${info}`);
    }
    return prog;
  }

  _uniforms(prog, names) {
    const gl = this.gl;
    const out = {};
    for (const name of names) out[name] = gl.getUniformLocation(prog, name);
    return out;
  }

  _initPrograms() {
    const gl = this.gl;
    if (this._prog) gl.deleteProgram(this._prog);
    if (this._outlineProg) gl.deleteProgram(this._outlineProg);
    if (this._lineProg) gl.deleteProgram(this._lineProg);

    this._prog = this._createProgram(MESH_VS, MESH_FS, {
      aPosition: 0, aNormal: 1, aUV: 2, aColor: 3,
    });
    this._u = this._uniforms(this._prog, [
      'uMVP', 'uModel', 'uCameraPos', 'uAtlas', 'uMode',
      'uLightDir', 'uLightColor', 'uFillDir', 'uFillColor', 'uAmbientColor',
      'uFogColor', 'uFogRange', 'uFogAmount', 'uAoParams',
    ]);

    this._outlineProg = this._createProgram(OUTLINE_VS, OUTLINE_FS, {
      aPosition: 0, aNormal: 1,
    });
    this._uOutline = this._uniforms(this._outlineProg, ['uMVP', 'uExpand', 'uColor']);

    this._lineProg = this._createProgram(LINE_VS, LINE_FS, {
      aPosition: 0, aColor: 1,
    });
    this._uLine = this._uniforms(this._lineProg, ['uMVP', 'uFadeRange', 'uFadeCenter', 'uFadeEnable', 'uOpacity']);
  }

  _initTextures() {
    const gl = this.gl;
    if (this._whiteTex) gl.deleteTexture(this._whiteTex);
    this._whiteTex = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this._whiteTex);
    gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, 1, 1, 0, gl.RGBA, gl.UNSIGNED_BYTE, new Uint8Array([255, 255, 255, 255]));
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, gl.CLAMP_TO_EDGE);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, gl.CLAMP_TO_EDGE);
    gl.bindTexture(gl.TEXTURE_2D, null);
  }

  /* ------------------------------------------------------------------ 尺寸 */

  _measure() {
    const canvas = this.canvas;
    if (typeof window === 'undefined') return null;
    const host = this.options.sizeElement || canvas.parentElement;
    let w = 0;
    let h = 0;

    if (host && host !== canvas) {
      w = host.clientWidth;
      h = host.clientHeight;
    }
    if (!w || !h) {
      const rect = canvas.getBoundingClientRect();
      w = rect.width || canvas.clientWidth || 0;
      h = rect.height || canvas.clientHeight || 0;
    }
    if (!w || !h) return null;

    const dpr = Math.min(Math.max(window.devicePixelRatio || 1, 1), this.options.maxPixelRatio);
    return {
      width: Math.max(1, Math.round(w)),
      height: Math.max(1, Math.round(h)),
      dpr,
    };
  }

  /** 按 DPR 与容器尺寸同步绘制缓冲。返回是否真的变了。 */
  resize(force = false) {
    const gl = this.gl;
    if (!gl || this._contextLost) return false;

    const size = this._measure();
    if (!size) return false;   // 容器还没布局（隐藏 tab / 未插入 DOM），等 ResizeObserver

    const bw = Math.max(1, Math.round(size.width * size.dpr));
    const bh = Math.max(1, Math.round(size.height * size.dpr));
    this._needsResize = false;

    if (!force && bw === this.canvas.width && bh === this.canvas.height) {
      this._stats.width = bw;
      this._stats.height = bh;
      this._stats.dpr = size.dpr;
      return false;
    }

    this.canvas.width = bw;
    this.canvas.height = bh;
    // 显式写死 CSS 尺寸，否则 canvas.width 会反过来撑大布局，形成抖动
    this.canvas.style.width = `${size.width}px`;
    this.canvas.style.height = `${size.height}px`;
    gl.viewport(0, 0, bw, bh);

    this._stats.width = bw;
    this._stats.height = bh;
    this._stats.dpr = size.dpr;

    if (!this._colorsResolved) this.refreshTheme();
    return true;
  }

  /* ------------------------------------------------------------- 颜色令牌 */

  _readToken(name, fallbackKey) {
    try {
      const host = this.canvas.parentElement;
      if (host) {
        const v = getComputedStyle(host).getPropertyValue(name);
        const c = parseColor(v);
        if (c) return c;
      }
      const v2 = getComputedStyle(document.documentElement).getPropertyValue(name);
      const c2 = parseColor(v2);
      if (c2) return c2;
    } catch { /* 样式表还没加载 / 元素已卸载 */ }
    return parseColor(FALLBACK_COLORS[fallbackKey]) || [1, 1, 1];
  }

  /** 重新读取主题令牌（雾色、网格、坐标轴、描边），并重建受影响的几何。 */
  refreshTheme() {
    if (!this.gl) return;
    const bg = this.options.background
      ? (parseColor(this.options.background) || this._readToken('--viewer-canvas-bg', 'background'))
      : this._readToken('--viewer-canvas-bg', 'background');

    this._bgColor = bg;
    this._fogColor = bg;
    this._colors = {
      grid: this._readToken('--brand-400', 'grid'),
      gridMajor: this._readToken('--brand-300', 'gridMajor'),
      axisX: this._readToken('--danger-500', 'axisX'),
      axisY: this._readToken('--success-500', 'axisY'),
      axisZ: this._readToken('--brand-500', 'axisZ'),
      outline: this._readToken('--gray-950', 'outline'),
    };
    this._colorsResolved = true;
    this._rebuildOverlay(true);
  }

  _applyBackground() {
    if (this.options.background) {
      const c = parseColor(this.options.background);
      if (c) {
        this._bgColor = c;
        this._fogColor = c;
        return;
      }
      rlog.warn(`background 选项无法解析为颜色：${this.options.background}`);
    }
    if (this.gl) this.refreshTheme();
  }

  /* ------------------------------------------------------------------ 网格 */

  /**
   * 上传网格。传 null 表示清空。
   * @returns {{vertexCount:number, triangleCount:number, bounds:object}|null}
   */
  setMesh(mesh) {
    const gl = this.gl;
    if (!gl) throw new Error('ViewerScene 尚未 init()，无法上传网格');
    if (!mesh) {
      this._freeMesh();
      this._mesh = null;
      this._drawCount = 0;
      this._bounds = null;
      this._stats.vertices = 0;
      this._stats.triangles = 0;
      this._rebuildOverlay(true);
      return null;
    }

    const positions = toF32(mesh.positions || mesh.position);
    if (!positions || positions.length < 9) {
      rlog.warn('setMesh 收到空网格，已忽略');
      this.setMesh(null);
      return null;
    }

    const vertexCount = Math.floor(positions.length / 3);
    const normalsIn = toF32(mesh.normals || mesh.normal);
    const uvsIn = toF32(mesh.uvs || mesh.uv);
    const colorsIn = mesh.colors || mesh.color || null;
    const indicesIn = mesh.indices || mesh.index || null;

    // ---- 索引（没有就补成顺序索引，render 统一走 drawElements）
    let indices;
    if (indicesIn) {
      indices = (indicesIn instanceof Uint32Array || indicesIn instanceof Uint16Array)
        ? indicesIn
        : Uint32Array.from(indicesIn);
      if (indices.length % 3 !== 0) {
        rlog.warn(`索引数量 ${indices.length} 不是 3 的倍数，已截断末尾`);
        indices = indices.subarray(0, indices.length - (indices.length % 3));
      }
      for (let i = 0; i < indices.length; i++) {
        if (indices[i] >= vertexCount) {
          throw new RangeError(`索引越界：indices[${i}] = ${indices[i]}，但只有 ${vertexCount} 个顶点`);
        }
      }
    } else {
      indices = new Uint32Array(vertexCount - (vertexCount % 3));
      for (let i = 0; i < indices.length; i++) indices[i] = i;
    }

    if (indices.length === 0) {
      this.setMesh(null);
      return null;
    }

    // ---- 法线：缺失或明显不是单位向量时补齐/归一化（描边要靠它撑开）
    let normals;
    if (normalsIn && normalsIn.length >= vertexCount * 3) {
      normals = normalsIn;
      let needsNormalize = false;
      const sample = Math.min(vertexCount, 64);
      for (let i = 0; i < sample; i++) {
        const x = normals[i * 3];
        const y = normals[i * 3 + 1];
        const z = normals[i * 3 + 2];
        const len = Math.hypot(x, y, z);
        if (!Number.isFinite(len) || Math.abs(len - 1) > 0.02) { needsNormalize = true; break; }
      }
      if (needsNormalize) {
        normals = Float32Array.from(normals.subarray(0, vertexCount * 3));
        normalizeNormals(normals, vertexCount);
      }
    } else {
      normals = computeNormals(positions, indices, vertexCount);
    }

    // ---- UV：缺失时强制纯色，否则贴图会全部采样到 (0,0)
    let uvs = null;
    let hasUV = false;
    if (uvsIn && uvsIn.length >= vertexCount * 2) {
      uvs = uvsIn.length === vertexCount * 2 ? uvsIn : uvsIn.subarray(0, vertexCount * 2);
      hasUV = true;
    } else {
      uvs = new Float32Array(vertexCount * 2);
    }

    // ---- 颜色：统一成 RGBA8，着色器里声明成 normalized 的 4 字节
    const colors = toRGBA8(colorsIn, vertexCount);

    const bounds = normalizeBounds(mesh.bounds) || computeBounds(positions, vertexCount);

    // ---- 索引类型：超过 65535 顶点必须 32 位
    let indexType = gl.UNSIGNED_SHORT;
    let indexData = indices;
    if (vertexCount > 65535) {
      if (!this.isWebGL2 && !gl.getExtension('OES_element_index_uint')) {
        throw new Error('模型顶点数超过 65535，但当前浏览器不支持 32 位索引，请减少方块数量');
      }
      indexType = gl.UNSIGNED_INT;
      if (!(indices instanceof Uint32Array)) indexData = Uint32Array.from(indices);
    } else if (!(indices instanceof Uint16Array)) {
      indexData = Uint16Array.from(indices);
    }

    this._freeMesh();
    const bufs = {
      position: gl.createBuffer(),
      normal: gl.createBuffer(),
      uv: gl.createBuffer(),
      color: gl.createBuffer(),
      index: gl.createBuffer(),
    };
    gl.bindBuffer(gl.ARRAY_BUFFER, bufs.position);
    gl.bufferData(gl.ARRAY_BUFFER, positions, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufs.normal);
    gl.bufferData(gl.ARRAY_BUFFER, normals, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufs.uv);
    gl.bufferData(gl.ARRAY_BUFFER, uvs, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufs.color);
    gl.bufferData(gl.ARRAY_BUFFER, colors, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, bufs.index);
    gl.bufferData(gl.ELEMENT_ARRAY_BUFFER, indexData, gl.STATIC_DRAW);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, null);

    this._meshBufs = bufs;
    this._indexType = indexType;
    this._drawCount = indexData.length;
    this._hasUV = hasUV;
    this._forceColor = mesh.mode === 'color';
    this._forceTexture = mesh.mode === 'texture';
    this._bounds = bounds;
    this._stats.vertices = vertexCount;
    this._stats.triangles = Math.floor(indexData.length / 3);

    if (this.isWebGL2) this._meshVAO = this._createMeshVAO(bufs);

    // 保留引用：上下文恢复后要能原样重传
    this._mesh = {
      positions, normals, uvs, colors, indices: indexData, mode: mesh.mode, bounds,
    };

    this._rebuildOverlay(true);
    return { vertexCount, triangleCount: this._stats.triangles, bounds };
  }

  _createMeshVAO(bufs) {
    const gl = this.gl;
    const vao = gl.createVertexArray();
    gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufs.position);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufs.normal);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufs.uv);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufs.color);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, bufs.index);
    gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);
    return vao;
  }

  _freeMesh() {
    const gl = this.gl;
    if (!gl) return;
    if (this._meshVAO) { gl.deleteVertexArray(this._meshVAO); this._meshVAO = null; }
    if (this._meshBufs) {
      for (const key of Object.keys(this._meshBufs)) {
        const b = this._meshBufs[key];
        if (b) gl.deleteBuffer(b);
      }
      this._meshBufs = null;
    }
    this._drawCount = 0;
  }

  _bindMeshAttribs() {
    const gl = this.gl;
    const bufs = this._meshBufs;
    if (!bufs) return;
    if (this.isWebGL2 && this._meshVAO) {
      gl.bindVertexArray(this._meshVAO);
      return;
    }
    // WebGL1 没有 VAO（或者扩展不可用），每次重绑
    gl.bindBuffer(gl.ARRAY_BUFFER, bufs.position);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufs.normal);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufs.uv);
    gl.enableVertexAttribArray(2);
    gl.vertexAttribPointer(2, 2, gl.FLOAT, false, 0, 0);
    gl.bindBuffer(gl.ARRAY_BUFFER, bufs.color);
    gl.enableVertexAttribArray(3);
    gl.vertexAttribPointer(3, 4, gl.UNSIGNED_BYTE, true, 0, 0);
    gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, bufs.index);
  }

  /* ------------------------------------------------------------------ 图集 */

  /**
   * 上传方块贴图图集。
   * @param {ImageBitmap|HTMLImageElement|HTMLCanvasElement|null} source
   * @param {{flipY?:boolean, wrap?:'clamp'|'repeat'}} [opts]
   *        ImageBitmap 的翻转必须在 createImageBitmap 时处理，这里只能对 Image 生效。
   */
  setAtlas(source, opts = {}) {
    const gl = this.gl;
    if (!gl) throw new Error('ViewerScene 尚未 init()，无法上传贴图');

    if (!source) {
      if (this._atlas) { gl.deleteTexture(this._atlas); this._atlas = null; }
      this._atlasImage = null;
      return;
    }

    const width = source.width || source.videoWidth || 0;
    const height = source.height || source.videoHeight || 0;
    if (!width || !height) {
      throw new Error('贴图图集尺寸为 0：图片可能还没解码完成');
    }

    const isPOT = (n) => (n & (n - 1)) === 0;
    const pot = isPOT(width) && isPOT(height);
    // mipmap 默认关掉（opts.mipmap === true 才开）。
    // 原因：方块图集是一堆 16×16 小图拼起来的，一旦生成 mipmap，缩小视距时各层
    // 会把相邻贴图块与块间填充色平均到一起，整栋建筑糊成一片纯灰 —— 像素风本来
    // 也不该用线性缩小。真要看远处，用 NEAREST 的锯齿反而更像原版。
    const allowMip = opts.mipmap === true && (this.isWebGL2 || pot);

    if (!this._atlas) this._atlas = gl.createTexture();
    gl.bindTexture(gl.TEXTURE_2D, this._atlas);

    // 像素风：放大用 NEAREST 保持硬边；缩小用 mipmap 防止远处闪烁
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, opts.flipY ? 1 : 0);
    gl.pixelStorei(gl.UNPACK_PREMULTIPLY_ALPHA_WEBGL, false);
    try {
      gl.texImage2D(gl.TEXTURE_2D, 0, gl.RGBA, gl.RGBA, gl.UNSIGNED_BYTE, source);
    } catch (err) {
      gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);
      throw new Error(`上传贴图失败：${err && err.message ? err.message : err}`);
    }
    gl.pixelStorei(gl.UNPACK_FLIP_Y_WEBGL, 0);

    const wrap = (opts.wrap === 'repeat' && allowMip) ? gl.REPEAT : gl.CLAMP_TO_EDGE;
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_S, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_WRAP_T, wrap);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MAG_FILTER, gl.NEAREST);
    gl.texParameteri(gl.TEXTURE_2D, gl.TEXTURE_MIN_FILTER, allowMip ? gl.NEAREST_MIPMAP_LINEAR : gl.NEAREST);
    if (allowMip) gl.generateMipmap(gl.TEXTURE_2D);

    // 斜视时方块边缘会糊成一片，各向异性过滤能救回来（有就用，没有也不影响）
    const aniso = gl.getExtension('EXT_texture_filter_anisotropic')
      || gl.getExtension('WEBKIT_EXT_texture_filter_anisotropic');
    if (aniso && allowMip) {
      const max = gl.getParameter(aniso.MAX_TEXTURE_MAX_ANISOTROPY_EXT) || 1;
      gl.texParameterf(gl.TEXTURE_2D, aniso.TEXTURE_MAX_ANISOTROPY_EXT, Math.min(4, max));
    }

    gl.bindTexture(gl.TEXTURE_2D, null);
    this._atlasImage = source;
    this._atlasOpts = opts;
  }

  /* ------------------------------------------------------------- 网格/坐标轴 */

  _overlayKey() {
    if (!this._bounds) return 'none';
    const b = this._bounds;
    return `${b.min.x}|${b.min.y}|${b.min.z}|${b.size.x}|${b.size.y}|${b.size.z}`;
  }

  _rebuildOverlay(force = false) {
    const gl = this.gl;
    if (!gl) return;
    const key = this._overlayKey();
    if (!force && key === this._overlayBuiltKey) return;
    this._overlayBuiltKey = key;

    this._freeOverlay(this._grid);
    this._freeOverlay(this._axes);
    this._grid = null;
    this._axes = null;
    if (!this._bounds) return;

    this._grid = this._buildGrid(this._bounds);
    this._axes = this._buildAxes(this._bounds);
  }

  _buildGrid(bounds) {
    const gl = this.gl;
    const spanX = Math.max(bounds.size.x, 1);
    const spanZ = Math.max(bounds.size.z, 1);
    const maxSpan = Math.max(spanX, spanZ);

    // 网格边长按模型尺寸自适应，但线数封顶，避免大模型生成几万条线
    let extent = Math.min(512, Math.max(16, Math.ceil(maxSpan * 0.75)));
    let step = 1;
    while ((extent * 2) / step > 320) step *= 2;
    extent = Math.ceil(extent / step) * step;

    const verts = [];
    const push = (x, z, color) => {
      verts.push(x, 0, z, color[0], color[1], color[2]);
    };
    const minor = this._colors.grid;
    const major = this._colors.gridMajor;
    const count = extent / step;

    for (let i = -count; i <= count; i++) {
      const p = i * step;
      const color = i === 0 ? major : minor;
      push(-extent, p, color); push(extent, p, color);   // 平行于 X
      push(p, -extent, color); push(p, extent, color);   // 平行于 Z
    }

    const data = new Float32Array(verts);
    const vao = this.isWebGL2 ? gl.createVertexArray() : null;
    const buf = gl.createBuffer();
    if (vao) gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
    if (vao) gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    const cx = Math.round(bounds.center.x);
    const cz = Math.round(bounds.center.z);
    const model = translate(identity(), [cx, bounds.min.y, cz]);

    return {
      vao, buf, count: data.length / 6, model,
      fade: [extent * 0.55, extent * 1.02],
      fadeCenter: [0, 0],       // 几何本身就是以原点为中心生成的
      fadeEnabled: true,
      opacity: 0.5,
    };
  }

  _buildAxes(bounds) {
    const gl = this.gl;
    const len = Math.min(96, Math.max(8, Math.max(bounds.size.x, bounds.size.y, bounds.size.z) * 0.55));
    const o = bounds.min;
    const verts = [];
    const line = (dx, dy, dz, color) => {
      verts.push(o.x, o.y, o.z, color[0], color[1], color[2]);
      verts.push(o.x + dx, o.y + dy, o.z + dz, color[0], color[1], color[2]);
    };
    line(len, 0, 0, this._colors.axisX);
    line(0, len, 0, this._colors.axisY);
    line(0, 0, len, this._colors.axisZ);

    const data = new Float32Array(verts);
    const vao = this.isWebGL2 ? gl.createVertexArray() : null;
    const buf = gl.createBuffer();
    if (vao) gl.bindVertexArray(vao);
    gl.bindBuffer(gl.ARRAY_BUFFER, buf);
    gl.bufferData(gl.ARRAY_BUFFER, data, gl.STATIC_DRAW);
    gl.enableVertexAttribArray(0);
    gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
    gl.enableVertexAttribArray(1);
    gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
    if (vao) gl.bindVertexArray(null);
    gl.bindBuffer(gl.ARRAY_BUFFER, null);

    return {
      vao, buf, count: data.length / 6, model: identity(),
      fade: [0, 1],
      fadeCenter: [0, 0],
      fadeEnabled: false,   // 坐标轴是定位参照物，不能被淡出
      opacity: 0.95,
    };
  }

  _freeOverlay(overlay) {
    const gl = this.gl;
    if (!gl || !overlay) return;
    if (overlay.vao) gl.deleteVertexArray(overlay.vao);
    if (overlay.buf) gl.deleteBuffer(overlay.buf);
  }

  /* ------------------------------------------------------------------ 选项 */

  /** 运行时开关：{grid, axes, outline, ambient, fog, background, cull} */
  setOptions(patch = {}) {
    const p = patch || {};
    if ('grid' in p) this.options.grid = !!p.grid;
    if ('axes' in p) this.options.axes = !!p.axes;
    if ('outline' in p) this.options.outline = !!p.outline;
    if ('ambient' in p) {
      const a = Number(p.ambient);
      this.options.ambient = Number.isFinite(a) ? Math.min(Math.max(a, 0), 3) : 1;
    }
    if ('fog' in p) this.options.fog = p.fog === null ? true : p.fog;
    if ('cull' in p && ['back', 'front', 'none'].includes(p.cull)) this.options.cull = p.cull;
    if ('background' in p) {
      this.options.background = p.background;
      this._applyBackground();
    }
    return this;
  }

  /** 模型矩阵（默认单位阵）。用于整体平移/旋转模型而不改网格数据。 */
  setModelMatrix(m) {
    this._model = m ? Float32Array.from(m) : identity();
    return this;
  }

  /* ------------------------------------------------------------------ 渲染 */

  /**
   * 画一帧。每帧调用一次；camera 省略时沿用上一次的相机。
   * @param {{position:any, target:any, fov?:number, near?:number, far?:number, up?:any}} camera
   */
  render(camera) {
    const gl = this.gl;
    if (!gl || this._contextLost || this._disposed) return;
    if (camera) this._lastCamera = camera;
    const cam = this._lastCamera;

    if (this._needsResize) this.resize();

    gl.bindFramebuffer(gl.FRAMEBUFFER, null);
    gl.clearColor(this._bgColor[0], this._bgColor[1], this._bgColor[2], this._clearAlpha);
    gl.clearDepth(0);   // 负视锥下"最远"是 0
    gl.clear(gl.COLOR_BUFFER_BIT | gl.DEPTH_BUFFER_BIT);
    this._stats.drawCalls = 0;

    if (!cam || !this._drawCount) return;

    const pos = vec3(cam.position, [0, 0, 1]);
    const target = vec3(cam.target || cam.lookAt, [0, 0, 0]);
    const up = vec3(cam.up, [0, 1, 0]);
    const fov = Number.isFinite(cam.fov) ? cam.fov : 50;
    const aspect = this.canvas.height > 0 ? this.canvas.width / this.canvas.height : 1;
    const near = Number.isFinite(cam.near) ? cam.near : 0.05;
    const far = Number.isFinite(cam.far) ? cam.far : 4000;

    if (cam.viewProjection && cam.viewProjection.length >= 16) {
      multiply(this._mvp, cam.viewProjection, this._model);
    } else {
      lookAt(this._view, pos, target, up);
      perspectiveReverseZ(this._proj, fov * DEG2RAD, aspect, near, far);
      multiply(this._mvp, this._proj, this._view);
      multiply(this._mvp, this._mvp, this._model);
    }

    const camDist = Math.max(Math.hypot(pos[0] - target[0], pos[1] - target[1], pos[2] - target[2]), 1e-4);

    gl.enable(gl.DEPTH_TEST);
    gl.depthFunc(gl.GREATER);   // 负视锥：深度值越大越近
    gl.depthMask(true);
    gl.disable(gl.BLEND);
    this._applyCull();

    if (this.options.outline) {
      this._drawOutline(pos, fov, camDist);
      // 描边临时改过 cullFace，画主体前恢复用户选的剔除模式
      this._applyCull();
    }
    this._drawMesh(pos, camDist, near, far);

    if (this.options.grid || this.options.axes) {
      gl.enable(gl.BLEND);
      gl.blendFunc(gl.SRC_ALPHA, gl.ONE_MINUS_SRC_ALPHA);
      gl.depthMask(false);   // 网格不写深度，免得挡住后面再画的元素
      if (this.options.grid) this._drawOverlay(this._grid, pos, target, up, fov, aspect, near, far);
      if (this.options.axes) this._drawOverlay(this._axes, pos, target, up, fov, aspect, near, far);
      gl.depthMask(true);
      gl.disable(gl.BLEND);
    }

    if (this.isWebGL2) gl.bindVertexArray(null);
  }

  _applyCull() {
    const gl = this.gl;
    if (this.options.cull === 'none') {
      gl.disable(gl.CULL_FACE);
      return;
    }
    gl.enable(gl.CULL_FACE);
    gl.cullFace(this.options.cull === 'front' ? gl.FRONT : gl.BACK);
    gl.frontFace(gl.CCW);
  }

  _useTexture() {
    if (this._forceColor) return false;
    if (this._forceTexture) return !!this._atlas;
    return !!this._atlas && this._hasUV;
  }

  _drawMesh(pos, camDist, near, far) {
    const gl = this.gl;
    const bounds = this._bounds;
    const prog = this._prog;
    gl.useProgram(prog);
    this._bindMeshAttribs();

    gl.uniformMatrix4fv(this._u.uMVP, false, this._mvp);
    gl.uniformMatrix4fv(this._u.uModel, false, this._model);
    gl.uniform3fv(this._u.uCameraPos, pos);

    const useTex = this._useTexture();
    gl.uniform1i(this._u.uMode, useTex ? 1 : 0);
    gl.activeTexture(gl.TEXTURE0);
    gl.bindTexture(gl.TEXTURE_2D, useTex ? this._atlas : this._whiteTex);
    gl.uniform1i(this._u.uAtlas, 0);

    const amb = this.options.ambient;
    gl.uniform3f(this._u.uAmbientColor, LIGHT.ambient[0] * amb, LIGHT.ambient[1] * amb, LIGHT.ambient[2] * amb);
    gl.uniform3fv(this._u.uLightDir, normalize3(LIGHT.mainDir));
    gl.uniform3fv(this._u.uLightColor, LIGHT.mainColor);
    gl.uniform3fv(this._u.uFillDir, normalize3(LIGHT.fillDir));
    gl.uniform3fv(this._u.uFillColor, LIGHT.fillColor);

    // 雾的远近跟着相机距离走：不管模型多大，远处总是淡出到背景色
    const radius = bounds ? Math.max(bounds.radius, 1) : 8;
    const fogOff = this.options.fog === false;
    const fogNear = camDist + radius * 0.55;
    const fogFar = camDist + radius * 2.6;
    gl.uniform3fv(this._u.uFogColor, this._fogColor);
    gl.uniform2f(this._u.uFogRange, fogNear, Math.max(fogFar, fogNear + 0.001));
    gl.uniform1f(this._u.uFogAmount, fogOff ? 0 : 0.85);

    const minY = bounds ? bounds.min.y : 0;
    const height = bounds ? Math.max(bounds.size.y, 0.001) : 1;
    gl.uniform3f(this._u.uAoParams, minY, height, 1);

    gl.drawElements(gl.TRIANGLES, this._drawCount, this._indexType, 0);
    this._stats.drawCalls += 1;
  }

  _drawOutline(pos, fovDeg, camDist) {
    const gl = this.gl;
    const bufs = this._meshBufs;
    if (!bufs) return;

    // 按「目标平面上一像素等于多少世界单位」来定描边宽度，缩放时粗细才稳定
    const pxWorld = (2 * Math.tan(fovDeg * DEG2RAD / 2) * camDist) / Math.max(this.canvas.height, 1);
    const expand = Math.max(pxWorld * 1.4, 1e-4);

    gl.useProgram(this._outlineProg);
    if (this.isWebGL2 && this._meshVAO) {
      gl.bindVertexArray(this._meshVAO);
    } else {
      gl.bindBuffer(gl.ARRAY_BUFFER, bufs.position);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ARRAY_BUFFER, bufs.normal);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 0, 0);
      gl.bindBuffer(gl.ELEMENT_ARRAY_BUFFER, bufs.index);
    }
    gl.uniformMatrix4fv(this._uOutline.uMVP, false, this._mvp);
    gl.uniform1f(this._uOutline.uExpand, expand);
    gl.uniform3fv(this._uOutline.uColor, this._colors.outline);

    // 只画背面：外壳的内壁正好露在模型轮廓之外
    gl.enable(gl.CULL_FACE);
    gl.cullFace(gl.FRONT);
    // 关键：外壳不写深度。体素模型内部全是台阶，逐面外扩的外壳会从相邻方块的
    // 缝隙里钻出来；不写深度的话主体随后一定会盖住它，只在轮廓外留一圈描边。
    gl.depthMask(false);
    gl.drawElements(gl.TRIANGLES, this._drawCount, this._indexType, 0);
    gl.depthMask(true);
    gl.cullFace(gl.BACK);
    this._stats.drawCalls += 1;
  }

  _drawOverlay(overlay, pos, target, up, fov, aspect, near, far) {
    const gl = this.gl;
    if (!overlay || !overlay.count) return;

    const mvp = new Float32Array(16);
    lookAt(this._view, pos, target, up);
    // 必须和主体用同一套（负视锥）投影，否则网格的深度会被判错位置
    perspectiveReverseZ(this._proj, fov * DEG2RAD, aspect, near, far);
    multiply(mvp, this._proj, this._view);
    multiply(mvp, mvp, overlay.model);

    gl.useProgram(this._lineProg);
    if (this.isWebGL2 && overlay.vao) {
      gl.bindVertexArray(overlay.vao);
    } else {
      gl.bindBuffer(gl.ARRAY_BUFFER, overlay.buf);
      gl.enableVertexAttribArray(0);
      gl.vertexAttribPointer(0, 3, gl.FLOAT, false, 24, 0);
      gl.enableVertexAttribArray(1);
      gl.vertexAttribPointer(1, 3, gl.FLOAT, false, 24, 12);
    }
    gl.uniformMatrix4fv(this._uLine.uMVP, false, mvp);
    gl.uniform2f(this._uLine.uFadeRange, overlay.fade[0], overlay.fade[1]);
    gl.uniform2f(this._uLine.uFadeCenter, overlay.fadeCenter[0], overlay.fadeCenter[1]);
    gl.uniform1f(this._uLine.uFadeEnable, overlay.fadeEnabled ? 1 : 0);
    gl.uniform1f(this._uLine.uOpacity, overlay.opacity);
    gl.drawArrays(gl.LINES, 0, overlay.count);
    this._stats.drawCalls += 1;
  }

  /* ------------------------------------------------------------------ 截图 */

  /**
   * 导出 PNG dataURL。
   * 注意：preserveDrawingBuffer 为 false 时必须在同一个任务里「先画后读」，
   * 这里每次都会重画一帧，所以两种配置都能拿到内容。
   */
  screenshot({ opaque = false, type = 'image/png', quality } = {}) {
    if (!this.gl || this._contextLost) throw new Error('渲染器不可用，无法截图');
    if (this._needsResize) this.resize();

    // 透明清屏导出的 PNG 在图片查看器里是黑底，需要背景时这一次用雾色铺满再画
    const prevAlpha = this._clearAlpha;
    if (opaque) {
      this._clearAlpha = 1;
      this._bgColor = this._fogColor;
    }
    try {
      this.render(this._lastCamera);
      return this.canvas.toDataURL(type, quality);
    } finally {
      this._clearAlpha = prevAlpha;
      this._applyBackground();
    }
  }

  /* ------------------------------------------------------------------ 查询 */

  /** 供 HUD 使用的运行时统计 */
  getStats() {
    return { ...this._stats, webgl2: this.isWebGL2, lost: this._contextLost };
  }

  /** 当前网格的包围盒（副本），可直接喂给 controls.fitToBox */
  getBounds() {
    if (!this._bounds) return null;
    const b = this._bounds;
    return {
      min: { ...b.min },
      max: { ...b.max },
      center: { ...b.center },
      size: { ...b.size },
      radius: b.radius,
    };
  }

  /** 是否有可绘制的几何 */
  get hasMesh() { return this._drawCount > 0; }

  /** 上下文是否处于丢失状态（UI 可据此禁用工具栏） */
  get contextLost() { return this._contextLost || this._disposed; }
}

/* ============================================================================
 * §6 网格预处理工具
 * ========================================================================== */

function normalize3(v) {
  const len = Math.hypot(v[0], v[1], v[2]) || 1;
  return [v[0] / len, v[1] / len, v[2] / len];
}

function normalizeNormals(normals, count) {
  for (let i = 0; i < count; i++) {
    const x = normals[i * 3];
    const y = normals[i * 3 + 1];
    const z = normals[i * 3 + 2];
    const len = Math.hypot(x, y, z);
    if (len > 1e-8) {
      normals[i * 3] = x / len;
      normals[i * 3 + 1] = y / len;
      normals[i * 3 + 2] = z / len;
    } else {
      normals[i * 3] = 0;
      normals[i * 3 + 1] = 1;
      normals[i * 3 + 2] = 0;
    }
  }
}

/**
 * 按三角形面积加权累加顶点法线。
 * 非索引的方块网格每个顶点只属于一个三角形，结果就是平面着色；
 * 索引网格会得到平滑法线（只在生成器没给法线时兜底）。
 */
function computeNormals(positions, indices, vertexCount) {
  const normals = new Float32Array(vertexCount * 3);
  for (let i = 0; i + 2 < indices.length; i += 3) {
    const ia = indices[i] * 3;
    const ib = indices[i + 1] * 3;
    const ic = indices[i + 2] * 3;
    const ax = positions[ia], ay = positions[ia + 1], az = positions[ia + 2];
    const bx = positions[ib], by = positions[ib + 1], bz = positions[ib + 2];
    const cx = positions[ic], cy = positions[ic + 1], cz = positions[ic + 2];
    const e1x = bx - ax, e1y = by - ay, e1z = bz - az;
    const e2x = cx - ax, e2y = cy - ay, e2z = cz - az;
    const nx = e1y * e2z - e1z * e2y;
    const ny = e1z * e2x - e1x * e2z;
    const nz = e1x * e2y - e1y * e2x;
    normals[ia] += nx; normals[ia + 1] += ny; normals[ia + 2] += nz;
    normals[ib] += nx; normals[ib + 1] += ny; normals[ib + 2] += nz;
    normals[ic] += nx; normals[ic + 1] += ny; normals[ic + 2] += nz;
  }
  normalizeNormals(normals, vertexCount);
  return normals;
}

function computeBounds(positions, vertexCount) {
  let minX = Infinity, minY = Infinity, minZ = Infinity;
  let maxX = -Infinity, maxY = -Infinity, maxZ = -Infinity;
  for (let i = 0; i < vertexCount; i++) {
    const x = positions[i * 3];
    const y = positions[i * 3 + 1];
    const z = positions[i * 3 + 2];
    if (x < minX) minX = x;
    if (y < minY) minY = y;
    if (z < minZ) minZ = z;
    if (x > maxX) maxX = x;
    if (y > maxY) maxY = y;
    if (z > maxZ) maxZ = z;
  }
  if (!Number.isFinite(minX)) return normalizeBounds({ min: [0, 0, 0], max: [0, 0, 0] });
  return normalizeBounds({ min: [minX, minY, minZ], max: [maxX, maxY, maxZ] });
}

/** 颜色统一成 RGBA8（着色器里按 normalized UNSIGNED_BYTE 读） */
function toRGBA8(src, vertexCount) {
  const out = new Uint8Array(vertexCount * 4);
  if (!src) {
    out.fill(255);
    return out;
  }
  if (src instanceof Uint8Array || src instanceof Uint8ClampedArray) {
    if (src.length >= vertexCount * 4) {
      out.set(src.subarray(0, vertexCount * 4));
    } else if (src.length >= vertexCount * 3) {
      for (let i = 0; i < vertexCount; i++) {
        out[i * 4] = src[i * 3];
        out[i * 4 + 1] = src[i * 3 + 1];
        out[i * 4 + 2] = src[i * 3 + 2];
        out[i * 4 + 3] = 255;
      }
    } else {
      out.fill(255);
    }
    return out;
  }
  if (src instanceof Float32Array) {
    // 浮点色按 0..1 解释；超过 1 的一律当 0..255 处理，容忍生成器用 255 标度
    let max = 0;
    for (let i = 0; i < Math.min(src.length, 64); i++) max = Math.max(max, src[i]);
    const scale = max > 1.0001 ? 1 : 255;
    const stride = src.length >= vertexCount * 4 ? 4 : 3;
    for (let i = 0; i < vertexCount; i++) {
      const s = i * stride;
      out[i * 4] = clamp255(src[s] * scale);
      out[i * 4 + 1] = clamp255(src[s + 1] * scale);
      out[i * 4 + 2] = clamp255(src[s + 2] * scale);
      out[i * 4 + 3] = stride === 4 ? clamp255(src[s + 3] * scale) : 255;
    }
    return out;
  }
  rlog.warn('无法识别的 colors 类型，已回退为全白');
  out.fill(255);
  return out;
}

function clamp255(v) {
  const n = Number.isFinite(v) ? v : 255;
  return n <= 0 ? 0 : n >= 255 ? 255 : Math.round(n);
}

export default ViewerScene;
