/**
 * 「选定对话框」—— 打开一个聊天框，把它设为**当前对话框**。
 *
 * ★★ 之后的「写招呼语」「发消息」「发附件简历」都针对这个对话框，
 *   不再各自带岗位定位参数 —— 定位是这里的事，一次选定，处处可用。
 *   （这正是 zhipin 自己的交互模型：进入一个对话框，之后一切都在这个框里。）
 *
 * ★ **不区分「立即沟通」还是「继续沟通」** —— 有按钮就点，直接跳转。
 *   点完返回**最近的聊天记录**：如果用户自己开了自动招呼语，
 *   平台自动发的那条就作为聊天记录返回 —— 发没发、发了什么，记录里有数，
 *   这个工具不做解读、不替用户决定下一步。
 */
import { createBrowserClient } from '../../../api/browser-client.js';
import type { BossClient } from '../../../api/client.js';
import { CHAT_URL } from '../../../api/constants.js';
import { openJobPage } from '../../../api/greet.js';
import { enrichSessions, listMessages, listSessions, type ChatSession } from '../../../api/messages.js';
import { runPageFn, runPageFnFull, closeTabs, closeTabsOpenedSince, tabIdsSnapshot } from '../../../api/page-transport.js';
import { sleep } from '../../../api/util.js';
import { fields, jobLinkShort, trim } from '../format.js';
import type { ToolDef, ToolContext } from '../types.js';
import { readJobDetail, resolveJob } from './detail.js';

/** 当前对话框的上下文 —— 存在 ctx.state.currentChat，后续工具从这里拿 */
export interface CurrentChat {
  /** 聊天界面所在的标签页（没聊过的岗位 = 详情页 tab，点击后聊天界面出现在同一个 tab） */
  tabId: number | null;
  /** 聊天界面形态：chat = 聊天页；greet = 打招呼弹窗 */
  surface: 'chat' | 'greet';
  jobName: string;
  company: string;
  hrName: string;
  salary: string;
  jobId: string;
  /** 岗位详情页链接 —— 会话与岗位一一对应，从会话数据能拼出来 */
  jobLink: string;
  jd: string;
  alreadyTalked: boolean;
  /** 会话 key（能从会话列表匹配到时才有） */
  sessionKey?: string;
  /** ★ 对方最近说的话（**只要人工发言，不要平台卡片**）——
   *  「写消息」要用它判断这是「打招呼」还是「回复对方」，没有它只能瞎猜 */
}

/** 轮询等聊天界面就绪（等状态，不等时长）：聊天页输入框可见，或打招呼弹窗开着 */
async function waitChatSurface(
  tabId: number,
  budgetMs = 20_000,
): Promise<{ surface: 'chat' | 'greet' | null; convName: string; messages: string[] }> {
  const deadline = Date.now() + budgetMs;
  let convName = '';
  let messages: string[] = [];
  for (;;) {
    const cs: any = await runPageFn('chat', { mode: 'state' }, { tabId, keep: true, timeoutMs: 10_000 }).catch(() => null);
    if (cs?.boxVisible) return { surface: 'chat', convName: String(cs.convName ?? ''), messages: cs.messages ?? [] };
    const gs: any = await runPageFn('greet', { mode: 'state' }, { tabId, keep: true, timeoutMs: 10_000 }).catch(() => null);
    if (gs?.dialogOpen && gs?.hasSend) return { surface: 'greet', convName: '', messages: [] };
    convName = String(cs?.convName ?? '') || convName;
    messages = Array.isArray(cs?.messages) ? cs.messages : messages;
    if (Date.now() >= deadline) return { surface: null, convName, messages };
    await sleep(600);
  }
}

