// @module pow/solver
// @depends core/config,core/log
//
// 主线程侧的 PoW 求解封装：worker 池并行 + 进度节流 + 超时/中断彻底回收。
//
// 与 worker.js 的协议（两边必须同步改）：
//   主 → worker  { type:'start', seed, difficulty, rounds, startNonce, endNonce }
//                { type:'stop' }
//   worker → 主  { type:'solved', nonce, hash, hashes, elapsedMs }
//                { type:'progress', hashes, rate, elapsedMs }
//                { type:'exhausted', nonce, hashes }
//                { type:'error', code, message }
//                { type:'fallback', reason }
//
// 设计取舍：
//   * 每个 solve() 现开池、结束即 terminate。PoW 是一次性的静默任务，复用池省下的
//     worker 启动时间（~10ms）远小于"池里残留 worker 忘记回收"的风险，宁可重开。
//   * 每个 worker 分一段 1e7 的 nonce；谁先解出立刻 terminate 其余，段跑完还没解出
//     就继续领下一段（由全局游标统一分配，保证不重叠）。
//   * 浏览器不支持 Worker / 池建不起来时，退回主线程分片计算（setTimeout 让出），
//     保证功能不缺失，只是慢。注意：只要建池过程中有一个 worker 创建失败，就整池放弃
//     并走降级路径——保留"半个池"容易漏回收已经建好的 worker。

import { config } from '../core/config.js';
import { log } from '../core/log.js';

const powLog = log.child('pow');

/** 每个 worker 领取的 nonce 段大小 */
export const SEGMENT_SIZE = 1e7;

const MAX_SAFE_NONCE = Number.MAX_SAFE_INTEGER;
const PROGRESS_MIN_INTERVAL_MS = 100;   // 进度回调上限 10 次/秒
const DEFAULT_TIMEOUT_MS = 30000;
const MAIN_SLICE_MS = 10;               // 主线程降级路径每片计算时长
const MAX_ROUNDS = 16;
const MAX_DIFFICULTY = 256;
const MAX_POOL = 8;
const MAX_SEED_LEN = 512;

/** 记录"正在算"的 solver，供模块级 stopAll() 统一停掉 */
const activeSolvers = new Set();

function nowMs() {
  return (typeof performance !== 'undefined' && typeof performance.now === 'function')
    ? performance.now()
    : Date.now();
}

function powError(code, message) {
  const err = new Error(message);
  err.code = code;
  return err;
}

function toInt(value, fallback, min, max) {
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(max, Math.max(min, n));
}

function normalizeTimeout(value) {
  if (value === undefined || value === null) return DEFAULT_TIMEOUT_MS;
  const n = Number(value);
  if (!Number.isFinite(n)) return DEFAULT_TIMEOUT_MS;
  if (n <= 0) return 0;          // 0 / 负数 → 不限时
  return Math.min(n, 10 * 60 * 1000);
}

function normalizePool(value) {
  const hw = (typeof navigator !== 'undefined' && Number.isFinite(navigator.hardwareConcurrency) && navigator.hardwareConcurrency > 0)
    ? navigator.hardwareConcurrency
    : 4;
  const fallback = Math.min(hw, 4);
  if (value === undefined || value === null) return fallback;
  const n = Math.floor(Number(value));
  if (!Number.isFinite(n)) return fallback;
  return Math.min(MAX_POOL, Math.max(1, n));
}

function workerSupported() {
  try {
    return typeof Worker === 'function';
  } catch {
    return false;
  }
}

function safeTerminate(worker) {
  if (!worker) return;
  try { worker.onmessage = null; } catch { /* 忽略 */ }
  try { worker.onerror = null; } catch { /* 忽略 */ }
  try { worker.onmessageerror = null; } catch { /* 忽略 */ }
  try { worker.terminate(); } catch { /* 已经结束 */ }
}

