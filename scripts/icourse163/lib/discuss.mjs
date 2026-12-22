/**
 * 课堂交流区回复：
 *   - 只对页面上有明确“计分/计入成绩/回复可得 N 分”等证据的主题回帖；没有证据一律跳过。
 *   - 回复正文只能来自外部 replies 文件；本模块没有生成、改写、补全文案的逻辑。
 *   - 帖子/编辑器 DOM 全是待实测启发式；无法确认发帖成功时只记 posted-unverified，不重试以免重复。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  UserError, sleep, norm, truncate, nowIso, stableKey, readJson, writeJson,
} from './util.mjs';
import { clickButton, pageText } from './page.mjs';

const SCORE_PATTERNS = [
  /本(?:主题|话题|讨论|帖)[^。；;]{0,20}(?:计分|计入|得分|占\s*\d+(?:\.\d+)?\s*分|可得?\s*\d+(?:\.\d+)?\s*分)/,
  /(?:计分|计入(?:课程)?(?:成绩|总分|考核)|纳入(?:课程)?(?:成绩|总分|考核))/,
  /(?:回复|回帖|参与讨论)[^。；;]{0,20}(?:计分|计入|可得?\s*\d+(?:\.\d+)?\s*分|得\s*\d+(?:\.\d+)?\s*分)/,
  /(?:计分|得分|分值)\s*[:：]?\s*\d+(?:\.\d+)?\s*分?/,
  /(?:可得|得|占|计入)\s*\d+(?:\.\d+)?\s*分/,
];
const NO_SCORE_PATTERNS = [/不计分/, /不计入(?:课程)?(?:成绩|总分|考核)?/, /不参与计分/, /不计成绩/, /无分/, /(?:^|\s)0\s*分/];
const SUCCESS_RE = /(发表成功|回复成功|发布成功|提交成功|回复已发布|评论成功|发表评论成功|操作成功|回帖成功)/;

/** 纯函数：返回明确计分证据片段；含否定词一律不算计分。 */
export function scoreEvidence(raw) {
  const text = norm(raw);
  if (!text || NO_SCORE_PATTERNS.some((re) => re.test(text))) return null;
  for (const re of SCORE_PATTERNS) {
    const m = text.match(re);
    if (m) return m[0].slice(0, 80);
  }
  return null;
}

