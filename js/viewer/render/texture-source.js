// @module viewer/render/texture-source
// @depends core/config,core/log
//
// 投影预览的贴图来源（方块/物品/实体，全部用现成 PNG，不自绘）。
//
// 为什么这样设计：
//   · 三层兜底：本地 vendor 副本 → textureBase → textureFallback。任何一层缺图都只是
//     少一张贴图（返回 null，渲染端退回顶点色），绝不阻塞整份投影的加载；
//   · 本地优先是因为远端贴图要走公网，第一次打开投影页时 1000+ 张图会明显拖慢首屏；
//     本地目录随模块位置解析，站点部署在子路径下也不会拼错；
//   · 本地整份缺失（部署时忘了拷 vendor/mc）时自动停用本地探测：否则每种方块都会在
//     控制台刷一条 404，真正的问题反而被淹没；
//   · 同 key 的并发请求合并成一次（投影解析与预取可能同时要同一张图），
//     解码并发默认 8，避免一次 prefetch 上千张把图片解码线程打满导致页面卡死；
//   · 404 与网络错误分档进负缓存：永久缺图长 TTL，临时失败短 TTL，断网恢复后能自愈。
//
// 面序约定：FACE_ORDER 与 voxel/mesher.js 的 FACE_INDEX 完全一致（east,west,up,down,south,north），
// 这样网格生成器把数字面下标传进来时不需要再做一次映射，少一处出错的地方。

import { config } from '../../core/config.js';
import { log } from '../../core/log.js';

const tlog = log.child('viewer/tex');

/* ============================================================================
 * §1 常量
 * ========================================================================== */

/** 本地贴图根目录：跟着模块自身位置解析，不依赖页面路径 */
export const LOCAL_TEXTURE_BASE = new URL('../../../assets/vendor/mc/', import.meta.url).href;

export const TEXTURE_EXT = '.png';

/** 六面顺序，与 voxel/mesher.js 的 FACE_INDEX 对齐 */
export const FACE_ORDER = Object.freeze(['east', 'west', 'up', 'down', 'south', 'north']);

/** 面名 → 下标（同 FACE_ORDER） */
export const FACE_INDEX = Object.freeze({ east: 0, west: 1, up: 2, down: 3, south: 4, north: 5 });

/** 四个竖直侧面：多面方块里 "side" 展开到这四个面 */
export const HORIZONTAL_FACES = Object.freeze(['north', 'south', 'east', 'west']);

/** 表里的简写 → 具体面 */
const FACE_ALIAS = Object.freeze({
  top: 'up',
  bottom: 'down',
  front: 'north',
  back: 'south',
  left: 'west',
  right: 'east',
});

/** 贴图子目录白名单：只认这些前缀，避免把 `minecraft:foo/bar` 这种名字误判成目录 */
const KNOWN_FOLDERS = new Set([
  'block', 'item', 'entity', 'gui', 'painting', 'particle', 'environment',
  'effect', 'colormap', 'map', 'misc', 'font',
]);

const FOLDER_ALIAS = Object.freeze({ blocks: 'block', items: 'item' });

const DEFAULT_CONCURRENCY = 8;
const DEFAULT_TIMEOUT_MS = 12000;
/** 404 这类「确定没有」的贴图：半小时内不再问服务器 */
const DEFAULT_NOTFOUND_TTL_MS = 30 * 60 * 1000;
/** 超时/断网/CORS 这类「可能只是这次不行」：20 秒后允许重试 */
const DEFAULT_SOFT_TTL_MS = 20 * 1000;
/** 本地目录连续多少次没命中且从未命中过，就认为整份 vendor 贴图不存在 */
const DEFAULT_LOCAL_MISS_LIMIT = 3;

/* ============================================================================
 * §2 名称解析与 URL 拼接
 * ========================================================================== */

/**
 * 归一化 URL 前缀：去空白、去尾部斜杠。
 * 空串保留为空串 —— 拼接后是 `/block/stone.png` 这种根相对地址，正是 base='/' 的语义。
 * @param {unknown} value
 * @returns {string}
 */
export function normalizeBase(value) {
  if (typeof value !== 'string') return '';
  return value.trim().replace(/\/+$/, '');
}

/**
 * 把各种写法归一成 `{ folder, name, key }`。
 * 支持：`minecraft:oak_stairs[facing=north]`、`block/stone`、`textures/block/stone.png`、`item/diamond`。
 * @param {string} raw
 * @param {string} [folder] 缺省目录（默认 block）
 * @returns {{folder:string, name:string, key:string}}
 */
export function parseTextureName(raw, folder) {
  const fallbackFolder = normalizeFolder(folder) || 'block';
  let s = typeof raw === 'string' ? raw.trim() : '';
  if (!s) return { folder: fallbackFolder, name: '', key: '' };

  s = s.replace(/\\/g, '/');
  const colon = s.indexOf(':');
  if (colon >= 0) s = s.slice(colon + 1);        // 去掉命名空间（modid:xxx 只保留资源名）
  const bracket = s.indexOf('[');
  if (bracket >= 0) s = s.slice(0, bracket);     // 去掉方块状态
  s = s.replace(/^\/+/, '').replace(/\.png$/i, '').replace(/\/+$/, '');
  if (!s) return { folder: fallbackFolder, name: '', key: '' };

  const parts = s.split('/').filter(Boolean);
  if (parts.length > 1 && parts[0].toLowerCase() === 'textures') parts.shift();

  let dir = fallbackFolder;
  if (parts.length > 1) {
    const head = normalizeFolder(parts[0]);
    if (head && KNOWN_FOLDERS.has(head)) {
      dir = head;
      parts.shift();
    }
  }
  const name = parts.join('/');
  return { folder: dir, name, key: `${dir}/${name}` };
}

function normalizeFolder(folder) {
  if (typeof folder !== 'string') return '';
  const f = folder.trim().toLowerCase().replace(/^\/+|\/+$/g, '');
  if (!f) return '';
  return FOLDER_ALIAS[f] || f;
}

