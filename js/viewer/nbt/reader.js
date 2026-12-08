// @module viewer/nbt/reader
// @depends viewer/nbt/tags
// Minecraft NBT（Named Binary Tag）二进制解析器。
//
// 设计要点：
//   1. NBT 是大端序；JS 的 TypedArray 在本机是小端，所以大数组必须逐元素翻转后再交给 TypedArray，
//      否则 LONG_ARRAY（litematic 的 BlockStates）读出来全是错的值。
//   2. 解压必须异步（DecompressionStream 是流式 API），解析保持同步。
//      两段式让调用方可以 `await reader.load()` 之后把同步解析丢进 Worker，不被 Promise 污染。
//   3. 所有读取都过 _need()，任何越界都抛带 offset 的 NbtParseError，绝不会读越界或死循环。

import { TagType, tagTypeName, setOwnProperty } from './tags.js';

/** 递归深度上限：官方实现同样限制在 512 层，超过基本可以判定是损坏或恶意构造 */
const MAX_DEPTH = 512;
/** LIST 元素数量上限，避免一个畸形长度字段直接申请几个 GB 的对象数组 */
const DEFAULT_MAX_LIST_ELEMENTS = 4_194_304;
/** 标签节点总数上限，防"每字节一个空 compound"式的内存炸弹 */
const DEFAULT_MAX_NODES = 2_000_000;
/** 解压后体积上限（256 MiB），防 gzip 炸弹 */
const DEFAULT_MAX_BYTES = 256 * 1024 * 1024;

/** 本机字节序；只有大端平台才不需要翻转 */
const LITTLE_ENDIAN = new Uint8Array(new Uint16Array([1]).buffer)[0] === 1;

const UTF8 = new TextDecoder('utf-8', { fatal: false });

/**
 * 每种标签的最小负载字节数。LIST 在分配数组前用它验证 count 是否可能成立：
 * count * min > 剩余字节数 → 一定被截断，提前报错而不是先 new Array(2^31)。
 */
const MIN_PAYLOAD = Object.freeze({
  [TagType.BYTE]: 1,
  [TagType.SHORT]: 2,
  [TagType.INT]: 4,
  [TagType.LONG]: 8,
  [TagType.FLOAT]: 4,
  [TagType.DOUBLE]: 8,
  [TagType.BYTE_ARRAY]: 4,
  [TagType.STRING]: 2,
  [TagType.LIST]: 5,
  [TagType.COMPOUND]: 1,
  [TagType.INT_ARRAY]: 4,
  [TagType.LONG_ARRAY]: 4,
});

/** 解析错误：带字节偏移，前端可以直接告诉用户"文件在第 N 字节处损坏" */
export class NbtParseError extends Error {
  /**
   * @param {string} message
   * @param {{offset?: number, code?: string, cause?: unknown}} [info]
   */
  constructor(message, info = {}) {
    const offset = Number.isInteger(info.offset) ? info.offset : -1;
    super(offset >= 0 ? `${message}（偏移 ${offset} 字节）` : message, info.cause ? { cause: info.cause } : undefined);
    this.name = 'NbtParseError';
    this.code = info.code || 'PARSE_ERROR';
    this.offset = offset;
  }

  /** 兼容旧命名 */
  get position() {
    return this.offset;
  }

  toString() {
    return `${this.name}[${this.code}]: ${this.message}`;
  }
}

/**
 * 探测压缩格式。只做魔数判断，不解压。
 * @param {Uint8Array} bytes
 * @returns {'gzip'|'zlib'|'lz4'|'none'}
 */
