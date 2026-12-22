// 智慧树 v2 公共库：最小 CDP 客户端 + 页面工具。仅依赖 Node >= 22 内置 WebSocket/fetch。
// 说明：v1 的 cdp.mjs / runner.mjs 保持原样可用；v2 新脚本共用这里。
import fs from 'node:fs';
import path from 'node:path';

export const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

export function parseArgv(argv) {
  const positional = [];
  const flags = new Map();
  for (let i = 0; i < argv.length; i += 1) {
    const a = argv[i];
    if (a.startsWith('--')) {
      const key = a.slice(2);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('--')) { flags.set(key, next); i += 1; }
      else flags.set(key, true);
    } else if (a.startsWith('-') && a.length === 2) {
      const key = a.slice(1);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) { flags.set(key, next); i += 1; }
      else flags.set(key, true);
    } else positional.push(a);
  }
  return { positional, flags };
}

export function argOf(flags, name, dflt) {
  const v = flags.get(name);
  return v === undefined || v === true ? dflt : v;
}

export function workdirOf(flags) {
  return path.resolve(argOf(flags, 'workdir', process.env.ZHS_WORKDIR || path.join(process.cwd(), '.zhs')));
}

export function ensureDir(dir) { fs.mkdirSync(dir, { recursive: true }); }

export function readJsonSafe(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try { return JSON.parse(fs.readFileSync(file, 'utf8')); }
  catch (err) {
    const bak = `${file}.corrupt-${Date.now()}`;
    try { fs.renameSync(file, bak); } catch { /* ignore */ }
    console.error(`!! ${path.basename(file)} 解析失败（${err.message}），已备份为 ${path.basename(bak)}，按空状态继续`);
    return fallback;
  }
}

/** 原子写 JSON：先写 tmp 再 rename，避免强杀留下截断文件 */
export function writeJsonAtomic(file, obj) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.tmp-${process.pid}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2));
  fs.renameSync(tmp, file);
}

export function appendJsonl(file, obj) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, JSON.stringify(obj) + '\n');
}

export function stamp() { return new Date().toISOString(); }

/** 通用 CDP 连接（单页） */
export class Cdp {
  constructor(ws, page) { this.ws = ws; this.page = page; this.seq = 0; this.pending = new Map(); this.listeners = new Set(); }

  static async listPages(port) {
    const res = await fetch(`http://127.0.0.1:${port}/json/list`);
    if (!res.ok) throw new Error(`CDP /json/list HTTP ${res.status}`);
    return (await res.json()).filter((t) => t.type === 'page');
  }

  static async version(port) {
    const res = await fetch(`http://127.0.0.1:${port}/json/version`);
    if (!res.ok) throw new Error(`CDP /json/version HTTP ${res.status}`);
    return res.json();
  }

  static async connect(port, pick) {
    let pages;
    try { pages = await Cdp.listPages(port); }
    catch (e) { throw new Error(`CDP ${port} 不可达（${e.message}）。请先启动镜像 Edge：scripts/launch-edge.ps1`); }
    if (!pages.length) throw new Error('CDP 没有可用的 page 目标');
    let page;
    if (typeof pick === 'function') page = pages.find(pick) || pages[0];
    else if (typeof pick === 'string') page = pages.find((p) => (p.url || '').includes(pick)) || pages[0];
    else page = pages[0];
    if (!globalThis.WebSocket) throw new Error('当前 Node 没有全局 WebSocket（需要 Node >= 22）');
    const ws = new WebSocket(page.webSocketDebuggerUrl);
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => { try { ws.close(); } catch { /* ignore */ } reject(new Error('websocket open timeout')); }, 15000);
      ws.onopen = () => { clearTimeout(t); resolve(); };
      ws.onerror = (e) => { clearTimeout(t); reject(new Error('websocket error: ' + (e?.message || 'unknown'))); };
    });
    const c = new Cdp(ws, page);
    ws.onmessage = (ev) => {
      let msg; try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString()); } catch { return; }
      if (msg.id && c.pending.has(msg.id)) {
        const { resolve, reject, timer } = c.pending.get(msg.id);
        c.pending.delete(msg.id); clearTimeout(timer);
        if (msg.error) reject(new Error(JSON.stringify(msg.error))); else resolve(msg.result);
      } else if (msg.method) {
        for (const fn of c.listeners) { try { fn(msg); } catch { /* ignore */ } }
      }
    };
    return c;
  }

  send(method, params = {}, timeoutMs = 60000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => { this.pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, timeoutMs);
      this.pending.set(id, { resolve, reject, timer });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }

  on(fn) { this.listeners.add(fn); return () => this.listeners.delete(fn); }

  async ev(expression, { timeout = 60000, awaitPromise = true } = {}) {
    const r = await this.send('Runtime.evaluate', {
      expression, awaitPromise, returnByValue: true, userGesture: true, allowUnsafeEvalBlockedByCSP: true,
    }, timeout);
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error('page error: ' + (d.exception?.description || d.text || JSON.stringify(d)).slice(0, 400));
    }
    return r.result?.value;
  }

  async goto(url) { await this.send('Page.enable'); await this.send('Page.navigate', { url }); }

  async waitFor(expr, ok, { timeoutMs = 60000, intervalMs = 1000, label = 'condition' } = {}) {
    const started = Date.now();
    let last;
    while (Date.now() - started < timeoutMs) {
      try { last = await this.ev(expr, { timeout: 20000 }); if (ok(last)) return last; }
      catch (e) { last = 'ERR ' + e.message; }
      await sleep(intervalMs);
    }
    throw new Error(`timeout(${label}) last=${JSON.stringify(last)?.slice(0, 200)}`);
  }

  /** 监听一次指定 URL 子串的网络响应体；返回 { promise } */
  captureResponse(urlPart, timeoutMs = 30000) {
    const self = this;
    const promise = new Promise((resolve, reject) => {
      let done = false;
      let off = () => {};
      const timer = setTimeout(() => { if (done) return; done = true; off(); reject(new Error('capture timeout: ' + urlPart)); }, timeoutMs);
      const matched = new Map(); // requestId -> url
      off = self.on(async (msg) => {
        if (done) return;
        if (msg.method === 'Network.responseReceived') {
          const resp = msg.params.response;
          // 同一个 URL 可能先收到一条 mimeType 为空的响应（预检/中间层），它没有可读响应体，跳过。
          if (String(resp.url || '').includes(urlPart) && /json|text/i.test(String(resp.mimeType || ''))) matched.set(msg.params.requestId, resp);
          return;
        }
        if (msg.method === 'Network.loadingFinished' && matched.has(msg.params.requestId)) {
          const resp = matched.get(msg.params.requestId);
          let lastErr;
          for (let i = 0; i < 3; i += 1) {
            try {
              const body = await self.send('Network.getResponseBody', { requestId: msg.params.requestId }, 15000);
              let text = body.body || '';
              if (body.base64Encoded) text = Buffer.from(text, 'base64').toString('utf8');
              if (!done) { done = true; clearTimeout(timer); off(); resolve({ url: resp.url, status: resp.status, text }); }
              return;
            } catch (e) { lastErr = e; await sleep(200); }
          }
          matched.delete(msg.params.requestId);
          void lastErr;
        }
      });
    });
    return { promise };
  }

  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

export async function openPage(port, pick) { return Cdp.connect(port, pick); }

/** 把文本按换行/空白压成单行，便于日志 */
export function oneLine(s) { return String(s || '').replace(/\s+/g, ' ').trim(); }

export function die(msg, code = 1) { console.error(msg); process.exit(code); }