/**
 * 拼一张贴图的地址：`<base>/<folder>/<name>.png`。
 * base 省略时用 config.viewer.textureBase；传 `config.viewer.textureFallback` 即得降级地址。
 * @param {string} name 贴图名（可带目录前缀 / 命名空间 / .png）
 * @param {{base?:string, folder?:string}} [options]
 * @returns {string}
 */
export function textureUrl(name, options = {}) {
  const parsed = parseTextureName(name, options.folder);
  if (!parsed.name) return '';
  const base = normalizeBase(options.base === undefined ? config.viewer && config.viewer.textureBase : options.base);
  return `${base}/${parsed.folder}/${parsed.name}${TEXTURE_EXT}`;
}

/* ============================================================================
 * §3 多面方块映射表
 * ========================================================================== */

/**
 * 多面方块表：键 = 方块名，值 = 面 → 贴图基名。
 *
 * 可用键（优先级从低到高）：
 *   all    六面同一张
 *   side   四个侧面（north/south/east/west）
 *   top / bottom / front / back / left / right   简写，见 FACE_ALIAS
 *   east / west / up / down / south / north      直接指定单面，优先级最高
 *
 * front 固定映射到 north、back 到 south、left 到 west、right 到 east。
 * 方块朝向（blockstate 的 facing）不在贴图层处理：网格生成器若需要按朝向转面，
 * 应在拿到 resolveFaces() 的结果后自行旋转，这里只给「默认朝北」的稳定结果。
 */
