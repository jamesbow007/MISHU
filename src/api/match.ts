/** 大模型匹配 + 文案：judgeJobs（判断+写开场白，greet 用）、scoreJobs（只评分）、composeGreeting（只写文案）。 */
import { chat, extractJson, type LlmConfig } from './llm.js';
import type { Job } from './jobs.js';
import type { ResumeBlock } from './resume.js';

export interface Judgement { jobId: string; worth: boolean; score: number; reason: string; greeting: string; error?: string; }
export interface Score { jobId: string; worth: boolean; score: number; reason: string; error?: string; }
export type { ResumeBlock } from './resume.js';

/** BOSS 聊天框的硬上限 */
export const GREETING_MAX = 300;

const SYSTEM_PROMPT = `你是一位资深求职顾问。你的任务有两件：
1) 判断岗位是否值得我投；
2) 对值得投的岗位，写一句发给 HR 的打招呼第一句话。

判断规则：
- 只根据「我的简历」和「岗位JD」的实质匹配度判断，不要看大厂光环、不要看岗位名好不好听。
- worth=true 的条件：JD 里的核心技术栈，职责或要求，和我简历中内容有**实质交集**（不是只沾边）。
- score 是 0~100 的匹配分，worth=true 的岗位给 60~100，false 的给 0~59。

写 greeting 的规则（非常重要）：
- 长度：不超过 120 个汉字。BOSS 聊天框上限 300 字符，宁短勿长。
- 语气：像一个真人在打招呼，口语、干脆。
- 内容：只从「个人优势」里挑和这个 JD 对得上的说 —— 技术栈、做过哪类事、经验年限；不要吹嘘简历里没有的东西。
- 不要罗列项目经历、项目名、具体指标（62%→93% 这种）—— 给 HR 的招呼语里写这些太刻意，而且他们也看不懂。
- 不值得投的岗位，greeting 写空字符串。

只输出 JSON，不要任何解释文字。格式：
{"results":[{"jobId":"...","worth":true,"score":85,"reason":"一句话理由","greeting":"打招呼的话"}]}`;

const SCORE_SYSTEM_PROMPT = `你是一位资深求职顾问。你的任务只有一件：判断岗位是否值得我投。

判断规则：
- 只根据「我的简历」和「岗位JD」的实质匹配度判断，不要看大厂光环、不要看岗位名好不好听。
- worth=true 的条件：JD 里的核心技术栈，职责或要求，和我简历中内容有**实质交集**（不是只沾边）。
- score 是 0~100 的匹配分，worth=true 的岗位给 60~100，false 的给 0~59。
- reason 是一句话理由，说清交集（或没有交集）在哪。

只输出 JSON，不要任何解释文字。格式：
{"results":[{"jobId":"...","worth":true,"score":85,"reason":"一句话理由"}]}`;

const COMPOSE_SYSTEM_PROMPT = `你是一位资深求职顾问。你的任务只有一件：
为一个岗位写一句发给 HR 的打招呼第一句话。

写 greeting 的规则（非常重要）：
- 长度：不超过 120 个汉字。BOSS 聊天框上限 300 字符，宁短勿长。
- 语气：像一个真人在打招呼，口语、干脆。
- 内容：只从「个人优势」里挑和这个 JD 对得上的说 —— 技术栈、做过哪类事、经验年限；不要吹嘘简历里没有的东西。
- 不要罗列项目经历、项目名、具体指标（62%→93% 这种）—— 给 HR 的招呼语里写这些太刻意，而且他们也看不懂。

只输出这句话本身，不要任何解释文字、不要引号、不要「好的」之类的客套。`;

/** 按用户勾选的简历模块改写文案规则；不传 blocks 时与 SYSTEM_PROMPT 字节一致 */
function buildSystemPrompt(blocks?: ResumeBlock[]): string {
  if (!blocks || !blocks.length) return SYSTEM_PROMPT;
  const names = blocks.map((b) => b.title).join('、');
  const contentRule = `内容：只从「${names}」里挑和这个 JD 对得上的说 —— 技术栈、做过哪类事、经验年限；不要吹嘘简历里没有的东西。`;
  const projectRule = blocks.some((b) => b.title === '项目经历')
    ? '可以用「项目经历」里的内容，但要说得笼统 —— 不要罗列项目名和具体指标（62%→93% 这种），HR 看不懂那些细节。'
    : '不要罗列项目经历、项目名、具体指标（62%→93% 这种）—— 给 HR 的招呼语里写这些太刻意，而且他们也看不懂。';
  return SYSTEM_PROMPT
    .replace('内容：只从「个人优势」里挑和这个 JD 对得上的说 —— 技术栈、做过哪类事、经验年限；不要吹嘘简历里没有的东西。', contentRule)
    .replace('不要罗列项目经历、项目名、具体指标（62%→93% 这种）—— 给 HR 的招呼语里写这些太刻意，而且他们也看不懂。', projectRule);
}

type JobWithJd = Job & { jd: string };

/** 一条岗位给模型看的内容 */
function jobPayload(job: Job, jd: string) {
  return {
    jobId: job.jobId, 岗位: job.name, 公司: job.company,
    城市: job.city + (job.district ? '·' + job.district : ''), 薪资: job.salary,
    要求经验: job.experience, 要求学历: job.degree, 公司规模: job.scale, 公司阶段: job.stage, 行业: job.industry,
    技能标签: job.tags, 福利: job.welfare.slice(0, 6), JD: jd.slice(0, 2200),
  };
}

