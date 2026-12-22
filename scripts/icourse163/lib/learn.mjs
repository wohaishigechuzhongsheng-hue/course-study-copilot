/**
 * 课程扫描、章节大纲发现、1.0x 视频播放、文档访问、任务分派与并发调度。
 * 公开页只确认了 /course/<slug> 的 courseDto 与部分静态类名；登录后的章节 DOM、
 * 视频控件外层结构、SPOC 路径均为待实测假设。可用 --outline-selector 覆盖大纲条目 CSS。
 */
import fs from 'node:fs';
import path from 'node:path';
import {
  UserError, sleep, norm, truncate, nowIso, stableKey, readJson, writeJson,
  parseInteger, envFlag, fmtDuration,
} from './util.mjs';
import { createTab, closeTarget, attach, findCourseTarget, openCourseTab, listPages } from './cdp.mjs';
import { guardLogin, pageText, clickButton, clickIfPresent, waitFor, probeLogin } from './page.mjs';
import { courseKeyFor, taskKeyFor, resolveCourse } from './store.mjs';
import { extractQuestions, processQuizOnPage } from './quiz.mjs';
import { processExamOnPage } from './exam.mjs';
import { processDiscussionOnPage } from './discuss.mjs';

const ORIGIN = 'https://www.icourse163.org';

export function classifyContent(text) {
  const t = norm(text);
  if (!t) return 'unknown';
  if (/考试|期末考|期中考|结课考|补考|缓考/.test(t)) return 'exam';
  if (/单元作业|作业|互评|同伴互评|学生互评/.test(t)) return 'homework';
  if (/课堂交流|交流区|讨论区|讨论题|主题讨论|回帖|发帖|讨论回复|讨论\b/.test(t)) return 'discuss';
  if (/单元测验|测验|测试|随堂测|随堂练习|单选题|多选题|判断题|填空题|习题|小测/.test(t)) return 'quiz';
  if (/课件|文档|讲义|图文|资料|PPT|PDF|阅读材料|拓展阅读/.test(t)) return 'document';
  if (/视频|微课|录播|讲座|观看|放映/.test(t)) return 'video';
  return 'unknown';
}

/** 解析公开课程链接；仅接受 icourse163.org 的 /course、/learn、/spoc/... 形态。 */
export function parseCourseHref(href) {
  let u;
  try { u = new URL(href, ORIGIN); } catch { return null; }
  if (!/(^|\.)icourse163\.org$/i.test(u.hostname)) return null;
  // 实测 2026-12-21：新版 MOOC 前端为 /mooc/learn/<slug>/content?tid=<termId>；
  // SPOC 仍是 /spoc/learn/<slug>#/learn/...（旧 hash 前端）；旧 MOOC 为 /learn/<slug>#/learn/...。
  let platform; let mode; let slug;
  const m = u.pathname.match(/^\/(spoc\/)?(course|learn)\/([A-Za-z0-9_-]+)\/?$/);
  if (m) { platform = m[1] ? 'spoc' : 'mooc'; mode = m[2]; slug = m[3]; }
  else {
    const mm = u.pathname.match(/^\/mooc\/learn\/([A-Za-z0-9_-]+)(?:\/content)?\/?$/);
    if (!mm) return null;
    platform = 'mooc'; mode = 'learn'; slug = mm[1];
  }
  if (/^(login|register|introduction|list)$/i.test(slug)) return null;
  const tid = u.searchParams.get('tid') || u.searchParams.get('termId') || '';
  const numeric = slug.match(/(\d{4,})$/);
  const courseId = numeric ? numeric[1] : slug;
  return { platform, mode, slug, tid, courseId, origin: u.origin };
}

export function toLearnUrl(href) {
  const p = parseCourseHref(href);
  if (!p) return null;
  const u = new URL(href, ORIGIN);
  u.pathname = p.platform === 'spoc' ? `/spoc/learn/${p.slug}` : `/learn/${p.slug}`;
  u.hash = '';
  return u.toString();
}

/** 页面内：读取我的课程页的课程链接。只读 DOM，不调用私有 RPC。 */
async function scanCoursesInPage() {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const visible = (el) => {
    if (!el) return false;
    const s = getComputedStyle(el); const r = el.getBoundingClientRect();
    return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 1 && r.height > 1;
  };
  const rows = [];
  for (const a of document.querySelectorAll('a[href]')) {
    const href = a.href;
    if (!/icourse163\.org/i.test(href) || !/\/(spoc\/)?(course|learn)\/[A-Za-z0-9_-]+/i.test(href)) continue;
    const text = norm(a.innerText || a.textContent || a.getAttribute('title') || '');
    const card = a.closest('[class*="course-card"],[class*="courseCard"],[class*="course-item"],[class*="courseItem"],[class*="my-course"],[class*="myCourse"],[class*="course-list"] li,[class*="card"]');
    const cardText = String(card?.innerText || '').replace(/\r/g, '').trim().slice(0, 500);
    rows.push({ href, text: text.slice(0, 200), titleAttr: norm(a.getAttribute('title')).slice(0, 200), cardText, visible: visible(a) });
  }
  // 实测 2026-12-21 登录后的「我的课程」：课程卡片是 a.j-course-card-box（自身无 href，靠点击事件跳转），
  // 标题在 .title .text / span.text；进度 .course-progress-text-span；状态 .course-status；分数 .score。
  // 已结束/有成绩的卡片内含 /learn/<slug>#/learn/score 或 /spoc/learn/<slug>#/learn/score；
  // 在学新课（示例课程）没有该链接，需要点击卡片开新标签后从真实地址取 slug/tid。
  const cards = [...document.querySelectorAll('a.j-course-card-box')].filter(visible).map((a) => ({
    title: norm(a.querySelector('.title .text')?.innerText || a.querySelector('span.text')?.innerText || a.querySelector('img')?.alt || '').slice(0, 120),
    status: norm(a.querySelector('.course-status')?.innerText || '').slice(0, 80),
    progress: norm(a.querySelector('.course-progress-text-span')?.innerText || a.querySelector('.course-progress')?.innerText || '').slice(0, 80),
    score: norm(a.querySelector('.score')?.innerText || '').slice(0, 40),
    hrefs: [...a.querySelectorAll('a[href]')].map((x) => x.href).filter((h) => /^https?:/i.test(h) && /icourse163\.org/i.test(h)),
  }));
  const body = norm(document.body?.innerText || '');
  return {
    href: location.href, title: document.title, rows, cards,
    context: body.slice(0, 1000), atRoot: location.pathname === '/' && !location.hash,
    hasMyHeading: /我的课程|我的学习|在学课程|我学习的课程|我的学堂|学习中心/.test(body),
    hasSpocTab: !!document.querySelector('.u-st-spoc-course a'),
    links: [...document.querySelectorAll('a,button,[role="button"]')].filter(visible).map((el) => ({ text: norm(el.innerText || ''), href: el.href || '' })).filter((x) => x.text.length > 0 && x.text.length <= 20).slice(0, 120),
  };
}

