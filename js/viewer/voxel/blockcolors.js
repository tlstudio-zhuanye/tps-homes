// @module viewer/voxel/blockcolors
// @depends (none)
//
// 方块 → 代表色。服务于三处：
//   1) flat（无贴图）渲染模式的顶点色；
//   2) 贴图图集缺图时的回退色，避免模型出现一片洋红/黑块；
//   3) 统计面板与图例按材质类别着色。
//
// 数据按类别分组（BLOCK_GROUPS），再压平成 BLOCK_COLORS 供 O(1) 查询。
// 这里的颜色是"代表色"而非贴图取色：目标是让远处一眼能分出材质，不追求逐像素还原。
// 未收录的方块不会退回灰色 —— 用名称 hash 生成稳定柔和色，同名方块永远同色。

// ---------------------------------------------------------------------------
// 染料基色：原版 16 种染色方块的色相基准，羊毛/混凝土/玻璃/陶瓦都从它派生
// ---------------------------------------------------------------------------

const DYE = Object.freeze({
  white: '#e9ecec',
  orange: '#f07613',
  magenta: '#bd44b3',
  light_blue: '#3aafd9',
  yellow: '#f8c627',
  lime: '#70b919',
  pink: '#ed8dac',
  gray: '#3e4447',
  light_gray: '#8e8e86',
  cyan: '#158991',
  purple: '#792aac',
  blue: '#35399d',
  brown: '#724728',
  green: '#546d1b',
  red: '#a12722',
  black: '#141519',
});

const DYE_COLORS = Object.freeze(Object.keys(DYE));

/** 各染色材质的色板（键与 DYE 一一对应） */
const DYE_SETS = Object.freeze({
  wool: DYE,
  concrete: Object.freeze({
    white: '#cfd5d6', orange: '#e06101', magenta: '#a9309f', light_blue: '#2389c6',
    yellow: '#f1af15', lime: '#5ea918', pink: '#d5658e', gray: '#36393d',
    light_gray: '#7d7d73', cyan: '#157788', purple: '#64209c', blue: '#2c2e8f',
    brown: '#603c20', green: '#495b24', red: '#8e2121', black: '#080a0f',
  }),
  glass: Object.freeze({
    white: '#e8f2f2', orange: '#f2a054', magenta: '#d479c8', light_blue: '#7fc4e8',
    yellow: '#f5e07a', lime: '#a8d46a', pink: '#f2b0c8', gray: '#6e7679',
    light_gray: '#b8bdb8', cyan: '#5fb8c0', purple: '#a87ac8', blue: '#6a7ac8',
    brown: '#9a7454', green: '#7a9a52', red: '#cc5a52', black: '#4a4e52',
  }),
  terracotta: Object.freeze({
    white: '#d1b6a5', orange: '#a15325', magenta: '#95576c', light_blue: '#706c89',
    yellow: '#ba8523', lime: '#677535', pink: '#a24e4f', gray: '#392a23',
    light_gray: '#876a61', cyan: '#565b5b', purple: '#764656', blue: '#4a3b5b',
    brown: '#4d3324', green: '#4c532a', red: '#8e3c2e', black: '#251610',
  }),
});

/** 空气类：不参与渲染，也不该占用调色板槽位 */
const AIR_KEYS = new Set(['air', 'cave_air', 'void_air', 'structure_void', 'barrier', 'light']);

// ---------------------------------------------------------------------------
// 各类别的显式色表（同一方块只登记一次，压平时先到先得）
// ---------------------------------------------------------------------------

/** 类别中文名（UI 图例直接用） */
export const BLOCK_GROUP_LABELS = Object.freeze({
  stone: '石质建材',
  soil: '泥土与砂石',
  wood: '木头与木制品',
  plant: '植物与植被',
  ore: '矿物与金属',
  wool: '羊毛',
  concrete: '混凝土',
  terracotta: '陶瓦',
  glass: '玻璃',
  nether: '下界',
  end: '末地',
  ocean: '海洋与珊瑚',
  ice: '冰雪与水',
  functional: '功能与红石',
  light: '光源',
  deep_dark: '深暗与幽匿',
});

