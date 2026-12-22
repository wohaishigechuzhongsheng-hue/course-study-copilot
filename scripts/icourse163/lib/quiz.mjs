/**
 * 单元测验/作业客观题：抓题 → pending-questions → 外部 answers → 回填 → 校验 → 提交。
 * 适配层绝不生成答案；缺答案、类型不明、回填未通过校验时都不提交。
 *
 * 抓题是纯 DOM 启发式：公开登录后页面不可见，以下 class 关键词/结构均未实测。
 * 可用 --question-selector CSS 指定真正的一题容器；仍建议先人工核对 pending 文件。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  UserError, sleep, norm, truncate, nowIso, readJson, writeJson, stableKey,
} from './util.mjs';
import { clickButton, clickIfPresent, pageText, waitFor } from './page.mjs';
import {
  loadBank, saveBank, resolveQuestionsFromBank, recordAttemptOutcome,
  mergeSolvedAnswers, buildCompactUnsolvedBundle,
} from '../../v2/question-bank.mjs';

/** 从提交确认文案中解析得分与满分判定（如 "本次得分为：35.00/35.00" 或 "得分：100/100"）。 */
export function parseQuizScore(text) {
  const s = String(text || '');
  const m = s.match(/(?:本次得分为|本次得分|最终得分|得分|成绩)[：:]\s*([\d.]+)\s*\/\s*([\d.]+)/);
  if (!m) return null;
  const score = Number(m[1]);
  const totalScore = Number(m[2]);
  if (!Number.isFinite(score) || !Number.isFinite(totalScore) || totalScore <= 0) return null;
  return { score, totalScore, allCorrect: Math.abs(score - totalScore) < 1e-6 };
}

/** 把批量答案（键为 "<taskId>::<qid>"）拆分为按 taskId 分组的单测验 answers 对象。 */
export function splitBatchAnswers(batchRaw) {
  const map = batchRaw && typeof batchRaw === 'object' && batchRaw.answers && typeof batchRaw.answers === 'object'
    ? batchRaw.answers
    : batchRaw;
  if (!map || typeof map !== 'object' || Array.isArray(map)) {
    throw new UserError('批量答案文件必须是对象（键形如 "<taskId>::q1"）。', 'INVALID_BATCH_ANSWERS');
  }
  const grouped = {};
  for (const [k, v] of Object.entries(map)) {
    const idx = k.indexOf('::');
    if (idx <= 0) continue;
    const taskId = k.slice(0, idx);
    const qid = k.slice(idx + 2);
    if (!qid) continue;
    if (!grouped[taskId]) grouped[taskId] = { schema: 1, answers: {} };
    grouped[taskId].answers[qid] = v;
  }
  return grouped;
}

/** 合并多个待答测验的未命中题目为单一紧凑待答包（供 1 次短命子代理批处理）。 */
export function buildBatchUnsolvedFromWorkdir(ws, taskIds) {
  const bank = loadBank(ws.questionBankPath());
  const allItems = [];
  const taskList = [];
  let totalQuestions = 0;
  let cachedQuestions = 0;
  let suspectQuestions = 0;

  for (const taskId of taskIds) {
    const pf = ws.pendingQuestionsPath(taskId);
    if (!fs.existsSync(pf)) continue;
    const pending = readJson(pf, null);
    if (!pending || !Array.isArray(pending.questions) || !pending.questions.length) continue;
    const lookup = resolveQuestionsFromBank(bank, pending.questions, { format: 'mooc', allowAutoFill: true, keyPrefix: taskId });
    totalQuestions += lookup.stats.total;
    cachedQuestions += lookup.stats.hit;
    suspectQuestions += lookup.stats.suspect;
    if (lookup.unsolved.length) {
      allItems.push(...lookup.unsolved);
      taskList.push({ taskId, total: lookup.stats.total, cached: lookup.stats.hit, unsolved: lookup.unsolved.length });
    }
  }

  const outPath = ws.batchUnsolvedPath();
  if (allItems.length) {
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    const bundle = buildCompactUnsolvedBundle(allItems, {
      mode: 'quiz',
      fmt: 'mooc',
      batchMeta: { tasks: taskList.length, totalQuestions, cachedQuestions, unsolvedQuestions: allItems.length },
    });
    fs.writeFileSync(outPath, JSON.stringify(bundle), 'utf8');
  }
  return {
    batchFile: allItems.length ? outPath : null,
    tasks: taskList,
    totalQuestions,
    cachedQuestions,
    unsolvedQuestions: allItems.length,
    suspectQuestions,
  };
}

const OPTION_WORDS = /多选|多项选择|不定项|单选|单项选择|判断|填空|简答|问答|论述|名词解释/;

