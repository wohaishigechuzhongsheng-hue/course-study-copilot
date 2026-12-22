#!/usr/bin/env node
/**
 * 智慧树（zhihuishu）新形态课程 · 学习进度推进器
 *
 * 设计要点（都是踩坑换来的，改动前请先读 references/pitfalls.md）：
 *  1. 通过 CDP 驱动「镜像 Edge」实例（独立 user-data-dir + --remote-debugging-port）
 *  2. 每个 worker 独占一个浏览器窗口；所有窗口必须保持「可见」（置顶），
 *     否则 Chrome 判定 hidden → 平台进度心跳被节流 → 播了不计分
 *  3. 每个知识点遍历**所有未完成的必学资源**：视频逐个顺序播放（1.0x），
 *     图文点开即完成（平台规则：点击预览完视为 100%）；选学资源不计分，跳过
 *  4. 每完成一个资源后 reload 学习页，用服务端最新状态决定下一步，
 *     避免页面内状态陈旧导致的重复播放（每个视频白等十几分钟）
 *  5. 完成后回课程面板读**服务端真实进度**复核，未满 100% 的留待下一轮补跑
 *
 * 环境变量：
 *   ZHS_WORKDIR      运行数据目录（含 courses.json / state-*.json），默认 <cwd>/.zhs
 *   ZHS_PORT         CDP 端口，默认 9222
 *   WORKERS          并发窗口数，默认 4，上限 8（v2 用户已授权单账号多标签并发）
 *   TARGET_FRACTION  播放到划选片段的比例，默认 0.97（平台门槛 0.80）
 *   KP_BUDGET_MIN    单个知识点时间上限（分钟），默认 45
 *   DRY_RUN          =1 时只扫描进度不播放
 *
 * 合规：不伪造观看时长（严格 1.0x），不代答掌握度练习与单元测试；
 *       检测到弹题即记录并跳过该知识点。
 */
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
const argOf = (name, dflt) => {
  const alt = name.startsWith('--') ? name.slice(1) : `-${name}`;
  const i = argv.findIndex((a) => a === name || a === alt);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : dflt;
};
const PORT = Number(argOf('--port', process.env.ZHS_PORT || 9222));
const BASE = `http://127.0.0.1:${PORT}`;
const WORKDIR = argOf('--workdir', process.env.ZHS_WORKDIR || path.join(process.cwd(), '.zhs'));
// v2：用户已明确授权单账号同 profile 多标签并发；默认 4 路，上限 8 路。
const WORKERS = Number(process.env.WORKERS || 4);
const TARGET_FRACTION = Number(process.env.TARGET_FRACTION || 0.97);
const POLL_MS = Number(process.env.POLL_MS || 15000);
const KP_BUDGET_MIN = Number(process.env.KP_BUDGET_MIN || 45);
const DRY_RUN = process.env.DRY_RUN === '1';
const RESET_ATTENTION = process.env.RESET_ATTENTION === '1';
const WS_FALLBACK = process.env.ZHS_WS_FALLBACK || '';

// 参数校验：配置笔误必须当场报错，不能以"假成功"收场
if (!Number.isFinite(WORKERS) || WORKERS < 1) {
  console.error(`WORKERS 非法：${process.env.WORKERS}（应为 1–8 的整数，默认 4）`);
  process.exit(2);
}
if (WORKERS > 8) {
  console.error(`WORKERS=${WORKERS} 超过 v2 上限 8，请调小（默认 4）`);
  process.exit(2);
}
if (!Number.isFinite(TARGET_FRACTION) || TARGET_FRACTION <= 0 || TARGET_FRACTION > 1) {
  console.error(`TARGET_FRACTION 非法：${process.env.TARGET_FRACTION}（应为 0–1 之间的小数，默认 0.97）`);
  process.exit(2);
}

fs.mkdirSync(WORKDIR, { recursive: true });

const coursesFile = path.join(WORKDIR, 'courses.json');
if (!fs.existsSync(coursesFile)) {
  console.error(`缺少课程配置：${coursesFile}\n请先运行 scripts/scan-courses.mjs 生成，或手工按 config/courses.example.json 填写。`);
  process.exit(2);
}
const cfg = (() => {
  try {
    return JSON.parse(fs.readFileSync(coursesFile, 'utf8'));
  } catch (err) {
    console.error(`courses.json 解析失败：${coursesFile}\n  ${err.message}\n请检查文件是否为合法 JSON（可参照 config/courses.example.json）。`);
    process.exit(2);
  }
})();
if (!Array.isArray(cfg.courses) || cfg.courses.length === 0) {
  console.error('courses.json 里没有任何课程（courses 数组为空）。');
  process.exit(2);
}
const COURSES = {};
for (const c of cfg.courses) COURSES[c.key] = { ...c, stateFile: path.join(WORKDIR, `state-${c.key}.json`) };