const EXPLICIT_FACES = {
  /* ---------------- 地表 / 土壤 ---------------- */
  grass_block: { top: 'grass_block_top', side: 'grass_block_side', bottom: 'dirt' },
  podzol: { top: 'podzol_top', side: 'podzol_side', bottom: 'dirt' },
  mycelium: { top: 'mycelium_top', side: 'mycelium_side', bottom: 'dirt' },
  dirt_path: { top: 'dirt_path_top', side: 'dirt_path_side', bottom: 'dirt' },
  farmland: { top: 'farmland', side: 'dirt', bottom: 'dirt' },
  rooted_dirt: { all: 'rooted_dirt' },
  coarse_dirt: { all: 'coarse_dirt' },
  mud: { all: 'mud' },
  packed_mud: { all: 'packed_mud' },
  mud_bricks: { all: 'mud_bricks' },
  crimson_nylium: { top: 'crimson_nylium', side: 'netherrack', bottom: 'netherrack' },
  warped_nylium: { top: 'warped_nylium', side: 'netherrack', bottom: 'netherrack' },
  soul_sand: { all: 'soul_sand' },
  soul_soil: { all: 'soul_soil' },
  gravel: { all: 'gravel' },
  clay: { all: 'clay' },
  snow_block: { all: 'snow' },
  moss_block: { all: 'moss_block' },
  sculk: { all: 'sculk' },
  sculk_catalyst: { top: 'sculk_catalyst_top', side: 'sculk_catalyst_side', bottom: 'sculk_catalyst_bottom' },
  dried_kelp_block: { top: 'dried_kelp_block_top', side: 'dried_kelp_block_side', bottom: 'dried_kelp_block_top' },

  /* ---------------- 石 / 矿物 ---------------- */
  deepslate: { top: 'deepslate_top', side: 'deepslate', bottom: 'deepslate_top' },
  reinforced_deepslate: { all: 'reinforced_deepslate' },
  basalt: { top: 'basalt_top', side: 'basalt_side', bottom: 'basalt_top' },
  polished_basalt: { top: 'polished_basalt_top', side: 'polished_basalt_side', bottom: 'polished_basalt_top' },
  smooth_basalt: { all: 'smooth_basalt' },
  quartz_block: { top: 'quartz_block_top', side: 'quartz_block_side', bottom: 'quartz_block_bottom' },
  chiseled_quartz_block: { top: 'chiseled_quartz_block_top', side: 'chiseled_quartz_block', bottom: 'chiseled_quartz_block_top' },
  quartz_pillar: { top: 'quartz_pillar_top', side: 'quartz_pillar', bottom: 'quartz_pillar_top' },
  smooth_quartz: { all: 'quartz_block_bottom' },
  quartz_bricks: { all: 'quartz_bricks' },
  sandstone: { top: 'sandstone_top', side: 'sandstone', bottom: 'sandstone_bottom' },
  chiseled_sandstone: { top: 'sandstone_top', side: 'chiseled_sandstone', bottom: 'sandstone_top' },
  cut_sandstone: { top: 'sandstone_top', side: 'cut_sandstone', bottom: 'sandstone_top' },
  smooth_sandstone: { all: 'smooth_sandstone' },
  red_sandstone: { top: 'red_sandstone_top', side: 'red_sandstone', bottom: 'red_sandstone_bottom' },
  chiseled_red_sandstone: { top: 'red_sandstone_top', side: 'chiseled_red_sandstone', bottom: 'red_sandstone_top' },
  cut_red_sandstone: { top: 'red_sandstone_top', side: 'cut_red_sandstone', bottom: 'red_sandstone_top' },
  smooth_red_sandstone: { all: 'smooth_red_sandstone' },
  purpur_pillar: { top: 'purpur_pillar_top', side: 'purpur_pillar', bottom: 'purpur_pillar_top' },
  bone_block: { top: 'bone_block_top', side: 'bone_block_side', bottom: 'bone_block_top' },
  hay_block: { top: 'hay_block_top', side: 'hay_block_side', bottom: 'hay_block_top' },
  ancient_debris: { top: 'ancient_debris_top', side: 'ancient_debris_side', bottom: 'ancient_debris_top' },
  lodestone: { top: 'lodestone_top', side: 'lodestone_side', bottom: 'lodestone_top' },
  target: { top: 'target_top', side: 'target_side', bottom: 'target_top' },
  ochre_froglight: { top: 'ochre_froglight_top', side: 'ochre_froglight_side', bottom: 'ochre_froglight_top' },
  verdant_froglight: { top: 'verdant_froglight_top', side: 'verdant_froglight_side', bottom: 'verdant_froglight_top' },
  pearlescent_froglight: { top: 'pearlescent_froglight_top', side: 'pearlescent_froglight_side', bottom: 'pearlescent_froglight_top' },
  honey_block: { top: 'honey_block_top', side: 'honey_block_side', bottom: 'honey_block_bottom' },
  magma_block: { all: 'magma' },

  /* ---------------- 功能方块 ---------------- */
  furnace: { front: 'furnace_front', side: 'furnace_side', top: 'furnace_top', bottom: 'furnace_top' },
  blast_furnace: { front: 'blast_furnace_front', side: 'blast_furnace_side', top: 'blast_furnace_top', bottom: 'blast_furnace_top' },
  smoker: { front: 'smoker_front', side: 'smoker_side', top: 'smoker_top', bottom: 'smoker_bottom' },
  dispenser: { front: 'dispenser_front', side: 'furnace_side', top: 'furnace_top', bottom: 'furnace_top' },
  dropper: { front: 'dropper_front', side: 'furnace_side', top: 'furnace_top', bottom: 'furnace_top' },
  crafting_table: { top: 'crafting_table_top', front: 'crafting_table_front', side: 'crafting_table_side', bottom: 'oak_planks' },
  cartography_table: { top: 'cartography_table_top', side: 'cartography_table_side1', bottom: 'dark_oak_planks' },
  fletching_table: { top: 'fletching_table_top', side: 'fletching_table_side', bottom: 'birch_planks' },
  smithing_table: { top: 'smithing_table_top', side: 'smithing_table_side', bottom: 'smithing_table_bottom' },
  loom: { top: 'loom_top', side: 'loom_side', bottom: 'loom_bottom' },
  stonecutter: { top: 'stonecutter_top', side: 'stonecutter_side', bottom: 'stonecutter_bottom' },
  grindstone: { top: 'grindstone_top', side: 'grindstone_side', bottom: 'grindstone_bottom' },
  anvil: { top: 'anvil_top', side: 'anvil', bottom: 'anvil' },
  chipped_anvil: { top: 'chipped_anvil_top', side: 'anvil', bottom: 'anvil' },
  damaged_anvil: { top: 'damaged_anvil_top', side: 'anvil', bottom: 'anvil' },
  bookshelf: { top: 'oak_planks', side: 'bookshelf', bottom: 'oak_planks' },
  chiseled_bookshelf: { top: 'oak_planks', side: 'chiseled_bookshelf_side', front: 'chiseled_bookshelf_front', bottom: 'oak_planks' },
  lectern: { top: 'lectern_top', side: 'lectern_sides', bottom: 'oak_planks' },
  barrel: { top: 'barrel_top', side: 'barrel_side', bottom: 'barrel_bottom' },
  beehive: { top: 'beehive_end', side: 'beehive_side', front: 'beehive_front', bottom: 'beehive_end' },
  bee_nest: { top: 'bee_nest_top', side: 'bee_nest_side', front: 'bee_nest_front', bottom: 'bee_nest_bottom' },
  pumpkin: { top: 'pumpkin_top', side: 'pumpkin_side', bottom: 'pumpkin_top' },
  carved_pumpkin: { top: 'pumpkin_top', front: 'carved_pumpkin', side: 'pumpkin_side', bottom: 'pumpkin_top' },
  jack_o_lantern: { top: 'pumpkin_top', front: 'jack_o_lantern', side: 'pumpkin_side', bottom: 'pumpkin_top' },
  melon: { top: 'melon_top', side: 'melon_side', bottom: 'melon_top' },
  cactus: { top: 'cactus_top', side: 'cactus_side', bottom: 'cactus_bottom' },
  jukebox: { top: 'jukebox_top', side: 'jukebox_side', bottom: 'jukebox_side' },
  tnt: { top: 'tnt_top', side: 'tnt_side', bottom: 'tnt_bottom' },
  hopper: { top: 'hopper_top', side: 'hopper_outside', bottom: 'hopper_bottom' },
  cauldron: { top: 'cauldron_top', side: 'cauldron_side', bottom: 'cauldron_bottom' },
  composter: { top: 'composter_top', side: 'composter_side', bottom: 'composter_bottom' },
  enchanting_table: { top: 'enchanting_table_top', side: 'enchanting_table_side', bottom: 'obsidian' },
  end_portal_frame: { top: 'end_portal_frame_top', side: 'end_portal_frame_side', bottom: 'end_stone' },
  respawn_anchor: { top: 'respawn_anchor_top', side: 'respawn_anchor_side', bottom: 'respawn_anchor_bottom' },
  observer: { front: 'observer_front', back: 'observer_back', side: 'observer_side', top: 'observer_top', bottom: 'observer_bottom' },
  piston: { top: 'piston_top', side: 'piston_side', bottom: 'piston_bottom' },
  sticky_piston: { top: 'piston_top_sticky', side: 'piston_side', bottom: 'piston_bottom' },
  crafter: { top: 'crafter_top', front: 'crafter_front', side: 'crafter_side', bottom: 'crafter_bottom' },
  vault: { top: 'vault_top', front: 'vault_front_off', side: 'vault_side', bottom: 'vault_bottom' },
  note_block: { all: 'note_block' },
  sponge: { all: 'sponge' },
  wet_sponge: { all: 'wet_sponge' },
  beacon: { all: 'beacon' },
  glowstone: { all: 'glowstone' },
  sea_lantern: { all: 'sea_lantern' },
  shroomlight: { all: 'shroomlight' },
  crying_obsidian: { all: 'crying_obsidian' },
  netherite_block: { all: 'netherite_block' },
  mushroom_stem: { all: 'mushroom_stem' },
  brown_mushroom_block: { all: 'brown_mushroom_block' },
  red_mushroom_block: { all: 'red_mushroom_block' },
  chorus_plant: { all: 'chorus_plant' },
  chorus_flower: { all: 'chorus_flower' },
  sugar_cane: { all: 'sugar_cane' },
  spawner: { all: 'spawner' },
  cobweb: { all: 'cobweb' },
};

/** 有树皮的木种：log / wood / stripped_log / stripped_wood 四件套的贴图命名完全规整，用生成器少写错 */
const LOG_WOODS = Object.freeze(['oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove', 'cherry', 'pale_oak']);
/** 下界菌柄（贴图后缀是 _stem 而不是 _log） */
const STEM_WOODS = Object.freeze(['crimson', 'warped']);