/** 在浏览器里执行：op = extract | fill。所有 DOM 引用只存在于本次调用。 */
export async function pageQuizOp(payload) {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const visible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  const textOf = (el) => norm(el?.innerText || el?.textContent || '');
  const clsOf = (el) => typeof el?.className === 'string' ? el.className : '';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const stripMarker = (s) => norm(s).replace(/^[（(]?\s*[A-Ha-h]\s*[)）\.、．:：]\s*/, '').trim();
  const nativeOptions = (root) => [...root.querySelectorAll('input[type="radio"],input[type="checkbox"]')].filter((i) => !i.disabled);
  const fillControls = (root) => [...root.querySelectorAll('input[type="text"],input:not([type]),textarea,[contenteditable="true"]')].filter((el) => visible(el) && !el.disabled && !el.readOnly && !el.closest('label'));
  const customOptionSelector = '[class*="option"],[class*="choice"],[class*="select-item"],[class*="answer-item"],[role="radio"],[role="checkbox"],[role="option"]';
  const customOptions = (root, native) => {
    if (native.length) return [];
    let nodes = [...root.querySelectorAll(customOptionSelector)].filter(visible).filter((el) => {
      const c = clsOf(el);
      const t = textOf(el);
      return t.length >= 1 && t.length <= 400 && !/options?-?list|choice-?list|answer-?sheet|question|subject/i.test(c);
    });
    // 只保留最深层选项，剔除包住整组选项的父容器。
    nodes = nodes.filter((el) => !nodes.some((other) => other !== el && el.contains(other)));
    if (nodes.length < 2) {
      // 备选：形如 “A. xxx” 的短文本叶节点（不猜没有标号的文本）。
      const leaf = [...root.querySelectorAll('li,label,div,span,a,p')].filter(visible).filter((el) => {
        const t = textOf(el);
        return t.length <= 300 && /^[（(]?[A-H][)）\.、．:：]\s*\S/.test(t) && ![...el.children].some((ch) => /^[（(]?[A-H][)）\.、．:：]\s*\S/.test(textOf(ch)));
      });
      nodes = leaf;
    }
    return [...new Set(nodes)];
  };
  const optionState = (opt) => {
    if (opt.input) return { known: true, active: !!opt.input.checked };
    const el = opt.el;
    const aria = el.getAttribute('aria-checked') ?? el.getAttribute('aria-selected');
    if (aria === 'true') return { known: true, active: true };
    if (aria === 'false') return { known: true, active: false };
    const c = clsOf(el) + ' ' + clsOf(el.querySelector('*'));
    if (/(^|[\s_-])(selected|active|checked|chosen|cur|on)([\s_-]|$)/i.test(c)) return { known: true, active: true };
    if (/(^|[\s_-])(unselected|unchecked)([\s_-]|$)/i.test(c)) return { known: true, active: false };
    return { known: false, active: false };
  };
  const judgeValue = (text) => {
    const t = norm(text).replace(/[。.!！]/g, '').toLowerCase();
    if (/^(对|正确|是|√|✓|true|t|yes|y)$/.test(t)) return true;
    if (/^(错|错误|否|×|✗|x|false|f|no|n)$/.test(t)) return false;
    return null;
  };
  const typeFrom = (raw, native, opts, blankCount = 0) => {
    if (/多选|多项选择|不定项/.test(raw)) return 'multiple';
    if (/单选|单项选择/.test(raw)) return 'single';
    if (/判断题|判断正误|判断对错|^\s*(?:判断|对错题)/m.test(raw)) return 'judge';
    if (/填空题|填空/.test(raw)) return 'fill';
    if (native.some((i) => i.type === 'checkbox')) return 'multiple';
    if (opts.length === 2 && opts.every((o) => judgeValue(o.text) !== null) && new Set(opts.map((o) => judgeValue(o.text))).size === 2) return 'judge';
    if (native.some((i) => i.type === 'radio')) return 'single';
    if (opts.length >= 2 && opts.length <= 8) return 'single';
    if (!opts.length && blankCount > 0) return 'fill';
    return 'unknown';
  };

  function parseContainer(root, idx) {
    const native = nativeOptions(root);
    let optionEls = [];
    if (native.length) {
      optionEls = native.map((input) => {
        let label = input.closest('label');
        if (!label && input.id) label = document.querySelector(`label[for="${CSS.escape(input.id)}"]`);
        if (!label) label = input.parentElement;
        let t = textOf(label);
        if (!t || t === norm(input.value)) t = norm(input.getAttribute('aria-label') || input.value || '');
        return { el: label || input, input, text: stripMarker(t) || t };
      });
    } else {
      optionEls = customOptions(root, native).map((el) => {
        const ownText = [...el.childNodes].filter((n) => n.nodeType === Node.TEXT_NODE).map((n) => n.textContent).join(' ');
        const t = norm(ownText).length >= 2 ? norm(el.innerText || el.textContent) : textOf(el);
        return { el, input: null, text: stripMarker(t) || t };
      });
    }
    optionEls = optionEls.filter((o) => o.text && o.text.length <= 400);
    const blanks = fillControls(root).filter((el) => !optionEls.some((o) => o.el === el || o.el.contains(el)));
    const raw = textOf(root);
    const type = typeFrom(raw, native, optionEls, blanks.length);
    if (!optionEls.length && !blanks.length) return null;
    if (type === 'unknown') return { type, options: optionEls, blanks, raw, stem: raw };
    let stem = raw;
    // 去掉行首题型/分值提示，再按选项文本从题干中剥离，保留原题编号。
    for (const o of optionEls) {
      if (!o.text) continue;
      const i = stem.indexOf(o.text);
      if (i >= 0) stem = (stem.slice(0, i) + ' ' + stem.slice(i + o.text.length)).replace(/\s+/g, ' ').trim();
    }
    stem = stem.replace(/^\s*(?:单选题|多选题|判断题|填空题|单项选择题|多项选择题)\s*[（(]?\s*\d*\s*分?\s*[)）]?\s*/, '').trim();
    if (!stem) stem = raw;
    return { type, options: optionEls, blanks, raw, stem: stem.slice(0, 1200) };
  }

  function extractModel() {
    const override = payload.questionSelector;
    let roots = [];
    if (override) {
      roots = [...document.querySelectorAll(override)].filter(visible);
    } else {
      const pos = /(question|subject|timu|ti-item|exam-item|quiz-item|exercise-item|problem|paper-item)/i;
      const neg = /(option|choice|list|nav|header|footer|toolbar|button|btn|analysis|answer-card|card|sheet|sidebar|title|stem)/i;
      const all = [...document.querySelectorAll('body *')].filter(visible).filter((el) => {
        const c = clsOf(el);
        return c && pos.test(c) && !neg.test(c) && textOf(el).length >= 2;
      });
      const withControls = all.filter((el) => {
        if (nativeOptions(el).length || fillControls(el).length) return true;
        return [...el.querySelectorAll(customOptionSelector)].filter(visible).length >= 2;
      });
      // 去掉包含其他候选的外层列表容器。
      roots = withControls.filter((el) => !withControls.some((other) => other !== el && el.contains(other)));
      if (!roots.length) {
        const inferred = [];
        for (const input of [...document.querySelectorAll('input[type="radio"],input[type="checkbox"]')].filter((i) => !i.disabled)) {
          const r = input.closest('li,fieldset,[class*="item"],[class*="question"],[class*="subject"],[class*="problem"]') || input.parentElement?.parentElement;
          if (r && !inferred.some((x) => x === r || x.contains(r) || r.contains(x))) inferred.push(r);
        }
        for (const input of [...document.querySelectorAll('input[type="text"],input:not([type]),textarea,[contenteditable="true"]')].filter(visible)) {
          const r = input.closest('li,fieldset,[class*="item"],[class*="question"],[class*="subject"],[class*="problem"]') || input.parentElement?.parentElement;
          if (r && !inferred.some((x) => x === r || x.contains(r) || r.contains(x))) inferred.push(r);
        }
        roots = inferred.filter((r) => r !== document.body && r !== document.documentElement);
      }
    }
    const parsed = [];
    for (const root of roots) {
      const q = parseContainer(root, parsed.length);
      if (q) parsed.push({ root, ...q });
    }
    return { parsed, override: override || null };
  }

  if (payload.op === 'extract') {
    const { parsed, override } = extractModel();
    const warnings = [];
    const questions = parsed.map((q, i) => ({
      id: `q${i + 1}`, index: i, type: q.type, stem: q.stem,
      options: q.options.map((o, j) => ({ key: String.fromCharCode(65 + j), text: o.text })),
      blanks: q.type === 'fill' ? q.blanks.length : 0,
      ...(q.type === 'unknown' ? { rawText: q.raw.slice(0, 600) } : {}),
    }));
    if (!questions.length) warnings.push('没有识别到题目容器。可能是页面未进入答题态、内容在 iframe、或 class 与假设不同；请用 --question-selector 指定一题容器。');
    if (parsed.some((q) => !q.options.length && !q.blanks.length)) warnings.push('存在没有选项/填空控件的候选容器，已忽略。');
    return {
      href: location.href, title: document.title, extractedAt: new Date().toISOString(),
      tested: false, selectorOverride: override, questions, warnings,
      diagnostics: { containers: parsed.length, nativeInputs: document.querySelectorAll('input[type=radio],input[type=checkbox]').length, iframes: document.querySelectorAll('iframe').length },
    };
  }

  if (payload.op === 'fill') {
    const { parsed } = extractModel();
    const answers = payload.answers || {};
    const results = [];
    const clickOption = async (opt) => {
      if (opt.input) {
        if (!opt.input.checked) opt.input.click();
      } else {
        opt.el.scrollIntoView({ block: 'center' });
        opt.el.click();
      }
      await sleep(80);
    };
    for (let i = 0; i < parsed.length; i += 1) {
      const q = parsed[i];
      const id = `q${i + 1}`;
      const desired = answers[id];
      try {
        if (desired === undefined || desired === null) throw new Error('answers 缺少该题');
        if (q.type === 'fill') {
          const values = Array.isArray(desired) ? desired : [desired];
          if (values.length !== q.blanks.length) throw new Error(`填空数量不符：页面 ${q.blanks.length}，答案 ${values.length}`);
          for (let j = 0; j < q.blanks.length; j += 1) {
            const el = q.blanks[j];
            const value = String(values[j]);
            el.scrollIntoView({ block: 'center' });
            if (el.isContentEditable) {
              el.focus();
              el.textContent = value;
              el.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: value }));
            } else {
              const proto = el instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
              const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
              if (setter) setter.call(el, value); else el.value = value;
              el.dispatchEvent(new Event('input', { bubbles: true }));
              el.dispatchEvent(new Event('change', { bubbles: true }));
              el.blur();
            }
            await sleep(60);
          }
          results.push({ id, type: q.type, attempted: true });
          continue;
        }
        if (q.type === 'single' || q.type === 'multiple' || q.type === 'judge') {
          const wantKeys = q.type === 'judge' ? null : (Array.isArray(desired) ? desired : [desired]).map((x) => String(x).toUpperCase());
          if (q.type === 'judge') {
            const matches = q.options.filter((o) => judgeValue(o.text) === desired);
            if (matches.length !== 1) throw new Error(`无法把判断答案 ${JSON.stringify(desired)} 对应到唯一选项：${q.options.map((o) => o.text).join(' / ')}`);
            await clickOption(matches[0]);
          } else if (q.type === 'single') {
            const opt = q.options.find((o, j) => String.fromCharCode(65 + j) === wantKeys[0]);
            if (!opt) throw new Error(`找不到选项 ${wantKeys[0]}`);
            await clickOption(opt);
          } else {
            for (let j = 0; j < q.options.length; j += 1) {
              const opt = q.options[j];
              const want = wantKeys.includes(String.fromCharCode(65 + j));
              const st = optionState(opt);
              if (opt.input) { if (opt.input.checked !== want) await clickOption(opt); }
              else if (want && !st.active) await clickOption(opt);
              else if (!want && st.known && st.active) await clickOption(opt);
            }
          }
          results.push({ id, type: q.type, attempted: true });
          continue;
        }
        throw new Error(`题型 ${q.type} 不支持自动回填`);
      } catch (err) {
        results.push({ id, type: q.type, attempted: false, error: String(err?.message || err) });
      }
    }
    await sleep(350);
    // 重新读取状态做回填校验；DOM 若重绘，旧引用不能作为证据。
    const { parsed: after } = extractModel();
    const checks = [];
    for (let i = 0; i < after.length; i += 1) {
      const q = after[i];
      const id = `q${i + 1}`;
      const desired = answers[id];
      const attempt = results.find((r) => r.id === id);
      if (!attempt || attempt.attempted === false) { checks.push({ id, type: q.type, ok: false, known: true, detail: attempt?.error || '未尝试' }); continue; }
      try {
        if (q.type === 'fill') {
          const values = (Array.isArray(desired) ? desired : [desired]).map(String);
          const actual = q.blanks.map((el) => el.isContentEditable ? norm(el.innerText || el.textContent) : String(el.value ?? '').trim());
          const ok = actual.length === values.length && actual.every((v, j) => v === values[j].trim());
          checks.push({ id, type: q.type, ok, known: true, detail: ok ? '填空读回一致' : `读回 ${JSON.stringify(actual)}` });
        } else if (q.type === 'judge') {
          const active = q.options.filter((o) => optionState(o).active);
          const known = q.options.every((o) => optionState(o).known);
          const mapped = active.map((o) => judgeValue(o.text));
          const ok = known ? active.length === 1 && mapped[0] === desired : null;
          checks.push({ id, type: q.type, ok, known, detail: known ? `选中 ${active.map((o) => o.text).join(' / ') || '无'}` : '自绘选项没有可识别的选中状态' });
        } else {
          const want = q.type === 'single' ? [String(desired).toUpperCase()] : desired.map((x) => String(x).toUpperCase());
          const states = q.options.map((o, j) => ({ key: String.fromCharCode(65 + j), ...optionState(o) }));
          const known = states.some((s) => s.known);
          const activeKeys = states.filter((s) => s.known && s.active).map((s) => s.key);
          const ok = known ? activeKeys.length === want.length && want.every((k) => activeKeys.includes(k)) : null;
          checks.push({ id, type: q.type, ok, known, detail: known ? `选中 ${activeKeys.join('') || '无'}` : '自绘选项没有可识别的选中状态' });
        }
      } catch (err) { checks.push({ id, type: q.type, ok: false, known: true, detail: String(err?.message || err) }); }
    }
    const knownChecks = checks.filter((c) => c.ok !== null);
    return {
      href: location.href, attemptedAt: new Date().toISOString(), results, checks,
      total: after.length,
      verified: after.length > 0 && checks.length === after.length && knownChecks.length === checks.length && checks.every((c) => c.ok === true),
      hasUnknown: checks.some((c) => c.ok === null),
      okCount: checks.filter((c) => c.ok === true).length,
    };
  }
  throw new Error('unsupported op: ' + payload.op);
}

