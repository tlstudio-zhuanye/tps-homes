// @module viewer/render/texture-atlas
// @depends core/log
//
// 把多张贴图拼成一张图集，让着色器一次采样就能画出所有方块（WebGL 里换纹理比画三角面还贵）。
//
// 为什么这么实现：
//   · 尺寸只取 2 的幂（16…4096）：WebGL1 的 NPOT 纹理不能生成 mipmap，
//     方块图集一旦关掉 mipmap，远处的整片地形会剧烈闪烁；
//   · 每格 = 贴图本体 + 四周 padding，padding 里填的是本体最外一像素的拉伸。
//     显卡做双线性/mipmap 采样时一定会跨到隔壁格，不填 gutter 就会在方块边缘
//     看到邻居贴图的颜色（渗色），斜视角下尤其明显；
//   · 起步尺寸按 sqrt(n) 估，装不下才翻倍：512 张贴图落在 512×512 而不是一上来就 4096×4096，
//     省显存，也省生成 mipmap 的时间；
//   · 直接写 ImageData 像素而不是 drawImage 缩放：像素风贴图必须 NEAREST，
//     而且这样「拷原始像素」和「画占位色块」两条路径行为完全一致，不会因为浏览器
//     实现差异出现 1 像素错位。
//
// 坐标系：uv 是**图片像素坐标**（v 向下，原点在左上角），与
// viewer/render/scene.js 的 UNPACK_FLIP_Y_WEBGL=false 一致。
// 接 viewer/voxel/mesher.js 时请用 createMesherAdapter()，它负责 v 轴翻转，原因见该函数注释。

import { log } from '../../core/log.js';

const alog = log.child('viewer/atlas');

/* ============================================================================
 * §1 常量
 * ========================================================================== */

/** 图集边长上限。4096 是 WebGL2 保证能给出的最小值，再大就可能超出设备能力 */
export const MAX_ATLAS_SIZE = 4096;
export const MIN_ATLAS_SIZE = 16;
export const DEFAULT_TILE_SIZE = 32;
export const DEFAULT_PADDING = 2;
/** gutter 底色：纯色不透明，比透明色更安全 —— 有些驱动会把透明像素的 RGB 也参与 mipmap 平均 */
export const DEFAULT_BACKGROUND = '#808080';

const TILE_SIZE_MIN = 4;
const TILE_SIZE_MAX = 2048;

/** 占位色：贴图缺失时用，按名字 hash 取，保证同一个方块每次会话颜色一致 */
const PLACEHOLDER_COLORS = Object.freeze([
  '#8b8b8b', '#7a5c3e', '#5d8a3c', '#a8a8a8', '#c8b06a', '#6f6f6f',
  '#4a6fa5', '#a5573c', '#7d5ea8', '#3f8f7a', '#b06a9a', '#5a5a5a',
]);

/* ============================================================================
 * §2 工具
 * ========================================================================== */

function isPot(n) {
  return Number.isInteger(n) && n > 0 && (n & (n - 1)) === 0;
}

function nextPot(n) {
  let size = MIN_ATLAS_SIZE;
  while (size < n && size < MAX_ATLAS_SIZE) size *= 2;
  return size;
}

function clampInt(value, fallback, min, max) {
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, Math.trunc(n)));
}

/** FNV-1a 32 位：稳定且分布均匀，不用 Math.random 才能保证同名同色 */
function hash32(str) {
  let h = 0x811c9dc5;
  const s = String(str);
  for (let i = 0; i < s.length; i++) {
    h ^= s.charCodeAt(i);
    h = Math.imul(h, 0x01000193);
  }
  return h >>> 0;
}

/** 贴图缺失时的占位色 */
export function placeholderColor(key) {
  return PLACEHOLDER_COLORS[hash32(key) % PLACEHOLDER_COLORS.length];
}

/**
 * 解析颜色：`#rgb` / `#rrggbb` / `#rrggbbaa` / `rgb(r,g,b)` / `[r,g,b,a]`。
 * 解析不了退回中灰，绝不让一张坏色值把整张图集搞黑。
 * @param {string|number[]} value
 * @returns {[number, number, number, number]}
 */
