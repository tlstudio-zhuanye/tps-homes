// @module viewer/voxel/mesher
// @depends ./blockcolors.js
//
// 体素 → 三角网格。这是预览页最重的一步（百万级方块），因此：
//   · 邻居查询全部走一维线性下标（idx = (y*size.z + z)*size.x + x），无哈希、无对象分配；
//   · 只输出与空气相邻的面（面剔除），可选贪心合并把同材质同朝向的相邻面拼成大四边形；
//   · 顶点数据用预分配 TypedArray + 倍增扩容，结束时裁切成精确长度，避免反复分配与碎片；
//   · 超过面数上限直接抛 RangeError，让上层提示用户改用层切片/贪心，而不是把浏览器拖死。
//
// 坐标约定：模型局部坐标，1 单位 = 1 方块，方块 (x,y,z) 占据 [x,x+1]×[y,y+1]×[z,z+1]。
// 三角面绕序为逆时针（右手系，法线朝外），与 three.js 默认 FrontSide 一致。
// UV 约定：归一化到 [0,1] 的图集坐标，默认 (0,0) 对应贴图左下角（three.js texture.flipY = true）；
// 图集若以左上角为 v 原点，传 atlas.vOrigin = 'top' 即可。

import { blockKey, getBlockColor, isAirBlock } from './blockcolors.js';

// ---------------------------------------------------------------------------
// 面表
// ---------------------------------------------------------------------------

/** 面索引常量：与 FACE_DIRS 的顺序一一对应 */
export const FACE_INDEX = Object.freeze({ PX: 0, NX: 1, PY: 2, NY: 3, PZ: 4, NZ: 5 });

/**
 * 6 个面方向。corners 是单位立方体内 4 个角的顺序（从外侧看逆时针），
 * uvs 是这 4 个角在图集贴图块内的相对坐标（u 向右、v 向上）。
 */
export const FACE_DIRS = Object.freeze([
  Object.freeze({
    key: 'east', name: '东 (+X)', axis: 0, sign: 1, normal: Object.freeze([1, 0, 0]),
    corners: Object.freeze([Object.freeze([1, 0, 0]), Object.freeze([1, 1, 0]), Object.freeze([1, 1, 1]), Object.freeze([1, 0, 1])]),
    uvs: Object.freeze([Object.freeze([1, 0]), Object.freeze([1, 1]), Object.freeze([0, 1]), Object.freeze([0, 0])]),
  }),
  Object.freeze({
    key: 'west', name: '西 (-X)', axis: 0, sign: -1, normal: Object.freeze([-1, 0, 0]),
    corners: Object.freeze([Object.freeze([0, 0, 0]), Object.freeze([0, 0, 1]), Object.freeze([0, 1, 1]), Object.freeze([0, 1, 0])]),
    uvs: Object.freeze([Object.freeze([0, 0]), Object.freeze([1, 0]), Object.freeze([1, 1]), Object.freeze([0, 1])]),
  }),
  Object.freeze({
    key: 'up', name: '上 (+Y)', axis: 1, sign: 1, normal: Object.freeze([0, 1, 0]),
    corners: Object.freeze([Object.freeze([0, 1, 0]), Object.freeze([0, 1, 1]), Object.freeze([1, 1, 1]), Object.freeze([1, 1, 0])]),
    uvs: Object.freeze([Object.freeze([0, 1]), Object.freeze([0, 0]), Object.freeze([1, 0]), Object.freeze([1, 1])]),
  }),
  Object.freeze({
    key: 'down', name: '下 (-Y)', axis: 1, sign: -1, normal: Object.freeze([0, -1, 0]),
    corners: Object.freeze([Object.freeze([0, 0, 0]), Object.freeze([1, 0, 0]), Object.freeze([1, 0, 1]), Object.freeze([0, 0, 1])]),
    uvs: Object.freeze([Object.freeze([0, 0]), Object.freeze([1, 0]), Object.freeze([1, 1]), Object.freeze([0, 1])]),
  }),
  Object.freeze({
    key: 'south', name: '南 (+Z)', axis: 2, sign: 1, normal: Object.freeze([0, 0, 1]),
    corners: Object.freeze([Object.freeze([0, 0, 1]), Object.freeze([1, 0, 1]), Object.freeze([1, 1, 1]), Object.freeze([0, 1, 1])]),
    uvs: Object.freeze([Object.freeze([0, 0]), Object.freeze([1, 0]), Object.freeze([1, 1]), Object.freeze([0, 1])]),
  }),
  Object.freeze({
    key: 'north', name: '北 (-Z)', axis: 2, sign: -1, normal: Object.freeze([0, 0, -1]),
    corners: Object.freeze([Object.freeze([0, 0, 0]), Object.freeze([0, 1, 0]), Object.freeze([1, 1, 0]), Object.freeze([1, 0, 0])]),
    uvs: Object.freeze([Object.freeze([1, 0]), Object.freeze([1, 1]), Object.freeze([0, 1]), Object.freeze([0, 0])]),
  }),
]);

/** 每个面的明暗系数：模拟原版的方向光，让 flat 模式也能看出体积 */
export const FACE_SHADE = Object.freeze([0.86, 0.86, 1.0, 0.62, 0.74, 0.74]);

/** 面索引 = 轴 * 2 + (sign > 0 ? 0 : 1)，与 FACE_DIRS 顺序绑定 */
function faceOf(axis, sign) {
  return axis * 2 + (sign > 0 ? 0 : 1);
}

