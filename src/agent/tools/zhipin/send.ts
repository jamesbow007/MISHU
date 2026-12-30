/**
 * 「发消息」—— 往**当前对话框**发送一段文本。
 *
 * ★ **通用原语，跟打招呼场景无关**：发什么内容是调用方的事，
 *   这个工具不生成、不改写文案（文案由调用方自己准备）。
 *
 * ★ 定位不在这里 —— 用「选定对话框」选好，这里只管发。
 *   发送前先验活：对话框的标签页没了 / 输入框不可见 → 明确报错，
 *   **绝不静默换目标**（发错人是最不可接受的事故）。
 *
 * ★★ **发出去了就收不回来** —— 所以每一步失败都明确收口
 *   「没有发出任何消息」，成功后用服务端会话验证真发出去没有。
 */
import { createBrowserClient } from '../../../api/browser-client.js';
import { runPageFn } from '../../../api/page-transport.js';
import { sleep } from '../../../api/util.js';
import { fields, trim } from '../format.js';
import type { ToolDef, ToolContext } from '../types.js';
import { currentChat, type CurrentChat } from './select.js';
import { listMessages, listSessions } from '../../../api/messages.js';

/** 名字宽松比对：去掉所有空白后互相包含即算同一个人（会话头常带空格/换行/后缀） */
function sameName(a: string, b: string): boolean {
  const x = a.replace(/\s+/g, '');
  const y = b.replace(/\s+/g, '');
  return x.includes(y) || y.includes(x);
}

/**
 * 验活：当前对话框还活着吗（标签页在、输入框可用、**会话头还是选定的那个人**）—— 「发附件简历」也用。
 *
 * ★ `nameCheck` 告诉调用方「身份核对到什么程度」：
 *   ok = 会话头名字和选定时对得上；
 *   mismatch = 对不上（**已拦**）；
 *   unreadable = 有一边读不到名字，**没法证明还是选定的那个人 → 同样拦下**（2026-12-30 决定：
 *               发错人比发不出去严重得多，读不到就不冒这个险）；
 *   n/a = 打招呼弹窗形态，本来就没有会话头可核对（弹窗绑在岗位详情页上，不拦）。
 */
export async function chatAlive(
  chat: CurrentChat,
): Promise<{ alive: boolean; detail: string; nameCheck?: 'ok' | 'mismatch' | 'unreadable' | 'n/a' }> {
  if (!chat.tabId) return { alive: false, detail: '对话框没有关联的标签页。' };
  if (chat.surface === 'chat') {
    const st: any = await runPageFn('chat', { mode: 'state' }, { tabId: chat.tabId, keep: true, timeoutMs: 10_000 }).catch(() => null);
    if (!st) return { alive: false, detail: '对话框的标签页不在了（可能被关掉）。' };
    if (!st.boxVisible) return { alive: false, detail: '输入框不可见（会话没打开）。' };
    // ★★ 防串会话 —— 发错人的最后一道闸：会话头现在显示的人，必须还是选定时的那个 HR。
    //    「选定对话框」时核对过一次，但选定之后会话可能被切走 / 页面自己跳转，
    //    只查「输入框可见」查不出这种事，消息会直接发到别人那儿。
    const convName = String(st.convName ?? '').trim();
    const want = String(chat.hrName ?? '').trim();
    if (!want || !convName) {
      // ★ 读不到名字 → 没法证明「现在这个会话还是选定的那个人」→ **硬拦**（不发）。
      //   正常情况下选定时会把页面会话头的名字记进 chat.hrName，这里读不到说明
      //   页面结构变了 / 会话异常 —— 这种时候盲发可能发到别人那儿。
      return {
        alive: false,
        nameCheck: 'unreadable',
        detail:
          `读不到会话头名字（${!want ? '选定时没记下 HR 名字' : '页面上读不到会话头'}），` +
          '没法确认当前会话还是选定的那个 —— 不冒发错人的险。',
      };
    }
    if (!sameName(convName, want)) {
      return {
        alive: false,
        nameCheck: 'mismatch',
        detail: `会话头现在显示的是「${convName}」，不是选定的「${want}」—— 会话可能被切走了。`,
      };
    }
    return { alive: true, detail: '', nameCheck: 'ok' };
  }
  // greet 弹窗
  const gs: any = await runPageFn('greet', { mode: 'state' }, { tabId: chat.tabId, keep: true, timeoutMs: 10_000 }).catch(() => null);
  if (!gs) return { alive: false, detail: '对话框的标签页不在了（可能被关掉）。' };
  if (!gs.dialogOpen) return { alive: false, detail: '打招呼弹窗已经关了。' };
  return { alive: true, detail: '' };
}