/** 在浏览器执行：extract | open | post。 */
export async function pageDiscussOp(payload) {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const visible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    const s = getComputedStyle(el);
    if (s.display === 'none' || s.visibility === 'hidden' || Number(s.opacity) === 0) return false;
    const r = el.getBoundingClientRect();
    return r.width > 1 && r.height > 1;
  };
  const clsOf = (el) => typeof el?.className === 'string' ? el.className : '';
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  const NO_SCORE = [/不计分/, /不计入(?:课程)?(?:成绩|总分|考核)?/, /不参与计分/, /不计成绩/, /无分/, /(?:^|\s)0\s*分/];
  const SCORE = [
    /本(?:主题|话题|讨论|帖)[^。；;]{0,20}(?:计分|计入|得分|占\s*\d+(?:\.\d+)?\s*分|可得?\s*\d+(?:\.\d+)?\s*分)/,
    /(?:计分|计入(?:课程)?(?:成绩|总分|考核)|纳入(?:课程)?(?:成绩|总分|考核))/,
    /(?:回复|回帖|参与讨论)[^。；;]{0,20}(?:计分|计入|可得?\s*\d+(?:\.\d+)?\s*分|得\s*\d+(?:\.\d+)?\s*分)/,
    /(?:计分|得分|分值)\s*[:：]?\s*\d+(?:\.\d+)?\s*分?/,
    /(?:可得|得|占|计入)\s*\d+(?:\.\d+)?\s*分/,
  ];
  const scoreOf = (raw) => {
    const text = norm(raw);
    if (!text || NO_SCORE.some((re) => re.test(text))) return null;
    for (const re of SCORE) { const m = text.match(re); if (m) return m[0].slice(0, 80); }
    return null;
  };
  const editorSelector = 'textarea,[contenteditable="true"],input[type="text"]';
  const findEditor = () => {
    const list = [...document.querySelectorAll(editorSelector)].filter(visible).filter((el) => {
      if (el.disabled || el.readOnly) return false;
      if (el.matches('input')) {
        const hint = [el.placeholder, el.getAttribute('aria-label'), el.name, el.id, clsOf(el)].join(' ');
        return /回复|评论|讨论|说点|发言|reply|comment|discuss/i.test(hint);
      }
      return true;
    });
    list.sort((a, b) => {
      const rank = (el) => el.matches('textarea') ? 0 : el.isContentEditable ? 1 : 2;
      return rank(a) - rank(b);
    });
    return list[0] || null;
  };
  const cardSelector = payload.topicSelector || '[class*="topic-item"],[class*="topicItem"],[class*="thread-item"],[class*="threadItem"],[class*="discuss-item"],[class*="post-item"],[class*="article-item"],[class*="forum-item"],[class*="question-item"],[class*="list-item"]';
  const collectCards = () => {
    let cards = [...document.querySelectorAll(cardSelector)].filter(visible).filter((el) => {
      const t = norm(el.innerText || el.textContent);
      return t.length >= 4 && t.length <= 4000 && !/topic-list|thread-list|discuss-list/i.test(clsOf(el));
    });
    cards = cards.filter((el) => !cards.some((o) => o !== el && el.contains(o)));
    if (!cards.length) {
      const anchors = [...document.querySelectorAll('a[href]')].filter(visible).filter((a) => {
        const t = norm(a.innerText || a.textContent);
        const hint = a.href + ' ' + clsOf(a) + ' ' + clsOf(a.closest('[class*="topic"],[class*="thread"],[class*="discuss"],[class*="forum"],[class*="post"]'));
        return t.length >= 4 && t.length <= 240 && /(forum|topic|thread|discuss|post|article|detail)/i.test(hint) && !/login|logout|register/i.test(a.href);
      });
      const seen = new Set();
      cards = anchors.filter((a) => { const k = a.href + '|' + norm(a.innerText); if (seen.has(k)) return false; seen.add(k); return true; });
    }
    if (!cards.length) {
      const loose = [...document.querySelectorAll('[class*="topic"],[class*="thread"],[class*="discuss"],[class*="forum-post"],[class*="article-item"]')].filter(visible).filter((el) => {
        const t = norm(el.innerText || el.textContent);
        return t.length >= 4 && t.length <= 4000 && !/editor|input|form|reply|comment|toolbar|nav|tab|pagination/i.test(clsOf(el));
      });
      cards = loose.filter((el) => !loose.some((o) => o !== el && el.contains(o)));
    }
    return cards;
  };
  const titleOf = (card) => {
    const te = [...card.querySelectorAll('h1,h2,h3,h4,h5,[class*="title"],[class*="subject"],[class*="topic-name"],a')].find((el) => {
      const t = norm(el.innerText || el.textContent); return visible(el) && t.length >= 2 && t.length <= 240;
    });
    if (te) return { title: norm(te.innerText || te.textContent).slice(0, 240), titleEl: te };
    const line = (card.innerText || '').split(/\n+/).map(norm).find((x) => x.length >= 2);
    return { title: (line || '（未识别标题）').slice(0, 240), titleEl: card };
  };
  const urlOf = (card, titleEl) => {
    const a = (titleEl && titleEl.closest('a[href]')) || card.closest('a[href]') || card.querySelector('a[href]');
    return a && /^https?:/i.test(a.href) ? a.href : '';
  };
  const extractTopics = () => {
    let cards = collectCards();
    const editor = findEditor();
    if (!cards.length && editor) {
      // 单主题详情页：以包含标题与编辑器的最近区域为范围，避免把侧栏其他“计分”字样算进来。
      let scope = editor;
      for (let i = 0; i < 7 && scope.parentElement; i += 1) {
        scope = scope.parentElement;
        if (/^(main|article)$/i.test(scope.tagName) || scope.querySelector('h1,h2,[class*="topic-title"],[class*="thread-title"],[class*="article-title"]')) break;
      }
      const te = [...scope.querySelectorAll('h1,h2,h3,[class*="title"],[class*="subject"]')].find((el) => visible(el) && norm(el.innerText).length >= 2 && norm(el.innerText).length <= 240);
      const raw = norm(scope.innerText || scope.textContent).slice(0, 5000);
      cards = [{ __single: true, scope, title: te ? norm(te.innerText) : norm(document.title).slice(0, 200), titleEl: te || scope, raw }];
    }
    return cards.map((card, i) => {
      const raw = card.__single ? card.raw : norm(card.innerText || card.textContent).slice(0, 4000);
      const { title, titleEl } = card.__single ? { title: card.title, titleEl: card.titleEl } : titleOf(card);
      return {
        index: i, title, url: card.__single ? location.href : urlOf(card, titleEl), rawText: raw,
        scored: !!scoreOf(raw), scoreEvidence: scoreOf(raw),
      };
    });
  };

  if (payload.op === 'extract') {
    const topics = extractTopics();
    return {
      href: location.href, title: document.title, extractedAt: new Date().toISOString(), tested: false,
      topics, editorPresent: !!findEditor(), iframes: document.querySelectorAll('iframe').length,
      diagnostics: { cards: collectCards().length },
      warnings: topics.length ? [] : ['没有识别到讨论主题；页面可能未进入课堂交流区、仍在加载、在 iframe 内，或 class 与假设不同。可用 --topic-selector 指定主题卡片。'],
    };
  }

  if (payload.op === 'open') {
    const cards = collectCards();
    const card = cards[payload.index];
    if (!card) return { opened: false, reason: 'card-not-found' };
    const { titleEl } = titleOf(card);
    const target = titleEl || card;
    target.scrollIntoView({ block: 'center' });
    target.click();
    return { opened: true, clickedText: norm(target.innerText || '').slice(0, 120) };
  }

  if (payload.op === 'post') {
    const content = String(payload.content || '');
    if (!norm(content)) return { ok: false, stage: 'content', reason: '外部回复内容为空' };
    let editor = findEditor();
    let triggerClicked = null;
    if (!editor) {
      const nodes = [...document.querySelectorAll('button,a,[role="button"],[class*="btn"],[class*="button"],[class*="reply"],[class*="publish"]')].filter(visible).filter((el) => {
        const t = norm(el.innerText || el.value || ''); return t.length <= 16 && /^(回复|参与讨论|我要回复|发表回复|写回复|回帖|发表看法|参与话题|回复话题)$/.test(t) && !el.disabled;
      });
      const trigger = nodes[0];
      if (trigger) { trigger.scrollIntoView({ block: 'center' }); trigger.click(); triggerClicked = norm(trigger.innerText || trigger.value); await sleep(800); editor = findEditor(); }
    }
    if (!editor) return { ok: false, stage: 'editor', reason: '找不到可见的回复编辑器', triggerClicked };
    const beforeText = norm(document.body?.innerText || '');
    if (beforeText.includes(norm(content))) return { ok: true, alreadyPresent: true, reason: '页面已出现完全相同的外部文本，未重复发帖' };
    editor.scrollIntoView({ block: 'center' });
    if (editor.isContentEditable) {
      editor.focus();
      let inserted = false;
      try { inserted = document.execCommand('insertText', false, content); } catch { inserted = false; }
      if (!inserted || !norm(editor.innerText).includes(norm(content))) {
        editor.textContent = content;
        editor.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText', data: content }));
      }
    } else {
      const proto = editor instanceof HTMLTextAreaElement ? HTMLTextAreaElement.prototype : HTMLInputElement.prototype;
      const setter = Object.getOwnPropertyDescriptor(proto, 'value')?.set;
      if (setter) setter.call(editor, content); else editor.value = content;
      editor.dispatchEvent(new Event('input', { bubbles: true }));
      editor.dispatchEvent(new Event('change', { bubbles: true }));
    }
    await sleep(350);
    const actual = editor.isContentEditable ? norm(editor.innerText || editor.textContent) : String(editor.value || '').trim();
    if (actual !== norm(content)) return { ok: false, stage: 'verify', reason: '编辑器读回内容与外部文本不一致，未点击发表', actual: actual.slice(0, 200) };
    // 从编辑器向上找最近的、含提交按钮的容器，避免误点主题列表上的“回复”触发器。
    let submit = null;
    let scope = editor.parentElement;
    for (let depth = 0; depth < 9 && scope && !submit; depth += 1, scope = scope.parentElement) {
      const buttons = [...scope.querySelectorAll('button,[role="button"],a,input[type="button"],input[type="submit"],[class*="btn"],[class*="button"],[class*="publish"],[class*="submit"]')].filter(visible).filter((el) => {
        if (el === editor || el.contains(editor) || el.disabled) return false;
        const t = norm(el.innerText || el.value || ''); return t.length >= 1 && t.length <= 16 && /^(发表回复|发表|发布|提交回复|提交|发送|回复|确定|发布回复)$/.test(t);
      });
      if (buttons.length) submit = buttons[0];
    }
    if (!submit) return { ok: false, stage: 'submit-button', editorFilled: true, reason: '已填入并校验，但找不到发表按钮（草稿留在编辑器，未提交）', triggerClicked };
    submit.scrollIntoView({ block: 'center' });
    submit.click();
    await sleep(900);
    const afterText = norm(document.body?.innerText || '');
    const hint = afterText.match(/(发表成功|回复成功|发布成功|提交成功|回复已发布|评论成功|发表评论成功|操作成功|回帖成功)/);
    const stillThere = findEditor();
    const editorCleared = !stillThere || (stillThere.isContentEditable ? norm(stillThere.innerText) === '' : String(stillThere.value || '') === '');
    return {
      ok: true, stage: 'clicked', clicked: norm(submit.innerText || submit.value || ''), triggerClicked,
      successHint: hint ? hint[0] : null, editorCleared,
      bodyTail: afterText.slice(-1200),
    };
  }
  throw new Error('unsupported op: ' + payload.op);
}

