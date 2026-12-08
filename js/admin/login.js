// @module admin/login
// @depends core/dom,core/log,core/ui,gate/turnstile,admin/auth
//
// 后台登录视图：接管 admin/index.html 里已经写好的登录卡片（#login-shell）。
//
// 为什么接管而不是自建 DOM：
//   HTML 侧已经把结构、文案、图标、aria 关系（label/for、aria-describedby、
//   role="alert"、[data-pwd-icon] 双图标）全部写好，并把这些钩子登记在文件头注释里。
//   再自建一套只会带来两个真相源 —— 改一个类名要改两个地方，迟早对不上。
//   本模块只做「行为」：校验、提交、错误文案、Turnstile 生命周期、焦点管理。
//
// 提交顺序是硬约束，换顺序会直接导致 401 / TURNSTILE_FAILED：
//   1. auth.ensureGateReady() —— /admin/login 需要 X-XINGHE-Key（docs/API.md §4.1「PoW key + turnstileToken 双闸」）
//   2. 指纹                  —— 必须用闸机算出来的那一份，服务端把 key 与指纹绑定，换一份就是 FINGERPRINT_MISMATCH
//   3. Turnstile token       —— 一次性凭证，只能在提交前现取；提交后必须销毁重来
//   4. auth.login()          —— 统一走 admin/auth.js（它会再兜一次闸机与指纹）
//
// 三个刻意的取舍：
//   - 不接管浏览器原生校验：HTML 里故意没写 novalidate（见该文件注释），空提交由浏览器
//     先兜一层，无脚本时也成立；这里的 validate() 是第二道防线（密码长度、纯空格）。
//   - 提交期间禁用输入：/admin/login 是 5 次/5 分钟限流，一次点击必须只产生一次请求。
//   - 阶段文案同时写进按钮与 aria-live 提示行：人机验证可能要用户点一下，
//     只说"登录中"会让人以为卡死。

import { h, setText } from '../core/dom.js';
import { log } from '../core/log.js';
import { spinner, toast } from '../core/ui.js';
import {
  execute as executeTurnstile,
  isEnabled as turnstileEnabled,
  loadTurnstile,
  remove as removeTurnstile,
} from '../gate/turnstile.js';
import { auth } from './auth.js';

const viewLog = log.child('admin/login');

/** 与 docs/API.md §4.1 的密码策略保持一致；后端若更严格，错误仍由服务端返回 */
const MIN_PASSWORD_LENGTH = 6;
/** 人机验证总预算：Turnstile 自身约 300s 过期，90s 足够慢手用户，又不至于让人干等 */
const TURNSTILE_TIMEOUT_MS = 90_000;
/** Turnstile action 只允许 [a-z0-9_-]，且官方限制 32 字符 */
const TURNSTILE_ACTION = 'admin-login';

/** 错误码 → 用户能看懂的一句话。表里没有的 code 才回落到服务端 message。 */
const ERROR_TEXT = Object.freeze({
  UNAUTHORIZED: '用户名或密码错误',
  TURNSTILE_FAILED: '人机验证未通过，请重试',
  TURNSTILE_TIMEOUT: '人机验证超时，请重试',
  TURNSTILE_EXPIRED: '人机验证已过期，请重试',
  TURNSTILE_UNAVAILABLE: '人机验证加载失败，请检查网络后重试',
  TURNSTILE_ABORTED: '人机验证已取消',
  RATE_LIMITED: '尝试过于频繁，请 5 分钟后再试',
  FORBIDDEN: '该账号无权访问后台',
  BAD_REQUEST: '提交的信息不完整，请检查后重试',
  NETWORK: '网络连接失败，请检查网络后重试',
  TIMEOUT: '请求超时，请稍后重试',
  GATE_FAILED: '安全校验未完成，请重试',
  GATE_NOT_READY: '安全校验尚未完成，请稍候重试',
  GATE_DESTROYED: '页面已失效，请刷新后重试',
  POW_FAILED: '安全校验未通过，请重试',
  KEY_EXPIRED: '安全校验已过期，请重试',
  KEY_MISSING: '安全校验已过期，请重试',
  KEY_INVALID: '安全校验已失效，请重试',
  FINGERPRINT_MISMATCH: '浏览器环境发生变化，请重试',
  FINGERPRINT_FAILED: '无法读取浏览器特征，请更换浏览器后重试',
  INTERNAL: '服务器开小差了，请稍后重试',
});

