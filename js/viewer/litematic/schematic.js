// @module viewer/litematic/schematic
// @depends core/config,viewer/nbt/tags
//
// 兼容层：旧版 .schematic（MCEdit / WorldEdit，方块 ID + Data）与 1.13+ 结构方块 .nbt
// → docs/STATUS-MODEL.md §4 的 VoxelModel。
//
// 三个出口：
//   detectFormat(nbtRoot)          → 'litematic' | 'schematic' | 'structure' | 'unknown'
//   parseSchematic(nbtRoot, opts)  → VoxelModel（.schematic，含 Sponge v2/v3 变体）
//   parseStructureNbt(nbtRoot, opts) → VoxelModel（结构方块 .nbt）
//
// 为什么这样组织：
// 1. NBT 访问全部走 viewer/nbt/tags.js：上游节点形状是 { type, name, value }，
//    但调用方也可能直接丢进来已经摊平的普通对象（tagToJs 的结果），tags.js 两种都吃，
//    所以本模块不重复实现解包逻辑。
// 2. 旧版 ID 表按 1.13 扁平化后的名字收录，并把 meta 变体（羊毛颜色、台阶材质……）
//    直接展开成独立方块名（minecraft:red_wool 而不是 minecraft:wool[color=red]），
//    渲染端只认名字、不必再理解 meta 语义。
// 3. 一次遍历同时产出游程编码、方块计数、分层统计：百万级投影多遍历一次就是几百毫秒。
// 4. 输出 region.min 用「绝对坐标」（与 viewer/litematic/parser.js 的 litematic 区域一致），
//    模型 origin 取全局最小角，这样多区域模型可以直接并进来。

import { config } from '../../core/config.js';
import { getChild, asInt, asString, asByteArray, tagToJs } from '../nbt/tags.js';

/* ==========================================================================
 * 常量
 * ========================================================================== */

/** 兜底上限，config.viewer.maxBlocks 缺失时使用（与 API.md §3.1 的 maxBlocks 对齐） */
const FALLBACK_MAX_BLOCKS = 2000000;

/** 警告条数上限：损坏文件可能产生上万条，全留会把内存和界面一起拖垮 */
const MAX_WARNINGS = 24;

/** stats.byBlock 的条数上限（契约规定最多 50） */
const MAX_BY_BLOCK = 50;

/** 视为“空”的方块名。结构文件会把空气也写进 blocks，统计时必须剔除 */
const AIR_NAMES = new Set(['minecraft:air', 'minecraft:cave_air', 'minecraft:void_air']);

/** 染料/羊毛色序，1.12 的 meta 0..15 就是这张表的顺序 */
const DYE_COLORS = [
  'white', 'orange', 'magenta', 'light_blue', 'yellow', 'lime', 'pink', 'gray',
  'light_gray', 'cyan', 'purple', 'blue', 'brown', 'green', 'red', 'black',
];

/** 木材种类顺序（1.12 的 planks / sapling / slab meta 0..5） */
const WOOD_SPECIES = ['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak'];

/* ==========================================================================
 * 错误类型
 * ========================================================================== */

export class SchematicParseError extends Error {
  /**
   * @param {string} message 面向用户的中文提示，可直接进 toast
   * @param {string} code 机器可读错误码
   */
  constructor(message, code = 'BAD_SCHEMATIC') {
    super(message);
    this.name = 'SchematicParseError';
    this.code = code;
  }
}

/* ==========================================================================
 * 旧版方块 ID 表（1.7 ~ 1.12，MCEdit / WorldEdit .schematic）
 * 值一律是不带命名空间的 1.13 扁平化名字，取用时再补 "minecraft:"。
 * ========================================================================== */

