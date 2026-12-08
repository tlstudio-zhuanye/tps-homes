// @module viewer/litematic/parser
// @depends core/config,core/log
//
// .litematic（Litematica 投影）NBT 标签树 → 中间体素结构。
// 上游 web/js/viewer/nbt/* 只负责把二进制解成标签树；本模块负责位压缩解码与语义归一。
//
// 输出：
// {
//   name, size:{x,y,z}, origin:{x,y,z}, palette: string[],
//   regions: [{
//     name, min:{x,y,z}, size:{x,y,z}, volume,
//     blocks: number[],      // 游程编码 [idx, run, idx, run, ...]，索引指向本区域的 palette
//     palette: string[],     // 本区域局部调色板（NBT 原名，保留 "minecraft:" 前缀）
//     tileEntities: [{ id, x, y, z }],   // 坐标已转成相对区域最小角
//     tileEntityCount, entityCount, warnings
//   }],
//   meta: {...}, warnings: string[]
// }
//
// blocks 的线性顺序与原版一致：i = (y * size.z + z) * size.x + x，即 x 最快、其次 z、最后 y。
// 本模块不做跨区域合并；统一调色板与全局原点由 viewer/litematic/model.js 的 buildVoxelModel 负责。

import { config } from '../../core/config.js';
import { log } from '../../core/log.js';

const plog = log.child('litematic');

/** 文件扩展名（上传校验 / accept 属性共用同一常量，避免多处硬编码） */
export const LITEMATIC_EXT = '.litematic';

const FALLBACK_MAX_BLOCKS = 2000000;
/** 区域数量上限：正常投影不会超过几十个，超出基本是损坏或恶意构造 */
const MAX_REGIONS = 1024;
/** 探测位压缩兼容性时采样的方块数，够长即可判定错位 */
const PROBE_BLOCKS = 4096;
/** 单个区域保留的方块实体明细上限，完整数量另存 tileEntityCount */
const MAX_TILE_ENTITIES = 256;

export class LitematicError extends Error {
  /**
   * @param {string} message 面向用户的中文提示
   * @param {string} code 机器可读错误码
   */
  constructor(message, code = 'BAD_LITEMATIC') {
    super(message);
    this.name = 'LitematicError';
    this.code = code;
  }
}

/* ==========================================================================
 * NBT 标签访问层
 * nbt 解码器尚未定型（可能是 {type,value} 包装，也可能已经摊平成普通对象），
 * 这里统一做一次宽松解包，避免两个模块互相绑死。
 * ========================================================================== */

function isTagNode(v) {
  if (!v || typeof v !== 'object' || Array.isArray(v) || ArrayBuffer.isView(v) || v instanceof Map) return false;
  if (!('value' in v)) return false;
  const t = v.type;
  if (t === undefined) return 'name' in v;
  if (typeof t === 'string' || typeof t === 'number') return true;
  return !!t && typeof t === 'object';
}

/** 剥掉 {type,value} 包装，最多 8 层，防止异常数据造成死循环 */
function unwrap(node) {
  let cur = node;
  for (let i = 0; i < 8 && isTagNode(cur); i++) cur = cur.value;
  return cur;
}

function plainObject(node) {
  const v = unwrap(node);
  if (!v) return null;
  if (v instanceof Map) {
    const out = {};
    for (const [k, val] of v) out[String(k)] = val;
    return out;
  }
  if (typeof v === 'object' && !Array.isArray(v) && !ArrayBuffer.isView(v)) return v;
  return null;
}

/** 精确取键；失败时做一次大小写宽松匹配（个别导出器会把首字母改成小写） */
function getField(obj, key) {
  if (!obj) return undefined;
  const direct = obj[key];
  if (direct !== undefined) return direct;
  const lower = key.toLowerCase();
  for (const k of Object.keys(obj)) {
    if (k.toLowerCase() === lower) return obj[k];
  }
  return undefined;
}

function toNumber(node, fallback = NaN) {
  const v = unwrap(node);
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'string' && v.trim() !== '' && Number.isFinite(Number(v))) return Number(v);
  if (v && typeof v === 'object' && typeof v.value === 'number' && Number.isFinite(v.value)) return v.value;
  return fallback;
}

