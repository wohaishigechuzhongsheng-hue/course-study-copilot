#!/usr/bin/env node
/**
 * 智慧树新形态课程 · 掌握度练习（v2.1：本地题库缓存 + 0 token 自动连刷泵 + 紧凑输出）
 *
 * 子命令：
 *   scan   --workdir W --key mgmt [--full]
 *          抓 course-basic 写 mastery-<key>.json；默认输出紧凑汇总
 *   start  --workdir W --key mgmt --kid <knowledgeId>
 *          进入答题页抽题，先查 question-bank.json，写出 pending 与极简 unsolved-<key>-<kid>.json
 *   submit --workdir W --key mgmt --kid <kid> [--answers <answers.json>] [--next]
 *          合并题库命中项 + 新答案 → 填涂提交 → 满分(已答对===总题数)写入 verified，否则标 suspect；
 *          加 --next 时提交后继续自动连刷后续缓存命中轮次，直到遇到新题
 *   pump   --workdir W --key mgmt [--kid <kid>] [--max-attempts 5] [--max-auto-submits 20]
 *          自动推进：缓存全命中直接 0 token 提交并连刷；遇未命中/suspect 题立刻停下并输出 unsolved 文件
 *   status --workdir W --key mgmt [--full]
 *          汇总掌握度与本地题库进度
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  Cdp, sleep, parseArgv, argOf, workdirOf, ensureDir, readJsonSafe, writeJsonAtomic,
  appendJsonl, stamp,
} from './lib.mjs';
import {
  loadBank, saveBank, resolveQuestionsFromBank, recordAttemptOutcome,
  mergeSolvedAnswers, buildCompactUnsolvedBundle, bankStats,
} from './question-bank.mjs';

const BASE = 'https://ai-smart-course-student-pro.zhihuishu.com';
const argv = process.argv.slice(2);
const { positional, flags } = parseArgv(argv);
const cmd = positional[0] || 'help';
const PORT = Number(argOf(flags, 'port', process.env.ZHS_PORT || 9222));
const WORKDIR = workdirOf(flags);
const QUIZDIR = path.join(WORKDIR, 'quiz');
const FULL_OUT = flags.get('full') === true;

function outJson(obj) {
  console.log(FULL_OUT ? JSON.stringify(obj, null, 2) : JSON.stringify(obj));
}

function loadCourses() {
  const f = path.join(WORKDIR, 'courses.json');
  if (!fs.existsSync(f)) throw new Error(`缺少课程配置：${f}`);
  const j = readJsonSafe(f, null);
  if (!j || !Array.isArray(j.courses)) throw new Error(`courses.json 格式不对：${f}`);
  return j.courses;
}
function pickCourse(key) {
  const list = loadCourses();
  const c = list.find((x) => x.key === key);
  if (!c) throw new Error(`courses.json 里没有 key=${key}（现有：${list.map((x) => x.key).join(', ')}）`);
  return c;
}
function learnUrl(c, kid) {
  return `${BASE}/learnPage/${c.courseId}/${kid}/${c.catalogId}?catalogActiveTab=personal`;
}
function masteryFile(key) { return path.join(WORKDIR, `mastery-${key}.json`); }
function stateFile(key) { return path.join(WORKDIR, `state-mastery-${key}.json`); }
function bankFile() { return path.join(WORKDIR, 'question-bank.json'); }
function pendingFile(key, kid) { return path.join(QUIZDIR, `pending-${key}-${kid}.json`); }
function unsolvedFile(key, kid) { return path.join(QUIZDIR, `unsolved-${key}-${kid}.json`); }
function loadState(key) {
  const s = readJsonSafe(stateFile(key), null);
  return s && s.items ? s : { version: 2, key, items: {}, updatedAt: stamp() };
}
function saveState(key, st) { st.updatedAt = stamp(); writeJsonAtomic(stateFile(key), st); }

/* ------------------------------ 页面探针 ------------------------------ */
const EXTRACT_Q = `(() => {
  const q = document.querySelector('.questionContent');
  if (!q) return { err: 'no .questionContent' };
  const title = (q.querySelector('.letterSortNum')?.innerText || '').trim();
  const stem = (q.querySelector('.questionName .centent-pre')?.innerText || '').trim();
  const radios = [...q.querySelectorAll('ul.radio-view > li')].map((li) => ({
    letter: (li.querySelector('.letterSort')?.innerText || '').trim().replace(/\\.$/, ''),
    text: (li.querySelector('.stem')?.innerText || '').trim(),
    selected: !!li.querySelector('.checkIcon.checkedIcon'),
  }));
  const checks = [...q.querySelectorAll('.checkbox-views label.el-checkbox')].map((l) => ({
    letter: (l.querySelector('.letterSort')?.innerText || '').trim(),
    text: (l.querySelector('pre')?.innerText || l.querySelector('.el-checkbox__label')?.innerText || '').trim(),
    selected: !!l.querySelector('input')?.checked,
  }));
  let type = 'unknown';
  if (/单选/.test(title)) type = 'single';
  else if (/多选/.test(title)) type = 'multi';
  else if (/判断/.test(title)) type = 'judge';
  else if (/填空/.test(title)) type = 'blank';
  else if (/简答|问答|论述|主观|名词解释/.test(title)) type = 'essay';
  const options = radios.length ? radios : checks;
  const blanks = [...q.querySelectorAll('input[type=text], input:not([type]), textarea, [contenteditable=true]')].filter((e) => !e.closest('.upLoad')).length;
  return { title, type, stem, options, blanks };
})()`;