const LEGACY_NAMES = {
  0: 'air',
  1: 'stone',
  2: 'grass_block',
  3: 'dirt',
  4: 'cobblestone',
  5: 'oak_planks',
  6: 'oak_sapling',
  7: 'bedrock',
  8: 'water', // 流动水，渲染上与静止水无差别
  9: 'water',
  10: 'lava',
  11: 'lava',
  12: 'sand',
  13: 'gravel',
  14: 'gold_ore',
  15: 'iron_ore',
  16: 'coal_ore',
  17: 'oak_log',
  18: 'oak_leaves',
  19: 'sponge',
  20: 'glass',
  21: 'lapis_ore',
  22: 'lapis_block',
  23: 'dispenser',
  24: 'sandstone',
  25: 'note_block',
  26: 'red_bed',
  27: 'powered_rail',
  28: 'detector_rail',
  29: 'sticky_piston',
  30: 'cobweb',
  31: 'dead_bush',
  32: 'dead_bush',
  33: 'piston',
  34: 'piston_head',
  35: 'white_wool',
  36: 'moving_piston',
  37: 'dandelion',
  38: 'poppy',
  39: 'brown_mushroom',
  40: 'red_mushroom',
  41: 'gold_block',
  42: 'iron_block',
  43: 'smooth_stone_slab', // 双台阶，视觉上是整块石头
  44: 'smooth_stone_slab',
  45: 'bricks',
  46: 'tnt',
  47: 'bookshelf',
  48: 'mossy_cobblestone',
  49: 'obsidian',
  50: 'torch',
  51: 'fire',
  52: 'spawner',
  53: 'oak_stairs',
  54: 'chest',
  55: 'redstone_wire',
  56: 'diamond_ore',
  57: 'diamond_block',
  58: 'crafting_table',
  59: 'wheat',
  60: 'farmland',
  61: 'furnace',
  62: 'furnace', // 燃烧中的熔炉在 1.13 是 blockstate，不再单独占 ID
  63: 'oak_sign',
  64: 'oak_door',
  65: 'ladder',
  66: 'rail',
  67: 'cobblestone_stairs',
  68: 'oak_wall_sign',
  69: 'lever',
  70: 'stone_pressure_plate',
  71: 'iron_door',
  72: 'oak_pressure_plate',
  73: 'redstone_ore',
  74: 'redstone_ore',
  75: 'redstone_torch',
  76: 'redstone_torch',
  77: 'stone_button',
  78: 'snow',
  79: 'ice',
  80: 'snow_block',
  81: 'cactus',
  82: 'clay',
  83: 'sugar_cane',
  84: 'jukebox',
  85: 'oak_fence',
  86: 'pumpkin',
  87: 'netherrack',
  88: 'soul_sand',
  89: 'glowstone',
  90: 'nether_portal',
  91: 'jack_o_lantern',
  92: 'cake',
  93: 'repeater',
  94: 'repeater',
  95: 'white_stained_glass',
  96: 'oak_trapdoor',
  97: 'infested_stone',
  98: 'stone_bricks',
  99: 'brown_mushroom_block',
  100: 'red_mushroom_block',
  101: 'iron_bars',
  102: 'glass_pane',
  103: 'melon',
  104: 'pumpkin_stem',
  105: 'melon_stem',
  106: 'vine',
  107: 'oak_fence_gate',
  108: 'brick_stairs',
  109: 'stone_brick_stairs',
  110: 'mycelium',
  111: 'lily_pad',
  112: 'nether_bricks',
  113: 'nether_brick_fence',
  114: 'nether_brick_stairs',
  115: 'nether_wart',
  116: 'enchanting_table',
  117: 'brewing_stand',
  118: 'cauldron',
  119: 'end_portal',
  120: 'end_portal_frame',
  121: 'end_stone',
  122: 'dragon_egg',
  123: 'redstone_lamp',
  124: 'redstone_lamp',
  125: 'oak_slab', // 双木台阶
  126: 'oak_slab',
  127: 'cocoa',
  128: 'sandstone_stairs',
  129: 'emerald_ore',
  130: 'ender_chest',
  131: 'tripwire_hook',
  132: 'tripwire',
  133: 'emerald_block',
  134: 'spruce_stairs',
  135: 'birch_stairs',
  136: 'jungle_stairs',
  137: 'command_block',
  138: 'beacon',
  139: 'cobblestone_wall',
  140: 'flower_pot',
  141: 'carrots',
  142: 'potatoes',
  143: 'oak_button',
  144: 'skeleton_skull',
  145: 'anvil',
  146: 'trapped_chest',
  147: 'light_weighted_pressure_plate',
  148: 'heavy_weighted_pressure_plate',
  149: 'comparator',
  150: 'comparator',
  151: 'daylight_detector',
  152: 'redstone_block',
  153: 'nether_quartz_ore',
  154: 'hopper',
  155: 'quartz_block',
  156: 'quartz_stairs',
  157: 'activator_rail',
  158: 'dropper',
  159: 'white_terracotta',
  160: 'white_stained_glass_pane',
  161: 'acacia_leaves',
  162: 'acacia_log',
  163: 'acacia_stairs',
  164: 'dark_oak_stairs',
  165: 'slime_block',
  166: 'barrier',
  167: 'iron_trapdoor',
  168: 'prismarine',
  169: 'sea_lantern',
  170: 'hay_block',
  171: 'white_carpet',
  172: 'terracotta',
  173: 'coal_block',
  174: 'packed_ice',
  175: 'sunflower',
  176: 'white_banner',
  177: 'white_wall_banner',
  178: 'daylight_detector',
  179: 'red_sandstone',
  180: 'red_sandstone_stairs',
  181: 'red_sandstone_slab',
  182: 'red_sandstone_slab',
  183: 'spruce_fence_gate',
  184: 'birch_fence_gate',
  185: 'jungle_fence_gate',
  186: 'dark_oak_fence_gate',
  187: 'acacia_fence_gate',
  188: 'spruce_fence',
  189: 'birch_fence',
  190: 'jungle_fence',
  191: 'dark_oak_fence',
  192: 'acacia_fence',
  193: 'spruce_door',
  194: 'birch_door',
  195: 'jungle_door',
  196: 'acacia_door',
  197: 'dark_oak_door',
  198: 'end_rod',
  199: 'chorus_plant',
  200: 'chorus_flower',
  201: 'purpur_block',
  202: 'purpur_pillar',
  203: 'purpur_stairs',
  204: 'purpur_slab',
  205: 'purpur_slab',
  206: 'end_stone_bricks',
  207: 'beetroots',
  208: 'dirt_path',
  209: 'end_gateway',
  210: 'repeating_command_block',
  211: 'chain_command_block',
  212: 'frosted_ice',
  213: 'magma_block',
  214: 'nether_wart_block',
  215: 'red_nether_bricks',
  216: 'bone_block',
  217: 'structure_void',
  218: 'observer',
  251: 'white_concrete',
  252: 'white_concrete_powder',
  255: 'structure_block',
};

// 潜影盒 219..234 与带釉陶瓦 235..250 都是 16 色连号，按色序生成，省 32 行重复字面量。
DYE_COLORS.forEach((color, i) => {
  LEGACY_NAMES[219 + i] = `${color}_shulker_box`;
  LEGACY_NAMES[235 + i] = `${color}_glazed_terracotta`;
});

/**
 * meta → 方块名的展开表。只收录 meta 真正有语义的方块；
 * 表里没有的 ID 直接走 LEGACY_NAMES，meta 仅作为装饰信息丢弃。
 */