// 把上面的描述表压成热路径可用的扁平数组，避免内层循环里再取对象属性
const FACE_NORMALS = new Float32Array(18);
const FACE_CORNERS = new Float32Array(72);   // 6 面 × 4 角 × 3 分量
/** 图集贴图块的 4 个角编码：index = uBit + 2 * vBit */
const UV_ORDER_BLOCK = new Array(6);
const UV_ORDER_GREEDY = new Array(6);
const AXIS_VEC = [[1, 0, 0], [0, 1, 0], [0, 0, 1]];

(function initFaceTables() {
  for (let f = 0; f < 6; f++) {
    const dir = FACE_DIRS[f];
    for (let k = 0; k < 3; k++) FACE_NORMALS[f * 3 + k] = dir.normal[k];

    for (let c = 0; c < 4; c++) {
      for (let k = 0; k < 3; k++) FACE_CORNERS[f * 12 + c * 3 + k] = dir.corners[c][k];
    }

    // 单方块路径：顶点顺序直接来自 corners，取每个角在图集块内的 (u,v) 位
    UV_ORDER_BLOCK[f] = dir.uvs.map(([u, v]) => (u ? 1 : 0) + (v ? 2 : 0));

    // 贪心路径：四边形顶点按 (0,0)(1,0)(1,1)(0,1) 的 u/v 象限排列，
    // 需要反查这些象限在单位立方体上对应哪个角，才能让贴图不旋转、不镜像。
    const { axis, sign } = dir;
    const uAxis = (axis + 1) % 3;
    const vAxis = (axis + 2) % 3;
    const order = new Array(4);
    for (let k = 0; k < 4; k++) {
      const fu = (k === 1 || k === 2) ? 1 : 0;
      const fv = (k === 2 || k === 3) ? 1 : 0;
      const target = [0, 0, 0];
      target[axis] = sign > 0 ? 1 : 0;
      target[uAxis] = fu;
      target[vAxis] = fv;
      const ci = dir.corners.findIndex((c) => c[0] === target[0] && c[1] === target[1] && c[2] === target[2]);
      const [u, v] = dir.uvs[ci < 0 ? 0 : ci];
      order[k] = (u ? 1 : 0) + (v ? 2 : 0);
    }
    UV_ORDER_GREEDY[f] = order;
  }
})();

// ---------------------------------------------------------------------------
// 默认值
// ---------------------------------------------------------------------------

const DEFAULT_MAX_FACES = 5_000_000;      // 超过就抛错：这个量级已接近浏览器单缓冲上限
const DEFAULT_MAX_CELLS = 40_000_000;     // 稠密索引表上限（Uint16 时约 80MB）
const INITIAL_QUAD_CAPACITY = 4096;
const DEFAULT_ATLAS_COLS = 16;
const DEFAULT_ATLAS_ROWS = 16;
const DEFAULT_UV_INSET = 0.0004;

// ---------------------------------------------------------------------------
// 小工具
// ---------------------------------------------------------------------------

function now() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/** FNV-1a：给未提供图集表的方块挑一个稳定的占位贴图块 */
function hash32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

function toInt(value, fallback = 0) {
  const n = Number(value);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/** 读取 {x,y,z} 或 [x,y,z]，缺失的轴返回 NaN 交给调用方校验 */
function readVec3(value, label) {
  if (value == null) return null;
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    return { x: Number(value[0]), y: Number(value[1]), z: Number(value[2]) };
  }
  if (typeof value === 'object') {
    return { x: Number(value.x), y: Number(value.y), z: Number(value.z) };
  }
  throw new TypeError(`buildMesh: ${label} 必须是 {x,y,z} 或 [x,y,z]`);
}

function assertPositiveInt(value, label) {
  if (!Number.isInteger(value) || value <= 0) {
    throw new RangeError(`buildMesh: ${label} 必须是正整数（收到 ${value}）`);
  }
}

// ---------------------------------------------------------------------------
// 顶点缓冲：预分配 + 倍增扩容
// ---------------------------------------------------------------------------

/** 每四边形写 4 顶点 / 6 索引，各属性分量数固定 */
class QuadSink {
  constructor(maxFaces) {
    this.maxFaces = maxFaces;
    this.capacity = Math.min(INITIAL_QUAD_CAPACITY, Math.max(1, maxFaces));
    this.count = 0;
    this.positions = new Float32Array(this.capacity * 12);
    this.normals = new Float32Array(this.capacity * 12);
    this.uvs = new Float32Array(this.capacity * 8);
    this.colors = new Float32Array(this.capacity * 12);
    this.indices = new Uint32Array(this.capacity * 6);
  }

  /** 每次写入前调用；到达上限时抛错，由上层给出可操作的提示 */
  ensure() {
    if (this.count >= this.maxFaces) {
      throw new RangeError(
        `网格面数超过上限 ${this.maxFaces.toLocaleString('en-US')}：`
        + '请启用贪心合并（greedy: true）、用 layers 只网格化部分层，或降低模型精度',
      );
    }
    if (this.count < this.capacity) return;

    const next = Math.min(this.maxFaces, Math.max(this.capacity + 1, this.capacity * 2));
    const grown = {
      positions: new Float32Array(next * 12),
      normals: new Float32Array(next * 12),
      uvs: new Float32Array(next * 8),
      colors: new Float32Array(next * 12),
      indices: new Uint32Array(next * 6),
    };
    grown.positions.set(this.positions);
    grown.normals.set(this.normals);
    grown.uvs.set(this.uvs);
    grown.colors.set(this.colors);
    grown.indices.set(this.indices);
    this.positions = grown.positions;
    this.normals = grown.normals;
    this.uvs = grown.uvs;
    this.colors = grown.colors;
    this.indices = grown.indices;
    this.capacity = next;
  }