const NUMERIC_CARD = `[...document.querySelectorAll('.custom-tree-answer-normal')].filter((e) => /^\\d+$/.test((e.innerText || '').trim()))`;

async function getTotal(cdp) {
  return cdp.ev(`(${NUMERIC_CARD}).length`);
}

async function gotoQuestion(cdp, n) {
  const clicked = await cdp.ev(`(() => { const s = (${NUMERIC_CARD}).find((e) => e.innerText.trim() === '${n}'); if (!s) return false; s.click(); return true; })()`);
  if (!clicked) throw new Error(`答题卡里找不到题号 ${n}`);
  await cdp.waitFor(`(document.querySelector('.letterSortNum')?.innerText || '').trim()`, (t) => String(t).startsWith(`${n}.`), { timeoutMs: 8000, intervalMs: 250, label: `jump Q${n}` });
}

/** 遍历整卷题目（通过答题卡逐题跳转，不改变任何答案） */
async function dumpAll(cdp) {
  const total = await getTotal(cdp);
  if (!total) throw new Error('页面上找不到答题卡题号（不是掌握度答题页？）');
  const questions = [];
  for (let n = 1; n <= total; n += 1) {
    await gotoQuestion(cdp, n);
    const q = await cdp.ev(EXTRACT_Q);
    if (q.err) throw new Error(`Q${n} 抽取失败：${q.err}`);
    const numFromTitle = Number((q.title.match(/^(\d+)/) || [])[1]);
    questions.push({
      num: n,
      type: q.type,
      title: q.title.replace(/^\d+\.\s*/, ''),
      stem: q.stem,
      options: (q.options || []).map((o) => ({ letter: o.letter, text: o.text })),
      ...(q.blanks ? { blanks: q.blanks } : {}),
      ...(numFromTitle && numFromTitle !== n ? { warning: `页面题号 ${numFromTitle} 与答题卡 ${n} 不一致` } : {}),
    });
  }
  return { total, questions };
}

export function quizIdOf(questions) {
  const canonical = questions.map((q) => ({
    n: q.num, t: q.type, s: q.stem, o: q.options.map((o) => [o.letter, o.text]),
  }));
  return crypto.createHash('sha1').update(JSON.stringify(canonical)).digest('hex').slice(0, 16);
}

