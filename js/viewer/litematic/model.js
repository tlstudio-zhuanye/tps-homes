// @module viewer/litematic/model
// @depends core/log,viewer/voxel/blockcolors
//
// VoxelModel 的构建、统计与传输编码。
// 契约见 docs/STATUS-MODEL.md §4；本模块是"解析结果 → 渲染/统计可用模型"的唯一入口。
//
// 不变式（下游渲染器可以直接依赖）：
//   1. model.regions[i].blocks 是 [paletteIndex, runLength, ...]，索引全部落在 model.palette 内；
//   2. model.regions[i].min 是相对 model.origin 的偏移，model.origin 是模型在世界里的最小角；
//   3. 线性顺序 x 最快、其次 z、最后 y（i = (y * size.z + z) * size.x + x），与 litematic 一致。
//
// 分块传输格式（配合后端 POST /viewer/parse?format=chunked）：
// {
//   v: 1, format: "xinghe-voxel-chunked",
//   name, size, origin, palette: string[], meta, stats,
//   regions: [{
//     name, min, size, blockCount,
//     encoding: "rle-u32le-b64", chunkPairs: number,
//     chunks: string[]        // 每块 base64( Uint32 小端，成对出现 )
//   }]
// }
// 站点内还可激活 GZIP + base64 的紧凑变体（encoding: "rle-u32le-gzip-b64"，blocks 在 chunks 里），
// 由 toChunkedJSON(model, { compress: true }) 生成、fromChunkedJSON 自动识别，用于节省带宽。

import { log } from '../../core/log.js';
import { colorForBlock, isAirBlock as isAirLikeName } from '../voxel/blockcolors.js';

const mlog = log.child('voxel');

/** 统计表最多保留的方块种类数（契约要求 ≤50） */
export const MAX_STAT_ROWS = 50;
/** 分块传输默认每块包含的 RLE 对数（一对 = 8 字节） */
const DEFAULT_CHUNK_PAIRS = 2048;
/** byLayer 数组长度上限：异常尺寸不至于直接 new Array 爆掉 */
const MAX_LAYERS = 8192;
const CHUNK_FORMAT = 'xinghe-voxel-chunked';
const CHUNK_VERSION = 1;
const CHUNK_ENCODING = 'rle-u32le-b64';

export class VoxelModelError extends Error {
  constructor(message, code = 'BAD_MODEL') {
    super(message);
    this.name = 'VoxelModelError';
    this.code = code;
  }
}

/* ==========================================================================
 * 方块名归一化
 * ========================================================================== */

/**
 * 去掉 "minecraft:" 前缀，其余命名空间（模组）保留，避免不同模组的同名方块互相覆盖。
 * 带 _top/_side/_bottom 变体的方块不做合并：它们本来就是不同贴图的独立方块状态。
 */
export function normalizeBlockName(raw) {
  const s = String(raw == null ? '' : raw).trim();
  if (!s) return 'unknown';
  const colon = s.indexOf(':');
  if (colon < 0) return s;
  const ns = s.slice(0, colon);
  const path = s.slice(colon + 1);
  if (!path) return s;
  return ns === 'minecraft' ? path : s;
}

/**
 * 是否不可见方块。直接委托 voxel/blockcolors，保证统计口径与网格化（mesher）一致：
 * 空气/结构空位/屏障/光源在那边同样按"不生成面"处理，若两边判据不同，统计与渲染会对不上。
 */
export function isAirBlock(name) {
  return isAirLikeName(name);
}

/* ==========================================================================
 * 调色板合并
 * ========================================================================== */

function createPaletteInterner() {
  const names = [];
  const index = new Map();
  const intern = (rawName) => {
    const n = normalizeBlockName(rawName);
    let i = index.get(n);
    if (i === undefined) {
      i = names.length;
      names.push(n);
      index.set(n, i);
    }
    return i;
  };
  return { names, intern };
}

function normalizeVec(v, fallback = 0) {
  const o = v && typeof v === 'object' ? v : {};
  const pick = (k) => {
    const n = Number(o[k]);
    return Number.isFinite(n) ? Math.trunc(n) : fallback;
  };
  return { x: pick('x'), y: pick('y'), z: pick('z') };
}