const logFile = path.join(WORKDIR, 'runner.log');
const resultsFile = path.join(WORKDIR, 'results.jsonl');
const heartbeatFile = path.join(WORKDIR, '.heartbeat');
const lockFile = path.join(WORKDIR, '.runner.lock');
const runConfigFile = path.join(WORKDIR, 'run-config.json');
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

// 记录本轮参数，供报告引用实际值（避免报告里硬编码"~97%"）
fs.writeFileSync(runConfigFile, JSON.stringify({
  targetFraction: TARGET_FRACTION, workers: WORKERS, pollMs: POLL_MS, kpBudgetMin: KP_BUDGET_MIN,
  updatedAt: new Date().toISOString(),
}, null, 2));

/** 读 JSON；损坏时备份并返回兜底值，避免"一次截断 → 永久崩溃循环" */
function readJsonSafe(file, fallback) {
  if (!fs.existsSync(file)) return fallback;
  try {
    return JSON.parse(fs.readFileSync(file, 'utf8'));
  } catch (err) {
    const bak = `${file}.corrupt-${Date.now()}`;
    try { fs.renameSync(file, bak); } catch { /* ignore */ }
    console.error(`!! ${path.basename(file)} 解析失败（${err.message}），已备份为 ${path.basename(bak)}，按空状态继续`);
    return fallback;
  }
}

const states = {};
for (const [key, c] of Object.entries(COURSES)) states[key] = readJsonSafe(c.stateFile, {});