  /** 裁切成精确长度：交给 GPU 时不再拖着多余容量 */
  finish() {
    const n = this.count;
    return {
      positions: this.positions.slice(0, n * 12),
      normals: this.normals.slice(0, n * 12),
      uvs: this.uvs.slice(0, n * 8),
      colors: this.colors.slice(0, n * 12),
      indices: this.indices.slice(0, n * 6),
    };
  }
}

// ---------------------------------------------------------------------------
// 图集 UV 表
// ---------------------------------------------------------------------------

function writeRect(out, offset, u0, v0, u1, v1, inset) {
  const a = Math.min(u0, u1) + inset;
  const b = Math.min(v0, v1) + inset;
  const c = Math.max(u0, u1) - inset;
  const d = Math.max(v0, v1) - inset;
  out[offset] = a;
  out[offset + 1] = b;
  out[offset + 2] = c > a ? c : a;
  out[offset + 3] = d > b ? d : b;
}

/**
 * 贴图块下标 → 归一化矩形。
 * 图集图片按行从上往下存储；纹理坐标的原点在哪取决于渲染端的 flipY 设置，
 * 默认按 WebGL/three.js 习惯（v=0 在图片底部），需要相反的用 atlas.vOrigin = 'top'。
 */
function writeTileRect(out, offset, tile, cols, rows, inset, vFromTop) {
  const total = cols * rows;
  if (!Number.isFinite(tile) || tile < 0 || total <= 0) return false;
  const t = ((Math.trunc(tile) % total) + total) % total;
  const cx = t % cols;
  const cy = Math.floor(t / cols);
  const w = 1 / cols;
  const h = 1 / rows;
  const u0 = cx * w;
  const top = cy * h;
  if (vFromTop) writeRect(out, offset, u0, top, u0 + w, top + h, inset);
  else writeRect(out, offset, u0, 1 - top - h, u0 + w, 1 - top, inset);
  return true;
}

function coerceTileRect(out, offset, value, cols, rows, inset, vFromTop) {
  if (typeof value === 'number') {
    return writeTileRect(out, offset, value, cols, rows, inset, vFromTop);
  }
  if (Array.isArray(value) && value.length >= 4) {
    writeRect(out, offset, Number(value[0]), Number(value[1]), Number(value[2]), Number(value[3]), inset);
    return true;
  }
  return false;
}

/**
 * 解析单个方块某个面的图集矩形。
 * atlas 约定（全部可选，按优先级）：
 *   atlas.uv(name, face) -> [u0,v0,u1,v1]        完全自定义布局（贴图集构建器走这条）
 *   atlas.tiles[name] -> 数字 | 6 个数字的数组     贴图块下标，-1 表示该面没贴图
 *   atlas.resolve(name, face) -> 数字 | 矩形      回调式解析
 *   atlas.cols / atlas.rows / atlas.inset         网格尺寸与防串色内缩，默认 16×16 / 0.0004
 *   atlas.vOrigin = 'top'                         图集以左上角为 v 原点时置顶
 * 名称同时尝试"归一化 key"与"调色板原名"，两种键都能命中。
 */
function writeAtlasRect(atlas, name, key, face, cols, rows, inset, vFromTop, out, offset) {
  if (!atlas) return false;

  if (typeof atlas.uv === 'function') {
    let rect = atlas.uv(key, face);
    if ((!rect || rect.length < 4) && name !== key) rect = atlas.uv(name, face);
    if (rect && rect.length >= 4) {
      writeRect(out, offset, Number(rect[0]), Number(rect[1]), Number(rect[2]), Number(rect[3]), inset);
      return true;
    }
  }

  const tiles = atlas.tiles;
  if (tiles && typeof tiles === 'object') {
    let tile = tiles[key];
    if (tile === undefined) tile = tiles[name];
    if (tile === undefined) tile = tiles[`minecraft:${key}`];
    if (Array.isArray(tile)) tile = tile[face];
    if (coerceTileRect(out, offset, tile, cols, rows, inset, vFromTop)) return true;
  }

  if (typeof atlas.resolve === 'function') {
    const value = atlas.resolve(key, face) ?? atlas.resolve(name, face);
    if (coerceTileRect(out, offset, value, cols, rows, inset, vFromTop)) return true;
  }

  return false;
}

/**
 * 为调色板里每个方块、每个面预计算 UV 矩形，避免逐面调用回调。
 * 没配置图集时用名称 hash 落到确定性占位贴图块，保证渲染出来不是纯色块。
 */
function buildUvTable(names, keys, atlas, warnings) {
  const count = names.length;
  const table = new Float32Array(count * 24);   // count × 6 面 × 4 分量
  if (count <= 1) return { table, missing: [], hasAtlas: false };

  const cols = Math.max(1, toInt(atlas && atlas.cols, DEFAULT_ATLAS_COLS));
  const rows = Math.max(1, toInt(atlas && atlas.rows, DEFAULT_ATLAS_ROWS));
  const inset = Math.max(0, Math.min(
    Number.isFinite(atlas && atlas.inset) ? atlas.inset : DEFAULT_UV_INSET,
    0.25 / Math.max(cols, rows),
  ));
  // 没有提供任何图集信息时，"全部落入占位贴图块"是预期行为，不算缺失数据
  const hasAtlas = !!atlas && (atlas.uv !== undefined || atlas.tiles !== undefined || atlas.resolve !== undefined);
  const vFromTop = !!(atlas && atlas.vOrigin === 'top');

  const missing = [];
  for (let i = 1; i < count; i++) {
    const name = names[i];
    const key = keys[i];
    const fallbackTile = hash32(key) % (cols * rows);
    let resolved = true;
    for (let f = 0; f < 6; f++) {
      const offset = (i * 6 + f) * 4;
      if (!writeAtlasRect(atlas, name, key, f, cols, rows, inset, vFromTop, table, offset)) {
        writeTileRect(table, offset, fallbackTile, cols, rows, inset, vFromTop);
        resolved = false;
      }
    }
    if (!resolved) missing.push(name);
  }

  if (hasAtlas && missing.length > 0) {
    warnings.push(`有 ${missing.length} 种方块未匹配到图集贴图，已使用占位贴图块`);
  }
  return { table, missing, hasAtlas };
}