/** 尺寸出现负值（未经 parser 归一）时按 litematic 规则换算成正的方块数 */
function normalizeRegionBox(min, size, warnings, regionName) {
  const out = { min: { ...min }, size: { ...size } };
  for (const axis of ['x', 'y', 'z']) {
    const s = size[axis];
    if (s < 0) {
      warnings.push(`区域 "${regionName}" 的 size.${axis} 为负，已按反向区域归一化`);
      out.min[axis] = min[axis] + s + 1;
      out.size[axis] = -s;
    } else {
      out.size[axis] = Math.max(0, s);
    }
  }
  return out;
}

/* ==========================================================================
 * 构建
 * ========================================================================== */

/**
 * 把 parseLitematic 的结果（或后端返回的同构 JSON）合并成统一坐标系的 VoxelModel。
 * @param {{ name?: string, regions?: object[], palette?: string[], meta?: object }} input
 * @param {{ maxRegions?: number }} [options]
 * @returns {object} VoxelModel
 */
export function buildVoxelModel(input = {}, options = {}) {
  const src = input && typeof input === 'object' ? input : {};
  const regionsIn = Array.isArray(src.regions) ? src.regions : null;
  if (!regionsIn || regionsIn.length === 0) {
    throw new VoxelModelError('体素模型没有任何区域数据', 'NO_REGIONS');
  }
  const maxRegions = Number(options.maxRegions) > 0 ? Math.floor(options.maxRegions) : 4096;
  if (regionsIn.length > maxRegions) {
    throw new VoxelModelError(`区域数量 ${regionsIn.length} 超过上限 ${maxRegions}`, 'TOO_MANY_REGIONS');
  }

  const warnings = [];
  const interner = createPaletteInterner();
  const basePalette = Array.isArray(src.palette) ? src.palette : [];
  const baseMap = basePalette.length ? basePalette.map((n) => interner.intern(n)) : null;
  let warnedNoPalette = false;

  const regions = [];
  let minX = Infinity; let minY = Infinity; let minZ = Infinity;
  let maxX = -Infinity; let maxY = -Infinity; let maxZ = -Infinity;

  for (const raw of regionsIn) {
    const region = raw && typeof raw === 'object' ? raw : null;
    if (!region) { warnings.push('存在非法区域条目，已跳过'); continue; }

    const name = typeof region.name === 'string' && region.name ? region.name : `region_${regions.length}`;
    const rawMin = normalizeVec(region.min, 0);
    const rawSize = normalizeVec(region.size, 0);
    // 零尺寸区域（空选区）保留为空区域：让上层显示"0 个方块"，而不是整份文件解析失败
    if (rawSize.x === 0 && rawSize.y === 0 && rawSize.z === 0) {
      warnings.push(`区域 "${name}" 尺寸为 0，按空区域处理`);
    }
    const box = normalizeRegionBox(rawMin, rawSize, warnings, name);

    const blocksIn = Array.isArray(region.blocks) ? region.blocks : null;
    if (!blocksIn) { warnings.push(`区域 "${name}" 缺少 blocks，已跳过`); continue; }
    if (blocksIn.length % 2 !== 0) warnings.push(`区域 "${name}" 的 blocks 长度为奇数，末尾多余值已忽略`);

    // 每个区域可能自带局部调色板（parser 的输出），也可能直接引用顶层调色板
    let map = null;
    if (Array.isArray(region.palette) && region.palette.length) {
      map = region.palette.map((n) => interner.intern(n));
    } else if (baseMap) {
      map = baseMap;
    } else if (!warnedNoPalette) {
      warnedNoPalette = true;
      warnings.push('区域与顶层都没有调色板，方块名退化为 unknown_N');
    }

    if (!map) {
      let maxIdx = 0;
      for (let i = 0; i < blocksIn.length; i += 2) {
        const v = Number(blocksIn[i]);
        if (Number.isFinite(v) && v > maxIdx) maxIdx = v;
      }
      map = new Array(maxIdx + 1);
      for (let i = 0; i <= maxIdx; i++) map[i] = interner.intern(`unknown_${i}`);
    }

    const blocks = new Array(blocksIn.length);
    let badIndex = 0;
    for (let i = 0; i < blocksIn.length; i += 2) {
      const rawIdx = Number(blocksIn[i]);
      const run = Math.floor(Number(blocksIn[i + 1]));
      let globalIdx = Number.isFinite(rawIdx) ? map[rawIdx] : undefined;
      if (globalIdx === undefined) {
        globalIdx = interner.intern(`unknown_${Number.isFinite(rawIdx) ? rawIdx : 0}`);
        badIndex++;
      }
      blocks[i] = globalIdx;
      blocks[i + 1] = Number.isFinite(run) && run > 0 ? run : 0;
    }
    if (badIndex > 0) warnings.push(`区域 "${name}" 有 ${badIndex} 处调色板索引越界，已记为 unknown`);

    regions.push({
      name,
      min: box.min,
      size: box.size,
      volume: box.size.x * box.size.y * box.size.z,
      blocks,
    });

    minX = Math.min(minX, box.min.x);
    minY = Math.min(minY, box.min.y);
    minZ = Math.min(minZ, box.min.z);
    maxX = Math.max(maxX, box.min.x + box.size.x);
    maxY = Math.max(maxY, box.min.y + box.size.y);
    maxZ = Math.max(maxZ, box.min.z + box.size.z);
  }

  if (regions.length === 0) throw new VoxelModelError('所有区域都不可用', 'NO_REGIONS');

  const origin = { x: minX, y: minY, z: minZ };
  // 相对原点后渲染器可以直接用 region.min 当局部坐标，世界坐标 = origin + min
  for (const r of regions) {
    r.min = { x: r.min.x - origin.x, y: r.min.y - origin.y, z: r.min.z - origin.z };
  }

  const meta = { ...(src.meta && typeof src.meta === 'object' ? src.meta : {}) };
  const inherited = Array.isArray(src.warnings) ? src.warnings : [];
  meta.warnings = [...inherited, ...warnings];

  const model = {
    name: typeof src.name === 'string' && src.name ? src.name : '未命名投影',
    size: { x: maxX - minX, y: maxY - minY, z: maxZ - minZ },
    origin,
    palette: interner.names,
    regions,
    stats: null,
    meta,
  };

  model.stats = computeStats(model);
  return model;
}

