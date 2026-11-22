/**
 * 「看会话列表」和「看聊天记录」—— 跟 HR 沟通这一侧。
 *
 * ★ 会话列表每行的**文字本身就是状态**（2026-11-21 实测）：
 *   「[已读]」                        → 对方回了、我没回 → **该回**
 *   「您正在与Boss X沟通」            → 已在沟通中
 *   「对方已同意，您的附件简历已发送」 → 简历已投递且对方接受 → 等回复
 *   「您的附件简历 X 已发送给Boss」   → 简历已发 → 等回复
 *   「面试时间已过」                  → 面试过期 → 该重新约
 *   「投了」                          → 我投递了 → 等
 *   「X的微信号：*****」              → 猎头要微信 → 人工
 *   一段普通文字                       → 对方在问什么 → **要拟稿**
 *
 * 把这些状态**解析成结构化字段**给模型，比把原文塞给它强得多 ——
 * 模型能直接按状态决定「该做什么」。
 */
import { createBrowserClient } from '../../../api/browser-client.js';
import type { ChatSession, ChatMessage } from '../../../api/messages.js';
import { listMessages, listSessions } from '../../../api/messages.js';
import { BossApiError } from '../../../api/client.js';

/**
 * 把「风控」和「普通错误」分开。
 *
 * ⚠️ **code=37 必须立刻返回** —— bridge 对 37 会走「安静期 + 重试」（90 秒 × 2 次），
 *    实测能卡 184 秒。agent 里一个工具堵三分钟是不可接受的。
 */
function errMsg(e: unknown): string {
  if (e instanceof BossApiError && e.code === 37) {
    return (
      '这个接口被 BOSS 风控了（code=37「您的环境存在异常」）。**不要重试** —— ' +
      '越试冷却越久。等 10 分钟以上再来，或者换个接口/页面。'
    );
  }
  return `出错了：${(e as Error).message}`;
}
import { fields, trim } from '../format.js';
import type { ToolDef } from '../types.js';

/** 会话行的状态语义 */
export interface ConvState {
  /** 归一化的状态 */
  状态: string;
  /** 状态判断依据 */
  依据?: string;
}

/**
 * relationType → 关系阶段（实测口径）
 *   1 新招呼 / 2 仅沟通 / 3 有交换 / 4 有面试 / 5 不感兴趣
 */
const RELATION: Record<number, string> = {
  1: '新招呼', 2: '仅沟通', 3: '有交换', 4: '有面试', 5: '不感兴趣',
};

/**
 * 推断会话状态。
 *
 * ⚠️ **不能用「消息页 DOM 上那行文案」做判据** —— 那些文案（如
 *    「您正在与Boss罗女士沟通」「对方已同意，您的附件简历已发送给对方」）
 *    **是前端根据 relationType 拼出来的，接口里根本没有**。
 *    实测：这类会话的 `lastMsg` 是 **null**。
 *
 * 所以状态由**接口字段**推断：relationType（关系阶段）+ unreadMsgCount（有没有新消息）
 * + lastMsg（真有内容时的最后一条）+ title（HR 头衔）。
 */
export function classifyConv(s: {
  lastMessage?: string;
  unread?: boolean;
  unreadCount?: number;
  relationType?: number;
}): ConvState {
  const t = String(s.lastMessage ?? '').trim();
  const unread = Number(s.unreadCount ?? 0) > 0 || !!s.unread;

  if (/微信号/.test(t)) return { 状态: '要微信', 依据: t.slice(0, 40) };
  if (/面试时间已过|面试已结束|面试取消/.test(t)) return { 状态: '面试过期', 依据: t.slice(0, 40) };
  if (/对方已同意.*简历已发送/.test(t)) return { 状态: '简历待确认', 依据: t.slice(0, 40) };
  if (/已发送给Boss|附件简历/.test(t)) return { 状态: '简历已发', 依据: t.slice(0, 40) };
  if (/您正在与Boss.*沟通/.test(t)) return { 状态: '沟通中', 依据: t.slice(0, 40) };
  if (/^投了$/.test(t)) return { 状态: '已投递', 依据: t };

  if (unread) return { 状态: '待回复', 依据: `${s.unreadCount || 1} 条未读` };
  if (/^\[已读\]/.test(t)) return { 状态: '待回复', 依据: '对方已读，但没看到我回' };

  const rel = s.relationType ? RELATION[s.relationType] : '';
  if (rel === '有面试') return { 状态: '有面试', 依据: '关系阶段=有面试' };
  if (rel === '有交换') return { 状态: '有交换', 依据: '关系阶段=有交换（简历已交换）' };
  if (rel === '新招呼') return { 状态: '新招呼', 依据: '关系阶段=新招呼' };
  if (rel === '仅沟通') return { 状态: '仅沟通', 依据: '关系阶段=仅沟通（没投过简历）' };
  if (rel === '不感兴趣') return { 状态: '不感兴趣', 依据: '' };
  return { 状态: '进行中' };
}

/** 会话 key → 能给人看的名字 */
function convTitle(s: ChatSession): string {
  const who = s.name || '(未命名)';
  const where = [s.brandName, s.jobName].filter(Boolean).join(' · ');
  return where ? `${who}（${where}）` : who;
}

export interface ConvListArgs {
  /** 分类 */
  分类?: '全部' | '未读' | '新招呼' | '仅沟通' | '有交换' | '有面试' | '不感兴趣';
  /** 按 HR 名字或公司过滤 */
  关键词?: string;
  /** 最多返回几条 */
  最多几个?: number;
}