// ---------------------------------------------------------------------------
// 顶点色表
// ---------------------------------------------------------------------------

function buildColorTable(names, useTint) {
  const count = names.length;
  const table = new Float32Array(count * 3).fill(1);   // 贴图模式下默认白色，不污染贴图颜色
  if (!useTint) return table;
  for (let i = 1; i < count; i++) {
    const [r, g, b] = getBlockColor(names[i]);
    table[i * 3] = r / 255;
    table[i * 3 + 1] = g / 255;
    table[i * 3 + 2] = b / 255;
  }
  return table;
}

// ---------------------------------------------------------------------------
// 体素解码：RLE 区域 → 稠密下标表
// ---------------------------------------------------------------------------

/**
 * 把 VoxelModel 解码成一维稠密索引表。
 * 下标 0 保留给空气，其余是"局部调色板"下标 —— 这样邻居判断只需一次整数比较。
 * @returns {{grid: Uint16Array|Uint32Array, sx:number, sy:number, sz:number,
 *            names:(string|null)[], keys:(string|null)[], warnings:string[]}}
 */
function decodeVoxels(model, maxCells) {
  if (!model || typeof model !== 'object') {
    throw new TypeError('buildMesh: model 必须是对象（见 docs/STATUS-MODEL.md §4）');
  }
  const size = readVec3(model.size, 'size');
  if (!size) throw new TypeError('buildMesh: 模型缺少 size 字段');
  const sx = size.x;
  const sy = size.y;
  const sz = size.z;
  assertPositiveInt(sx, 'size.x');
  assertPositiveInt(sy, 'size.y');
  assertPositiveInt(sz, 'size.z');

  const cells = sx * sy * sz;
  if (!Number.isSafeInteger(cells) || cells <= 0) {
    throw new RangeError(`buildMesh: 模型体积非法（${sx}×${sy}×${sz}）`);
  }
  if (cells > maxCells) {
    throw new RangeError(
      `模型体积 ${cells.toLocaleString('en-US')} 格超过上限 ${maxCells.toLocaleString('en-US')}：`
      + '请用 layers 只网格化部分层，或先用前端分块加载',
    );
  }

  const warnings = [];
  const palette = Array.isArray(model.palette) ? model.palette : [];
  if (palette.length === 0) {
    throw new TypeError('buildMesh: 模型缺少 palette（索引 → 方块名）');
  }

  const names = [null];
  const keys = [null];
  const localOf = new Map();
  const paletteLocal = new Int32Array(palette.length);
  let badIndices = 0;

  for (let i = 0; i < palette.length; i++) {
    const raw = palette[i];
    const key = blockKey(raw);
    if (!key || isAirBlock(key)) {
      paletteLocal[i] = 0;
      continue;
    }
    let local = localOf.get(key);
    if (local === undefined) {
      local = names.length;
      names.push(typeof raw === 'string' ? raw.trim() : key);
      keys.push(key);
      localOf.set(key, local);
    }
    paletteLocal[i] = local;
  }

  const grid = names.length <= 0xffff ? new Uint16Array(cells) : new Uint32Array(cells);
  const strideZ = sx;
  const strideY = sx * sz;

  const readPaletteIndex = (value) => {
    const idx = toInt(value, -1);
    if (idx < 0 || idx >= paletteLocal.length) {
      badIndices++;
      return 0;
    }
    return paletteLocal[idx];
  };

  if (model.data && (Array.isArray(model.data) || ArrayBuffer.isView(model.data))) {
    // 快速路径：解析器已经解好的一维下标表，省掉一次 RLE 展开
    const src = model.data;
    const n = Math.min(cells, src.length);
    if (n < cells) warnings.push(`data 长度 ${src.length} 小于模型体积 ${cells}，缺失部分按空气处理`);
    for (let i = 0; i < n; i++) {
      const idx = toInt(src[i], -1);
      grid[i] = idx >= 0 && idx < paletteLocal.length ? paletteLocal[idx] : 0;
      if (idx < 0 || idx >= paletteLocal.length) badIndices++;
    }
  } else {
    const regions = Array.isArray(model.regions) ? model.regions : [];
    if (regions.length === 0) {
      throw new TypeError('buildMesh: 模型既没有 data 也没有 regions，无法取到方块数据');
    }
    let clipped = 0;
    for (let r = 0; r < regions.length; r++) {
      const region = regions[r] || {};
      const rsize = readVec3(region.size, `regions[${r}].size`) || { x: sx, y: sy, z: sz };
      const rmin = readVec3(region.min, `regions[${r}].min`) || { x: 0, y: 0, z: 0 };
      const rx = toInt(rsize.x);
      const ry = toInt(rsize.y);
      const rz = toInt(rsize.z);
      if (rx <= 0 || ry <= 0 || rz <= 0) {
        throw new RangeError(`buildMesh: regions[${r}].size 非法（${rx}×${ry}×${rz}）`);
      }
      const mx = toInt(rmin.x);
      const my = toInt(rmin.y);
      const mz = toInt(rmin.z);
      const blocks = region.blocks;
      if (!blocks || typeof blocks.length !== 'number') {
        throw new TypeError(`buildMesh: regions[${r}].blocks 必须是 [调色板下标, 长度, ...] 数组`);
      }
      if (blocks.length % 2 !== 0) {
        throw new TypeError(`buildMesh: regions[${r}].blocks 长度必须为偶数（收到 ${blocks.length}）`);
      }

      const planeArea = rx * rz;
      const regionVolume = planeArea * ry;
      let x = 0;
      let z = 0;
      let y = 0;

      for (let k = 0; k + 1 < blocks.length; k += 2) {
        const local = readPaletteIndex(blocks[k]);
        const runLength = toInt(blocks[k + 1], -1);
        if (runLength < 0) {
          throw new RangeError(`buildMesh: regions[${r}].blocks[${k + 1}] 游程长度非法（${blocks[k + 1]}）`);
        }
        if (runLength === 0) continue;

        if (local === 0) {
          // 空气：整段跳过，用一次除法把区域内线性下标换成 (x,y,z)
          let linear = (y * rz + z) * rx + x + runLength;
          if (linear >= regionVolume) linear = regionVolume;
          y = Math.floor(linear / planeArea);
          const rest = linear - y * planeArea;
          z = Math.floor(rest / rx);
          x = rest - z * rx;
        } else {
          for (let n = 0; n < runLength; n++) {
            const gx = mx + x;
            const gy = my + y;
            const gz = mz + z;
            if (gx >= 0 && gx < sx && gy >= 0 && gy < sy && gz >= 0 && gz < sz) {
              grid[gy * strideY + gz * strideZ + gx] = local;
            } else {
              clipped++;
            }
            if (++x === rx) {
              x = 0;
              if (++z === rz) {
                z = 0;
                y++;
              }
            }
          }
        }
        if (y >= ry) break;   // 数据超出区域体积，多余部分忽略
      }
    }
    if (clipped > 0) {
      warnings.push(`有 ${clipped.toLocaleString('en-US')} 个方块落在模型边界外，已裁掉`);
    }
  }

  if (badIndices > 0) {
    warnings.push(`有 ${badIndices.toLocaleString('en-US')} 个方块引用了越界的调色板下标，已按空气处理`);
  }
  if (names.length === 1) {
    warnings.push('模型里没有任何实体方块');
  }

  return { grid, sx, sy, sz, names, keys, warnings };
}

