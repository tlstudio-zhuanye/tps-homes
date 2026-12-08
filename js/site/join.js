// @module site/join
// @depends core/config,core/dom,core/icons,core/log,core/ui,core/utils
//
// 「加入我们」区块：QQ 群大卡 + 加入服务器说明。
//
// 三条取舍：
//  1. QQ 群用「大卡 + 两个加入按钮」，复制按钮放在 hint 行而不是按钮组里：
//     复制是辅助动作，和"加入"平级会让主次混乱；放在 code 旁边，
//     用户看到的那串字符就是即将被复制的内容，符合直觉。
//  2. 群号可能没有（config 里只有 qm.qq.com 邀请短链），所以复制目标动态降级：
//     有群号复制群号，没有就复制邀请链接，并在按钮文案上如实说明，不假装有群号。
//  3. 两个服共用 config.gameAddress；版本和外置登录地址可以单独配置：
//     这类信息会随开服调整，硬编码在文案里迟早与真实配置脱节。

import { h, clear } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { log } from '../core/log.js';
import { config } from '../core/config.js';
import { copyText } from '../core/utils.js';
import { toast } from '../core/ui.js';

const jLog = log.child('join');

/* ────────────────────────────── 配置 ────────────────────────────── */

/** 服务器参数默认值；部署时可用 window.__XINGHE_CONFIG__.join 覆盖 */
const SERVER_DEFAULTS = Object.freeze({
  javaMin: '1.20.1',
  javaMax: '1.21.6',
  javaRecommended: '1.21.6',
  /** Blessing Skin 的 Yggdrasil 端点约定为 {站点}/api/yggdrasil */
  authlib: 'https://skin.tlstudio.top/api/yggdrasil',
});

function resolveServer() {
  const override = config.join && typeof config.join === 'object' ? config.join : {};
  const merged = { ...SERVER_DEFAULTS, ...override };
  return {
    ...merged,
    address: config.gameAddress,
    skinUrl: merged.skinUrl || config.links.skin || config.skinUrl,
  };
}

/**
 * 归一化一个 QQ 群入口。
 * @param {string} url 邀请链接（qm.qq.com/q/xxx）
 * @param {string} [explicitNumber] 若部署时知道群号，可通过 config 覆盖传进来
 */
function groupInfo(url, explicitNumber) {
  const href = String(url || '').trim();
  const number = String(explicitNumber || '').trim();
  if (number) {
    return { href, display: number, copyValue: number, copyLabel: '复制群号', kind: 'number' };
  }
  // 邀请短链末段是可分享的邀请码，比整条 URL 更适合展示在 hint 行
  const code = (href.match(/\/q\/([A-Za-z0-9_-]+)/) || [])[1] || '';
  return {
    href,
    display: code || href,
    copyValue: href,
    copyLabel: '复制群链接',
    kind: 'link',
  };
}

/* ────────────────────────────── 小工具 ────────────────────────────── */

function externalLink(href, label, className, iconName) {
  return h('a', {
    class: className,
    href,
    target: '_blank',
    rel: 'noopener noreferrer',
  }, [label, icon(iconName || 'external-link', { size: 15 })]);
}

function copyButton(key, label, ariaLabel) {
  return h('button', {
    class: 'btn btn-ghost btn-sm',
    type: 'button',
    'data-copy': key,
    'aria-label': ariaLabel || label,
  }, [icon('copy', { size: 14 }), label]);
}

function hintItem(iconName, children) {
  return h('li', {
    style: {
      display: 'flex',
      alignItems: 'flex-start',
      gap: 'var(--sp-2)',
      lineHeight: 'var(--lh-base)',
    },
  }, [icon(iconName, { size: 15 }), h('span', { style: { minWidth: 0 } }, children)]);
}

/* ────────────────────────────── 卡片 ────────────────────────────── */

/** QQ 卡的正文内容（与卡片外壳分离：原地填充模式要往作者写的卡片里塞这段） */
function buildQqContent(groups) {
  const [first, second] = groups;

  const actions = [];
  if (first && (first.href || first.kind === 'number')) {
    if (first.href) {
      actions.push(externalLink(first.href, '加入 1 群', 'btn btn-primary', 'message-circle'));
    } else {
      actions.push(copyButton('group1', `复制群号 ${first.display}`, `复制群号：${first.display}`));
    }
  }
  if (second && (second.href || second.kind === 'number')) {
    if (second.href) {
      actions.push(externalLink(second.href, '加入 2 群', 'btn btn-outline', 'message-circle'));
    } else {
      actions.push(copyButton('group2', '复制群号', `复制群号：${second.display}`));
    }
  }

  const hint = [];
  groups.forEach((group, index) => {
    // 第一个群已经有主操作按钮（复制群号 / 加入 1 群），hint 只补充第二个群，
    // 否则同一个群号会同时出现「复制群号 1130934610」按钮和一条「群一：… 复制群号」提示。
    if (index === 0) return;
    if (!group || (!group.href && group.kind !== 'number')) return;
    hint.push(h('span', { text: `群${index === 0 ? '一' : '二'}：` }));
    hint.push(h('code', { text: group.display }));
    hint.push(copyButton(`group${index + 1}`, group.copyLabel, `${group.copyLabel}：${group.display}`));
  });

  const body = h('div', { class: 'join-card__body' }, [
    h('span', { class: 'join-card__eyebrow' }, [icon('users', { size: 15 }), '社区 · QQ 群']),
    h('h2', { class: 'join-card__title', text: '加入 QQ 群，找到一起开荒的人' }),
    h('p', {
      class: 'join-card__desc',
      text: '开服公告、临时维护、活动组队与建筑作品征集都在群里发布。遇到进不去服、皮肤不显示、投影预览打不开，直接在群里问，通常几分钟就有人回。',
    }),
    actions.length ? h('div', { class: 'join-card__actions' }, actions) : null,
    hint.length ? h('p', { class: 'join-card__hint' }, hint) : null,
  ].filter(Boolean));
  return body;
}

