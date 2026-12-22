#!/usr/bin/env node
/**
 * Minimal Chrome DevTools Protocol client for the mirrored Edge instance.
 *
 * Usage:
 *   node cdp.mjs pages
 *   node cdp.mjs eval "<js expression>"      (or: node cdp.mjs eval --stdin)
 *   node cdp.mjs goto <url>
 *   node cdp.mjs text [maxChars]
 *
 * Env:
 *   ZHS_PORT   CDP 端口，默认 9222（兼容旧变量名 CDP_PORT）
 *   CDP_MATCH  url substring used to pick the target page (default: zhihuishu)
 *   CDP_PAGE   index into the filtered page list (default: 0)
 *   ZHS_WS_FALLBACK  可选：指向 ws 模块入口（Node < 22 时使用）
 */
const PORT = process.env.ZHS_PORT || process.env.CDP_PORT || '9222';
const BASE = `http://127.0.0.1:${PORT}`;
const WS_FALLBACK = process.env.ZHS_WS_FALLBACK || '';

// Node >= 22 自带全局 WebSocket；旧版 Node 才需要显式提供 ws 模块。
// 这里刻意不写死任何机器上的绝对路径，缺失时直接给出明确指引。
async function getWS() {
  if (globalThis.WebSocket) return globalThis.WebSocket;
  if (!WS_FALLBACK) {
    throw new Error('当前 Node 没有全局 WebSocket（需要 Node >= 22）。请升级 Node，或设置 ZHS_WS_FALLBACK 指向 ws 模块入口。');
  }
  const mod = await import(WS_FALLBACK);
  return mod.WebSocket || mod.default;
}

async function getPages() {
  const res = await fetch(`${BASE}/json/list`);
  const all = await res.json();
  return all.filter((t) => t.type === 'page');
}

function pickPage(pages) {
  const match = process.env.CDP_MATCH || 'zhihuishu';
  const filtered = pages.filter((p) => (p.url || '').includes(match));
  const list = filtered.length ? filtered : pages;
  const idx = Number(process.env.CDP_PAGE || 0);
  const page = list[idx];
  if (!page) throw new Error(`no page target (pages=${pages.length}, filtered=${filtered.length})`);
  return page;
}

class Conn {
  constructor(ws) {
    this.ws = ws;
    this.seq = 0;
    this.pending = new Map();
  }
  static async open(wsUrl) {
    const WS = await getWS();
    const ws = new WS(wsUrl, { maxPayload: 256 * 1024 * 1024 });
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => reject(new Error('websocket open timeout')), 15000);
      ws.onopen = () => { clearTimeout(t); resolve(); };
      ws.onerror = (e) => { clearTimeout(t); reject(new Error('websocket error: ' + (e?.message || e?.error?.message || 'unknown'))); };
    });
    const conn = new Conn(ws);
    ws.onmessage = (ev) => {
      let msg;
      try { msg = JSON.parse(typeof ev.data === 'string' ? ev.data : ev.data.toString()); } catch { return; }
      if (msg.id && conn.pending.has(msg.id)) {
        const { resolve, reject } = conn.pending.get(msg.id);
        conn.pending.delete(msg.id);
        if (msg.error) reject(new Error(JSON.stringify(msg.error)));
        else resolve(msg.result);
      }
    };
    return conn;
  }
  send(method, params = {}, timeoutMs = 60000) {
    const id = ++this.seq;
    return new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        this.pending.delete(id);
        reject(new Error(`CDP timeout: ${method}`));
      }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

async function withConn(fn) {
  const pages = await getPages();
  const page = pickPage(pages);
  const conn = await Conn.open(page.webSocketDebuggerUrl);
  try {
    return await fn(conn, page);
  } finally {
    conn.close();
  }
}

async function evaluate(conn, expression, awaitPromise = true) {
  const r = await conn.send('Runtime.evaluate', {
    expression,
    awaitPromise,
    returnByValue: true,
    userGesture: true,
    allowUnsafeEvalBlockedByCSP: true,
  });
  if (r.exceptionDetails) {
    const d = r.exceptionDetails;
    throw new Error(d.exception?.description || d.text || JSON.stringify(d));
  }
  return r.result.value;
}

async function readStdin() {
  const chunks = [];
  for await (const c of process.stdin) chunks.push(c);
  return Buffer.concat(chunks).toString('utf8');
}

const [cmd, ...rest] = process.argv.slice(2);

try {
  if (cmd === 'pages') {
    const pages = await getPages();
    pages.forEach((p, i) => console.log(`[${i}] ${p.title}\n    ${p.url}`));
    console.log(`total pages: ${pages.length}`);
  } else if (cmd === 'eval') {
    let expr = rest.join(' ');
    if (expr === '--stdin' || expr === '') expr = await readStdin();
    const out = await withConn((conn) => evaluate(conn, expr));
    console.log(typeof out === 'string' ? out : JSON.stringify(out, null, 2));
  } else if (cmd === 'goto') {
    const url = rest[0];
    if (!url) throw new Error('goto requires a url');
    const out = await withConn(async (conn, page) => {
      await conn.send('Page.enable');
      await conn.send('Page.navigate', { url });
      await new Promise((r) => setTimeout(r, 1500));
      return page.url;
    });
    console.log(`navigated (was ${out})`);
  } else if (cmd === 'call') {
    const method = rest[0];
    const params = rest[1] ? JSON.parse(rest[1]) : {};
    if (!method) throw new Error('call requires a CDP method name');
    const out = await withConn((conn) => conn.send(method, params));
    console.log(JSON.stringify(out, null, 2));
  } else if (cmd === 'text') {
    const max = Number(rest[0] || 4000);
    const out = await withConn((conn) =>
      evaluate(conn, `document.body ? document.body.innerText.slice(0, ${max}) : '(no body)'`),
    );
    console.log(out);
  } else {
    console.log('commands: pages | eval <js> | eval --stdin | goto <url> | text [maxChars]');
    process.exitCode = 2;
  }
} catch (err) {
  console.error('ERROR: ' + (err?.message || err));
  process.exitCode = 1;
}