export async function extractQuestions(tab, { questionSelector = '' } = {}) {
  return tab.fn(pageQuizOp, { op: 'extract', questionSelector });
}

export async function fillQuestions(tab, normalizedAnswers, { questionSelector = '' } = {}) {
  return tab.fn(pageQuizOp, { op: 'fill', answers: normalizedAnswers, questionSelector });
}

function answerMapFrom(raw) {
  if (Array.isArray(raw)) {
    const map = {};
    for (const row of raw) if (row && typeof row === 'object' && row.id !== undefined) map[String(row.id)] = row.answer ?? row.value ?? row.content;
    return map;
  }
  if (raw && typeof raw === 'object') {
    if (raw.answers !== undefined) return answerMapFrom(raw.answers);
    if (Array.isArray(raw.items)) return answerMapFrom(raw.items);
    return raw;
  }
  return {};
}

/**
 * 纯函数：把外部答案规范化成页面回填需要的格式，并做完整性校验。
 * 单选→大写选项字母；多选→按选项顺序的字母数组；判断→boolean；填空→字符串数组。
 */
export function validateAnswers(questions, raw) {
  const errors = [];
  const warnings = [];
  const answers = {};
  const map = answerMapFrom(raw);
  if (!Array.isArray(questions) || questions.length === 0) errors.push('待答题目为空，不能校验/提交。');
  const ids = new Set(questions.map((q) => q.id));
  for (const key of Object.keys(map)) if (!ids.has(key)) warnings.push(`答案里有未知题号 ${key}，已忽略。`);
  const findKey = (q, token) => {
    if (typeof token === 'number' && Number.isInteger(token) && token >= 1 && token <= q.options.length) return q.options[token - 1].key;
    const t = norm(token);
    if (!t) return null;
    const upper = t.toUpperCase();
    if (q.options.some((o) => o.key === upper)) return upper;
    const byText = q.options.find((o) => norm(o.text) === t);
    if (byText) return byText.key;
    const lead = t.match(/^([A-Za-z])[\.\、．:：\)）]?\s+(.+)$/);
    if (lead) {
      const byLead = q.options.find((o) => o.key === lead[1].toUpperCase() && norm(o.text) === norm(lead[2]));
      if (byLead) return byLead.key;
    }
    return null;
  };
  for (const q of questions) {
    const value = map[q.id];
    if (value === undefined || value === null || (typeof value === 'string' && !value.trim()) || (Array.isArray(value) && value.length === 0)) {
      errors.push(`${q.id}: 缺答案`);
      continue;
    }
    if (q.type === 'single') {
      if (Array.isArray(value)) { errors.push(`${q.id}: 单选题答案必须是单个选项`); continue; }
      const key = findKey(q, value);
      if (!key) errors.push(`${q.id}: 无法匹配单选答案 ${JSON.stringify(value)}（可用 ${q.options.map((o) => o.key).join('/')}）`);
      else answers[q.id] = key;
    } else if (q.type === 'multiple') {
      let tokens;
      if (Array.isArray(value)) tokens = value;
      else if (typeof value === 'string') {
        const compact = value.replace(/[\s,，、;；|/]+/g, '');
        tokens = compact.length > 1 && [...compact.toUpperCase()].every((c) => q.options.some((o) => o.key === c)) ? [...compact] : value.split(/[\s,，、;；|/]+/).filter(Boolean);
      } else { errors.push(`${q.id}: 多选题答案应为选项字母数组，如 ["A","C"]`); continue; }
      const keys = tokens.map((t) => findKey(q, t));
      if (keys.some((k) => !k)) { errors.push(`${q.id}: 多选答案含无法匹配项 ${JSON.stringify(tokens)}`); continue; }
      const ordered = q.options.map((o) => o.key).filter((k) => keys.includes(k));
      if (!ordered.length) errors.push(`${q.id}: 多选答案为空`);
      else answers[q.id] = ordered;
    } else if (q.type === 'judge') {
      let b = null;
      if (typeof value === 'boolean') b = value;
      else if (value === 1 || value === 0) b = value === 1;
      else if (typeof value === 'string') {
        const t = norm(value).toLowerCase().replace(/[。.!！]/g, '');
        if (/^(true|t|yes|y|1|对|正确|√|✓|是)$/.test(t)) b = true;
        else if (/^(false|f|no|n|0|错|错误|×|✗|x|否)$/.test(t)) b = false;
      }
      if (b === null) errors.push(`${q.id}: 判断题答案应为 true/false（也接受 对/错、正确/错误）`);
      else answers[q.id] = b;
    } else if (q.type === 'fill') {
      let arr;
      if (Array.isArray(value)) arr = value;
      else if (typeof value === 'string' || typeof value === 'number') arr = [value];
      else { errors.push(`${q.id}: 填空题答案应为字符串或字符串数组`); continue; }
      if (arr.some((v) => v === null || v === undefined || typeof v === 'object')) { errors.push(`${q.id}: 填空答案含空值/非文本`); continue; }
      arr = arr.map((v) => String(v).trim());
      if (arr.some((v) => !v)) { errors.push(`${q.id}: 填空答案不能为空白`); continue; }
      if (Number.isInteger(q.blanks) && q.blanks > 0 && arr.length !== q.blanks) { errors.push(`${q.id}: 有 ${q.blanks} 个空，但提供了 ${arr.length} 个答案`); continue; }
      answers[q.id] = arr;
    } else {
      errors.push(`${q.id}: 题型 ${q.type || 'unknown'} 不支持自动作答（可能为简答/论述或抓题失败）`);
    }
  }
  return { ok: errors.length === 0, errors, warnings, answers };
}

