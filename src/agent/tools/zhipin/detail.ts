/**
 * 「看岗位详情」—— 判断「这个岗位怎么样」的那一步。
 *
 * 为什么要单独一个工具（列表拿不够）：
 *   ① **JD 正文只在详情页**（列表接口没有）
 *   ② **列表里的公司名是脱敏的**（「某知名互联网公司」），
 *      详情页给的是**真名**（「长沙某大型智能硬件公司」）——
 *      判断「这家公司值不值得去」必须读详情页
 *   ③ 详情页才有 HR 活跃度、福利标签、HR 头衔
 *
 * ⚠️ **不走 `src/api/greet.ts` 的 openJobPage** —— 那个只返回 JD 和岗位名，
 *    而且它属于 greet 的代码路径，这次不碰它。
 */
import { detailUrl } from '../../../api/greet.js';
import type { Job } from '../../../api/jobs.js';
import { closeTabs, closeTabsOpenedSince, runPageFnFull, tabIdsSnapshot } from '../../../api/page-transport.js';
import { sleep } from '../../../api/util.js';
import { fields, jobLink, jobLinkOf, trim } from '../format.js';
import type { SearchEntry, ToolDef, ToolContext } from '../types.js';

/**
 * 在「最近一次搜索结果」里按岗位名反查一条。
 *
 * ⚠️ **公司名要宽松匹配** —— 搜索结果里的公司名是**脱敏**的
 *   （「某知名互联网公司」「北京众恒泰信科技」这种），
 *   而调用方手里的公司名可能来自别处（甚至是真名），
 *   严格相等会一个都匹配不上。
 *
 * 匹配优先级：岗位名+公司名全等 → 岗位名等+公司名模糊 → 只岗位名等 → 岗位名模糊。
 */
/** 在「最近一次搜索结果」里按岗位名精确查一条（同名多个时返回 null，让调用方报歧义） */
export function matchSearchEntry(
  entries: SearchEntry[] | undefined,
  name: string,
): SearchEntry | null {
  if (!entries?.length || !name) return null;
  const sameName = entries.filter((e) => e.name === name);
  return sameName.length === 1 ? sameName[0]! : null;
}

/**
 * 两次读取之间的间隔 —— 这是「多久看一眼」的节奏，**不是「等多久会好」**。
 * 什么时候算好由状态本身决定（JD 出来了就立刻停）。
 */
const POLL_GAP_MS = 600;

/**
 * 读 JD 的总预算 —— 兜底上限。
 * 超了就按读到的返回，并**如实告诉调用方没读全**，不假装成功。
 */
const READ_BUDGET_MS = 15_000;

/**
 * 详情页读全了吗？
 *
 * 判据 = 「页面函数跑成功」+「JD 有内容」。
 * 不能只看页面函数成功 —— 页面刚打开时前端还没渲染，读回来是空壳。
 */
function detailReady(d: any): boolean {
  if (!d || d.ok !== true) return false;
  return typeof d.jd === 'string' && d.jd.trim().length > 0;
}

export interface DetailArgs {
  /** 岗位详情页链接（必填）—— 岗位与链接一一对应，不存在歧义 */
  岗位链接: string;
}

/** 一次岗位详情读取的结果 */
export interface JobDetail {
  job: Job;
  /** 页面读到的原始字段 */
  raw: any;
  name: string;
  salary: string;
  jd: string;
  companyName: string;
  bossName: string;
  /** 页面上的按钮是「继续沟通」→ 已经聊过这个岗位 */
  alreadyTalked: boolean;
  /** 「继续沟通」按钮上的聊天页地址（已聊过时直接进聊天页） */
  redirectUrl: string;
  /** 读了几次、等了多久（没读全时如实告诉调用方） */
  polls: number;
  waitedMs: number;
  /** 页面是不是滑块验证页（zhipin 对频繁访问触发） */
  captcha: boolean;
}

