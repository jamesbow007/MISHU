/**
 * 「评估岗位匹配度」—— 只打分，**不写招呼语、不发送任何东西**。
 *
 * ★ 为什么和「写招呼语」拆成两个工具：
 *   ① 「给我看匹配度最高的岗位」这种问题**只要分数** —— 写文案是纯浪费；
 *   ② **招呼语不一定由模型写** —— 用户可能在平台上设置过自动招呼语
 *     （`greeting.enabled=true`，见「读账号状态」），点「立即沟通」
 *     平台自己就把那条固定语发出去了，模型写的根本用不上。
 *   所以「打分」和「写文案」是两件事，分开以后各自的使用时机才清晰。
 *
 * ⚠️ **每个岗位都要读一次详情页**（列表里没有 JD，没 JD 判断不了）——
 *   批量评估 = 批量开页，每个约 3~4 秒。一次别超过 8 个。
 */
import { loadLlmConfig, llmMissingHint } from '../../../api/llm.js';
import type { Job } from '../../../api/jobs.js';
import { scoreJobs } from '../../../api/match.js';
import { readMyProfile } from '../../../api/resume.js';
import { fields, jobLinkShort, trim } from '../format.js';
import type { ToolDef } from '../types.js';
import { readJobDetail, resolveJob } from './detail.js';
import { buildProfileText } from './write.js';

export interface EvaluateArgs {
  /** 岗位名列表（要在最近一次「搜索岗位」的结果里）或岗位链接，最多 8 个 */
  岗位列表?: string[];
  /** 单个岗位的详情页链接（一次只评一个时用这个更准） */
  岗位链接?: string;
}

/** 每个岗位的评分结果 */
interface JobScore {
  name: string;
  company: string;
  salary: string;
  score: number;
  worth: boolean;
  reason: string;
  link: string;
  jdMissing?: boolean;
  error?: string;
}