export function makeAnswerTemplate(questions) {
  const answers = {};
  for (const q of questions) answers[q.id] = null;
  return {
    schema: 1, note: '请由外部填入答案；null/空值不会提交。单选填选项字母，多选填字母数组，判断填 true/false，填空填字符串或字符串数组。',
    answers,
  };
}

/** 找测验入口：只有当前没有题目时才尝试点“开始/继续答题”。 */
export async function enterQuizIfNeeded(tab, ctx, { questionSelector = '' } = {}) {
  let ex = await extractQuestions(tab, { questionSelector });
  if (ex.questions.length) return ex;
  const entry = await clickIfPresent(tab, '^(开始测验|开始答题|继续答题|立即答题|进入测验|参加测验|去答题|开始做题)$', { exclude: '考试|交卷|提交' });
  if (entry.clicked) {
    ctx?.log?.(`已点击测验入口：${entry.text}`);
    await sleep(1200);
    await clickIfPresent(tab, '^(确定|确认|开始答题|继续答题|我知道了)$', { root: '[role="dialog"],[class*="modal"],[class*="dialog"]' });
    await sleep(1000);
    ex = await extractQuestions(tab, { questionSelector });
  }
  return ex;
}

/** 在已打开的答题页上跑完整流程。返回 outcome；不抛出“等待外部答案”这类正常状态。 */
export async function processQuizOnPage(tab, ws, ctx, task) {
  // 2026-12-21 实测：SPOC 旧 hash 前端（.u-questionItem / .j-startBtn）走专门分支；已用第一单元测验 15 题实测 35/35。
  const isSpocQuiz = await tab.ev(`!!document.querySelector('.m-choiceQuestion.u-questionItem') || !!document.querySelector('.j-startBtn')`).catch(() => false);
  if (isSpocQuiz) return processSpocQuizOnPage(tab, ws, ctx, task);
  const { questionSelector = '', answersFile = '', submit = true, allowUnverified = false } = ctx.options || {};
  const key = task.taskId;
  const ex = await enterQuizIfNeeded(tab, ctx, { questionSelector });
  if (!ex.questions.length) {
    const snap = truncate(await pageText(tab, 400), 200);
    ws.updateTask(task.courseKey, key, { status: 'needs-attention', kind: 'quiz', title: task.title, reason: '未识别到题目', pageText: snap, tested: false }, task.seed);
    ws.audit('quiz.extract-empty', { task: key, course: task.courseKey, href: ex.href });
    ctx.warn(`[${task.title}] 未识别到题目；未提交。页面：${snap}`);
    return { status: 'needs-attention' };
  }
  const unknown = ex.questions.filter((q) => q.type === 'unknown' || !['single', 'multiple', 'judge', 'fill'].includes(q.type));
  const bank = loadBank(ws.questionBankPath());
  const lookup = resolveQuestionsFromBank(bank, ex.questions, { format: 'mooc', allowAutoFill: true });
  const pendingFile = ws.pendingQuestionsPath(key);
  const unsolvedFile = ws.unsolvedQuestionsPath(key);
  const pending = {
    schema: 1, taskId: key, courseKey: task.courseKey, title: task.title, kind: task.kind || 'quiz', url: ex.href,
    capturedAt: nowIso(), tested: false,
    resolvedFromBank: lookup.resolved, bankStats: lookup.stats,
    notice: '题目由 DOM 启发式抓取，未在已登录页面实测；请先核对题干/选项/题型。适配层不生成答案。',
    warnings: ex.warnings, questions: ex.questions,
  };
  writeJson(pendingFile, pending);
  if (lookup.unsolved.length) {
    fs.mkdirSync(path.dirname(unsolvedFile), { recursive: true });
    fs.writeFileSync(unsolvedFile, JSON.stringify(buildCompactUnsolvedBundle(lookup.unsolved, { mode: 'quiz', fmt: 'mooc' })), 'utf8');
  }
  ws.audit('quiz.pending-written', { task: key, count: ex.questions.length, cached: lookup.stats.hit, unsolved: lookup.unsolved.length, pendingFile });
  ctx.log(`[${task.title}] 抓到 ${ex.questions.length} 题（题库命中 ${lookup.stats.hit}，待答 ${lookup.unsolved.length}）${unknown.length ? `（${unknown.length} 题题型不明/不支持）` : ''}`);
  if (unknown.length) {
    ws.updateTask(task.courseKey, key, { status: 'needs-review', kind: task.kind || 'quiz', title: task.title, pendingFile, reason: '存在题型不明/主观题，不能自动作答' }, task.seed);
    return { status: 'needs-review', pendingFile, questions: ex.questions.length };
  }
  const ansFile = answersFile ? path.resolve(answersFile) : ws.answersPath(key);
  const hasExternalFile = fs.existsSync(ansFile);
  let raw = null;
  if (hasExternalFile) {
    try { raw = readJson(ansFile); } catch (err) {
      ws.updateTask(task.courseKey, key, { status: 'needs-attention', kind: task.kind || 'quiz', title: task.title, pendingFile, answersFile: ansFile, reason: err.message }, task.seed);
      return { status: 'needs-attention', error: err.message };
    }
  } else if (lookup.unsolved.length > 0) {
    writeJson(ansFile, { ...makeAnswerTemplate(ex.questions), taskId: key, title: task.title });
    ws.updateTask(task.courseKey, key, { status: 'waiting-answer', kind: task.kind || 'quiz', title: task.title, pendingFile, unsolvedFile, answersFile: ansFile, questionCount: ex.questions.length, cachedCount: lookup.stats.hit, unsolvedCount: lookup.unsolved.length, reason: '等待外部填写未命中题答案' }, task.seed);
    ctx.log(`  等待外部答案：${unsolvedFile} → 写入 ${ansFile}`);
    return { status: 'waiting-answer', pendingFile, unsolvedFile, answersFile: ansFile };
  }
  const merged = mergeSolvedAnswers(lookup.resolved, raw, ex.questions);
  const checked = validateAnswers(ex.questions, { answers: merged });
  if (!checked.ok) {
    ws.updateTask(task.courseKey, key, { status: 'waiting-answer', kind: task.kind || 'quiz', title: task.title, pendingFile, unsolvedFile: lookup.unsolved.length ? unsolvedFile : null, answersFile: ansFile, reason: checked.errors.join('；'), validationErrors: checked.errors }, task.seed);
    ctx.warn(`[${task.title}] 答案文件未通过校验，未回填、未提交：\n  - ${checked.errors.join('\n  - ')}`);
    return { status: 'waiting-answer', errors: checked.errors };
  }
  const fill = await fillQuestions(tab, checked.answers, { questionSelector });
  ws.audit('quiz.fill', { task: key, total: fill.total, verified: fill.verified, okCount: fill.okCount, hasUnknown: fill.hasUnknown, checks: fill.checks });
  if (!fill.verified && !(allowUnverified && fill.hasUnknown && fill.okCount + fill.checks.filter((c) => c.ok === null).length === fill.total)) {
    ws.updateTask(task.courseKey, key, { status: 'needs-attention', kind: task.kind || 'quiz', title: task.title, pendingFile, answersFile: ansFile, reason: '回填校验未通过', fill }, task.seed);
    ctx.warn(`[${task.title}] 回填校验未通过（${fill.okCount}/${fill.total}），未提交。${fill.checks.filter((c) => c.ok !== true).map((c) => `${c.id}:${c.detail || c.ok}`).join('；')}`);
    return { status: 'needs-attention', fill };
  }
  ws.updateTask(task.courseKey, key, { status: 'filled', kind: task.kind || 'quiz', title: task.title, pendingFile, answersFile: ansFile, questionCount: ex.questions.length, fill, filledAt: nowIso() }, task.seed);
  ctx.log(`[${task.title}] 已回填 ${fill.total} 题（校验 ${fill.okCount} 通过${fill.hasUnknown ? '，部分自绘选项状态未知' : ''}）。`);
  if (!submit) {
    ws.updateTask(task.courseKey, key, { status: 'filled-not-submitted', reason: '--no-submit 或 submit=false' });
    ctx.log('  已按 --no-submit 停在提交前。');
    return { status: 'filled-not-submitted', fill };
  }
  const submitted = await submitQuiz(tab, ctx);
  if (!submitted.confirmed) {
    ws.updateTask(task.courseKey, key, { status: 'needs-attention', kind: task.kind || 'quiz', title: task.title, pendingFile, answersFile: ansFile, fill, reason: submitted.reason || '未找到/未确认提交结果', submitEvidence: submitted }, task.seed);
    ctx.warn(`[${task.title}] 未能确认测验提交：${submitted.reason || submitted.evidence?.slice(0, 100)}`);
    return { status: 'needs-attention', fill, submitted };
  }
  const parsedScore = parseQuizScore(submitted.evidence);
  let bankUpdate = null;
  if (parsedScore) {
    const freshBank = loadBank(ws.questionBankPath());
    bankUpdate = recordAttemptOutcome(freshBank, ex.questions, checked.answers, {
      allCorrect: parsedScore.allCorrect,
      source: `mooc:${task.courseKey}:${key}`,
      meta: {
        platform: 'mooc',
        course: task.courseTitle || task.courseName || task.courseKey || '',
        topic: task.chapterTitle || task.unitTitle || task.title || '',
        taskTitle: task.title || '',
      },
    });
    saveBank(ws.questionBankPath(), freshBank);
  }
  const resultFile = ws.quizResultPath(key);
  writeJson(resultFile, { schema: 1, taskId: key, title: task.title, submittedAt: nowIso(), evidence: submitted.evidence, parsedScore, bankUpdate, fill, answersFile: hasExternalFile ? ansFile : '(auto-bank)' });
  ws.updateTask(task.courseKey, key, { status: 'done', kind: task.kind || 'quiz', title: task.title, pendingFile, answersFile: hasExternalFile ? ansFile : '(auto-bank)', resultFile, fill, parsedScore, evidence: '页面出现提交成功/成绩类文案（启发式）', completedAt: nowIso() }, task.seed);
  ctx.log(`[${task.title}] 已提交：${truncate(submitted.evidence, 100)}${bankUpdate ? `（题库+${bankUpdate.verifiedAdded} verified / +${bankUpdate.suspectMarked} suspect）` : ''}`);
  return { status: 'done', fill, submitted, parsedScore, bankUpdate };
}