/**
 * 把「岗位链接 / 岗位名」解析成一个可用的 Job。
 *
 * 找不到时返回 `reason`（给用户看的话），**不抛错**。
 *
 * ⚠️ 优先级：链接 → 最近一次搜索的结果 → 推荐区（慢，且只覆盖推荐区的岗位）
 *
 * ★★ **同名有歧义时不猜** ——
 *   实测（2026-11-22）：传「Agent开发工程师」→ 命中了**另一家公司**的同名岗
 *   （深致智能·深圳 30-50K，而用户问的是宁鸿科技·北京 35-45K）。
 *   这种错比报错更危险 —— agent 会拿一个完全不同的岗位给用户看。
 *   所以同名候选 >1 且没给公司名时**不选**，把候选列出来让调用方澄清。
 */
export async function resolveJob(
  args: { 岗位链接?: string; 岗位名?: string },
  ctx: ToolContext,
): Promise<{ job: Job | null; reason: string }> {
  /** 匹配依据 —— 写进共享状态，让输出能说明「这是怎么找到的」 */
  let 依据 = '';

  if (args.岗位链接) {
    const p = parseLink(args.岗位链接);
    if (!p.jobId) {
      return {
        job: null,
        reason:
          '岗位链接无效 —— 需要形如 https://www.zhipin.com/job_detail/{id}.html?securityId=… 的完整链接。' +
          '搜索/评估/看聊天记录的返回里都带这个链接。',
      };
    }
    ctx.state.jobMatch = { 依据: '岗位链接' };
    return { job: emptyJob(p.jobId, p.securityId, p.lid, ''), reason: '' };
  }

  // 岗位名：**只查最近一次「搜索岗位」的缓存** —— 不再翻推荐区。
  // ⚠️ 推荐区按名字找实测找错过两次（同名岗命中别家公司），这条模糊路径已砍。
  //   缓存未命中就明确报错，让调用方去搜索或拿链接。
  if (args.岗位名) {
    // ⚠️ **查最近 3 次搜索的所有结果**（不是只最近一次）——
    //   2026-11-23 测试组 B 实测：单槽时任何一次新搜索都会覆盖上一次，
    //   「搜一批→评一批」中间插一次别的搜索，之前那批按名反查**全部失效**。
    const searched = [
      ...((ctx.state?.searchHistory as SearchEntry[][]) ?? []).flat(),
      ...((ctx.state?.lastSearch as SearchEntry[] | undefined) ?? []),
    ];
    const sameName = searched.filter((e) => e.name === args.岗位名);
    if (sameName.length > 1) {
      return {
        job: null,
        reason:
          `有 ${sameName.length} 个岗位都叫「${args.岗位名}」，分属不同公司 —— ` +
          '我不能替你猜是哪个。直接用「岗位链接」。候选：\n' +
          sameName
            .slice(0, 8)
            .map((e) => `  · ${e.company}（链接 ${jobLinkOf(e)}）`)
            .join('\n'),
      };
    }
    const hit = sameName[0];
    if (hit) {
      ctx.state.jobMatch = { 依据: '最近的「搜索岗位」结果' };
      return { job: emptyJob(hit.jobId, hit.securityId, hit.lid, hit.company), reason: '' };
    }
    const count = searched.length;
    return {
      job: null,
      reason:
        `没找到岗位「${args.岗位名}」。` +
        (count
          ? `最近的「搜索岗位」结果（${count} 条）里也没有它。`
          : '还没调过「搜索岗位」。') +
        '岗位名只在最近一次搜索的结果里解析 —— 先调「搜索岗位」，或直接用岗位链接。',
    };
  }

  return { job: null, reason: '需要一个岗位链接，或岗位名（来自最近一次「搜索岗位」的结果）。' };
}

/**
 * 读一个岗位的详情：开页 → 轮询到 JD 出现 → 关页。
 *
 * ⚠️ **这是共享的底层** —— 「看岗位详情」和「写招呼语」都要它，
 *    所以读到的结果会存进 `ctx.state.lastDetail`，
 *    后一个工具直接用，不必再开一次页。
 */