function buildTable() {
  const table = {};
  for (const [key, value] of Object.entries(EXPLICIT_FACES)) table[key] = { ...value };

  for (const wood of LOG_WOODS) {
    table[`${wood}_log`] = { top: `${wood}_log_top`, bottom: `${wood}_log_top`, side: `${wood}_log` };
    table[`${wood}_wood`] = { all: `${wood}_log` };
    table[`stripped_${wood}_log`] = { top: `stripped_${wood}_log_top`, bottom: `stripped_${wood}_log_top`, side: `stripped_${wood}_log` };
    table[`stripped_${wood}_wood`] = { all: `stripped_${wood}_log` };
  }
  for (const stem of STEM_WOODS) {
    table[`${stem}_stem`] = { top: `${stem}_stem_top`, bottom: `${stem}_stem_top`, side: `${stem}_stem` };
    table[`${stem}_hyphae`] = { all: `${stem}_stem` };
    table[`stripped_${stem}_stem`] = { top: `stripped_${stem}_stem_top`, bottom: `stripped_${stem}_stem_top`, side: `stripped_${stem}_stem` };
    table[`stripped_${stem}_hyphae`] = { all: `stripped_${stem}_stem` };
  }
  table.bamboo_block = { top: 'bamboo_block_top', bottom: 'bamboo_block_top', side: 'bamboo_block' };
  table.stripped_bamboo_block = { top: 'stripped_bamboo_block_top', bottom: 'stripped_bamboo_block_top', side: 'stripped_bamboo_block' };

  // 逐条冻结：防止下游模块图省事直接改表，导致同一次会话里贴图忽明忽暗
  for (const key of Object.keys(table)) table[key] = Object.freeze(table[key]);
  return Object.freeze(table);
}

/** 多面方块映射表（>100 条，含生成部分） */
export const MULTI_FACE_BLOCKS = buildTable();

/** 表里收录的方块数（自检 / 关于页展示用） */
export const MULTI_FACE_COUNT = Object.keys(MULTI_FACE_BLOCKS).length;

/**
 * 木种清单：楼梯/台阶/栅栏/门这些方块在原版里**没有自己的贴图**，
 * 而是复用对应木板（或门的上下半）的图。不处理的话它们会一路 404，
 * 最后掉进占位色，一栋木屋会出现几块突兀的纯色。
 */
const WOOD_TYPES = Object.freeze([
  'oak', 'spruce', 'birch', 'jungle', 'acacia', 'dark_oak', 'mangrove',
  'cherry', 'bamboo', 'crimson', 'warped', 'pale_oak',
]);

/** 只要贴图名不存在时的家族兜底：把「衍生方块」映射到它真正用的那张图 */
function familyFallback(base) {
  if (!base) return null;
  const m = /^([a-z_]+?)_(stairs|slab|fence|fence_gate|wall|button|pressure_plate)$/.exec(base);
  if (m) {
    const [, wood, kind] = m;
    // 木质派生方块 → 木板；石质派生方块（cobblestone_wall 等）→ 同名本体
    if (WOOD_TYPES.includes(wood)) return `${wood}_planks`;
    if (kind === 'wall' || kind === 'slab' || kind === 'stairs') return wood;
    return null;
  }
  const door = /^([a-z_]+?)_door$/.exec(base);
  if (door && WOOD_TYPES.includes(door[1])) {
    const w = door[1];
    return {
      east: `${w}_door_bottom`, west: `${w}_door_bottom`,
      south: `${w}_door_bottom`, north: `${w}_door_bottom`,
      up: `${w}_door_top`, down: `${w}_door_bottom`,
    };
  }
  return null;
}

/**
 * 解析一个方块的六面贴图基名（不含目录与扩展名）。
 * 表里没有的方块六面同图，直接回填方块名本身。
 * @param {string} blockName
 * @returns {{east:string,west:string,up:string,down:string,south:string,north:string}}
 */
export function resolveFaces(blockName) {
  const { name } = parseTextureName(blockName, 'block');
  const base = name || '';
  const faces = { east: base, west: base, up: base, down: base, south: base, north: base };

  // 衍生方块（楼梯/栅栏/门…）先用家族规则落到真正存在的贴图上
  const fallback = familyFallback(base);
  if (typeof fallback === 'string') {
    for (const f of FACE_ORDER) faces[f] = fallback;
    return faces;
  }
  if (fallback && typeof fallback === 'object') {
    Object.assign(faces, fallback);
    return faces;
  }

  const entry = base ? MULTI_FACE_BLOCKS[base] : null;
  if (!entry) return faces;

  if (entry.all) for (const f of FACE_ORDER) faces[f] = entry.all;
  if (entry.side) for (const f of HORIZONTAL_FACES) faces[f] = entry.side;
  // 具体面最后写，天然覆盖 all / side
  for (const [rawKey, value] of Object.entries(entry)) {
    if (!value || rawKey === 'all' || rawKey === 'side') continue;
    const face = FACE_ALIAS[rawKey] || rawKey;
    if (Object.prototype.hasOwnProperty.call(faces, face)) faces[face] = value;
  }
  return faces;
}

/**
 * 六面贴图名按 FACE_ORDER 排成数组，方便网格生成器按下标取用。
 * @param {string} blockName
 * @returns {string[]}
 */
export function resolveFacesArray(blockName) {
  const faces = resolveFaces(blockName);
  return FACE_ORDER.map((f) => faces[f]);
}

/**
 * 一个方块「代表贴图」：多面方块取侧面（最像玩家印象里的那张），否则取顶面。
 * @param {string} blockName
 * @returns {string}
 */
export function defaultTextureFor(blockName) {
  // 走 resolveFaces 而不是直接查表：这样楼梯/栅栏/门这些「没有自己贴图」的
  // 衍生方块也能拿到家族兜底后的真实贴图名。
  const faces = resolveFaces(blockName);
  return faces.south || faces.up || faces.north || faces.east || '';
}