const GENERIC_ACTION = /^(进入学习|开始学习|继续学习|查看详情|去学习|立即学习|查看课程|进入课程|学习|免费学习|报名|立即报名|查看|详情)$/;

/** 点击无 href 的课程卡片，从新开的标签页读取真实学习地址，然后关闭该临时标签页。 */
async function probeCardByClick(tab, port, title) {
  const before = new Set((await listPages(port)).map((p) => p.id));
  const clicked = await tab.fn((t) => {
    const cards = [...document.querySelectorAll('a.j-course-card-box')];
    const a = cards.find((x) => ((x.querySelector('.title .text')?.innerText || x.querySelector('span.text')?.innerText || x.querySelector('img')?.alt || '').trim()) === t);
    if (!a) return false;
    a.click();
    return true;
  }, title);
  if (!clicked) return null;
  let fresh = null;
  for (let i = 0; i < 30 && !fresh; i += 1) {
    await sleep(300);
    fresh = (await listPages(port)).find((p) => !before.has(p.id) && /icourse163\.org/i.test(p.url || ''));
  }
  if (!fresh) return null;
  await sleep(1800);
  try {
    const cur = (await listPages(port)).find((p) => p.id === fresh.id);
    if (cur?.url) fresh = cur;
  } catch { /* ignore */ }
  const finalUrl = fresh.url;
  try { await closeTarget(port, fresh.id); } catch { /* ignore */ }
  return finalUrl;
}

export async function scanCourses(ws, tab, ctx, { url } = {}) {
  const targetUrl = url || ctx.options?.url || process.env.ICOURSE_MY_COURSES_URL || `${ORIGIN}/`;
  ws.log(`扫描课程列表：${targetUrl}`);
  await tab.goto(targetUrl, { settleMs: 2200 });
  let login = await probeLogin(tab);
  if (login.status === 'logged-out') {
    throw new UserError(`未登录或登录已失效（${login.reasons.join('；')}）。请由用户在镜像浏览器中手动登录后再 scan；适配层不会尝试登录。`, 'NOT_LOGGED_IN');
  }
  let page = await tab.fn(scanCoursesInPage);
  // 从首页导航到“我的课程”；优先取真实 href 直接导航，否则点击可见入口。
  if ((!page.cards?.length && !page.rows.some((r) => r.visible)) || page.atRoot) {
    const entry = page.links.find((x) => /^(我的课程|我的学习|进入学习|学习中心|我的学堂)$/.test(x.text));
    if (entry?.href && /^https?:/i.test(entry.href)) {
      ws.log(`从导航进入：${entry.text}`);
      await tab.goto(entry.href, { settleMs: 2400 });
      page = await tab.fn(scanCoursesInPage);
    } else if (entry) {
      const clicked = await clickButton(tab, '^(我的课程|我的学习|进入学习|学习中心|我的学堂)$');
      if (clicked.clicked) { await sleep(2600); page = await tab.fn(scanCoursesInPage); }
    }
  }
  if (page.atRoot && !page.hasMyHeading) {
    const snap = truncate(page.context, 180);
    throw new UserError(`未能确认进入“我的课程”列表（当前 ${page.href}）。请手动打开我的课程页后传 --url <地址> 或设 ICOURSE_MY_COURSES_URL。页面：${snap}`, 'COURSE_PAGE_UNKNOWN');
  }
  // 实测：个人中心「我的课程」有 MOOC / SPOC 两个 tab；先读当前（MOOC），再点 SPOC tab 读一遍。
  let allCards = [...(page.cards || [])];
  const moocPageUrl = page.href;
  // 必须在仍停留于 MOOC tab 时探测无 href 的在学新课卡片（切到 SPOC 后这些卡片就不在 DOM 里了）。
  for (const card of allCards) {
    if ((card.hrefs || []).some((h) => parseCourseHref(h))) continue;
    try { card._probedUrl = await probeCardByClick(tab, ctx.port, card.title); } catch (err) { ctx.warn(`探测课程「${card.title}」真实地址失败：${err.message}`); }
  }
  if (page.hasSpocTab) {
    const clickedSpoc = await tab.fn(() => { const a = document.querySelector('.u-st-spoc-course a'); if (!a) return false; a.click(); return true; });
    if (clickedSpoc) {
      await sleep(3200);
      const spocPage = await tab.fn(scanCoursesInPage);
      allCards = allCards.concat((spocPage.cards || []).map((c) => ({ ...c, _fromSpocTab: true })));
    }
  }
  const seen = new Map();
  for (const card of allCards) {
    let p = null;
    for (const h of card.hrefs || []) { const q = parseCourseHref(h); if (q) { p = q; break; } }
    let actualUrl = card._probedUrl || null;
    if (!p) {
      // 在学新课卡片自身没有 href；点击后从新标签真实地址取 slug/tid（如 示例课程 → /mooc/learn/EXAMPLE-1000000001/content?tid=1000000002）。
      if (!actualUrl) { try { actualUrl = await probeCardByClick(tab, ctx.port, card.title); } catch (err) { ctx.warn(`探测课程「${card.title}」真实地址失败：${err.message}`); } }
      if (actualUrl) p = parseCourseHref(actualUrl);
      if (p && card._fromSpocTab && p.platform === 'mooc') {
        // SPOC tab 中的在学新课若点击后落到同步的源课程（平台同步课程），保留为 SPOC 条目，slug 用卡片自身的 score 链接不可得时从当前页推断。
        p = null;
      }
    }
    if (!p) {
      // SPOC 在学新课卡片通常含 /spoc/learn/<slug>#/learn/score；若仍没有，只能跳过并告警。
      if (card.title) ctx.warn(`跳过无法解析 slug 的课程卡片：${card.title}`);
      continue;
    }
    const key = courseKeyFor(p);
    const learnUrl = actualUrl && p.platform === 'mooc' ? (() => { const u = new URL(actualUrl); u.hash = ''; return u.toString(); })() : toLearnUrl(`${ORIGIN}/${p.platform === 'spoc' ? 'spoc/' : ''}learn/${p.slug}`);
    if (seen.has(key)) continue;
    seen.set(key, {
      key, title: card.title || p.slug, platform: p.platform, slug: p.slug, courseId: p.courseId, tid: p.tid || null,
      url: `${ORIGIN}/${p.platform === 'spoc' ? 'spoc/' : ''}course/${p.slug}`,
      learnUrl, source: 'dom-card', tested: true,
      status: card.status || '', progress: card.progress || '', scoreText: card.score || '',
      active: !/已结束/.test(card.status || ''),
    });
  }
  // 兜底：若新版卡片结构完全没命中，再用可见链接启发式（旧版前端）。
  if (!seen.size) {
    for (const r of page.rows) {
      const p = parseCourseHref(r.href);
      if (!p) continue;
      const u = new URL(r.href); u.hash = '';
      const key = courseKeyFor(p);
      if (seen.has(key)) continue;
      const candidates = [r.text, r.titleAttr, ...(r.cardText ? r.cardText.split(/\n+/).map(norm) : [])].filter((x) => x && !GENERIC_ACTION.test(x) && !/^\d+\s*\.\d+分$/.test(x) && x !== '查看课程介绍');
      const title = (candidates.find((x) => x.length >= 2 && x.length <= 100) || p.slug).slice(0, 120);
      seen.set(key, { key, title, platform: p.platform, slug: p.slug, courseId: p.courseId, tid: p.tid || null, url: u.toString(), learnUrl: toLearnUrl(u.toString()), source: 'dom-anchor', tested: false });
    }
  }
  const courses = [...seen.values()];
  if (!courses.length) {
    throw new UserError(`页面已打开（${page.href}），但未发现可解析的课程卡片/链接。可能尚未登录、列表仍加载、或前端 class/路由已变化；请检查页面或用 --url。页面片段：${truncate(page.context, 200)}`, 'NO_COURSES_FOUND');
  }
  ws.saveCourses(courses, { pageUrl: moocPageUrl, tested: true, note: '2026-12-21 实测登录后的个人中心：解析 a.j-course-card-box（标题/状态/进度/分数），点击无 href 的在学新课卡片取真实 /mooc/learn/<slug>/content?tid=...；并切换 SPOC课程 tab 扫描。' });
  ws.audit('scan', { count: courses.length, pageUrl: moocPageUrl, keys: courses.map((c) => c.key) });
  return courses;
}

