// @module viewer/render/controls
// @depends viewer/render/scene
//
// 轨道控制器：左键旋转 / 滚轮缩放 / 右键中键平移 / 双指缩放平移 / 方向键旋转 / 双击复位。
// 只改 camera 对象的 position 与 target，不碰渲染器——scene.render(camera) 每帧读一次即可。
//
// camera 形状（与 scene.js 共用同一契约）：
//   { position:{x,y,z}, target:{x,y,z}, fov?:50(度), near?, far?, up?:[0,1,0] }

import { normalizeBounds } from './scene.js';

const DEG2RAD = Math.PI / 180;
const TWO_PI = Math.PI * 2;

const DEFAULTS = {
  enabled: true,
  enableRotate: true,
  enableZoom: true,
  enablePan: true,
  enableDamping: true,
  dampingFactor: 0.18,        // 每 1/60s 衰减掉的比例，越大越"黏"
  rotateSpeed: 1,
  zoomSpeed: 1,
  panSpeed: 1,
  minDistance: 1,
  maxDistance: 2000,
  minPolarAngle: 1 * DEG2RAD,      // 仰角上限 +89°
  maxPolarAngle: 179 * DEG2RAD,    // 仰角下限 -89°
  autoRotate: false,
  autoRotateSpeed: 0.35,      // 弧度/秒
  keyRotateSpeed: 1.6,        // 弧度/秒
  keyZoomSpeed: 1.1,          // 每秒缩放指数
  resetOnDoubleClick: true,
  focusOnPointer: true,
  dragClass: 'is-dragging',   // 与 viewer.css 的 .viewer-canvas-wrap.is-dragging 对齐
  dragTarget: null,           // 默认 canvas.parentElement
  keyTarget: null,            // 默认 canvas 本身（需要 tabindex 才能收键盘）
  enhanceA11y: true,
};

const HANDLED_KEYS = new Set([
  'ArrowLeft', 'ArrowRight', 'ArrowUp', 'ArrowDown',
  '+', '=', '-', '_', 'Home', '0',
]);

function clamp(n, min, max) {
  return n < min ? min : n > max ? max : n;
}

/** 读成 {x,y,z}，容忍数组 / TypedArray / 缺字段 */
function readVec3(v, fallback = { x: 0, y: 0, z: 0 }) {
  if (v == null) return { x: fallback.x, y: fallback.y, z: fallback.z };
  if (Array.isArray(v) || ArrayBuffer.isView(v)) {
    return { x: Number(v[0]) || 0, y: Number(v[1]) || 0, z: Number(v[2]) || 0 };
  }
  if (typeof v === 'object') {
    return { x: Number(v.x) || 0, y: Number(v.y) || 0, z: Number(v.z) || 0 };
  }
  return { x: fallback.x, y: fallback.y, z: fallback.z };
}

/** 写回原对象（数组还是对象都保持原样），返回写入后的引用 */
function writeVec3(target, x, y, z) {
  if (target && (Array.isArray(target) || ArrayBuffer.isView(target))) {
    target[0] = x; target[1] = y; target[2] = z;
    return target;
  }
  if (target && typeof target === 'object') {
    target.x = x; target.y = y; target.z = z;
    return target;
  }
  return { x, y, z };
}

function ensureVec3(holder, key, fallback) {
  const v = holder[key];
  if (v && (Array.isArray(v) || ArrayBuffer.isView(v) || typeof v === 'object')) return v;
  holder[key] = { x: fallback.x, y: fallback.y, z: fallback.z };
  return holder[key];
}

/* ============================================================================
 * fitCameraToBox —— 把相机摆到刚好框住包围盒的位置
 * ========================================================================== */

/**
 * @param {object} camera 会被就地修改 position / target / near / far
 * @param {object} bounds {min,max} | {center,size} | [x0,y0,z0,x1,y1,z1]
 * @param {{padding?:number, aspect?:number, keepAngles?:boolean, adjustClip?:boolean, minDistance?:number}} [options]
 * @returns {{center:object, radius:number, distance:number, position:object, target:object, near:number, far:number}}
 */