const LEGACY_VARIANTS = {
  1: ['stone', 'granite', 'polished_granite', 'diorite', 'polished_diorite', 'andesite', 'polished_andesite'],
  3: ['dirt', 'coarse_dirt', 'podzol'],
  5: WOOD_SPECIES.map((s) => `${s}_planks`),
  6: WOOD_SPECIES.map((s) => `${s}_sapling`),
  12: ['sand', 'red_sand'],
  17: ['oak_log', 'spruce_log', 'birch_log', 'jungle_log'],
  18: ['oak_leaves', 'spruce_leaves', 'birch_leaves', 'jungle_leaves'],
  19: ['sponge', 'wet_sponge'],
  24: ['sandstone', 'chiseled_sandstone', 'cut_sandstone'],
  31: ['dead_bush', 'grass', 'fern'],
  35: DYE_COLORS.map((c) => `${c}_wool`),
  38: ['poppy', 'blue_orchid', 'allium', 'azure_bluet', 'red_tulip', 'orange_tulip', 'white_tulip', 'pink_tulip', 'oxeye_daisy'],
  43: ['smooth_stone_slab', 'sandstone_slab', 'petrified_oak_slab', 'cobblestone_slab', 'brick_slab', 'stone_brick_slab', 'nether_brick_slab', 'quartz_slab'],
  44: ['smooth_stone_slab', 'sandstone_slab', 'petrified_oak_slab', 'cobblestone_slab', 'brick_slab', 'stone_brick_slab', 'nether_brick_slab', 'quartz_slab'],
  95: DYE_COLORS.map((c) => `${c}_stained_glass`),
  97: ['infested_stone', 'infested_cobblestone', 'infested_stone_bricks', 'infested_mossy_stone_bricks', 'infested_cracked_stone_bricks', 'infested_chiseled_stone_bricks'],
  98: ['stone_bricks', 'mossy_stone_bricks', 'cracked_stone_bricks', 'chiseled_stone_bricks'],
  125: WOOD_SPECIES.map((s) => `${s}_slab`),
  126: WOOD_SPECIES.map((s) => `${s}_slab`),
  155: ['quartz_block', 'chiseled_quartz_block', 'quartz_pillar', 'quartz_pillar', 'quartz_pillar'],
  159: DYE_COLORS.map((c) => `${c}_terracotta`),
  160: DYE_COLORS.map((c) => `${c}_stained_glass_pane`),
  161: ['acacia_leaves', 'dark_oak_leaves'],
  162: ['acacia_log', 'dark_oak_log'],
  168: ['prismarine', 'prismarine_bricks', 'dark_prismarine'],
  171: DYE_COLORS.map((c) => `${c}_carpet`),
  175: ['sunflower', 'lilac', 'tall_grass', 'large_fern', 'rose_bush', 'peony'],
  176: DYE_COLORS.map((c) => `${c}_banner`),
  177: DYE_COLORS.map((c) => `${c}_wall_banner`),
  179: ['red_sandstone', 'chiseled_red_sandstone', 'cut_red_sandstone'],
  182: ['red_sandstone_slab'],
  251: DYE_COLORS.map((c) => `${c}_concrete`),
  252: DYE_COLORS.map((c) => `${c}_concrete_powder`),
};

/**
 * meta 的掩码。台阶/树叶/原木的高位是“上半砖”“是否枯萎”“朝向”等状态位，
 * 不掩掉会把 12 号木头读成 4 号木头。
 */
const LEGACY_META_MASK = {
  1: 0x07, 3: 0x03, 5: 0x07, 6: 0x07, 12: 0x01, 17: 0x03, 18: 0x03, 19: 0x01,
  24: 0x03, 31: 0x03, 38: 0x0f, 43: 0x07, 44: 0x07, 97: 0x07, 98: 0x03,
  125: 0x07, 126: 0x07, 155: 0x07, 161: 0x01, 162: 0x01, 168: 0x03,
  175: 0x07, 179: 0x03, 182: 0x07,
};

/* ==========================================================================
 * 通用小工具
 * ========================================================================== */

/** 去掉 Minecraft 文本里的 § 格式符：名字会直接进 UI，留着会显示成乱码方块 */
function stripFormatCodes(text) {
  return String(text ?? '').replace(/\u00a7[0-9a-fk-orA-FK-OR]/g, '').trim();
}

/**
 * 标签节点 → 普通 JS 值（对象/数组/字符串/数字）。
 * 裸数组必须先挡掉：nbt 解码器产出的 LIST 节点，其 value 就是元素数组本身，
 * 而 tags.js 的 isTag 只检查 type 字段，数组会被当成“不认识的节点”原样返回，
 * 于是调色板这类 LIST 就永远解析不出来。
 */
function toPlain(node) {
  if (node == null) return null;
  if (Array.isArray(node) || ArrayBuffer.isView(node)) return node;
  const value = tagToJs(node, { longAs: 'number', arrays: 'typed' });
  return value == null ? null : value;
}

/** 取无符号字节视图：NBT 的 TAG_Byte_Array 是有符号的，方块 ID 必须按 0..255 读 */
function toUnsignedBytes(node) {
  const view = asByteArray(node);
  if (!view || view.length === 0) return null;
  return new Uint8Array(view.buffer, view.byteOffset, view.byteLength);
}

/** "stone" / "minecraft:stone" / "STONE" → "minecraft:stone" */
function normalizeBlockName(raw) {
  const name = asString(raw, '').trim().toLowerCase();
  if (!name) return 'minecraft:air';
  return name.includes(':') ? name : `minecraft:${name}`;
}