const STONE = Object.freeze({
  stone: '#7f7f7f',
  smooth_stone: '#a0a0a0',
  cobblestone: '#7a7a7a',
  mossy_cobblestone: '#6c7a5e',
  stone_bricks: '#7d7d7d',
  mossy_stone_bricks: '#6f7a63',
  cracked_stone_bricks: '#767676',
  chiseled_stone_bricks: '#787878',
  granite: '#9a6a5b',
  polished_granite: '#a06e60',
  diorite: '#cfcfcf',
  polished_diorite: '#d4d4d4',
  andesite: '#8a8a8a',
  polished_andesite: '#909090',
  deepslate: '#4f4f52',
  cobbled_deepslate: '#4c4c4e',
  polished_deepslate: '#494b4f',
  deepslate_bricks: '#45474b',
  deepslate_tiles: '#3c3e42',
  tuff: '#6b6b60',
  calcite: '#e0e0dc',
  dripstone_block: '#8b7a6b',
  bedrock: '#565656',
  obsidian: '#15121c',
  crying_obsidian: '#2a1a4a',
  bricks: '#96543c',
  mud_bricks: '#8a7462',
  packed_mud: '#8e7a68',
  mud: '#3c3a3c',
  bone_block: '#e4dfc9',
  prismarine: '#63a297',
  prismarine_bricks: '#63b0a4',
  dark_prismarine: '#355c4f',
  sea_lantern: '#b6cfc9',
  purpur_block: '#a97ba9',
  purpur_pillar: '#ab7fab',
  quartz_block: '#e8e2d8',
  smooth_quartz: '#eae4da',
  quartz_bricks: '#e6e0d6',
  quartz_pillar: '#ece6dc',
  iron_bars: '#9a9a9a',
  chain: '#5a5f66',
  anvil: '#4a4a4a',
  chipped_anvil: '#4a4a4a',
  damaged_anvil: '#4a4a4a',
  lodestone: '#8a8a92',
  stonecutter: '#8e8e8e',
  grindstone: '#7a6f66',
  smithing_table: '#3c3f47',
});

const SOIL = Object.freeze({
  dirt: '#866043',
  coarse_dirt: '#7a5b3c',
  rooted_dirt: '#8a6a4a',
  grass_block: '#6f9c3a',
  podzol: '#6a4a2a',
  mycelium: '#6f5f6f',
  farmland: '#6b4a2a',
  dirt_path: '#9a7d4e',
  sand: '#dbcfa2',
  red_sand: '#b8643a',
  sandstone: '#d9cfa0',
  smooth_sandstone: '#ded4a6',
  cut_sandstone: '#d5c99a',
  chiseled_sandstone: '#d8cea0',
  red_sandstone: '#b86237',
  smooth_red_sandstone: '#bd6a3e',
  cut_red_sandstone: '#b05f36',
  gravel: '#8a8580',
  clay: '#a4a8b8',
  soul_sand: '#4a3a34',
  soul_soil: '#4b3b34',
  suspicious_sand: '#d3c793',
  suspicious_gravel: '#87827d',
});

const WOOD = Object.freeze({
  oak_planks: '#b08b53',
  oak_log: '#6b5334',
  oak_wood: '#6b5334',
  stripped_oak_log: '#b28e57',
  stripped_oak_wood: '#b28e57',
  spruce_planks: '#77573a',
  spruce_log: '#3b2a17',
  spruce_wood: '#3b2a17',
  stripped_spruce_log: '#7a5a36',
  birch_planks: '#d7c185',
  birch_log: '#d7cfc0',
  birch_wood: '#d7cfc0',
  stripped_birch_log: '#cbb98a',
  jungle_planks: '#a97a5a',
  jungle_log: '#55432a',
  jungle_wood: '#55432a',
  stripped_jungle_log: '#ab8558',
  acacia_planks: '#b05d33',
  acacia_log: '#696157',
  acacia_wood: '#696157',
  stripped_acacia_log: '#ad6a3c',
  dark_oak_planks: '#4b3520',
  dark_oak_log: '#3b2a1a',
  dark_oak_wood: '#3b2a1a',
  stripped_dark_oak_log: '#6a4c2a',
  mangrove_planks: '#773932',
  mangrove_log: '#5a3a2a',
  mangrove_wood: '#5a3a2a',
  cherry_planks: '#e2b3ac',
  cherry_log: '#37232a',
  cherry_wood: '#37232a',
  pale_oak_planks: '#c9cfc0',
  pale_oak_log: '#b8b8ae',
  bamboo_planks: '#c2a95a',
  bamboo_block: '#b6a04e',
  bamboo_mosaic: '#c6ad60',
  crimson_planks: '#6a3b52',
  crimson_stem: '#5c2a3c',
  crimson_hyphae: '#5c2a3c',
  warped_planks: '#2f6a6a',
  warped_stem: '#3a4a4a',
  warped_hyphae: '#3a4a4a',
  bookshelf: '#8a6c45',
  chiseled_bookshelf: '#8a6c45',
  crafting_table: '#a1783f',
  cartography_table: '#8f7350',
  fletching_table: '#c2b183',
  smoker: '#6f6157',
  barrel: '#8b6a44',
  chest: '#a0763f',
  trapped_chest: '#a0763f',
  ladder: '#9a7c4e',
  composter: '#9a7a4a',
  lectern: '#a8845a',
  loom: '#a8886a',
  note_block: '#6b4a30',
  jukebox: '#6b4a30',
  scaffolding: '#c8b070',
  target: '#d8c0a0',
  bee_nest: '#c9a44a',
  beehive: '#b08a3e',
  honeycomb_block: '#e0a03a',
});