/* ------------------------------ scan ------------------------------ */
async function cmdScan() {
  const key = argOf(flags, 'key', null);
  if (!key) throw new Error('scan 需要 --key <课程key>');
  const c = pickCourse(key);
  const cdp = await Cdp.connect(PORT, (p) => /zhihuishu/.test(p.url));
  try {
    await cdp.send('Network.enable');
    try { await cdp.send('Network.setCacheDisabled', { cacheDisabled: true }); } catch { /* ignore */ }
    const cap = cdp.captureResponse('/knowledge-study/course-basic', 40000);
    await cdp.goto(`${BASE}/singleCourse/knowledgeStudy/${c.courseId}/${c.catalogId}`);
    await sleep(1800);
    try { await cdp.send('Page.reload', { ignoreCache: true }); } catch { /* ignore */ }
    let res;
    try { res = await cap.promise; }
    catch (e) {
      let href = ''; try { href = await cdp.ev('location.href'); } catch { /* ignore */ }
      if (href.includes('login')) throw new Error('未登录：页面跳到了登录页，请先在镜像 Edge 登录智慧树');
      throw new Error(`未捕获到 course-basic 响应（${e.message}）；href=${href.slice(0, 120)}`);
    }
    const json = JSON.parse(res.text);
    if (json.code !== 200 || !json.data) throw new Error(`course-basic 返回异常 code=${json.code} ${json.message || ''}`);
    const d = json.data;
    const items = [];
    for (const theme of d.cakeThemeList || []) {
      for (const k of theme.knowledgeList || []) {
        items.push({
          kid: String(k.knowledgeId), title: k.knowledgeName, theme: theme.themeName,
          mastery: Number(k.masteryPercentage ?? 0), progress: Number(k.studyProgress ?? 0),
          masteryState: k.masteryState ?? null, freeExam: Number(k.freeExam ?? 0),
        });
      }
    }
    const out = {
      scannedAt: stamp(), key, courseId: c.courseId, catalogId: c.catalogId, courseName: d.courseName || c.name,
      statistics: { ...(d.knowledgeStatistics || {}), masteryStatistics: d.masteryStatistics || {} },
      items,
    };
    writeJsonAtomic(masteryFile(key), out);
    const mastered = items.filter((x) => x.mastery >= 100).length;
    const need = items.filter((x) => x.mastery < 100 && !x.freeExam);
    const free = items.filter((x) => x.freeExam);
    const bank = bankStats(loadBank(bankFile()));
    const needList = need.map((x) => ({ kid: x.kid, title: x.title, mastery: x.mastery }));
    outJson({
      ok: true, file: masteryFile(key), course: out.courseName, total: items.length,
      masteryPercent: out.statistics.masteryPercentage ?? null, studyProgress: out.statistics.studyProgress ?? null,
      mastered, needCount: need.length, freeExam: free.length, bank,
      ...(FULL_OUT ? { need: needList } : { needPreview: needList.slice(0, 8), truncated: needList.length > 8 }),
    });
  } finally { cdp.close(); }
}

/* ------------------------------ 进入答题页并抽题 ------------------------------ */
async function enterQuizAndDump(cdp, c, kid) {
  await cdp.goto(learnUrl(c, kid));
  await cdp.waitFor(`(() => { const a = document.querySelector('.simplified-mastery__action'); return a ? (a.innerText || '').trim() : null; })()`,
    (t) => typeof t === 'string' && /去提升|去答题|去练习|开始|继续/.test(t), { timeoutMs: 60000, label: 'learnPage mastery action' });
  const info = await cdp.ev(`(() => { const a = document.querySelector('.simplified-mastery__action'); const t = document.body.innerText || ''; const m = t.match(/知识点最高掌握度：\\s*(\\d+)%/); return { href: location.href, action: (a?.innerText || '').trim(), mastery: m ? Number(m[1]) : null }; })()`);
  if (!/去提升|去答题|去练习|开始|继续/.test(info.action)) throw new Error(`该知识点当前不可提升（按钮：${info.action}）`);
  await cdp.ev(`document.querySelector('.simplified-mastery__action').click()`);
  const page = await cdp.waitFor(`(() => ({ href: location.href, hist: !!document.querySelector('.improve-btn'), quiz: location.hostname.includes('studentexamcomh5'), body: (document.body.innerText || '').slice(0, 160) }))()`,
    (v) => v && (v.hist || v.quiz), { timeoutMs: 30000, label: 'masteryHistory' });
  if (page.hist) {
    await cdp.ev(`document.querySelector('.improve-btn').click()`);
    await cdp.waitFor(`(() => ({ href: location.href, quiz: location.hostname.includes('studentexamcomh5'), q: !!document.querySelector('.questionContent'), body: (document.body.innerText || '').slice(0, 160) }))()`,
      (v) => v && v.quiz, { timeoutMs: 45000, label: 'quiz page' });
  }
  await sleep(1200);
  let d;
  try { d = await dumpAll(cdp); }
  catch (e) { throw new Error(`进入答题页后抽题失败：${e.message}；当前文本=${(await cdp.ev('(document.body.innerText||"").slice(0,200)')).replace(/\s+/g, ' ')}`); }
  const quizId = quizIdOf(d.questions);
  return { ...d, quizId, action: info.action, pageMastery: info.mastery };
}