/** [x,y,z] 列表或 {x,y,z} 复合标签 → 整数三元组 */
function toVec3(node) {
  if (node == null) return null;
  const value = toPlain(node);
  if (Array.isArray(value) || ArrayBuffer.isView(value)) {
    if (value.length < 3) return null;
    return [asInt(value[0], 0), asInt(value[1], 0), asInt(value[2], 0)];
  }
  const x = asInt(getChild(node, 'x'), NaN);
  const y = asInt(getChild(node, 'y'), NaN);
  const z = asInt(getChild(node, 'z'), NaN);
  return Number.isFinite(x) && Number.isFinite(y) && Number.isFinite(z) ? [x, y, z] : null;
}

/**
 * 根标签可能被包一层（{"": {...}} / {"Schematic": {...}}）。
 * 只有当探测键在外层找不到、而唯一的内层子节点能找到时才下钻，避免误入数据节点。
 */
function resolveRoot(root, probeKeys) {
  if (root == null) return null;
  if (probeKeys.some((key) => getChild(root, key) != null)) return root;
  const map = toPlain(root);
  if (!map || typeof map !== 'object' || Array.isArray(map) || ArrayBuffer.isView(map)) return root;
  const keys = Object.keys(map);
  if (keys.length !== 1) return root;
  const inner = map[keys[0]];
  if (!inner || typeof inner !== 'object') return root;
  return probeKeys.some((key) => getChild(inner, key) != null) ? inner : root;
}

function resolveOptions(options) {
  const raw = options && typeof options === 'object' ? options : {};
  const custom = Number(raw.maxBlocks);
  const fromConfig = Number(config && config.viewer && config.viewer.maxBlocks);
  const maxBlocks = Number.isFinite(custom) && custom > 0
    ? Math.floor(custom)
    : Number.isFinite(fromConfig) && fromConfig > 0
      ? Math.floor(fromConfig)
      : FALLBACK_MAX_BLOCKS;
  return {
    name: typeof raw.name === 'string' ? raw.name.trim() : '',
    maxBlocks,
    onWarning: typeof raw.onWarning === 'function' ? raw.onWarning : null,
  };
}

/** 统一的告警收集器：写进 model.warnings，同时按需回调给 UI */
function createWarnSink(opts, warnings) {
  return (message) => {
    if (warnings.length < MAX_WARNINGS) warnings.push(message);
    if (opts.onWarning) {
      try {
        opts.onWarning(message);
      } catch {
        // 监听者自己的异常不能打断解析，否则一个坏的回调会让整个文件打不开
      }
    }
  };
}

function assertVolume(width, height, length, maxBlocks, label) {
  if (!Number.isFinite(width) || !Number.isFinite(height) || !Number.isFinite(length)
    || width <= 0 || height <= 0 || length <= 0) {
    throw new SchematicParseError(`${label}尺寸无效（${width}×${height}×${length}），文件可能已损坏`, 'EMPTY');
  }
  const total = width * height * length;
  if (!Number.isSafeInteger(total)) {
    throw new SchematicParseError(`${label}尺寸超出可计算范围（${width}×${height}×${length}）`, 'TOO_LARGE');
  }
  if (total > maxBlocks) {
    throw new SchematicParseError(
      `${label}体积 ${total.toLocaleString('zh-CN')} 个方块，超过上限 ${maxBlocks.toLocaleString('zh-CN')}，请先裁剪投影`,
      'TOO_LARGE',
    );
  }
  return total;
}

function dimensionMismatch(expected, actual) {
  return new SchematicParseError(
    `方块数据长度与尺寸不符：需要 ${expected} 个，实际 ${actual} 个，文件可能已损坏`,
    'DIMENSION_MISMATCH',
  );
}

/* ==========================================================================
 * 旧版方块名解析
 * ========================================================================== */

function legacyBlockName(id, meta, warn) {
  const variants = LEGACY_VARIANTS[id];
  let base = '';
  if (variants) {
    const mask = LEGACY_META_MASK[id] ?? 0x0f;
    base = variants[meta & mask] || variants[0] || '';
  }
  if (!base) base = LEGACY_NAMES[id] || '';
  if (!base) {
    warn(`未知方块 ID ${id}（meta ${meta}），已标记为 unknown_${id}`);
    return `minecraft:unknown_${id}`;
  }
  return base.includes(':') ? base : `minecraft:${base}`;
}

/**
 * 旧版调色板构建器。
 * 方块 ID 只有 12 位（AddBlocks 补高 4 位）、meta 4 位，合计 65536 种组合，
 * 用定长表做 (id,meta) → 调色板索引 的缓存，热循环里就不用反复建字符串。
 */
function createLegacyPalette(warn) {
  const names = ['minecraft:air'];
  const byName = new Map([['minecraft:air', 0]]);
  const cache = new Int32Array(65536).fill(-1);
  cache[0] = 0;
  return {
    names,
    indexFor(id, meta) {
      const key = ((id & 0x0fff) << 4) | (meta & 0x0f);
      const hit = cache[key];
      if (hit >= 0) return hit;
      const name = legacyBlockName(id, meta, warn);
      let index = byName.get(name);
      if (index === undefined) {
        index = names.length;
        names.push(name);
        byName.set(name, index);
      }
      cache[key] = index;
      return index;
    },
  };
}

/* ==========================================================================
 * 游程编码 + 统计
 * ========================================================================== */

/** 可增长的 Int32 缓冲：游程数量事先不可知，用倍增代替数组 push 省内存 */
function createRunWriter(initialCapacity) {
  let buffer = new Int32Array(Math.max(8, initialCapacity));
  let length = 0;
  return {
    push(value) {
      if (length === buffer.length) {
        const next = new Int32Array(buffer.length * 2);
        next.set(buffer);
        buffer = next;
      }
      buffer[length++] = value;
    },
    toArray() {
      return Array.from(buffer.subarray(0, length));
    },
  };
}

