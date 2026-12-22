#!/usr/bin/env node
/**
 * 跨平台复习汇总引擎离线自检套件（不连接 CDP、不联网、使用系统临时目录并清理）
 */
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { fingerprintQuestion } from './question-bank.mjs';
import {
  ingestWorkdir,
  mergeEntries,
  filterItems,
  runBuild,
  runStats,
  renderFlashcardsTsv,
} from './study-review.mjs';

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const STUDY_REVIEW_PATH = path.join(__dirname, 'study-review.mjs');

let passed = 0;
function test(name, fn) {
  try {
    fn();
    passed += 1;
    console.log(`ok ${passed} - ${name}`);
  } catch (err) {
    console.error(`FAIL - ${name}\n${err.stack || err}`);
    process.exitCode = 1;
  }
}

function makeTempDir(prefix = 'review-test-') {
  return fs.mkdtempSync(path.join(os.tmpdir(), prefix));
}

function writeJson(filePath, data) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, JSON.stringify(data, null, 2), 'utf8');
}

// 测试 1：Schema v2 完整题库导出全部 4 种产物，并校验内容与优先级排序
test('Schema v2 完整题库导出 4 种产物且按 suspect -> wrongCount>0 -> verified 排序', () => {
  const tmp = makeTempDir('review-t1-');
  try {
    const wd = path.join(tmp, 'wd-v2');
    const out = path.join(tmp, 'out');
    writeJson(path.join(wd, 'question-bank.json'), {
      schema: 2,
      entries: {
        h_verified_clean: {
          type: 'single',
          stem: '进程调度的基本单位是（ ）。',
          options: ['作业', '线程', '程序', '文件'],
          status: 'verified',
          answerValues: ['线程'],
          answerTexts: ['线程'],
          wrongCount: 0,
          meta: { course: '操作系统', topic: '进程管理', platform: 'zhs' },
          sources: ['zhs:os:ch2'],
        },
        h_verified_mistake: {
          type: 'judge',
          stem: '死锁一旦发生只能通过重启系统解决。',
          options: ['正确', '错误'],
          status: 'verified',
          answerValues: false,
          wrongCount: 2,
          suspectHistory: [{ at: '2026-10-01T00:00:00.000Z', values: true, source: 'zhs:os:ch3' }],
          meta: { course: '操作系统', topic: '死锁处理', platform: 'zhs' },
          sources: ['zhs:os:ch3'],
        },
        h_suspect: {
          type: 'multiple',
          stem: '以下属于页面置换算法的有（ ）。',
          options: ['FIFO', 'LRU', '冒泡排序', 'OPT'],
          status: 'suspect',
          wrongCount: 1,
          suspectHistory: [{ at: '2026-10-02T00:00:00.000Z', values: ['fifo', '冒泡排序'], source: 'zhs:os:ch4' }],
          meta: { course: '操作系统', topic: '虚拟内存', platform: 'zhs' },
          sources: ['zhs:os:ch4'],
        },
      },
    });

    const res = runBuild({ workdirs: [wd], outDir: out });
    assert.equal(res.ok, true);
    assert.equal(res.stats.total, 3);
    assert.equal(res.stats.verified, 2);
    assert.equal(res.stats.suspect, 1);
    assert.equal(res.stats.mistakes, 2);
    assert.equal(res.files.length, 4);

    const guide = fs.readFileSync(path.join(out, 'review-guide.md'), 'utf8');
    const selftest = fs.readFileSync(path.join(out, 'self-test.md'), 'utf8');
    const tsv = fs.readFileSync(path.join(out, 'flashcards.tsv'), 'utf8');
    const pack = JSON.parse(fs.readFileSync(path.join(out, 'review-pack.json'), 'utf8'));

    assert.match(guide, /^# 网课题目复习讲义与错题本/m);
    assert.match(guide, /## 一、重点攻坚：待核查与历史错题/);
    assert.match(guide, /## 二、按课程与知识点分类题库/);
    assert.match(guide, /B\. 线程/);

    assert.match(selftest, /^# 网课考前自测卷（无剧透版）/m);
    assert.match(selftest, /<details><summary>查看参考答案<\/summary>/);

    // 校验 pack 排序：suspect -> wrongCount>0 -> verified clean
    const allItems = pack.courses.flatMap((c) => c.topics.flatMap((t) => t.items));
    assert.equal(allItems.length, 3);
    assert.equal(allItems[0].status, 'suspect');
    assert.equal(allItems[1].status, 'verified');
    assert.equal(allItems[1].wrongCount, 2);
    assert.equal(allItems[2].status, 'verified');
    assert.equal(allItems[2].wrongCount, 0);

    // 校验 selftest 在 <details> 之前无答案剧透
    const firstQEnd = selftest.indexOf('<details>');
    const beforeDetails = selftest.slice(0, firstQEnd);
    assert.equal(beforeDetails.includes('参考答案'), false);
    assert.equal(beforeDetails.includes('待核查（暂无满分确认答案）'), false);

    assert.equal(tsv.trim().split('\n').length, 3);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 测试 2：Legacy schema v1 题库优雅降级，并从 quiz/*.json 回填完整题干与选项
test('Legacy schema v1 从 quiz/*.json 回填完整题干与选项，无快照时优雅降级', () => {
  const tmp = makeTempDir('review-t2-');
  try {
    const wd = path.join(tmp, 'wd-v1');
    const qWithSnapshot = {
      num: 1,
      type: 'single',
      stem: '1. TCP 协议工作在 OSI 参考模型的哪一层，且提供可靠的面向连接服务？（完整题干超过八十字用于验证回填功能是否生效，这里补充足够长的说明文字确保与截断后的预览明显不同）',
      options: [
        { letter: 'A', text: '网络层' },
        { letter: 'B', text: '传输层' },
        { letter: 'C', text: '应用层' },
      ],
    };
    const qWithoutSnapshot = {
      num: 2,
      type: 'fill',
      stem: 'HTTP 默认端口号是（ ）。',
      blanks: 1,
    };
    const h1 = fingerprintQuestion(qWithSnapshot);
    const h2 = fingerprintQuestion(qWithoutSnapshot);

    writeJson(path.join(wd, 'question-bank.json'), {
      schema: 1,
      entries: {
        [h1]: {
          type: 'single',
          stemPreview: qWithSnapshot.stem.slice(0, 80),
          status: 'verified',
          answerValues: ['传输层'],
          source: 'zhs:net:k1',
        },
        [h2]: {
          type: 'fill',
          stemPreview: qWithoutSnapshot.stem,
          status: 'verified',
          answerValues: ['80'],
          source: 'zhs:net:k1',
        },
      },
    });
    writeJson(path.join(wd, 'quiz', 'pending-net-k1.json'), {
      questions: [qWithSnapshot],
    });
    // 放入无关/损坏 JSON 验证静默忽略
    fs.writeFileSync(path.join(wd, 'quiz', 'broken.json'), '{bad json', 'utf8');
    writeJson(path.join(wd, 'quiz', 'unrelated.json'), { foo: 'bar' });

    const items = mergeEntries([ingestWorkdir(wd)]);
    assert.equal(items.length, 2);

    const item1 = items.find((x) => x.hash === h1);
    assert.equal(item1.stem, qWithSnapshot.stem);
    assert.deepEqual(item1.options, ['网络层', '传输层', '应用层']);
    assert.equal(item1.answerDisplay, 'B. 传输层');

    const item2 = items.find((x) => x.hash === h2);
    assert.equal(item2.stem, qWithoutSnapshot.stem);
    assert.deepEqual(item2.options, []);
    assert.equal(item2.answerDisplay, '80');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 测试 3：多 workdir 跨平台合并（ZHS + MOOC）按指纹去重且绝不将 verified 降级为 suspect
test('多 workdir 合并去重且 verified 永不被 suspect 降级', () => {
  const tmp = makeTempDir('review-t3-');
  try {
    const wdZhs = path.join(tmp, 'zhs');
    const wdMooc = path.join(tmp, 'mooc');

    const sharedQ = {
      num: 1,
      type: 'single',
      stem: '数据结构中栈的特性是（ ）。',
      options: [
        { letter: 'A', text: '先进先出' },
        { letter: 'B', text: '后进先出' },
      ],
    };
    const hash = fingerprintQuestion(sharedQ);

    // ZHS 目录为 verified，MOOC 目录同题为 suspect（反过来也要不降级）
    writeJson(path.join(wdZhs, 'question-bank.json'), {
      schema: 2,
      entries: {
        [hash]: {
          type: 'single',
          stem: sharedQ.stem,
          options: ['先进先出', '后进先出'],
          status: 'verified',
          answerValues: ['后进先出'],
          wrongCount: 0,
          source: 'zhs:ds:ch1',
        },
        h_only_zhs: {
          type: 'judge',
          stem: '链表支持随机存取。',
          status: 'suspect',
          suspectHistory: [{ at: '2026-10-01T00:00:00Z', values: true, source: 'zhs:ds:ch2' }],
          source: 'zhs:ds:ch2',
        },
      },
    });
    writeJson(path.join(wdMooc, 'question-bank.json'), {
      schema: 2,
      entries: {
        [hash]: {
          type: 'single',
          stem: sharedQ.stem,
          options: ['先进先出', '后进先出'],
          status: 'suspect',
          wrongCount: 1,
          suspectHistory: [{ at: '2026-10-02T00:00:00Z', values: ['先进先出'], source: 'mooc:ds:q1' }],
          source: 'mooc:ds:q1',
        },
        h_only_zhs: {
          type: 'judge',
          stem: '链表支持随机存取。',
          status: 'verified',
          answerValues: false,
          wrongCount: 0,
          source: 'mooc:ds:q2',
        },
      },
    });

    const items = mergeEntries([ingestWorkdir(wdZhs), ingestWorkdir(wdMooc)]);
    assert.equal(items.length, 2);

    const m1 = items.find((x) => x.hash === hash);
    assert.equal(m1.status, 'verified');
    assert.equal(m1.wrongCount, 1);
    assert.equal(m1.answerDisplay, 'B. 后进先出');
    assert.deepEqual(m1.sources, ['zhs:ds:ch1', 'mooc:ds:q1']);

    const m2 = items.find((x) => x.hash === 'h_only_zhs');
    assert.equal(m2.status, 'verified');
    assert.equal(m2.answerDisplay, '错误');
    assert.equal(m2.wrongCount, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 测试 4：--only-mistakes 排除干净的 verified 题，保留 suspect 与曾错 verified 题
test('--only-mistakes 过滤保留 suspect 与 wrongCount > 0 的题目', () => {
  const tmp = makeTempDir('review-t4-');
  try {
    const wd = path.join(tmp, 'wd');
    writeJson(path.join(wd, 'question-bank.json'), {
      schema: 2,
      entries: {
        clean_v: { type: 'single', stem: '干净已验证题', options: ['A1', 'B1'], status: 'verified', answerValues: ['a1'], wrongCount: 0 },
        dirty_v: { type: 'single', stem: '曾错已验证题', options: ['A2', 'B2'], status: 'verified', answerValues: ['b2'], wrongCount: 1 },
        sus_q: { type: 'single', stem: '待核查题', options: ['A3', 'B3'], status: 'suspect' },
      },
    });
    const merged = mergeEntries([ingestWorkdir(wd)]);
    const mistakesOnly = filterItems(merged, { onlyMistakes: true });
    assert.equal(mistakesOnly.length, 2);
    assert.equal(mistakesOnly.some((x) => x.hash === 'clean_v'), false);
    assert.equal(mistakesOnly.some((x) => x.hash === 'dirty_v'), true);
    assert.equal(mistakesOnly.some((x) => x.hash === 'sus_q'), true);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 测试 5：--course 忽略大小写匹配课程名称（含 courses.json key->name 映射）
test('--course 忽略大小写匹配课程名与 courses.json 映射', () => {
  const tmp = makeTempDir('review-t5-');
  try {
    const wd = path.join(tmp, 'wd');
    writeJson(path.join(wd, 'courses.json'), {
      courses: [
        { key: 'algo_101', name: 'Algorithm Design and Analysis' },
        { key: 'db_202', title: 'Database Systems' },
      ],
    });
    writeJson(path.join(wd, 'question-bank.json'), {
      schema: 1,
      entries: {
        q1: { type: 'judge', stemPreview: '分治法通常包含划分、求解与合并三步。', status: 'verified', answerValues: true, source: 'mooc:algo_101:w1' },
        q2: { type: 'judge', stemPreview: 'B+ 树适合范围查询。', status: 'verified', answerValues: true, source: 'mooc:db_202:w2' },
      },
    });

    const merged = mergeEntries([ingestWorkdir(wd)]);
    const byMappedName = filterItems(merged, { course: 'algorithm' });
    assert.equal(byMappedName.length, 1);
    assert.equal(byMappedName[0].course, 'Algorithm Design and Analysis');

    const byKey = filterItems(merged, { course: 'DB_202' });
    assert.equal(byKey.length, 1);
    assert.equal(byKey[0].course, 'Database Systems');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 测试 6：flashcards.tsv 严格转义 \t、\r\n 与多行文本，确保每卡单行且恰好 2 个 Tab
test('flashcards.tsv 严格转义制表符与换行符，每卡单行且恰好 3 列', () => {
  const items = [
    {
      type: 'single',
      typeLabel: '单选',
      stem: '第一行题干\t带Tab\r\n第二行题干\n第三行',
      options: ['选项A\t带Tab', '选项B\n换行'],
      status: 'verified',
      wrongCount: 1,
      prevWrong: ['A. 选项A\t带Tab'],
      answerDisplay: 'B. 选项B\n换行',
      course: '课程 Name\tTest',
      topic: '第1章\n概述',
    },
  ];

  const tsv = renderFlashcardsTsv(items);
  const lines = tsv.trimEnd().split('\n');
  assert.equal(lines.length, 1);
  assert.equal(lines[0].includes('\r'), false);
  const parts = lines[0].split('\t');
  assert.equal(parts.length, 3);
  assert.equal(parts[0].includes('<br>'), true);
  assert.equal(parts[2].includes('course::课程_Name_Test'), true);
  assert.equal(parts[2].includes('topic::第1章_概述'), true);
  assert.equal(parts[2].includes('mistake'), true);
});

// 测试 7：空目录或不存在的 workdir 优雅返回零计数且不崩溃
test('空目录与不存在的 workdir 返回零统计且不崩溃', () => {
  const tmp = makeTempDir('review-t7-');
  try {
    const missingDir = path.join(tmp, 'does-not-exist');
    const emptyDir = path.join(tmp, 'empty-dir');
    fs.mkdirSync(emptyDir, { recursive: true });
    const out = path.join(tmp, 'out');

    const statsRes = runStats({ workdirs: [missingDir, emptyDir] });
    assert.equal(statsRes.ok, true);
    assert.equal(statsRes.stats.total, 0);
    assert.equal(statsRes.stats.courses, 0);

    const buildRes = runBuild({ workdirs: [missingDir, emptyDir], outDir: out });
    assert.equal(buildRes.ok, true);
    assert.equal(buildRes.stats.total, 0);
    assert.equal(fs.readFileSync(path.join(out, 'flashcards.tsv'), 'utf8'), '');
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

// 测试 8：review-pack.json 隐私检查 + CLI stats --compact 单行输出与退出码 0
test('review-pack.json 不含本地路径或 URL，且 CLI stats --compact 返回单行有效 JSON', () => {
  const tmp = makeTempDir('review-t8-');
  try {
    const wd = path.join(tmp, 'private-workdir-123');
    const out = path.join(tmp, 'review-out');
    writeJson(path.join(wd, 'courses.json'), {
      pageUrl: 'https://example.invalid/personal-center?token=secret123',
      courses: [
        {
          key: 'cs101',
          name: '计算机组成原理',
          learnUrl: 'https://example.invalid/learn/cs101?cookie=abc',
        },
      ],
    });
    writeJson(path.join(wd, 'question-bank.json'), {
      schema: 2,
      entries: {
        q_priv: {
          type: 'single',
          stem: '冯·诺依曼体系结构的核心思想是（ ）。',
          options: ['存储程序', '量子纠缠'],
          status: 'verified',
          answerValues: ['存储程序'],
          wrongCount: 0,
          meta: { course: 'cs101', topic: '第1章 https://example.invalid/leak', platform: 'zhs' },
          source: 'zhs:cs101:ch1',
        },
      },
    });

    const buildRun = spawnSync(
      process.execPath,
      [STUDY_REVIEW_PATH, 'build', '--workdir', wd, '--out', out, '--format', 'pack', '--compact'],
      { encoding: 'utf8' },
    );
    assert.equal(buildRun.status, 0, buildRun.stderr);

    const packText = fs.readFileSync(path.join(out, 'review-pack.json'), 'utf8');
    assert.equal(packText.includes(wd), false);
    assert.equal(/https?:\/\//i.test(packText), false);
    assert.equal(/token=|cookie=/i.test(packText), false);

    const statsRun = spawnSync(
      process.execPath,
      [STUDY_REVIEW_PATH, 'stats', '--workdir', wd, '--compact'],
      { encoding: 'utf8' },
    );
    assert.equal(statsRun.status, 0, statsRun.stderr);
    const stdoutTrimmed = statsRun.stdout.trim();
    assert.equal(stdoutTrimmed.includes('\n'), false);
    const parsed = JSON.parse(stdoutTrimmed);
    assert.equal(parsed.ok, true);
    assert.equal(parsed.stats.total, 1);
    assert.equal(parsed.stats.verified, 1);
    assert.equal(parsed.byType.single, 1);
    assert.equal(parsed.byCourse['计算机组成原理'].total, 1);
  } finally {
    fs.rmSync(tmp, { recursive: true, force: true });
  }
});

console.log(`\n全部 ${passed} 项 review-selftest 测试通过。`);
