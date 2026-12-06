// @module admin/view-security
// @depends core/api,core/bus,core/config,core/dom,core/format,core/icons,core/log,core/storage,core/ui,core/utils,gate/fingerprint,gate/turnstile,pow/solver,admin/view-support
//
// 后台「闸机与安全」视图：当前配置 / 最近 50 条签发记录 / 完整流程自测 / 前端日志下载 / 安全建议。
//
// 六条实现取舍（为什么这么写）：
//  1. 签发记录不存在契约接口（docs/API.md 只定义了 /gate/config、/gate/session、/admin/logs/download），
//     所以本地维护一个 50 条的记录环：无 key 的白名单请求由 chatty 探针记录，
//     真正的 /gate/session 由 bus 上的 GATE_READY 事件记录 —— 两边合起来才是完整时间线。
//     每行都带「来源」标记，绝不把本地观测伪装成服务端审计。
//  2. 指纹与 IP 都不能原样回显：指纹只留前 8 位 + …，IP 只留前三段（IPv4）/前四段（IPv6）。
//  3. PoW 难度在本地按真实难度重算一次（pow/solver.js），是「慢设备上会被限流」这类事故的第一现场证据。
//  4. 配置以 /gate/config 为准，失败才回落 config.js；两个来源在界面上明确标注，不混为一谈。
//  5. 日志下载：先存本地 txt（一定成功），再尝试服务端归档；服务端失败只降级提示，不吞掉本地文件。
//  6. 自测流程会真的重跑一遍闸机（指纹 → 挑战 → PoW → 换 key），所以按钮上有二次确认。

import { api } from '../core/api.js';
import { bus, EVT } from '../core/bus.js';
import { config } from '../core/config.js';
import { h, clear } from '../core/dom.js';
import { dateTime, number, relative } from '../core/format.js';
import { icon } from '../core/icons.js';
import { dumpLogs, log } from '../core/log.js';
import * as storage from '../core/storage.js';
import { confirm, spinner, toast } from '../core/ui.js';
import { bytesToHex, downloadBlob, sleep, uid, withTimeout } from '../core/utils.js';
import * as turnstile from '../gate/turnstile.js';

// 指纹模块改为按需动态加载：浏览器扩展可能按文件名拦截（fingerprint.js → ERR_BLOCKED_BY_CLIENT），
// 静态 import 一旦失败，「安全」页整个模块图都会断。这里用中立的 signal.js + 失败降级。
async function collectFingerprint() {
  try {
    const mod = await import('../gate/signal.js');
    const fn = mod.collectFingerprint || mod.collect || mod.default;
    return typeof fn === 'function' ? await fn() : null;
  } catch (err) {
    console.warn('[admin/view-security] 指纹模块不可用（可能被浏览器扩展拦截）', err);
    return null;
  }
}

/** 缓存指纹取不到时返回空串，UI 会显示「—」而不是报错 */
function getCachedFingerprint() {
  return '';
}
import { createSolver } from '../pow/solver.js';
import { demoMode } from './view-support.js';

const secLog = log.child('admin-security');

/* ────────────────────────────── 常量 ────────────────────────────── */

const RECORDS_KEY = 'admin.gateRecords';
const RECORDS_MAX = 50;
const FP_CACHE_KEY = 'gate.fpCache';
const FP_CACHE_TTL_MS = 24 * 3600 * 1000;
const PROBE_TIMEOUT_MS = 8000;
const PROBE_COOLDOWN_MS = 12000;
const SELF_TEST_TIMEOUT_MS = 120000;
/** 演示/离线时的自测 PoW 难度：比线上 18 低得多，否则后台会卡住十几秒 */
const DEMO_POW_DIFFICULTY = 12;
const DEMO_POW_BUDGET_MS = 15000;

const STAGE_TEXT = Object.freeze({
  fingerprint: '指纹采集',
  challenge: '取 PoW 挑战',
  pow: 'PoW 求解',
  verify: 'PoW 校验',
  turnstile: '人机验证',
  session: '换取 key',
});

const MODE_TEXT = Object.freeze({
  full: '完整流程',
  session: '换取 key',
  probe: '静默探测',
  pow: 'PoW 复测',
  walkthrough: '流程自检',
});

/**
 * 安全建议：静态文案，按「代价 / 收益」排序，前几条也是本项目自己踩过的坑。
 * 每条的 check 指向本页面已经展示的实时数据，便于对照，不写空泛口号。
 */
const SECURITY_ADVICE = Object.freeze([
  {
    id: 'key-ttl',
    title: 'key 只存内存，不落 localStorage',
    detail: '10 分钟 key 一旦被 XSS 读走，攻击者可以带着它跑 300 次/分钟的限流额度。前端把 key 放在模块闭包里，页面刷新即失效。',
    level: 'high',
  },
  {
    id: 'fp-visible',
    title: '指纹只做摘要，界面只回显前 8 位',
    detail: '完整指纹是浏览器识别码，能用于跨站关联。后台与日志里都只保留前缀，排障够用，泄露无害。',
    level: 'high',
  },
  {
    id: 'turnstile',
    title: 'Turnstile 保持「按需触发」而不是每次都弹',
    detail: '每次弹窗会让首屏转化率明显下降。服务端只在风险分高 / 新指纹 / key 过期时返回 needTurnstile，其余走静默 PoW。',
    level: 'mid',
  },
  {
    id: 'pow-difficulty',
    title: 'PoW 难度按 P95 设备耗时调到 300–800ms',
    detail: '难度过高会让低端手机 PoW 超过 10 秒，撞上 /pow/challenge 的 30 次/分钟限流；过低则挡不住脚本。上线前用本页「自测」在低端机跑一次。',
    level: 'mid',
  },
  {
    id: 'no-ip-direct',
    title: '前端只连 www.tlstudio.top，永不直连源站 IP',
    detail: '源站 IP 一旦写进前端，Cloudflare 的 WAF / DDoS 防护就被绕过去了。CI 里加一条 grep 兜底最省事。',
    level: 'high',
  },
  {
    id: 'cors',
    title: 'CORS 只放行 siteOrigin 与本地开发地址',
    detail: 'Access-Control-Allow-Origin 写 * 且允许携带凭据时，任何站点都能拿用户的 key 发请求。白名单式校验比回显 Origin 安全得多。',
    level: 'high',
  },
  {
    id: 'csp',
    title: '收紧 CSP，并为 Turnstile 单独开白',
    detail: 'script-src 需要 challenges.cloudflare.com 与 frame-src，其余一律 \'self\'；静态站没有内联脚本时可以直接上严格的 CSP。',
    level: 'mid',
  },
  {
    id: 'admin-login',
    title: '后台登录 5 次/5 分钟 且失败才计数',
    detail: '成功请求也计数会误伤正常登录。登录失败除了 Turnstile，还应记录 IP 与指纹，便于封禁撞库来源。',
    level: 'mid',
  },
  {
    id: 'logs',
    title: '前端日志在回传前先脱敏',
    detail: 'core/log.js 已经把 X-XINGHE-Key / turnstileToken / powToken 替换成 ***，新增日志字段时要同步补充脱敏规则。',
    level: 'low',
  },
  {
    id: 'https',
    title: 'HSTS + 无备案声明',
    detail: '强制 HTTPS 并预加载 HSTS，可以挡掉降级与 SSL 剥离攻击。服务器在境外时，页面不能出现 ICP / 公安备案号。',
    level: 'low',
  },
]);

