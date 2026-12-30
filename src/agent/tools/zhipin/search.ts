/**
 * 「搜索岗位」—— 找机会的第 1 条路。
 *
 * 接口：`GET /wapi/zpgeek/search/joblist.json?query=&city=&page=...`
 * ⚠️ **必须是 GET** —— 同样的参数用 POST 发出，query 会被忽略，
 *    返回的是当前城市的默认推荐（实测：传 query=大模型 却返回「camera【驱动、调试】」）。
 *
 * 为什么用搜索而不是只用推荐区：
 *   用户的真实说法是「找个上海的 Agent 岗，30K 以上」——
 *   推荐区给不了这个（它按你的期望推，不按你说的条件筛）。
 */
import { createBrowserClient } from '../../../api/browser-client.js';
import type { BossClient } from '../../../api/client.js';
import type { Job } from '../../../api/jobs.js';
import { callApi } from '../api.js';
import { jobList, trim } from '../format.js';
import type { SearchEntry, ToolDef } from '../types.js';

/** 城市码 → 城市名（工具参数用城市名，内部换成码） */
const CITY_CODES: Record<string, string> = {
  北京: '101010100', 上海: '101020100', 广州: '101280100', 深圳: '101280600',
  杭州: '101210100', 天津: '101030100', 西安: '101110100', 苏州: '101190400',
  成都: '101270100', 重庆: '101040100', 武汉: '101200100', 南京: '101190100',
  长沙: '101250100', 郑州: '101180100', 东莞: '101281600', 青岛: '101120600',
  沈阳: '101070100', 宁波: '101210400', 昆明: '101290100', 合肥: '101220100',
  厦门: '101230200', 福州: '101230100', 无锡: '101190200', 济南: '101120100',
};

/** 全量城市字典（从站点拿，比硬编码全） */
let cityDict: { code: string; name: string }[] | null = null;

async function loadCities(client: BossClient): Promise<{ code: string; name: string }[]> {
  if (cityDict) return cityDict;
  try {
    const res = await client.request('/wapi/zpCommon/data/city.json', { method: 'GET' });
    const list = res?.zpData?.cityList ?? (Array.isArray(res?.zpData) ? res.zpData : []);
    cityDict = (Array.isArray(list) ? list : [])
      .map((c: any) => ({
        code: String(c?.code ?? c?.cityCode ?? ''),
        name: String(c?.name ?? ''),
        // ⚠️ **城市码有两级** ——「北京」顶层 code=101010000（市级），
        //    但搜索接口要的是 **101010100**（区级，在 subLevelModelList 里）。
        //    传市级码 → 搜索返回空列表（实测）。
        sub: c?.subLevelModelList?.[0]?.code
          ? String(c.subLevelModelList[0].code)
          : undefined,
      }))
      .filter((c: any) => c.code && c.name)
      .map((c: any) => ({ code: c.sub ?? c.code, name: c.name }));
  } catch {
    // ⚠️ **失败不缓存** —— 缓存了空数组，字典就永远加载不出来了。
    return [];
  }
  return cityDict;
}

/**
 * 城市名 → 城市码。认不全（先查字典，再查硬编码表）。
 *
 * 认不出来时返回 `near`（最接近的几个城市名）——
 * 让模型能自己改对，而不是丢一句「城市不存在」就没下文了。
 */
async function resolveCity(
  client: BossClient,
  city?: string,
): Promise<{ code: string; label: string; near: string[] }> {
  const want = String(city ?? '').trim();
  if (!want) return { code: '', label: '', near: [] };

  const dict = await loadCities(client);
  const hit = dict.find((c) => c.name === want) ?? dict.find((c) => want.includes(c.name) || c.name.includes(want));
  if (hit) return { code: hit.code, label: hit.name, near: [] };

  const hard = CITY_CODES[want];
  if (hard) return { code: hard, label: want, near: [] };

  const near = dict
    .filter((c) => c.name.includes(want) || want.includes(c.name) || want.includes(c.name.slice(0, 2)))
    .slice(0, 6)
    .map((c) => c.name);
  return { code: '', label: '', near };
}

/** 搜索结果项 → Job（字段名与推荐流不同，两边都认） */
function toJob(raw: any): Job {
  return {
    jobId: String(raw?.encryptJobId ?? ''),
    securityId: String(raw?.securityId ?? ''),
    lid: String(raw?.lid ?? ''),
    name: String(raw?.jobName ?? ''),
    salary: String(raw?.salaryDesc ?? raw?.jobSalary ?? ''),
    experience: String(raw?.jobExperience ?? ''),
    degree: String(raw?.jobDegree ?? ''),
    company: String(raw?.brandName ?? ''),
    city: String(raw?.cityName ?? raw?.jobCity ?? ''),
    district: [raw?.areaDistrict, raw?.businessDistrict].filter(Boolean).join('·'),
    scale: String(raw?.brandScaleName ?? raw?.scaleName ?? ''),
    stage: String(raw?.brandStageName ?? ''),
    industry: String(raw?.brandIndustry ?? raw?.industryName ?? ''),
    bossName: String(raw?.bossName ?? ''),
    bossId: String(raw?.encryptBossId ?? ''),
    bossTitle: String(raw?.bossTitle ?? ''),
    tags: Array.isArray(raw?.jobLabels)
      ? raw.jobLabels.map((t: any) => String(t?.name ?? t)).filter(Boolean)
      : [],
    welfare: Array.isArray(raw?.welfareList)
      ? raw.welfareList.map((t: any) => String(t?.name ?? t)).filter(Boolean)
      : [],
    source: 'search',
  };
}

