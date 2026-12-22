#!/usr/bin/env node
/**
 * 非侵入式诊断：在后台标签页列出某个知识点的资源清单与完成状态。
 * 用途：进度卡在 33%/50%/67% 时，确认到底还差哪个必学资源。
 *
 * 用法：node inspect-kp.mjs "<知识点标题片段>" [--workdir <dir>] [--course <key>] [--port 9222]
 */
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
// 同时接受 --name 与 -name 两种写法
const argOf = (n, d) => {
  const alt = n.startsWith('--') ? n.slice(1) : `-${n}`;
  const i = argv.findIndex((a) => a === n || a === alt);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const titleNeedle = argv[0] && !argv[0].startsWith('--') && !argv[0].startsWith('-') ? argv[0] : '';
const WORKDIR = argOf('--workdir', process.env.ZHS_WORKDIR || path.join(process.cwd(), '.zhs'));
const PORT = Number(argOf('--port', process.env.ZHS_PORT || 9222));
const courseKey = argOf('--course', '');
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

const cfg = JSON.parse(fs.readFileSync(path.join(WORKDIR, 'courses.json'), 'utf8'));
const targets = courseKey ? cfg.courses.filter((c) => c.key === courseKey) : cfg.courses;

let hit = null;
for (const c of targets) {
  const f = path.join(WORKDIR, `state-${c.key}.json`);
  if (!fs.existsSync(f)) continue;
  const state = JSON.parse(fs.readFileSync(f, 'utf8'));
  const e = Object.entries(state).find(([, v]) => (v.title || '').includes(titleNeedle));
  if (e) { hit = { course: c, kid: e[0], info: e[1] }; break; }
}
if (!hit) { console.error('未在 state-*.json 里找到该知识点:', titleNeedle); process.exit(1); }
console.log(`知识点: ${hit.info.title}  kid=${hit.kid}  course=${hit.course.name}`);
console.log(`状态: ${hit.info.status}  进度=${hit.info.progress ?? '-'}%  片段=${hit.info.segment || '-'}`);

class Conn {
  constructor(ws) { this.ws = ws; this.seq = 0; this.pending = new Map(); }
  static async open(wsUrl) {
    let WS = await getWS();
    const ws = new WS(wsUrl, { maxPayload: 64 * 1024 * 1024 });
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('ws timeout')), 10000);
      ws.onopen = () => { clearTimeout(t); res(); };
      ws.onerror = () => { clearTimeout(t); rej(new Error('ws error')); };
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
  send(method, params = {}, timeoutMs = 30000) {
    const id = ++this.seq;
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.pending.delete(id); rej(new Error('timeout ' + method)); }, timeoutMs);
      this.pending.set(id, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const ver = await (await fetch(`${BASE}/json/version`)).json();
const bconn = await Conn.open(ver.webSocketDebuggerUrl);
const { targetId } = await bconn.send('Target.createTarget', { url: 'about:blank', background: true });
await sleep(1500);
const page = (await (await fetch(`${BASE}/json/list`)).json()).find((p) => p.id === targetId);
const conn = await Conn.open(page.webSocketDebuggerUrl);
const ev = async (e) => (await conn.send('Runtime.evaluate', { expression: e, returnByValue: true, userGesture: true, awaitPromise: true })).result.value;

await conn.send('Page.enable');
await conn.send('Page.navigate', {
  url: `https://ai-smart-course-student-pro.zhihuishu.com/learnPage/${hit.course.courseId}/${hit.kid}/${hit.course.catalogId}?catalogActiveTab=personal`,
});
await sleep(12000);

const out = await ev(`(() => {
  const cards = [...document.querySelectorAll('.basic-info-video-card-container')].map((c, i) => {
    const t = (c.innerText || '').replace(/\\s+/g, ' ').trim();
    const sec = c.closest('.resources-section');
    const secHead = sec ? (sec.innerText || '').replace(/\\s+/g, ' ').slice(0, 8) : '';
    return { i, 分组: /选学/.test(secHead) ? '选学' : '必学', 文本: t.slice(0, 52), 已完成: /已完成/.test(t) };
  });
  return { 卡片: cards, 片段: (document.querySelector('.segment-btn') || {}).innerText || null };
})()`);
console.log(JSON.stringify(out, null, 1));
const need = out.卡片.filter((c) => c.分组 === '必学' && !c.已完成);
console.log(need.length ? `\n=> 还差 ${need.length} 个必学资源未完成：${need.map((c) => c.文本).join(' | ')}` : '\n=> 必学资源已全部完成（若进度仍非 100%，属平台记账延迟，下一轮会自动复核）');

try { await bconn.send('Target.closeTarget', { targetId }); } catch { /* ignore */ }
bconn.close(); conn.close();
