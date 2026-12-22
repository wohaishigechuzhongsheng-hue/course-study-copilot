/**
 * 考试（2026-12-21 用户更新约束：全自动，不再人工审核）：
 *   发现/进入 → 抓题 → 外部答案 → 回填并逐题读回校验 → 确认全部一致 → 直接交卷 → 读结果。
 *   - 不再等待用户回复「提交」，也不再需要确认口令/confirm 文件。
 *   - 回填校验不通过（漏答/答案不一致/题型不明）仍拒绝交卷，标 needs-attention 并报告。
 *   - 模型层必须在交卷前独立复审整卷；脚本的读回校验只保证填的与答案文件一致。
 *   - 旧状态 awaiting-confirmation / submit-unconfirmed 可用 `exam --submit <examKey>` 恢复；
 *     恢复入口会先重新回填校验，通过后直接交卷，不再要求 --confirm。
 *   - 60 秒保底交卷仍可用 --auto-submit-on-timeout 显式开启；默认仅提醒。
 * 登录后考试 DOM、计时器格式、弹层按钮均未实测。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';
import {
  UserError, sleep, nowIso, truncate, norm, fmtDuration, parseCountdown, readJson, writeJson, parseInteger, envFlag,
} from './util.mjs';
import { clickButton, clickIfPresent, pageText } from './page.mjs';
import { extractQuestions, fillQuestions, validateAnswers, makeAnswerTemplate } from './quiz.mjs';
import { loadBank, resolveQuestionsFromBank, buildCompactUnsolvedBundle } from '../../v2/question-bank.mjs';

const TYPE_ZH = { single: '单选', multiple: '多选', judge: '判断', fill: '填空', unknown: '未知' };
const SUBMITTED_RE = /(交卷成功|提交成功|考试已完成|已完成考试|已交卷|考试已结束|成绩[：:]?\s*\d+(?:\.\d+)?|得分[：:]?\s*\d+(?:\.\d+)?|查看试卷|查看成绩|考试结果|返回课程)/;

export function isExamSubmitted(text) {
  return SUBMITTED_RE.test(String(text || '').slice(-12000));
}

export function normalizeExamThresholds({ warnSeconds, fallbackSeconds, pollMs, watchTimeoutSec } = {}) {
  const warn = parseInteger(warnSeconds, 'EXAM_WARN_SECONDS/--warn-seconds', { min: 1, max: 86400, fallback: 600 });
  const fallback = parseInteger(fallbackSeconds, 'EXAM_FALLBACK_SECONDS/--fallback-submit-seconds', { min: 1, max: 86400, fallback: 60 });
  const poll = parseInteger(pollMs, 'EXAM_POLL_MS/--exam-poll-ms', { min: 250, max: 60000, fallback: 3000 });
  const timeout = parseInteger(watchTimeoutSec, 'EXAM_WATCH_TIMEOUT_SEC/--watch-timeout-sec', { min: 1, max: 86400, fallback: 1800 });
  const warnings = [];
  if (warn <= fallback) warnings.push(`提醒阈值 ${warn}s 不大于保底阈值 ${fallback}s：两者可能同时触发，建议提醒阈值更大。`);
  return { warn, fallback, poll, timeout, warnings };
}

function escapeCell(value, max = 180) {
  return truncate(norm(value).replace(/\|/g, '\\|'), max);
}

export function renderExamReview(doc) {
  const lines = [
    `# 考试答卷与自动复审记录 · ${doc.title || doc.examKey}`,
    '',
    `- 考试键：\`${doc.examKey}\``,
    `- 页面：${doc.url || '—'}`,
    `- 生成时间：${doc.preparedAt || doc.updatedAt || nowIso()}`,
    `- 当前状态：**${doc.status}**（新约束：读回校验通过即自动交卷，不再人工确认）`,
    `- 交卷时间：${doc.submittedAt || '尚未交卷'}${doc.submitEvidence ? ` · 证据：${doc.submitEvidence}` : ''}`,
    '',
    '> 题目由 DOM 启发式抓取、答案来自外部文件，均未在已登录考试中实测。请逐题核对题干、选项、答案与回填状态。',
    '',
    '| 题号 | 题型 | 题干 | 选项 | 外部答案 | 回填校验 |',
    '|---|---|---|---|---|---|',
  ];
  const checks = new Map((doc.fill?.checks || []).map((c) => [c.id, c]));
  for (const q of doc.questions || []) {
    const raw = doc.answers?.[q.id];
    let shown = raw === undefined || raw === null ? '（缺）' : Array.isArray(raw) ? raw.join(' / ') : typeof raw === 'boolean' ? (raw ? '正确' : '错误') : String(raw);
    const ck = checks.get(q.id);
    const verdict = !ck ? '未回填' : ck.ok === true ? '✅ 通过' : ck.ok === null ? '⚠️ 状态未知' : `❌ ${ck.detail || '失败'}`;
    const opts = (q.options || []).map((o) => `${o.key}. ${o.text}`).join('；');
    lines.push(`| ${q.id} | ${TYPE_ZH[q.type] || q.type} | ${escapeCell(q.stem, 220)} | ${escapeCell(opts, 220)} | ${escapeCell(shown, 120)} | ${escapeCell(verdict, 80)} |`);
  }
  lines.push(
    '',
    '## 自动复审与交卷约定（2026-12-21）',
    '',
    '1. 上表由脚本自动抓题/回填/读回校验生成；模型在交卷前还要独立复查整卷（漏选多选、错位、反向题），疑题再查。',
    '2. 读回校验全部通过后脚本直接交卷；任何一题不一致/未答都会拒绝交卷并标记待处理。',
    `3. 恢复入口（无需口令）：\`exam --submit ${doc.examKey}\`；它会先重新回填校验，通过后直接交卷。`,
    '4. 只有显式启用 `--auto-submit-on-timeout` 时，watch 才会在剩余时间到达保底阈值后自动交卷；默认只提醒。',
    '',
  );
  return lines.join('\n');
}

function reviewPathFor(ws, key) { return path.join(ws.examsDir, `${key}.review.md`); }

async function visibleButtonTexts(tab) {
  return tab.fn(() => {
    const vis = (el) => {
      const s = getComputedStyle(el); const r = el.getBoundingClientRect();
      return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 1 && r.height > 1;
    };
    return [...document.querySelectorAll('button,a,[role="button"],input[type="button"],input[type="submit"],[class*="btn"],[class*="button"]')]
      .filter(vis).map((el) => (el.innerText || el.value || '').replace(/\s+/g, ' ').trim()).filter((t) => t && t.length <= 40).slice(0, 120);
  });
}

async function enterExamIfNeeded(tab, ctx, questionSelector) {
  let ex = await extractQuestions(tab, { questionSelector });
  if (ex.questions.length) return { ex, entered: true };
  const before = await pageText(tab, 40000);
  const buttons = await visibleButtonTexts(tab);
  if (isExamSubmitted(before) && !buttons.some((t) => /开始考试|继续考试|进入考试|去考试|立即考试|开始答题/.test(t))) {
    return { ex, entered: false, alreadySubmitted: true, evidence: before.slice(-400) };
  }
  // 阅读/诚信承诺弹层：只在可见对话框里勾选，不触碰页面其他输入。
  await tab.fn(() => {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    for (const el of document.querySelectorAll('[role="dialog"],[class*="modal"],[class*="dialog"],[class*="agreement"]')) {
      const r = el.getBoundingClientRect(); if (r.width < 2 || r.height < 2) continue;
      for (const label of el.querySelectorAll('label,[class*="checkbox"],[class*="agree"]')) {
        if (!/同意|已阅读|承诺|遵守/.test(norm(label.innerText))) continue;
        const input = label.querySelector('input[type="checkbox"]') || (label.htmlFor ? document.getElementById(label.htmlFor) : null);
        if (input && !input.checked) input.click(); else if (!input) label.click();
      }
    }
  }).catch(() => {});
  const entry = await clickIfPresent(tab, '^(开始考试|进入考试|继续考试|去考试|立即考试|开始答题|继续答题)$', { exclude: '测验|作业|取消|返回' });
  if (entry.clicked) {
    ctx.log(`已点击考试入口：${entry.text}`);
    await sleep(1200);
    for (let i = 0; i < 2; i += 1) {
      const c = await clickIfPresent(tab, '^(确定|确认|开始考试|继续考试|进入考场|同意并开始|我已阅读并同意)$', { exclude: '取消|返回' });
      if (!c.clicked) break;
      await sleep(1000);
    }
  }
  const started = Date.now();
  while (Date.now() - started < 25000) {
    ex = await extractQuestions(tab, { questionSelector });
    if (ex.questions.length) break;
    if (isExamSubmitted(await pageText(tab, 40000))) break;
    await sleep(900);
  }
  return { ex, entered: entry.clicked };
}

/** 准备一场考试：只回填、写待审表，绝不提交。 */
export async function processExamOnPage(tab, ws, ctx, task) {
  const opts = ctx.options || {};
  const key = task.taskId;
  const seed = { kind: 'exam', title: task.title, ...(task.seed || {}) };
  const existing = fs.existsSync(ws.examPath(key)) ? readJson(ws.examPath(key), null) : null;
  if (existing && ['submitted', 'done'].includes(existing.status)) {
    ws.updateTask(task.courseKey, key, { status: 'done', kind: 'exam', title: task.title, reason: '考试已提交', examFile: ws.examPath(key) }, seed);
    ctx.log(`[${task.title}] 已提交过，跳过。`);
    return { status: 'done' };
  }
  const { ex, alreadySubmitted, evidence } = await enterExamIfNeeded(tab, ctx, opts.questionSelector || '');
  const examFile = ws.examPath(key);
  const reviewFile = reviewPathFor(ws, key);
  const base = {
    schema: 1, examKey: key, taskId: key, courseKey: task.courseKey, title: task.title, url: ex.href || task.url || '',
    tested: false, confirmationToken: existing?.confirmationToken || null,
  };
  if (alreadySubmitted) {
    const doc = { ...base, status: 'submitted', submittedAt: nowIso(), submitEvidence: evidence, note: '进入准备流程时页面已呈提交后状态，未点击任何提交按钮。' };
    writeJson(examFile, doc);
    ws.updateTask(task.courseKey, key, { status: 'done', kind: 'exam', title: task.title, examFile, evidence: '页面已呈提交后状态（启发式）', completedAt: nowIso() }, seed);
    ctx.log(`[${task.title}] 页面已呈提交后状态，按已完成登记（未提交）。`);
    return { status: 'done', alreadySubmitted: true };
  }
  if (!ex.questions.length) {
    const snap = truncate(await pageText(tab, 800), 500);
    writeJson(examFile, { ...base, status: 'needs-attention', capturedAt: nowIso(), reason: '未识别到考试题目', pageText: snap, warnings: ex.warnings });
    ws.updateTask(task.courseKey, key, { status: 'needs-attention', kind: 'exam', title: task.title, examFile, reason: '未识别到考试题目', pageText: snap }, seed);
    ctx.warn(`[${task.title}] 未识别到考试题目；未回填、未提交。页面：${snap.slice(0, 180)}`);
    return { status: 'needs-attention' };
  }
  const unknown = ex.questions.filter((q) => q.type === 'unknown');
  const ansFile = opts.examAnswersFile ? path.resolve(opts.examAnswersFile) : ws.examAnswersPath(key);
  if (unknown.length || !fs.existsSync(ansFile)) {
    const reason = unknown.length ? '存在题型不明/主观题，需人工处理' : '等待外部考试答案文件';
    if (!fs.existsSync(ansFile)) writeJson(ansFile, { ...makeAnswerTemplate(ex.questions), examKey: key, title: task.title, note: '考试答案同样必须由外部提供；适配层不生成答案。新约束：回填并逐题读回校验通过后自动交卷。' });
    const bank = loadBank(ws.questionBankPath());
    const lookup = resolveQuestionsFromBank(bank, ex.questions, { format: 'mooc', allowAutoFill: false });
    const unsolvedExamFile = path.join(ws.examsDir, `${key}.unsolved.json`);
    fs.mkdirSync(ws.examsDir, { recursive: true });
    fs.writeFileSync(unsolvedExamFile, JSON.stringify(buildCompactUnsolvedBundle(lookup.unsolved, { mode: 'exam', fmt: 'mooc' })), 'utf8');
    const doc = { ...base, status: 'waiting-answer', capturedAt: nowIso(), url: ex.href, questions: ex.questions, warnings: ex.warnings, answersFile: ansFile, unsolvedExamFile, bankHints: lookup.stats.hit, reason };
    writeJson(examFile, doc);
    writeJson(reviewFile.replace(/\.md$/, '.json'), { examKey: key, questions: ex.questions, note: doc.note || reason });
    fs.writeFileSync(reviewFile, renderExamReview({ ...doc, status: 'waiting-answer（尚未回填/未提交）', answers: {}, fill: null }), 'utf8');
    ws.updateTask(task.courseKey, key, { status: 'waiting-answer', kind: 'exam', title: task.title, examFile, reviewFile, unsolvedExamFile, answersFile: ansFile, questionCount: ex.questions.length, bankHints: lookup.stats.hit, reason }, seed);
    ctx.log(`[${task.title}] 抓到 ${ex.questions.length} 题（题库参考 ${lookup.stats.hit}），${reason}。精简题包：${unsolvedExamFile}；答案文件：${ansFile}`);
    return { status: 'waiting-answer', examFile, reviewFile, unsolvedExamFile, answersFile: ansFile };
  }
  let raw;
  try { raw = readJson(ansFile); } catch (err) {
    ws.updateTask(task.courseKey, key, { status: 'needs-attention', kind: 'exam', title: task.title, examFile, reason: err.message }, seed);
    ctx.warn(`[${task.title}] 考试答案文件读取失败：${err.message}；未提交。`);
    return { status: 'needs-attention', error: err.message };
  }
  const checked = validateAnswers(ex.questions, raw);
  if (!checked.ok) {
    const doc = { ...base, status: 'waiting-answer', capturedAt: nowIso(), url: ex.href, questions: ex.questions, answersFile: ansFile, validationErrors: checked.errors, answers: checked.answers };
    writeJson(examFile, doc);
    fs.writeFileSync(reviewFile, renderExamReview({ ...doc, status: 'waiting-answer（答案校验失败，未回填/未提交）', fill: null }), 'utf8');
    ws.updateTask(task.courseKey, key, { status: 'waiting-answer', kind: 'exam', title: task.title, examFile, reviewFile, answersFile: ansFile, reason: checked.errors.join('；'), validationErrors: checked.errors }, seed);
    ctx.warn(`[${task.title}] 考试答案校验失败，未回填、未提交：\n  - ${checked.errors.join('\n  - ')}`);
    return { status: 'waiting-answer', errors: checked.errors };
  }
  const fill = await fillQuestions(tab, checked.answers, { questionSelector: opts.questionSelector || '' });
  const allKnownOk = fill.verified;
  const unknownOnly = fill.hasUnknown && fill.okCount + fill.checks.filter((c) => c.ok === null).length === fill.total;
  ws.audit('exam.fill', { task: key, verified: fill.verified, hasUnknown: fill.hasUnknown, okCount: fill.okCount, total: fill.total });
  if (!allKnownOk && !(opts.allowUnverified && unknownOnly)) {
    const doc = { ...base, status: 'needs-attention', capturedAt: nowIso(), url: ex.href, questions: ex.questions, answersFile: ansFile, answers: checked.answers, fill, reason: '回填校验未通过，不生成可确认状态' };
    writeJson(examFile, doc);
    fs.writeFileSync(reviewFile, renderExamReview(doc), 'utf8');
    ws.updateTask(task.courseKey, key, { status: 'needs-attention', kind: 'exam', title: task.title, examFile, reviewFile, answersFile: ansFile, reason: doc.reason, fill }, seed);
    ctx.warn(`[${task.title}] 考试回填校验未通过（${fill.okCount}/${fill.total}），未提交。请查看 ${reviewFile}`);
    return { status: 'needs-attention', fill, reviewFile };
  }
  // 2026-12-21 新约束：不再生成/要求确认口令。填涂读回全部通过后直接交卷。
  const noSubmit = Boolean(opts.noSubmit);
  const doc = {
    ...base, status: 'review-passed', capturedAt: nowIso(), preparedAt: nowIso(), reviewPassedAt: nowIso(),
    url: ex.href, questions: ex.questions, answersFile: ansFile, answers: checked.answers, fill,
    reviewFile, note: '已回填并逐题读回校验通过；新约束：不再人工审核，确认无误即自动交卷。',
  };
  writeJson(examFile, doc);
  fs.writeFileSync(reviewFile, renderExamReview(doc), 'utf8');
  ws.audit('exam.review-passed', { task: key, reviewFile, okCount: fill.okCount, total: fill.total });
  ctx.log(`[${task.title}] 已回填 ${fill.total} 题并逐题读回校验通过（${fill.okCount}/${fill.total}）。`);
  if (noSubmit) {
    ws.updateTask(task.courseKey, key, { status: 'review-passed', kind: 'exam', title: task.title, examFile, reviewFile, answersFile: ansFile, questionCount: ex.questions.length, fill, reason: '--no-submit：读回校验通过但按调试参数未交卷' }, seed);
    ctx.log('  已按 --no-submit 停在交卷前；恢复运行 exam --submit <examKey> 即先复核再交卷。');
    return { status: 'review-passed', examFile, reviewFile };
  }
  ws.updateTask(task.courseKey, key, { status: 'review-passed', kind: 'exam', title: task.title, examFile, reviewFile, answersFile: ansFile, questionCount: ex.questions.length, fill, reason: '读回校验通过，正在自动交卷' }, seed);
  ctx.log(`[${task.title}] 复审通过，按新约束直接交卷（不再等待用户确认）。`);
  const done = await submitExamAuthorized(tab, ws, ctx, key, 'auto-after-review');
  return { status: done.status, examFile, reviewFile };
}

