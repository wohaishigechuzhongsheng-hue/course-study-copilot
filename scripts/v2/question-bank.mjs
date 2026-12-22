/**
 * 跨平台统一本地题库引擎（智慧树新形态课程 + 中国大学 MOOC / SPOC 共用）
 *
 * 设计目标：
 *  1. 零外部依赖（Node >= 22），原子持久化到 <workdir>/question-bank.json。
 *  2. 抗洗牌指纹：按规范化「题型 + 题干 + 排序后的选项原文集合」计算 16 位 SHA-1，
 *     题号变化与选项顺序重排均命中同一条目。
 *  3. 选项字母无关存储：单选/多选存规范化选项原文数组，判断存 boolean，填空存字符串数组；
 *     命中时按当前页面选项文本精确重映射回字母，若文案变更或存在重复歧义则安全 miss。
 *  4. 防污染：仅整卷全对（allCorrect === true）才晋升 verified 并允许 0 token 自动填涂；
 *     非满分轮次只标记 suspect（且不降级既有 verified 条目），下次抽到时提示模型定点核查。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export function normText(s) {
  return String(s || '')
    .replace(/[\u200b-\u200d\ufeff]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .toLowerCase();
}

/** 题干规范化：在 normText 基础上剥离常见题号前缀（如 "1."、"（2）"、"3、"），不误伤年份如 "2024年"。 */
export function normStem(s) {
  let t = normText(s);
  t = t.replace(/^(?:第\s*\d{1,3}\s*题\s*)/, '');
  t = t.replace(/^(?:[（(]\s*\d{1,3}\s*[)）]\s*)/, '');
  t = t.replace(/^(?:q?\d{1,3}\s*[.、．:：)）]\s*)/, '');
  return t.trim();
}

export function canonicalType(t) {
  const s = String(t || '').trim().toLowerCase();
  if (/^(single|单选|单项选择题)$/.test(s) || /单选/.test(s)) return 'single';
  if (/^(multi|multiple|多选|多项选择题|不定项)$/.test(s) || /多选|不定项/.test(s)) return 'multiple';
  if (/^(judge|判断|判断题)$/.test(s) || /判断/.test(s)) return 'judge';
  if (/^(fill|blank|填空|填空题)$/.test(s) || /填空/.test(s)) return 'fill';
  return 'unknown';
}

export function judgeBoolOfText(text) {
  const t = normText(text).replace(/[。.!！]/g, '');
  if (/^(对|正确|是|√|✓|true|t|yes|y)$/.test(t)) return true;
  if (/^(错|错误|否|×|✗|x|false|f|no|n)$/.test(t)) return false;
  return null;
}

/** 把智慧树（num/letter）与 MOOC（id/key）题面统一为内部结构。 */
export function normalizeQuestionShape(q) {
  const qid = q.id != null ? String(q.id) : String(q.num ?? '');
  const type = canonicalType(q.type);
  const rawStem = String(q.stem || '').replace(/[\u200b-\u200d\ufeff]/g, '').trim();
  const stem = normStem(rawStem);
  const options = (Array.isArray(q.options) ? q.options : []).map((o, idx) => {
    const letter = String(o.letter ?? o.key ?? String.fromCharCode(65 + idx))
      .trim()
      .replace(/[.、．:：]$/, '')
      .toUpperCase();
    const text = String(o.text || '').replace(/[\u200b-\u200d\ufeff]/g, '').trim();
    return { letter, text, norm: normText(text) };
  });
  const blanks = Number(q.blanks || 0);
  return { qid, type, rawStem, stem, options, blanks };
}

/** 计算与题号、选项顺序无关的 16 位 SHA-1 指纹。 */
export function fingerprintQuestion(q) {
  const nq = normalizeQuestionShape(q);
  let canonical;
  if (nq.type === 'judge') {
    canonical = { t: 'judge', s: nq.stem };
  } else if (nq.type === 'fill') {
    canonical = { t: 'fill', s: nq.stem, b: nq.blanks };
  } else {
    canonical = {
      t: nq.type,
      s: nq.stem,
      o: nq.options.map((o) => o.norm).sort(),
      ...(nq.blanks ? { b: nq.blanks } : {}),
    };
  }
  return crypto.createHash('sha1').update(JSON.stringify(canonical)).digest('hex').slice(0, 16);
}

