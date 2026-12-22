#!/usr/bin/env node
/**
 * 智慧树 + 中国大学 MOOC · 低频无历史定时巡检脚本（v2.1）
 * 用法：node monitor.mjs --workdir <W> [--mooc-workdir <MW>] [--port 9222] [--done-streak 2] [--compact|--json]
 * 只读检查 + 写 <workdir>/monitor-report.md 与 monitor-state.json；不修改任何平台状态。
 * 退出码：0 正常 / 1 有 error / 2 仅有 warn
 */
import fs from 'node:fs';
import path from 'node:path';
import { parseArgv, argOf, workdirOf, ensureDir, readJsonSafe, writeJsonAtomic, stamp } from './lib.mjs';
import { loadBank, bankStats } from './question-bank.mjs';

const { flags } = parseArgv(process.argv.slice(2));
const WORKDIR = workdirOf(flags);
const MOOC_WORKDIR = argOf(flags, 'mooc-workdir', null) ? path.resolve(argOf(flags, 'mooc-workdir', null)) : null;
const PORT = Number(argOf(flags, 'port', process.env.ZHS_PORT || 9222));
const DONE_STREAK = Math.max(1, Number(argOf(flags, 'done-streak', 2)) || 2);
const JSONOUT = flags.get('json') === true;
const COMPACT = flags.get('compact') === true;

ensureDir(WORKDIR);
const issues = [];
const info = {};
const add = (level, code, message) => issues.push({ level, code, message });

function listFiles(dir, re) {
  if (!dir || !fs.existsSync(dir)) return [];
  return fs.readdirSync(dir).filter((f) => re.test(f)).map((f) => path.join(dir, f));
}
function pidAlive(pid) { try { process.kill(pid, 0); return true; } catch (e) { return e.code === 'EPERM'; } }

