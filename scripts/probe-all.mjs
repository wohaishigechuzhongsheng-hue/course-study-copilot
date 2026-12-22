#!/usr/bin/env node
/** 并行探测所有标签页的播放器状态（端口读 ZHS_PORT，默认 9222） */
const PORT = process.env.ZHS_PORT || 9222;
const BASE = `http://127.0.0.1:${PORT}`;
const WS_FALLBACK = process.env.ZHS_WS_FALLBACK || '';

// Node >= 22 自带全局 WebSocket；旧版 Node 才需要显式提供 ws 模块（不写死任何机器路径）
async function getWS() {
  if (globalThis.WebSocket) return globalThis.WebSocket;
  if (!WS_FALLBACK) {
    throw new Error('当前 Node 没有全局 WebSocket（需要 Node >= 22）。请升级 Node，或设置 ZHS_WS_FALLBACK 指向 ws 模块入口。');
  }
  const mod = await import(WS_FALLBACK);
  return mod.WebSocket || mod.default;
}

const PROBE = `(() => {
  const v = document.querySelector('video');
  const cards = [...document.querySelectorAll('.basic-info-video-card-container')].map(c => {
    const t = (c.innerText || '').replace(/\\s+/g, ' ').trim();
    return t.slice(0, 30) + (/已完成/.test(t) ? ' [done]' : '');
  });
  const seg = document.querySelector('.segment-btn');
  return {
    // 去掉 query/hash：URL 里可能带课程参数甚至身份信息，终端输出不该照抄
    href: location.href.replace('https://ai-smart-course-student-pro.zhihuishu.com', '').split(/[?#]/)[0],
    drawer: !!document.querySelector('.el-drawer.drawer-preview, .el-drawer.big-laywer'),
    seg: seg ? seg.innerText.trim() : null,
    video: v ? { t: Math.round(v.currentTime), dur: Math.round(v.duration || 0), ready: v.readyState, paused: v.paused, rate: v.playbackRate, muted: v.muted, src: (v.currentSrc || '').slice(-28) } : null,
    cards,
  };
})()`;

class Conn {
  constructor(ws) { this.ws = ws; this.seq = 0; this.pending = new Map(); }
  static async open(wsUrl) {
    let WS = await getWS();
    const ws = new WS(wsUrl, { maxPayload: 64 * 1024 * 1024 });
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('ws timeout')), 10000);
      ws.onopen = () => { clearTimeout(t); res(); };
      ws.onerror = (e) => { clearTimeout(t); rej(new Error('ws error')); };
    });
    const c = new Conn(ws);
    ws.onmessage = (ev) => {
      let m; try { m = JSON.parse(ev.data); } catch { return; }
      if (m.id && c.pending.has(m.id)) {
        const { res, rej } = c.pending.get(m.id); c.pending.delete(m.id);
        m.error ? rej(new Error(JSON.stringify(m.error))) : res(m.result);
      }
    };
    return c;
  }
  send(method, params = {}, timeoutMs = 15000) {
    const id = ++this.seq;
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.pending.delete(id); rej(new Error('timeout ' + method)); }, timeoutMs);
      this.pending.set(id, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

const pages = (await (await fetch(`${BASE}/json/list`)).json()).filter((t) => t.type === 'page');
console.log(`pages: ${pages.length}\n`);
for (const [i, p] of pages.entries()) {
  let out;
  try {
    const c = await Conn.open(p.webSocketDebuggerUrl);
    const r = await c.send('Runtime.evaluate', { expression: PROBE, returnByValue: true, userGesture: true });
    out = r.result?.value ?? r.exceptionDetails;
    c.close();
  } catch (e) { out = 'ERR ' + e.message; }
  console.log(`--- [${i}] ${p.title} ---`);
  console.log(JSON.stringify(out, null, 1));
  console.log('');
}