/* ==========================================================================
 * 统计
 * ========================================================================== */

/**
 * 统计方块总数、种类分布与逐层分布。
 * totalBlocks / byBlock / byLayer 都只计非空气方块（与 litematic Metadata.TotalBlocks 口径一致），
 * 空气单独记在 airBlocks。
 * @param {object} model 已完成 buildVoxelModel 的模型（region.min 为相对偏移）
 * @param {{ maxRows?: number }} [options]
 */
export function computeStats(model, options = {}) {
  const maxRows = Number(options.maxRows) > 0 ? Math.floor(options.maxRows) : MAX_STAT_ROWS;
  const palette = Array.isArray(model && model.palette) ? model.palette : [];
  const regions = Array.isArray(model && model.regions) ? model.regions : [];

  let height = Math.floor(Number(model && model.size && model.size.y) || 0);
  for (const r of regions) {
    const top = (Number(r.min && r.min.y) || 0) + (Number(r.size && r.size.y) || 0);
    if (top > height) height = top;
  }
  const layerCount = Math.max(0, Math.min(height, MAX_LAYERS));
  const byLayer = new Array(layerCount).fill(0);

  const nameCounts = new Map();
  let totalBlocks = 0;
  let airBlocks = 0;

  for (const region of regions) {
    const rx = Math.max(0, Math.floor(Number(region.size && region.size.x) || 0));
    const ry = Math.max(0, Math.floor(Number(region.size && region.size.y) || 0));
    const rz = Math.max(0, Math.floor(Number(region.size && region.size.z) || 0));
    const regionVolume = rx * ry * rz;
    const stride = rx * rz;                       // 一层内的方块数
    const baseY = Number(region.min && region.min.y) || 0;
    const blocks = Array.isArray(region.blocks) ? region.blocks : [];

    let cursor = 0;
    for (let i = 0; i + 1 < blocks.length; i += 2) {
      if (cursor >= regionVolume) break;
      const idx = blocks[i];
      let run = Math.floor(blocks[i + 1]);
      if (!Number.isFinite(run) || run <= 0) continue;
      if (cursor + run > regionVolume) run = regionVolume - cursor;

      const name = palette[idx] !== undefined ? palette[idx] : 'unknown';
      cursor += run;

      if (isAirBlock(name)) { airBlocks += run; continue; }
      totalBlocks += run;
      nameCounts.set(name, (nameCounts.get(name) || 0) + run);

      if (stride <= 0) continue;
      let remaining = run;
      let pos = cursor - run;
      while (remaining > 0) {
        const layer = Math.floor(pos / stride);
        const layerEnd = (layer + 1) * stride;
        const take = Math.min(remaining, layerEnd - pos);
        const y = baseY + layer;
        if (y >= 0 && y < layerCount) byLayer[y] += take;
        pos += take;
        remaining -= take;
      }
    }
  }

  const all = Array.from(nameCounts, ([name, count]) => ({ name, count }));
  all.sort((a, b) => (b.count - a.count) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0));

  let maxLayerCount = 0;
  for (const v of byLayer) if (v > maxLayerCount) maxLayerCount = v;

  return {
    totalBlocks,
    airBlocks,
    volume: Math.max(0, Math.floor(Number(model && model.size && model.size.x) || 0))
      * Math.max(0, Math.floor(Number(model && model.size && model.size.y) || 0))
      * Math.max(0, Math.floor(Number(model && model.size && model.size.z) || 0)),
    blockTypes: all.length,
    byBlock: all.length > maxRows ? all.slice(0, maxRows) : all,
    byBlockTruncated: all.length > maxRows,
    byLayer,
    maxLayerCount,
  };
}