/** 页面内：提取/点击学习页左侧大纲条目（纯启发式）。 */
async function pageOutlineOp(payload) {
  const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
  const visible = (el) => {
    if (!el || !(el instanceof Element)) return false;
    const s = getComputedStyle(el); const r = el.getBoundingClientRect();
    return s.display !== 'none' && s.visibility !== 'hidden' && Number(s.opacity) !== 0 && r.width > 1 && r.height > 1;
  };
  const cls = (el) => typeof el?.className === 'string' ? el.className : '';
  const collect = () => {
    if (payload.outlineSelector) return [...document.querySelectorAll(payload.outlineSelector)].filter(visible);
    const selector = 'a,button,[role="button"],[role="treeitem"],[class*="item"],[class*="node"],[class*="chapter"],[class*="section"],[class*="unit"],[class*="lesson"],[class*="knowledge"],[class*="leaf"],[class*="tree"]';
    let nodes = [...document.querySelectorAll(selector)].filter(visible).filter((el) => {
      const t = norm(el.innerText || el.textContent);
      if (t.length < 2 || t.length > 180) return false;
      const r = el.getBoundingClientRect();
      // 学习页目录通常是左侧窄栏；排除页头/页脚和右半边。
      if (r.left > innerWidth * 0.62) return false;
      if (el.closest('header,footer,[class*="header"],[class*="topbar"],[class*="navbar"],[class*="footer"]')) return false;
      const c = cls(el);
      if (/course-title|courseTitle|logo|avatar|user-name|breadcrumb|tab/i.test(c)) return false;
      return /item|node|chapter|section|unit|lesson|knowledge|leaf|tree|content|outline|catalog/i.test(c) || el.matches('a,button,[role="button"],[role="treeitem"]');
    });
    // 保留最内层条目，剔除包住整棵树的容器。
    nodes = nodes.filter((el) => !nodes.some((other) => other !== el && el.contains(other) && norm(other.innerText) === norm(el.innerText)));
    return nodes;
  };
  // ===== SPOC 旧 hash 前端（/spoc/learn/EXAMPLE-1000000003#/learn/content）=====
  // 结构：.m-learnChapterNormal 章节（h3.j-titleName）→ .u-learnLesson（normal/quiz/homework）→
  //       normal 内 .sourceList .lsicon[data-cid][title="视频…"/"文档…"]；未展开章节懒加载，需点 .titleBox。
  // 末尾另有 .m-learnChapterNormal.exam（示例课程考试）。
  const isSpocOutline = () => !!document.querySelector('.m-learnChapterNormal');
  const ensureSpocContent = async () => {
    if (isSpocOutline()) return true;
    const menu = [...document.querySelectorAll('li.ant-menu-item')].find((x) => norm(x.innerText) === '课件');
    if (menu) { menu.click(); await new Promise((r) => setTimeout(r, 2800)); }
    return isSpocOutline();
  };
  const expandSpoc = async () => {
    for (const ch of [...document.querySelectorAll('.m-learnChapterNormal')]) {
      if (ch.classList.contains('exam')) continue;
      if (ch.querySelectorAll('.u-learnLesson').length) continue;
      ch.querySelector('.titleBox')?.click();
      await new Promise((r) => setTimeout(r, 900));
    }
    await new Promise((r) => setTimeout(r, 1800));
  };
  const collectSpoc = async () => {
    if (!(await ensureSpocContent())) return null;
    await expandSpoc();
    const entries = [];
    for (const ch of [...document.querySelectorAll('.m-learnChapterNormal')]) {
      const chapter = norm(ch.querySelector('h3.j-titleName')?.innerText || '');
      const r0 = ch.getBoundingClientRect();
      if (ch.classList.contains('exam')) {
        entries.push({ index: entries.length, text: chapter, href: '', tag: 'div', className: 'm-learnChapterNormal exam', kindHint: 'exam', chapter, top: Math.round(r0.top + scrollY), height: Math.round(r0.height) });
        continue;
      }
      for (const l of [...ch.querySelectorAll('.u-learnLesson')]) {
        const lcls = cls(l);
        const lesson = norm(l.querySelector('.j-name')?.innerText || '');
        if (/\bquiz\b/.test(lcls) || /\bhomework\b/.test(lcls)) {
          const r = l.getBoundingClientRect();
          entries.push({ index: entries.length, text: lesson || norm(l.innerText).slice(0, 120), href: '', tag: 'div', className: lcls.slice(0, 140), kindHint: /\bquiz\b/.test(lcls) ? 'quiz' : 'homework', chapter, top: Math.round(r.top + scrollY), height: Math.round(r.height) });
        } else if (/\bnormal\b/.test(lcls)) {
          for (const ic of [...l.querySelectorAll('.lsicon')]) {
            const text = norm(ic.getAttribute('title') || ic.innerText || '');
            if (!text) continue;
            const r = ic.getBoundingClientRect();
            entries.push({
              index: entries.length, text, href: '', tag: 'div', className: cls(ic).trim().slice(0, 140),
              kindHint: /^视频/.test(text) ? 'video' : (/^文档/.test(text) ? 'document' : 'unknown'),
              dataCid: ic.getAttribute('data-cid') || '', chapter, lesson, top: Math.round(r.top + scrollY), height: Math.round(r.height),
            });
          }
        }
      }
    }
    return {
      href: location.href, title: document.title, tested: true, entries,
      bodyExcerpt: norm(document.body?.innerText || '').slice(0, 700),
      diagnostics: { candidates: entries.length, videos: document.querySelectorAll('video').length, iframes: document.querySelectorAll('iframe').length, spoc: true },
    };
  };
  if (payload.op === 'extract') {
    const spoc = await collectSpoc();
    if (spoc) return spoc;
    const nodes = collect();
    const entries = [];
    const seen = new Set();
    for (const el of nodes) {
      const text = norm(el.innerText || el.textContent);
      const href = el.href || el.querySelector('a[href]')?.href || '';
      const k = text + '|' + href;
      if (seen.has(k)) continue;
      seen.add(k);
      const r = el.getBoundingClientRect();
      entries.push({
        index: entries.length, text: text.slice(0, 180), href, tag: el.tagName.toLowerCase(),
        className: cls(el).slice(0, 140), top: Math.round(r.top + scrollY), height: Math.round(r.height),
      });
    }
    return {
      href: location.href, title: document.title, tested: false, entries,
      bodyExcerpt: norm(document.body?.innerText || '').slice(0, 700),
      diagnostics: { candidates: nodes.length, videos: document.querySelectorAll('video').length, iframes: document.querySelectorAll('iframe').length },
    };
  }
  if (payload.op === 'click') {
    if (await ensureSpocContent()) {
      await expandSpoc();
      const want = payload.entry || {};
      let hit = null;
      if (want.dataCid) hit = document.querySelector(`.m-learnChapterNormal .lsicon[data-cid="${String(want.dataCid).replace(/"/g, '')}"]`);
      if (!hit) hit = [...document.querySelectorAll('.m-learnChapterNormal .lsicon')].find((ic) => norm(ic.getAttribute('title') || ic.innerText || '') === want.text) || null;
      if (!hit && want.kindHint) {
        const sel = want.kindHint === 'quiz' ? '.u-learnLesson.quiz' : want.kindHint === 'homework' ? '.u-learnLesson.homework' : want.kindHint === 'exam' ? '.m-learnChapterNormal.exam' : '';
        if (sel) {
          const cands = [...document.querySelectorAll(sel)];
          hit = cands.find((e) => norm(e.querySelector('.j-name')?.innerText || e.querySelector('h3.j-titleName')?.innerText || '').startsWith(want.text)) || cands[0] || null;
        }
      }
      if (!hit) return { clicked: false, reason: 'spoc-entry-not-found', candidates: document.querySelectorAll('.m-learnChapterNormal .lsicon,.u-learnLesson').length };
      hit.scrollIntoView({ block: 'center', inline: 'nearest' });
      const target = hit.classList.contains('exam') ? (hit.querySelector('.titleBox') || hit) : hit;
      target.click();
      return { clicked: true, text: norm(hit.getAttribute?.('title') || hit.innerText || ''), href: location.href, className: cls(hit).slice(0, 100), dataCid: hit.getAttribute?.('data-cid') || '' };
    }
    const nodes = collect();
    let hit = null;
    const want = payload.entry || {};
    const items = nodes.map((el) => ({ el, text: norm(el.innerText || el.textContent), href: el.href || el.querySelector('a[href]')?.href || '' }));
    hit = items.find((x) => x.text === want.text && x.href === (want.href || '')) || items.find((x) => x.text === want.text) || null;
    if (!hit && Number.isInteger(payload.index)) hit = items[payload.index] || null;
    if (!hit) return { clicked: false, reason: 'outline-entry-not-found', candidates: items.length };
    hit.el.scrollIntoView({ block: 'center', inline: 'nearest' });
    hit.el.click();
    return { clicked: true, text: hit.text, href: hit.href, className: cls(hit.el).slice(0, 100) };
  }
  throw new Error('unsupported op');
}

