// @module viewer/nbt/tags
// @depends (none)
// NBT 标签常量与取值辅助。
//
// 节点形状统一为 { type, name, value }：
//   type  : TagType 中的数字编号
//   name  : 该标签在父 COMPOUND 中的键名（根标签、LIST 元素通常为空串）
//   value : 载荷本体（number / bigint / string / TypedArray / 节点数组 / 节点对象）
//
// 为什么要把类型和值分开：JS 里 TAG_Int、TAG_Float 都是 number，只看值无法还原类型；
// 而 litematic 的 BlockStates 是 TAG_Long_Array、schematic 的 Blocks 是 TAG_Byte_Array，
// 两者的数组语义完全不同，必须靠 type 区分。

/** NBT 标签类型编号（与官方规范一致） */
export const TagType = Object.freeze({
  TAG_END: 0,
  TAG_BYTE: 1,
  TAG_SHORT: 2,
  TAG_INT: 3,
  TAG_LONG: 4,
  TAG_FLOAT: 5,
  TAG_DOUBLE: 6,
  TAG_BYTE_ARRAY: 7,
  TAG_STRING: 8,
  TAG_LIST: 9,
  TAG_COMPOUND: 10,
  TAG_INT_ARRAY: 11,
  TAG_LONG_ARRAY: 12,

  // 短别名：写解析代码时比 TAG_INT 更贴近 NBT 文档的表述
  END: 0, BYTE: 1, SHORT: 2, INT: 3, LONG: 4, FLOAT: 5, DOUBLE: 6,
  BYTE_ARRAY: 7, STRING: 8, LIST: 9, COMPOUND: 10, INT_ARRAY: 11, LONG_ARRAY: 12,
});

/** 编号 → 官方类型名，报错信息里用它比裸数字好排查 */
export const TAG_NAMES = Object.freeze({
  0: 'TAG_End',
  1: 'TAG_Byte',
  2: 'TAG_Short',
  3: 'TAG_Int',
  4: 'TAG_Long',
  5: 'TAG_Float',
  6: 'TAG_Double',
  7: 'TAG_Byte_Array',
  8: 'TAG_String',
  9: 'TAG_List',
  10: 'TAG_Compound',
  11: 'TAG_Int_Array',
  12: 'TAG_Long_Array',
});

export function tagTypeName(type) {
  return TAG_NAMES[type] ?? `TAG_Unknown(${type})`;
}

/** 纯数值标签（不含字符串与数组） */
const NUMERIC_TYPES = Object.freeze([1, 2, 3, 4, 5, 6]);

/** 是否是解析器产出的节点对象 */
export function isTag(node) {
  return !!node && typeof node === 'object' && typeof node.type === 'number' && 'value' in node;
}

/**
 * 是否数值标签。既接受节点对象，也接受类型编号（TagType.INT）。
 * @param {object|number} tag
 */
export function isNumericTag(tag) {
  const type = typeof tag === 'number' ? tag : tag?.type;
  return NUMERIC_TYPES.includes(type);
}

/** 取节点载荷；传入裸值时原样返回，方便辅助函数同时兼容两种入参 */
function unwrap(node) {
  return isTag(node) ? node.value : node;
}

/**
 * 写入自有属性。不可信文件里可能出现 "__proto__" 键，直接赋值会命中原型 setter
 * 造成原型污染，所以这种情况改走 defineProperty。
 */
export function setOwnProperty(target, key, value) {
  if (key === '__proto__') {
    Object.defineProperty(target, key, { value, enumerable: true, writable: true, configurable: true });
  } else {
    target[key] = value;
  }
}

const MAX_CONVERT_DEPTH = 512;

/**
 * 节点树 → 普通 JS 值（COMPOUND → 对象，LIST → 数组）。
 * 默认保留 BigInt 与 TypedArray：LONG 超过 2^53 时转 number 会静默丢精度，
 * 数组转普通 Array 则会把几十万元素的开销翻好几倍。
 *
 * @param {object} tag 节点对象
 * @param {{longAs?: 'bigint'|'number', arrays?: 'typed'|'array'}} [options]
 */