function savePendingAndUnsolved(key, kid, d, lookup) {
  const pf = pendingFile(key, kid);
  const uf = unsolvedFile(key, kid);
  ensureDir(QUIZDIR);
  const payload = {
    generatedAt: stamp(), quizId: d.quizId,
    resolvedFromBank: lookup.resolved,
    bankStats: lookup.stats,
    instructions: '只把 unsolved/questions 里的 题干+选项+题型 注入答题模型；不要注入课程名、知识点名、账号或任何页面背景。',
    questions: d.questions,
  };
  writeJsonAtomic(pf, payload);
  if (lookup.unsolved.length) {
    const bundle = buildCompactUnsolvedBundle(lookup.unsolved, { mode: 'practice', fmt: 'zhs' });
    fs.writeFileSync(uf, JSON.stringify(bundle));
  } else if (fs.existsSync(uf)) {
    try { fs.rmSync(uf, { force: true }); } catch { /* ignore */ }
  }
  const st = loadState(key);
  const it = st.items[kid] || { title: '', attempts: [] };
  it.pending = { quizId: d.quizId, at: stamp(), questions: d.total, cached: lookup.stats.hit, unsolved: lookup.unsolved.length, file: pf, unsolvedFile: lookup.unsolved.length ? uf : null };
  if (it.status !== 'mastered') it.status = 'awaiting-answer';
  st.items[kid] = it;
  saveState(key, st);
  return { pf, uf: lookup.unsolved.length ? uf : null };
}

/* ------------------------------ start ------------------------------ */
async function cmdStart() {
  const key = argOf(flags, 'key', null);
  const kid = argOf(flags, 'kid', null);
  if (!key || !kid) throw new Error('start 需要 --key <课程key> --kid <knowledgeId>');
  const c = pickCourse(key);
  const cdp = await Cdp.connect(PORT, (p) => /zhihuishu/.test(p.url));
  try {
    const d = await enterQuizAndDump(cdp, c, kid);
    const bank = loadBank(bankFile());
    const lookup = resolveQuestionsFromBank(bank, d.questions, { format: 'zhs', allowAutoFill: true });
    const { pf, uf } = savePendingAndUnsolved(key, kid, d, lookup);
    outJson({
      ok: true, key, kid, quizId: d.quizId, total: d.total,
      cached: lookup.stats.hit, unsolved: lookup.unsolved.length, suspect: lookup.stats.suspect,
      allCached: lookup.unsolved.length === 0,
      unsolvedFile: uf, pendingFile: pf, action: d.action, pageMastery: d.pageMastery,
    });
  } finally { cdp.close(); }
}

/* ------------------------------ 答案规范化与提交 ------------------------------ */
export function normalizeAnswerValue(v, q) {
  if (v == null) return [];
  let arr = Array.isArray(v) ? v.map(String) : [String(v)];
  let out = [];
  for (const raw of arr) {
    const s = raw.trim();
    if (!s) continue;
    if (/^(对|正确|是|true|T)$/i.test(s)) { out.push('A'); continue; }
    if (/^(错|错误|否|false|F)$/i.test(s)) { out.push('B'); continue; }
    const cleaned = s.replace(/[\s,，、;；|/]+/g, '');
    if (/^[A-Ha-h]+$/.test(cleaned) && cleaned.length > 1) out.push(...cleaned.toUpperCase().split(''));
    else out.push(cleaned.toUpperCase());
  }
  out = [...new Set(out)];
  const valid = new Set(q.options.map((o) => o.letter));
  const bad = out.filter((x) => !valid.has(x));
  if (bad.length) throw new Error(`第 ${q.num} 题答案 ${bad.join(',')} 不在选项 ${[...valid].join(',')} 中`);
  return out;
}

export function normalizeAnswers(raw, questions) {
  const map = raw && raw.answers ? raw.answers : raw;
  const res = {};
  for (const q of questions) {
    let v;
    if (Array.isArray(map)) { const f = map.find((x) => Number(x.num ?? x.question ?? x.n) === q.num); v = f ? (f.answer ?? f.answers ?? f.value) : undefined; }
    else v = map[String(q.num)] ?? map[q.num];
    if (v === undefined) throw new Error(`answers 缺少第 ${q.num} 题`);
    res[q.num] = normalizeAnswerValue(v, q);
    if (q.type !== 'multi' && res[q.num].length !== 1) throw new Error(`第 ${q.num} 题（${q.type}）只能有 1 个答案，收到 ${res[q.num].join(',')}`);
  }
  return res;
}

