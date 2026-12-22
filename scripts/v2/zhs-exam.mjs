#!/usr/bin/env node
/**
 * 智慧树 v2 · 考试（全自动：做完 → 复审 → 确认无误 → 交卷）
 *
 * 2026-12-21 用户更新约束（覆盖旧的人工审核闸门）：
 *  - 考试不再人工审核，也不再等待用户回复「提交」或任何确认口令。
 *  - 流程：取题 → 作答 → 填完整卷 → 自动复审（逐题读回实际选项与答案比对，答题卡必须填满）
 *          → 确认无误后直接交卷 → 读结果并报告；复审不通过则拒绝交卷并标 needs-review。
 *  - 模型层仍应在交卷前独立复查整卷（漏选、错位、反向题），疑题再联网核对。
 *
 * 子命令：
 *   dump    --workdir W --id <examId>                读取当前打开的考试答题页，写 exam/pending-<id>.json（待答）
 *   fill    --workdir W --id <id> --answers <file>   填涂 → 读回复审 → 通过则自动交卷；写 review-<id>.md
 *           --no-submit                              只填并复审，不交卷（调试/人工检查用）
 *   approve --workdir W --id <id>                    恢复用：对已填答卷重新复审，通过后交卷（无需口令）
 *   deadline --workdir W --id <id>                   读取剩余时间；≤60 秒且复审通过时按已填答案自动交卷
 *   status  --workdir W --id <id>
 *
 * 说明：当前账号考试待办为空（2026-12-21），本模块按 studentexamcomh5 的「作业考试」页面结构编写，
 * 尚未在真实考试上实测；正式考试若为其它前端，会因找不到 .questionContent / .reviewDone 而拒绝操作，不会盲点。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  Cdp, sleep, parseArgv, argOf, workdirOf, ensureDir, readJsonSafe, writeJsonAtomic, stamp,
} from './lib.mjs';
import {
  loadBank, resolveQuestionsFromBank, buildCompactUnsolvedBundle,
} from './question-bank.mjs';

const argv = process.argv.slice(2);
const { positional, flags } = parseArgv(argv);
const cmd = positional[0] || 'help';
const PORT = Number(argOf(flags, 'port', process.env.ZHS_PORT || 9222));
const WORKDIR = workdirOf(flags);
const EXDIR = path.join(WORKDIR, 'exam');
const ID = argOf(flags, 'id', null);
const FULL_OUT = flags.get('full') === true;
const outJson = (obj) => console.log(FULL_OUT ? JSON.stringify(obj, null, 2) : JSON.stringify(obj));

function examIdFromUrl(url) {
  const m = String(url).match(/studentReviewTestOrExam\/(\d+)/);
  return m ? m[1] : null;
}
function pendingPath(id) { return path.join(EXDIR, `pending-${id}.json`); }
function unsolvedExamPath(id) { return path.join(EXDIR, `unsolved-${id}.json`); }
function reviewPath(id) { return path.join(EXDIR, `review-${id}.md`); }
function bankPath() { return path.join(WORKDIR, 'question-bank.json'); }

const EXTRACT_Q = `(() => {
  const q = document.querySelector('.questionContent');
  if (!q) return { err: 'no .questionContent' };
  const title = (q.querySelector('.letterSortNum')?.innerText || '').trim();
  const stem = (q.querySelector('.questionName .centent-pre')?.innerText || '').trim();
  const radios = [...q.querySelectorAll('ul.radio-view > li')].map((li) => ({ letter: (li.querySelector('.letterSort')?.innerText || '').trim().replace(/\\.$/, ''), text: (li.querySelector('.stem')?.innerText || '').trim(), selected: !!li.querySelector('.checkIcon.checkedIcon') }));
  const checks = [...q.querySelectorAll('.checkbox-views label.el-checkbox')].map((l) => ({ letter: (l.querySelector('.letterSort')?.innerText || '').trim(), text: (l.querySelector('pre')?.innerText || l.querySelector('.el-checkbox__label')?.innerText || '').trim(), selected: !!l.querySelector('input')?.checked }));
  let type = 'unknown';
  if (/单选/.test(title)) type = 'single'; else if (/多选/.test(title)) type = 'multi'; else if (/判断/.test(title)) type = 'judge'; else if (/填空/.test(title)) type = 'blank'; else if (/简答|问答|论述|主观|名词解释/.test(title)) type = 'essay';
  return { title, type, stem, options: radios.length ? radios : checks };
})()`;
const NUMERIC = `[...document.querySelectorAll('.custom-tree-answer-normal')].filter((e) => /^\\d+$/.test((e.innerText || '').trim()))`;

async function gotoQ(cdp, n) {
  const ok = await cdp.ev(`(() => { const s = (${NUMERIC}).find((e) => e.innerText.trim() === '${n}'); if (!s) return false; s.click(); return true; })()`);
  if (!ok) throw new Error('答题卡里找不到题号 ' + n);
  await cdp.waitFor(`(document.querySelector('.letterSortNum')?.innerText || '').trim()`, (t) => String(t).startsWith(`${n}.`), { timeoutMs: 8000, intervalMs: 250, label: `jump Q${n}` });
}

async function dumpAll(cdp) {
  const total = await cdp.ev(`(${NUMERIC}).length`);
  if (!total) throw new Error('页面上没有答题卡题号（不是考试答题页？）');
  const questions = [];
  for (let n = 1; n <= total; n += 1) {
    await gotoQ(cdp, n);
    const q = await cdp.ev(EXTRACT_Q);
    if (q.err) throw new Error(`Q${n}: ${q.err}`);
    questions.push({ num: n, type: q.type, title: q.title.replace(/^\d+\.\s*/, ''), stem: q.stem, options: q.options.map((o) => ({ letter: o.letter, text: o.text })) });
  }
  return { total, questions };
}

