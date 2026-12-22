#!/usr/bin/env node
/**
 * 跨平台网课题目汇总与复习引擎（智慧树 + 中国大学 MOOC / SPOC）
 *
 * 零外部依赖（Node >= 22），从多个 workdir 的 question-bank.json（及可选 courses.json /
 * quiz|exam|tasks 快照）汇总、去重合并并导出：
 *   1. review-guide.md   （完整复习讲义与错题本）
 *   2. self-test.md      （无剧透考前自测卷 + 折叠参考答案）
 *   3. flashcards.tsv    （Anki 制表符分隔闪卡：Front\tBack\tTags）
 *   4. review-pack.json  （脱敏、低 token 的 AI 总结输入包）
 */
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  loadBank,
  fingerprintQuestion,
  normalizeQuestionShape,
  canonicalType,
  normText,
} from './question-bank.mjs';

const TYPE_ORDER = {
  single: 0,
  multiple: 1,
  judge: 2,
  fill: 3,
  unknown: 4,
};

const TYPE_LABELS = {
  single: '单选',
  multiple: '多选',
  judge: '判断',
  fill: '填空',
  unknown: '其他',
};

const VALID_FORMATS = new Set(['guide', 'selftest', 'anki', 'pack', 'all']);

export function usageText() {
  return [
    '用法: node scripts/v2/study-review.mjs [build|stats] [选项]',
    '',
    '子命令:',
    '  build                  生成复习材料（默认）',
    '  stats                  仅输出题库统计 JSON，不写文件',
    '',
    '选项:',
    '  --workdir <dir>        工作目录（可重复或逗号分隔；默认 ZHS_WORKDIR 或 <cwd>/.zhs）',
    '  --out <dir>            输出目录（默认 <first-workdir>/review）',
    '  --course <keyword>     按课程名或课程 key 模糊过滤（忽略大小写）',
    '  --only-mistakes        仅包含 suspect 或 wrongCount > 0 的题目',
    '  --format <list>        导出格式，逗号分隔：guide,selftest,anki,pack,all（默认 all）',
    '  --compact              输出单行紧凑 JSON 汇总',
    '  --help                 显示帮助',
  ].join('\n');
}

/** 解析 CLI 参数，支持可重复/逗号分隔的 --workdir 以及 --key=val 形式。 */
export function parseCliArgs(argv) {
  const positional = [];
  const workdirsRaw = [];
  const flags = new Map();

  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') {
      flags.set('help', true);
      continue;
    }
    if (arg.startsWith('--')) {
      const eqIdx = arg.indexOf('=');
      let key;
      let val;
      if (eqIdx !== -1) {
        key = arg.slice(2, eqIdx);
        val = arg.slice(eqIdx + 1);
      } else {
        key = arg.slice(2);
        const next = argv[i + 1];
        if (next !== undefined && !next.startsWith('-')) {
          val = next;
          i += 1;
        } else {
          val = true;
        }
      }
      if (key === 'workdir' && typeof val === 'string') {
        workdirsRaw.push(...val.split(',').map((s) => s.trim()).filter(Boolean));
      } else {
        flags.set(key, val);
      }
    } else if (arg.startsWith('-') && arg.length === 2) {
      const key = arg.slice(1);
      const next = argv[i + 1];
      if (next !== undefined && !next.startsWith('-')) {
        flags.set(key, next);
        i += 1;
      } else {
        flags.set(key, true);
      }
    } else {
      positional.push(arg);
    }
  }

  const cmd = positional[0] || 'build';
  const defaultWorkdirs = String(process.env.ZHS_WORKDIR || '')
    .split(',')
    .map((s) => s.trim())
    .filter(Boolean);
  const workdirList = (workdirsRaw.length
    ? workdirsRaw
    : (defaultWorkdirs.length ? defaultWorkdirs : [path.join(process.cwd(), '.zhs')]))
    .map((d) => path.resolve(d));

  const uniqueWorkdirs = [...new Set(workdirList)];
  const outArg = flags.get('out');
  const outDir = path.resolve(
    typeof outArg === 'string' && outArg.trim()
      ? outArg.trim()
      : path.join(uniqueWorkdirs[0], 'review'),
  );

  const courseArg = flags.get('course');
  const course = typeof courseArg === 'string' ? courseArg.trim() : '';
  const onlyMistakes = flags.get('only-mistakes') === true;
  const compact = flags.get('compact') === true;
  const help = flags.get('help') === true || cmd === 'help';

  const formatArg = typeof flags.get('format') === 'string' ? flags.get('format') : 'all';
  const rawFormats = formatArg
    .split(',')
    .map((s) => s.trim().toLowerCase())
    .filter(Boolean);
  if (!rawFormats.length) rawFormats.push('all');
  for (const f of rawFormats) {
    if (!VALID_FORMATS.has(f)) {
      throw new Error(`未知导出格式: ${f}（可选: guide,selftest,anki,pack,all）`);
    }
  }
  const formats = rawFormats.includes('all')
    ? new Set(['guide', 'selftest', 'anki', 'pack'])
    : new Set(rawFormats);

  return {
    cmd,
    workdirs: uniqueWorkdirs,
    outDir,
    course,
    onlyMistakes,
    formats,
    compact,
    help,
  };
}

