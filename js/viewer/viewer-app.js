// @module viewer/viewer-app
// @depends core/api,core/bus,core/config,core/dom,core/format,core/icons,core/log,core/theme,core/utils,gate/gate,gate/ui,viewer/litematic/model,viewer/litematic/parser,viewer/litematic/schematic,viewer/nbt/reader,viewer/nbt/tags,viewer/render/controls,viewer/render/scene,viewer/render/texture-atlas,viewer/render/texture-source,viewer/ui/panel,viewer/voxel/mesher
//
// 投影预览页的**编排层**：把「文件 → 体素模型 → 网格 → 画面 / 右栏」这条链路串起来，
// 并接管 web/viewer/index.html 里登记的全部 data-role 钩子。渲染细节在 render/*，
// 界面（工具栏 / 右栏 / 柱状图 / 抽屉）在 ui/panel.js，本文件不重复实现它们。
//
// 几个刻意的设计决定：
//  1. 解析器按「先猜测、后回退」的顺序试（litematic → detectFormat → schematic/structure），
//     因为 detectFormat 认不出 litematic v1（没有 Regions 字段），而很多用户会把
//     .schematic 直接改名成 .nbt —— 扩展名和内容并不总是一致。
//  2. 每个重活（解压 / 展开 RLE / 网格化）之间都 await 一次让出主线程：进度数字才是真的在动，
//     用户也能在解析途中点到「取消」。
//  3. 首屏不等闸机、不等网络：先用代码生成一个 32³ 的小房子建好模型并立即出帧。
//     用户看到的第一眼必须是模型，不能是空画布。
//  4. <2MB 本地解析；≥2MB 才走 api.viewer.parse（服务端解析）。本地解析失败**不会**偷偷
//     改成上传，否则「以为没上传、其实传了」是隐私层面的意外。
//  5. 贴图按需加载：只有用户真的点「贴图」才去取图集；取不到就如实说明并留在纯色模式，
//     绝不留一张「看起来像贴图错乱」的画面。

import { api } from '../core/api.js';
import { bus, EVT } from '../core/bus.js';
import { config, refreshSiteMeta } from '../core/config.js';
import { $, clear, h, on } from '../core/dom.js';
import { bytes as fmtBytes, compact, duration, number as fmtNumber } from '../core/format.js';
import { icon } from '../core/icons.js';
import { log } from '../core/log.js';
import { THEMES, cycleTheme, getTheme, initTheme } from '../core/theme.js';
import { clamp } from '../core/utils.js';
import { gate } from '../gate/gate.js';
import { mountDemoBadge, mountGateOverlay } from '../gate/ui.js';
import { buildVoxelModel, computeStats, fromChunkedJSON } from './litematic/model.js';
import { parseLitematic } from './litematic/parser.js';
import { detectFormat, parseSchematic, parseStructureNbt } from './litematic/schematic.js';
import { NbtReader, NbtParseError, detectCompression } from './nbt/reader.js';
import { findValue } from './nbt/tags.js';
import { OrbitControls } from './render/controls.js';
import { ViewerScene } from './render/scene.js';
import { buildAtlasFromSource, createMesherAdapter } from './render/texture-atlas.js';
import { distinctTextures, resolveFacesArray, textureSource } from './render/texture-source.js';
import { ViewerUI } from './ui/panel.js';
import { buildMesh } from './voxel/mesher.js';

const vlog = log.child('viewer');

/* ============================================================================
 * §1 常量与文案
 * ========================================================================== */

/** 扩展名白名单（docs/API.md §3.1 的 acceptedExt） */
const ACCEPTED_EXT = Object.freeze(['.litematic', '.schematic', '.nbt']);

const DEFAULTS = Object.freeze({
  fov: 50,
  /** 演示模型：32³ 的小房子，够大能看出建筑，够小能一帧建完 */
  demoSize: 32,
  /** 图集参数：32px 一格 + 2px 拉边，是 16×16 原版贴图放大后仍然清晰的最小代价 */
  atlasTileSize: 32,
  atlasPadding: 2,
});

/**
 * 加载阶段。progress 是该阶段**结束时**的目标百分比，阶段内部按子进度插值。
 * 顺序即 pipeline 顺序；`stageKeys` 决定某条路径实际经过哪些阶段。
 */
const STAGES = Object.freeze({
  read: { progress: 8, stage: '正在读取文件…', detail: '从本地磁盘载入' },
  upload: { progress: 20, stage: '正在上传文件…', detail: '文件超过 2 MB，交给服务端解析' },
  inflate: { progress: 22, stage: '正在解压数据…', detail: 'gzip / zlib 解压' },
  nbt: { progress: 36, stage: '正在解析 NBT…', detail: '读取标签树' },
  detect: { progress: 40, stage: '正在识别格式…', detail: 'litematic / schematic / 结构文件' },
  build: { progress: 56, stage: '正在构建体素模型…', detail: '合并调色板与区域' },
  stats: { progress: 64, stage: '正在统计方块…', detail: '按种类与高度汇总' },
  mesh: { progress: 84, stage: '正在生成网格…', detail: '面剔除 + 贪心合并' },
  gpu: { progress: 96, stage: '正在上传显卡…', detail: '写入顶点缓冲' },
  first: { progress: 100, stage: '正在绘制首帧…', detail: '准备完成' },
});

/** 错误码 → 用户能照着做的一句话建议 */
const ERROR_HINT = Object.freeze({
  EMPTY_FILE: '这个文件是空的。请重新导出一次投影再试。',
  BAD_EXT: `只支持 ${ACCEPTED_EXT.join(' / ')} 三种扩展名。如果文件确实来自 Litematica，请确认没被压缩成 .zip。`,
  NOT_A_PROJECTION: '这不是任何受支持的投影格式。.nbt 必须是「结构方块」导出的文件，而不是世界存档里的 .dat。',
  BAD_NBT: 'NBT 数据在中间就断了，通常意味着下载没完成或文件被截断。请重新下载原始文件。',
  TRUNCATED: '文件看起来被截断了。请确认拷贝/下载完整后重试。',
  UNSUPPORTED_COMPRESSION: '文件用了 lz4 压缩。请在 Litematica 里导出为 gzip 压缩的投影，或先解压再上传。',
  NEED_ASYNC: '解压流程没有走完。刷新页面后重新选择文件即可。',
  LONG_PRECISION_LOST: '文件里的长整型超出了浏览器的安全整数范围，当前版本无法正确解码。请尝试用 Litematica 重新导出。',
  TOO_LARGE: '投影体积超过上限。请在游戏里框一个更小的区域重新导出。',
  TOO_MANY_REGIONS: '区域数量太多（超过 1024 个）。请把多个区域合并成一个投影再导出。',
  NO_REGIONS: '文件里没有任何区域。可能是一个空选区，请重新框选后导出。',
  EMPTY_MESH: '选区里没有任何可见方块（可能是空选区或只有空气）。请确认导出的范围里真的有建筑。',
  MESH_TOO_LARGE: '生成的面数太多。请先用层范围只保留一部分高度，或换用更小的投影。',
  TOO_MANY_TRIANGLES: '网格顶点数超过显卡上限。请缩小层范围后再试。',
  GPU_UPLOAD_FAILED: '显卡拒绝接收这份网格，通常是显存不足。可以先缩小层范围或换一个更小的投影。',
  NO_WEBGL: '浏览器无法创建 WebGL 上下文。开启硬件加速或换一个浏览器可以恢复三维预览。',
  KEY_EXPIRED: '安全凭证过期了。关掉提示再试一次，页面会自动重新校验。',
  GATE_NOT_READY: '安全校验还没完成。等右下角校验结束（或点重试）后再选文件。',
  TIMEOUT: '上传或解析超时。可以换一个更小的投影，或检查网络后重试。',
  NETWORK: '连不上解析服务。检查网络 / 代理后重试；2 MB 以内的文件是完全本地解析的，不受影响。',
  RATE_LIMITED: '请求太频繁了，等一分钟再试。',
  BAD_FORMAT: '服务端返回的模型格式和前端不一致，可能是版本不匹配。请刷新页面重试。',
  BAD_PAYLOAD: '服务端返回的内容不是有效的体素模型。请刷新页面后重试。',
  ABORTED: '已取消。',
  INTERNAL: '页面内部出错了。刷新一下通常就好；如果反复出现，请把下面的错误码反馈给我们。',
});

/** 生成进度事件负载（EVT.VIEWER_PROGRESS 的唯一出口，保证字段齐全） */
function progressEvent(stage, ratio, status, detail) {
  const p = clamp(Number(ratio) || 0, 0, 1);
  return {
    stage,
    progress: p,
    percent: Math.round(p * 100),
    status: status || '',
    detail: detail || '',
    source: 'viewer',
  };
}

/* ============================================================================
 * §2 通用工具
 * ========================================================================== */

/** performance.now 的兜底（老环境 / 被 CSP 限制时退回 Date.now） */
function nowMs() {
  return typeof performance !== 'undefined' && typeof performance.now === 'function'
    ? performance.now()
    : Date.now();
}

/** 让出一帧：把重活切成多段，进度条才不会卡在同一个数字上 */
function yieldToUi() {
  return new Promise((resolve) => {
    if (typeof requestAnimationFrame === 'function') requestAnimationFrame(() => resolve());
    else setTimeout(resolve, 0);
  });
}

/** 取扩展名（含点，小写）；没有扩展名返回 '' */
function extname(name) {
  const s = String(name || '');
  const dot = s.lastIndexOf('.');
  if (dot <= 0 || dot === s.length - 1) return '';
  return s.slice(dot).toLowerCase();
}

/** 构造带 code 的错误，供 showError 统一取文案 */
function makeError(message, code = 'INTERNAL', cause) {
  const err = new Error(message);
  err.code = code;
  if (cause) err.cause = cause;
  return err;
}

/** 取错误码：既认自定义 code，也认 api.js 的 HttpError.data.code */
function codeOf(err) {
  return (err && (err.code || (err.data && err.data.code))) || 'INTERNAL';
}

/** 12345 → "12,345" */
function count(n) {
  return fmtNumber(Math.max(0, Math.trunc(Number(n) || 0)));
}

