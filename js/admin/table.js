// @module admin/table
// @depends core/dom,core/format,core/icons,core/log,core/utils
//
// 可复用数据表格（纯 DOM，无第三方库）。标记契约见 assets/css/admin.css §8：
//   .data-grid > __toolbar / __bulk / __scroll > table.data-grid__table / __footer
// 本模块只「填内容」，不重画皮肤，不出现任何颜色字面量（唯一的内联色是
// var(--danger-600)，仍然是 token 引用）。
//
// 五个刻意的取舍（为什么这样写）：
//  1. 排序/分页/选择全部在前端做：后台的数据量是「组件 / 事件 / 公告 / 审计」这类
//     百级列表，服务端分页会多一次往返，且筛选与排序无法组合。需要服务端分页时
//     把 pageSize 设大、自己接管 onPageChange 即可 —— 本模块不假设数据来源。
//  2. 选中集合按 rowKey 存、不按下标存：排序和翻页都会让下标变化，按下标存必然串行。
//  3. 重绘只重建 tbody 与分页器，不动工具条与表头：否则每点一次复选框就丢焦点，
//     键盘用户等于被踢回页面顶部。重绘前后还额外做一次焦点捕获/归还。
//  4. 行级键盘导航用 roving tabindex（只有一行 tabindex=0）：50 行全部进 Tab 序
//     会让键盘用户按到崩溃。↑/↓/Home/End 移动，Enter 打开，空格切换选中。
//  5. 单元格内容只走 textContent / appendChild，从不拼 innerHTML：后台表格里
//     是用户可控的标题、公告正文、审计详情，拼字符串等于自带一个 XSS 入口。

import { h, clear } from '../core/dom.js';
import { number as formatNumber } from '../core/format.js';
import { icon } from '../core/icons.js';
import { log } from '../core/log.js';
import { clamp } from '../core/utils.js';

const tableLog = log.child('table');

/* ────────────────────────────── 常量 ────────────────────────────── */

const DEFAULT_PAGE_SIZE = 20;
const PAGE_SIZE_OPTIONS = Object.freeze([10, 20, 50, 100]);
/** 页码按钮的目标个数（含首尾页，超出用省略号） */
const MAX_PAGE_LINKS = 7;
const SKELETON_MAX_ROWS = 8;
const ALIGN_VALUES = new Set(['start', 'center', 'end']);
/** 排序循环：无 → 升序 → 降序 → 无（点表头循环，符合后台用户直觉） */
const SORT_CYCLE = Object.freeze(['none', 'ascending', 'descending']);

const VARIANT_CLASS = Object.freeze({
  primary: 'btn-primary',
  danger: 'btn-danger',
  outline: 'btn-outline',
  ghost: 'btn-ghost',
  secondary: '',
  default: '',
});

/** 行内控件：点这些元素时不应该触发「打开整行」 */
const INTERACTIVE_SELECTOR = 'button, a, input, select, textarea, label';

/* ────────────────────────────── 纯函数工具 ────────────────────────────── */

function formatCount(n) {
  const v = Number(n);
  return Number.isFinite(v) ? formatNumber(Math.max(0, v)) : '0';
}

function normalizePageSize(value, fallback = DEFAULT_PAGE_SIZE) {
  if (value === undefined || value === null || value === '') return fallback;
  const n = Number(value);
  if (!Number.isFinite(n)) return fallback;
  // 0 是合法值：表示不分页（小列表直接铺开，少一排没有意义的页码）
  if (n === 0) return 0;
  return clamp(Math.trunc(n), 1, 1000);
}

function pageCount(total, pageSize) {
  const size = Number(pageSize);
  const rows = Math.max(0, Number(total) || 0);
  if (!Number.isFinite(size) || size <= 0) return 1;
  return Math.max(1, Math.ceil(rows / size));
}

function clampPage(page, pages) {
  const p = Math.trunc(Number(page));
  const max = Math.max(1, Math.trunc(Number(pages)) || 1);
  if (!Number.isFinite(p) || p < 1) return 1;
  return Math.min(p, max);
}

function slicePage(entries, page, pageSize) {
  const size = Number(pageSize);
  if (!Number.isFinite(size) || size <= 0) return entries.slice();
  const start = (clampPage(page, pageCount(entries.length, size)) - 1) * size;
  return entries.slice(start, start + size);
}

/**
 * 页码序列：1 … 4 5 6 … 20
 * @returns {Array<number|'…'>}
 */
function pageSequence(current, pages, max = MAX_PAGE_LINKS) {
  const total = Math.max(1, Math.trunc(pages) || 1);
  const limit = Math.max(3, Math.trunc(max) || MAX_PAGE_LINKS);
  if (total <= limit) return Array.from({ length: total }, (_, i) => i + 1);

  const side = Math.max(1, Math.floor((limit - 3) / 2));
  const wanted = new Set([1, total, current]);
  for (let d = 1; d <= side; d += 1) {
    wanted.add(current - d);
    wanted.add(current + d);
  }
  const sorted = Array.from(wanted).filter((n) => n >= 1 && n <= total).sort((a, b) => a - b);

  const out = [];
  let prev = 0;
  for (const n of sorted) {
    if (prev && n - prev > 1) out.push('…');
    out.push(n);
    prev = n;
  }
  return out;
}

/** 排序比较：空值永远垫底，数字按数值比，中文按拼音序 */
function compareValues(a, b) {
  const aNum = typeof a === 'number' || (typeof a === 'string' && a.trim() !== '' && Number.isFinite(Number(a)));
  const bNum = typeof b === 'number' || (typeof b === 'string' && b.trim() !== '' && Number.isFinite(Number(b)));
  if (aNum && bNum) return Number(a) - Number(b);
  if (typeof a === 'boolean' && typeof b === 'boolean') return (a ? 1 : 0) - (b ? 1 : 0);
  return String(a).localeCompare(String(b), 'zh-Hans-CN', { numeric: true, sensitivity: 'base' });
}

function isEmptyValue(v) {
  return v === null || v === undefined || v === '';
}