/* ==========================================================================
 * 方块查询 + 配色
 * ========================================================================== */

/**
 * 调色板索引 → 方块名。越界不抛错，返回 'unknown'，避免渲染循环里到处 try。
 * @param {{ palette?: string[] }} model
 * @param {number} paletteIndex
 */
export function getBlockName(model, paletteIndex) {
  const palette = model && Array.isArray(model.palette) ? model.palette : null;
  if (!palette) return 'unknown';
  const i = Math.trunc(Number(paletteIndex));
  if (!Number.isFinite(i) || i < 0 || i >= palette.length) return 'unknown';
  const name = palette[i];
  return typeof name === 'string' && name ? name : 'unknown';
}

// 半透明方块：渲染时走透明通道，不要当不透明几何体画。
// 颜色本身不在本模块定义 —— 全站唯一色表是 voxel/blockcolors.js，
// 两处各存一份会出现"图例颜色和模型颜色不一样"这类难查的偏差。
const BLOCK_ALPHA = {
  water: 0.72,
  flowing_water: 0.72,
  glass: 0.4,
  glass_pane: 0.4,
  tinted_glass: 0.5,
  ice: 0.65,
  packed_ice: 0.8,
  blue_ice: 0.75,
  frosted_ice: 0.7,
  slime_block: 0.7,
  honey_block: 0.75,
  nether_portal: 0.6,
  end_portal: 0.7,
  cobweb: 0.85,
};

const VARIANT_SUFFIXES = [
  '_wall_hanging_sign', '_hanging_sign', '_wall_sign', '_pressure_plate', '_fence_gate',
  '_trapdoor', '_stairs', '_button', '_carpet', '_sign', '_slab', '_wall', '_fence',
  '_door', '_pane', '_bars',
];