// ---------------------------------------------------------------------------
// 网格化
// ---------------------------------------------------------------------------

class Mesher {
  constructor(decoded, options) {
    this.grid = decoded.grid;
    this.sx = decoded.sx;
    this.sy = decoded.sy;
    this.sz = decoded.sz;
    this.names = decoded.names;
    this.keys = decoded.keys;
    this.warnings = decoded.warnings.slice();

    this.size = [decoded.sx, decoded.sy, decoded.sz];
    this.strides = [1, decoded.sx * decoded.sz, decoded.sx];

    this.options = options;
    this.mode = options.mode;
    this.includeInterior = options.includeInterior;
    this.greedy = options.greedy;
    this.shade = options.faceShading ? FACE_SHADE : [1, 1, 1, 1, 1, 1];

    const uv = buildUvTable(decoded.names, decoded.keys, options.atlas, this.warnings);
    this.uvRects = uv.table;
    this.missingTiles = uv.missing;
    this.colors = buildColorTable(decoded.names, options.mode === 'flat' || options.tint);

    this.sink = new QuadSink(options.maxFaces);
    this.blockCount = 0;
    this.minX = Infinity;
    this.minY = Infinity;
    this.minZ = Infinity;
    this.maxX = -Infinity;
    this.maxY = -Infinity;
    this.maxZ = -Infinity;
  }

  run(y0, y1) {
    this.blockCount = this.countSolid(y0, y1);
    if (this.blockCount > 0) {
      if (this.greedy) this._greedy(y0, y1);
      else this._naive(y0, y1);
    }
    return this.sink.finish();
  }

  /** 层窗口内的实体方块数：线性下标在 y 方向连续，一次顺序扫描即可 */
  countSolid(y0, y1) {
    const grid = this.grid;
    const start = y0 * this.strides[1];
    const end = (y1 + 1) * this.strides[1];
    let n = 0;
    for (let i = start; i < end; i++) if (grid[i] !== 0) n++;
    return n;
  }

