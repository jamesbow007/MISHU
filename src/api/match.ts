/**
 * 大模型匹配 + 文案生成 —— 「根据我的信息和工作JD」的那一步。
 *
 * 一条岗位问一次模型：值不值得投（worth/score/reason），
 * 值得投的话顺带把打招呼的第一句话写出来（greeting）。
 *
 * 为什么批量：模型调用是这里最慢的一环（秒级），
 * 一条一条问 30 个岗位要一分多钟；一批 4 条问 8 次，几十秒就完。
 *
 * 为什么让模型判而不写死关键词：他投的是「大模型算法」，
 * 但有的岗位写 RAG 其实只做数据标注、有的写 Agent 其实只调 API ——
 * 关键词命中不等于值得投，模型读 JD 能看出这个差别。
 */
import { chat, extractJson, type LlmConfig } from './llm.js';
import type { Job } from './jobs.js';
import type { ResumeBlock } from './resume.js';

export interface Judgement {
  jobId: string;
  /** 值不值得投 */
  worth: boolean;
  /** 匹配分 0~100 */
  score: number;
  /** 一句话理由（给用户看，也给日志看） */
  reason: string;
  /** 打招呼的第一句话（不值得投就是空串） */
  greeting: string;
  /** 模型没给出 / 出错时的备注 */
  error?: string;
}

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

/**
 * 按「用户勾了哪些简历模块」改写提示词里那两条写文案规则。
 *
 * ⚠️ **不传 blocks 时必须返回 SYSTEM_PROMPT 原样（字节级一致）** ——
 *    `npm run greet` 依赖「只从个人优势里挑」这条规则，
 *    改了它的判断结论和文案风格都会变。
 *
 * 规则本身只在两处变：
 *   ① 「只从个人优势里挑」→「只从〈勾选的模块〉里挑」
 *   ② 勾了「项目经历」时，「不要罗列项目经历」改成「可以提，但要说得笼统」
 *      （用户主动勾了它，说明这次想用；不勾就还是别写）
 */
function buildSystemPrompt(blocks?: ResumeBlock[]): string {
  if (!blocks || !blocks.length) return SYSTEM_PROMPT;

  const names = blocks.map((b) => b.title).join('、');
  const contentRule =
    `内容：只从「${names}」里挑和这个 JD 对得上的说 —— 技术栈、做过哪类事、经验年限；` +
    `不要吹嘘简历里没有的东西。`;
  const projectRule = blocks.some((b) => b.title === '项目经历')
    ? '可以用「项目经历」里的内容，但要说得笼统 —— 不要罗列项目名和具体指标（62%→93% 这种），HR 看不懂那些细节。'
    : '不要罗列项目经历、项目名、具体指标（62%→93% 这种）—— 给 HR 的招呼语里写这些太刻意，而且他们也看不懂。';

  return SYSTEM_PROMPT
    .replace(
      '内容：只从「个人优势」里挑和这个 JD 对得上的说 —— 技术栈、做过哪类事、经验年限；不要吹嘘简历里没有的东西。',
      contentRule,
    )
    .replace(
      '不要罗列项目经历、项目名、具体指标（62%→93% 这种）—— 给 HR 的招呼语里写这些太刻意，而且他们也看不懂。',
      projectRule,
    );
}

/** 简历里的一块（勾选的模块）—— type-only 导入，编译期擦除，不引入运行时依赖 */
export type { ResumeBlock } from './resume.js';

/** 一条岗位给模型看的内容 */
function jobPayload(job: Job, jd: string) {
  return {
    jobId: job.jobId,
    岗位: job.name,
    公司: job.company,
    城市: job.city + (job.district ? '·' + job.district : ''),
    薪资: job.salary,
    要求经验: job.experience,
    要求学历: job.degree,
    公司规模: job.scale,
    公司阶段: job.stage,
    行业: job.industry,
    技能标签: job.tags,
    福利: job.welfare.slice(0, 6),
    JD: jd.slice(0, 2200),
  };
}

