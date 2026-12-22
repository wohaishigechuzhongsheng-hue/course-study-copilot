/**
 * 中国大学 MOOC 适配层 · 无依赖工具
 * 只使用 Node >= 22 内置模块；所有写入都限定在调用方给定的 workdir 内。
 */
import fs from 'node:fs';
import path from 'node:path';
import crypto from 'node:crypto';

export const VERSION = '0.1.0-alpha.1';
export const UNTESTED_NOTE = '未在已登录的 icourse163 会话中实测';

export class UserError extends Error {
  constructor(message, code = 'USER_ERROR', exitCode = 1) {
    super(message);
    this.name = 'UserError';
    this.code = code;
    this.exitCode = exitCode;
  }
}

export const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));
export const nowIso = () => new Date().toISOString();
export const norm = (value) => String(value ?? '').replace(/\s+/g, ' ').trim();
export const truncate = (value, max = 500) => {
  const s = String(value ?? '');
  return s.length > max ? s.slice(0, max) + '…' : s;
};

export function sha1(value) {
  return crypto.createHash('sha1').update(String(value)).digest('hex');
}

/** 生成适合做文件名、且在重跑时稳定的短键。 */
export function stableKey(...parts) {
  const raw = parts.map((x) => String(x ?? '')).join('\u001f');
  return sha1(raw).slice(0, 12);
}

/** 支持 --name value、--name=value、-name value；键名转 camelCase。 */
export function parseArgv(tokens) {
  const out = { _: [] };
  const camel = (s) => s.replace(/-([a-zA-Z0-9])/g, (_, c) => c.toUpperCase());
  for (let i = 0; i < tokens.length; i += 1) {
    const token = tokens[i];
    if (token === '--') {
      out._.push(...tokens.slice(i + 1));
      break;
    }
    if (!/^--?[A-Za-z]/.test(token)) {
      out._.push(token);
      continue;
    }
    const eq = token.indexOf('=');
    let key;
    let value;
    if (eq > 0) {
      key = camel(token.replace(/^-+/, '').slice(0, token.indexOf('=') - token.search(/[^-]/)));
      value = token.slice(eq + 1);
    } else {
      key = camel(token.replace(/^-+/, ''));
      const next = tokens[i + 1];
      if (next !== undefined && !/^--?[A-Za-z]/.test(next)) {
        value = next;
        i += 1;
      } else {
        value = true;
      }
    }
    if (!/^[A-Za-z][A-Za-z0-9]*$/.test(key)) throw new UserError(`无法解析参数：${token}`);
    out[key] = value;
  }
  return out;
}

export function envFlag(name, fallback = false) {
  const raw = process.env[name];
  if (raw === undefined || raw === '') return fallback;
  return ['1', 'true', 'yes', 'on', 'y'].includes(String(raw).trim().toLowerCase());
}

export function parseInteger(value, name, { min = -Infinity, max = Infinity, fallback } = {}) {
  const chosen = value === undefined || value === null || value === '' ? fallback : value;
  const n = Number(chosen);
  if (!Number.isInteger(n) || n < min || n > max) {
    const range = Number.isFinite(min) && Number.isFinite(max) ? `${min}..${max}` : Number.isFinite(min) ? `>= ${min}` : `<= ${max}`;
    throw new UserError(`${name} 必须是整数（${range}），收到：${JSON.stringify(chosen)}`);
  }
  return n;
}

export function parseNumber(value, name, { min = -Infinity, max = Infinity, fallback } = {}) {
  const chosen = value === undefined || value === null || value === '' ? fallback : value;
  const n = Number(chosen);
  if (!Number.isFinite(n) || n < min || n > max) {
    throw new UserError(`${name} 必须是 ${min}..${max} 之间的数字，收到：${JSON.stringify(chosen)}`);
  }
  return n;
}

export function ensureDir(dir) {
  fs.mkdirSync(dir, { recursive: true });
  return dir;
}

export function readJson(file, fallback) {
  let raw;
  try {
    raw = fs.readFileSync(file, 'utf8').replace(/^\uFEFF/, '');
  } catch (err) {
    if (err?.code === 'ENOENT' && fallback !== undefined) return fallback;
    throw new UserError(`读不到 JSON：${file}（${err?.message || err}）`);
  }
  try {
    return JSON.parse(raw);
  } catch (err) {
    throw new UserError(`JSON 格式错误：${file}：${err.message}`);
  }
}