export function tagToJs(tag, options = {}) {
  const longAs = options?.longAs === 'number' ? 'number' : 'bigint';
  const arrays = options?.arrays === 'array' ? 'array' : 'typed';
  return convert(tag, longAs, arrays, 0);
}

function convert(node, longAs, arrays, depth) {
  if (node == null) return null;
  if (typeof node !== 'object') return node;
  if (depth > MAX_CONVERT_DEPTH) throw new RangeError('tagToJs 嵌套过深（>512），输入可能存在环');
  // 不是节点（调用方传了已经转换过的结构）→ 当作普通对象继续展开
  if (typeof node.type !== 'number') return node;

  const v = node.value;
  switch (node.type) {
    case TagType.BYTE:
    case TagType.SHORT:
    case TagType.INT:
      return typeof v === 'bigint' ? Number(v) : v;
    case TagType.LONG:
      return longAs === 'number' ? Number(v) : v;
    case TagType.FLOAT:
    case TagType.DOUBLE:
      return v;
    case TagType.STRING:
      return String(v ?? '');
    case TagType.BYTE_ARRAY:
    case TagType.INT_ARRAY:
    case TagType.LONG_ARRAY: {
      if (!v) return [];
      if (arrays === 'typed') return v;
      const out = new Array(v.length);
      for (let i = 0; i < v.length; i++) {
        const item = v[i];
        out[i] = typeof item === 'bigint' && longAs === 'number' ? Number(item) : item;
      }
      return out;
    }
    case TagType.LIST: {
      const list = Array.isArray(v) ? v : [];
      const out = new Array(list.length);
      for (let i = 0; i < list.length; i++) out[i] = convert(list[i], longAs, arrays, depth + 1);
      return out;
    }
    case TagType.COMPOUND: {
      const src = v && typeof v === 'object' ? v : {};
      const out = {};
      for (const key of Object.keys(src)) setOwnProperty(out, key, convert(src[key], longAs, arrays, depth + 1));
      return out;
    }
    default:
      return v ?? null;
  }
}

/**
 * 按路径取节点：findPath(root, 'Regions/home/Size/x')。
 * 路径段可以是 COMPOUND 的键，也可以是 LIST 的下标（纯数字时优先按 COMPOUND 键匹配）。
 *
 * @param {object} root 根节点
 * @param {string|string[]} path 'a/b/c' 或 ['a','b','c']
 * @returns {object|null} 命中返回节点，未命中返回 null
 */
export function findPath(root, path) {
  if (!root) return null;
  const segments = Array.isArray(path)
    ? path.map((s) => String(s))
    : String(path ?? '').split('/').filter((s) => s.length > 0);

  let current = root;
  for (const seg of segments) {
    if (!current) return null;
    if (isTag(current) && current.type === TagType.LIST) {
      if (!/^\d+$/.test(seg)) return null;
      const list = Array.isArray(current.value) ? current.value : [];
      const idx = Number(seg);
      if (idx >= list.length) return null;
      current = list[idx];
      continue;
    }
    // COMPOUND 节点，或调用方直接传进来的普通对象
    const map = isTag(current) ? current.value : current;
    if (!map || typeof map !== 'object') return null;
    if (!Object.prototype.hasOwnProperty.call(map, seg)) return null;
    current = map[seg];
  }
  return current ?? null;
}

/** findPath 的取值版：直接返回转换后的 JS 值 */
export function findValue(root, path, fallback = null) {
  const node = findPath(root, path);
  return node == null ? fallback : tagToJs(node);
}

/** 取 COMPOUND 子节点（不做路径展开，热路径用） */
export function getChild(node, key) {
  const map = unwrap(node);
  if (!map || typeof map !== 'object') return null;
  return Object.prototype.hasOwnProperty.call(map, key) ? map[key] : null;
}

