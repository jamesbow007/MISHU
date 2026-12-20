/**
 * 主动打招呼的本地状态与判断缓存。
 * 去重按「人」(bossId) + 「岗位」(jobId)；失败只挡 1 天，成功按冷却期。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from './llm.js';

export const STATE_FILE = path.join(DATA_DIR, 'greet-state.json');
const DAY_MS = 24 * 60 * 60 * 1000;

export interface GreetRecord {
  jobId: string; bossId?: string; name: string; company: string; at: number;
  status: 'sent' | 'failed'; score?: number; reason?: string;
}

export interface GreetState {
  version: number;
  greeted: Record<string, GreetRecord>;
  /** bossId → 最近一次联系（老格式是纯时间戳） */
  bosses: Record<string, { at: number; status: 'sent' | 'failed' } | number>;
  stats: {
    day: string; sentToday: number; rounds: number;
    /** 平台当天已明确提示「沟通上限」 */
    quotaDone?: { day: string; at: number; used?: number; detail: string };
    /** 平台自己报的沟通额度：remaining 每发一条减一，减到 0 就不再点下一个 */
    platform?: { day: string; at: number; used: number; remaining: number };
  };
}

/** 本地日期 YYYY-MM-DD（不能用 toISOString：UTC 会在早上 8 点翻页） */
export function localDay(d: Date = new Date()): string {
  const p = (n: number) => String(n).padStart(2, '0');
  return `${d.getFullYear()}-${p(d.getMonth() + 1)}-${p(d.getDate())}`;
}

const emptyState = (): GreetState =>
  ({ version: 1, greeted: {}, bosses: {}, stats: { day: localDay(), sentToday: 0, rounds: 0 } });

export function loadGreetState(): GreetState {
  try {
    const s = JSON.parse(fs.readFileSync(STATE_FILE, 'utf8')) as GreetState;
    if (!s || typeof s !== 'object') return emptyState();
    s.greeted ??= {};
    s.bosses ??= {};
    s.stats ??= { day: localDay(), sentToday: 0, rounds: 0 };
    return s;
  } catch { return emptyState(); }
}

export function saveGreetState(state: GreetState): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(STATE_FILE, JSON.stringify(state, null, 2), 'utf8');
  } catch (e) { console.error('[greet] 状态文件写入失败：' + (e as Error).message); }
}

/** 冷却期内不再打招呼（成功按冷却期，失败只挡 1 天；cooldownDays<=0 按 30 天） */
export function greetedRecently(state: GreetState, jobId: string, cooldownDays: number, bossId?: string): boolean {
  const cool = cooldownDays > 0 ? cooldownDays : 30;
  const inWindow = (at: number, status: 'sent' | 'failed') =>
    Date.now() - at < (status === 'sent' ? cool : 1) * DAY_MS;
  const b = bossId ? state.bosses?.[bossId] : undefined;
  if (b) {
    const at = typeof b === 'number' ? b : b.at;
    if (inWindow(at, typeof b === 'number' ? 'sent' : b.status)) return true;
  }
  const rec = state.greeted[jobId];
  return !!rec && inWindow(rec.at ?? 0, rec.status);
}

/** 把老记录的 bossId 回填进 bosses 表（幂等迁移） */
export function backfillBosses(state: GreetState, jobs: Array<{ jobId: string; bossId?: string }>): void {
  for (const job of jobs) {
    const rec = state.greeted[job.jobId];
    if (rec && job.bossId && !state.bosses[job.bossId]) {
      state.bosses[job.bossId] = { at: rec.at ?? Date.now(), status: rec.status };
    }
  }
}

/** 今天已经打了几个招呼（跨天自动清零） */
export const sentToday = (state: GreetState): number =>
  state.stats.day === localDay() ? state.stats.sentToday ?? 0 : 0;

export const quotaDoneToday = (state: GreetState): GreetState['stats']['quotaDone'] | null => {
  const q = state.stats.quotaDone;
  return q && q.day === localDay() ? q : null;
};

export const noteQuotaDone = (state: GreetState, detail: string, used?: number): void => {
  state.stats.quotaDone = { day: localDay(), at: Date.now(), used, detail };
};

/** 平台口径下今天还能发几个（没报过就是 null） */
export const platformRemaining = (state: GreetState): number | null => {
  const p = state.stats.platform;
  return p && p.day === localDay() ? p.remaining : null;
};

/** 记下平台「已与 N 位沟通、还剩 M 次」（须在 recordGreeting 之前调） */
export const notePlatformQuota = (state: GreetState, used: number, remaining: number): void => {
  state.stats.platform = { day: localDay(), at: Date.now(), used, remaining };
};

/** 记一次打招呼（成功不能被失败降级；同一 HR 的成功冷却从最早那次算） */
export function recordGreeting(state: GreetState, rec: Omit<GreetRecord, 'at'> & { at?: number }): void {
  const today = localDay();
  const at = rec.at ?? Date.now();
  if (state.stats.day !== today) { state.stats.day = today; state.stats.sentToday = 0; }
  state.greeted[rec.jobId] = { ...rec, at };

  if (rec.bossId) {
    const prev = state.bosses[rec.bossId];
    const prevStatus = typeof prev === 'number' ? 'sent' : prev?.status;
    const rawPrevAt = typeof prev === 'number' ? prev : prev?.at;
    const prevAt = Number.isFinite(rawPrevAt) && (rawPrevAt as number) > 0 ? (rawPrevAt as number) : 0;
    const prevSent = prevStatus === 'sent';
    state.bosses[rec.bossId] = prevSent
      ? { at: prevAt ? (rec.status === 'sent' ? Math.min(prevAt, at) : prevAt) : at, status: 'sent' }
      : { at, status: rec.status };
  }

  if (rec.status === 'sent') {
    state.stats.sentToday += 1;
    if (platformRemaining(state) !== null && state.stats.platform!.remaining > 0) state.stats.platform!.remaining -= 1;
  }
}

/* ---------------- 判断结果缓存 ---------------- */

export const JUDGE_CACHE_FILE = path.join(DATA_DIR, 'greet-judgements.json');
export const JUDGE_TTL_MS = 24 * 60 * 60 * 1000;

export interface JudgementCacheEntry {
  at: number; jobName: string; company: string; worth: boolean; score: number;
  reason: string; greeting: string;
  profileSig?: string;            // 判断时的简历指纹 —— 简历改了缓存作废
  job?: Record<string, any>;      // 岗位元数据（--pick 补投时不在列表里也能用）
}

export function loadJudgeCache(): Record<string, JudgementCacheEntry> {
  try { return JSON.parse(fs.readFileSync(JUDGE_CACHE_FILE, 'utf8')) ?? {}; } catch { return {}; }
}

export function saveJudgeCache(cache: Record<string, JudgementCacheEntry>): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const cutoff = Date.now() - JUDGE_TTL_MS;
    for (const [k, v] of Object.entries(cache)) if ((v?.at ?? 0) < cutoff) delete cache[k];
    fs.writeFileSync(JUDGE_CACHE_FILE, JSON.stringify(cache), 'utf8');
  } catch { /* 缓存写不进去不影响主流程 */ }
}
