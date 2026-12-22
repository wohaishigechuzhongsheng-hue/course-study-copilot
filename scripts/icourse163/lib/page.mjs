/**
 * 页面层：登录态启发式、可见文本、通用点击/等待。
 * 重要：icourse163 登录后的 DOM 没有实测样本；这里只使用公开页可确认的少量类名
 * 与“可见元素 + 文案”启发式。所有判断都应视为待实测假设。
 */
import { UserError, sleep, truncate, norm } from './util.mjs';

export async function probeLogin(tab) {
  const dom = await tab.fn(() => {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const visible = (el) => {
      if (!el || !(el instanceof Element)) return false;
      const s = getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    };
    const controls = [...document.querySelectorAll('a,button,[role="button"],input[type="submit"],input[type="button"]')].filter(visible);
    const labels = controls.map((e) => ({
      text: norm(e.innerText || e.value || e.getAttribute('aria-label') || e.title || ''),
      href: e.href || '',
    })).filter((x) => x.text.length > 0 && x.text.length <= 40);
    const loginControls = labels.filter((x) => /^(登录|立即登录|请先登录|登录\s*[/|]\s*注册|免费注册|注册|登录后.+)$/.test(x.text) || /passport\.|login\.icourse163|\/member\/login/i.test(x.href)).map((x) => x.text).slice(0, 8);
    const logoutVisible = labels.some((x) => /^(退出登录|退出账号|退出|注销|安全退出)$/.test(x.text)) || [...document.querySelectorAll('body *')].filter(visible).some((e) => e.children.length === 0 && /^(退出登录|退出账号|安全退出)$/.test(norm(e.textContent)));
    const myCourseVisible = labels.some((x) => /^(我的课程|我的学习|进入学习|我的学堂|学习中心)$/.test(x.text));
    const hasLoginForm = [...document.querySelectorAll('input[type="password"],input[placeholder*="密码"]')].some(visible);
    const pathLogin = /^(passport|login)\./i.test(location.hostname) || /\/(login|signin)(\.htm|\/|$)/i.test(location.pathname);
    return {
      href: location.href, title: document.title, pathLogin, hasLoginForm, logoutVisible, myCourseVisible,
      loginControls, visibility: document.visibilityState, ready: document.readyState, iframes: document.querySelectorAll('iframe').length,
      bodyHint: norm(document.body?.innerText || '').slice(0, 240),
    };
  });
  let cookieNames = [];
  try {
    const c = await tab.conn.send('Network.getAllCookies', {}, 8000);
    cookieNames = (c.cookies || []).filter((x) => /(^|\.)(icourse163\.org|163\.com)$/i.test(String(x.domain || '').replace(/^\./, ''))).map((x) => x.name);
  } catch {
    try {
      const c = await tab.conn.send('Storage.getCookies', {}, 8000);
      cookieNames = (c.cookies || []).map((x) => x.name);
    } catch { /* cookie 只作诊断，不因读不到而失败 */ }
  }
  // 仅看名字，不读取/输出值；这些前缀只是候选，不能证明已登录。
  const authHintCookies = [...new Set(cookieNames.filter((n) => /^(NTES|PASSPORT|STUDY|MOOC|EDU|_ntes|JSESSION|SESSION|LOGIN|UID|DISTINCTID)/i.test(n)))];
  let status = 'uncertain';
  const reasons = [];
  if (dom.pathLogin || dom.hasLoginForm || (dom.loginControls.length > 0 && !dom.logoutVisible && !dom.myCourseVisible)) {
    status = 'logged-out';
    if (dom.pathLogin) reasons.push('当前在登录路径');
    if (dom.hasLoginForm) reasons.push('页面有可见密码/登录表单');
    if (dom.loginControls.length) reasons.push(`可见登录入口：${dom.loginControls.slice(0, 3).join('、')}`);
  } else if (dom.logoutVisible || (dom.myCourseVisible && dom.loginControls.length === 0) || (authHintCookies.length > 0 && dom.loginControls.length === 0 && !dom.hasLoginForm)) {
    status = 'likely-logged-in';
    if (dom.logoutVisible) reasons.push('可见退出登录入口');
    if (dom.myCourseVisible) reasons.push('可见“我的课程/我的学习”入口');
    if (authHintCookies.length && dom.loginControls.length === 0) reasons.push('存在疑似登录 cookie（仅名称启发式）');
  } else {
    reasons.push('没有足够的登录/未登录 DOM 证据');
  }
  return { status, reasons, dom, cookieNames: [...new Set(cookieNames)], authHintCookies, checkedAt: new Date().toISOString(), tested: false };
}