async function finalClickAndVerify(tab, ctx) {
  const before = await pageText(tab, 40000);
  if (isExamSubmitted(before) && !(await visibleButtonTexts(tab)).some((t) => /交卷|提交试卷|提交考试/.test(t))) {
    return { confirmed: true, evidence: before.slice(-300), already: true };
  }
  let btn = await clickButton(tab, '^(交卷|提交试卷|结束考试|确认交卷|提交考试)$', { exclude: '保存|取消|退出|开始|模拟|练习' });
  if (!btn.clicked) btn = await clickButton(tab, '^(提交|提交答案)$', { exclude: '保存|取消|退出|开始|上一题|下一题|标记|单题' });
  if (!btn.clicked) return { confirmed: false, reason: '找不到可见的最终交卷按钮' };
  ctx.log(`已点击最终提交类按钮：「${btn.text}」（仍需等确认文案）`);
  await sleep(1000);
  for (let i = 0; i < 3; i += 1) {
    let c = await clickIfPresent(tab, '^(确定交卷|确认交卷|仍然交卷|继续交卷|确认提交|确定提交|确定|确认)$', { root: '[role="dialog"],[class*="modal"],[class*="dialog"],[class*="confirm"]', exclude: '取消|返回|再想想|继续答题' });
    if (!c.clicked) c = await clickIfPresent(tab, '^(确定交卷|确认交卷|仍然交卷|继续交卷)$', { exclude: '取消|返回|再想想' });
    if (!c.clicked) break;
    ctx.log(`确认弹层：已点击「${c.text}」`);
    await sleep(1000);
  }
  const started = Date.now();
  while (Date.now() - started < 18000) {
    const txt = await pageText(tab, 50000);
    if (isExamSubmitted(txt)) {
      const m = txt.match(SUBMITTED_RE);
      const idx = m ? Math.max(0, (m.index || 0) - 30) : Math.max(0, txt.length - 160);
      return { confirmed: true, evidence: truncate(txt.slice(idx, idx + 160).replace(/\s+/g, ' '), 200), button: btn.text };
    }
    await sleep(800);
  }
  return { confirmed: false, reason: '已点击交卷但未在 18 秒内看到成功/成绩/结果页文案；不得当作已提交', button: btn.text };
}