/**
 * 一个方块涉及的**不同**贴图名（用于预取，避免同一张图重复请求）。
 * @param {string} blockName
 * @returns {string[]}
 */
export function distinctTextures(blockName) {
  return Array.from(new Set(resolveFacesArray(blockName).filter(Boolean)));
}

/**
 * 把面（名字 / 下标 / 简写）归一成 FACE_ORDER 里的面名。
 * @param {string|number} face
 * @returns {string}
 */
export function normalizeFace(face) {
  if (typeof face === 'number' && Number.isInteger(face)) return FACE_ORDER[face] || 'north';
  if (typeof face === 'string') {
    const key = face.trim().toLowerCase();
    if (Object.prototype.hasOwnProperty.call(FACE_INDEX, key)) return key;
    const alias = FACE_ALIAS[key];
    if (alias) return alias;
  }
  return 'north';
}

/* ============================================================================
 * §4 并发闸门
 * ========================================================================== */

class Limiter {
  constructor(limit) {
    this._limit = Math.max(1, Math.floor(limit) || 1);
    this._active = 0;
    this._queue = [];
  }

  get limit() { return this._limit; }
  get active() { return this._active; }
  get pending() { return this._queue.length; }

  setLimit(limit) {
    this._limit = Math.max(1, Math.floor(limit) || 1);
    this._pump();
  }

  run(fn) {
    return new Promise((resolve, reject) => {
      this._queue.push({ fn, resolve, reject });
      this._pump();
    });
  }

  /** 丢弃排队中的任务（正在跑的不动） */
  clear() {
    const dropped = this._queue;
    this._queue = [];
    for (const job of dropped) job.reject(new TextureError('贴图请求已取消', 'cancel'));
  }

  _pump() {
    while (this._active < this._limit && this._queue.length > 0) {
      const job = this._queue.shift();
      this._active += 1;
      Promise.resolve()
        .then(job.fn)
        .then(
          (value) => { this._active -= 1; job.resolve(value); this._pump(); },
          (err) => { this._active -= 1; job.reject(err); this._pump(); },
        );
    }
  }
}

/* ============================================================================
 * §5 解码
 * ========================================================================== */

/** 贴图错误：kind 决定负缓存的 TTL 与是否值得重试 */
export class TextureError extends Error {
  /**
   * @param {string} message
   * @param {'notfound'|'network'|'timeout'|'forbidden'|'decode'|'cancel'|'internal'} kind
   * @param {{status?:number, url?:string}} [extra]
   */
  constructor(message, kind = 'network', extra = {}) {
    super(message);
    this.name = 'TextureError';
    this.kind = kind;
    this.status = extra.status || 0;
    this.url = extra.url || '';
  }
}

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

function hasBitmapSupport() {
  return typeof createImageBitmap === 'function';
}

/**
 * 解码选项：Safari 老版本对 createImageBitmap 的 options 挑剔，失败就退回无参调用。
 * premultiplyAlpha / colorSpaceConversion 关掉才能拿到像素原值 —— 像素风贴图一旦被
 * 预乘或做色彩管理，半透明像素（树叶、玻璃）会出现色边。
 */
async function bitmapFromBlob(blob) {
  if (!hasBitmapSupport()) throw new TextureError('浏览器不支持 createImageBitmap', 'decode');
  const options = { premultiplyAlpha: 'none', colorSpaceConversion: 'none', imageOrientation: 'none' };
  try {
    return await createImageBitmap(blob, options);
  } catch {
    try {
      return await createImageBitmap(blob);
    } catch (second) {
      throw new TextureError(`贴图解码失败：${second && second.message ? second.message : second}`, 'decode');
    }
  }
}

/** fetch + createImageBitmap：能区分 404，也能拿到 CORS 的明确失败 */
async function decodeViaFetch(url, timeoutMs, cacheMode) {
  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);
  try {
    let response;
    try {
      response = await fetch(url, {
        mode: 'cors',
        credentials: 'omit',
        cache: cacheMode,
        signal: controller.signal,
        referrerPolicy: 'no-referrer-when-downgrade',
      });
    } catch {
      if (controller.signal.aborted) throw new TextureError(`贴图请求超时：${url}`, 'timeout', { url });
      throw new TextureError(`贴图请求失败：${url}`, 'network', { url });
    }
    if (!response.ok) {
      const kind = response.status === 404 || response.status === 410
        ? 'notfound'
        : (response.status === 401 || response.status === 403 ? 'forbidden' : 'network');
      throw new TextureError(`贴图 HTTP ${response.status}：${url}`, kind, { status: response.status, url });
    }
    let blob;
    try {
      blob = await response.blob();
    } catch {
      if (controller.signal.aborted) throw new TextureError(`贴图读取超时：${url}`, 'timeout', { url });
      throw new TextureError(`贴图读取失败：${url}`, 'network', { url });
    }
    if (!blob || blob.size === 0) throw new TextureError(`贴图内容为空：${url}`, 'notfound', { url });
    return await bitmapFromBlob(blob);
  } finally {
    clearTimeout(timer);
  }
}

/**
 * <img> + createImageBitmap：给「CSP 允许 img-src 但禁了 connect-src」或 file:// 直开兜底。
 * 必须带 crossOrigin='anonymous'：不加的话图片会污染画布，图集上传 WebGL 时会抛 SecurityError。
 */
function decodeViaImage(url, timeoutMs) {
  return new Promise((resolve, reject) => {
    if (typeof Image !== 'function') {
      reject(new TextureError('当前环境没有 Image 构造器', 'decode', { url }));
      return;
    }
    const img = new Image();
    img.crossOrigin = 'anonymous';
    img.decoding = 'sync';
    img.referrerPolicy = 'no-referrer-when-downgrade';

    let settled = false;
    let timer = null;
    const finish = (fn, value) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      img.onload = null;
      img.onerror = null;
      fn(value);
    };
    timer = setTimeout(() => finish(reject, new TextureError(`贴图加载超时：${url}`, 'timeout', { url })), timeoutMs);

    img.onload = () => {
      if (!hasBitmapSupport()) {
        finish(reject, new TextureError('浏览器不支持 createImageBitmap', 'decode', { url }));
        return;
      }
      createImageBitmap(img, { premultiplyAlpha: 'none', colorSpaceConversion: 'none' })
        .then((bitmap) => finish(resolve, bitmap))
        .catch(() => createImageBitmap(img)
          .then((bitmap) => finish(resolve, bitmap))
          .catch((err) => finish(reject, new TextureError(
            `贴图解码失败：${err && err.message ? err.message : err}`,
            'decode',
            { url },
          ))));
    };
    // 这里不区分 404 与 CORS：统一按「可能只是这次不行」处理，交给短 TTL 允许重试
    img.onerror = () => finish(reject, new TextureError(`贴图加载失败：${url}`, 'network', { url }));
    img.src = url;
  });
}