/** 通用提交：先点提交类按钮，再处理可见确认弹层，最后等成功/成绩文案。 */
export async function submitQuiz(tab, ctx) {
  const before = await pageText(tab, 30000);
  if (/提交成功|交卷成功|已提交|已完成本次|成绩|得分|查看解析/.test(before.slice(-3000))) {
    // 页面本来就可能带“提交”说明，不能单凭提交前的文字认定成功；继续找按钮。
  }
  const btn = await clickButton(tab, '^(提交|提交答案|提交测验|交卷|完成测验|确认提交|提交试卷)$', { exclude: '保存|草稿|取消|退出|开始|重做' });
  if (!btn.clicked) return { confirmed: false, reason: '找不到可见的提交按钮', evidence: before.slice(-300) };
  await sleep(900);
  for (let i = 0; i < 2; i += 1) {
    const dialog = await clickIfPresent(tab, '^(确定|确认|确认提交|继续提交|提交|交卷)$', { root: '[role="dialog"],[class*="modal"],[class*="dialog"],[class*="confirm"]', exclude: '取消|返回|再想想' });
    if (!dialog.clicked) break;
    await sleep(900);
  }
  let evidence = '';
  const started = Date.now();
  while (Date.now() - started < 12000) {
    const txt = await pageText(tab, 30000);
    const tail = txt.slice(-4000);
    const m = tail.match(/(提交成功|交卷成功|已提交|提交完成|考试已完成|成绩[：:]?\s*\d+(?:\.\d+)?|得分[：:]?\s*\d+(?:\.\d+)?|查看解析|查看试卷|返回课程)/);
    if (m) { evidence = tail.slice(Math.max(0, m.index - 30), m.index + 100).replace(/\s+/g, ' '); break; }
    await sleep(700);
  }
  if (!evidence) return { confirmed: false, reason: '已点击提交但未出现可确认的成功/成绩文案（可能需人工确认，或点击落空）', button: btn };
  return { confirmed: true, evidence, button: btn };
}