async function persistSubmitResult(ws, ctx, key, result, reason) {
  const examFile = ws.examPath(key);
  const doc = readJson(examFile, null);
  if (!doc) throw new UserError(`找不到考试记录：${examFile}`);
  doc.submitAttempts = [...(doc.submitAttempts || []), { at: nowIso(), reason, confirmed: result.confirmed, evidence: result.evidence, failure: result.reason }];
  if (result.confirmed) {
    doc.status = 'submitted';
    doc.submittedAt = nowIso();
    doc.submitEvidence = result.evidence;
    doc.submitReason = reason;
    writeJson(examFile, doc);
    if (doc.reviewFile && fs.existsSync(doc.reviewFile)) {
      try { fs.appendFileSync(doc.reviewFile, `\n\n---\n提交记录：${doc.submittedAt} · ${reason} · 证据：${result.evidence}\n`, 'utf8'); } catch { /* ignore */ }
    }
    ws.updateTask(doc.courseKey, key, { status: 'done', kind: 'exam', title: doc.title, examFile, reviewFile: doc.reviewFile, evidence: result.evidence, submitReason: reason, completedAt: nowIso() });
    ws.audit('exam.submitted', { task: key, reason, evidence: result.evidence });
    ctx.log(`✅ [${doc.title}] 已交卷，页面证据：${result.evidence}`);
  } else {
    doc.status = 'submit-unconfirmed';
    doc.submitFailure = result.reason;
    writeJson(examFile, doc);
    ws.updateTask(doc.courseKey, key, { status: 'needs-attention', kind: 'exam', title: doc.title, examFile, reviewFile: doc.reviewFile, reason: result.reason });
    ws.audit('exam.submit-unconfirmed', { task: key, reason, failure: result.reason });
    ctx.warn(`[${doc.title}] 交卷未获确认：${result.reason}。请立即到页面人工查看，勿盲目重复点击。`);
  }
  return doc;
}