/** 透明度查表候选：与 blockcolors 的色表用同一套"去后缀 / 去 waxed_ / 去贴图变体"思路 */
function alphaCandidates(name) {
  const list = [name];
  const push = (v) => { if (v && !list.includes(v)) list.push(v); };
  if (name.startsWith('waxed_')) push(name.slice(6));
  // 剥一层形状/贴图后缀：oak_trapdoor → oak_trapdoor 木门 → oak，玻璃类靠这一步命中
  const stripped = (s) => {
    for (const suffix of VARIANT_SUFFIXES) {
      if (s.endsWith(suffix) && s.length > suffix.length) { push(s.slice(0, -suffix.length)); return; }
    }
    for (const suffix of ['_top', '_side', '_bottom']) {
      if (s.endsWith(suffix) && s.length > suffix.length) { push(s.slice(0, -suffix.length)); return; }
    }
    return undefined;
  };
  for (const base of list.slice()) stripped(base);
  return list;
}

function alphaOf(name) {
  for (const candidate of alphaCandidates(name)) {
    if (Object.prototype.hasOwnProperty.call(BLOCK_ALPHA, candidate)) return BLOCK_ALPHA[candidate];
  }
  return 1;
}

function intToHex(n) {
  return `#${(n & 0xffffff).toString(16).padStart(6, '0')}`;
}

const renderCache = new Map();

/**
 * 方块名 → 渲染信息（颜色 + 透明度）。颜色委托 voxel/blockcolors，
 * 未收录的名字那边会返回按名称 hash 得到的稳定色，不会掉成统一的灰色。
 * @param {string} name 已归一化的方块名
 */
export function getBlockRenderInfoByName(name) {
  const key = name || 'unknown';
  const cached = renderCache.get(key);
  if (cached) return cached;

  const color = colorForBlock(key, 'hex');
  const alpha = alphaOf(key);
  let colorInt = Number.parseInt(color.slice(1, 7), 16);
  if (!Number.isFinite(colorInt)) colorInt = 0x808080;

  const info = { name: key, color: intToHex(colorInt), colorInt, alpha, translucent: alpha < 1 };
  renderCache.set(key, info);
  return info;
}

/**
 * 方块颜色（十六进制字符串，可直接给 Canvas / three.js.Color 用）。
 * @param {{ palette?: string[] }} model
 * @param {number} paletteIndex
 */
export function getBlockColor(model, paletteIndex) {
  return getBlockRenderInfoByName(getBlockName(model, paletteIndex)).color;
}

/** 颜色 + 透明度 + 是否半透明，渲染器用这个一次取全 */
export function getBlockRenderInfo(model, paletteIndex) {
  return getBlockRenderInfoByName(getBlockName(model, paletteIndex));
}

/* ==========================================================================
 * 分块传输编码
 * ========================================================================== */

const B64_CHARS = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/';
const B64_LOOKUP = (() => {
  const table = new Int16Array(256).fill(-1);
  for (let i = 0; i < B64_CHARS.length; i++) table[B64_CHARS.charCodeAt(i)] = i;
  return table;
})();

// 自带 base64：浏览器与 Node 都能跑，不依赖 btoa/Buffer，避免两端实现不一致
function bytesToB64(bytes) {
  const parts = [];
  const len = bytes.length;
  let i = 0;
  for (; i + 2 < len; i += 3) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8) | bytes[i + 2];
    parts.push(
      B64_CHARS[(n >> 18) & 63] + B64_CHARS[(n >> 12) & 63] + B64_CHARS[(n >> 6) & 63] + B64_CHARS[n & 63],
    );
  }
  const rest = len - i;
  if (rest === 1) {
    const n = bytes[i] << 16;
    parts.push(`${B64_CHARS[(n >> 18) & 63]}${B64_CHARS[(n >> 12) & 63]}==`);
  } else if (rest === 2) {
    const n = (bytes[i] << 16) | (bytes[i + 1] << 8);
    parts.push(`${B64_CHARS[(n >> 18) & 63]}${B64_CHARS[(n >> 12) & 63]}${B64_CHARS[(n >> 6) & 63]}=`);
  }
  return parts.join('');
}