export function detectCompression(bytes) {
  if (!bytes || bytes.length < 2) return 'none';
  if (bytes[0] === 0x1f && bytes[1] === 0x8b) return 'gzip';
  // zlib: CMF=0x78（deflate, 32K window），FLG 需满足 (CMF*256+FLG) % 31 === 0
  if (bytes[0] === 0x78) {
    const flg = bytes[1];
    if ((0x78 * 256 + flg) % 31 === 0 && (flg & 0x20) === 0) return 'zlib';
  }
  if (bytes.length >= 4) {
    // LZ4 frame magic 0x184D2204 / 旧版 block magic 0x184C2102（均为小端存储）
    if (bytes[0] === 0x04 && bytes[1] === 0x22 && bytes[2] === 0x4d && bytes[3] === 0x18) return 'lz4';
    if (bytes[0] === 0x02 && bytes[1] === 0x21 && bytes[2] === 0x4c && bytes[3] === 0x18) return 'lz4';
  }
  return 'none';
}

/** 输入归一化为 Uint8Array（保留原视图，不复制） */
function toBytes(input) {
  if (input instanceof Uint8Array) return input;
  if (input instanceof ArrayBuffer) return new Uint8Array(input);
  if (typeof SharedArrayBuffer !== 'undefined' && input instanceof SharedArrayBuffer) return new Uint8Array(input);
  if (ArrayBuffer.isView(input)) return new Uint8Array(input.buffer, input.byteOffset, input.byteLength);
  throw new TypeError('NbtReader 需要 ArrayBuffer / Uint8Array / TypedArray 输入');
}

/** 逐元素翻转字节（大端 ↔ 小端） */
function swapElements(bytes, width) {
  const half = width >> 1;
  for (let base = 0; base < bytes.length; base += width) {
    for (let i = 0; i < half; i++) {
      const a = base + i;
      const b = base + width - 1 - i;
      const tmp = bytes[a];
      bytes[a] = bytes[b];
      bytes[b] = tmp;
    }
  }
}

/**
 * UTF-8 解码。NBT 里绝大多数是 ASCII（方块 id、区域名），先走手写快速路径，
 * 避免每个短字符串都进一次 TextDecoder（几十万次调用时差距明显）。
 */
function decodeUtf8(bytes, start, end) {
  let ascii = true;
  for (let i = start; i < end; i++) {
    if (bytes[i] > 0x7f) { ascii = false; break; }
  }
  if (ascii) {
    if (end - start <= 16) {
      let s = '';
      for (let i = start; i < end; i++) s += String.fromCharCode(bytes[i]);
      return s;
    }
    let out = '';
    for (let i = start; i < end; i += 4096) {
      const stop = Math.min(i + 4096, end);
      out += String.fromCharCode.apply(null, bytes.subarray(i, stop));
    }
    return out;
  }
  return UTF8.decode(bytes.subarray(start, end));
}

/** gzip / zlib 异步解压，边读边卡体积上限（防 zip 炸弹） */
async function inflate(bytes, kind, maxBytes) {
  if (typeof DecompressionStream !== 'function') {
    throw new NbtParseError('当前环境不支持 DecompressionStream，无法解压 gzip/zlib 数据', { code: 'UNSUPPORTED_ENV' });
  }
  // Web 标准里 'deflate' 指的就是 zlib 包装格式（RFC1950），与 NBT 生态的 "zlib" 一致
  const format = kind === 'gzip' ? 'gzip' : 'deflate';

  let stream;
  try {
    stream = new Blob([bytes]).stream().pipeThrough(new DecompressionStream(format));
  } catch (err) {
    throw new NbtParseError(`${kind} 解压器初始化失败`, { code: 'DECOMPRESS_FAILED', cause: err });
  }

  const reader = stream.getReader();
  const chunks = [];
  let total = 0;
  try {
    for (;;) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.length === 0) continue;
      total += value.length;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new NbtParseError(`解压后体积超过上限（${maxBytes} 字节），已中止`, { code: 'TOO_LARGE' });
      }
      chunks.push(value);
    }
  } catch (err) {
    if (err instanceof NbtParseError) throw err;
    throw new NbtParseError(`${kind} 解压失败，文件可能已损坏`, { code: 'DECOMPRESS_FAILED', cause: err });
  }

  if (total === 0) throw new NbtParseError(`${kind} 解压结果为空`, { code: 'EMPTY' });
  const out = new Uint8Array(total);
  let offset = 0;
  for (const chunk of chunks) {
    out.set(chunk, offset);
    offset += chunk.length;
  }
  return out;
}