export function fitCameraToBox(camera, bounds, options = {}) {
  const box = normalizeBounds(bounds);
  if (!box) {
    throw new TypeError('fitCameraToBox 需要有效包围盒：{min,max} / {center,size} / [x0,y0,z0,x1,y1,z1]');
  }
  if (!camera || typeof camera !== 'object') {
    throw new TypeError('fitCameraToBox 需要一个 camera 对象');
  }

  const opts = {
    padding: 1.25,
    keepAngles: true,
    adjustClip: true,
    minDistance: 0.01,
    ...options,
  };

  const fovDeg = Number.isFinite(camera.fov) ? camera.fov : 50;
  const vFov = Math.max(fovDeg, 1) * DEG2RAD;
  let aspect = Number.isFinite(opts.aspect) ? opts.aspect : (Number.isFinite(camera.aspect) ? camera.aspect : 1);
  aspect = Math.max(aspect, 1e-3);
  // 竖屏时水平视角更窄，必须用两者中较小的半角来算距离，否则模型左右会被切掉
  const hFov = 2 * Math.atan(Math.tan(vFov / 2) * aspect);
  const halfAngle = Math.max(Math.min(vFov, hFov) / 2, 1e-3);
  const radius = Math.max(box.radius, 1e-3);
  const padding = Math.max(Number(opts.padding) || 1, 1);
  const distance = Math.max((radius / Math.sin(halfAngle)) * padding, Number(opts.minDistance) || 0.01);

  // 默认沿用当前视角方向；相机贴在目标上（退化）时退回等轴测
  const eye = readVec3(camera.position, { x: 0, y: 0, z: 1 });
  const look = readVec3(camera.target, { x: 0, y: 0, z: 0 });
  let dx = eye.x - look.x;
  let dy = eye.y - look.y;
  let dz = eye.z - look.z;
  let len = Math.hypot(dx, dy, dz);
  if (!opts.keepAngles || !Number.isFinite(len) || len < 1e-4) {
    const theta = Math.PI / 4;
    const phi = Math.PI / 3;
    dx = Math.sin(phi) * Math.sin(theta);
    dy = Math.cos(phi);
    dz = Math.sin(phi) * Math.cos(theta);
    len = 1;
  }
  dx /= len; dy /= len; dz /= len;

  const center = { x: box.center.x, y: box.center.y, z: box.center.z };
  const position = {
    x: center.x + dx * distance,
    y: center.y + dy * distance,
    z: center.z + dz * distance,
  };

  camera.position = writeVec3(ensureVec3(camera, 'position', position), position.x, position.y, position.z);
  camera.target = writeVec3(ensureVec3(camera, 'target', center), center.x, center.y, center.z);

  let near = Number.isFinite(camera.near) ? camera.near : 0.05;
  let far = Number.isFinite(camera.far) ? camera.far : 4000;
  if (opts.adjustClip) {
    // 深度精度取决于 near/far 的比值，跟着模型尺寸收紧能明显减少 Z 冲突
    near = Math.max(distance - radius * 1.6, distance * 0.005, 0.01);
    far = distance + radius * 3.5 + 1;
    camera.near = near;
    camera.far = far;
  }

  return { center, radius, distance, position, target: center, near, far };
}

/* ============================================================================
 * OrbitControls
 * ========================================================================== */