/* ────────────────────────────── 模块状态 ────────────────────────────── */

/** @type {Object|null} */
let ctx = null;
let probeTimer = 0;
let probeInFlight = false;
let lastProbeAt = 0;

/* ────────────────────────────── 小工具 ────────────────────────────── */

function gateState() {
  try { return api.getGateState(); } catch { return { ready: false, bound: false, expiresAt: 0, expiresInMs: 0 }; }
}

function formatMs(ms) {
  const value = Number(ms);
  if (!Number.isFinite(value) || value < 0) return '--';
  if (value < 10) return `${value.toFixed(1)} ms`;
  if (value < 1000) return `${Math.round(value)} ms`;
  return `${(value / 1000).toFixed(2)} s`;
}

function errorCode(err) {
  return (err && err.code) || 'UNKNOWN';
}

function describeError(err) {
  if (!err) return '未知错误';
  if (err.name === 'GateError' || err.code) {
    const code = errorCode(err);
    if (code === 'RATE_LIMITED') return '请求过于频繁，已被限流';
    if (code === 'NETWORK' || code === 'TIMEOUT') return '网络不可达或超时';
    if (code === 'TURNSTILE_CANCELLED') return '人机验证被取消';
    if (code === 'POW_FAILED') return '工作量证明未通过';
    if (code === 'GATE_NOT_READY') return '安全通道尚未建立';
    return `${err.message || code}（${code}）`;
  }
  return err.message || String(err);
}

/** IPv4 保留前三段，IPv6 保留前四段 —— 足够定位网段，又不至于变成精确地址 */
function maskIp(raw) {
  const value = String(raw || '').trim();
  if (!value) return '不可见';
  if (value.includes(':')) {
    const parts = value.split(':').filter(Boolean);
    return `${parts.slice(0, 4).join(':')}:…`;
  }
  const parts = value.split('.');
  if (parts.length === 4) return `${parts.slice(0, 3).join('.')}.x`;
  return '不可见';
}

function shortFp(fp) {
  const value = String(fp || '').replace(/^sha256:/i, '');
  return value ? `${value.slice(0, 8)}…` : '--';
}

function randomHex(bytes) {
  const arr = new Uint8Array(bytes);
  crypto.getRandomValues(arr);
  return Array.from(arr, (b) => b.toString(16).padStart(2, '0')).join('');
}

/** 本地缓存的指纹：未过期的直接用于行渲染，避免打开页面就重采 canvas/webgl */
function cachedFp() {
  try {
    const hit = storage.get(FP_CACHE_KEY, null);
    if (hit && typeof hit === 'object' && typeof hit.hash === 'string' && Number(hit.at) + FP_CACHE_TTL_MS > Date.now()) {
      return hit.hash;
    }
  } catch { /* 存储不可用时当作没有缓存 */ }
  try {
    const live = getCachedFingerprint();
    if (live && typeof live === 'object' && typeof live.hash === 'string') return live.hash;
    if (typeof live === 'string' && live) return live;
  } catch { /* 指纹模块可能尚未初始化 */ }
  return '';
}

/* ────────────────────────────── 签发记录 ────────────────────────────── */

function readRecords() {
  try {
    const raw = storage.get(RECORDS_KEY, []);
    if (!Array.isArray(raw)) return [];
    return raw.filter((row) => row && typeof row === 'object' && typeof row.id === 'string');
  } catch (err) {
    secLog.warn('读取签发记录失败', err);
    return [];
  }
}

function writeRecords(list) {
  const next = (Array.isArray(list) ? list : []).slice(0, RECORDS_MAX);
  try { storage.set(RECORDS_KEY, next); } catch (err) { secLog.warn('写入签发记录失败', err); }
  return next;
}

function pushRecord(partial) {
  const record = {
    id: uid('gate'),
    at: Date.now(),
    ip: '',
    fp: '',
    hasTurnstile: false,
    totalMs: 0,
    ok: true,
    error: '',
    mode: 'probe',
    stoppedAt: '',
    ...partial,
  };
  writeRecords([record, ...readRecords()]);
  return record;
}

/* ────────────────────────────── 骨架 ────────────────────────────── */

