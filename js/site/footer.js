// @module site/footer
// @depends core/config,core/dom,core/format,core/icons,core/log,core/store,core/ui
//
// 页脚：品牌 + 四列链接 + 合规声明 + 版权行。
//
// 五条取舍：
//  1. 合规声明只有一个出处（core/compliance.js）：后台「设置 → 站点信息」里
//     填了 ICP / 公安备案号就展示可点击的备案号并链到官方查询页；没填则展示
//     中性说明。任何情况下都不编造备案号，也不留「备案号占位」空位。
//  2. footer-top 的栅格被 site.css 锁成「品牌 + 3 列」（1.6fr + repeat(3,1fr)），
//     所以四组链接拆成 3+1：快速导航、友情链接、社区各占一列，法律并入第 4 列。
//     硬塞第 5 列会换行到品牌下方，改 site.css 又越界，合并是唯一不破坏布局的解法。
//  3. 法律条目用弹层承载正文，而不是链到 /legal/*.html：
//     那些页面不在目录结构里，链过去就是 404。弹层内容是真的条款文本，
//     没有 JS 时链接退化为 href="#"（停在原地），不会把用户送到错误页。
//  4. 版权年份自动计算，并挂一个跨年定时器 —— 标签页开一整夜跨年后也要翻年份，
//     只在初始化时算一次会留下过期年份。
//  5. 底栏右侧与底部给 DEMO 角标留位：角标是 position:fixed 的，
//     用 clamp() 做横向避让 + 底部留白，不写媒体查询也能随视口缩放。
//     角标本身由页面渲染，不在本模块职责内。

import { h } from '../core/dom.js';
import { icon } from '../core/icons.js';
import { log } from '../core/log.js';
import { config } from '../core/config.js';
import { store } from '../core/store.js';
import { statusText } from '../core/format.js';
import { modal } from '../core/ui.js';
import { complianceNodes } from '../core/compliance.js';

const fLog = log.child('footer');

/* ────────────────────────────── 文案 ────────────────────────────── */

// 页脚合规声明不再写死在这里：真正展示什么由 config.compliance 决定
// （后台「设置 → 站点信息」填了 ICP / 公安备案号就展示可点击的备案号；
//  没填就显示中性说明）。渲染逻辑统一在 core/compliance.js。

/**
 * 法律文本。
 * 写短句、写具体：条款类文案越长越没人看，也不该由前端临时拼凑法务意见，
 * 所以这里只覆盖"玩家真正会问到的四件事"。
 */
const LEGAL_DOCS = Object.freeze({
  terms: {
    title: '用户协议',
    paragraphs: [
      '使用本站及本站提供的游戏服务，即表示你同意不利用接口进行自动化抓取、压测或其他影响服务可用性的行为。',
      '游戏角色归创建者所有。但对使用外挂、复制物品、恶意破坏他人建筑等行为，本站保留警告、回档直至封禁的处理权利。',
      '投影预览与状态监测按「现状」提供，不对可用性作出承诺；重要存档请自行留底。',
    ],
  },
  privacy: {
    title: '隐私政策',
    paragraphs: [
      '本站仅在浏览器本地（localStorage）保存主题偏好、公告关闭状态等非敏感设置，这些数据不会上传。',
      '为通过安全闸机，浏览器会计算一份设备指纹并在本地哈希后提交，仅用于校验请求是否来自同一浏览器；该值不包含姓名、手机号等可直接识别身份的信息。',
      '本站不向第三方出售或共享你的数据。服务端访问日志保留不超过 30 天，用于故障排查与滥用追溯。',
    ],
  },
  content: {
    title: '内容规范',
    paragraphs: [
      '投稿的玩家作品须为本人或团队原创；转载或二次创作请在说明中注明原作者与出处。',
      '禁止上传含有政治敏感、色情、暴力或侵犯他人著作权的内容。',
      '违规内容会被下架；重复违规将限制投稿权限，情节严重者一并限制进入服务器。',
    ],
  },
  contact: {
    title: '联系我们',
    paragraphs: [
      '日常沟通请优先在 QQ 群内提问（群入口见页脚「社区」一栏），通常几分钟内会有回应。',
      '举报与申诉：请在群内私聊任意管理员，附上角色名、发生时间与截图。',
      '技术问题与站点缺陷：通过 GitHub 仓库提交 Issue，附上浏览器版本与复现步骤。',
    ],
  },
});