/** 随机起点：多个标签页/多次重试不会重复算同一段 nonce */
function randomStartNonce() {
  try {
    if (typeof crypto !== 'undefined' && typeof crypto.getRandomValues === 'function') {
      const buf = new Uint32Array(1);
      crypto.getRandomValues(buf);
      return buf[0] >>> 0;
    }
  } catch { /* 忽略，走下面的 Math.random */ }
  return Math.floor(Math.random() * 0x100000000);
}

function bytesToHex(bytes) {
  let s = '';
  for (let i = 0; i < bytes.length; i++) s += (bytes[i] < 16 ? '0' : '') + bytes[i].toString(16);
  return s;
}

// ---------------------------------------------------------------------------
// 主线程降级路径的 SHA-256
//
// worker.js 是 classic worker 脚本（不能 import），所以这里必须自带一份实现。
// 这份是"可读优先"的紧凑版：降级路径本来就是兜底，吞吐不是首要指标。
// 不能改用 crypto.subtle —— 它是异步的，同步分片循环里拿不到结果。
// ---------------------------------------------------------------------------
const SHA_K = new Int32Array([
  0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
  0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
  0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
  0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
  0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
  0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
  0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
  0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
]);

const SHA_IV = new Int32Array([
  0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a, 0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
]);

/**
 * 对纯 ASCII 字符串做 SHA-256，返回 32 字节摘要。
 * 前提：输入必须是 ASCII —— solve() 入口已经拦掉非 ASCII seed，nonce 是十进制数字，
 * 中间轮是 hex 字符串，三者都满足。这里按 charCode 取低字节而不做 UTF-8 编码，
 * 是为了在降级路径上省掉编码开销；若将来放开非 ASCII seed，这里必须同步改成 TextEncoder。
 */
function sha256Ascii(str) {
  const len = str.length;
  const total = ((len + 9 + 63) >> 6) << 6;
  const buf = new Uint8Array(total);
  for (let i = 0; i < len; i++) buf[i] = str.charCodeAt(i) & 0xff;
  buf[len] = 0x80;
  let bits = len * 8;
  for (let i = total - 1; i >= total - 8; i--) { buf[i] = bits & 0xff; bits = Math.floor(bits / 256); }

  const H = new Int32Array(SHA_IV);
  const W = new Int32Array(64);
  for (let off = 0; off < total; off += 64) {
    for (let i = 0; i < 16; i++) {
      const o = off + (i << 2);
      W[i] = (buf[o] << 24) | (buf[o + 1] << 16) | (buf[o + 2] << 8) | buf[o + 3];
    }
    for (let i = 16; i < 64; i++) {
      const x = W[i - 15];
      const y = W[i - 2];
      W[i] = (W[i - 16] + (((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3)) +
        W[i - 7] + (((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10))) | 0;
    }
    let a = H[0], b = H[1], c = H[2], d = H[3], e = H[4], f = H[5], g = H[6], h = H[7];
    for (let i = 0; i < 64; i++) {
      const t1 = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) +
        (g ^ (e & (f ^ g))) + SHA_K[i] + W[i]) | 0;
      const t2 = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) +
        ((a & b) ^ (c & (a ^ b)))) | 0;
      h = g; g = f; f = e; e = (d + t1) | 0;
      d = c; c = b; b = a; a = (t1 + t2) | 0;
    }
    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }

  const out = new Uint8Array(32);
  for (let j = 0; j < 8; j++) {
    const v = H[j];
    const o = j << 2;
    out[o] = (v >>> 24) & 0xff;
    out[o + 1] = (v >>> 16) & 0xff;
    out[o + 2] = (v >>> 8) & 0xff;
    out[o + 3] = v & 0xff;
  }
  return out;
}

/** 与 worker.js 完全一致的哈希口径 */
function computePowHash(seed, nonce, rounds) {
  const n = String(nonce);
  let digest = sha256Ascii(seed + ':' + n);
  for (let r = 1; r < rounds; r++) digest = sha256Ascii(bytesToHex(digest) + n);
  return digest;
}