/**
 * NBT 读取器。
 *
 * 典型用法：
 *   const reader = await NbtReader.fromFile(file);   // 自动识别并解压
 *   const root = reader.readAll();                   // { type: 10, name: '', value: {...} }
 *
 * 或一次性：
 *   const root = await parseNbt(arrayBuffer);
 */
export class NbtReader {
  /**
   * @param {ArrayBuffer|Uint8Array|ArrayBufferView} buffer
   * @param {{maxBytes?: number, maxListElements?: number, maxNodes?: number}} [options]
   */
  constructor(buffer, options = {}) {
    const bytes = toBytes(buffer);
    if (bytes.length === 0) throw new NbtParseError('数据为空，不是有效的 NBT', { offset: 0, code: 'EMPTY' });

    this._raw = bytes;
    this._bytes = bytes;
    this._len = bytes.length;
    this._view = new DataView(bytes.buffer, bytes.byteOffset, bytes.byteLength);
    this._pos = 0;
    this._root = null;
    this._nodes = 0;
    this._compression = detectCompression(bytes);
    this._loaded = this._compression === 'none';

    this._maxBytes = Number.isFinite(options.maxBytes) && options.maxBytes > 0 ? options.maxBytes : DEFAULT_MAX_BYTES;
    this._maxList = Number.isFinite(options.maxListElements) && options.maxListElements > 0
      ? options.maxListElements
      : DEFAULT_MAX_LIST_ELEMENTS;
    this._maxNodes = Number.isFinite(options.maxNodes) && options.maxNodes > 0 ? options.maxNodes : DEFAULT_MAX_NODES;

    if (this._compression === 'lz4') {
      throw new NbtParseError('不支持的压缩格式：lz4（请先解压为 .nbt / .litematic 或改用 gzip）', {
        offset: 0,
        code: 'UNSUPPORTED_COMPRESSION',
      });
    }
  }

  /** 'gzip' | 'zlib' | 'lz4' | 'none' */
  get compression() {
    return this._compression;
  }

  /** 当前可用于解析的字节数（解压后） */
  get size() {
    return this._len;
  }

  /** 当前读取游标 */
  get offset() {
    return this._pos;
  }

  /** 是否已完成解压，可以同步 readAll() */
  get ready() {
    return this._loaded;
  }

  /** 已解析的根节点（未解析为 null） */
  get root() {
    return this._root;
  }

  /**
   * 解压（若需要）。未压缩时直接返回 this，可安全重复调用。
   * @returns {Promise<NbtReader>}
   */
  async load() {
    if (this._loaded) return this;
    const out = await inflate(this._raw, this._compression, this._maxBytes);
    this._bytes = out;
    this._len = out.length;
    this._view = new DataView(out.buffer, out.byteOffset, out.byteLength);
    this._loaded = true;
    this._raw = null; // 压缩数据已无用，尽早释放（大文件动辄几十 MB）
    return this;
  }

  /**
   * 同步解析整棵 NBT 树。结果会缓存，重复调用返回同一对象。
   * 压缩数据必须先 await load()，否则抛 code='NEED_ASYNC'。
   * @returns {{type:number, name:string, value:any}}
   */
  readAll() {
    if (this._root) return this._root;
    if (!this._loaded) {
      throw new NbtParseError(
        `数据为 ${this._compression} 压缩，需先 await reader.load()（或改用 parseNbt()）`,
        { offset: 0, code: 'NEED_ASYNC' },
      );
    }
    this._pos = 0;
    this._nodes = 0;
    this._root = this._readRoot();
    return this._root;
  }

  /** 从 File/Blob 构造并完成解压，返回可直接 readAll() 的实例 */
  static async fromFile(file, options = {}) {
    if (!file || typeof file.arrayBuffer !== 'function') {
      throw new TypeError('NbtReader.fromFile 需要一个 File / Blob 对象');
    }
    const buffer = await file.arrayBuffer();
    const reader = new NbtReader(buffer, options);
    return reader.load();
  }