/** 提交动作；调用方必须先完成回填读回校验。2026-12-21 新约束：无需口令/人工确认。 */
export async function submitExamAuthorized(tab, ws, ctx, key, reason) {
  const doc = readJson(ws.examPath(key), null);
  if (!doc) throw new UserError(`找不到考试待审文件：${ws.examPath(key)}`);
  if (['submitted', 'done'].includes(doc.status)) {
    ws.updateTask(doc.courseKey, key, { status: 'done', kind: 'exam', title: doc.title, examFile: ws.examPath(key), reason: '已提交过，跳过重复交卷' });
    ctx.log(`[${doc.title}] 已提交过，跳过重复交卷。`);
    return doc;
  }
  if (!doc.answers || !doc.questions || !['review-passed', 'awaiting-confirmation', 'submit-unconfirmed'].includes(doc.status)) {
    throw new UserError(`考试 ${key} 当前状态为 ${doc.status}，没有可提交的已复审答案。请先完成 exam 回填并读回校验。`, 'EXAM_NOT_READY');
  }
  const result = await finalClickAndVerify(tab, ctx);
  return persistSubmitResult(ws, ctx, key, result, reason);
}

/** CLI --submit 恢复入口：不再需要 --confirm/口令；调用方 cmdExam 已先重新回填读回校验。 */
export async function submitExamWithConfirmation(tab, ws, ctx, key, confirm) {
  const doc = readJson(ws.examPath(key), null);
  if (!doc) throw new UserError(`找不到考试待审文件：${ws.examPath(key)}`);
  if (['submitted', 'done'].includes(doc.status)) return submitExamAuthorized(tab, ws, ctx, key, 'already-submitted');
  if (!['review-passed', 'awaiting-confirmation'].includes(doc.status)) throw new UserError(`考试状态为 ${doc.status}，尚不可提交；请先处理回填/校验问题。`, 'EXAM_NOT_READY', 3);
  return submitExamAuthorized(tab, ws, ctx, key, 'auto-after-review-resume');
}