/** 原子写：先写临时文件再 rename，避免被强杀时留下截断 JSON */
function saveState(key) {
  const file = COURSES[key].stateFile;
  const tmp = `${file}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(states[key], null, 2));
  fs.renameSync(tmp, file);
}

/** 单实例锁：WORKDIR 只允许一个 runner，避免两个实例互相覆盖 state、争抢窗口 */
function isAlive(pid) {
  try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; }
}
function acquireLock() {
  if (fs.existsSync(lockFile)) {
    const info = readJsonSafe(lockFile, null);
    if (info && info.pid && isAlive(info.pid)) {
      console.error(`已有 runner 在运行（pid=${info.pid}）。如确认它已卡死，请删除 ${lockFile} 后重试。`);
      process.exit(3);
    }
    console.error(`发现陈旧锁（pid=${info?.pid ?? '未知'} 已不存在），接管之`);
  }
  fs.writeFileSync(lockFile, JSON.stringify({ pid: process.pid, startedAt: new Date().toISOString() }));
  const release = () => { try { fs.rmSync(lockFile, { force: true }); } catch { /* ignore */ } };
  process.on('exit', release);
  process.on('SIGINT', () => { release(); process.exit(130); });
  process.on('SIGTERM', () => { release(); process.exit(143); });
}

function log(...args) {
  const line = `[${new Date().toISOString()}] ` + args.map((a) => (typeof a === 'string' ? a : JSON.stringify(a))).join(' ');
  console.log(line);
  fs.appendFileSync(logFile, line + '\n');
}
const record = (obj) => fs.appendFileSync(resultsFile, JSON.stringify({ at: new Date().toISOString(), ...obj }) + '\n');

fs.writeFileSync(heartbeatFile, String(Date.now()));
// 心跳计时器不能阻止进程退出（否则 main 结束后进程会一直挂着）
const hbTimer = setInterval(() => { try { fs.writeFileSync(heartbeatFile, String(Date.now())); } catch { /* ignore */ } }, 20000);
hbTimer.unref?.();

/* ------------------------------ CDP ------------------------------ */
const getPages = async () => (await (await fetch(`${BASE}/json/list`)).json()).filter((t) => t.type === 'page');

/** 解析 WebSocket 实现：优先用 Node 内置（Node >= 22），否则要求显式提供兜底模块路径 */
async function getWS() {
  if (globalThis.WebSocket) return globalThis.WebSocket;
  if (!WS_FALLBACK) {
    throw new Error('当前 Node 没有全局 WebSocket（需要 Node >= 22）。请升级 Node，或设置 ZHS_WS_FALLBACK 指向 ws 模块入口。');
  }
  return (await import(WS_FALLBACK)).WebSocket;
}

class Conn {
  constructor(ws) { this.ws = ws; this.seq = 0; this.pending = new Map(); }
  static async open(wsUrl) {
    const WS = await getWS();
    const ws = new WS(wsUrl, { maxPayload: 256 * 1024 * 1024 });
    await new Promise((resolve, reject) => {
      const t = setTimeout(() => {
        try { ws.close(); } catch { /* ignore */ }   // 超时也要关掉 TCP，避免连接累积
        reject(new Error('ws open timeout'));
      }, 15000);
      ws.onopen = () => { clearTimeout(t); resolve(); };
      ws.onerror = (e) => { clearTimeout(t); try { ws.close(); } catch { /* ignore */ } reject(new Error('ws error: ' + (e?.message || 'unknown'))); };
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
      const t = setTimeout(() => { this.pending.delete(id); reject(new Error('CDP timeout: ' + method)); }, timeoutMs);
      this.pending.set(id, {
        resolve: (v) => { clearTimeout(t); resolve(v); },
        reject: (e) => { clearTimeout(t); reject(e); },
      });
      this.ws.send(JSON.stringify({ id, method, params }));
    });
  }
  close() { try { this.ws.close(); } catch { /* ignore */ } }
}

class Tab {
  constructor(conn, targetId, label) { this.conn = conn; this.targetId = targetId; this.label = label; }
  async ev(expression, { awaitPromise = true, timeout = 60000 } = {}) {
    const r = await this.conn.send(
      'Runtime.evaluate',
      { expression, awaitPromise, returnByValue: true, userGesture: true, allowUnsafeEvalBlockedByCSP: true },
      timeout,
    );
    if (r.exceptionDetails) {
      const d = r.exceptionDetails;
      throw new Error('page error: ' + (d.exception?.description || d.text || JSON.stringify(d)).slice(0, 250));
    }
    return r.result.value;
  }
  async goto(url) { await this.conn.send('Page.enable'); await this.conn.send('Page.navigate', { url }); }
  /** 真正关闭窗口/标签页；保留最后一个页面以免 Edge 整体退出 */
  async close() {
    try {
      const pages = await getPages();
      if (pages.length <= 1) { this.conn.close(); return false; }
      const ver = await (await fetch(`${BASE}/json/version`)).json();
      const bconn = await Conn.open(ver.webSocketDebuggerUrl);
      try { await bconn.send('Target.closeTarget', { targetId: this.targetId }); } catch { /* ignore */ }
      bconn.close();
    } catch { /* ignore */ }
    this.conn.close();
    return true;
  }
}

async function createTab(label, gridIndex) {
  const ver = await (await fetch(`${BASE}/json/version`)).json();
  const bconn = await Conn.open(ver.webSocketDebuggerUrl);
  const { targetId } = await bconn.send('Target.createTarget', { url: 'about:blank', newWindow: true });
  bconn.close();
  let page = null;
  for (let i = 0; i < 20 && !page; i += 1) {
    page = (await getPages()).find((p) => p.id === targetId);
    if (!page) await sleep(500);
  }
  if (!page) throw new Error('new target not found: ' + targetId);
  const conn = await Conn.open(page.webSocketDebuggerUrl);
  const tab = new Tab(conn, targetId, label);
  try {
    const col = gridIndex % 2;
    const row = Math.floor(gridIndex / 2) % 2;
    const { windowId } = await conn.send('Browser.getWindowForTarget');
    await conn.send('Browser.setWindowBounds', {
      windowId,
      bounds: { windowState: 'normal', left: 20 + col * 750, top: 20 + row * 500, width: 740, height: 470 },
    });
  } catch { /* 位置不重要 */ }
  await tab.ev('1');
  return tab;
}

/** 复用已有窗口，关掉多余窗口，不足才新建 —— 避免窗口越堆越多 */
async function adoptWindows(n) {
  const pages = (await getPages()).filter((p) => !p.url.startsWith('devtools://'));
  const tabs = [];
  for (const p of pages) {
    if (tabs.length >= n) break;
    try {
      const conn = await Conn.open(p.webSocketDebuggerUrl);
      tabs.push(new Tab(conn, p.id, `W${tabs.length + 1}`));
    } catch { /* 跳过 */ }
  }
  if (pages.length > n) {
    try {
      const ver = await (await fetch(`${BASE}/json/version`)).json();
      const bconn = await Conn.open(ver.webSocketDebuggerUrl);
      for (const p of pages.slice(n)) {
        try { await bconn.send('Target.closeTarget', { targetId: p.id }); } catch { /* ignore */ }
      }
      bconn.close();
      log(`复用 ${tabs.length} 个既有窗口，关闭多余 ${pages.length - n} 个`);
    } catch { /* ignore */ }
  } else log(`复用 ${tabs.length} 个既有窗口`);
  while (tabs.length < n) tabs.push(await createTab(`W${tabs.length + 1}`, tabs.length));
  return tabs;
}

async function waitFor(tab, expr, ok, { timeoutMs = 90000, intervalMs = 1500, label = 'condition' } = {}) {
  const started = Date.now();
  let last;
  while (Date.now() - started < timeoutMs) {
    try {
      last = await tab.ev(expr, { timeout: 20000 });
      if (ok(last)) return last;
    } catch (e) { last = 'ERR ' + e.message; }
    await sleep(intervalMs);
  }
  throw new Error(`timeout(${label}) last=${JSON.stringify(last).slice(0, 160)}`);
}

/* ------------------------------ 页面探针 ------------------------------ */
const PROBE = `(() => {
  const cards = [...document.querySelectorAll('.basic-info-video-card-container')].map((c, i) => {
    const txt = (c.innerText || '').replace(/\\s+/g, ' ').trim();
    const m = txt.match(/(\\d+)%\\s*$/);
    const sec = c.closest('.resources-section');
    const secHead = sec ? (sec.innerText || '').replace(/\\s+/g, ' ').slice(0, 12) : '';
    return {
      i, text: txt.slice(0, 46),
      isVideo: /(mp4|m3u8)/i.test(txt) || !!c.querySelector('.icon-box.video'),
      done: /已完成/.test(txt),
      percent: m ? Number(m[1]) : null,
      required: !/选学/.test(secHead),
    };
  });
  const segBtn = document.querySelector('.segment-btn');
  const v = document.querySelector('video');
  const q = [...document.querySelectorAll('[class*="question"],[class*="exam"],[class*="popup"],[class*="answer"]')]
    .filter((e) => /请回答|答题|弹题|选择题|判断题/.test(e.innerText || '')).slice(0, 2)
    .map((e) => (e.innerText || '').replace(/\\s+/g, ' ').slice(0, 300));
  return {
    href: location.href, ready: document.readyState, vis: document.visibilityState,
    segText: segBtn ? (segBtn.innerText || '').trim() : null,
    cards, drawer: !!document.querySelector('.el-drawer.drawer-preview, .el-drawer.big-laywer'),
    question: q.length ? q : null,
    video: v ? {
      t: Math.round((v.currentTime || 0) * 10) / 10,
      dur: Number.isFinite(v.duration) ? Math.round(v.duration * 10) / 10 : 0,
      paused: v.paused,
      ended: !!v.ended,
      rate: v.playbackRate,
      ready: v.readyState,
    } : null,
  };
})()`;

const hms2s = (s) => {
  if (!s) return null;
  const p = String(s).trim().split(':').map(Number);
  if (p.some((x) => Number.isNaN(x))) return null;
  return p.length === 3 ? p[0] * 3600 + p[1] * 60 + p[2] : p[0] * 60 + p[1];
};
const fmt = (s) => (s == null ? '-' : `${Math.floor(s / 60)}:${String(Math.round(s % 60)).padStart(2, '0')}`);

async function closeDrawer(tab) {
  for (let i = 0; i < 4; i += 1) {
    const st = await tab.ev(PROBE);
    if (!st.drawer) return true;
    await tab.ev(`(() => {
      const btn = document.querySelector('.el-drawer__close-btn, .el-drawer__headerbtn');
      if (btn) { btn.click(); return 'btn'; }
      document.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', keyCode: 27, bubbles: true }));
      const mask = document.querySelector('.el-overlay');
      if (mask) mask.click();
      return 'esc';
    })()`);
    await sleep(2000);
  }
  return false;
}

const clickCard = (tab, i) =>
  tab.ev(`(() => {
    const cards = [...document.querySelectorAll('.basic-info-video-card-container')];
    const c = cards[${i}];
    if (!c) return 'no-card';
    c.scrollIntoView({ block: 'center' });
    c.click();
    return 'clicked';
  })()`);

const ensurePlaying = (tab) =>
  tab.ev(`(() => {
    const v = document.querySelector('video');
    if (!v) return { ok: false };
    v.muted = true;                       // 多窗口时避免混音（不影响计分）
    if (v.playbackRate !== 1) v.playbackRate = 1;   // 严格 1.0x
    if (v.paused) v.play().catch(() => {});
    return { ok: true, t: Math.round(v.currentTime), paused: v.paused, rate: v.playbackRate };
  })()`);

async function parseSegment(tab, dur) {
  for (let i = 0; i < 6; i += 1) {
    const st = await tab.ev(PROBE);
    const m = (st.segText || '').match(/([\d:]{4,8})\s*[-–~]\s*([\d:]{4,8})/);
    if (m) {
      const start = hms2s(m[1]);
      const end = hms2s(m[2]);
      if (start != null && end != null && start >= 0 && end > start && (!dur || end <= dur + 5)) {
        return { start, end, text: st.segText };
      }
    }
    await sleep(2000);
  }
  return null;
}

/* ------------------------------ 单个知识点 ------------------------------ */
async function processItem(tab, item, workerName) {
  const { key, courseId, catalogId, kid, title } = item;
  const P = `[${workerName}]`;
  const st = states[key][kid] || { title };
  Object.assign(st, { title, course: COURSES[key].name, status: 'working', startedAt: new Date().toISOString() });
  states[key][kid] = st;
  saveState(key);

  const learnUrl = `https://ai-smart-course-student-pro.zhihuishu.com/learnPage/${courseId}/${kid}/${catalogId}?catalogActiveTab=personal`;
  await tab.goto(learnUrl);
  let hits = 0;
  await waitFor(tab, PROBE, (p) => {
    const ok = !!(p && p.href && p.href.includes(kid) && p.ready === 'complete');
    hits = ok ? hits + 1 : 0;
    return hits >= 2;
  }, { timeoutMs: 90000, label: 'kid page stable' });
  await sleep(2500);

  // 遍历所有未完成的必学资源（一个知识点可能有多个必学视频）
  let playedAny = false;
  const skipCards = new Set();
  const cardAttempts = {};
  const kpDeadline = Date.now() + KP_BUDGET_MIN * 60 * 1000;
  for (let guard = 0; guard < 12; guard += 1) {
    const s = await tab.ev(PROBE);
    const next = s.cards.find((c) => !c.done && c.required !== false && !skipCards.has(c.i));
    if (!next) break;
    if (st.status === 'needs-attention') break;
    if (Date.now() > kpDeadline) { st.budgetExceeded = true; log(P, `${title}: 达到单点时间上限，剩余资源留待下一轮`); break; }
    cardAttempts[next.i] = (cardAttempts[next.i] || 0) + 1;
    if (cardAttempts[next.i] > 2) { skipCards.add(next.i); log(P, `${title}: 资源 #${next.i} 两次未计入，跳过`); continue; }

    if (next.isVideo) {
      log(P, `${title}: 待播视频 #${next.i} ${next.text.slice(0, 32)}（第 ${cardAttempts[next.i]} 次）`);
      await playOneVideo(next.i);
      playedAny = true;
    } else {
      log(P, `${title}: 点开图文 #${next.i} ${next.text.slice(0, 28)}`);
      await clickCard(tab, next.i);
      await sleep(4000);
    }
    await closeDrawer(tab);
    await sleep(1500);
    // 关键：reload 取服务端最新资源状态，否则会误判未完成而重复播放
    await tab.goto(learnUrl);
    await sleep(4000);
  }
  st.playedToTarget = playedAny;
  // 宣告"无必学资源"前必须复核一次：慢网络下资源列表可能只是还没渲染出来，
  // 一旦误判成 no-resources 就会被当作终态永久跳过（见 references/pitfalls.md）
  let noRequiredResources = false;
  {
    let probe = await tab.ev(PROBE);
    if (probe.cards.length === 0) {
      log(P, `${title}: 资源列表为空，reload 后再确认一次（排除渲染延迟）`);
      await tab.goto(learnUrl);
      await sleep(6000);
      probe = await tab.ev(PROBE);
    }
    noRequiredResources = probe.cards.filter((c) => c.required !== false).length === 0;
    if (noRequiredResources) log(P, `${title}: 该知识点确认没有必学资源（复探后仍为空）`);
  }

  async function playOneVideo(cardIndex) {
    let vs = null;
    for (let attempt = 1; attempt <= 3 && !vs; attempt += 1) {
      await clickCard(tab, cardIndex);
      try {
        vs = await waitFor(tab, PROBE, (p) => p && p.video && p.video.ready >= 2, { timeoutMs: 45000, label: `video(${attempt})` });
      } catch {
        log(P, `${title}: 视频未就绪（第 ${attempt}/3 次），强制 load()+play() 重试`);
        try { await tab.ev(`(() => { const v = document.querySelector('video'); if (v) { v.muted = true; v.load(); v.play().catch(() => {}); } return 1; })()`); } catch { /* ignore */ }
        await sleep(8000);
        await closeDrawer(tab);
      }
    }
    if (!vs) throw new Error('video never became ready after 3 attempts');
    await ensurePlaying(tab);
    await sleep(2000);
    let dur = Number.isFinite(vs.video.dur) && vs.video.dur > 0 ? vs.video.dur : 0;
    const seg = await parseSegment(tab, dur);
    let now = (await tab.ev(PROBE)).video;
    if (!(dur > 0) && now && Number.isFinite(now.dur) && now.dur > 0) {
      dur = now.dur;
    }
    if (!seg && !(dur > 0 && Number.isFinite(dur))) {
      const meta = await waitFor(
        tab,
        PROBE,
        (p) => p && p.video && Number.isFinite(p.video.dur) && p.video.dur > 0,
        { timeoutMs: 30000, intervalMs: 1500, label: 'video duration' },
      );
      dur = meta.video.dur;
      now = meta.video;
    }
    const segEnd = seg ? seg.end : dur;
    if (!(Number.isFinite(segEnd) && segEnd > 0)) {
      throw new Error(`视频时长无效（dur=${dur}，无法计算目标进度）`);
    }
    const segStart = seg
      ? seg.start
      : (now && Number.isFinite(now.t) && now.t >= 0 && now.t < segEnd ? Math.round(now.t) : 0);
    const targetT = segStart + (segEnd - segStart) * TARGET_FRACTION;
    st.segment = seg ? seg.text : `${fmt(segStart)}-${fmt(segEnd)}`;
    log(P, `${title}: 片段 ${fmt(segStart)}-${fmt(segEnd)} → target ${fmt(targetT)}`);

    let lastT = -1, stall = 0, hiddenWarned = false;
    const deadline = Date.now() + Math.max(180000, (targetT - (now ? now.t : 0) + 240) * 1000);
    while (Date.now() < deadline) {
      const p = await tab.ev(PROBE);
      if (p.vis && p.vis !== 'visible') {
        if (!hiddenWarned) {
          log(P, `${title}: !! 页面 visibilityState=${p.vis}，进度心跳可能被节流（请检查窗口是否被遮挡/最小化）`);
          hiddenWarned = true;
        }
      } else if (hiddenWarned) {
        log(P, `${title}: 页面 visibilityState 已恢复 visible`);
        hiddenWarned = false;
      }
      if (p.question) {
        Object.assign(st, { status: 'needs-attention', question: p.question });
        saveState(key);
        record({ key, kid, title, event: 'question-detected', question: p.question });
        log(P, `${title}: !! 检测到弹题，跳过该知识点（按合规约定不代答）`);
        return;
      }
      if (!p.video) { log(P, `${title}: 视频元素消失`); return; }
      const card = p.cards.find((c) => c.i === cardIndex);
      if (card && (card.done || (card.percent != null && card.percent >= 97))) return;
      if (p.video.t >= targetT || p.video.ended) return;
      if (Math.abs(p.video.t - lastT) < 0.6) {
        stall += 1;
        if (stall >= 3) { await ensurePlaying(tab); stall = 0; }
      } else stall = 0;
      lastT = p.video.t;
      await sleep(POLL_MS);
    }
  }

  await closeDrawer(tab);

  // 复核：只信课程面板上的服务端进度
  const verifyExpr = `(() => {
    const n = document.querySelector('[knowledgeid="${kid}"]');
    if (!n) return null;
    const m = (n.innerText || '').replace(/\\s+/g, ' ').match(/学习进度\\s*(\\d+)%/);
    return m ? Number(m[1]) : null;
  })()`;
  let progress = null;
  for (let i = 0; i < 7; i += 1) {
    await tab.goto(`https://ai-smart-course-student-pro.zhihuishu.com/singleCourse/knowledgeStudy/${courseId}/${catalogId}`);
    progress = await waitFor(tab, verifyExpr, (v) => typeof v === 'number', { timeoutMs: 60000, label: 'verify' });
    st.progress = progress;
    if (progress >= 100 || !st.playedToTarget) break;
    await sleep(12000);
  }
  Object.assign(st, {
    progress,
    finishedAt: new Date().toISOString(),
    status: progress >= 100
      ? 'done'
      : (st.status === 'needs-attention' ? 'needs-attention' : (noRequiredResources ? 'no-resources' : 'partial')),
  });
  saveState(key);
  record({ key, kid, title, event: 'finished', progress, segment: st.segment });
  log(P, `${title}: ${progress}% -> ${st.status}`);
}