export async function readJobDetail(job: Job, ctx: ToolContext): Promise<JobDetail> {
  ctx.status('打开岗位详情…');

  // 开页前拍快照 —— 读完把这次新开的页收掉（不然会攒出一堆标签页）
  const tabsBefore = await tabIdsSnapshot();
  let d: any = {};
  let tabId: number | null = null;
  let polls = 0;
  let waitedMs = 0;
  try {
    // 首次开页只给 1.5 秒渲染时间 —— **不猜页面要多久**。
    // 没渲染出来就靠下面的轮询接着等（复用同一个标签页，只等 300ms）。
    const r = await runPageFnFull(
      'detail',
      { mode: 'read-full' },
      { url: detailUrl(job), own: true, keep: true, timeoutMs: 30_000, waitMs: 1500 },
    );
    d = r.data ?? {};
    tabId = r.tabId;

    // JD 还没出来 → 隔一拍读同一个标签页，直到读出来或预算用完
    const deadline = Date.now() + READ_BUDGET_MS;
    while (!detailReady(d) && tabId && Date.now() < deadline) {
      // ★ **撞上验证码就别再等了** —— 等 15 秒只会得到「没读到 JD」，
      //   用户完全不知道为什么（2026-11-23 实测：高频访问触发滑块验证）。
      if (d.captcha) break;
      await sleep(POLL_GAP_MS);
      waitedMs += POLL_GAP_MS;
      const again = await runPageFnFull(
        'detail',
        { mode: 'read-full' },
        // 只给 tabId、不给 url —— 扩展在 tabId 分支里不会导航，
        // 所以这是「读同一个已经打开的页」，不是「重新加载一遍」。
        { tabId, keep: true, timeoutMs: 10_000 },
      );
      polls++;
      if (again.tabId) tabId = again.tabId;
      d = again.data ?? {};
    }
  } finally {
    await closeTabsOpenedSince(tabsBefore).catch(() => {});
    await closeTabs(tabId ? [tabId] : []).catch(() => {});
  }

  const detail: JobDetail = {
    job,
    raw: d,
    name: String(d.name ?? ''),
    salary: String(d.salary ?? ''),
    jd: String(d.jd ?? ''),
    companyName: String(d.companyName ?? ''),
    bossName: String(d.bossName ?? ''),
    alreadyTalked: !!d.alreadyTalked,
    redirectUrl: String(d.redirectUrl ?? ''),
    polls,
    waitedMs,
    captcha: !!d.captcha,
  };

  // ★ 存进共享状态 —— 「写招呼语」要 JD 时直接用，不必再开一次页
  ctx.state.lastDetail = { ...detail, link: jobLink(job) };
  return detail;
}

/** 从链接里解出 jobId / securityId / lid */
export function parseLink(url: string): { jobId: string; securityId: string; lid: string } {
  try {
    const u = new URL(url, 'https://www.zhipin.com');
    const m = u.pathname.match(/\/job_detail\/([^/]+)\.html/);
    return {
      jobId: m ? m[1]! : '',
      securityId: u.searchParams.get('securityId') ?? '',
      lid: u.searchParams.get('lid') ?? '',
    };
  } catch {
    return { jobId: '', securityId: '', lid: '' };
  }
}

export function emptyJob(jobId: string, securityId: string, lid: string, company = ''): Job {
  return {
    jobId, securityId, lid,
    name: '', salary: '', experience: '', degree: '', company,
    city: '', district: '', scale: '', stage: '', industry: '',
    bossName: '', bossId: '', bossTitle: '', tags: [], welfare: [],
    source: 'search',
  };
}