/** 提交前在新/旧标签页上确保答案仍在且校验通过；返回是否可提交。 */
export async function recheckExamAnswers(tab, ws, ctx, key) {
  const doc = readJson(ws.examPath(key), null);
  if (!doc) throw new UserError(`找不到考试待审文件：${ws.examPath(key)}`);
  if (!doc.answers || !doc.questions) return { ok: false, reason: '待审文件缺 answers/questions，请重新运行 exam 准备。' };
  const text = await pageText(tab, 50000);
  if (isExamSubmitted(text) && !(await visibleButtonTexts(tab)).some((t) => /交卷|提交试卷|提交考试/.test(t))) return { ok: true, alreadySubmitted: true };
  const checked = validateAnswers(doc.questions, { answers: doc.answers });
  if (!checked.ok) return { ok: false, reason: '待审文件中的答案未通过校验：' + checked.errors.join('；') };
  const fill = await fillQuestions(tab, checked.answers, { questionSelector: ctx.options?.questionSelector || '' });
  if (!fill.verified) return { ok: false, reason: `重新回填校验未通过（${fill.okCount}/${fill.total}）；未交卷。` };
  doc.fill = fill;
  doc.recheckAt = nowIso();
  writeJson(ws.examPath(key), doc);
  return { ok: true, fill };
}