function b64ToBytes(str) {
  const clean = String(str || '');
  let pad = 0;
  if (clean.endsWith('==')) pad = 2;
  else if (clean.endsWith('=')) pad = 1;

  const out = new Uint8Array(Math.max(0, Math.floor((clean.length * 3) / 4) - pad));
  let acc = 0;
  let bits = 0;
  let o = 0;
  for (let i = 0; i < clean.length; i++) {
    const code = clean.charCodeAt(i);
    if (code === 61) break; // '='
    const v = B64_LOOKUP[code];
    if (v < 0) continue;    // 忽略空白与非法字符
    acc = (acc << 6) | v;
    bits += 6;
    if (bits >= 8) {
      bits -= 8;
      if (o < out.length) out[o++] = (acc >> bits) & 0xff;
    }
  }
  return o === out.length ? out : out.subarray(0, o);
}

function countRunLength(blocks) {
  let total = 0;
  for (let i = 1; i < blocks.length; i += 2) total += blocks[i];
  return total;
}

/**
 * 序列化成可分块传输的 JSON（后端 /viewer/parse?format=chunked 同构）。
 * @param {object} model buildVoxelModel 的结果
 * @param {{ chunkPairs?: number }} [options]
 */
export function toChunkedJSON(model, options = {}) {
  if (!model || !Array.isArray(model.regions)) {
    throw new VoxelModelError('只能序列化已构建的 VoxelModel', 'BAD_MODEL');
  }
  const chunkPairs = Number(options.chunkPairs) > 0 ? Math.floor(options.chunkPairs) : DEFAULT_CHUNK_PAIRS;

  const regions = model.regions.map((region) => {
    const blocks = Array.isArray(region.blocks) ? region.blocks : [];
    const chunks = [];
    const step = chunkPairs * 2;
    for (let i = 0; i < blocks.length; i += step) {
      const end = Math.min(blocks.length, i + step);
      const bytes = new Uint8Array((end - i) * 4);
      const view = new DataView(bytes.buffer);
      for (let k = i, b = 0; k < end; k++, b += 4) view.setUint32(b, blocks[k] >>> 0, true);
      chunks.push(bytesToB64(bytes));
    }
    return {
      name: region.name,
      min: region.min,
      size: region.size,
      blockCount: countRunLength(blocks),
      encoding: CHUNK_ENCODING,
      chunkPairs,
      chunks,
    };
  });

  return {
    v: CHUNK_VERSION,
    format: CHUNK_FORMAT,
    name: model.name,
    size: model.size,
    origin: model.origin,
    palette: model.palette.slice(),
    meta: model.meta || {},
    stats: model.stats || computeStats(model),
    regions,
  };
}

function decodeChunkPairs(chunks, chunkPairs, regionName) {
  const blocks = [];
  if (!Array.isArray(chunks)) return blocks;
  for (const chunk of chunks) {
    const bytes = b64ToBytes(chunk);
    if (bytes.length % 8 !== 0) {
      throw new VoxelModelError(`区域 "${regionName}" 的分块长度不是 8 的整数倍，数据已损坏`, 'BAD_CHUNK');
    }
    const view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    for (let b = 0; b < bytes.length; b += 8) {
      const idx = view.getUint32(b, true);
      const run = view.getUint32(b + 4, true);
      if (run === 0) continue;
      blocks.push(idx, run);
    }
  }
  const limit = Number(chunkPairs) > 0 ? Number(chunkPairs) * 2 * Math.max(1, chunks.length) : Infinity;
  if (blocks.length > limit) {
    throw new VoxelModelError(`区域 "${regionName}" 的分块数据超出声明长度`, 'BAD_CHUNK');
  }
  return blocks;
}