/**
 * 薪资文本 → 月薪（K）。
 *
 * ⚠️ **必须识别单位** —— 2026-11-23 测试组 B 实测过原来的正则：
 *   「200-300元/天」→ 取到 `200` → 当成 200K → **全部放行**（折算月薪只有 2~11K）
 *   「3-5万/月」    → 取到 `3`   → 当成 3K   → **全部误杀**（实际 30~50K）
 *
 * 识别不了返回 null —— 调用方按「宁可多给，别误杀」处理。
 */
export function salaryK(text: string): number | null {
  const s = String(text ?? '').replace(/\s+/g, '');
  if (!s || /面议/.test(s)) return null;

  // 日薪：元/天 → ×21.75（一个月按 21.75 个工作日）
  const day = s.match(/(\d+(?:\.\d+)?)元?\/(?:天|日)/);
  if (day) return (Number(day[1]) * 21.75) / 1000;
  // 时薪：元/小时 → ×8
  const hour = s.match(/(\d+(?:\.\d+)?)元?\/(?:小时|时|h|H)/);
  if (hour) return (Number(hour[1]) * 8) / 1000;
  // 万：「3-5万/月」→ 30~50K
  const wan = s.match(/(\d+(?:\.\d+)?)(?:[-~]\d+(?:\.\d+)?)?万/);
  if (wan) return Number(wan[1]) * 10;
  // K 写法：「30-50K·13薪」「25-40k」
  const k =
    s.match(/(\d+(?:\.\d+)?)\s*[-~]\s*(\d+(?:\.\d+)?)\s*[Kk]/) ??
    s.match(/(\d+(?:\.\d+)?)\s*[Kk]/);
  if (k) return Number(k[1]);
  // 纯数字（无单位）→ 平台惯例就是 K
  const n = s.match(/^(\d+(?:\.\d+)?)/);
  if (n) return Number(n[1]);
  return null;
}

/**
 * 这个岗位算不算「真命中」关键词 —— 平台的搜索是模糊匹配，会返回一堆相关但不同的岗位。
 *
 * 判据：岗位名或公司名里包含关键词的**任意一个词**（长度 ≥2 的词，太短没意义）。
 */
export function keywordHit(name: string, company: string, keyword: string): boolean {
  const kw = String(keyword ?? '').trim();
  if (!kw) return true;
  const hay = `${name ?? ''} ${company ?? ''}`;
  const words = kw.split(/[\s,，、/]+/).filter((w) => w.length >= 2);
  if (!words.length) return true;
  return words.some((w) => hay.includes(w));
}

export interface SearchArgs {
  /** 关键词，如「Agent」「大模型」 */
  关键词?: string;
  /** 城市名，如「深圳」；不填=当前城市 */
  城市?: string;
  薪资下限?: number;
  工作经验?: string;
  学历要求?: string;
  公司行业?: string;
  公司规模?: string;
  第几页?: number;
  /** 最多返回几条（一页最多 30 条） */
  最多几个?: number;
}

