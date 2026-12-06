// @module pow/worker
// @depends (none)
//
// 静默 PoW 的 Worker 端实现。
//
// 本文件是 **classic worker 脚本**（主线程 `new Worker(url)` 直接加载），所以不能写 import，
// SHA-256 内核必须内联自包含。所有状态封装在下面的 IIFE 里，不污染 worker 全局。
//
// 协议（主线程 → worker）
//   { type: 'start', seed, difficulty, rounds, startNonce, endNonce? }
//   { type: 'stop' }
// 协议（worker → 主线程）
//   { type: 'solved', nonce, hash, hashes, elapsedMs }
//   { type: 'progress', hashes, rate, elapsedMs }
//   { type: 'exhausted', nonce, hashes }   // 分配到的 nonce 段跑完仍没解出，等派新段
//   { type: 'fallback', reason }           // 快速路径自检失败，已降级为通用实现
//   { type: 'error', code, message }       // 参数非法 / 不可恢复的内部错误
//
// 哈希口径（后端校验必须与此一致）：
//   h0 = sha256(seed + ':' + nonce)
//   hk = sha256(hex(h(k-1)) + nonce)        k = 1 .. rounds-1
//   判定 hex(h(rounds-1)) 的前 difficulty 个 bit 全为 0
//   seed / nonce / 中间 hex 全部按 ASCII 文本参与哈希，不做 base16 解码。
//   seed 已在 solver 侧统一规范化（trim / 去 0x / 小写），这里再规范化一次只是防御。
//
// 为什么不用 crypto.subtle：
//   subtle.digest 是异步的，每算一次都要跨线程往返并让出事件循环，PoW 场景下吞吐掉到几千 hash/s；
//   同步实现 + 预编码输入才能把单次开销压到一次 64 字节压缩的量级。
//
// 性能设计（实测单 worker ≈ 40 万次尝试/s，即约 120 万 SHA-256/s；4 worker 合计 ≈ 150 万尝试/s）：
//   1. nonce 用 ASCII 十进制「里程表」原地递增，循环里不做 Number→String、不产生字符串垃圾。
//   2. 第 1 轮消息前缀（seed + ':'）里完整的 64 字节块预压缩成 midstate，每次尝试只压剩余的 1 块。
//   3. 第 2 轮起消息 = 64 个 hex ASCII 字符（正好一块）+ nonce 数字块；数字块的 padding 只在位数
//      变化时重建，且它的消息展开表在同一 nonce 的多个轮次之间复用。
//   4. 所有缓冲预分配，热循环里零分配；W 用 Int32Array 且不重复清零。
//   5. 12ms 切片 + 切片内自唤醒，既保证 UI 与 stop 消息不被饿死，又几乎不损失吞吐。

'use strict';