/* 1. CDP / 登录态 */
let browser = null, pages = [];
try {
  const res = await fetch(`http://127.0.0.1:${PORT}/json/version`, { signal: AbortSignal.timeout(4000) });
  browser = (await res.json()).Browser || '';
  if (!/Edg\//.test(browser)) add('error', 'CDP_NOT_EDGE', `CDP ${PORT} 被非 Edge 实例占用：${browser}`);
  const r2 = await fetch(`http://127.0.0.1:${PORT}/json/list`, { signal: AbortSignal.timeout(4000) });
  pages = (await r2.json()).filter((p) => p.type === 'page');
  if (!pages.length) add('error', 'NO_PAGE', 'CDP 可达但没有 page 目标');
  if (pages.some((p) => /login\.zhihuishu\.com/.test(p.url || ''))) add('warn', 'LOGIN_REQUIRED', '镜像 Edge 停在智慧树登录页，需要用户重新扫码登录');
  info.browser = browser; info.pages = pages.length;
} catch (e) {
  add('error', 'CDP_UNREACHABLE', `CDP ${PORT} 不可达：${e.message}`);
}

/* 2. 守护进程心跳 */
const lockFile = path.join(WORKDIR, '.runner.lock');
if (fs.existsSync(lockFile)) {
  const lock = readJsonSafe(lockFile, null);
  if (lock && lock.pid && pidAlive(lock.pid)) {
    const hb = path.join(WORKDIR, '.heartbeat');
    const age = fs.existsSync(hb) ? Date.now() - Number(fs.readFileSync(hb, 'utf8')) : null;
    info.runnerPid = lock.pid; info.heartbeatAgeSec = age == null ? null : Math.round(age / 1000);
    if (age == null || age > 180000) add('warn', 'RUNNER_HEARTBEAT_STALE', `runner(pid=${lock.pid}) 心跳超过 180 秒未更新`);
  } else {
    add('warn', 'STALE_LOCK', '.runner.lock 是陈旧锁（pid 已不在），可清理');
  }
}
if (fs.existsSync(path.join(WORKDIR, '.stop'))) add('info', 'STOP_REQUESTED', '存在 .stop 哨兵：已请求停止');

/* 3. 智慧树掌握度状态 */
const masteryFiles = listFiles(WORKDIR, /^mastery-.*\.json$/);
const masterySummary = [];
for (const f of masteryFiles) {
  const key = path.basename(f).replace(/^mastery-/, '').replace(/\.json$/, '');
  const m = readJsonSafe(f, null);
  if (!m || !Array.isArray(m.items)) continue;
  const st = readJsonSafe(path.join(WORKDIR, `state-mastery-${key}.json`), { items: {} });
  const need = m.items.filter((x) => !x.freeExam && (st.items?.[x.kid]?.mastery ?? x.mastery) < 100 && st.items?.[x.kid]?.status !== 'mastered');
  const mastered = m.items.filter((x) => !x.freeExam && ((st.items?.[x.kid]?.mastery ?? x.mastery) >= 100 || st.items?.[x.kid]?.status === 'mastered')).length;
  masterySummary.push({ key, total: m.items.length, need: need.length, mastered });
  if (need.length === 0) add('info', 'MASTERY_DONE', `${key}: 掌握度线上可练项已全部达标`);
  for (const [kid, it] of Object.entries(st.items || {})) {
    if (it.status === 'awaiting-answer') {
      const ageMin = it.pending?.at ? (Date.now() - new Date(it.pending.at).getTime()) / 60000 : null;
      if (ageMin == null || ageMin > 10) add('warn', 'QUIZ_WAITING_ANSWER', `${key}/${kid}: 有 pending 题目等待答题超过 10 分钟（${it.pending?.unsolvedFile || it.pending?.file || ''}）`);
    }
    if (it.status === 'retry' && (it.attempts?.length || 0) >= 5) add('warn', 'QUIZ_MAX_ATTEMPTS', `${key}/${kid}: 已尝试 ${it.attempts.length} 轮仍未到 100%，建议人工查看`);
  }
}

/* 4. 智慧树考试答卷状态 */
const examDir = path.join(WORKDIR, 'exam');
for (const f of listFiles(examDir, /^pending-.*\.json$/)) {
  const p = readJsonSafe(f, null);
  if (!p) continue;
  if (p.status === 'needs-review') add('error', 'EXAM_REVIEW_FAILED', `考试答卷读回复审未通过：${p.examTitle || p.examId || path.basename(f)}（${p.review?.mismatches?.length ?? '?'} 题不一致，未交卷，需修正答案后重跑 fill）`);
  else if (['awaiting-review', 'review-passed', 'submitting'].includes(p.status)) add('warn', 'EXAM_AWAITING_REVIEW', `考试答卷已填但尚未完成自动交卷：${p.examTitle || p.examId || path.basename(f)}（状态 ${p.status}，${p.answered}/${p.total} 题；请恢复运行 zhs-exam.mjs approve，无需用户确认）`);
}

/* 5. 可选：中国大学 MOOC 工作目录检查 */
let moocSummary = null;
if (MOOC_WORKDIR && fs.existsSync(MOOC_WORKDIR)) {
  const mState = readJsonSafe(path.join(MOOC_WORKDIR, 'state.json'), null);
  const counts = {};
  let totalTasks = 0;
  for (const c of Object.values(mState?.courses || {})) {
    for (const t of Object.values(c?.tasks || {})) {
      totalTasks += 1;
      const st = t.status || 'pending';
      counts[st] = (counts[st] || 0) + 1;
    }
  }
  const mBank = bankStats(loadBank(path.join(MOOC_WORKDIR, 'question-bank.json')));
  moocSummary = { totalTasks, counts, bank: mBank };
  if (counts['needs-attention'] || counts['needs-review']) {
    add('warn', 'MOOC_NEEDS_ATTENTION', `MOOC 有待处理任务：needs-attention=${counts['needs-attention'] || 0}, needs-review=${counts['needs-review'] || 0}`);
  }
  for (const ef of listFiles(path.join(MOOC_WORKDIR, 'exams'), /\.exam\.json$/)) {
    const doc = readJsonSafe(ef, null);
    if (!doc) continue;
    if (['awaiting-confirmation', 'review-passed', 'submit-unconfirmed'].includes(doc.status)) {
      add('warn', 'MOOC_EXAM_AWAITING_SUBMIT', `MOOC 考试 ${doc.examKey} 状态=${doc.status}，请运行 icourse163.mjs exam --submit ${doc.examKey}`);
    }
  }
}

const zhsBank = bankStats(loadBank(path.join(WORKDIR, 'question-bank.json')));
const hasError = issues.some((x) => x.level === 'error');
const hasWarn = issues.some((x) => x.level === 'warn');
const status = hasError ? 'error' : hasWarn ? 'warn' : 'ok';
const prev = readJsonSafe(path.join(WORKDIR, 'monitor-state.json'), { consecutiveOk: 0, consecutiveError: 0 });
const consecutiveOk = status === 'ok' ? (prev.consecutiveOk || 0) + 1 : 0;
const consecutiveError = status === 'error' ? (prev.consecutiveError || 0) + 1 : 0;

const zhsDone = masterySummary.length > 0 && masterySummary.every((s) => s.need === 0);
const moocDone = !moocSummary || (moocSummary.totalTasks > 0 && !moocSummary.counts.pending && !moocSummary.counts['waiting-answer'] && !moocSummary.counts['needs-attention']);
const blockingExam = issues.some((x) => ['EXAM_AWAITING_REVIEW', 'EXAM_REVIEW_FAILED', 'MOOC_EXAM_AWAITING_SUBMIT'].includes(x.code));
const goalAchieved = (masterySummary.length > 0 || Boolean(moocSummary)) && (masterySummary.length === 0 || zhsDone) && moocDone && !blockingExam;
const shouldStopSchedule = goalAchieved && consecutiveOk >= DONE_STREAK;
const shouldPauseAlert = consecutiveError >= 3;

const now = stamp();
const actionCodes = issues.filter((x) => x.level !== 'info').map((x) => x.code);
const state = {
  lastRunAt: now, status, consecutiveOk, consecutiveError, doneStreak: DONE_STREAK,
  goalAchieved, shouldStopSchedule, shouldPauseAlert,
  actions: actionCodes, issues, mastery: masterySummary, bank: zhsBank,
  ...(moocSummary ? { mooc: moocSummary } : {}),
  browser: info.browser || null, pages: info.pages ?? null,
};
writeJsonAtomic(path.join(WORKDIR, 'monitor-state.json'), state);

// 精简 monitor-report.md（去掉每次重复的静态规则段落，降低巡检会话读取开销）
const md = [
  `# 巡检摘要 (${now})`,
  `- 状态：**${status}** | 连续正常 ${consecutiveOk}/${DONE_STREAK} | 连续异常 ${consecutiveError}/3 | 达标：${goalAchieved ? '是' : '否'}${shouldStopSchedule ? '（可删定时任务）' : ''}`,
  `- Edge：${info.browser || '不可达'}（pages=${info.pages ?? '-'}）| 题库：verified=${zhsBank.verified}, suspect=${zhsBank.suspect}`,
];
if (masterySummary.length) {
  md.push(`- 智慧树待练：${masterySummary.map((s) => `${s.key}=${s.need}/${s.total}`).join('，')}`);
}
if (moocSummary) {
  md.push(`- MOOC 任务(${moocSummary.totalTasks})：${JSON.stringify(moocSummary.counts)}`);
}
if (issues.length) {
  md.push('', '## 发现');
  for (const i of issues) md.push(`- [${i.level}] ${i.code}: ${i.message}`);
}
fs.writeFileSync(path.join(WORKDIR, 'monitor-report.md'), md.join('\n') + '\n');

if (COMPACT) {
  const needMap = Object.fromEntries(masterySummary.map((s) => [s.key, s.need]));
  console.log(JSON.stringify({
    status, okStreak: consecutiveOk, errStreak: consecutiveError,
    goal: goalAchieved, stopSchedule: shouldStopSchedule, pauseAlert: shouldPauseAlert,
    need: needMap, bank: zhsBank,
    ...(moocSummary ? { moocCounts: moocSummary.counts } : {}),
    actions: actionCodes,
  }));
} else if (JSONOUT) {
  console.log(JSON.stringify(state, null, 2));
} else {
  console.log(`monitor: ${status} ok=${consecutiveOk}/${DONE_STREAK} err=${consecutiveError} goal=${goalAchieved} actions=[${actionCodes.join(',')}]`);
  for (const i of issues) console.log(`  [${i.level}] ${i.code}: ${i.message}`);
}
process.exit(hasError ? 1 : hasWarn ? 2 : 0);