export async function extractTopics(tab, { topicSelector = '' } = {}) {
  return tab.fn(pageDiscussOp, { op: 'extract', topicSelector });
}

/** 读取外部回复：支持 {replies:{key|标题|url: 文本}} 或数组 [{key,title,url,content}]。 */
export function normalizeExternalReplies(raw) {
  const rows = [];
  const push = (key, value) => {
    if (typeof value === 'string' && value.trim()) rows.push({ key: String(key), content: value.trim() });
  };
  if (Array.isArray(raw)) {
    for (const r of raw) if (r && typeof r === 'object') {
      const content = r.content ?? r.reply ?? r.text;
      if (typeof content !== 'string' || !content.trim()) continue;
      for (const k of [r.key, r.title, r.url].filter(Boolean)) rows.push({ key: String(k), content: content.trim() });
    }
  } else if (raw && typeof raw === 'object') {
    const source = raw.replies ?? raw.topics ?? raw;
    if (Array.isArray(source)) return normalizeExternalReplies(source);
    if (source && typeof source === 'object') for (const [k, v] of Object.entries(source)) push(k, v);
  }
  return rows;
}

export function lookupReply(rows, topic) {
  const candidates = [topic.key, topic.title, topic.url].filter(Boolean).map((x) => String(x).trim());
  for (const c of candidates) {
    const hit = rows.find((r) => r.key === c || norm(r.key) === norm(c));
    if (hit) return hit.content;
  }
  return null;
}