function readJsonSilent(filePath) {
  try {
    if (!fs.existsSync(filePath)) return null;
    return JSON.parse(fs.readFileSync(filePath, 'utf8'));
  } catch {
    return null;
  }
}

/** 读取 <workdir>/courses.json，构建 courseKey -> 可读课程名 映射。 */
export function loadCourseMap(workdir) {
  const map = new Map();
  const data = readJsonSilent(path.join(workdir, 'courses.json'));
  const list = Array.isArray(data) ? data : (Array.isArray(data?.courses) ? data.courses : []);
  for (const item of list) {
    if (!item || typeof item !== 'object') continue;
    const key = String(item.key ?? item.courseKey ?? '').trim();
    const name = String(item.name ?? item.title ?? item.courseTitle ?? '').trim();
    if (key && name) {
      map.set(key, name);
      map.set(key.toLowerCase(), name);
    }
  }
  return map;
}

/** 扫描 quiz / exam / tasks 目录，构建只读指纹 -> 完整题干/选项索引（仅用于回填 v1 题库）。 */
export function loadSnapshotIndex(workdir) {
  const index = new Map();
  const dirs = ['quiz', 'exam', 'tasks', 'quizzes', 'exams', 'pending-questions'];

  for (const sub of dirs) {
    const dirPath = path.join(workdir, sub);
    let entries;
    try {
      if (!fs.existsSync(dirPath)) continue;
      entries = fs.readdirSync(dirPath, { withFileTypes: true });
    } catch {
      continue;
    }
    for (const ent of entries) {
      if (!ent.isFile() || !ent.name.endsWith('.json')) continue;
      const data = readJsonSilent(path.join(dirPath, ent.name));
      if (!data || !Array.isArray(data.questions)) continue;
      for (const q of data.questions) {
        if (!q || typeof q !== 'object') continue;
        try {
          const hash = fingerprintQuestion(q);
          const nq = normalizeQuestionShape(q);
          if (!nq.rawStem) continue;
          const opts = nq.options.map((o) => o.text).filter(Boolean);
          const prev = index.get(hash);
          const shouldReplace = !prev
            || (!prev.options.length && opts.length > 0)
            || (nq.rawStem.length > prev.stem.length && opts.length >= prev.options.length);
          if (shouldReplace) {
            index.set(hash, {
              stem: nq.rawStem,
              options: opts,
              type: nq.type,
            });
          }
        } catch {
          // 忽略异常单题
        }
      }
    }
  }
  return index;
}

function normalizeOptionsList(rawOptions) {
  if (!Array.isArray(rawOptions)) return [];
  const out = [];
  for (const item of rawOptions) {
    if (typeof item === 'string') {
      const s = item.trim();
      if (s) out.push(s);
    } else if (item && typeof item === 'object') {
      const s = String(item.text ?? item.label ?? '').trim();
      if (s) out.push(s);
    }
  }
  return out;
}

function parseSourceSegments(sourceStr) {
  const s = String(sourceStr || '').trim();
  if (!s) return { platform: '', courseKey: '', topic: '' };
  const parts = s.split(':');
  return {
    platform: (parts[0] || '').trim(),
    courseKey: (parts[1] || '').trim(),
    topic: parts.slice(2).join(':').trim(),
  };
}

function normalizeSuspectHistory(hist) {
  if (!Array.isArray(hist)) return [];
  const out = [];
  for (const item of hist) {
    if (item && typeof item === 'object' && !Array.isArray(item) && 'values' in item) {
      out.push({
        at: item.at ? String(item.at) : '',
        values: item.values,
        texts: Array.isArray(item.texts) ? item.texts.map((x) => String(x ?? '').trim()).filter(Boolean) : null,
        source: item.source ? String(item.source) : '',
      });
    } else if (item !== undefined && item !== null) {
      out.push({ at: '', values: item, texts: null, source: '' });
    }
  }
  return out;
}

function dedupeSuspectHistory(list) {
  const seen = new Map();
  for (const item of list) {
    const sig = JSON.stringify(item.values ?? null);
    seen.set(sig, item);
  }
  return [...seen.values()];
}