// =====================================================================================
// 2026-12-21 实机新增：SPOC 旧 hash 前端测验适配
// 结构：.m-choiceQuestion.u-questionItem；题型 .j-qacate；题干 .j-richTxt；
//       选项 .choices > li，字母 .optionPos，文本 .optionCnt，真实 input.u-tbi[type=radio|checkbox]；
//       判断题的选项是图标：.u-icon-correct = 正确（✓），.u-icon-wrong = 错误（×），且各题顺序可能不同！
// 入口：.j-startBtn「开始测验」；提交：「提交答案」→ 二次确认 .j-ok-txt「确定」→ #/learn/quizscore。
// 实测坑：快速连续点选会弹「并发限制，请稍后再试」；需放慢到约 1.1 秒/次并关闭提示。选项顺序每次重做会重排。
// =====================================================================================
export async function extractSpocQuiz(tab) {
  return tab.fn(() => {
    const clean = (s) => String(s || '').replace(/[\u200b-\u200d\ufeff]/g, '').replace(/\s+/g, ' ').trim();
    const qs = [...document.querySelectorAll('.u-questionItem')];
    const questions = qs.map((q, i) => {
      const pos = Number(clean(q.querySelector('.position')?.innerText)) || (i + 1);
      const cate = clean(q.querySelector('.j-qacate')?.innerText || '');
      let type = 'unknown';
      if (/单选/.test(cate)) type = 'single'; else if (/多选/.test(cate)) type = 'multiple'; else if (/判断/.test(cate)) type = 'judge'; else if (/填空/.test(cate)) type = 'fill';
      const options = [...q.querySelectorAll('.choices > li')].map((li, j) => {
        const letter = clean(li.querySelector('.optionPos')?.innerText || String.fromCharCode(65 + j)).replace(/[.、．]$/, '');
        let text = clean(li.querySelector('.optionCnt')?.innerText || '');
        if (type === 'judge') {
          if (li.querySelector('.optionCnt .u-icon-correct')) text = '正确';
          else if (li.querySelector('.optionCnt .u-icon-wrong')) text = '错误';
        }
        return { key: letter, text };
      });
      const stem = clean(q.querySelector('.j-richTxt')?.innerText || '');
      return { id: `q${pos}`, num: pos, type, stem, options, ...(type === 'fill' ? { blanks: q.querySelectorAll('.choices input[type=text],.choices input:not([type])').length || 1 } : {}) };
    });
    return { href: location.href, title: document.title, questions, warnings: [] };
  });
}