async function readCountdown(cdp) {
  return cdp.ev(`(() => { const t = (document.body.innerText || '').replace(/\\s+/g, ' '); const m = t.match(/(?:剩余时间|倒计时|剩余)[：: ]*\\s*(\\d{1,2}):(\\d{2})(?::(\\d{2}))?/); if (!m) return null; const a = Number(m[1]), b = Number(m[2]), c = m[3] !== undefined ? Number(m[3]) : null; return c === null ? a * 60 + b : a * 3600 + b * 60 + c; })()`);
}

async function answerSheet(cdp) {
  return cdp.ev(`(() => { const nums = ${NUMERIC}; return { total: nums.length, answered: nums.filter((e) => e.classList.contains('answer')).length, progress: (document.body.innerText.match(/答题进度\\s*([\\d.]+)%/) || [])[1] || null }; })()`);
}

async function connectQuiz() {
  const cdp = await Cdp.connect(PORT, (p) => p.url.includes('studentexamcomh5'));
  const href = await cdp.ev('location.href');
  if (!href.includes('studentexamcomh5')) { cdp.close(); throw new Error('当前页不是作业/考试答题页：' + href.slice(0, 120)); }
  const id = ID || examIdFromUrl(href);
  if (!id) { cdp.close(); throw new Error('无法从 URL 解析 examId，请传 --id'); }
  return { cdp, id, href };
}

function normalizeVal(v) {
  if (v == null) return [];
  let arr = Array.isArray(v) ? v.map(String) : [String(v)];
  let out = [];
  for (const raw of arr) {
    const s = raw.trim(); if (!s) continue;
    if (/^(对|正确|是|true|T)$/i.test(s)) { out.push('A'); continue; }
    if (/^(错|错误|否|false|F)$/i.test(s)) { out.push('B'); continue; }
    const cleaned = s.replace(/[\s,，、;；|/]+/g, '');
    if (/^[A-Ha-h]+$/.test(cleaned) && cleaned.length > 1) out.push(...cleaned.toUpperCase().split('')); else out.push(cleaned.toUpperCase());
  }
  return [...new Set(out)];
}
function normalizeAnswers(raw, questions) {
  const map = raw && raw.answers ? raw.answers : raw;
  const res = {};
  for (const q of questions) {
    const v = Array.isArray(map) ? (map.find((x) => Number(x.num ?? x.n) === q.num)?.answer) : (map[String(q.num)] ?? map[q.num]);
    if (v === undefined) throw new Error(`answers 缺少第 ${q.num} 题`);
    res[q.num] = normalizeVal(v);
    const valid = new Set(q.options.map((o) => o.letter));
    if (!res[q.num].length || res[q.num].some((x) => !valid.has(x))) throw new Error(`第 ${q.num} 题答案不在选项内`);
    if (q.type !== 'multi' && res[q.num].length !== 1) throw new Error(`第 ${q.num} 题只能选 1 项`);
  }
  return res;
}