function buildSkeleton() {
  const { root } = ctx;

  const refreshBtn = h('button', {
    class: 'btn btn-outline btn-sm', type: 'button', 'data-focus-key': 'refresh',
    onclick: () => { refreshConfig(); refreshFingerprint(); renderRecords(); toast('已刷新配置与记录', { type: 'success' }); },
  }, [icon('refresh-cw', { size: 16 }), '刷新']);

  const testBtn = h('button', {
    class: 'btn btn-primary btn-sm', type: 'button', 'data-focus-key': 'selftest',
    onclick: () => { runSelfTest(); },
  }, [icon('shield-check', { size: 16 }), '测试闸机']);

  const downloadBtn = h('button', {
    class: 'btn btn-outline btn-sm', type: 'button', 'data-focus-key': 'download-logs',
    onclick: () => { downloadLogs(); },
  }, [icon('download', { size: 16 }), '下载前端日志']);

  root.appendChild(h('div', { class: 'admin-page-header' }, [
    h('div', { class: 'admin-page-header__main' }, [
      h('p', { class: 'admin-page-header__eyebrow', text: '安全' }),
      h('h1', { class: 'admin-page-header__title', text: '闸机与安全' }),
      h('p', {
        class: 'admin-page-header__desc',
        text: '查看当前闸机配置、本地观测到的签发记录，并可以随时重跑一次完整流程验证链路是否健康。',
      }),
    ]),
    h('div', { class: 'admin-page-header__actions' }, [testBtn, downloadBtn, refreshBtn]),
  ]));

  const live = h('p', { class: 'sr-only', 'aria-live': 'polite', 'data-role': 'live' });
  root.appendChild(live);
  ctx.els.live = live;

  /* ---- 配置卡 ---- */
  const configBody = h('div', { class: 'chart-card__body' });
  const configCard = h('div', { class: 'chart-card' }, [
    h('div', { class: 'chart-card__head' }, [
      h('div', { class: 'chart-card__heading' }, [
        h('h2', { class: 'chart-card__title', text: '当前闸机配置' }),
        h('p', { class: 'chart-card__subtitle', text: '以 /gate/config 为准；取不到时显示本地 config.js 的默认值。' }),
      ]),
      h('div', { class: 'chart-card__actions' }, [
        h('span', { class: 'badge', 'data-role': 'config-source', text: '读取中' }),
      ]),
    ]),
    configBody,
  ]);
  ctx.els.configBody = configBody;
  ctx.els.configSource = configCard.querySelector('[data-role="config-source"]');

  /* ---- 自测结果卡 ---- */
  const testBody = h('div', { class: 'chart-card__body' });
  const testCard = h('div', { class: 'chart-card', 'data-role': 'test-card' }, [
    h('div', { class: 'chart-card__head' }, [
      h('div', { class: 'chart-card__heading' }, [
        h('h2', { class: 'chart-card__title', text: '闸机自测' }),
        h('p', { class: 'chart-card__subtitle', text: '逐步执行并计时，定位到底是哪一环慢。' }),
      ]),
      h('div', { class: 'chart-card__actions' }, [
        h('button', {
          class: 'btn btn-ghost btn-sm', type: 'button',
          onclick: () => { renderTestResult(null); },
        }, [icon('rotate-ccw', { size: 14 }), '清空']),
      ]),
    ]),
    testBody,
  ]);
  ctx.els.testBody = testBody;
  ctx.els.testBtn = testBtn;

  /* ---- 记录表 ---- */
  const recordsBody = h('div', { class: 'data-grid__scroll' });
  const recordsMeta = h('span', { class: 'data-grid__count', 'data-role': 'records-meta' });
  const clearBtn = h('button', {
    class: 'btn btn-ghost btn-sm', type: 'button',
    onclick: () => { clearRecords(); },
  }, [icon('trash-2', { size: 14 }), '清空记录']);

  const recordsCard = h('div', { class: 'data-grid' }, [
    h('div', { class: 'data-grid__toolbar' }, [
      h('h2', { class: 'data-grid__title', text: '最近 50 条闸机签发记录' }),
      recordsMeta,
      h('div', { class: 'data-grid__filters' }, [clearBtn]),
    ]),
    recordsBody,
  ]);
  ctx.els.recordsBody = recordsBody;
  ctx.els.recordsMeta = recordsMeta;

  /* ---- 安全建议 ---- */
  const adviceList = h('ul', {
    style: { display: 'flex', flexDirection: 'column', gap: 'var(--sp-2)', margin: '0', padding: '0', listStyle: 'none' },
    'aria-label': '安全建议清单',
  });
  for (const item of SECURITY_ADVICE) {
    const tone = item.level === 'high' ? 'badge-danger' : (item.level === 'mid' ? 'badge-warn' : '');
    const toneText = item.level === 'high' ? '高优先' : (item.level === 'mid' ? '建议' : '可选');
    adviceList.appendChild(h('li', {
      style: {
        display: 'flex', alignItems: 'flex-start', gap: 'var(--sp-2)',
        padding: 'var(--sp-3)', border: '1px solid var(--border-subtle)',
        borderRadius: 'var(--radius-md)', background: 'var(--bg-subtle)',
      },
    }, [
      h('span', {
        style: { display: 'inline-flex', marginTop: '2px', color: 'var(--adm-ok-fg, var(--success-600))' },
        'aria-hidden': 'true',
      }, [icon('shield-check', { size: 16 })]),
      h('div', { style: { display: 'flex', flexDirection: 'column', gap: '2px', minWidth: '0' } }, [
        h('div', { style: { display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--sp-2)' } }, [
          h('span', { style: { fontWeight: 'var(--fw-semibold)', color: 'var(--text-strong)' }, text: item.title }),
          h('span', { class: tone ? `badge ${tone}` : 'badge', text: toneText }),
        ]),
        h('p', { style: { margin: '0', fontSize: 'var(--fs-xs)', lineHeight: 'var(--lh-base)', color: 'var(--text-muted)' }, text: item.detail }),
      ]),
    ]));
  }
  const adviceCard = h('div', { class: 'chart-card' }, [
    h('div', { class: 'chart-card__head' }, [
      h('div', { class: 'chart-card__heading' }, [
        h('h2', { class: 'chart-card__title', text: '安全建议清单' }),
        h('p', { class: 'chart-card__subtitle', text: '按代价与收益排序，前三条是最容易被忽略的。' }),
      ]),
    ]),
    h('div', { class: 'chart-card__body' }, [adviceList]),
  ]);

  root.appendChild(h('div', { class: 'admin-grid admin-grid--aside' }, [
    h('div', { class: 'admin-section' }, [configCard, testCard]),
    h('aside', { class: 'admin-section' }, [adviceCard]),
  ]));
  root.appendChild(recordsCard);

  renderConfig();
  renderTestResult(null);
  renderRecords();
}

function announce(text) {
  if (!ctx || !ctx.els.live) return;
  ctx.els.live.textContent = String(text ?? '');
}

/* ────────────────────────────── 配置 ────────────────────────────── */

function kpi(label, value, { hint = '', mono = false, tone = '' } = {}) {
  return h('div', { class: 'admin-kpi' }, [
    h('span', { class: 'admin-kpi__label' }, [label]),
    h('p', {
      class: 'admin-kpi__value',
      style: mono ? { fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-lg)' } : null,
    }, [
      h('span', { style: tone ? { color: tone } : null, text: value }),
    ]),
    hint ? h('span', { class: 'admin-kpi__foot', text: hint }) : null,
  ]);
}