export const evaluateJobs: ToolDef<EvaluateArgs> = {
  name: 'evaluate_jobs',
  label: '评估岗位匹配度',
  description:
    '按你的在线简历给岗位打匹配分（0~100），**只评分，不写招呼语、不发送**。' +
    '用户问「哪个岗位跟我最匹配」「这几个岗位哪个值得投」时用这个，' +
    '可以一次评多个（岗位名要在最近一次「搜索岗位」的结果里；有链接优先用链接）。' +
    '★ 每个岗位要读一次详情页（约 3~4 秒），一次最多 8 个，多了就分批。' +
    '注意：这只是模型的观点，给用户排序参考用 —— 别把它说成精确结论。',
  parameters: {
    type: 'object',
    properties: {
      岗位列表: {
        type: 'array',
        items: { type: 'string' },
        description: '岗位名列表（来自最近一次「搜索岗位」的结果），最多 8 个',
      },
      岗位链接: { type: 'string', description: '单个岗位的详情页链接（更准）' },
    },
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    /* ── ① 要评哪些岗位（名字必须能对上最近一次搜索；链接直接用）── */
    type Want = { 岗位链接?: string; 岗位名?: string };
    const wants: Want[] = [];
    if (args.岗位列表?.length) {
      for (const n of args.岗位列表.slice(0, 8)) wants.push({ 岗位名: String(n).trim() });
    } else if (args.岗位链接) {
      wants.push({ 岗位链接: args.岗位链接 });
    }
    if (!wants.length) {
      return (
        '要评哪些岗位？给岗位名列表（来自最近一次「搜索岗位」的结果）' +
        '或单个岗位链接。先调「搜索岗位」拿到候选。'
      );
    }

    /* ── ② 逐个读详情（page 类操作，串行 —— 一次只开一个页）── */
    ctx.status(`读 ${wants.length} 个岗位的详情…`);
    const scored: JobScore[] = [];
    const withJd: (Job & { jd: string; link: string })[] = [];
    for (const w of wants) {
      const { job, reason } = await resolveJob(w, ctx);
      if (!job) {
        scored.push({
          name: w.岗位名 ?? w.岗位链接 ?? '?', company: '', salary: '',
          score: 0, worth: false, reason: '', link: '', error: reason,
        });
        continue;
      }
      // 同一岗位直接复用上一轮读到的详情
      const last = ctx.state?.lastDetail;
      const detail =
        last && last.job?.jobId === job.jobId ? last : await readJobDetail(job, ctx);
      const link = jobLinkShort(job);
      if (!detail.jd) {
        scored.push({
          name: detail.name || w.岗位名 || '?', company: detail.companyName, salary: detail.salary,
          score: 0, worth: false, reason: '', link, jdMissing: true,
        });
        continue;
      }
      // ⚠️ **必须带全 Job 的字段** —— scoreJobs 底下的 jobPayload 会取
      //   job.welfare.slice(0, 6)、job.city 等；只挑几个字段传过去
      //   welfare 就是 undefined → `.slice` 直接崩（实测踩过）。
      //   详情页读到的字段（真公司名/薪资/城市）优先于搜索列表的脱敏值。
      withJd.push({
        ...job,
        jd: detail.jd,
        name: detail.name || job.name,
        company: detail.companyName || job.company,
        salary: detail.salary || job.salary,
        city: String(detail.raw?.city ?? '') || job.city,
        welfare: Array.isArray(detail.raw?.welfare) ? detail.raw.welfare.map(String) : job.welfare,
        link,
      });
    }

    if (!withJd.length) {
      const lines = scored.map(
        (s) => `· ${s.name}${s.jdMissing ? '：没读到 JD，评不了' : `：${s.error}`}`,
      );
      return trim(['一个岗位都没评成：', ...lines, '', '（评分需要 JD —— 得先能读到职位描述）'].join('\n'));
    }

    /* ── ③ 读简历 + 打分 ── */
    ctx.status('读我的简历…');
    let profile;
    try {
      profile = await readMyProfile({ summaryMode: 'none' });
    } catch (e) {
      return `读简历失败：${(e as Error).message}\n没有简历就没法评分。`;
    }
    const prof = buildProfileText(profile.blocks);

    const cfg = loadLlmConfig();
    if (!cfg) return llmMissingHint();

    ctx.status(`给 ${withJd.length} 个岗位打分…`);
    const scores = await scoreJobs(cfg, prof.text, withJd);

    for (const j of withJd) {
      const s = scores.find((x) => x.jobId === j.jobId);
      scored.push({
        name: j.name, company: j.company, salary: j.salary, link: j.link,
        score: s?.score ?? 0, worth: s?.worth ?? false,
        reason: s?.reason ?? '', error: s?.error,
      });
    }

    /* ── ④ 按分数排序输出 ── */
    scored.sort((a, b) => b.score - a.score);
    const lines: string[] = [`匹配度排序（${scored.length} 个，按分数从高到低）：`, ''];
    scored.forEach((s, i) => {
      if (s.error && !s.name) {
        lines.push(`${i + 1}. （这个岗位没评成：${s.error}）`);
        return;
      }
      lines.push(
        `${i + 1}. ${fields('岗位', s.name, '薪资', s.salary, '公司', s.company)}`,
      );
      if (s.jdMissing) {
        lines.push(`   没读到 JD，评不了 —— ${s.link}`);
      } else if (s.error) {
        lines.push(`   评分出错：${s.error}`);
      } else {
        lines.push(`   匹配度 ${s.score}/100 —— ${s.worth ? '值得投' : '不太推荐'}`);
        if (s.reason) lines.push(`   ${s.reason}`);
        lines.push(`   链接 ${s.link}`);
      }
      lines.push('');
    });
    if (prof.缺个人优势) {
      lines.push(
        `⚠️ 简历里没读到「个人优势」，这次用的是${prof.用的是哪几块.length ? `「${prof.用的是哪几块.join('、')}」` : '空'} —— 分数会偏粗。`,
      );
    }
    return trim(lines.join('\n'));
  },
};