/** 同目录临时文件 + rename，避免进程中断留下半截 JSON。 */
export function writeJson(file, value) {
  ensureDir(path.dirname(file));
  const tmp = `${file}.${process.pid}.${crypto.randomBytes(4).toString('hex')}.tmp`;
  fs.writeFileSync(tmp, JSON.stringify(value, null, 2) + '\n', 'utf8');
  let lastErr;
  for (let i = 0; i < 6; i += 1) {
    try {
      fs.renameSync(tmp, file);
      return file;
    } catch (err) {
      lastErr = err;
      Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, 25 + i * 25);
    }
  }
  try { fs.rmSync(tmp, { force: true }); } catch { /* ignore */ }
  throw lastErr;
}

export function appendJsonl(file, value) {
  ensureDir(path.dirname(file));
  fs.appendFileSync(file, JSON.stringify(value) + '\n', 'utf8');
}

export function fmtDuration(totalSeconds) {
  if (!Number.isFinite(totalSeconds)) return '—';
  const s = Math.max(0, Math.round(totalSeconds));
  const h = Math.floor(s / 3600);
  const m = Math.floor((s % 3600) / 60);
  const sec = s % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(sec).padStart(2, '0')}` : `${m}:${String(sec).padStart(2, '0')}`;
}

/** 只从明显带“剩余/倒计时”语境的文本中取倒计时；普通时长不当作倒计时。 */
export function parseCountdown(text) {
  const s = norm(text);
  if (!s) return null;
  const prefix = /(?:剩余(?:时间)?|倒计时|距离?(?:考试)?结束(?:时间)?(?:还有|还剩)?|距交卷(?:还有|还剩)?|还剩(?:时间)?|考试剩余(?:时间)?)\s*[:：]?\s*/g;
  const cnDigits = { 零: 0, 〇: 0, 一: 1, 二: 2, 两: 2, 三: 3, 四: 4, 五: 5, 六: 6, 七: 7, 八: 8, 九: 9 };
  const cnNumber = (raw) => {
    if (/^\d+$/.test(raw)) return Number(raw);
    let total = 0;
    let current = 0;
    for (const ch of raw) {
      if (ch in cnDigits) current = cnDigits[ch];
      else if (ch === '十') { total += (current || 1) * 10; current = 0; }
      else if (ch === '百') { total += (current || 1) * 100; current = 0; }
    }
    return total + current;
  };
  let best = null;
  for (const m of s.matchAll(prefix)) {
    const tail = s.slice((m.index || 0) + m[0].length);
    let seconds = null;
    const colon = tail.match(/^(\d{1,3})\s*[:：]\s*(\d{1,2})(?:\s*[:：]\s*(\d{1,2}))?/);
    if (colon) {
      seconds = colon[3] !== undefined
        ? Number(colon[1]) * 3600 + Number(colon[2]) * 60 + Number(colon[3])
        : Number(colon[1]) * 60 + Number(colon[2]);
    } else {
      const units = tail.match(/^(?:[0-9零〇一二两三四五六七八九十百]+\s*(?:天|日|小时|时|分钟|分|秒钟|秒)\s*){1,4}/);
      if (units) {
        seconds = 0;
        for (const part of units[0].matchAll(/([0-9零〇一二两三四五六七八九十百]+)\s*(天|日|小时|时|分钟|分|秒钟|秒)/g)) {
          const n = cnNumber(part[1]);
          if (/天|日/.test(part[2])) seconds += n * 86400;
          else if (/小时|时/.test(part[2])) seconds += n * 3600;
          else if (/分钟|分/.test(part[2])) seconds += n * 60;
          else seconds += n;
        }
      }
    }
    if (Number.isFinite(seconds) && seconds >= 0 && (best === null || seconds < best)) best = seconds;
  }
  return best;
}

export function pidAlive(pid) {
  if (!Number.isInteger(pid) || pid <= 0) return false;
  try { process.kill(pid, 0); return true; } catch (err) { return err?.code === 'EPERM'; }
}

export function timestampForFile(date = new Date()) {
  return date.toISOString().replace(/[-:]/g, '').replace(/\.\d+Z$/, 'Z');
}
