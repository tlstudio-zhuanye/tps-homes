// @module admin/view-audit
// @depends core/bus.js,core/dom.js,core/format.js,core/icons.js,core/log.js,core/storage.js,core/utils.js
// 后台「操作审计」视图：时间 / 操作人 / 动作 / 目标 / IP / 结果，支持动作类型 + 时间范围筛选、排序与 CSV 导出。
//
// 三个关键决定（为什么）：
//  1. 审计数据必须「可追溯」而不是「好看」：前端不做任何去重或裁剪，
//     排序、筛选只影响展示，导出的 CSV 始终是当前筛选条件下的全量行（不是当前页）。
//  2. 时间范围同时支持预设与自定义：预设按「现在」回推（1 小时 / 24 小时 / 7 天 / 30 天），
//     自定义用 date 输入，两端都按本地时区解释 —— 运维看日志就是按本地时间对表的。
//  3. 数据源通过 ctx.adminApi / window.XINGHE.api 探测，缺失时用确定性种子生成离线快照
//     （固定 seed，刷新后同一批数据，便于对着截图排查），并显式标注「离线快照」。

import { bus, EVT } from '../core/bus.js';
import { $, clear, h, on } from '../core/dom.js';
import { dateTime, number, relative } from '../core/format.js';
import { icon as iconEl, hasIcon } from '../core/icons.js';
import { log } from '../core/log.js';
import { get as localGet, set as localSet } from '../core/storage.js';
import { downloadBlob, mulberry32 } from '../core/utils.js';

const viewLog = log.child('admin/audit');

/** 最近一次 mount 的清理函数（见文件末尾的 unmount()） */
let lastUnmount = null;

const STORE_PREF = 'admin:audit:pref';

const PAGE_SIZES = [25, 50, 100];

/* ============================================================================
 * 图标
 * --------------------------------------------------------------------------
 * 形状来自 core/icons.js（数据源 assets/vendor/lucide.js，ISC），不在本文件重复抄一份。
 * 这里只做「语义名 → 图标键」的映射：调用点写业务名，换图标只改这张表。
 * ========================================================================== */

const ICON_ALIAS = Object.freeze({
  scroll: 'clipboard-copy',
  download: 'download',
  refresh: 'refresh-cw',
  check: 'check-circle',
  alert: 'alert-triangle',
  chevronLeft: 'chevron-left',
  chevronRight: 'chevron-right',
});

/** 语义名 → <svg>；未知图标退回 help-circle，宁可显示占位也不让布局塌掉 */
function icon(name, { size = 16 } = {}) {
  const key = ICON_ALIAS[name] || name;
  return iconEl(hasIcon(key) ? key : 'circle-help', { size });
}
/* ============================================================================
 * 动作字典
 * --------------------------------------------------------------------------
 * 用分组 + 中文名的字典，而不是把动作字符串直接丢进表格：
 * 后端可能新增动作，未知动作要有兜底展示（原样显示 id），不能让整行空掉。
 * ========================================================================== */

const ACTION_GROUPS = [
  {
    id: 'auth',
    label: '认证',
    actions: {
      'admin.login': { label: '登录后台', tone: 'info' },
      'admin.logout': { label: '退出登录', tone: 'muted' },
      'admin.login.failed': { label: '登录失败', tone: 'danger' },
    },
  },
  {
    id: 'settings',
    label: '设置',
    actions: {
      'settings.update': { label: '修改系统设置', tone: 'warn' },
      'settings.oauth.update': { label: '修改第三方登录配置', tone: 'warn' },
    },
  },
  {
    id: 'status',
    label: '状态监测',
    actions: {
      'component.update': { label: '修改组件状态', tone: 'warn' },
      'incident.create': { label: '发布事件', tone: 'info' },
      'incident.update': { label: '更新事件', tone: 'info' },
      'incident.resolve': { label: '关闭事件', tone: 'info' },
      'maintenance.create': { label: '安排维护', tone: 'info' },
    },
  },
  {
    id: 'content',
    label: '内容',
    actions: {
      'announcement.create': { label: '发布公告', tone: 'info' },
      'announcement.delete': { label: '删除公告', tone: 'danger' },
    },
  },
  {
    id: 'system',
    label: '系统维护',
    actions: {
      'cache.purge': { label: '清空缓存', tone: 'danger' },
      'index.rebuild': { label: '重建索引', tone: 'warn' },
      'audit.export': { label: '导出审计日志', tone: 'muted' },
      'log.download': { label: '下载前端日志', tone: 'muted' },
    },
  },
];