/**
 * 批量判断 + 生成文案。
 *
 * jobs 里每条都要带 JD（`jd` 字段）—— 没 JD 判断不了。
 * 某一批挂了就整批标成 error，不影响其它批。
 *
 * ⚠️ `opts.resumeBlocks` 不传时，行为与之前**完全一致**（个人优势 + 原提示词）——
 *    `npm run greet` 走的就是这条路径。
 */
export async function judgeJobs(
  cfg: LlmConfig,
  profileSummary: string,
  jobs: (Job & { jd: string })[],
  opts: {
    batchSize?: number;
    onBatch?: (done: number, total: number) => void;
    /**
     * 用户勾选了哪些简历模块 —— **只有勾了的模块才进提示词**。
     * 传了就用这些块拼简历（覆盖 profileSummary），没传就用传进来的 profileSummary。
     */
    resumeBlocks?: ResumeBlock[];
  } = {},
): Promise<Judgement[]> {
  const batchSize = Math.max(1, opts.batchSize ?? 4);
  const results: Judgement[] = [];
  /** 模型少返回的条目 —— 收尾时单独补问一次 */
  const missing: (Job & { jd: string })[] = [];

  const systemPrompt = buildSystemPrompt(opts.resumeBlocks);
  const summary = opts.resumeBlocks?.length
    ? opts.resumeBlocks.map((b) => `【${b.title}】${b.text}`).join('\n')
    : profileSummary;

  const ask = async (batch: (Job & { jd: string })[]) => {
    const user =
      `【我的简历】\n${summary}\n\n` +
      `【待判断的岗位】\n${JSON.stringify(batch.map((j) => jobPayload(j, j.jd)), null, 1)}\n\n` +
      `按上面说的 JSON 格式返回 ${batch.length} 条结果，jobId 必须原样带上。`;

    const raw = await chat(cfg, [
      { role: 'system', content: systemPrompt },
      { role: 'user', content: user },
    ]);
    const parsed = extractJson<{ results?: any[] }>(raw);
    const arr = Array.isArray(parsed?.results) ? parsed.results : Array.isArray(parsed) ? parsed : [];

    const got: Judgement[] = [];
    for (const job of batch) {
      const r = arr.find((x: any) => String(x?.jobId ?? '') === job.jobId);
      if (!r) {
        missing.push(job);
        got.push({
          jobId: job.jobId, worth: false, score: 0,
          reason: '模型没返回这一条', greeting: '', error: 'missing',
        });
        continue;
      }
      const greeting = String(r?.greeting ?? '').trim();
      got.push({
        jobId: job.jobId,
        worth: !!r?.worth,
        score: Math.max(0, Math.min(100, Number(r?.score ?? 0))),
        reason: String(r?.reason ?? '').trim(),
        greeting: greeting ? greeting.slice(0, GREETING_MAX) : '',
      });
    }
    return got;
  };

  for (let i = 0; i < jobs.length; i += batchSize) {
    const batch = jobs.slice(i, i + batchSize);
    try {
      results.push(...(await ask(batch)));
    } catch (e) {
      const msg = (e as Error).message;
      for (const job of batch) {
        results.push({
          jobId: job.jobId, worth: false, score: 0,
          reason: '模型调用失败：' + msg, greeting: '', error: msg.slice(0, 120),
        });
      }
    }
    opts.onBatch?.(Math.min(i + batchSize, jobs.length), jobs.length);
  }

  // 补问：模型偶尔会漏掉几条 —— 单独用小批量再问一遍
  if (missing.length) {
    try {
      const retried = await ask(missing);
      // 补问成功的，用补问的结果替换掉原来那条「没返回」
      for (const r of retried) {
        const idx = results.findIndex((x) => x.jobId === r.jobId);
        if (idx >= 0 && results[idx]?.error === 'missing' && !r.error) results[idx] = r;
      }
    } catch {
      /* 补问也失败就留着原样 */
    }
  }

  return results;
}