(function () {
  // ---------------------------------------------------------------------------
  // SHA-256 常量（FIPS 180-4）
  // ---------------------------------------------------------------------------
  var IV = new Int32Array([
    0x6a09e667, 0xbb67ae85, 0x3c6ef372, 0xa54ff53a,
    0x510e527f, 0x9b05688c, 0x1f83d9ab, 0x5be0cd19,
  ]);

  var K = new Int32Array([
    0x428a2f98, 0x71374491, 0xb5c0fbcf, 0xe9b5dba5, 0x3956c25b, 0x59f111f1, 0x923f82a4, 0xab1c5ed5,
    0xd807aa98, 0x12835b01, 0x243185be, 0x550c7dc3, 0x72be5d74, 0x80deb1fe, 0x9bdc06a7, 0xc19bf174,
    0xe49b69c1, 0xefbe4786, 0x0fc19dc6, 0x240ca1cc, 0x2de92c6f, 0x4a7484aa, 0x5cb0a9dc, 0x76f988da,
    0x983e5152, 0xa831c66d, 0xb00327c8, 0xbf597fc7, 0xc6e00bf3, 0xd5a79147, 0x06ca6351, 0x14292967,
    0x27b70a85, 0x2e1b2138, 0x4d2c6dfc, 0x53380d13, 0x650a7354, 0x766a0abb, 0x81c2c92e, 0x92722c85,
    0xa2bfe8a1, 0xa81a664b, 0xc24b8b70, 0xc76c51a3, 0xd192e819, 0xd6990624, 0xf40e3585, 0x106aa070,
    0x19a4c116, 0x1e376c08, 0x2748774c, 0x34b0bcb5, 0x391c0cb3, 0x4ed8aa4a, 0x5b9cca4f, 0x682e6ff3,
    0x748f82ee, 0x78a5636f, 0x84c87814, 0x8cc70208, 0x90befffa, 0xa4506ceb, 0xbef9a3f7, 0xc67178f2,
  ]);

  /** 字节 → 两位 hex ASCII 打包成 16 位（高字节在前），用于把 digest 直接展开成 hex 块 */
  var HEX16 = new Uint16Array(256);
  for (var hi = 0; hi < 256; hi++) {
    var h1 = hi >>> 4;
    var h2 = hi & 15;
    HEX16[hi] = ((h1 < 10 ? 48 + h1 : 87 + h1) << 8) | (h2 < 10 ? 48 + h2 : 87 + h2);
  }

  var HEX2 = new Array(256);
  for (var hx = 0; hx < 256; hx++) HEX2[hx] = (hx < 16 ? '0' : '') + hx.toString(16);

  // ---------------------------------------------------------------------------
  // 压缩函数
  // ---------------------------------------------------------------------------

  /** 从字节数组 off 处读 16 个大端 word 进 W */
  function loadWords(W, bytes, off) {
    for (var i = 0; i < 16; i++) {
      var o = off + (i << 2);
      W[i] = (bytes[o] << 24) | (bytes[o + 1] << 16) | (bytes[o + 2] << 8) | bytes[o + 3];
    }
  }

  /** 由 W[0..15] 展开 W[16..63] */
  function expand(W) {
    for (var i = 16; i < 64; i++) {
      var x = W[i - 15];
      var y = W[i - 2];
      var s0 = ((x >>> 7) | (x << 25)) ^ ((x >>> 18) | (x << 14)) ^ (x >>> 3);
      var s1 = ((y >>> 17) | (y << 15)) ^ ((y >>> 19) | (y << 13)) ^ (y >>> 10);
      W[i] = (W[i - 16] + s0 + W[i - 7] + s1) | 0;
    }
  }

  /**
   * 压缩一块：H 原地更新，W 必须是已经展开好的 64 word。
   *
   * 8 轮一组展开，用「变量轮转」替代每轮 8 次赋值搬移：第 j 轮把新的 A 写回 H 槽位、
   * 新的 E 写回 D 槽位，8 轮后 a..h 自动回到自然顺序，省掉每轮 6 次变量拷贝。
   */
  function compress(H, W) {
    var a = H[0], b = H[1], c = H[2], d = H[3];
    var e = H[4], f = H[5], g = H[6], h = H[7];
    var t1, t2;

    for (var i = 0; i < 64; i += 8) {
      // 轮 0：A=a B=b C=c D=d E=e F=f G=g H=h → 新 A 写回 h，新 E 写回 d
      t1 = (h + (((e >>> 6) | (e << 26)) ^ ((e >>> 11) | (e << 21)) ^ ((e >>> 25) | (e << 7))) +
        (g ^ (e & (f ^ g))) + K[i + 0] + W[i + 0]) | 0;
      t2 = ((((a >>> 2) | (a << 30)) ^ ((a >>> 13) | (a << 19)) ^ ((a >>> 22) | (a << 10))) +
        ((a & b) ^ (c & (a ^ b)))) | 0;
      h = (t1 + t2) | 0;
      d = (d + t1) | 0;

      // 轮 1：A=h B=a C=b D=c E=d F=e G=f H=g → 新 A 写回 g，新 E 写回 c
      t1 = (g + (((d >>> 6) | (d << 26)) ^ ((d >>> 11) | (d << 21)) ^ ((d >>> 25) | (d << 7))) +
        (f ^ (d & (e ^ f))) + K[i + 1] + W[i + 1]) | 0;
      t2 = ((((h >>> 2) | (h << 30)) ^ ((h >>> 13) | (h << 19)) ^ ((h >>> 22) | (h << 10))) +
        ((h & a) ^ (b & (h ^ a)))) | 0;
      g = (t1 + t2) | 0;
      c = (c + t1) | 0;

      // 轮 2：A=g B=h C=a D=b E=c F=d G=e H=f → 新 A 写回 f，新 E 写回 b
      t1 = (f + (((c >>> 6) | (c << 26)) ^ ((c >>> 11) | (c << 21)) ^ ((c >>> 25) | (c << 7))) +
        (e ^ (c & (d ^ e))) + K[i + 2] + W[i + 2]) | 0;
      t2 = ((((g >>> 2) | (g << 30)) ^ ((g >>> 13) | (g << 19)) ^ ((g >>> 22) | (g << 10))) +
        ((g & h) ^ (a & (g ^ h)))) | 0;
      f = (t1 + t2) | 0;
      b = (b + t1) | 0;

      // 轮 3：A=f B=g C=h D=a E=b F=c G=d H=e → 新 A 写回 e，新 E 写回 a
      t1 = (e + (((b >>> 6) | (b << 26)) ^ ((b >>> 11) | (b << 21)) ^ ((b >>> 25) | (b << 7))) +
        (d ^ (b & (c ^ d))) + K[i + 3] + W[i + 3]) | 0;
      t2 = ((((f >>> 2) | (f << 30)) ^ ((f >>> 13) | (f << 19)) ^ ((f >>> 22) | (f << 10))) +
        ((f & g) ^ (h & (f ^ g)))) | 0;
      e = (t1 + t2) | 0;
      a = (a + t1) | 0;

      // 轮 4：A=e B=f C=g D=h E=a F=b G=c H=d → 新 A 写回 d，新 E 写回 h
      t1 = (d + (((a >>> 6) | (a << 26)) ^ ((a >>> 11) | (a << 21)) ^ ((a >>> 25) | (a << 7))) +
        (c ^ (a & (b ^ c))) + K[i + 4] + W[i + 4]) | 0;
      t2 = ((((e >>> 2) | (e << 30)) ^ ((e >>> 13) | (e << 19)) ^ ((e >>> 22) | (e << 10))) +
        ((e & f) ^ (g & (e ^ f)))) | 0;
      d = (t1 + t2) | 0;
      h = (h + t1) | 0;

      // 轮 5：A=d B=e C=f D=g E=h F=a G=b H=c → 新 A 写回 c，新 E 写回 g
      t1 = (c + (((h >>> 6) | (h << 26)) ^ ((h >>> 11) | (h << 21)) ^ ((h >>> 25) | (h << 7))) +
        (b ^ (h & (a ^ b))) + K[i + 5] + W[i + 5]) | 0;
      t2 = ((((d >>> 2) | (d << 30)) ^ ((d >>> 13) | (d << 19)) ^ ((d >>> 22) | (d << 10))) +
        ((d & e) ^ (f & (d ^ e)))) | 0;
      c = (t1 + t2) | 0;
      g = (g + t1) | 0;

      // 轮 6：A=c B=d C=e D=f E=g F=h G=a H=b → 新 A 写回 b，新 E 写回 f
      t1 = (b + (((g >>> 6) | (g << 26)) ^ ((g >>> 11) | (g << 21)) ^ ((g >>> 25) | (g << 7))) +
        (a ^ (g & (h ^ a))) + K[i + 6] + W[i + 6]) | 0;
      t2 = ((((c >>> 2) | (c << 30)) ^ ((c >>> 13) | (c << 19)) ^ ((c >>> 22) | (c << 10))) +
        ((c & d) ^ (e & (c ^ d)))) | 0;
      b = (t1 + t2) | 0;
      f = (f + t1) | 0;

      // 轮 7：A=b B=c C=d D=e E=f F=g G=h H=a → 新 A 写回 a，新 E 写回 e
      t1 = (a + (((f >>> 6) | (f << 26)) ^ ((f >>> 11) | (f << 21)) ^ ((f >>> 25) | (f << 7))) +
        (h ^ (f & (g ^ h))) + K[i + 7] + W[i + 7]) | 0;
      t2 = ((((b >>> 2) | (b << 30)) ^ ((b >>> 13) | (b << 19)) ^ ((b >>> 22) | (b << 10))) +
        ((b & c) ^ (d & (b ^ c)))) | 0;
      a = (t1 + t2) | 0;
      e = (e + t1) | 0;

    }

    H[0] = (H[0] + a) | 0; H[1] = (H[1] + b) | 0; H[2] = (H[2] + c) | 0; H[3] = (H[3] + d) | 0;
    H[4] = (H[4] + e) | 0; H[5] = (H[5] + f) | 0; H[6] = (H[6] + g) | 0; H[7] = (H[7] + h) | 0;
  }

  // ---------------------------------------------------------------------------
  // 通用 SHA-256（任意长度，用于自检与异常输入兜底）
  // ---------------------------------------------------------------------------
  var GEN_W = new Int32Array(64);
  var GEN_PAD = new Uint8Array(192);

  function sha256Into(bytes, len, H) {
    H.set(IV);
    var off = 0;
    while (len - off >= 64) {
      loadWords(GEN_W, bytes, off);
      expand(GEN_W);
      compress(H, GEN_W);
      off += 64;
    }
    var rem = len - off;
    GEN_PAD.fill(0, 0, 128);
    for (var i = 0; i < rem; i++) GEN_PAD[i] = bytes[off + i];
    GEN_PAD[rem] = 0x80;
    // 补位后剩余的尾块：rem ≤ 55 时一个块装得下，否则要两个块（第一块满 64 字节、不写长度）
    var blocks = (rem <= 55) ? 64 : 128;
    var bits = len * 8;
    for (var p = blocks - 1; p >= blocks - 8; p--) { GEN_PAD[p] = bits & 0xff; bits = Math.floor(bits / 256); }
    for (var o = 0; o < blocks; o += 64) {
      loadWords(GEN_W, GEN_PAD, o);
      expand(GEN_W);
      compress(H, GEN_W);
    }
  }

  // ---------------------------------------------------------------------------
  // 任务状态（同一时刻只跑一个任务；start 会重置全部）
  // ---------------------------------------------------------------------------
  var running = false;
  var stopFlag = false;

  var seed = '';
  var difficulty = 0;
  var rounds = 3;
  var nonce = 0;
  var endNonce = 0;
  var totalHashes = 0;
  var jobStartedAt = 0;
  var lastReportAt = 0;
  var lastReportHashes = 0;

  var PREFIX = new Uint8Array(0);  // seed + ':' 的 ASCII 字节
  var prefixLen = 0;
  var consumedLen = 0;             // 已被 midstate 吃掉的前缀字节数（必须是 64 的倍数）
  var TAIL = new Uint8Array(0);    // 前缀里不满一块的尾巴
  var leftoverLen = 0;
  var MID = new Int32Array(8);     // 前缀完整块压缩后的中间态

  var B1 = new Uint8Array(64);     // 第 1 轮的变量块：TAIL + nonce + padding
  var NB = new Uint8Array(64);     // 第 2 轮起的 nonce 块：nonce + padding
  var W = new Int32Array(64);      // 通用 scratch（消息展开表）
  var W1 = new Int32Array(64);     // NB 的展开表（同一 nonce 的多个轮次复用）
  var HD = new Int32Array(8);      // 当前 digest

  var digits = new Uint8Array(20); // nonce 的 ASCII 十进制（里程表）
  var digitsLen = 1;

  var useFast = true;
  var fastReason = '';

  var MAX_DIGITS = 16;             // Number.MAX_SAFE_INTEGER 是 16 位；再多就无法精确表示了
  var MAX_DIFFICULTY = 256;
  var MAX_ROUNDS = 16;

  function now() {
    return (typeof performance !== 'undefined' && performance.now) ? performance.now() : Date.now();
  }

  // ---------------------------------------------------------------------------
  // 输入编码
  // ---------------------------------------------------------------------------

  /** ASCII / UTF-8 编码（PoW 输入恒为 ASCII，非 ASCII 仅作兜底） */
  function encodeText(str) {
    var ascii = true;
    for (var i = 0; i < str.length; i++) if (str.charCodeAt(i) > 0x7e) { ascii = false; break; }
    if (ascii) {
      var out = new Uint8Array(str.length);
      for (var j = 0; j < str.length; j++) out[j] = str.charCodeAt(j);
      return out;
    }
    if (typeof TextEncoder !== 'undefined') return new TextEncoder().encode(str);
    var bytes = [];
    for (var k = 0; k < str.length; k++) {
      var c = str.charCodeAt(k);
      if (c < 0x800) bytes.push(0xc0 | (c >> 6), 0x80 | (c & 63));
      else bytes.push(0xe0 | (c >> 12), 0x80 | ((c >> 6) & 63), 0x80 | (c & 63));
    }
    return new Uint8Array(bytes);
  }

  // ---------------------------------------------------------------------------
  // nonce 十进制里程表
  // ---------------------------------------------------------------------------
  function setDigits(n) {
    var len = 0;
    var v = n;
    if (v === 0) { digits[0] = 48; digitsLen = 1; return; }
    while (v > 0 && len < digits.length) { digits[len++] = 48 + (v % 10); v = Math.floor(v / 10); }
    for (var i = 0; i < (len >> 1); i++) {
      var t = digits[i];
      digits[i] = digits[len - 1 - i];
      digits[len - 1 - i] = t;
    }
    digitsLen = len;
  }

  /** 递增；返回 true 表示位数变了（需要重建 padding 块） */
  function incDigits() {
    var i = digitsLen - 1;
    while (i >= 0 && digits[i] === 57) { digits[i] = 48; i--; }
    if (i < 0) {
      if (digitsLen >= digits.length) return false;
      digits.copyWithin(1, 0, digitsLen);
      digits[0] = 49;
      digitsLen++;
      return true;
    }
    digits[i]++;
    return false;
  }

  // ---------------------------------------------------------------------------
  // 块准备
  // ---------------------------------------------------------------------------

  /** 写 64 位大端长度（实际只会用到低 32 位） */
  function writeLen(buf, at, bits) {
    for (var i = at + 7; i >= at; i--) { buf[i] = bits & 0xff; bits = Math.floor(bits / 256); }
  }

  /**
   * 预压缩前缀里完整的 64 字节块。种子长度不是 64 的整数倍时，剩下那截尾巴要并进
   * 第 1 轮的变量块里一起算，所以不能简单假设"seed 一定整块"。
   */
  function prepareMidstate() {
    var blocks = Math.floor(prefixLen / 64);
    MID.set(IV);
    for (var b = 0; b < blocks; b++) {
      loadWords(GEN_W, PREFIX, b * 64);
      expand(GEN_W);
      compress(MID, GEN_W);
    }
    var consumed = blocks * 64;
    consumedLen = consumed;
    leftoverLen = prefixLen - consumed;
    // TAIL 是 PREFIX 的视图（不复制），只读使用；PREFIX 只在 startJob 里整体重建
    TAIL = PREFIX.subarray(consumed, prefixLen);
  }

  /**
   * 按当前 nonce 位数重建两个变量块的 padding / 长度字段。
   * 只在位数变化时调用；数字本身每次尝试覆盖写入。
   */
  function prepareBlocks() {
    var dl = digitsLen;
    var m1 = leftoverLen + dl;
    // 单块快速路径的前提：第 1 轮变量块 ≤ 55 字节、第 2 轮起的数字块 ≤ 55 字节
    useFast = (m1 <= 55) && (dl <= 55);
    if (!useFast) {
      fastReason = '输入长度超出单块快速路径（seed 过长或 nonce 位数过多）';
      return;
    }
    B1.fill(0);
    B1.set(TAIL, 0);
    B1[m1] = 0x80;
    // 长度字段是「整条消息」的 bit 数：被 midstate 吃掉的完整块也要算进去
    writeLen(B1, 56, (consumedLen + m1) * 8);

    NB.fill(0);
    NB[dl] = 0x80;
    writeLen(NB, 56, (64 + dl) * 8);
  }

  // ---------------------------------------------------------------------------
  // 单次尝试
  // ---------------------------------------------------------------------------

  /** 把 digest 的 64 个 hex ASCII 字符直接展开成 W[0..15]（省掉中间字节缓冲） */
  function hexWords(Wt, H) {
    for (var j = 0; j < 8; j++) {
      var v = H[j];
      var t = j << 1;
      Wt[t] = (HEX16[(v >>> 24) & 255] << 16) | HEX16[(v >>> 16) & 255];
      Wt[t + 1] = (HEX16[(v >>> 8) & 255] << 16) | HEX16[v & 255];
    }
  }

  /** 快速路径：结果留在 HD */
  function attemptFast() {
    var dl = digitsLen;
    var lo = leftoverLen;
    // 同一份数字要写进两个块：第 1 轮用 B1（带 TAIL），第 2 轮起用 NB
    for (var i = 0; i < dl; i++) {
      var d = digits[i];
      B1[lo + i] = d;
      NB[i] = d;
    }

    loadWords(W, B1, 0);
    expand(W);
    HD.set(MID);
    compress(HD, W);

    if (rounds > 1) {
      loadWords(W1, NB, 0);
      expand(W1);                       // 数字块的展开表在本 nonce 的所有轮次里复用
      for (var r = 1; r < rounds; r++) {
        hexWords(W, HD);
        expand(W);
        HD.set(IV);
        compress(HD, W);
        compress(HD, W1);
      }
    }
  }

  /** 通用路径：结果留在 HD（逻辑与快速路径等价，慢但覆盖任意长度） */
  var MSG = new Uint8Array(4096);

  function attemptGeneric() {
    var dl = digitsLen;
    if (prefixLen + dl >= MSG.length - 128) throw new Error('PoW 输入过长');
    MSG.set(PREFIX, 0);
    for (var i = 0; i < dl; i++) MSG[prefixLen + i] = digits[i];
    sha256Into(MSG, prefixLen + dl, HD);

    for (var r = 1; r < rounds; r++) {
      for (var j = 0; j < 8; j++) {
        var v = HD[j];
        var o = j << 3;
        var a = HEX16[(v >>> 24) & 255];
        var b = HEX16[(v >>> 16) & 255];
        var c = HEX16[(v >>> 8) & 255];
        var d = HEX16[v & 255];
        MSG[o] = a >>> 8; MSG[o + 1] = a & 255;
        MSG[o + 2] = b >>> 8; MSG[o + 3] = b & 255;
        MSG[o + 4] = c >>> 8; MSG[o + 5] = c & 255;
        MSG[o + 6] = d >>> 8; MSG[o + 7] = d & 255;
      }
      for (var k = 0; k < dl; k++) MSG[64 + k] = digits[k];
      sha256Into(MSG, 64 + dl, HD);
    }
  }

  /** 前 difficulty 个 bit 是否全为 0（difficulty 不要求是 4/8 的倍数） */
  function meetsDifficulty(H, diff) {
    if (diff <= 0) return true;
    var full = diff >>> 3;
    var rem = diff & 7;
    for (var b = 0; b < full; b++) {
      if (((H[b >> 2] >>> (24 - ((b & 3) << 3))) & 255) !== 0) return false;
    }
    if (rem !== 0) {
      var v = (H[full >> 2] >>> (24 - ((full & 3) << 3))) & 255;
      if ((v & ((0xff << (8 - rem)) & 0xff)) !== 0) return false;
    }
    return true;
  }

  function digestHex(H) {
    var s = '';
    for (var i = 0; i < 8; i++) {
      var v = H[i];
      s += HEX2[(v >>> 24) & 255] + HEX2[(v >>> 16) & 255] + HEX2[(v >>> 8) & 255] + HEX2[v & 255];
    }
    return s;
  }

  /**
   * 自检：快速路径必须和通用路径逐位一致。
   * 任何一处写错（补位、长度字段、hex 展开）都会在这里暴露，然后整体降级到通用路径，
   * 宁可慢也不能给出后端验证不过的 nonce。
   */
  function selfTest(startNonce) {
    if (!useFast) return true;
    var probes = [0, 1, 9, 10, 123456789];
    var ok = true;
    for (var i = 0; i < probes.length; i++) {
      setDigits(probes[i]);
      prepareBlocks();
      if (!useFast) break;
      attemptFast();
      var fastHex = digestHex(HD);
      attemptGeneric();
      if (fastHex !== digestHex(HD)) { ok = false; break; }
    }
    setDigits(startNonce);
    prepareBlocks();
    return ok;
  }

  // ---------------------------------------------------------------------------
  // 调度：切片执行 + 让出事件循环，保证 stop 能被及时处理
  // ---------------------------------------------------------------------------
  var SLICE_MS = 12;
  var HARD_SLICE_MS = 60;   // 单个切片允许的挂钟上限（自唤醒被饿住时的保险丝）
  var REPORT_MS = 200;
  var REPORT_HASHES = 20000;

  var tickQueued = false;
  var tickQueuedAt = 0;
  var postTick;

  (function initScheduler() {
    // MessageChannel 比 setTimeout 少一次 ~1ms 的定时器钳制，让出又比 setTimeout(0) 早；
    // 浏览器会公平轮转不同任务源，所以 onmessage 不会被连续的自唤醒饿死。
    // 某些环境（如部分 Node 运行时）不保证公平性，下面 tick() 里另有挂钟兜底。
    if (typeof MessageChannel === 'function') {
      try {
        var ch = new MessageChannel();
        ch.port1.onmessage = function () { tickQueued = false; tick(); };
        postTick = function () { ch.port2.postMessage(0); };
        return;
      } catch (e) { /* 退回 setTimeout */ }
    }
    postTick = function () {
      setTimeout(function () { tickQueued = false; tick(); }, 0);
    };
  })();

  function scheduleTick() {
    if (tickQueued) return;
    tickQueued = true;
    tickQueuedAt = now();
    postTick();
  }

  function post(msg) {
    try { self.postMessage(msg); } catch (e) { /* 主线程已 terminate，忽略 */ }
  }

  function report(t) {
    var dt = (t - lastReportAt) / 1000;
    var dh = totalHashes - lastReportHashes;
    var rate = dt > 0 ? Math.round(dh / dt) : 0;
    lastReportAt = t;
    lastReportHashes = totalHashes;
    post({ type: 'progress', hashes: totalHashes, rate: rate, elapsedMs: Math.round(t - jobStartedAt) });
  }

  function finishSolved() {
    running = false;
    var hash = digestHex(HD);
    post({
      type: 'solved',
      nonce: digitsString(),
      hash: hash,
      hashes: totalHashes,
      elapsedMs: Math.max(0, Math.round(now() - jobStartedAt)),
    });
  }

  function finishExhausted() {
    running = false;
    post({ type: 'exhausted', nonce: digitsString(), hashes: totalHashes });
  }

  /** 无法继续的错误（区别于"段跑完"）：主线程收到后不会再给本段派新活 */
  function failJob(code, message) {
    running = false;
    post({ type: 'error', code: code, message: message });
  }

  /** 由里程表直接得出 nonce 十进制字符串（比 String(n) 更可靠：不受浮点精度影响） */
  function digitsString() {
    var s = '';
    for (var i = 0; i < digitsLen; i++) s += String.fromCharCode(digits[i]);
    return s;
  }

  function tick() {
    tickQueued = false;
    // stopFlag 在每次切片边界检查；切片本身只有 SLICE_MS 长，停止延迟可控
    if (!running || stopFlag) return;
    var sliceEnd = now() + SLICE_MS;
    var batch = 0;
    var n = nonce;
    var end = endNonce;
    try {
      for (;;) {
        if (stopFlag) return;
        if (useFast) attemptFast(); else attemptGeneric();
        totalHashes++;
        batch++;

        if (meetsDifficulty(HD, difficulty)) { finishSolved(); return; }
        if (n >= end) { finishExhausted(); return; }

        n++;
        if (incDigits()) {
          if (digitsLen > MAX_DIGITS) {
            // 已经算到 Number 无法精确表示的区间，继续算出来的 nonce 会与哈希不匹配
            failJob('NONCE_EXHAUSTED', 'nonce 已达到安全整数上限');
            return;
          }
          prepareBlocks();
        }

        // 每 64 次检查一次时钟：太频繁会让性能计时调用吃掉预算，
        // 太稀疏又会让 stop 与进度上报变迟钝
        if ((batch & 63) === 0) {
          var t = now();
          if (t - lastReportAt >= REPORT_MS || totalHashes - lastReportHashes >= REPORT_HASHES) report(t);
          // 兜底：挂钟超过硬上限说明自唤醒被饿住了（宿主调度不公平），必须交还控制权
          if (t >= sliceEnd || t - tickQueuedAt > HARD_SLICE_MS) {
            nonce = n;
            // 让出前再确认没收到 stop，避免多算一整片
            if (!stopFlag) scheduleTick();
            return;
          }
        }
      }
    } catch (err) {
      running = false;
      post({ type: 'error', code: 'INTERNAL', message: String((err && err.message) || err) });
    }
  }

  // ---------------------------------------------------------------------------
  // 消息入口
  // ---------------------------------------------------------------------------
  function startJob(msg) {
    var rawSeed = typeof msg.seed === 'string' ? msg.seed : String(msg.seed == null ? '' : msg.seed);
    var s = rawSeed.trim();
    if (!s) throw makeError('BAD_SEED', 'PoW seed 不能为空');
    if (s.length > 512) throw makeError('BAD_SEED', 'PoW seed 过长');
    if (/^0x/i.test(s)) s = s.slice(2);
    s = s.toLowerCase();

    var diff = Math.floor(Number(msg.difficulty));
    if (!Number.isFinite(diff) || diff < 0 || diff > MAX_DIFFICULTY) {
      throw makeError('BAD_DIFFICULTY', '难度必须是 0..' + MAX_DIFFICULTY + ' 的整数');
    }
    var rds = msg.rounds == null ? 3 : Math.floor(Number(msg.rounds));
    if (!Number.isFinite(rds) || rds < 1 || rds > MAX_ROUNDS) {
      throw makeError('BAD_ROUNDS', '轮数必须是 1..' + MAX_ROUNDS + ' 的整数');
    }
    var start = normalizeNonce(msg.startNonce);
    var end = msg.endNonce == null ? Number.MAX_SAFE_INTEGER : normalizeNonce(msg.endNonce);
    if (end < start) throw makeError('BAD_RANGE', 'endNonce 必须不小于 startNonce');

    seed = s;
    difficulty = diff;
    rounds = rds;
    nonce = start;
    endNonce = end;
    totalHashes = 0;
    jobStartedAt = now();
    lastReportAt = jobStartedAt;
    lastReportHashes = 0;
    fastReason = '';

    PREFIX = encodeText(s + ':');
    prefixLen = PREFIX.length;
    prepareMidstate();

    setDigits(start);
    if (digitsLen > MAX_DIGITS) throw makeError('BAD_NONCE', 'nonce 超出安全整数范围');
    prepareBlocks();

    if (!selfTest(start)) {
      useFast = false;
      fastReason = '快速路径自检未通过，已降级为通用实现';
    }

    running = true;
    stopFlag = false;
    scheduleTick();
  }

  function makeError(code, message) {
    var e = new Error(message);
    e.code = code;
    return e;
  }

  function normalizeNonce(v) {
    var n = typeof v === 'number' ? v : Number(v);
    if (!Number.isFinite(n) || n < 0) return 0;
    return Math.min(Math.floor(n), Number.MAX_SAFE_INTEGER);
  }

  self.onmessage = function (ev) {
    var msg = ev && ev.data;
    if (!msg || typeof msg !== 'object') return;

    if (msg.type === 'stop') {
      // 正在计算时置标志：当前切片结束就退出，不再排下一次。
      // 浏览器 worker 无法被抢占，标志位 + 12ms 切片是唯一能做到的"及时停止"。
      stopFlag = true;
      running = false;
      return;
    }
    if (msg.type !== 'start') return;

    // 重新 start 视为放弃上一个任务（solver 只会串行下发，这里是防御）
    stopFlag = true;
    running = false;

    try {
      startJob(msg);
    } catch (err) {
      running = false;
      post({
        type: 'error',
        code: (err && err.code) || 'BAD_START',
        message: String((err && err.message) || err),
      });
      return;
    }
    if (!useFast) post({ type: 'fallback', reason: fastReason });
  };
})();