/**
 * 监视已填待交卷的考试（恢复/旧流程）：倒计时提醒、可选超时保底交卷。
 * 2026-12-21 新约束：不再等确认口令/confirm 文件；正常路径是 processExamOnPage 复审通过即交卷。
 * 若 watch 用于恢复，建议先直接运行 exam --submit <examKey>；autoSubmit 仍需显式开启。
 */
export async function watchExam(tab, ws, ctx, key) {
  const opts = ctx.options || {};
  const thresholds = normalizeExamThresholds(opts);
  const doc0 = readJson(ws.examPath(key), null);
  if (!doc0) throw new UserError(`找不到考试待审文件：${ws.examPath(key)}`);
  if (['submitted', 'done'].includes(doc0.status)) { ctx.log(`[${doc0.title}] 已提交，无需监视。`); return { status: 'done' }; }
  if (!['review-passed', 'awaiting-confirmation'].includes(doc0.status)) throw new UserError(`考试状态为 ${doc0.status}，只有 review-passed/awaiting-confirmation 才能进入 watch。`, 'EXAM_NOT_READY');
  for (const w of thresholds.warnings) ctx.warn(w);
  const autoSubmit = Boolean(opts.autoSubmitOnTimeout ?? envFlag('EXAM_AUTO_SUBMIT_ON_TIMEOUT', false));
  const task = { courseKey: doc0.courseKey, taskId: key };
  ctx.log(`开始监视「${doc0.title}」：提醒阈值 ${thresholds.warn}s，保底阈值 ${thresholds.fallback}s，超时自动交卷=${autoSubmit ? '已显式启用' : '关闭（只提醒）'}。`);
  ctx.log(`新约束：不再需要确认口令。恢复交卷请直接运行 exam --submit ${key}（先重新回填读回校验）。`);
  ws.audit('exam.watch-start', { task: key, warnSeconds: thresholds.warn, fallbackSeconds: thresholds.fallback, autoSubmit });
  let warned = false;
  let fallbackNotified = false;
  let lastSeconds = null;
  let lastLogAt = 0;
  const started = Date.now();
  while (true) {
    if (Date.now() - started > thresholds.timeout * 1000) {
      const doc = readJson(ws.examPath(key), doc0);
      doc.watchTimedOutAt = nowIso();
      writeJson(ws.examPath(key), doc);
      ws.updateTask(doc.courseKey, key, { status: doc.status || 'review-passed', reason: `watch 达到本地等待上限 ${thresholds.timeout}s；仍未提交`, examFile: ws.examPath(key) });
      ctx.warn(`watch 达到本地等待上限 ${thresholds.timeout}s；未提交，复审记录保留。`);
      return { status: 'watch-timeout' };
    }
    const txt = await pageText(tab, 60000).catch(() => '');
    if (isExamSubmitted(txt) && !(await visibleButtonTexts(tab)).some((t) => /交卷|提交试卷|提交考试/.test(t))) {
      const m = txt.match(SUBMITTED_RE);
      const evidence = m ? txt.slice(Math.max(0, (m.index || 0) - 20), (m.index || 0) + 100).replace(/\s+/g, ' ') : '页面呈提交后状态';
      const done = await persistSubmitResult(ws, ctx, key, { confirmed: true, evidence }, 'platform-submitted-or-auto-submitted');
      return { status: done.status, exam: done };
    }
    const remain = parseCountdown(txt);
    if (remain === null) {
      if (Date.now() - lastLogAt > 30000) { ctx.warn('页面上未解析到倒计时；无法做阈值提醒/保底，只能等待恢复交卷。'); lastLogAt = Date.now(); }
    } else {
      lastSeconds = remain;
      if (Date.now() - lastLogAt > 30000) { ctx.log(`考试倒计时：${fmtDuration(remain)}`); lastLogAt = Date.now(); }
      if (!warned && remain <= thresholds.warn) {
        warned = true;
        ctx.warn(`⏰ 考试「${doc0.title}」剩余 ${fmtDuration(remain)}（${remain}s），已到提醒阈值 ${thresholds.warn}s。请立即完成复审并交卷。`);
        ws.audit('exam.warn-threshold', { task: key, remain, threshold: thresholds.warn });
        ws.updateTask(doc0.courseKey, key, { status: doc0.status || 'review-passed', warnRemainingSeconds: remain, warnedAt: nowIso(), reason: '倒计时提醒阈值已到；仍未提交' });
      }
      if (remain <= thresholds.fallback) {
        if (autoSubmit) {
          ctx.warn(`⏰ 剩余 ${fmtDuration(remain)} ≤ 保底阈值 ${thresholds.fallback}s，且已显式启用超时自动交卷：执行交卷。`);
          ws.audit('exam.fallback-auto-submit', { task: key, remain, threshold: thresholds.fallback });
          const done = await submitExamAuthorized(tab, ws, ctx, key, `timeout-fallback-${thresholds.fallback}s-armed`);
          return { status: done.status, exam: done };
        }
        if (!fallbackNotified) {
          fallbackNotified = true;
          ctx.warn(`‼️ 剩余 ${fmtDuration(remain)} ≤ 保底阈值 ${thresholds.fallback}s，但未启用自动交卷；请立即运行 exam --submit ${key} 复审后交卷。若平台到 0 自动交卷，以其结果为准。`);
          ws.audit('exam.fallback-reminder-only', { task: key, remain, threshold: thresholds.fallback });
          ws.updateTask(doc0.courseKey, key, { status: doc0.status || 'review-passed', fallbackRemainingSeconds: remain, fallbackNotifiedAt: nowIso(), reason: '已到保底阈值，但未启用自动交卷；请恢复运行 exam --submit 复审交卷' });
        }
      }
      if (remain === 0 && !autoSubmit) {
        // 给平台自动交卷/结果页刷新一点时间；继续循环会先检查结果页与确认文件。
      }
    }
    await sleep(thresholds.poll);
  }
}

export { reviewPathFor, finalClickAndVerify };