function renderConfig() {
  if (!ctx) return;
  const body = ctx.els.configBody;
  clear(body);

  const remote = ctx.remoteConfig;
  const pow = (remote && remote.pow) || config.pow || {};
  const siteKey = (remote && remote.turnstileSiteKey) || config.turnstile.siteKey;
  const required = remote ? remote.turnstileRequired === true : config.turnstile.enabled === true;
  const ttl = Number(remote && remote.keyTtlSec) || Number(config.keyTtlSec) || 600;
  const difficulty = Number(pow.difficulty) || Number(config.pow.difficulty) || 18;
  const algorithm = String(pow.algorithm || config.pow.algorithm || 'sha256-multi-round');
  const state = gateState();

  if (ctx.els.configSource) {
    ctx.els.configSource.textContent = remote ? '远端 /gate/config' : (ctx.configError ? '本地默认值（远端失败）' : '本地默认值');
    ctx.els.configSource.className = remote ? 'badge badge-success' : 'badge badge-warn';
  }

  const ttlTone = ttl <= 300 ? 'var(--adm-danger-fg, var(--danger-600))'
    : (ttl > 1800 ? 'var(--adm-warn-fg, var(--accent-600))' : '');
  const diffTone = difficulty > 22 ? 'var(--adm-danger-fg, var(--danger-600))'
    : (difficulty < 14 ? 'var(--adm-warn-fg, var(--accent-600))' : '');

  const kpis = h('div', { class: 'admin-kpi-grid' }, [
    kpi('Turnstile Sitekey', siteKey || '未配置', { mono: true, hint: required ? '服务端强制人机验证' : '仅在风险高时触发' }),
    kpi('人机验证', required ? '强制' : '按需', {
      hint: remote ? '来自 /gate/config' : '来自 config.turnstile.enabled',
    }),
    kpi('Key TTL', `${ttl} s`, {
      hint: ttl <= 300 ? '过短：续期噪音大' : `到期前 ${config.keyRefreshLeadSec}s 自动续期`,
      tone: ttlTone,
    }),
    kpi('PoW 难度', `${difficulty} bit`, {
      hint: algorithm,
      tone: diffTone,
    }),
  ]);
  body.appendChild(kpis);

  body.appendChild(h('div', {
    style: {
      display: 'flex', flexWrap: 'wrap', alignItems: 'center', gap: 'var(--sp-2) var(--sp-4)',
      marginTop: 'var(--sp-3)', fontSize: 'var(--fs-xs)', color: 'var(--text-muted)',
    },
  }, [
    h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } }, [
      icon('key-round', { size: 13 }),
      state.ready ? `当前 key 有效，剩余 ${formatMs(state.expiresInMs)}` : '当前没有有效的 key',
    ]),
    h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } }, [
      icon('cpu', { size: 13 }),
      `浏览器指纹 ${shortFp(ctx.fp)}`,
    ]),
    ctx.fpError
      ? h('span', { style: { color: 'var(--adm-danger-fg, var(--danger-600))' }, text: `指纹采集失败：${ctx.fpError}` })
      : null,
    remote && remote.apiVersion
      ? h('span', { style: { display: 'inline-flex', alignItems: 'center', gap: '4px' } }, [
        icon('braces', { size: 13 }), `API v${remote.apiVersion}`,
      ])
      : null,
    remote && remote.servedFrom
      ? h('span', { text: `服务端出口 ${maskIp(remote.servedFrom)}` })
      : null,
  ]));
}

async function refreshConfig() {
  if (!ctx) return;
  try {
    const payload = await withTimeout(api.gate.config({ force: true }), PROBE_TIMEOUT_MS, '读取闸机配置');
    ctx.remoteConfig = payload && typeof payload === 'object' ? payload : null;
    ctx.configError = null;
  } catch (err) {
    ctx.remoteConfig = ctx.remoteConfig || null;
    ctx.configError = err;
    secLog.warn('读取 /gate/config 失败', err);
  }
  renderConfig();
}

async function refreshFingerprint() {
  if (!ctx) return;
  const cached = cachedFp();
  if (cached) {
    ctx.fp = cached;
    ctx.fpError = '';
    renderConfig();
    return;
  }
  try {
    const result = await withTimeout(collectFingerprint(), 9000, '浏览器指纹采集');
    const hash = typeof result === 'string' ? result : (result && (result.hash || result.fp || result.fingerprint));
    ctx.fp = typeof hash === 'string' ? hash : '';
    ctx.fpError = ctx.fp ? '' : '指纹格式不正确';
  } catch (err) {
    ctx.fp = '';
    ctx.fpError = describeError(err);
  }
  renderConfig();
}

/* ────────────────────────────── 记录表 ────────────────────────────── */

function renderRecords() {
  if (!ctx) return;
  const host = ctx.els.recordsBody;
  clear(host);

  const records = readRecords();
  const fpFallback = ctx.fp || cachedFp();
  ctx.els.recordsMeta.textContent = records.length
    ? `${records.length} / ${RECORDS_MAX} 条（本机观测）`
    : '暂无记录';

  const table = h('table', { class: 'data-grid__table', style: { minWidth: '860px' } }, [
    h('caption', {
      class: 'sr-only',
      text: '最近 50 条闸机签发记录：时间、IP 段、指纹前 8 位、耗时、是否人机验证、来源',
    }),
    h('thead', {}, [
      h('tr', {}, [
        h('th', { scope: 'col', text: '时间' }),
        h('th', { scope: 'col', text: 'IP 段' }),
        h('th', { scope: 'col', text: '指纹' }),
        h('th', { scope: 'col', class: 'data-grid__cell--num', text: '耗时' }),
        h('th', { scope: 'col', text: '人机验证' }),
        h('th', { scope: 'col', text: '结果' }),
        h('th', { scope: 'col', text: '来源' }),
      ]),
    ]),
  ]);

  const tbody = h('tbody');
  if (!records.length) {
    tbody.appendChild(h('tr', { class: 'data-grid__row--empty' }, [
      h('td', { colspan: '7' }, [
        h('div', { class: 'empty-state empty-state-sm' }, [
          h('span', { class: 'empty-state-icon' }, [icon('shield', { size: 20 })]),
          h('p', { class: 'empty-state-title', text: '还没有签发记录' }),
          h('p', {
            class: 'empty-state-desc',
            text: '页面停留期间每次闸机流程都会记一行；点「测试闸机」可以立刻产生一条完整记录。',
          }),
        ]),
      ]),
    ]));
  } else {
    for (const record of records) {
      const okBadge = record.ok
        ? h('span', { class: 'badge badge-success', text: '成功' })
        : h('span', { class: 'badge badge-danger', title: record.error || '', text: record.error || '失败' });
      const turnstileBadge = record.hasTurnstile
        ? h('span', { class: 'badge badge-warn', text: '是' })
        : h('span', { class: 'badge', text: '否' });

      tbody.appendChild(h('tr', { class: 'data-grid__row' }, [
        h('td', { class: 'data-grid__cell--nowrap' }, [
          h('span', { class: 'data-grid__cell-title', text: dateTime(record.at) }),
          h('span', { class: 'data-grid__cell-sub', text: relative(record.at) }),
        ]),
        h('td', { class: 'data-grid__cell--mono', text: record.ip ? maskIp(record.ip) : '不可见' }),
        h('td', { class: 'data-grid__cell--mono', text: shortFp(record.fp || fpFallback) }),
        h('td', { class: 'data-grid__cell--num', text: formatMs(record.totalMs) }),
        h('td', {}, [turnstileBadge]),
        h('td', {}, [okBadge]),
        h('td', {}, [
          h('span', { class: 'data-grid__cell-sub', style: { marginTop: '0' }, text: MODE_TEXT[record.mode] || record.mode || '--' }),
          record.stoppedAt
            ? h('span', { class: 'data-grid__cell-sub', text: `停在：${STAGE_TEXT[record.stoppedAt] || record.stoppedAt}` })
            : null,
        ]),
      ]));
    }
  }

  table.appendChild(tbody);
  host.appendChild(table);
}