/** 从会话列表里找这个岗位对应的会话（按岗位名 + HR 名，greet 的 verify 同款思路） */
async function findSession(
  client: BossClient,
  jobName: string,
  hrName: string,
): Promise<ChatSession | null> {
  const sessions = await listSessions(client, { labelId: 0, enrich: 'none' }).catch(() => []);
  const cands = sessions.filter(
    (s) => jobName && s.jobName && (s.jobName.includes(jobName) || jobName.includes(s.jobName)),
  );
  if (cands.length === 1) return cands[0]!;
  if (hrName) {
    const byName = cands.find((s) => s.name === hrName);
    if (byName) return byName;
  }
  return cands[0] ?? null;
}

/** 拉最近的聊天记录（服务端为准；拉不到返回空） */
async function recentMessages(
  client: BossClient,
  session: ChatSession | null,
  limit = 10,
): Promise<{ who: string; time: string; text: string }[]> {
  if (!session) return [];
  try {
    const msgs = await listMessages(client, session, { limit });
    // ⚠️ listMessages 返回的是**新→旧**（服务端倒序）—— 这里统一成**旧→新**
    //   （跟 read_chat 一致，像聊天窗口从上往下看）
    return msgs.reverse().map((m) => ({
      who: m.from === 'me' ? '我' : m.from === 'peer' ? 'HR' : '系统',
      time: m.time ? new Date(m.time).toLocaleString('zh-CN', { hour12: false }) : '',
      text: String(m.text ?? '').trim(),
    }));
  } catch {
    return [];
  }
}

/** relationType → 平台语义（与 chat.ts 的 RELATION 同一套口径） */
const RELATION_LABEL: Record<number, string> = {
  1: '新招呼', 2: '仅沟通', 3: '有交换', 4: '有面试', 5: '不感兴趣',
};

export interface SelectChatArgs {
  /** 岗位详情页链接（搜索/评估/看聊天记录的返回里都有） */
  岗位链接?: string;
  /** 已有会话的 key（「看会话列表」的返回里有）—— 对已有会话用这个最直接 */
  会话key?: string;
}