  /** 写入一个四边形。du/dv 为轴对齐的非负增量，flip 用于反向绕序 */
  _quad(face, ox, oy, oz, dux, duy, duz, dvx, dvy, dvz, block, uvOrder, flip) {
    const sink = this.sink;
    sink.ensure();

    const q = sink.count;
    const po = q * 12;
    const P = sink.positions;
    P[po] = ox; P[po + 1] = oy; P[po + 2] = oz;
    P[po + 3] = ox + dux; P[po + 4] = oy + duy; P[po + 5] = oz + duz;
    P[po + 6] = ox + dux + dvx; P[po + 7] = oy + duy + dvy; P[po + 8] = oz + duz + dvz;
    P[po + 9] = ox + dvx; P[po + 10] = oy + dvy; P[po + 11] = oz + dvz;

    const nx = FACE_NORMALS[face * 3];
    const ny = FACE_NORMALS[face * 3 + 1];
    const nz = FACE_NORMALS[face * 3 + 2];
    const N = sink.normals;
    for (let k = 0; k < 12; k += 3) {
      N[po + k] = nx;
      N[po + k + 1] = ny;
      N[po + k + 2] = nz;
    }

    const U = sink.uvs;
    const uo = q * 8;
    const ro = (block * 6 + face) * 4;
    const u0 = this.uvRects[ro];
    const v0 = this.uvRects[ro + 1];
    const u1 = this.uvRects[ro + 2];
    const v1 = this.uvRects[ro + 3];
    for (let k = 0; k < 4; k++) {
      const corner = uvOrder[k];
      U[uo + k * 2] = (corner & 1) ? u1 : u0;
      U[uo + k * 2 + 1] = (corner & 2) ? v1 : v0;
    }

    const shade = this.shade[face];
    const cr = this.colors[block * 3] * shade;
    const cg = this.colors[block * 3 + 1] * shade;
    const cb = this.colors[block * 3 + 2] * shade;
    const C = sink.colors;
    for (let k = 0; k < 12; k += 3) {
      C[po + k] = cr;
      C[po + k + 1] = cg;
      C[po + k + 2] = cb;
    }

    const I = sink.indices;
    const io = q * 6;
    const v = q * 4;
    if (flip) {
      I[io] = v; I[io + 1] = v + 3; I[io + 2] = v + 2;
      I[io + 3] = v; I[io + 4] = v + 2; I[io + 5] = v + 1;
    } else {
      I[io] = v; I[io + 1] = v + 1; I[io + 2] = v + 2;
      I[io + 3] = v; I[io + 4] = v + 2; I[io + 5] = v + 3;
    }

    const ex = ox + dux + dvx;
    const ey = oy + duy + dvy;
    const ez = oz + duz + dvz;
    if (ox < this.minX) this.minX = ox;
    if (oy < this.minY) this.minY = oy;
    if (oz < this.minZ) this.minZ = oz;
    if (ex > this.maxX) this.maxX = ex;
    if (ey > this.maxY) this.maxY = ey;
    if (ez > this.maxZ) this.maxZ = ez;

    sink.count = q + 1;
  }

  /** 单个方块的某个面：四个角直接来自 FACE_DIRS */
  _emitBlockFace(block, face, x, y, z) {
    const o = face * 12;
    const c = FACE_CORNERS;
    const ox = x + c[o];
    const oy = y + c[o + 1];
    const oz = z + c[o + 2];
    this._quad(
      face, ox, oy, oz,
      c[o + 3] - c[o], c[o + 4] - c[o + 1], c[o + 5] - c[o + 2],
      c[o + 9] - c[o], c[o + 10] - c[o + 1], c[o + 11] - c[o + 2],
      block, UV_ORDER_BLOCK[face], false,
    );
  }

  /** 逐面剔除路径：每个可见面单独一个四边形 */
  _naive(y0, y1) {
    const grid = this.grid;
    const sx = this.sx;
    const sz = this.sz;
    const strideZ = sx;
    const strideY = sx * sz;
    const interior = this.includeInterior;

    for (let y = y0; y <= y1; y++) {
      const baseY = y * strideY;
      for (let z = 0; z < sz; z++) {
        const baseZ = baseY + z * strideZ;
        for (let x = 0; x < sx; x++) {
          const idx = baseZ + x;
          const block = grid[idx];
          if (block === 0) continue;

          // -X / +X
          if (interior || x === 0 || grid[idx - 1] === 0) this._emitBlockFace(block, 1, x, y, z);
          if (interior || x === sx - 1 || grid[idx + 1] === 0) this._emitBlockFace(block, 0, x, y, z);
          // -Y / +Y：切片外的层一律视为空气，切片顶/底会自动封口
          if (interior || y === y0 || grid[idx - strideY] === 0) this._emitBlockFace(block, 3, x, y, z);
          if (interior || y === y1 || grid[idx + strideY] === 0) this._emitBlockFace(block, 2, x, y, z);
          // -Z / +Z
          if (interior || z === 0 || grid[idx - strideZ] === 0) this._emitBlockFace(block, 5, x, y, z);
          if (interior || z === sz - 1 || grid[idx + strideZ] === 0) this._emitBlockFace(block, 4, x, y, z);
        }
      }
    }
  }

  /** 贪心合并：三个轴各扫一遍，同材质同朝向的相邻面拼成大四边形 */
  _greedy(y0, y1) {
    const size = this.size;
    const maxArea = Math.max(size[0] * size[1], size[1] * size[2], size[2] * size[0]);
    // 掩码只申请一次，每个切片复用，避免百万次小数组分配
    const mask = new Int32Array(Math.max(1, maxArea));
    const maxExtent = this.options.greedyMaxExtent;

    for (let d = 0; d < 3; d++) {
      if (this.includeInterior) {
        // 内部面正反朝向都会出现，一个掩码装不下，按朝向各扫一遍
        this._greedySweep(d, y0, y1, mask, maxExtent, 1);
        this._greedySweep(d, y0, y1, mask, maxExtent, -1);
      } else {
        this._greedySweep(d, y0, y1, mask, maxExtent, 0);
      }
    }
  }