export async function extractOutline(tab, { outlineSelector = '' } = {}) {
  return tab.fn(pageOutlineOp, { op: 'extract', outlineSelector });
}

export async function clickOutlineEntry(tab, entry, { outlineSelector = '' } = {}) {
  return tab.fn(pageOutlineOp, { op: 'click', entry, index: entry.index, outlineSelector });
}

function looksPublicCourseRedirect(actual, wanted) {
  try {
    const a = new URL(actual); const w = new URL(wanted);
    return /\/course\//.test(a.pathname) && /\/learn\//.test(w.pathname);
  } catch { return false; }
}

/** 打开课程学习页并读大纲；返回任务数组（不执行）。 */
export async function discoverCourseTasks(ws, tab, ctx, course, { outlineSelector = '', quiet = false } = {}) {
  const learnUrl = course.learnUrl || toLearnUrl(course.url);
  if (!learnUrl) throw new UserError(`课程 ${course.key} 没有可用的 learnUrl/url。`);
  if (!quiet) ctx.log(`发现章节：${course.title}`);
  await tab.goto(learnUrl, { settleMs: 2200 });
  const probe = await tab.fn(() => ({ href: location.href, title: document.title, text: (document.body?.innerText || '').replace(/\s+/g, ' ').slice(0, 500) }));
  const login = await probeLogin(tab);
  if (login.status === 'logged-out' || looksPublicCourseRedirect(probe.href, learnUrl)) {
    throw new UserError(`打开学习页时被带到公开页/登录入口（${probe.href}）。需要用户先在镜像浏览器中手动登录并确保已选修该课；适配层不会尝试登录。`, 'NOT_LOGGED_IN');
  }
  const outline = await extractOutline(tab, { outlineSelector });
  if (!outline.entries.length) {
    writeJson(path.join(ws.root, 'outlines', `${course.key}.error.json`), { at: nowIso(), course: course.key, learnUrl, page: probe, outline, tested: false });
    throw new UserError(`未从学习页识别到章节条目（${probe.href}）。可先人工打开页面，用 --outline-selector "<一行的 CSS>" 指定；诊断已写 outlines/${course.key}.error.json。页面片段：${truncate(probe.text, 180)}`, 'OUTLINE_NOT_FOUND');
  }
  const occurrences = new Map();
  const tasks = outline.entries.map((e) => {
    const base = e.href || e.text;
    const occurrence = occurrences.get(base) || 0;
    occurrences.set(base, occurrence + 1);
    const taskId = taskKeyFor(course.key, e, occurrence);
    const kindGuess = classifyContent(e.text);
    return { taskId, courseKey: course.key, courseTitle: course.title, platform: course.platform, learnUrl, index: e.index, text: e.text, href: e.href, occurrence, kindGuess };
  });
  writeJson(path.join(ws.root, 'outlines', `${course.key}.json`), { schema: 1, capturedAt: nowIso(), course: course.key, title: course.title, learnUrl, tested: false, outlineSelector: outlineSelector || null, entries: outline.entries, tasks });
  ws.updateCourse(course.key, { title: course.title, platform: course.platform, url: course.url, learnUrl, lastOutlineAt: nowIso(), outlineCount: tasks.length, taskOrder: tasks.map((t) => t.taskId) }, { key: course.key, title: course.title });
  for (const t of tasks) {
    const prev = ws.getTask(course.key, t.taskId);
    if (!prev) ws.updateTask(course.key, t.taskId, { status: 'pending', kind: t.kindGuess, title: t.text, index: t.index, href: t.href || '' }, { key: course.key, title: course.title });
  }
  if (!quiet) ctx.log(`  识别到 ${tasks.length} 个大纲条目：${tasks.map((t) => `${t.kindGuess}:${truncate(t.text, 22)}`).slice(0, 8).join(' | ')}${tasks.length > 8 ? ' …' : ''}`);
  return tasks;
}

