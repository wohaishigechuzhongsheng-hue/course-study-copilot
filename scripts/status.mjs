#!/usr/bin/env node
/**
 * 实时看板：逐课程统计完成情况、异常清单、实测速率
 * 用法：node status.mjs [--workdir <dir>]
 */
import fs from 'node:fs';
import path from 'node:path';

const argv = process.argv.slice(2);
// 同时接受 --name 与 -name 两种写法
const argOf = (n, d) => {
  const alt = n.startsWith('--') ? n.slice(1) : `-${n}`;
  const i = argv.findIndex((a) => a === n || a === alt);
  return i >= 0 && argv[i + 1] ? argv[i + 1] : d;
};
const WORKDIR = argOf('--workdir', process.env.ZHS_WORKDIR || path.join(process.cwd(), '.zhs'));

const cfgFile = path.join(WORKDIR, 'courses.json');
if (!fs.existsSync(cfgFile)) { console.error(`缺少 ${cfgFile}`); process.exit(2); }
const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));
const logFile = path.join(WORKDIR, 'runner.log');

let total = 0, done = 0;
const problems = [];
console.log(`workdir: ${WORKDIR}`);

for (const c of cfg.courses) {
  const f = path.join(WORKDIR, `state-${c.key}.json`);
  const state = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
  const entries = Object.entries(state);
  const by = (s) => entries.filter(([, v]) => v.status === s);
  total += entries.length;
  done += by('done').length;
  const parts = ['done', 'partial', 'needs-attention', 'error', 'working', 'no-resources']
    .map((s) => `${s}=${by(s).length}`).join('  ');
  console.log(`\n[${c.name}] 记录 ${entries.length} 个知识点\n  ${parts}`);
  by('working').forEach(([, v]) => console.log(`    处理中: ${v.title}`));
  by('needs-attention').forEach(([, v]) => {
    problems.push(`[${c.name}] ${v.title} —— 弹题需人工`);
    console.log(`    ⚠️  弹题: ${v.title} :: ${JSON.stringify(v.question || '').slice(0, 120)}`);
  });
  by('error').forEach(([, v]) => {
    problems.push(`[${c.name}] ${v.title} —— ${(v.error || '').slice(0, 60)}`);
    console.log(`    ❌ 异常: ${v.title} :: ${(v.error || '').slice(0, 120)}`);
  });
  by('partial').forEach(([, v]) => console.log(`    ◐ 未达标: ${v.title} (${v.progress ?? '-'}%)`));
}

console.log(`\n=== 合计：完成 ${done} / 已记录 ${total} ===`);
if (problems.length) { console.log('待人工处理：'); problems.forEach((p) => console.log('  - ' + p)); }

if (fs.existsSync(logFile)) {
  const lines = fs.readFileSync(logFile, 'utf8').split('\n');
  const stamps = lines.map((l) => l.match(/^\[([\d\-T:.Z]+)\].*-> done/)).filter(Boolean).map((m) => Date.parse(m[1]));
  if (stamps.length >= 3) {
    const per = (stamps[stamps.length - 1] - stamps[0]) / 60000 / (stamps.length - 1);
    console.log(`实测均值 ${per.toFixed(2)} 分钟/知识点`);
  }
  console.log('--- runner.log 尾部 ---');
  lines.slice(-6).forEach((l) => l.trim() && console.log('  ' + l));
}