export class OrbitControls {
  constructor(camera, domElement, options = {}) {
    if (!camera || typeof camera !== 'object') {
      throw new TypeError('OrbitControls 需要一个 camera 对象');
    }
    if (!domElement || typeof domElement.addEventListener !== 'function') {
      throw new TypeError('OrbitControls 需要一个 DOM 元素');
    }

    this.camera = camera;
    this.domElement = domElement;
    this.options = { ...DEFAULTS, ...(options || {}) };

    // 相机缺字段就补齐，避免外部只传了 position 时每帧都在算 NaN
    if (!camera.position) camera.position = { x: 0, y: 0, z: 5 };
    if (!camera.target) camera.target = { x: 0, y: 0, z: 0 };
    if (!Number.isFinite(camera.fov)) camera.fov = 50;
    if (!Number.isFinite(camera.near)) camera.near = 0.05;
    if (!Number.isFinite(camera.far)) camera.far = 4000;
    if (!camera.up) camera.up = [0, 1, 0];

    this.enabled = this.options.enabled !== false;
    this.enableRotate = this.options.enableRotate !== false;
    this.enableZoom = this.options.enableZoom !== false;
    this.enablePan = this.options.enablePan !== false;
    this.enableDamping = this.options.enableDamping !== false;
    this.dampingFactor = clamp(Number(this.options.dampingFactor) || 0, 0, 0.95);
    this.rotateSpeed = Number(this.options.rotateSpeed) || 1;
    this.zoomSpeed = Number(this.options.zoomSpeed) || 1;
    this.panSpeed = Number(this.options.panSpeed) || 1;
    this.minDistance = Math.max(Number(this.options.minDistance) || 0.01, 1e-3);
    this.maxDistance = Math.max(Number(this.options.maxDistance) || 2000, this.minDistance);
    this.minPolarAngle = clamp(Number(this.options.minPolarAngle) || 0, 0, Math.PI);
    this.maxPolarAngle = clamp(Number(this.options.maxPolarAngle) || Math.PI, this.minPolarAngle, Math.PI);
    this.autoRotate = !!this.options.autoRotate;
    this.autoRotateSpeed = Number(this.options.autoRotateSpeed) || 0.35;
    this.keyRotateSpeed = Number(this.options.keyRotateSpeed) || 1.6;
    this.keyZoomSpeed = Number(this.options.keyZoomSpeed) || 1.1;
    this.resetOnDoubleClick = this.options.resetOnDoubleClick !== false;

    this.target = readVec3(camera.target);
    this._spherical = { radius: 5, theta: 0, phi: Math.PI / 3 };
    this._delta = { theta: 0, phi: 0 };
    this._panDelta = { x: 0, y: 0, z: 0 };
    this._zoomFactor = 1;
    this._keys = new Set();
    this._pointers = new Map();
    this._mode = 'none';
    this._last = { x: 0, y: 0 };
    this._pinch = null;
    this._dragCount = 0;
    this._lastApplied = readVec3(camera.position);
    this._home = null;

    this._onPointerDown = this._handlePointerDown.bind(this);
    this._onPointerMove = this._handlePointerMove.bind(this);
    this._onPointerUp = this._handlePointerUp.bind(this);
    this._onWheel = this._handleWheel.bind(this);
    this._onKeyDown = this._handleKeyDown.bind(this);
    this._onKeyUp = this._handleKeyUp.bind(this);
    this._onBlur = this._handleBlur.bind(this);
    this._onContextMenu = (e) => { if (this.enablePan) e.preventDefault(); };
    this._onDblClick = (e) => { if (this.resetOnDoubleClick) { e.preventDefault(); this.reset(); } };

    this.syncFromCamera();
    this.saveHome();
    this._bind();
  }

  /* ------------------------------------------------------------------ 绑定 */

  _bind() {
    const el = this.domElement;
    // 触摸设备上必须关掉浏览器手势，否则 pointermove 会被滚动抢走
    this._prevTouchAction = el.style.touchAction;
    if (!el.style.touchAction) el.style.touchAction = 'none';

    el.addEventListener('pointerdown', this._onPointerDown, false);
    el.addEventListener('pointermove', this._onPointerMove, false);
    el.addEventListener('pointerup', this._onPointerUp, false);
    el.addEventListener('pointercancel', this._onPointerUp, false);
    el.addEventListener('lostpointercapture', this._onPointerUp, false);
    el.addEventListener('wheel', this._onWheel, { passive: false });
    el.addEventListener('contextmenu', this._onContextMenu, false);
    el.addEventListener('dblclick', this._onDblClick, false);

    this._keyTarget = this.options.keyTarget || el;
    this._keyTarget.addEventListener('keydown', this._onKeyDown, false);
    this._keyTarget.addEventListener('keyup', this._onKeyUp, false);
    this._keyTarget.addEventListener('blur', this._onBlur, false);

    if (this.options.enhanceA11y) this._enhanceA11y();
  }