/**
 * 单次遍历：读第 i 个方块索引 → 游程编码 + 方块计数 + 每层计数。
 * 遍历顺序必须是 x 最快、其次 z、最后 y（i = (y*size.z + z)*size.x + x），
 * 与契约 §4 和原版 litematic 一致。
 */
function encodeBlocks(size, readIndex, isAir) {
  const sx = size.x;
  const sy = size.y;
  const sz = size.z;
  const total = sx * sy * sz;
  const writer = createRunWriter(Math.min(total, 8192));
  const counts = new Map();
  const byLayer = new Int32Array(sy);
  let previous = -1;
  let run = 0;
  let cursor = 0;
  let filled = 0;

  for (let y = 0; y < sy; y++) {
    for (let z = 0; z < sz; z++) {
      for (let x = 0; x < sx; x++, cursor++) {
        const index = readIndex(cursor);
        if (index === previous) {
          run++;
        } else {
          if (run > 0) {
            writer.push(previous);
            writer.push(run);
          }
          previous = index;
          run = 1;
        }
        if (!isAir(index)) {
          counts.set(index, (counts.get(index) || 0) + 1);
          byLayer[y]++;
          filled++;
        }
      }
    }
  }
  if (run > 0) {
    writer.push(previous);
    writer.push(run);
  }

  return { blocks: writer.toArray(), counts, byLayer, filled };
}

/** 保证调色板里有空气槽位，返回它的下标；结构文件允许不写空气，缺了就补一条 */
function ensureAirSlot(palette) {
  const found = palette.findIndex((name) => AIR_NAMES.has(name));
  if (found >= 0) return found;
  palette.push('minecraft:air');
  return palette.length - 1;
}

/**
 * 组装最终 VoxelModel。
 * 合并各区域统计时按方块名而不是调色板下标聚合：结构文件的调色板允许出现重名条目。
 */
function finalizeModel({ name, size, origin, palette, regions, meta, warnings }) {
  const countByName = new Map();
  const byLayer = new Array(Math.max(0, size.y)).fill(0);
  let totalBlocks = 0;

  for (const region of regions) {
    totalBlocks += region.filled;
    for (const [index, count] of region.counts) {
      const blockName = palette[index] || 'minecraft:air';
      countByName.set(blockName, (countByName.get(blockName) || 0) + count);
    }
    const offsetY = region.min.y - origin.y;
    for (let y = 0; y < region.byLayer.length; y++) {
      const target = y + offsetY;
      if (target >= 0 && target < byLayer.length) byLayer[target] += region.byLayer[y];
    }
  }

  const byBlock = Array.from(countByName, ([blockName, count]) => ({ name: blockName, count }))
    .sort((a, b) => (b.count - a.count) || (a.name < b.name ? -1 : a.name > b.name ? 1 : 0))
    .slice(0, MAX_BY_BLOCK);

  return {
    name,
    size: { x: size.x, y: size.y, z: size.z },
    origin: { x: origin.x, y: origin.y, z: origin.z },
    palette: palette.slice(),
    regions: regions.map((region) => {
      const out = {
        name: region.name,
        min: { x: region.min.x, y: region.min.y, z: region.min.z },
        size: { x: region.size.x, y: region.size.y, z: region.size.z },
        blocks: region.blocks,
      };
      // 只有结构文件带 blockStates；空对象不进模型，免得下游误判为“有状态”
      if (region.blockStates) out.blockStates = region.blockStates;
      return out;
    }),
    stats: { totalBlocks, byBlock, byLayer },
    meta,
    warnings,
  };
}

/* ==========================================================================
 * 调色板读取
 * ========================================================================== */

/**
 * 调色板节点 → { names, props }。
 * 三种真实存在的写法都要吃：
 *   复合标签 { "minecraft:stone": 0, ... }        （Sponge v1/v2）
 *   字符串列表 [ "minecraft:stone", ... ]          （部分第三方工具）
 *   复合标签列表 [ {Name, Properties}, ... ]       （结构方块、litematic 风格）
 */
function readPaletteList(node) {
  const names = [];
  const props = [];
  const value = toPlain(node);
  if (value == null) return { names, props };

  if (!Array.isArray(value) && !ArrayBuffer.isView(value) && typeof value === 'object') {
    let max = -1;
    const pairs = [];
    for (const [key, raw] of Object.entries(value)) {
      const index = asInt(raw, -1);
      if (index < 0) continue;
      pairs.push([normalizeBlockName(key), index]);
      if (index > max) max = index;
    }
    if (max < 0) return { names, props };
    for (let i = 0; i <= max; i++) {
      names.push('minecraft:air');
      props.push(null);
    }
    for (const [blockName, index] of pairs) names[index] = blockName;
    return { names, props };
  }

  // nbt 解码器的 LIST 节点 value 是元素数组；某些第三方解码器会多包一层 { type, value }
  const raw = value && !Array.isArray(value) && typeof value === 'object' && 'type' in value && 'value' in value
    ? toPlain(value)
    : value;
  if (!Array.isArray(raw) && !ArrayBuffer.isView(raw)) return { names, props };

  for (const item of Array.from(raw)) {
    if (typeof item === 'string') {
      names.push(normalizeBlockName(item));
      props.push(null);
      continue;
    }
    if (!item || typeof item !== 'object') {
      names.push('minecraft:air');
      props.push(null);
      continue;
    }
    names.push(normalizeBlockName(getChild(item, 'Name')));
    const rawProps = toPlain(getChild(item, 'Properties'));
    if (rawProps && typeof rawProps === 'object' && !Array.isArray(rawProps) && !ArrayBuffer.isView(rawProps)) {
      const out = {};
      for (const [key, raw] of Object.entries(rawProps)) out[key] = asString(raw, '');
      props.push(Object.keys(out).length > 0 ? out : null);
    } else {
      props.push(null);
    }
  }
  return { names, props };
}

