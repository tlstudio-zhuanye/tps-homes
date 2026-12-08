// @module admin/view-settings
// @depends core/bus.js,core/config.js,core/dom.js,core/format.js,core/icons.js,core/log.js,core/storage.js,core/ui.js
// 后台「系统设置」视图：站点信息 / 闸机 / 状态监测 / 第三方登录（QQ·微信）/ 危险区。
//
// 四个关键决定（为什么这么做）：
//  1. 表单值直接从 DOM 读（按 name="a.b.c" 的路径聚合成嵌套对象），不另存一份 state。
//     多一份镜像就多一处失步点；脏检查用「扁平快照比对」，顺便解决了「还原改动」。
//  2. AppSecret 永远不回填明文：后端只回 { hasSecret: true }，输入框留空即「不修改」。
//     保存时留空就不带这个字段，避免把已存的密钥覆盖成空串。
//  3. 后端接口未接入是当前常态，不是异常：保存失败一律落到本地草稿并显式标注
//     「已保存到本地（接口待接入）」，绝不给用户「已生效」的错觉。
//  4. 危险操作走 core/ui.js 的 confirm()（全局浮层栈 + 焦点陷阱 + 滚动锁都已被它处理），
//     只有 ui.js 不可用时才回落到本文件内的极简确认框 —— 后台的样式表可能没引入 overlays.css，
//     那种情况下自绘的弹层反而是唯一可读的。

import { bus, EVT } from '../core/bus.js';
import { config } from '../core/config.js';
import { $, $$, clear, h, on, trapFocus } from '../core/dom.js';
import { dateTime, relative } from '../core/format.js';
import { icon as iconEl, hasIcon } from '../core/icons.js';
import { log } from '../core/log.js';
import { clear as storageClear, get as localGet, set as localSet } from '../core/storage.js';
import { confirm as uiConfirm } from '../core/ui.js';

const viewLog = log.child('admin/settings');

/** 最近一次 mount 的清理函数（见文件末尾的 unmount()） */
let lastUnmount = null;

const STORE_DRAFT = 'admin:settings:draft';
const STORE_META = 'admin:settings:meta';

/* ============================================================================
 * 图标
 * --------------------------------------------------------------------------
 * 形状来自 core/icons.js（数据源 assets/vendor/lucide.js，ISC），不在本文件重复抄一份。
 * 这里只做「语义名 → 图标键」的映射：调用点写业务名，换图标只改这张表。
 * ========================================================================== */

const ICON_ALIAS = Object.freeze({
  settings: 'settings',
  shield: 'shield-check',
  globe: 'globe',
  activity: 'activity',
  key: 'key-round',
  alert: 'alert-triangle',
  check: 'check-circle',
  info: 'info',
  eye: 'eye',
  eyeOff: 'eye-off',
  save: 'save',
  undo: 'rotate-ccw',
  trash: 'trash-2',
  refresh: 'refresh-cw',
  link: 'link',
});

/** 语义名 → <svg>；未知图标退回 help-circle，宁可显示占位也不让按钮塌成空白 */
function icon(name, { size = 16 } = {}) {
  const key = ICON_ALIAS[name] || name;
  return iconEl(hasIcon(key) ? key : 'circle-help', { size });
}
/* ============================================================================
 * 默认值与校验
 * ========================================================================== */

/** 默认值全部取自 core/config.js —— 站点信息只有一处真值，不在这里抄一遍 */
function defaults() {
  return {
    site: {
      name: config.siteName,
      slogan: config.siteSlogan,
      statusUrl: config.statusUrl,
      icp: '',
      policeRecord: '',
      team: '',
      links: {
        qqGroup: config.links.qqGroup,
        bilibili: config.links.bilibili,
        douyin: config.links.douyin,
        github: config.links.github,
        skin: config.links.skin,
        status: config.links.status,
      },
    },
    gate: {
      turnstileSiteKey: config.turnstile.siteKey,
      turnstileRequired: !!config.turnstile.enabled,
      keyTtlSec: config.keyTtlSec,
      powDifficulty: config.pow.difficulty,
    },
    monitor: {
      sampleIntervalSec: 60,
      retentionDays: 400,
    },
    oauth: {
      qq: { appId: '', appSecret: '', hasSecret: false },
      wechat: { appId: '', appSecret: '', hasSecret: false },
    },
  };
}