export const viewJobDetail: ToolDef<DetailArgs> = {
  name: 'view_job_detail',
  label: '看岗位详情',
  description:
    '看一个岗位的完整信息：职位描述（JD）全文、薪资、城市、经验、学历、福利、HR 名字头衔和活跃度、' +
    '公司真名。**判断一个岗位值不值得投之前必须调这个** —— 列表里没有 JD，' +
    '而且列表里的公司名是脱敏的（「某知名互联网公司」），只有详情页给真名。' +
    '入参只收**岗位链接**（搜索/评估/看聊天记录的返回里都有）。',
  parameters: {
    type: 'object',
    properties: {
      岗位链接: { type: 'string', description: '岗位详情页链接（从「搜索岗位」「评估岗位匹配度」「看聊天记录」的返回里拿）' },
    },
    required: ['岗位链接'],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    // ★ 只认链接 —— 直接解析，**不走 resolveJob**（它还认岗位名，
    //   而按名字找岗位实测会找错公司/找错同名岗，这条路径已经坑过两次）
    const p = parseLink(args.岗位链接);
    if (!p.jobId) {
      return (
        '岗位链接无效 —— 需要形如 https://www.zhipin.com/job_detail/{id}.html?securityId=… 的完整链接。' +
        '搜索/评估/看聊天记录的返回里都带这个链接。'
      );
    }
    const job = emptyJob(p.jobId, p.securityId, p.lid, '');

    const detail = await readJobDetail(job, ctx);
    const d = detail.raw;

    // ★ 验证码页 → 明确告诉用户要手动过验证（不然只会看到一堆空字段）
    if (detail.captcha) {
      return (
        '这个岗位页弹出了**滑块验证**（zhipin 对频繁访问触发了验证）。' +
        '请在浏览器里手动过一下验证，然后重试 —— ' +
        '这时候读到的任何字段都是空的，不是岗位本身没数据。'
      );
    }

    const lines: string[] = [];
    lines.push(
      fields(
        '岗位', d.name ?? '（岗位名没读到）',
        '薪资', d.salary,
        '城市', d.city,
        '标记', d.hunter ? '猎头岗' : '',
      ),
    );
    if (d.status) lines.push(`状态 ${d.status}`);
    // 公司（真名）—— ⚠️ 以前这里取的是页面上第一个 `.company-name`，
    // 那是「更多职位」区块里的**无关公司**（实测把森旭的岗报成「字节跳动」）。
    if (d.companyName) {
      lines.push(
        `公司 ${d.companyName}` +
          (d.companyFullName && d.companyFullName !== d.companyName ? `（${d.companyFullName}）` : '') +
          (d.companyTag ? ` · ${d.companyTag}` : ''),
      );
    }
    if (d.companyInfo && d.companyInfo !== d.companyName) lines.push(d.companyInfo);
    if (d.bossName) {
      lines.push(
        `HR ${d.bossName}` +
          (d.bossTitle ? ` · ${d.bossTitle}` : '') +
          (d.bossOnline ? '（在线）' : '') +
          (d.bossActive ? '（活跃）' : ''),
      );
    }
    if (Array.isArray(d.welfare) && d.welfare.length) {
      lines.push(`福利 ${d.welfare.slice(0, 20).join('、')}`);
    }
    lines.push('');
    lines.push('—— 职位描述 ——');
    if (d.jd) {
      lines.push(d.jd);
    } else {
      lines.push(
        `（没读到 JD —— 轮询 ${detail.polls + 1} 次、约 ${Math.round(detail.waitedMs / 1000)} 秒都没渲染出来。` +
          '可能是页面结构变了，或者这个岗位页本身没有 JD。）',
      );
    }
    if (d.companyIntro) {
      lines.push('');
      lines.push('—— 公司介绍 ——');
      lines.push(d.companyIntro);
    }

    if (detail.alreadyTalked) {
      lines.push('');
      lines.push('★ 已经聊过这个岗位 —— 直接进聊天页接着聊，不要再发打招呼。');
      if (detail.redirectUrl) lines.push(`  聊天页地址 ${detail.redirectUrl}`);
    } else {
      lines.push('');
      lines.push('★ 还没聊过 —— 走岗位页的「立即沟通」发第一条招呼。');
    }

    return trim(lines.join('\n'));
  },
};