async function fillOne(cdp, q, target) {
  await gotoQuestion(cdp, q.num);
  const info = await cdp.ev(`(() => { const q = document.querySelector('.questionContent'); return { radios: [...q.querySelectorAll('ul.radio-view > li')].length, checks: [...q.querySelectorAll('.checkbox-views label.el-checkbox')].length }; })()`);
  if (info.radios) {
    for (const letter of target) {
      const r = await cdp.ev(`(() => { const li = [...document.querySelectorAll('.questionContent ul.radio-view > li')].find((li) => ((li.querySelector('.letterSort')?.innerText || '').trim().replace(/\\.$/, '')) === ${JSON.stringify(letter)}); if (!li) return 'no option'; if (!li.querySelector('.checkIcon.checkedIcon')) li.click(); return 'ok'; })()`);
      if (r !== 'ok') throw new Error(`Q${q.num} 单选项 ${letter} 点击失败：${r}`);
    }
    await sleep(350);
    const state = await cdp.ev(`JSON.stringify([...document.querySelectorAll('.questionContent ul.radio-view > li')].map((li) => ({ l: (li.querySelector('.letterSort')?.innerText || '').trim().replace(/\\.$/, ''), on: !!li.querySelector('.checkIcon.checkedIcon') })))`);
    const on = JSON.parse(state).filter((x) => x.on).map((x) => x.l);
    if (on.join(',') !== target.join(',')) throw new Error(`Q${q.num} 单选校验失败：期望 ${target.join(',')}，实际 ${on.join(',') || '未选'}`);
  } else if (info.checks) {
    const letters = await cdp.ev(`JSON.stringify([...document.querySelectorAll('.questionContent .checkbox-views label.el-checkbox')].map((l) => (l.querySelector('.letterSort')?.innerText || '').trim()))`);
    for (const letter of JSON.parse(letters)) {
      const want = target.includes(letter);
      const r = await cdp.ev(`(() => { const l = [...document.querySelectorAll('.questionContent .checkbox-views label.el-checkbox')].find((l) => ((l.querySelector('.letterSort')?.innerText || '').trim()) === ${JSON.stringify(letter)}); if (!l) return 'no option'; const on = !!l.querySelector('input')?.checked; if (on !== ${want}) l.click(); return 'ok'; })()`);
      if (r !== 'ok') throw new Error(`Q${q.num} 多选项 ${letter} 点击失败：${r}`);
    }
    await sleep(350);
    const state = await cdp.ev(`JSON.stringify([...document.querySelectorAll('.questionContent .checkbox-views label.el-checkbox')].map((l) => ({ l: (l.querySelector('.letterSort')?.innerText || '').trim(), on: !!l.querySelector('input')?.checked })))`);
    const on = JSON.parse(state).filter((x) => x.on).map((x) => x.l).sort();
    const want = [...target].sort();
    if (on.join(',') !== want.join(',')) throw new Error(`Q${q.num} 多选校验失败：期望 ${want.join(',')}，实际 ${on.join(',') || '未选'}`);
  } else {
    throw new Error(`Q${q.num}（${q.type || '未知题型'}）不是可自动填涂的客观题（填空题/主观题需人工或另行适配）`);
  }
}

async function readAnswerSheet(cdp) {
  return cdp.ev(`(() => { const nums = ${NUMERIC_CARD}; return { total: nums.length, answered: nums.filter((e) => e.classList.contains('answer')).length, progress: (document.body.innerText.match(/答题进度\\s*([\\d.]+)%/) || [])[1] || null }; })()`);
}

export function parseResult(text) {
  const t = String(text || '');
  const mM = t.match(/(\d+)%\s*\n\s*掌握度\s*\n\s*([+-]?\d+)%/);
  const bestM = t.match(/最好成绩\s*(\d+)%/);
  const ctM = t.match(/总题数\s*\n\s*(\d+)\s*\n\s*已答对\s*\n\s*(\d+)/);
  const total = ctM ? Number(ctM[1]) : null;
  const correct = ctM ? Number(ctM[2]) : null;
  return {
    mastery: mM ? Number(mM[1]) : null,
    delta: mM ? Number(mM[2]) : null,
    best: bestM ? Number(bestM[1]) : null,
    total,
    correct,
    allCorrect: total != null && total > 0 && correct != null && correct === total,
  };
}