async function dismissSpocRateLimit(tab) {
  for (let k = 0; k < 8; k += 1) {
    const closed = await tab.ev(`(() => { const m=[...document.querySelectorAll('.ux-modal')].find(e=>e.getBoundingClientRect().width>1 && /并发限制/.test(e.innerText||'')); if(!m) return false; const b=[...m.querySelectorAll('.ux-modal-btn')].find(e=>e.getBoundingClientRect().width>1); if(!b) return false; b.click(); return true; })()`);
    if (!closed) break;
    await sleep(250);
  }
}

/** 按 validateAnswers 的规范化答案回填；返回 {total, okCount, verified, hasUnknown, checks}。 */
export async function fillSpocQuiz(tab, answers) {
  const ex = await extractSpocQuiz(tab);
  const checks = [];
  let okCount = 0;
  for (let i = 0; i < ex.questions.length; i += 1) {
    const q = ex.questions[i];
    const val = answers[q.id];
    let targetKeys = [];
    if (q.type === 'judge') {
      const wantText = val === true ? '正确' : '错误';
      targetKeys = q.options.filter((o) => o.text === wantText).map((o) => o.key);
    } else if (q.type === 'single') targetKeys = [val];
    else if (q.type === 'multiple') targetKeys = Array.isArray(val) ? val : [];
    if (!targetKeys.length) { checks.push({ id: q.id, ok: false, detail: `无法映射答案 ${JSON.stringify(val)}（题型 ${q.type}）` }); continue; }
    const readChecked = () => tab.ev(`(() => { const q=document.querySelectorAll('.u-questionItem')[${i}]; return [...q.querySelectorAll('.choices input')].map((x,j)=>x.checked?String.fromCharCode(65+j):null).filter(Boolean); })()`);
    let current = await readChecked();
    for (let j = 0; j < q.options.length; j += 1) {
      const letter = String.fromCharCode(65 + j);
      const want = targetKeys.includes(letter);
      const isOn = current.includes(letter);
      const needClick = q.type === 'multiple' ? want !== isOn : want && !isOn;
      if (!needClick) continue;
      await tab.ev(`(() => { const q=document.querySelectorAll('.u-questionItem')[${i}]; const inp=q.querySelectorAll('.choices input')[${j}]; inp.click(); return true; })()`);
      await sleep(1150);
      await dismissSpocRateLimit(tab);
      current = await readChecked();
    }
    await sleep(350);
    current = await readChecked();
    const ok = current.slice().sort().join(',') === [...targetKeys].sort().join(',');
    if (ok) okCount += 1;
    checks.push({ id: q.id, ok, got: current, expected: targetKeys });
  }
  return { total: ex.questions.length, okCount, verified: okCount === ex.questions.length, hasUnknown: false, checks };
}

/** SPOC 提交：点「提交答案」→ 关掉并发提示 → 点二次确认「确定」→ 等 quizscore 成绩文案。 */
export async function submitSpocQuiz(tab) {
  await dismissSpocRateLimit(tab);
  const clicked = await tab.ev(`(() => { const b=[...document.querySelectorAll('a,button')].find(e=>e.getBoundingClientRect().width>1 && (e.innerText||'').trim()==='提交答案'); if(!b) return false; b.click(); return true; })()`);
  if (!clicked) return { confirmed: false, reason: '找不到可见的「提交答案」按钮' };
  await sleep(1500);
  await dismissSpocRateLimit(tab);
  const confirmed = await tab.ev(`(() => { const b=[...document.querySelectorAll('.j-ok-txt')].find(e=>e.getBoundingClientRect().width>1); if(!b) return false; b.click(); return true; })()`);
  if (!confirmed) return { confirmed: false, reason: '点击提交答案后未出现「确定」二次确认' };
  let evidence = '';
  for (let i = 0; i < 30; i += 1) {
    await sleep(700);
    const s = await tab.ev(`(() => ({ href: location.href, text: (document.body.innerText || '').slice(0, 8000) }))()`);
    const m = s.text.match(/本次得分为[：:]\s*[\d.]+\s*\/\s*[\d.]+/);
    if (m) { evidence = m[0] + (s.href.includes('quizscore') ? '（成绩页）' : ''); break; }
    if (s.href.includes('quizscore')) { evidence = '已进入成绩页 quizscore'; break; }
  }
  if (!evidence) return { confirmed: false, reason: '已点确认但未出现成绩文案或 quizscore 页' };
  return { confirmed: true, evidence };
}