/**
 * 按策略顺序解码。
 * 失败时抛**第一个**策略的错误而不是最后一个：后续策略往往是因为环境不支持才失败
 * （比如没有 Image 构造器、CSP 拦了 img-src），拿它的错误会把「网络超时」误判成
 * 「解码失败」，进而丢掉重试机会。404 是确定结论，直接结束。
 */
async function decodeTexture(url, { timeoutMs, strategies, cacheMode }) {
  let firstError = null;
  for (const strategy of strategies) {
    try {
      return strategy === 'image'
        ? await decodeViaImage(url, timeoutMs)
        : await decodeViaFetch(url, timeoutMs, cacheMode);
    } catch (err) {
      if (!firstError) firstError = err;
      if (err && err.kind === 'notfound') break;
    }
  }
  throw firstError || new TextureError(`贴图加载失败：${url}`, 'network', { url });
}

/* ============================================================================
 * §6 TextureSource
 * ========================================================================== */

/**
 * @typedef {Object} TextureSourceOptions
 * @property {string}  [base]         远端主地址，默认 config.viewer.textureBase
 * @property {string}  [fallback]     远端降级地址，默认 config.viewer.textureFallback
 * @property {string|null} [localBase] 本地贴图根目录；传 null 关闭本地优先
 * @property {number}  [concurrency]  解码并发上限，默认 8
 * @property {number}  [timeoutMs]    单次请求超时，默认 12s
 * @property {number}  [retries]      网络类错误的重试次数，默认 1（404 不重试）
 * @property {number}  [notFoundTtlMs]
 * @property {number}  [softFailTtlMs]
 * @property {number}  [localMissLimit]
 * @property {boolean} [allowLocal]
 * @property {boolean} [allowRemote]
 * @property {string}  [cacheMode]    fetch 的 cache 模式，默认 'force-cache'
 * @property {('fetch'|'image')[]} [strategies]
 */

export class TextureSource {
  /** @param {TextureSourceOptions} [options] */
  constructor(options = {}) {
    const viewer = config.viewer || {};
    this.base = normalizeBase(options.base === undefined ? viewer.textureBase : options.base);
    this.fallback = normalizeBase(options.fallback === undefined ? viewer.textureFallback : options.fallback);
    this.localBase = options.localBase === null ? '' : normalizeBase(options.localBase === undefined ? LOCAL_TEXTURE_BASE : options.localBase);

    this.concurrency = clampInt(options.concurrency, DEFAULT_CONCURRENCY, 1, 32);
    this.timeoutMs = clampInt(options.timeoutMs, DEFAULT_TIMEOUT_MS, 500, 120000);
    this.retries = clampInt(options.retries, 1, 0, 5);
    this.notFoundTtlMs = clampInt(options.notFoundTtlMs, DEFAULT_NOTFOUND_TTL_MS, 0, 24 * 3600 * 1000);
    this.softFailTtlMs = clampInt(options.softFailTtlMs, DEFAULT_SOFT_TTL_MS, 0, 3600 * 1000);
    this.localMissLimit = clampInt(options.localMissLimit, DEFAULT_LOCAL_MISS_LIMIT, 1, 100);
    this.allowLocal = options.allowLocal !== false;
    this.allowRemote = options.allowRemote !== false;
    this.cacheMode = typeof options.cacheMode === 'string' ? options.cacheMode : 'force-cache';

    // file:// 直开时 fetch 一定失败，先试 <img> 能省掉一轮必然失败的请求
    const fileProtocol = typeof location !== 'undefined' && location.protocol === 'file:';
    this.strategies = Array.isArray(options.strategies) && options.strategies.length > 0
      ? options.strategies.slice()
      : (fileProtocol ? ['image', 'fetch'] : ['fetch', 'image']);

    /** @type {Map<string, ImageBitmap>} 命中缓存（key = folder/name） */
    this._cache = new Map();
    /** @type {Map<string, Promise<ImageBitmap|null>>} 同 key 并发合并 */
    this._inflight = new Map();
    /** @type {Map<string, {until:number, kind:string}>} 负缓存 */
    this._negative = new Map();

    this._limiter = new Limiter(this.concurrency);
    this._stats = {
      requests: 0, hits: 0, negativeHits: 0, failures: 0,
      localHits: 0, remoteHits: 0, fallbackHits: 0, localMisses: 0,
    };
    this._localMissStreak = 0;
    this._warnedNoSource = false;
    this._generation = 0;
  }

  /* ---------------------------------------------------------------- 查询 */

  /** 当前是否还在尝试本地贴图 */
  get localEnabled() { return this.allowLocal && !!this.localBase; }

  /** 运行统计（日志/自检用） */
  get stats() {
    return {
      ...this._stats,
      cacheSize: this._cache.size,
      inflight: this._inflight.size,
      negativeSize: this._negative.size,
      localEnabled: this.localEnabled,
      concurrency: this.concurrency,
      queued: this._limiter.pending,
      active: this._limiter.active,
    };
  }

  /** 同步取已缓存的贴图（缓存未命中返回 null，不会发请求） */
  peek(name, folder) {
    const parsed = parseTextureName(name, folder);
    return parsed.key ? (this._cache.get(parsed.key) || null) : null;
  }

  /** 是否已缓存（渲染热路径上判断「能不能直接画」） */
  has(name, folder) {
    return this.peek(name, folder) !== null;
  }