async function fillQuestion(cdp, q, target) {
  await gotoQ(cdp, q.num);
  const info = await cdp.ev(`(() => { const q = document.querySelector('.questionContent'); return { radios: q.querySelectorAll('ul.radio-view > li').length, checks: q.querySelectorAll('.checkbox-views label.el-checkbox').length }; })()`);
  if (info.radios) {
    for (const letter of target) {
      const r = await cdp.ev(`(() => { const li = [...document.querySelectorAll('.questionContent ul.radio-view > li')].find((li) => ((li.querySelector('.letterSort')?.innerText || '').trim().replace(/\\.$/, '')) === ${JSON.stringify(letter)}); if (!li) return 'no option'; if (!li.querySelector('.checkIcon.checkedIcon')) li.click(); return 'ok'; })()`);
      if (r !== 'ok') throw new Error(`Q${q.num} 选项 ${letter} 点击失败`);
    }
  } else if (info.checks) {
    const letters = JSON.parse(await cdp.ev(`JSON.stringify([...document.querySelectorAll('.questionContent .checkbox-views label.el-checkbox')].map((l) => (l.querySelector('.letterSort')?.innerText || '').trim()))`));
    for (const letter of letters) {
      const want = target.includes(letter);
      await cdp.ev(`(() => { const l = [...document.querySelectorAll('.questionContent .checkbox-views label.el-checkbox')].find((l) => ((l.querySelector('.letterSort')?.innerText || '').trim()) === ${JSON.stringify(letter)}); const on = !!l.querySelector('input')?.checked; if (on !== ${want}) l.click(); })()`);
    }
  } else throw new Error(`Q${q.num} 题型 ${q.type} 暂不支持自动填涂`);
  await sleep(300);
}

/** 读回复审：逐题跳到答题卡，读取页面实际选中的选项，与答案文件规范化后的答案比对。 */
async function readSelected(cdp, q) {
  await gotoQ(cdp, q.num);
  const sel = await cdp.ev(`(() => {
    const q = document.querySelector('.questionContent');
    if (!q) return { err: 'no .questionContent' };
    const radios = [...q.querySelectorAll('ul.radio-view > li')].filter((li) => !!li.querySelector('.checkIcon.checkedIcon')).map((li) => (li.querySelector('.letterSort')?.innerText || '').trim().replace(/\\.$/, ''));
    const checks = [...q.querySelectorAll('.checkbox-views label.el-checkbox')].filter((l) => !!l.querySelector('input')?.checked).map((l) => (l.querySelector('.letterSort')?.innerText || '').trim());
    return radios.length ? radios : checks;
  })()`);
  if (sel && sel.err) throw new Error(`Q${q.num}: ${sel.err}`);
  return [...new Set(sel || [])].sort();
}

async function reviewQuestions(cdp, questions, answers) {
  const mismatches = [];
  for (const q of questions) {
    const expected = [...new Set((answers?.[q.num] || answers?.[String(q.num)] || []).map(String))].sort();
    const actual = await readSelected(cdp, q);
    if (expected.join(',') !== actual.join(',')) mismatches.push({ num: q.num, expected, actual });
  }
  return { ok: mismatches.length === 0, checked: questions.length, mismatches, reviewedAt: stamp() };
}

function answerTable(pending) {
  const rv = pending.review || {};
  const lines = [`# 考试答卷与自动复审记录 · ${pending.title || pending.examId}`, '', `- examId：${pending.examId}`, `- 状态：**${pending.status}**（新约束：复审通过即自动交卷，不再等用户确认）`, `- 已填：${pending.answered}/${pending.total}`, `- 读回复审：${rv.ok ? `通过（${rv.checked}/${pending.total} 题与答案一致）` : `未通过（不一致 ${rv.mismatches?.length ?? '?'} 题）`}`, `- 交卷时间：${pending.submittedAt || '尚未交卷'}`, ''];
  lines.push('| 题号 | 题型 | 我选的答案 | 依据/信心 |', '| --- | --- | --- | --- |');
  for (const q of pending.questions) lines.push(`| ${q.num} | ${q.title} | ${(pending.answers?.[q.num] || []).join('、') || '未填'} | ${q.reason || q.confidence || '-'} |`);
  lines.push('', '> 自动复审通过后直接交卷；若读回不一致，状态为 needs-review，不交卷并报告。');
  return lines.join('\n') + '\n';
}