/** 从平台答案（字母 / boolean / 字符串数组）提取与选项顺序无关的值，供题库存档；不安全时返回 null。 */
export function extractAnswerValues(q, rawAnswer) {
  if (rawAnswer === undefined || rawAnswer === null) return null;
  const nq = normalizeQuestionShape(q);
  if (nq.type === 'unknown') return null;

  if (nq.type === 'judge') {
    if (typeof rawAnswer === 'boolean') return rawAnswer;
    const one = Array.isArray(rawAnswer) ? rawAnswer[0] : rawAnswer;
    if (typeof one === 'boolean') return one;
    const direct = judgeBoolOfText(one);
    if (direct !== null) return direct;
    const letter = String(one || '').trim().replace(/[.、．]$/, '').toUpperCase();
    const opt = nq.options.find((o) => o.letter === letter);
    if (opt) {
      const b = judgeBoolOfText(opt.text);
      if (b !== null) return b;
      if (!opt.norm && nq.options.length === 2) {
        if (letter === 'A') return true;
        if (letter === 'B') return false;
      }
    }
    return null;
  }

  if (nq.type === 'fill') {
    const arr = (Array.isArray(rawAnswer) ? rawAnswer : [rawAnswer]).map((x) => String(x ?? '').trim());
    if (!arr.length || arr.some((x) => !x)) return null;
    if (nq.blanks > 0 && arr.length !== nq.blanks) return null;
    return arr;
  }

  // single / multiple
  let letters = [];
  const rawList = Array.isArray(rawAnswer) ? rawAnswer : [rawAnswer];
  for (const item of rawList) {
    const s = String(item || '').trim();
    if (!s) continue;
    const cleaned = s.replace(/[\s,，、;；|/]+/g, '');
    if (/^[A-Ha-h]+$/.test(cleaned)) {
      letters.push(...cleaned.toUpperCase().split(''));
    } else {
      // 允许传入选项原文
      const nm = normText(s);
      const hit = nq.options.find((o) => o.norm === nm);
      if (hit) letters.push(hit.letter);
      else return null;
    }
  }
  letters = [...new Set(letters)];
  if (!letters.length) return null;
  if (nq.type === 'single' && letters.length !== 1) return null;

  // 检查选项文本是否存在重复：若选中项文本在多个选项里重复，文本重映射会产生歧义，不入库。
  const normCounts = new Map();
  for (const o of nq.options) normCounts.set(o.norm, (normCounts.get(o.norm) || 0) + 1);

  const values = [];
  for (const l of letters) {
    const opt = nq.options.find((o) => o.letter === l);
    if (!opt || !opt.norm || normCounts.get(opt.norm) > 1) return null;
    values.push(opt.norm);
  }
  return values.sort();
}

/** 把题库中与顺序无关的 answerValues 重映射为当前题面的目标格式（format = 'zhs' | 'mooc'）。 */
export function remapAnswerValues(q, answerValues, format = 'zhs') {
  if (answerValues === undefined || answerValues === null) return null;
  const nq = normalizeQuestionShape(q);
  if (nq.type === 'unknown') return null;

  if (nq.type === 'judge') {
    if (typeof answerValues !== 'boolean') return null;
    if (format === 'mooc') return answerValues;
    const matches = nq.options.filter((o) => judgeBoolOfText(o.text) === answerValues);
    if (matches.length === 1) return [matches[0].letter];
    if (nq.options.length === 2 && nq.options.every((o) => !o.norm)) {
      return [answerValues ? 'A' : 'B'];
    }
    return null;
  }

  if (nq.type === 'fill') {
    if (!Array.isArray(answerValues) || !answerValues.length) return null;
    if (nq.blanks > 0 && answerValues.length !== nq.blanks) return null;
    return [...answerValues];
  }

  // single / multiple
  if (!Array.isArray(answerValues) || !answerValues.length) return null;
  if (nq.type === 'single' && answerValues.length !== 1) return null;

  const matchedLetters = [];
  for (const val of answerValues) {
    const hits = nq.options.filter((o) => o.norm === val);
    if (hits.length !== 1) return null; // 文案变更或存在重复选项 → 安全 miss
    matchedLetters.push(hits[0].letter);
  }
  // 按当前题面选项出现顺序排列，保持稳定
  const order = new Map(nq.options.map((o, i) => [o.letter, i]));
  const uniqueLetters = [...new Set(matchedLetters)].sort((a, b) => (order.get(a) ?? 99) - (order.get(b) ?? 99));
  if (uniqueLetters.length !== answerValues.length) return null;

  if (format === 'mooc') return nq.type === 'single' ? uniqueLetters[0] : uniqueLetters;
  return uniqueLetters;
}

export function emptyBank() {
  return { schema: 2, updatedAt: new Date().toISOString(), entries: {} };
}