export async function selectCourses(ws, selector) {
  const doc = ws.courses();
  if (!doc) throw new UserError(`找不到 ${ws.coursesFile}；请先运行 scan。`);
  if (!selector) return doc.courses || [];
  return [resolveCourse(doc, selector)];
}

/** 建一个临时标签页逐课发现大纲，结束后关闭自建标签页。 */
export async function discoverTasks(ws, ctx, courses, { outlineSelector = '' } = {}) {
  if (!courses.length) throw new UserError('没有选中任何课程。');
  const tab = await createTab(ctx.port, { url: 'about:blank', width: 900, height: 640 });
  const all = [];
  const errors = [];
  try {
    for (const course of courses) {
      try { all.push(...await discoverCourseTasks(ws, tab, ctx, course, { outlineSelector })); }
      catch (err) { errors.push({ course: course.key, title: course.title, error: err.message }); ctx.warn(`[${course.title}] 大纲发现失败：${err.message}`); }
    }
  } finally { await closeTarget(ctx.port, tab.targetId); tab.close(); }
  if (!all.length && errors.length) throw new UserError(errors.map((e) => `${e.title}: ${e.error}`).join('\n'), errors.some((e) => /登录/.test(e.error)) ? 'NOT_LOGGED_IN' : 'DISCOVERY_FAILED');
  return { tasks: all, errors };
}

/** 页面内：播放探针/保持 1.0x；不设置 currentTime，不调用倍速。 */
async function videoOp(payload) {
  const vs = [...document.querySelectorAll('video')];
  const info = vs.map((v, i) => {
    const r = v.getBoundingClientRect(); const s = getComputedStyle(v);
    return { i, t: Number.isFinite(v.currentTime) ? v.currentTime : 0, dur: Number.isFinite(v.duration) ? v.duration : 0, paused: !!v.paused, ended: !!v.ended, rate: v.playbackRate, ready: v.readyState, w: Math.round(r.width), h: Math.round(r.height), visible: s.display !== 'none' && s.visibility !== 'hidden' && r.width > 1 && r.height > 1 };
  });
  if (payload.op === 'probe') {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const overlay = [...document.querySelectorAll('[role="dialog"],[class*="modal"],[class*="dialog"],[class*="popup"],[class*="mask"],[class*="question"]')].filter((el) => {
      const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 40 && r.height > 30;
    }).map((el) => norm(el.innerText || '')).filter((t) => /弹题|请回答|回答问题|课堂小测|防挂机|验证|继续学习请|请选择答案/.test(t)).slice(0, 2);
    return { href: location.href, visibility: document.visibilityState, videos: info, overlay, playError: window.__icoursePlayError || null, tested: false };
  }
  if (payload.op === 'ensure') {
    const v = vs[payload.i] || vs.find((x) => x.isConnected && !x.ended);
    if (!v) return { ok: false, reason: 'video-gone' };
    window.__icoursePlayError = null;
    v.muted = true;
    v.defaultPlaybackRate = 1;
    v.playbackRate = 1; // 严格 1.0x；每轮重新断言，防止播放器重置或外部改成倍速
    if (v.paused && !v.ended) {
      try { const p = v.play(); if (p && p.catch) p.catch((e) => { window.__icoursePlayError = String(e?.name || e?.message || e); }); }
      catch (e) { window.__icoursePlayError = String(e?.message || e); }
    }
    return { ok: true, paused: v.paused, ended: v.ended, rate: v.playbackRate, ready: v.readyState };
  }
  throw new Error('unsupported video op');
}