const LABEL_IDS: Record<string, number> = {
  全部: 0, 未读: -2, 新招呼: 1, 仅沟通: 2, 有交换: 3, 有面试: 4, 不感兴趣: 5,
};

export const viewConversations: ToolDef<ConvListArgs> = {
  name: 'view_conversations',
  label: '看会话列表',
  description:
    '看和 HR 的会话列表（用户问「谁找我聊了」「有没有没回的」「最近谁联系我了」时用）。' +
    '每条给出：HR 名字、公司、职位、状态（待回复/沟通中/简历已发/面试过期/要微信…）、最后一条消息和时间。' +
    '**状态是解析好的** —— 「待回复」意味着对方在等你，先处理这些。',
  parameters: {
    type: 'object',
    properties: {
      分类: {
        type: 'string',
        enum: ['全部', '未读', '新招呼', '仅沟通', '有交换', '有面试', '不感兴趣'],
        description: '分类，默认「全部」',
      },
      关键词: { type: 'string', description: '按 HR 名字或公司过滤' },
      最多几个: { type: 'number', description: '最多返回几条，默认 20' },
    },
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const client = await createBrowserClient();
    const labelId = LABEL_IDS[args.分类 ?? '全部'] ?? 0;
    const limit = Math.max(1, Number(args.最多几个 ?? 20));

    ctx.status(`读会话列表（${args.分类 ?? '全部'}）…`);
    let sessions: ChatSession[];
    try {
      sessions = await listSessions(client, { labelId, enrich: 'all' });
    } catch (e) {
      return errMsg(e);
    }
    const kw = String(args.关键词 ?? '').trim();

    const filtered = kw
      ? sessions.filter((s) =>
          [s.name, s.brandName, s.jobName, s.lastMessage].some((v) => String(v ?? '').includes(kw)),
        )
      : sessions;

    if (!filtered.length) {
      return kw ? `没有匹配「${kw}」的会话。` : `「${args.分类 ?? '全部'}」里没有会话。`;
    }

    const lines: string[] = [];
    let pending = 0;
    filtered.slice(0, limit).forEach((s, i) => {
      const st = classifyConv({
        lastMessage: s.lastMessage,
        unread: s.unread,
        unreadCount: s.unreadCount,
        // relationType 只在原始数据里（ChatSession 接口没暴露这个字段）
        relationType: Number(s.raw?.relationType ?? 0) || undefined,
      });
      if (st.状态 === '待回复') pending++;
      lines.push(`${i + 1}. ${convTitle(s)}`);
      lines.push(`   状态 ${st.状态}${st.依据 ? `（${st.依据}）` : ''}`);
      // lastMsg 有时是 null（服务端没给），这时只能靠状态 + 时间
      const last = String(s.lastMessage ?? '').trim().slice(0, 60);
      const at = s.lastMessageAt ? new Date(s.lastMessageAt).toLocaleString('zh-CN') : '';
      lines.push(`   ${fields('最后消息', last, '时间', at)}`);
      lines.push(`   key ${s.key}`);
      lines.push('');
    });
    if (filtered.length > limit) lines.push(`（还有 ${filtered.length - limit} 条没显示，要更多就调「最多几个」）`);
    if (pending) lines.push(`★ 其中 ${pending} 条状态是「待回复」—— 优先处理这些。`);
    lines.push('（有些会话服务端没给最后一条消息 —— 要看内容就调「看聊天记录」，传上面的 key）');

    return trim(lines.join('\n'));
  },
};

export interface ReadChatArgs {
  /** 会话 key（从「看会话列表」的返回里拿） */
  会话key: string;
  最多几条?: number;
}

export const readChat: ToolDef<ReadChatArgs> = {
  name: 'read_chat',
  label: '看聊天记录',
  description:
    '看某个会话的完整聊天记录（要回复之前必须先看 —— 你得知道对方说了什么）。' +
    '返回每条消息的时间、发送方（我/HR）和原文。',
  parameters: {
    type: 'object',
    properties: {
      会话key: { type: 'string', description: '会话 key，取自「看会话列表」的返回' },
      最多几条: { type: 'number', description: '最多返回几条，默认 50' },
    },
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const client = await createBrowserClient();
    const limit = Math.max(1, Number(args.最多几条 ?? 50));

    ctx.status('读聊天记录…');
    let sessions: ChatSession[];
    try {
      sessions = await listSessions(client, { labelId: 0, enrich: 'none' });
    } catch (e) {
      return errMsg(e);
    }
    const session = sessions.find((s) => s.key === args.会话key);
    if (!session) {
      const avail = sessions.slice(0, 10).map((s) => s.key);
      return `找不到会话 key=${args.会话key}。可用 key 示例：${avail.join(' / ')}`;
    }

    let msgs: ChatMessage[];
    try {
      msgs = await listMessages(client, session, { limit });
    } catch (e) {
      return errMsg(e);
    }
    if (!msgs.length) return `会话「${convTitle(session)}」里没有消息。`;

    const lines: string[] = [`会话 ${convTitle(session)}（${msgs.length} 条）：`, ''];
    for (const m of msgs) {
      const who = m.from === 'me' ? '我' : m.from === 'peer' ? 'HR' : '系统';
      const at = m.time ? new Date(m.time).toLocaleString('zh-CN') : '';
      lines.push(`${who}（${at}）：${String(m.text ?? '').trim()}`);
    }
    return trim(lines.join('\n'));
  },
};