const PLANT = Object.freeze({
  grass: '#6f9c3a',
  short_grass: '#6f9c3a',
  tall_grass: '#6f9c3a',
  fern: '#5f8a34',
  large_fern: '#5f8a34',
  dead_bush: '#8a6a3a',
  oak_leaves: '#3f7a2e',
  spruce_leaves: '#35502a',
  birch_leaves: '#6a8a3e',
  jungle_leaves: '#2f6b22',
  acacia_leaves: '#5c8a2e',
  dark_oak_leaves: '#2f5a24',
  mangrove_leaves: '#3d6b2e',
  cherry_leaves: '#e8a7bd',
  azalea_leaves: '#5a7a3a',
  flowering_azalea_leaves: '#6f8a45',
  pale_oak_leaves: '#c9cfc0',
  vines: '#3d6b2a',
  glow_lichen: '#7a9a8a',
  lily_pad: '#3f7a2e',
  cactus: '#4f7a2e',
  sugar_cane: '#8fbf6a',
  bamboo: '#8aa83f',
  melon: '#6f9a3a',
  pumpkin: '#c47a1e',
  carved_pumpkin: '#c47a1e',
  jack_o_lantern: '#d9922a',
  hay_block: '#c9a52a',
  wheat: '#c9b05a',
  carrots: '#e07a1e',
  potatoes: '#6a8a3a',
  beetroots: '#8a2a2a',
  melon_stem: '#8aa83f',
  pumpkin_stem: '#8aa83f',
  brown_mushroom_block: '#8a6a4a',
  red_mushroom_block: '#a83a3a',
  mushroom_stem: '#cfc6b8',
  sea_pickle: '#5f8a5a',
  kelp: '#4a7a3a',
  kelp_plant: '#4a7a3a',
  moss_block: '#5a7a3a',
  moss_carpet: '#5a7a3a',
  mangrove_roots: '#6a5a3a',
  muddy_mangrove_roots: '#5f4a32',
  hanging_roots: '#8a7a5a',
  big_dripleaf: '#5a8a3a',
  small_dripleaf: '#6a9a4a',
  spore_blossom: '#c86a9a',
  pink_petals: '#e8a7c0',
  torchflower: '#e8a02a',
  pitcher_plant: '#6a8a5a',
  dandelion: '#f5d43a',
  poppy: '#c8322a',
  blue_orchid: '#2aa8d8',
  allium: '#b47ac8',
  azure_bluet: '#d8d8e0',
  red_tulip: '#c8322a',
  orange_tulip: '#e07a1e',
  white_tulip: '#e8e8e8',
  pink_tulip: '#e8a0c0',
  oxeye_daisy: '#e8e8e0',
  cornflower: '#4a6ad8',
  lily_of_the_valley: '#e8f0e0',
  sunflower: '#f0c020',
  rose_bush: '#c8322a',
  peony: '#e0a0c0',
  lilac: '#c8a0d0',
  oak_sapling: '#4f7a32',
  spruce_sapling: '#3a5a2a',
  birch_sapling: '#6a8a3e',
  jungle_sapling: '#2f6b22',
  acacia_sapling: '#5c8a2e',
  dark_oak_sapling: '#2f5a24',
  cherry_sapling: '#e8a7bd',
  mangrove_propagule: '#4f7a3a',
});

const ORE = Object.freeze({
  coal_ore: '#6b6b6b',
  iron_ore: '#a89a8a',
  copper_ore: '#a8785a',
  gold_ore: '#c8b06a',
  redstone_ore: '#8a3a3a',
  lapis_ore: '#3a5a9a',
  diamond_ore: '#6a9a9a',
  emerald_ore: '#4a9a6a',
  nether_quartz_ore: '#8a6a5a',
  nether_gold_ore: '#9a7a4a',
  ancient_debris: '#6a4a44',
  deepslate_coal_ore: '#4a4a4a',
  deepslate_iron_ore: '#6a625a',
  deepslate_copper_ore: '#6a5a4a',
  deepslate_gold_ore: '#7a6a4a',
  deepslate_redstone_ore: '#5a3a3a',
  deepslate_lapis_ore: '#3a4a6a',
  deepslate_diamond_ore: '#4a6a6a',
  deepslate_emerald_ore: '#3a6a4a',
  coal_block: '#1a1a1a',
  iron_block: '#d8d8d8',
  copper_block: '#c06a4a',
  gold_block: '#f8d84a',
  redstone_block: '#a81a1a',
  lapis_block: '#1a4a9a',
  diamond_block: '#6ae0d8',
  emerald_block: '#2ad85a',
  netherite_block: '#3a3336',
  amethyst_block: '#8a6ac8',
  budding_amethyst: '#9a7ad8',
  raw_iron_block: '#b09070',
  raw_copper_block: '#b07850',
  raw_gold_block: '#d8b040',
  heavy_core: '#5a5a66',
});