export async function playVideoToEnd(tab, ws, ctx, task, opts = {}) {
  const pollMs = parseInteger(opts.pollMs, 'VIDEO_POLL_MS', { min: 250, max: 60000, fallback: 5000 });
  const timeoutMin = parseInteger(opts.timeoutMin, 'VIDEO_TIMEOUT_MIN', { min: 1, max: 1440, fallback: 240 });
  const loadTimeoutMs = parseInteger(opts.loadTimeoutMs, 'VIDEO_LOAD_TIMEOUT_MS', { min: 5000, max: 600000, fallback: 45000 });
  const stallMs = parseInteger(opts.stallMs, 'VIDEO_STALL_MS', { min: 5000, max: 600000, fallback: 60000 });
  const started = Date.now();
  let firstSeen = null;
  let lastT = -1;
  let lastProgressAt = Date.now();
  let chosen = null;
  let hiddenWarned = false;
  let playFailures = 0;
  let sawPlaying = false;
  let rateResetNotice = false;
  while (Date.now() - started < timeoutMin * 60000) {
    const st = await tab.fn(videoOp, { op: 'probe' });
    if (!st.videos.length) {
      if (!firstSeen) firstSeen = Date.now();
      if (Date.now() - firstSeen > loadTimeoutMs) {
        const reason = '页面没有 <video> 元素（可能尚未加载、视频在 iframe/自绘播放器，或点击未打开内容）';
        ws.updateTask(task.courseKey, task.taskId, { status: 'needs-attention', kind: 'video', title: task.title, reason, pageText: st.overlay?.join('；') || '' });
        return { status: 'needs-attention', reason };
      }
      await sleep(Math.min(pollMs, 1000)); continue;
    }
    if (st.visibility !== 'visible' && !hiddenWarned) { hiddenWarned = true; ctx.warn(`[${task.title}] 页面 visibilityState=${st.visibility}；后台可能节流播放/心跳，请保持镜像窗口可见。`); }
    // 选择第一个尚未结束且可见的视频；播放结束后自动轮到下一个（不跳转 currentTime）。
    const candidates = st.videos.filter((v) => v.visible && v.w > 60 && v.h > 40);
    const pool = candidates.length ? candidates : st.videos;
    const pick = pool.find((v) => !v.ended && (v.dur > 0 || v.ready > 0)) || pool.find((v) => !v.ended) || null;
    if (!pick) {
      const finished = pool.filter((v) => v.ended && v.dur > 0);
      if (finished.length) {
        await sleep(1200);
        const ui = await pageText(tab, 12000).catch(() => '');
        const uiDone = /已完成|已学完|已完成学习|已观看/.test(ui);
        const evidence = { ended: true, rate: 1, videosFinished: finished.length, durationSeconds: Math.round(finished[finished.length - 1].dur), uiDone, visibilitySeen: hiddenWarned ? st.visibility : 'visible', tested: false };
        ws.updateTask(task.courseKey, task.taskId, { status: 'done', kind: 'video', title: task.title, evidence, completedAt: nowIso(), note: '证据是媒体元素 ended 且播放速率保持 1.0x；未独立核对平台服务端进度。' });
        ws.audit('video.ended', { task: task.taskId, course: task.courseKey, ...evidence });
        ctx.log(`[${task.title}] 视频播放到结束（1.0x${uiDone ? '，页面出现已完成字样' : ''}）。`);
        return { status: 'done', evidence };
      }
      if (!firstSeen) firstSeen = Date.now();
      if (Date.now() - firstSeen > loadTimeoutMs) {
        const reason = '视频元素存在但一直未就绪/没有有效时长';
        ws.updateTask(task.courseKey, task.taskId, { status: 'needs-attention', kind: 'video', title: task.title, reason, videoState: st.videos });
        return { status: 'needs-attention', reason };
      }
      await sleep(pollMs); continue;
    }
    if (chosen !== pick.i) { chosen = pick.i; lastT = pick.t; lastProgressAt = Date.now(); firstSeen = firstSeen || Date.now(); }
    if (pick.rate !== 1 && !rateResetNotice) { rateResetNotice = true; ws.audit('video.rate-reset', { task: task.taskId, observed: pick.rate }); }
    if (!pick.paused && pick.t > lastT + 0.05) { sawPlaying = true; lastProgressAt = Date.now(); }
    lastT = Math.max(lastT, pick.t);
    if (pick.ready === 0 && Date.now() - firstSeen > loadTimeoutMs) {
      const reason = '视频 readyState 持续为 0，未能加载';
      ws.updateTask(task.courseKey, task.taskId, { status: 'needs-attention', kind: 'video', title: task.title, reason, videoState: pick });
      return { status: 'needs-attention', reason };
    }
    const ensured = await tab.fn(videoOp, { op: 'ensure', i: pick.i });
    if (!pick.paused && pick.rate === 1) playFailures = 0;
    if (ensured && ensured.ok && (ensured.paused || st.playError)) {
      playFailures += 1;
      if (playFailures >= 3) {
        const overlay = st.overlay.length ? st.overlay.join('；') : '';
        if (overlay || playFailures >= 5) {
          const reason = overlay ? `视频被弹题/验证层暂停，需人工处理：${truncate(overlay, 180)}` : `video.play() 多次未能恢复：${st.playError || 'paused'}`;
          ws.updateTask(task.courseKey, task.taskId, { status: 'needs-attention', kind: 'video', title: task.title, reason, videoState: pick });
          ctx.warn(`[${task.title}] ${reason}`);
          return { status: 'needs-attention', reason };
        }
      }
    }
    if (Date.now() - lastProgressAt > stallMs && (sawPlaying || Date.now() - firstSeen > loadTimeoutMs)) {
      const reason = `播放进度 ${Math.round(stallMs / 1000)} 秒没有前进（t=${pick.t.toFixed(1)}，paused=${pick.paused}，ready=${pick.ready}${hiddenWarned ? '，页面曾不可见' : ''}）`;
      ws.updateTask(task.courseKey, task.taskId, { status: 'needs-attention', kind: 'video', title: task.title, reason, videoState: pick, hiddenWarned });
      ctx.warn(`[${task.title}] ${reason}`);
      return { status: 'needs-attention', reason };
    }
    const elapsed = (Date.now() - started) / 1000;
    if (pick.dur > 0 && pick.t > 0 && elapsed > 30 && Math.floor(elapsed) % 30 === 0) {
      ws.updateTask(task.courseKey, task.taskId, { status: 'running', kind: 'video', title: task.title, progress: { t: Math.round(pick.t), dur: Math.round(pick.dur), rate: 1, hidden: st.visibility !== 'visible' } });
    }
    await sleep(pollMs);
  }
  const reason = `视频超过 ${timeoutMin} 分钟上限仍未结束（t=${lastT}）`;
  ws.updateTask(task.courseKey, task.taskId, { status: 'needs-attention', kind: 'video', title: task.title, reason });
  return { status: 'needs-attention', reason };
}

