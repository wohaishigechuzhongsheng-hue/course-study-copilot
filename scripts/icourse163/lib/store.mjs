/**
 * workdir 数据层：courses.json、state.json、审计日志、待答题/答案/考试文件路径。
 * 状态文件采用同步原子替换，避免并发 worker 在同一进程里互相覆盖。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  UserError, ensureDir, readJson, writeJson, appendJsonl, nowIso, pidAlive, stableKey,
} from './util.mjs';

const safeName = (s) => String(s).replace(/[^A-Za-z0-9._-]/g, '_').slice(0, 100);

export class Workspace {
  constructor(root) {
    this.root = path.resolve(root);
    this.coursesFile = path.join(this.root, 'courses.json');
    this.stateFile = path.join(this.root, 'state.json');
    this.eventsFile = path.join(this.root, 'events.jsonl');
    this.logFile = path.join(this.root, 'icourse163.log');
    this.pendingDir = path.join(this.root, 'pending-questions');
    this.answersDir = path.join(this.root, 'answers');
    this.quizzesDir = path.join(this.root, 'quizzes');
    this.examsDir = path.join(this.root, 'exams');
    this.homeworkDir = path.join(this.root, 'homework');
    this.discussionsDir = path.join(this.root, 'discussions');
    this.confirmDir = path.join(this.root, 'confirm');
    this.questionBankFile = path.join(this.root, 'question-bank.json');
  }

  ensure() { ensureDir(this.root); return this; }
  courses() { return readJson(this.coursesFile, null); }
  hasCourses() { return fs.existsSync(this.coursesFile); }
  saveCourses(courses, meta = {}) {
    return writeJson(this.coursesFile, { schema: 1, scannedAt: nowIso(), ...meta, courses });
  }

  readState() {
    return readJson(this.stateFile, { schema: 1, createdAt: nowIso(), updatedAt: null, courses: {} });
  }
  writeState(state) {
    state.updatedAt = nowIso();
    return writeJson(this.stateFile, state);
  }
  courseState(courseKey, seed = {}) {
    const state = this.readState();
    if (!state.courses[courseKey]) state.courses[courseKey] = { key: courseKey, tasks: {}, ...seed };
    else Object.assign(state.courses[courseKey], Object.fromEntries(Object.entries(seed).filter(([, v]) => v !== undefined)));
    return state;
  }
  ensureCourse(courseKey, seed = {}) {
    const state = this.courseState(courseKey, seed);
    this.writeState(state);
    return state.courses[courseKey];
  }
  updateCourse(courseKey, patch = {}, seed = {}) {
    const state = this.courseState(courseKey, seed);
    Object.assign(state.courses[courseKey], patch, { updatedAt: nowIso() });
    this.writeState(state);
    return state.courses[courseKey];
  }
  getTask(courseKey, taskId) {
    return this.readState().courses[courseKey]?.tasks?.[taskId] || null;
  }
  updateTask(courseKey, taskId, patch = {}, seed = {}) {
    const state = this.courseState(courseKey, seed);
    const old = state.courses[courseKey].tasks[taskId] || {};
    const next = { ...old, ...patch, updatedAt: nowIso() };
    if (patch.status && patch.status !== old.status) next.statusHistory = [...(old.statusHistory || []), { status: patch.status, at: next.updatedAt }].slice(-20);
    state.courses[courseKey].tasks[taskId] = next;
    this.writeState(state);
    return next;
  }

  pendingQuestionsPath(key) { return path.join(this.pendingDir, `${safeName(key)}.pending.json`); }
  unsolvedQuestionsPath(key) { return path.join(this.pendingDir, `${safeName(key)}.unsolved.json`); }
  batchUnsolvedPath() { return path.join(this.pendingDir, 'batch-unsolved.json'); }
  batchAnswersPath() { return path.join(this.answersDir, 'batch-answers.json'); }
  questionBankPath() { return this.questionBankFile; }
  answersPath(key) { return path.join(this.answersDir, `${safeName(key)}.answers.json`); }
  quizResultPath(key) { return path.join(this.quizzesDir, `${safeName(key)}.result.json`); }
  examPath(key) { return path.join(this.examsDir, `${safeName(key)}.exam.json`); }
  examAnswersPath(key) { return path.join(this.answersDir, `exam-${safeName(key)}.answers.json`); }
  examConfirmPath(key) { return path.join(this.confirmDir, `${safeName(key)}.confirm`); }
  homeworkPath(key) { return path.join(this.homeworkDir, `${safeName(key)}.json`); }
  discussionInventoryPath(courseKey) { return path.join(this.discussionsDir, `${safeName(courseKey)}.topics.json`); }
  reportPath() { return path.join(this.root, 'REPORT.md'); }

  audit(action, details = {}) {
    try {
      appendJsonl(this.eventsFile, { ts: nowIso(), pid: process.pid, action, ...details });
    } catch { /* 审计失败不打断主流程 */ }
  }

  log(...args) {
    const stamp = new Date().toLocaleTimeString('zh-CN', { hour12: false });
    const line = `[${stamp}] ${args.join(' ')}`;
    console.log(line);
    try {
      ensureDir(this.root);
      fs.appendFileSync(this.logFile, line + '\n', 'utf8');
    } catch { /* 日志是辅助信息 */ }
  }

  /** 同一 workdir 同时只允许一个写命令；死进程留下的锁自动清理。 */
  acquireLock(command) {
    ensureDir(this.root);
    const lock = path.join(this.root, '.icourse163.lock');
    for (let attempt = 0; attempt < 2; attempt += 1) {
      try {
        const fd = fs.openSync(lock, 'wx');
        fs.writeFileSync(fd, JSON.stringify({ pid: process.pid, command, startedAt: nowIso() }), 'utf8');
        fs.closeSync(fd);
        let released = false;
        const release = () => {
          if (released) return;
          released = true;
          try {
            const held = JSON.parse(fs.readFileSync(lock, 'utf8'));
            if (held.pid === process.pid) fs.rmSync(lock, { force: true });
          } catch { /* ignore */ }
        };
        process.once('exit', release);
        return release;
      } catch (err) {
        if (err?.code !== 'EEXIST') throw err;
        let held = null;
        try { held = JSON.parse(fs.readFileSync(lock, 'utf8')); } catch { /* 损坏锁 */ }
        if (held && pidAlive(held.pid)) {
          throw new UserError(`workdir 正被另一个进程使用（pid=${held.pid}, command=${held.command || '?'}, since=${held.startedAt || '?'}）。请等它结束或确认后清理 ${lock}。`, 'WORKDIR_LOCKED');
        }
        try { fs.rmSync(lock, { force: true }); } catch { /* ignore */ }
      }
    }
    throw new UserError(`无法获取 workdir 锁：${lock}`);
  }
}