const NETHER = Object.freeze({
  netherrack: '#6b2b2b',
  nether_bricks: '#2d1a1d',
  red_nether_bricks: '#450a0a',
  chiseled_nether_bricks: '#31201f',
  cracked_nether_bricks: '#2f1c1e',
  magma_block: '#8e3b1e',
  basalt: '#4a4a52',
  smooth_basalt: '#4f4f56',
  polished_basalt: '#4d4d55',
  blackstone: '#2b2229',
  polished_blackstone: '#35303a',
  polished_blackstone_bricks: '#332e38',
  gilded_blackstone: '#4a3b2c',
  crimson_nylium: '#7a2a34',
  warped_nylium: '#2a6a5a',
  nether_wart_block: '#6a0f0f',
  warped_wart_block: '#1a5a5a',
  shroomlight: '#e0a05a',
  twisting_vines: '#2a8a7a',
  weeping_vines: '#8a2a3a',
  nether_sprouts: '#2a8a7a',
  crimson_roots: '#6a2a3a',
  warped_roots: '#2a6a6a',
  nether_wart: '#7a1a1a',
});

const END = Object.freeze({
  end_stone: '#dbdf9c',
  end_stone_bricks: '#d8dc9a',
  end_portal_frame: '#3a5a4a',
  chorus_plant: '#8a6a8a',
  chorus_flower: '#b09ab0',
  end_rod: '#e8e0d0',
  dragon_egg: '#14121c',
});

const OCEAN = Object.freeze({
  tube_coral_block: '#2a5ad8',
  brain_coral_block: '#c84a8a',
  bubble_coral_block: '#a82ac8',
  fire_coral_block: '#b02a2a',
  horn_coral_block: '#d8c02a',
  dead_tube_coral_block: '#8a8a80',
  dead_brain_coral_block: '#8a8a80',
  dead_bubble_coral_block: '#8a8a80',
  dead_fire_coral_block: '#8a8a80',
  dead_horn_coral_block: '#8a8a80',
  tube_coral: '#2a5ad8',
  brain_coral: '#c84a8a',
  bubble_coral: '#a82ac8',
  fire_coral: '#b02a2a',
  horn_coral: '#d8c02a',
  tube_coral_fan: '#2a5ad8',
  brain_coral_fan: '#c84a8a',
  bubble_coral_fan: '#a82ac8',
  fire_coral_fan: '#b02a2a',
  horn_coral_fan: '#d8c02a',
  sponge: '#c8c840',
  wet_sponge: '#a8b840',
  turtle_egg: '#e8e0c0',
  seagrass: '#3f7a3a',
  tall_seagrass: '#3f7a3a',
});

const ICE = Object.freeze({
  ice: '#a8c8f0',
  packed_ice: '#8fb4e8',
  blue_ice: '#74a8f0',
  frosted_ice: '#b8d4f4',
  snow: '#f4f8f8',
  snow_block: '#f0f8f8',
  powder_snow: '#f4f8f8',
  water: '#3a5ad8',
  bubble_column: '#4a6ae0',
  lava: '#d45a1a',
});

const FUNCTIONAL = Object.freeze({
  furnace: '#6e6e6e',
  blast_furnace: '#5a5a5a',
  dispenser: '#6a6a6a',
  dropper: '#6a6a6a',
  observer: '#5e5e60',
  piston: '#a89070',
  sticky_piston: '#8aa84a',
  piston_head: '#c0a878',
  moving_piston: '#5e5e60',
  hopper: '#4a4a4a',
  cauldron: '#4a4a4a',
  water_cauldron: '#3a5ad8',
  lava_cauldron: '#d45a1a',
  iron_door: '#c8c8c8',
  iron_trapdoor: '#c8c8c8',
  rail: '#8a8a8a',
  powered_rail: '#c8a050',
  detector_rail: '#a85050',
  activator_rail: '#c8a050',
  redstone_lamp: '#6a3a1a',
  redstone_wire: '#b02a2a',
  redstone_torch: '#c84040',
  redstone_repeater: '#9a9a9a',
  redstone_comparator: '#9a9a9a',
  repeater: '#9a9a9a',
  comparator: '#9a9a9a',
  tnt: '#b8302a',
  slime_block: '#6ab84a',
  honey_block: '#e8a02a',
  bell: '#d8a82a',
  respawn_anchor: '#4a2a4a',
  beacon: '#6ad8d8',
  conduit: '#4a8a9a',
  end_portal: '#14121c',
  nether_portal: '#6a2a8a',
  trial_spawner: '#3a4a5a',
  vault: '#5a5a66',
});