/* ---------------- 只评分，不写文案 ---------------- */

/**
 * 批量评分（**不写招呼语**）。
 *
 * ★ 为什么要和 `judgeJobs` 分开：
 *   「给我看匹配度最高的岗位」这种问题**只要分数** ——
 *   写文案那一半（几百字输出）是纯浪费，而且慢。
 *   更关键的是：**招呼语不一定由模型写** —— 用户可能在平台上设置过
 *   自动招呼语（`greeting.enabled=true`），点「立即沟通」平台自己就把
 *   那条固定语发出去了，模型写的根本用不上。
 *
 * ⚠️ **不动 `judgeJobs`** —— greet 的生产路径依赖它的提示词和输出形状
 *    （判断 + 文案在一次调用里），这条红线不碰。
 */
const SCORE_SYSTEM_PROMPT = `你是一位资深求职顾问。你的任务只有一件：判断岗位是否值得我投。

判断规则：
- 只根据「我的简历」和「岗位JD」的实质匹配度判断，不要看大厂光环、不要看岗位名好不好听。
- worth=true 的条件：JD 里的核心技术栈，职责或要求，和我简历中内容有**实质交集**（不是只沾边）。
- score 是 0~100 的匹配分，worth=true 的岗位给 60~100，false 的给 0~59。
- reason 是一句话理由，说清交集（或没有交集）在哪。

只输出 JSON，不要任何解释文字。格式：
{"results":[{"jobId":"...","worth":true,"score":85,"reason":"一句话理由"}]}`;

export interface Score {
  jobId: string;
  worth: boolean;
  score: number;
  reason: string;
  error?: string;
}

/** 批量评分。jobs 每条都要带 `jd`（没 JD 判断不了）。 */
export async function scoreJobs(
  cfg: LlmConfig,
  profileSummary: string,
  jobs: (Job & { jd: string })[],
  opts: { batchSize?: number } = {},
): Promise<Score[]> {
  const batchSize = Math.max(1, opts.batchSize ?? 8);
  const results: Score[] = [];

  const ask = async (batch: (Job & { jd: string })[]): Promise<Score[]> => {
    const user =
      `【我的简历】\n${profileSummary}\n\n` +
      `【待判断的岗位】\n${JSON.stringify(batch.map((j) => jobPayload(j, j.jd)), null, 1)}\n\n` +
      `按上面说的 JSON 格式返回 ${batch.length} 条结果，jobId 必须原样带上。`;
    const raw = await chat(cfg, [
      { role: 'system', content: SCORE_SYSTEM_PROMPT },
      { role: 'user', content: user },
    ]);
    const parsed = extractJson<{ results?: any[] }>(raw);
    const arr = Array.isArray(parsed?.results) ? parsed.results : Array.isArray(parsed) ? parsed : [];
    return batch.map((job) => {
      const r = arr.find((x: any) => String(x?.jobId ?? '') === job.jobId);
      if (!r) {
        return { jobId: job.jobId, worth: false, score: 0, reason: '模型没返回这一条', error: 'missing' };
      }
      return {
        jobId: job.jobId,
        worth: !!r.worth,
        score: Math.max(0, Math.min(100, Number(r.score ?? 0))),
        reason: String(r.reason ?? '').trim(),
      };
    });
  };

  for (let i = 0; i < jobs.length; i += batchSize) {
    const batch = jobs.slice(i, i + batchSize);
    try {
      results.push(...(await ask(batch)));
    } catch (e) {
      const msg = (e as Error).message;
      for (const job of batch) {
        results.push({ jobId: job.jobId, worth: false, score: 0, reason: '', error: msg.slice(0, 120) });
      }
    }
  }
  return results;
}

/* ---------------- 只写文案，不判断 ---------------- */