function toInt(node, fallback = NaN) {
  const n = toNumber(node, NaN);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

function toText(node) {
  const v = unwrap(node);
  if (typeof v === 'string') return v;
  if (typeof v === 'number' || typeof v === 'bigint') return String(v);
  if (Array.isArray(v)) return v.map(toText).join('');
  return '';
}

/** 去掉 Minecraft 文本里的 § 颜色/格式控制符，只影响展示，不改结构 */
function stripFormatCodes(s) {
  return String(s || '').replace(/\u00a7[0-9a-fk-orA-FK-OR]/g, '');
}

function readVec(node) {
  const c = plainObject(node);
  if (!c) return null;
  const x = toInt(getField(c, 'x'), NaN);
  const y = toInt(getField(c, 'y'), NaN);
  const z = toInt(getField(c, 'z'), NaN);
  if (!Number.isFinite(x) || !Number.isFinite(y) || !Number.isFinite(z)) return null;
  return { x, y, z };
}

function readPalette(node, warnings) {
  const list = unwrap(node);
  if (!Array.isArray(list)) {
    warnings.push('BlockStatePalette 缺失或不是列表');
    return [];
  }
  const names = new Array(list.length);
  let unnamed = 0;
  for (let i = 0; i < list.length; i++) {
    const entry = list[i];
    const raw = typeof entry === 'string' ? entry : toText(getField(plainObject(entry) || {}, 'Name'));
    if (raw) names[i] = raw;
    else { names[i] = 'minecraft:air'; unnamed++; }
  }
  if (unnamed > 0) warnings.push(`${unnamed} 个调色板条目缺少 Name，已按空气处理`);
  return names;
}

/** 64 位值统一成无符号 BigInt；JS number 超过 2^53 时精度已丢，只能尽力而为 */
function toBigInt64(v) {
  if (typeof v === 'bigint') return v;
  if (typeof v === 'number') {
    if (!Number.isFinite(v)) return 0n;
    return BigInt(Math.trunc(v));
  }
  if (typeof v === 'string') {
    try { return BigInt(v); } catch { return 0n; }
  }
  return 0n;
}

function toU64Array(raw) {
  const n = raw.length;
  const out = new Array(n);
  for (let i = 0; i < n; i++) out[i] = BigInt.asUintN(64, toBigInt64(raw[i]));
  return out;
}

/**
 * 位压缩数据几乎每个 long 都超过 2^53，若上游 nbt 层把 long 降级成 JS number，
 * 解码结果必然错乱。这里提前发现并明确告知，而不是给出一个看起来正常的错误模型。
 */
function countUnsafeNumbers(raw) {
  if (ArrayBuffer.isView(raw) && typeof raw[0] === 'bigint') return 0;
  let bad = 0;
  for (let i = 0; i < raw.length; i++) {
    const v = raw[i];
    if (typeof v === 'number' && Number.isFinite(v) && Math.abs(v) > Number.MAX_SAFE_INTEGER) bad++;
  }
  return bad;
}

/* ==========================================================================
 * 位压缩解码
 * ========================================================================== */

/** 每个方块占用的位数：litematica 规定 max(2, ceil(log2(调色板长度))) */
function bitsForPalette(len) {
  let bits = 2;
  let cap = 1 << bits;
  while (cap < len && bits < 32) { bits++; cap *= 2; }
  return bits;
}

const SHIFT_CACHE = new Map();

function shiftsFor(bits, perLong) {
  const cached = SHIFT_CACHE.get(bits);
  if (cached && cached.length === perLong) return cached;
  const arr = new Array(perLong);
  for (let j = 0; j < perLong; j++) arr[j] = BigInt(j * bits);
  SHIFT_CACHE.set(bits, arr);
  return arr;
}

/**
 * 生成取第 i 个方块索引的读取器。
 * packed：每个 long 重新对齐（原版行为，低位在前）
 * continuous：整条 long 数组视为一条连续小端比特流（部分第三方导出器的错误实现）
 */
function makeReader(mode, u64, bits) {
  const mask = (1n << BigInt(bits)) - 1n;

  if (mode === 'continuous') {
    return (i) => {
      const bitPos = i * bits;
      const w = (bitPos / 64) | 0;
      const off = bitPos - w * 64;
      const a = u64[w];
      if (a === undefined) return 0;
      if (off + bits <= 64) return Number((a >> BigInt(off)) & mask);
      const b = u64[w + 1];
      const low = 64 - off;
      const merged = (a >> BigInt(off)) | ((b === undefined ? 0n : b) << BigInt(low));
      return Number(merged & mask);
    };
  }

  const perLong = (64 / bits) | 0;
  const shifts = shiftsFor(bits, perLong);
  return (i) => {
    const w = (i / perLong) | 0;
    const a = u64[w];
    if (a === undefined) return 0;
    return Number((a >> shifts[i - w * perLong]) & mask);
  };
}

/**
 * 用采样判定该文件到底是哪种切分方式。
 * 只有规范方式明确越界时才尝试兼容方式，避免把正常文件误判成错位文件。
 */
function pickMode(u64, bits, paletteLen, count) {
  if (!u64.length || paletteLen <= 1 || count <= 0) return 'packed';
  const sample = Math.min(count, PROBE_BLOCKS);

  const packed = makeReader('packed', u64, bits);
  for (let i = 0; i < sample; i++) {
    if (packed(i) >= paletteLen) {
      const cont = makeReader('continuous', u64, bits);
      for (let j = 0; j < sample; j++) {
        if (cont(j) >= paletteLen) return 'packed';
      }
      return 'continuous';
    }
  }
  return 'packed';
}

function decodeRuns(u64, bits, paletteLen, count, mode, warnings) {
  const out = [];
  const read = makeReader(mode, u64, bits);
  let last = -1;
  let run = 0;
  let clamped = 0;

  for (let i = 0; i < count; i++) {
    let v = read(i);
    if (v >= paletteLen) { v = 0; clamped++; }
    if (v === last) { run++; continue; }
    if (run > 0) out.push(last, run);
    last = v;
    run = 1;
  }
  if (run > 0) out.push(last, run);

  if (clamped > 0) {
    warnings.push(`${clamped} 个方块索引越界，已按空气处理（文件可能由非标准工具导出）`);
  }
  return out;
}

/* ==========================================================================
 * 区域解码
 * ========================================================================== */

function readTileEntities(node) {
  const list = unwrap(node);
  if (!Array.isArray(list)) return { items: [], total: 0 };
  const items = [];
  for (const raw of list) {
    if (items.length >= MAX_TILE_ENTITIES) break;
    const c = plainObject(raw);
    if (!c) continue;
    items.push({
      id: toText(getField(c, 'id')) || 'unknown',
      x: toInt(getField(c, 'x'), 0),
      y: toInt(getField(c, 'y'), 0),
      z: toInt(getField(c, 'z'), 0),
    });
  }
  return { items, total: list.length };
}

/**
 * 解析单个区域。
 * @returns {{ skipped: boolean, region?: object, warnings: string[] }}
 */
function decodeRegion(regionName, regionNode, ctx) {
  const warnings = [];
  const region = plainObject(regionNode);
  if (!region) {
    warnings.push('区域不是复合标签，已跳过');
    return { skipped: true, warnings };
  }

  const posRaw = readVec(getField(region, 'Position'));
  if (!posRaw) warnings.push('缺少 Position，按 0,0,0 处理');
  const pos = posRaw || { x: 0, y: 0, z: 0 };

  const rawSize = readVec(getField(region, 'Size'));
  if (!rawSize) {
    warnings.push('缺少 Size，已跳过该区域');
    return { skipped: true, warnings };
  }

  const palette = readPalette(getField(region, 'BlockStatePalette'), warnings);
  if (palette.length === 0) {
    warnings.push('调色板为空，已跳过该区域');
    return { skipped: true, warnings };
  }

  const bits = bitsForPalette(palette.length);
  const perLong = (64 / bits) | 0;
  const longsRaw = unwrap(getField(region, 'BlockStates'));
  const hasLongs = Array.isArray(longsRaw) || ArrayBuffer.isView(longsRaw);
  const longCount = hasLongs ? longsRaw.length : 0;

  // litematic 的 Size 是各轴方块数，负数表示朝负方向铺开（最小角要往回挪 |size|-1）。
  // 极少数工具会写"增量"语义（方块数 = |size|+1），只在长度对不上时兜底切换。
  let countX = Math.abs(rawSize.x);
  let countY = Math.abs(rawSize.y);
  let countZ = Math.abs(rawSize.z);
  let minX = pos.x + (rawSize.x < 0 ? rawSize.x + 1 : 0);
  let minY = pos.y + (rawSize.y < 0 ? rawSize.y + 1 : 0);
  let minZ = pos.z + (rawSize.z < 0 ? rawSize.z + 1 : 0);

  let volume = countX * countY * countZ;
  if (hasLongs && volume > 0 && longCount < Math.ceil(volume / perLong)) {
    const altVolume = (countX + 1) * (countY + 1) * (countZ + 1);
    if (longCount === Math.ceil(altVolume / perLong)) {
      countX += 1; countY += 1; countZ += 1;
      minX = pos.x + (rawSize.x < 0 ? rawSize.x : 0);
      minY = pos.y + (rawSize.y < 0 ? rawSize.y : 0);
      minZ = pos.z + (rawSize.z < 0 ? rawSize.z : 0);
      volume = altVolume;
      warnings.push('Size 语义异常（疑似增量写法），已按 |size|+1 重新解释');
    }
  }

  if (!Number.isSafeInteger(volume)) {
    throw new LitematicError(`区域 "${regionName}" 的尺寸过大，无法解析`, 'TOO_LARGE');
  }
  if (volume > ctx.budget) {
    throw new LitematicError(
      `投影体积 ${volume.toLocaleString('zh-CN')} 个方块，超过上限 ${ctx.maxBlocks.toLocaleString('zh-CN')}，请先裁剪投影`,
      'TOO_LARGE',
    );
  }

  const tile = readTileEntities(getField(region, 'TileEntities'));
  const entityList = unwrap(getField(region, 'Entities'));
  const tileEntities = tile.items.map((t) => ({ id: t.id, x: t.x - minX, y: t.y - minY, z: t.z - minZ }));

  let blocks = [];
  if (volume > 0) {
    if (!hasLongs) {
      if (palette.length === 1) {
        blocks = [0, volume];
        warnings.push('缺少 BlockStates，按单一调色板填充');
      } else {
        throw new LitematicError(
          `区域 "${regionName}" 缺少 BlockStates 且调色板含 ${palette.length} 种方块，文件可能已损坏`,
          'BAD_BLOCKSTATES',
        );
      }
    } else {
      const unsafe = countUnsafeNumbers(longsRaw);
      if (unsafe > 0) {
        throw new LitematicError(
          `区域 "${regionName}" 的 BlockStates 有 ${unsafe} 个 long 以 JS number 传入，超过 2^53 后精度丢失，无法正确解码（nbt 层必须以 BigInt 输出 long）`,
          'LONG_PRECISION_LOST',
        );
      }
      const u64 = toU64Array(longsRaw);
      const expected = Math.ceil(volume / perLong);
      if (u64.length < expected) {
        warnings.push(`BlockStates 只有 ${u64.length} 个 long（需要 ${expected}），缺失部分按空气填充`);
      } else if (u64.length > expected + 1) {
        warnings.push(`BlockStates 有 ${u64.length} 个 long，多于所需的 ${expected}，多余部分已忽略`);
      }
      const mode = pickMode(u64, bits, palette.length, volume);
      if (mode === 'continuous') {
        warnings.push('检测到跨 long 边界打包的非标准实现，已按连续比特流解码');
      }
      blocks = decodeRuns(u64, bits, palette.length, volume, mode, warnings);
    }
  } else {
    warnings.push('区域体积为 0');
  }

  return {
    skipped: false,
    warnings,
    region: {
      name: regionName,
      min: { x: minX, y: minY, z: minZ },
      size: { x: countX, y: countY, z: countZ },
      volume,
      blocks,
      palette,
      tileEntities,
      tileEntityCount: tile.total,
      entityCount: Array.isArray(entityList) ? entityList.length : 0,
      warnings,
    },
  };
}

/* ==========================================================================
 * 入口
 * ========================================================================== */

/** 根标签有时被包成 {"": {...}} 或 {"Schematic": {...}}，逐层剥到含 Regions 的那层 */
function unwrapRoot(root) {
  let cur = root;
  for (let depth = 0; depth < 3; depth++) {
    if (plainObject(getField(cur, 'Regions'))) return cur;
    const keys = Object.keys(cur);
    if (keys.length !== 1) return cur;
    const inner = plainObject(cur[keys[0]]);
    if (!inner) return cur;
    cur = inner;
  }
  return cur;
}

function resolveMaxBlocks(options) {
  const custom = Number(options && options.maxBlocks);
  if (Number.isFinite(custom) && custom > 0) return Math.floor(custom);
  const fromConfig = Number(config && config.viewer && config.viewer.maxBlocks);
  return Number.isFinite(fromConfig) && fromConfig > 0 ? Math.floor(fromConfig) : FALLBACK_MAX_BLOCKS;
}

/**
 * 解析 .litematic 的 NBT 根标签。
 * @param {object} nbtRoot nbt 解码器输出的根标签
 * @param {{ maxBlocks?: number }} [options]
 * @returns {object} 中间体素结构（见文件头）
 */
export function parseLitematic(nbtRoot, options = {}) {
  if (nbtRoot == null) {
    throw new LitematicError('没有可解析的 NBT 数据', 'BAD_ROOT');
  }
  if (nbtRoot instanceof ArrayBuffer || ArrayBuffer.isView(nbtRoot)) {
    throw new LitematicError('请先用 nbt 解码器把二进制解成标签树，再调用 parseLitematic', 'BAD_ROOT');
  }

  const maxBlocks = resolveMaxBlocks(options);
  const warnings = [];

  const rootObj = plainObject(nbtRoot);
  if (!rootObj) throw new LitematicError('NBT 根标签不是复合结构，无法作为投影文件解析', 'BAD_ROOT');
  const body = unwrapRoot(rootObj);

  const regionsNode = plainObject(getField(body, 'Regions'));
  if (!regionsNode) {
    throw new LitematicError('缺少 Regions 字段，这不是有效的 .litematic 文件', 'NO_REGIONS');
  }
  const entries = Object.entries(regionsNode);
  if (entries.length === 0) throw new LitematicError('Regions 为空，文件里没有任何区域', 'EMPTY_REGIONS');
  if (entries.length > MAX_REGIONS) {
    throw new LitematicError(`区域数量 ${entries.length} 超过上限 ${MAX_REGIONS}`, 'TOO_MANY_REGIONS');
  }

  const metaNode = plainObject(getField(body, 'Metadata')) || {};
  if (!plainObject(getField(body, 'Metadata'))) warnings.push('缺少 Metadata，作者/描述等信息不可用');

  const regions = [];
  let usedVolume = 0;

  for (const [regionName, regionNode] of entries) {
    const result = decodeRegion(regionName, regionNode, { maxBlocks, budget: maxBlocks - usedVolume });
    if (result.warnings.length) warnings.push(...result.warnings.map((w) => `[${regionName}] ${w}`));
    if (result.skipped) continue;
    usedVolume += result.region.volume;
    regions.push(result.region);
  }

  if (regions.length === 0) throw new LitematicError('所有区域都无法解析', 'NO_REGIONS');

  // 全局包围盒：多区域投影的每个区域都有各自的绝对 Position
  let minX = Infinity; let minY = Infinity; let minZ = Infinity;
  let maxX = -Infinity; let maxY = -Infinity; let maxZ = -Infinity;
  const palette = [];
  const paletteSeen = new Set();

  for (const r of regions) {
    minX = Math.min(minX, r.min.x);
    minY = Math.min(minY, r.min.y);
    minZ = Math.min(minZ, r.min.z);
    maxX = Math.max(maxX, r.min.x + r.size.x);
    maxY = Math.max(maxY, r.min.y + r.size.y);
    maxZ = Math.max(maxZ, r.min.z + r.size.z);
    for (const name of r.palette) {
      if (paletteSeen.has(name)) continue;
      paletteSeen.add(name);
      palette.push(name);
    }
  }

  const declaredVolume = toInt(getField(metaNode, 'TotalVolume'), -1);
  const declaredBlocks = toInt(getField(metaNode, 'TotalBlocks'), -1);
  const declaredRegions = toInt(getField(metaNode, 'RegionCount'), -1);
  if (declaredVolume >= 0 && declaredVolume !== usedVolume) {
    warnings.push(`Metadata.TotalVolume=${declaredVolume} 与实际体积 ${usedVolume} 不一致`);
  }
  if (declaredRegions >= 0 && declaredRegions !== entries.length) {
    warnings.push(`Metadata.RegionCount=${declaredRegions} 与实际区域数 ${entries.length} 不一致`);
  }

  const name = stripFormatCodes(toText(getField(metaNode, 'Name'))).trim() || '未命名投影';
  const meta = {
    // 契约里只有数字位：Version 是投影文件格式版本，MinecraftDataVersion 才是 MC 数据版本
    mcVersion: toInt(getField(body, 'Version'), 0),
    dataVersion: toInt(getField(body, 'MinecraftDataVersion'), 0),
    author: stripFormatCodes(toText(getField(metaNode, 'Author'))),
    description: stripFormatCodes(toText(getField(metaNode, 'Description'))),
    created: toInt(getField(metaNode, 'TimeCreated'), 0),
    modified: toInt(getField(metaNode, 'TimeModified'), 0),
    regionCount: entries.length,
    declaredVolume,
    declaredBlocks,
    warnings,
  };

  const model = {
    name,
    size: { x: maxX - minX, y: maxY - minY, z: maxZ - minZ },
    origin: { x: minX, y: minY, z: minZ },
    palette,
    regions,
    meta,
    warnings,
  };

  plog.info(`解析完成：${name}，${regions.length} 个区域 / ${usedVolume} 个方块`, {
    dataVersion: meta.dataVersion,
    warnings: warnings.length,
  });

  return model;
}

export default { parseLitematic, LITEMATIC_EXT, LitematicError };