const LIGHT = Object.freeze({
  torch: '#f0c040',
  wall_torch: '#f0c040',
  soul_torch: '#4ab0c8',
  soul_wall_torch: '#4ab0c8',
  lantern: '#c8a05a',
  soul_lantern: '#4a8a9a',
  campfire: '#8a5a2a',
  soul_campfire: '#3a7a8a',
  fire: '#e8811e',
  soul_fire: '#3ac8d8',
  glowstone: '#d9b06a',
  ochre_froglight: '#e8d8a0',
  verdant_froglight: '#c0e0b0',
  pearlescent_froglight: '#e8d0e0',
  candle: '#e0d0b0',
});

const DEEP_DARK = Object.freeze({
  sculk: '#0f1a1e',
  sculk_vein: '#12303a',
  sculk_catalyst: '#16303c',
  sculk_sensor: '#12303a',
  sculk_shrieker: '#1a3a44',
  reinforced_deepslate: '#3a3e42',
  echo_shard: '#1a4a5a',
});

// ---------------------------------------------------------------------------
// 派生分组：16 色染色建材由 DYE_SETS 生成，避免手写 64 份易错的重复数据
// ---------------------------------------------------------------------------

function buildDyeGroup(suffix, palette) {
  const out = {};
  for (const color of DYE_COLORS) out[`${color}${suffix}`] = palette[color];
  return Object.freeze(out);
}

/** 把 hex 提亮/压暗，用于陶瓦 → 带釉陶瓦这类同族微差 */
function shiftLightness(hex, delta) {
  const [r, g, b] = hexToRgbTuple(hex);
  const adjust = (v) => Math.round(delta >= 0 ? v + (255 - v) * delta : v * (1 + delta));
  return rgbToHex(adjust(r), adjust(g), adjust(b));
}

function buildGlazedGroup() {
  const out = {};
  for (const color of DYE_COLORS) {
    out[`${color}_glazed_terracotta`] = shiftLightness(DYE_SETS.terracotta[color], 0.24);
  }
  return Object.freeze(out);
}

export const BLOCK_GROUPS = Object.freeze({
  stone: STONE,
  soil: SOIL,
  wood: WOOD,
  plant: PLANT,
  ore: ORE,
  wool: buildDyeGroup('_wool', DYE_SETS.wool),
  concrete: buildDyeGroup('_concrete', DYE_SETS.concrete),
  terracotta: Object.freeze({
    terracotta: '#985e43',
    ...buildDyeGroup('_terracotta', DYE_SETS.terracotta),
    ...buildGlazedGroup(),
  }),
  glass: Object.freeze({
    glass: '#cfe6e6',
    tinted_glass: '#2a2e33',
    ...buildDyeGroup('_stained_glass', DYE_SETS.glass),
  }),
  nether: NETHER,
  end: END,
  ocean: OCEAN,
  ice: ICE,
  functional: FUNCTIONAL,
  light: LIGHT,
  deep_dark: DEEP_DARK,
});

// ---------------------------------------------------------------------------
// 压平：名称 → hex，名称 → 类别
// ---------------------------------------------------------------------------

function flattenGroups(groups) {
  const colors = Object.create(null);
  const category = Object.create(null);
  for (const [group, entries] of Object.entries(groups)) {
    for (const [name, hex] of Object.entries(entries)) {
      if (colors[name] !== undefined) continue;  // 同一方块只保留首次登记，保证结果稳定
      colors[name] = hex;
      category[name] = group;
    }
  }
  return { colors, category };
}

const FLAT = flattenGroups(BLOCK_GROUPS);

/** 扁平色表：方块名（无命名空间）→ #rrggbb */
export const BLOCK_COLORS = Object.freeze(FLAT.colors);

/** 方块名 → 类别 id */
export const BLOCK_CATEGORY = Object.freeze(FLAT.category);

/** 收录的方块数量（关于页/自检可用） */
export const BLOCK_COLOR_COUNT = Object.keys(BLOCK_COLORS).length;

// ---------------------------------------------------------------------------
// 名称归一化
// ---------------------------------------------------------------------------

/**
 * 归一化方块名：去掉命名空间与方块状态，统一小写。
 * `minecraft:oak_stairs[facing=north]` → `oak_stairs`
 * @param {string} name
 * @returns {string}
 */
export function blockKey(name) {
  if (typeof name !== 'string') return '';
  let s = name.trim().toLowerCase();
  if (!s) return '';
  const colon = s.indexOf(':');
  if (colon >= 0) s = s.slice(colon + 1);
  const bracket = s.indexOf('[');
  if (bracket >= 0) s = s.slice(0, bracket);
  return s.trim();
}

/**
 * 是否空气类方块（含结构空位、屏障、光源方块 —— 原版里它们都不可见）。
 * @param {string} name
 * @returns {boolean}
 */
export function isAirBlock(name) {
  const key = blockKey(name);
  return key === '' || AIR_KEYS.has(key);
}

// ---------------------------------------------------------------------------
// 颜色工具
// ---------------------------------------------------------------------------