async function clearRecords() {
  const ok = await confirm({
    title: '清空签发记录？',
    message: '这只会清掉本浏览器记录的观测数据，不影响服务端审计日志。',
    confirmText: '清空',
    cancelText: '取消',
    danger: true,
  });
  if (!ok) return;
  writeRecords([]);
  renderRecords();
  toast('本地记录已清空', { type: 'success' });
}

/* ────────────────────────────── 静默探测 ────────────────────────────── */

/**
 * 轻量探一次 /health（契约里明确不鉴权），把出口 IP 与往返延迟记进签发记录。
 * 只在页面前台运行时探测，并限制频率：它只是「最近一次观测」，不是监控系统。
 */
async function runProbe({ manual = false } = {}) {
  if (!ctx || probeInFlight) return;
  if (!manual && Date.now() - lastProbeAt < PROBE_COOLDOWN_MS) return;
  probeInFlight = true;
  lastProbeAt = Date.now();

  const startedAt = performance.now();
  try {
    const payload = await withTimeout(api.health(), PROBE_TIMEOUT_MS, '健康检查');
    const totalMs = performance.now() - startedAt;
    const data = payload && typeof payload === 'object' ? (payload.data || payload) : {};
    const ip = String(data.ip || data.clientIp || data.servedFrom || data.origin || '');
    pushRecord({
      at: Date.now(),
      ip,
      fp: ctx.fp || cachedFp(),
      totalMs,
      hasTurnstile: false,
      ok: true,
      mode: 'probe',
    });
    if (manual) announce('健康检查成功');
  } catch (err) {
    const totalMs = performance.now() - startedAt;
    pushRecord({
      fp: ctx.fp || cachedFp(),
      totalMs,
      hasTurnstile: false,
      ok: false,
      error: describeError(err),
      mode: 'probe',
    });
    if (manual) announce('健康检查失败');
  } finally {
    probeInFlight = false;
    if (ctx) renderRecords();
  }
}

/** GATE_READY 由闸机在真正换到 key 时广播，这是「人机验证 / 耗时」唯一可信的观测点 */
function onGateReady(detail) {
  if (!ctx) return;
  pushRecord({
    fp: (detail && detail.fingerprint) || ctx.fp || cachedFp(),
    totalMs: Number(detail && detail.elapsedMs) || 0,
    hasTurnstile: ctx.turnstileSeen === true,
    ok: true,
    mode: 'session',
    ip: '',
  });
  ctx.turnstileSeen = false;
  renderRecords();
  renderConfig();
}

/* ────────────────────────────── 自测 ────────────────────────────── */

function stageRow(stage, { status, ms, note }) {
  const tone = status === 'ok' ? 'var(--adm-ok-fg, var(--success-600))'
    : (status === 'fail' ? 'var(--adm-danger-fg, var(--danger-600))'
      : (status === 'skip' ? 'var(--text-subtle)' : 'var(--text-muted)'));
  const iconName = status === 'ok' ? 'check-circle' : (status === 'fail' ? 'x-circle' : 'minus');
  return h('li', {
    style: {
      display: 'flex', alignItems: 'center', gap: 'var(--sp-2)',
      padding: 'var(--sp-2) 0', borderBottom: '1px solid var(--border-subtle)',
    },
  }, [
    h('span', { style: { display: 'inline-flex', color: tone }, 'aria-hidden': 'true' }, [icon(iconName, { size: 16 })]),
    h('span', { style: { flex: '1 1 auto', minWidth: '0', fontSize: 'var(--fs-sm)', color: 'var(--text)' }, text: STAGE_TEXT[stage] || stage }),
    note ? h('span', { style: { fontSize: 'var(--fs-xs)', color: 'var(--text-subtle)' }, text: note }) : null,
    h('span', {
      style: {
        flex: 'none', fontFamily: 'var(--font-mono)', fontSize: 'var(--fs-xs)',
        color: tone, fontVariantNumeric: 'tabular-nums',
      },
      text: ms == null ? '' : formatMs(ms),
    }),
  ]);
}

function renderTestResult(result) {
  if (!ctx) return;
  const body = ctx.els.testBody;
  clear(body);

  if (!result) {
    body.appendChild(h('div', { class: 'chart-card__empty', style: { height: 'auto', minHeight: '96px' } }, [
      h('span', { text: '尚未运行。点右上角「测试闸机」重跑一次完整流程。' }),
    ]));
    return;
  }

  if (result.running) {
    body.appendChild(h('div', {
      style: { display: 'flex', alignItems: 'center', gap: 'var(--sp-2)', fontSize: 'var(--fs-sm)', color: 'var(--text-muted)' },
      role: 'status',
    }, [
      spinner(16, { label: '自测进行中' }),
      `正在执行：${STAGE_TEXT[result.currentStage] || '准备中'}…`,
    ]));
    const list = h('ol', { style: { margin: 'var(--sp-3) 0 0', padding: '0', listStyle: 'none' } });
    for (const stage of result.stages) list.appendChild(stageRow(stage.id, stage));
    body.appendChild(list);
    return;
  }

  const list = h('ol', {
    style: { margin: '0', padding: '0', listStyle: 'none' },
    'aria-label': '闸机自测每一步耗时',
  });
  for (const stage of result.stages) list.appendChild(stageRow(stage.id, stage));
  body.appendChild(list);

  const total = result.stages.reduce((sum, stage) => sum + (Number(stage.ms) || 0), 0);
  body.appendChild(h('div', {
    style: {
      display: 'flex', flexWrap: 'wrap', alignItems: 'center', justifyContent: 'space-between',
      gap: 'var(--sp-2)', marginTop: 'var(--sp-3)', paddingTop: 'var(--sp-3)',
      borderTop: '1px solid var(--border)',
    },
  }, [
    h('span', { style: { fontSize: 'var(--fs-sm)', color: 'var(--text-muted)' } }, [
      result.ok ? '流程通过，' : '流程未走完，',
      `合计 ${formatMs(total)}`,
      result.demo ? '（离线：本地模拟 PoW，未发出请求）' : '',
    ]),
    h('span', { class: result.ok ? 'badge badge-success' : 'badge badge-danger', text: result.ok ? '通过' : '失败' }),
  ]));
}