/* ==========================================================================
 * 数据流解码
 * ========================================================================== */

/**
 * varint 流 → 索引数组（Sponge v2 的 BlockData、v3 的 Blocks.Data）。
 * 位运算只有 32 位，调色板下标远小于 2^31，超出 5 字节即可判定损坏。
 */
function decodeVarints(view) {
  const out = [];
  let value = 0;
  let shift = 0;
  for (let i = 0; i < view.length; i++) {
    const byte = view[i];
    value |= (byte & 0x7f) << shift;
    if (byte & 0x80) {
      shift += 7;
      if (shift > 35) throw new SchematicParseError('方块数据的 varint 编码异常，文件可能已损坏', 'BAD_BLOCK_DATA');
    } else {
      out.push(value >>> 0);
      value = 0;
      shift = 0;
    }
  }
  return out;
}

/**
 * 索引流解码：先按 varint 解，长度对不上再退回裸字节。
 * 少数导出器把 Data 写成“每方块一字节”，用长度做判别比猜格式版本可靠。
 */
function decodeIndexStream(view, total) {
  const varints = decodeVarints(view);
  if (varints.length === total) return varints;
  if (view.length >= total) return view;
  return varints;
}

/** 半字节或整字节数组 → 逐方块取值的读取器（AddBlocks 与 Pocket 版 Data 共用） */
function makeNibbleOrByteReader(node, total, label, warn) {
  const view = toUnsignedBytes(node);
  if (!view) return null;
  if (view.length >= total) return (i) => view[i];
  if (view.length * 2 >= total) {
    // 半字节打包：偶数下标在低 4 位，奇数下标在高 4 位
    return (i) => (i & 1 ? (view[i >> 1] >> 4) & 0x0f : view[i >> 1] & 0x0f);
  }
  warn(`${label} 长度 ${view.length} 与方块数 ${total} 不匹配，已忽略`);
  return null;
}

/** Data → meta 读取器；长度决定是 Alpha（整字节）还是 Pocket（半字节）打包 */
function makeMetaReader(node, total, materials, warn) {
  const view = toUnsignedBytes(node);
  if (!view) return () => 0;
  if (view.length >= total) {
    if (materials === 'pocket') warn('Materials 标注为 Pocket，但 Data 长度像 Alpha 打包，已按整字节读取');
    return (i) => view[i] & 0x0f;
  }
  if (view.length * 2 >= total) return (i) => (i & 1 ? (view[i >> 1] >> 4) & 0x0f : view[i >> 1] & 0x0f);
  warn(`Data 长度 ${view.length} 与方块数 ${total} 不匹配，已忽略方块状态`);
  return () => 0;
}

/* ==========================================================================
 * 元信息
 * ========================================================================== */

function readTimestamp(node) {
  const value = asInt(node, 0);
  if (value <= 0) return 0;
  // Sponge 的 CreationTime 是毫秒；个别工具写的是秒，小于 1e11 一律按秒补
  return value < 1e11 ? value * 1000 : value;
}

function readSchematicMeta(root) {
  const metadata = toPlain(getChild(root, 'Metadata')) || {};
  return {
    // 契约里只有数字位：Version 是“文件格式版本”，不是 MC 版本，所以只认显式的 MCVersion
    mcVersion: asInt(getChild(root, 'MCVersion'), 0),
    dataVersion: asInt(getChild(root, 'DataVersion'), 0) || asInt(getChild(root, 'MinecraftDataVersion'), 0),
    author: stripFormatCodes(asString(getChild(metadata, 'Author'), '') || asString(getChild(root, 'Author'), '')),
    description: stripFormatCodes(asString(getChild(metadata, 'Description'), '') || asString(getChild(root, 'Description'), '')),
    created: readTimestamp(getChild(metadata, 'CreationTime') ?? getChild(metadata, 'Created')),
  };
}

function readStructureMeta(root) {
  return {
    mcVersion: asInt(getChild(root, 'MCVersion'), 0),
    dataVersion: asInt(getChild(root, 'DataVersion'), 0) || asInt(getChild(root, 'MinecraftDataVersion'), 0),
    author: stripFormatCodes(asString(getChild(root, 'author'), '')),
    description: stripFormatCodes(asString(getChild(root, 'description'), '')),
    created: 0,
  };
}

/** 原点的三种来源：Sponge 的 Offset、MCEdit 的 WEOrigin，缺省 0 */
function readOrigin(root) {
  const offset = toVec3(getChild(root, 'Offset'));
  if (offset) return { x: offset[0], y: offset[1], z: offset[2] };
  return {
    x: asInt(getChild(root, 'WEOriginX'), 0),
    y: asInt(getChild(root, 'WEOriginY'), 0),
    z: asInt(getChild(root, 'WEOriginZ'), 0),
  };
}

/* ==========================================================================
 * 格式探测
 * ========================================================================== */

/**
 * 判断 NBT 根标签属于哪种投影格式。
 * 只按内容判断，不看扩展名：不少用户会把 .schematic 改名成 .nbt。
 * @param {object} nbtRoot nbt 解码器输出的根标签（或已摊平的普通对象）
 * @returns {'litematic'|'schematic'|'structure'|'unknown'}
 */