const NAV_LINKS = Object.freeze([
  { label: '首页', href: '/index.html' },
  { label: '服务器特色', href: '/index.html#features' },
  { label: '玩家作品', href: '/index.html#gallery' },
  { label: '服务状态', href: '/status/' },
  { label: '投影预览', href: '/viewer/' },
  { label: '加入我们', href: '/index.html#join' },
]);

const FRIEND_LINKS = Object.freeze([
  { label: '皮肤站', href: (config.links && config.links.skin) || config.skinUrl, external: true },
  { label: '合作 · TLSTUDIO', href: (config.links && config.links.partner) || 'https://tlstudio.top/', external: true },
  { label: '状态中心', href: (config.links && config.links.status) || config.statusUrl, external: true },
  { label: 'Minecraft 官网', href: 'https://www.minecraft.net/zh-hans', external: true },
  { label: 'Lucide 图标', href: 'https://lucide.dev', external: true },
]);

const COMMUNITY_LINKS = Object.freeze([
  { label: 'QQ 群 1130934610', href: (config.links && config.links.qqGroup) || '#join', external: Boolean(config.links && config.links.qqGroup), icon: 'message-circle' },
  { label: '哔哩哔哩', href: config.links && config.links.bilibili, external: true, icon: 'play' },
  { label: '抖音', href: config.links && config.links.douyin, external: true, icon: 'video' },
  { label: 'GitHub', href: config.links && config.links.github, external: true, icon: 'git-branch' },
  { label: '用户中心', href: '/user/' },
]);

const LEGAL_ENTRIES = Object.freeze([
  { key: 'terms', label: '用户协议' },
  { key: 'privacy', label: '隐私政策' },
  { key: 'content', label: '内容规范' },
  { key: 'contact', label: '联系我们' },
]);

const SOCIAL = Object.freeze([
  { label: 'QQ 群 1130934610', href: (config.links && config.links.qqGroup) || '#join', icon: 'message-circle' },
  { label: '哔哩哔哩', href: config.links && config.links.bilibili, icon: 'play' },
  { label: '抖音', href: config.links && config.links.douyin, icon: 'video' },
  { label: 'GitHub', href: config.links && config.links.github, icon: 'git-branch' },
]);

/* ────────────────────────────── 构件 ────────────────────────────── */

function linkNode(link) {
  if (!link || !link.href) return null;
  const attrs = { href: link.href };
  if (link.external) {
    attrs.target = '_blank';
    attrs.rel = 'noopener noreferrer';
  }
  return h('li', {}, [h('a', attrs, [
    link.icon ? icon(link.icon, { size: 14 }) : null,
    h('span', { text: link.label }),
    link.external ? h('span', { class: 'sr-only', text: '（在新窗口打开）' }) : null,
  ].filter(Boolean))]);
}

/** 法律条目：href 只是无 JS 时的兜底，点击一律走弹层 */
function legalNode(entry) {
  const doc = LEGAL_DOCS[entry.key];
  if (!doc) return null;
  return h('li', {}, [h('a', {
    href: '#',
    'data-legal': entry.key,
    'aria-haspopup': 'dialog',
  }, [h('span', { text: entry.label })])]);
}

function column(title, children, id, tag = 'nav') {
  const headingId = `${id}-title`;
  return h(tag, { class: 'footer-col', 'aria-labelledby': headingId }, [
    h('h2', { class: 'footer-col__title', id: headingId, text: title }),
    h('ul', { class: 'footer-links' }, children.filter(Boolean)),
  ]);
}