/** 字段 → 错误节点的 id（也用于 aria-describedby） */
const FIELD_ERROR_ID = Object.freeze({
  username: 'admin-username-error',
  password: 'admin-password-error',
});

/* ============================================================================
 * 小工具
 * ========================================================================== */

/** 把任意异常翻译成一句话（优先按 code，不按 message —— 后端随时可能改文案） */
function describeError(err) {
  const code = err && err.code ? String(err.code) : '';
  if (code && ERROR_TEXT[code]) return ERROR_TEXT[code];
  const message = err && err.message ? String(err.message) : '';
  return message || '登录失败，请稍后重试';
}

/* ============================================================================
 * 视图
 * ========================================================================== */

/**
 * 接管登录卡片。
 * @param {{go?: (path: string) => void}} [ctx] go 由 admin-app 注入；缺省时只提示、不跳转
 * @returns {{leave: Function, focus: Function, submit: Function}}
 */
export function mount(ctx = {}) {
  const go = typeof ctx.go === 'function' ? ctx.go : () => { /* 无路由时由调用方负责跳转 */ };

  /* ------------------------------------------------------- 取现成的 DOM */

  const form = document.getElementById('admin-login-form');
  const usernameInput = document.getElementById('admin-username');
  const passwordInput = document.getElementById('admin-password');
  const passwordToggle = document.getElementById('admin-password-toggle');
  const turnstileSlot = document.getElementById('admin-turnstile');
  const errorEl = document.getElementById('admin-login-error');
  const submitButton = document.getElementById('admin-login-submit');
  const submitLabel = submitButton && submitButton.querySelector('[data-role="login-submit-label"]');

  if (!(form instanceof HTMLFormElement)
    || !(usernameInput instanceof HTMLInputElement)
    || !(passwordInput instanceof HTMLInputElement)
    || !(submitButton instanceof HTMLElement)) {
    // 钩子缺失说明 HTML 被改坏了：明确记一条错误，而不是静默什么都不做
    viewLog.error('登录表单钩子缺失（#admin-login-form / #admin-username / #admin-password / #admin-login-submit），登录视图未挂载');
    return { leave() {}, focus() {}, submit: async () => {} };
  }

  let disposed = false;
  let submitting = false;
  /** @type {number|null} 当前 Turnstile widgetId，用于提交后销毁 */
  let widgetId = null;
  /** @type {AbortController|null} 卸载时用来中断"等待人机验证" */
  let turnstileAbort = null;
  /** @type {HTMLElement|null} 阶段提示行（role=status，读屏会念） */
  let stageEl = null;

  /* ------------------------------------------------------- 阶段提示行 */

  function ensureStageLine() {
    if (stageEl && stageEl.isConnected) return stageEl;
    stageEl = h('p', {
      class: 'field-hint',
      'data-role': 'login-stage',
      role: 'status',
      'aria-live': 'polite',
      'aria-atomic': 'true',
      hidden: true,
    });
    if (errorEl && errorEl.parentNode === form) form.insertBefore(stageEl, errorEl);
    else form.insertBefore(stageEl, submitButton);
    return stageEl;
  }

  function setStage(label) {
    setText(submitLabel || submitButton, label || '登录');
    const line = ensureStageLine();
    setText(line, label || '');
    line.hidden = !label;
  }

  /* ------------------------------------------------------------ 错误条 */

  function setFormError(message) {
    if (!errorEl) {
      // HTML 里没有错误容器时退化成 toast，至少用户能看到原因
      if (message) toast(message, { type: 'error', duration: 6000 });
      return;
    }
    setText(errorEl, message || '');
    errorEl.hidden = !message;
  }

  function clearFormError() {
    setFormError('');
  }

  /* ------------------------------------------------------- 字段级校验 */

  function fieldOf(input) {
    return input.closest('.field');
  }

  function fieldErrorNode(input, errorId) {
    const field = fieldOf(input);
    if (!field) return null;
    let node = field.querySelector(`[id="${errorId}"]`);
    if (!node) {
      node = h('p', { class: 'field-error', id: errorId });
      field.appendChild(node);
    }
    return node;
  }

  /** 标记字段错误；aria-describedby 只追加，不覆盖 HTML 里已有的 hint id */
  function setFieldProblem(input, errorId, message) {
    const field = fieldOf(input);
    const node = fieldErrorNode(input, errorId);
    if (field) field.classList.add('is-invalid');
    input.setAttribute('aria-invalid', 'true');
    if (node) setText(node, message);
    const ids = new Set((input.getAttribute('aria-describedby') || '').split(/\s+/).filter(Boolean));
    ids.add(errorId);
    input.setAttribute('aria-describedby', Array.from(ids).join(' '));
  }

  function clearFieldProblem(input, errorId) {
    const field = fieldOf(input);
    if (field) field.classList.remove('is-invalid');
    input.removeAttribute('aria-invalid');
    const node = field ? field.querySelector(`[id="${errorId}"]`) : null;
    if (node) setText(node, '');
    const ids = (input.getAttribute('aria-describedby') || '')
      .split(/\s+/)
      .filter((id) => id && id !== errorId);
    if (ids.length) input.setAttribute('aria-describedby', ids.join(' '));
    else input.removeAttribute('aria-describedby');
  }

  function clearAllFieldProblems() {
    clearFieldProblem(usernameInput, FIELD_ERROR_ID.username);
    clearFieldProblem(passwordInput, FIELD_ERROR_ID.password);
  }

  /** @returns {{field: 'username'|'password', message: string}[]} */
  function validate(values) {
    const problems = [];
    if (!values.username) problems.push({ field: 'username', message: '请输入用户名' });
    if (!values.password) problems.push({ field: 'password', message: '请输入密码' });
    else if (values.password.length < MIN_PASSWORD_LENGTH) {
      problems.push({ field: 'password', message: `密码至少 ${MIN_PASSWORD_LENGTH} 位` });
    } else if (values.password.trim() === '') {
      problems.push({ field: 'password', message: '密码不能只包含空格' });
    }
    return problems;
  }

  /* ------------------------------------------------------------ 提交态 */

  function setBusy(busy) {
    submitting = busy;
    submitButton.disabled = busy;
    if (busy) {
      submitButton.setAttribute('aria-busy', 'true');
      submitButton.classList.add('is-loading');
      form.setAttribute('aria-busy', 'true');
    } else {
      submitButton.removeAttribute('aria-busy');
      submitButton.classList.remove('is-loading');
      form.removeAttribute('aria-busy');
    }
    usernameInput.disabled = busy;
    passwordInput.disabled = busy;
    if (passwordToggle instanceof HTMLButtonElement) passwordToggle.disabled = busy;
  }

  /* -------------------------------------------------------- Turnstile */

  /** 摘掉当前 widget 并清空容器：一次性 token 用过之后绝不能再复用 */
  function resetTurnstile() {
    if (widgetId != null) {
      try {
        removeTurnstile(widgetId);
      } catch (err) {
        viewLog.debug('移除 Turnstile widget 失败（可忽略）', err);
      }
      widgetId = null;
    }
    if (turnstileSlot) turnstileSlot.replaceChildren();
  }

  /**
   * 现取一次性 token。
   * 返回 null 表示"配置层面关掉了人机验证"——此时把决定权交给服务端，
   * 前端绝不因为拿不到 token 就自作主张放行或永久卡死。
   * @returns {Promise<string|null>}
   */
  async function acquireTurnstileToken() {
    if (!turnstileEnabled()) {
      viewLog.info('Turnstile 已在配置中关闭，跳过人机验证');
      return null;
    }
    if (!turnstileSlot) {
      viewLog.warn('缺少 #admin-turnstile 容器，无法进行人机验证');
      return null;
    }
    resetTurnstile();

    // 脚本加载可能从几百毫秒到十几秒（跨洋 + 首次访问）。容器在 :empty 时不占高度，
    // 不给占位的话用户看不到任何变化；按钮上的 is-loading 转圈只能说明"点了"。
    const placeholder = h('span', { 'aria-hidden': 'true' }, [spinner(20)]);
    turnstileSlot.appendChild(placeholder);

    const controller = new AbortController();
    turnstileAbort = controller;
    try {
      await loadTurnstile();
      // 撤掉占位：render() 只会往容器里追加节点，不会替我们清理
      placeholder.remove();
      if (controller.signal.aborted) {
        throw Object.assign(new Error('人机验证已取消'), { code: 'TURNSTILE_ABORTED' });
      }
      return await executeTurnstile(turnstileSlot, {
        action: TURNSTILE_ACTION,
        timeoutMs: TURNSTILE_TIMEOUT_MS,
        signal: controller.signal,
        onWidget: (id) => { widgetId = id; },
      });
    } catch (err) {
      placeholder.remove();
      if (err && err.code === 'TURNSTILE_DISABLED') return null;
      throw err;
    } finally {
      if (turnstileAbort === controller) turnstileAbort = null;
    }
  }

  /* ------------------------------------------------------------ 提交 */

  function focusField(input) {
    if (disposed) return;
    try { input.focus({ preventScroll: false }); } catch { /* 焦点失败不影响可用性 */ }
  }

  function onSuccess() {
    // token 已被服务端消费：销毁 widget，下一次登录必须重新挑战
    resetTurnstile();
    setStage('');
    setFormError('');
    clearFormError();
    // 密码不留在 DOM 里（截图、共享屏幕、浏览器回退都可能把它带出去）
    passwordInput.value = '';
    toast('登录成功，欢迎回来', { type: 'success', duration: 2200 });
    viewLog.info('登录成功，交给外壳切换视图');
    go('/overview');
  }

  function onFailure(err) {
    const code = err && err.code ? String(err.code) : 'INTERNAL';
    const message = describeError(err);
    viewLog.warn(`登录失败：${code} ${(err && err.message) || ''}`);
    setFormError(message);

    // 密码错：清空密码并聚焦，用户名保留（十次里有九次是密码敲错）
    if (code === 'UNAUTHORIZED') {
      passwordInput.value = '';
      requestAnimationFrame(() => focusField(passwordInput));
      return;
    }
    requestAnimationFrame(() => focusField(passwordInput.value ? passwordInput : usernameInput));
  }

  async function submit() {
    if (submitting || disposed) return;

    const values = { username: usernameInput.value.trim(), password: passwordInput.value };
    clearFormError();
    const problems = validate(values);
    if (problems.length > 0) {
      clearAllFieldProblems();
      const inputs = { username: usernameInput, password: passwordInput };
      for (const problem of problems) {
        setFieldProblem(inputs[problem.field], FIELD_ERROR_ID[problem.field], problem.message);
      }
      focusField(inputs[problems[0].field]);
      return;
    }
    clearAllFieldProblems();
    setBusy(true);

    try {
      // 1) 闸机：没有 X-XINGHE-Key，/admin/login 一定被拦
      setStage('正在建立安全通道…');
      await auth.ensureGateReady();
      if (disposed) return;

      // 2) 指纹：必须与 key 绑定的那一份一致
      setStage('正在获取浏览器指纹…');
      const fp = await auth.getFingerprint();
      if (disposed) return;

      // 3) 人机验证：一次性 token。
      //    拿不到 token 时降级为 null 交给服务端裁决，而不是把登录直接判死：
      //    后端未配置 Turnstile Secret 的部署会放行；严格模式会回 TURNSTILE_FAILED，
      //    由 onFailure 提示用户重试（比「点了没反应」清楚得多）。
      setStage('请完成人机验证…');
      let turnstileToken = null;
      try {
        turnstileToken = await acquireTurnstileToken();
      } catch (err) {
        const code = err && err.code;
        if (code === 'TURNSTILE_UNAVAILABLE' || code === 'TURNSTILE_TIMEOUT' || code === 'TURNSTILE_DISABLED') {
          viewLog.warn(`人机验证不可用（${code}），改为由服务端判定本次登录`);
          turnstileToken = null;
        } else {
          throw err;
        }
      }
      if (disposed) return;

      // 4) 提交
      setStage('正在登录…');
      await auth.login({
        username: values.username,
        password: values.password,
        turnstileToken,
        fp,
      });
      if (disposed) return;
      onSuccess();
    } catch (err) {
      if (disposed) return;
      onFailure(err);
    } finally {
      if (!disposed) {
        setBusy(false);
        setStage('');
        // 一次性 token 已被消费（或这一轮根本没走到提交）：摘掉 widget，
        // 下一次点击重新渲染挑战，用户不会误以为"已经验证过了"
        resetTurnstile();
      }
    }
  }

  /* ------------------------------------------------------------ 事件 */

  function onSubmit(event) {
    event.preventDefault();
    void submit();
  }

  function onPasswordToggle() {
    const reveal = passwordInput.type === 'password';
    passwordInput.type = reveal ? 'text' : 'password';
    if (passwordToggle) {
      passwordToggle.setAttribute('aria-pressed', reveal ? 'true' : 'false');
      const label = reveal ? '隐藏密码' : '显示密码';
      passwordToggle.setAttribute('aria-label', label);
      passwordToggle.title = label;
      // HTML 里两个图标同时存在，靠 hidden 互斥（base.css 的 [hidden] 带 !important）
      const showIcon = passwordToggle.querySelector('[data-pwd-icon="show"]');
      const hideIcon = passwordToggle.querySelector('[data-pwd-icon="hide"]');
      if (showIcon) showIcon.hidden = reveal;
      if (hideIcon) hideIcon.hidden = !reveal;
    }
    // 切换后把焦点留在输入框里，用户可以直接继续输入
    passwordInput.focus({ preventScroll: true });
  }

  function onUsernameInput() {
    if (usernameInput.getAttribute('aria-invalid') === 'true') {
      clearFieldProblem(usernameInput, FIELD_ERROR_ID.username);
    }
  }

  function onPasswordInput() {
    if (passwordInput.getAttribute('aria-invalid') === 'true') {
      clearFieldProblem(passwordInput, FIELD_ERROR_ID.password);
    }
  }

  form.addEventListener('submit', onSubmit);
  usernameInput.addEventListener('input', onUsernameInput);
  passwordInput.addEventListener('input', onPasswordInput);
  if (passwordToggle) passwordToggle.addEventListener('click', onPasswordToggle);

  /* ------------------------------------------------------- 生命周期 */

  function focus() {
    if (disposed) return;
    focusField(usernameInput.value ? passwordInput : usernameInput);
  }

  function leave() {
    if (disposed) return;
    disposed = true;
    form.removeEventListener('submit', onSubmit);
    usernameInput.removeEventListener('input', onUsernameInput);
    passwordInput.removeEventListener('input', onPasswordInput);
    if (passwordToggle) passwordToggle.removeEventListener('click', onPasswordToggle);

    if (turnstileAbort) {
      try { turnstileAbort.abort(); } catch { /* 已结束的 controller 直接 abort 无害 */ }
      turnstileAbort = null;
    }
    resetTurnstile();

    // 把本模块加上的东西还原，HTML 回到"未被接管"的样子：
    // 下次 mount 时不会看到上一次的错误文案与禁用态。
    clearFormError();
    clearAllFieldProblems();
    setStage('');
    setBusy(false);
    passwordInput.value = '';
    passwordInput.type = 'password';
    if (passwordToggle) {
      passwordToggle.setAttribute('aria-pressed', 'false');
      passwordToggle.setAttribute('aria-label', '显示密码');
      passwordToggle.title = '显示密码';
      const showIcon = passwordToggle.querySelector('[data-pwd-icon="show"]');
      const hideIcon = passwordToggle.querySelector('[data-pwd-icon="hide"]');
      if (showIcon) showIcon.hidden = false;
      if (hideIcon) hideIcon.hidden = true;
    }
    viewLog.debug('登录视图已卸载');
  }

  // 首帧之后再抢焦点：此时卡片已经完成布局，不会触发滚动
  requestAnimationFrame(focus);

  return { leave, focus, submit, get busy() { return submitting; } };
}

export default { mount };