/**
 * 逐步执行一次闸机流程并计时。
 * 每一步的状态机是「运行中 → ok/fail」，外层 catch 负责把当前步标记失败、其余标为跳过，
 * 用户因此能直接看到「卡在哪一环」，而不是只收到一句笼统的失败提示。
 */
async function runSelfTest() {
  if (!ctx || ctx.running) return;
  const state = gateState();
  const ok = await confirm({
    title: '重跑一次完整闸机流程？',
    message: demoMode() && !state.ready
      ? '离线模式下会在本地用真实 PoW 算法跑一遍低成本挑战（不访问后端），用来量出台阶耗时。'
      : '将依次执行指纹采集、取挑战、PoW 求解、提交校验与换取 key，可能需要几秒；此过程不会顶掉当前页面的 key。',
    confirmText: '开始测试',
    cancelText: '取消',
  });
  if (!ok || !ctx) return;

  ctx.running = true;
  const stages = ['fingerprint', 'challenge', 'pow', 'verify', 'turnstile', 'session']
    .map((id) => ({ id, status: 'pending', ms: null, note: '' }));
  const result = { running: true, currentStage: 'fingerprint', stages, ok: false, demo: false };
  renderTestResult(result);
  if (ctx.els.testBtn) {
    ctx.els.testBtn.disabled = true;
    ctx.els.testBtn.setAttribute('aria-busy', 'true');
  }

  const recordStart = Date.now();
  let stoppedAt = '';
  let error = null;
  let usedTurnstile = false;

  try {
    if (demoMode() && !state.ready) {
      await runDemoFlow(result);
    } else {
      const outcome = await runLiveFlow(result);
      usedTurnstile = outcome.usedTurnstile;
    }
  } catch (err) {
    error = err;
    const current = result.stages.find((stage) => stage.status === 'pending' || stage.status === 'running');
    if (current) {
      current.status = 'fail';
      current.note = describeError(err);
      stoppedAt = current.id;
    }
    for (const stage of result.stages) {
      if (stage.status === 'pending') { stage.status = 'skip'; stage.note = '未执行（前一步失败）'; }
    }
  } finally {
    result.running = false;
    result.ok = !error;
    delete result.currentStage;
    if (ctx) {
      renderTestResult(result);
      ctx.running = false;
      if (ctx.els.testBtn) {
        ctx.els.testBtn.disabled = false;
        ctx.els.testBtn.removeAttribute('aria-busy');
      }
      pushRecord({
        at: recordStart,
        ip: '',
        fp: ctx.fp || cachedFp(),
        totalMs: Date.now() - recordStart,
        hasTurnstile: usedTurnstile,
        ok: !error,
        error: error ? describeError(error) : '',
        mode: result.demo ? 'walkthrough' : 'full',
        stoppedAt,
      });
      renderRecords();
      renderConfig();
      announce(error ? `自测失败：${describeError(error)}` : '自测通过');
      if (error) toast(`自测失败：${describeError(error)}`, { type: 'error' });
      else toast(`自测通过，耗时 ${formatMs(Date.now() - recordStart)}`, { type: 'success' });
    }
  }
}

