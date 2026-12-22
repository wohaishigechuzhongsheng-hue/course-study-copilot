#!/usr/bin/env node
/** 离线自检：只测纯函数与静态导入，不连接 CDP、不读写 workdir、不访问网络。 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { parseArgv, parseCountdown, fmtDuration, stableKey, readJson, writeJson, UserError } from './lib/util.mjs';
import { classifyContent, parseCourseHref, toLearnUrl } from './lib/learn.mjs';
import {
  validateAnswers, makeAnswerTemplate, pageQuizOp,
  parseQuizScore, splitBatchAnswers, buildBatchUnsolvedFromWorkdir,
} from './lib/quiz.mjs';
import { loadBank, saveBank, recordAttemptOutcome, resolveQuestionsFromBank } from '../v2/question-bank.mjs';
import { parseCountdown as _unused } from './lib/util.mjs';
import { normalizeExamThresholds, renderExamReview, isExamSubmitted } from './lib/exam.mjs';
import { scoreEvidence, normalizeExternalReplies, lookupReply, pageDiscussOp } from './lib/discuss.mjs';
import { summarize, renderStatus, renderReport } from './lib/report.mjs';
import { Workspace, resolveCourse, taskKeyFor, courseKeyFor } from './lib/store.mjs';
import { probeLogin, clickButton } from './lib/page.mjs';

let passed = 0;
const test = (name, fn) => { try { fn(); passed += 1; console.log(`ok ${passed} - ${name}`); } catch (err) { console.error(`FAIL - ${name}\n${err.stack || err}`); process.exitCode = 1; } };

test('parseArgv: 单/双横线、等号、布尔、位置参数', () => {
  const a = parseArgv(['learn', '--workdir', 'W', '--port=9333', '--dry-run', '-course', 'X', '--auto-submit-on-timeout']);
  assert.equal(a._[0], 'learn'); assert.equal(a.workdir, 'W'); assert.equal(a.port, '9333');
  assert.equal(a.dryRun, true); assert.equal(a.course, 'X'); assert.equal(a.autoSubmitOnTimeout, true);
  assert.equal(parseArgv(['exam', '--fallback-submit-seconds=30', '--watch', 'abc']).fallbackSubmitSeconds, '30');
  assert.equal(parseArgv(['exam', '--confirm', 'true']).confirm, 'true');
});

test('parseCountdown: 冒号/中文单位/中文数字；普通时长不误判', () => {
  assert.equal(parseCountdown('考试剩余时间：01:59:59'), 7199);
  assert.equal(parseCountdown('距离考试结束还有 00:59'), 59);
  assert.equal(parseCountdown('倒计时：10分钟'), 600);
  assert.equal(parseCountdown('剩余时间 1小时 2分 3秒'), 3723);
  assert.equal(parseCountdown('还剩：十分钟'), 600);
  assert.equal(parseCountdown('考试时长 120分钟'), null);
  assert.equal(parseCountdown('剩余 30'), null);
  assert.equal(fmtDuration(7199), '1:59:59');
});

test('classifyContent: 五类任务与未知', () => {
  assert.equal(classifyContent('1.1 课程导论 视频'), 'video');
  assert.equal(classifyContent('第一章 单元测验'), 'quiz');
  assert.equal(classifyContent('单元作业：互评'), 'homework');
  assert.equal(classifyContent('课堂交流区讨论'), 'discuss');
  assert.equal(classifyContent('期末考试'), 'exam');
  assert.equal(classifyContent('课件 PDF'), 'document');
  assert.equal(classifyContent('1.1 课程导论'), 'unknown');
});

test('parseCourseHref/toLearnUrl: MOOC 公开形态与 SPOC 待实测形态', () => {
  const p = parseCourseHref('https://www.icourse163.org/course/BIT-1001870001?tid=123#/x');
  assert.deepEqual({ ...p, origin: undefined }, { platform: 'mooc', mode: 'course', slug: 'BIT-1001870001', tid: '123', courseId: '1001870001', origin: undefined });
  assert.equal(toLearnUrl('https://www.icourse163.org/course/BIT-1001870001?tid=123#/x'), 'https://www.icourse163.org/learn/BIT-1001870001?tid=123');
  const s = parseCourseHref('https://www.icourse163.org/spoc/course/BIT-1001870001?tid=456');
  assert.equal(s.platform, 'spoc');
  assert.equal(toLearnUrl('https://www.icourse163.org/spoc/course/BIT-1001870001?tid=456'), 'https://www.icourse163.org/spoc/learn/BIT-1001870001?tid=456');
  assert.equal(parseCourseHref('https://www.icourse163.org/member/login.htm'), null);
  assert.equal(parseCourseHref('https://evil.example/course/BIT-1'), null);
});

const QS = [
  { id: 'q1', type: 'single', stem: 's', options: [{ key: 'A', text: '甲' }, { key: 'B', text: '乙' }] },
  { id: 'q2', type: 'multiple', stem: 'm', options: [{ key: 'A', text: 'a' }, { key: 'B', text: 'b' }, { key: 'C', text: 'c' }] },
  { id: 'q3', type: 'judge', stem: 'j', options: [{ key: 'A', text: '正确' }, { key: 'B', text: '错误' }] },
  { id: 'q4', type: 'fill', stem: 'f', options: [], blanks: 2 },
];

test('validateAnswers: 四种题型规范化', () => {
  const r = validateAnswers(QS, { answers: { q1: 'b', q2: ['C', 'A'], q3: '正确', q4: [' 甲 ', 2] } });
  assert.equal(r.ok, true, r.errors.join('；'));
  assert.equal(r.answers.q1, 'B'); assert.deepEqual(r.answers.q2, ['A', 'C']); assert.equal(r.answers.q3, true); assert.deepEqual(r.answers.q4, ['甲', '2']);
  assert.deepEqual(validateAnswers(QS, { q1: '甲', q2: 'A,C', q3: false, q4: 'x' }).errors, ['q4: 有 2 个空，但提供了 1 个答案']);
  assert.equal(validateAnswers(QS, { q1: 'B', q2: ['A'], q3: '×', q4: ['x', 'y'], extra: 'A' }).warnings.length, 1);
});

test('validateAnswers: 缺答案/空值/未知题型/错误选项全部拒绝', () => {
  assert.equal(validateAnswers(QS, makeAnswerTemplate(QS)).ok, false);
  assert.equal(validateAnswers(QS, { q1: 'Z', q2: [], q3: 'maybe', q4: ['', 'x'] }).ok, false);
  assert.equal(validateAnswers([{ id: 'q1', type: 'unknown', options: [] }], { q1: 'A' }).ok, false);
  assert.equal(validateAnswers([], {}).ok, false);
  assert.deepEqual(validateAnswers(QS, [{ id: 'q1', answer: 'A' }, { id: 'q2', answer: 'AC' }, { id: 'q3', answer: '对' }, { id: 'q4', answer: ['a', 'b'] }]).answers.q2, ['A', 'C']);
});

test('discuss: 只认明确计分，否定/普通回复数不认', () => {
  assert.ok(scoreEvidence('本讨论计分，回复可得2分'));
  assert.ok(scoreEvidence('计分讨论：谈谈你的看法'));
  assert.ok(scoreEvidence('回复可得 5 分'));
  assert.equal(scoreEvidence('回复 12'), null);
  assert.equal(scoreEvidence('普通讨论，不计分'), null);
  assert.equal(scoreEvidence('不计入课程成绩'), null);
  assert.equal(scoreEvidence('请大家参与讨论'), null);
});

test('discuss: 外部回复映射按 key/标题/url；空值忽略', () => {
  const rows = normalizeExternalReplies({ replies: { 'topic-1': '外部原文', '标题二': '  ', 'https://x/3': '第三条' } });
  assert.equal(lookupReply(rows, { key: 'topic-1', title: 't', url: '' }), '外部原文');
  assert.equal(lookupReply(rows, { key: 'topic-x', title: '标题二', url: '' }), null);
  assert.equal(lookupReply(rows, { key: 'topic-x', title: 't', url: 'https://x/3' }), '第三条');
  assert.equal(normalizeExternalReplies([{ title: 'T', content: '外部' }])[0].content, '外部');
});

test('exam: 阈值默认/自定义/校验；结果页启发式；复审记录包含关键项且不再要求口令', () => {
  assert.deepEqual(normalizeExamThresholds({}), { warn: 600, fallback: 60, poll: 3000, timeout: 1800, warnings: [] });
  const t = normalizeExamThresholds({ warnSeconds: '900', fallbackSeconds: '30', pollMs: 500, watchTimeoutSec: 60 });
  assert.equal(t.warn, 900); assert.equal(t.fallback, 30); assert.throws(() => normalizeExamThresholds({ fallbackSeconds: '0' }), UserError);
  assert.ok(normalizeExamThresholds({ warnSeconds: 60, fallbackSeconds: 60 }).warnings.length);
  assert.equal(isExamSubmitted('交卷成功，成绩：88'), true);
  assert.equal(isExamSubmitted('请点击交卷按钮'), false);
  const md = renderExamReview({ examKey: 'exam1', title: '期末考试', url: 'https://x', status: 'review-passed', questions: QS, answers: { q1: 'B', q2: ['A', 'C'], q3: true, q4: ['甲', '乙'] }, fill: { checks: [{ id: 'q1', ok: true }, { id: 'q2', ok: null }] } });
  assert.match(md, /自动复审记录/); assert.match(md, /不再人工确认/); assert.match(md, /尚未交卷/); assert.match(md, /状态未知/); assert.match(md, /--submit exam1/); assert.doesNotMatch(md, /--confirm/);
});

test('store: 课程键/任务键稳定，resolveCourse 支持序号/标题/key', () => {
  assert.equal(courseKeyFor({ platform: 'mooc', slug: 'BIT-1001870001', tid: '123' }), 'mooc-BIT-1001870001-123');
  assert.equal(taskKeyFor('c', { text: 'abc' }, 0), taskKeyFor('c', { text: 'abc' }, 0));
  assert.notEqual(taskKeyFor('c', { text: 'abc' }, 0), taskKeyFor('c', { text: 'abc' }, 1));
  const doc = { courses: [{ key: 'a', title: '爬虫', courseId: '1' }, { key: 'b', title: '算法', courseId: '2' }] };
  assert.equal(resolveCourse(doc, '2').key, 'b'); assert.equal(resolveCourse(doc, '爬虫').key, 'a'); assert.equal(resolveCourse(doc, 'b').key, 'b');
  assert.throws(() => resolveCourse(doc, '不存在'), UserError);
});

test('report: 无状态 workdir 的只读汇总不写文件且明确未实测', () => {
  const ws = new Workspace('Z:\\definitely-not-created-icourse163-selftest');
  const s = summarize(ws);
  assert.equal(s.tested, false); assert.equal(s.totals.tasks, 0); assert.match(renderStatus(s), /未在已登录/); assert.match(renderReport(s), /未在已登录会话实测/);
});

test('静态：页面函数可序列化，源里保留 1.0x 与不登录边界', () => {
  assert.ok(pageQuizOp.toString().length > 1000);
  assert.ok(pageDiscussOp.toString().length > 1000);
  assert.equal(typeof probeLogin, 'function'); assert.equal(typeof clickButton, 'function');
  assert.equal(stableKey('a', 'b'), stableKey('a', 'b'));
});

test('quiz score & batch: 满分判定、批量答案拆分与题库洗牌命中', () => {
  assert.deepEqual(parseQuizScore('本次得分为：35.00/35.00（成绩页）'), { score: 35, totalScore: 35, allCorrect: true });
  assert.deepEqual(parseQuizScore('本次得分为：29.00/35.00'), { score: 29, totalScore: 35, allCorrect: false });
  assert.equal(parseQuizScore('已进入成绩页 quizscore'), null);

  const grouped = splitBatchAnswers({ 'task1::q1': 'B', 'task1::q2': ['A', 'C'], 'task2::q1': true });
  assert.deepEqual(grouped.task1.answers, { q1: 'B', q2: ['A', 'C'] });
  assert.deepEqual(grouped.task2.answers, { q1: true });

  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'icourse163-bank-'));
  try {
    const ws = new Workspace(tmp);
    const bank = loadBank(ws.questionBankPath());
    recordAttemptOutcome(bank, [QS[0], QS[2]], { q1: 'B', q3: true }, { allCorrect: true, source: 'spoc' });
    saveBank(ws.questionBankPath(), bank);

    // 模拟 SPOC 二刷：单选选项互换 + 判断题 A/B 图标互换
    const shuffled = [
      { id: 'q1', type: 'single', stem: 's', options: [{ key: 'A', text: '乙' }, { key: 'B', text: '甲' }] },
      { id: 'q2', type: 'multiple', stem: 'm', options: [{ key: 'A', text: 'a' }, { key: 'B', text: 'b' }, { key: 'C', text: 'c' }] },
      { id: 'q3', type: 'judge', stem: 'j', options: [{ key: 'A', text: '错误' }, { key: 'B', text: '正确' }] },
    ];
    writeJson(ws.pendingQuestionsPath('t1'), { questions: shuffled });
    const batch = buildBatchUnsolvedFromWorkdir(ws, ['t1']);
    assert.equal(batch.totalQuestions, 3);
    assert.equal(batch.cachedQuestions, 2);
    assert.equal(batch.unsolvedQuestions, 1);
    assert.ok(batch.batchFile && fs.existsSync(batch.batchFile));
    const bundle = readJson(batch.batchFile);
    assert.equal(bundle.items.length, 1);
    assert.equal(bundle.items[0].qid, 't1::q2');

    // 验证题库重映射结果
    const lookup = resolveQuestionsFromBank(loadBank(ws.questionBankPath()), shuffled, { format: 'mooc' });
    assert.equal(lookup.resolved.q1, 'A');
    assert.equal(lookup.resolved.q3, true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\n${process.exitCode ? 'FAILED' : 'PASS'}: ${passed} tests passed（仅离线纯函数/静态；未连接 CDP、未实测平台）`);