  _enhanceA11y() {
    const el = this.domElement;
    // 只有 canvas 能拿到焦点，方向键才有意义；外部已经设过 tabindex 就不动
    if (typeof el.tabIndex !== 'number' || el.tabIndex < 0) el.tabIndex = 0;
    if (!el.hasAttribute('aria-label') && !el.hasAttribute('aria-labelledby')) {
      el.setAttribute('aria-label', '三维模型预览：拖拽旋转，滚轮缩放，右键拖拽平移，方向键旋转，加减号缩放，双击复位');
    }
    el.setAttribute('aria-roledescription', '三维模型预览');
  }

  /** 解绑所有监听并恢复被改过的属性 */
  dispose() {
    const el = this.domElement;
    el.removeEventListener('pointerdown', this._onPointerDown, false);
    el.removeEventListener('pointermove', this._onPointerMove, false);
    el.removeEventListener('pointerup', this._onPointerUp, false);
    el.removeEventListener('pointercancel', this._onPointerUp, false);
    el.removeEventListener('lostpointercapture', this._onPointerUp, false);
    el.removeEventListener('wheel', this._onWheel);
    el.removeEventListener('contextmenu', this._onContextMenu, false);
    el.removeEventListener('dblclick', this._onDblClick, false);

    if (this._keyTarget) {
      this._keyTarget.removeEventListener('keydown', this._onKeyDown, false);
      this._keyTarget.removeEventListener('keyup', this._onKeyUp, false);
      this._keyTarget.removeEventListener('blur', this._onBlur, false);
      this._keyTarget = null;
    }
    el.style.touchAction = this._prevTouchAction || '';
    this._setDragging(false);
    this._pointers.clear();
    this._keys.clear();
  }

  /* ------------------------------------------------------------------ 状态 */

  /** 从相机当前位置反推球坐标（外部改过相机后调用，或 fitCameraToBox 之后） */
  syncFromCamera() {
    const p = readVec3(this.camera.position, { x: 0, y: 0, z: 1 });
    const t = readVec3(this.camera.target, this.target);
    this.target = { x: t.x, y: t.y, z: t.z };

    let dx = p.x - t.x;
    let dy = p.y - t.y;
    let dz = p.z - t.z;
    let radius = Math.hypot(dx, dy, dz);
    if (!Number.isFinite(radius) || radius < 1e-4) {
      // 相机与目标重合：给一个确定的方位，别让 atan2/acos 产生 NaN
      dx = 0; dy = 0; dz = 1; radius = Math.max(this.minDistance, 1);
    }
    this._spherical.radius = radius;
    this._spherical.theta = Math.atan2(dx, dz);
    this._spherical.phi = Math.acos(clamp(dy / radius, -1, 1));
    this._clampSpherical();

    this._delta.theta = 0;
    this._delta.phi = 0;
    this._panDelta.x = 0; this._panDelta.y = 0; this._panDelta.z = 0;
    this._zoomFactor = 1;
    this._lastApplied = { x: p.x, y: p.y, z: p.z };
    return this;
  }

  /** 把当前视角记为复位点 */
  saveHome() {
    this._home = {
      target: { ...this.target },
      spherical: { ...this._spherical },
    };
    return this;
  }

  /** 回到复位点（默认是构造时的视角，fitToBox 之后会更新） */
  reset() {
    if (!this._home) return this;
    this.target = { ...this._home.target };
    this._spherical = { ...this._home.spherical };
    this._delta.theta = 0;
    this._delta.phi = 0;
    this._panDelta.x = 0; this._panDelta.y = 0; this._panDelta.z = 0;
    this._zoomFactor = 1;
    this._clampSpherical();
    this._applyToCamera();
    this._dispatch('change');
    return this;
  }