function buildQqCard(groups) {
  return h('div', { class: 'join-card', 'data-card': 'qq' }, [buildQqContent(groups)]);
}

/** 服务器卡的正文内容 */
function buildServerContent(server) {
  const items = [
    hintItem('log-in', [
      h('span', { text: 'Java 版 ' }),
      h('strong', { text: `${server.javaMin} – ${server.javaMax}` }),
      h('span', { text: `（推荐 ${server.javaRecommended}）` }),
    ]),
    hintItem('cpu', [
      h('span', { text: '运行环境：1.21.x 需要 Java 21，1.20.4 及以下可用 Java 17' }),
    ]),
    hintItem('key-round', [
      h('span', { text: '外置登录：在启动器里添加认证服务器 ' }),
      h('code', { text: server.authlib }),
      h('span', { text: '，用皮肤站账号登录' }),
    ]),
    hintItem('shield-check', [
      h('span', { text: '首次进入前请先到皮肤站注册并创建角色，否则会被白名单拒绝' }),
    ]),
  ];

  const actions = [
    h('button', {
      class: 'btn btn-primary',
      type: 'button',
      'data-copy': 'host',
      'aria-label': `复制服务器地址 ${server.address}`,
    }, [icon('copy', { size: 15 }), '复制服务器地址']),
    externalLink(server.skinUrl, '打开皮肤站', 'btn btn-outline', 'external-link'),
    copyButton('authlib', '复制外置登录地址', `复制外置登录地址 ${server.authlib}`),
  ];

  return h('div', { class: 'join-card__body' }, [
    h('span', { class: 'join-card__eyebrow' }, [icon('server', { size: 15 }), '加入服务器']),
    h('h2', { class: 'join-card__title', id: 'join-title' }, [
      h('span', { text: '使用 ' }),
      h('code', { text: server.address }),
      h('span', { text: ' 进服' }),
    ]),
    h('p', {
      class: 'join-card__desc',
      text: '生存服和创造服共用这个地址。在 Minecraft Java 版的「多人游戏 → 添加服务器」中原样填写，不用另加端口。',
    }),
    h('p', {
      class: 'join-card__desc',
      text: '本站使用外置登录（皮肤站账号），不走 Mojang 正版验证。下面几条按顺序做完就能进服，任何一步卡住都可以在群里贴报错截图。',
    }),
    h('div', { class: 'join-card__actions' }, actions),
    h('ul', {
      class: 'join-card__hint',
      style: {
        flexDirection: 'column',
        alignItems: 'flex-start',
        gap: 'var(--sp-2)',
        margin: 0,
        padding: 0,
        listStyle: 'none',
      },
    }, items),
  ]);
}

function buildServerCard(server) {
  return h('div', { class: 'join-card', 'data-card': 'server' }, [buildServerContent(server)]);
}

/* ────────────────────────────── 挂载点 ────────────────────────────── */

function resolveHost(input) {
  if (input instanceof Element) return input;
  if (typeof input === 'string' && input.trim()) return document.querySelector(input.trim());
  return document.querySelector('[data-role="join"]')
    || document.getElementById('join')
    || document.querySelector('.join-section')
    || null;
}

function createHost() {
  const section = h('section', {
    class: 'join-section',
    id: 'join',
    'data-role': 'join',
  }, [h('div', { class: 'site-inner' })]);
  const mount = document.querySelector('main') || document.body;
  mount.appendChild(section);
  return section;
}

/* ────────────────────────────── 复制 ────────────────────────────── */

async function handleCopy(targets, key, trigger) {
  const target = targets[key];
  if (!target) return;
  let ok = false;
  try {
    ok = await copyText(target.value);
  } catch (e) {
    jLog.warn('复制失败', e);
    ok = false;
  }
  if (ok) {
    toast(`${target.label}已复制：${target.value}`, { type: 'success' });
    // 按钮被重复点击时不要叠第二条成功提示：上面的 toast 自带节流般的叠加上限
    trigger.dataset.copied = 'true';
    setTimeout(() => { delete trigger.dataset.copied; }, 1200);
  } else {
    // 浏览器拒绝写剪贴板（非安全上下文 / 用户拒绝）时给出可操作的退路
    toast('复制失败，请手动选中后复制', { type: 'error' });
  }
}

