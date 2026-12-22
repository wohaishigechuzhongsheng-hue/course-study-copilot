#!/usr/bin/env node
/**
 * 智慧树 v2 · 互动（AI 互动室）
 *
 * 背景（2026-12-21 实测）：
 *  - 课程页有「AI互动室」（路由 /singleCourse/aiInteractionRoom/<courseId>/<catalogId>），内有默认话题：
 *    学生诊断室、好笔记分享；底部输入框 placeholder「我想说...」，发送按钮 .chat-room-submit。
 *  - 成绩考核标准页当前只显示：掌握度20% 进度20% 作业测试20% 考试20% 线下成绩20%，未单列互动分。
 *  - 「成绩分析 → AI应用」能看到 AI课程助教互动/学伴互动次数/课程智能体互动次数等指标。
 *  因此互动模块按「有话题就参与、内容由大模型拟稿」执行，不承诺对总评有直接加分。
 *
 * 子命令：
 *   topics --workdir W --key mgmt                         列出当前互动话题
 *   post   --workdir W --key mgmt --topic 好笔记分享 --text-file <file> [--dry-run]
 *                                                          在指定话题下发一段内容（≤500 字）
 */
import fs from 'node:fs';
import path from 'node:path';
import { Cdp, sleep, parseArgv, argOf, workdirOf, readJsonSafe, writeJsonAtomic, appendJsonl, stamp } from './lib.mjs';

const BASE = 'https://ai-smart-course-student-pro.zhihuishu.com';
const argv = process.argv.slice(2);
const { positional, flags } = parseArgv(argv);
const cmd = positional[0] || 'help';
const PORT = Number(argOf(flags, 'port', process.env.ZHS_PORT || 9222));
const WORKDIR = workdirOf(flags);
const KEY = argOf(flags, 'key', null);

function pickCourse() {
  if (!KEY) throw new Error('需要 --key <课程key>');
  const f = path.join(WORKDIR, 'courses.json');
  const j = readJsonSafe(f, null);
  const c = j?.courses?.find((x) => x.key === KEY);
  if (!c) throw new Error(`courses.json 里没有 key=${KEY}`);
  return c;
}
function roomUrl(c) { return `${BASE}/singleCourse/aiInteractionRoom/${c.courseId}/${c.catalogId}`; }

async function openRoom() {
  const c = pickCourse();
  const cdp = await Cdp.connect(PORT, (p) => /zhihuishu/.test(p.url));
  await cdp.goto(roomUrl(c));
  await cdp.waitFor(`(() => ({ href: location.href, n: document.querySelectorAll('.topic-item').length }))()`, (v) => v && v.n > 0, { timeoutMs: 45000, label: 'AI互动室话题' });
  return { cdp, c };
}

async function listTopics(cdp) {
  return cdp.ev(`(() => [...document.querySelectorAll('.topic-item')].map((e) => ({ name: (e.innerText || '').trim(), active: /topic-item2/.test(e.className) })).filter((x) => x.name))()`);
}

async function cmdTopics() {
  const { cdp } = await openRoom();
  try {
    await sleep(1500);
    const topics = await listTopics(cdp);
    const out = { key: KEY, scannedAt: stamp(), topics };
    writeJsonAtomic(path.join(WORKDIR, `interact-${KEY}.json`), out);
    console.log(JSON.stringify(out, null, 2));
  } finally { cdp.close(); }
}

async function cmdPost() {
  const topic = argOf(flags, 'topic', null);
  const textFile = argOf(flags, 'text-file', null);
  const dryRun = flags.get('dry-run') === true;
  if (!textFile) throw new Error('post 需要 --text-file <utf8 文本文件>');
  const text = fs.readFileSync(path.resolve(textFile), 'utf8').trim();
  if (!text) throw new Error('文本为空');
  if (text.length > 500) throw new Error(`文本 ${text.length} 字，超过输入框上限 500`);
  const { cdp, c } = await openRoom();
  try {
    await sleep(1200);
    if (topic) {
      const hit = await cdp.ev(`(() => { const e = [...document.querySelectorAll('.topic-item')].find((x) => (x.innerText || '').trim() === ${JSON.stringify(topic)}); if (!e) return false; e.click(); return true; })()`);
      if (!hit) throw new Error(`找不到话题「${topic}」`);
      await sleep(1800);
    }
    const filled = await cdp.ev(`(() => { const ta = document.querySelector('#chatInput') || [...document.querySelectorAll('textarea')].find((t) => t.getAttribute('placeholder') === '我想说...'); if (!ta) return 'no textarea'; const setter = Object.getOwnPropertyDescriptor(HTMLTextAreaElement.prototype, 'value').set; setter.call(ta, ${JSON.stringify(text)}); ta.dispatchEvent(new Event('input', { bubbles: true })); return 'ok'; })()`);
    if (filled !== 'ok') throw new Error('找不到 AI互动室输入框');
    await sleep(600);
    const state = await cdp.ev(`(() => { const ta = document.querySelector('#chatInput'); const img = document.querySelector('.chat-room-submit img'); return { value: ta?.value || '', disabled: /cursor-not-allowed/.test(String(img?.className || '')) }; })()`);
    if (state.value.trim() !== text) throw new Error('输入框内容未生效');
    if (state.disabled) throw new Error('发送按钮仍是禁用状态');
    if (dryRun) { console.log(JSON.stringify({ ok: true, dryRun: true, topic: topic || '(当前话题)', chars: text.length, note: '已填入但未发送' }, null, 2)); return; }
    // 实测：外层 div.click() 不触发发送，要点里面的 img（真实鼠标点击落在 img 上）。
    const clicked = await cdp.ev(`(() => { const img = document.querySelector('.chat-room-submit img'); if (!img) return false; img.click(); return true; })()`);
    if (!clicked) throw new Error('找不到发送按钮 .chat-room-submit img');
    await sleep(2500);
    const after = await cdp.ev(`(() => ({ value: document.querySelector('#chatInput')?.value || '', text: (document.body.innerText || '').replace(/\\s+/g, ' ').slice(0, 4000) }))()`);
    const sent = after.value.trim() === '' || after.text.includes(text.slice(0, 20));
    const rec = { at: stamp(), key: KEY, topic: topic || '(当前话题)', chars: text.length, sent, preview: text.slice(0, 60) };
    appendJsonl(path.join(WORKDIR, `interact-log-${KEY}.jsonl`), rec);
    console.log(JSON.stringify({ ok: sent, ...rec }, null, 2));
    if (!sent) process.exitCode = 1;
  } finally { cdp.close(); }
}

async function main() {
  if (cmd === 'help' || cmd === '--help') { console.log('用法：node zhs-interact.mjs <topics|post> --workdir W --key mgmt [--topic 话题名] [--text-file f] [--dry-run] [--port 9222]'); return; }
  if (cmd === 'topics') return cmdTopics();
  if (cmd === 'post') return cmdPost();
  throw new Error('未知子命令：' + cmd);
}
main().then(() => process.exit(0)).catch((e) => { console.error('ERROR: ' + (e?.message || e)); process.exit(1); });