export function detectFormat(nbtRoot) {
  if (nbtRoot == null) return 'unknown';
  const root = resolveRoot(nbtRoot, ['Regions', 'Width', 'Height', 'Length', 'size', 'palette', 'palettes', 'Blocks']);
  if (getChild(root, 'Regions') != null) return 'litematic';

  const hasSchematicData = getChild(root, 'Blocks') != null || getChild(root, 'BlockData') != null;
  if (getChild(root, 'Width') != null && getChild(root, 'Height') != null && getChild(root, 'Length') != null && hasSchematicData) {
    return 'schematic';
  }

  const hasStructurePalette = getChild(root, 'palette') != null || getChild(root, 'palettes') != null;
  if (getChild(root, 'size') != null && hasStructurePalette && getChild(root, 'blocks') != null) {
    return 'structure';
  }
  return 'unknown';
}

/* ==========================================================================
 * .schematic（MCEdit / WorldEdit）
 * ========================================================================== */

/**
 * 解析旧版 .schematic。
 * 支持三条数据路径：
 *   1. Palette + Blocks（Sponge v1、WorldEdit 1.13+ 的 .schem）—— Blocks 存调色板下标
 *   2. Palette + BlockData（Sponge v2）—— varint 编码的调色板下标
 *   3. Blocks + Data (+ AddBlocks)（1.7~1.12）—— 方块 ID + meta，走内置 ID 表
 * 第 4 条：Sponge v3 把 Palette/Data 塞进 Blocks 复合标签，这里一并摊平。
 *
 * @param {object} nbtRoot nbt 解码器输出的根标签
 * @param {{name?: string, maxBlocks?: number, onWarning?: (message: string) => void}} [options]
 * @returns {object} docs/STATUS-MODEL.md §4 的 VoxelModel
 */
export function parseSchematic(nbtRoot, options = {}) {
  const opts = resolveOptions(options);
  const warnings = [];
  const warn = createWarnSink(opts, warnings);

  const root = resolveRoot(nbtRoot, ['Width', 'Height', 'Length', 'Blocks', 'BlockData']);
  if (root == null) throw new SchematicParseError('没有可解析的 NBT 数据', 'BAD_ROOT');

  const width = asInt(getChild(root, 'Width'), 0);
  const height = asInt(getChild(root, 'Height'), 0);
  const length = asInt(getChild(root, 'Length'), 0);
  const total = assertVolume(width, height, length, opts.maxBlocks, '示意图');

  // Sponge v3：Blocks 是复合标签，Palette/Data 在里面
  const blocksNode = getChild(root, 'Blocks');
  const blocksBody = toPlain(blocksNode);
  const nested = !!blocksBody && typeof blocksBody === 'object'
    && !Array.isArray(blocksBody) && !ArrayBuffer.isView(blocksBody);

  const paletteNode = getChild(root, 'Palette') ?? (nested ? getChild(blocksNode, 'Palette') : null);
  const blocksView = nested ? null : toUnsignedBytes(blocksNode);
  const blockDataView = toUnsignedBytes(nested ? getChild(blocksNode, 'Data') : getChild(root, 'BlockData'));

  let palette;
  let readIndex;
  let readMeta = () => 0;
  let blockStates = null;
  let pendingIndexCheck = null;

  if (paletteNode != null) {
    const parsed = readPaletteList(paletteNode);
    palette = parsed.names;
    if (palette.length === 0) throw new SchematicParseError('调色板为空，无法还原方块', 'EMPTY_PALETTE');
    const airIndex = ensureAirSlot(palette);
    const indices = blocksView || (blockDataView ? decodeIndexStream(blockDataView, total) : null);
    if (!indices) throw new SchematicParseError('缺少方块数据（Blocks / BlockData），无法还原方块', 'NO_BLOCK_DATA');
    if (indices.length < total) throw dimensionMismatch(total, indices.length);
    if (indices.length > total) warn(`方块数据有 ${indices.length} 个，多于 ${total}，多余部分已忽略`);
    if (parsed.props.some(Boolean)) {
      blockStates = {};
      parsed.props.forEach((entry, index) => { if (entry) blockStates[index] = entry; });
    }
    let clamped = 0;
    readIndex = (i) => {
      const index = indices[i];
      if (index < palette.length) return index;
      clamped++;
      return airIndex;
    };
    // clamped 只在 readIndex 真正被调用之后才有意义，而调用发生在下面的 encodeBlocks 里，
    // 所以这里只能登记回调，等编码结束后再补报
    pendingIndexCheck = () => { if (clamped > 0) warn(`${clamped} 个方块索引超出调色板范围，已按空气处理`); };
  } else {
    if (!blocksView) throw new SchematicParseError('缺少 Blocks 数据，无法还原方块', 'NO_BLOCK_DATA');
    if (blocksView.length < total) throw dimensionMismatch(total, blocksView.length);
    if (blocksView.length > total) warn(`Blocks 有 ${blocksView.length} 个字节，多于 ${total}，多余部分已忽略`);

    const addBlocks = makeNibbleOrByteReader(
      getChild(root, 'AddBlocks') ?? getChild(root, 'Add'),
      total,
      'AddBlocks',
      warn,
    );
    const materials = asString(getChild(root, 'Materials'), 'Alpha').trim().toLowerCase();
    readMeta = makeMetaReader(getChild(root, 'Data'), total, materials, warn);

    const builder = createLegacyPalette(warn);
    palette = builder.names;
    readIndex = (i) => {
      const id = blocksView[i] | (addBlocks ? addBlocks(i) << 8 : 0);
      return builder.indexFor(id, readMeta(i));
    };
  }

  const isAir = (index) => AIR_NAMES.has(palette[index]);
  const encoded = encodeBlocks({ x: width, y: height, z: length }, readIndex, isAir);
  if (pendingIndexCheck) pendingIndexCheck();

  const origin = readOrigin(root);
  const metadata = toPlain(getChild(root, 'Metadata')) || {};
  const name = opts.name || stripFormatCodes(asString(getChild(metadata, 'Name'), '')) || '未命名投影';

  return finalizeModel({
    name,
    size: { x: width, y: height, z: length },
    origin,
    palette,
    regions: [{
      name: '主体',
      min: { x: origin.x, y: origin.y, z: origin.z },
      size: { x: width, y: height, z: length },
      blocks: encoded.blocks,
      counts: encoded.counts,
      byLayer: encoded.byLayer,
      filled: encoded.filled,
      blockStates,
    }],
    meta: readSchematicMeta(root),
    warnings,
  });
}