/** @returns {[number, number, number]} */
function hexToRgbTuple(hex) {
  let h = String(hex).trim().replace(/^#/, '');
  if (h.length === 3) h = h[0] + h[0] + h[1] + h[1] + h[2] + h[2];
  if (h.length > 6) h = h.slice(0, 6);
  const n = Number.parseInt(h, 16);
  if (!Number.isFinite(n)) return [128, 128, 128];
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255];
}

function rgbToHex(r, g, b) {
  const c = (v) => Math.max(0, Math.min(255, Math.round(v))).toString(16).padStart(2, '0');
  return `#${c(r)}${c(g)}${c(b)}`;
}

/** 线性插值混色：t=0 取 a，t=1 取 b */
function mixHex(a, b, t) {
  const ca = hexToRgbTuple(a);
  const cb = hexToRgbTuple(b);
  return rgbToHex(
    ca[0] + (cb[0] - ca[0]) * t,
    ca[1] + (cb[1] - ca[1]) * t,
    ca[2] + (cb[2] - ca[2]) * t,
  );
}

/** HSL → hex（h 0..360，s/l 0..1） */
function hslToHex(h, s, l) {
  const c = (1 - Math.abs(2 * l - 1)) * s;
  const hp = ((((h % 360) + 360) % 360) / 60);
  const x = c * (1 - Math.abs((hp % 2) - 1));
  let r = 0;
  let g = 0;
  let b = 0;
  if (hp < 1) { r = c; g = x; } else if (hp < 2) { r = x; g = c; } else if (hp < 3) { g = c; b = x; } else if (hp < 4) { g = x; b = c; } else if (hp < 5) { r = x; b = c; } else { r = c; b = x; }
  const m = l - c / 2;
  return rgbToHex((r + m) * 255, (g + m) * 255, (b + m) * 255);
}