const ACTION_MAP = (() => {
  const map = new Map();
  for (const g of ACTION_GROUPS) {
    for (const [id, meta] of Object.entries(g.actions)) map.set(id, { ...meta, group: g.label });
  }
  return map;
})();

function actionLabel(id) {
  const meta = ACTION_MAP.get(id);
  return meta ? meta.label : id;
}

const RANGE_PRESETS = [
  ['1h', '最近 1 小时', 3600e3],
  ['24h', '最近 24 小时', 86400e3],
  ['7d', '最近 7 天', 7 * 86400e3],
  ['30d', '最近 30 天', 30 * 86400e3],
  ['custom', '自定义范围', 0],
  ['all', '全部时间', 0],
];

const RESULT_META = {
  ok: { label: '成功', cls: 'badge-success', glyph: 'check' },
  fail: { label: '失败', cls: 'badge-danger', glyph: 'alert' },
  partial: { label: '部分成功', cls: 'badge-warn', glyph: 'alert' },
};

/* ============================================================================
 * 离线快照：固定 seed 的确定性生成
 * ========================================================================== */

function seedAudit(count = 160) {
  // 固定 seed：刷新页面看到的是同一批数据，便于对着截图复现问题
  const rnd = mulberry32(20261101);
  const pick = (arr) => arr[Math.floor(rnd() * arr.length)];
  const now = Date.now();
  const operators = ['admin', 'ops-zhang', 'ops-li', 'ops-wang', 'auditor', 'system'];
  const actionIds = Array.from(ACTION_MAP.keys());
  const targets = [
    'component:mc-cn2', 'component:mc-edge', 'component:api-gateway', 'incident:inc_20261101_01',
    'settings:gate', 'settings:site', 'settings:oauth.qq', 'announcement:ann_0917',
    'cache:edge', 'index:status-daily', 'audit:csv', 'session:admin',
  ];
  const failures = ['UNAUTHORIZED', 'BAD_REQUEST', 'RATE_LIMITED', 'INTERNAL', 'FORBIDDEN'];

  return Array.from({ length: count }, (_, i) => {
    const action = pick(actionIds);
    const roll = rnd();
    const result = roll < 0.86 ? 'ok' : roll < 0.95 ? 'fail' : 'partial';
    const at = now - Math.floor(rnd() * 30 * 86400e3);
    return {
      id: `aud_${String(count - i).padStart(4, '0')}`,
      at,
      operator: result === 'ok' ? pick(operators) : pick(operators.slice(0, 4)),
      action,
      target: pick(targets),
      ip: `${Math.floor(rnd() * 180) + 40}.${Math.floor(rnd() * 255)}.${Math.floor(rnd() * 255)}.${Math.floor(rnd() * 254) + 1}`,
      result,
      errorCode: result === 'ok' ? '' : pick(failures),
      detail: '',
    };
  }).sort((a, b) => b.at - a.at);
}

/* ============================================================================
 * 数据归一
 * ========================================================================== */

function normalizeEntry(raw, index = 0) {
  if (!raw || typeof raw !== 'object') return null;
  const result = RESULT_META[raw.result] ? raw.result : (raw.ok === true ? 'ok' : raw.ok === false ? 'fail' : 'ok');
  const at = Number(raw.at || raw.ts || raw.time || raw.createdAt || 0);
  return {
    id: String(raw.id || `row_${index}`),
    at: Number.isFinite(at) ? at : 0,
    operator: String(raw.operator || raw.user || raw.actor || '未知'),
    action: String(raw.action || raw.event || 'unknown'),
    target: String(raw.target || raw.object || raw.resource || '—'),
    ip: String(raw.ip || raw.clientIp || '—'),
    result,
    errorCode: String(raw.errorCode || (raw.error && raw.error.code) || ''),
    detail: String(raw.detail || raw.message || ''),
  };
}

/* ============================================================================
 * 视图
 * ========================================================================== */

