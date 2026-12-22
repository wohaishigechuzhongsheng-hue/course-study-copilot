#!/usr/bin/env node
/**
 * 中国大学 MOOC（icourse163.org）适配层 CLI · alpha
 * Node >= 22；零 npm 依赖；只通过本机 CDP 操作已由用户手动登录的独立镜像浏览器。
 * 当前没有已登录课程样本：除 --help / 静态检查外，所有平台交互都标注“未实测”。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  VERSION, UNTESTED_NOTE, UserError, parseArgv, parseInteger, envFlag, sleep, truncate, readJson, writeJson, nowIso,
} from './lib/util.mjs';
import { Workspace, resolveCourse } from './lib/store.mjs';
import { getVersion, listPages, createTab, closeTarget, attach, findCourseTarget } from './lib/cdp.mjs';
import { probeLogin, loginLabel, guardLogin } from './lib/page.mjs';
import { scanCourses, selectCourses, discoverTasks, runLearn, runTaskQueue, playVideoToEnd, processTask } from './lib/learn.mjs';
import { splitBatchAnswers, buildBatchUnsolvedFromWorkdir } from './lib/quiz.mjs';
import { processExamOnPage, watchExam, submitExamWithConfirmation, recheckExamAnswers, normalizeExamThresholds } from './lib/exam.mjs';
import { summarize, renderStatus, renderReport, writeReport } from './lib/report.mjs';
import { loadBank, bankStats } from '../v2/question-bank.mjs';

const HELP = `中国大学 MOOC（icourse163.org）自动化适配层 v${VERSION} · alpha · ${UNTESTED_NOTE}

用法：
  node icourse163.mjs <命令> [选项]

通用选项：
  --workdir <目录>   运行数据目录；默认 ZHS_WORKDIR 或 .\\mooc-work
  --port <端口>      镜像浏览器本机 CDP 端口；默认 ZHS_PORT 或 9223
  --course <选择>    课程 key / courseId / 序号（从 1 起）/ 标题片段；只有一门可省略
  --task <键或片段>  只处理指定任务（quiz / exam 准备时可用）
  -h, --help         显示帮助；也可用 help <命令>
  --version          显示版本

命令：
  doctor
      检查 Node>=22、CDP、启发式登录态、workdir/courses.json、并发参数。不改登录态。
  scan [--url <我的课程页>]
      从当前账号“我的课程”可见链接扫描课程 → courses.json。默认先开官网并尝试进入我的课程；
      也可设 ICOURSE_MY_COURSES_URL 或传 --url。不会调用私有 RPC，不会尝试登录。
  learn [--workers N] [--dry-run] [--outline-selector <CSS>]
        [--question-selector <CSS>] [--answers <文件>] [--replies <文件>]
        [--topic-selector <CSS>] [--no-submit] [--allow-unverified]
      遍历所选课程章节：视频严格 1.0x 真播到 ended；文档打开；测验走外部答案流程；
      计分讨论走外部回复流程；作业/互评登记。WORKERS/--workers 默认 4，允许 1..8。
      --dry-run 只发现大纲并写 outlines/、打印任务，不打开内容。
  quiz [--task ...] [--answers <文件>] [--dump-batch] [--apply-batch <文件>] [--no-submit] [--dry-run] [--compact]
      发现并处理单元测验：先查本地题库（全命中直接 0 token 自动提交）；支持 --dump-batch 把多份测验
      未命中题合并为单一 pending-questions/batch-unsolved.json，--apply-batch 拆分批量答案并依次提交。
  exam
      发现并准备考试：抓题 → 外部考试答案（answers/exam-<id>.answers.json）→ 回填校验
      → 写 exams/<id>.review.md 自动复审记录 → 读回校验通过即直接交卷（2026-12-21 新约束，不再人工审核/口令）。
      --task <id> 可只准备一场；--question-selector / --exam-answers / --allow-unverified 可选。
  exam --watch <examKey> [--warn-seconds 600] [--fallback-submit-seconds 60]
        [--exam-poll-ms 3000] [--watch-timeout-sec 1800] [--auto-submit-on-timeout]
      监视待审考试：倒计时到提醒阈值（默认 600 秒）告警；到保底阈值（默认 60 秒）时，
      仅当显式 --auto-submit-on-timeout 或 EXAM_AUTO_SUBMIT_ON_TIMEOUT=1 才自动交卷，否则只告警。
      恢复入口：exam --submit <id>（不再需要 --confirm/口令；会先重新回填校验，通过即交卷）。
  exam --submit <examKey>
      恢复已填/待审答卷：重新回填读回校验，通过后直接交卷；校验不通过拒绝交卷。
  discuss [--scan-only|--dry-run] [--replies <文件>] [--topic-selector <CSS>] [--no-submit]
      扫描课堂交流区主题 → discussions/<course>.topics.json。仅对页面出现明确计分证据的主题，
      使用 replies.json（或 --replies）里的外部原文回帖；没有文本就等待，不生成文案，不计分不发。
  status [--json]
      实时看板（只读）。
  report [--json]
      写 <workdir>/REPORT.md 并打印汇总（只读状态）。

常用环境变量：
  ZHS_WORKDIR, ZHS_PORT, WORKERS（默认 4，最大 8）
  ICOURSE_MY_COURSES_URL, ICOURSE_OUTLINE_SELECTOR, ICOURSE_QUESTION_SELECTOR, ICOURSE_TOPIC_SELECTOR
  VIDEO_POLL_MS=5000, VIDEO_TIMEOUT_MIN=240, VIDEO_LOAD_TIMEOUT_MS=45000, VIDEO_STALL_MS=60000
  EXAM_WARN_SECONDS=600, EXAM_FALLBACK_SECONDS=60, EXAM_POLL_MS=3000, EXAM_WATCH_TIMEOUT_SEC=1800,
  EXAM_AUTO_SUBMIT_ON_TIMEOUT=1（默认关闭；显式承担超时自动交卷风险才开）

数据文件（均在 workdir 内）：
  courses.json · state.json · events.jsonl · icourse163.log · outlines/ · pending-questions/
  answers/ · quizzes/ · exams/ · homework/ · discussions/ · confirm/ · replies.template.json · REPORT.md

诚实边界：没有登录态/真实课程样本，本适配层只通过语法检查与纯函数/离线自检；DOM 选择器多为待实测启发式。
它不会尝试登录、不会接触其他浏览器、不会伪造时长/倍速、不会生成测验/考试/讨论/互评内容。
`;

const COMMAND_HELP = {
  doctor: 'doctor：检查 Node、CDP、启发式登录态、courses.json。',
  scan: 'scan [--url URL]：扫描我的课程 → courses.json。',
  learn: 'learn [--workers N] [--dry-run]：遍历章节；视频 1.0x；外部答案/回复缺失则等待。',
  quiz: 'quiz [--task K] [--no-submit]：抓题→外部 answers→回填→校验→提交。',
  exam: 'exam：抓题→外部答案→回填读回校验→通过即自动交卷；exam --submit <id> 为恢复入口，无需口令。',
  discuss: 'discuss [--scan-only] [--replies 文件]：只对计分主题用外部原文回帖。',
  status: 'status [--json]：只读看板。',
  report: 'report [--json]：写 REPORT.md。',
};

function printHelp(command) {
  if (command && COMMAND_HELP[command]) { console.log(COMMAND_HELP[command]); console.log('\n完整选项见：node icourse163.mjs --help'); }
  else console.log(HELP);
}

function makeContext(ws, args, port) {
  return {
    port, ws, options: args,
    log: (...a) => ws.log(...a),
    warn: (...a) => console.warn('⚠️  ' + a.join(' ')),
  };
}

function attachBounds(i = 0) { return { width: 900, height: 660, left: 30 + i * 30, top: 30 + i * 30 }; }

async function cmdDoctor(ws, args, port) {
  const lines = [];
  const ok = (s) => lines.push(`  ✅ ${s}`);
  const bad = (s) => lines.push(`  ❌ ${s}`);
  const warn = (s) => lines.push(`  ⚠️  ${s}`);
  const todos = [];
  let exit = 0;
  lines.push(`=== 中国大学 MOOC 适配层 · doctor · v${VERSION} ===`);
  const major = Number(process.versions.node.split('.')[0]);
  if (major >= 22 && typeof fetch === 'function' && typeof WebSocket === 'function') ok(`Node ${process.version}（原生 fetch + WebSocket 可用）`);
  else { bad(`Node ${process.version} 缺少原生 fetch/WebSocket，需要 >=22`); exit = 1; }
  lines.push(`  workdir：${ws.root}`);
  try {
    const workers = parseInteger(args.workers ?? process.env.WORKERS, 'WORKERS/--workers', { min: 1, max: 8, fallback: 4 });
    ok(`并发参数有效：WORKERS=${workers}（默认 4，上限 8）`);
  } catch (err) { bad(err.message); exit = 1; }
  let ver = null;
  try { ver = await getVersion(port); ok(`CDP ${port} 可达：${ver.Browser || '未知浏览器'}`); }
  catch (err) { bad(err.message.split('\n')[0]); todos.push(err.message.split('\n').slice(2).join(' ')); exit = 1; }
  if (ver) {
    try {
      const pages = await listPages(port);
      const ic = pages.filter((p) => /icourse163\.org/i.test(p.url || ''));
      ok(`可见 page target：${pages.length} 个，其中 icourse163：${ic.length} 个`);
      let tab = null;
      let owned = false;
      try {
        tab = await createTab(port, { url: 'https://www.icourse163.org/', ...attachBounds(0) });
        owned = true;
        await sleep(1800);
        const probe = await probeLogin(tab);
        const label = loginLabel(probe.status);
        if (probe.status === 'logged-out') { bad(`登录态：${label} —— ${probe.reasons.join('；')}`); todos.push('由用户在镜像浏览器中手动登录中国大学 MOOC（扫码/账号均可，本适配层不会代登录），然后重跑 doctor。'); exit = 1; }
        else if (probe.status === 'likely-logged-in') { ok(`登录态：${label} —— ${probe.reasons.join('；')}`); }
        else { warn(`登录态：${label} —— ${probe.reasons.join('；')}（不是确定失败；进入我的课程/学习页复核）`); todos.push('若 scan/learn 被带到公开页，由用户在镜像浏览器中手动登录。'); }
        lines.push(`     检查页 visibility=${probe.dom.visibility}，疑似登录 cookie 名数量=${probe.authHintCookies.length}（只数名称，不读取值）`);
        if (probe.dom.visibility !== 'visible') warn('检查页当前不是 visible；并发播视频需所有窗口可见、不被最小化/遮挡，否则可能被节流。');
        if (probe.dom.iframes > 0) warn(`页面含 ${probe.dom.iframes} 个 iframe；若目标内容在跨域 iframe，本适配层当前只操作顶层 DOM。`);
      } finally { if (tab && owned) { await closeTarget(port, tab.targetId); tab.close(); } }
    } catch (err) { bad(`登录态检查失败：${err.message}`); todos.push('确认调试端口附加的是独立镜像浏览器，而不是其他浏览器。'); exit = exit || 1; }
  } else {
    todos.push(`用独立镜像浏览器手动登录后，以 --remote-debugging-port=${port} 启动；再运行 doctor --port ${port}。`);
  }
  if (ws.hasCourses()) {
    try {
      const doc = ws.courses();
      const n = Array.isArray(doc?.courses) ? doc.courses.length : 0;
      if (n) ok(`courses.json 已就绪：${n} 门课（${ws.coursesFile}）`);
      else { warn('courses.json 存在但课程数为 0，请重跑 scan。'); todos.push('scan'); }
    } catch (err) { bad(`courses.json 无法读取：${err.message}`); exit = 1; }
  } else { warn('尚无 courses.json（首次使用正常；登录后运行 scan）。'); todos.push('登录后运行 scan。'); }
  if (ws.hasCourses()) { const s = summarize(ws); lines.push(`  当前状态：任务 ${s.totals.tasks} 个 ${Object.entries(s.totals.counts).map(([k, v]) => `${k}=${v}`).join(' ') || '（尚无）'}`); }
  lines.push('');
  lines.push('提醒：登录态仅为 DOM/ cookie 名称启发式，未在真实已登录会话验证；doctor 通过不代表 DOM 自动化已实测。');
  if (todos.length) { lines.push('待办：'); for (const t of [...new Set(todos.filter(Boolean))]) lines.push(`  - ${t}`); }
  if (args.json) console.log(JSON.stringify({ ok: exit === 0, port, workdir: ws.root, lines, todos: [...new Set(todos)] }, null, 2));
  else console.log(lines.join('\n'));
  if (exit) process.exitCode = exit;
}

function requireTaskFilter(task) {
  if (!task || task === true) return () => true;
  const s = String(task);
  return (t) => t.taskId === s || String(t.text || '').includes(s) || String(t.title || '').includes(s);
}

async function discoverForCommand(ws, ctx, args) {
  const courses = await selectCourses(ws, args.course);
  const outlineSelector = args.outlineSelector || process.env.ICOURSE_OUTLINE_SELECTOR || '';
  const { tasks, errors } = await discoverTasks(ws, ctx, courses, { outlineSelector });
  if (errors.length) ctx.warn(`${errors.length} 门课大纲发现失败，其余课程继续。`);
  return { tasks, errors, courses };
}

async function cmdScan(ws, ctx, args) {
  const tab = await createTab(ctx.port, { url: 'about:blank', ...attachBounds(0) });
  try {
    const courses = await scanCourses(ws, tab, ctx, { url: args.url });
    ctx.log(`已写入 ${ws.coursesFile}（${courses.length} 门）：`);
    courses.forEach((c, i) => ctx.log(`  ${i + 1}. [${c.platform}] ${c.title} · ${c.key}\n       ${c.learnUrl}`));
  } finally { await closeTarget(ctx.port, tab.targetId); tab.close(); }
}

function commonOptions(args) {
  return {
    ...args,
    outlineSelector: args.outlineSelector || process.env.ICOURSE_OUTLINE_SELECTOR || '',
    questionSelector: args.questionSelector || process.env.ICOURSE_QUESTION_SELECTOR || '',
    topicSelector: args.topicSelector || process.env.ICOURSE_TOPIC_SELECTOR || '',
    repliesFile: args.replies || '',
    answersFile: args.answers || '',
    examAnswersFile: args.examAnswers || '',
    allowUnverified: Boolean(args.allowUnverified) || envFlag('ICOURSE_ALLOW_UNVERIFIED', false),
  };
}

async function cmdLearn(ws, ctx, args) {
  const workers = parseInteger(args.workers ?? process.env.WORKERS, 'WORKERS/--workers', { min: 1, max: 8, fallback: 4 });
  ctx.options = commonOptions(args);
  const courses = await selectCourses(ws, args.course);
  if (args.dryRun) {
    const { tasks } = await discoverTasks(ws, ctx, courses, { outlineSelector: ctx.options.outlineSelector });
    if (args.compact) {
      const byKind = {};
      for (const t of tasks) byKind[t.kindGuess] = (byKind[t.kindGuess] || 0) + 1;
      console.log(JSON.stringify({ ok: true, dryRun: true, total: tasks.length, byKind }));
      return;
    }
    ctx.log(`干跑：共 ${tasks.length} 个大纲条目（只发现大纲并更新任务为 pending，不打开内容）。`);
    tasks.forEach((t, i) => ctx.log(`  ${String(i + 1).padStart(3)} ${t.taskId} [${t.kindGuess}] ${t.text}`));
    return;
  }
  ctx.options.submit = !(args.noSubmit || args.dryRun);
  // 2026-12-21 实测补丁：支持 --task <taskId|标题片段> 与 --kind video|document|quiz|homework|exam 小步筛选。
  if (args.task || args.kind) {
    const { tasks } = await discoverTasks(ws, ctx, courses, { outlineSelector: ctx.options.outlineSelector });
    const match = requireTaskFilter(args.task);
    const targets = tasks.filter((t) => match(t) && (!args.kind || t.kindGuess === args.kind));
    if (!targets.length) { ctx.log(`没有匹配的任务（--task=${args.task || ''} --kind=${args.kind || ''}）。`); return; }
    ctx.log(`筛选出 ${targets.length} 个任务（--task=${args.task || '全部'} --kind=${args.kind || '全部'}）。`);
    const res = await runTaskQueue(ws, ctx, targets, { workers: Math.min(workers, targets.length) });
    ctx.log(`learn 结束：处理 ${res.total} 个任务；结果 ${JSON.stringify(res.counts)}。查看：node icourse163.mjs status --workdir "${ws.root}"`);
    return;
  }
  const res = await runLearn(ws, ctx, { workers, courses, outlineSelector: ctx.options.outlineSelector });
  ctx.log(`learn 结束：处理 ${res.total} 个任务；结果 ${JSON.stringify(res.counts)}。查看：node icourse163.mjs status --workdir "${ws.root}"`);
}

async function cmdQuiz(ws, ctx, args) {
  ctx.options = commonOptions(args);
  ctx.options.submit = !(args.noSubmit || args.dryRun);
  const workers = parseInteger(args.workers ?? process.env.WORKERS, 'WORKERS/--workers', { min: 1, max: 8, fallback: 4 });

  // --apply-batch <batch-answers.json>：先拆分单次子代理产出的批量答案到各任务 answers/*.answers.json
  let batchTaskFilter = null;
  if (args.applyBatch) {
    if (typeof args.applyBatch !== 'string') throw new UserError('用法：quiz --apply-batch <batch-answers.json>', 'USAGE');
    const raw = readJson(path.resolve(args.applyBatch), null);
    if (!raw) throw new UserError(`批量答案文件不存在或无法读取：${args.applyBatch}`);
    const grouped = splitBatchAnswers(raw);
    const ids = Object.keys(grouped);
    if (!ids.length) throw new UserError('批量答案文件里没有形如 "<taskId>::<qid>" 的条目。', 'INVALID_BATCH_ANSWERS');
    for (const [taskId, doc] of Object.entries(grouped)) {
      writeJson(ws.answersPath(taskId), { ...doc, taskId });
    }
    batchTaskFilter = new Set(ids);
    ctx.log(`已拆分批量答案到 ${ids.length} 份测验 answers 文件。`);
  }

  const { tasks } = await discoverForCommand(ws, ctx, args);
  const match = requireTaskFilter(args.task);
  const targets = tasks.filter((t) => {
    if (batchTaskFilter) return batchTaskFilter.has(t.taskId);
    return (t.kindGuess === 'quiz' || (args.task && match(t))) && match(t);
  });
  if (!targets.length) { ctx.log('没有发现名称含“测验/测试/答题”等关键词的章节条目；未处理。可先 learn --dry-run 查看大纲，必要时调整标题或待实测的启发式。'); return; }
  ctx.log(`筛选出 ${targets.length} 个测验类任务。`);
  const res = await runTaskQueue(ws, ctx, targets, { workers });

  if (args.dumpBatch) {
    const waitingIds = targets
      .map((t) => t.taskId)
      .filter((id) => {
        const t = targets.find((x) => x.taskId === id);
        const st = ws.getTask(t.courseKey, id);
        return st && st.status === 'waiting-answer';
      });
    const batch = buildBatchUnsolvedFromWorkdir(ws, waitingIds);
    const summary = { ok: true, counts: res.counts, batch, bank: bankStats(loadBank(ws.questionBankPath())) };
    if (args.compact) console.log(JSON.stringify(summary));
    else ctx.log(`quiz --dump-batch 完成：counts=${JSON.stringify(res.counts)}；合并待答 ${batch.unsolvedQuestions} 题（缓存命中 ${batch.cachedQuestions}）→ ${batch.batchFile || '全部已完成无需答题'}`);
    return;
  }

  if (args.compact) {
    console.log(JSON.stringify({ ok: true, counts: res.counts, bank: bankStats(loadBank(ws.questionBankPath())) }));
  } else {
    ctx.log(`quiz 结束：${JSON.stringify(res.counts)}。缺答案时按提示填写 answers/*.answers.json 或使用 --dump-batch / --apply-batch。`);
  }
}

async function cmdDiscuss(ws, ctx, args) {
  ctx.options = commonOptions(args);
  ctx.options.scanOnly = Boolean(args.scanOnly || args.dryRun);
  ctx.options.dryRun = Boolean(args.dryRun);
  ctx.options.submit = !(args.noSubmit || args.dryRun);
  const workers = parseInteger(args.workers ?? process.env.WORKERS, 'WORKERS/--workers', { min: 1, max: 8, fallback: 1 });
  const { tasks } = await discoverForCommand(ws, ctx, args);
  const match = requireTaskFilter(args.task);
  const targets = tasks.filter((t) => (t.kindGuess === 'discuss' || (args.task && match(t))) && match(t));
  if (!targets.length) { ctx.log('没有发现名称含“课堂交流/讨论”等关键词的章节条目；未处理。可先 learn --dry-run 查看大纲。'); return; }
  ctx.log(`筛选出 ${targets.length} 个讨论类任务；只对明确计分主题、只使用外部原文。`);
  const res = await runTaskQueue(ws, ctx, targets, { workers });
  ctx.log(`discuss 结束：${JSON.stringify(res.counts)}。`);
}

async function attachExamPage(ctx, doc, { reuse = true } = {}) {
  const preferUrl = doc.url || '';
  let tab = null; let owned = false;
  if (reuse) {
    const { target } = await findCourseTarget(ctx.port, { preferUrl });
    if (target) {
      tab = await attach(ctx.port, target);
      let current = '';
      try { current = await tab.ev('location.href'); } catch { /* ignore */ }
      if (preferUrl && current !== preferUrl) await tab.goto(preferUrl, { settleMs: 1800 });
    }
  }
  if (!tab) { tab = await createTab(ctx.port, { url: preferUrl || 'https://www.icourse163.org/', ...attachBounds(0) }); owned = true; }
  return { tab, owned };
}