export function parseColor(value) {
  if (Array.isArray(value) && value.length >= 3) {
    return [
      clampInt(value[0], 128, 0, 255),
      clampInt(value[1], 128, 0, 255),
      clampInt(value[2], 128, 0, 255),
      value.length >= 4 ? clampInt(value[3], 255, 0, 255) : 255,
    ];
  }
  const s = String(value == null ? '' : value).trim();
  const fn = /^rgba?\(\s*([\d.]+)\s*,\s*([\d.]+)\s*,\s*([\d.]+)\s*(?:,\s*([\d.]+)\s*)?\)$/i.exec(s);
  if (fn) {
    return [
      clampInt(fn[1], 128, 0, 255),
      clampInt(fn[2], 128, 0, 255),
      clampInt(fn[3], 128, 0, 255),
      fn[4] === undefined ? 255 : clampInt(Number(fn[4]) * 255, 255, 0, 255),
    ];
  }
  let h = s.replace(/^#/, '');
  if (h.length === 3 || h.length === 4) h = h.split('').map((c) => c + c).join('');
  if (h.length !== 6 && h.length !== 8) return [128, 128, 128, 255];
  const n = Number.parseInt(h.slice(0, 6), 16);
  if (!Number.isFinite(n)) return [128, 128, 128, 255];
  const alpha = h.length === 8 ? Number.parseInt(h.slice(6, 8), 16) : 255;
  return [(n >> 16) & 255, (n >> 8) & 255, n & 255, Number.isFinite(alpha) ? alpha : 255];
}

/**
 * 归一化一个条目。bitmap/source 可以是 ImageBitmap / HTMLImageElement / canvas / ImageData；
 * 也可以是 URL 字符串（交给浏览器解码，drawImage 能吃）。
 * @param {object|string} entry
 * @returns {{key:string, source:any, fill:[number,number,number,number]}|null} 键名不合法时返回 null
 */
export function normalizeEntry(entry) {
  if (!entry) return null;
  if (typeof entry === 'string') {
    const key = entry.trim();
    return key ? { key, source: null, fill: parseColor(placeholderColor(key)) } : null;
  }
  const rawKey = entry.key === undefined ? entry.name : entry.key;
  const key = typeof rawKey === 'string' ? rawKey.trim() : '';
  if (!key) return null;
  const source = entry.bitmap || entry.source || entry.image || entry.url || null;
  const fill = entry.missing || !source
    ? parseColor(entry.color || placeholderColor(key))
    : parseColor('#00000000');
  return { key, source, fill };
}

/** 贴图来源的像素尺寸；未解码完成（width=0）时返回 null */
function sourceSize(source) {
  if (!source) return null;
  if (typeof ImageData !== 'undefined' && source instanceof ImageData) {
    return { width: source.width, height: source.height };
  }
  const w = Math.floor(Number(source.width || source.naturalWidth || source.videoWidth || 0));
  const h = Math.floor(Number(source.height || source.naturalHeight || source.videoHeight || 0));
  return w > 0 && h > 0 ? { width: w, height: h } : null;
}

/**
 * 取绘制用的源矩形。原版动态贴图是「多帧竖排」（water_still 是 16×512），
 * 预览只要第一帧，否则 32 帧挤进一格会糊成一片。
 */
function sourceRectFor(source, size) {
  const { width, height } = size;
  if (height > width && height % width === 0) return { x: 0, y: 0, w: width, h: width };
  return { x: 0, y: 0, w: width, h: height };
}

/** 建离屏画布：主线程用 <canvas>，Worker 里退 OffscreenCanvas */
function createCanvas(width, height) {
  if (typeof document !== 'undefined' && typeof document.createElement === 'function') {
    const canvas = document.createElement('canvas');
    canvas.width = width;
    canvas.height = height;
    return canvas;
  }
  if (typeof OffscreenCanvas === 'function') return new OffscreenCanvas(width, height);
  throw new Error('当前环境不能创建画布（既没有 document 也没有 OffscreenCanvas）');
}

function get2d(canvas) {
  const ctx = canvas.getContext('2d', { alpha: true });
  if (!ctx) throw new Error('无法获取 2D 画布上下文，图集构建中止');
  return ctx;
}

/* ============================================================================
 * §3 AtlasBuilder
 * ========================================================================== */

const DEFAULT_MAX_SIZE = 2048;

/**
 * 图集构建器（可增量添加）。
 *
 * 尺寸模型（单位都是像素）：
 *   cell    = tileSize + padding * 2   每格占的像素
 *   本体     = tileSize × tileSize     贴图缩放到这么大（16→32 正好 2 倍，像素不会被拉歪）
 *   gutter   = padding                 本体四周的边缘外扩，防渗色
 *
 * pack() 只反映「当前已添加的条目」；add() 之后重新 pack() 一定能拿到包含新条目的图集。
 */
export class AtlasBuilder {
  /** @param {{tileSize?:number, padding?:number, maxSize?:number, background?:string, sort?:boolean}} [options] */
  constructor(options = {}) {
    this.tileSize = clampInt(options.tileSize, DEFAULT_TILE_SIZE, TILE_SIZE_MIN, TILE_SIZE_MAX);
    // gutter 不能超过本体一半，否则图集里全是拉边出来的糊色
    this.padding = clampInt(options.padding, DEFAULT_PADDING, 0, Math.floor(this.tileSize / 2));
    this.maxSize = this._clampMaxSize(options.maxSize);
    this.background = options.background === undefined ? DEFAULT_BACKGROUND : options.background;
    this.sort = options.sort !== false;
    this.cell = this.tileSize + this.padding * 2;

    /** @type {Map<string, {key:string, source:any, fill:[number,number,number,number], smoothing:boolean}>} */
    this._entries = new Map();
    /** @type {string[]} 因容量不足被丢掉的 key，pack() 时一次性汇报，避免刷屏 */
    this._dropped = [];
    this._cols = 0;
    this._rows = 0;
    this._atlasSize = 0;
  }

  /* ---------------------------------------------------------------- 状态 */

  get size() { return this._entries.size; }

  /** 当前布局下最多能放多少张 */
  get capacity() {
    const layout = this._layoutFor(Math.max(1, this.size));
    return layout ? layout.cols * layout.rows : 0;
  }

  /** 上一次 pack() 的边长；没打包过是 0 */
  get atlasSize() { return this._atlasSize; }

  get keys() { return Array.from(this._entries.keys()); }

  has(key) { return this._entries.has(String(key)); }

  /* ---------------------------------------------------------------- 增删 */

  /**
   * 添加或覆盖一个条目。同一 key 重复添加只换内容，不占新槽位。
   * @param {{key?:string, name?:string, bitmap?:any, source?:any, url?:any, color?:any, missing?:boolean}|string} entry
   * @param {any} [bitmap] entry 传字符串时，这里给像素来源
   * @returns {AtlasBuilder}
   */
  add(entry, bitmap) {
    const normalized = normalizeEntry(
      bitmap !== undefined && typeof entry === 'string' ? { key: entry, bitmap } : entry,
    );
    if (!normalized) return this;

    const size = sourceSize(normalized.source);
    const smoothing = size ? this._needsSmoothing(size) : false;

    const existing = this._entries.get(normalized.key);
    if (existing) {
      existing.source = normalized.source;
      existing.fill = normalized.fill;
      existing.smoothing = smoothing;
      return this;
    }

    if (!this._layoutFor(this.size + 1)) {
      // 逐条 warn 会把控制台刷爆（大材质包一次能超几百条），只记下来，pack() 时统一汇报
      if (this._dropped.length === 0) {
        alog.warn(`图集容量不足（上限 ${this.maxSize}×${this.maxSize}），超出的贴图会被忽略并计入 missing`);
      }
      this._dropped.push(normalized.key);
      return this;
    }
    this._entries.set(normalized.key, { ...normalized, smoothing });
    return this;
  }

  /**
   * 批量添加；单个条目非法只是跳过，不影响其余条目。
   * @param {Array<object|string>} entries
   * @returns {AtlasBuilder}
   */
  addAll(entries) {
    if (!entries) return this;
    const list = Array.isArray(entries) ? entries : Array.from(entries);
    for (const entry of list) this.add(entry);
    return this;
  }

  /** 删除一个条目（其余条目下次 pack 时重新排位） */
  remove(key) {
    const removed = this._entries.delete(String(key));
    if (removed) this._atlasSize = 0;
    return removed;
  }

  clear() {
    this._entries.clear();
    this._dropped.length = 0;
    this._cols = 0;
    this._rows = 0;
    this._atlasSize = 0;
    return this;
  }

  /**
   * 改尺寸参数。已添加的条目保留，下次 pack() 用新参数重排。
   * @param {{tileSize?:number, padding?:number, maxSize?:number, background?:string, sort?:boolean}} patch
   */
  configure(patch = {}) {
    if (patch.tileSize !== undefined) this.tileSize = clampInt(patch.tileSize, this.tileSize, TILE_SIZE_MIN, TILE_SIZE_MAX);
    if (patch.padding !== undefined) this.padding = clampInt(patch.padding, this.padding, 0, Math.floor(this.tileSize / 2));
    if (patch.maxSize !== undefined) this.maxSize = this._clampMaxSize(patch.maxSize);
    if (patch.background !== undefined) this.background = patch.background;
    if (patch.sort !== undefined) this.sort = patch.sort !== false;
    this.cell = this.tileSize + this.padding * 2;
    this._atlasSize = 0;
    return this;
  }

  /* ---------------------------------------------------------------- 打包 */

  /**
   * 拼装图集。
   * @param {{onProgress?:(p:{done:number,total:number,ratio:number,key:string})=>void}} [options]
   * @returns {{
   *   canvas: HTMLCanvasElement|OffscreenCanvas,
   *   uv: Map<string,[number,number,number,number]>,
   *   slots: Map<string,number>,
   *   size: number, cols: number, rows: number, capacity: number,
   *   tileSize: number, cell: number, padding: number,
   *   drawn: number, missing: string[], dropped: string[], mipLevels: number,
   *   index: (key:string)=>number,
   *   uvAt: (key:string)=>([number,number,number,number]|null)
   * }}
   */
  pack(options = {}) {
    const entries = Array.from(this._entries.values());
    const total = entries.length;
    const layout = this._layoutFor(Math.max(1, total));
    if (!layout) {
      throw new RangeError(
        `图集容量不足：${total} 张贴图放不进 ${this.maxSize}×${this.maxSize}（每格 ${this.cell}px）`,
      );
    }

    const { size, cols, rows } = layout;
    const cell = this.cell;
    const tileSize = this.tileSize;
    const padding = this.padding;

    const canvas = createCanvas(size, size);
    const ctx = get2d(canvas);

    ctx.imageSmoothingEnabled = false;
    ctx.globalAlpha = 1;
    ctx.fillStyle = this.background;
    ctx.fillRect(0, 0, size, size);

    // 排序后再排位：同一份投影每次拿到的槽位号都一样，图集可以按内容缓存
    const ordered = this.sort
      ? entries.slice().sort((a, b) => (a.key < b.key ? -1 : a.key > b.key ? 1 : 0))
      : entries;

    /** @type {Map<string,[number,number,number,number]>} */
    const uv = new Map();
    const slots = new Map();
    const missing = [];
    let drawn = 0;

    const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;

    for (let i = 0; i < ordered.length; i++) {
      const entry = ordered[i];
      const slotX = i % cols;
      const slotY = Math.floor(i / cols);
      const cellX = slotX * cell;
      const cellY = slotY * cell;
      const x = cellX + padding;
      const y = cellY + padding;

      slots.set(entry.key, i);

      let painted = false;
      if (entry.source) {
        try {
          painted = this._paintTile(ctx, entry, x, y, tileSize, padding);
        } catch (err) {
          alog.warn(`贴图 ${entry.key} 绘制失败，已用占位色代替`, {
            message: err && err.message ? err.message : String(err),
          });
          painted = false;
        }
      }
      if (!painted) {
        // 缺图的格子也要占位：否则槽位号会整体前移，已算好的 UV 全部错位
        this._fillSolid(ctx, x, y, tileSize, tileSize, entry.fill);
        missing.push(entry.key);
      } else {
        drawn += 1;
      }

      uv.set(entry.key, [
        x / size,
        y / size,
        (x + tileSize) / size,
        (y + tileSize) / size,
      ]);

      if (onProgress) {
        try {
          onProgress({ done: i + 1, total: ordered.length, ratio: ordered.length ? (i + 1) / ordered.length : 1, key: entry.key });
        } catch (err) {
          alog.warn('图集进度回调抛错，已忽略', { message: err && err.message ? err.message : String(err) });
        }
      }
    }

    this._atlasSize = size;
    this._cols = cols;
    this._rows = rows;

    const dropped = this._dropped.slice();
    this._dropped.length = 0;
    if (dropped.length > 0) {
      alog.warn(`有 ${dropped.length} 张贴图因图集容量不足未装入（已计入 missing），渲染端会退回顶点色`, {
        sample: dropped.slice(0, 8),
      });
    }

    return {
      canvas,
      uv,
      slots,
      size,
      cols,
      rows,
      capacity: cols * rows,
      tileSize,
      cell,
      padding,
      drawn,
      missing,
      dropped,
      mipLevels: this._mipLevelsFor(size),
      index: (key) => {
        const slot = slots.get(String(key));
        return slot === undefined ? -1 : slot;
      },
      uvAt: (key) => uv.get(String(key)) || null,
    };
  }

  /* ---------------------------------------------------------------- 内部 */

  /**
   * 画一格：本体 + 四周拉边。
   * 拉边取的是**源图**最外一像素而不是画布上已画好的像素：
   * 一来避免 canvas 自绘（部分浏览器对超大 canvas 自绘有性能陷阱），
   * 二来缩放路径（高清材质包/动态贴图）下也能拉到真正的边缘色。
   * @returns {boolean} 是否真的画上了内容
   */
  _paintTile(ctx, entry, x, y, tileSize, padding) {
    const size = sourceSize(entry.source);
    if (!size) return false;
    const rect = sourceRectFor(entry.source, size);

    ctx.imageSmoothingEnabled = entry.smoothing;
    ctx.drawImage(entry.source, rect.x, rect.y, rect.w, rect.h, x, y, tileSize, tileSize);
    if (padding <= 0) return true;

    // 拉伸 1 像素时必须关掉插值，否则 gutter 会和本体边缘对不上，反而出现一圈亮边
    ctx.imageSmoothingEnabled = false;
    const right = x + tileSize;
    const bottom = y + tileSize;
    const sw = rect.w;
    const sh = rect.h;
    const sx = rect.x;
    const sy = rect.y;

    // 上下两条
    ctx.drawImage(entry.source, sx, sy, sw, 1, x, y - padding, tileSize, padding);
    ctx.drawImage(entry.source, sx, sy + sh - 1, sw, 1, x, bottom, tileSize, padding);
    // 左右两条
    ctx.drawImage(entry.source, sx, sy, 1, sh, x - padding, y, padding, tileSize);
    ctx.drawImage(entry.source, sx + sw - 1, sy, 1, sh, right, y, padding, tileSize);
    // 四角：用角上那一个像素铺满，避免 gutter 在拐角处留下底色
    ctx.drawImage(entry.source, sx, sy, 1, 1, x - padding, y - padding, padding, padding);
    ctx.drawImage(entry.source, sx + sw - 1, sy, 1, 1, right, y - padding, padding, padding);
    ctx.drawImage(entry.source, sx, sy + sh - 1, 1, 1, x - padding, bottom, padding, padding);
    ctx.drawImage(entry.source, sx + sw - 1, sy + sh - 1, 1, 1, right, bottom, padding, padding);
    return true;
  }

  _fillSolid(ctx, x, y, w, h, color) {
    if (w <= 0 || h <= 0) return;
    ctx.fillStyle = `rgba(${color[0]},${color[1]},${color[2]},${color[3] / 255})`;
    ctx.fillRect(x, y, w, h);
  }

  /** 高清/非整数倍缩放的贴图要开插值，否则缩小时会丢掉细节 */
  _needsSmoothing({ width, height }) {
    const maxSide = Math.max(width, height);
    const minSide = Math.min(width, height);
    if (maxSide <= this.tileSize) return false;
    // 多帧竖排动画贴图：只取第一帧，仍按像素风处理
    if (height > width && height % width === 0) return false;
    return maxSide > this.tileSize || maxSide > minSide * 2;
  }

  /**
   * 算图集边长与网格。只返回正方形网格：canvas 是 size×size，
   * 行数必须能被 size 容纳，所以装不下就直接换更大边长。
   * @param {number} count
   * @returns {{size:number, cols:number, rows:number}|null} 超出 maxSize 时返回 null
   */
  _layoutFor(count) {
    const n = Math.max(1, Math.trunc(count) || 1);
    const cell = this.cell;
    let size = nextPot(Math.ceil(Math.sqrt(n)) * cell);
    if (size < MIN_ATLAS_SIZE) size = MIN_ATLAS_SIZE;
    while (size <= this.maxSize) {
      const cols = Math.max(1, Math.floor(size / cell));
      if (cols * cols >= n) return { size, cols, rows: cols };
      size *= 2;
    }
    return null;
  }

  _clampMaxSize(value) {
    const n = Number(value);
    if (!Number.isFinite(n) || n <= 0) return DEFAULT_MAX_SIZE;
    const pot = isPot(Math.trunc(n)) ? Math.trunc(n) : nextPot(Math.trunc(n));
    return Math.min(MAX_ATLAS_SIZE, Math.max(MIN_ATLAS_SIZE, pot));
  }

  /**
   * 建议的 mipmap 层数：gutter 宽度决定能安全降到第几级。
   * 每降一级 texel 尺寸翻倍，gutter 缩到一个 texel 时就是极限。
   * 这里给的是保守值，scene.js 可以据此把 generateMipmap 的层数裁短。
   */
  _mipLevelsFor(size) {
    const maxLevels = Math.floor(Math.log2(Math.max(1, size))) + 1;
    if (this.padding <= 0) return 1;               // 没有 gutter，只能用第 0 级
    const safe = Math.floor(Math.log2(this.padding)) + 1;
    return Math.max(1, Math.min(maxLevels, safe));
  }
}

/* ============================================================================
 * §4 一次性构建
 * ========================================================================== */

/**
 * 把多张贴图拼成一张图集。
 * @param {Array<{key:string, bitmap?:any, source?:any, url?:any, color?:any}|string>} entries
 * @param {{tileSize?:number, padding?:number, maxSize?:number, background?:string, sort?:boolean,
 *          onProgress?:(p:{done:number,total:number,ratio:number,key:string})=>void}} [options]
 * @returns {ReturnType<AtlasBuilder['pack']>}
 */
export function buildAtlas(entries, options = {}) {
  const builder = new AtlasBuilder(options);
  builder.addAll(entries);
  return builder.pack(options);
}

/**
 * 从贴图源批量取图并建图集：缺图的 key 照样占一格（占位色），
 * 保证 mesher 拿到的槽位连续 —— 否则个别 404 会让整块地形的 UV 全部错位。
 * @param {{getTexture:(name:string, opts?:object)=>Promise<any>}} source
 * @param {string[]} textureNames
 * @param {{folder?:string, tileSize?:number, padding?:number, maxSize?:number,
 *          onProgress?:(p:{done:number,total:number,ratio:number,key:string})=>void}} [options]
 */
export async function buildAtlasFromSource(source, textureNames, options = {}) {
  const names = Array.from(new Set((textureNames || []).filter((n) => typeof n === 'string' && n.trim())));
  const builder = new AtlasBuilder(options);
  const onProgress = typeof options.onProgress === 'function' ? options.onProgress : null;
  let done = 0;

  await Promise.all(names.map(async (name) => {
    let bitmap = null;
    try {
      bitmap = source && typeof source.getTexture === 'function'
        ? await source.getTexture(name, { folder: options.folder || 'block' })
        : null;
    } catch {
      bitmap = null;
    }
    builder.add({ key: name, bitmap });
    done += 1;
    if (onProgress) {
      try {
        onProgress({ done, total: names.length, ratio: names.length ? done / names.length : 1, key: name });
      } catch {
        // UI 回调抛错不影响构建
      }
    }
  }));

  return builder.pack(options);
}

/**
 * 生成给 viewer/voxel/mesher.js 用的 atlas 适配器。
 *
 * mesher 的角点 UV 表是按 three.js 的「v 向上」写的（见 mesher.js 第 12 行注释），
 * 而 scene.js 上传纹理时 UNPACK_FLIP_Y_WEBGL=false（v 向下）。两边约定相反，
 * 所以这里默认把 v 轴翻一次，正好抵消 mesher 的假设，最终渲染才是正的。
 * 如果哪天 mesher 改成 v 向下，把 flipV 传 false 即可。
 *
 * @param {ReturnType<AtlasBuilder['pack']>} atlas buildAtlas() 的返回值
 * @param {{faceResolver?:(name:string)=>string[], flipV?:boolean}} [options]
 *        faceResolver 返回 6 个贴图 key，顺序必须是 [east, west, up, down, south, north]
 * @returns {{cols:number, rows:number, inset:number, uv:(name:string, face:number|string)=>([number,number,number,number]|null)}}
 */
export function createMesherAdapter(atlas, options = {}) {
  const { cols, rows, uv: uvMap } = atlas;
  const faceResolver = typeof options.faceResolver === 'function' ? options.faceResolver : null;
  const flipV = options.flipV !== false;
  const FACE_NAMES = ['east', 'west', 'up', 'down', 'south', 'north'];
  const cache = new Map();

  const rectFor = (key) => {
    if (typeof key !== 'string' || !key) return null;
    return uvMap.get(key)
      || uvMap.get(`block/${key}`)
      || uvMap.get(key.replace(/^block\//, ''))
      || null;
  };

  const uv = (name, face) => {
    const key = typeof name === 'string' ? name : '';
    let rects = cache.get(key);
    if (rects === undefined) {
      const faces = faceResolver ? faceResolver(key) : null;
      rects = faces && faces.length
        ? faces.map(rectFor)
        : [rectFor(key)];
      cache.set(key, rects);
    }
    const index = typeof face === 'number' ? face : FACE_NAMES.indexOf(String(face));
    const rect = rects[index < 0 ? 0 : index] || rects[0];
    if (!rect) return null;
    return flipV ? [rect[0], 1 - rect[3], rect[2], 1 - rect[1]] : rect.slice();
  };

  return { cols, rows, inset: 0, uv };
}

/**
 * 自检：uv 是否落在 [0,1] 且顺序正确（u1>u0、v1>v0）。
 * 图集一旦 UV 反了，整片地形会上下翻转，肉眼很难第一时间发现。
 * @param {[number,number,number,number]} rect
 */
export function isValidUv(rect) {
  if (!rect || rect.length < 4) return false;
  const [u0, v0, u1, v1] = rect;
  const inRange = (v) => Number.isFinite(v) && v >= -1e-6 && v <= 1 + 1e-6;
  return inRange(u0) && inRange(v0) && inRange(u1) && inRange(v1) && u1 > u0 && v1 > v0;
}

export default buildAtlas;
