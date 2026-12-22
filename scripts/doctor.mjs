#!/usr/bin/env node
/**
 * 环境自检：跑推进器之前先确认「CDP / 登录态 / 窗口可见性 / 课程配置」四项就绪。
 * 用法：node doctor.mjs [--workdir <dir>] [--port 9222]
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const argv = process.argv.slice(2);
// 同时接受 --name 与 -name 两种写法
const argOf = (n, d) => {
  const alt = n.startsWith('--') ? n.slice(1) : `-${n}`;
  const i = argv.findIndex((a) => a === n || a === alt);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const PORT = Number(argOf('--port', process.env.ZHS_PORT || 9222));
const WORKDIR = argOf('--workdir', process.env.ZHS_WORKDIR || path.join(process.cwd(), '.zhs'));
const BASE = `http://127.0.0.1:${PORT}`;
// skill 根目录：待办提示一律输出绝对路径，避免用户从别的目录照做时报"找不到文件"
const SKILL_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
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

class Conn {
  constructor(ws) { this.ws = ws; this.seq = 0; this.pending = new Map(); }
  static async open(wsUrl) {
    let WS = await getWS();
    const ws = new WS(wsUrl, { maxPayload: 64 * 1024 * 1024 });
    await new Promise((res, rej) => {
      const t = setTimeout(() => rej(new Error('ws timeout')), 8000);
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
  send(method, params = {}, timeoutMs = 20000) {
    const id = ++this.seq;
    return new Promise((res, rej) => {
      const t = setTimeout(() => { this.pending.delete(id); rej(new Error('timeout ' + method)); }, timeoutMs);
      this.pending.set(id, { res: (v) => { clearTimeout(t); res(v); }, rej: (e) => { clearTimeout(t); rej(e); } });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

const ok = (s) => `  ✅ ${s}`;
const bad = (s) => `  ❌ ${s}`;
const warn = (s) => `  ⚠️  ${s}`;
const todo = [];

console.log('=== 智慧树自动化 · 环境自检 ===');

// 1) CDP
let ver = null;
try { ver = await (await fetch(`${BASE}/json/version`)).json(); } catch { /* down */ }
if (ver) console.log(ok(`CDP ${PORT} 可用：${ver.Browser}`));
else {
  console.log(bad(`CDP ${PORT} 不可达`));
  todo.push(`启动镜像浏览器：pwsh -NoProfile -File "${path.join(SKILL_ROOT, 'scripts', 'launch-edge.ps1')}"`);
}

// 2) 页面与可见性
if (ver) {
  const pages = (await (await fetch(`${BASE}/json/list`)).json()).filter((t) => t.type === 'page');
  console.log(`  页面数：${pages.length}`);
  let hiddenCount = 0;
  for (const [i, p] of pages.entries()) {
    try {
      const c = await Conn.open(p.webSocketDebuggerUrl);
      const r = await c.send('Runtime.evaluate', {
        expression: '({ vis: document.visibilityState, focus: document.hasFocus(), v: !!document.querySelector("video"), playing: (()=>{const v=document.querySelector("video");return v?!v.paused:null})() })',
        returnByValue: true,
      });
      const v = r.result.value;
      if (v.vis !== 'visible') hiddenCount += 1;
      console.log(`    [${i}] vis=${v.vis} focus=${v.focus} video=${v.v} playing=${v.playing} ${p.url.slice(-46)}`);
      c.close();
    } catch { console.log(`    [${i}] 无法连接`); }
  }
  if (pages.length && hiddenCount === pages.length) {
    console.log(warn('所有页面都是 hidden —— 进度将不会被计分'));
    todo.push(`把窗口置顶：pwsh -NoProfile -File "${path.join(SKILL_ROOT, 'scripts', 'windows-topmost.ps1')}"`);
  } else if (hiddenCount) {
    console.log(warn(`${hiddenCount} 个页面处于 hidden`));
    todo.push(`把窗口置顶：pwsh -NoProfile -File "${path.join(SKILL_ROOT, 'scripts', 'windows-topmost.ps1')}"`);
  }
}

// 3) 登录态
if (ver) {
  try {
    const bconn = await Conn.open(ver.webSocketDebuggerUrl);
    const { targetId } = await bconn.send('Target.createTarget', { url: 'about:blank' });
    await new Promise((r) => setTimeout(r, 1200));
    const page = (await (await fetch(`${BASE}/json/list`)).json()).find((p) => p.id === targetId);
    const c = await Conn.open(page.webSocketDebuggerUrl);
    await c.send('Page.enable');
    await c.send('Page.navigate', { url: 'https://ai-smart-course-student-pro.zhihuishu.com/mySpace' });
    await new Promise((r) => setTimeout(r, 9000));
    // 只取 href：**不要**把页面正文打到终端（可能含账号名等个人信息）
    const r = await c.send('Runtime.evaluate', { expression: 'location.href', returnByValue: true });
    const href = String(r.result.value || '');
    if (href.includes('login')) {
      console.log(bad('未登录（跳转到登录页）'));
      todo.push('在镜像浏览器窗口里手动登录一次智慧树（微信扫码最快），登录态会保存在该 profile 里');
    } else {
      console.log(ok('已登录（已进入学习空间）'));
    }
    c.close();
    await bconn.send('Target.closeTarget', { targetId });
    bconn.close();
  } catch (e) { console.log(warn('登录态检查失败：' + e.message)); }
}

// 4) 课程配置
const coursesFile = path.join(WORKDIR, 'courses.json');
if (fs.existsSync(coursesFile)) {
  const cfg = JSON.parse(fs.readFileSync(coursesFile, 'utf8'));
  console.log(ok(`courses.json 存在，${cfg.courses.length} 门课程：${cfg.courses.map((c) => c.name).join('、')}`));
} else {
  console.log(warn(`未找到 ${coursesFile}`));
  todo.push(`生成课程配置：node "${path.join(SKILL_ROOT, 'scripts', 'scan-courses.mjs')}" --workdir "${WORKDIR}"（或照 ${path.join(SKILL_ROOT, 'config', 'courses.example.json')} 手填）`);
}

// 5) 运行数据
for (const f of fs.existsSync(WORKDIR) ? fs.readdirSync(WORKDIR) : []) {
  if (/^state-.*\.json$/.test(f)) {
    const s = JSON.parse(fs.readFileSync(path.join(WORKDIR, f), 'utf8'));
    const v = Object.values(s);
    console.log(`  ${f}: 共 ${v.length}，已完成 ${v.filter((x) => x.status === 'done').length}，` +
      `异常 ${v.filter((x) => ['error', 'partial', 'needs-attention'].includes(x.status)).length}`);
  }
}

console.log('\n=== 结论 ===');
if (!todo.length) console.log(`  一切就绪，可以启动：pwsh -NoProfile -File "${path.join(SKILL_ROOT, 'scripts', 'supervise.ps1')}" -Workdir "${WORKDIR}"`);
else todo.forEach((t, i) => console.log(`  ${i + 1}. ${t}`));