/* ------------------------------ 主流程 ------------------------------ */
async function scanCourse(tab, key) {
  const c = COURSES[key];
  await tab.goto(`https://ai-smart-course-student-pro.zhihuishu.com/singleCourse/knowledgeStudy/${c.courseId}/${c.catalogId}`);
  // 未登录会被 302 到 login.zhihuishu.com —— 早失败早报错，别让 waitFor 白等 90 秒
  await sleep(6000);
  const href = await tab.ev('location.href');
  if (href.includes('login')) {
    throw new Error('未登录：镜像浏览器跳到了登录页。请在该窗口登录一次智慧树后重跑（见 scripts/doctor.mjs）');
  }
  const list = await waitFor(
    tab,
    `(() => {
      const nodes = [...document.querySelectorAll('[knowledgeid]')];
      if (nodes.length < 1) return null;
      return nodes.map((n) => {
        const t = n.querySelector('.item-title');
        const m = (n.innerText || '').replace(/\\s+/g, ' ').match(/学习进度\\s*(\\d+)%/);
        return { kid: n.getAttribute('knowledgeid'), title: ((t && (t.getAttribute('title') || t.innerText)) || '').trim(), progress: m ? Number(m[1]) : null };
      });
    })()`,
    (v) => Array.isArray(v) && v.length >= 1,
    { timeoutMs: 90000, label: `scan ${key}` },
  );
  log(`扫描 ${c.name}: ${list.length} 个知识点`);
  return list;
}