/** 按 key / courseId / 标题片段 / 序号（从 1 起）选课；只有一门课时可省略。 */
export function resolveCourse(coursesDoc, selector) {
  const courses = coursesDoc?.courses || [];
  if (!courses.length) throw new UserError('courses.json 里没有课程；请先运行 scan。');
  if (!selector) {
    if (courses.length === 1) return courses[0];
    throw new UserError(`共有 ${courses.length} 门课，请用 --course 指定 key、courseId、序号或标题片段。`);
  }
  const s = String(selector).trim();
  const exact = courses.find((c) => c.key === s || c.courseId === s || c.slug === s);
  if (exact) return exact;
  if (/^\d+$/.test(s)) {
    const idx = Number(s) - 1;
    if (idx >= 0 && idx < courses.length) return courses[idx];
  }
  const ci = s.toLowerCase();
  const matches = courses.filter((c) => String(c.title || '').toLowerCase().includes(ci) || String(c.learnUrl || '').toLowerCase().includes(ci));
  if (matches.length === 1) return matches[0];
  if (matches.length > 1) throw new UserError(`--course "${selector}" 匹配到 ${matches.length} 门课，请写得更具体或使用 key。`);
  throw new UserError(`找不到课程 "${selector}"。可用：${courses.map((c, i) => `${i + 1}.${c.key} ${c.title}`).join('；')}`);
}

export function taskKeyFor(courseKey, item, occurrence = 0) {
  return stableKey('task', courseKey, item.href || item.text || item.title || '', occurrence);
}

export function courseKeyFor({ platform, slug, tid }) {
  return `${safeName(platform || 'mooc')}-${safeName(slug)}${tid ? '-' + safeName(tid) : ''}`;
}