/** 取数值，兼容 number / bigint / 数字字符串；拿不到就用 fallback */
export function asNumber(node, fallback = 0) {
  const v = unwrap(node);
  if (typeof v === 'number') return Number.isFinite(v) ? v : fallback;
  if (typeof v === 'bigint') return Number(v);
  if (typeof v === 'boolean') return v ? 1 : 0;
  if (typeof v === 'string') {
    const n = Number(v);
    return Number.isFinite(n) ? n : fallback;
  }
  return fallback;
}

/** 取整数（截断小数） */
export function asInt(node, fallback = 0) {
  const n = asNumber(node, fallback);
  return Number.isFinite(n) ? Math.trunc(n) : fallback;
}

/** 取字符串 */
export function asString(node, fallback = '') {
  const v = unwrap(node);
  if (typeof v === 'string') return v;
  if (v == null) return fallback;
  if (typeof v === 'number' || typeof v === 'bigint' || typeof v === 'boolean') return String(v);
  return fallback;
}

/** 取布尔（NBT 用 TAG_Byte 0/1 表示布尔） */
export function asBoolean(node, fallback = false) {
  const v = unwrap(node);
  if (typeof v === 'boolean') return v;
  if (typeof v === 'number') return v !== 0;
  if (typeof v === 'bigint') return v !== 0n;
  return fallback;
}

const EMPTY_I8 = new Int8Array(0);
const EMPTY_I32 = new Int32Array(0);
const EMPTY_I64 = new BigInt64Array(0);

/**
 * 取字符串数组。litematic v6+ 的每个 Region.Palette 就是 TAG_List<TAG_String>。
 * @returns {string[]}
 */
export function asStringList(node) {
  const v = unwrap(node);
  if (!Array.isArray(v)) return [];
  const out = new Array(v.length);
  for (let i = 0; i < v.length; i++) out[i] = asString(v[i], '');
  return out;
}

/** @returns {Int8Array} TAG_Byte_Array（NBT 的 byte 是有符号的） */
export function asByteArray(node) {
  const v = unwrap(node);
  if (v instanceof Int8Array) return v;
  if (v instanceof Uint8Array) return new Int8Array(v.buffer, v.byteOffset, v.byteLength);
  if (Array.isArray(v)) return Int8Array.from(v, (x) => asNumber(x, 0));
  return EMPTY_I8;
}

/** @returns {Int32Array} TAG_Int_Array */
export function asIntArray(node) {
  const v = unwrap(node);
  if (v instanceof Int32Array) return v;
  if (v instanceof Int8Array || v instanceof Uint8Array) {
    // 只可能出现在调用方手工拼的节点上：按 4 字节大端重新解释
    const count = Math.floor(v.byteLength / 4);
    const out = new Int32Array(count);
    const view = new DataView(v.buffer, v.byteOffset, v.byteLength);
    for (let i = 0; i < count; i++) out[i] = view.getInt32(i * 4);
    return out;
  }
  if (Array.isArray(v)) return Int32Array.from(v, (x) => asNumber(x, 0));
  return EMPTY_I32;
}

/** @returns {BigInt64Array} TAG_Long_Array（litematic 的 BlockStates） */
export function asLongArray(node) {
  const v = unwrap(node);
  if (v instanceof BigInt64Array) return v;
  if (v instanceof Int32Array || v instanceof Int8Array || v instanceof Uint8Array) {
    const count = Math.floor(v.byteLength / 8);
    const out = new BigInt64Array(count);
    const view = new DataView(v.buffer, v.byteOffset, v.byteLength);
    for (let i = 0; i < count; i++) out[i] = view.getBigInt64(i * 8);
    return out;
  }
  if (Array.isArray(v)) return BigInt64Array.from(v, (x) => BigInt(typeof x === 'bigint' ? x : asNumber(x, 0)));
  return EMPTY_I64;
}

export default {
  TagType, TAG_NAMES, tagTypeName, isTag, isNumericTag, tagToJs, findPath, findValue, getChild,
  asNumber, asInt, asString, asBoolean, asStringList, asByteArray, asIntArray, asLongArray, setOwnProperty,
};