function buildBrand() {
  const socials = SOCIAL
    .filter((s) => s && s.href)
    .map((s) => h('li', {}, [h('a', {
      class: 'footer-social',
      href: s.href,
      target: '_blank',
      rel: 'noopener noreferrer',
      'aria-label': s.label,
      'data-tooltip': s.label,
    }, [icon(s.icon, { size: 17 })])]));

  const logo = h('img', {
    class: 'footer-brand__logo',
    src: '/assets/img/logo.png',
    alt: '',
    width: 34,
    height: 34,
    loading: 'lazy',
    decoding: 'async',
    'aria-hidden': 'true',
  });
  // 缺图时退化成"首字母色块"，而不是留一个破图占位
  logo.addEventListener('error', () => {
    logo.replaceWith(h('span', {
      class: 'footer-brand__logo',
      'aria-hidden': 'true',
      style: {
        display: 'inline-grid',
        placeItems: 'center',
        backgroundColor: 'var(--brand-600)',
        color: 'var(--gray-0)',
        fontSize: 'var(--fs-lg)',
        fontWeight: 'var(--fw-bold)',
      },
      text: config.siteShort.slice(0, 1),
    }));
  }, { once: true });

  return h('div', { class: 'footer-brand' }, [
    h('a', { class: 'footer-brand__head', href: '/index.html' }, [
      logo,
      h('span', {}, [
        h('span', { text: config.siteName }),
        h('span', {
          style: {
            display: 'block',
            fontSize: 'var(--fs-xs)',
            fontWeight: 'var(--fw-normal)',
            letterSpacing: '0',
            color: 'var(--text-muted)',
          },
          text: config.siteSlogan,
        }),
      ]),
    ]),
    h('p', {
      class: 'footer-brand__desc',
      text: '一个由玩家共同维护的 Minecraft 服务器：Java 版外置登录、在线投影预览与实时状态监测。',
    }),
    h('a', {
      class: 'footer-status',
      href: (config.links && config.links.status) || '/status/',
      'data-status': 'unknown',
      'data-role': 'footer-status',
      'aria-label': '服务状态：未知，点击查看状态页',
    }, [
      h('span', { class: 'footer-status__dot', 'aria-hidden': 'true' }),
      h('span', { 'data-role': 'footer-status-text', text: '服务状态查询中' }),
    ]),
    socials.length ? h('ul', { class: 'footer-socials', 'aria-label': '社交平台' }, socials) : null,
  ].filter(Boolean));
}

/* ────────────────────────────── 状态同步 ────────────────────────────── */

/**
 * 把 store.status 映射到页脚胶囊。
 * 只订阅、不发请求：页脚每页都渲染，它不该成为"多出来的那个轮询者"。
 */
function bindStatus(pill) {
  if (!pill) return () => {};
  const textEl = pill.querySelector('[data-role="footer-status-text"]');

  const render = (summary) => {
    const overall = summary && summary.overall ? summary.overall : 'unknown';
    pill.dataset.status = overall;
    const label = overall === 'unknown'
      ? '服务状态未知'
      : (summary.overallText || statusText(overall));
    if (textEl) textEl.textContent = label;
    pill.setAttribute('aria-label', `服务状态：${label}，点击查看状态页`);
  };

  const existing = store.get('status');
  if (existing) render(existing);

  return store.subscribe('status', render);
}

/* ────────────────────────────── 年份 ────────────────────────────── */

/** setTimeout 上限约 24.8 天，跨年等待必须分片，否则会立刻触发 */
const MAX_TIMER_DELAY = 2 ** 31 - 1;

function scheduleYearRollover(el) {
  const nextYear = new Date(new Date().getFullYear() + 1, 0, 1, 0, 0, 5);
  let timer = 0;

  const tick = () => {
    const year = String(new Date().getFullYear());
    if (el.textContent !== year) el.textContent = year;
    const remain = nextYear.getTime() - Date.now();
    if (remain <= 0) return;
    timer = setTimeout(tick, Math.min(remain, MAX_TIMER_DELAY));
  };

  timer = setTimeout(tick, Math.min(Math.max(0, nextYear.getTime() - Date.now()), MAX_TIMER_DELAY));
  return () => clearTimeout(timer);
}

/* ────────────────────────────── 法律弹层 ────────────────────────────── */

function openLegal(key) {
  const doc = LEGAL_DOCS[key];
  if (!doc) return;
  modal({
    title: doc.title,
    size: 'md',
    body: h('div', {}, doc.paragraphs.map((text) => h('p', {
      style: { margin: '0 0 var(--sp-3)', lineHeight: 'var(--lh-base)', color: 'var(--text-muted)' },
      text,
    }))),
  });
}

/* ────────────────────────────── 主体 ────────────────────────────── */

