#!/usr/bin/env node
/**
 * 生成推进报告（Markdown），写入 <workdir>/REPORT.md
 * 用法：node report.mjs [--workdir <dir>]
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
if (!fs.existsSync(cfgFile)) { console.error('缺少 courses.json'); process.exit(2); }
const cfg = JSON.parse(fs.readFileSync(cfgFile, 'utf8'));

// 报告里的播放比例必须是**本轮实际**参数，不能硬编码 97%——
// runner.mjs 每轮会把真实参数写进 run-config.json，这里读回来。
let runCfg = null;
try {
  const f = path.join(WORKDIR, 'run-config.json');
  if (fs.existsSync(f)) runCfg = JSON.parse(fs.readFileSync(f, 'utf8'));
} catch { /* 配置损坏不影响报告生成，退回默认文案 */ }
const fracNum = runCfg && Number.isFinite(Number(runCfg.targetFraction)) ? Number(runCfg.targetFraction) : null;
const fracText = fracNum == null
  ? 'TARGET_FRACTION（默认 97%）'
  : `${Math.round(fracNum * 100)}%（TARGET_FRACTION=${fracNum}）`;

const segSeconds = (s) => {
  if (!s) return 0;
  const m = String(s).match(/(\d+):(\d+)(?::(\d+))?\s*[-–~]\s*(\d+):(\d+)(?::(\d+))?/);
  if (!m) return 0;
  const toS = (a, b, c) => (c != null && c !== '' ? +a * 3600 + +b * 60 + +c : +a * 60 + +b);
  return Math.max(0, toS(m[4], m[5], m[6]) - toS(m[1], m[2], m[3]));
};

const out = [];
out.push('# 智慧树课程学习进度推进报告');
out.push('');
out.push(`生成时间：${new Date().toLocaleString('zh-CN', { timeZone: 'Asia/Shanghai' })}`);
out.push('');

let gTotal = 0, gDone = 0, gWatched = 0;
for (const c of cfg.courses) {
  const f = path.join(WORKDIR, `state-${c.key}.json`);
  const state = fs.existsSync(f) ? JSON.parse(fs.readFileSync(f, 'utf8')) : {};
  const entries = Object.entries(state);
  const by = (s) => entries.filter(([, v]) => v.status === s);
  const done = by('done');
  const noRes = by('no-resources');
  const problems = entries.filter(([, v]) => ['needs-attention', 'error', 'partial'].includes(v.status));
  const working = by('working');
  const watched = entries.reduce((sum, [, v]) => sum + (v.status === 'done' ? segSeconds(v.segment) : 0), 0);
  gTotal += entries.length; gDone += done.length; gWatched += watched;

  out.push(`## ${c.name}`);
  out.push('');
  out.push(`- 课程 ID：\`${c.courseId}\` / catalog \`${c.catalogId}\``);
  out.push(`- 知识点（已记录）：**${entries.length}**`);
  out.push(`- 已完成（服务端确认 100%）：**${done.length}**`);
  out.push(`- 无必学资源：**${noRes.length}**`);
  out.push(`- 进行中：**${working.length}**`);
  out.push(`- 待处理/异常：**${problems.length}**`);
  out.push(`- 累计观看视频片段：**${(watched / 3600).toFixed(2)} 小时**（1.0x 正常速度）`);
  out.push('');
  if (problems.length) {
    out.push('| 知识点 | 状态 | 进度 | 说明 |');
    out.push('| --- | --- | --- | --- |');
    problems.forEach(([, v]) => {
      const note = v.question ? `弹题：${JSON.stringify(v.question).slice(0, 80)}` : (v.error || '').slice(0, 80);
      out.push(`| ${v.title} | ${v.status} | ${v.progress ?? '-'}% | ${note} |`);
    });
    out.push('');
  }
  out.push('<details><summary>已完成明细</summary>');
  out.push('');
  out.push('| # | 知识点 | 划选片段 | 服务端进度 | 完成时间 |');
  out.push('| --- | --- | --- | --- | --- |');
  done.forEach(([, v], i) => out.push(`| ${i + 1} | ${v.title} | ${v.segment || '-'} | ${v.progress ?? 100}% | ${(v.finishedAt || '').slice(0, 19).replace('T', ' ')} |`));
  out.push('');
  out.push('</details>');
  out.push('');
}

out.splice(4, 0,
  '## 总览', '',
  `- 知识点合计：**${gTotal}**`,
  `- 已完成：**${gDone}**${gTotal ? `（${((gDone / gTotal) * 100).toFixed(1)}%）` : ''}`,
  `- 累计观看：**${(gWatched / 3600).toFixed(2)} 小时**（全程 1.0x）`, '');

out.push('## 合规说明');
out.push('');
out.push(`- 视频一律 **1.0x 正常速度**播放到划选片段 ${fracText}（平台计分门槛 80%），未倍速、未跳播`);
out.push('- 图文资源按平台规则「点击预览完即视为 100%」逐个点开；选学资源不计分，已跳过');
out.push('- 每个知识点完成后均回到课程面板读取**服务端真实进度**复核，未达标者留待下一轮补跑');
out.push('- **未代答任何掌握度练习与单元测试**；检测到弹题即记录并跳过');

const md = out.join('\n');
fs.writeFileSync(path.join(WORKDIR, 'REPORT.md'), md);
console.log(md.split('\n').slice(0, 24).join('\n'));
console.log(`\n...(完整报告已写入 ${path.join(WORKDIR, 'REPORT.md')})`);