  /**
   * @param {number} d 扫描轴
   * @param {number} y0 @param {number} y1 层窗口
   * @param {Int32Array} mask 复用的掩码（su×sv）
   * @param {number} maxExtent 单块最大合并边长
   * @param {number} signFilter 0=双向（互斥，单掩码足够） / 1 / -1 = 只输出该朝向
   */
  _greedySweep(d, y0, y1, mask, maxExtent, signFilter) {
    const grid = this.grid;
    const size = this.size;
    const strides = this.strides;
    const u = (d + 1) % 3;
    const v = (d + 2) % 3;
    const su = size[u];
    const sv = size[v];
    const strideD = strides[d];
    const strideU = strides[u];
    const strideV = strides[v];
    const fullY = y0 === 0 && y1 === size[1] - 1;
    const uIsY = u === 1;
    const vIsY = v === 1;
    const interior = this.includeInterior;
    const uVec = AXIS_VEC[u];
    const vVec = AXIS_VEC[v];
    const iStart = d === 1 ? y0 - 1 : -1;
    const iEnd = d === 1 ? y1 : size[d] - 1;
    const pos = [0, 0, 0];

    for (let i = iStart; i <= iEnd; i++) {
      // --- 1) 构建掩码：正数 = 正朝向面，负数 = 负朝向面，0 = 无面 ---
      const aInRange = i >= 0 && i < size[d];
      const bInRange = i + 1 >= 0 && i + 1 < size[d];
      const aBase = i * strideD;
      const bBase = (i + 1) * strideD;
      let n = 0;
      for (let vv = 0; vv < sv; vv++) {
        const vOff = vv * strideV;
        for (let uu = 0; uu < su; uu++, n++) {
          const uOff = uu * strideU;
          let a = 0;
          let b = 0;
          if (fullY) {
            if (aInRange) a = grid[aBase + uOff + vOff];
            if (bInRange) b = grid[bBase + uOff + vOff];
          } else {
            // 切片外的方块一律视为空气，切片顶/底才会自动封口。
            // a 与 b 的 y 坐标可能不同（d=1 时相差 1），必须分别判断。
            const yA = uIsY ? uu : (vIsY ? vv : i);
            if (yA >= y0 && yA <= y1 && aInRange) a = grid[aBase + uOff + vOff];
            const yB = uIsY ? uu : (vIsY ? vv : i + 1);
            if (yB >= y0 && yB <= y1 && bInRange) b = grid[bBase + uOff + vOff];
          }

          let m = 0;
          if (signFilter !== -1 && a !== 0 && (interior || b === 0)) m = a;
          if (m === 0 && signFilter !== 1 && b !== 0 && (interior || a === 0)) m = -b;
          mask[n] = m;
        }
      }

      // --- 2) 贪心扩张并输出 ---
      n = 0;
      for (let jv = 0; jv < sv; jv++) {
        for (let ju = 0; ju < su;) {
          const value = mask[n];
          if (value === 0) {
            ju++;
            n++;
            continue;
          }

          let w = 1;
          while (ju + w < su && w < maxExtent && mask[n + w] === value) w++;

          let h = 1;
          grow: while (jv + h < sv && h < maxExtent) {
            const row = n + h * su;
            for (let k = 0; k < w; k++) {
              if (mask[row + k] !== value) break grow;
            }
            h++;
          }

          pos[d] = i + 1;
          pos[u] = ju;
          pos[v] = jv;
          const block = value < 0 ? -value : value;
          const face = faceOf(d, value < 0 ? -1 : 1);
          this._quad(
            face, pos[0], pos[1], pos[2],
            w * uVec[0], w * uVec[1], w * uVec[2],
            h * vVec[0], h * vVec[1], h * vVec[2],
            block, UV_ORDER_GREEDY[face], value < 0,
          );

          for (let lv = 0; lv < h; lv++) {
            const row = n + lv * su;
            for (let ku = 0; ku < w; ku++) mask[row + ku] = 0;
          }
          ju += w;
          n += w;
        }
      }
    }
  }

  getBounds() {
    if (!Number.isFinite(this.minX)) return null;
    const min = [this.minX, this.minY, this.minZ];
    const max = [this.maxX, this.maxY, this.maxZ];
    // 同时给数组与 {x,y,z} 两种写法：渲染器 normalizeBounds 两种都认，调用方按习惯取
    return {
      min,
      max,
      min3: { x: min[0], y: min[1], z: min[2] },
      max3: { x: max[0], y: max[1], z: max[2] },
      size: [max[0] - min[0], max[1] - min[1], max[2] - min[2]],
      center: [(min[0] + max[0]) / 2, (min[1] + max[1]) / 2, (min[2] + max[2]) / 2],
    };
  }
}

// ---------------------------------------------------------------------------
// 选项处理
// ---------------------------------------------------------------------------

function normalizeOptions(options) {
  const raw = options && typeof options === 'object' ? options : {};

  const mode = raw.mode === undefined ? 'textured' : raw.mode;
  if (mode !== 'textured' && mode !== 'flat') {
    throw new TypeError(`buildMesh: mode 只能是 'textured' 或 'flat'（收到 ${String(raw.mode)}）`);
  }

  let greedy;
  if (raw.greedy === undefined || raw.greedy === 'auto') greedy = mode === 'flat';
  else if (typeof raw.greedy === 'boolean') greedy = raw.greedy;
  else throw new TypeError(`buildMesh: greedy 必须是布尔值或 'auto'（收到 ${String(raw.greedy)}）`);

  const maxFaces = raw.maxFaces === undefined ? DEFAULT_MAX_FACES : toInt(raw.maxFaces, DEFAULT_MAX_FACES);
  if (!Number.isFinite(maxFaces) || maxFaces < 1) {
    throw new RangeError(`buildMesh: maxFaces 必须是正整数（收到 ${String(raw.maxFaces)}）`);
  }
  const maxCells = raw.maxCells === undefined ? DEFAULT_MAX_CELLS : toInt(raw.maxCells, DEFAULT_MAX_CELLS);
  if (!Number.isFinite(maxCells) || maxCells < 1) {
    throw new RangeError(`buildMesh: maxCells 必须是正整数（收到 ${String(raw.maxCells)}）`);
  }

  const maxExtent = raw.greedyMaxExtent === undefined
    ? Number.POSITIVE_INFINITY
    : Math.max(1, toInt(raw.greedyMaxExtent, 1));

  return {
    mode,
    greedy,
    includeInterior: raw.includeInterior === true,
    // 只有 flat 模式必须靠顶点色表达体积；贴图模式保持纯白，把明暗交给渲染器光照，
    // 否则渲染器一旦开灯就会和顶点明暗叠加，出现"过暗的侧脸"。
    faceShading: raw.faceShading === undefined ? mode === 'flat' : raw.faceShading !== false,
    tint: raw.tint === true,
    atlas: raw.atlas && typeof raw.atlas === 'object' ? raw.atlas : null,
    maxFaces,
    maxCells,
    greedyMaxExtent: maxExtent,
  };
}