/** FNV-1a 32 位：稳定且分布均匀，不用 Math.random 以保证同名同色 */
function hash32(str) {
  let h = 0x811c9dc5;
  for (let i = 0; i < str.length; i++) {
    h ^= str.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** 未知方块：按名称 hash 生成柔和色（中低饱和 + 中高明度，避免一片死灰） */
function hashColor(key) {
  const h = hash32(key || 'unknown');
  const hue = h % 360;
  const sat = 0.34 + (((h >>> 9) % 26) / 100);      // 0.34 ~ 0.59
  const light = 0.44 + (((h >>> 17) % 20) / 100);   // 0.44 ~ 0.63
  return hslToHex(hue, sat, light);
}

// ---------------------------------------------------------------------------
// 推断规则
// ---------------------------------------------------------------------------

/** 木头系列基色：`_planks` / `_log` / `_leaves` 等后缀推断用 */
const WOOD_PREFIX = Object.freeze({
  oak: '#b08b53',
  spruce: '#77573a',
  birch: '#d7c185',
  jungle: '#a97a5a',
  acacia: '#b05d33',
  dark_oak: '#4b3520',
  mangrove: '#773932',
  cherry: '#e2b3ac',
  bamboo: '#c2a95a',
  crimson: '#6a3b52',
  warped: '#2f6a6a',
  pale_oak: '#c9cfc0',
});

const BARK_PREFIX = Object.freeze({
  oak: '#6b5334',
  spruce: '#3b2a17',
  birch: '#d7cfc0',
  jungle: '#55432a',
  acacia: '#696157',
  dark_oak: '#3b2a1a',
  mangrove: '#5a3a2a',
  cherry: '#37232a',
  bamboo: '#b6a04e',
  crimson: '#5c2a3c',
  warped: '#3a4a4a',
  pale_oak: '#b8b8ae',
});

const LEAF_PREFIX = Object.freeze({
  oak: '#3f7a2e',
  spruce: '#35502a',
  birch: '#6a8a3e',
  jungle: '#2f6b22',
  acacia: '#5c8a2e',
  dark_oak: '#2f5a24',
  mangrove: '#3d6b2e',
  cherry: '#e8a7bd',
  azalea: '#5a7a3a',
  pale_oak: '#c9cfc0',
});

/** 矿物名 → 主色，用于 `_ore` 后缀 */
const MINERAL = Object.freeze({
  coal: '#2a2a2a',
  iron: '#d8c0a8',
  copper: '#c06a4a',
  gold: '#f8d84a',
  redstone: '#c81a1a',
  lapis: '#2a4ad8',
  diamond: '#6ae0d8',
  emerald: '#2ad85a',
  quartz: '#e8e2d8',
  ancient_debris: '#6a4a44',
  nether_gold: '#f0c040',
  nether_quartz: '#e8e2d8',
  amethyst: '#8a6ac8',
});

/** 形状后缀：切掉后拿基础方块名查表（`oak_stairs` → `oak` → `oak_planks`） */
const SHAPE_SUFFIXES = [
  '_wall_hanging_sign', '_hanging_sign', '_wall_sign', '_wall_banner', '_wall_torch',
  '_pressure_plate', '_fence_gate', '_trapdoor', '_stairs', '_button', '_carpet',
  '_sign', '_slab', '_wall', '_fence', '_door', '_pane', '_bars', '_gate', '_bed',
  '_banner', '_candle_cake', '_candle', '_torch', '_lantern', '_chain', '_pot',
  '_skull', '_head', '_anvil', '_bulb',
].sort((a, b) => b.length - a.length);

/** 材质后缀规则（按后缀长度降序匹配，长后缀优先） */
const MATERIAL_RULES = [
  ['_glazed_terracotta', (p) => DYE_SETS.terracotta[p] && shiftLightness(DYE_SETS.terracotta[p], 0.24)],
  ['_concrete_powder', (p) => DYE_SETS.concrete[p] && mixHex(DYE_SETS.concrete[p], '#ffffff', 0.16)],
  ['_stained_glass_pane', (p) => DYE_SETS.glass[p]],
  ['_stained_glass', (p) => DYE_SETS.glass[p]],
  ['_concrete', (p) => DYE_SETS.concrete[p]],
  ['_terracotta', (p) => DYE_SETS.terracotta[p]],
  ['_shulker_box', (p) => DYE_SETS.wool[p]],
  ['_planks', (p) => WOOD_PREFIX[p]],
  ['_leaves', (p) => LEAF_PREFIX[p]],
  ['_sapling', (p) => LEAF_PREFIX[p] && mixHex(LEAF_PREFIX[p], '#3f7a2e', 0.35)],
  ['_wool', (p) => DYE_SETS.wool[p] || DYE_SETS.wool.white],
  ['_carpet', (p) => DYE_SETS.wool[p] || DYE_SETS.wool.white],
  ['_hyphae', (p) => BARK_PREFIX[p]],
  ['_stem', (p) => BARK_PREFIX[p]],
  ['_wood', (p) => BARK_PREFIX[p]],
  ['_log', (p) => BARK_PREFIX[p]],
  ['_ore', (p) => (MINERAL[p] ? mixHex('#7f7f7f', MINERAL[p], 0.55) : mixHex('#7f7f7f', hashColor(p), 0.4))],
  ['_bricks', (p) => (p.includes('stone') || p === 'deepslate' ? '#6f6f6f' : '#96543c')],
  ['_brick', (p) => (p.includes('stone') ? '#6f6f6f' : '#96543c')],
  ['_glass', () => '#cfe6e6'],
  ['_block', (p) => lookupExact(p) || (MINERAL[p] ? mixHex('#5a5a5a', MINERAL[p], 0.6) : null)],
].sort((a, b) => b[0].length - a[0].length);

/** 材质后缀 → 类别 id，供 blockCategory 归类 */
const MATERIAL_CATEGORY = Object.freeze({
  _wool: 'wool',
  _carpet: 'wool',
  _concrete: 'concrete',
  _concrete_powder: 'concrete',
  _terracotta: 'terracotta',
  _glazed_terracotta: 'terracotta',
  _stained_glass: 'glass',
  _stained_glass_pane: 'glass',
  _glass: 'glass',
  _planks: 'wood',
  _log: 'wood',
  _wood: 'wood',
  _stem: 'wood',
  _hyphae: 'wood',
  _leaves: 'plant',
  _sapling: 'plant',
  _ore: 'ore',
});

/** 基础名的候选展开后缀：`oak` → oak_planks / oak_log / oak_wood … */
const VARIANT_SUFFIXES = Object.freeze([
  '', 's', '_planks', '_block', '_bricks', '_brick', '_wool', '_concrete',
  '_terracotta', '_stained_glass', '_glass', '_log', '_wood', '_leaves', '_stem',
]);

function lookupExact(key) {
  return key && BLOCK_COLORS[key] ? BLOCK_COLORS[key] : null;
}

function lookupWithVariants(base) {
  if (!base) return null;
  for (const suffix of VARIANT_SUFFIXES) {
    const hit = BLOCK_COLORS[base + suffix];
    if (hit) return hit;
  }
  return null;
}

function categoryWithVariants(base) {
  if (!base) return null;
  for (const suffix of VARIANT_SUFFIXES) {
    const hit = BLOCK_CATEGORY[base + suffix];
    if (hit) return hit;
  }
  return null;
}

function matchShapeSuffix(key) {
  for (const s of SHAPE_SUFFIXES) {
    if (key.length > s.length && key.endsWith(s)) return s;
  }
  return '';
}

function inferByMaterial(key) {
  for (const [suffix, fn] of MATERIAL_RULES) {
    if (key.length > suffix.length && key.endsWith(suffix)) {
      const hit = fn(key.slice(0, -suffix.length));
      if (hit) return hit;
    }
  }
  return null;
}

/** 名称带染料前缀时，把基础色往该色相拉（`magenta_candle`、`lime_bed`） */
function tintByDyePrefix(key) {
  const us = key.indexOf('_');
  if (us <= 0) return null;
  const dye = DYE[key.slice(0, us)];
  if (!dye) return null;
  const rest = key.slice(us + 1);
  const base = lookupWithVariants(rest) || inferByMaterial(rest) || hashColor(rest);
  return mixHex(base, dye, 0.62);
}

/**
 * 名称 → hex。解析顺序：
 *   精确表 → 形状后缀剥离 → 材质后缀 → 染料前缀 → hash 兜底
 */
function resolveHex(key) {
  if (!key) return '#808080';
  const exact = BLOCK_COLORS[key];
  if (exact) return exact;

  const shape = matchShapeSuffix(key);
  if (shape) {
    const base = key.slice(0, -shape.length);
    const hit = lookupWithVariants(base) || inferByMaterial(base);
    if (hit) return hit;
  }

  const material = inferByMaterial(key);
  if (material) return material;

  const tinted = tintByDyePrefix(key);
  if (tinted) return tinted;

  return hashColor(key);
}

// ---------------------------------------------------------------------------
// 对外 API
// ---------------------------------------------------------------------------

/** 解析缓存：mesher 按调色板逐项调用，重复名称很多 */
const CACHE = new Map();
const CACHE_LIMIT = 4096;

function resolveRgb(key) {
  let rgb = CACHE.get(key);
  if (rgb) return rgb;
  rgb = hexToRgbTuple(resolveHex(key));
  if (CACHE.size >= CACHE_LIMIT) CACHE.clear();  // 大工程可能出现上千种状态名，简单清空即可
  CACHE.set(key, rgb);
  return rgb;
}

/**
 * 方块 → RGB。
 * @param {string} name 允许带命名空间与方块状态，如 `minecraft:oak_stairs[facing=north]`
 * @returns {[number, number, number]} 0-255 整数三元组（每次返回新数组，调用方可随意修改）
 */
export function getBlockColor(name) {
  const [r, g, b] = resolveRgb(blockKey(name));
  return [r, g, b];
}

/**
 * 方块 → 颜色，支持多种输出格式。
 * @param {string} name
 * @param {'rgb'|'hex'|'css'|'float'} [format='rgb']
 *   - rgb: [r,g,b]（0-255）
 *   - hex: '#rrggbb'
 *   - css: 'rgb(r, g, b)'
 *   - float: [r,g,b]（0-1，可直接作为 WebGL 顶点色）
 * @returns {[number, number, number]|string}
 */
export function colorForBlock(name, format = 'rgb') {
  const [r, g, b] = getBlockColor(name);
  switch (format) {
    case 'hex': return rgbToHex(r, g, b);
    case 'css': return `rgb(${r}, ${g}, ${b})`;
    case 'float': return [r / 255, g / 255, b / 255];
    case 'rgb': return [r, g, b];
    default: throw new TypeError(`colorForBlock: 不支持的颜色格式 "${format}"`);
  }
}

/**
 * 方块所属类别（用于图例分组统计）。
 * @param {string} name
 * @returns {string} 类别 id，未收录返回 'unknown'
 */
export function blockCategory(name) {
  const key = blockKey(name);
  if (!key) return 'unknown';
  if (BLOCK_CATEGORY[key]) return BLOCK_CATEGORY[key];

  // 形状物（楼梯/台阶/栅栏…）跟随基础方块
  const shape = matchShapeSuffix(key);
  const base = shape ? key.slice(0, -shape.length) : key;
  if (BLOCK_CATEGORY[base]) return BLOCK_CATEGORY[base];

  // `oak` 这类只有材质名的缩写，展开成 oak_planks / oak_log 再查
  const fromVariants = categoryWithVariants(base) || (base !== key ? categoryWithVariants(key) : null);
  if (fromVariants) return fromVariants;

  for (const [suffix] of MATERIAL_RULES) {
    if (base.length > suffix.length && base.endsWith(suffix)) {
      const prefix = base.slice(0, -suffix.length);
      if (DYE_SETS.wool[prefix]) return MATERIAL_CATEGORY[suffix];
      const known = lookupWithVariants(prefix);
      if (!known) return 'unknown';
      // 派生出的方块继承来源方块的类别
      const source = Object.keys(BLOCK_COLORS).find((k) => BLOCK_COLORS[k] === known);
      return (source && BLOCK_CATEGORY[source]) || MATERIAL_CATEGORY[suffix] || 'unknown';
    }
  }
  return 'unknown';
}

export default {
  getBlockColor,
  colorForBlock,
  blockCategory,
  blockKey,
  isAirBlock,
  BLOCK_COLORS,
  BLOCK_CATEGORY,
  BLOCK_GROUPS,
  BLOCK_GROUP_LABELS,
  BLOCK_COLOR_COUNT,
};