  /** 静态便捷方法，等价于 parseNbt() */
  static async parse(input, options = {}) {
    return parseNbt(input, options);
  }

  // ── 内部：解析 ────────────────────────────────────────────────

  _readRoot() {
    const type = this._u8('根标签类型');
    if (type === TagType.TAG_END) {
      throw new NbtParseError('根标签是 TAG_End，不是有效的 NBT 文件', { offset: 0, code: 'BAD_ROOT' });
    }
    const name = this._str();
    return { type, name, value: this._payload(type, 0) };
  }

  _node(type, name, depth) {
    if (depth > MAX_DEPTH) {
      throw new NbtParseError(`NBT 嵌套超过 ${MAX_DEPTH} 层，文件可能已损坏`, { offset: this._pos, code: 'DEPTH_EXCEEDED' });
    }
    this._nodes += 1;
    if (this._nodes > this._maxNodes) {
      throw new NbtParseError(`标签数量超过上限（${this._maxNodes}），文件可能已损坏或过大`, {
        offset: this._pos,
        code: 'TOO_LARGE',
      });
    }
    return { type, name, value: this._payload(type, depth) };
  }

  _payload(type, depth) {
    switch (type) {
      case TagType.BYTE: return this._i8();
      case TagType.SHORT: return this._i16();
      case TagType.INT: return this._i32('TAG_Int');
      case TagType.LONG: return this._i64();
      case TagType.FLOAT: return this._f32();
      case TagType.DOUBLE: return this._f64();
      case TagType.BYTE_ARRAY: return this._typed(Int8Array, 1, 'TAG_Byte_Array');
      case TagType.STRING: return this._str();
      case TagType.LIST: return this._list(depth);
      case TagType.COMPOUND: return this._compound(depth);
      case TagType.INT_ARRAY: return this._typed(Int32Array, 4, 'TAG_Int_Array');
      case TagType.LONG_ARRAY: return this._typed(BigInt64Array, 8, 'TAG_Long_Array');
      default:
        throw new NbtParseError(`未知的 NBT 标签类型 ${type}`, { offset: this._pos - 1, code: 'UNKNOWN_TAG' });
    }
  }

  _list(depth) {
    const elemType = this._u8('LIST 元素类型');
    const count = this._i32('LIST 长度');
    if (count < 0) {
      throw new NbtParseError(`LIST 长度为负数（${count}）`, { offset: this._pos - 4, code: 'BAD_LENGTH' });
    }
    if (count === 0) return [];
    if (elemType === TagType.TAG_END) {
      throw new NbtParseError('LIST 长度非 0 但元素类型是 TAG_End', { offset: this._pos - 5, code: 'BAD_LIST' });
    }
    const min = MIN_PAYLOAD[elemType];
    if (min === undefined) {
      throw new NbtParseError(`LIST 元素类型非法（${elemType}）`, { offset: this._pos - 5, code: 'BAD_LIST' });
    }
    if (count > this._maxList) {
      throw new NbtParseError(`LIST 元素数量 ${count} 超过上限 ${this._maxList}`, { offset: this._pos - 4, code: 'TOO_LARGE' });
    }
    if (count * min > this._remaining()) {
      throw new NbtParseError(
        `LIST 声称有 ${count} 个元素（至少需 ${count * min} 字节），剩余数据不足`,
        { offset: this._pos, code: 'TRUNCATED' },
      );
    }
    const out = new Array(count);
    for (let i = 0; i < count; i++) out[i] = this._node(elemType, '', depth + 1);
    return out;
  }

  _compound(depth) {
    const out = {};
    // 每轮至少消耗 1 字节（类型字节），且 _pos 严格递增，因此循环必然终止：
    // 要么读到 TAG_End，要么在越界时抛 TRUNCATED。
    for (;;) {
      if (this._pos >= this._len) {
        throw new NbtParseError('COMPOUND 缺少 TAG_End 结束标记，数据可能被截断', { offset: this._pos, code: 'TRUNCATED' });
      }
      const type = this._bytes[this._pos];
      this._pos += 1;
      if (type === TagType.TAG_END) break;
      const name = this._str();
      setOwnProperty(out, name, this._node(type, name, depth + 1));
    }
    return out;
  }