export const selectChat: ToolDef<SelectChatArgs> = {
  name: 'select_chat',
  label: '选定对话框',
  description:
    '打开一个聊天框并把它设为**当前对话框** —— 之后的「写招呼语」「发消息」「发附件简历」都针对它，' +
    '不再需要传岗位信息。返回岗位/HR 信息和**最近的聊天记录**' +
    '（如果平台开了自动招呼语，点进去时自动发的那条就在记录里）。' +
    '定位方式（二选一）：已有会话传「会话key」；还没聊过的岗位传「岗位链接」—— ' +
    '没聊过的会点「立即沟通」建立会话（**只建立、不发消息**）。' +
    '★ 想发消息或发简历，先选定对话框。',
  parameters: {
    type: 'object',
    properties: {
      岗位链接: { type: 'string', description: '岗位详情页链接（从「搜索岗位」「评估岗位匹配度」「看聊天记录」的返回里拿）' },
      会话key: { type: 'string', description: '已有会话的 key（「看会话列表」的返回里有）' },
    },
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const client = await createBrowserClient();
    const lines: string[] = [];
    const tabsBefore = await tabIdsSnapshot();
    let myTabs: number[] = [];

    /* ── 路径 A：已有会话 ── */
    if (args.会话key) {
      ctx.status('找会话…');
      const sessions = await listSessions(client, { labelId: 0, enrich: 'none' });
      const session = sessions.find((s) => s.key === args.会话key);
      if (!session) {
        const avail = sessions.slice(0, 10).map((s) => s.key);
        return `找不到会话 key=${args.会话key}。可用 key 示例：${avail.join(' / ')}`;
      }

      ctx.status(`打开 ${session.name ?? '?'} 的会话…`);
      // ★ **用 friendId 直跳聊天页** —— 不要按名字点会话列表！
      //   实测（2026-11-23）：账号里有多个同名「张女士」，clickText 点的是
      //   第一个匹配的行 → 打开的是另一个人的会话（职位都对不上）。
      //   而「会话key」本身就是 friendId，`/web/geek/chat?id={friendId}`
      //   能精确打开那个会话（实测页面消息与服务端记录一致）。
      const chatUrl = `${CHAT_URL}?id=${session.key}`;
      const opened = await runPageFnFull(
        'chat',
        { mode: 'state' },
        { url: chatUrl, own: true, keep: true, timeoutMs: 30_000, waitMs: 3500 },
      );
      const tabId = opened.tabId;
      if (tabId) myTabs.push(tabId);
      const st: any = opened.data ?? {};
      if (!st?.boxVisible) {
        return `聊天页开了但输入框不可见（会话可能没打开）。没有选定 —— 重试一次。`;
      }
      // 核对（防串会话）：会话头名字必须对得上
      const convName = String(st.convName ?? '');
      if (session.name && convName && !convName.includes(session.name) && !session.name.includes(convName)) {
        await closeTabs(myTabs).catch(() => {});
        return (
          `打开的会话头显示「${convName}」，和目标「${session.name}」对不上 —— 没有选定。` +
          '这种情况说明会话数据有异常，别硬发。'
        );
      }

      // ★ 会话与岗位一一对应：raw 里普遍带 encryptJobId + securityId（实测 30/30）
      //   ⚠️ 但 enrich:'none' 的列表项**没有**这两个字段（也没有 relationType）——
      //   必须先补一次详情（1 次请求），否则拼出的是 job_detail/.html 废链接
      //   （实测 2026-11-23 被抓过）。
      await enrichSessions(client, [session], [session.key]).catch(() => {});
      //   → 拼出岗位链接存进上下文，「看聊天记录 → 看岗位详情 → 写招呼语」才能串起来。
      const jobLinkStr = jobLinkShort({ jobId: String((session.raw as any)?.encryptJobId ?? '') });
      const chat: CurrentChat = {
        tabId,
        surface: 'chat',
        jobName: String((session.raw as any)?.jobName ?? session.jobName ?? ''),
        company: String(session.brandName ?? ''),
        hrName: String(session.name ?? ''),
        salary: String((session.raw as any)?.jobSalary ?? (session.raw as any)?.salaryDesc ?? ''),
        jobId: String((session.raw as any)?.encryptJobId ?? ''),
        jobLink: jobLinkStr,
        jd: '',
        alreadyTalked: true,
        sessionKey: session.key,
      };
      ctx.state.currentChat = chat;
      ctx.state.currentChatTabs = myTabs;

      const msgs = await recentMessages(client, session);
      ctx.state.currentChat = chat;
      lines.push(`✅ 已选定对话框：${fields('HR', chat.hrName, '公司', chat.company, '岗位', chat.jobName)}`);
      if (jobLinkStr) lines.push(`岗位链接 ${jobLinkStr}`);
      // 关系阶段（平台语义，不写「谁发起」的归因 —— relationType 会随交互翻转）
      const rel = Number((session.raw as any)?.relationType ?? 0);
      const 关系 =
        rel === 1
          ? '新招呼 —— 对方最近打来的招呼（relationType=1；回复后平台会把它变成 2）'
          : rel === 2
            ? '仅沟通 —— 已建立对话、未交换简历（relationType=2；不区分谁先发起，看聊天记录的逐条消息可知）'
            : rel === 3
              ? '有交换 —— 附件简历已发送（relationType=3）'
              : rel
                ? `关系阶段：${RELATION_LABEL[rel] ?? rel}（relationType=${rel}）`
                : '';
      if (关系) lines.push(`关系阶段 ${关系}`);
      lines.push('');
      lines.push(`—— 最近的聊天记录（${msgs.length} 条）——`);
      if (msgs.length) {
        for (const m of msgs) lines.push(`${m.who}（${m.time}）：${m.text}`);
      } else {
        lines.push('（服务端没拉到记录 —— 会话可能是刚建立的）');
      }
      lines.push('');
      lines.push('之后的「写招呼语」「发消息」「发附件简历」都针对这个对话框。');
      return trim(lines.join('\n'));
    }

    /* ── 路径 B：岗位 ── */
    if (args.岗位链接) {
      const { job, reason } = await resolveJob(args, ctx);
      if (!job) return reason;

      ctx.status('看这个岗位聊过没有…');
      const detail = await readJobDetail(job, ctx);
      const jobName = detail.name || job.name;

      // 匹配依据提示（按名字找的可能是同名岗）
      const 依据 = String((ctx.state?.jobMatch as any)?.依据 ?? '');

      let tabId: number | null = null;
      let surface: 'chat' | 'greet';
      let alreadyTalked = detail.alreadyTalked;
      /** ★ 本次调用是否**新建**了会话（与「之前就聊过」是两个量，2026-11-23 测试组 D 实测抓出） */
      let 本次新建会话 = false;

      try {
        if (alreadyTalked && detail.redirectUrl) {
          // 已聊过 → 直接进它的聊天页
          ctx.status('进入聊天页…');
          const chatUrl = new URL(detail.redirectUrl, 'https://www.zhipin.com').toString();
          const opened = await runPageFnFull(
            'chat',
            { mode: 'state' },
            { url: chatUrl, own: true, keep: true, timeoutMs: 30_000, waitMs: 2500 },
          );
          tabId = opened.tabId;
          surface = 'chat';
          if (tabId) myTabs.push(tabId);
          const st: any = opened.data ?? {};
          if (!st?.boxVisible) {
            return `聊天页开了但输入框不可见（会话可能没打开）。没有选定 —— 重试一次，或用「看会话列表」的会话 key 定位。`;
          }
        } else {
          // 没聊过（或读不到 redirect-url）→ 开岗位页、点「立即沟通」，等聊天界面出现
          ctx.status('打开岗位页、点「立即沟通」…');
          const page = await openJobPage(job);
          tabId = page.tabId;
          if (tabId) myTabs.push(tabId);

          // 等按钮出现再点（页面加载完 ≠ 按钮画好了 —— greet 链路验证过的行为）
          const btnDeadline = Date.now() + 12_000;
          let clicked: any = null;
          for (;;) {
            clicked = await runPageFn('detail', { mode: 'chat-click' }, { tabId: tabId!, keep: true }).catch(() => null);
            if (clicked?.ok) break;
            if (Date.now() >= btnDeadline) {
              return `页面上找不到「立即沟通」按钮（${clicked?.step ?? '?'}）。没有选定。`;
            }
            await sleep(1000);
          }
          // ★ 点击本身可能建立会话；如果平台开了自动招呼语，此刻平台可能已经把固定语发出去了
          //   —— 不在这里解读，往下拉聊天记录时它自然会出现。
          const waited = await waitChatSurface(tabId!);
          if (!waited.surface) {
            return (
              '点了「立即沟通」，但聊天界面一直没就绪（弹窗和聊天页都没等到）。' +
              '没有选定 —— 网络慢就重试；反复失败说明这个岗位的沟通入口有问题。'
            );
          }
          surface = waited.surface;
          // ⚠️⚠️ **这里不能改 alreadyTalked** ——
          //   「落到聊天页」≠「之前就聊过」：点「立即沟通」之后平台会把页面
          //   **导航到聊天页**（不是弹窗），这是**本次建立会话**的表现。
          //   「之前是否聊过」只由详情页的按钮文案决定（立即沟通=没聊过 / 继续沟通=聊过）。
          //   之前这里设了 alreadyTalked=true → 输出打「之前就聊过」，
          //   而实际一条都没发（2026-11-23 独立测试组 D 实测抓出，附完整证据链）。
          //
          //   两个量必须分开：
          //     alreadyTalked —— 之前是否聊过（决定要不要走「立即沟通」）
          //     本次建立会话   —— 下面用「本次新建的会话」单独表达
          本次新建会话 = true;
        }

        // 找对应会话（拉聊天记录用；刚建立的会话也可能已经在列表里）
        ctx.status('拉最近的聊天记录…');
        const session = await findSession(client, jobName, detail.bossName);
        const msgs = await recentMessages(client, session);
        if (!session && surface === 'chat' && tabId) {
          // 服务端找不到会话 → 退回页面上读的那几条
          const cs: any = await runPageFn('chat', { mode: 'state' }, { tabId, keep: true, timeoutMs: 10_000 }).catch(() => null);
          if (Array.isArray(cs?.messages) && cs.messages.length) {
            cs.messages.forEach((t: string) => msgs.push({ who: '?', time: '', text: String(t) }));
          }
        }

        const chat: CurrentChat = {
          tabId,
          surface,
          jobName,
          company: detail.companyName,
          hrName: detail.bossName,
          salary: detail.salary,
          jobId: job.jobId,
          jobLink: jobLinkShort(job),
          jd: detail.jd,
          alreadyTalked,
          ...(session ? { sessionKey: session.key } : {}),
        };
        ctx.state.currentChat = chat;
        // 自己开的 tab 记下来 —— 交给后续工具用（发完消息再收），这里不关
        ctx.state.currentChatTabs = myTabs;

        lines.push(`✅ 已选定对话框：${fields('岗位', jobName, '公司', chat.company, 'HR', chat.hrName || '?')}`);
        lines.push(`岗位链接 ${jobLinkShort(job)}`);
        if (依据 && 依据 !== '岗位链接') {
          lines.push(`（这个岗位是按${依据}找到的 —— 确认一下是不是你要的那个）`);
        }
        // ★ **两个量分开表述**（2026-11-23 测试组 D 实测抓出的错标）：
        //   「之前就聊过」只在**真的**聊过时出现（按钮=继续沟通）；
        //   本次新建的会话要明说是**本次新建**，且强调一条消息都没发。
        if (alreadyTalked) {
          lines.push('（之前就聊过 —— 记录里能看到聊到哪了）');
        } else if (本次新建会话) {
          lines.push(
            '（之前没聊过 —— 本次已点「立即沟通」**新建**了这个会话，**一条消息都还没发**。' +
              '注意：新建会话时平台会自动以对方名义发 [职位]/[文章] 卡片 —— ' +
              '那是平台行为，不代表对方跟你说过话）',
          );
        } else {
          lines.push('（之前没聊过 —— 本次没有发出任何消息）');
        }
        lines.push('');
        lines.push(`—— 最近的聊天记录（${msgs.length} 条）——`);
        if (msgs.length) {
          // ⚠️ 顺序与 read_chat 保持一致（旧→新，测试组 D 报的 P6）
          for (const m of msgs) {
            lines.push(`${m.who}${m.time ? `（${m.time}）` : ''}：${m.text}`);
          }
        } else {
          lines.push('（还没有聊天记录 —— 全新会话）');
        }
        lines.push('');
        lines.push('之后的「写招呼语」「发消息」「发附件简历」都针对这个对话框。');
        return trim(lines.join('\n'));
      } catch (e) {
        // 选定失败 → 自己开的页收掉，别泄漏
        await closeTabsOpenedSince(tabsBefore).catch(() => {});
        await closeTabs(myTabs).catch(() => {});
        return `选定对话框失败：${(e as Error).message}`;
      }
    }

    return '要选定哪个对话框？给「会话key」（已有会话）或「岗位链接」（岗位的聊天框）。';
  },
};

/** 给后续工具用的：拿当前对话框；没选定就返回错误文案 */
export function currentChat(ctx: ToolContext): { chat: CurrentChat | null; error: string } {
  const chat = ctx.state?.currentChat as CurrentChat | undefined;
  if (!chat?.tabId) {
    return { chat: null, error: '还没有选定对话框 —— 先调「选定对话框」（select_chat）。' };
  }
  return { chat, error: '' };
}