export const searchJobs: ToolDef<SearchArgs> = {
  name: 'search_jobs',
  label: '搜索岗位',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  description:
    '按关键词和条件搜索岗位（用户说「找个上海的 Agent 岗，30K 以上」时用这个）。' +
    '条件都可留空，留空=不限。返回岗位名、薪资、城市、经验、学历、公司、行业、规模和详情链接。' +
    '注意：搜出来的公司名是脱敏的（「某知名互联网公司」），真实公司名要去「看岗位详情」里读。',
  parameters: {
    type: 'object',
    properties: {
      关键词: { type: 'string', description: '职位关键词，如「Agent」「大模型算法」' },
      城市: { type: 'string', description: '城市名，如「深圳」「上海」；不填用当前城市' },
      薪资下限: { type: 'number', description: '最低月薪（K），如 30 表示 30K 以上' },
      工作经验: { type: 'string', description: '如「3-5年」「经验不限」' },
      学历要求: { type: 'string', description: '如「本科」「硕士」' },
      公司行业: { type: 'string', description: '如「互联网」「人工智能」' },
      公司规模: { type: 'string', description: '如「1000-9999人」' },
      第几页: { type: 'number', description: '页码，从 1 开始，默认 1' },
      最多几个: { type: 'number', description: '最多返回几条，默认 30（这一页的全部）；结果太长被截断时调小它' },
    },
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const client = await createBrowserClient();
    const city = await resolveCity(client, args.城市);
    const page = Math.max(1, Number(args.第几页 ?? 1));

    if (args.城市 && !city.code) {
      const tip = city.near.length
        ? `你是指：${city.near.join('、')}？`
        : '换个常见的城市名试试，比如「北京」「上海」「深圳」「杭州」「成都」。';
      return `没找到城市「${args.城市}」。${tip}`;
    }

    // ⚠️ **只传有值的参数** —— 空字符串也会让接口返回空列表
    //    （实测：带一批空串 → 0 条；只带 query+city+page → 15 条）。
const query: Record<string, string> = {
      query: String(args.关键词 ?? ''),
      city: city.code,
      page: String(page),
      pageSize: '30',
    };
    // ⚠️ **薪资下限不传给接口** —— 接口要的是薪资**档位码**（salary=405 之类），
    //    传个 K 数字会让整页返回空（实测：salary=30 → 0 条）。所以薪资在本地过滤。
    if (args.工作经验) query.experience = args.工作经验;
    if (args.学历要求) query.degree = args.学历要求;
    if (args.公司行业) query.industry = args.公司行业;
    if (args.公司规模) query.scale = args.公司规模;

    ctx.status(`搜索「${args.关键词 ?? ''}」${city.label ? ' · ' + city.label : ''}…`);

    const r = await callApi(client, '/wapi/zpgeek/search/joblist.json', query);
    if (!r.ok) return r.msg;
    const res = r.data;
    const list = res?.zpData?.jobList;
    if (!Array.isArray(list)) {
      return `搜索接口没返回列表（code=${res?.code ?? '?'}）。`;
    }

    let jobs = list.map(toJob).filter((j) => j.jobId);

    // 薪资下限：本地过滤（接口只认档位码）
    if (args.薪资下限) {
      const min = Number(args.薪资下限);
      const kept = jobs.filter((j) => {
        const k = salaryK(j.salary);
        if (k === null) return true; // 薪资读不懂就留着（宁可多给，别误杀）
        return k >= min;
      });
      if (kept.length !== jobs.length) {
        jobs = kept;
      }
    }

    const total = Number(res?.zpData?.totalCount ?? 0) || undefined;

    // ★ 把结果留一份在共享状态里 —— 「看岗位详情」按**岗位名**反查时要靠它。
    //   （原来的兜底路径只翻推荐区，而搜索来的岗位推荐区里没有 —— 实测 5 次全落空）
    //
    // ⚠️ **保留最近 3 次搜索**（不是单槽）—— 2026-11-23 测试组 B 实测：
    //   单槽时任何一次新搜索都会整个覆盖上一次 → 「搜一批→评一批」中间
    //   插一次别的搜索，之前那批按名反查**全部失效**。
    const entries = jobs.map((j) => ({
      jobId: j.jobId,
      securityId: j.securityId,
      lid: j.lid,
      name: j.name,
      company: j.company,
    })) satisfies SearchEntry[];
    const history = (ctx.state.searchHistory as SearchEntry[][]) ?? [];
    ctx.state.searchHistory = [...history, entries].slice(-3);
    ctx.state.lastSearch = entries;

    const notes: string[] = [];
    if (city.label || args.薪资下限 || args.工作经验 || args.学历要求) {
      notes.push('（公司名是脱敏的，要真实公司名就去「看岗位详情」）');
    }
    if (args.薪资下限) notes.push(`（已按 ${args.薪资下限}K 以上过滤）`);

    // ⚠️ **平台搜索是模糊匹配** —— 编造的关键词也会返回一堆不相关的岗位
    //   （实测「量子纠缠XYZ」返回 30 条量子计算岗，没有一句「没找到」）。
    //   这里如实告诉调用方「这些都不是真命中」，免得模型拿着完全无关的岗位往下走。
    const kw = String(args.关键词 ?? '').trim();
    const 命中数 = kw
      ? jobs.filter((j) => keywordHit(j.name, j.company, kw)).length
      : jobs.length;
    if (kw && jobs.length && 命中数 === 0) {
      notes.push(
        `⚠️ **没有一条真的包含「${kw}」** —— 平台搜索是模糊匹配，返回的都是相关但不同的岗位。` +
          '不要拿这些当「搜到了」的结果。',
      );
    }

    // ★ 条数上限 —— 一页 30 条实测能到 17000+ 字，会被 6000 字上限腰斩；给个能调小的旋钮。
    //   ⚠️ 缓存进 searchHistory 的仍是**整页**（按岗位名反查不能因为显示条数少就找不到）。
    const limit = Math.max(1, Number(args.最多几个 ?? 30));
    const shown = jobs.slice(0, limit);
    if (shown.length < jobs.length) {
      notes.push(
        `（这一页取到 ${jobs.length} 条，只显示前 ${shown.length} 条 —— 要更多就调大「最多几个」或翻页）`,
      );
    }

    return trim(jobList(shown, { total, hasMore: !!res?.zpData?.hasMore, note: notes.join(' ') }));
  },
};
