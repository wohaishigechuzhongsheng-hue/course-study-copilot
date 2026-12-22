/**
 * 原生 CDP 客户端（Node >= 22 的 fetch + WebSocket），不引入 npm 依赖。
 * 与 scripts/cdp.mjs、runner.mjs 同思路：/json/list 找 page，Runtime.evaluate 操作 DOM。
 * 只连接显式给出的本机调试端口；不会启动/接管用户日常浏览器，也不会尝试登录。
 */
import { UserError, sleep, VERSION } from './util.mjs';

export class CdpUnavailableError extends UserError {
  constructor(message) {
    super(message, 'CDP_UNAVAILABLE', 1);
    this.name = 'CdpUnavailableError';
  }
}

export const baseUrl = (port) => `http://127.0.0.1:${port}`;

async function fetchJson(url, timeoutMs = 3000) {
  let res;
  try {
    res = await fetch(url, { signal: AbortSignal.timeout(timeoutMs) });
  } catch (err) {
    throw new CdpUnavailableError(`连不上 ${url}：${err?.cause?.code || err?.name || err?.message || err}`);
  }
  if (!res.ok) throw new CdpUnavailableError(`${url} 返回 HTTP ${res.status}`);
  let data;
  try { data = await res.json(); } catch { throw new CdpUnavailableError(`${url} 返回的不是 JSON`); }
  return data;
}

export async function getVersion(port) {
  try {
    return await fetchJson(`${baseUrl(port)}/json/version`, 2500);
  } catch (err) {
    throw new CdpUnavailableError([
      `CDP 端口 ${port} 不可达（${baseUrl(port)}）。`,
      `原因：${err.message}`,
      '请先由用户在一个独立的镜像 Chromium/Edge 实例里手动登录中国大学 MOOC，并让该实例只监听本机调试端口；',
      `本适配层不会尝试登录、不会连接其他浏览器。端口可用 --port 或 ZHS_PORT 指定（当前 ${port}）。`,
    ].join('\n'));
  }
}

export async function listPages(port) {
  const all = await fetchJson(`${baseUrl(port)}/json/list`, 3500);
  if (!Array.isArray(all)) throw new CdpUnavailableError('CDP /json/list 返回格式异常');
  return all.filter((t) => t?.type === 'page' && t.webSocketDebuggerUrl);
}