function topicKey(courseKey, topic) {
  return `topic-${stableKey(courseKey, topic.url || topic.title || '', topic.index)}`;
}

function mergeInventory(ws, courseKey, title, ex, repliesPath, scannedOnly) {
  const file = ws.discussionInventoryPath(courseKey);
  const old = readJson(file, null);
  const oldByKey = new Map((old?.topics || []).map((t) => [t.key, t]));
  const topics = ex.topics.map((t) => {
    const key = topicKey(courseKey, t);
    const prev = oldByKey.get(key) || {};
    return {
      ...prev, key, index: t.index, title: t.title, url: t.url, scored: t.scored, scoreEvidence: t.scoreEvidence,
      rawText: t.rawText, firstSeenAt: prev.firstSeenAt || nowIso(),
      status: prev.status === 'posted' ? 'posted' : t.scored ? (prev.status === 'posted-unverified' ? prev.status : 'pending') : 'skipped-unscored',
    };
  });
  const doc = { schema: 1, courseKey, courseTitle: title, pageUrl: ex.href, scannedAt: nowIso(), repliesFile: repliesPath || null, tested: false, topics };
  writeJson(file, doc);
  return { file, doc };
}

/**
 * 当前页（讨论列表或单主题）上的讨论处理。只发外部文本，且只发计分主题。
 * opts: repliesFile, topicSelector, scanOnly, submit=true/false, dryRun.
 */
