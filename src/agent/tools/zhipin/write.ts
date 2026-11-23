/**
 * 「写招呼语」—— 给一个岗位写一条开场白。
 *
 * ★★ **这个工具只生成文案** —— 不判断匹配度、不发送任何东西。
 *   匹配度是「评估岗位匹配度」的事；发送是「发消息」的事。
 *   各司其职：写的人只管写，发的人只管发。
 *
 * 复用了 greet 链路的底层：
 *   · `readMyProfile` —— 读用户在 zhipin 上的在线简历（用户自己写好的那版）
 *   · `composeGreeting` —— 大模型只写文案的轻调用（match.ts）
 */
import { loadLlmConfig, llmMissingHint } from '../../../api/llm.js';
import type { Job } from '../../../api/jobs.js';
import { composeGreeting } from '../../../api/match.js';
import { readMyProfile } from '../../../api/resume.js';
import { fields, trim } from '../format.js';
import type { ToolDef } from '../types.js';
import { emptyJob, parseLink, readJobDetail } from './detail.js';

export interface WriteGreetingArgs {
  /** 想让文案侧重什么（比如「强调我有 MCP 实战」），不填就自由发挥 */
  侧重要点?: string;
  /** 换一版措辞（同一个岗位再写一次） */
  换一版?: boolean;
}

/**
 * 拼给大模型的「我的简历」。
 *
 * ⚠️ **优先用「个人优势」** —— 那是判断匹配度、写开场白最有用的一块。
 *    取不到就**如实说明**，并退而用其它块（工作经历、项目经历…）——
 *    但要告诉用户「个人优势这一块没读到」，不能悄悄换个输入源。
 */
export function buildProfileText(blocks: { title: string; text: string }[]): {
  text: string;
  用的是哪几块: string[];
  缺个人优势: boolean;
} {
  const adv = blocks.filter((b) => b.title === '个人优势');
  if (adv.length) {
    return {
      text: adv.map((b) => `【${b.title}】${b.text}`).join('\n'),
      用的是哪几块: adv.map((b) => b.title),
      缺个人优势: false,
    };
  }
  const others = blocks.filter((b) => b.text && b.text.trim());
  return {
    text: others.map((b) => `【${b.title}】${b.text}`).join('\n') || '（简历没读到内容）',
    用的是哪几块: others.map((b) => b.title),
    缺个人优势: true,
  };
}

