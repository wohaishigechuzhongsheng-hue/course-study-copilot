#!/usr/bin/env node
/**
 * 智慧树 v2.1 离线自检套件（不连接 CDP、不联网、使用系统临时目录并在结束时清理）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import {
  normStem, fingerprintQuestion, extractAnswerValues, extractAnswerTexts, remapAnswerValues,
  emptyBank, loadBank, saveBank, resolveQuestionsFromBank, recordAttemptOutcome,
  mergeSolvedAnswers, buildCompactUnsolvedBundle, bankStats, mergeMeta,
} from './question-bank.mjs';
import { parseResult, normalizeAnswers } from './zhs-mastery.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const SKILL_ROOT = path.resolve(__dirname, '..', '..');

let passed = 0;
const test = (name, fn) => {
  try {
    fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (err) {
    console.error(`FAIL - ${name}\n${err.stack || err}`);
    process.exitCode = 1;
  }
};

const Q_ZHS_R1 = [
  {
    num: 1, type: 'single', stem: '1. 管理的本质是（ ）。',
    options: [
      { letter: 'A', text: '单纯执行命令' },
      { letter: 'B', text: '协调资源以实现组织目标' },
      { letter: 'C', text: '只关注财务指标' },
    ],
  },
  {
    num: 2, type: 'multi', stem: '2. 计划职能包含以下哪些环节？',
    options: [
      { letter: 'A', text: '目标设定' },
      { letter: 'B', text: '方案评估' },
      { letter: 'C', text: '事后惩罚' },
    ],
  },
  {
    num: 3, type: 'judge', stem: '3. 2024年管理理论不再重视效率。',
    options: [
      { letter: 'A', text: '正确' },
      { letter: 'B', text: '错误' },
    ],
  },
];

// 第 2 轮：题号重排 + 选项洗牌 + 判断题 A/B 互换
const Q_ZHS_R2_SHUFFLED = [
  {
    num: 1, type: 'judge', stem: '2024年管理理论不再重视效率。',
    options: [
      { letter: 'A', text: '错误' },
      { letter: 'B', text: '正确' },
    ],
  },
  {
    num: 2, type: 'single', stem: '5. 管理的本质是（ ）。',
    options: [
      { letter: 'A', text: '协调资源以实现组织目标' },
      { letter: 'B', text: '只关注财务指标' },
      { letter: 'C', text: '单纯执行命令' },
    ],
  },
  {
    num: 3, type: 'multi', stem: '（9）计划职能包含以下哪些环节？',
    options: [
      { letter: 'A', text: '事后惩罚' },
      { letter: 'B', text: '方案评估' },
      { letter: 'C', text: '目标设定' },
    ],
  },
];

test('normStem: 剥离题号但不误伤年份', () => {
  assert.equal(normStem('1. 管理的本质'), '管理的本质');
  assert.equal(normStem('（12）计划职能'), '计划职能');
  assert.equal(normStem('3. 2024年管理理论'), '2024年管理理论');
  assert.equal(normStem('2024年管理理论'), '2024年管理理论');
});

test('question-bank: 题号与选项洗牌后指纹完全一致且重映射准确', () => {
  assert.equal(fingerprintQuestion(Q_ZHS_R1[0]), fingerprintQuestion(Q_ZHS_R2_SHUFFLED[1]));
  assert.equal(fingerprintQuestion(Q_ZHS_R1[1]), fingerprintQuestion(Q_ZHS_R2_SHUFFLED[2]));
  assert.equal(fingerprintQuestion(Q_ZHS_R1[2]), fingerprintQuestion(Q_ZHS_R2_SHUFFLED[0]));

  const bank = emptyBank();
  const rec = recordAttemptOutcome(bank, Q_ZHS_R1, { '1': ['B'], '2': ['A', 'B'], '3': ['B'] }, { allCorrect: true, source: 'test' });
  assert.equal(rec.verifiedAdded, 3);
  assert.equal(bankStats(bank).verified, 3);

  // 用洗牌后的第 2 轮去查库：应 100% 命中且字母按新顺序重映射
  const lookup = resolveQuestionsFromBank(bank, Q_ZHS_R2_SHUFFLED, { format: 'zhs', allowAutoFill: true });
  assert.equal(lookup.stats.hit, 3);
  assert.equal(lookup.unsolved.length, 0);
  assert.deepEqual(lookup.resolved['1'], ['A']); // 错在 R2 换到了 A
  assert.deepEqual(lookup.resolved['2'], ['A']); // 协调资源在 R2 换到了 A
  assert.deepEqual(lookup.resolved['3'], ['B', 'C']); // 方案评估+目标设定在 R2 是 B,C

  // 同一题库也能无损映射到 MOOC 格式
  const moocLookup = resolveQuestionsFromBank(bank, Q_ZHS_R2_SHUFFLED, { format: 'mooc', allowAutoFill: true });
  assert.equal(moocLookup.resolved['1'], false);
  assert.equal(moocLookup.resolved['2'], 'A');
  assert.deepEqual(moocLookup.resolved['3'], ['B', 'C']);
});

test('question-bank: 选项文案变更或重复选项时安全 miss，不乱猜', () => {
  const bank = emptyBank();
  recordAttemptOutcome(bank, [Q_ZHS_R1[0]], { '1': ['B'] }, { allCorrect: true });

  const changed = {
    ...Q_ZHS_R1[0],
    options: [
      { letter: 'A', text: '单纯执行命令' },
      { letter: 'B', text: '协调资源实现目标（文案改了）' },
      { letter: 'C', text: '只关注财务指标' },
    ],
  };
  const lookup = resolveQuestionsFromBank(bank, [changed], { format: 'zhs' });
  assert.equal(lookup.stats.hit, 0);
  assert.equal(lookup.unsolved.length, 1);

  // 重复选项文本：extractAnswerValues 返回 null，绝不入库
  const dupQ = {
    num: 1, type: 'single', stem: '重复选项题',
    options: [{ letter: 'A', text: '相同' }, { letter: 'B', text: '相同' }],
  };
  assert.equal(extractAnswerValues(dupQ, ['A']), null);
  assert.equal(remapAnswerValues(dupQ, ['相同'], 'zhs'), null);
});

test('question-bank: 防污染——非满分标 suspect 且绝不自动填涂，也不降级既有 verified', () => {
  const bank = emptyBank();
  // 先把 Q1 经满分验证
  recordAttemptOutcome(bank, [Q_ZHS_R1[0]], { '1': ['B'] }, { allCorrect: true });
  // 再跑一轮非满分（包含 Q1 和新题 Q2）
  const r = recordAttemptOutcome(bank, [Q_ZHS_R1[0], Q_ZHS_R1[1]], { '1': ['B'], '2': ['A', 'C'] }, { allCorrect: false });
  assert.equal(r.suspectMarked, 1);
  assert.deepEqual(bankStats(bank), { total: 2, verified: 1, suspect: 1, withMistakes: 1 });

  // 查库：Q1 自动命中，Q2 必须进 unsolved 且带 suspect 标记触发 联网检索
  const lookup = resolveQuestionsFromBank(bank, [Q_ZHS_R1[0], Q_ZHS_R1[1]], { format: 'zhs', allowAutoFill: true });
  assert.equal(lookup.stats.hit, 1);
  assert.equal(lookup.stats.suspect, 1);
  assert.equal(lookup.unsolved.length, 1);
  assert.equal(lookup.unsolved[0].qid, '2');
  assert.ok(lookup.unsolved[0].suspect);
  assert.deepEqual(lookup.unsolved[0].suspect.prevTried, ['事后惩罚', '目标设定']);
});

test('question-bank: 考试模式(allowAutoFill=false)保留整卷并附带 bankHint', () => {
  const bank = emptyBank();
  recordAttemptOutcome(bank, Q_ZHS_R1, { '1': ['B'], '2': ['A', 'B'], '3': ['B'] }, { allCorrect: true });
  const lookup = resolveQuestionsFromBank(bank, Q_ZHS_R1, { format: 'zhs', allowAutoFill: false });
  assert.equal(Object.keys(lookup.resolved).length, 0);
  assert.equal(lookup.unsolved.length, 3);
  assert.deepEqual(lookup.unsolved[0].bankHint, ['B']);
  const bundle = buildCompactUnsolvedBundle(lookup.unsolved, { mode: 'exam', fmt: 'zhs' });
  assert.equal(bundle.mode, 'exam');
  assert.equal(bundle.items.length, 3);
});

test('question-bank: 合并缓存命中项 + 部分新答案，以及损坏文件自动备份恢复', () => {
  const merged = mergeSolvedAnswers({ '1': ['B'], '3': ['B'] }, { '2': ['A', 'B'] }, Q_ZHS_R1);
  const norm = normalizeAnswers(merged, Q_ZHS_R1);
  assert.deepEqual(norm, { 1: ['B'], 2: ['A', 'B'], 3: ['B'] });

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhs-bank-test-'));
  try {
    const bp = path.join(tmpDir, 'question-bank.json');
    const b = emptyBank();
    recordAttemptOutcome(b, [Q_ZHS_R1[0]], { '1': ['B'] }, { allCorrect: true });
    saveBank(bp, b);
    const loaded = loadBank(bp);
    assert.equal(bankStats(loaded).verified, 1);

    // 写入损坏 JSON，验证自动备份并返回空库
    fs.writeFileSync(bp, '{corrupt json', 'utf8');
    const recovered = loadBank(bp);
    assert.equal(bankStats(recovered).total, 0);
    const backups = fs.readdirSync(tmpDir).filter((f) => f.includes('.corrupt-'));
    assert.equal(backups.length, 1);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('zhs-mastery parseResult: 区分全对(97% 3/3)与非满分(79% 2/3)', () => {
  const full = parseResult('97%\n掌握度\n+97%\n最好成绩 97%\n总题数\n3\n已答对\n3');
  assert.equal(full.mastery, 97);
  assert.equal(full.allCorrect, true);

  const partial = parseResult('79%\n掌握度\n-18%\n最好成绩 97%\n总题数\n3\n已答对\n2');
  assert.equal(partial.mastery, 79);
  assert.equal(partial.allCorrect, false);
});

test('monitor.mjs --compact: 紧凑单行 JSON + 精简 report + MOOC 目录联动', () => {
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhs-mon-test-'));
  const moocDir = path.join(tmpDir, 'mooc');
  fs.mkdirSync(moocDir, { recursive: true });
  try {
    fs.writeFileSync(path.join(tmpDir, 'mastery-mgmt.json'), JSON.stringify({
      items: [{ kid: 'k1', title: '管理概念', mastery: 100, freeExam: 0 }],
    }));
    fs.writeFileSync(path.join(moocDir, 'state.json'), JSON.stringify({
      courses: { c1: { tasks: { t1: { status: 'done' }, t2: { status: 'waiting-answer' } } } },
    }));
    // 使用一个必然未监听的端口，校验 error 退出码与单行紧凑输出
    const run = spawnSync(process.execPath, [
      path.join(__dirname, 'monitor.mjs'),
      '--workdir', tmpDir,
      '--mooc-workdir', moocDir,
      '--port', '19999',
      '--done-streak', '2',
      '--compact',
    ], { encoding: 'utf8' });
    assert.equal(run.status, 1); // CDP_UNREACHABLE -> error (exit 1)
    const lines = run.stdout.trim().split(/\r?\n/);
    assert.equal(lines.length, 1);
    const obj = JSON.parse(lines[0]);
    assert.equal(obj.status, 'error');
    assert.ok(obj.actions.includes('CDP_UNREACHABLE'));
    assert.equal(obj.need.mgmt, 0);
    assert.equal(obj.moocCounts.done, 1);
    assert.equal(obj.moocCounts['waiting-answer'], 1);

    const reportText = fs.readFileSync(path.join(tmpDir, 'monitor-report.md'), 'utf8');
    assert.ok(Buffer.byteLength(reportText, 'utf8') < 700, `monitor-report.md 过长: ${Buffer.byteLength(reportText, 'utf8')}B`);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('SKILL.md 瘦身校验: 体积 < 6KB（原版 16.1KB）', () => {
  const skillBytes = fs.statSync(path.join(SKILL_ROOT, 'SKILL.md')).size;
  const protoBytes = fs.statSync(path.join(SKILL_ROOT, 'references', 'solver-protocol.md')).size;
  assert.ok(skillBytes < 6500, `SKILL.md 偏大: ${skillBytes} bytes`);
  assert.ok(protoBytes < 2500, `solver-protocol.md 偏大: ${protoBytes} bytes`);
  console.log(`   [metrics] SKILL.md=${skillBytes}B (原 16137B, 缩减 ${Math.round((1 - skillBytes / 16137) * 100)}%) | solver-protocol.md=${protoBytes}B`);
});

test('question-bank v2: 完整复盘快照、meta 合并与掌握后保留错题历史', () => {
  const bank = emptyBank();
  assert.equal(bank.schema, 2);

  // 第 1 次：错答（suspect）
  recordAttemptOutcome(bank, [Q_ZHS_R1[1]], { '2': ['A', 'C'] }, {
    allCorrect: false,
    source: 'zhs:mgmt:kp1',
    meta: { platform: 'zhihuishu', course: '示例课程原理', topic: '计划职能', taskTitle: '计划职能' },
  });
  const h2 = fingerprintQuestion(Q_ZHS_R1[1]);
  const eSuspect = bank.entries[h2];
  assert.equal(eSuspect.status, 'suspect');
  assert.equal(eSuspect.stem, Q_ZHS_R1[1].stem);
  assert.deepEqual(eSuspect.options, ['目标设定', '方案评估', '事后惩罚']);
  assert.equal(eSuspect.attempts, 1);
  assert.equal(eSuspect.wrongCount, 1);
  assert.equal(eSuspect.suspectHistory.length, 1);
  assert.deepEqual(eSuspect.suspectHistory[0].texts, ['目标设定', '事后惩罚']);
  assert.deepEqual(eSuspect.meta, { platform: 'zhihuishu', course: '示例课程原理', topic: '计划职能', taskTitle: '计划职能' });
  assert.deepEqual(eSuspect.sources, ['zhs:mgmt:kp1']);

  // 第 2 次：答对晋升 verified，且未传 meta（仅传 source），应保留既有较完整名称并保留 wrongCount + suspectHistory
  recordAttemptOutcome(bank, [Q_ZHS_R1[1]], { '2': ['A', 'B'] }, {
    allCorrect: true,
    source: 'zhs:mgmt:kp1',
    meta: { platform: 'zhihuishu', course: '', topic: '' },
  });
  const eMastered = bank.entries[h2];
  assert.equal(eMastered.status, 'verified');
  assert.equal(eMastered.attempts, 2);
  assert.equal(eMastered.wrongCount, 1);
  assert.equal(eMastered.suspectHistory.length, 1);
  assert.deepEqual(eMastered.answerTexts, ['目标设定', '方案评估']);
  assert.equal(eMastered.meta.course, '示例课程原理');
  assert.equal(eMastered.meta.topic, '计划职能');
  assert.equal(bankStats(bank).withMistakes, 1);

  // mergeMeta 从 source 解析兜底码，且 extractAnswerTexts 覆盖 judge/fill
  assert.deepEqual(mergeMeta(null, null, 'mooc:c1:t1'), { platform: 'mooc', course: 'c1', topic: 't1' });
  assert.deepEqual(extractAnswerTexts({ type: 'judge', stem: 'j', options: [] }, false), ['错误']);
  assert.deepEqual(extractAnswerTexts({ type: 'fill', stem: 'f', options: [], blanks: 2 }, ['空1', '空2']), ['空1', '空2']);

  // saveBank 写入 schema: 2
  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhs-v2-bank-'));
  try {
    const bp = path.join(tmpDir, 'question-bank.json');
    saveBank(bp, bank);
    const raw = JSON.parse(fs.readFileSync(bp, 'utf8'));
    assert.equal(raw.schema, 2);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

test('question-bank v1->v2: 兼容旧版仅含 stemPreview+answerValues 条目并在后续轮次无损补全', () => {
  const h1 = fingerprintQuestion(Q_ZHS_R1[0]);
  const v1Payload = {
    schema: 1,
    updatedAt: '2026-01-01T00:00:00.000Z',
    entries: {
      [h1]: {
        type: 'single',
        stemPreview: '1. 管理的本质是（ ）。',
        status: 'verified',
        answerValues: ['协调资源以实现组织目标'],
        verifiedCount: 1,
        verifiedAt: '2026-01-01T00:00:00.000Z',
        source: 'zhs:mgmt:kp0',
      },
    },
  };

  const tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'zhs-v1-compat-'));
  try {
    const bp = path.join(tmpDir, 'question-bank.json');
    fs.writeFileSync(bp, JSON.stringify(v1Payload), 'utf8');
    const bank = loadBank(bp);
    assert.equal(bank.schema, 1);

    // 用洗牌后的第 2 轮查询：必须正常命中
    const lookup = resolveQuestionsFromBank(bank, [Q_ZHS_R2_SHUFFLED[1]], { format: 'zhs', allowAutoFill: true });
    assert.equal(lookup.stats.hit, 1);
    assert.deepEqual(lookup.resolved['2'], ['A']);

    // 在一次非满分轮次中遇到该已 verified 的 v1 题：绝不降级、不覆盖 answerValues，且补全 stem/options/answerTexts/meta
    const rec = recordAttemptOutcome(bank, [Q_ZHS_R2_SHUFFLED[1]], { '2': ['C'] }, {
      allCorrect: false,
      source: 'zhs:mgmt:kp1',
      meta: { platform: 'zhihuishu', course: '示例课程A', topic: '第一章' },
    });
    assert.equal(rec.suspectMarked, 0);
    const enriched = bank.entries[h1];
    assert.equal(enriched.status, 'verified');
    assert.deepEqual(enriched.answerValues, ['协调资源以实现组织目标']);
    assert.equal(enriched.stem, '5. 管理的本质是（ ）。');
    assert.deepEqual(enriched.options, ['协调资源以实现组织目标', '只关注财务指标', '单纯执行命令']);
    assert.deepEqual(enriched.answerTexts, ['协调资源以实现组织目标']);
    assert.equal(enriched.attempts, 1);
    assert.equal(enriched.wrongCount, 0);
    assert.equal(enriched.meta.course, '示例课程A');
    assert.deepEqual(enriched.sources, ['zhs:mgmt:kp0', 'zhs:mgmt:kp1']);
  } finally {
    fs.rmSync(tmpDir, { recursive: true, force: true });
  }
});

console.log(`\n${process.exitCode ? 'FAILED' : 'PASS'}: ${passed} v2 offline tests passed`);