  setTarget(v) {
    const t = readVec3(v, this.target);
    this.target = { x: t.x, y: t.y, z: t.z };
    this._applyToCamera();
    this._dispatch('change');
    return this;
  }

  setDistance(d) {
    const n = Number(d);
    if (!Number.isFinite(n)) return this;
    this._spherical.radius = clamp(n, this.minDistance, this.maxDistance);
    this._applyToCamera();
    this._dispatch('change');
    return this;
  }

  /** 直接设定方位角/极角（弧度），用于视角预设按钮 */
  setAngles(theta, phi) {
    if (Number.isFinite(theta)) this._spherical.theta = theta;
    if (Number.isFinite(phi)) this._spherical.phi = phi;
    this._clampSpherical();
    this._applyToCamera();
    this._dispatch('change');
    return this;
  }

  getTarget() { return { ...this.target }; }
  getDistance() { return this._spherical.radius; }
  getAzimuthalAngle() { return this._spherical.theta; }
  getPolarAngle() { return this._spherical.phi; }

  /** 供 HUD 展示的视角快照 */
  getState() {
    return {
      target: { ...this.target },
      theta: this._spherical.theta,
      phi: this._spherical.phi,
      distance: this._spherical.radius,
      dragging: this._dragCount > 0,
      autoRotate: this.autoRotate,
    };
  }

  /**
   * 让相机刚好框住包围盒。
   * @param {object} bounds 见 scene.normalizeBounds
   * @param {{padding?:number, keepAngles?:boolean, adjustClip?:boolean}} [options]
   */
  fitToBox(bounds, options = {}) {
    const aspect = this._aspect();
    const result = fitCameraToBox(this.camera, bounds, { aspect, ...options });
    this.syncFromCamera();
    this.saveHome();
    this._dispatch('change');
    return result;
  }

  /* ------------------------------------------------------------------ 每帧 */

  /**
   * 应用累积输入并写回相机。
   * @param {number} dt 距上一帧的秒数
   * @returns {boolean} 相机是否真的动了（UI 据此决定要不要重绘）
   */
  update(dt = 1 / 60) {
    if (!this.enabled) return false;
    // 切标签页回来 dt 可能是几秒，钳住避免一次转半圈
    const d = clamp(Number(dt) || 0, 0, 0.1);

    this._syncIfCameraMoved();
    this._applyKeys(d);

    if (this.autoRotate && this._dragCount === 0) {
      this._delta.theta -= this.autoRotateSpeed * d;
    }

    const decay = this.enableDamping ? Math.pow(1 - this.dampingFactor, d * 60) : 0;

    if (this._delta.theta !== 0 || this._delta.phi !== 0) {
      this._spherical.theta += this._delta.theta;
      this._spherical.phi += this._delta.phi;
      this._delta.theta *= decay;
      this._delta.phi *= decay;
      if (Math.abs(this._delta.theta) < 1e-6) this._delta.theta = 0;
      if (Math.abs(this._delta.phi) < 1e-6) this._delta.phi = 0;
    }

    if (this._panDelta.x !== 0 || this._panDelta.y !== 0 || this._panDelta.z !== 0) {
      this.target.x += this._panDelta.x;
      this.target.y += this._panDelta.y;
      this.target.z += this._panDelta.z;
      this._panDelta.x *= decay;
      this._panDelta.y *= decay;
      this._panDelta.z *= decay;
      if (Math.abs(this._panDelta.x) < 1e-6) this._panDelta.x = 0;
      if (Math.abs(this._panDelta.y) < 1e-6) this._panDelta.y = 0;
      if (Math.abs(this._panDelta.z) < 1e-6) this._panDelta.z = 0;
    }

    // 缩放不做惯性：滚轮一格就该到位，拖着走反而难控制
    if (this._zoomFactor !== 1) {
      this._spherical.radius *= this._zoomFactor;
      this._zoomFactor = 1;
    }

    this._clampSpherical();
    return this._applyToCamera();
  }