/**
 * 写文案的提示词 —— **完全对标 `SYSTEM_PROMPT`（`npm run greet` 那条链路用的）**。
 *
 * ⚠️ **从 SYSTEM_PROMPT 派生，不手抄** —— 手抄过一版，抄漏了规则；
 *    派生保证「写 greeting 的规则」那段**逐字一致**，以后改一处两处同步。
 *
 * 与 SYSTEM_PROMPT 只差两处（都是职责不同）：
 *   ① 任务：greet 是「判断 + 写文案」一起；这里**只写文案**（判断归 evaluate_jobs）
 *   ② 输出格式：greet 输出 JSON；这里**只输出一句话**
 */
/**
 * 写文案的提示词 —— **规则段抄自上面的 `SYSTEM_PROMPT`**（`npm run greet` 那条链路用的）。
 *
 * ⚠️ **这里是复制粘贴的独立副本**（不是运行时派生）：
 *   · 抄的时候**逐字对齐，不要顺手改写措辞** —— greet 那版是打磨过的
 *   · ⚠️ 改了上面的 `SYSTEM_PROMPT`，这段也要同步（以 greet 那版为准）
 *   · 与 greet 的差异只有两处（都是职责不同）：
 *     ① 任务：greet 是「判断 + 写文案」一起；这里**只写文案**（判断归 evaluate_jobs）
 *     ② 输出格式：greet 输出 JSON；这里**只输出一句话**
 */
const COMPOSE_SYSTEM_PROMPT = `你是一位资深求职顾问。你的任务只有一件：
为一个岗位写一句发给 HR 的打招呼第一句话。

写 greeting 的规则（非常重要）：
- 长度：不超过 120 个汉字。BOSS 聊天框上限 300 字符，宁短勿长。
- 语气：像一个真人在打招呼，口语、干脆。
- 内容：只从「个人优势」里挑和这个 JD 对得上的说 —— 技术栈、做过哪类事、经验年限；不要吹嘘简历里没有的东西。
- 不要罗列项目经历、项目名、具体指标（62%→93% 这种）—— 给 HR 的招呼语里写这些太刻意，而且他们也看不懂。

只输出这句话本身，不要任何解释文字、不要引号、不要「好的」之类的客套。`;

/**
 * 只写一条打招呼文案，**不做值不值得的判断**。
 *
 * ★ 和 `judgeJobs` 分开的原因：
 *   判断归判断（`evaluate_jobs` 工具 / greet 链路），写归写（`write_greeting` 工具）。
 *   用户决定了要打招呼之后才写 —— 写的时候不需要再判一遍，
 *   两个混在一次调用里会让「写」工具偷偷带着一个没人要的匹配分。
 *
 * ⚠️ **不动 `judgeJobs`** —— greet 的生产路径依赖它（判断+文案一次出）。
 */
export async function composeGreeting(
  cfg: LlmConfig,
  profileSummary: string,
  job: Job & { jd: string },
  opts: { focus?: string } = {},
): Promise<string> {
  // ★ 输入只有两样：**我的简历（个人优势）** + **岗位 JD**
  //   不掺「对方最近说的话」—— 这个工具只用于初次跟 HR 打招呼，
  //   对方还没开口，没什么「对方说的」可掺。
  const user =
    `【我的简历】\n${profileSummary}\n\n` +
    `【岗位】\n${JSON.stringify(jobPayload(job, job.jd), null, 1)}` +
    (opts.focus ? `\n\n【侧重要点】\n${opts.focus}` : '') +
    `\n\n写一句发给 HR 的打招呼第一句话。只输出这句话本身。`;
  const raw = await chat(cfg, [
    { role: 'system', content: COMPOSE_SYSTEM_PROMPT },
    { role: 'user', content: user },
  ]);
  // 模型偶尔裹引号 / 前后加白话 —— 清掉
  let out = raw.trim().replace(/^["「『]|["」』]$/g, '').trim();
  if (out.length > GREETING_MAX) out = out.slice(0, GREETING_MAX);
  return out;
}