/** 往当前对话框写入并提交（等状态，不等时长） */
async function typeAndSubmit(
  chat: CurrentChat,
  text: string,
): Promise<{ ok: boolean; step: string; detail?: string }> {
  const tabId = chat.tabId!;
  if (chat.surface === 'chat') {
    const typed: any = await runPageFn('chat', { mode: 'type', text }, { tabId, keep: true, timeoutMs: 15_000 });
    if (!typed?.ok) return { ok: false, step: typed?.step ?? 'no-input', detail: typed?.detail };
    const deadline = Date.now() + 8_000;
    for (;;) {
      const st: any = await runPageFn('chat', { mode: 'state' }, { tabId, keep: true, timeoutMs: 10_000 }).catch(() => null);
      if (st?.submitReady || Date.now() >= deadline) break;
      await sleep(500);
    }
    const sent: any = await runPageFn('chat', { mode: 'submit' }, { tabId, keep: true, timeoutMs: 15_000 });
    if (!sent?.ok) {
      return {
        ok: false,
        step: sent?.step ?? 'submit-failed',
        detail:
          sent?.step === 'still-disabled'
            ? '提交按钮一直是禁用状态（文字可能没真正写进去）。'
            : sent?.detail,
      };
    }
    return { ok: true, step: 'submitted' };
  }
  // greet 弹窗：写入 → 等发送键解禁 → 点发送
  const typed: any = await runPageFn('greet', { mode: 'type', text }, { tabId, keep: true, timeoutMs: 15_000 });
  if (!typed?.ok) return { ok: false, step: typed?.step ?? 'no-input', detail: typed?.detail };
  const deadline = Date.now() + 8_000;
  for (;;) {
    const st: any = await runPageFn('greet', { mode: 'state' }, { tabId, keep: true, timeoutMs: 10_000 }).catch(() => null);
    if (st?.sendReady || Date.now() >= deadline) break;
    await sleep(500);
  }
  const sent: any = await runPageFn('greet', { mode: 'send' }, { tabId, keep: true, timeoutMs: 15_000 });
  if (!sent?.ok) {
    return {
      ok: false,
      step: sent?.step ?? 'send-failed',
      detail: sent?.step === 'still-disabled' ? '发送按钮一直是禁用状态。' : sent?.detail,
    };
  }
  return { ok: true, step: 'sent' };
}

/** 服务端验证：当前对话框的会话里真的有这句话 */
async function verifyInSession(
  client: Awaited<ReturnType<typeof createBrowserClient>>,
  chat: CurrentChat,
  text: string,
): Promise<boolean> {
  const head = text.trim().slice(0, 12);
  try {
    if (chat.sessionKey) {
      const sessions = await listSessions(client, { labelId: 0, enrich: 'none' });
      const session = sessions.find((s) => s.key === chat.sessionKey);
      if (session) {
        const msgs = await listMessages(client, session, { limit: 10 });
        return msgs.some((m) => String(m.text ?? '').includes(head));
      }
      return false;
    }
    // 没有会话 key —— 按岗位名找候选
    const sessions = await listSessions(client, { labelId: 0, enrich: 'none' });
    const cands = sessions.filter(
      (s) => !chat.jobName || !s.jobName || s.jobName.includes(chat.jobName) || chat.jobName.includes(s.jobName),
    );
    for (const s of cands.slice(0, 3)) {
      const msgs = await listMessages(client, s, { limit: 10 });
      if (msgs.some((m) => String(m.text ?? '').includes(head))) return true;
    }
    return false;
  } catch {
    return false;
  }
}

export interface SendMessageArgs {
  /** 消息正文（必填）—— 原样发出，工具不会替你改写 */
  消息内容: string;
}

export const sendMessage: ToolDef<SendMessageArgs> = {
  name: 'send_message',
  label: '发消息',
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  description:
    '往**当前对话框**发送一段文本消息。**消息一旦发出无法撤回。**' +
    '需要先用「选定对话框」选好对象；消息内容原样发出 —— 这个工具不生成、不改写文案（文案由调用方自己准备）。' +
    '跟打招呼场景无关：任何要往对话框发文字的事都用它。',
  parameters: {
    type: 'object',
    properties: {
      消息内容: { type: 'string', description: '消息正文，原样发出（必填；BOSS 上限 300 字符）' },
    },
    required: ['消息内容'],
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const text = String(args.消息内容 ?? '').trim();
    if (!text) return '没给「消息内容」（必填）—— 没有要发的话。**没有发出任何消息。**';
    if (text.length > 300) return `消息超长（BOSS 上限 300 字符，当前 ${text.length}）。`;

    const { chat, error } = currentChat(ctx);
    if (!chat) return error;

    const lines: string[] = [];
    lines.push(fields('对话框', `${chat.hrName || '?'}（${[chat.company, chat.jobName].filter(Boolean).join(' · ')}）`));
    lines.push(fields('消息', text.slice(0, 80) + (text.length > 80 ? '…' : '')));
    lines.push('');

    /* ── ① 验活 ── */
    ctx.status('检查对话框…');
    const alive = await chatAlive(chat);
    if (!alive.alive) {
      const 原因 = alive.nameCheck === 'unreadable' ? '身份没法核对' : '对话框已失效';
      lines.push(`❌ ${原因}：${alive.detail}`);
      lines.push('');
      lines.push('**没有发出任何消息。** 重新调「选定对话框」再发。');
      return trim(lines.join('\n'));
    }

    /* ── ② 写入 + 提交 ── */
    ctx.status('发送…');
    const client = await createBrowserClient();
    const r = await typeAndSubmit(chat, text);
    if (!r.ok) {
      lines.push(`❌ 没有发出去（${r.step}）：${r.detail ?? ''}`);
      lines.push('');
      lines.push('**没有发出任何消息。**');
      return trim(lines.join('\n'));
    }

    /* ── ③ 服务端验证 ── */
    await sleep(1500);
    const verified = await verifyInSession(client, chat, text);
    lines.push(
      verified
        ? '✅ 已发出，服务端会话里确认有这条消息。'
        : '⚠️ 页面上点了发送，但**服务端没验证到**这条消息 —— 可能没发出去，调「看聊天记录」核对一下。',
    );
    return trim(lines.join('\n'));
  },
};