async function cmdDump() {
  const { cdp, id, href } = await connectQuiz();
  try {
    const d = await dumpAll(cdp);
    ensureDir(EXDIR);
    // 考试仍保留整卷供模型复查（allowAutoFill: false），但把平时已验证题目附带 bankHint 减少重复联网搜索
    const bank = loadBank(bankPath());
    const lookup = resolveQuestionsFromBank(bank, d.questions, { format: 'zhs', allowAutoFill: false });
    const uf = unsolvedExamPath(id);
    fs.writeFileSync(uf, JSON.stringify(buildCompactUnsolvedBundle(lookup.unsolved, { mode: 'exam', fmt: 'zhs' })));
    const payload = { examId: id, examUrl: href, title: argOf(flags, 'title', `考试 ${id}`), dumpedAt: stamp(), status: 'awaiting-answer', total: d.total, bankHints: lookup.stats.hit, questions: d.questions };
    writeJsonAtomic(pendingPath(id), payload);
    outJson({ ok: true, id, total: d.total, bankHints: lookup.stats.hit, unsolvedFile: uf, pendingFile: pendingPath(id) });
  } finally { cdp.close(); }
}

async function cmdFill() {
  const { cdp, id } = await connectQuiz();
  try {
    const answersArg = argOf(flags, 'answers', null);
    if (!answersArg) throw new Error('fill 需要 --answers <file>');
    const raw = JSON.parse(fs.readFileSync(path.resolve(answersArg), 'utf8'));
    const d = await dumpAll(cdp);
    const answers = normalizeAnswers(raw, d.questions);
    for (const q of d.questions) await fillQuestion(cdp, q, answers[q.num]);
    await gotoQ(cdp, 1);
    let sheet = await answerSheet(cdp);
    for (let i = 0; i < 8 && sheet.answered !== sheet.total; i += 1) { await sleep(500); await gotoQ(cdp, d.total); await sleep(200); await gotoQ(cdp, 1); sheet = await answerSheet(cdp); }
    if (sheet.answered !== sheet.total) throw new Error(`答题卡未填满（${JSON.stringify(sheet)}），未进入复审`);
    const review = await reviewQuestions(cdp, d.questions, answers);
    const prev = readJsonSafe(pendingPath(id), {}) || {};
    const pending = {
      ...prev, examId: id, title: prev.title || `考试 ${id}`, total: d.total, questions: d.questions.map((q) => ({ ...q, reason: raw.reasons?.[String(q.num)] || raw.reasons?.[q.num] || '', confidence: raw.confidence?.[String(q.num)] ?? raw.confidence?.[q.num] ?? '' })),
      answers, status: review.ok ? 'review-passed' : 'needs-review', filledAt: stamp(), answered: sheet.answered, submittedAt: null, review,
    };
    ensureDir(EXDIR);
    writeJsonAtomic(pendingPath(id), pending);
    fs.writeFileSync(reviewPath(id), answerTable(pending));
    if (!review.ok) throw new Error(`读回复审未通过（${review.mismatches.length} 题不一致：${review.mismatches.map((m) => `Q${m.num} 期望${m.expected.join('/') || '未答'} 实际${m.actual.join('/') || '未选'}`).join('；')}），已拒绝交卷`);
    const noSubmit = Boolean(argOf(flags, 'no-submit', false));
    if (noSubmit) {
      outJson({ ok: true, id, total: d.total, answered: sheet.answered, status: 'review-passed', review, pendingFile: pendingPath(id), reviewFile: reviewPath(id), submitted: false, note: '--no-submit：已填且读回复审通过，但按调试参数未交卷' });
      return;
    }
    // 复审通过：不再等用户确认，直接交卷。
    pending.status = 'submitting'; writeJsonAtomic(pendingPath(id), pending);
    await submitApproved(cdp, pending, 'auto-after-review');
    fs.writeFileSync(reviewPath(id), answerTable(pending));
    outJson({ ok: true, id, total: d.total, answered: sheet.answered, status: pending.status, review, pendingFile: pendingPath(id), reviewFile: reviewPath(id), submitted: pending.status === 'submitted', submittedAt: pending.submittedAt });
  } finally { cdp.close(); }
}

async function submitApproved(cdp, pending, via) {
  const clicked = await cdp.ev(`(() => { const b = document.querySelector('.reviewDone'); if (!b) return false; b.click(); return true; })()`);
  if (!clicked) throw new Error('找不到提交按钮 .reviewDone，未提交');
  await sleep(2500);
  pending.postSubmitText = (await cdp.ev(`(document.body.innerText || '').replace(/\\s+/g, ' ').slice(-600)`)) || '';
  pending.status = 'submitted'; pending.submittedAt = stamp(); pending.submittedVia = via;
  writeJsonAtomic(pendingPath(pending.examId), pending);
}

