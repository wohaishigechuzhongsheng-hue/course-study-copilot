/** 只读汇总与报告：明确区分媒体结束/已点击 与 平台服务端确认。 */
import fs from 'node:fs';
import path from 'node:path';
import { nowIso, truncate } from './util.mjs';

const LABEL = {
  pending: '待处理', running: '处理中', done: '已完成（本地证据）', error: '出错',
  skipped: '已跳过', 'needs-attention': '需人工处理', 'needs-review': '复审未通过/需处理',
  'waiting-answer': '等外部答案', 'waiting-content': '等外部回复文本',
  filled: '已回填待提交', 'filled-not-submitted': '已回填未提交',
  'review-passed': '读回校验通过（新约束应自动交卷）', 'awaiting-confirmation': '旧状态：已填待恢复交卷', submitted: '已提交',
  'submit-unconfirmed': '交卷结果未确认', 'posted-unverified': '已点击回复但未确认',
};

export function summarize(ws) {
  const state = ws.readState();
  const coursesDoc = ws.courses();
  const titles = new Map((coursesDoc?.courses || []).map((c) => [c.key, c]));
  const courses = [];
  const globalCounts = {};
  for (const [key, cs] of Object.entries(state.courses || {})) {
    const counts = {};
    const tasks = [];
    for (const [id, t] of Object.entries(cs.tasks || {})) {
      counts[t.status || 'unknown'] = (counts[t.status || 'unknown'] || 0) + 1;
      globalCounts[t.status || 'unknown'] = (globalCounts[t.status || 'unknown'] || 0) + 1;
      tasks.push({ id, ...t });
    }
    tasks.sort((a, b) => (a.index ?? 9999) - (b.index ?? 9999) || String(a.title || '').localeCompare(String(b.title || ''), 'zh-CN'));
    courses.push({ key, title: cs.title || titles.get(key)?.title || key, platform: cs.platform || titles.get(key)?.platform || 'unknown', counts, tasks, updatedAt: cs.updatedAt || null });
  }
  const pendingDir = ws.pendingDir;
  const pendingFiles = fs.existsSync(pendingDir) ? fs.readdirSync(pendingDir).filter((f) => f.endsWith('.pending.json')).length : 0;
  const exams = [];
  if (fs.existsSync(ws.examsDir)) {
    for (const f of fs.readdirSync(ws.examsDir).filter((x) => x.endsWith('.exam.json'))) {
      try { const d = JSON.parse(fs.readFileSync(path.join(ws.examsDir, f), 'utf8')); exams.push({ key: d.examKey, title: d.title, status: d.status, reviewFile: d.reviewFile || '', preparedAt: d.preparedAt || null }); } catch { /* ignore */ }
    }
  }
  return {
    generatedAt: nowIso(), workdir: ws.root, tested: false, courses,
    totals: { courses: courses.length, tasks: Object.values(globalCounts).reduce((a, b) => a + b, 0), counts: globalCounts },
    pendingQuestionFiles: pendingFiles, exams,
    coursesJsonPresent: Boolean(coursesDoc), coursesJsonCount: coursesDoc?.courses?.length || 0,
    note: '本适配层未在已登录的 icourse163 会话中实测。done 仅代表本地观察到的证据（如视频 ended/回填校验通过/页面成功文案），不等于平台服务端成绩或进度已确认。',
  };
}

export function renderStatus(summary) {
  const lines = [];
  lines.push(`中国大学 MOOC 适配层 · 状态看板  ${summary.generatedAt}`);
  lines.push(`workdir: ${summary.workdir}`);
  lines.push(`课程: ${summary.totals.courses} · 任务: ${summary.totals.tasks} · 待答题目文件: ${summary.pendingQuestionFiles}`);
  for (const c of summary.courses) {
    lines.push('');
    lines.push(`▶ ${c.title}  [${c.key} · ${c.platform}]`);
    if (!c.tasks.length) { lines.push('  （尚无任务状态，请先 learn/quiz 等）'); continue; }
    const parts = Object.entries(c.counts).map(([k, v]) => `${LABEL[k] || k}=${v}`);
    lines.push('  ' + parts.join(' · '));
    for (const t of c.tasks) {
      const mark = t.status === 'done' ? '✅' : ['error', 'needs-attention', 'needs-review', 'submit-unconfirmed', 'posted-unverified'].includes(t.status) ? '❗' : ['waiting-answer', 'waiting-content', 'awaiting-confirmation'].includes(t.status) ? '⏳' : t.status === 'skipped' ? '⏭️' : '•';
      let extra = '';
      if (t.status === 'running' && t.progress) extra = ` ${t.progress.t}/${t.progress.dur}s`;
      if (t.reason && t.status !== 'done') extra += ` — ${truncate(t.reason, 100)}`;
      lines.push(`  ${mark} [${t.kind || t.kindGuess || '?'}] ${truncate(t.title || t.id, 52)} · ${LABEL[t.status] || t.status}${extra}`);
    }
  }
  if (summary.exams.length) {
    lines.push('');
    lines.push('考试待审：');
    for (const e of summary.exams) lines.push(`  - ${e.title || e.key} · ${e.status}${e.reviewFile ? ' · ' + e.reviewFile : ''}`);
  }
  lines.push('');
  lines.push('说明：' + summary.note);
  return lines.join('\n');
}

