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
import { ensureMyUid, enrichSessions, listMessages, listSessions } from '../../../api/messages.js';
import { jobLinkShort } from '../format.js';
import { BossApiError } from '../../../api/client.js';

/**
 * 把「风控」和「普通错误」分开。
 *
 * ⚠️ **code=37 必须立刻返回** —— bridge 对 37 会走「安静期 + 重试」（90 秒 × 2 次），
 *    实测能卡 184 秒。agent 里一个工具堵三分钟是不可接受的。
 */
function errMsg(e: unknown): string {
  // ⚠️ code=36 = 接口被限流（2026-11-23 测试组 C 实测：连续读会话后
  //   全局 code=36，轮询 20+ 分钟没恢复）—— 和 code=37 一样**不能重试**。
  if (e instanceof BossApiError && e.code === 36) {
    return (
      '这个接口被 zhipin 限流了（code=36，请求太密）。' +
      '**不要重试** —— 等几分钟再来，或者先做点不需要调接口的事。'
    );
  }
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
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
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

    // ⚠️ **「未读」要自己过滤** —— 服务端**忽略** labelId=-2（实测：544 条会话
    //   「未读」与「全部」的 key 集合逐字相同）。这里用 unreadMsgCount 兜底。
    const 只看未读 = args.分类 === '未读';
    let filtered = sessions.filter((s) => {
      if (只看未读 && Number(s.unreadCount ?? 0) <= 0) return false;
      if (!kw) return true;
      return [s.name, s.brandName, s.jobName, s.lastMessage].some((v) =>
        String(v ?? '').includes(kw),
      );
    });

    if (!filtered.length) {
      return kw ? `没有匹配「${kw}」的会话。` : `「${args.分类 ?? '全部'}」里没有会话。`;
    }

    const lines: string[] = [];
    let pending = 0;
    // ★ 判断「最后一条消息是谁发的」要用我的 uid 跟 lastMessageInfo.fromId 比对 ——
    //   lastMsg 本身是纯文本不带方向，不比对的话用户自己发的消息会被当成对方说的
    //   （实测 2026-11-23：用户回复「已经离职了…」被当成 HR 的话 → 得出「对方在等你回复」的反向结论）
    const myUid = await ensureMyUid(client);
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
      // 最后一条消息的方向（有 fromId 才判；判不出来就如实说）
      const fromId = Number(s.raw?.lastMessageInfo?.fromId ?? 0);
      // ⚠️ **附件简历消息不能判「谁发的」** —— 服务端把「我投简历」记成对方发的
      //   （实测：杜女士那条「您的附件简历…已发送给Boss」是我投的）。
      //   这类消息不下结论，让调用方看聊天记录确认。
      const 是附件简历 = /附件简历|简历.*已发送|已发送给Boss/.test(last);
      const who =
        是附件简历
          ? '（附件简历消息归属看「看聊天记录」确认）'
          : myUid && fromId
            ? (String(fromId) === String(myUid) ? '我发的' : '对方发的')
            : '';
      // ⚠️ **列表的「最后消息」不一定是真正的末条**（实测 2026-11-23：
      //   16 个会话背靠背对照，有早 1 条、早 3 条的，也有整行没有的）——
      //   列表口径 ≠ 会话真实末条。要最新内容必须调「看聊天记录」。
      lines.push(
        last
          ? `   ${fields('最后消息', last, '谁发的', who, '时间', at)}（列表口径，可能不是最新一条）`
          : `   ${fields('最后消息', '（没有可显示的消息）', '时间', at)}`,
      );
      // 会话对应的岗位链接（会话与岗位一一对应，raw 里普遍带 encryptJobId + securityId）
      // ⚠️ jobId 为空时 jobLinkOf 会拼出 job_detail/.html 这种坏链接 —— 必须先判空
      const encJobId = String(s.raw?.encryptJobId ?? '');
      const link = encJobId ? jobLinkShort({ jobId: encJobId }) : '';
      if (link) lines.push(`   岗位链接 ${link}`);
      lines.push(`   key ${s.key}`);
      lines.push('');
    });
    if (filtered.length > limit) lines.push(`（还有 ${filtered.length - limit} 条没显示，要更多就调「最多几个」）`);
    if (pending) lines.push(`★ 其中 ${pending} 条状态是「待回复」—— 优先处理这些。`);
    lines.push('（「谁发的」判不出来时，以「看聊天记录」里逐条的发送方为准）');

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
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  description:
    '看某个会话的完整聊天记录（要回复之前必须先看 —— 你得知道对方说了什么）。' +
    '返回每条消息的时间、发送方（我/HR）和原文。',
  parameters: {
    type: 'object',
    properties: {
      会话key: { type: 'string', description: '会话 key，取自「看会话列表」的返回' },
      最多几条: { type: 'number', description: '最多返回几条，默认 50' },
    },
    required: ['会话key'],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    // ★ schema 里已声明 required；这里再兜一道 —— 有的客户端不校验，漏参就别白跑一次会话列表
    if (!args.会话key) {
      return '要「会话key」才能看聊天记录 —— 先调「看会话列表」（view_conversations）拿 key。';
    }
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
    // enrich:'none' 的列表项没有 relationType / encryptJobId —— 先补一次详情（1 次请求）
    if (!session.raw?.encryptJobId) {
      await enrichSessions(client, [session], [session.key]).catch(() => {});
    }
    // ★ 关系阶段 —— 模型的归因依据之一（要在 enrichSessions 之后读才有 relationType）。
    //   ⚠️ 两个坑（都实测过）：
    //   ① 建立会话时平台会自动以对方名义发 [职位]+[文章] 卡片 —— 平台行为，不代表对方说过话；
    //   ② relationType 是**动态关系**：用户回复一次 HR 的主动招呼后 1→2 ——
    //     所以措辞必须是平台语义（关系阶段），不能写成「谁发起的」这种归因
    //     （实测 2026-11-23：回复后标注翻转，归因式措辞变成错误结论）。
    //     「谁先开口」模型从下面的逐条消息时间线看（from 按 uid 比对，准）。
    const rel = Number(session.raw?.relationType ?? 0);
    const 关系 =
      rel === 1
        ? '新招呼 —— 对方最近打来的招呼（relationType=1；回复后平台会把它变成 2）'
        : rel === 2
          ? '仅沟通 —— 已建立对话、未交换简历（relationType=2；关系阶段不区分谁先发起 —— 「谁先开口」看下方逐条消息里的人工发言，平台卡片不算）'
          : rel === 3
            ? '有交换 —— 附件简历已发送（relationType=3）'
            : rel
              ? `关系阶段：${RELATION[rel] ?? rel}（relationType=${rel}）`
              : '';
    if (关系) lines.push(`关系阶段 ${关系}`);
    // 会话对应的岗位链接 —— 补不到就不输出该行，**绝不输出空链接**。
    const encJobId = String(session.raw?.encryptJobId ?? '');
    const link = encJobId ? jobLinkShort({ jobId: encJobId }) : '';
    if (link) lines.push(`岗位链接 ${link}`, '');
    // ★ 判定「会话发起人」必须用**完整历史** —— listMessages 只返回最后 N 条
    //   （slice(-limit)），拿截断窗口里的第一条当发起人**结论会翻转**：
    //   实测 2026-11-23 同一会话 limit=1 →「你先开口」、limit=50 →「对方先开口」，
    //   真实是对方先开口。所以这里另拉一份足够长的（30 条）专供判定。
    const 判定用 =
      limit < 30 ? await listMessages(client, session, { limit: 30 }).catch(() => msgs) : msgs;
    // ⚠️ 按时间正序（实测有 1 次接口返回顺序与时间序相反）
    const byTime = (a: ChatMessage, b: ChatMessage) => (a.time ?? 0) - (b.time ?? 0);

    // 逐条消息 —— 平台/系统卡片要就地标注（S2 回归的教训：逐条全是「HR」标注的
    // 卡片 + 没有卡片性质说明 → 模型必然把建立会话时的自动卡片当成「HR 先开口」）
    let peerHumanMsgs = 0;
    let firstManual: 'me' | 'peer' | null = null;
    // ⚠️ listMessages 返回**新→旧**（服务端倒序）—— 输出统一成**旧→新**（像聊天窗口从上往下）
    for (const m of [...msgs].reverse().sort(byTime)) {
      const who = m.from === 'me' ? '我' : m.from === 'peer' ? 'HR' : '系统';
      const at = m.time ? new Date(m.time).toLocaleString('zh-CN') : '';
      const type = String(m.type ?? 'text');
      const txt = String(m.text ?? '').trim();
      const 裸JSON = txt.startsWith('{') && txt.endsWith('}');
      let line = `${who}（${at}）：${裸JSON ? '（一条无法解析的消息）' : txt}`;
      // ★ 卡片判定要**覆盖全部平台消息形态**（2026-11-23 测试组 C 实测：
      //   199 条样本里 53 条该标没标）——
      //   ① type=job/article/dialog（职位卡/PK卡/交互请求）
      //   ② type=action（动作卡片 aid=38/40/41/97…）
      //   ③ type=attachment（附件简历）
      //   ④ 系统文案：「对方已同意，您的附件简历已发送给对方」「对方已查看了您的附件简历」
      //      「XX撤回了一条消息」
      //   ⑤ 正文是裸 JSON（未识别的 body type）
      const isCard =
        (who === 'HR' || who === '系统') &&
        (type === 'job' || type === 'article' || type === 'dialog' ||
         type === 'action' || type === 'attachment' ||
         /已同意|已发送|已查看|撤回|申请已发送|对方已/.test(txt) ||
         (txt.startsWith('{') && txt.endsWith('}')));
      if (isCard) {
        line += '（平台/系统消息，非人工发言）';
      } else {
        if (who === 'HR') peerHumanMsgs++;
      }
      lines.push(line);
    }
    // 发起人判定：取**完整历史**里最早的一条人工发言（卡片不算）
    for (const m of [...判定用].sort(byTime)) {
      const type = String(m.type ?? 'text');
      const txt = String(m.text ?? '').trim();
      const isCard =
        type === 'job' || type === 'article' || type === 'dialog' ||
        type === 'action' || type === 'attachment' ||
        /已同意|已发送|已查看|撤回|申请已发送|对方已/.test(txt) ||
        (txt.startsWith('{') && txt.endsWith('}'));
      if (isCard) continue;
      if (m.from === 'me' || m.from === 'peer') {
        firstManual = m.from;
        break;
      }
    }
    // 会话发起人 —— 直接结论（首条人工发言的方向）。
    // relationType 只反映关系阶段（回复后 1→2 翻转），区分不了「谁先开口」；
    // 平台卡片又全是对方名义 —— 只有首条人工发言可信。
    // ⚠️ 边界：经 greet 弹窗发出的招呼语服务端记成对方发的（from 误标）——
    //   那种老会话的首条会被判成「对方发起」。走 send_message 发的消息判定是准的。
    if (firstManual) {
      lines.unshift(
        firstManual === 'peer'
          ? '会话发起人 对方先开口（对方主动打来的招呼）'
          : '会话发起人 你先开口（你主动发起的沟通）',
      );
      lines.splice(2, 0, '');
    }
    // 对方一条人工发言都没有 → 明说（否则模型拿卡片当「对方说过话」）
    if (peerHumanMsgs === 0 && msgs.some((m) => m.from === 'peer')) {
      lines.push('');
      lines.push(
        '★ 对方在会话里**还没有人工发言**（只有平台自动卡片）—— ' +
          '这些卡片是建立会话时平台自动发的，不能当「对方说过什么」的依据。',
      );
    }
    return trim(lines.join('\n'));
  },
};