  /**
   * 按优先级列出候选地址：本地 → 主站 → 降级站。
   * @param {string} name
   * @param {{folder?:string}} [options]
   * @returns {{tier:'local'|'primary'|'fallback', url:string}[]}
   */
  candidates(name, options = {}) {
    const parsed = parseTextureName(name, options.folder);
    if (!parsed.name) return [];
    const relative = `${parsed.folder}/${parsed.name}${TEXTURE_EXT}`;
    const list = [];
    if (this.localEnabled) list.push({ tier: 'local', url: `${this.localBase}/${relative}` });
    if (this.allowRemote && this.base) list.push({ tier: 'primary', url: `${this.base}/${relative}` });
    if (this.allowRemote && this.fallback && this.fallback !== this.base) {
      list.push({ tier: 'fallback', url: `${this.fallback}/${relative}` });
    }
    return list;
  }

  /* ---------------------------------------------------------------- 取图 */

  /**
   * 取一张贴图。任何失败都 resolve 成 null（渲染端退回顶点色），不抛异常打断整份投影。
   * @param {string} name 贴图名或方块名（多面方块自动取代表面）
   * @param {{folder?:string, force?:boolean}} [options]
   * @returns {Promise<ImageBitmap|null>}
   */
  async getTexture(name, options = {}) {
    const parsed = parseTextureName(name, options.folder);
    if (!parsed.name) return null;

    const cached = this._cache.get(parsed.key);
    if (cached) { this._stats.hits += 1; return cached; }

    const negative = this._negative.get(parsed.key);
    if (negative) {
      if (negative.until > Date.now() && !options.force) { this._stats.negativeHits += 1; return null; }
      this._negative.delete(parsed.key);
    }

    const running = this._inflight.get(parsed.key);
    if (running) return running;

    const task = this._load(parsed).finally(() => { this._inflight.delete(parsed.key); });
    this._inflight.set(parsed.key, task);
    return task;
  }

  /**
   * 取多面方块某个面的贴图；面可以用名字、简写或 mesher 的数字下标。
   * @param {string} name
   * @param {string|number} face
   * @returns {Promise<ImageBitmap|null>}
   */
  getFaceTexture(name, face) {
    const faces = resolveFaces(name);
    return this.getTexture(faces[normalizeFace(face)] || faces.north, { folder: 'block' });
  }

  /**
   * 取多面方块六个面的贴图（不同贴图只请求一次）。
   * @param {string} name
   * @returns {Promise<Record<string, ImageBitmap|null>>}
   */
  async getFaceTextures(name) {
    const faces = resolveFaces(name);
    const unique = Array.from(new Set(FACE_ORDER.map((f) => faces[f])));
    const loaded = new Map();
    await Promise.all(unique.map(async (textureName) => {
      loaded.set(textureName, await this.getTexture(textureName, { folder: 'block' }));
    }));
    /** @type {Record<string, ImageBitmap|null>} */
    const out = {};
    for (const face of FACE_ORDER) out[face] = loaded.get(faces[face]) || null;
    return out;
  }

  /**
   * 批量预取。方块名会被展开成它真正用到的贴图（多面方块只取用到的面）。
   * @param {string[]} names
   * @param {(progress:{done:number,total:number,loaded:number,failed:number,ratio:number,current:string}) => void} [onProgress]
   * @param {{signal?:AbortSignal, concurrency?:number, expandFaces?:boolean}} [options]
   * @returns {Promise<{total:number,loaded:number,failed:number,missing:string[],aborted:boolean,elapsedMs:number}>}
   */
  async prefetch(names, onProgress, options = {}) {
    const startedAt = now();
    const expandFaces = options.expandFaces !== false;
    const signal = options.signal;

    const seen = new Set();
    const queue = [];
    const list = Array.isArray(names) ? names : [];
    for (const raw of list) {
      if (typeof raw !== 'string' || !raw.trim()) continue;
      // 先解析一次拿到目录：`item/xxx` 这种带前缀的名字不能被当成方块名塞回 block/
      const base = parseTextureName(raw, 'block');
      if (!base.name) continue;
      const textures = (expandFaces && base.folder === 'block') ? distinctTextures(base.name) : [base.name];
      for (const texture of textures) {
        const parsed = parseTextureName(texture, base.folder);
        if (!parsed.name || seen.has(parsed.key)) continue;
        seen.add(parsed.key);
        if (this._cache.has(parsed.key)) continue;   // 已缓存的不计入进度
        queue.push(parsed);
      }
    }

    const total = queue.length;
    let loaded = 0;
    let failed = 0;
    let aborted = false;
    const missing = [];

    const report = (current) => {
      if (typeof onProgress !== 'function') return;
      const done = loaded + failed;
      try {
        onProgress({ done, total, loaded, failed, ratio: total > 0 ? done / total : 1, current: current || '' });
      } catch (err) {
        // 进度回调是 UI 代码，出错不能拖垮预取
        tlog.warn('prefetch 进度回调抛错，已忽略', { message: err && err.message ? err.message : String(err) });
      }
    };

    report('');

    if (total > 0) {
      // getTexture 内部已经有并发闸门，这里只用一个不大的工作池控制 Promise 数量，
      // 免得一次性创建几千个 Promise 占内存
      const workers = Math.max(1, Math.min(clampInt(options.concurrency, this.concurrency, 1, 32), total));
      let cursor = 0;
      await Promise.all(Array.from({ length: workers }, async () => {
        while (cursor < total) {
          if (signal && signal.aborted) { aborted = true; return; }
          const parsed = queue[cursor++];
          if (!parsed) return;
          let bitmap = null;
          try {
            bitmap = await this.getTexture(parsed.key);
          } catch {
            bitmap = null;
          }
          if (bitmap) loaded += 1;
          else { failed += 1; missing.push(parsed.key); }
          report(parsed.key);
        }
      }));
    }

    const elapsedMs = Math.round(now() - startedAt);
    if (failed > 0) {
      tlog.warn(`预取完成：${loaded} 张成功，${failed} 张缺失（已用占位色兜底）`, { total, elapsedMs, sample: missing.slice(0, 8) });
    } else {
      tlog.debug(`预取完成：${loaded} 张贴图，用时 ${elapsedMs}ms`);
    }
    return { total, loaded, failed, missing, aborted, elapsedMs };
  }