function sortEntries(entries, col, dir) {
  if (!col || dir === 'none') return entries;
  const mul = dir === 'descending' ? -1 : 1;
  // 先取值再排序：sortValue 是调用方给的函数，比较器里每比一次调一次
  // 等于 n log n 次副作用调用，行数一多就是性能与正确性双重隐患。
  const decorated = entries.map((entry) => ({
    entry,
    value: typeof col.sortValue === 'function'
      ? col.sortValue(entry.row)
      : entry.row && typeof entry.row === 'object'
        ? entry.row[col.key]
        : entry.row,
  }));
  // Array.prototype.sort 在现代引擎里是稳定的，同值时保持原顺序
  decorated.sort((a, b) => {
    const aEmpty = isEmptyValue(a.value);
    const bEmpty = isEmptyValue(b.value);
    // 空值不参与方向翻转：升序降序都垫底，否则「空」会在降序时冲到最上面
    if (aEmpty || bEmpty) return (aEmpty ? 1 : 0) - (bEmpty ? 1 : 0);
    return mul * compareValues(a.value, b.value);
  });
  return decorated.map((item) => item.entry);
}

function appendContent(target, content) {
  if (content === null || content === undefined || content === false) return target;
  if (Array.isArray(content)) {
    for (const item of content) appendContent(target, item);
    return target;
  }
  if (typeof Node !== 'undefined' && content instanceof Node) {
    target.appendChild(content);
    return target;
  }
  target.appendChild(document.createTextNode(String(content)));
  return target;
}

function normalizeKey(value) {
  if (value === null || value === undefined) return '';
  if (typeof value === 'object') {
    try { return JSON.stringify(value); } catch { return ''; }
  }
  return String(value);
}

/** rowKey 既可以是字段名、函数，也可以缺省（退回行号） */
function makeKeyGetter(rowKey) {
  if (typeof rowKey === 'function') {
    return (row, index) => normalizeKey(rowKey(row, index)) || `row-${index}`;
  }
  if (typeof rowKey === 'string' && rowKey !== '') {
    return (row, index) => {
      const raw = row && typeof row === 'object' ? row[rowKey] : undefined;
      return normalizeKey(raw) || `row-${index}`;
    };
  }
  return (row, index) => {
    const raw = row && typeof row === 'object' ? (row.id ?? row.key ?? row.uuid) : undefined;
    return normalizeKey(raw) || `row-${index}`;
  };
}

function variantClass(variant) {
  return VARIANT_CLASS[String(variant || 'default').toLowerCase()] ?? '';
}

/* ────────────────────────────── 分页 ────────────────────────────── */

/**
 * 渲染分页条（<ul class="pagination">）。
 * 样式来自 components.css §9（.pagination / .page-item / .page-link），
 * 后台在 admin.css §8 里把它压紧一档（.data-grid__pager .page-link）。
 *
 * @param {{
 *   page?: number,                 // 当前页（1 起）
 *   total?: number,                // 总条数
 *   pageSize?: number,             // 每页条数；<=0 视为不分页
 *   totalPages?: number,           // 已知总页数时优先使用
 *   onPage?: (page:number) => void,
 *   onPageSize?: (size:number) => void,
 *   pageSizes?: number[],
 *   label?: string,                // nav 的无障碍名
 *   compact?: boolean,             // 窄容器：少摆几个页码
 *   showEdges?: boolean,           // 额外给「首页 / 末页」按钮
 * }} [options]
 * @returns {HTMLUListElement}
 */
export function renderPagination(options = {}) {
  const opts = options && typeof options === 'object' ? options : {};
  const {
    page = 1,
    total = 0,
    pageSize = DEFAULT_PAGE_SIZE,
    totalPages,
    onPage,
    onPageSize,
    pageSizes = PAGE_SIZE_OPTIONS,
    label = '分页导航',
    compact = false,
    showEdges = false,
  } = opts;

  const size = normalizePageSize(pageSize, DEFAULT_PAGE_SIZE);
  const pages = totalPages !== undefined && totalPages !== null
    ? Math.max(1, Math.trunc(Number(totalPages)) || 1)
    : pageCount(total, size);
  const current = clampPage(page, pages);
  const canGo = typeof onPage === 'function';

  const list = h('ul', { class: 'pagination', 'aria-label': label });

  /** 生成一个页码按钮（含 li 外壳） */
  const pageItem = ({ target, text = '', iconName = '', isCurrent = false, disabled = false, ariaLabel = '' }) => {
    const btn = h('button', {
      class: 'page-link',
      type: 'button',
      'data-page-action': String(target),
      ...(isCurrent ? { 'aria-current': 'page' } : {}),
      ...(disabled ? { disabled: true } : {}),
      ...(ariaLabel ? { 'aria-label': ariaLabel } : {}),
      ...(!ariaLabel && isCurrent ? { 'aria-label': `第 ${target} 页，当前页` } : {}),
    }, [iconName ? icon(iconName, { size: 16 }) : String(text)]);

    btn.addEventListener('click', () => {
      if (disabled || !canGo) return;
      if (target === current) return;
      onPage(target);
    });

    const cls = ['page-item'];
    if (isCurrent) cls.push('is-active');
    if (disabled) cls.push('is-disabled');
    return h('li', { class: cls.join(' ') }, [btn]);
  };

  // 每页条数放在最前面：它属于「视图设置」，不是「翻到第几页」
  if (typeof onPageSize === 'function' && Array.isArray(pageSizes) && pageSizes.length > 0) {
    const select = h('select', { class: 'select', 'aria-label': '每页显示条数' });
    const sizes = Array.from(new Set(pageSizes.map((n) => normalizePageSize(n, 0)).filter((n) => n > 0))).sort((a, b) => a - b);
    for (const option of sizes) {
      select.appendChild(h('option', {
        value: String(option),
        ...(option === size ? { selected: true } : {}),
      }, [String(option)]));
    }
    select.addEventListener('change', () => {
      const next = Number(select.value);
      if (Number.isFinite(next) && next > 0) onPageSize(next);
    });
    list.appendChild(h('li', { class: 'page-item' }, [
      h('label', { class: 'data-grid__pagesize' }, ['每页', select, '条']),
    ]));
  }

  if (pages > 1 || showEdges) {
    if (showEdges) {
      list.appendChild(pageItem({ target: 1, iconName: 'chevron-left', ariaLabel: '首页', disabled: current <= 1 }));
    }
    list.appendChild(pageItem({ target: current - 1, iconName: 'chevron-left', ariaLabel: '上一页', disabled: current <= 1 }));

    const items = pageSequence(current, pages, compact ? 5 : MAX_PAGE_LINKS);
    for (const item of items) {
      if (item === '…') {
        list.appendChild(h('li', { class: 'page-item page-ellipsis', 'aria-hidden': 'true' }, ['…']));
        continue;
      }
      list.appendChild(pageItem({ target: item, text: String(item), isCurrent: item === current }));
    }

    list.appendChild(pageItem({ target: current + 1, iconName: 'chevron-right', ariaLabel: '下一页', disabled: current >= pages }));
    if (showEdges) {
      list.appendChild(pageItem({ target: pages, iconName: 'chevron-right', ariaLabel: '末页', disabled: current >= pages }));
    }
  }

  return list;
}