async function main() {
  acquireLock();
  log('================ runner start ================');
  log(`workdir=${WORKDIR} workers=${WORKERS} targetFraction=${TARGET_FRACTION} dryRun=${DRY_RUN}`);
  if (WORKERS > 1) log(`并发 ${WORKERS} 路播放（单账号同 profile 多标签，用户已授权；上限 8）`);
  for (let i = 0; ; i += 1) {
    try {
      const r = await fetch(`${BASE}/json/version`);
      if (r.ok) {
        const ver = await r.json();
        if (!String(ver.Browser || '').includes('Edg/')) {
          throw new Error(`CDP 端口 ${PORT} 被非 Edge 实例占用（Browser=${ver.Browser || '未知'}），拒绝接管；请检查或改用 ZHS_PORT`);
        }
        log(`CDP 就绪（${ver.Browser}）`);
        break;
      }
    } catch (e) {
      if (e && String(e.message || '').includes('非 Edge 实例占用')) throw e;
    }
    if (i >= 30) throw new Error('CDP 等待超时（镜像 Edge 是否已启动？见 scripts/launch-edge.ps1）');
    if (i % 3 === 0) log('等待 CDP 就绪…');
    await sleep(10000);
  }

  const tabs = await adoptWindows(Math.max(WORKERS, 1));
  const scanTab = tabs[0];
  const queue = [];
  let scanFailures = 0;
  for (const key of Object.keys(COURSES)) {
    let list;
    try {
      list = await scanCourse(scanTab, key);
    } catch (err) {
      scanFailures += 1;   // 单课程失败不该拖垮整轮：跳过它，其余课程照跑
      log(`!! 扫描课程「${COURSES[key].name}」失败，跳过该课程：${err.message}`);
      continue;
    }
    let skip = 0, queued = 0, attention = 0;
    for (const k of list) {
      const st = states[key][k.kid];
      if (st && (st.status === 'done' || st.status === 'no-resources')) { skip += 1; continue; }
      if (st && st.status === 'needs-attention') {
        if (!RESET_ATTENTION) { attention += 1; skip += 1; continue; }   // 弹题知识点默认跳过，等人工处理后用 RESET_ATTENTION=1 重跑
        delete st.status; delete st.question;
      }
      if (k.progress === 100) { states[key][k.kid] = { title: k.title, course: COURSES[key].name, status: 'done', note: 'already 100%' }; skip += 1; continue; }
      queue.push({ key, courseId: COURSES[key].courseId, catalogId: COURSES[key].catalogId, kid: k.kid, title: k.title, was: k.progress });
      queued += 1;
    }
    saveState(key);
    log(`${COURSES[key].name}: 待推进 ${queued}，跳过 ${skip}` +
      (attention ? `（含 ${attention} 个弹题知识点，需人工处理后设 RESET_ATTENTION=1 重跑）` : ''));
  }
  if (scanFailures === Object.keys(COURSES).length) {
    throw new Error('所有课程都扫描失败：请检查登录态（scripts/doctor.mjs）与 courses.json 配置');
  }
  log(`队列合计 ${queue.length} 个知识点`);

  if (DRY_RUN) {
    queue.forEach((q) => log(`  [dry-run] ${COURSES[q.key].name} / ${q.title} (${q.was}%)`));
    log('dry-run 结束');
    return;
  }
  if (queue.length === 0) {
    log('本轮无待推进知识点，退出');
    try { fs.writeFileSync(path.join(WORKDIR, '.idle'), String(Date.now())); } catch { /* ignore */ }
    return;
  }

  let cursor = 0;
  const nextItem = () => (cursor < queue.length ? queue[cursor++] : null);
  const worker = async (idx, initialTab) => {
    const name = `W${idx + 1}`;
    let tab = initialTab || (await createTab(name, idx));
    let consecutiveErrors = 0;
    for (;;) {
      const item = nextItem();
      if (!item) break;
      log(`[${name}] 领取: ${item.title} (${COURSES[item.key].name}, 原进度 ${item.was}%)`);
      try {
        await processItem(tab, item, name);
        consecutiveErrors = 0;
      } catch (err) {
        consecutiveErrors += 1;
        const st = states[item.key][item.kid] || { title: item.title };
        Object.assign(st, { status: 'error', error: String(err.message || err).slice(0, 250), finishedAt: new Date().toISOString() });
        states[item.key][item.kid] = st;
        saveState(item.key);
        record({ key: item.key, kid: item.kid, title: item.title, event: 'error', error: st.error });
        log(`[${name}] !! ${item.title} ERROR: ${st.error}`);
        try { await closeDrawer(tab); } catch { /* ignore */ }
        if (consecutiveErrors >= 3) {
          log(`[${name}] 连续 3 次异常，重建标签页`);
          try { await tab.close(); } catch { /* ignore */ }
          await sleep(5000);
          // 重建失败不能冒泡成全局 FATAL（否则会杀死其它 worker 正在播放的任务）
          try {
            tab = await createTab(name, idx);
          } catch (e1) {
            log(`[${name}] 重建标签页失败：${e1.message}，退避 30 秒后重试`);
            await sleep(30000);
            try {
              tab = await createTab(name, idx);
            } catch (e2) {
              log(`[${name}] 重建仍失败（${e2.message}），本 worker 退出；其未完成知识点留待下一轮`);
              return;
            }
          }
          consecutiveErrors = 0;
        }
      }
    }
    log(`[${name}] 队列已空，退出（保留窗口供下一轮复用）`);
  };

  await Promise.all(Array.from({ length: Math.min(WORKERS, queue.length) }, (_, i) => worker(i, tabs[i])));

  let total = 0, done = 0;
  for (const key of Object.keys(COURSES)) {
    const v = Object.values(states[key]);
    total += v.length;
    done += v.filter((x) => x.status === 'done').length;
  }
  log(`================ runner complete: done=${done}/${total} ================`);
}

main()
  .then(() => process.exit(0))
  .catch((e) => {
    log('FATAL: ' + (e?.stack || e?.message || String(e)));
    process.exit(1);   // 明确退出，避免残留进程占用浏览器
  });