/** 在当前已打开的答题页执行填涂、校验、提交与题库写回。 */
async function fillAndSubmitCurrentQuiz(cdp, key, kid, d, mergedRaw, { answersFile = '(auto-bank)', usedBankCount = 0 } = {}) {
  const answers = normalizeAnswers(mergedRaw, d.questions);
  for (const q of d.questions) await fillOne(cdp, q, answers[q.num]);

  await gotoQuestion(cdp, 1);
  let sheet = null;
  for (let i = 0; i < 8; i += 1) {
    await sleep(500);
    sheet = await readAnswerSheet(cdp);
    if (sheet.total && sheet.answered === sheet.total) break;
    await gotoQuestion(cdp, d.total);
    await sleep(300);
    await gotoQuestion(cdp, 1);
  }
  if (!sheet || sheet.answered !== sheet.total) throw new Error(`答题卡未完成（${JSON.stringify(sheet)}），拒绝提交`);
  const clicked = await cdp.ev(`(() => { const b = document.querySelector('.reviewDone'); if (!b) return false; b.click(); return true; })()`);
  if (!clicked) throw new Error('找不到「提交作业」按钮（.reviewDone），未提交');
  await sleep(1000);
  const dlg = await cdp.ev(`(() => { const els = [...document.querySelectorAll('.el-message-box, .el-dialog__wrapper')].filter((e) => getComputedStyle(e).display !== 'none' && /提交|确定|确认/.test(e.innerText || '')); return els.length ? (els[0].innerText || '').replace(/\\s+/g, ' ').slice(0, 200) : ''; })()`);
  if (dlg) throw new Error(`提交后出现确认弹窗，未自动确认：${dlg}`);
  await cdp.waitFor(`location.href.includes('/point/') || /已答对/.test(document.body.innerText || '')`, Boolean, { timeoutMs: 25000, intervalMs: 500, label: 'result page' });
  await sleep(1200);
  const url = await cdp.ev('location.href');
  const text = await cdp.ev('document.body.innerText || ""');
  const r = parseResult(text);
  if (r.mastery == null) throw new Error(`已点击提交但未能解析结果页（url=${url.slice(0, 100)}）：${text.replace(/\s+/g, ' ').slice(0, 200)}`);

  // 按满分信号更新本地题库（整卷全对 → verified；非满分 → 仅未验证题标 suspect）
  const st = loadState(key);
  const m = readJsonSafe(masteryFile(key), null);
  const mItem = Array.isArray(m?.items) ? m.items.find((x) => String(x.kid) === String(kid)) : null;
  const coursesDoc = readJsonSafe(path.join(WORKDIR, 'courses.json'), null);
  const courseCfg = Array.isArray(coursesDoc?.courses) ? coursesDoc.courses.find((x) => x.key === key) : null;
  const courseName = m?.courseName || courseCfg?.name || courseCfg?.title || '';
  const kpTitle = st.items?.[kid]?.title || mItem?.title || '';

  const bank = loadBank(bankFile());
  const bankUpdate = recordAttemptOutcome(bank, d.questions, answers, {
    allCorrect: r.allCorrect,
    source: `zhs:${key}:${kid}`,
    meta: { platform: 'zhihuishu', course: courseName || key, topic: kpTitle || kid, taskTitle: kpTitle || kid },
  });
  saveBank(bankFile(), bank);

  const it = st.items[kid] || { title: '', attempts: [] };
  const attempt = { at: stamp(), quizId: d.quizId, score: r.mastery, mastery: r.mastery, delta: r.delta, best: r.best, correct: r.correct, total: r.total, answersFile, usedBankCount };
  it.attempts = Array.isArray(it.attempts) ? it.attempts : [];
  it.attempts.push(attempt);
  let streak = 0;
  for (let i = it.attempts.length - 1; i >= 0; i -= 1) { if (Number(it.attempts[i].score) >= 90) streak += 1; else break; }
  it.mastery = r.mastery; it.best = r.best ?? it.best ?? null; it.streakHigh = streak;
  it.status = r.mastery >= 100 ? 'mastered' : 'retry';
  delete it.pending;
  st.items[kid] = it;
  saveState(key, st);
  const uf = unsolvedFile(key, kid);
  if (fs.existsSync(uf)) { try { fs.rmSync(uf, { force: true }); } catch { /* ignore */ } }
  appendJsonl(path.join(QUIZDIR, `attempts-${key}.jsonl`), { key, kid, ...attempt, streakHigh: streak, status: it.status, resultUrl: url });
  return { ok: true, key, kid, quizId: d.quizId, result: r, streakHigh: streak, status: it.status, attempts: it.attempts.length, bankUpdate };
}