/** 环境光滑块比例（0–1）→ 渲染器实际强度（0.2–2.4）。两端都不该是「全黑」 */
function ambientFromRatio(ratio) {
  const t = clamp(Number(ratio), 0, 1);
  return 0.2 + t * 2.2;
}

/**
 * mesher 结果 → ViewerScene.setMesh 的入参。
 * 顶点色只在纯色模式传：贴图模式下 mesher 写的是纯白，传进去等同于没有；
 * 而 scene 对 colors:null 会兜底成全白，两种模式都很安全。
 */
function meshPayload(mesh, mode) {
  return {
    positions: mesh.positions,
    normals: mesh.normals,
    uvs: mesh.uvs,
    colors: mode === 'solid' ? mesh.colors : null,
    indices: mesh.indices,
    mode: mode === 'solid' ? 'color' : 'texture',
    bounds: mesh.bounds || undefined,
  };
}

/* ============================================================================
 * §3 演示模型（首屏与「重置」共用）
 * ========================================================================== */

/**
 * 用代码生成一个 32×32×32 的小房子。
 *
 * 为什么手写而不是内置一个 .litematic：仓库里没有真实投影样本，而编造一个二进制文件
 * 既不可审阅也不可维护。这里生成的是标准 VoxelModel（docs/STATUS-MODEL.md §4），
 * 与解析器输出结构完全一致 —— 后续渲染/统计代码不需要为「离线快照」开任何分支。
 *
 * @returns {object} VoxelModel
 */
export function createDemoModel() {
  const N = DEFAULTS.demoSize;
  const palette = [
    'air',
    'grass_block',
    'oak_planks',
    'oak_log',
    'cobblestone',
    'spruce_stairs',
    'glass',
    'oak_door',
    'torch',
    'oak_fence',
  ];
  const ID = Object.fromEntries(palette.map((name, i) => [name, i]));
  const stride = N * N;
  const grid = new Uint8Array(N * N * N);
  const put = (x, y, z, name) => {
    if (x < 0 || y < 0 || z < 0 || x >= N || y >= N || z >= N) return;
    grid[y * stride + z * N + x] = ID[name] || 0;
  };

  const wallFrom = 2;
  const wallTo = N - 3;
  const base = 1;
  const wallTop = 11;

  // 地基：铺两层草地，给建筑一个立足面（也让 Y=0 这层有内容可统计）
  for (let y = 0; y <= base; y++) {
    for (let z = 0; z < N; z++) {
      for (let x = 0; x < N; x++) put(x, y, z, 'grass_block');
    }
  }

  // 墙体：正面留门洞、四面开窗，隔层换材质，让「方块统计」有层次
  for (let y = base + 1; y <= wallTop; y++) {
    for (let z = wallFrom; z <= wallTo; z++) {
      for (let x = wallFrom; x <= wallTo; x++) {
        const onX = x === wallFrom || x === wallTo;
        const onZ = z === wallFrom || z === wallTo;
        if (!onX && !onZ) continue;

        // 门：正面（z 最小）中线 2 格宽、3 格高
        const isDoor = z === wallFrom && (x === 16 || x === 17) && y <= base + 3;
        if (isDoor) { put(x, y, z, 'oak_door'); continue; }

        // 窗：四面各开一排，位置避开四角
        const inWindowBand = y >= base + 4 && y <= base + 5;
        if (inWindowBand && !(onX && onZ) && (x + z) % 3 !== 0) { put(x, y, z, 'glass'); continue; }

        put(x, y, z, (y - base) % 2 === 0 ? 'oak_planks' : 'oak_log');
      }
    }
  }

  // 室内地板与四角梁柱
  for (let z = wallFrom + 1; z <= wallTo - 1; z++) {
    for (let x = wallFrom + 1; x <= wallTo - 1; x++) put(x, base, z, 'oak_planks');
  }
  for (const [cx, cz] of [[wallFrom, wallFrom], [wallFrom, wallTo], [wallTo, wallFrom], [wallTo, wallTo]]) {
    for (let y = base + 1; y <= wallTop; y++) put(cx, y, cz, 'cobblestone');
  }

  // 屋顶：两面坡（人字顶）。每层只铺前后两条檐、逐层向内收一格，中间留空 ——
  // 从侧面看是三角形、从上面看是屋脊，比实心金字塔更像房子，方块也少得多
  for (let layer = 0; layer <= 6; layer++) {
    const y = wallTop + 1 + layer;
    const zFront = wallFrom - 1 + layer;
    const zBack = wallTo + 1 - layer;
    if (zFront > zBack) break;
    for (let x = wallFrom - 1; x <= wallTo + 1; x++) {
      put(x, y, zFront, 'spruce_stairs');
      if (zBack !== zFront) put(x, y, zBack, 'spruce_stairs');
    }
  }

  // 门前小路：从门口铺到模型边缘，让「正面」有方向感
  for (let z = 0; z <= wallFrom; z++) {
    put(16, base, z, 'cobblestone');
    put(17, base, z, 'cobblestone');
  }

  // 门外的火把与院墙：给正面一点细节，也顺便覆盖「小方块」的统计
  put(14, base + 2, wallFrom - 1, 'torch');
  put(19, base + 2, wallFrom - 1, 'torch');
  for (let z = 4; z <= 10; z += 2) {
    put(1, base + 1, z, 'oak_fence');
    put(N - 2, base + 1, z, 'oak_fence');
  }

  // RLE 编码：与解析器输出同一形态，下游（mesher / 统计）不需要为离线快照开分支
  const blocks = [];
  let previous = -1;
  let run = 0;
  for (let i = 0; i < grid.length; i++) {
    const v = grid[i];
    if (v === previous) { run += 1; continue; }
    if (run > 0) blocks.push(previous, run);
    previous = v;
    run = 1;
  }
  if (run > 0) blocks.push(previous, run);

  const model = {
    name: '示例 · 星河小屋',
    size: { x: N, y: N, z: N },
    origin: { x: 0, y: 0, z: 0 },
    palette: palette.slice(),
    regions: [{
      name: 'demo',
      min: { x: 0, y: 0, z: 0 },
      size: { x: N, y: N, z: N },
      blocks,
    }],
    stats: null,
    meta: {
      mcVersion: 0,
      dataVersion: 3953,
      author: '星河社区',
      description: '代码生成的示例建筑：32 × 32 × 32 的教学用房。',
      source: 'demo',
    },
  };
  model.stats = computeStats(model);
  return model;
}

/* ============================================================================
 * §4 解析流水线（纯函数，不碰 DOM）
 * ========================================================================== */

/** 把所有失败的尝试拼成一条可读的诊断信息 */
function describeAttempts(attempts) {
  return attempts
    .filter((a) => a.error)
    .map((a) => `${a.label}: ${a.error.message || a.error}`)
    .join('；');
}

/**
 * NBT 标签树 → 解析器输出。顺序见文件头的取舍 1。
 * 三种解析器的输出都会再交给 buildVoxelModel 归一化（统一调色板 / 相对原点 / 重算统计），
 * 这样「本地解析」和「服务端分块」两条来源最终拿到的是同一种模型形状。
 *
 * @param {object} root nbt/reader.js 的根节点
 * @returns {{kind:string, raw:object}}
 */
function modelFromNbt(root) {
  const attempts = [];
  const guard = (label, fn) => {
    try {
      const out = fn();
      attempts.push({ label, ok: true });
      return out;
    } catch (err) {
      attempts.push({ label, ok: false, error: err });
      vlog.debug(`${label} 解析失败：${err && err.message}`);
      return null;
    }
  };
  const maxBlocks = config.viewer.maxBlocks;

  // 1) litematic：v1 没有 Regions 字段，detectFormat 会误判成 unknown，所以先试
  const litematic = guard('litematic', () => parseLitematic(root, { maxBlocks }));
  if (litematic) return { kind: 'litematic', raw: litematic };

  // 2) 按内容探测格式；探测不出（或探测结果解析失败）时，剩下两种各再试一次
  const detected = guard('detect', () => detectFormat(root)) || 'unknown';
  const order = detected === 'structure'
    ? [['structure', parseStructureNbt], ['schematic', parseSchematic]]
    : [['schematic', parseSchematic], ['structure', parseStructureNbt]];

  for (const [label, fn] of order) {
    const out = guard(label, () => fn(root, { maxBlocks }));
    if (out) return { kind: label, raw: out };
  }

  // 明确的「体积超限」比「格式不认识」对用户有用得多：优先把它抛出来
  const tooLarge = attempts.find((a) => a.error && /TOO_LARGE/.test(String(a.error.code)));
  if (tooLarge) throw tooLarge.error;
  const detail = describeAttempts(attempts);
  throw makeError(`无法识别文件格式（${detail || '没有可解析的区域'}）`, 'NOT_A_PROJECTION');
}

/** 尽力从根标签里读一个可读的文件名，解析失败时右栏也有东西可显示 */
function peekName(root) {
  for (const path of ['Metadata/Name', 'name', 'Schematic/Metadata/Name']) {
    try {
      const v = findValue(root, path, null);
      if (typeof v === 'string' && v.trim()) {
        // 去掉 Minecraft 的 § 颜色/格式控制符，它们只影响展示
        return v.replace(/\u00a7[0-9a-fk-or]/gi, '').trim();
      }
    } catch { /* 未命中就是没有，不必报错 */ }
  }
  return '';
}

/**
 * 读取 + 解压 + 解析 + 构建。只做计算，进度通过 ctx.onStage 上报。
 * @param {Blob} blob
 * @param {{onStage:(stage:string, ratio:number, detail?:string)=>void, isCancelled:()=>boolean}} ctx
 */