function sanitizeMetaText(s) {
  return String(s || '')
    .replace(/https?:\/\/\S+/gi, '')
    .replace(/file:\/\/\S+/gi, '')
    .replace(/[A-Za-z]:\\[^\s"'`<>|]+/g, '')
    .replace(/(?:\/Users\/|\/home\/)[^\s"'`<>|]+/g, '')
    .trim();
}

/** 读取单个 workdir 的题库、课程映射与快照索引。 */
export function ingestWorkdir(workdir) {
  const resolved = path.resolve(workdir);
  const bankPath = path.join(resolved, 'question-bank.json');
  const hasBank = fs.existsSync(bankPath);
  const bank = hasBank ? loadBank(bankPath) : { schema: 1, entries: {} };
  const entries = bank?.entries && typeof bank.entries === 'object' ? bank.entries : {};
  const courseMap = loadCourseMap(resolved);
  const snapshots = hasBank ? loadSnapshotIndex(resolved) : new Map();

  return {
    workdir: resolved,
    hasBank,
    entries,
    courseMap,
    snapshots,
    rawCount: Object.keys(entries).length,
  };
}

function resolveCourseDisplay({ metaCourse, metaCourseKey, parsedCourseKey, courseMap }) {
  const keyCandidates = [metaCourseKey, parsedCourseKey, metaCourse].filter(Boolean);
  let matchedName = '';
  let resolvedKey = metaCourseKey || parsedCourseKey || '';

  for (const k of keyCandidates) {
    const mapped = courseMap.get(k) || courseMap.get(String(k).toLowerCase());
    if (mapped) {
      matchedName = mapped;
      if (!resolvedKey) resolvedKey = k;
      break;
    }
  }

  const cleanMetaCourse = sanitizeMetaText(metaCourse);
  let course = '未分组课程';
  if (matchedName) {
    // 若 meta.course 只是短 key（或为空），优先展示 courses.json 中的可读课程名
    course = (!cleanMetaCourse || cleanMetaCourse === resolvedKey) ? matchedName : cleanMetaCourse;
  } else if (cleanMetaCourse) {
    course = cleanMetaCourse;
  } else if (parsedCourseKey) {
    course = sanitizeMetaText(parsedCourseKey) || '未分组课程';
  }

  return { course, courseKey: sanitizeMetaText(resolvedKey) };
}

function formatValuesWithOptions(values, type, options) {
  if (values === undefined || values === null) return [];
  if (type === 'judge') {
    if (typeof values === 'boolean') return [values ? '正确' : '错误'];
    const one = Array.isArray(values) ? values[0] : values;
    if (typeof one === 'boolean') return [one ? '正确' : '错误'];
    const s = String(one ?? '').trim().toLowerCase();
    if (/^(true|正确|对|是|a)$/.test(s)) return ['正确'];
    if (/^(false|错误|错|否|b)$/.test(s)) return ['错误'];
    return [String(one ?? '').trim()].filter(Boolean);
  }

  const arr = Array.isArray(values) ? values : [values];
  if (!arr.length) return [];

  if (type === 'fill' || !options.length) {
    return arr.map((v) => String(v ?? '').trim()).filter(Boolean);
  }

  const formatted = [];
  for (const val of arr) {
    const rawStr = String(val ?? '').trim();
    if (!rawStr) continue;
    // 若已带 "A. " 前缀且能直接匹配，避免重复拼接
    if (/^[A-H]\.\s+/.test(rawStr)) {
      formatted.push(rawStr);
      continue;
    }
    const nv = normText(rawStr);
    const idx = options.findIndex((opt) => normText(opt) === nv);
    if (idx !== -1) {
      formatted.push(`${String.fromCharCode(65 + idx)}. ${options[idx]}`);
    } else if (/^[A-Ha-h]$/.test(rawStr)) {
      const letterIdx = rawStr.toUpperCase().charCodeAt(0) - 65;
      if (options[letterIdx]) {
        formatted.push(`${String.fromCharCode(65 + letterIdx)}. ${options[letterIdx]}`);
      } else {
        formatted.push(rawStr.toUpperCase());
      }
    } else {
      formatted.push(rawStr);
    }
  }
  return formatted;
}

/** 合并多个 workdir 的题库条目，去重并规范化展示字段。 */
export function mergeEntries(ingestedList) {
  const combinedCourseMap = new Map();
  for (const ing of ingestedList || []) {
    for (const [k, v] of ing.courseMap || []) {
      if (!combinedCourseMap.has(k)) combinedCourseMap.set(k, v);
    }
  }

  const mergedMap = new Map();

  for (const ing of ingestedList || []) {
    const localCourseMap = new Map([...combinedCourseMap, ...(ing.courseMap || [])]);
    const snapshots = ing.snapshots || new Map();

    for (const [hash, entry] of Object.entries(ing.entries || {})) {
      if (!entry || typeof entry !== 'object') continue;
      const snap = snapshots.get(hash) || null;
      const meta = entry.meta && typeof entry.meta === 'object' ? entry.meta : {};

      const entrySources = [
        ...(Array.isArray(entry.sources) ? entry.sources : []),
        ...(entry.source ? [entry.source] : []),
      ]
        .map((s) => String(s || '').trim())
        .filter(Boolean);

      const primaryParsed = parseSourceSegments(entrySources[0] || '');
      const { course, courseKey } = resolveCourseDisplay({
        metaCourse: meta.course || '',
        metaCourseKey: meta.courseKey || '',
        parsedCourseKey: primaryParsed.courseKey,
        courseMap: localCourseMap,
      });

      const topic = sanitizeMetaText(meta.topic || meta.taskTitle || primaryParsed.topic) || '综合练习';
      const platform = sanitizeMetaText(meta.platform || primaryParsed.platform) || 'unknown';

      const entryType = canonicalType(entry.type || snap?.type || 'unknown');
      const rawStem = String(entry.stem || '').trim();
      const snapStem = String(snap?.stem || '').trim();
      const previewStem = String(entry.stemPreview || '').trim();

      let stem = '';
      let stemIsPreview = false;
      if (rawStem) {
        stem = rawStem;
      } else if (snapStem) {
        stem = snapStem;
      } else if (previewStem) {
        stem = previewStem;
        stemIsPreview = true;
      }

      const entryOpts = normalizeOptionsList(entry.options);
      const snapOpts = normalizeOptionsList(snap?.options);
      const options = entryOpts.length ? entryOpts : snapOpts;

      const status = entry.status === 'verified' ? 'verified' : 'suspect';
      const suspectHist = normalizeSuspectHistory(entry.suspectHistory);
      const explicitWrong = entry.wrongCount !== undefined && entry.wrongCount !== null && Number.isFinite(Number(entry.wrongCount))
        ? Math.max(0, Number(entry.wrongCount))
        : suspectHist.length;

      const answerTexts = Array.isArray(entry.answerTexts)
        ? entry.answerTexts.map((x) => String(x ?? '').trim()).filter(Boolean)
        : (typeof entry.answerTexts === 'string' && entry.answerTexts.trim() ? [entry.answerTexts.trim()] : null);
      const answerValues = entry.answerValues !== undefined ? entry.answerValues : null;

      const prev = mergedMap.get(hash);
      if (!prev) {
        mergedMap.set(hash, {
          hash,
          type: entryType,
          stem: stem || '(无题干)',
          stemIsPreview,
          options,
          status,
          answerValues: status === 'verified' ? answerValues : null,
          answerTexts: status === 'verified' ? answerTexts : null,
          wrongCount: explicitWrong,
          suspectHistory: dedupeSuspectHistory(suspectHist),
          sources: [...new Set(entrySources)],
          course,
          courseKey,
          topic,
          platform,
          hasExplicitCourse: Boolean(meta.course || primaryParsed.courseKey),
          hasExplicitTopic: Boolean(meta.topic || meta.taskTitle || primaryParsed.topic),
          hasExplicitPlatform: Boolean(meta.platform || primaryParsed.platform),
        });
        continue;
      }

      // 合并既有条目：verified 永不降级
      if (prev.type === 'unknown' && entryType !== 'unknown') prev.type = entryType;

      if (stem) {
        if (prev.stemIsPreview && !stemIsPreview) {
          prev.stem = stem;
          prev.stemIsPreview = false;
        } else if (prev.stemIsPreview === stemIsPreview && stem.length > prev.stem.length) {
          prev.stem = stem;
        }
      }

      if (options.length > prev.options.length) {
        prev.options = options;
      }

      if (status === 'verified') {
        if (prev.status !== 'verified') {
          prev.status = 'verified';
          prev.answerValues = answerValues;
          prev.answerTexts = answerTexts;
        } else {
          if ((!prev.answerTexts || !prev.answerTexts.length) && answerTexts?.length) {
            prev.answerTexts = answerTexts;
          }
          if (prev.answerValues === null && answerValues !== null) {
            prev.answerValues = answerValues;
          }
        }
      }

      prev.wrongCount += explicitWrong;
      prev.suspectHistory = dedupeSuspectHistory([...prev.suspectHistory, ...suspectHist]);
      prev.sources = [...new Set([...prev.sources, ...entrySources])];

      if (!prev.hasExplicitCourse && (meta.course || primaryParsed.courseKey)) {
        prev.course = course;
        prev.courseKey = courseKey;
        prev.hasExplicitCourse = true;
      } else if (!prev.courseKey && courseKey) {
        prev.courseKey = courseKey;
      }
      if (!prev.hasExplicitTopic && (meta.topic || meta.taskTitle || primaryParsed.topic)) {
        prev.topic = topic;
        prev.hasExplicitTopic = true;
      }
      if (!prev.hasExplicitPlatform && (meta.platform || primaryParsed.platform)) {
        prev.platform = platform;
        prev.hasExplicitPlatform = true;
      }
    }
  }

  // 生成最终展示字段与优先级
  const items = [];
  for (const item of mergedMap.values()) {
    const priority = item.status === 'suspect' ? 0 : (item.wrongCount > 0 ? 1 : 2);
    const prevWrongList = item.suspectHistory
      .map((h) => {
        if (Array.isArray(h.texts) && h.texts.length) {
          return formatValuesWithOptions(h.texts, item.type, item.options).join(' / ');
        }
        return formatValuesWithOptions(h.values, item.type, item.options).join(' / ');
      })
      .filter(Boolean);

    let answerList = [];
    let answerDisplay = '';
    if (item.status === 'verified') {
      if (item.answerTexts && item.answerTexts.length) {
        answerList = item.type === 'judge'
          ? item.answerTexts
          : formatValuesWithOptions(item.answerTexts, item.type, item.options);
      } else if (item.answerValues !== null && item.answerValues !== undefined) {
        answerList = formatValuesWithOptions(item.answerValues, item.type, item.options);
      }
      answerDisplay = answerList.length ? answerList.join('；') : '（已验证，暂无文本展示）';
    } else {
      answerList = [];
      answerDisplay = prevWrongList.length
        ? `待核查（暂无满分确认答案）；曾选未满分：${prevWrongList.join(' | ')}`
        : '待核查（暂无满分确认答案）';
    }

    items.push({
      hash: item.hash,
      type: item.type,
      typeLabel: TYPE_LABELS[item.type] || '其他',
      stem: item.stem,
      options: item.options,
      status: item.status,
      priority,
      wrongCount: item.wrongCount,
      suspectHistory: item.suspectHistory,
      prevWrong: prevWrongList,
      answerList,
      answerDisplay,
      sources: item.sources,
      course: item.course,
      courseKey: item.courseKey,
      topic: item.topic,
      platform: item.platform,
    });
  }

  items.sort((a, b) => {
    if (a.priority !== b.priority) return a.priority - b.priority;
    if (a.wrongCount !== b.wrongCount) return b.wrongCount - a.wrongCount;
    const cCmp = a.course.localeCompare(b.course, 'zh-Hans-CN');
    if (cCmp !== 0) return cCmp;
    const tCmp = a.topic.localeCompare(b.topic, 'zh-Hans-CN');
    if (tCmp !== 0) return tCmp;
    const tyCmp = (TYPE_ORDER[a.type] ?? 9) - (TYPE_ORDER[b.type] ?? 9);
    if (tyCmp !== 0) return tyCmp;
    return a.stem.localeCompare(b.stem, 'zh-Hans-CN');
  });

  return items;
}

/** 按课程关键词与只看错题条件过滤题目。 */
export function filterItems(items, { course = '', onlyMistakes = false } = {}) {
  const kw = String(course || '').trim().toLowerCase();
  return (items || []).filter((item) => {
    if (onlyMistakes && !(item.status === 'suspect' || item.wrongCount > 0)) {
      return false;
    }
    if (kw) {
      const inName = item.course.toLowerCase().includes(kw);
      const inKey = item.courseKey.toLowerCase().includes(kw);
      if (!inName && !inKey) return false;
    }
    return true;
  });
}

/** 计算题库统计信息。 */
export function computeStats(items) {
  const byCourse = {};
  const byType = { single: 0, multiple: 0, judge: 0, fill: 0, unknown: 0 };
  let verified = 0;
  let suspect = 0;
  let mistakes = 0;

  for (const item of items || []) {
    if (item.status === 'verified') verified += 1;
    else suspect += 1;
    if (item.wrongCount > 0) mistakes += 1;

    const t = item.type in byType ? item.type : 'unknown';
    byType[t] += 1;

    if (!byCourse[item.course]) {
      byCourse[item.course] = { total: 0, verified: 0, suspect: 0, mistakes: 0 };
    }
    byCourse[item.course].total += 1;
    if (item.status === 'verified') byCourse[item.course].verified += 1;
    else byCourse[item.course].suspect += 1;
    if (item.wrongCount > 0) byCourse[item.course].mistakes += 1;
  }

  return {
    stats: {
      total: (items || []).length,
      verified,
      suspect,
      mistakes,
      courses: Object.keys(byCourse).length,
    },
    byCourse,
    byType,
  };
}

function mdEscapeInline(text) {
  return String(text || '').replace(/\r?\n/g, ' ').trim();
}

function renderQuestionMarkdownBlock(item, idx) {
  const lines = [];
  const statusTag = item.status === 'suspect'
    ? '待核查'
    : (item.wrongCount > 0 ? `曾错 ×${item.wrongCount}` : '已验证');

  lines.push(`**${idx}. [${item.typeLabel}] [${item.course} / ${item.topic}] (${statusTag})**`);
  lines.push('');
  lines.push(item.stem);

  if (item.options.length) {
    lines.push('');
    item.options.forEach((opt, i) => {
      lines.push(`- ${String.fromCharCode(65 + i)}. ${mdEscapeInline(opt)}`);
    });
  }

  lines.push('');
  if (item.status === 'verified') {
    lines.push(`> **参考答案**：${item.answerDisplay}`);
    if (item.wrongCount > 0) {
      const prevNote = item.prevWrong.length ? `（曾选未满分：${item.prevWrong.join(' | ')}）` : '';
      lines.push(`> **错题提醒**：历史错答 ${item.wrongCount} 次${prevNote}`);
    }
  } else {
    lines.push(`> **核查提示**：${item.answerDisplay}`);
  }
  lines.push('');
  return lines.join('\n');
}

/** 生成 review-guide.md 文本。 */
export function renderReviewGuide(items, summary, { generatedAt = new Date().toISOString() } = {}) {
  const { stats, byCourse, byType } = summary;
  const lines = [
    '# 网课题目复习讲义与错题本',
    '',
    `> 生成时间：${generatedAt}`,
    '',
    '## 总览统计',
    '',
    '| 指标 | 数量 |',
    '| --- | ---: |',
    `| 总题数 | ${stats.total} |`,
    `| 已验证（verified） | ${stats.verified} |`,
    `| 待核查（suspect） | ${stats.suspect} |`,
    `| 曾错/易错（wrongCount > 0） | ${stats.mistakes} |`,
    `| 覆盖课程数 | ${stats.courses} |`,
    '',
    '### 按题型分布',
    '',
    '| 题型 | 单选 | 多选 | 判断 | 填空 | 其他 |',
    '| --- | ---: | ---: | ---: | ---: | ---: |',
    `| 题数 | ${byType.single} | ${byType.multiple} | ${byType.judge} | ${byType.fill} | ${byType.unknown} |`,
    '',
  ];

  const courseEntries = Object.entries(byCourse);
  if (courseEntries.length) {
    lines.push('### 按课程分布', '');
    lines.push('| 课程 | 总题数 | 已验证 | 待核查 | 曾错 |');
    lines.push('| --- | ---: | ---: | ---: | ---: |');
    for (const [course, c] of courseEntries) {
      lines.push(`| ${course} | ${c.total} | ${c.verified} | ${c.suspect} | ${c.mistakes} |`);
    }
    lines.push('');
  }

  const focusItems = items
    .filter((item) => item.priority < 2)
    .sort((a, b) => {
      if (a.priority !== b.priority) return a.priority - b.priority;
      if (a.wrongCount !== b.wrongCount) return b.wrongCount - a.wrongCount;
      return a.course.localeCompare(b.course, 'zh-Hans-CN');
    });

  if (focusItems.length) {
    lines.push('## 一、重点攻坚：待核查与历史错题', '');
    focusItems.forEach((item, idx) => {
      lines.push(renderQuestionMarkdownBlock(item, idx + 1));
    });
  }

  lines.push('## 二、按课程与知识点分类题库', '');
  if (!items.length) {
    lines.push('暂无符合条件的题目。', '');
    return lines.join('\n');
  }

  const groupedCourses = new Map();
  for (const item of items) {
    if (!groupedCourses.has(item.course)) groupedCourses.set(item.course, new Map());
    const topicMap = groupedCourses.get(item.course);
    if (!topicMap.has(item.topic)) topicMap.set(item.topic, []);
    topicMap.get(item.topic).push(item);
  }

  for (const [courseName, topicMap] of groupedCourses) {
    lines.push(`### ${courseName}`, '');
    for (const [topicName, topicItems] of topicMap) {
      const sortedTopicItems = [...topicItems].sort((a, b) => {
        if (a.priority !== b.priority) return a.priority - b.priority;
        const ty = (TYPE_ORDER[a.type] ?? 9) - (TYPE_ORDER[b.type] ?? 9);
        if (ty !== 0) return ty;
        return b.wrongCount - a.wrongCount;
      });
      lines.push(`#### ${topicName}`, '');
      sortedTopicItems.forEach((item, idx) => {
        lines.push(renderQuestionMarkdownBlock(item, idx + 1));
      });
    }
  }

  return lines.join('\n');
}

/** 生成 self-test.md（无剧透考前自测卷 + 折叠参考答案）。 */
export function renderSelfTest(items, { generatedAt = new Date().toISOString() } = {}) {
  const lines = [
    '# 网课考前自测卷（无剧透版）',
    '',
    `> 生成时间：${generatedAt} · 共 ${items.length} 题（点击题目下方折叠区核对答案）`,
    '',
  ];

  if (!items.length) {
    lines.push('暂无符合条件的自测题目。', '');
    return lines.join('\n');
  }

  const byCourse = new Map();
  for (const item of items) {
    if (!byCourse.has(item.course)) byCourse.set(item.course, []);
    byCourse.get(item.course).push(item);
  }

  let seq = 0;
  for (const [courseName, courseItems] of byCourse) {
    lines.push(`## ${courseName}`, '');
    for (const item of courseItems) {
      seq += 1;
      lines.push(`${seq}. **[${item.typeLabel}]** ${item.stem}`);
      if (item.options.length) {
        lines.push('');
        item.options.forEach((opt, i) => {
          lines.push(`   ${String.fromCharCode(65 + i)}. ${mdEscapeInline(opt)}`);
        });
      }
      lines.push('');
      lines.push('<details><summary>查看参考答案</summary>');
      lines.push('');
      lines.push(`- **答案**：${item.status === 'verified' ? item.answerDisplay : '待核查（暂无满分确认答案）'}`);
      lines.push(`- **状态**：${item.status === 'verified' ? '已验证' : '待核查'}`);
      if (item.wrongCount > 0 || item.prevWrong.length) {
        const prevTxt = item.prevWrong.length ? `；曾选未满分：${item.prevWrong.join(' | ')}` : '';
        lines.push(`- **错题记录**：历史错答 ${item.wrongCount} 次${prevTxt}`);
      }
      lines.push('');
      lines.push('</details>');
      lines.push('');
    }
  }

  return lines.join('\n');
}

function escapeTsvCell(str) {
  return String(str ?? '')
    .replace(/\t/g, ' ')
    .replace(/\r?\n/g, '<br>')
    .replace(/\r/g, '<br>');
}

function sanitizeTagToken(str) {
  const cleaned = String(str ?? '')
    .replace(/[\s\t\r\n]+/g, '_')
    .replace(/^_+|_+$/g, '');
  return cleaned || 'none';
}

/** 生成 Anki 导入格式 flashcards.tsv（Front\tBack\tTags）。 */
export function renderFlashcardsTsv(items) {
  if (!items || !items.length) return '';
  const rows = [];

  for (const item of items) {
    const frontParts = [`[${item.typeLabel}] ${escapeTsvCell(item.stem)}`];
    item.options.forEach((opt, i) => {
      frontParts.push(`${String.fromCharCode(65 + i)}. ${escapeTsvCell(opt)}`);
    });
    const front = frontParts.join('<br>');

    const backParts = [`答案：${escapeTsvCell(item.status === 'verified' ? item.answerDisplay : '待核查（暂无满分确认答案）')}`];
    if (item.status === 'suspect' || item.wrongCount > 0) {
      const hints = [];
      if (item.wrongCount > 0) hints.push(`历史错答 ${item.wrongCount} 次`);
      if (item.prevWrong.length) hints.push(`曾选未满分：${item.prevWrong.join(' | ')}`);
      if (!hints.length) hints.push('尚未满分验证，需核查');
      backParts.push(`易错提示：${escapeTsvCell(hints.join('；'))}`);
    }
    backParts.push(`来源：${escapeTsvCell(item.course)} / ${escapeTsvCell(item.topic)}`);
    const back = backParts.join('<br>');

    const tags = [
      `course::${sanitizeTagToken(item.course)}`,
      `topic::${sanitizeTagToken(item.topic)}`,
      `type::${sanitizeTagToken(item.type)}`,
      `status::${sanitizeTagToken(item.status)}`,
    ];
    if (item.status === 'suspect' || item.wrongCount > 0) tags.push('mistake');

    const line = `${front.replace(/\t/g, ' ')}\t${back.replace(/\t/g, ' ')}\t${tags.join(' ').replace(/\t/g, ' ')}`;
    rows.push(line.replace(/[\r\n]+/g, '<br>'));
  }

  return `${rows.join('\n')}\n`;
}

/** 生成脱敏、低 token 的 AI 总结输入包 review-pack.json。 */
export function buildReviewPack(items, summary, { generatedAt = new Date().toISOString() } = {}) {
  const courseGroups = new Map();
  let qSeq = 0;

  for (const item of items || []) {
    qSeq += 1;
    if (!courseGroups.has(item.course)) {
      courseGroups.set(item.course, new Map());
    }
    const topicGroups = courseGroups.get(item.course);
    if (!topicGroups.has(item.topic)) {
      topicGroups.set(item.topic, []);
    }
    topicGroups.get(item.topic).push({
      id: `q${qSeq}`,
      type: item.type,
      status: item.status,
      wrongCount: item.wrongCount,
      stem: item.stem,
      opts: item.options,
      answer: item.status === 'verified' ? item.answerList : [],
      prevWrong: item.prevWrong,
    });
  }

  const courses = [];
  for (const [course, topicMap] of courseGroups) {
    const topics = [];
    for (const [topic, topicItems] of topicMap) {
      topics.push({ topic, items: topicItems });
    }
    courses.push({ course, topics });
  }

  return {
    schema: 1,
    generatedAt,
    stats: { ...summary.stats },
    instructions: '请严格按 references/review-protocol.md 输出结构化复习总结 Markdown；重点辨析 suspect 与 wrongCount>0 的易错题。',
    courses,
  };
}

function writeAtomicText(filePath, content) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  const tmp = `${filePath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, content, 'utf8');
  fs.renameSync(tmp, filePath);
}

/** 加载、合并、过滤并统计所有工作目录。 */
export function collectReviewData({ workdirs, course = '', onlyMistakes = false }) {
  const ingested = (workdirs || []).map(ingestWorkdir);
  const merged = mergeEntries(ingested);
  const filtered = filterItems(merged, { course, onlyMistakes });
  const summary = computeStats(filtered);
  const workdirsScanned = ingested.map((w) => ({
    workdir: w.workdir,
    hasBank: w.hasBank,
    entries: w.rawCount,
  }));
  return { items: filtered, summary, workdirsScanned };
}

/** 执行 build：写出选定格式文件并返回汇总结果。 */
export function runBuild(options) {
  const { items, summary, workdirsScanned } = collectReviewData(options);
  const generatedAt = new Date().toISOString();
  const outDir = options.outDir;
  const formats = options.formats instanceof Set ? options.formats : new Set(['guide', 'selftest', 'anki', 'pack']);
  const files = [];

  fs.mkdirSync(outDir, { recursive: true });

  if (formats.has('guide')) {
    const p = path.join(outDir, 'review-guide.md');
    writeAtomicText(p, renderReviewGuide(items, summary, { generatedAt }));
    files.push(p);
  }
  if (formats.has('selftest')) {
    const p = path.join(outDir, 'self-test.md');
    writeAtomicText(p, renderSelfTest(items, { generatedAt }));
    files.push(p);
  }
  if (formats.has('anki')) {
    const p = path.join(outDir, 'flashcards.tsv');
    writeAtomicText(p, renderFlashcardsTsv(items));
    files.push(p);
  }
  if (formats.has('pack')) {
    const p = path.join(outDir, 'review-pack.json');
    const pack = buildReviewPack(items, summary, { generatedAt });
    writeAtomicText(p, `${JSON.stringify(pack, null, 2)}\n`);
    files.push(p);
  }

  return {
    ok: true,
    outDir,
    stats: summary.stats,
    byCourse: summary.byCourse,
    byType: summary.byType,
    files,
    workdirsScanned,
  };
}

/** 执行 stats：不写文件，返回题库统计 JSON。 */
export function runStats(options) {
  const { summary, workdirsScanned } = collectReviewData(options);
  return {
    ok: true,
    stats: summary.stats,
    byCourse: summary.byCourse,
    byType: summary.byType,
    workdirsScanned,
  };
}

function main() {
  let opts;
  try {
    opts = parseCliArgs(process.argv.slice(2));
  } catch (err) {
    console.error(JSON.stringify({ ok: false, error: err.message }));
    process.exit(1);
  }

  if (opts.help) {
    console.log(usageText());
    return;
  }

  let result;
  if (opts.cmd === 'stats') {
    result = runStats(opts);
  } else if (opts.cmd === 'build') {
    result = runBuild(opts);
  } else {
    console.error(JSON.stringify({ ok: false, error: `未知子命令: ${opts.cmd}（支持 build | stats）` }));
    process.exit(1);
  }

  console.log(opts.compact ? JSON.stringify(result) : JSON.stringify(result, null, 2));
}

function isDirectMain() {
  if (!process.argv[1]) return false;
  const selfPath = path.resolve(fileURLToPath(import.meta.url));
  const entryPath = path.resolve(process.argv[1]);
  return process.platform === 'win32'
    ? selfPath.toLowerCase() === entryPath.toLowerCase()
    : selfPath === entryPath;
}

if (isDirectMain()) {
  main();
}