export function loginLabel(status) {
  return status === 'logged-out' ? '未登录（启发式）' : status === 'likely-logged-in' ? '疑似已登录（启发式，未实测）' : '无法确认（启发式）';
}

/** 仅对明确未登录报错；uncertain 允许继续，由后续页面结果决定。 */
export async function guardLogin(tab, ctx, { quiet = false } = {}) {
  const p = await probeLogin(tab);
  if (p.status === 'logged-out') {
    throw new UserError(`检测到未登录：${p.reasons.join('；')}。请在镜像浏览器中由用户手动登录后再运行；适配层不会尝试登录。`, 'NOT_LOGGED_IN');
  }
  if (!quiet && p.status === 'uncertain') ctx?.warn?.('登录态无法确认（DOM 启发式）；继续尝试，若跳转公开页会失败。');
  return p;
}

export async function waitFor(tab, fn, { args = [], accept = Boolean, timeoutMs = 30000, intervalMs = 700, label = 'condition' } = {}) {
  const started = Date.now();
  let last;
  let lastErr;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await tab.fn(fn, ...args);
      if (accept(last)) return last;
    } catch (err) { lastErr = err; }
    await sleep(intervalMs);
  }
  const suffix = lastErr ? `；最后错误：${lastErr.message}` : `；最后结果：${truncate(JSON.stringify(last), 220)}`;
  throw new UserError(`等待超时（${label}, ${timeoutMs}ms）${suffix}`, 'PAGE_TIMEOUT');
}

export async function pageText(tab, max = 16000) {
  const text = await tab.ev('document.body ? document.body.innerText : ""');
  return String(text || '').replace(/\r/g, '').trim().slice(0, max);
}

/**
 * 点击文案匹配的可见按钮/链接。优先短文案与真正的 button；不会点击 disabled。
 * 返回 {clicked, ...}；调用方必须检查 clicked，不可把“尝试点击”当成成功。
 */
export async function clickButton(tab, pattern, { flags = 'i', exclude = '', root = '', maxText = 40 } = {}) {
  return tab.fn(({ pattern, flags, exclude, root, maxText }) => {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const re = new RegExp(pattern, flags);
    const ex = exclude ? new RegExp(exclude, flags) : null;
    const visible = (el) => {
      if (!el || !(el instanceof Element)) return false;
      const s = getComputedStyle(el);
      if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
      const r = el.getBoundingClientRect();
      return r.width > 1 && r.height > 1;
    };
    const scope = root ? document.querySelector(root) : document;
    if (!scope) return { clicked: false, reason: 'root-not-found' };
    const nodes = [...scope.querySelectorAll('button,a,[role="button"],input[type="button"],input[type="submit"],[class*="btn"],[class*="button"],[class*="submit"],[class*="confirm"]')];
    const cands = [];
    for (const el of nodes) {
      if (!visible(el)) continue;
      const text = norm(el.innerText || el.value || el.getAttribute('aria-label') || el.title || '');
      if (!text || text.length > maxText || !re.test(text) || (ex && ex.test(text))) continue;
      const disabled = !!el.disabled || el.getAttribute('aria-disabled') === 'true' || /\b(disabled|is-disabled)\b/i.test(el.className || '');
      if (disabled) continue;
      const tag = el.tagName.toLowerCase();
      const cls = typeof el.className === 'string' ? el.className : '';
      let score = 0;
      if (text === pattern) score += 20;
      if (/^(button|input)$/.test(tag)) score += 8;
      if (/btn|button|submit|confirm/i.test(cls)) score += 4;
      score += Math.max(0, 12 - text.length / 3);
      cands.push({ el, text, tag, cls, score });
    }
    cands.sort((a, b) => b.score - a.score);
    const hit = cands[0];
    if (!hit) return { clicked: false, reason: 'no-visible-match', matches: 0 };
    hit.el.scrollIntoView({ block: 'center', inline: 'center' });
    hit.el.click();
    return { clicked: true, text: hit.text, tag: hit.tag, className: hit.cls.slice(0, 120), matches: cands.length };
  }, { pattern, flags, exclude, root, maxText });
}

export async function clickIfPresent(tab, pattern, opts = {}) {
  try { return await clickButton(tab, pattern, opts); } catch { return { clicked: false, reason: 'evaluate-error' }; }
}

/** 简短记录页面快照，供 report 与排障使用；不写 cookie。 */
export async function snapshot(tab) {
  const s = await tab.fn(() => ({
    href: location.href,
    title: document.title,
    visibility: document.visibilityState,
    ready: document.readyState,
    videos: document.querySelectorAll('video').length,
    iframes: document.querySelectorAll('iframe').length,
    text: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 500),
  }));
  return { ...s, title: norm(s.title) };
}