/* ────────────────────────────── 对外 API ────────────────────────────── */

let active = null;

function destroyActive() {
  if (!active) return;
  try { active.destroy(); } catch (e) { jLog.error('销毁加入区块失败', e); }
  active = null;
}

/**
 * 初始化「加入我们」区块。
 * options 既可以是本模块自己的选项，也可以是 site/app.js 传进来的区块上下文。
 *
 * 首页以 '.join-section' 挂载，也支持调用方直接传入卡片。
 * 这里按根元素的类名分两种模式：
 *   - 根是卡片 → 原地填充：保留 HTML 作者写的卡片外壳与嵌套结构，
 *                按 data-card（缺失时按出现顺序）决定填 QQ 卡还是服务器卡
 *   - 其它     → 整段重建：清空 .site-inner 后写入两张新卡片
 *
 * @param {{root?: Element|string, els?: Element[]}} [options]
 * @returns {{el: HTMLElement, destroy: () => void} | null}
 */
export function initJoin(options = {}) {
  if (typeof document === 'undefined' || !document.body) {
    jLog.error('initJoin 需要在浏览器环境、document.body 存在后调用');
    return null;
  }

  destroyActive();

  const ctxRoot = options && options.root instanceof Element ? options.root : null;
  const rootIsCard = Boolean(ctxRoot && ctxRoot.classList && ctxRoot.classList.contains('join-card'));

  // 原地填充模式不需要（也不该）再建一个区块容器，否则页面会多出一段空 section
  let host = null;
  if (!rootIsCard) {
    host = resolveHost(options.root) || ctxRoot || createHost();
    if (!host) {
      jLog.error('找不到加入区块的挂载点，已跳过渲染');
      return null;
    }
  }

  const server = resolveServer();
  const groups = [
    groupInfo(config.links && config.links.qqGroup, config.links && config.links.qqGroupNumber),
    groupInfo(config.links && config.links.qqGroup2, config.links && config.links.qqGroup2Number),
  ].filter((g) => g.href || g.kind === 'number');

  const targets = {
    host: { value: server.address, label: '服务器地址' },
    authlib: { value: server.authlib, label: '外置登录地址' },
  };
  groups.forEach((group, index) => {
    targets[`group${index + 1}`] = { value: group.copyValue, label: group.copyLabel.replace(/^复制/, '') };
  });

  let scope;
  const cleanups = [];

  if (rootIsCard) {
    // —— 原地填充模式 ——
    const cards = [];
    const seen = new Set();
    const collect = (el) => {
      if (!(el instanceof Element) || seen.has(el) || !el.classList.contains('join-card')) return;
      seen.add(el);
      cards.push(el);
    };
    collect(ctxRoot);
    (Array.isArray(options.els) ? options.els : []).forEach(collect);

    cards.forEach((el, i) => {
      const key = el.dataset.card || '';
      // 没有 data-card 标记时按出现顺序兜底：第一张给 QQ，其余给服务器
      const isQq = key === 'qq' || (key !== 'server' && i === 0);
      const content = isQq ? buildQqContent(groups) : buildServerContent(server);
      const old = el.querySelector('.join-card__body');
      // content 本身就是一个 .join-card__body：整体替换旧的，避免 body 套 body
      if (old) old.replaceWith(content);
      else el.appendChild(content);
    });

    scope = ctxRoot.closest('.join-section') || ctxRoot.parentElement || ctxRoot;
  } else {
    // —— 整段重建模式 ——
    if (!host.classList.contains('join-section') && !host.classList.contains('site-section')) {
      host.classList.add('join-section');
    }
    let inner = host.querySelector('.site-inner');
    if (!inner) {
      inner = h('div', { class: 'site-inner' });
      host.appendChild(inner);
    }
    clear(inner);
    inner.appendChild(buildQqCard(groups));
    inner.appendChild(buildServerCard(server));
    scope = inner;
  }

  const onClick = (event) => {
    const btn = event.target instanceof Element ? event.target.closest('[data-copy]') : null;
    if (!btn || !scope.contains(btn)) return;
    // 复制是异步的：先拦住默认行为，避免按钮在 form 里意外提交
    event.preventDefault();
    handleCopy(targets, btn.dataset.copy, btn);
  };
  scope.addEventListener('click', onClick);
  cleanups.push(() => scope.removeEventListener('click', onClick));

  jLog.debug(`加入区块已渲染（${rootIsCard ? '原地填充' : '整段重建'}），QQ 群入口 ${groups.length} 个`);

  active = {
    el: rootIsCard ? ctxRoot : host,
    destroy() {
      for (const fn of cleanups) {
        try { fn(); } catch (e) { jLog.error('清理加入区块失败', e); }
      }
      cleanups.length = 0;
    },
  };
  return active;
}

export default initJoin;