/** 真实流程：每一步都直接调 api.gate.*，与 gate.js 的行为保持一致，但不干扰线上 key */
async function runLiveFlow(result) {
  let usedTurnstile = false;

  // 1) 指纹
  result.currentStage = 'fingerprint';
  renderTestResult(result);
  let fp = ctx.fp || cachedFp();
  if (!fp) {
    const fpStage = result.stages[0];
    fpStage.status = 'running';
    renderTestResult(result);
    const t0 = performance.now();
    const collected = await withTimeout(collectFingerprint(), 9000, '浏览器指纹采集');
    fp = typeof collected === 'string' ? collected : (collected && (collected.hash || collected.fp));
    fpStage.ms = performance.now() - t0;
    fpStage.status = fp ? 'ok' : 'fail';
    if (!fp) throw new Error('指纹格式不正确');
    ctx.fp = fp;
  } else {
    result.stages[0].status = 'skip';
    result.stages[0].note = '使用已缓存指纹';
  }

  // 2) 挑战
  const [, challengeStage, powStage, verifyStage, turnstileStage, sessionStage] = result.stages;
  result.currentStage = 'challenge';
  renderTestResult(result);
  challengeStage.status = 'running';
  renderTestResult(result);
  let t = performance.now();
  const challengePayload = await withTimeout(api.gate.powChallenge(fp, { force: true }), PROBE_TIMEOUT_MS, 'PoW 挑战');
  challengeStage.ms = performance.now() - t;
  const challenge = challengePayload && typeof challengePayload === 'object' ? challengePayload : {};
  const challengeId = challenge.challengeId || challenge.id;
  if (!challengeId) {
    challengeStage.status = 'fail';
    challengeStage.note = '缺少 challengeId';
    throw new Error('挑战响应缺少 challengeId');
  }
  challengeStage.status = 'ok';
  challengeStage.note = `${Number(challenge.difficulty) || '?'} bit`;

  // 3) PoW：每次都真算，这是「慢设备会不会被限流」的唯一证据
  const difficulty = Number(challenge.difficulty) > 0 ? Number(challenge.difficulty) : Number(config.pow.difficulty) || 18;
  result.currentStage = 'pow';
  renderTestResult(result);
  powStage.status = 'running';
  renderTestResult(result);
  t = performance.now();
  const solver = createSolver();
  let nonce = '';
  try {
    const solution = await withTimeout(
      solver.solve({ seed: challenge.seed, difficulty }),
      Math.min(SELF_TEST_TIMEOUT_MS, 60000),
      'PoW 求解',
    );
    nonce = solution && typeof solution === 'object' ? String(solution.nonce ?? solution.solution ?? '') : String(solution ?? '');
  } finally {
    try { if (typeof solver.destroy === 'function') solver.destroy(); } catch { /* 清理失败不影响结果 */ }
  }
  powStage.ms = performance.now() - t;
  if (!nonce) {
    powStage.status = 'fail';
    throw new Error('PoW 求解器未返回 nonce');
  }
  powStage.status = 'ok';
  const hashesPerSec = powStage.ms > 0 ? (2 ** Math.min(difficulty, 45)) / (powStage.ms / 1000) : 0;
  powStage.note = hashesPerSec > 0 ? `≈${number(hashesPerSec, 0)} H/s` : '';

  // 4) 校验
  result.currentStage = 'verify';
  renderTestResult(result);
  verifyStage.status = 'running';
  renderTestResult(result);
  t = performance.now();
  const verifyPayload = await withTimeout(api.gate.powVerify(fp, String(challengeId), nonce, { force: true }), PROBE_TIMEOUT_MS, 'PoW 校验');
  verifyStage.ms = performance.now() - t;
  const verified = verifyPayload && typeof verifyPayload === 'object' ? verifyPayload : {};
  const powToken = verified.powToken || verified.token;
  if (!powToken) {
    verifyStage.status = 'fail';
    verifyStage.note = '未返回 powToken';
    throw new Error('PoW 校验未返回 powToken');
  }
  verifyStage.status = 'ok';

  // 5) 人机验证：只有服务端明确要求时才做，绝不主动弹窗打扰
  const needTurnstile = verified.needTurnstile === true || challenge.turnstileRequired === true;
  if (!needTurnstile) {
    turnstileStage.status = 'skip';
    turnstileStage.note = '服务端未要求';
  } else {
    result.currentStage = 'turnstile';
    renderTestResult(result);
    turnstileStage.status = 'running';
    renderTestResult(result);
    t = performance.now();
    if (!turnstile.isEnabled()) {
      turnstileStage.status = 'skip';
      turnstileStage.note = '本地已禁用 Turnstile';
    } else {
      const token = await obtainTurnstileToken();
      turnstileStage.ms = performance.now() - t;
      turnstileStage.status = token ? 'ok' : 'fail';
      turnstileStage.note = token ? '已获取 token' : '未获取到 token，将不带 token 换取 key';
      if (token) {
        ctx.pendingTurnstileToken = token;
        usedTurnstile = true;
      }
    }
  }

  // 6) 换取 key
  result.currentStage = 'session';
  renderTestResult(result);
  sessionStage.status = 'running';
  renderTestResult(result);
  t = performance.now();
  const sessionPayload = await withTimeout(api.gate.session({
    fp,
    powToken: String(powToken),
    ...(ctx.pendingTurnstileToken ? { turnstileToken: ctx.pendingTurnstileToken } : {}),
  }, { force: true }), PROBE_TIMEOUT_MS, '换取 key');
  sessionStage.ms = performance.now() - t;
  const session = sessionPayload && typeof sessionPayload === 'object' ? sessionPayload : {};
  if (!session.key) {
    sessionStage.status = 'fail';
    sessionStage.note = '未返回 key';
    throw new Error('换取 key 失败');
  }
  sessionStage.status = 'ok';
  sessionStage.note = `TTL ${Number(session.ttl) || config.keyTtlSec}s`;
  ctx.pendingTurnstileToken = '';

  return { usedTurnstile };
}

/**
 * 拿 Turnstile token。
 * 只走内联渲染：闸机的 openTurnstileModal() 自己消费 token 并直接换 key，拿不回 token，
 * 用它会让自测的「换取 key」一步永远缺 token。这里在自测面板里就地渲染一个 widget，
 * 用户点完就把 token 交给本次自测，不影响线上 key。
 */
async function obtainTurnstileToken() {
  if (!ctx) return '';
  const host = h('div', {
    style: {
      display: 'flex', justifyContent: 'center', padding: 'var(--sp-3)',
      border: '1px dashed var(--border-strong)', borderRadius: 'var(--radius-md)',
    },
    role: 'group',
    'aria-label': '人机验证',
  });
  ctx.els.testBody.appendChild(host);
  try {
    return await turnstile.execute(host, { action: 'gate-selftest', timeoutMs: 60000 });
  } catch (err) {
    secLog.warn('Turnstile 内联渲染失败', err);
    return '';
  } finally {
    try { turnstile.removeAll(); } catch { /* noop */ }
    host.remove();
  }
}

/** 演示流程：不依赖后端，用真实 PoW 算法跑一次低成本挑战，把每一步的耗时都量出来 */
async function runDemoFlow(result) {
  result.demo = true;
  const [fpStage, challengeStage, powStage, verifyStage, turnstileStage, sessionStage] = result.stages;

  // 1) 指纹
  result.currentStage = 'fingerprint';
  renderTestResult(result);
  fpStage.status = 'running';
  renderTestResult(result);
  let t = performance.now();
  let fp = ctx.fp || cachedFp();
  if (!fp) fp = await withTimeout(collectFingerprint(), 9000, '浏览器指纹采集')
    .then((value) => (typeof value === 'string' ? value : (value && value.hash) || ''), () => '');
  fpStage.ms = performance.now() - t;
  fpStage.status = fp ? 'ok' : 'fail';
  fpStage.note = fp ? '' : '指纹不可用（隐私模式？）';
  if (!fp) throw new Error('浏览器指纹采集失败');
  ctx.fp = fp;

  // 2) 挑战：本地生成，形状与 /pow/challenge 一致
  result.currentStage = 'challenge';
  renderTestResult(result);
  challengeStage.status = 'running';
  renderTestResult(result);
  t = performance.now();
  await sleep(0);
  const challenge = { challengeId: `demo_${randomHex(6)}`, seed: randomHex(32), difficulty: DEMO_POW_DIFFICULTY };
  challengeStage.ms = performance.now() - t;
  challengeStage.status = 'ok';
  challengeStage.note = `本地生成，${challenge.difficulty} bit`;

  // 3) PoW：真算，才有参考价值
  result.currentStage = 'pow';
  renderTestResult(result);
  powStage.status = 'running';
  renderTestResult(result);
  t = performance.now();
  const solver = createSolver();
  let nonce = '';
  try {
    const solution = await withTimeout(
      solver.solve({ seed: challenge.seed, difficulty: challenge.difficulty }),
      DEMO_POW_BUDGET_MS,
      'PoW 求解',
    );
    nonce = solution && typeof solution === 'object' ? String(solution.nonce ?? solution.solution ?? '') : String(solution ?? '');
  } catch (err) {
    powStage.ms = performance.now() - t;
    powStage.status = 'fail';
    powStage.note = '本地预算内未算出';
    throw err;
  } finally {
    try { if (typeof solver.destroy === 'function') solver.destroy(); } catch { /* noop */ }
  }
  powStage.ms = performance.now() - t;
  powStage.status = nonce ? 'ok' : 'fail';
  powStage.note = `本地测试难度 ${challenge.difficulty} bit，线上为 ${Number(config.pow.difficulty) || 18} bit`;

  // 4) 校验：本地按求解器完全相同的多轮口径复算 hash，证明两端对「解」的理解一致
  result.currentStage = 'verify';
  renderTestResult(result);
  verifyStage.status = 'running';
  renderTestResult(result);
  t = performance.now();
  const okHash = await verifyPow({ seed: challenge.seed, nonce, difficulty: challenge.difficulty });
  verifyStage.ms = performance.now() - t;
  verifyStage.status = okHash ? 'ok' : 'fail';
  verifyStage.note = okHash ? '本地校验通过' : '本地校验未通过';

  // 5) 人机验证：离线模式不会请求服务端，也就不会被要求验证
  turnstileStage.status = 'skip';
  turnstileStage.note = turnstile.isEnabled() ? '离线模式未触发' : '本地已禁用';

  // 6) 换取 key：离线模式不请求
  sessionStage.status = 'skip';
  sessionStage.note = '离线模式不请求 key';

  if (!okHash) throw new Error('PoW 本地校验未通过');
}