export async function processSpocQuizOnPage(tab, ws, ctx, task) {
  const { answersFile = '', submit = true } = ctx.options || {};
  const key = task.taskId;
  // 若停在测验说明页：勾选承诺并开始。开始后页面才渲染 .u-questionItem。
  const started = await tab.ev(`(() => { const b=document.querySelector('.j-startBtn'); if(!b) return 'no-start'; const cb=document.querySelector('.j-agree'); if(cb && !cb.checked) cb.click(); b.click(); return 'clicked'; })()`);
  if (started === 'clicked') { await sleep(3500); await tab.ev(`(() => { const b=document.querySelector('.j-startBtn'); if(b) b.click(); return true; })()`).catch(() => {}); await sleep(1200); }
  const ex = await extractSpocQuiz(tab);
  if (!ex.questions.length) {
    const snap = truncate(await pageText(tab, 400), 200);
    ws.updateTask(task.courseKey, key, { status: 'needs-attention', kind: 'quiz', title: task.title, reason: 'SPOC 测验页未识别到 .u-questionItem', pageText: snap, tested: true }, task.seed);
    ctx.warn(`[${task.title}] 未识别到题目；未提交。页面：${snap}`);
    return { status: 'needs-attention' };
  }
  const unknown = ex.questions.filter((q) => !['single', 'multiple', 'judge', 'fill'].includes(q.type));
  const bank = loadBank(ws.questionBankPath());
  const lookup = resolveQuestionsFromBank(bank, ex.questions, { format: 'mooc', allowAutoFill: true });
  const pendingFile = ws.pendingQuestionsPath(key);
  const unsolvedFile = ws.unsolvedQuestionsPath(key);
  writeJson(pendingFile, { schema: 1, taskId: key, courseKey: task.courseKey, title: task.title, kind: 'quiz', url: ex.href, capturedAt: nowIso(), tested: true, resolvedFromBank: lookup.resolved, bankStats: lookup.stats, notice: 'SPOC 旧 hash 前端实测抓题：选项顺序每次重做会重排；判断题选项顺序也不固定（按图标识别为 正确/错误）。适配层不生成答案。', warnings: ex.warnings, questions: ex.questions });
  if (lookup.unsolved.length) {
    fs.mkdirSync(path.dirname(unsolvedFile), { recursive: true });
    fs.writeFileSync(unsolvedFile, JSON.stringify(buildCompactUnsolvedBundle(lookup.unsolved, { mode: 'quiz', fmt: 'mooc' })), 'utf8');
  }
  ws.audit('quiz.pending-written', { task: key, count: ex.questions.length, cached: lookup.stats.hit, unsolved: lookup.unsolved.length, pendingFile, spoc: true });
  ctx.log(`[${task.title}] 抓到 ${ex.questions.length} 题（题库命中 ${lookup.stats.hit}，待答 ${lookup.unsolved.length}）${unknown.length ? `（${unknown.length} 题题型不明）` : ''}`);
  if (unknown.length) { ws.updateTask(task.courseKey, key, { status: 'needs-review', kind: 'quiz', title: task.title, pendingFile, reason: '存在题型不明/主观题，不能自动作答' }, task.seed); return { status: 'needs-review', pendingFile, questions: ex.questions.length }; }
  const ansFile = answersFile ? path.resolve(answersFile) : ws.answersPath(key);
  const hasExternalFile = fs.existsSync(ansFile);
  let raw = null;
  if (hasExternalFile) {
    try { raw = readJson(ansFile); } catch (err) { ws.updateTask(task.courseKey, key, { status: 'needs-attention', kind: 'quiz', title: task.title, pendingFile, answersFile: ansFile, reason: err.message }, task.seed); return { status: 'needs-attention', error: err.message }; }
  } else if (lookup.unsolved.length > 0) {
    writeJson(ansFile, { ...makeAnswerTemplate(ex.questions), taskId: key, title: task.title });
    ws.updateTask(task.courseKey, key, { status: 'waiting-answer', kind: 'quiz', title: task.title, pendingFile, unsolvedFile, answersFile: ansFile, questionCount: ex.questions.length, cachedCount: lookup.stats.hit, unsolvedCount: lookup.unsolved.length, reason: '等待外部填写未命中题答案' }, task.seed);
    ctx.log(`  等待外部答案：${unsolvedFile} → 写入 ${ansFile}`);
    return { status: 'waiting-answer', pendingFile, unsolvedFile, answersFile: ansFile };
  }
  const merged = mergeSolvedAnswers(lookup.resolved, raw, ex.questions);
  const checked = validateAnswers(ex.questions, { answers: merged });
  if (!checked.ok) { ws.updateTask(task.courseKey, key, { status: 'waiting-answer', kind: 'quiz', title: task.title, pendingFile, unsolvedFile: lookup.unsolved.length ? unsolvedFile : null, answersFile: ansFile, reason: checked.errors.join('；'), validationErrors: checked.errors }, task.seed); ctx.warn(`[${task.title}] 答案文件未通过校验，未回填、未提交：\n  - ${checked.errors.join('\n  - ')}`); return { status: 'waiting-answer', errors: checked.errors }; }
  const fill = await fillSpocQuiz(tab, checked.answers);
  ws.audit('quiz.fill', { task: key, total: fill.total, verified: fill.verified, okCount: fill.okCount, checks: fill.checks, spoc: true });
  if (!fill.verified) { ws.updateTask(task.courseKey, key, { status: 'needs-attention', kind: 'quiz', title: task.title, pendingFile, answersFile: ansFile, reason: '回填校验未通过', fill }, task.seed); ctx.warn(`[${task.title}] 回填校验未通过（${fill.okCount}/${fill.total}），未提交。`); return { status: 'needs-attention', fill }; }
  ws.updateTask(task.courseKey, key, { status: 'filled', kind: 'quiz', title: task.title, pendingFile, answersFile: ansFile, questionCount: ex.questions.length, fill, filledAt: nowIso() }, task.seed);
  ctx.log(`[${task.title}] 已回填 ${fill.total} 题并逐题校验通过。`);
  if (!submit) { ws.updateTask(task.courseKey, key, { status: 'filled-not-submitted', reason: '--no-submit' }); return { status: 'filled-not-submitted', fill }; }
  const submitted = await submitSpocQuiz(tab);
  if (!submitted.confirmed) { ws.updateTask(task.courseKey, key, { status: 'needs-attention', kind: 'quiz', title: task.title, pendingFile, answersFile: ansFile, fill, reason: submitted.reason, submitEvidence: submitted }, task.seed); ctx.warn(`[${task.title}] 未能确认提交：${submitted.reason}`); return { status: 'needs-attention', fill, submitted }; }
  const parsedScore = parseQuizScore(submitted.evidence);
  let bankUpdate = null;
  if (parsedScore) {
    const freshBank = loadBank(ws.questionBankPath());
    bankUpdate = recordAttemptOutcome(freshBank, ex.questions, checked.answers, {
      allCorrect: parsedScore.allCorrect,
      source: `spoc:${task.courseKey}:${key}`,
      meta: {
        platform: 'spoc',
        course: task.courseTitle || task.courseName || task.courseKey || '',
        topic: task.chapterTitle || task.unitTitle || task.title || '',
        taskTitle: task.title || '',
      },
    });
    saveBank(ws.questionBankPath(), freshBank);
  }
  const resultFile = ws.quizResultPath(key);
  writeJson(resultFile, { schema: 1, taskId: key, title: task.title, submittedAt: nowIso(), evidence: submitted.evidence, parsedScore, bankUpdate, fill, answersFile: hasExternalFile ? ansFile : '(auto-bank)' });
  ws.updateTask(task.courseKey, key, { status: 'done', kind: 'quiz', title: task.title, pendingFile, answersFile: hasExternalFile ? ansFile : '(auto-bank)', resultFile, fill, parsedScore, evidence: submitted.evidence, completedAt: nowIso() }, task.seed);
  ctx.log(`[${task.title}] 已提交：${submitted.evidence}${bankUpdate ? `（题库+${bankUpdate.verifiedAdded} verified / +${bankUpdate.suspectMarked} suspect）` : ''}`);
  return { status: 'done', fill, submitted, parsedScore, bankUpdate };
}