/* ------------------------------ pump 引擎 ------------------------------ */
function pickNextNeedKid(key, preferredKid, maxAttempts) {
  const st = loadState(key);
  if (preferredKid) {
    const s = st.items[preferredKid];
    if (s?.status === 'mastered' || (s?.mastery ?? 0) >= 100) return { kid: null, reason: 'target-mastered', remainingNeed: 0, maxedOut: 0 };
    if ((s?.attempts?.length || 0) >= maxAttempts) return { kid: null, reason: 'target-max-attempts', remainingNeed: 1, maxedOut: 1 };
    return { kid: preferredKid, reason: 'target' };
  }
  const m = readJsonSafe(masteryFile(key), null);
  if (!m || !Array.isArray(m.items)) throw new Error(`缺少 ${masteryFile(key)}，请先运行 scan`);
  let remainingNeed = 0;
  let maxedOut = 0;
  let candidate = null;
  for (const x of m.items) {
    if (x.freeExam) continue;
    const s = st.items[x.kid];
    const mastery = s?.mastery ?? x.mastery;
    const done = s?.status === 'mastered' || mastery >= 100;
    if (done) continue;
    remainingNeed += 1;
    const tries = s?.attempts?.length || 0;
    if (tries >= maxAttempts) { maxedOut += 1; continue; }
    if (!candidate) candidate = x.kid;
  }
  return { kid: candidate, remainingNeed, maxedOut };
}

async function runPumpLoop(cdp, c, key, { preferredKid = null, maxAttempts = 5, maxAutoSubmits = 20 } = {}) {
  const autoHistory = [];
  for (let round = 0; round < maxAutoSubmits; round += 1) {
    const pick = pickNextNeedKid(key, preferredKid, maxAttempts);
    if (!pick.kid) {
      return {
        ok: true, status: 'idle', key,
        reason: pick.reason || (pick.remainingNeed === 0 ? 'all-mastered' : 'max-attempts-reached'),
        remainingNeed: pick.remainingNeed ?? 0, maxedOut: pick.maxedOut ?? 0,
        autoSubmitted: autoHistory.length, autoHistory,
        bank: bankStats(loadBank(bankFile())),
      };
    }
    const kid = pick.kid;
    const d = await enterQuizAndDump(cdp, c, kid);
    const bank = loadBank(bankFile());
    const lookup = resolveQuestionsFromBank(bank, d.questions, { format: 'zhs', allowAutoFill: true });

    if (lookup.unsolved.length === 0 && d.questions.length > 0) {
      // 100% 命中已验证本地题库：0 token 直接填涂提交并继续连刷！
      const sub = await fillAndSubmitCurrentQuiz(cdp, key, kid, d, lookup.resolved, {
        answersFile: '(auto-bank)',
        usedBankCount: lookup.stats.hit,
      });
      autoHistory.push({ kid, mastery: sub.result.mastery, correct: `${sub.result.correct}/${sub.result.total}`, status: sub.status, attempts: sub.attempts });
      // 如果非满分，下一轮会重新抽题且未验证项已被标 suspect，不会死循环
      continue;
    }

    const { pf, uf } = savePendingAndUnsolved(key, kid, d, lookup);
    return {
      ok: true, status: 'need_answers', key, kid, quizId: d.quizId,
      total: d.total, cached: lookup.stats.hit, unsolved: lookup.unsolved.length, suspect: lookup.stats.suspect,
      unsolvedFile: uf, pendingFile: pf,
      autoSubmitted: autoHistory.length, autoHistory,
      bank: bankStats(bank),
    };
  }
  return {
    ok: true, status: 'batch_limit', key,
    note: `达到单次最大自动提交次数 (${maxAutoSubmits})，可继续调用 pump`,
    autoSubmitted: autoHistory.length, autoHistory,
    bank: bankStats(loadBank(bankFile())),
  };
}