export function mount(el, ctx = {}) {
  if (!el || typeof el.appendChild !== 'function') {
    throw new TypeError('[admin/view-audit] mount(el) 需要一个元素容器');
  }
  const api = ctx.adminApi || null;
  const pref = readPref();

  const st = {
    rows: [],
    loading: false,
    error: null,
    sim: false,
    action: pref.action || 'all',
    range: pref.range || '7d',
    from: '',
    to: '',
    keyword: '',
    sortKey: 'at',
    sortDir: 'desc',
    page: 1,
    pageSize: PAGE_SIZES.includes(pref.pageSize) ? pref.pageSize : PAGE_SIZES[0],
    destroyed: false,
  };

  /* ---- 页头 ---- */

  const header = h('header', { class: 'admin-page-header' }, [
    h('div', { class: 'admin-page-header__main' }, [
      h('p', { class: 'admin-page-header__eyebrow', text: '安全' }),
      h('h1', { class: 'admin-page-header__title', id: 'admin-audit-title', text: '操作审计' }),
      h('p', {
        class: 'admin-page-header__desc',
        text: '后台所有写操作都会留痕：谁在什么时间、从哪个 IP、对哪个对象做了什么、结果如何。日志只追加，不可编辑。',
      }),
    ]),
    h('div', { class: 'admin-page-header__actions' }, [
      h('button', { type: 'button', class: 'btn btn-outline btn-sm', 'data-action': 'export' }, [
        icon('download', { size: 14 }), '导出 CSV',
      ]),
      h('button', { type: 'button', class: 'btn btn-primary btn-sm', 'data-action': 'reload' }, [
        icon('refresh', { size: 14 }), '刷新',
      ]),
    ]),
  ]);

  const liveRegion = h('p', { class: 'sr-only', role: 'status', 'aria-live': 'polite' });

  /* ---- 工具条 ---- */

  const actionSelect = h('select', {
    class: 'select',
    id: 'admin-audit-action',
    dataset: { filter: 'action' },
  }, [
    h('option', { value: 'all', text: '全部动作' }),
    ...ACTION_GROUPS.map((g) => h('optgroup', { label: g.label },
      Object.entries(g.actions).map(([id, meta]) => h('option', { value: id, text: meta.label })))),
  ]);

  const rangeSelect = h('select', {
    class: 'select',
    id: 'admin-audit-range',
    dataset: { filter: 'range' },
  }, RANGE_PRESETS.map(([v, label]) => h('option', { value: v, text: label })));

  const fromInput = h('input', {
    class: 'input',
    type: 'date',
    id: 'admin-audit-from',
    dataset: { filter: 'from' },
    'aria-label': '起始日期',
  });
  const toInput = h('input', {
    class: 'input',
    type: 'date',
    id: 'admin-audit-to',
    dataset: { filter: 'to' },
    'aria-label': '结束日期',
  });
  const customWrap = h('div', {
    class: 'cluster',
    dataset: { role: 'custom-range' },
    style: { gap: 'var(--sp-2)', flexWrap: 'nowrap' },
    hidden: true,
  }, [
    h('label', { class: 'sr-only', for: 'admin-audit-from', text: '起始日期' }),
    fromInput,
    h('span', { class: 'form-grid__hint', text: '至', 'aria-hidden': 'true' }),
    h('label', { class: 'sr-only', for: 'admin-audit-to', text: '结束日期' }),
    toInput,
  ]);

  const keywordInput = h('input', {
    class: 'input',
    type: 'search',
    id: 'admin-audit-keyword',
    placeholder: '操作人 / 目标 / IP',
    autocomplete: 'off',
    dataset: { filter: 'keyword' },
  });

  const resetBtn = h('button', {
    type: 'button',
    class: 'btn btn-ghost btn-sm',
    'data-action': 'reset-filters',
    hidden: true,
    text: '清除筛选',
  });

  const toolbar = h('div', { class: 'data-grid__toolbar' }, [
    h('h2', { class: 'data-grid__title', id: 'admin-audit-table-title', text: '审计记录' }),
    h('span', { class: 'data-grid__count', dataset: { role: 'count' }, text: '—' }),
    h('div', { class: 'data-grid__filters' }, [
      h('label', { class: 'sr-only', for: 'admin-audit-action', text: '按动作类型筛选' }),
      actionSelect,
      h('label', { class: 'sr-only', for: 'admin-audit-range', text: '按时间范围筛选' }),
      rangeSelect,
      customWrap,
      h('label', { class: 'sr-only', for: 'admin-audit-keyword', text: '按操作人、目标或 IP 搜索' }),
      keywordInput,
      resetBtn,
    ]),
  ]);

  /* ---- 表格 ---- */

  const COLUMNS = [
    { key: 'at', label: '时间', sortable: true, cls: 'data-grid__cell--nowrap' },
    { key: 'operator', label: '操作人', sortable: true, cls: 'data-grid__cell--nowrap' },
    { key: 'action', label: '动作', sortable: true, cls: '' },
    { key: 'target', label: '目标', sortable: false, cls: 'data-grid__cell--mono' },
    { key: 'ip', label: 'IP', sortable: false, cls: 'data-grid__cell--mono' },
    { key: 'result', label: '结果', sortable: true, cls: 'data-grid__cell--nowrap' },
  ];

  const tbody = h('tbody');
  const thead = h('thead');
  const table = h('table', { class: 'data-grid__table', 'aria-labelledby': 'admin-audit-table-title' }, [thead, tbody]);
  const scroll = h('div', {
    class: 'data-grid__scroll',
    tabindex: '-1',
    dataset: { role: 'scroll' },
    style: { maxHeight: 'min(64vh, 760px)' },
  }, [table]);

  const meta = h('p', { class: 'data-grid__meta', dataset: { role: 'meta' }, text: '' });
  const pageInfo = h('span', { class: 'data-grid__count', dataset: { role: 'pageinfo' }, text: '第 1 / 1 页' });
  const prevBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'prev', 'aria-label': '上一页' }, [icon('chevronLeft', { size: 14 })]);
  const nextBtn = h('button', { type: 'button', class: 'btn btn-ghost btn-sm', 'data-action': 'next', 'aria-label': '下一页' }, [icon('chevronRight', { size: 14 })]);
  const pageSizeSelect = h('select', { class: 'select', dataset: { role: 'pagesize' }, 'aria-label': '每页显示条数' },
    PAGE_SIZES.map((n) => h('option', { value: String(n), text: `${n} 行` })));

  const pager = h('div', { class: 'data-grid__pager' }, [
    prevBtn,
    pageInfo,
    nextBtn,
    h('label', { class: 'data-grid__pagesize' }, [h('span', { text: '每页' }), pageSizeSelect]),
  ]);

  const grid = h('section', {
    class: 'data-grid',
    'aria-labelledby': 'admin-audit-table-title',
    dataset: { role: 'grid' },
  }, [
    toolbar,
    scroll,
    h('div', { class: 'data-grid__footer' }, [meta, pager]),
  ]);

  const note = h('p', {
    class: 'form-grid__hint',
    dataset: { role: 'data-note' },
    style: { paddingInline: 'var(--sp-1)' },
    text: '',
  });

  const root = h('div', { class: 'stack', lang: 'zh-CN' }, [header, grid, note, liveRegion]);
  el.appendChild(root);

  /* ---- 派生数据 ---- */

  function rangeBounds() {
    if (st.range === 'all') return { from: 0, to: Infinity };
    if (st.range === 'custom') {
      const from = st.from ? new Date(`${st.from}T00:00:00`).getTime() : 0;
      const to = st.to ? new Date(`${st.to}T23:59:59.999`).getTime() : Infinity;
      return { from: Number.isFinite(from) ? from : 0, to: Number.isFinite(to) ? to : Infinity };
    }
    const preset = RANGE_PRESETS.find(([id]) => id === st.range);
    const span = preset ? preset[2] : 7 * 86400e3;
    return { from: Date.now() - span, to: Infinity };
  }

  function filtered() {
    const { from, to } = rangeBounds();
    const kw = st.keyword.trim().toLowerCase();
    const rows = st.rows.filter((r) => {
      if (st.action !== 'all' && r.action !== st.action) return false;
      if (r.at < from || r.at > to) return false;
      if (!kw) return true;
      return r.operator.toLowerCase().includes(kw)
        || r.target.toLowerCase().includes(kw)
        || r.ip.includes(kw)
        || r.action.toLowerCase().includes(kw)
        || actionLabel(r.action).toLowerCase().includes(kw);
    });
    return sortRows(rows);
  }

  function sortRows(rows) {
    const dir = st.sortDir === 'asc' ? 1 : -1;
    const key = st.sortKey;
    return rows.slice().sort((a, b) => {
      if (key === 'at') return (a.at - b.at) * dir;
      if (key === 'result') {
        const order = { ok: 0, partial: 1, fail: 2 };
        return ((order[a.result] ?? 9) - (order[b.result] ?? 9)) * dir;
      }
      if (key === 'action') return actionLabel(a.action).localeCompare(actionLabel(b.action), 'zh-CN') * dir;
      return String(a[key] || '').localeCompare(String(b[key] || ''), 'zh-CN') * dir;
    });
  }

  /* ---- 渲染 ---- */

  function announce(msg) {
    liveRegion.textContent = msg ? `${msg}\u200b` : '';
  }

  function renderHead() {
    clear(thead);
    thead.appendChild(h('tr', {}, COLUMNS.map((c) => {
      const th = h('th', {
        scope: 'col',
        class: c.cls,
        id: `admin-audit-col-${c.key}`,
      });
      if (c.sortable) {
        const active = st.sortKey === c.key;
        th.setAttribute('aria-sort', active ? (st.sortDir === 'asc' ? 'ascending' : 'descending') : 'none');
        th.classList.add('is-sortable');
        const btn = h('button', {
          type: 'button',
          class: 'data-grid__sort',
          'data-action': 'sort',
          'data-key': c.key,
          'aria-label': `按${c.label}排序`,
        }, [h('span', { text: c.label }), icon('sort', { size: 12 })]);
        th.appendChild(btn);
      } else {
        th.textContent = c.label;
      }
      return th;
    })));
  }

  function resultBadge(row) {
    const meta2 = RESULT_META[row.result] || RESULT_META.ok;
    const badge = h('span', {
      class: `badge ${meta2.cls}`,
      title: row.errorCode ? `错误码 ${row.errorCode}` : meta2.label,
    }, [
      icon(meta2.glyph, { size: 12 }),
      h('span', { text: meta2.label }),
    ]);
    if (!row.errorCode) return badge;
    return h('span', { class: 'cluster', style: { gap: 'var(--sp-1)', flexWrap: 'nowrap' } }, [
      badge,
      h('span', { class: 'data-grid__cell-sub', style: { margin: '0' }, text: row.errorCode }),
    ]);
  }

  function actionBadge(row) {
    const meta2 = ACTION_MAP.get(row.action);
    const tone = meta2 ? meta2.tone : 'muted';
    const cls = tone === 'danger' ? 'badge-danger' : tone === 'warn' ? 'badge-warn' : tone === 'info' ? 'badge-info' : 'badge';
    return h('span', { class: 'cluster', style: { gap: 'var(--sp-1)' } }, [
      h('span', { class: `badge ${cls}`, text: actionLabel(row.action) }),
      meta2 ? null : h('span', { class: 'data-grid__cell-sub', text: row.action }),
    ]);
  }

  function renderRow(row) {
    return h('tr', { class: 'data-grid__row', dataset: { id: row.id } }, [
      h('td', { class: 'data-grid__cell--nowrap' }, [
        h('span', { text: dateTime(row.at) }),
        h('span', { class: 'data-grid__cell-sub', text: relative(row.at) }),
      ]),
      h('td', { class: 'data-grid__cell--nowrap' }, [
        h('span', { class: 'data-grid__cell-user' }, [
          h('span', {
            class: 'avatar avatar-sm',
            'aria-hidden': 'true',
            text: (row.operator.trim()[0] || '?').toUpperCase(),
          }),
          h('span', { class: 'data-grid__cell-title', text: row.operator }),
        ]),
      ]),
      h('td', {}, [actionBadge(row)]),
      h('td', { class: 'data-grid__cell--mono', title: row.detail || row.target, text: row.target }),
      h('td', { class: 'data-grid__cell--mono', text: row.ip }),
      h('td', { class: 'data-grid__cell--nowrap' }, [resultBadge(row)]),
    ]);
  }

  function renderEmpty() {
    const filteredOut = st.rows.length > 0;
    return h('tr', { class: 'data-grid__row data-grid__row--empty' }, [
      h('td', { colspan: String(COLUMNS.length) }, [
        h('div', { class: 'empty-state' }, [
          h('span', { class: 'empty-state-icon', 'aria-hidden': 'true' }, [icon(st.error ? 'alert' : 'scroll', { size: 26 })]),
          h('p', { class: 'empty-state-title', text: st.error ? '审计日志加载失败' : (filteredOut ? '当前筛选没有记录' : '还没有审计记录') }),
          h('p', {
            class: 'empty-state-desc',
            text: st.error
              ? `${st.error}。检查 adminApi 注入或网络后重试。`
              : filteredOut
                ? '放宽时间范围或清空关键词再试。审计日志本身不会因为筛选而删除。'
                : '后台的登录、改设置、发事件、清缓存等写操作都会自动写入这里。',
          }),
          h('div', { class: 'empty-state-actions' }, [
            filteredOut
              ? h('button', { type: 'button', class: 'btn btn-primary btn-sm', 'data-action': 'reset-filters', text: '清除筛选' })
              : h('button', { type: 'button', class: 'btn btn-primary btn-sm', 'data-action': 'reload', text: '刷新' }),
          ]),
        ]),
      ]),
    ]);
  }

  function render() {
    if (st.destroyed) return;
    renderHead();

    const rows = filtered();
    const total = rows.length;
    const pages = Math.max(1, Math.ceil(total / st.pageSize));
    if (st.page > pages) st.page = pages;
    const start = (st.page - 1) * st.pageSize;
    const slice = rows.slice(start, start + st.pageSize);

    clear(tbody);
    if (!slice.length) tbody.appendChild(renderEmpty());
    else for (const row of slice) tbody.appendChild(renderRow(row));

    const filteredOut = st.rows.length - total;
    $('[data-role="count"]', toolbar).textContent = st.loading
      ? '加载中…'
      : st.rows.length
        ? `共 ${number(total)} 条${filteredOut > 0 ? `（已筛掉 ${number(filteredOut)}）` : ''}`
        : '暂无记录';

    meta.textContent = total
      ? `显示第 ${number(start + 1)}–${number(Math.min(start + st.pageSize, total))} 条，共 ${number(total)} 条`
      : (st.loading ? '正在读取审计日志…' : '');

    pageInfo.textContent = `第 ${st.page} / ${pages} 页`;
    prevBtn.disabled = st.page <= 1 || st.loading;
    nextBtn.disabled = st.page >= pages || st.loading;
    pageSizeSelect.value = String(st.pageSize);

    grid.setAttribute('aria-busy', st.loading ? 'true' : 'false');
    syncFilterControls();
  }

  function syncFilterControls() {
    // 后端可能新增了字典里没有的动作：补一个选项，否则 value 对不上 select 会静默跳回第一项
    const known = st.action === 'all' || !!ACTION_MAP.get(st.action) || optionExists(actionSelect, st.action);
    if (!known && st.action) {
      actionSelect.appendChild(h('option', { value: st.action, text: st.action }));
    }
    actionSelect.value = st.action;
    rangeSelect.value = st.range;
    customWrap.hidden = st.range !== 'custom';
    if (st.range === 'custom') {
      fromInput.value = st.from;
      toInput.value = st.to;
    }
    if (keywordInput.value !== st.keyword) keywordInput.value = st.keyword;
    resetBtn.hidden = !(st.action !== 'all' || st.range !== '7d' || st.keyword || st.from || st.to);

    const bits = [];
    bits.push(st.sim ? '接口 /admin/audit 暂不可用，当前展示本地生成的数据；筛选与导出口径与真实数据一致。' : '数据来自 /admin/audit，最多保留最近 200 条；更早的记录请下载服务端日志归档。');
    note.textContent = bits.join(' ');
  }

  /* ---- 数据加载 ---- */

  /** 取可用的审计接口客户端：外壳注入的 adminApi 优先，其次全局 XINGHE.adminApi */
  function pickClient() {
    if (api && (typeof api.audit === 'function' || typeof api.getAudit === 'function')) return api;
    const g = typeof window !== 'undefined' ? window.XINGHE : null;
    const c = g && g.adminApi;
    if (c && (typeof c.audit === 'function' || typeof c.getAudit === 'function')) return c;
    return null;
  }

  /**
   * 返回 {kind:'ok'|'error'|'unavailable'}。
   * admin-api.js 的 toResult() 把失败收敛成 {ok:false, message} 而不是抛异常，
   * 所以「接口层在不在」和「这次请求成没成」必须分开判断，否则会把 500 显示成「未接入」。
   */
  async function fetchRemote() {
    const client = pickClient();
    if (!client) return { kind: 'unavailable' };
    const res = typeof client.audit === 'function'
      ? await client.audit({ limit: 200 })
      : await client.getAudit();

    if (res && res.ok === false) {
      return { kind: 'error', message: String(res.message || res.code || '审计接口返回失败') };
    }
    const data = res && typeof res === 'object' && 'ok' in res && 'data' in res ? res.data : res;
    if (!data || typeof data !== 'object') {
      return { kind: 'error', message: '审计接口返回了无法识别的数据' };
    }
    const items = Array.isArray(data) ? data : (data.items || data.entries || data.audit || data.list || data.rows || []);
    return { kind: 'ok', rows: (Array.isArray(items) ? items : []).map(normalizeEntry).filter(Boolean) };
  }

  async function load({ silent = false } = {}) {
    if (st.loading) return;
    st.loading = true;
    st.error = null;
    if (!silent) render();

    try {
      const remote = await fetchRemote();
      if (st.destroyed) return;

      if (remote.kind === 'ok') {
        st.rows = remote.rows;
        st.sim = false;
        announce(remote.rows.length ? `已加载 ${remote.rows.length} 条审计记录` : '审计日志为空');
      } else if (remote.kind === 'error') {
        st.rows = [];
        st.sim = false;
        st.error = remote.message;
        announce('审计日志加载失败');
      } else {
        // 接口层未接上：用确定性离线快照，保证筛选 / 排序 / 导出的口径都能真的跑一遍
        st.rows = seedAudit();
        st.sim = true;
        announce(`接口未接入，已展示 ${st.rows.length} 条本地数据`);
      }
      st.page = 1;
    } catch (e) {
      if (st.destroyed) return;
      st.error = e && e.message ? e.message : String(e);
      st.rows = [];
      st.sim = false;
      viewLog.warn('审计日志加载异常', e);
    } finally {
      if (!st.destroyed) {
        st.loading = false;
        render();
      }
    }
  }

  /* ---- 导出 ---- */

  function csvCell(value) {
    const s = value == null ? '' : String(value);
    // 含逗号/引号/换行的字段要加引号；以 = + - @ 开头的内容前面补单引号，防 Excel 当公式执行
    const guarded = /^[=+\-@\t\r]/.test(s) ? `'${s}` : s;
    return /[",\r\n]/.test(guarded) ? `"${guarded.replace(/"/g, '""')}"` : guarded;
  }

  function exportCsv() {
    const rows = filtered();
    if (!rows.length) {
      announce('当前筛选下没有可导出的记录');
      bus.emit(EVT.TOAST, { type: 'warn', message: '当前筛选下没有可导出的记录' });
      return;
    }
    const head = ['时间', '操作人', '动作', '动作标识', '目标', 'IP', '结果', '错误码', '详情'];
    const lines = [head.join(',')].concat(rows.map((r) => [
      dateTime(r.at),
      r.operator,
      actionLabel(r.action),
      r.action,
      r.target,
      r.ip,
      (RESULT_META[r.result] || RESULT_META.ok).label,
      r.errorCode,
      r.detail,
    ].map(csvCell).join(',')));
    // BOM：Excel 打开 UTF-8 CSV 不加 BOM 会按 GBK 解，中文全乱
    const blob = new Blob([`\ufeff${lines.join('\r\n')}\r\n`], { type: 'text/csv;charset=utf-8' });
    const stamp = new Date().toISOString().slice(0, 19).replace(/[:T]/g, '');
    downloadBlob(blob, `xinghe-audit-${stamp}.csv`);
    announce(`已导出 ${rows.length} 条审计记录`);
    bus.emit(EVT.TOAST, { type: 'success', message: `已导出 ${rows.length} 条审计记录` });
    viewLog.info(`导出审计日志 ${rows.length} 条（筛选：动作=${st.action} 范围=${st.range}）`);
  }

  /* ---- 事件 --------------------------------------------------------------- */

  const off = [];

  off.push(on(root, 'click', '[data-action]', (e, btn) => {
    const action = btn.dataset.action;
    if (action === 'reload') { load(); return; }
    if (action === 'export') { exportCsv(); return; }
    if (action === 'prev') { goPage(st.page - 1); return; }
    if (action === 'next') { goPage(st.page + 1); return; }
    if (action === 'reset-filters') {
      st.action = 'all';
      st.range = '7d';
      st.from = '';
      st.to = '';
      st.keyword = '';
      st.page = 1;
      savePref();
      render();
      announce('已清除筛选');
      return;
    }
    if (action === 'sort') {
      const key = btn.dataset.key;
      if (st.sortKey === key) st.sortDir = st.sortDir === 'asc' ? 'desc' : 'asc';
      else { st.sortKey = key; st.sortDir = key === 'at' ? 'desc' : 'asc'; }
      st.page = 1;
      render();
      announce(`按${key === 'at' ? '时间' : key === 'operator' ? '操作人' : key === 'action' ? '动作' : '结果'}${st.sortDir === 'asc' ? '升序' : '降序'}排列`);
      return;
    }
  }));

  function goPage(next) {
    const pages = Math.max(1, Math.ceil(filtered().length / st.pageSize));
    const clamped = Math.min(pages, Math.max(1, next));
    if (clamped === st.page) return;
    st.page = clamped;
    render();
    scroll.focus({ preventScroll: true });
    scroll.scrollTop = 0;
    announce(`第 ${st.page} 页`);
  }

  off.push(on(toolbar, 'change', 'select[data-filter]', (e, sel) => {
    if (sel.dataset.filter === 'action') st.action = sel.value;
    if (sel.dataset.filter === 'range') {
      st.range = sel.value;
      // 切到自定义时给一个合理的默认区间：最近 7 天
      if (st.range === 'custom' && !st.from && !st.to) {
        const now = new Date();
        const weekAgo = new Date(now.getTime() - 6 * 86400e3);
        st.from = isoDate(weekAgo);
        st.to = isoDate(now);
      }
    }
    st.page = 1;
    savePref();
    render();
  }));

  off.push(on(customWrap, 'change', 'input[type="date"]', (e, input) => {
    if (input.dataset.filter === 'from') st.from = input.value;
    if (input.dataset.filter === 'to') st.to = input.value;
    // 起止倒置时自动对调，比弹错误更省事，也不会让用户看到空表还找不到原因
    if (st.from && st.to && st.from > st.to) {
      const tmp = st.from;
      st.from = st.to;
      st.to = tmp;
      fromInput.value = st.from;
      toInput.value = st.to;
      announce('起止日期已自动对调');
    }
    st.page = 1;
    render();
  }));

  let kwTimer = null;
  off.push(on(toolbar, 'input', 'input[data-filter="keyword"]', (e, input) => {
    const value = input.value;
    clearTimeout(kwTimer);
    kwTimer = setTimeout(() => {
      st.keyword = value.trim();
      st.page = 1;
      render();
    }, 140);
  }));

  off.push(on(toolbar, 'keydown', 'input[data-filter="keyword"]', (e) => {
    if (e.key === 'Escape' && e.currentTarget.value) {
      e.currentTarget.value = '';
      st.keyword = '';
      st.page = 1;
      render();
    }
  }));

  off.push(on(pager, 'change', '[data-role="pagesize"]', (e, sel) => {
    const n = Number(sel.value);
    if (!PAGE_SIZES.includes(n)) return;
    st.pageSize = n;
    st.page = 1;
    savePref();
    render();
  }));

  off.push(() => clearTimeout(kwTimer));

  /* ---- 偏好持久化 --------------------------------------------------------- */

  function savePref() {
    localSet(STORE_PREF, {
      action: st.action,
      range: st.range,
      pageSize: st.pageSize,
    });
  }

  /* ---- 启动 --------------------------------------------------------------- */

  render();
  load();

  const teardown = () => {
    if (st.destroyed) return;
    st.destroyed = true;
    for (const fn of off) {
      try { fn(); } catch (err) { viewLog.debug('unmount 清理失败', err); }
    }
    off.length = 0;
    if (root.parentNode) root.parentNode.removeChild(root);
    viewLog.debug('view-audit 已卸载');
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

function readPref() {
  const v = localGet(STORE_PREF, null);
  return v && typeof v === 'object' ? v : {};
}

/** 用 getAttribute 比对而不是拼选择器：动作 id 来自服务端，不该进 CSS 选择器 */
function optionExists(select, value) {
  for (const opt of select.childNodes) {
    if (opt.nodeType !== 1) continue;
    if (opt.tagName === 'OPTION' && opt.getAttribute('value') === value) return true;
    for (const child of opt.childNodes) {
      if (child.nodeType === 1 && child.tagName === 'OPTION' && child.getAttribute('value') === value) return true;
    }
  }
  return false;
}

function isoDate(d) {
  const pad = (n) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${pad(d.getMonth() + 1)}-${pad(d.getDate())}`;
}

export default { mount, unmount };