export const writeGreeting: ToolDef<WriteGreetingArgs> = {
  name: 'write_greeting',
  label: '写招呼语',
  description:
    '为一个岗位写一句发给 HR 的**打招呼第一句话**（草稿，**不会发送**）。' +
    '★ **只在初次跟 HR 打招呼时用** —— 对方还没开口，你主动发出第一条消息。' +
    '**不能用于回复 HR 的消息。**' +
    '**只写文案 —— 不判断匹配度、不发送任何东西。** 匹配度用「评估岗位匹配度」；' +
    '发送用「发消息」（那一步不可逆，先把草稿给用户看、点头再发）。' +
    '需要先用「选定对话框」选好对话（JD 从那里来）。' +
    '想换一版措辞就再调一次，也可以用「侧重要点」指定写法。',
  parameters: {
    type: 'object',
    properties: {
      侧重要点: { type: 'string', description: '想让文案侧重什么（比如「强调我有 MCP 实战」「先回答她问的在职状态」），不填就自由发挥' },
      换一版: { type: 'boolean', description: '对当前岗位重新写一版措辞（默认否）' },
    },
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    /* ── ① 当前对话框 —— 岗位信息从这来 ── */
    const chat = ctx.state?.currentChat as
      | {
          jobName: string;
          company: string;
          hrName: string;
          salary?: string;
          jobId: string;
          jd: string;
          jobLink?: string;
        }
      | undefined;
    if (!chat) {
      return '还没有选定对话框 —— 先调「选定对话框」（select_chat），写招呼语要知道岗位和上下文。';
    }

    /* ── ② JD ──
     * 岗位链接路径的 select 会把 JD 读回来；**会话key 路径不带 JD**（会话列表接口
     * 没有 JD 字段）—— 那就**按需自己读一次详情**（jobLink 在上下文里）。
     * ⚠️ 不这么做的话，会话路径写出来的招呼语只能靠岗位名猜，对口性明显差
     *   （2026-11-23 测试组 D 实测发现并指出）。
     */
    let jd = chat.jd ?? '';
    if (!jd && chat.jobLink) {
      ctx.status('读岗位 JD…');
      const p = parseLink(chat.jobLink);
      if (p.jobId) {
        const detail = await readJobDetail(emptyJob(p.jobId, p.securityId, p.lid, chat.company), ctx);
        jd = detail.jd;
        if (jd) ctx.state.currentChat = { ...ctx.state.currentChat, jd } as any;
      }
    }

    /* ── ③ 我的简历 ── */
    ctx.status('读我的在线简历…');
    let profile;
    try {
      profile = await readMyProfile({ summaryMode: 'none' });
    } catch (e) {
      return `读简历失败：${(e as Error).message}\n没有简历就没法写开场白。`;
    }
    const prof = buildProfileText(profile.blocks);

    /* ── ④ 大模型写文案（**只写，不判断**）── */
    const cfg = loadLlmConfig();
    if (!cfg) return llmMissingHint();

    ctx.status('写招呼语…');
    // ★ JD 是「选定对话框」时从详情页读到的 —— 真公司名、真实薪资、JD 全文
    const payload: Job & { jd: string } = {
      jobId: chat.jobId,
      securityId: '',
      lid: '',
      name: chat.jobName,
      salary: String((chat as any).salary ?? ''),
      experience: '',
      degree: '',
      company: chat.company,
      city: '',
      district: '',
      scale: '',
      stage: '',
      industry: '',
      bossName: chat.hrName,
      bossId: '',
      bossTitle: '',
      tags: [],
      welfare: [],
      source: 'search',
      jd,
    };

    let greeting: string;
    try {
      // ★ 「换一版」要**真的换**（2026-11-23 测试组 D 指出这是死参数）：
      //   之前只是声明了参数，handler 从没读过 → 两次调用的差异全靠模型温度 0.4
      //   的随机性，连调三次不保证都不同。
      //   现在：换一版 → 换侧重点（换个角度切入）+ 明确要求别复用上次的说法。
      const focus = args.换一版
        ? `${args.侧重要点 ? args.侧重要点 + '；' : ''}换一个和上次不同的切入角度，别复用常见的开场说法`
        : args.侧重要点;
      // 只写招呼语（首次主动发消息用）；回复场景不用这个工具
      greeting = await composeGreeting(cfg, prof.text, payload, {
        focus,
      });
    } catch (e) {
      return `写招呼语时出错了：${(e as Error).message}`;
    }
    if (!greeting) return '大模型没给出文案（可能是调用失败），再试一次。';

    /* ── ④ 输出 ── */
    const lines: string[] = [];
    lines.push(
      fields(
        '岗位', payload.name,
        '薪资', payload.salary,
        '公司', payload.company,
        'HR', payload.bossName,
      ),
    );
    if (prof.缺个人优势) {
      lines.push(
        `⚠️ 你的简历里没读到「个人优势」这一块 —— ` +
          `这次用的是${prof.用的是哪几块.length ? `「${prof.用的是哪几块.join('、')}」` : '空'}。`,
      );
    }
    if (!jd) {
      lines.push(
        '⚠️ 这个对话框没读到岗位的 JD（会话路径不自带 JD，且详情页读取失败）—— ' +
          '文案按岗位名和你简历的交集写，可能不如有 JD 时准。',
      );
    }

    lines.push('');
    lines.push('★ 招呼语草稿（**还没发出去**）：');
    lines.push(greeting);

    return trim(lines.join('\n'));
  },
};