export async function processDiscussionOnPage(tab, ws, ctx, task) {
  const opts = ctx.options || {};
  const key = task.taskId;
  const seed = { kind: 'discuss', title: task.title, ...(task.seed || {}) };
  const ex = await extractTopics(tab, { topicSelector: opts.topicSelector || '' });
  if (!ex.topics.length) {
    ws.updateTask(task.courseKey, key, { status: 'needs-attention', kind: 'discuss', title: task.title, reason: '未识别到讨论主题', pageText: truncate(ex.warnings?.[0] || '', 200) }, seed);
    ctx.warn(`[${task.title}] 未识别到讨论主题；未回复。${ex.warnings?.[0] || ''}`);
    return { status: 'needs-attention' };
  }
  const repliesPath = opts.repliesFile ? path.resolve(opts.repliesFile) : path.join(ws.root, 'replies.json');
  let rows = [];
  let repliesDocError = null;
  if (fs.existsSync(repliesPath)) {
    try { rows = normalizeExternalReplies(readJson(repliesPath)); } catch (err) { repliesDocError = err.message; }
  }
  const scannedOnly = Boolean(opts.scanOnly || opts.dryRun);
  let { file, doc } = mergeInventory(ws, task.courseKey, task.title, ex, repliesPath, scannedOnly);
  const template = { schema: 1, note: '仅把外部写好的回复原文填入对应 key/标题/url；空字符串不会发布。脚本不生成文案。', replies: Object.fromEntries(doc.topics.filter((t) => t.scored).map((t) => [t.key, ''])) };
  writeJson(path.join(ws.root, 'replies.template.json'), template);
  const scored = doc.topics.filter((t) => t.scored);
  ctx.log(`[${task.title}] 识别到 ${doc.topics.length} 个主题，其中明确计分 ${scored.length} 个；清单：${file}`);
  if (!scored.length) {
    ws.updateTask(task.courseKey, key, { status: 'skipped', kind: 'discuss', title: task.title, inventoryFile: file, reason: '没有发现明确计分证据，按规则不回帖', topicCount: doc.topics.length }, seed);
    ctx.log('  没有明确计分标记 → 全部跳过，不回复。');
    return { status: 'skipped', inventoryFile: file };
  }
  if (scannedOnly) {
    ws.updateTask(task.courseKey, key, { status: 'waiting-content', kind: 'discuss', title: task.title, inventoryFile: file, reason: '仅扫描（--scan-only/--dry-run），未回帖', scoredCount: scored.length }, seed);
    return { status: 'waiting-content', inventoryFile: file, scored: scored.length };
  }
  if (repliesDocError) {
    ws.updateTask(task.courseKey, key, { status: 'needs-attention', kind: 'discuss', title: task.title, inventoryFile: file, repliesFile: repliesPath, reason: '外部回复 JSON 读取失败：' + repliesDocError }, seed);
    ctx.warn(`外部回复文件读取失败：${repliesDocError}`);
    return { status: 'needs-attention' };
  }
  const listUrl = ex.href;
  let missing = 0;
  let unverified = 0;
  let posted = 0;
  for (const t of scored) {
    if (t.status === 'posted') { posted += 1; continue; }
    if (t.status === 'posted-unverified') { unverified += 1; continue; }
    const content = lookupReply(rows, t);
    if (!content) { t.status = 'waiting-content'; t.updatedAt = nowIso(); missing += 1; continue; }
    if (content.length > 10000) { t.status = 'needs-attention'; t.reason = '外部文本超过 10000 字符，拒绝自动发布'; t.updatedAt = nowIso(); unverified += 1; continue; }
    if (opts.submit === false) { t.status = 'ready-not-posted'; t.updatedAt = nowIso(); missing += 1; continue; }
    // 列表页：先打开主题。若已有 url，直接导航更可控；无 url 时点击标题。
    let current = await extractTopics(tab, { topicSelector: opts.topicSelector || '' });
    const looksDetail = current.editorPresent || (current.topics.length === 1 && current.href !== listUrl);
    if (!looksDetail) {
      if (t.url && /^https?:/i.test(t.url)) {
        await tab.goto(t.url);
      } else {
        const opened = await tab.fn(pageDiscussOp, { op: 'open', index: t.index, topicSelector: opts.topicSelector || '' });
        if (!opened.opened) { t.status = 'needs-attention'; t.reason = '无法打开主题卡片'; t.updatedAt = nowIso(); unverified += 1; continue; }
        await sleep(1800);
      }
    }
    // 详情页若出现明确“不计分”否定标记则中止；列表卡片上的明确计分证据已足够作为准入。
    const detailText = await pageText(tab, 20000);
    if (/不计分|不计入(?:课程)?(?:成绩|总分|考核)|不参与计分|不计成绩/.test(detailText.slice(0, 12000))) {
      t.status = 'skipped-unscored'; t.reason = '详情页出现不计分否定标记'; t.updatedAt = nowIso();
    } else {
      const r = await tab.fn(pageDiscussOp, { op: 'post', content, topicSelector: opts.topicSelector || '' });
      t.attempts = [...(t.attempts || []), { at: nowIso(), result: r }].slice(-5);
      if (r.ok && r.alreadyPresent) {
        t.status = 'posted'; t.evidence = '页面已存在相同文本，未重复发帖'; t.updatedAt = nowIso(); posted += 1;
      } else if (r.ok && r.stage === 'clicked') {
        await sleep(900);
        const after = await pageText(tab, 30000);
        const evidence = r.successHint || (r.editorCleared && after.includes(content) ? '编辑器已清空且回复正文出现在页面' : null);
        if (evidence) {
          t.status = 'posted'; t.evidence = evidence; t.postedAt = nowIso(); t.updatedAt = nowIso(); posted += 1;
          ws.audit('discuss.posted', { course: task.courseKey, task: key, topic: t.key, evidence });
          ctx.log(`  已回复：${t.title}（${evidence}）`);
        } else {
          t.status = 'posted-unverified'; t.reason = '已点击发表但未捕获成功提示/清空证据；不自动重试'; t.updatedAt = nowIso(); unverified += 1;
          ctx.warn(`  已点击「${r.clicked}」但无法确认发帖成功：${t.title}；标记 posted-unverified，不重试。`);
        }
      } else {
        t.status = r.editorFilled ? 'draft-filled-not-posted' : 'needs-attention';
        t.reason = r.reason || r.stage || '回帖失败'; t.updatedAt = nowIso(); unverified += 1;
        ctx.warn(`  未发布：${t.title}：${t.reason}`);
      }
    }
    // 下一条：回到列表重新定位，避免在详情页误用旧 index。
    if (t !== scored[scored.length - 1]) {
      if (listUrl && listUrl !== (await tab.ev('location.href').catch(() => ''))) await tab.goto(listUrl);
    }
  }
  doc.scannedAt = nowIso();
  writeJson(file, doc);
  const status = unverified > 0 ? 'needs-attention' : missing > 0 ? 'waiting-content' : 'done';
  const reason = status === 'done' ? `计分主题 ${scored.length} 个均已回复（页面文案启发式确认）` : status === 'waiting-content' ? `有 ${missing} 个计分主题等待外部回复文本：${repliesPath}` : `有 ${unverified} 个计分主题发布未确认，请人工查看`;
  ws.updateTask(task.courseKey, key, { status, kind: 'discuss', title: task.title, inventoryFile: file, repliesFile: repliesPath, scoredCount: scored.length, postedCount: posted, missingCount: missing, unverifiedCount: unverified, reason, ...(status === 'done' ? { completedAt: nowIso(), evidence: '发表成功提示或正文已出现（启发式）' } : {}) }, seed);
  if (status === 'waiting-content') ctx.log(`  有 ${missing} 个计分主题缺外部文本；把回复原文填入 ${repliesPath}（模板 ${path.join(ws.root, 'replies.template.json')}）后重跑 discuss。`);
  return { status, inventoryFile: file, posted, missing, unverified };
}

export { SUCCESS_RE };