function mdCell(v, max = 120) { return truncate(String(v ?? '').replace(/\|/g, '\\|').replace(/\n/g, ' '), max); }

export function renderReport(summary) {
  const l = [];
  l.push('# 中国大学 MOOC 适配层运行报告');
  l.push('');
  l.push(`- 生成时间：${summary.generatedAt}`);
  l.push(`- 运行目录：\`${summary.workdir}\``);
  l.push(`- 状态：**适配层未在已登录会话实测**；以下“已完成”只表示本地采集到的证据，不代表平台服务端已确认进度、成绩或发帖结果。`);
  l.push('');
  l.push('## 总览');
  l.push('');
  l.push('| 课程数 | 任务数 | 待答题目文件 |');
  l.push('|---:|---:|---:|');
  l.push(`| ${summary.totals.courses} | ${summary.totals.tasks} | ${summary.pendingQuestionFiles} |`);
  l.push('');
  if (summary.totals.tasks) {
    l.push('| 状态 | 数量 |');
    l.push('|---|---:|');
    for (const [k, v] of Object.entries(summary.totals.counts)) l.push(`| ${LABEL[k] || k} (\`${k}\`) | ${v} |`);
    l.push('');
  }
  for (const c of summary.courses) {
    l.push(`## ${c.title}`);
    l.push('');
    l.push(`- 课程键：\`${c.key}\` · 平台：${c.platform} · 最近更新：${c.updatedAt || '—'}`);
    l.push('');
    if (!c.tasks.length) { l.push('尚无任务记录。'); l.push(''); continue; }
    l.push('| 类型 | 标题 | 状态 | 证据 / 原因 / 文件 |');
    l.push('|---|---|---|---|');
    for (const t of c.tasks) {
      const bits = [];
      if (t.reason) bits.push(t.reason);
      if (t.evidence) bits.push(typeof t.evidence === 'string' ? t.evidence : JSON.stringify(t.evidence));
      if (t.pendingFile) bits.push('题目:' + t.pendingFile);
      if (t.answersFile) bits.push('答案:' + t.answersFile);
      if (t.reviewFile) bits.push('待审:' + t.reviewFile);
      if (t.homeworkFile) bits.push('作业:' + t.homeworkFile);
      if (t.inventoryFile) bits.push('讨论:' + t.inventoryFile);
      l.push(`| ${mdCell(t.kind || t.kindGuess || '?', 20)} | ${mdCell(t.title || t.id, 70)} | ${LABEL[t.status] || t.status} | ${mdCell(bits.join('；') || '—', 180)} |`);
    }
    l.push('');
  }
  if (summary.exams.length) {
    l.push('## 考试待审');
    l.push('');
    l.push('| 考试 | 状态 | 待审文件 | 准备时间 |');
    l.push('|---|---|---|---|');
    for (const e of summary.exams) l.push(`| ${mdCell(e.title || e.key, 70)} | ${e.status} | ${mdCell(e.reviewFile, 140)} | ${e.preparedAt || '—'} |`);
    l.push('');
  }
  l.push('## 证据口径');
  l.push('');
  l.push('- 视频：`done` 证据是媒体元素 `ended` 且 `playbackRate === 1`；未独立核对平台服务端进度，`uiDone` 只是页面文案启发式。');
  l.push('- 测验/作业客观题：仅采用外部答案文件；缺答案、题型不明、校验失败均停在等待/需处理，不提交。提交成功依赖页面成功/成绩文案启发式。');
  l.push('- 讨论：只对出现明确计分证据的主题使用外部原文回复；`posted-unverified` 表示已点击发表但未确认，不自动重试。');
  l.push('- 考试（2026-12-21 新约束）：不再人工审核；回填并逐题读回校验通过后直接自动交卷并记 `submitted`。`review-passed` 表示校验通过但尚未完成交卷（应恢复运行 `exam --submit`）；`needs-review` 表示读回不一致，拒绝交卷。模型层须在交卷前独立复审整卷。');
  l.push('- 单元作业/学生互评：仅发现与状态登记；主观作答、互评打分/评语不自动生成。');
  l.push('');
  return l.join('\n');
}

export function writeReport(ws) {
  const summary = summarize(ws);
  const file = ws.reportPath();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  fs.writeFileSync(file, renderReport(summary), 'utf8');
  ws.audit('report.written', { file });
  return { file, summary };
}