function buildFooter(yearEl) {
  const top = h('div', { class: 'footer-top' }, [
    buildBrand(),
    column('快速导航', NAV_LINKS.map(linkNode), 'footer-nav'),
    column('友情链接', FRIEND_LINKS.map(linkNode), 'footer-friends'),
    // 第 4 栏：社区 + 法律（栅格只有 4 列，见文件头第 2 条）
    h('div', { class: 'footer-col' }, [
      column('社区', COMMUNITY_LINKS.map(linkNode), 'footer-community'),
      column('法律', LEGAL_ENTRIES.map(legalNode), 'footer-legal', 'div'),
    ]),
  ]);

  const bottom = h('div', {
    class: 'footer-bottom',
    // 横向避让 DEMO 角标：clamp 让窄屏不至于白扔 96px
    style: { paddingInlineEnd: 'clamp(var(--sp-4), 8vw, 96px)' },
  }, [
    h('p', { class: 'footer-copy' }, [
      h('span', { text: '© ' }),
      yearEl,
      h('span', { text: ` ${config.siteName} · 保留所有权利` }),
    ]),
    h('ul', { class: 'footer-legal', 'aria-label': '法律信息' }, [
      h('li', {}, [h('a', { href: '#', 'data-legal': 'terms', 'aria-haspopup': 'dialog', text: '用户协议' })]),
      h('li', {}, [h('a', { href: '#', 'data-legal': 'privacy', 'aria-haspopup': 'dialog', text: '隐私政策' })]),
      h('li', {}, [h('a', { href: '#top', 'data-action': 'to-top', text: '回到顶部' })]),
    ]),
    h('p', { class: 'footer-compliance' }, [
      icon('shield', { size: 14 }),
      // data-compliance：/meta 到手后由 core/config.js 的 applyRemoteSiteLinks 统一改写。
      // 后台填了 ICP / 公安备案号就换成可点击的备案号（链到官方查询页），
      // 没填就保留中性说明——任何情况下都不会出现编造的备案号。
      h('span', { 'data-compliance': '' }, complianceNodes(config.compliance)),
    ]),
  ]);

  const footer = h('footer', {
    class: 'site-footer',
    'data-role': 'site-footer',
    // 纵向避让：角标固定在视口右下，页脚底部留白让它在空白处收尾
    style: { paddingBottom: 'calc(var(--sp-20) + env(safe-area-inset-bottom, 0px))' },
  }, [h('div', { class: 'site-footer__inner' }, [top, bottom])]);

  const unsubscribe = bindStatus(footer.querySelector('[data-role="footer-status"]'));
  return { footer, unsubscribe };
}

/* ────────────────────────────── 对外 API ────────────────────────────── */

let active = null;

function destroyActive() {
  if (!active) return;
  try { active.destroy(); } catch (e) { fLog.error('销毁页脚失败', e); }
  active = null;
}

/**
 * 渲染页脚。
 * @param {{root?: Element|string}} [options]
 *        root 省略时依次找 [data-role="site-footer"] → footer.site-footer → 追加到 body
 * @returns {{el: HTMLElement, destroy: () => void} | null}
 */
export function initFooter(options = {}) {
  if (typeof document === 'undefined' || !document.body) {
    fLog.error('initFooter 需要在浏览器环境、document.body 存在后调用');
    return null;
  }

  destroyActive();

  const explicit = options.root instanceof Element
    ? options.root
    : (typeof options.root === 'string' && options.root.trim() ? document.querySelector(options.root.trim()) : null);
  const existing = explicit
    || document.querySelector('[data-role="site-footer"]')
    || document.querySelector('footer.site-footer');

  const yearEl = h('span', { text: String(new Date().getFullYear()) });
  const { footer, unsubscribe } = buildFooter(yearEl);
  const cancelYear = scheduleYearRollover(yearEl);

  const onClick = (event) => {
    const target = event.target instanceof Element ? event.target.closest('[data-legal], [data-action]') : null;
    if (!target || !footer.contains(target)) return;
    const legalKey = target.dataset.legal;
    if (legalKey) {
      event.preventDefault();
      openLegal(legalKey);
      return;
    }
    if (target.dataset.action === 'to-top') {
      event.preventDefault();
      window.scrollTo({ top: 0, behavior: 'smooth' });
      // 平滑滚动在 reduced-motion 下仍会跳变，把焦点交还文档顶部更稳妥
      const skip = document.querySelector('[data-role="site-nav"] .site-nav__brand, .site-nav__brand');
      if (skip instanceof HTMLElement) skip.focus({ preventScroll: true });
    }
  };
  footer.addEventListener('click', onClick);

  if (existing && existing.isConnected) {
    existing.replaceWith(footer);
  } else {
    document.body.appendChild(footer);
  }

  fLog.debug('页脚已渲染');

  active = {
    el: footer,
    destroy() {
      footer.removeEventListener('click', onClick);
      cancelYear();
      unsubscribe();
      if (footer.isConnected) footer.remove();
    },
  };
  return active;
}

export default initFooter;
