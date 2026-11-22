/**
 * 「看推荐岗位」和「看谁对我感兴趣」—— 找机会的第 2、3 条路。
 *
 * 两者用**同一个接口**，靠 tag 区分（2026-11-21 实测确认）：
 *   tag=2 → 谁看过我 / 对我感兴趣的（631 条，有时间戳，无城市）
 *   tag=5 → 推荐职位（401 条，有城市，无时间戳）
 *
 * 卡片字段比推荐区列表丰富得多：
 *   bossName / bossTitle(头衔) / bossCert(认证) / online(在线)
 *   brandStageName(公司阶段) / brandLogo / industryName / scaleName
 *   hunterJob(是否猎头岗) / salaryMonth(几薪) / actionDateDesc
 */
import { createBrowserClient } from '../../../api/browser-client.js';
import type { Job } from '../../../api/jobs.js';
import { callApi } from '../api.js';
import { fields, jobLink, trim } from '../format.js';
import type { ToolDef } from '../types.js';

/** geekGetJob 的卡片 → Job */
function toJob(raw: any, source: 'recommend' | 'search'): Job {
  return {
    jobId: String(raw?.encryptJobId ?? ''),
    securityId: String(raw?.securityId ?? ''),
    lid: String(raw?.lid ?? ''),
    name: String(raw?.jobName ?? ''),
    salary: String(raw?.jobSalary ?? ''),
    experience: String(raw?.jobExperience ?? ''),
    degree: String(raw?.jobDegree ?? ''),
    company: String(raw?.brandName ?? ''),
    city: String(raw?.cityName ?? ''),
    district: [raw?.areaDistrict, raw?.businessDistrict].filter(Boolean).join('·'),
    scale: String(raw?.scaleName ?? ''),
    stage: String(raw?.brandStageName ?? ''),
    industry: String(raw?.industryName ?? ''),
    bossName: String(raw?.bossName ?? ''),
    bossId: String(raw?.encryptBossId ?? ''),
    bossTitle: String(raw?.bossTitle ?? ''),
    tags: [],
    welfare: [],
    source,
  };
}

/** 一条卡片 → 一段话（这条比普通岗位多几个判断用的字段） */
function cardLine(j: Job, raw: any, index: number): string {
  const bits = fields(
    '城市', j.city,
    '经验', j.experience,
    '学历', j.degree,
    '行业', j.industry,
    '规模', j.scale,
    '阶段', j.stage,
    '标记', raw?.hunterJob ? '猎头岗' : '',
    '状态', raw?.online ? 'HR在线' : '',
    '时间', raw?.actionDateDesc,
  );
  const who = fields(
    'HR', j.bossName,
    '身份', j.bossTitle,
    '认证', raw?.bossCert ? '已认证' : '',
  );
  const lines = [`${index}. ${fields('岗位', j.name, '薪资', j.salary)}`];
  if (bits) lines.push(`   ${bits}`);
  if (who) lines.push(`   ${who}`);
  lines.push(`   ${j.company}`);
  lines.push(`   链接 ${jobLink(j)}`);
  return lines.join('\n');
}

export interface RecommendArgs {
  第几页?: number;
  最多几个?: number;
}

export const viewRecommendedJobs: ToolDef<RecommendArgs> = {
  name: 'view_recommended_jobs',
  label: '看推荐岗位',
  description:
    '看平台按你的期望职位推荐的岗位（用户说「有什么推荐的」「有什么新岗位」时用）。' +
    '每条带岗位名、薪资、城市、经验、学历、行业、规模、公司阶段、是否猎头岗、HR 是否在线。',
  parameters: {
    type: 'object',
    properties: {
      第几页: { type: 'number', description: '页码，从 1 开始，默认 1' },
      最多几个: { type: 'number', description: '最多返回几条，默认 15' },
    },
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const client = await createBrowserClient();
    const page = Math.max(1, Number(args.第几页 ?? 1));
    const limit = Math.max(1, Number(args.最多几个 ?? 15));

    ctx.status('读推荐职位…');
    const r = await callApi(client, '/wapi/zprelation/interaction/geekGetJob', {
      page: String(page), tag: '5', isActive: 'true',
    });
    if (!r.ok) return r.msg;
    const res = r.data;
    const list = res?.zpData?.cardList;
    if (!Array.isArray(list)) return `推荐接口没返回列表（code=${res?.code ?? '?'}）。`;

    const total = Number(res?.zpData?.totalCount ?? 0);
    const picked = list.slice(0, limit);
    const lines = [`推荐职位（第 ${page} 页，共 ${total} 个）：`, ''];
    picked.forEach((raw: any, i: number) => lines.push(cardLine(toJob(raw, 'recommend'), raw, i + 1)));
    if (total > picked.length) lines.push('', `还有 ${total - picked.length} 个，要更多就调下一页。`);
    return trim(lines.join('\n'));
  },
};

export const viewInterestedInMe: ToolDef<RecommendArgs> = {
  name: 'view_interested_in_me',
  label: '看谁对我感兴趣',
  description:
    '看哪些 HR 看过我的简历并对我感兴趣（**主动机会**，不用你去投别人也会来找你的那些）。' +
    '每条带岗位名、薪资、公司、行业、规模、阶段、HR 名字和头衔、以及是什么时候看的。',
  parameters: {
    type: 'object',
    properties: {
      第几页: { type: 'number', description: '页码，从 1 开始，默认 1' },
      最多几个: { type: 'number', description: '最多返回几条，默认 15（总共 600+ 条，别一次拉完）' },
    },
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const client = await createBrowserClient();
    const page = Math.max(1, Number(args.第几页 ?? 1));
    const limit = Math.max(1, Number(args.最多几个 ?? 15));

    ctx.status('读「谁对我感兴趣」…');
    const r = await callApi(client, '/wapi/zprelation/interaction/geekGetJob', {
      page: String(page), tag: '2',
    });
    if (!r.ok) return r.msg;
    const res = r.data;
    const list = res?.zpData?.cardList;
    if (!Array.isArray(list)) return `接口没返回列表（code=${res?.code ?? '?'}）。`;

    const total = Number(res?.zpData?.totalCount ?? 0);
    const picked = list.slice(0, limit);
    const lines = [`对我感兴趣的 HR（第 ${page} 页，共 ${total} 个）：`, ''];
    picked.forEach((raw: any, i: number) => lines.push(cardLine(toJob(raw, 'recommend'), raw, i + 1)));
    if (total > picked.length) lines.push('', `还有 ${total - picked.length} 个，要更多就调下一页。`);
    return trim(lines.join('\n'));
  },
};
