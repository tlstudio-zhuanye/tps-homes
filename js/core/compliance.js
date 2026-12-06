// @module core/compliance
// @depends (none)
//
// 页脚/页底的备案信息。
//
// 为什么单独成一个模块：
//   备案号的展示位置有 6 处（首页页脚、状态页页脚、服务页页脚、投影页页脚、
//   用户中心页脚、后台/404 页脚）。如果每处各写一份文案，改起来必然漂移。
//   这里只做两件事：把 /meta 的 compliance 归一化成稳定结构；把容器填成
//   「ICP 备案号 + 公安备案号 + 说明」，两个备案号都链到官方查询页。
//
// 三条约定：
//   1. **不编造备案号**。后端没填就显示中性说明，绝不出现占位号。
//   2. 备案号必须可点击跳官方查询（工信部 / 公安部），这是备案展示的常规要求。
//   3. 只用 textContent 与 createElement 构造，不拼 innerHTML —— 备案号虽然是
//      后台输入，但同样不该拥有注入 HTML 的能力。

/** 默认值：未备案时的中性说明（后端没返回 compliance 时用它） */
export const DEFAULT_COMPLIANCE = Object.freeze({
  international: false,
  icp: '',
  icpUrl: '',
  police: '',
  policeUrl: '',
  text: '本站尚未填写备案信息。',
});

/**
 * 把任意形状的 compliance 归一化成 { icp, icpUrl, police, policeUrl, text }。
 * 只放行 https 链接，避免后台误填 javascript: 之类的地址。
 * @param {Object|null|undefined} input
 * @returns {{international:boolean, icp:string, icpUrl:string, police:string, policeUrl:string, text:string}}
 */
export function normalizeCompliance(input) {
  const src = input && typeof input === 'object' ? input : {};
  const text = (value, max) => (typeof value === 'string' ? value.trim().slice(0, max) : '');
  const link = (value) => {
    const url = text(value, 300);
    return /^https:\/\/[^\s]+$/i.test(url) ? url : '';
  };
  const icp = text(src.icp, 60);
  const police = text(src.policeRecord || src.police, 60);
  return {
    international: src.international === true,
    icp,
    // 后端给了链接就用后端的，否则给官方查询页兜底
    icpUrl: icp ? (link(src.icpUrl) || 'https://beian.miit.gov.cn/') : '',
    police,
    policeUrl: police ? (link(src.policeUrl) || 'https://beian.mps.gov.cn/#/query/webSearch') : '',
    text: text(src.text, 200),
  };
}

/** 是否真的填了备案号 */
export function hasRecord(compliance) {
  const c = normalizeCompliance(compliance);
  return Boolean(c.icp || c.police);
}

/**
 * 生成备案信息的 DOM 片段：说明文字 + ICP 备案号 + 公安备案号。
 * @param {Object} compliance
 * @param {Document} [doc]
 * @returns {Array<Node>}
 */
export function complianceNodes(compliance, doc = typeof document !== 'undefined' ? document : null) {
  if (!doc) return [];
  const c = normalizeCompliance(compliance);
  const nodes = [];

  // 说明文字：填了备案号时通常为空，未填时给中性说明
  if (c.text) {
    const span = doc.createElement('span');
    span.textContent = c.text;
    nodes.push(span);
  }

  const makeLink = (label, href) => {
    const a = doc.createElement('a');
    // 显式 setAttribute 而不是 a.href = …：
    //   · 保留后台配置里的原始地址（属性赋值会被解析成绝对 URL）
    //   · 属性赋值在最小 DOM 打桩里不反射，测试与真实行为会不一致
    a.setAttribute('href', href);
    a.setAttribute('target', '_blank');
    a.setAttribute('rel', 'noopener noreferrer');
    a.textContent = label;
    return a;
  };

  if (c.icp) {
    const a = makeLink(c.icp, c.icpUrl);
    a.setAttribute('data-compliance-icp', '');
    a.title = '工业和信息化部政务服务平台 · ICP/IP 地址/域名信息备案管理系统';
    nodes.push(a);
  }
  if (c.police) {
    const a = makeLink(c.police, c.policeUrl);
    a.setAttribute('data-compliance-police', '');
    a.title = '全国互联网安全管理服务平台 · 公安联网备案信息查询';
    nodes.push(a);
  }

  // 两者都没有也没说明：给一句兜底，避免页脚出现空白行
  if (nodes.length === 0) {
    const span = doc.createElement('span');
    span.textContent = DEFAULT_COMPLIANCE.text;
    nodes.push(span);
  }
  return nodes;
}

/**
 * 把页面里所有带 [data-compliance] 的容器填成当前备案信息。
 * 静态页（404、后台）没有站点模块，靠这个函数统一刷新。
 * @param {Object} compliance
 * @param {ParentNode} [root]
 * @returns {number} 处理过的容器数
 */
export function syncComplianceDom(compliance, root = typeof document !== 'undefined' ? document : null) {
  if (!root || typeof root.querySelectorAll !== 'function') return 0;
  const targets = root.querySelectorAll('[data-compliance]');
  let count = 0;
  for (const el of targets) {
    el.textContent = '';
    for (const node of complianceNodes(compliance)) el.appendChild(node);
    count += 1;
  }
  return count;
}

export default {
  DEFAULT_COMPLIANCE,
  normalizeCompliance,
  hasRecord,
  complianceNodes,
  syncComplianceDom,
};