async function cmdApprove() {
  const { cdp, id } = await connectQuiz();
  try {
    const pending = readJsonSafe(pendingPath(id), null);
    if (!pending) throw new Error(`没有 pending-${id}.json`);
    if (pending.status === 'submitted') { console.log(JSON.stringify({ ok: true, id, status: 'submitted', alreadySubmitted: true, submittedAt: pending.submittedAt || null }, null, 2)); return; }
    if (!pending.answers || !pending.questions?.length) throw new Error(`exam ${id} 没有可复审的答案，拒绝提交`);
    // 旧状态 awaiting-review / needs-review / review-passed 都先重新读回复审；不再要求任何用户口令。
    const review = await reviewQuestions(cdp, pending.questions, pending.answers);
    pending.review = review;
    if (!review.ok) { pending.status = 'needs-review'; writeJsonAtomic(pendingPath(id), pending); fs.writeFileSync(reviewPath(id), answerTable(pending)); throw new Error(`复审未通过（${review.mismatches.length} 题不一致），拒绝提交`); }
    const sheet = await answerSheet(cdp);
    if (sheet.answered !== sheet.total) throw new Error('答题卡未填满，拒绝提交');
    pending.status = 'review-passed'; writeJsonAtomic(pendingPath(id), pending); fs.writeFileSync(reviewPath(id), answerTable(pending));
    await submitApproved(cdp, pending, 'resume-after-review');
    fs.writeFileSync(reviewPath(id), answerTable(pending));
    outJson({ ok: true, id, status: pending.status, submittedAt: pending.submittedAt, review });
  } finally { cdp.close(); }
}

async function cmdDeadline() {
  const { cdp, id } = await connectQuiz();
  try {
    const pending = readJsonSafe(pendingPath(id), null);
    if (!pending) throw new Error(`没有 pending-${id}.json`);
    const left = await readCountdown(cdp);
    const sheet = await answerSheet(cdp);
    const out = { ok: true, id, secondsLeft: left, answered: sheet.answered, total: sheet.total, status: pending.status };
    if (left != null && left <= 600 && left > 60) out.warnUser = `倒计时剩 ${Math.floor(left / 60)} 分钟：加快完成复审并交卷`;
    if (left != null && left <= 60 && ['awaiting-review', 'review-passed', 'needs-review'].includes(pending.status) && pending.answers && pending.questions?.length && sheet.answered === sheet.total) {
      const review = await reviewQuestions(cdp, pending.questions, pending.answers);
      pending.review = review;
      if (review.ok) {
        pending.status = 'review-passed'; writeJsonAtomic(pendingPath(id), pending);
        await submitApproved(cdp, pending, 'deadline-60s-after-review');
        fs.writeFileSync(reviewPath(id), answerTable(pending));
        out.autoSubmitted = true; out.status = 'submitted'; out.review = review;
      } else {
        pending.status = 'needs-review'; writeJsonAtomic(pendingPath(id), pending);
        out.status = 'needs-review'; out.review = review; out.error = '保底交卷前复审未通过，未交卷';
      }
    }
    outJson(out);
  } finally { cdp.close(); }
}

async function cmdStatus() {
  if (!ID) throw new Error('status 需要 --id');
  const p = readJsonSafe(pendingPath(ID), null);
  if (!p) { console.log(JSON.stringify({ ok: false, id: ID, note: '没有 pending 记录' })); return; }
  outJson({ ok: true, id: ID, status: p.status, total: p.total, answered: p.answered, title: p.title, filledAt: p.filledAt || null, review: p.review ? { ok: p.review.ok, checked: p.review.checked, mismatches: p.review.mismatches?.length || 0 } : null, submittedAt: p.submittedAt || null, submittedVia: p.submittedVia || null });
}

async function main() {
  if (cmd === 'help' || cmd === '--help') { console.log('用法：node zhs-exam.mjs <dump|fill|approve|deadline|status> --workdir W --id <examId> [--answers f] [--no-submit] [--port 9222]\n新约束：fill 默认填完→读回复审→通过即自动交卷；approve 仅作恢复，无需口令。'); return; }
  if (cmd === 'dump') return cmdDump();
  if (cmd === 'fill') return cmdFill();
  if (cmd === 'approve') return cmdApprove();
  if (cmd === 'deadline') return cmdDeadline();
  if (cmd === 'status') return cmdStatus();
  throw new Error('未知子命令：' + cmd);
}
main().then(() => process.exit(0)).catch((e) => { console.error('ERROR: ' + (e?.message || e)); process.exit(1); });