  // ── 内部：基础读取（全部带边界检查） ──────────────────────────

  _remaining() {
    return this._len - this._pos;
  }

  _need(n, what) {
    if (n < 0) {
      throw new NbtParseError(`${what} 长度非法（${n}）`, { offset: this._pos, code: 'BAD_LENGTH' });
    }
    if (n > this._len - this._pos) {
      throw new NbtParseError(
        `读取 ${what} 时越界：需要 ${n} 字节，只剩 ${this._len - this._pos} 字节`,
        { offset: this._pos, code: 'TRUNCATED' },
      );
    }
  }

  _u8(what = '字节') {
    this._need(1, what);
    const v = this._view.getUint8(this._pos);
    this._pos += 1;
    return v;
  }

  _i8() {
    this._need(1, tagTypeName(TagType.BYTE));
    const v = this._view.getInt8(this._pos);
    this._pos += 1;
    return v;
  }

  _i16() {
    this._need(2, tagTypeName(TagType.SHORT));
    const v = this._view.getInt16(this._pos);
    this._pos += 2;
    return v;
  }

  _i32(what = tagTypeName(TagType.INT)) {
    this._need(4, what);
    const v = this._view.getInt32(this._pos);
    this._pos += 4;
    return v;
  }

  _i64() {
    this._need(8, tagTypeName(TagType.LONG));
    const v = this._view.getBigInt64(this._pos);
    this._pos += 8;
    return v;
  }

  _f32() {
    this._need(4, tagTypeName(TagType.FLOAT));
    const v = this._view.getFloat32(this._pos);
    this._pos += 4;
    return v;
  }

  _f64() {
    this._need(8, tagTypeName(TagType.DOUBLE));
    const v = this._view.getFloat64(this._pos);
    this._pos += 8;
    return v;
  }

  _str() {
    this._need(2, '字符串长度');
    const len = this._view.getUint16(this._pos);
    this._pos += 2;
    if (len === 0) return '';
    this._need(len, '字符串内容');
    const start = this._pos;
    this._pos = start + len;
    return decodeUtf8(this._bytes, start, this._pos);
  }

  /**
   * 数组类标签：一次拷贝到独立缓冲区 → 翻转成大端 → 交给 TypedArray。
   * 用 slice 而不是 subarray，是因为翻转会写坏源数据（同一份数据可能被重复解析），
   * 而且 TypedArray 对缓冲区偏移有对齐要求。
   */
  _typed(Ctor, width, label) {
    const count = this._i32(`${label} 长度`);
    if (count < 0) {
      throw new NbtParseError(`${label} 长度为负数（${count}）`, { offset: this._pos - 4, code: 'BAD_LENGTH' });
    }
    const byteLen = count * width;
    this._need(byteLen, label);
    const start = this._pos;
    this._pos = start + byteLen;
    if (count === 0) return new Ctor(0);

    const copy = this._bytes.slice(start, this._pos);
    if (width > 1 && LITTLE_ENDIAN) swapElements(copy, width);
    return new Ctor(copy.buffer, 0, count);
  }
}

/**
 * 一次性解析（自动解压）。
 * @param {ArrayBuffer|Uint8Array|ArrayBufferView|Blob|File} input
 * @param {{maxBytes?: number, maxListElements?: number, maxNodes?: number}} [options]
 * @returns {Promise<{type:number, name:string, value:any}>} 根节点
 */
export async function parseNbt(input, options = {}) {
  const source = input && typeof input.arrayBuffer === 'function' && !ArrayBuffer.isView(input)
    ? await input.arrayBuffer()
    : input;
  const reader = new NbtReader(source, options);
  await reader.load();
  return reader.readAll();
}

export default { NbtReader, NbtParseError, parseNbt, detectCompression };
