#!/usr/bin/env node
/**
 * 扫描当前账号的课程，生成 <workdir>/courses.json
 *
 * 做法：打开「我的空间」→ 逐个点击课程卡片 → 从跳转 URL 解析 courseId / catalogId。
 * （课程卡是 Vue 自绘 div，没有 href，所以只能点进去读 URL，再退回。）
 *
 * 卡片定位的关键：含「学习进度」的**最内层**元素每张卡恰好一个（外层容器会嵌套命中），
 * 由它上溯到单卡容器 `.content-main-item` 再点击；课程名取卡片内的 `.major`。
 *
 * 用法：node scan-courses.mjs [--workdir <dir>] [--port 9222]
 */
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
// 同时接受 --name 与 -name 两种写法
const argOf = (name, dflt) => {
  const alt = name.startsWith('--') ? name.slice(1) : `-${name}`;
  const i = argv.findIndex((a) => a === name || a === alt);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const PORT = Number(argOf('--port', process.env.ZHS_PORT || 9222));
const WORKDIR = argOf('--workdir', process.env.ZHS_WORKDIR || path.join(process.cwd(), '.zhs'));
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
const pages = async () => (await (await fetch(`${BASE}/json/list`)).json()).filter((t) => t.type === 'page');

const ver = await (await fetch(`${BASE}/json/version`)).json();
const bconn = await Conn.open(ver.webSocketDebuggerUrl);
const { targetId } = await bconn.send('Target.createTarget', { url: 'about:blank', newWindow: false });
await sleep(1500);
const page = (await pages()).find((p) => p.id === targetId);
const conn = await Conn.open(page.webSocketDebuggerUrl);
const ev = async (e, awaitPromise = true) =>
  (await conn.send('Runtime.evaluate', { expression: e, returnByValue: true, userGesture: true, awaitPromise })).result.value;

await conn.send('Page.enable');
await conn.send('Page.navigate', { url: 'https://ai-smart-course-student-pro.zhihuishu.com/mySpace' });
await sleep(10000);

const href = await ev('location.href');
if (href.includes('login')) {
  console.error('!! 未登录：镜像浏览器跳到了登录页。请在该窗口手动登录一次（微信扫码最快），然后重跑本脚本。');
  try { await bconn.send('Target.closeTarget', { targetId }); } catch { /* ignore */ }
  bconn.close(); conn.close();
  process.exit(3);
}

// 课程卡识别：含「学习进度」的**最内层**元素恰好每张卡一个。
// 坑：外层容器也会命中（实测 15 个命中里只有 2 个是最内层），
// 旧版按 innerText 长度取"最短的若干元素"，结果同一门课被重复登记好几次、
// 课程名又被 split('学习进度')[0] 切成空字符串。这里改为「取最内层 → 上溯到单卡容器」。
const LEAF_EXPR = `[...document.querySelectorAll('div,section,li')]
  .filter((e) => /学习进度/.test(e.innerText || ''))
  .filter((e) => ![...e.children].some((c) => /学习进度/.test(c.innerText || '')))`;

const cardCount = await ev(`(${LEAF_EXPR}).length`);
console.log(`发现课程卡片 ${cardCount} 个`);

const found = [];
const seen = new Set();
for (let i = 0; i < cardCount; i += 1) {
  // 每轮先回到「我的空间」，避免停在上一门课的学习页
  await conn.send('Page.navigate', { url: 'https://ai-smart-course-student-pro.zhihuishu.com/mySpace' });
  await sleep(6000);
  const r = await ev(`(() => {
    const el = (${LEAF_EXPR})[${i}];
    if (!el) return { ok: false, why: 'card gone' };
    let card = el;
    for (let k = 0; k < 8 && card.parentElement; k += 1) {
      card = card.parentElement;
      if (/content-main-item/.test(String(card.className || ''))) break;
    }
    const major = card.querySelector('.major');
    let name = ((major ? major.innerText : '') || (card.innerText || '').split('\\n')[0] || '').trim();
    // 第一行可能是「课程名 + 班级」连在一起（如 示例课程2026年秋冬学期班级01-04），统一截到「…学期」
    const mm = name.match(/^(.*?\\d{4}年[^0-9]*?学期)/);
    if (mm) name = mm[1];
    card.click();
    return { ok: true, name: name.replace(/\\s+/g, ' ').slice(0, 40) };
  })()`);
  if (!r || !r.ok) { console.log(`  #${i} 跳过：${(r && r.why) || 'unknown'}`); continue; }
  await sleep(7000);
  const url = await ev('location.href');
  const m = url.match(/knowledgeStudy\/(\d+)\/(\d+)/);
  if (!m) { console.log(`  #${i} 未解析到课程 URL：${url.slice(0, 80)}`); continue; }
  if (seen.has(`${m[1]}|${m[2]}`)) { console.log(`  #${i} 重复课程，跳过：${m[1]}`); continue; }
  seen.add(`${m[1]}|${m[2]}`);
  const name = r.name || `课程${m[1].slice(-6)}`;
  let key = name.replace(/[^\w\u4e00-\u9fa5]/g, '').slice(0, 12) || `course${m[1].slice(-4)}`;
  if (found.some((f) => f.key === key)) key = `${key}_${m[1].slice(-4)}`;   // key 用于命名 state-<key>.json，必须唯一
  found.push({ key, name, courseId: m[1], catalogId: m[2] });
  console.log(`  ✓ ${name}  courseId=${m[1]} catalogId=${m[2]}  key=${key}`);
}

fs.mkdirSync(WORKDIR, { recursive: true });
const out = path.join(WORKDIR, 'courses.json');

// 护栏：key 用于命名 state-<key>.json。若重扫后 key 变了，旧进度文件不会被引用，
// 看起来像"进度丢了"（服务端其实仍在，下一轮 runner 扫描会重新补齐）。
if (fs.existsSync(out)) {
  let prev = null;
  try { prev = JSON.parse(fs.readFileSync(out, 'utf8')); } catch { /* 旧文件损坏则不比对 */ }
  const lost = ((prev && prev.courses) || []).map((c) => c.key).filter((k) => !found.some((f) => f.key === k));
  if (lost.length) {
    console.log(`\n⚠️  将覆盖现有 courses.json，且以下旧 key 不再出现在新配置里：${lost.join('、')}`);
    console.log('   对应的 state-<key>.json 不会被复用。若想保留原 key，请手工改回新 courses.json 的 key 字段。');
  }
}

fs.writeFileSync(out, JSON.stringify({ generatedAt: new Date().toISOString(), courses: found }, null, 2));
console.log(`\n已写入 ${out}（${found.length} 门课程）`);

try { await bconn.send('Target.closeTarget', { targetId }); } catch { /* ignore */ }
bconn.close(); conn.close();