async function parseLocally(blob, ctx) {
  ctx.onStage('read', 0.2, `读取 ${fmtBytes(blob.size)}`);
  const buffer = await blob.arrayBuffer();
  if (ctx.isCancelled()) throw makeError('已取消', 'ABORTED');
  if (!buffer.byteLength) throw makeError('文件内容为空', 'EMPTY_FILE');
  ctx.onStage('read', 1, `已读取 ${fmtBytes(buffer.byteLength)}`);

  const head = new Uint8Array(buffer, 0, Math.min(buffer.byteLength, 8));
  const compression = detectCompression(head);
  let reader;
  try {
    reader = new NbtReader(buffer, { maxBytes: 256 * 1024 * 1024 });
  } catch (err) {
    throw err instanceof NbtParseError ? err : makeError(err.message, 'BAD_NBT', err);
  }

  if (compression !== 'none' || !reader.ready) {
    ctx.onStage('inflate', 0.15, compression === 'none' ? '校验数据' : `${compression} 解压中`);
    await yieldToUi();
    try {
      await reader.load();
    } catch (err) {
      throw err instanceof NbtParseError ? err : makeError(`解压失败：${err.message}`, 'BAD_NBT', err);
    }
    if (ctx.isCancelled()) throw makeError('已取消', 'ABORTED');
    ctx.onStage('inflate', 1, compression === 'none' ? '无需解压' : `${compression} → ${fmtBytes(reader.size)}`);
  }

  ctx.onStage('nbt', 0.15, `${fmtBytes(reader.size)} 标签树`);
  await yieldToUi();
  let root;
  try {
    root = reader.readAll();
  } catch (err) {
    throw err instanceof NbtParseError ? err : makeError(`NBT 解析失败：${err.message}`, 'BAD_NBT', err);
  }
  if (ctx.isCancelled()) throw makeError('已取消', 'ABORTED');
  ctx.onStage('nbt', 1, '标签树就绪');

  ctx.onStage('detect', 0.4, '比对文件结构');
  await yieldToUi();
  const nameGuess = peekName(root);
  const parsed = modelFromNbt(root);
  ctx.onStage('detect', 1, parsed.kind);

  if (ctx.isCancelled()) throw makeError('已取消', 'ABORTED');
  ctx.onStage('build', 0.2, `${parsed.kind} → voxel`);
  await yieldToUi();
  let model;
  try {
    // litematic 的解析结果是中间结构，schematic/structure 已经是 VoxelModel 形状；
    // buildVoxelModel 对两者都能吃，输出统一（去命名空间前缀的调色板 + 重算的统计）
    model = buildVoxelModel(parsed.raw);
  } catch (err) {
    throw makeError(`构建体素模型失败：${err.message}`, codeOf(err), err);
  }
  ctx.onStage('build', 1, `${model.regions.length} 个区域 / ${model.palette.length} 种方块`);

  return { model, kind: parsed.kind, nameGuess };
}

/* ============================================================================
 * §5 主应用
 * ========================================================================== */