async function cmdExam(ws, ctx, args) {
  ctx.options = commonOptions(args);
  if (args.submit !== undefined) {
    if (typeof args.submit !== 'string') throw new UserError('用法：exam --submit <examKey>（恢复入口，无需 --confirm/口令）。', 'USAGE');
    const key = args.submit;
    const doc = readJson(ws.examPath(key), null);
    if (!doc) throw new UserError(`找不到考试待审文件 ${ws.examPath(key)}；请先运行 exam 准备。`);
    const { tab, owned } = await attachExamPage(ctx, doc);
    try {
      await guardLogin(tab, ctx, { quiet: true });
      const rc = await recheckExamAnswers(tab, ws, ctx, key);
      if (!rc.ok) throw new UserError(`提交前复核未通过：${rc.reason}。未交卷。`, 'EXAM_RECHECK_FAILED', 3);
      if (!rc.alreadySubmitted) ctx.log(`提交前复核：${rc.fill.okCount}/${rc.fill.total} 题读回校验通过。`);
      const done = await submitExamWithConfirmation(tab, ws, ctx, key, args.confirm);
      ctx.log(`考试最终状态：${done.status}`);
      if (!['submitted', 'done'].includes(done.status)) process.exitCode = 1;
    } finally { if (owned) { await closeTarget(ctx.port, tab.targetId); tab.close(); } }
    return;
  }
  if (args.watch !== undefined) {
    const key = typeof args.watch === 'string' ? args.watch : args.task;
    if (!key || key === true) throw new UserError('用法：exam --watch <examKey>。', 'USAGE');
    const doc = readJson(ws.examPath(key), null);
    if (!doc) throw new UserError(`找不到考试待审文件 ${ws.examPath(key)}；请先运行 exam 准备。`);
    ctx.options.warnSeconds = args.warnSeconds ?? process.env.EXAM_WARN_SECONDS;
    ctx.options.fallbackSeconds = args.fallbackSubmitSeconds ?? process.env.EXAM_FALLBACK_SECONDS;
    ctx.options.pollMs = args.examPollMs ?? process.env.EXAM_POLL_MS;
    ctx.options.watchTimeoutSec = args.watchTimeoutSec ?? process.env.EXAM_WATCH_TIMEOUT_SEC;
    ctx.options.autoSubmitOnTimeout = Boolean(args.autoSubmitOnTimeout) || envFlag('EXAM_AUTO_SUBMIT_ON_TIMEOUT', false);
    normalizeExamThresholds(ctx.options);
    const { tab, owned } = await attachExamPage(ctx, doc);
    try {
      await guardLogin(tab, ctx, { quiet: true });
      if (['awaiting-confirmation', 'review-passed'].includes(doc.status)) {
        const rc = await recheckExamAnswers(tab, ws, ctx, key);
        if (!rc.ok) throw new UserError(`watch 前回填复核未通过：${rc.reason}。未交卷。`, 'EXAM_RECHECK_FAILED', 3);
        if (rc.alreadySubmitted) { await watchExam(tab, ws, ctx, key); return; }
        ctx.log(`watch 前复核：${rc.fill.okCount}/${rc.fill.total} 题读回一致。`);
      }
      const r = await watchExam(tab, ws, ctx, key);
      if (r.status !== 'done' && r.status !== 'submitted') process.exitCode = 0; // 等待/超时不是程序故障，状态留在看板
    } finally { if (owned) { await closeTarget(ctx.port, tab.targetId); tab.close(); } }
    return;
  }
  // 全自动模式（2026-12-21 新约束）：抓题→外部答案→回填并读回校验→通过后直接交卷。
  ctx.options.warnSeconds = args.warnSeconds ?? process.env.EXAM_WARN_SECONDS;
  ctx.options.fallbackSeconds = args.fallbackSubmitSeconds ?? process.env.EXAM_FALLBACK_SECONDS;
  normalizeExamThresholds(ctx.options);
  const { tasks } = await discoverForCommand(ws, ctx, args);
  const match = requireTaskFilter(args.task);
  const targets = tasks.filter((t) => (t.kindGuess === 'exam' || (args.task && match(t))) && match(t));
  if (!targets.length) { ctx.log('没有发现名称含“考试/期末考”等关键词的章节条目；未处理。可先 learn --dry-run 查看大纲。'); return; }
  ctx.log(`筛选出 ${targets.length} 场考试；回填并读回校验通过后自动交卷（不再人工审核）。`);
  const res = await runTaskQueue(ws, ctx, targets, { workers: 1 });
  ctx.log(`exam 结束：${JSON.stringify(res.counts)}。`);
  for (const t of targets) {
    const st = ws.getTask(t.courseKey, t.taskId);
    if (['awaiting-confirmation', 'review-passed'].includes(st?.status)) {
      const d = readJson(ws.examPath(t.taskId), null);
      ctx.log(`已填待交卷/待恢复：${d?.reviewFile || ws.examPath(t.taskId)}`);
      ctx.log(`  恢复交卷（先重新复审）：node icourse163.mjs exam --workdir "${ws.root}" --submit ${t.taskId}`);
    }
  }
}