  _aspect() {
    const el = this.domElement;
    const w = el.clientWidth || 0;
    const h = el.clientHeight || 0;
    if (w > 0 && h > 0) return w / h;
    return Number.isFinite(this.camera.aspect) && this.camera.aspect > 0 ? this.camera.aspect : 1;
  }

  _clampSpherical() {
    const s = this._spherical;
    s.radius = clamp(s.radius, this.minDistance, this.maxDistance);
    s.phi = clamp(s.phi, this.minPolarAngle, this.maxPolarAngle);
    // 方位角绕多了会累积成很大的数，浮点精度会掉；收拢到 [-π, π]
    if (s.theta > Math.PI || s.theta < -Math.PI) {
      s.theta = ((s.theta + Math.PI) % TWO_PI + TWO_PI) % TWO_PI - Math.PI;
    }
    this.target.x = Number.isFinite(this.target.x) ? this.target.x : 0;
    this.target.y = Number.isFinite(this.target.y) ? this.target.y : 0;
    this.target.z = Number.isFinite(this.target.z) ? this.target.z : 0;
  }

  _applyToCamera() {
    const { radius, theta, phi } = this._spherical;
    const sinPhi = Math.sin(phi);
    const x = this.target.x + radius * sinPhi * Math.sin(theta);
    const y = this.target.y + radius * Math.cos(phi);
    const z = this.target.z + radius * sinPhi * Math.cos(theta);

    const prev = this._lastApplied;
    const moved = Math.abs(prev.x - x) > 1e-6 || Math.abs(prev.y - y) > 1e-6 || Math.abs(prev.z - z) > 1e-6;

    this.camera.position = writeVec3(ensureVec3(this.camera, 'position', { x, y, z }), x, y, z);
    this.camera.target = writeVec3(ensureVec3(this.camera, 'target', this.target), this.target.x, this.target.y, this.target.z);
    this._lastApplied = { x, y, z };
    return moved;
  }

  /** 外部（UI 预设、fitCameraToBox）改过相机时把球坐标拉回来，别跟外部较劲 */
  _syncIfCameraMoved() {
    const p = readVec3(this.camera.position, this._lastApplied);
    const moved = Math.abs(p.x - this._lastApplied.x) > 1e-4
      || Math.abs(p.y - this._lastApplied.y) > 1e-4
      || Math.abs(p.z - this._lastApplied.z) > 1e-4;
    if (moved) this.syncFromCamera();
  }

  /* ------------------------------------------------------------------ 输入 */

  _handlePointerDown(e) {
    if (!this.enabled) return;
    if (e.pointerType === 'mouse' && (e.button < 0 || e.button > 2)) return;

    this._pointers.set(e.pointerId, { x: e.clientX, y: e.clientY });
    try { this.domElement.setPointerCapture(e.pointerId); } catch { /* 合成事件没有可捕获指针 */ }

    if (this._pointers.size === 1) {
      const isMouse = e.pointerType === 'mouse';
      const rotate = !isMouse || e.button === 0;
      const pan = isMouse && (e.button === 1 || e.button === 2);
      this._mode = rotate && this.enableRotate ? 'rotate' : (pan && this.enablePan ? 'pan' : 'none');
      this._last = { x: e.clientX, y: e.clientY };
    } else if (this._pointers.size === 2) {
      this._mode = 'pinch';
      this._pinch = this._readPinch();
    }
    // 双指是同一段拖拽的延续，只能开一次；否则抬手时计数减不回去，
    // is-dragging 会永远挂着、自动旋转也再不会启动
    if (this._mode !== 'none' && this._dragCount === 0) this._beginDrag();

    if (this._mode !== 'none') {
      // 触摸必须阻止默认行为，否则 iOS 会把拖拽当成页面滚动
      if (e.pointerType !== 'mouse' && e.cancelable) e.preventDefault();
      if (this.options.focusOnPointer) {
        try { this.domElement.focus({ preventScroll: true }); } catch { /* 老浏览器不支持参数 */ }
      }
    }
  }