  /* ---------------------------------------------------------------- 维护 */

  /**
   * 换地址（例如 /viewer/limits 返回的 textureBase）。地址变了，负缓存必须清空。
   * @param {{base?:string, fallback?:string, concurrency?:number}} patch
   */
  configure(patch = {}) {
    if (typeof patch.base === 'string') this.base = normalizeBase(patch.base);
    if (typeof patch.fallback === 'string') this.fallback = normalizeBase(patch.fallback);
    if (patch.concurrency !== undefined) {
      this.concurrency = clampInt(patch.concurrency, this.concurrency, 1, 32);
      this._limiter.setLimit(this.concurrency);
    }
    this._negative.clear();
    this._warnedNoSource = false;
    return this;
  }

  /** 清空缓存与负缓存（切项目/重载时用）。不关闭已发出的 ImageBitmap。 */
  clear() {
    this._cache.clear();
    this._negative.clear();
    this._localMissStreak = 0;
    this._stats = { requests: 0, hits: 0, negativeHits: 0, failures: 0, localHits: 0, remoteHits: 0, fallbackHits: 0, localMisses: 0 };
    this._limiter.clear();
    return this;
  }

  /**
   * 释放所有 ImageBitmap（显存/内存都在这里）。只在上传完图集、确认不再需要时调用：
   * 调用后仍持有旧引用去 drawImage 会得到空白或抛错。
   * 释放后仍可继续 getTexture（会重新下载），所以「切换投影 → 释放 → 再看下一份」不用换实例。
   */
  dispose() {
    for (const bitmap of this._cache.values()) closeBitmap(bitmap);
    this._cache.clear();
    this._negative.clear();
    this._inflight.clear();
    this._limiter.clear();
    // 递增代际：dispose 之前发出、之后才解码完成的图会被丢弃，不会留在缓存里占显存
    this._generation += 1;
  }

  /* ---------------------------------------------------------------- 内部 */

  /**
   * 依次尝试候选地址；全部失败则记负缓存并返回 null。
   * @param {{folder:string, name:string, key:string}} parsed
   * @returns {Promise<ImageBitmap|null>}
   */
  async _load(parsed) {
    const candidates = this.candidates(parsed.key);
    if (candidates.length === 0) {
      if (!this._warnedNoSource) {
        this._warnedNoSource = true;
        tlog.error('没有任何可用的贴图地址（本地/远端都被禁用或为空），投影将只显示顶点色');
      }
      this._markNegative(parsed.key, 'notfound');
      return null;
    }

    this._stats.requests += 1;
    const generation = this._generation;
    let lastKind = 'notfound';

    for (const candidate of candidates) {
      for (let attempt = 0; attempt <= this.retries; attempt++) {
        try {
          const bitmap = await this._limiter.run(() => decodeTexture(candidate.url, {
            timeoutMs: this.timeoutMs,
            strategies: this.strategies,
            cacheMode: this.cacheMode,
          }));
          // dispose() 之后才解码完的图直接丢掉，不然缓存里会留下没人能释放的显存
          if (generation !== this._generation) { closeBitmap(bitmap); return null; }
          this._cache.set(parsed.key, bitmap);
          this._noteSource(candidate.tier);
          return bitmap;
        } catch (err) {
          // 这里收的是 Promise 链里抛出的任意异常，必须区分「贴图错误」和「代码错误」，
          // 否则一个 TypeError 会被当成网络错误，白白重试两轮再静默吃掉
          lastKind = err instanceof TextureError ? err.kind : 'internal';
          if (lastKind === 'internal') {
            tlog.error(`贴图加载流程异常：${parsed.key}`, {
              message: err && err.message ? err.message : String(err),
              stack: err && err.stack ? String(err.stack).slice(0, 600) : '',
            });
          }
          // 只有「可能是偶发」的错误才值得重试同一个地址；404 重试纯属浪费
          const retryable = lastKind === 'network' || lastKind === 'timeout';
          if (!retryable || attempt >= this.retries) break;
          tlog.debug(`贴图重试 ${attempt + 1}/${this.retries}：${parsed.key}（${lastKind}）`);
          await sleep(80 * (attempt + 1));
        }
      }

      // 本地目录整份不存在时，后面每一张图都会先撞一次 404；累计几次就把本地探测整体关掉
      if (candidate.tier === 'local') this._noteLocalMiss();
    }

    this._stats.failures += 1;
    this._markNegative(parsed.key, lastKind);
    tlog.debug(`贴图缺失：${parsed.key}（${lastKind}）`);
    return null;
  }

  _noteSource(tier) {
    if (tier === 'local') this._stats.localHits += 1;
    else if (tier === 'primary') this._stats.remoteHits += 1;
    else this._stats.fallbackHits += 1;
  }

  _noteLocalMiss() {
    this._stats.localMisses += 1;
    if (!this.allowLocal || this._stats.localHits > 0) return;
    this._localMissStreak += 1;
    if (this._localMissStreak >= this.localMissLimit) {
      this.allowLocal = false;
      tlog.info(`本地贴图目录不可用（连续 ${this._localMissStreak} 次缺失），已全部改用远端地址`, { dir: this.localBase });
    }
  }

  _markNegative(key, kind) {
    const ttl = (kind === 'notfound' || kind === 'forbidden') ? this.notFoundTtlMs : this.softFailTtlMs;
    if (ttl <= 0) return;
    this._negative.set(key, { until: Date.now() + ttl, kind });
  }
}

/* ============================================================================
 * §7 工具
 * ========================================================================== */

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

function now() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

function closeBitmap(bitmap) {
  if (bitmap && typeof bitmap.close === 'function') {
    try { bitmap.close(); } catch { /* 已关闭或不是 ImageBitmap，忽略 */ }
  }
}

/**
 * 共享实例：投影页所有渲染路径共用一份缓存，避免各模块各建一份把同一张图解码多次。
 * 需要独立配置（比如另一个贴图源）时自行 new TextureSource()。
 */
export const textureSource = new TextureSource();

export default TextureSource;