/** 当前打开的章节内容分类：视频优先，其次编辑/题型/按钮文本。 */
export async function inspectOpened(tab) {
  return tab.fn(() => {
    const norm = (s) => String(s || '').replace(/\s+/g, ' ').trim();
    const vis = (el) => { const s = getComputedStyle(el); const r = el.getBoundingClientRect(); return s.display !== 'none' && s.visibility !== 'hidden' && r.width > 1 && r.height > 1; };
    const body = norm(document.body?.innerText || '');
    const buttons = [...document.querySelectorAll('button,a,[role="button"],[class*="btn"],[class*="button"]')].filter(vis).map((el) => norm(el.innerText || el.value || '')).filter((t) => t && t.length <= 30).slice(0, 100);
    return {
      href: location.href, title: document.title, visibility: document.visibilityState,
      videoCount: [...document.querySelectorAll('video')].filter(vis).length,
      iframeCount: document.querySelectorAll('iframe').length,
      embedCount: document.querySelectorAll('embed,object,canvas').length,
      editorCount: [...document.querySelectorAll('textarea,[contenteditable="true"]')].filter(vis).length,
      inputs: [...document.querySelectorAll('input[type="radio"],input[type="checkbox"]')].filter((i) => !i.disabled).length,
      buttons, text: body.slice(0, 1600),
    };
  });
}

function chooseRuntimeKind(task, probe) {
  if (probe.videoCount > 0) return 'video';
  const joined = `${probe.buttons.join(' ')} ${probe.text}`;
  if (/开始考试|进入考试|继续考试|交卷|提交试卷/.test(joined)) return 'exam';
  if (/开始测验|开始答题|继续答题|提交答案|单选题|多选题|判断题|填空题/.test(joined) || probe.inputs >= 2) return 'quiz';
  if (/课堂交流|交流区|参与讨论|发表回复|我要回复|回复话题/.test(joined) && (probe.editorCount > 0 || /讨论|交流/.test(probe.text))) return 'discuss';
  if (/单元作业|互评|同伴互评|提交作业|作业要求|作业截止/.test(joined)) return 'homework';
  if (task.kindGuess && task.kindGuess !== 'unknown') return task.kindGuess;
  if (probe.embedCount > 0 || /课件|文档|PPT|PDF|讲义/.test(probe.text)) return 'document';
  return 'unknown';
}

/** 单元作业：客观题可复用外部答案流程；主观题/互评只登记状态，绝不生成内容或评价。 */
export async function processHomeworkOnPage(tab, ws, ctx, task) {
  const ex = await extractQuestions(tab, { questionSelector: ctx.options?.questionSelector || '' }).catch(() => ({ questions: [] }));
  const supported = ex.questions.length > 0 && ex.questions.every((q) => ['single', 'multiple', 'judge', 'fill'].includes(q.type));
  if (supported) {
    ctx.log(`[${task.title}] 作业页识别为客观题（${ex.questions.length} 题），复用外部答案流程。`);
    return processQuizOnPage(tab, ws, ctx, { ...task, kind: 'homework', title: task.title });
  }
  const txt = await pageText(tab, 24000);
  const markers = [...new Set((txt.match(/未提交|待提交|已提交|待互评|互评中|已完成互评|已截止|缺交|未批改|已批改|待批改|成绩[：:]?\s*\d+(?:\.\d+)?/g) || []).slice(0, 12))];
  const deadline = (txt.match(/截止(?:时间|日期)?\s*[:：]?\s*[^\n]{0,40}/) || [''])[0];
  const snapshot = { schema: 1, taskId: task.taskId, courseKey: task.courseKey, title: task.title, url: ex.href || task.learnUrl, observedAt: nowIso(), tested: false, markers, deadline, objectiveQuestions: ex.questions.length, textExcerpt: truncate(txt.replace(/\n+/g, ' '), 1200), note: '单元作业/学生互评适配仅做到发现与状态登记；主观作答、互评打分和评语需要另行提供外部内容，本适配层不自动编造。' };
  const file = ws.homeworkPath(task.taskId);
  writeJson(file, snapshot);
  const reason = ex.questions.length ? '作业含主观/题型不明内容，需人工处理' : '未识别到可自动作答的客观题（主观作业/互评仅登记）';
  ws.updateTask(task.courseKey, task.taskId, { status: 'needs-review', kind: 'homework', title: task.title, homeworkFile: file, markers, deadline, reason }, { kind: 'homework', title: task.title });
  ctx.log(`[${task.title}] 作业/互评已登记（${markers.join('、') || '未见明确状态'}）→ ${file}；不自动撰写或评价。`);
  return { status: 'needs-review', file };
}