export class Conn {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString()); } catch { return; }
      if (!msg.id || !this.pending.has(msg.id)) return;
      const { resolve, reject, timer } = this.pending.get(msg.id);
      this.pending.delete(msg.id);
      clearTimeout(timer);
      if (msg.error) reject(new Error(`CDP ${msg.error.message || JSON.stringify(msg.error)}`));
      else resolve(msg.result);
    };
    ws.onclose = () => {
      for (const { reject, timer } of this.pending.values()) {
        clearTimeout(timer);
        reject(new Error('CDP WebSocket 已关闭'));
      }
      this.pending.clear();
    };
  }

  static async open(wsUrl, { timeoutMs = 10000 } = {}) {
    if (Number(process.versions.node.split('.')[0]) < 22 || typeof globalThis.WebSocket !== 'function') {
      throw new UserError(`需要 Node >= 22 的原生 WebSocket 与 fetch；当前 ${process.version}`);
    }
    const ws = new WebSocket(wsUrl);
    await new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }
        reject(new Error('WebSocket 连接超时'));
      }, timeoutMs);
      ws.addEventListener('open', () => { clearTimeout(timer); resolve(); }, { once: true });
      ws.addEventListener('error', () => {
        clearTimeout(timer);
        reject(new Error('WebSocket 连接失败（调试端口可能不是可附加的 page target）'));
      }, { once: true });
    });
    return new Conn(ws);
  }

  send(method, params = {}, timeoutMs = 60000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      if (this.ws.readyState !== 1) { reject(new Error('CDP WebSocket 未处于 OPEN 状态')); return; }
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP 超时：${method}（${timeoutMs}ms）`));
      }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      try { this.ws.send(JSON.stringify({ id, method, params })); }
      catch (err) { clearTimeout(timer); this.pending.delete(id); reject(err); }
    });
  }

  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

const serializeArg = (v) => (v === undefined ? 'undefined' : JSON.stringify(v));

export class Tab {
  constructor(conn, target, { owned = false } = {}) {
    this.conn = conn;
    this.target = target;
    this.targetId = target.id;
    this.owned = owned;
  }

  async ev(expression, { awaitPromise = true, timeoutMs = 60000 } = {}) {
    const r = await this.conn.send('Runtime.evaluate', {
      expression,
      awaitPromise,
      returnByValue: true,
      userGesture: true,
      allowUnsafeEvalBlockedByCSP: true,
    }, timeoutMs);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error('页面脚本错误：' + String(d.exception?.description || d.text || JSON.stringify(d)).slice(0, 500));
    }
    return r.result?.value;
  }

  /** 把 Node 侧真实函数序列化到页面执行；函数必须自包含，不引用 Node 闭包。 */
  fn(fn, ...args) {
    return this.ev(`(${fn.toString()})(${args.map(serializeArg).join(',')})`);
  }

  async goto(url, { settleMs = 1200, timeoutMs = 45000 } = {}) {
    await this.conn.send('Page.enable', {}, 10000).catch(() => {});
    const r = await this.conn.send('Page.navigate', { url }, timeoutMs);
    if (r?.errorText) throw new Error(`导航失败 ${url}：${r.errorText}`);
    const started = Date.now();
    while (Date.now() - started < Math.min(timeoutMs, 20000)) {
      await sleep(250);
      try {
        const state = await this.ev('({ ready: document.readyState, href: location.href })', { timeoutMs: 5000 });
        if (state?.ready === 'complete' || state?.ready === 'interactive') break;
      } catch { /* 导航中执行上下文可能短暂销毁 */ }
    }
    await sleep(settleMs);
  }

  bringToFront() { return this.conn.send('Page.bringToFront', {}, 5000).catch(() => {}); }
  close() { this.conn.close(); }
}

export async function attach(port, target, opts = {}) {
  let conn;
  try { conn = await Conn.open(target.webSocketDebuggerUrl); }
  catch (err) { throw new CdpUnavailableError(`无法附加到页面 ${target.id}：${err.message}`); }
  return new Tab(conn, target, opts);
}

export async function closeTarget(port, targetId) {
  try {
    const ver = await getVersion(port);
    const bconn = await Conn.open(ver.webSocketDebuggerUrl);
    try { await bconn.send('Target.closeTarget', { targetId }, 8000); } finally { bconn.close(); }
  } catch { /* 清理失败不掩盖主错误 */ }
}

export async function createTab(port, { url = 'about:blank', width = 760, height = 560, left = 20, top = 20 } = {}) {
  const ver = await getVersion(port);
  const bconn = await Conn.open(ver.webSocketDebuggerUrl);
  let targetId;
  try {
    ({ targetId } = await bconn.send('Target.createTarget', { url: 'about:blank', newWindow: true }, 15000));
  } finally { bconn.close(); }
  if (!targetId) throw new CdpUnavailableError('CDP 未能创建新的调试标签页');
  let target = null;
  for (let i = 0; i < 40 && !target; i += 1) {
    target = (await listPages(port)).find((p) => p.id === targetId);
    if (!target) await sleep(250);
  }
  if (!target) throw new CdpUnavailableError('新标签页已请求，但在 /json/list 中找不到');
  const tab = await attach(port, target, { owned: true });
  try {
    const { windowId } = await tab.conn.send('Browser.getWindowForTarget', { targetId }, 5000);
    await tab.conn.send('Browser.setWindowBounds', { windowId, bounds: { windowState: 'normal', left, top, width, height } }, 5000);
  } catch { /* 位置不是功能必需 */ }
  if (url && url !== 'about:blank') await tab.goto(url);
  return tab;
}

/** 找到可复用的 icourse163 页面；不会挑登录子域或用户其他网站。 */
export async function findCourseTarget(port, { preferUrl = '', excludeIds = [] } = {}) {
  const pages = await listPages(port);
  const usable = pages.filter((p) => {
    try {
      const u = new URL(p.url || '');
      return /(^|\.)icourse163\.org$/i.test(u.hostname) && !/^(passport|login)\./i.test(u.hostname);
    } catch { return false; }
  });
  if (preferUrl) {
    const exact = usable.find((p) => p.url === preferUrl && !excludeIds.includes(p.id));
    if (exact) return { target: exact, pages };
  }
  const first = usable.find((p) => !excludeIds.includes(p.id));
  return { target: first || null, pages };
}

export async function openCourseTab(port, { url, reuse = true, excludeIds = [], ...bounds } = {}) {
  if (reuse) {
    const { target } = await findCourseTarget(port, { excludeIds });
    if (target) {
      const tab = await attach(port, target);
      if (url) await tab.goto(url);
      return tab;
    }
  }
  return createTab(port, { url, ...bounds });
}

export async function pageSummary(tab) {
  return tab.fn(() => ({
    href: location.href,
    title: document.title,
    ready: document.readyState,
    visibility: document.visibilityState,
    text: (document.body?.innerText || '').replace(/\s+/g, ' ').trim().slice(0, 1200),
    iframes: document.querySelectorAll('iframe').length,
  }));
}

export { VERSION };