async function main() {
  const args = parseArgv(process.argv.slice(2));
  const cmd = args._[0] || '';
  if (args.version) { console.log(`icourse163-adapter ${VERSION} (${UNTESTED_NOTE})`); return; }
  if (args.help || cmd === 'help') { printHelp(cmd === 'help' ? args._[1] : cmd); return; }
  if (!cmd) { printHelp(); process.exitCode = 2; return; }
  const known = new Set(['doctor', 'scan', 'learn', 'quiz', 'exam', 'discuss', 'report', 'status']);
  if (!known.has(cmd)) throw new UserError(`未知命令 "${cmd}"。运行 node icourse163.mjs --help 查看可用命令。`, 'UNKNOWN_COMMAND', 2);
  const workdir = path.resolve(typeof args.workdir === 'string' ? args.workdir : (process.env.ZHS_WORKDIR || path.join(process.cwd(), 'mooc-work')));
  const port = parseInteger(args.port ?? process.env.ZHS_PORT, 'ZHS_PORT/--port', { min: 1, max: 65535, fallback: 9223 });
  const ws = new Workspace(workdir);
  if (cmd === 'doctor') { await cmdDoctor(ws, args, port); return; }
  if (cmd === 'status') {
    const s = summarize(ws);
    if (args.compact) {
      console.log(JSON.stringify({ courses: s.courses.length, tasks: s.totals.tasks, counts: s.totals.counts, bank: bankStats(loadBank(ws.questionBankPath())) }));
    } else {
      console.log(args.json ? JSON.stringify(s, null, 2) : renderStatus(s));
    }
    return;
  }
  if (cmd === 'report') {
    const { file, summary } = writeReport(ws);
    if (args.json) console.log(JSON.stringify(summary, null, 2));
    else { console.log(renderStatus(summary)); console.log(`\n报告已写入：${file}`); }
    return;
  }
  // 以下均为会写 workdir / 操作页面的命令：获取独占锁，异常也释放。
  const release = ws.acquireLock(cmd);
  const ctx = makeContext(ws, args, port);
  try {
    ctx.log(`icourse163-adapter v${VERSION} · ${cmd} · ${UNTESTED_NOTE}`);
    ws.audit('command.start', { command: cmd, port, version: VERSION });
    if (cmd === 'scan') await cmdScan(ws, ctx, args);
    else if (cmd === 'learn') await cmdLearn(ws, ctx, args);
    else if (cmd === 'quiz') await cmdQuiz(ws, ctx, args);
    else if (cmd === 'discuss') await cmdDiscuss(ws, ctx, args);
    else if (cmd === 'exam') await cmdExam(ws, ctx, args);
    ws.audit('command.end', { command: cmd });
  } catch (err) {
    ws.audit('command.error', { command: cmd, code: err?.code || 'ERROR', message: err?.message || String(err) });
    throw err;
  } finally { release(); }
}

try { await main(); }
catch (err) {
  if (err instanceof UserError || err?.name === 'CdpUnavailableError') {
    console.error(`错误：${err.message}`);
    if (err.code) console.error(`代码：${err.code}`);
    process.exitCode = err.exitCode || 1;
  } else {
    console.error(`未预期错误：${err?.stack || err}`);
    process.exitCode = 1;
  }
}