  _handlePointerMove(e) {
    const pointer = this._pointers.get(e.pointerId);
    if (!pointer || this._mode === 'none') return;

    pointer.x = e.clientX;
    pointer.y = e.clientY;

    if (this._mode === 'rotate') {
      this._rotate(e.clientX - this._last.x, e.clientY - this._last.y);
      this._last = { x: e.clientX, y: e.clientY };
    } else if (this._mode === 'pan') {
      this._pan(e.clientX - this._last.x, e.clientY - this._last.y);
      this._last = { x: e.clientX, y: e.clientY };
    } else if (this._mode === 'pinch' && this._pointers.size >= 2) {
      const now = this._readPinch();
      if (now && this._pinch) {
        if (this.enableZoom && now.dist > 0 && this._pinch.dist > 0) {
          this._dolly(this._pinch.dist / now.dist);
        }
        if (this.enablePan) {
          this._pan(now.mid.x - this._pinch.mid.x, now.mid.y - this._pinch.mid.y);
        }
      }
      this._pinch = now;
    }
    if (e.cancelable) e.preventDefault();
  }

  _handlePointerUp(e) {
    if (!this._pointers.has(e.pointerId)) return;
    this._pointers.delete(e.pointerId);
    try { this.domElement.releasePointerCapture(e.pointerId); } catch { /* 已释放 */ }

    if (this._pointers.size === 0) {
      this._mode = 'none';
      this._pinch = null;
      this._endDrag();
      if (this._dragCount > 0) this._dragCount = 0;   // 兜底：任何路径都不该把拖拽状态卡住
    } else if (this._pointers.size === 1) {
      // 双指抬起一根，剩下的那根接着旋转，不要突然停住
      const [rest] = Array.from(this._pointers.values());
      this._mode = this.enableRotate ? 'rotate' : 'none';
      this._last = { x: rest.x, y: rest.y };
      this._pinch = null;
    } else {
      this._pinch = this._readPinch();
    }
  }

  _readPinch() {
    const pts = Array.from(this._pointers.values());
    if (pts.length < 2) return null;
    const [a, b] = pts;
    return {
      dist: Math.hypot(a.x - b.x, a.y - b.y),
      mid: { x: (a.x + b.x) / 2, y: (a.y + b.y) / 2 },
    };
  }

  _handleWheel(e) {
    if (!this.enabled || !this.enableZoom) return;
    e.preventDefault();
    // deltaMode: 0 像素 / 1 行 / 2 页，换算成像素再统一处理
    const unit = e.deltaMode === 1 ? 16 : e.deltaMode === 2 ? 100 : 1;
    const dy = clamp(e.deltaY * unit, -600, 600);
    this._dolly(Math.exp(dy * 0.0012 * this.zoomSpeed));
  }

  _handleKeyDown(e) {
    if (!this.enabled) return;
    if (e.altKey || e.ctrlKey || e.metaKey) return;   // 不抢浏览器/系统快捷键

    if (e.key === 'Shift') { this._keys.add('shift'); return; }
    if (!HANDLED_KEYS.has(e.key)) return;

    this._keys.add(e.key);
    e.preventDefault();   // 方向键默认会滚动页面
    if (e.key === 'Home' || e.key === '0') this.reset();
  }

  _handleKeyUp(e) {
    if (e.key === 'Shift') this._keys.delete('shift');
    else this._keys.delete(e.key);
  }

  _handleBlur() {
    // 切窗口时收不到 keyup，不清空会一直转
    this._keys.clear();
  }

  _applyKeys(d) {
    if (this._keys.size === 0) return;
    const boost = this._keys.has('shift') ? 2.5 : 1;
    let dTheta = 0;
    let dPhi = 0;
    let dZoom = 0;

    if (this._keys.has('ArrowLeft')) dTheta += 1;
    if (this._keys.has('ArrowRight')) dTheta -= 1;
    if (this._keys.has('ArrowUp')) dPhi -= 1;
    if (this._keys.has('ArrowDown')) dPhi += 1;
    if (this._keys.has('+') || this._keys.has('=')) dZoom -= 1;
    if (this._keys.has('-') || this._keys.has('_')) dZoom += 1;

    if (dTheta && this.enableRotate) this._delta.theta += dTheta * this.keyRotateSpeed * boost * d;
    if (dPhi && this.enableRotate) this._delta.phi += dPhi * this.keyRotateSpeed * boost * d;
    if (dZoom && this.enableZoom) this._zoomFactor *= Math.exp(dZoom * this.keyZoomSpeed * boost * d);
  }