async function cmdSubmit() {
  const key = argOf(flags, 'key', null);
  const kid = argOf(flags, 'kid', null);
  const answersArg = argOf(flags, 'answers', null);
  const doNext = flags.get('next') === true || flags.get('pump') === true;
  if (!key || !kid) throw new Error('submit 需要 --key <课程key> --kid <knowledgeId> [--answers <answers.json>]');

  let rawAnswers = null;
  let answersFile = '(auto-bank)';
  if (answersArg) {
    answersFile = path.resolve(answersArg);
    if (!fs.existsSync(answersFile)) throw new Error(`answers 文件不存在：${answersFile}`);
    rawAnswers = JSON.parse(fs.readFileSync(answersFile, 'utf8'));
  }

  const cdp = await Cdp.connect(PORT, (p) => p.url.includes('studentexamcomh5'));
  try {
    const href = await cdp.ev('location.href');
    if (!href.includes('studentexamcomh5')) throw new Error(`当前页不是答题页：${href.slice(0, 100)}。请先运行 start 或 pump。`);
    await cdp.waitFor(`!!document.querySelector('.questionContent')`, Boolean, { timeoutMs: 20000, label: 'quiz content' });
    const dumped = await dumpAll(cdp);
    const quizId = quizIdOf(dumped.questions);
    const d = { ...dumped, quizId };
    const pf = pendingFile(key, kid);
    const pending = readJsonSafe(pf, null);
    if (pending && pending.quizId && pending.quizId !== quizId) {
      throw new Error(`当前题面（${quizId}）与 pending（${pending.quizId}）不一致：可能已过期或重新抽题，请重新 start/pump。未提交。`);
    }

    // 优先使用 pending 里已解析好的题库命中项，若无则实时再查一次题库
    let resolvedFromBank = pending?.resolvedFromBank || null;
    if (!resolvedFromBank) {
      resolvedFromBank = resolveQuestionsFromBank(loadBank(bankFile()), d.questions, { format: 'zhs', allowAutoFill: true }).resolved;
    }
    const mergedRaw = mergeSolvedAnswers(resolvedFromBank, rawAnswers, d.questions);
    const usedBankCount = Object.keys(resolvedFromBank || {}).length;
    const res = await fillAndSubmitCurrentQuiz(cdp, key, kid, d, mergedRaw, { answersFile, usedBankCount });

    if (doNext) {
      const c = pickCourse(key);
      const maxAttempts = Number(argOf(flags, 'max-attempts', 5));
      const maxAutoSubmits = Number(argOf(flags, 'max-auto-submits', 20));
      const keepKid = flags.get('same-kid') === true ? kid : null;
      const next = await runPumpLoop(cdp, c, key, { preferredKid: keepKid, maxAttempts, maxAutoSubmits });
      outJson({ ...res, next });
      return;
    }
    outJson(res);
  } finally { cdp.close(); }
}

async function cmdPump() {
  const key = argOf(flags, 'key', null);
  if (!key) throw new Error('pump 需要 --key <课程key>');
  const c = pickCourse(key);
  const preferredKid = argOf(flags, 'kid', null);
  const maxAttempts = Number(argOf(flags, 'max-attempts', 5));
  const maxAutoSubmits = Number(argOf(flags, 'max-auto-submits', 20));
  const cdp = await Cdp.connect(PORT, (p) => /zhihuishu/.test(p.url));
  try {
    const res = await runPumpLoop(cdp, c, key, { preferredKid, maxAttempts, maxAutoSubmits });
    outJson(res);
  } finally { cdp.close(); }
}

/* ------------------------------ status ------------------------------ */
function cmdStatus() {
  const key = argOf(flags, 'key', null);
  if (!key) throw new Error('status 需要 --key <课程key>');
  const m = readJsonSafe(masteryFile(key), null);
  const st = loadState(key);
  const items = (m?.items || []).map((x) => {
    const s = st.items[x.kid];
    return { kid: x.kid, title: x.title, mastery: s?.mastery ?? x.mastery, status: s?.status || (x.mastery >= 100 ? 'mastered' : 'pending'), attempts: s?.attempts?.length || 0, freeExam: !!x.freeExam };
  });
  const need = items.filter((x) => !x.freeExam && x.status !== 'mastered' && x.mastery < 100);
  const bank = bankStats(loadBank(bankFile()));
  outJson({
    key, scannedAt: m?.scannedAt || null, total: items.length, need: need.length, bank,
    ...(FULL_OUT ? { items: need } : { needPreview: need.slice(0, 8), truncated: need.length > 8 }),
  });
}

async function main() {
  if (cmd === 'help' || cmd === '--help' || cmd === '-h') {
    console.log('用法：node zhs-mastery.mjs <scan|start|submit|pump|status> --workdir W --key <课程key> [--kid <knowledgeId>] [--answers answers.json] [--next] [--max-attempts 5] [--max-auto-submits 20] [--full] [--port 9222]');
    return;
  }
  if (cmd === 'scan') return cmdScan();
  if (cmd === 'start') return cmdStart();
  if (cmd === 'submit') return cmdSubmit();
  if (cmd === 'pump') return cmdPump();
  if (cmd === 'status') return cmdStatus();
  throw new Error(`未知子命令：${cmd}（可用：scan start submit pump status）`);
}

const isEntry = process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href;
if (isEntry) {
  main().then(() => process.exit(0)).catch((e) => { console.error('ERROR: ' + (e?.message || e)); process.exit(1); });
}