/** 前 difficulty 个 bit 是否全为 0（支持非 8 的倍数） */
function meetsDifficulty(bytes, difficulty) {
  if (difficulty <= 0) return true;
  const full = difficulty >>> 3;
  const rem = difficulty & 7;
  for (let i = 0; i < full; i++) if (bytes[i] !== 0) return false;
  if (rem !== 0 && (bytes[full] & ((0xff << (8 - rem)) & 0xff)) !== 0) return false;
  return true;
}

// ---------------------------------------------------------------------------
// createSolver
// ---------------------------------------------------------------------------
/**
 * @param {{workerUrl?: string, pool?: number}} [options]
 *   workerUrl 默认取 config.pow.workerUrl（指向 web/js/pow/worker.js）
 *   pool      默认 min(hardwareConcurrency, 4)
 */
export function createSolver(options = {}) {
  const opts = (options && typeof options === 'object') ? options : {};
  const workerUrl = (typeof opts.workerUrl === 'string' && opts.workerUrl) ? opts.workerUrl : config.pow.workerUrl;
  const poolSize = normalizePool(opts.pool);

  /** @type {object|null} 当前任务：同一时刻只允许一个（PoW 是前台静默任务，并发没有意义） */
  let task = null;
  let destroyed = false;

  const solver = {
    solve,
    stopAll,
    destroy,
    get busy() { return task !== null; },
    get size() { return poolSize; },
    get workerUrl() { return workerUrl; },
    get supported() { return workerSupported(); },
  };

  // -------------------------------------------------------------------------
  // 生命周期
  // -------------------------------------------------------------------------
  function cleanup(t) {
    if (t.timer) { clearTimeout(t.timer); t.timer = 0; }
    if (t.mainTimer) { clearTimeout(t.mainTimer); t.mainTimer = 0; }
    if (t.signal && t.onAbort) {
      try { t.signal.removeEventListener('abort', t.onAbort); } catch { /* 忽略 */ }
    }
    t.onAbort = null;
    for (const slot of t.slots) {
      slot.alive = false;
      safeTerminate(slot.worker);
    }
    t.slots = [];
  }

  function finish(t, payload) {
    if (t.settled) return;
    emitProgress(t, true);
    t.settled = true;
    cleanup(t);
    if (task === t) task = null;
    activeSolvers.delete(solver);
    powLog.info('PoW 完成', { nonce: payload.nonce, hashes: payload.hashes, elapsedMs: payload.elapsedMs });
    t.resolve(payload);
  }

  function abortTask(t, err) {
    if (t.settled) return;
    t.settled = true;
    cleanup(t);
    if (task === t) task = null;
    activeSolvers.delete(solver);
    powLog.warn('PoW 中止', err.code);
    t.reject(err);
  }

  // -------------------------------------------------------------------------
  // 进度
  // -------------------------------------------------------------------------
  function emitProgress(t, force) {
    const now = nowMs();
    if (!force && now - t.lastEmitAt < PROGRESS_MIN_INTERVAL_MS) return;
    const dtSec = Math.max((now - t.lastEmitAt) / 1000, 0.001);
    const rate = Math.max(0, Math.round((t.totalHashes - t.lastEmitHashes) / dtSec));
    t.lastEmitAt = now;
    t.lastEmitHashes = t.totalHashes;
    if (!t.onProgress) return;

    // progress 用"到目前为止至少解出一次的概率"表示（1 - e^(-n/期望次数)），
    // 比 hashes/期望 更贴近真实进度感，且始终单调递增；封顶 0.99 避免假满格。
    const expected = t.expectedHashes;
    const progress = expected > 0 ? Math.min(0.99, 1 - Math.exp(-t.totalHashes / expected)) : 0;

    try {
      t.onProgress({
        hashes: t.totalHashes,
        rate,
        elapsedMs: Math.max(0, Math.round(now - t.startedAt)),
        difficulty: t.difficulty,
        workers: t.mode === 'worker' ? t.slots.reduce((n, s) => n + (s.alive ? 1 : 0), 0) : 0,
        progress,
      });
    } catch (err) {
      // 回调是调用方代码，抛错不能污染求解流程
      powLog.warn('onProgress 回调抛错（已忽略）', err);
    }
  }

  function absorbHashes(t, slot, hashes) {
    const n = Number(hashes);
    if (!Number.isFinite(n) || n <= slot.hashes) return;
    t.totalHashes += n - slot.hashes;
    slot.hashes = n;
  }

  // -------------------------------------------------------------------------
  // worker 池
  // -------------------------------------------------------------------------
  function assignSegment(t, slot) {
    if (t.settled || !slot.alive) return;
    const start = t.cursor;
    if (start + SEGMENT_SIZE > MAX_SAFE_NONCE) {
      slot.alive = false;
      safeTerminate(slot.worker);
      return;
    }
    t.cursor = start + SEGMENT_SIZE;
    slot.hashes = 0;
    try {
      slot.worker.postMessage({
        type: 'start',
        seed: t.seed,
        difficulty: t.difficulty,
        rounds: t.rounds,
        startNonce: start,
        endNonce: start + SEGMENT_SIZE - 1,
      });
    } catch (err) {
      handleWorkerFailure(t, slot, (err && err.message) || 'postMessage 失败');
    }
  }

  function handleWorkerFailure(t, slot, reason) {
    if (!slot.alive) return;
    slot.alive = false;
    safeTerminate(slot.worker);
    powLog.warn('PoW worker 不可用', reason);
    if (t.settled) return;
    // 还有活着的 worker 就让它继续跑；只有全部失效才退回主线程。
    // （整机不支持 Worker 的情况在 startWorkers 阶段就已经判过了）
    if (t.slots.some((s) => s.alive)) return;
    powLog.warn('全部 PoW worker 已失效，回退主线程计算');
    startMainThread(t);
  }

  function handleWorkerMessage(t, slot, ev) {
    if (t.settled) return;
    const msg = ev && ev.data;
    if (!msg || typeof msg !== 'object') return;

    switch (msg.type) {
      case 'progress':
        absorbHashes(t, slot, msg.hashes);
        emitProgress(t, false);
        break;

      case 'solved': {
        absorbHashes(t, slot, msg.hashes);
        const nonce = String(msg.nonce);
        const hash = typeof msg.hash === 'string' ? msg.hash : '';
        // nonce 必须是十进制字符串：契约要求直接回传给后端，格式错了宁可当失败
        if (!/^\d+$/.test(nonce) || hash.length !== 64) {
          handleWorkerFailure(t, slot, 'worker 返回的 nonce/hash 格式非法');
          break;
        }
        finish(t, {
          nonce,
          hash,
          hashes: t.totalHashes,
          elapsedMs: Math.max(0, Math.round(nowMs() - t.startedAt)),
        });
        break;
      }

      case 'exhausted':
        absorbHashes(t, slot, msg.hashes);
        assignSegment(t, slot);
        break;

      case 'fallback':
        powLog.warn('PoW worker 快速路径自检未通过，已自动降级', msg.reason || '');
        break;

      case 'error':
        handleWorkerFailure(t, slot, msg.message || msg.code || 'worker 报错');
        break;

      default:
        break;
    }
  }

  function startWorkers(t) {
    const slots = [];
    try {
      for (let i = 0; i < poolSize; i++) {
        const worker = new Worker(workerUrl);
        const slot = { worker, hashes: 0, alive: true, index: i };
        worker.onmessage = (ev) => handleWorkerMessage(t, slot, ev);
        worker.onerror = (ev) => {
          // 脚本 404 / CSP 拦截时 message 可能为空，给个兜底文案
          const reason = (ev && (ev.message || ev.reason)) || 'worker 脚本加载失败';
          if (ev && typeof ev.preventDefault === 'function') ev.preventDefault();
          handleWorkerFailure(t, slot, reason);
        };
        worker.onmessageerror = () => handleWorkerFailure(t, slot, 'worker messageerror');
        slots.push(slot);
      }
    } catch (err) {
      for (const slot of slots) safeTerminate(slot.worker);
      powLog.warn('Worker 创建失败，改用主线程计算', err);
      return false;
    }
    t.slots = slots;
    for (const slot of slots) assignSegment(t, slot);
    return true;
  }

  // -------------------------------------------------------------------------
  // 主线程降级路径
  // -------------------------------------------------------------------------
  function startMainThread(t) {
    if (t.settled || t.mode === 'main') return;
    t.mode = 'main';
    for (const slot of t.slots) {
      slot.alive = false;
      safeTerminate(slot.worker);
    }
    t.slots = [];
    // 从"还没分配出去"的 nonce 接着算，避免重做 worker 已经算过的区间
    t.mainNonce = t.cursor;
    stepMainThread(t);
  }

  function stepMainThread(t) {
    if (t.settled || t.mode !== 'main') return;
    // 剩余时间决定这一片算多久：贴近超时点时缩短切片，避免"超时了但主线程还卡着"
    let sliceMs = MAIN_SLICE_MS;
    if (t.deadlineAt) sliceMs = Math.max(1, Math.min(sliceMs, t.deadlineAt - nowMs()));
    const deadline = nowMs() + sliceMs;
    let nonce = t.mainNonce;
    let batch = 0;
    try {
      for (;;) {
        const digest = computePowHash(t.seed, nonce, t.rounds);
        t.totalHashes++;
        batch++;

        if (meetsDifficulty(digest, t.difficulty)) {
          t.mainNonce = nonce;
          // 超过 2^53 的整数在 JS 里已经无法精确表示，哈希也可能是错的，直接判失败
          if (!Number.isSafeInteger(nonce)) {
            abortTask(t, powError('POW_EXHAUSTED', '主线程 PoW 的 nonce 已超出安全整数范围'));
            return;
          }
          finish(t, {
            nonce: String(nonce),
            hash: bytesToHex(digest),
            hashes: t.totalHashes,
            elapsedMs: Math.max(0, Math.round(nowMs() - t.startedAt)),
          });
          return;
        }

        nonce++;
        if (nonce > MAX_SAFE_NONCE) {
          abortTask(t, powError('POW_EXHAUSTED', '主线程 PoW 的 nonce 已达到安全整数上限'));
          return;
        }
        if ((batch & 31) === 0) {
          const now = nowMs();
          if (now - t.lastEmitAt >= PROGRESS_MIN_INTERVAL_MS) emitProgress(t, false);
          if (now >= deadline) {
            t.mainNonce = nonce;
            t.mainTimer = setTimeout(() => {
              t.mainTimer = 0;
              stepMainThread(t);
            }, 0);
            return;
          }
        }
      }
    } catch (err) {
      abortTask(t, powError('POW_INTERNAL', `主线程 PoW 计算失败：${(err && err.message) || err}`));
    }
  }

  // -------------------------------------------------------------------------
  // 对外 API
  // -------------------------------------------------------------------------
  /**
   * @param {{seed:string, difficulty:number, rounds?:number, onProgress?:Function,
   *          timeoutMs?:number, signal?:AbortSignal, startNonce?:number}} params
   * @returns {Promise<{nonce:string, hash:string, hashes:number, elapsedMs:number}>}
   */
  function solve(params) {
    const p = (params && typeof params === 'object') ? params : {};

    return new Promise((resolve, reject) => {
      if (destroyed) { reject(powError('POW_DISPOSED', 'PoW 求解器已销毁')); return; }
      if (task) { reject(powError('POW_BUSY', '已有 PoW 任务在计算中')); return; }

      // 参数校验放在最前面：别等 worker 起来了才发现 seed 是空的。
      // seed 规范化只在这里做一次：worker 和主线程降级路径必须拿到完全相同的字符串，
      // 否则同一个 seed 在两条路径下会算出不同的解（后端只会认其中一种）。
      const rawSeed = typeof p.seed === 'string' ? p.seed : '';
      let seed = rawSeed.trim();
      if (/^0x/i.test(seed)) seed = seed.slice(2);
      seed = seed.toLowerCase();
      if (!seed || seed.length > MAX_SEED_LEN) {
        reject(powError('POW_BAD_PARAM', 'PoW seed 必须是 1..512 字符的字符串'));
        return;
      }
      for (let i = 0; i < seed.length; i++) {
        if (seed.charCodeAt(i) > 0x7e) {
          reject(powError('POW_BAD_PARAM', 'PoW seed 必须是 ASCII 文本'));
          return;
        }
      }

      const signal = (p.signal && typeof p.signal.addEventListener === 'function') ? p.signal : null;
      if (signal && signal.aborted) { reject(powError('POW_ABORTED', 'PoW 已被取消')); return; }

      const difficulty = toInt(p.difficulty, config.pow.difficulty, 0, MAX_DIFFICULTY);
      const rounds = toInt(p.rounds, config.pow.rounds, 1, MAX_ROUNDS);
      const timeoutMs = normalizeTimeout(p.timeoutMs);
      const onProgress = typeof p.onProgress === 'function' ? p.onProgress : null;
      const startedAt = nowMs();
      const baseNonce = (Number.isSafeInteger(p.startNonce) && p.startNonce >= 0)
        ? p.startNonce
        : randomStartNonce();

      const t = {
        seed, difficulty, rounds, onProgress, signal, startedAt,
        cursor: baseNonce,
        // 期望尝试次数 2^difficulty；难度很大时 2^n 会溢出到 Infinity，封到 2^52 只为算 progress
        expectedHashes: Math.pow(2, Math.min(difficulty, 52)),
        deadlineAt: timeoutMs > 0 ? startedAt + timeoutMs : 0,
        totalHashes: 0,
        lastEmitAt: startedAt,
        lastEmitHashes: 0,
        slots: [],
        mode: 'worker',
        mainNonce: baseNonce,
        mainTimer: 0,
        timer: 0,
        onAbort: null,
        settled: false,
        resolve,
        reject,
      };

      task = t;
      activeSolvers.add(solver);

      if (signal) {
        t.onAbort = () => abortTask(t, powError('POW_ABORTED', 'PoW 已被取消'));
        try {
          signal.addEventListener('abort', t.onAbort, { once: true });
        } catch {
          t.onAbort = null;
        }
      }

      if (timeoutMs > 0) {
        t.timer = setTimeout(() => {
          abortTask(t, powError('POW_TIMEOUT', `PoW 超时（${timeoutMs}ms）`));
        }, timeoutMs);
      }

      powLog.debug('开始 PoW', { difficulty, rounds, pool: poolSize, timeoutMs });

      if (workerSupported() && poolSize > 0) {
        if (!startWorkers(t)) startMainThread(t);
      } else {
        powLog.info('浏览器不支持 Web Worker，改用主线程分片计算');
        startMainThread(t);
      }
    });
  }

  /** 停掉本 solver 正在进行的任务（没有任务时是空操作） */
  function stopAll() {
    if (task) abortTask(task, powError('POW_ABORTED', 'PoW 已停止'));
  }

  /** 停掉所有任务并标记销毁，之后 solve() 直接 reject */
  function destroy() {
    destroyed = true;
    stopAll();
    activeSolvers.delete(solver);
  }

  return solver;
}

/** 停掉所有 solver 正在进行的 PoW（例如页面要跳转 / 用户主动取消） */
export function stopAll() {
  for (const solver of Array.from(activeSolvers)) {
    try { solver.stopAll(); } catch { /* 单个失败不影响其他 */ }
  }
}

export default { createSolver, stopAll, SEGMENT_SIZE };