/** 把已构建的模型整理成统一形状（重算 stats，保证前后端结果一致） */
function adoptModel(data, sourceWarnings) {
  const paletteIn = Array.isArray(data.palette) ? data.palette : [];
  const palette = paletteIn.map((n) => normalizeBlockName(n));
  const regions = [];
  for (const raw of Array.isArray(data.regions) ? data.regions : []) {
    if (!raw || typeof raw !== 'object') continue;
    const blocks = Array.isArray(raw.blocks) ? raw.blocks : [];
    if (blocks.length % 2 !== 0) sourceWarnings.push(`区域 "${raw.name}" 的 blocks 长度为奇数，末尾多余值已忽略`);
    regions.push({
      name: typeof raw.name === 'string' ? raw.name : `region_${regions.length}`,
      min: normalizeVec(raw.min, 0),
      size: normalizeVec(raw.size, 0),
      blocks,
    });
  }
  if (regions.length === 0) throw new VoxelModelError('模型不含任何区域', 'NO_REGIONS');

  const model = {
    name: typeof data.name === 'string' && data.name ? data.name : '未命名投影',
    size: normalizeVec(data.size, 0),
    origin: normalizeVec(data.origin, 0),
    palette,
    regions,
    stats: null,
    meta: { ...(data.meta && typeof data.meta === 'object' ? data.meta : {}) },
  };
  if (sourceWarnings.length) {
    const prev = Array.isArray(model.meta.warnings) ? model.meta.warnings : [];
    model.meta.warnings = [...prev, ...sourceWarnings];
  }
  model.stats = computeStats(model);
  return model;
}

/**
 * 反序列化 /viewer/parse 的响应体（分块格式或普通 VoxelModel JSON 都接受）。
 * @param {object} payload 后端响应，允许带 { ok, data, ts } 信封
 * @param {{ rebuild?: boolean }} [options] rebuild=true 时把结果当原始区域重新合并
 */
export function fromChunkedJSON(payload, options = {}) {
  if (!payload || typeof payload !== 'object') {
    throw new VoxelModelError('响应体不是对象，无法还原体素模型', 'BAD_PAYLOAD');
  }
  // 兼容统一响应包 { ok, data, ts }
  let data = payload;
  if (payload.ok !== undefined && payload.data && typeof payload.data === 'object' && !Array.isArray(payload.data)) {
    data = payload.data;
  }

  const warnings = [];
  const firstRegion = Array.isArray(data.regions) ? data.regions[0] : null;

  // 普通 VoxelModel：区域直接带 blocks 数组
  if (firstRegion && Array.isArray(firstRegion.blocks)) {
    if (options.rebuild) return buildVoxelModel(data);
    return adoptModel(data, warnings);
  }

  if (data.format !== CHUNK_FORMAT) {
    throw new VoxelModelError(`无法识别的模型格式：${String(data.format || data.v || '未知')}`, 'BAD_FORMAT');
  }
  if (Number(data.v) > CHUNK_VERSION) {
    throw new VoxelModelError(`模型格式版本 ${data.v} 高于前端支持的 ${CHUNK_VERSION}`, 'UNSUPPORTED_VERSION');
  }
  if (!Array.isArray(data.regions) || data.regions.length === 0) {
    throw new VoxelModelError('分块数据不含任何区域', 'NO_REGIONS');
  }

  const regions = data.regions.map((raw, i) => {
    const name = typeof raw.name === 'string' ? raw.name : `region_${i}`;
    const encoding = raw.encoding || CHUNK_ENCODING;
    if (encoding !== CHUNK_ENCODING) {
      throw new VoxelModelError(`区域 "${name}" 使用了不支持的编码 ${encoding}`, 'BAD_FORMAT');
    }
    const blocks = decodeChunkPairs(raw.chunks, raw.chunkPairs, name);
    const expected = Number(raw.blockCount);
    if (Number.isFinite(expected) && expected >= 0) {
      const actual = countRunLength(blocks);
      if (actual !== expected) {
        warnings.push(`区域 "${name}" 解压后 ${actual} 个方块，与声明的 ${expected} 不一致`);
      }
    }
    return { name, min: raw.min, size: raw.size, blocks };
  });

  return adoptModel({ ...data, regions }, warnings);
}

const api = {
  buildVoxelModel,
  computeStats,
  normalizeBlockName,
  isAirBlock,
  getBlockName,
  getBlockColor,
  getBlockRenderInfo,
  getBlockRenderInfoByName,
  toChunkedJSON,
  fromChunkedJSON,
  VoxelModelError,
  MAX_STAT_ROWS,
};

export default api;