  _rotate(dx, dy) {
    const h = this.domElement.clientHeight || 1;
    // 用高度归一会让横竖拖拽的手感一致（同 three.js OrbitControls）
    const factor = (TWO_PI * this.rotateSpeed) / h;
    this._delta.theta -= dx * factor;
    this._delta.phi -= dy * factor;
  }

  _pan(dx, dy) {
    if (dx === 0 && dy === 0) return;
    const h = this.domElement.clientHeight || 1;
    const dist = this._spherical.radius;
    const fov = (Number.isFinite(this.camera.fov) ? this.camera.fov : 50) * DEG2RAD;
    // 目标平面上「一个屏幕像素」对应的世界长度
    const perPixel = (2 * dist * Math.tan(fov / 2)) / h;
    const k = perPixel * this.panSpeed;

    const eye = readVec3(this.camera.position, this._lastApplied);
    let fx = this.target.x - eye.x;
    let fy = this.target.y - eye.y;
    let fz = this.target.z - eye.z;
    const flen = Math.hypot(fx, fy, fz) || 1;
    fx /= flen; fy /= flen; fz /= flen;

    const up = readVec3(this.camera.up, { x: 0, y: 1, z: 0 });
    let rx = fy * up.z - fz * up.y;
    let ry = fz * up.x - fx * up.z;
    let rz = fx * up.y - fy * up.x;
    let rlen = Math.hypot(rx, ry, rz);
    if (rlen < 1e-6) {
      // 视线与 up 平行（俯视/仰视到底），换 X 轴当参考
      rx = 1; ry = 0; rz = 0;
      const dot = fx * rx + fy * ry + fz * rz;
      rx -= fx * dot; ry -= fy * dot; rz -= fz * dot;
      rlen = Math.hypot(rx, ry, rz) || 1;
    }
    rx /= rlen; ry /= rlen; rz /= rlen;

    const ux = ry * fz - rz * fy;
    const uy = rz * fx - rx * fz;
    const uz = rx * fy - ry * fx;

    this._panDelta.x += (-dx * rx + dy * ux) * k;
    this._panDelta.y += (-dx * ry + dy * uy) * k;
    this._panDelta.z += (-dx * rz + dy * uz) * k;
  }

  _dolly(scale) {
    if (!Number.isFinite(scale) || scale <= 0) return;
    // 先夹一次目标半径，避免连续滚轮把值推到极小后再也回不来
    const next = clamp(this._spherical.radius * this._zoomFactor * scale, this.minDistance, this.maxDistance);
    this._zoomFactor = next / this._spherical.radius;
  }

  _beginDrag() {
    this._dragCount += 1;
    if (this._dragCount === 1) {
      this._setDragging(true);
      this._dispatch('start');
    }
  }

  _endDrag() {
    if (this._dragCount === 0) return;
    this._dragCount -= 1;
    if (this._dragCount === 0) {
      this._setDragging(false);
      this._dispatch('end');
    }
  }

  _setDragging(on) {
    const host = this.options.dragTarget || this.domElement.parentElement;
    if (!host || !this.options.dragClass) return;
    host.classList.toggle(this.options.dragClass, on);
  }

  _dispatch(type) {
    if (typeof CustomEvent !== 'function') return;
    try {
      this.domElement.dispatchEvent(new CustomEvent(type, {
        detail: this.getState(),
        bubbles: false,
      }));
    } catch (err) {
      // 事件只是给 UI 的附加信号，抛错不该影响交互
      console.warn('[controls] 派发事件失败', err);
    }
  }
}

export default OrbitControls;