/* ────────────────────────────── 表格 ────────────────────────────── */

/**
 * 创建一个数据表格。
 *
 * @param {{
 *   columns: Array<{
 *     key: string,                       // 行对象上的字段名，同时作为列标识
 *     title: string,                     // 表头文案
 *     width?: number|string,             // 列宽（px 数字或 '20%' 这类 CSS 值）
 *     align?: 'start'|'center'|'end',
 *     sortable?: boolean,
 *     sortValue?: (row:any) => any,      // 排序取值（默认取 row[key]）
 *     render?: (row:any, ctx:{index:number,rowKey:string,table:Object}) => Node|string|Array,
 *     className?: string,                // 追加到 td
 *     headerClassName?: string,          // 追加到 th
 *   }>,
 *   rows?: any[],
 *   rowKey?: string | ((row:any, index:number) => string|number),
 *   selectable?: boolean,
 *   onRowClick?: (row:any, ctx:{index:number,rowKey:string,event:Event}) => void,
 *   onSelectionChange?: (keys:string[], rows:any[]) => void,
 *   onPageChange?: (page:number) => void,
 *   onPageSizeChange?: (size:number) => void,
 *   onSortChange?: ({key:string|null, dir:string}) => void,
 *   onRetry?: () => void,                // 错误态里的「重试」按钮
 *   isRowDisabled?: (row:any) => boolean,
 *   rowClassName?: (row:any, index:number) => string,
 *   actions?: Array<{                    // 行操作按钮区
 *     icon?: string, label: string|((row:any,index:number)=>string),
 *     onClick?: (row:any, ctx:Object) => any, danger?: boolean,
 *     hidden?: (row:any,index:number)=>boolean, disabled?: (row:any,index:number)=>boolean,
 *   }>,
 *   bulkActions?: Array<{ label:string, variant?:string, icon?:string,
 *     onClick?: (keys:string[], rows:any[], table:Object) => any }>,
 *   emptyText?: string,
 *   emptyDescription?: string,
 *   pageSize?: number,                   // 0 = 不分页
 *   sortKey?: string, sortDir?: 'ascending'|'descending',
 *   title?: string, caption?: string, ariaLabel?: string,
 *   stickyFirst?: boolean,
 *   minWidth?: number|string,            // --dg-min-w
 *   maxHeight?: number|string,           // --dg-max-h
 *   hideFooter?: boolean,
 * }} [config]
 */