export function loadBank(bankPath) {
  if (!bankPath || !fs.existsSync(bankPath)) return emptyBank();
  try {
    const data = JSON.parse(fs.readFileSync(bankPath, 'utf8'));
    if (data && typeof data === 'object' && data.entries && typeof data.entries === 'object') {
      return data;
    }
  } catch (err) {
    const bak = `${bankPath}.corrupt-${Date.now()}`;
    try { fs.renameSync(bankPath, bak); } catch { /* ignore */ }
    console.error(`!! question-bank 解析失败（${err.message}），已备份为 ${path.basename(bak)}，按空题库继续`);
  }
  return emptyBank();
}

export function saveBank(bankPath, bank) {
  fs.mkdirSync(path.dirname(bankPath), { recursive: true });
  const payload = { ...bank, schema: 2, updatedAt: new Date().toISOString() };
  const tmp = `${bankPath}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(payload));
  fs.renameSync(tmp, bankPath);
  return bankPath;
}

/** 从规范化题目和答案值还原原始大小写/原文选项文本，按当前选项展示顺序排列。 */
export function extractAnswerTexts(nq, answerValues) {
  if (answerValues === undefined || answerValues === null) return [];
  const shape = nq && typeof nq.rawStem === 'string' && Array.isArray(nq.options)
    ? nq
    : normalizeQuestionShape(nq || {});
  if (shape.type === 'judge') return [answerValues ? '正确' : '错误'];
  if (shape.type === 'fill') {
    return Array.isArray(answerValues) ? [...answerValues] : [String(answerValues)];
  }
  if (shape.type === 'single' || shape.type === 'multiple') {
    const vals = Array.isArray(answerValues) ? answerValues : [answerValues];
    const valSet = new Set(vals);
    const texts = [];
    const matched = new Set();
    for (const o of shape.options) {
      if (valSet.has(o.norm) && !matched.has(o.norm)) {
        texts.push(o.text);
        matched.add(o.norm);
      }
    }
    for (const val of vals) {
      if (!matched.has(val)) texts.push(val);
    }
    return texts;
  }
  return [];
}

const SOURCE_PLATFORM_MAP = {
  zhs: 'zhihuishu',
  zhihuishu: 'zhihuishu',
  mooc: 'mooc',
  spoc: 'spoc',
};

function parseSourceFallback(source) {
  const s = String(source || '').trim();
  if (!s) return {};
  const parts = s.split(':');
  const rawPlat = (parts[0] || '').trim().toLowerCase();
  const platform = SOURCE_PLATFORM_MAP[rawPlat] || (parts.length >= 2 ? rawPlat : '');
  const course = (parts[1] || '').trim();
  const topic = parts.slice(2).join(':').trim();
  const out = {};
  if (platform) out.platform = platform;
  if (course) out.course = course;
  if (topic) out.topic = topic;
  return out;
}

/** 合并题目来源元数据：显式字段优先，其次保留既有较完整名称，最后从 source 解析兜底码。 */
export function mergeMeta(prevMeta, nextMeta, source = '') {
  const prev = prevMeta && typeof prevMeta === 'object' ? prevMeta : {};
  const next = nextMeta && typeof nextMeta === 'object' ? nextMeta : {};
  const fallback = parseSourceFallback(source);
  const out = {};
  for (const field of ['platform', 'course', 'topic', 'taskTitle']) {
    const n = typeof next[field] === 'string' ? next[field].trim() : '';
    const p = typeof prev[field] === 'string' ? prev[field].trim() : '';
    const f = typeof fallback[field] === 'string' ? fallback[field].trim() : '';
    const val = n || p || f;
    if (val) out[field] = val;
  }
  return out;
}

function mergeSources(prevSources, prevSource, source) {
  const list = [];
  const seed = Array.isArray(prevSources) ? prevSources : (prevSource ? [prevSource] : []);
  for (const item of seed) {
    const s = String(item || '').trim();
    if (s && !list.includes(s)) list.push(s);
  }
  const cur = String(source || '').trim();
  if (cur) {
    const idx = list.indexOf(cur);
    if (idx >= 0) list.splice(idx, 1);
    list.push(cur);
  }
  return list.slice(-5);
}

/**
 * 查本地题库：
 *  - allowAutoFill=true（练习/测验默认）：仅 status==='verified' 且精确重映射成功的题进入 resolved，其余进入 unsolved。
 *  - allowAutoFill=false（考试复审场景）：所有题均进入 unsolved 供模型复查，但 verified 题会附带 bankHint 减少重复搜索。
 */
export function resolveQuestionsFromBank(bank, questions, { format = 'zhs', allowAutoFill = true, keyPrefix = '' } = {}) {
  const entries = bank?.entries || {};
  const resolved = {};
  const unsolved = [];
  let hit = 0;
  let suspect = 0;

  for (const q of questions || []) {
    const nq = normalizeQuestionShape(q);
    const outQid = keyPrefix ? `${keyPrefix}::${nq.qid}` : nq.qid;
    const hash = fingerprintQuestion(q);
    const entry = entries[hash];

    let mapped = null;
    if (entry && entry.status === 'verified') {
      mapped = remapAnswerValues(q, entry.answerValues, format);
    }

    if (mapped !== null && allowAutoFill) {
      resolved[nq.qid] = mapped;
      hit += 1;
      continue;
    }

    const item = {
      qid: outQid,
      type: nq.type,
      stem: nq.rawStem,
      ...(nq.options.length ? { opts: nq.options.map((o) => [o.letter, o.text]) } : {}),
      ...(nq.blanks ? { blanks: nq.blanks } : {}),
    };

    if (mapped !== null && !allowAutoFill) {
      item.bankHint = mapped;
      hit += 1;
    } else if (entry && entry.status === 'suspect') {
      suspect += 1;
      const last = Array.isArray(entry.suspectHistory) && entry.suspectHistory.length
        ? entry.suspectHistory[entry.suspectHistory.length - 1]
        : null;
      item.suspect = last ? { prevTried: last.values } : true;
    }
    unsolved.push(item);
  }

  return {
    resolved,
    unsolved,
    stats: {
      total: (questions || []).length,
      hit,
      miss: (questions || []).length - hit,
      suspect,
    },
  };
}

/** 从任意答案结构里按 qid/num 读取某题原始答案。 */
export function pickAnswerForQuestion(answersRaw, q) {
  if (!answersRaw) return undefined;
  const map = answersRaw.answers && typeof answersRaw.answers === 'object' ? answersRaw.answers : answersRaw;
  const nq = normalizeQuestionShape(q);
  if (Array.isArray(map)) {
    const found = map.find((x) => {
      const k = x?.id ?? x?.qid ?? x?.num ?? x?.question ?? x?.n;
      return k != null && (String(k) === nq.qid || (q.num != null && Number(k) === Number(q.num)));
    });
    return found ? (found.answer ?? found.answers ?? found.value) : undefined;
  }
  if (map[nq.qid] !== undefined) return map[nq.qid];
  if (q.num != null && map[String(q.num)] !== undefined) return map[String(q.num)];
  if (q.id != null && map[String(q.id)] !== undefined) return map[String(q.id)];
  return undefined;
}

/**
 * 提交出分后写回题库：
 *  - allCorrect === true → 整卷题目全部晋升为 verified（可 0 token 自动填涂）；
 *  - allCorrect === false → 保持既有 verified 不变，其余题目记为 suspect（不自动填涂，下次触发核查）。
 */
export function recordAttemptOutcome(bank, questions, answersMap, { allCorrect = false, source = '', meta = null } = {}) {
  if (!bank.entries) bank.entries = {};
  const now = new Date().toISOString();
  let verifiedAdded = 0;
  let suspectMarked = 0;
  let skipped = 0;

  for (const q of questions || []) {
    const rawVal = pickAnswerForQuestion(answersMap, q);
    const values = extractAnswerValues(q, rawVal);
    if (values === null) { skipped += 1; continue; }

    const nq = normalizeQuestionShape(q);
    const hash = fingerprintQuestion(q);
    const prev = bank.entries[hash];
    const stem = nq.rawStem || prev?.stem || '';
    const stemPreview = stem.slice(0, 80);
    const options = nq.options.length
      ? nq.options.map((o) => o.text)
      : (Array.isArray(prev?.options) ? prev.options : []);
    const blanks = nq.blanks || prev?.blanks || 0;
    const mergedMeta = mergeMeta(prev?.meta, meta, source);
    const sources = mergeSources(prev?.sources, prev?.source, source);
    const attempts = (prev?.attempts || 0) + 1;

    if (allCorrect) {
      const prevHist = Array.isArray(prev?.suspectHistory) && prev.suspectHistory.length
        ? prev.suspectHistory
        : null;
      bank.entries[hash] = {
        type: nq.type,
        stem,
        stemPreview,
        options,
        ...(blanks > 0 ? { blanks } : {}),
        status: 'verified',
        answerValues: values,
        answerTexts: extractAnswerTexts(nq, values),
        verifiedCount: (prev?.status === 'verified' ? (prev.verifiedCount || 1) : 0) + 1,
        verifiedAt: now,
        attempts,
        wrongCount: prev?.wrongCount || 0,
        ...(prevHist ? { suspectHistory: prevHist } : {}),
        meta: mergedMeta,
        sources,
        source: source || prev?.source || '',
      };
      verifiedAdded += 1;
    } else {
      // 严禁把已经 verified 的题降级成 suspect；仅补齐旧 v1 缺失的复盘字段并递增 attempts
      if (prev && prev.status === 'verified') {
        const enrichedStem = prev.stem || stem;
        const enrichedOpts = Array.isArray(prev.options) && prev.options.length ? prev.options : options;
        const enrichedBlanks = prev.blanks || blanks;
        const enrichedTexts = Array.isArray(prev.answerTexts) && prev.answerTexts.length
          ? prev.answerTexts
          : extractAnswerTexts(nq, prev.answerValues);
        const prevHist = Array.isArray(prev.suspectHistory) && prev.suspectHistory.length
          ? prev.suspectHistory
          : null;
        bank.entries[hash] = {
          ...prev,
          type: prev.type || nq.type,
          stem: enrichedStem,
          stemPreview: (enrichedStem || prev.stemPreview || '').slice(0, 80),
          options: enrichedOpts,
          ...(enrichedBlanks > 0 ? { blanks: enrichedBlanks } : {}),
          status: 'verified',
          answerValues: prev.answerValues,
          answerTexts: enrichedTexts,
          verifiedCount: prev.verifiedCount || 1,
          ...(prev.verifiedAt ? { verifiedAt: prev.verifiedAt } : {}),
          attempts,
          wrongCount: prev.wrongCount || 0,
          ...(prevHist ? { suspectHistory: prevHist } : {}),
          meta: mergedMeta,
          sources,
          source: prev.source || source || '',
        };
        continue;
      }
      const hist = Array.isArray(prev?.suspectHistory) ? prev.suspectHistory.slice() : [];
      const sig = JSON.stringify(values);
      if (!hist.some((h) => JSON.stringify(h.values) === sig)) {
        hist.push({ at: now, values, texts: extractAnswerTexts(nq, values), source });
      }
      bank.entries[hash] = {
        type: nq.type,
        stem,
        stemPreview,
        options,
        ...(blanks > 0 ? { blanks } : {}),
        status: 'suspect',
        suspectHistory: hist.slice(-3),
        attempts,
        wrongCount: (prev?.wrongCount || 0) + 1,
        meta: mergedMeta,
        sources,
        updatedAt: now,
      };
      suspectMarked += 1;
    }
  }

  return { verifiedAdded, suspectMarked, skipped };
}

/**
 * 合并题库缓存命中项与外部（子代理）新答项：外部显式给出的答案优先级高于缓存。
 */
export function mergeSolvedAnswers(resolvedFromBank, solvedRaw, questions) {
  const merged = { ...(resolvedFromBank || {}) };
  if (solvedRaw) {
    for (const q of questions || []) {
      const v = pickAnswerForQuestion(solvedRaw, q);
      if (v !== undefined && v !== null) {
        const nq = normalizeQuestionShape(q);
        merged[nq.qid] = v;
      }
    }
  }
  return merged;
}

/**
 * 构造极简待答包（专供短命无状态子代理读取，不含课程名/知识点名/URL/账号）。
 */
export function buildCompactUnsolvedBundle(items, { mode = 'practice', fmt = 'zhs', batchMeta = null } = {}) {
  const searchRule = mode === 'exam'
    ? '先整卷直答并标疑题/反向题/多选题，仅对标注题定向联网检索并独立复查'
    : '常规题直接推理禁联网检索；仅suspect或低置信题定向联网检索(单题<=2次)';
  const outFmt = fmt === 'mooc'
    ? '紧凑JSON对象:{"qid":"A"或["A","C"]或true/false或["空1"]}，禁写解释'
    : '紧凑JSON对象:{"题号":["A"]或["B","D"]}，判断A=对B=错，禁写解释';
  return {
    v: 2,
    mode,
    fmt,
    rules: `${searchRule}；输出${outFmt}`,
    ...(batchMeta ? { batch: batchMeta } : {}),
    items,
  };
}

/** 题库统计摘要（供 status / monitor 使用）。 */
export function bankStats(bank) {
  const entries = Object.values(bank?.entries || {});
  const verified = entries.filter((e) => e.status === 'verified').length;
  const suspect = entries.filter((e) => e.status === 'suspect').length;
  const withMistakes = entries.filter((e) => e.status === 'suspect' || (e.wrongCount || 0) > 0).length;
  return { total: entries.length, verified, suspect, withMistakes };
}