/**
 * 复算 PoW 解，口径与 pow/solver.js 的 computePowHash 完全一致：
 *   digest = sha256(seed + ':' + nonce)，随后每多一轮 digest = sha256(hex(digest) + nonce)
 * seed 同样先 trim / 去 0x / 小写 —— 否则大小写差异会让本地校验假失败。
 */
async function computePowDigest(seed, nonce, rounds) {
  const n = String(nonce);
  const normalized = String(seed).trim().replace(/^0x/i, '').toLowerCase();
  const enc = new TextEncoder();
  let digest = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(`${normalized}:${n}`)));
  for (let round = 1; round < rounds; round += 1) {
    digest = new Uint8Array(await crypto.subtle.digest('SHA-256', enc.encode(`${bytesToHex(digest)}${n}`)));
  }
  return digest;
}

/** 前 difficulty 个 bit 是否全为 0（与 solver.js 的 meetsDifficulty 同一算法） */
function meetsDifficulty(bytes, difficulty) {
  if (difficulty <= 0) return true;
  const full = difficulty >>> 3;
  const rem = difficulty & 7;
  for (let i = 0; i < full; i += 1) if (bytes[i] !== 0) return false;
  if (rem !== 0 && (bytes[full] & ((0xff << (8 - rem)) & 0xff)) !== 0) return false;
  return true;
}

async function verifyPow({ seed, nonce, difficulty }) {
  const rounds = Number(config.pow.rounds) > 0 ? Number(config.pow.rounds) : 3;
  const digest = await computePowDigest(seed, nonce, rounds);
  return meetsDifficulty(digest, difficulty);
}

/* ────────────────────────────── 日志下载 ────────────────────────────── */

async function downloadLogs() {
  const text = dumpLogs();
  const stamp = dateTime(Date.now()).replace(/[-:]/g, '').replace(' ', '-');
  downloadBlob(new Blob([text], { type: 'text/plain;charset=utf-8' }), `xinghe-frontend-log-${stamp}.txt`);

  if (demoMode() || !gateState().ready) {
    toast('已下载本地日志（未请求服务端归档）', { type: 'info' });
    announce('前端日志已下载');
    return;
  }

  try {
    const blob = await api.admin.logs({ asBlob: true });
    const body = blob instanceof Blob ? blob : new Blob([String(blob)], { type: 'text/plain;charset=utf-8' });
    downloadBlob(body, `xinghe-server-log-${stamp}.txt`);
    toast('已下载本地与服务端日志', { type: 'success' });
    announce('前端与服务端日志均已下载');
  } catch (err) {
    secLog.warn('服务端日志导出失败', err);
    toast(`本地日志已下载；服务端归档失败：${describeError(err)}`, { type: 'warn' });
  }
}

/* ────────────────────────────── 生命周期 ────────────────────────────── */

/** 兼容 Element 与外壳 context（{ root }）两种入参 */
function resolveHost(input) {
  if (input instanceof Element) return input;
  if (input && input.root instanceof Element) return input.root;
  if (input && input.el instanceof Element) return input.el;
  return null;
}

export function mount(el) {
  const host = resolveHost(el);
  if (!host) throw new TypeError('view-security.mount(el): 需要一个容器元素');
  unmount();

  const root = h('div', { class: 'admin-view', 'data-view': 'security' });
  host.appendChild(root);

  // 先把缓存指纹读出来再建骨架：否则首帧会闪一下「指纹 --」
  const initialFp = cachedFp();

  ctx = {
    root,
    host,
    offs: [],
    els: {},
    fp: initialFp,
    fpError: '',
    remoteConfig: null,
    configError: null,
    running: false,
    pendingTurnstileToken: '',
    turnstileSeen: false,
  };

  buildSkeleton();

  ctx.offs.push(bus.on(EVT.GATE_READY, onGateReady));
  ctx.offs.push(bus.on(EVT.GATE_STATE, () => { if (ctx) renderConfig(); }));
  // 闸机弹过 Turnstile 才算「这一次签发用了人机验证」，用于记录表的那一列
  ctx.offs.push(bus.on(EVT.GATE_TURNSTILE_NEEDED, () => { if (ctx) ctx.turnstileSeen = true; }));

  refreshFingerprint();
  refreshConfig().then(() => { if (ctx) runProbe({ manual: false }); });

  probeTimer = setInterval(() => {
    if (!ctx) return;
    if (typeof document !== 'undefined' && document.visibilityState !== 'visible') return;
    runProbe({ manual: false });
  }, PROBE_COOLDOWN_MS * 3);

  return {
    refresh: () => { refreshConfig(); refreshFingerprint(); renderRecords(); },
    destroy: () => unmount(),
    leave: () => unmount(),
  };
}

export function unmount() {
  if (!ctx) return;
  for (const off of ctx.offs) {
    try { off(); } catch { /* 单个解绑失败不影响其余清理 */ }
  }
  ctx.offs = [];
  ctx.root.remove();
  ctx = null;
  if (probeTimer) {
    clearInterval(probeTimer);
    probeTimer = 0;
  }
  probeInFlight = false;
  try { turnstile.removeAll(); } catch { /* 可能尚未加载 */ }
}

export default { mount, unmount };