export function createTable(config = {}) {
  if (!config || typeof config !== 'object') throw new TypeError('createTable(config): 需要配置对象');
  const columns = normalizeColumns(config.columns);

  const options = {
    selectable: config.selectable === true,
    onRowClick: typeof config.onRowClick === 'function' ? config.onRowClick : null,
    onSelectionChange: typeof config.onSelectionChange === 'function' ? config.onSelectionChange : null,
    onPageChange: typeof config.onPageChange === 'function' ? config.onPageChange : null,
    onPageSizeChange: typeof config.onPageSizeChange === 'function' ? config.onPageSizeChange : null,
    onSortChange: typeof config.onSortChange === 'function' ? config.onSortChange : null,
    onRetry: typeof config.onRetry === 'function' ? config.onRetry : null,
    isRowDisabled: typeof config.isRowDisabled === 'function' ? config.isRowDisabled : null,
    rowClassName: typeof config.rowClassName === 'function' ? config.rowClassName : null,
    actions: normalizeActions(config.actions),
    bulkActions: normalizeBulkActions(config.bulkActions),
    emptyText: typeof config.emptyText === 'string' && config.emptyText.trim() !== '' ? config.emptyText : '暂无数据',
    emptyDescription: typeof config.emptyDescription === 'string' ? config.emptyDescription : '',
    stickyFirst: config.stickyFirst === true,
    hideFooter: config.hideFooter === true,
    title: typeof config.title === 'string' ? config.title : '',
    caption: typeof config.caption === 'string' ? config.caption : '',
    ariaLabel: typeof config.ariaLabel === 'string' ? config.ariaLabel : '',
    minWidth: config.minWidth,
    maxHeight: config.maxHeight,
  };

  const state = {
    columns,
    /** @type {Array<{row:any, key:string, index:number}>} */
    entries: [],
    page: 1,
    pageSize: normalizePageSize(config.pageSize, DEFAULT_PAGE_SIZE),
    sortKey: null,
    sortDir: 'none',
    /** @type {Set<string>} */
    selected: new Set(),
    loading: false,
    /** @type {{message:string, code:string}|null} */
    error: null,
    total: 0,
    pages: 1,
    /** @type {Array<{row:any, key:string, index:number}>} */
    pageEntries: [],
    focusIndex: 0,
  };

  if (typeof config.sortKey === 'string' && columns.some((c) => c.key === config.sortKey && c.sortable)) {
    state.sortKey = config.sortKey;
    state.sortDir = config.sortDir === 'descending' ? 'descending' : 'ascending';
  }

  const keyOf = makeKeyGetter(config.rowKey);
  let destroyed = false;
  let duplicateKeyWarned = false;

  /* ---------- 骨架 ---------- */

  const regionLabel = options.ariaLabel || options.title || '数据表格';

  const root = h('div', {
    class: 'data-grid',
    role: 'region',
    'aria-label': regionLabel,
    'aria-busy': 'false',
  });
  if (options.stickyFirst) root.classList.add('data-grid--sticky-first');
  if (options.minWidth !== undefined && options.minWidth !== null && options.minWidth !== '') {
    root.style.setProperty('--dg-min-w', typeof options.minWidth === 'number' ? `${options.minWidth}px` : String(options.minWidth));
  }
  if (options.maxHeight !== undefined && options.maxHeight !== null && options.maxHeight !== '') {
    root.style.setProperty('--dg-max-h', typeof options.maxHeight === 'number' ? `${options.maxHeight}px` : String(options.maxHeight));
  }

  const titleEl = options.title ? h('h3', { class: 'data-grid__title', text: options.title }) : null;
  const countEl = h('span', { class: 'data-grid__count' });
  const filtersEl = h('div', { class: 'data-grid__filters' });

  const toolbarEl = h('div', { class: 'data-grid__toolbar' });
  if (titleEl) toolbarEl.appendChild(titleEl);
  toolbarEl.appendChild(countEl);
  toolbarEl.appendChild(filtersEl);

  const bulkCountEl = h('span', { class: 'data-grid__bulk-count' });
  const bulkActionsEl = h('div', { class: 'data-grid__bulk-actions' });
  const bulkEl = h('div', { class: 'data-grid__bulk', 'data-visible': 'false' }, [bulkCountEl, bulkActionsEl]);

  const captionEl = h('caption', { class: 'sr-only', text: options.caption || regionLabel });
  const theadEl = h('thead');
  const tbodyEl = h('tbody');
  const tableEl = h('table', { class: 'data-grid__table' }, [captionEl, theadEl, tbodyEl]);
  if (options.selectable) {
    // 只有可多选时才升级成 grid：aria-selected 在 role=grid 的行上才合法
    tableEl.setAttribute('role', 'grid');
    tableEl.setAttribute('aria-multiselectable', 'true');
  }
  const scrollEl = h('div', { class: 'data-grid__scroll' }, [tableEl]);

  const metaEl = h('span', { class: 'data-grid__meta', 'aria-live': 'polite' });
  const pagerEl = h('div', { class: 'data-grid__pager' });
  const footerEl = h('div', { class: 'data-grid__footer' }, [metaEl, pagerEl]);

  root.appendChild(toolbarEl);
  root.appendChild(bulkEl);
  root.appendChild(scrollEl);
  if (!options.hideFooter) root.appendChild(footerEl);

  /* ---------- 表头 ---------- */

  /** @type {Map<string, HTMLElement>} */
  const headCells = new Map();
  const headCheckbox = options.selectable
    ? h('input', { type: 'checkbox', class: 'checkbox', 'aria-label': '全选当前页' })
    : null;

  function buildHead() {
    const tr = h('tr');

    if (options.selectable) {
      tr.appendChild(h('th', { scope: 'col', class: 'data-grid__cell--select' }, [headCheckbox]));
    }

    for (const col of columns) {
      const th = h('th', {
        scope: 'col',
        ...(col.headerClassName ? { class: col.headerClassName } : {}),
      });
      if (col.width !== '' && col.width !== undefined && col.width !== null) {
        th.style.width = typeof col.width === 'number' ? `${col.width}px` : String(col.width);
      }
      if (col.align === 'center') th.style.textAlign = 'center';
      else if (col.align === 'end') th.style.textAlign = 'end';

      if (col.sortable) {
        th.classList.add('is-sortable');
        th.setAttribute('aria-sort', 'none');
        const btn = h('button', {
          class: 'data-grid__sort',
          type: 'button',
          title: `按「${col.title}」排序`,
        }, [col.title]);
        btn.addEventListener('click', () => sortBy(col.key));
        th.appendChild(btn);
      } else {
        th.textContent = col.title;
      }

      headCells.set(col.key, th);
      tr.appendChild(th);
    }

    if (options.actions.length > 0) {
      tr.appendChild(h('th', { scope: 'col', class: 'data-grid__cell--actions' }, ['操作']));
    }

    clear(theadEl);
    theadEl.appendChild(tr);
    syncSortIndicators();
  }

  function syncSortIndicators() {
    for (const col of columns) {
      if (!col.sortable) continue;
      const th = headCells.get(col.key);
      if (!th) continue;
      th.setAttribute('aria-sort', state.sortKey === col.key ? state.sortDir : 'none');
    }
  }

  if (headCheckbox) {
    headCheckbox.addEventListener('change', () => {
      const selectable = state.pageEntries.filter((entry) => !isEntryDisabled(entry));
      if (headCheckbox.checked) for (const entry of selectable) state.selected.add(entry.key);
      else for (const entry of selectable) state.selected.delete(entry.key);
      syncSelectionUI();
      notifySelection();
    });
  }

  /* ---------- 单元格 / 行 ---------- */

  function columnSpan() {
    return columns.length + (options.selectable ? 1 : 0) + (options.actions.length > 0 ? 1 : 0);
  }

  function isEntryDisabled(entry) {
    if (!options.isRowDisabled) return false;
    try {
      return options.isRowDisabled(entry.row) === true;
    } catch (err) {
      tableLog.error('isRowDisabled 回调抛错', err);
      return false;
    }
  }

  function buildCell(col, entry, pageIndex) {
    const cell = h('td', { ...(col.className ? { class: col.className } : {}) });
    if (col.align === 'center') cell.style.textAlign = 'center';
    else if (col.align === 'end') cell.style.textAlign = 'end';

    let content;
    try {
      content = col.render
        ? col.render(entry.row, { index: entry.index, rowKey: entry.key, pageIndex, table: api })
        : entry.row && typeof entry.row === 'object' ? entry.row[col.key] : entry.row;
    } catch (err) {
      // 一列渲染失败不该让整张表白屏：降级成破折号，控制台留完整堆栈
      tableLog.error(`列 "${col.key}" 的 render 抛错`, err);
      content = '—';
      cell.dataset.renderError = 'true';
      cell.title = '该单元格渲染失败，详见控制台';
    }
    appendContent(cell, content);
    return cell;
  }

  function buildActionsCell(entry, pageIndex) {
    const wrap = h('div', { class: 'data-grid__actions' });
    for (const action of options.actions) {
      let hidden = false;
      let disabled = false;
      try {
        if (typeof action.hidden === 'function') hidden = action.hidden(entry.row, entry.index) === true;
        if (typeof action.disabled === 'function') disabled = action.disabled(entry.row, entry.index) === true;
      } catch (err) {
        tableLog.error('行操作的 hidden/disabled 回调抛错', err);
      }
      if (hidden) continue;

      let label = action.label;
      if (typeof label === 'function') {
        try { label = label(entry.row, entry.index); } catch (err) { tableLog.error('行操作的 label 回调抛错', err); label = ''; }
      }
      const text = typeof label === 'string' && label.trim() !== '' ? label.trim() : '操作';

      const btn = h('button', {
        class: `data-grid__action${action.danger ? ' data-grid__action--danger' : ''}`,
        type: 'button',
        'aria-label': text,
        title: text,
        ...(disabled ? { disabled: true } : {}),
      }, [icon(action.icon || 'more-horizontal', { size: 16 })]);

      btn.addEventListener('click', (event) => {
        // 行本身也可点：操作按钮不能顺带把整行打开
        event.stopPropagation();
        if (!action.onClick) return;
        try {
          const out = action.onClick(entry.row, { index: entry.index, rowKey: entry.key, pageIndex, event, table: api });
          if (out && typeof out.then === 'function') {
            out.catch((err) => tableLog.error(`行操作「${text}」失败`, err));
          }
        } catch (err) {
          tableLog.error(`行操作「${text}」失败`, err);
        }
      });

      wrap.appendChild(btn);
    }
    return wrap;
  }

  function buildRow(entry, pageIndex) {
    const disabled = isEntryDisabled(entry);
    const tr = h('tr', { class: 'data-grid__row' });
    tr.dataset.rowKey = entry.key;
    if (disabled) tr.classList.add('is-disabled');
    if (options.onRowClick && !disabled) tr.classList.add('data-grid__row--link');

    if (options.rowClassName) {
      try {
        const extra = options.rowClassName(entry.row, entry.index);
        if (typeof extra === 'string' && extra.trim() !== '') tr.className = `${tr.className} ${extra.trim()}`;
      } catch (err) {
        tableLog.error('rowClassName 回调抛错', err);
      }
    }

    if (options.selectable) {
      const checked = state.selected.has(entry.key);
      tr.setAttribute('aria-selected', checked ? 'true' : 'false');
      if (checked) tr.classList.add('is-selected');

      const box = h('input', {
        type: 'checkbox',
        class: 'checkbox',
        'aria-label': `选择第 ${pageIndex + 1} 行`,
        ...(checked ? { checked: true } : {}),
        ...(disabled ? { disabled: true } : {}),
      });
      box.addEventListener('change', () => toggleSelection(entry.key, box.checked));
      tr.appendChild(h('td', { class: 'data-grid__cell--select' }, [box]));
    }

    for (const col of columns) tr.appendChild(buildCell(col, entry, pageIndex));

    if (options.actions.length > 0) {
      tr.appendChild(h('td', { class: 'data-grid__cell--actions' }, [buildActionsCell(entry, pageIndex)]));
    }

    if (options.onRowClick && !disabled) {
      // roving tabindex：具体谁拿 0 由 applyRowTabindex 决定
      tr.tabIndex = -1;
      tr.addEventListener('click', (event) => {
        if (event.target instanceof Element && event.target.closest(INTERACTIVE_SELECTOR)) return;
        activateRow(entry, pageIndex, event);
      });
    }

    return tr;
  }

  function activateRow(entry, pageIndex, event) {
    if (!options.onRowClick) return;
    try {
      const out = options.onRowClick(entry.row, {
        index: entry.index,
        rowKey: entry.key,
        pageIndex,
        event,
        table: api,
      });
      if (out && typeof out.then === 'function') out.catch((err) => tableLog.error('onRowClick 回调失败', err));
    } catch (err) {
      tableLog.error('onRowClick 回调抛错', err);
    }
  }

  /* ---------- 状态行（空 / 错误 / 骨架） ---------- */

  function stateRow({ tone, title, description, actions = [] }) {
    const isError = tone === 'error';
    const box = h('div', {
      class: 'empty-state empty-state-sm',
      ...(isError ? { role: 'alert' } : {}),
    }, [
      h('span', {
        class: 'empty-state-icon',
        ...(isError ? { style: { color: 'var(--danger-600)' } } : {}),
      }, [icon(isError ? 'alert-triangle' : 'box', { size: 20 })]),
      h('p', { class: 'empty-state-title', text: title }),
      description ? h('p', { class: 'empty-state-desc', text: description }) : null,
      actions.length > 0 ? h('div', { class: 'empty-state-actions' }, actions) : null,
    ]);
    return h('tr', { class: 'data-grid__row data-grid__row--empty' }, [
      h('td', { colspan: String(columnSpan()) }, [box]),
    ]);
  }

  function skeletonRows() {
    const count = clamp(state.pageSize > 0 ? state.pageSize : DEFAULT_PAGE_SIZE, 3, SKELETON_MAX_ROWS);
    const frag = document.createDocumentFragment();
    for (let r = 0; r < count; r += 1) {
      const tr = h('tr', { class: 'data-grid__row', 'aria-hidden': 'true' });
      for (let c = 0; c < columnSpan(); c += 1) {
        tr.appendChild(h('td', {}, [h('div', { class: 'skeleton skeleton-text' })]));
      }
      frag.appendChild(tr);
    }
    return frag;
  }

  function buildErrorRow() {
    const retry = options.onRetry
      ? (() => {
        const btn = h('button', { class: 'btn btn-outline btn-sm', type: 'button' }, [icon('refresh-cw', { size: 16 }), '重试']);
        btn.addEventListener('click', () => {
          try {
            const out = options.onRetry();
            if (out && typeof out.then === 'function') out.catch((err) => tableLog.error('onRetry 回调失败', err));
          } catch (err) {
            tableLog.error('onRetry 回调抛错', err);
          }
        });
        return btn;
      })()
      : null;
    return stateRow({
      tone: 'error',
      title: '加载失败',
      description: state.error ? state.error.message : '未知错误',
      actions: retry ? [retry] : [],
    });
  }

  /* ---------- 渲染 ---------- */

  function renderBody() {
    clear(tbodyEl);

    if (state.error) {
      tbodyEl.appendChild(buildErrorRow());
      return;
    }
    if (state.loading && state.entries.length === 0) {
      tbodyEl.appendChild(skeletonRows());
      return;
    }
    if (state.pageEntries.length === 0) {
      tbodyEl.appendChild(stateRow({
        tone: 'empty',
        title: options.emptyText,
        description: options.emptyDescription,
      }));
      return;
    }

    const frag = document.createDocumentFragment();
    state.pageEntries.forEach((entry, i) => frag.appendChild(buildRow(entry, i)));
    tbodyEl.appendChild(frag);
    applyRowTabindex();
  }

  /** 只让一行进 Tab 序；↑/↓ 之后调用它把 0 挪过去 */
  function applyRowTabindex() {
    const rows = Array.from(tbodyEl.querySelectorAll('tr.data-grid__row[tabindex]'));
    if (rows.length === 0) return;
    const active = clamp(state.focusIndex, 0, rows.length - 1);
    rows.forEach((tr, i) => { tr.tabIndex = i === active ? 0 : -1; });
  }

  function updateCount() {
    if (state.error) {
      countEl.textContent = '加载失败';
      return;
    }
    if (state.loading && state.total === 0) {
      countEl.textContent = '加载中…';
      return;
    }
    countEl.textContent = `共 ${formatCount(state.total)} 条`;
  }

  function updateMeta() {
    const parts = [`第 ${state.page} / ${state.pages} 页`];
    if (state.selected.size > 0) parts.push(`已选 ${formatCount(state.selected.size)} 条`);
    metaEl.textContent = parts.join(' · ');
  }

  function updateBulk() {
    const n = state.selected.size;
    bulkEl.dataset.visible = n > 0 ? 'true' : 'false';
    root.classList.toggle('is-selecting', n > 0);
    bulkCountEl.textContent = `已选 ${formatCount(n)} 条`;
  }

  function updateHeadCheckbox() {
    if (!headCheckbox) return;
    const selectable = state.pageEntries.filter((entry) => !isEntryDisabled(entry));
    const checked = selectable.filter((entry) => state.selected.has(entry.key)).length;
    headCheckbox.disabled = selectable.length === 0;
    headCheckbox.checked = selectable.length > 0 && checked === selectable.length;
    // indeterminate 只能通过属性赋值设置，setAttribute 无效
    headCheckbox.indeterminate = checked > 0 && checked < selectable.length;
  }

  function renderFooter() {
    if (options.hideFooter) return;
    clear(pagerEl);
    // 只有一页时不摆一排没有意义的页码；pageSize=0（不分页）同理
    if (state.pageSize <= 0 || state.pages <= 1) return;
    pagerEl.appendChild(renderPagination({
      page: state.page,
      total: state.total,
      pageSize: state.pageSize,
      totalPages: state.pages,
      pageSizes: PAGE_SIZE_OPTIONS,
      onPage: (next) => setPage(next),
      onPageSize: (size) => setPageSize(size),
      label: `${regionLabel}分页`,
      compact: true,
    }));
  }

  /** 重绘前记住焦点在哪，重绘后还回去 */
  function captureFocus() {
    const active = document.activeElement;
    if (!active || !root.contains(active)) return null;
    if (pagerEl.contains(active) && active.dataset && active.dataset.pageAction) {
      return { type: 'pager', action: active.dataset.pageAction };
    }
    // 页面上的「全选」在表头里，tbody 重建不会动它，但行重排会让用户失去参照
    if (active === headCheckbox) return { type: 'head' };
    const tr = active.closest ? active.closest('tr.data-grid__row') : null;
    if (tr && tbodyEl.contains(tr)) return { type: 'row', key: tr.dataset.rowKey || '' };
    return null;
  }

  function restoreFocus(memory) {
    if (!memory) return;
    if (memory.type === 'head') {
      // 复选框可能因为「当前页没有可选行」而变成 disabled，此时不应强行聚焦
      if (headCheckbox && !headCheckbox.disabled) headCheckbox.focus({ preventScroll: true });
      return;
    }
    if (memory.type === 'pager') {
      const target = Array.from(pagerEl.querySelectorAll('[data-page-action]'))
        .find((el) => el.dataset.pageAction === memory.action);
      if (target) target.focus({ preventScroll: true });
      return;
    }
    if (memory.type === 'row') {
      const rows = Array.from(tbodyEl.querySelectorAll('tr.data-grid__row'));
      const target = rows.find((tr) => tr.dataset.rowKey === memory.key);
      if (!target) return;
      state.focusIndex = rows.indexOf(target);
      if (target.hasAttribute('tabindex')) target.tabIndex = 0;
      target.focus({ preventScroll: true });
    }
  }

  function render() {
    if (destroyed) return;
    const focusMemory = captureFocus();

    const entries = sortEntries(state.entries, currentSortColumn(), state.sortDir);
    state.total = entries.length;
    state.pages = pageCount(state.total, state.pageSize);
    state.page = clampPage(state.page, state.pages);
    state.pageEntries = slicePage(entries, state.page, state.pageSize);

    root.setAttribute('aria-busy', state.loading ? 'true' : 'false');
    root.classList.toggle('is-loading', state.loading);

    syncSortIndicators();
    renderBody();
    updateCount();
    updateMeta();
    updateBulk();
    renderFooter();
    updateHeadCheckbox();
    restoreFocus(focusMemory);
  }

  function currentSortColumn() {
    if (!state.sortKey || state.sortDir === 'none') return null;
    return columns.find((col) => col.key === state.sortKey && col.sortable) || null;
  }

  /* ---------- 选择 ---------- */

  function notifySelection() {
    if (!options.onSelectionChange) return;
    try {
      const keys = Array.from(state.selected);
      const rows = state.entries.filter((entry) => state.selected.has(entry.key)).map((entry) => entry.row);
      options.onSelectionChange(keys, rows);
    } catch (err) {
      tableLog.error('onSelectionChange 回调抛错', err);
    }
  }

  function toggleSelection(key, on) {
    if (on) state.selected.add(key);
    else state.selected.delete(key);
    syncSelectionUI();
    notifySelection();
  }

  /** 只同步选中态，不整表重建：保住复选框的焦点 */
  function syncSelectionUI() {
    if (options.selectable) {
      for (const tr of tbodyEl.querySelectorAll('tr.data-grid__row')) {
        const key = tr.dataset.rowKey || '';
        if (!key) continue;
        const on = state.selected.has(key);
        tr.setAttribute('aria-selected', on ? 'true' : 'false');
        tr.classList.toggle('is-selected', on);
        const box = tr.querySelector('input.checkbox');
        if (box && box.checked !== on) box.checked = on;
      }
    }
    updateHeadCheckbox();
    updateBulk();
    updateMeta();
  }

  /* ---------- 对外方法 ---------- */

  function setRows(rows) {
    const list = Array.isArray(rows) ? rows : [];
    const seen = new Set();
    state.entries = list.map((row, index) => {
      let key = keyOf(row, index);
      if (seen.has(key)) {
        // 重复 key 会让选中集合串行（勾一条选中两条），按行号补后缀并警告一次
        if (!duplicateKeyWarned) {
          tableLog.warn(`rowKey 出现重复值「${key}」，已按行号去重；建议给 rowKey 指定唯一字段`);
          duplicateKeyWarned = true;
        }
        key = `${key}#${index}`;
      }
      seen.add(key);
      return { row, key, index };
    });

    // 清掉已经不在数据里的选中项，避免「已选 3 条」里混着两条已删除的数据
    for (const key of Array.from(state.selected)) {
      if (!seen.has(key)) state.selected.delete(key);
    }
    state.focusIndex = 0;
    render();
    notifySelection();
  }

  function setLoading(loading) {
    state.loading = loading === true;
    render();
  }

  /**
   * 设置错误态。接受字符串、Error，或 admin-api.js 的 { ok:false, message } 结果对象。
   * @param {string|Error|{message?:string, code?:string}|null} err
   */
  function setError(err) {
    // 报错就意味着这一轮加载结束了：不收 loading 会让骨架屏和错误态同时挂着
    state.loading = false;
    if (!err) {
      state.error = null;
    } else if (typeof err === 'string') {
      state.error = { message: err, code: '' };
    } else {
      state.error = {
        message: String(err.message || '加载失败'),
        code: String(err.code || ''),
      };
    }
    render();
  }

  function setPage(page) {
    const next = clampPage(page, state.pages);
    if (next === state.page) return;
    state.page = next;
    state.focusIndex = 0;
    render();
    if (options.onPageChange) {
      try { options.onPageChange(next); } catch (err) { tableLog.error('onPageChange 回调抛错', err); }
    }
  }

  function setPageSize(size) {
    const next = normalizePageSize(size, state.pageSize);
    if (next === state.pageSize) return;
    state.pageSize = next;
    state.page = 1;
    state.focusIndex = 0;
    render();
    if (options.onPageSizeChange) {
      try { options.onPageSizeChange(next); } catch (err) { tableLog.error('onPageSizeChange 回调抛错', err); }
    }
  }

  /**
   * 排序：点表头循环 升序 → 降序 → 无。
   * @param {string} key
   * @param {'none'|'ascending'|'descending'} [dir] 显式指定方向（省略则循环）
   */
  function sortBy(key, dir) {
    const col = columns.find((c) => c.key === key && c.sortable);
    if (!col) return;
    let next = dir;
    if (next === undefined) {
      const current = state.sortKey === key ? state.sortDir : 'none';
      next = SORT_CYCLE[(SORT_CYCLE.indexOf(current) + 1) % SORT_CYCLE.length];
    }
    if (!SORT_CYCLE.includes(next)) next = 'none';

    if (next === 'none') {
      state.sortKey = null;
      state.sortDir = 'none';
    } else {
      state.sortKey = key;
      state.sortDir = next;
    }
    state.page = 1;
    state.focusIndex = 0;
    render();
    if (options.onSortChange) {
      try {
        options.onSortChange({ key: state.sortKey, dir: state.sortDir });
      } catch (err) {
        tableLog.error('onSortChange 回调抛错', err);
      }
    }
  }

  function setSelected(keys) {
    state.selected.clear();
    for (const raw of Array.isArray(keys) ? keys : []) {
      const key = normalizeKey(raw);
      if (key) state.selected.add(key);
    }
    syncSelectionUI();
    notifySelection();
  }

  function clearSelection() {
    if (state.selected.size === 0) return;
    state.selected.clear();
    syncSelectionUI();
    notifySelection();
  }

  function getSelected() {
    return Array.from(state.selected);
  }

  function getSelectedRows() {
    return state.entries.filter((entry) => state.selected.has(entry.key)).map((entry) => entry.row);
  }

  function destroy() {
    destroyed = true;
    clear(tbodyEl);
    clear(pagerEl);
    root.remove();
  }

  const api = {
    el: root,
    toolbar: toolbarEl,
    filters: filtersEl,
    bulk: bulkEl,
    bulkActions: bulkActionsEl,
    footer: footerEl,
    table: tableEl,
    body: tbodyEl,
    setRows,
    getRows: () => state.entries.map((entry) => entry.row),
    setLoading,
    setError,
    setPage,
    setPageSize,
    sortBy,
    setSelected,
    clearSelection,
    getSelected,
    getSelectedRows,
    refresh: render,
    getState: () => ({
      page: state.page,
      pageSize: state.pageSize,
      pages: state.pages,
      total: state.total,
      sortKey: state.sortKey,
      sortDir: state.sortDir,
      selected: Array.from(state.selected),
      loading: state.loading,
      error: state.error ? state.error.message : '',
    }),
    destroy,
  };

  /* ---------- 键盘导航 ---------- */

  tbodyEl.addEventListener('keydown', (event) => {
    // IME 组字期间的按键属于输入法，不要当成表格导航
    if (event.isComposing || event.keyCode === 229) return;

    const target = event.target;
    const tr = target instanceof Element ? target.closest('tr.data-grid__row') : null;
    if (!tr || !tbodyEl.contains(tr)) return;
    // 焦点在行内控件（复选框/操作按钮）上时，方向键应该留给控件本身
    if (target !== tr && target.closest && target.closest(INTERACTIVE_SELECTOR)) return;

    const rows = Array.from(tbodyEl.querySelectorAll('tr.data-grid__row[tabindex]'));
    const index = rows.indexOf(tr);
    if (index < 0) return;
    const entry = state.pageEntries[index];

    const moveTo = (next) => {
      const bounded = clamp(next, 0, rows.length - 1);
      const row = rows[bounded];
      state.focusIndex = bounded;
      rows.forEach((el, i) => { el.tabIndex = i === bounded ? 0 : -1; });
      row.focus({ preventScroll: true });
      if (typeof row.scrollIntoView === 'function') row.scrollIntoView({ block: 'nearest' });
    };

    switch (event.key) {
      case 'ArrowDown':
        event.preventDefault();
        moveTo(index + 1);
        break;
      case 'ArrowUp':
        event.preventDefault();
        moveTo(index - 1);
        break;
      case 'Home':
        event.preventDefault();
        moveTo(0);
        break;
      case 'End':
        event.preventDefault();
        moveTo(rows.length - 1);
        break;
      case 'Enter':
        if (!entry) return;
        event.preventDefault();
        activateRow(entry, index, event);
        break;
      case ' ':
        // 空格：可多选时切换选中，否则等同于回车
        event.preventDefault();
        if (!entry) return;
        if (options.selectable && !isEntryDisabled(entry)) toggleSelection(entry.key, !state.selected.has(entry.key));
        else activateRow(entry, index, event);
        break;
      default:
        break;
    }
  });

  /* ---------- 初始化 ---------- */

  buildHead();
  buildBulkBar();

  function buildBulkBar() {
    for (const action of options.bulkActions) {
      const btn = h('button', {
        class: `btn btn-sm ${variantClass(action.variant)}`.trim(),
        type: 'button',
      }, [action.icon ? icon(action.icon, { size: 16 }) : null, action.label]);

      btn.addEventListener('click', () => {
        if (state.selected.size === 0) return;
        if (!action.onClick) return;
        const keys = Array.from(state.selected);
        const rows = getSelectedRows();
        try {
          const out = action.onClick(keys, rows, api);
          if (out && typeof out.then === 'function') out.catch((err) => tableLog.error(`批量操作「${action.label}」失败`, err));
        } catch (err) {
          tableLog.error(`批量操作「${action.label}」失败`, err);
        }
      });

      bulkActionsEl.appendChild(btn);
    }

    // 可多选时永远给一个「取消选择」：否则没配 bulkActions 的表一旦勾了行，
    // 就只能一行一行点回去，批量条上的计数反而成了负担
    if (options.selectable) {
      const cancel = h('button', { class: 'btn btn-ghost btn-sm', type: 'button' }, ['取消选择']);
      cancel.addEventListener('click', () => clearSelection());
      bulkActionsEl.appendChild(cancel);
    }
  }

  setRows(config.rows);
  return api;
}