/** 层窗口：min/max 顺序无所谓，越界裁剪，裁剪后为空返回 null */
function resolveLayers(layers, sy, warnings) {
  if (layers == null) return [0, sy - 1];
  const rawMin = toInt(layers.min, 0);
  const rawMax = layers.max === undefined ? sy - 1 : toInt(layers.max, sy - 1);
  const lo = Math.min(rawMin, rawMax);
  const hi = Math.max(rawMin, rawMax);
  const min = Math.max(0, lo);
  const max = Math.min(sy - 1, hi);
  if (min > max) return null;
  if (min !== lo || max !== hi) {
    warnings.push(`层范围已裁剪到 0..${sy - 1}（模型共 ${sy} 层）`);
  }
  return [min, max];
}

function emptyMeshResult(mode, greedy, layers) {
  return {
    positions: new Float32Array(0),
    normals: new Float32Array(0),
    uvs: new Float32Array(0),
    colors: new Float32Array(0),
    indices: new Uint32Array(0),
    blockCount: 0,
    faceCount: 0,
    triangleCount: 0,
    bounds: null,
    mode,
    greedy,
    layers: layers ? { min: layers[0], max: layers[1] } : null,
    missingTiles: [],
    warnings: [],
    elapsedMs: 0,
  };
}

// ---------------------------------------------------------------------------
// 对外 API
// ---------------------------------------------------------------------------

/**
 * 体素模型 → 三角网格。
 *
 * @param {object} model VoxelModel（docs/STATUS-MODEL.md §4）。
 *   也接受已解码形式 `{ size, palette, data: 一维调色板下标 }`，省掉一次 RLE 展开。
 * @param {object} [options]
 * @param {'textured'|'flat'} [options.mode='textured'] textured 用图集 UV，flat 用顶点色
 * @param {{min:number,max:number}} [options.layers] 只网格化这些层（含端点，Y 轴；min/max 顺序无所谓）
 * @param {boolean} [options.includeInterior=false] 输出内部面（X 光/线框用），此时贪心只按朝向合并
 * @param {boolean|'auto'} [options.greedy='auto'] 贪心合并；auto = flat 模式开启
 * @param {number} [options.greedyMaxExtent=Infinity] 单块最大合并边长
 * @param {object} [options.atlas] 图集描述，见 buildUvTable
 * @param {boolean} [options.tint=false] textured 模式下也写入方块顶点色（树叶/草地染色）
 * @param {boolean} [options.faceShading] 顶点明暗，默认 flat 开、textured 关
 * @param {number} [options.maxFaces=5000000] 面数上限，超出抛 RangeError
 * @param {number} [options.maxCells=40000000] 稠密索引表格数上限，超出抛 RangeError
 * @returns {{
 *   positions: Float32Array, normals: Float32Array, uvs: Float32Array,
 *   colors: Float32Array, indices: Uint32Array,
 *   blockCount: number, faceCount: number, triangleCount: number,
 *   bounds: null|{min:number[], max:number[], size:number[], center:number[],
 *                 min3:{x,y,z}, max3:{x,y,z}},
 *   mode: string, greedy: boolean, layers: null|{min:number,max:number},
 *   missingTiles: string[], warnings: string[], elapsedMs: number
 * }}
 */
export function buildMesh(model, options = {}) {
  const started = now();
  const opts = normalizeOptions(options);
  const decoded = decodeVoxels(model, opts.maxCells);

  const layers = resolveLayers(options && options.layers, decoded.sy, decoded.warnings);
  if (!layers) {
    const empty = emptyMeshResult(opts.mode, opts.greedy, null);
    empty.warnings = decoded.warnings.concat('层范围为空，未生成任何面');
    empty.elapsedMs = Math.round(now() - started);
    return empty;
  }

  const mesher = new Mesher(decoded, opts);
  const geometry = mesher.run(layers[0], layers[1]);

  return {
    ...geometry,
    blockCount: mesher.blockCount,
    faceCount: mesher.sink.count,
    triangleCount: mesher.sink.count * 2,
    bounds: mesher.getBounds(),
    mode: opts.mode,
    greedy: opts.greedy,
    layers: { min: layers[0], max: layers[1] },
    missingTiles: mesher.missingTiles,
    warnings: mesher.warnings,
    elapsedMs: Math.round(now() - started),
  };
}

/**
 * buildMesh 的贪心合并版本，等价于 buildMesh(model, { ...options, greedy: true })。
 * 贴图模式下合并后的大面会把贴图拉伸到整个四边形（图集无法跨块平铺），
 * 对纯色材质（石/羊毛/混凝土）几乎无感，对带花纹的贴图建议关掉贪心。
 */
export function buildGreedyMesh(model, options = {}) {
  return buildMesh(model, { ...(options || {}), greedy: true });
}

export default { buildMesh, buildGreedyMesh, FACE_DIRS, FACE_INDEX, FACE_SHADE };