function createApp() {
  const el = resolveNodes();
  if (!el) {
    vlog.error('投影预览页缺少必需的 DOM 钩子，已放弃初始化');
    return null;
  }

  const state = {
    /** @type {object|null} 当前 VoxelModel */
    model: null,
    /** @type {object|null} buildMesh 的结果（含 bounds / faceCount） */
    mesh: null,
    /** 交给 ui/panel.js 渲染右栏的文件元信息 */
    fileMeta: { name: '', sizeBytes: NaN, source: 'sample' },
    /** 'demo' | 'local' | 'server' | 'sample' */
    origin: 'demo',
    /** 当前层范围（Y 轴，含端点） */
    layerRange: null,
    /**
     * 默认带贴图：web/assets/vendor/mc/ 里已经内置了整份原版贴图（block/item/…，约 800 KB），
     * 且贴图是按需取（只拉模型里真的用到的那几十张），首屏代价很小。
     * 想要纯色示意图时点左栏「纯色」即可。
     */
    mode: 'texture',
    options: { grid: true, axes: false, outline: false, ambient: 0.6 },
    busy: false,
    /** 可被「取消」的那次解析 */
    cancelToken: null,
    disposed: false,
    fps: 0,
  };

  /** @type {ViewerScene|null} */
  let scene = null;
  /** @type {OrbitControls|null} */
  let controls = null;
  /** @type {ViewerUI|null} */
  let ui = null;

  const camera = {
    position: { x: 0, y: 0, z: 1 },
    target: { x: 0, y: 0, z: 0 },
    fov: DEFAULTS.fov,
    near: 0.05,
    far: 4000,
    up: [0, 1, 0],
  };

  /** 贴图图集缓存：同一份调色板只建一次（切换层范围/视角不该重建图集） */
  const atlas = {
    /** @type {object|null} AtlasBuilder.pack() 的结果 */
    packed: null,
    /** @type {object|null} createMesherAdapter() 的结果，直接喂 mesher */
    adapter: null,
    /** 生成它时用的调色板签名 */
    signature: '',
    loading: null,
    reason: '',
  };

  /* ---------------------------------------------------------------- 渲染循环 */

  let rafId = 0;
  let lastFrameAt = 0;
  let hudTimer = 0;
  const fpsWindow = [];

  function renderFrame(now) {
    rafId = 0;
    if (state.disposed || !scene) return;
    if (document.hidden) { lastFrameAt = 0; return; }
    // 上下文丢失期间（浏览器回收显存 / 驱动重置）不画：每帧都失败会把错误卡刷爆。
    // scene 在 webglcontextrestored 后自己重建资源，这里保持循环空转即可。
    if (scene.contextLost) { schedule(); return; }

    const dt = lastFrameAt ? Math.min((now - lastFrameAt) / 1000, 0.25) : 1 / 60;
    lastFrameAt = now;

    try {
      if (controls) controls.update(dt);
      scene.render(camera);
    } catch (err) {
      // 一帧失败不该让整个循环停摆：停掉循环并报错，用户还能重新选文件
      vlog.error('渲染失败，已停止渲染循环', err);
      stopLoop();
      showError(err, { title: '渲染出错' });
      return;
    }

    fpsWindow.push(now);
    while (fpsWindow.length > 2 && now - fpsWindow[0] > 1000) fpsWindow.shift();
    state.fps = fpsWindow.length > 1
      ? (fpsWindow.length - 1) * 1000 / (now - fpsWindow[0])
      : 0;
    schedule();
  }

  function schedule() {
    if (rafId || state.disposed || document.hidden) return;
    rafId = requestAnimationFrame(renderFrame);
  }

  function startLoop() {
    if (rafId || state.disposed) return;
    lastFrameAt = 0;
    schedule();
  }

  function stopLoop() {
    if (rafId) cancelAnimationFrame(rafId);
    rafId = 0;
    lastFrameAt = 0;
  }

  /** HUD 是 aria-hidden 的装饰层，200ms 刷一次就够，逐帧写 DOM 会拖低帧率 */
  function startHudTimer() {
    if (hudTimer) return;
    hudTimer = window.setInterval(() => {
      if (state.disposed) return;
      if (!el.hudFps) return;
      if (el.hudFpsValue) el.hudFpsValue.textContent = state.fps > 0 ? String(Math.round(state.fps)) : '--';
      const level = state.fps >= 50 ? 'good' : state.fps >= 30 ? 'warn' : state.fps > 0 ? 'bad' : 'idle';
      if (el.hudFps.dataset.level !== level) el.hudFps.dataset.level = level;
    }, 200);
  }

  /* ---------------------------------------------------------------- 场景 / 界面 */

  function initScene() {
    try {
      scene = new ViewerScene(el.canvas, {
        sizeElement: el.canvasWrap,
        preserveDrawingBuffer: true,
        maxPixelRatio: 2,
        grid: state.options.grid,
        axes: state.options.axes,
        outline: state.options.outline,
        ambient: ambientFromRatio(state.options.ambient),
      });
      scene.init();
    } catch (err) {
      scene = null;
      vlog.error('WebGL 初始化失败', err);
      return false;
    }

    try {
      controls = new OrbitControls(camera, el.canvas, {
        enableDamping: true,
        dampingFactor: 0.16,
        minDistance: 1.5,
        maxDistance: 6000,
        resetOnDoubleClick: true,
      });
    } catch (err) {
      // 控制器挂了画面还能看，只是不能转；降级而不是整页失败
      vlog.warn('轨道控制器初始化失败，只能看固定视角', err);
      controls = null;
    }
    return true;
  }

  /**
   * 界面层。所有 DOM（工具栏 / 右栏 / 柱状图 / 抽屉 / 截图下载）都交给 ui/panel.js，
   * 本文件只提供数据与动作回调 —— 这样两处不会各自绑一套事件（点一次触发两次渲染）。
   */
  function initUi() {
    try {
      ui = new ViewerUI({
        root: document,
        canvas: el.canvas,
        scene: () => scene,
        controls: () => controls,
        model: () => state.model,
        fileMeta: () => state.fileMeta,
        onRenderMode: (mode) => { setMode(mode); },
        onOption: (key, value) => { applyOption(key, value); },
        onLayerRange: (min, max) => { queueLayerRebuild(min, max); },
        onPickLayer: (layer) => { queueLayerRebuild(layer, layer); },
        onReset: () => { handleReset(); },
        onBeforeCapture: () => { if (scene) scene.render(camera); },
      });
    } catch (err) {
      // 面板初始化失败时页面仍能看图：把原因写进日志，并让错误卡可见
      vlog.error('界面面板初始化失败', err);
      ui = null;
      showError(err, { title: '界面初始化失败', message: '三维画面仍可使用，但工具栏与右栏不可用。请刷新页面重试。' });
      return;
    }

    // 面板把 ambient 当 0–1 的比例用；渲染器要的是 0.2–2.4 的实际强度，这里换算一次
    state.options = { ...ui.getOptions() };
    if (scene) scene.setOptions({ ambient: ambientFromRatio(state.options.ambient) });
  }

  /* ---------------------------------------------------------------- 进度 / 错误 UI */

  let lastProgressAt = 0;

  /**
   * 更新加载遮罩。
   * @param {{percent:number, stage:string, detail:string}} info
   */
  function paintLoading(info) {
    if (!el.loading) return;
    const pct = clamp(Math.round(info.percent), 0, 100);
    if (el.loadingRing) {
      el.loadingRing.style.setProperty('--progress', String(pct));
      el.loadingRing.setAttribute('aria-valuenow', String(pct));
    }
    if (el.loadingBar) el.loadingBar.style.setProperty('--progress', String(pct));
    if (el.loadingPercent) {
      // 百分比只在整数变化时重写：解析期间这里每秒可能被调用几十次
      const text = String(pct);
      if (el.loadingPercent.dataset.pct !== text) {
        el.loadingPercent.dataset.pct = text;
        clear(el.loadingPercent);
        el.loadingPercent.appendChild(document.createTextNode(text));
        el.loadingPercent.appendChild(h('small', {}, '%'));
      }
    }
    if (el.loadingStage) el.loadingStage.textContent = info.stage || '';
    if (el.loadingDetail) el.loadingDetail.textContent = info.detail || '';
  }

  function showLoading(stage, detail) {
    if (!el.loading) return;
    el.loading.hidden = false;
    el.loading.setAttribute('aria-busy', 'true');
    hideError();
    paintLoading({ percent: 0, stage: stage || STAGES.read.stage, detail: detail || '准备中' });
  }

  function hideLoading() {
    if (!el.loading) return;
    el.loading.hidden = true;
    el.loading.setAttribute('aria-busy', 'false');
  }

  function hideError() {
    if (el.error) el.error.hidden = true;
  }

  /**
   * 统一的失败呈现：标题 + 具体原因 + 可操作建议 + 错误码。
   * 解析失败时**保留**当前画面（示例或上一个文件），不要把模型一起清掉。
   */
  function showError(err, overrides = {}) {
    const code = overrides.code || codeOf(err);
    const raw = String((err && err.message) || '');
    const hint = overrides.message || ERROR_HINT[code] || '';
    const title = overrides.title || '无法加载这个文件';

    vlog.warn(`预览失败 ${code}: ${raw}`);

    if (!el.error) {
      bus.emit(EVT.TOAST, { type: 'error', message: `${title}：${raw || hint || code}` });
      return;
    }

    if (el.errorTitle) el.errorTitle.textContent = title;
    if (el.errorMessage) {
      const parts = [];
      if (raw && raw !== title) parts.push(raw);
      if (hint) parts.push(hint);
      el.errorMessage.textContent = parts.join(' ') || '未知错误';
    }
    if (el.errorCode) {
      if (code && code !== 'INTERNAL') {
        el.errorCode.hidden = false;
        el.errorCode.textContent = code;
      } else {
        el.errorCode.hidden = true;
        el.errorCode.textContent = '';
      }
    }
    el.error.hidden = false;
    // 焦点移到「重新选择文件」：键盘 / 读屏用户不用再找一遍
    requestAnimationFrame(() => {
      if (el.errorRetry && el.errorRetry.isConnected && el.error && !el.error.hidden) {
        try { el.errorRetry.focus({ preventScroll: true }); } catch { /* 老浏览器 */ }
      }
    });
  }

  /* ---------------------------------------------------------------- 贴图图集 */

  /** 当前模型的贴图需求签名：调色板变了才需要重建图集 */
  function paletteSignature(model) {
    if (!model || !Array.isArray(model.palette)) return '';
    return model.palette.join('\u0001');
  }

  /** 模型真正用到的贴图名（多面方块展开成各面，去重） */
  function textureNamesFor(model) {
    const names = new Set();
    for (const name of (model && model.palette) || []) {
      if (!name || name === 'air') continue;
      for (const tex of distinctTextures(name)) if (tex) names.add(tex);
    }
    return Array.from(names);
  }

  /**
   * 按需构建贴图图集。同一份调色板只建一次；并发调用共享同一个 Promise。
   * @param {object} [forModel] 要建图集的模型；不传用当前 state.model
   *   （applyModel 在提交新模型之前就要先建好图集，那时 state.model 还指着上一个）
   * @returns {Promise<boolean>} 是否可用（至少画上了一张贴图）
   */
  function ensureAtlas(forModel) {
    const target = forModel || state.model;
    if (!target) return Promise.resolve(false);
    const signature = paletteSignature(target);
    if (atlas.packed && atlas.signature === signature) return Promise.resolve(true);
    if (atlas.loading) return atlas.loading;

    const names = textureNamesFor(target);
    if (!names.length) {
      atlas.reason = '模型里没有需要贴图的方块';
      return Promise.resolve(false);
    }

    showLoading('正在加载方块贴图…', `${names.length} 张贴图`);
    atlas.loading = buildAtlasFromSource(textureSource, names, {
      folder: 'block',
      tileSize: DEFAULTS.atlasTileSize,
      padding: DEFAULTS.atlasPadding,
      onProgress: ({ ratio, done, total }) => {
        paintLoading({
          percent: clamp(ratio, 0, 1) * 100,
          stage: '正在加载方块贴图…',
          detail: `${done}/${total} 张`,
        });
      },
    }).then((packed) => {
      hideLoading();
      if (!packed || !packed.drawn) {
        // 一张都没画上（离线 / 图集目录不存在 / CORS 拒绝）→ 明确告诉用户，留在纯色
        atlas.reason = '一张贴图都没能加载（网络、CORS 或图集目录缺失）';
        atlas.packed = null;
        atlas.adapter = null;
        atlas.signature = '';
        return false;
      }
      atlas.packed = packed;
      atlas.adapter = createMesherAdapter(packed, {
        faceResolver: resolveFacesArray,
        // 图集上传时 UNPACK_FLIP_Y_WEBGL = false（见 scene.setAtlas），所以纹理坐标
        // v=0 对应 canvas 的第一行（顶部）。图集内容也是从顶部往下铺的，
        // 两边一致 —— 这里**不能再翻一次**，否则 v 会落到画布下半部分的空白填充区，
        // 整栋建筑会变成一片灰。flipV:true 只适用于「图集以左下角为原点」的构建器。
        flipV: false,
      });
      atlas.signature = signature;
      atlas.reason = packed.missing.length ? `${packed.missing.length} 张贴图缺失，已用占位色` : '';
      if (scene) {
        try {
          scene.setAtlas(packed.canvas, { flipY: false });
        } catch (err) {
          vlog.error('上传贴图图集失败', err);
          atlas.reason = '贴图无法上传到显卡';
          atlas.packed = null;
          atlas.adapter = null;
          atlas.signature = '';
          return false;
        }
      }
      vlog.info(`贴图图集就绪：${packed.drawn}/${packed.drawn + packed.missing.length} 张，${packed.size}px`);
      return true;
    }).catch((err) => {
      hideLoading();
      atlas.reason = (err && err.message) || '图集构建失败';
      vlog.warn('构建贴图图集失败', err);
      atlas.packed = null;
      atlas.adapter = null;
      atlas.signature = '';
      return false;
    }).finally(() => {
      atlas.loading = null;
    });

    return atlas.loading;
  }

  /**
   * 图集自检：取四个角与中心的像素，判断"图集是不是根本没画上东西"。
   * 返回十六进制色值数组，全一样就说明画出来是纯色（贴图没拼进去）。
   */
  function sampleAtlas(canvas, uvMap) {
    if (!canvas || typeof canvas.getContext !== 'function') return null;
    try {
      const ctx = canvas.getContext('2d', { willReadFrequently: true });
      const w = canvas.width;
      const h = canvas.height;
      const at = (x, y) => {
        const d = ctx.getImageData(Math.min(Math.max(0, x | 0), w - 1), Math.min(Math.max(0, y | 0), h - 1), 1, 1).data;
        return `#${[d[0], d[1], d[2]].map((v) => v.toString(16).padStart(2, '0')).join('')}`;
      };
      const out = { corners: [at(1, 1), at(w - 2, h - 2)] };
      // 更关键的是「某个具体方块那格的中心」是什么颜色 —— 四角全灰很正常（图集没铺满）
      if (uvMap && typeof uvMap.entries === 'function') {
        const probes = {};
        let i = 0;
        for (const [key, rect] of uvMap.entries()) {
          if (i++ >= 5) break;
          const cx = ((rect[0] + rect[2]) / 2) * w;
          const cy = ((rect[1] + rect[3]) / 2) * h;
          probes[key] = at(cx, cy);
        }
        out.probes = probes;
      }
      return out;
    } catch {
      return null;
    }
  }

  /** 右栏「材质来源」段落：如实说明当前用的是贴图还是纯色，以及原因 */
  function renderTextureNote() {
    const node = $('[data-role="texture-source"]');
    if (!node) return;
    if (state.origin === 'demo' || state.origin === 'sample') {
      node.textContent = '当前展示的是站点内置示例结构（由代码生成，未加载任何投影文件），统计口径与真实文件完全一致。';
      return;
    }
    if (state.mode === 'texture' && atlas.packed) {
      node.textContent = atlas.packed.missing.length
        ? `贴图取自站点图集；其中 ${atlas.packed.missing.length} 种方块没有对应贴图，已回退成占位色，不影响几何与统计。`
        : '贴图取自站点图集，按方块 ID 逐面匹配；几何与统计不受贴图影响。';
      return;
    }
    node.textContent = atlas.reason
      ? `贴图不可用（${atlas.reason}），当前按方块平均色渲染；几何与统计不受影响。`
      : '当前按方块平均色渲染，不会请求任何贴图。切到「贴图」模式时才会加载图集，失败会自动退回这里。';
  }

  /* ---------------------------------------------------------------- 网格化 */

  /**
   * 网格化选项。贴图模式必须带图集，否则 mesher 会把每个方块丢到「按名称 hash 的占位贴图块」，
   * 画面看起来像贴图错乱 —— 那种「像 bug 的中间态」比明确退回纯色更糟。
   */
  function meshOptions(layers) {
    const textured = state.mode === 'texture' && !!atlas.adapter;
    return {
      mode: textured ? 'textured' : 'flat',
      // 贴图模式关掉贪心：合并后的大面会把贴图拉伸开，花纹会糊；纯色模式正好相反
      greedy: textured ? false : 'auto',
      layers: layers || state.layerRange,
      atlas: textured ? atlas.adapter : null,
      // 树叶/草这类需要染色的方块在贴图模式下也要带色，否则会是一张灰白贴图
      tint: textured,
      maxCells: 40_000_000,
      maxFaces: 4_000_000,
    };
  }

  /** buildMesh 的错误统一翻译成可读 code */
  function meshError(err) {
    if (err instanceof RangeError) {
      return makeError(err.message, /面数/.test(err.message) ? 'MESH_TOO_LARGE' : 'TOO_MANY_TRIANGLES', err);
    }
    return makeError(err.message, codeOf(err), err);
  }

  /**
   * 把 VoxelModel 变成画面上的一帧：网格化 → 上传 GPU → fitToBox → 首帧 → 右栏。
   * @param {object} model
   * @param {{elapsedMs?:number}} [opts]
   */
  async function applyModel(model, opts = {}) {
    if (!model) throw makeError('模型为空', 'NO_REGIONS');
    if (state.disposed) return;

    const stats = model.stats || computeStats(model);
    model.stats = stats;
    // 先算好新的层范围再动 state：中途失败时 state 还指着上一个能看的模型
    const maxLayer = Math.max(0, (stats.byLayer ? stats.byLayer.length : model.size.y) - 1);
    const nextRange = normalizeRange(state.layerRange, maxLayer);

    paintStage('stats', 0.6, `${count(stats.totalBlocks)} 个方块 / ${count(stats.blockTypes)} 种`);
    await yieldToUi();

    paintStage('mesh', 0.1, `${model.size.x} × ${model.size.y} × ${model.size.z} 体素`);
    await yieldToUi();

    // 贴图模式必须先把图集建好再网格化 —— 网格要按图集算 UV。
    // 一张都拉不到就当场退回纯色，而不是让着色器采样一张空纹理（那样画面会发黑）。
    if (state.mode === 'texture' && !atlas.adapter) {
      const ok = await ensureAtlas(model);
      if (!ok) {
        state.mode = 'solid';
        vlog.warn('贴图不可用，已回退纯色渲染', atlas.reason);
      }
    }

    let mesh;
    try {
      mesh = buildMesh(model, meshOptions(nextRange));
    } catch (err) {
      throw meshError(err);
    }
    if (Array.isArray(mesh.warnings) && mesh.warnings.length) {
      vlog.info('网格化提示', mesh.warnings.slice(0, 6));
    }
    // 一个面都没有 = 选区里全是空气。这时 fitToBox 会把相机怼到包围盒中心，
    // 画面一片空白像是渲染坏了；直接告诉用户原因更有用
    if (!mesh.faceCount) throw makeError('当前层范围里没有任何可见方块（选区可能是空的）', 'EMPTY_MESH');

    // 校验通过，正式提交
    state.model = model;
    state.layerRange = nextRange;
    state.mesh = mesh;

    paintStage('mesh', 1, `${count(mesh.faceCount)} 个面 / ${count(mesh.triangleCount)} 个三角形`);
    await yieldToUi();

    paintStage('gpu', 0.3, '写入顶点 / 索引缓冲');
    if (scene) {
      try {
        scene.setMesh(meshPayload(mesh, state.mode));
      } catch (err) {
        throw makeError(`上传显卡失败：${err.message}`, 'GPU_UPLOAD_FAILED', err);
      }
      scene.setOptions({
        grid: state.options.grid,
        axes: state.options.axes,
        outline: state.options.outline,
        ambient: ambientFromRatio(state.options.ambient),
      });
    }
    paintStage('gpu', 1, scene ? '显卡缓冲就绪' : '跳过（无 WebGL）');

    fitToBox(mesh.bounds || {
      min: { x: 0, y: 0, z: 0 },
      max: { x: model.size.x, y: model.size.y, z: model.size.z },
    });

    paintStage('first', 0.5, '绘制首帧');
    await yieldToUi();
    if (scene) {
      try { scene.render(camera); } catch (err) { vlog.warn('首帧渲染失败', err); }
    }

    // 右栏 / 柱状图 / 方块统计 / 层范围 / 工具栏可用态都交给面板
    if (ui) {
      try {
        ui.setModel(model, state.fileMeta);
        ui.setLayerRange(nextRange.min, nextRange.max);
      } catch (err) {
        vlog.error('右栏渲染失败', err);
      }
    }
    syncHud(model, stats);
    // 有画面之后空状态卡片就该让位；不用 dom.hide() 是因为它会写内联 display，
    // 而 viewer.css 的 `.viewer-canvas-wrap > .dropzone` 里还有自己的定位规则
    if (el.dropzone) el.dropzone.hidden = true;

    bus.emit(EVT.VIEWER_LOADED, {
      name: model.name,
      size: model.size,
      stats,
      source: state.origin,
      triangles: mesh.triangleCount,
      elapsedMs: opts.elapsedMs || 0,
    });
  }

  function fitToBox(bounds) {
    if (!controls) return;
    try {
      controls.fitToBox(bounds, { padding: 1.35 });
    } catch (err) {
      vlog.warn('相机自动取景失败', err);
    }
  }

  function syncHud(model, stats) {
    const blocksValue = el.hudBlocks ? $('.viewer-hud__value', el.hudBlocks) : null;
    const sizeValue = el.hudSize ? $('.viewer-hud__value', el.hudSize) : null;
    if (blocksValue) blocksValue.textContent = stats ? compact(stats.totalBlocks) : '--';
    if (sizeValue) sizeValue.textContent = model ? `${model.size.x}×${model.size.y}×${model.size.z}` : '--';
  }

  /* ---------------------------------------------------------------- 进度上报 */

  /** 当前载入路径的阶段顺序；由 setStageSequence 在每次载入前重设 */
  let stageKeys = ['read', 'inflate', 'nbt', 'detect', 'build', 'stats', 'mesh', 'gpu', 'first'];

  /** 单阶段进度（ratio 0..1）换算成整条流水线的百分比 */
  function paintStage(key, ratio, detail) {
    const cfg = STAGES[key];
    if (!cfg) return;
    const order = stageKeys.indexOf(key);
    const prevEnd = order > 0 ? STAGES[stageKeys[order - 1]].progress : 0;
    const percent = prevEnd + (cfg.progress - prevEnd) * clamp(ratio, 0, 1);
    const evt = progressEvent(key, percent / 100, cfg.stage, detail || cfg.detail);
    // 同一阶段内部变化很密集（解压 / 网格化的子步骤），50ms 内只画一次
    const now = nowMs();
    if (now - lastProgressAt < 50 && ratio < 1) return;
    lastProgressAt = now;
    paintLoading({ percent: evt.percent, stage: evt.status, detail: evt.detail });
    bus.emit(EVT.VIEWER_PROGRESS, evt);
  }

  /** 阶段键实际走哪条路：本地解析没有「上传」，服务端解析跳过本地各步 */
  function setStageSequence(kind) {
    if (kind === 'server') stageKeys = ['read', 'upload', 'detect', 'build', 'stats', 'mesh', 'gpu', 'first'];
    else if (kind === 'file') stageKeys = ['read', 'inflate', 'nbt', 'detect', 'build', 'stats', 'mesh', 'gpu', 'first'];
    else stageKeys = ['build', 'stats', 'mesh', 'gpu', 'first'];
  }

  /* ---------------------------------------------------------------- 载入入口 */

  function newToken() {
    const token = {
      cancelled: false,
      start: nowMs(),
      cancel() { token.cancelled = true; },
      isCancelled: () => token.cancelled || state.disposed,
    };
    state.cancelToken = token;
    return token;
  }

  async function runLoad(task) {
    if (state.busy) {
      // 并发载入会让旧的那次覆盖新画面；直接忽略并提示，而不是排成一队
      bus.emit(EVT.TOAST, { type: 'warn', message: '正在解析另一个文件，请等它完成' });
      return null;
    }
    state.busy = true;
    const token = newToken();
    showLoading();
    try {
      const out = await task(token);
      hideLoading();
      if (token.isCancelled()) return null;
      hideError();
      return out;
    } catch (err) {
      hideLoading();
      if (token.isCancelled() || codeOf(err) === 'ABORTED') {
        bus.emit(EVT.TOAST, { type: 'info', message: '已取消解析' });
        return null;
      }
      showError(err);
      return null;
    } finally {
      state.busy = false;
      if (state.cancelToken === token) state.cancelToken = null;
    }
  }

  /* ---------------------------------------------------------------- 文件 → 模型 */

  /**
   * 载入一个本地 File/Blob：小于 maxLocalBytes 走本地解析，否则上传服务端。
   * @param {File|Blob} file
   * @param {{name?:string}} [meta]
   * @returns {Promise<object|null>} 成功返回 VoxelModel
   */
  async function loadFile(file, meta = {}) {
    if (!file || typeof file.size !== 'number') {
      showError(makeError('没有拿到文件内容', 'EMPTY_FILE'));
      return null;
    }
    const name = String(meta.name || file.name || '未命名投影');
    const ext = extname(name);

    if (ext && !ACCEPTED_EXT.includes(ext)) {
      showError(makeError(`不支持的文件类型：${ext}`, 'BAD_EXT'));
      return null;
    }
    if (!file.size) {
      showError(makeError('文件内容为空（0 字节）', 'EMPTY_FILE'));
      return null;
    }
    if (file.size > config.viewer.maxUploadBytes) {
      showError(makeError(
        `文件 ${fmtBytes(file.size)}，超过 ${fmtBytes(config.viewer.maxUploadBytes)} 上限`,
        'TOO_LARGE',
      ));
      return null;
    }

    const remote = file.size >= config.viewer.maxLocalBytes;
    setStageSequence(remote ? 'server' : 'file');

    return runLoad(async (token) => {
      const ctx = {
        onStage: (key, ratio, detail) => {
          if (!token.isCancelled()) paintStage(key, ratio, detail);
        },
        isCancelled: token.isCancelled,
      };

      let model;
      let kind = ext ? ext.replace('.', '') : 'unknown';

      if (remote) {
        paintStage('read', 0.1, `准备上传 ${fmtBytes(file.size)}`);
        // 超过 2 MB 才走网络：这是契约里对用户承诺的隐私边界，
        // 本地解析失败也绝不偷偷改成上传
        const payload = await api.viewer.parse(file, name, {
          onProgress: (ratio) => ctx.onStage('upload', ratio, `${Math.round(clamp(ratio, 0, 1) * 100)}%`),
          maxBytes: config.viewer.maxUploadBytes,
          format: 'chunked',
        });
        if (token.isCancelled()) throw makeError('已取消', 'ABORTED');
        paintStage('upload', 1, '服务端解析完成');
        await yieldToUi();
        paintStage('detect', 0.5, '解析服务端返回');
        model = fromChunkedJSON(payload);
        kind = (payload && (payload.format || payload.kind)) || kind;
      } else {
        const out = await parseLocally(file, ctx);
        model = out.model;
        kind = out.kind;
        if (out.nameGuess && (!model.name || model.name === '未命名投影')) model.name = out.nameGuess;
      }

      if (token.isCancelled()) throw makeError('已取消', 'ABORTED');
      if (!model || !Array.isArray(model.regions) || model.regions.length === 0) {
        throw makeError('文件里没有任何区域', 'NO_REGIONS');
      }
      if (!model.name) model.name = name.replace(/\.[^.]+$/, '');

      // 备份「上一个能看的来源」：applyModel 中途失败时右栏必须还显示旧文件的信息，
      // 否则会出现「画的是示例、右栏写着刚才那个坏文件」的错位
      const prevOrigin = state.origin;
      const prevMeta = state.fileMeta;
      state.origin = remote ? 'server' : 'local';
      state.fileMeta = { name, sizeBytes: file.size, source: remote ? 'server' : 'local' };
      // 新文件沿用之前的层范围没有意义：先全选，用户再自己收
      state.layerRange = null;

      setStageSequence('model');
      const elapsed = Math.round(nowMs() - token.start);
      try {
        await applyModel(model, { elapsedMs: elapsed });
      } catch (err) {
        state.origin = prevOrigin;
        state.fileMeta = prevMeta;
        throw err;
      }
      paintStage('first', 1, `用时 ${duration(elapsed)}`);
      vlog.info(`载入完成：${model.name}（${kind}，${fmtBytes(file.size)}，${duration(elapsed)}）`);
      return model;
    });
  }

  /* ---------------------------------------------------------------- 示例 */

  /** 载入内置演示模型（首屏与「重置」用） */
  async function loadDemo({ silent = false } = {}) {
    const run = async () => {
      const model = createDemoModel();
      const prevOrigin = state.origin;
      const prevMeta = state.fileMeta;
      state.origin = 'demo';
      state.fileMeta = { name: model.name, sizeBytes: NaN, source: 'sample' };
      state.layerRange = null;
      try {
        await applyModel(model);
      } catch (err) {
        state.origin = prevOrigin;
        state.fileMeta = prevMeta;
        throw err;
      }
    };

    if (silent) {
      // 首屏路径：不显示遮罩、不进 busy 态，失败也只是没有初始画面
      try {
        await run();
      } catch (err) {
        vlog.warn('首屏示例模型构建失败', err);
      }
      return state.model;
    }

    setStageSequence('model');
    return runLoad(async (token) => {
      if (token.isCancelled()) return null;
      await run();
      return state.model;
    });
  }

  /**
   * 载入服务端内置示例（api.viewer.samples 里的一条）。需要闸机 key，调用方先 waitForGate。
   * 任何异常都吞成 false —— 「示例拿不到」不该盖住用户已经看到的演示模型。
   * @param {string} id
   * @returns {Promise<object|false>}
   */
  async function loadBuiltinSample(id) {
    try {
      const list = await api.viewer.samples();
      const samples = (list && Array.isArray(list.samples)) ? list.samples : [];
      const hit = samples.find((s) => String(s.id) === String(id)) || null;
      if (!hit || !hit.url) {
        vlog.info(`示例列表里没有 id=${id}`);
        return false;
      }
      const res = await fetch(hit.url, { cache: 'no-store', credentials: 'omit', mode: 'cors' });
      if (!res.ok) throw makeError(`示例下载失败 HTTP ${res.status}`, 'NETWORK');
      const blob = await res.blob();
      const name = hit.name || `${hit.id}.litematic`;
      // 统一走 loadFile：示例和用户拖进来的文件要经过同一条解析 / 尺寸校验路径
      const file = typeof File === 'function' ? new File([blob], name) : blob;
      const out = await loadFile(file, { name });
      if (out) {
        state.origin = 'sample';
        state.fileMeta = { ...state.fileMeta, source: 'sample' };
        if (ui) ui.setModel(state.model, state.fileMeta);
        renderTextureNote();
      }
      return out || false;
    } catch (err) {
      vlog.info(`内置示例 ${id} 不可用：${err && err.message}`);
      return false;
    }
  }

  /* ---------------------------------------------------------------- 层范围 */

  function layerMax() {
    const layers = state.model && state.model.stats && Array.isArray(state.model.stats.byLayer)
      ? state.model.stats.byLayer.length
      : 0;
    return Math.max(0, layers - 1);
  }

  function normalizeRange(range, max) {
    if (!(max > 0)) return { min: 0, max: 0 };
    if (!range) return { min: 0, max };
    const lo = clamp(Math.trunc(Number(range.min) || 0), 0, max);
    const hi = clamp(Math.trunc(Number(range.max) || 0), 0, max);
    return lo <= hi ? { min: lo, max: hi } : { min: hi, max: lo };
  }

  /** 用当前范围 + 渲染模式重新网格化并上传 */
  async function rebuildMesh() {
    if (!state.model) return null;
    let mesh;
    try {
      mesh = buildMesh(state.model, meshOptions());
    } catch (err) {
      throw meshError(err);
    }
    state.mesh = mesh;
    if (scene) {
      try {
        scene.setMesh(meshPayload(mesh, state.mode));
      } catch (err) {
        throw makeError(`上传显卡失败：${err.message}`, 'GPU_UPLOAD_FAILED', err);
      }
    }
    if (el.hudBlocks) {
      const value = $('.viewer-hud__value', el.hudBlocks);
      if (value) value.textContent = compact(mesh.blockCount);
    }
    // 层范围可能正好落在一段空气上（比如屋顶以上的空层）。这不是错误，
    // 但画布会变空，必须用一句提示解释，否则用户以为程序坏了
    if (!mesh.faceCount) {
      bus.emit(EVT.TOAST, {
        type: 'info',
        message: `Y ${state.layerRange ? state.layerRange.min : 0}–${state.layerRange ? state.layerRange.max : 0} 之间没有方块，画布暂时为空`,
      });
    }
    return mesh;
  }

  let rangeTimer = 0;
  let rangeJob = 0;

  /**
   * 界面滑块驱动的重建：合并连续输入（拖动时每 ~100ms 一次事件）。
   * 直接每个事件都重建会把主线程占满，滑块会跟手丢帧。
   */
  function queueLayerRebuild(min, max) {
    if (!state.model) return;
    const next = normalizeRange({ min, max }, layerMax());
    const prev = state.layerRange;
    if (prev && prev.min === next.min && prev.max === next.max && state.mesh) return;
    state.layerRange = next;
    clearTimeout(rangeTimer);
    rangeTimer = window.setTimeout(() => {
      if (state.disposed) return;
      runLayerRebuild(next, prev);
    }, 120);
  }

  async function runLayerRebuild(next, prev) {
    const job = ++rangeJob;
    try {
      const mesh = await rebuildMesh();
      // 期间又拖了一次：这一份结果已经过期，丢弃（下一次重建会覆盖它）
      if (job !== rangeJob) return null;
      return mesh;
    } catch (err) {
      // 重建失败时回到原范围，画面与右栏读数保持一致
      state.layerRange = prev;
      if (prev && ui) ui.setLayerRange(prev.min, prev.max);
      showError(err, { title: '重建网格失败' });
      return null;
    }
  }

  /**
   * 设置层范围（对外 API）。只重建网格，不重新解析文件 —— 这是它能做到「拖动即时」的原因。
   * @param {number} min @param {number} max
   */
  async function setLayerRange(min, max) {
    if (!state.model) {
      bus.emit(EVT.TOAST, { type: 'info', message: '还没有载入投影，层范围暂时无效' });
      return null;
    }
    clearTimeout(rangeTimer);
    const next = normalizeRange({ min, max }, layerMax());
    const prev = state.layerRange;
    if (prev && prev.min === next.min && prev.max === next.max && state.mesh) return state.mesh;
    state.layerRange = next;
    if (ui) ui.setLayerRange(next.min, next.max);
    return runLayerRebuild(next, prev);
  }

  /* ---------------------------------------------------------------- 渲染模式 */

  /**
   * 切换渲染模式。贴图是**按需**的：第一次点才去取图集；取不到就说明原因并留在纯色模式，
   * 而不是让用户对着一张「贴图加载中」的画布猜发生了什么。
   */
  async function setMode(mode) {
    const next = mode === 'solid' ? 'solid' : 'texture';
    if (next === state.mode) return;
    if (next === 'texture') {
      const ok = await ensureAtlas();
      if (!ok) {
        bus.emit(EVT.TOAST, {
          type: 'warn',
          message: `贴图不可用（${atlas.reason || '未知原因'}），已保持纯色模式`,
        });
        renderTextureNote();
        // 让界面回到纯色：这次调用会走下面的分支完成一次重建
        if (ui) ui.setRenderMode('solid');
        return;
      }
    } else if (scene) {
      // 纯色模式不绑定图集：解掉可以省一张纹理，也避免误用
      try { scene.setAtlas(null); } catch { /* 本来就没绑定 */ }
    }

    state.mode = next;
    renderTextureNote();
    if (!state.model) return;
    try {
      await rebuildMesh();
      if (scene) scene.render(camera);
    } catch (err) {
      showError(err, { title: '切换渲染模式失败' });
    }
  }

  /** 显示选项：面板已把值写进 DOM，这里同步到状态与渲染器 */
  function applyOption(key, value) {
    if (key === 'ambient') {
      state.options.ambient = clamp(Number(value) || 0, 0, 1);
      if (scene) scene.setOptions({ ambient: ambientFromRatio(state.options.ambient) });
      return;
    }
    if (key === 'grid' || key === 'axes' || key === 'outline') {
      state.options[key] = !!value;
      if (scene) scene.setOptions({ [key]: state.options[key] });
    }
  }

  /** 面板的「重置」：相机已复位、选项已回默认值，这里把模式与画面同步过来 */
  function handleReset() {
    const wanted = ui ? ui.getRenderMode() : 'solid';
    // resetOptions() 会把按钮画成「贴图」，但图集未必可用；走一遍 setMode 让状态与界面一致
    if (wanted === 'texture' && !atlas.packed) {
      setMode('texture');
      return;
    }
    state.mode = wanted;
    renderTextureNote();
    if (state.model && state.mesh) {
      rebuildMesh().then(() => { if (scene) scene.render(camera); }).catch((err) => {
        showError(err, { title: '重置后重建网格失败' });
      });
    }
  }

  /* ---------------------------------------------------------------- 截图 */

  /** 导出当前帧为 PNG（真正干活的是 ui/panel.js，它知道文件名与下载细节） */
  async function screenshot() {
    if (!ui) {
      bus.emit(EVT.TOAST, { type: 'warn', message: '界面未就绪，暂时无法截图' });
      return false;
    }
    if (!state.model || !scene) {
      bus.emit(EVT.TOAST, { type: 'info', message: '先载入一个投影再截图' });
      return false;
    }
    return ui.screenshot();
  }

  /* ---------------------------------------------------------------- 拖拽 */

  const drag = { depth: 0, timer: 0 };

  function setDragActive(active) {
    el.canvasWrap.classList.toggle('is-dragover', active);
    if (el.dropveil) el.dropveil.hidden = !active;
    if (el.dropzone) el.dropzone.classList.toggle('is-dragover', active);
  }

  function hasFiles(event) {
    const dt = event.dataTransfer;
    if (!dt) return false;
    if (dt.types && Array.from(dt.types).includes('Files')) return true;
    return Array.from(dt.items || []).some((it) => it.kind === 'file');
  }

  function bindDragAndDrop() {
    // dragover / drop 都必须在 window 上 preventDefault，否则浏览器会直接用文件替换掉整个页面
    const onDragEnter = (event) => {
      if (!hasFiles(event)) return;
      drag.depth += 1;
    };
    const onDragOver = (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      if (event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
      setDragActive(true);
    };
    const onDragLeave = (event) => {
      drag.depth = Math.max(0, drag.depth - 1);
      // 拖出窗口时 relatedTarget 为 null；否则计数没归零就留着高亮
      if (drag.depth === 0 || event.relatedTarget === null) {
        clearTimeout(drag.timer);
        drag.timer = window.setTimeout(() => {
          if (drag.depth === 0) setDragActive(false);
        }, 120);
      }
    };
    const onDrop = (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      drag.depth = 0;
      setDragActive(false);
      const files = Array.from((event.dataTransfer && event.dataTransfer.files) || []);
      if (!files.length) return;
      // 一次拖多个文件只取第一个：多文件合并成场景超出本页契约
      if (files.length > 1) {
        bus.emit(EVT.TOAST, { type: 'info', message: '一次只能预览一个文件，已选择第一个' });
      }
      loadFile(files[0], { name: files[0].name });
    };
    // 拖到页面其它地方松手时，浏览器默认会打开这个文件把页面顶掉
    const guard = (event) => {
      if (!hasFiles(event)) return;
      event.preventDefault();
      if (event.type === 'dragover' && event.dataTransfer) event.dataTransfer.dropEffect = 'copy';
    };

    window.addEventListener('dragenter', onDragEnter, false);
    window.addEventListener('dragover', onDragOver, false);
    window.addEventListener('dragleave', onDragLeave, false);
    window.addEventListener('drop', onDrop, false);
    document.addEventListener('dragover', guard, false);
    document.addEventListener('drop', guard, false);

    return () => {
      window.removeEventListener('dragenter', onDragEnter, false);
      window.removeEventListener('dragover', onDragOver, false);
      window.removeEventListener('dragleave', onDragLeave, false);
      window.removeEventListener('drop', onDrop, false);
      document.removeEventListener('dragover', guard, false);
      document.removeEventListener('drop', guard, false);
      clearTimeout(drag.timer);
    };
  }

  /* ---------------------------------------------------------------- 主题按钮 */

  let offTheme = null;

  function bindThemeToggle() {
    const btn = $('[data-theme-toggle]', document);
    if (!btn) return;

    const META = {
      light: { icon: 'sun', label: '浅色' },
      dark: { icon: 'moon', label: '深色' },
      system: { icon: 'monitor', label: '跟随系统' },
    };

    const render = () => {
      const pref = getTheme();
      const current = META[pref] || META.system;
      const next = META[THEMES[(THEMES.indexOf(pref) + 1) % THEMES.length]] || META.light;
      clear(btn);
      btn.appendChild(icon(current.icon, { size: 18 }));
      btn.setAttribute('aria-label', `切换主题（当前：${current.label}，点击切换到${next.label}）`);
      btn.setAttribute('title', `当前主题：${current.label}`);
      btn.dataset.theme = pref;
    };

    btn.addEventListener('click', (event) => {
      event.preventDefault();
      try { cycleTheme(); } catch (err) { vlog.warn('切换主题失败', err); }
      render();
    });
    offTheme = bus.on(EVT.THEME_CHANGED, render);
    render();
  }

  /* ---------------------------------------------------------------- 事件绑定 */

  const cleanups = [];

  function bindUiEvents() {
    const openFile = () => {
      if (!el.fileInput) {
        bus.emit(EVT.TOAST, { type: 'warn', message: '当前浏览器不支持文件选择' });
        return;
      }
      // 清空 value：连续选同一个文件也要触发 change
      el.fileInput.value = '';
      el.fileInput.click();
    };

    // 「打开文件」按钮在左栏（面板不管它，这是本页的入口动作）
    cleanups.push(on(el.toolbar || document, 'click', '[data-role="open-file"]', () => openFile()));

    // 空状态卡片本身是 <button>：Enter/Space 已由原生行为派发 click，这里只拦默认提交
    if (el.dropzone) {
      const onDropzoneClick = (event) => { event.preventDefault(); openFile(); };
      el.dropzone.addEventListener('click', onDropzoneClick);
      cleanups.push(() => el.dropzone.removeEventListener('click', onDropzoneClick));
    }

    if (el.fileInput) {
      const onChange = () => {
        const file = el.fileInput.files && el.fileInput.files[0];
        if (file) loadFile(file, { name: file.name });
      };
      el.fileInput.addEventListener('change', onChange);
      cleanups.push(() => el.fileInput.removeEventListener('change', onChange));
    }

    // 取消解析
    if (el.cancelLoad) {
      const onCancel = () => {
        if (state.cancelToken) state.cancelToken.cancel();
        hideLoading();
      };
      el.cancelLoad.addEventListener('click', onCancel);
      cleanups.push(() => el.cancelLoad.removeEventListener('click', onCancel));
    }

    // 错误卡：重试 = 重新打开文件选择框；关闭 = 收起错误（画面保持上一个模型）
    if (el.errorRetry) {
      const onRetry = () => { hideError(); openFile(); };
      el.errorRetry.addEventListener('click', onRetry);
      cleanups.push(() => el.errorRetry.removeEventListener('click', onRetry));
    }
    if (el.errorDismiss) {
      const onDismiss = () => hideError();
      el.errorDismiss.addEventListener('click', onDismiss);
      cleanups.push(() => el.errorDismiss.removeEventListener('click', onDismiss));
    }

    // Esc 关错误卡。抽屉的 Esc 由 ui/panel.js 负责，两者互不干扰
    const onKeyDown = (event) => {
      if (event.key === 'Escape' && el.error && !el.error.hidden) hideError();
    };
    document.addEventListener('keydown', onKeyDown);
    cleanups.push(() => document.removeEventListener('keydown', onKeyDown));
  }

  function bindVisibility() {
    const onVisibility = () => {
      if (document.hidden) {
        stopLoop();
        state.fps = 0;
      } else {
        startLoop();
      }
    };
    document.addEventListener('visibilitychange', onVisibility);
    cleanups.push(() => document.removeEventListener('visibilitychange', onVisibility));
  }

  /* ---------------------------------------------------------------- URL 参数 */

  function queryParam(name) {
    const search = typeof location !== 'undefined' ? location.search : '';
    if (search) {
      const v = new URLSearchParams(search).get(name);
      if (v !== null && v !== '') return v;
    }
    // 站点用的是 hash 路由，参数也可能挂在 #/path?sample=xxx 上
    const hash = typeof location !== 'undefined' ? location.hash : '';
    const q = hash.indexOf('?');
    if (q >= 0) {
      const v = new URLSearchParams(hash.slice(q + 1)).get(name);
      if (v !== null && v !== '') return v;
    }
    return null;
  }

  /* ---------------------------------------------------------------- 启动 */

  let booted = false;
  /** 闸机启动 Promise（boot 里赋值；只给「值得等几秒」的场景用） */
  let gatePromise = Promise.resolve();

  async function boot() {
    if (booted) return publicApi;
    booted = true;

    // 主题必须最先初始化：tokens.css 只认 html[data-theme]，晚一步就会白屏闪一下
    try { initTheme(); } catch (err) { vlog.warn('主题初始化失败', err); }
    // 页脚备案信息：投影页不走站点模块，这里补一次 /meta（闸机就绪后自动重试）
    refreshSiteMeta();
    try { mountDemoBadge(); } catch (err) { vlog.warn('DEMO 角标挂载失败', err); }
    try {
      // 闸机只有 ≥2MB 上传和「内置示例列表」用得上，所以这里绝不 await：
      // 首屏不能等 PoW 算完
      mountGateOverlay();
      gatePromise = Promise.resolve(gate.boot()).catch((err) => {
        vlog.info(`闸机启动失败（本地解析仍可用）：${err && err.message}`);
      });
    } catch (err) {
      vlog.warn('闸机初始化异常', err);
      gatePromise = Promise.resolve();
    }

    if (el.fileInput) el.fileInput.accept = ACCEPTED_EXT.join(',');
    const yearEl = $('[data-role="footer-year"]');
    if (yearEl) yearEl.textContent = String(new Date().getFullYear());

    const glOk = initScene();
    initUi();
    bindUiEvents();
    bindThemeToggle();
    cleanups.push(bindDragAndDrop());
    bindVisibility();

    if (glOk) {
      startLoop();
      startHudTimer();
    } else {
      // 画布不可用时仍要把离线快照填进右栏，否则页面看起来像没加载
      showError(makeError('WebGL 不可用', 'NO_WEBGL'), {
        title: '当前设备无法显示三维预览',
        message: '浏览器或显卡驱动不支持 WebGL。右栏的方块统计仍然可以查看，也可以换一台设备打开。',
      });
    }

    // 首屏先给东西看：示例模型本地生成，不依赖网络，也不等闸机
    await loadDemo({ silent: true });

    // ?sample=<id> 才去取服务端内置示例。放在演示模型之后：
    // 用户至少已经看到画面，示例请求慢或失败都不会让画布空着
    const sampleId = queryParam('sample');
    if (sampleId) {
      waitForGate(6000)
        .then((ready) => (ready ? loadBuiltinSample(sampleId) : false))
        .then((ok) => {
          if (!ok && !state.disposed) {
            bus.emit(EVT.TOAST, { type: 'info', message: '内置示例暂不可用，已显示本地生成的示例建筑' });
          }
        })
        .catch((err) => vlog.info(`内置示例加载失败：${err && err.message}`));
    }

    const onPageHide = () => stopLoop();
    // 从 bfcache（Safari/Chrome 后退缓存）恢复时 pagehide 已经触发过、循环停了，
    // pageshow 里必须重新起循环，否则用户返回这一页会看到一张冻结的画布
    const onPageShow = (event) => {
      if (event.persisted && !state.disposed) startLoop();
    };
    window.addEventListener('pagehide', onPageHide);
    window.addEventListener('pageshow', onPageShow);
    cleanups.push(() => {
      window.removeEventListener('pagehide', onPageHide);
      window.removeEventListener('pageshow', onPageShow);
    });

    vlog.info('投影预览已就绪', { webgl: glOk, source: state.origin });
    return publicApi;
  }

  /**
   * 有限等待闸机就绪。只给需要 key 的路径用（内置示例），超时就当没等到，绝不阻塞首屏。
   * @param {number} ms
   */
  async function waitForGate(ms) {
    if (gate.isReady()) return true;
    const timeout = new Promise((resolve) => setTimeout(() => resolve('timeout'), ms));
    try {
      const out = await Promise.race([gatePromise.then(() => 'ready'), timeout]);
      if (out === 'timeout') {
        vlog.info('等待闸机超时，先按本地能力继续');
        return false;
      }
      return gate.isReady();
    } catch {
      return false;
    }
  }

  /* ---------------------------------------------------------------- 销毁 */

  function destroy() {
    if (state.disposed) return;
    state.disposed = true;
    stopLoop();
    clearTimeout(rangeTimer);
    if (hudTimer) { clearInterval(hudTimer); hudTimer = 0; }
    for (const off of cleanups.splice(0)) {
      try { off(); } catch { /* 解绑失败不影响后续清理 */ }
    }
    if (offTheme) { try { offTheme(); } catch { /* noop */ } offTheme = null; }
    if (ui) { try { ui.destroy(); } catch { /* noop */ } ui = null; }
    if (controls) { try { controls.dispose(); } catch { /* noop */ } controls = null; }
    if (scene) { try { scene.destroy(); } catch { /* noop */ } scene = null; }
    atlas.packed = null;
    atlas.adapter = null;
    atlas.signature = '';
    state.model = null;
    state.mesh = null;
  }

  /* ---------------------------------------------------------------- 对外接口 */

  const publicApi = {
    /**
     * 载入投影：接受 File / Blob，也接受一个 http(s) 地址（内部先下载成 Blob）。
     * @param {File|Blob|string} fileOrUrl
     * @param {{name?:string}} [meta]
     * @returns {Promise<object|null>} 成功返回 VoxelModel，失败返回 null（错误已上屏）
     */
    async loadFile(fileOrUrl, meta) {
      if (typeof fileOrUrl === 'string') {
        let blob = null;
        try {
          const res = await fetch(fileOrUrl, { cache: 'no-store', credentials: 'omit' });
          if (!res.ok) throw makeError(`下载失败 HTTP ${res.status}`, 'NETWORK');
          blob = await res.blob();
        } catch (err) {
          showError(err);
          return null;
        }
        const fallbackName = (fileOrUrl.split('/').pop() || 'download.litematic').split('?')[0];
        return loadFile(blob, { name: (meta && meta.name) || fallbackName });
      }
      return loadFile(fileOrUrl, meta || {});
    },
    /** 设置层范围（Y 轴，含端点）；只重建网格 */
    setLayerRange(min, max) {
      return setLayerRange(min, max);
    },
    /** 导出当前帧为 PNG，返回是否成功 */
    screenshot() {
      return screenshot();
    },
    /** 回到初始状态：复位视角与显示选项，并重新载入示例模型 */
    async reset() {
      if (ui) ui.resetView();
      hideError();
      await loadDemo({ silent: true });
      return true;
    },
    /** 只读状态快照，调试与自动化用 */
    getState() {
      return {
        origin: state.origin,
        name: state.model ? state.model.name : null,
        size: state.model ? { ...state.model.size } : null,
        layerRange: state.layerRange ? { ...state.layerRange } : null,
        mode: state.mode,
        options: { ...state.options },
        fps: Math.round(state.fps),
        busy: state.busy,
        triangles: state.mesh ? state.mesh.triangleCount : 0,
        texture: {
          ready: !!atlas.packed,
          reason: atlas.reason,
          loading: !!atlas.loading,
          // 图集自检：出问题时不用开 DevTools，从 getState() 就能看出是
          // "一张没画上"（drawn=0）还是"画上了但采样出来是纯色"（sample 四个角一样）
          ...(atlas.packed ? {
            atlas: {
              size: atlas.packed.size,
              drawn: atlas.packed.drawn,
              missing: (atlas.packed.missing || []).length,
              entries: atlas.packed.uv ? atlas.packed.uv.size : 0,
              sample: sampleAtlas(atlas.packed.canvas, atlas.packed.uv),
            },
          } : {}),
        },
      };
    },
    /** 启动 Promise（幂等；window.XINGHE.viewer 挂载后立即开始跑） */
    boot() {
      return boot();
    },
    /** 调试钩子：贴图/网格出问题时用来在控制台直接翻内部状态 */
    __debug() {
      return {
        scene: scene ? {
          hasAtlas: !!scene._atlas,
          forceTexture: scene._forceTexture,
          forceColor: scene._forceColor,
          hasUV: scene._hasUV,
          useTexture: typeof scene._useTexture === 'function' ? scene._useTexture() : null,
        } : null,
        atlas: { packed: !!atlas.packed, adapter: !!atlas.adapter, signature: atlas.signature },
        mode: state.mode,
        // 网格前 4 个顶点的 UV（x,y 各一对）：全 0 就说明图集矩形没写进去
        uvs: state.mesh && state.mesh.uvs ? Array.from(state.mesh.uvs.slice(0, 16)).map((v) => Math.round(v * 1000) / 1000) : null,
        colors: state.mesh && state.mesh.colors ? Array.from(state.mesh.colors.slice(0, 12)).map((v) => Math.round(v * 100) / 100) : null,
      };
    },
    destroy,
  };

  return publicApi;
}

/* ============================================================================
 * §6 DOM 节点解析
 * ========================================================================== */

/**
 * 一次性把 index.html 里**本模块**要用的钩子抓到手。
 * 工具栏 / 右栏 / 柱状图 / 抽屉的节点由 ui/panel.js 自己按 data-role 取，这里不重复登记。
 * 缺任何一个都只是对应功能降级（例如没有错误卡就退化成 toast），
 * 唯一必需的是 canvas 与画布容器 —— 没有它们整个页面无意义。
 */
function resolveNodes() {
  const canvas = $('#viewer-canvas');
  if (!(canvas instanceof HTMLCanvasElement)) return null;
  const canvasWrap = $('#viewer-canvas-wrap') || canvas.parentElement;
  if (!canvasWrap) return null;

  const root = canvasWrap;
  return {
    canvas,
    canvasWrap,
    toolbar: $('#viewer-toolbar'),
    fileInput: $('#viewer-file-input'),
    dropzone: $('[data-role="dropzone"]', root),
    dropveil: $('[data-role="dropveil"]', root),
    loading: $('[data-role="loading"]', root),
    loadingRing: $('[data-role="loading-ring"]', root),
    loadingPercent: $('[data-role="loading-percent"]', root),
    loadingStage: $('[data-role="loading-stage"]', root),
    loadingDetail: $('[data-role="loading-detail"]', root),
    loadingBar: $('[data-role="loading-bar"]', root),
    cancelLoad: $('[data-role="cancel-load"]', root),
    error: $('[data-role="viewer-error"]', root),
    errorTitle: $('[data-role="error-title"]', root),
    errorMessage: $('[data-role="error-message"]', root),
    errorCode: $('[data-role="error-code"]', root),
    errorRetry: $('[data-role="error-retry"]', root),
    errorDismiss: $('[data-role="error-dismiss"]', root),
    hudFps: $('[data-role="hud-fps"]', root),
    hudFpsValue: $('[data-role="hud-fps"] .viewer-hud__value', root),
    hudBlocks: $('[data-role="hud-blocks"]', root),
    hudSize: $('[data-role="hud-size"]', root),
  };
}

/* ============================================================================
 * §7 引导
 * ========================================================================== */

/** 页面级单例；模块被重复求值时复用第一个实例，避免挂两套事件 */
let app = null;
/** @type {Promise<object|null>|null} */
let booting = null;

/**
 * 创建实例、挂到 window.XINGHE.viewer、并启动（只启动一次）。
 * @returns {Promise<object|null>}
 */
function bootOnce() {
  if (booting) return booting;
  booting = (async () => {
    if (!app) {
      try {
        app = createApp();
      } catch (err) {
        vlog.error('投影预览初始化失败', err);
        return null;
      }
    }
    if (!app) return null;
    if (typeof window !== 'undefined') {
      const ns = window.XINGHE || (window.XINGHE = {});
      // 架构 §4 的全局命名空间：外部脚本 / 后台调试按 window.XINGHE.viewer 取
      ns.viewer = app;
    }
    try {
      await app.boot();
    } catch (err) {
      vlog.error('投影预览启动失败', err);
    }
    return app;
  })();
  return booting;
}

// 脚本是 type=module（默认 defer），执行时 DOM 已解析完；这里再兜一层以防被内联到 <head>
const ready = typeof document !== 'undefined' && document.readyState === 'loading'
  ? new Promise((resolve) => document.addEventListener('DOMContentLoaded', resolve, { once: true }))
  : Promise.resolve();

/** 启动完成后 resolve 的 Promise；外部（测试 / 后台）可 await 它 */
export const viewerReady = ready.then(() => bootOnce());

// 启动失败的兜底：不让一个未捕获的 rejection 把整页的其它模块也带崩
viewerReady.catch((err) => vlog.error('viewerReady 失败', err));

export default { viewerReady };
