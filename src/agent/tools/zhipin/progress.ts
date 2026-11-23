/**
 * 「看我的进展」—— 回答「我这周投得怎么样了」「有没有面试约」。
 *
 * 数据来自个人中心 `/web/geek/recommend` 的四个 tab，**URL 参数化**（2026-11-21 实测）：
 *   ?tab=1&page=1&tag=5  沟通过
 *   ?tab=2&page=1&tag=3  已投递     → 接口 zprelation/resume/geekDeliverList?page=N
 *   ?tab=3&page=1&tag=2  面试       → 接口 zpinterview/geek/interview/list?page=N
 *   ?tab=4&sub=1&page=1&tag=4  感兴趣（= 收藏）
 *
 * ★ 四个 tab 各自调哪个接口，是**抓包实测**出来的（2026-11-22，netprobe 探针）：
 *   tab=1 沟通过 → zprelation/interaction/geekGetJob?page=1&tag=5&isActive=true
 *   tab=2 已投递 → zprelation/resume/geekDeliverList?page=1
 *   tab=3 面试   → zpinterview/geek/interview/list?page=1
 *   tab=4 感兴趣 → zprelation/interaction/geekGetJob?page=1&tag=4&isActive=true
 *   → 参数必须**逐字照抄页面发的**（少一个 isActive 就多出已下线的岗位）。
 *
 * 「面试」那一栏是判断求职进展最硬的信号 —— 有面试时间地点，说明已经在流程里了。
 */
import { createBrowserClient } from '../../../api/browser-client.js';
import { callApi } from '../api.js';
import { fields, jobLinkShort, trim } from '../format.js';
import type { ToolDef } from '../types.js';

export interface ProgressArgs {
  /** 看哪一块 */
  看?: '面试' | '已投递' | '沟通过' | '收藏' | '全部';
  最多几条?: number;
}

/**
 * 一条记录 → 一段话。
 *
 * ⚠️ **三种来源的字段名都不一样**（2026-11-21 实测）：
 *   面试   zpinterview/.../interview/list → interviewList[]
 *          jobName / jobSalary / brandName / **appointmentTime** / **interviewAddress** / statusDesc
 *   已投递 zprelation/.../geekDeliverList  → **cardList**（顶层是 cardList，不是 list！）
 *          jobName / jobSalary / brandName / brandStageName / brandScaleName
 *   推荐流 zprelation/.../geekGetJob     → cardList[]
 *          jobName / jobSalary / brandName / bossName / actionDateDesc
 */
/** 一条记录 → 一段话。`n` 是**从 1 开始**的序号。 */
function line(c: any, n: number, extra?: string): string {
  const bits = fields(
    '岗位', c.jobName ?? c.positionName,
    '薪资', c.jobSalary ?? c.salaryDesc ?? c.salary,
    // ⚠️ 城市之前没映射 —— 平台三个来源都给了（实测 cityName 有值），
    //   缺了它 agent 无法判断岗位在哪
    '城市', c.cityName ?? c.jobCity ?? c.city,
    '公司', c.brandName ?? c.companyName,
    '经验', c.jobExperience,
    '学历', c.jobDegree,
    '阶段', c.brandStageName ?? c.stageName,
    '行业', c.brandIndustryName ?? c.industryName,
    '规模', c.brandScaleName ?? c.scaleName,
  );
  const out = [`${n}. ${bits}`];
  if (extra) out.push(`   ${extra}`);
  // ⚠️ 链接之前没输出 —— 平台给了 encryptJobId/securityId，
  //   没有它 agent 拿到列表也定位不到岗位详情（调不了 view_job_detail）
  const jobId = String(c.encryptJobId ?? '');
  if (jobId) {
    out.push(`   链接 ${jobLinkShort({ jobId })}`);
  }
  return out.join('\n');
}

/** 面试专属的额外信息（时间 / 地点 / 状态） */
function interviewExtra(c: any): string {
  return fields(
    '面试时间', c.appointmentTime,
    '面试地点', c.interviewAddress,
    '状态', c.statusDesc,
    'HR', c.bossName,
    '身份', c.bossTitle,
    // ⚠️ **线上/线下的判据不是 isVideo**（实测四条面试的 isVideo 全是 0）——
    //   真正的判据是 videoInterview=1 / meetingType=1，平台直接给
    //   meetingTypeDesc（「腾讯会议」/「线下面试」）。
    //   之前判不出形式 → agent 无法判断要不要入会、要不要请假（求职最要紧的字段）。
    '形式', c.meetingTypeDesc || (c.videoInterview ? '视频面试' : ''),
  );
}