export async function processTask(tab, ws, ctx, task) {
  const prev = ws.getTask(task.courseKey, task.taskId);
  if (prev?.status === 'done') { ctx.log(`[${task.text}] 已完成，跳过。`); return { status: 'done', skipped: true }; }
  const seed = { title: task.text, kind: task.kindGuess, courseTitle: task.courseTitle };
  ws.updateTask(task.courseKey, task.taskId, { status: 'running', kind: task.kindGuess, title: task.text, startedAt: nowIso(), learnUrl: task.learnUrl }, { key: task.courseKey, title: task.courseTitle });
  try {
    await tab.goto(task.learnUrl, { settleMs: 1000 });
    const clicked = await clickOutlineEntry(tab, { text: task.text, href: task.href || '', index: task.index }, { outlineSelector: ctx.options?.outlineSelector || '' });
    if (!clicked.clicked) throw new UserError(`找不到大纲条目「${task.text}」（可能列表折叠/顺序变化）；未处理。`, 'OUTLINE_ENTRY_MISSING');
    await sleep(1600);
    let probe = await inspectOpened(tab);
    // 视频/富内容可能懒加载，多等一会再判定。
    if (probe.videoCount === 0) {
      await sleep(1400);
      probe = await inspectOpened(tab);
    }
    const kind = chooseRuntimeKind(task, probe);
    ctx.log(`[${task.text}] 运行时类型=${kind}（大纲猜测=${task.kindGuess}）`);
    if (kind === 'video') return await playVideoToEnd(tab, ws, ctx, { ...task, title: task.text }, ctx.options?.video || {});
    if (kind === 'quiz') return await processQuizOnPage(tab, ws, ctx, { ...task, kind: 'quiz', title: task.text, seed });
    if (kind === 'exam') return await processExamOnPage(tab, ws, ctx, { ...task, kind: 'exam', title: task.text, seed });
    if (kind === 'discuss') return await processDiscussionOnPage(tab, ws, ctx, { ...task, kind: 'discuss', title: task.text, seed });
    if (kind === 'homework') return await processHomeworkOnPage(tab, ws, ctx, { ...task, title: task.text });
    if (kind === 'document') {
      const evidence = { opened: true, iframes: probe.iframeCount, embeds: probe.embedCount, tested: false };
      ws.updateTask(task.courseKey, task.taskId, { status: 'done', kind: 'document', title: task.text, evidence, completedAt: nowIso(), note: '已点击打开文档/课件；未独立核对平台完成状态。' }, seed);
      ctx.log(`[${task.text}] 已打开文档/课件。`);
      return { status: 'done', evidence };
    }
    const reason = `打开后未检测到视频/题目/讨论/文档信号（可能仍是章节标题或内容在 iframe）；页面：${truncate(probe.text, 120)}`;
    ws.updateTask(task.courseKey, task.taskId, { status: 'skipped', kind: 'unknown', title: task.text, reason, pageHref: probe.href }, seed);
    ctx.log(`[${task.text}] 跳过：${reason}`);
    return { status: 'skipped', reason };
  } catch (err) {
    if (err?.code === 'NOT_LOGGED_IN') throw err;
    ws.updateTask(task.courseKey, task.taskId, { status: 'error', kind: task.kindGuess, title: task.text, reason: err?.message || String(err), failedAt: nowIso() }, seed);
    ctx.warn(`[${task.text}] 失败：${err?.message || err}`);
    return { status: 'error', error: err?.message || String(err) };
  }
}

/** 并发处理任务队列；每个 worker 独占一个自建可见标签页。 */
export async function runTaskQueue(ws, ctx, tasks, { workers = 4 } = {}) {
  const n = parseInteger(workers, 'WORKERS/--workers', { min: 1, max: 8, fallback: 4 });
  if (!tasks.length) { ctx.log('队列为空。'); return { total: 0, counts: {} }; }
  const count = Math.min(n, tasks.length);
  ctx.log(`开始处理 ${tasks.length} 个任务，并发 ${count}（上限 8，正常速度 1.0x；外部答案/回复缺失的任务会停在等待态）。`);
  const tabs = [];
  let cursor = 0;
  const counts = {};
  try {
    for (let i = 0; i < count; i += 1) {
      const col = i % 3; const row = Math.floor(i / 3);
      tabs.push(await createTab(ctx.port, { url: 'about:blank', width: 660, height: 520, left: 18 + col * 670, top: 18 + row * 540 }));
    }
    let fatal = null;
    const worker = async (i) => {
      const tab = tabs[i];
      while (!fatal) {
        const idx = cursor; cursor += 1;
        if (idx >= tasks.length) break;
        const task = tasks[idx];
        try {
          const r = await processTask(tab, ws, ctx, task);
          const status = r?.status || 'unknown';
          counts[status] = (counts[status] || 0) + 1;
        } catch (err) {
          if (err?.code === 'NOT_LOGGED_IN' || err?.code === 'CDP_UNAVAILABLE') { fatal = err; break; }
          counts.error = (counts.error || 0) + 1;
          ws.updateTask(task.courseKey, task.taskId, { status: 'error', kind: task.kindGuess, title: task.text, reason: err?.message || String(err) });
          ctx.warn(`[${task.text}] worker 捕获异常：${err?.message || err}`);
        }
      }
    };
    await Promise.all(tabs.map((_, i) => worker(i)));
    if (fatal) throw fatal;
  } finally {
    for (const tab of tabs) { try { await closeTarget(ctx.port, tab.targetId); } catch { /* ignore */ } tab.close(); }
  }
  return { total: tasks.length, counts };
}

export async function runLearn(ws, ctx, { workers = 4, courses, outlineSelector = '' } = {}) {
  const selected = courses || await selectCourses(ws, ctx.options?.course);
  const { tasks } = await discoverTasks(ws, ctx, selected, { outlineSelector });
  return runTaskQueue(ws, ctx, tasks, { workers });
}

export { pageOutlineOp };