/* ────────────────────────────── 配置归一 ────────────────────────────── */

function normalizeColumns(input) {
  if (!Array.isArray(input) || input.length === 0) {
    throw new TypeError('createTable: columns 必须是非空数组');
  }
  const seen = new Set();
  return input.map((col, i) => {
    if (!col || typeof col !== 'object') throw new TypeError(`createTable: columns[${i}] 必须是对象`);
    const key = String(col.key ?? '').trim();
    if (key === '') throw new TypeError(`createTable: columns[${i}] 缺少 key`);
    if (seen.has(key)) throw new TypeError(`createTable: columns 出现重复 key「${key}」`);
    seen.add(key);
    return Object.freeze({
      key,
      title: col.title === undefined || col.title === null ? key : String(col.title),
      width: col.width === undefined || col.width === null ? '' : col.width,
      align: ALIGN_VALUES.has(col.align) ? col.align : 'start',
      sortable: col.sortable === true,
      sortValue: typeof col.sortValue === 'function' ? col.sortValue : null,
      render: typeof col.render === 'function' ? col.render : null,
      className: typeof col.className === 'string' ? col.className : '',
      headerClassName: typeof col.headerClassName === 'string' ? col.headerClassName : '',
    });
  });
}

function normalizeActions(input) {
  if (!Array.isArray(input)) return [];
  return input
    .filter((action) => action && typeof action === 'object')
    .map((action) => ({
      icon: typeof action.icon === 'string' ? action.icon : 'more-horizontal',
      label: action.label === undefined ? '' : action.label,
      onClick: typeof action.onClick === 'function' ? action.onClick : null,
      danger: action.danger === true,
      hidden: typeof action.hidden === 'function' ? action.hidden : null,
      disabled: typeof action.disabled === 'function' ? action.disabled : null,
    }));
}

function normalizeBulkActions(input) {
  if (!Array.isArray(input)) return [];
  return input
    .filter((action) => action && typeof action === 'object' && action.label)
    .map((action) => ({
      label: String(action.label),
      variant: typeof action.variant === 'string' ? action.variant : 'outline',
      icon: typeof action.icon === 'string' ? action.icon : '',
      onClick: typeof action.onClick === 'function' ? action.onClick : null,
    }));
}

export default createTable;