export const viewProgress: ToolDef<ProgressArgs> = {
  name: 'view_progress',
  label: '看我的进展',
  description:
    '看求职进展：面试安排、已投递的岗位、沟通过的公司、收藏的职位。' +
    '用户问「我投得怎么样了」「有没有面试」「最近约了几家」时用这个。' +
    '★ 面试一栏带面试时间和地点 —— 那是求职进展最硬的信号。',
  parameters: {
    type: 'object',
    properties: {
      看: {
        type: 'string',
        enum: ['全部', '面试', '已投递', '沟通过', '收藏'],
        description: '看哪一块，默认「全部」',
      },
      最多几条: { type: 'number', description: '每块最多返回几条，默认 10' },
    },
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const client = await createBrowserClient();
    const limit = Math.max(1, Number(args.最多几条 ?? 10));
    const what = args.看 ?? '全部';
    // ⚠️ 非法枚举**不能静默返回空串**（实测：看='不存在的分类' → 0 字符、
    //   isError=false，模型完全不知道发生了什么）。这里明确报出来并列出合法值。
    const 合法 = ['全部', '面试', '已投递', '沟通过', '收藏'];
    if (!合法.includes(what)) {
      return `「看」只能是：${合法.join(' / ')}（收到的是「${what}」）。`;
    }
    const lines: string[] = [];

    /* ── 面试 ── */
    if (what === '全部' || what === '面试') {
      ctx.status('读面试记录…');
      const r = await callApi(client, '/wapi/zpinterview/geek/interview/list', { page: '1' });
      if (!r.ok) {
        lines.push(r.msg, '');
      } else {
        const list = r.data?.zpData?.interviewList ?? [];
        if (Array.isArray(list) && list.length) {
          lines.push(`面试（${list.length} 条）：`, '');
          list.slice(0, limit).forEach((c: any, i: number) =>
            lines.push(line(c, i + 1, interviewExtra(c))),
          );
          lines.push('');
        } else {
          lines.push('面试：暂无记录。', '');
        }
      }
    }

    /* ── 已投递 ── */
    if (what === '全部' || what === '已投递') {
      ctx.status('读投递记录…');
      const r = await callApi(client, '/wapi/zprelation/resume/geekDeliverList', { page: '1' });
      if (!r.ok) {
        lines.push(r.msg, '');
      } else {
        // ⚠️ 顶层是 **cardList**（不是 list）
        const list = r.data?.zpData?.cardList ?? [];
        if (Array.isArray(list) && list.length) {
          lines.push(`已投递（${r.data?.zpData?.totalCount ?? list.length} 条）：`, '');
          list.slice(0, limit).forEach((c: any, i: number) => {
            const extra = fields('HR', c.bossName, '时间', c.actionDateDesc);
            lines.push(line(c, i + 1, extra));
          });
          lines.push('');
        } else {
          lines.push('已投递：暂无记录。', '');
        }
      }
    }

    /* ── 沟通过 / 收藏 ── */
    if (what === '全部' || what === '沟通过') {
      ctx.status('读沟通过的岗位…');
      // ★ 沟通过与收藏**用的是同一个接口**，靠 tag 分开（2026-11-22 抓包实测）：
      //     沟通过 tab=1 → geekGetJob?page=1&tag=5&isActive=true
      //     感兴趣 tab=4 → geekGetJob?page=1&tag=4&isActive=true
      //   「沟通过」和「看推荐岗位」也是同一个接口 —— 平台就是这么设计的。
      //
      // ⚠️ **isActive=true 不能少** —— 少了会多返回已下线的岗位
      //    （实测 tag=4：带 isActive 是 1 条，不带是 3 条）。
      const r = await callApi(client, '/wapi/zprelation/interaction/geekGetJob', {
        page: '1', tag: '5', isActive: 'true',
      });
      if (!r.ok) {
        lines.push(r.msg, '');
      } else {
        const res = r.data;
        const list = res?.zpData?.cardList;
        if (Array.isArray(list) && list.length) {
          lines.push(`沟通过（${res?.zpData?.totalCount ?? list.length} 条）：`, '');
          list.slice(0, limit).forEach((c: any, i: number) => {
            const extra = fields('HR', c.bossName, '时间', c.actionDateDesc);
            lines.push(line(c, i + 1, extra));
          });
          lines.push('');
        } else {
          lines.push('沟通过：暂无记录。', '');
        }
      }
    }

    /* ── 收藏（tag=4）── */
    // ⚠️ 原来「全部」时**只取 tag=5 却把标题打成「全部（401 条）」**，
    //    而且收藏从来没进过「全部」。现在分成两段，标题各自正确。
    if (what === '全部' || what === '收藏') {
      ctx.status('读收藏…');
      const r = await callApi(client, '/wapi/zprelation/interaction/geekGetJob', {
        page: '1', tag: '4', isActive: 'true',
      });
      if (!r.ok) {
        lines.push(r.msg, '');
      } else {
        const res = r.data;
        const list = res?.zpData?.cardList;
        if (Array.isArray(list) && list.length) {
          lines.push(`收藏（${res?.zpData?.totalCount ?? list.length} 条）：`, '');
          list.slice(0, limit).forEach((c: any, i: number) => {
            const extra = fields('HR', c.bossName, '时间', c.actionDateDesc);
            lines.push(line(c, i + 1, extra));
          });
          lines.push('');
        } else {
          lines.push('收藏：暂无记录。', '');
        }
      }
    }

    return trim(lines.join('\n'));
  },
};