const clampScore = (n: unknown) => Math.max(0, Math.min(100, Number(n ?? 0)));
const resultsOf = (raw: string): any[] => {
  const parsed = extractJson<{ results?: any[] }>(raw);
  return Array.isArray(parsed?.results) ? parsed.results : Array.isArray(parsed) ? parsed : [];
};
const promptFor = (summary: string, batch: JobWithJd[]) =>
  `【我的简历】\n${summary}\n\n【待判断的岗位】\n${JSON.stringify(batch.map((j) => jobPayload(j, j.jd)), null, 1)}\n\n按上面说的 JSON 格式返回 ${batch.length} 条结果，jobId 必须原样带上。`;

/** 批量判断 + 生成文案。jobs 每条都要带 jd；某一批失败只影响该批。 */
export async function judgeJobs(
  cfg: LlmConfig,
  profileSummary: string,
  jobs: JobWithJd[],
  opts: { batchSize?: number; onBatch?: (done: number, total: number) => void; resumeBlocks?: ResumeBlock[] } = {},
): Promise<Judgement[]> {
  const batchSize = Math.max(1, opts.batchSize ?? 4);
  const systemPrompt = buildSystemPrompt(opts.resumeBlocks);
  const summary = opts.resumeBlocks?.length
    ? opts.resumeBlocks.map((b) => `【${b.title}】${b.text}`).join('\n')
    : profileSummary;
  const results: Judgement[] = [];
  const missing: JobWithJd[] = [];

  const ask = async (batch: JobWithJd[]): Promise<Judgement[]> => {
    const raw = await chat(cfg, [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: promptFor(summary, batch) },
    ]);
    const arr = resultsOf(raw);
    return batch.map((job) => {
      const r = arr.find((x: any) => String(x?.jobId ?? '') === job.jobId);
      if (!r) {
        missing.push(job);
        return { jobId: job.jobId, worth: false, score: 0, reason: '模型没返回这一条', greeting: '', error: 'missing' };
      }
      const greeting = String(r?.greeting ?? '').trim();
      return {
        jobId: job.jobId, worth: !!r?.worth, score: clampScore(r?.score),
        reason: String(r?.reason ?? '').trim(), greeting: greeting ? greeting.slice(0, GREETING_MAX) : '',
      };
    });
  };

  for (let i = 0; i < jobs.length; i += batchSize) {
    const batch = jobs.slice(i, i + batchSize);
    try { results.push(...(await ask(batch))); }
    catch (e) {
      const msg = (e as Error).message;
      for (const job of batch) results.push({ jobId: job.jobId, worth: false, score: 0, reason: '模型调用失败：' + msg, greeting: '', error: msg.slice(0, 120) });
    }
    opts.onBatch?.(Math.min(i + batchSize, jobs.length), jobs.length);
  }

  // 模型偶尔漏条 —— 单独补问一次；补问仍失败就保留原 error
  if (missing.length) {
    try {
      for (const r of await ask(missing)) {
        const idx = results.findIndex((x) => x.jobId === r.jobId);
        if (idx >= 0 && results[idx]?.error === 'missing' && !r.error) results[idx] = r;
      }
    } catch { /* 保留原样 */ }
  }
  return results;
}

/** 批量评分（不写招呼语）。jobs 每条都要带 jd。 */
export async function scoreJobs(
  cfg: LlmConfig,
  profileSummary: string,
  jobs: JobWithJd[],
  opts: { batchSize?: number } = {},
): Promise<Score[]> {
  const batchSize = Math.max(1, opts.batchSize ?? 8);
  const results: Score[] = [];

  const ask = async (batch: JobWithJd[]): Promise<Score[]> => {
    const raw = await chat(cfg, [
      { role: 'system', content: SCORE_SYSTEM_PROMPT },
      { role: 'user', content: promptFor(profileSummary, batch) },
    ]);
    const arr = resultsOf(raw);
    return batch.map((job) => {
      const r = arr.find((x: any) => String(x?.jobId ?? '') === job.jobId);
      if (!r) return { jobId: job.jobId, worth: false, score: 0, reason: '模型没返回这一条', error: 'missing' };
      return {
        jobId: job.jobId, worth: !!r.worth, score: clampScore(r.score),
        reason: String(r.reason ?? '').trim(),
      };
    });
  };

  for (let i = 0; i < jobs.length; i += batchSize) {
    const batch = jobs.slice(i, i + batchSize);
    try { results.push(...(await ask(batch))); }
    catch (e) {
      const msg = (e as Error).message;
      for (const job of batch) results.push({ jobId: job.jobId, worth: false, score: 0, reason: '', error: msg.slice(0, 120) });
    }
  }
  return results;
}

/** 只写一条打招呼文案，不做匹配判断 */
export async function composeGreeting(
  cfg: LlmConfig,
  profileSummary: string,
  job: JobWithJd,
  opts: { focus?: string } = {},
): Promise<string> {
  const user =
    `【我的简历】\n${profileSummary}\n\n【岗位】\n${JSON.stringify(jobPayload(job, job.jd), null, 1)}` +
    (opts.focus ? `\n\n【侧重要点】\n${opts.focus}` : '') +
    `\n\n写一句发给 HR 的打招呼第一句话。只输出这句话本身。`;
  const raw = await chat(cfg, [
    { role: 'system', content: COMPOSE_SYSTEM_PROMPT },
    { role: 'user', content: user },
  ]);
  const out = raw.trim().replace(/^["「『]|["」』]$/g, '').trim();
  return out.length > GREETING_MAX ? out.slice(0, GREETING_MAX) : out;
}