/* ==========================================================================
 * 结构方块 .nbt（1.13+）
 * ========================================================================== */

/**
 * 解析 1.13+ 结构方块导出的 .nbt。
 * 结构：{ size:[x,y,z], palette:[{Name,Properties}], blocks:[{pos:[x,y,z], state:n}] }
 * 变体：palettes（多套调色板，只取第一套）、blocks 省略 state（等价于 0）。
 *
 * @param {object} nbtRoot nbt 解码器输出的根标签
 * @param {{name?: string, maxBlocks?: number, onWarning?: (message: string) => void}} [options]
 * @returns {object} docs/STATUS-MODEL.md §4 的 VoxelModel
 */
export function parseStructureNbt(nbtRoot, options = {}) {
  const opts = resolveOptions(options);
  const warnings = [];
  const warn = createWarnSink(opts, warnings);

  const root = resolveRoot(nbtRoot, ['size', 'palette', 'palettes', 'blocks']);
  if (root == null) throw new SchematicParseError('没有可解析的 NBT 数据', 'BAD_ROOT');

  // ---- 调色板 ----
  let paletteNode = getChild(root, 'palette');
  if (paletteNode == null) {
    const palettesNode = getChild(root, 'palettes');
    const palettes = palettesNode == null ? null : toPlain(palettesNode);
    if (!Array.isArray(palettes) || palettes.length === 0) {
      throw new SchematicParseError('缺少调色板（palette / palettes），无法还原方块', 'EMPTY_PALETTE');
    }
    if (palettes.length > 1) warn(`结构含 ${palettes.length} 套调色板，仅使用第 1 套`);
    paletteNode = palettes[0];
  }

  const parsed = readPaletteList(paletteNode);
  const palette = parsed.names;
  if (palette.length === 0) throw new SchematicParseError('调色板为空，无法还原方块', 'EMPTY_PALETTE');
  const airIndex = ensureAirSlot(palette);

  const blockStates = {};
  parsed.props.forEach((entry, index) => { if (entry) blockStates[index] = entry; });

  // ---- 方块列表 ----
  const blocksBody = toPlain(getChild(root, 'blocks'));
  const blockList = Array.isArray(blocksBody) ? blocksBody : [];

  // ---- 尺寸：优先用 size，缺失或非法时按方块坐标推 ----
  const declared = toVec3(getChild(root, 'size'));
  let sx = declared ? declared[0] : 0;
  let sy = declared ? declared[1] : 0;
  let sz = declared ? declared[2] : 0;
  if (sx <= 0 || sy <= 0 || sz <= 0) {
    let maxX = 0;
    let maxY = 0;
    let maxZ = 0;
    for (const entry of blockList) {
      if (!entry || typeof entry !== 'object') continue;
      const pos = toVec3(getChild(entry, 'pos'));
      if (!pos) continue;
      if (pos[0] + 1 > maxX) maxX = pos[0] + 1;
      if (pos[1] + 1 > maxY) maxY = pos[1] + 1;
      if (pos[2] + 1 > maxZ) maxZ = pos[2] + 1;
    }
    sx = maxX;
    sy = maxY;
    sz = maxZ;
    if (maxX > 0 && maxY > 0 && maxZ > 0) warn('缺少 size 字段，已按方块坐标推算边界');
  }
  const total = assertVolume(sx, sy, sz, opts.maxBlocks, '结构');

  // 结构文件的 blocks 只列出实际存在的方块，空格用空气填平
  const flat = new Int32Array(total).fill(airIndex);
  let skipped = 0;
  let badState = 0;
  for (const entry of blockList) {
    if (!entry || typeof entry !== 'object') continue;
    const pos = toVec3(getChild(entry, 'pos'));
    if (!pos) { skipped++; continue; }
    const [x, y, z] = pos;
    if (x < 0 || y < 0 || z < 0 || x >= sx || y >= sy || z >= sz) { skipped++; continue; }
    const stateNode = getChild(entry, 'state');
    const state = stateNode == null ? 0 : asInt(stateNode, 0);
    if (state < 0 || state >= palette.length) { badState++; continue; }
    flat[(y * sz + z) * sx + x] = state;
  }
  if (skipped > 0) warn(`${skipped} 个方块的坐标超出 size 范围，已跳过`);
  if (badState > 0) warn(`${badState} 个方块的状态索引越界，已按空气处理`);

  const isAir = (index) => AIR_NAMES.has(palette[index]);
  const encoded = encodeBlocks({ x: sx, y: sy, z: sz }, (i) => flat[i], isAir);

  return finalizeModel({
    name: opts.name || '未命名投影',
    size: { x: sx, y: sy, z: sz },
    origin: { x: 0, y: 0, z: 0 },
    palette,
    regions: [{
      name: '主体',
      min: { x: 0, y: 0, z: 0 },
      size: { x: sx, y: sy, z: sz },
      blocks: encoded.blocks,
      counts: encoded.counts,
      byLayer: encoded.byLayer,
      filled: encoded.filled,
      blockStates: Object.keys(blockStates).length > 0 ? blockStates : null,
    }],
    meta: readStructureMeta(root),
    warnings,
  });
}

export default { detectFormat, parseSchematic, parseStructureNbt, SchematicParseError };