const URL_RE = /^https:\/\/[^\s<>"']+$/i;
const APPID_RE = /^[A-Za-z0-9_-]{6,64}$/;

function intRule(v, min, max, label) {
  const s = String(v ?? '').trim();
  if (s === '') return `${label}不能为空`;
  if (!/^\d+$/.test(s)) return `${label}必须是整数`;
  const n = Number(s);
  if (n < min || n > max) return `${label}需在 ${min}–${max} 之间`;
  return '';
}

function appIdRule(v, provider) {
  const s = String(v || '').trim();
  if (!s) return '';
  if (!APPID_RE.test(s)) return `${provider} AppID 只能包含字母、数字、下划线与短横，长度 6–64`;
  return '';
}

function secretRule(v, provider) {
  const s = String(v || '').trim();
  if (!s) return ''; // 留空 = 不修改；是否必填由提交时结合 appId 判断
  if (s.length < 16) return `${provider} AppSecret 至少 16 位`;
  if (s.length > 128) return `${provider} AppSecret 过长`;
  if (/\s/.test(s)) return `${provider} AppSecret 不能包含空白字符`;
  return '';
}

function linkRule(label) {
  return (v) => {
    const s = String(v || '').trim();
    if (!s) return '';
    if (!URL_RE.test(s)) return `${label}需要是 https:// 开头的完整地址`;
    return '';
  };
}

/** 站内链接：允许 https 绝对地址或站内相对路径（/status/） */
function pageUrlRule(label) {
  return (v) => {
    const s = String(v || '').trim();
    if (!s) return '';
    if (s.startsWith('/') && !s.startsWith('//')) return '';
    if (URL_RE.test(s)) return '';
    return `${label}需要以 / 开头（站内路径）或 https:// 开头（完整地址）`;
  };
}

const LINK_FIELDS = [
  ['site.links.qqGroup', 'QQ 群链接'],
  ['site.links.bilibili', '哔哩哔哩'],
  ['site.links.douyin', '抖音'],
  ['site.links.github', 'GitHub'],
  ['site.links.skin', '皮肤站'],
  ['site.links.status', '状态页'],
];

/**
 * 字段校验表：key 与控件 name 一一对应，返回中文错误文案或空串。
 * 只校验「前端能判定的」：密钥是否真的有效，只能由后端调用平台接口才知道。
 */
const RULES = {
  'site.name': (v) => {
    const s = String(v || '').trim();
    if (!s) return '站点名不能为空';
    if (s.length > 60) return '站点名最多 60 个字符';
    return '';
  },
  'site.slogan': (v) => (String(v || '').trim().length > 120 ? '副标题最多 120 个字符' : ''),
  'site.statusUrl': (v) => pageUrlRule('状态页 URL')(v),
  'site.icp': (v) => {
    const s = String(v || '').trim().replace(/\s+/g, '');
    if (!s) return '';
    if (!/^[\u4e00-\u9fa5A-Za-z]{0,12}ICP备\d{6,14}号(?:-\d{1,3})?$/i.test(s)) {
      return 'ICP 备案号格式形如「蜀ICP备2026001234号」或「蜀ICP备2026001234号-1」';
    }
    return '';
  },
  'site.policeRecord': (v) => {
    const s = String(v || '').trim().replace(/\s+/g, '');
    if (!s) return '';
    if (!/^[\u4e00-\u9fa5]{0,12}公网安备\d{6,20}号$/i.test(s)) {
      return '公安备案号格式形如「蜀公网安备51010000000001号」';
    }
    return '';
  },
  'site.team': (v) => (String(v || '').length > 2000 ? '人物介绍最多 2000 个字符（约 12 位成员）' : ''),
  'gate.turnstileSiteKey': (v) => {
    const s = String(v || '').trim();
    if (!s) return ''; // 允许清空：等于关闭人机验证，由下方警告条提醒
    if (!/^[0-9A-Za-z_-]{10,64}$/.test(s)) return 'sitekey 形如 0x4AAAAAAA…，只能包含字母、数字、下划线与短横';
    return '';
  },
  'gate.keyTtlSec': (v) => intRule(v, 60, 3600, 'Key 有效期'),
  'gate.powDifficulty': (v) => intRule(v, 0, 32, 'PoW 难度'),
  'monitor.sampleIntervalSec': (v) => intRule(v, 30, 600, '采样间隔'),
  'monitor.retentionDays': (v) => intRule(v, 7, 400, '保留天数'),
  'oauth.qq.appId': (v) => appIdRule(v, 'QQ'),
  'oauth.qq.appSecret': (v) => secretRule(v, 'QQ'),
  'oauth.wechat.appId': (v) => appIdRule(v, '微信'),
  'oauth.wechat.appSecret': (v) => secretRule(v, '微信'),
};
for (const [name, label] of LINK_FIELDS) RULES[name] = linkRule(label);

/* ============================================================================
 * 视图
 * ========================================================================== */

export function mount(el, ctx = {}) {
  if (!el || typeof el.appendChild !== 'function') {
    throw new TypeError('[admin/view-settings] mount(el) 需要一个元素容器');
  }
  const api = ctx.adminApi || null;

  const st = {
    baselineState: null, // 扁平快照，用于脏检查
    savedValues: null,   // 嵌套快照，用于「还原改动」
    saving: false,
    source: 'default',   // default | remote | draft
    savedAt: 0,
    destroyed: false,
    secretsSet: { qq: false, wechat: false },
    activeDialogClose: null,
  };

  /* ---- 页头 ---- */

  const header = h('header', { class: 'admin-page-header' }, [
    h('div', { class: 'admin-page-header__main' }, [
      h('p', { class: 'admin-page-header__eyebrow', text: '系统' }),
      h('h1', { class: 'admin-page-header__title', id: 'admin-settings-title', text: '系统设置' }),
      h('p', {
        class: 'admin-page-header__desc',
        text: '站点信息、闸机参数、状态采集与第三方登录。闸机参数会在下一次 /gate/config 拉取时对新会话生效。',
      }),
    ]),
    h('div', { class: 'admin-page-header__actions' }, [
      h('span', { class: 'admin-page-header__meta', dataset: { role: 'saved-at' }, text: '尚未保存' }),
    ]),
  ]);

  /* ---- 全局状态区（保存结果 / 接口状态 / 校验摘要） ---- */

  const statusSlot = h('div', { dataset: { role: 'status' } });
  const liveRegion = h('p', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });
  const errorSummary = h('div', { dataset: { role: 'error-summary' } });

  /* ---- 表单 ---- */

  const form = h('form', {
    class: 'stack',
    novalidate: true,
    'aria-labelledby': 'admin-settings-title',
    dataset: { role: 'settings-form' },
  });

  form.appendChild(card('site', 'globe', '站点信息', '出现在导航、页脚、分享卡片与 SEO 元信息里。', [
    h('div', { class: 'form-grid' }, [
      textField({
        name: 'site.name',
        label: '站点名',
        required: true,
        hint: '建议与 Minecraft 服务器名一致，出现在浏览器标签与页脚。',
        placeholder: '例如 -XINGHE- 初域·零刻',
        maxlength: 60,
      }),
      textField({
        name: 'site.slogan',
        label: '副标题',
        hint: '一句话说明，显示在首页 Hero 下方。留空则隐藏。',
        placeholder: '例如 一个充满创意与冒险的 Minecraft 服务器',
        maxlength: 120,
      }),
      textField({
        name: 'site.statusUrl',
        label: '状态页 URL',
        hint: '全站所有「状态页 / 查看详情」链接都指向这里。可填站内路径（/status/）'
          + '或完整地址（https://www.tlstudio.top/status/）。留空 = 站内 /status/。',
        placeholder: '/status/',
        maxlength: 500,
        spellcheck: 'false',
        autocomplete: 'off',
      }),
      h('p', { class: 'form-grid__legend' }, [
        '备案信息',
        h('span', { class: 'form-grid__legend-desc', text: '填了会展示在页脚下方并链到官方查询页；留空显示中性说明' }),
      ]),
      textField({
        name: 'site.icp',
        label: 'ICP 备案号',
        hint: '形如「蜀ICP备2026001234号」或「蜀ICP备2026001234号-1」。'
          + '填写后页脚会显示可点击的备案号，跳转 beian.miit.gov.cn。',
        placeholder: '蜀ICP备2026001234号',
        maxlength: 60,
        spellcheck: 'false',
        autocomplete: 'off',
      }),
      textField({
        name: 'site.policeRecord',
        label: '公安备案号',
        hint: '形如「蜀公网安备51010000000001号」。可选，填写后一并展示在页脚。',
        placeholder: '蜀公网安备51010000000001号',
        maxlength: 60,
        spellcheck: 'false',
        autocomplete: 'off',
      }),
      h('p', { class: 'form-grid__legend' }, [
        '人物介绍',
        h('span', { class: 'form-grid__legend-desc', text: '每行一位成员，格式：名字 | 职位 | 简介 | QQ号（后三项可省略）' }),
      ]),
      textAreaField({
        name: 'site.team',
        label: '管理组成员',
        hint: '示例：\nzong_yang | 腐竹 | 负责服务器日常运营与维护 | 3037251153\n'
          + '一位成员一行，最多 12 位；QQ 号只用于取头像，可留空。清空则使用页面内置成员。',
        placeholder: 'zong_yang | 腐竹 | 负责服务器日常运营与维护 | 3037251153',
        maxlength: 2000,
        rows: 6,
      }),
      h('p', { class: 'form-grid__legend' }, [
        '社交链接',
        h('span', { class: 'form-grid__legend-desc', text: '留空表示不展示该入口；只接受 https 地址' }),
      ]),
      ...LINK_FIELDS.map(([name, label]) => textField({
        name,
        label,
        type: 'url',
        inputmode: 'url',
        placeholder: 'https://',
      })),
    ]),
  ]));

  form.appendChild(card('gate', 'shield', '闸机', '所有业务请求都必须先过 Turnstile 人机验证 + 静默 PoW，换取 10 分钟有效的 key。', [
    h('div', { class: 'form-grid' }, [
      textField({
        name: 'gate.turnstileSiteKey',
        label: 'Turnstile sitekey',
        hint: 'Cloudflare 控制台 → Turnstile → 站点密钥。留空等于关闭人机验证（不建议）。',
        placeholder: '0x4AAAAAAA…',
        spellcheck: 'false',
        autocomplete: 'off',
      }),
      switchField({
        name: 'gate.turnstileRequired',
        label: '强制人机验证',
        hint: '关闭后仅保留 PoW；风险评分高的请求仍可能被后端要求补验证。',
      }),
      numberField({
        name: 'gate.keyTtlSec',
        label: 'Key 有效期（秒）',
        hint: '60–3600。太短会让用户频繁重新验证，太长会削弱防刷效果。默认 600（10 分钟）。',
        min: 60,
        max: 3600,
        step: 30,
      }),
      numberField({
        name: 'gate.powTokenTtlSec',
        label: 'PoW 凭证有效期（秒）',
        hint: '30–3600。PoW 解出后凭证保留多久可换 key。默认 600（10 分钟）。',
        min: 30,
        max: 3600,
        step: 30,
      }),
      numberField({
        name: 'gate.challengeTtlSec',
        label: 'PoW 挑战有效期（秒）',
        hint: '30–3600。下发的挑战在多长时间内可提交解答。默认 600（10 分钟）。',
        min: 30,
        max: 3600,
        step: 30,
      }),
      numberField({
        name: 'gate.turnstilePassTtlSec',
        label: 'Cloudflare 通行证有效期（秒）',
        hint: '60–86400。通过人机验证后，同一浏览器多久内不用再次点击。默认 600（10 分钟）。',
        min: 60,
        max: 86400,
        step: 60,
      }),
      rangeField({
        name: 'gate.powDifficulty',
        label: 'PoW 难度（前导 0 bit，0–32）',
        hint: '0–32。每 +1 客户端计算量翻倍（2 倍）。0 = 不做 PoW；'
          + '18 ≈ 26 万次（<1 秒）；20 ≈ 100 万次（1–3 秒）；22 ≈ 400 万次（3–8 秒）；'
          + '24 ≈ 1600 万次（10–30 秒）；26 ≈ 6700 万次（1–2 分钟）；'
          + '30 ≈ 10 亿次（十几分钟）；32 ≈ 43 亿次（多数设备算不出，慎用）。',
        min: 0,
        max: 32,
        step: 1,
      }),
      h('p', {
        class: 'form-grid__hint form-grid__full',
        text: '以上时效保存后立即生效（无需重启），只影响之后签发的凭证；'
          + '已签发且未过期的 key 仍然有效，会在到期续期时按新参数执行。',
      }),
    ]),
  ]));

  form.appendChild(card('monitor', 'activity', '状态监测', '采集器按固定间隔探测各组件，并按天聚合可用率；数据量由保留天数决定。', [
    h('div', { class: 'form-grid' }, [
      numberField({
        name: 'monitor.sampleIntervalSec',
        label: '采样间隔（秒）',
        hint: '30–600。小于 60 秒会显著增加探测请求数与磁盘写入量。',
        min: 30,
        max: 600,
        step: 10,
      }),
      numberField({
        name: 'monitor.retentionDays',
        label: '原始数据保留（天）',
        hint: '7–400。90 天柱状图需要至少 90 天；更早的数据按天聚合后仍可展示。',
        min: 7,
        max: 400,
        step: 1,
      }),
      h('p', {
        class: 'form-grid__hint form-grid__full',
        text: '改动只影响之后产生的数据：缩短保留期不会立刻删除历史文件，需要等下一次归档任务。',
      }),
    ]),
  ]));

  form.appendChild(card('oauth', 'key', '第三方登录', 'QQ / 微信 OAuth 需要先在开放平台创建「网站应用」并拿到 AppID 与 AppSecret。', [
    providerBlock('qq', 'QQ 互联', 'QQ 互联开放平台 · 网站应用，回调域需与站点域名一致。'),
    providerBlock('wechat', '微信开放平台', '微信开放平台 · 网站应用授权登录，需通过开发者资质审核。'),
    h('p', {
      class: 'form-grid__hint',
      style: { marginTop: 'var(--sp-3)' },
      text: 'AppSecret 保存后不会再回显：留空表示保持原值。更换密钥请直接填入新值。',
    }),
  ]));

  form.appendChild(card('danger', 'alert', '危险区', '这些操作会立即影响线上数据，且不可撤销。', [
    h('div', { class: 'permission-hint permission-hint--danger' }, [
      h('span', { class: 'permission-hint__icon' }, [icon('alert', { size: 14 })]),
      h('span', { class: 'permission-hint__text' }, [
        h('strong', { class: 'permission-hint__title', text: '执行前请确认' }),
        '清空缓存会让所有访问者重新走一遍 PoW（约 1 秒）；重建索引期间状态页可能短暂返回旧数据。',
      ]),
    ]),
    h('div', { class: 'cluster', style: { marginTop: 'var(--sp-3)' } }, [
      h('button', { type: 'button', class: 'btn btn-outline btn-sm', 'data-action': 'danger-cache' }, [
        icon('trash', { size: 14 }), '清空缓存',
      ]),
      h('button', { type: 'button', class: 'btn btn-danger btn-sm', 'data-action': 'danger-reindex' }, [
        icon('refresh', { size: 14 }), '重建索引',
      ]),
      h('span', { class: 'form-grid__hint', dataset: { role: 'danger-note' }, text: '' }),
    ]),
  ]));

  /* ---- 底部操作栏 ---- */

  const dirtyHint = h('span', { class: 'form-grid__actions-hint', dataset: { role: 'dirty' }, text: '' });
  const saveBtn = h('button', { type: 'submit', class: 'btn btn-primary' }, [icon('save', { size: 16 }), '保存设置']);
  const resetBtn = h('button', {
    type: 'button',
    class: 'btn btn-ghost',
    'data-action': 'revert',
    disabled: true,
  }, [icon('undo', { size: 16 }), '还原改动']);

  form.appendChild(h('div', { class: 'form-grid__actions' }, [dirtyHint, resetBtn, saveBtn]));

  const root = h('div', { class: 'stack', lang: 'zh-CN' }, [header, statusSlot, errorSummary, form, liveRegion]);
  el.appendChild(root);

  /* ---- 字段构造器 ---------------------------------------------------------- */

  function fieldShell({ name, label, required = false, hint = '', control, full = false, affix = null }) {
    const id = `set-${name.replace(/\./g, '-')}`;
    const hintId = hint ? `${id}-hint` : '';
    const errId = `${id}-error`;
    control.id = id;
    control.name = name;
    control.setAttribute('aria-describedby', [hintId, errId].filter(Boolean).join(' '));
    return h('div', { class: `field${full ? ' form-grid__full' : ''}`, dataset: { field: name } }, [
      h('label', { class: 'field-label', for: id }, [
        label,
        required ? h('span', { class: 'field-required', 'aria-hidden': 'true', text: '*' }) : null,
      ]),
      affix ? h('div', { class: 'field-affix' }, [control, affix]) : control,
      hint ? h('p', { class: 'field-hint', id: hintId, text: hint }) : null,
      h('p', { class: 'field-error', id: errId, role: 'alert', hidden: true, text: '' }),
    ]);
  }

  function textField({ name, label, hint = '', placeholder = '', required = false, type = 'text', maxlength = 0, inputmode = '', spellcheck = '', autocomplete = '', full = false }) {
    const input = h('input', {
      class: 'input',
      type,
      placeholder,
      autocomplete: autocomplete || 'off',
      ...(maxlength ? { maxlength } : {}),
      ...(inputmode ? { inputmode } : {}),
      ...(spellcheck ? { spellcheck } : {}),
    });
    return fieldShell({ name, label, hint, required, control: input, full });
  }

  /** 多行文本（人物介绍、备注类配置用）；rows 默认 6 */
  function textAreaField({ name, label, hint = '', placeholder = '', maxlength = 0, rows = 6, full = true }) {
    const area = h('textarea', {
      class: 'input',
      rows,
      placeholder,
      spellcheck: 'false',
      autocomplete: 'off',
      ...(maxlength ? { maxlength } : {}),
      style: { width: '100%', resize: 'vertical', fontFamily: 'inherit', lineHeight: '1.6' },
    });
    return fieldShell({ name, label, hint, control: area, full });
  }

  function numberField({ name, label, hint = '', min, max, step = 1, full = false }) {
    const input = h('input', {
      class: 'input',
      type: 'number',
      inputmode: 'numeric',
      min: String(min),
      max: String(max),
      step: String(step),
      autocomplete: 'off',
    });
    return fieldShell({ name, label, hint, control: input, full });
  }

  function switchField({ name, label, hint = '' }) {
    const id = `set-${name.replace(/\./g, '-')}`;
    const hintId = hint ? `${id}-hint` : '';
    const input = h('input', { class: 'switch', type: 'checkbox', role: 'switch', id, name });
    input.setAttribute('aria-describedby', [hintId, `${id}-error`].filter(Boolean).join(' '));
    return h('div', { class: 'field', dataset: { field: name } }, [
      h('div', { class: 'cluster', style: { gap: 'var(--sp-3)' } }, [
        input,
        h('label', { class: 'field-label', for: id, style: { margin: '0' }, text: label }),
      ]),
      hint ? h('p', { class: 'field-hint', id: hintId, text: hint }) : null,
      h('p', { class: 'field-error', id: `${id}-error`, role: 'alert', hidden: true, text: '' }),
    ]);
  }

  function rangeField({ name, label, hint = '', min, max, step = 1 }) {
    const id = `set-${name.replace(/\./g, '-')}`;
    const output = h('output', {
      class: 'badge badge-brand',
      for: id,
      dataset: { role: 'range-output' },
      text: String(min),
    });
    const input = h('input', {
      class: 'input',
      type: 'range',
      min: String(min),
      max: String(max),
      step: String(step),
      // 轨道交给浏览器画，只用 token 覆盖强调色：CSS 里不出现颜色字面量
      style: { accentColor: 'var(--brand-600)', padding: '0', minHeight: '32px', background: 'transparent', border: '0' },
    });
    input.id = id;
    input.name = name;
    input.setAttribute('aria-describedby', `${id}-hint ${id}-error`);
    input.addEventListener('input', () => { output.textContent = input.value; });
    return h('div', { class: 'field', dataset: { field: name } }, [
      h('div', { class: 'cluster', style: { justifyContent: 'space-between', gap: 'var(--sp-2)' } }, [
        h('label', { class: 'field-label', for: id, style: { margin: '0' }, text: label }),
        output,
      ]),
      input,
      hint ? h('p', { class: 'field-hint', id: `${id}-hint`, text: hint }) : null,
      h('p', { class: 'field-error', id: `${id}-error`, role: 'alert', hidden: true, text: '' }),
    ]);
  }

  function secretField({ name, label, hint, provider }) {
    const input = h('input', {
      class: 'input',
      type: 'password',
      autocomplete: 'new-password',
      spellcheck: 'false',
      placeholder: '未配置',
      dataset: { secret: provider },
    });
    const toggle = h('button', {
      type: 'button',
      class: 'field-affix__button',
      'data-action': 'toggle-secret',
      'aria-label': `显示或隐藏 ${label}`,
      'aria-pressed': 'false',
      tabindex: '-1', // 键盘用户不必为「看一眼」多按一次 Tab，密码框本身可读
    }, [icon('eye', { size: 16 })]);
    return fieldShell({ name, label, hint, control: input, affix: toggle });
  }

  function providerBlock(provider, name, desc) {
    const badge = h('span', {
      class: 'badge badge-warn',
      dataset: { role: `provider-badge-${provider}` },
      text: '未配置',
    });
    const row = h('div', { class: 'bind-row', dataset: { provider, state: 'disabled' } }, [
      h('span', { class: 'bind-row__icon', 'aria-hidden': 'true' }, [icon('link', { size: 18 })]),
      h('div', { class: 'bind-row__body' }, [
        h('span', { class: 'bind-row__name', text: name }),
        h('span', { class: 'bind-row__desc', text: desc }),
      ]),
      h('div', { class: 'bind-row__state' }, [
        badge,
        h('button', {
          type: 'button',
          class: 'bind-row__action',
          'data-action': 'save-provider',
          'data-provider': provider,
        }, [icon('save', { size: 14 }), '保存此组']),
      ]),
    ]);

    return h('div', { class: 'stack', dataset: { providerBlock: provider }, style: { gap: 'var(--sp-3)' } }, [
      row,
      h('div', { class: 'form-grid' }, [
        textField({
          name: `oauth.${provider}.appId`,
          label: `${name} AppID`,
          placeholder: provider === 'qq' ? '例如 1019xxxxx' : '例如 wx1a2b3c4d5e6f7g8h',
          spellcheck: 'false',
        }),
        secretField({
          name: `oauth.${provider}.appSecret`,
          label: `${name} AppSecret`,
          hint: '保存后不再回显；留空表示保持原值。',
          provider,
        }),
      ]),
    ]);
  }

  function card(id, iconName, title, desc, children) {
    const titleId = `admin-settings-${id}-title`;
    const descId = `admin-settings-${id}-desc`;
    return h('section', {
      class: 'card',
      'aria-labelledby': titleId,
      ...(desc ? { 'aria-describedby': descId } : {}),
      dataset: { section: id },
    }, [
      h('div', { class: 'card-header' }, [
        h('div', { class: 'cluster', style: { gap: 'var(--sp-2)' } }, [
          h('span', {
            style: { color: 'var(--text-brand)', display: 'inline-flex' },
            'aria-hidden': 'true',
          }, [icon(iconName, { size: 18 })]),
          h('h2', { id: titleId, style: { margin: '0' }, text: title }),
        ]),
        desc ? h('p', { id: descId, text: desc }) : null,
      ]),
      h('div', { class: 'card-body' }, children),
    ]);
  }

  /* ---- 值收集 / 回填 ------------------------------------------------------- */

  /** 按 name="a.b.c" 聚合为嵌套对象；空 AppSecret 直接跳过（= 不修改） */
  function collect() {
    const out = {};
    for (const ctl of $$('[name]', form)) {
      const name = ctl.name;
      if (!name) continue;
      const path = name.split('.');
      let node = out;
      for (let i = 0; i < path.length - 1; i++) {
        node[path[i]] = node[path[i]] || {};
        node = node[path[i]];
      }
      const key = path[path.length - 1];
      if (ctl.type === 'checkbox') node[key] = !!ctl.checked;
      else if (ctl.dataset && ctl.dataset.secret) {
        const v = ctl.value.trim();
        if (v) node[key] = v; // 留空 = 不修改，字段整体不出现在 payload 里
      } else if (ctl.type === 'number' || ctl.type === 'range') {
        const raw = String(ctl.value).trim();
        node[key] = raw === '' ? '' : Number(raw);
      } else node[key] = ctl.value;
    }
    return out;
  }

  /** 读 "a.b.c" 路径；任何一层缺失都返回 undefined，而不是抛错 */
  function readPath(obj, path) {
    if (!path) return undefined;
    return path.split('.').reduce((acc, k) => (acc == null ? undefined : acc[k]), obj);
  }

  function applyValues(values) {
    for (const ctl of $$('[name]', form)) {
      const name = ctl.name;
      const v = readPath(values, name);
      if (ctl.dataset && ctl.dataset.secret) {
        ctl.value = ''; // 密钥永不回显：清空 + 用 placeholder 表达「已保存」
        const provider = ctl.dataset.secret;
        ctl.placeholder = st.secretsSet[provider] ? '已保存（留空表示不修改）' : '未配置';
        continue;
      }
      if (ctl.type === 'checkbox') {
        ctl.checked = v === true || v === 'true';
        continue;
      }
      ctl.value = v == null ? '' : String(v);
      if (ctl.type === 'range') {
        const field = ctl.closest('.field');
        const out = field ? $('[data-role="range-output"]', field) : null;
        if (out) out.textContent = ctl.value;
      }
    }
    refreshProviderBadges();
    refreshConditionalHints();
  }

  /* ---- 校验与错误展示 ------------------------------------------------------ */

  function fieldWrap(name) {
    return $(`[data-field="${name}"]`, form);
  }

  function setFieldError(name, message) {
    const wrap = fieldWrap(name);
    if (!wrap) return;
    const ctl = $('[name]', wrap);
    const err = $('.field-error', wrap);
    wrap.classList.toggle('is-invalid', !!message);
    if (ctl) {
      if (message) ctl.setAttribute('aria-invalid', 'true');
      else ctl.removeAttribute('aria-invalid');
    }
    if (err) {
      err.textContent = message || '';
      err.hidden = !message;
    }
  }

  function validateField(name) {
    const rule = RULES[name];
    if (!rule) return '';
    const ctl = $(`[name="${name}"]`, form);
    if (!ctl) return '';
    const msg = rule(ctl.type === 'checkbox' ? ctl.checked : ctl.value);
    setFieldError(name, msg);
    return msg;
  }

  /** 提交前整体校验：OAuth 的「填了 AppID 却没给密钥」在这里补上 */
  function validateAll(names = Object.keys(RULES)) {
    const errors = [];
    for (const name of names) {
      const msg = validateField(name);
      if (msg) errors.push({ name, msg });
    }
    for (const provider of ['qq', 'wechat']) {
      if (!names.some((n) => n.startsWith(`oauth.${provider}.`))) continue;
      const appId = $(`[name="oauth.${provider}.appId"]`, form);
      const secret = $(`[name="oauth.${provider}.appSecret"]`, form);
      if (!appId || !secret) continue;
      const idVal = appId.value.trim();
      const secVal = secret.value.trim();
      if (idVal && !secVal && !st.secretsSet[provider]) {
        const msg = '首次配置必须同时填写 AppSecret';
        setFieldError(`oauth.${provider}.appSecret`, msg);
        errors.push({ name: `oauth.${provider}.appSecret`, msg });
      }
      if (!idVal && secVal) {
        const msg = '填了 AppSecret 但 AppID 为空';
        setFieldError(`oauth.${provider}.appId`, msg);
        errors.push({ name: `oauth.${provider}.appId`, msg });
      }
    }
    return errors;
  }

  function labelOf(name) {
    const wrap = fieldWrap(name);
    const label = wrap ? $('.field-label', wrap) : null;
    return label ? label.textContent.replace('*', '').trim() : name;
  }

  function renderErrorSummary(errors) {
    clear(errorSummary);
    if (!errors.length) return;
    const list = h('ul', { style: { margin: '0', paddingInlineStart: 'var(--sp-4)' } },
      errors.slice(0, 8).map(({ name, msg }) => h('li', {}, [
        h('button', {
          type: 'button',
          class: 'btn btn-ghost btn-sm',
          'data-action': 'focus-field',
          'data-target': name,
          style: { padding: '0 var(--sp-1)', minHeight: '24px', textDecoration: 'underline' },
          text: `${labelOf(name)}：${msg}`,
        }),
      ])));
    errorSummary.appendChild(h('div', { class: 'alert alert-danger', role: 'alert' }, [
      h('span', { class: 'alert-icon', 'aria-hidden': 'true' }, [icon('alert', { size: 20 })]),
      h('div', { class: 'alert-body' }, [
        h('p', { class: 'alert-title', text: `有 ${errors.length} 处需要修正` }),
        list,
      ]),
    ]));
  }

  /* ---- 状态条 -------------------------------------------------------------- */

  function setStatus(kind, message, detail = '') {
    clear(statusSlot);
    if (!message) return;
    const tone = kind === 'danger' ? 'alert-danger' : kind === 'warn' ? 'alert-warn' : kind === 'success' ? 'alert-success' : 'alert-info';
    const glyph = kind === 'success' ? 'check' : (kind === 'warn' || kind === 'danger') ? 'alert' : 'info';
    statusSlot.appendChild(h('div', { class: `alert ${tone}`, role: kind === 'danger' ? 'alert' : 'status' }, [
      h('span', { class: 'alert-icon', 'aria-hidden': 'true' }, [icon(glyph, { size: 20 })]),
      h('div', { class: 'alert-body' }, [
        h('p', { class: 'alert-title', text: message }),
        detail ? h('p', { class: 'alert-desc', text: detail }) : null,
      ]),
    ]));
  }

  function announce(msg) {
    // 同一句话连续出现时读屏不会重复播报，加零宽字符强制它认为是新消息
    liveRegion.textContent = msg ? `${msg}\u200b` : '';
  }

  /* ---- 实时派生：未配置标记 / 条件提示 ------------------------------------- */

  function providerConfigured(provider) {
    const appId = $(`[name="oauth.${provider}.appId"]`, form);
    const secret = $(`[name="oauth.${provider}.appSecret"]`, form);
    const hasId = !!(appId && appId.value.trim());
    const hasSecret = !!(secret && secret.value.trim()) || st.secretsSet[provider];
    return hasId && hasSecret;
  }

  function refreshProviderBadges() {
    for (const provider of ['qq', 'wechat']) {
      const badge = $(`[data-role="provider-badge-${provider}"]`, form);
      const row = $(`.bind-row[data-provider="${provider}"]`, form);
      const on = providerConfigured(provider);
      if (badge) {
        badge.className = `badge ${on ? 'badge-success' : 'badge-warn'}`;
        badge.textContent = on ? '已配置' : '未配置';
      }
      if (row) row.dataset.state = on ? 'bound' : 'disabled';
    }
  }

  function refreshConditionalHints() {
    // sitekey 为空但开启了强制验证 = 配置自相矛盾，必须就地指出，而不是只留一个空输入框
    const keyCtl = $('[name="gate.turnstileSiteKey"]', form);
    const requiredCtl = $('[name="gate.turnstileRequired"]', form);
    const gateCard = $('[data-section="gate"]', form);
    if (!keyCtl || !gateCard) return;
    let hint = $('[data-role="gate-warning"]', gateCard);
    const needWarn = !keyCtl.value.trim() && !!(requiredCtl && requiredCtl.checked);
    if (needWarn && !hint) {
      hint = h('div', {
        class: 'permission-hint permission-hint--danger',
        dataset: { role: 'gate-warning' },
        style: { marginTop: 'var(--sp-3)' },
      }, [
        h('span', { class: 'permission-hint__icon' }, [icon('alert', { size: 14 })]),
        h('span', { class: 'permission-hint__text' }, [
          h('strong', { text: '矛盾配置：' }),
          '启用了「强制人机验证」但 sitekey 为空，闸机会退回只做 PoW。要么填入 sitekey，要么关掉强制验证。',
        ]),
      ]);
      const body = $('.card-body', gateCard);
      if (body) body.appendChild(hint);
    } else if (!needWarn && hint) {
      hint.remove();
    }
  }

  /* ---- 接口适配 ----------------------------------------------------------- */

  /**
   * 解析可用客户端：注入的 adminApi → window.XINGHE.api → null（纯本地）。
   * load / save / reindex 各自独立探测：缺其中一个方法只是那一个功能退回本地，
   * 不会因为缺 GET 就把整条保存链路也判成「未接入」。
   */
  function resolveClient() {
    const g = typeof window !== 'undefined' ? window.XINGHE : null;
    const candidates = [];
    if (api) candidates.push(api);
    if (g && g.api) candidates.push(g.api);

    let load = null;
    let save = null;
    let reindex = null;
    for (const c of candidates) {
      if (!load) {
        if (typeof c.getSettings === 'function') load = () => c.getSettings();
        else if (typeof c.request === 'function') load = () => c.request('/admin/settings', { method: 'GET' });
      }
      if (!save) {
        if (typeof c.saveSettings === 'function') save = (payload) => c.saveSettings(payload);
        else if (typeof c.request === 'function') save = (payload) => c.request('/admin/settings', { method: 'PUT', body: payload });
      }
      if (!reindex) {
        if (typeof c.reindex === 'function') reindex = () => c.reindex();
        else if (typeof c.request === 'function') reindex = () => c.request('/admin/reindex', { method: 'POST', body: {} });
      }
    }
    return { load, save, reindex };
  }

  /** 响应包可能是 {ok,data}，也可能直接是业务对象 */
  function unwrap(res) {
    return res && typeof res === 'object' && 'ok' in res && 'data' in res ? res.data : res;
  }

  /* ---- 保存 --------------------------------------------------------------- */

  async function save({ scope = 'all' } = {}) {
    if (st.saving) return;
    const names = scope === 'all'
      ? Object.keys(RULES)
      : Object.keys(RULES).filter((n) => n.startsWith(`oauth.${scope}.`));

    const errors = validateAll(names);
    renderErrorSummary(errors);
    if (errors.length) {
      setStatus('danger', '设置未保存：表单里有不合法的值', '点击下方错误列表可以直接跳到对应字段。');
      const first = fieldWrap(errors[0].name);
      const ctl = first ? $('[name]', first) : null;
      if (ctl) ctl.focus();
      announce(`有 ${errors.length} 处错误`);
      return;
    }

    const payload = collect();
    // 单组保存只提交该 provider：避免用表单里的旧值覆盖另一组刚改过的配置
    const body = scope === 'all'
      ? payload
      : { oauth: { [scope]: (payload.oauth && payload.oauth[scope]) || {} } };

    st.saving = true;
    saveBtn.disabled = true;
    saveBtn.setAttribute('aria-busy', 'true');
    saveBtn.classList.add('is-loading');
    setStatus('info', '正在保存…', scope === 'all' ? '' : '仅提交当前这一组配置。');
    announce('正在保存设置');

    const client = resolveClient();
    let remoteOk = false;
    let remoteErr = '';
    if (client.save) {
      try {
        await client.save(body);
        remoteOk = true;
      } catch (e) {
        remoteErr = e && e.message ? e.message : String(e);
        viewLog.warn('保存设置失败', e);
      }
    }
    if (st.destroyed) return;

    st.savedAt = Date.now();
    if (remoteOk) {
      st.savedValues = scope === 'all' ? payload : deepMergeValues(st.savedValues || {}, body);
      st.source = 'remote';
      commitBaseline(scope);
      markSecretsAsSet(payload);
      localSet(STORE_META, { savedAt: st.savedAt, source: 'remote' });
      setStatus('success', scope === 'all' ? '设置已保存' : '该组配置已保存',
        `服务器时间 ${dateTime(st.savedAt)}。闸机参数会在下一次 /gate/config 拉取时生效。`);
      announce('设置已保存');
      bus.emit(EVT.TOAST, { type: 'success', message: '设置已保存' });
      bus.emit('admin:settings:changed', { scope, at: st.savedAt });
    } else {
      // 后端未接入是当前阶段的预期状态：落到本地草稿，并把「未生效」说清楚
      const draft = deepMergeValues(localGet(STORE_DRAFT, {}) || {}, body);
      localSet(STORE_DRAFT, draft);
      st.savedValues = deepMergeValues(st.savedValues || {}, body);
      st.source = 'draft';
      commitBaseline(scope);
      markSecretsAsSet(payload);
      localSet(STORE_META, { savedAt: st.savedAt, source: 'draft' });
      const reason = client.save ? `接口返回错误：${remoteErr}` : '尚未接入 /admin/settings 接口';
      setStatus('warn', '已保存到本地（接口待接入）',
        `${reason}。配置只写进了当前浏览器的 localStorage，不会影响线上服务；接口就绪后重新保存即可下发。`);
      announce('已保存到本地草稿，接口待接入');
      bus.emit(EVT.TOAST, { type: 'warn', message: '接口待接入：设置已保存到本地草稿' });
      bus.emit('admin:settings:changed', { scope, at: st.savedAt, local: true });
    }

    st.saving = false;
    saveBtn.disabled = false;
    saveBtn.removeAttribute('aria-busy');
    saveBtn.classList.remove('is-loading');
    refreshDirty();
    refreshProviderBadges();
  }

  function markSecretsAsSet(payload) {
    for (const provider of ['qq', 'wechat']) {
      const node = payload && payload.oauth ? payload.oauth[provider] : null;
      if (node && node.appSecret) st.secretsSet[provider] = true;
    }
    // 清空输入框并把 placeholder 改成「已保存」：密钥不在页面上多留一秒
    for (const ctl of $$('[data-secret]', form)) {
      if (ctl.value) ctl.value = '';
      ctl.placeholder = st.secretsSet[ctl.dataset.secret] ? '已保存（留空表示不修改）' : '未配置';
    }
  }

  /* ---- 脏检查 / 还原 ------------------------------------------------------- */

  /**
   * 扁平快照：{ "site.name": "...", "gate.turnstileRequired": true, ... }。
   * 为什么扁平：密钥字段按设计不参与脏检查（不回显、留空=不改），扁平结构直接跳过它们，
   * 也不必写一套递归比较。
   */
  function flatState() {
    const out = {};
    for (const ctl of $$('[name]', form)) {
      const name = ctl.name;
      if (!name) continue;
      if (ctl.dataset && ctl.dataset.secret) continue;
      if (ctl.type === 'checkbox') out[name] = !!ctl.checked;
      else if (ctl.type === 'number' || ctl.type === 'range') {
        const raw = String(ctl.value).trim();
        out[name] = raw === '' ? '' : Number(raw);
      } else out[name] = ctl.value;
    }
    return out;
  }

  function isDirty() {
    const cur = flatState();
    const base = st.baselineState || {};
    for (const key of Object.keys(cur)) if (cur[key] !== base[key]) return true;
    for (const key of Object.keys(base)) if (!(key in cur)) return true;
    return false;
  }

  /**
   * 保存成功后把当前值记为基线。
   * scope 为具体 provider 时只更新该组：否则保存 QQ 会把站点信息里未保存的改动一起标成已保存。
   */
  function commitBaseline(scope) {
    const cur = flatState();
    if (scope === 'all') {
      st.baselineState = cur;
      return;
    }
    const base = { ...(st.baselineState || {}) };
    for (const key of Object.keys(cur)) {
      if (key.startsWith(`oauth.${scope}.`)) base[key] = cur[key];
    }
    st.baselineState = base;
  }

  function refreshDirty() {
    const dirty = isDirty();
    dirtyHint.textContent = dirty
      ? '有未保存的改动'
      : (st.savedAt ? `已保存 · ${relative(st.savedAt)}` : '');
    resetBtn.disabled = !dirty || st.saving;
    saveBtn.disabled = st.saving;
    const savedAtEl = $('[data-role="saved-at"]', header);
    if (savedAtEl) {
      savedAtEl.textContent = st.savedAt
        ? `上次保存 ${dateTime(st.savedAt)}${st.source === 'draft' ? '（本地）' : ''}`
        : '尚未保存';
    }
  }

  function revert() {
    applyValues(st.savedValues || defaults());
    for (const name of Object.keys(RULES)) setFieldError(name, '');
    renderErrorSummary([]);
    refreshDirty();
    setStatus('info', '已还原到上次保存的内容', '');
    announce('已还原改动');
  }

  /* ---- 危险区 ------------------------------------------------------------- */

  async function runDanger(kind) {
    const isCache = kind === 'cache';
    const ok = await confirmDialog({
      title: isCache ? '清空全部缓存？' : '重建状态索引？',
      desc: isCache
        ? '会清除本浏览器保存的闸机 key、设置草稿与列表偏好。所有访问者需要重新验证一次（约 1 秒）。'
        : '会重新扫描并聚合 90 天的状态历史，期间状态页可能短暂返回旧数据。大型站点通常需要 10–60 秒。',
      confirmText: isCache ? '清空缓存' : '开始重建',
      danger: true,
    });
    if (!ok || st.destroyed) return;

    const note = $('[data-role="danger-note"]', form);

    if (isCache) {
      storageClear();
      st.savedAt = 0;
      st.secretsSet = { qq: false, wechat: false };
      st.savedValues = defaults();
      applyValues(st.savedValues);
      st.baselineState = flatState();
      refreshDirty();
      setStatus('success', '本地缓存已清空', '闸机 key、设置草稿与列表偏好都已删除。服务端 key 作废需要 /admin/cache/purge 接口，当前未接入。');
      if (note) note.textContent = '本地缓存已清空。';
      announce('本地缓存已清空');
      bus.emit(EVT.TOAST, { type: 'success', message: '本地缓存已清空' });
      return;
    }

    if (note) note.textContent = '正在重建索引…';
    announce('正在重建索引');
    const client = resolveClient();
    let done = false;
    try {
      if (client.reindex) {
        await client.reindex();
        done = true;
      }
    } catch (e) {
      viewLog.warn('重建索引失败', e);
    }
    if (st.destroyed) return;

    if (done) {
      setStatus('success', '索引重建完成', '状态页的历史数据已重新聚合。');
      if (note) note.textContent = '索引重建完成。';
      bus.emit(EVT.TOAST, { type: 'success', message: '索引重建完成' });
    } else {
      setStatus('warn', '接口待接入：重建索引未执行', '需要 POST /admin/reindex。当前只做了界面确认，没有真正触发后端任务。');
      if (note) note.textContent = '未执行：接口待接入。';
      bus.emit(EVT.TOAST, { type: 'warn', message: '接口待接入：重建索引未执行' });
    }
    announce('重建索引流程结束');
  }

  /* ---- 确认弹层 ----------------------------------------------------------- */

  /**
   * 二次确认：优先用 core/ui.js 的 confirm()（与后台其他页面视觉/键盘行为一致，
   * 浮层栈、焦点归还、滚动锁都由它处理）；只有它不可用时才回落到下面的极简实现。
   */
  function confirmDialog(options) {
    const { title, desc, confirmText = '确定', cancelText = '取消', danger = false } = options;
    if (typeof uiConfirm === 'function') {
      try {
        return uiConfirm({ title, message: desc, confirmText, cancelText, danger });
      } catch (e) {
        // ui.js 内部依赖 overlays.css / body，极端情况下会抛：回落自绘弹层
        viewLog.warn('core/ui.js 的 confirm 不可用，改用内置确认框', e);
      }
    }
    return legacyConfirmDialog(options);
  }

  function legacyConfirmDialog({ title, desc, confirmText = '确定', cancelText = '取消', danger = false }) {
    return new Promise((resolve) => {
      const prevFocus = document.activeElement;
      const titleId = `dlg-${Math.random().toString(36).slice(2, 8)}`;

      const panel = h('div', {
        role: 'alertdialog',
        'aria-modal': 'true',
        'aria-labelledby': titleId,
        style: {
          position: 'relative',
          width: 'min(100%, 440px)',
          background: 'var(--bg-elevated)',
          color: 'var(--text)',
          border: '1px solid var(--border)',
          borderRadius: 'var(--radius-lg)',
          boxShadow: 'var(--shadow-4)',
          padding: 'var(--sp-5)',
        },
      }, [
        h('h2', {
          id: titleId,
          style: {
            margin: '0 0 var(--sp-2)',
            fontSize: 'var(--fs-lg)',
            fontWeight: 'var(--fw-semibold)',
            color: 'var(--text-strong)',
          },
          text: title,
        }),
        h('p', {
          style: {
            margin: '0 0 var(--sp-5)',
            fontSize: 'var(--fs-sm)',
            lineHeight: 'var(--lh-base)',
            color: 'var(--text-muted)',
          },
          text: desc,
        }),
        h('div', { class: 'cluster', style: { justifyContent: 'flex-end' } }, [
          h('button', { type: 'button', class: 'btn btn-outline', 'data-role': 'cancel', text: cancelText }),
          h('button', { type: 'button', class: `btn ${danger ? 'btn-danger' : 'btn-primary'}`, 'data-role': 'ok', text: confirmText }),
        ]),
      ]);

      const overlay = h('div', {
        dataset: { xingheConfirm: 'true' },
        style: {
          position: 'fixed',
          inset: '0',
          zIndex: 'var(--z-modal)',
          display: 'flex',
          alignItems: 'center',
          justifyContent: 'center',
          padding: 'var(--sp-4)',
          background: 'var(--bg-overlay)',
          backdropFilter: 'blur(2px)',
        },
      }, [panel]);

      let releaseTrap = null;
      let closed = false;

      function onKey(e) {
        if (e.key === 'Escape') {
          e.preventDefault();
          close(false);
        }
      }
      function onBackdrop(e) {
        if (e.target === overlay) close(false);
      }

      function cleanup() {
        if (closed) return;
        closed = true;
        document.removeEventListener('keydown', onKey);
        overlay.removeEventListener('mousedown', onBackdrop);
        if (releaseTrap) releaseTrap();
        // 只有确实没有别的确认框时才解锁滚动（节点可能已从 DOM 移除，此时 query 也查不到）
        if (!document.querySelector('[data-xinghe-confirm="true"]')) document.body.classList.remove('modal-open');
        if (st.activeDialogClose === cleanup) st.activeDialogClose = null;
      }

      function close(value) {
        // 先摘掉节点再清理：cleanup 里靠「还有没有别的弹层」判断要不要解锁滚动
        if (overlay.parentNode) overlay.parentNode.removeChild(overlay);
        cleanup();
        if (prevFocus && typeof prevFocus.focus === 'function' && document.contains(prevFocus)) {
          try { prevFocus.focus({ preventScroll: true }); } catch { /* 元素可能已被移除 */ }
        }
        resolve(value);
      }

      releaseTrap = trapFocus(panel);
      overlay.addEventListener('mousedown', onBackdrop);
      document.addEventListener('keydown', onKey);
      document.body.classList.add('modal-open');
      st.activeDialogClose = cleanup;

      overlay.querySelector('[data-role="cancel"]').addEventListener('click', () => close(false));
      overlay.querySelector('[data-role="ok"]').addEventListener('click', () => close(true));

      document.body.appendChild(overlay);
      // 危险操作默认焦点落在「取消」上：回车不会误触发破坏性动作
      const cancelBtn = overlay.querySelector('[data-role="cancel"]');
      (danger ? cancelBtn : overlay.querySelector('[data-role="ok"]')).focus();
    });
  }

  /* ---- 事件 --------------------------------------------------------------- */

  const off = [];

  // submit 只能挂在 form 自身上（core/dom.js 的 on() 是事件委托，需要选择器，这里用不上）
  const onSubmit = (e) => {
    e.preventDefault();
    save();
  };
  form.addEventListener('submit', onSubmit);
  off.push(() => form.removeEventListener('submit', onSubmit));

  off.push(on(form, 'click', '[data-action]', (e, btn) => {
    const action = btn.dataset.action;
    if (action === 'revert') { revert(); return; }
    if (action === 'toggle-secret') {
      const wrap = btn.closest('.field-affix');
      const input = wrap ? $('input', wrap) : null;
      if (!input) return;
      const show = input.type === 'password';
      input.type = show ? 'text' : 'password';
      btn.setAttribute('aria-pressed', show ? 'true' : 'false');
      btn.replaceChildren(icon(show ? 'eyeOff' : 'eye', { size: 16 }));
      input.focus({ preventScroll: true });
      return;
    }
    if (action === 'focus-field') {
      const wrap = fieldWrap(btn.dataset.target);
      const ctl = wrap ? $('[name]', wrap) : null;
      if (ctl) {
        ctl.focus();
        if (typeof ctl.scrollIntoView === 'function') ctl.scrollIntoView({ block: 'center', behavior: 'smooth' });
      }
      return;
    }
    if (action === 'save-provider') { save({ scope: btn.dataset.provider }); return; }
    if (action === 'danger-cache') { runDanger('cache'); return; }
    if (action === 'danger-reindex') { runDanger('reindex'); return; }
  }));

  // 失焦即校验：用户离开字段就能看到错误，不必等到提交（blur 不冒泡，用捕获）
  off.push(on(form, 'blur', '[name]', (e, ctl) => {
    if (!ctl.name || !RULES[ctl.name]) return;
    validateField(ctl.name);
    refreshDirty();
  }, true));

  off.push(on(form, 'input', '[name]', (e, ctl) => {
    // 已报错的字段边改边清错，避免改对了红框还挂着
    if (ctl.getAttribute('aria-invalid') === 'true') validateField(ctl.name);
    if (ctl.dataset.secret) refreshProviderBadges();
    if (ctl.name === 'gate.turnstileSiteKey') refreshConditionalHints();
    refreshDirty();
  }));

  off.push(on(form, 'change', '[name]', (e, ctl) => {
    if (ctl.name === 'oauth.qq.appId' || ctl.name === 'oauth.wechat.appId') refreshProviderBadges();
    if (ctl.name === 'gate.turnstileRequired') refreshConditionalHints();
    refreshDirty();
  }));

  // 有未保存改动时拦截关闭标签页：静默丢配置是最难排查的一类投诉
  const onBeforeUnload = (e) => {
    if (!isDirty() || st.saving) return undefined;
    e.preventDefault();
    e.returnValue = '';
    return '';
  };
  window.addEventListener('beforeunload', onBeforeUnload);
  off.push(() => window.removeEventListener('beforeunload', onBeforeUnload));

  /* ---- 初始加载 ----------------------------------------------------------- */

  /** 服务端可能只回部分字段：与默认值深合并，避免表单出现 undefined */
  function mergeDefaults(raw) {
    const base = defaults();
    const src = raw && typeof raw === 'object' ? raw : {};
    const out = {
      site: {
        ...base.site,
        ...(src.site || {}),
        links: { ...base.site.links, ...((src.site && src.site.links) || {}) },
      },
      gate: { ...base.gate, ...(src.gate || {}) },
      monitor: { ...base.monitor, ...(src.monitor || {}) },
      oauth: {
        qq: { ...base.oauth.qq, ...((src.oauth && src.oauth.qq) || {}) },
        wechat: { ...base.oauth.wechat, ...((src.oauth && src.oauth.wechat) || {}) },
      },
    };
    // 布尔/数字可能被服务端序列化成字符串，这里统一纠正
    out.gate.turnstileRequired = out.gate.turnstileRequired === true || out.gate.turnstileRequired === 'true';
    for (const k of ['keyTtlSec', 'powDifficulty']) {
      const n = Number(out.gate[k]);
      out.gate[k] = Number.isFinite(n) ? n : base.gate[k];
    }
    for (const k of ['sampleIntervalSec', 'retentionDays']) {
      const n = Number(out.monitor[k]);
      out.monitor[k] = Number.isFinite(n) ? n : base.monitor[k];
    }
    return out;
  }

  async function loadInitial() {
    setStatus('info', '正在读取配置…', '');
    const client = resolveClient();
    let values = null;
    let source = 'default';

    if (client.load) {
      try {
        values = mergeDefaults(unwrap(await client.load()));
        source = 'remote';
      } catch (e) {
        viewLog.warn('读取服务端设置失败', e);
      }
    }
    if (st.destroyed) return;

    if (!values) {
      const draft = localGet(STORE_DRAFT, null);
      values = mergeDefaults(draft || {});
      source = draft ? 'draft' : 'default';
    }

    st.source = source;
    st.secretsSet = {
      qq: !!(values.oauth && values.oauth.qq && (values.oauth.qq.hasSecret || values.oauth.qq.appSecretSet)),
      wechat: !!(values.oauth && values.oauth.wechat && (values.oauth.wechat.hasSecret || values.oauth.wechat.appSecretSet)),
    };
    st.savedValues = values;
    applyValues(values);
    st.baselineState = flatState();

    const metaSaved = localGet(STORE_META, null);
    st.savedAt = source === 'remote' ? Date.now() : (metaSaved && metaSaved.savedAt) || 0;

    refreshDirty();
    refreshConditionalHints();

    if (source === 'remote') {
      setStatus('success', '已从服务端读取配置', '');
    } else if (source === 'draft') {
      setStatus('warn', '当前显示的是本地草稿', '接口 /admin/settings 尚未接入，草稿只保存在这台浏览器里。');
    } else {
      setStatus('warn', '接口待接入：显示的是默认值', '读取 /admin/settings 失败，页面按 core/config.js 的默认值渲染。保存只会写入本地草稿。');
    }
    announce('设置页已就绪');
  }

  loadInitial();

  const teardown = () => {
    if (st.destroyed) return;
    st.destroyed = true;
    for (const fn of off) {
      try { fn(); } catch (err) { viewLog.debug('unmount 清理失败', err); }
    }
    off.length = 0;
    if (typeof st.activeDialogClose === 'function') {
      try { st.activeDialogClose(); } catch { /* 已关闭 */ }
    }
    // 确认框挂在 body 上（不在 root 内），卸载时兜底清掉
    for (const node of $$('[data-xinghe-confirm="true"]')) node.remove();
    document.body.classList.remove('modal-open');
    if (root.parentNode) root.parentNode.removeChild(root);
    viewLog.debug('view-settings 已卸载');
  };

  lastUnmount = teardown;
  return teardown;
}

/**
 * 模块级 unmount：后台外壳拿不到 mount() 返回值时会回退到调用它
 * （admin-app.js 的 resolveUnmountFn 只认模块导出）。重复调用无副作用。
 */
export function unmount() {
  const fn = lastUnmount;
  lastUnmount = null;
  if (fn) fn();
}

/* ---- 模块级小工具 ---------------------------------------------------------- */

/**
 * 深合并：后者覆盖前者的叶子值，对象逐层合并，数组整体替换。
 * 「单组保存」只把该 provider 写进草稿快照，不能覆盖其它分组。
 */
function deepMergeValues(base, patch) {
  const isObj = (v) => v != null && typeof v === 'object' && !Array.isArray(v);
  if (!isObj(base)) return patch == null ? base : patch;
  if (!isObj(patch)) return base;
  const out = { ...base };
  for (const [k, v] of Object.entries(patch)) {
    out[k] = isObj(v) && isObj(base[k]) ? deepMergeValues(base[k], v) : v;
  }
  return out;
}

export default { mount, unmount };
