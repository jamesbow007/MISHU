/**
 * 「发附件简历」—— 往**当前对话框**发送一份附件简历。
 *
 * ★ 前置（zhipin 的机制，工具层硬拦）：
 *   **双方有过交流才能发附件简历** —— 对方主动打招呼（新招呼）算交流过；
 *   自己打招呼、对方一条都没回 → 拦下不发。
 *
 * ★ 页面上没有可用的投递接口（onekeydeliver 对猎头岗 code=1），
 *   本质是发一条聊天消息（走 MQTT）→ 只能让浏览器点：
 *   点工具栏「发简历」→ 弹窗点「确定」（或者没有弹窗直接就发了 —— 两种形态都有）。
 *   共同结果是会话里出现「附件简历」消息 → 服务端验证以此为准。
 *
 * ★ 定位不在这里 —— 用「选定对话框」选好，这里只管投。
 */
import { createBrowserClient } from '../../../api/browser-client.js';
import {
  ensureMyUid,
  isResumeMessage,
  listMessages,
  listSessions,
  type ChatMessage,
} from '../../../api/messages.js';
import { runActionsInTab, runPageFn } from '../../../api/page-transport.js';
import { sleep } from '../../../api/util.js';
import { fields, trim } from '../format.js';
import type { ToolDef } from '../types.js';
import { chatAlive } from './send.js';
import { currentChat } from './select.js';

/** 消息页工具栏的「发简历」按钮（deliver-chat 验证过的选择器） */
const SEND_RESUME_BTN = '.toolbar-btn:not([class*="btn-"])';
/** 投递确认弹窗 */
const PANEL = '.panel-resume';
const PANEL_SURE = '.panel-resume .btn-sure-v2';

/**
 * 双方交流过吗 —— zhipin 机制的前置取证。
 *
 * ⚠️ 实测教训：
 *   ① relationType 只在 enrich:'all' 的会话详情里有（'none' 时是 undefined）
 *   ② HR 打招呼时带的卡片（职位/文章/动作卡/附件）from=peer ——
 *      **不是真人回复**，要按 type 和系统文案排除（口径跟 read_chat 一致）
 *   ③ 老会话里经 greet 弹窗发出的招呼语会被服务端记成 from=peer ——
 *      但只在**方向判不出来**时才需要防这一手
 *
 * ★★ 2026-12-30 修的 bug（郭袁/传胜纪元 那个会话）：
 *   原来这里无条件 `peerReal.slice(1)`（「第一条是我招呼语误标，剔掉」），
 *   而 listMessages 的方向归属早已改成 **uid 比对**（自己的消息 from='me'），
 *   于是对方**唯一那条真人回复被当成「我的招呼语」剔掉了** → 明明聊过却判成
 *   「对方没有真人回复」。实测该会话 3 条消息：职位卡(peer/job) → 我的招呼(me) →
 *   HR「方便发一份你的简历过来吗？」(peer/text)，剔完就空了。
 *   现在只在**方向不可信**（拿不到我的 uid，或整段历史里看不到「我」的消息）时
 *   才剔除最早一条；方向可信时一条都不剔。
 *   另外服务端返回顺序不保证（实测出现过与时间序相反），一律先按时间排序再判。
 */
const CARD_TYPES = new Set(['job', 'article', 'attachment', 'system', 'dialog', 'action']);
/** 系统文案（跟 read_chat 的卡片判定同一套） */
const SYSTEM_TEXT = /已同意|已发送|已查看|撤回|申请已发送|对方已/;

function isPlatformCard(m: ChatMessage): boolean {
  if (CARD_TYPES.has(String(m.type ?? ''))) return true;
  const txt = String(m.text ?? '').trim();
  if (SYSTEM_TEXT.test(txt)) return true;
  if (txt.startsWith('{') && txt.endsWith('}')) return true;
  return false;
}

const byTimeAsc = (a: ChatMessage, b: ChatMessage) => (a.time ?? 0) - (b.time ?? 0);

export async function hasRealExchange(
  client: Awaited<ReturnType<typeof createBrowserClient>>,
  chat: { sessionKey?: string; jobName: string },
): Promise<{ exchanged: boolean; detail: string }> {
  // ★ enrich:'all' —— relationType 只有详情里才有
  const sessions = await listSessions(client, { labelId: 0, enrich: 'all' });
  let session = null as (typeof sessions)[number] | null;
  if (chat.sessionKey) {
    session = sessions.find((s) => s.key === chat.sessionKey) ?? null;
  }
  if (!session && chat.jobName) {
    session =
      sessions.find((s) => s.jobName && (s.jobName.includes(chat.jobName) || chat.jobName.includes(s.jobName))) ??
      null;
  }
  if (!session) return { exchanged: false, detail: '找不到对应的会话（服务端会话列表里没有它）。' };

  const relationType = Number((session.raw as any)?.relationType ?? 0);
  if (relationType === 1) {
    return { exchanged: true, detail: '对方主动打的新招呼（relationType=1）—— 算交流过。' };
  }

  const myUid = await ensureMyUid(client);
  const msgs = await listMessages(client, session, { limit: 50 }).catch(() => []);
  const ordered = [...msgs].sort(byTimeAsc);
  // 对方的**真人消息** = 排除平台卡片（职位/文章/动作卡/附件/系统文案）
  const peerReal = ordered.filter((m) => m.from === 'peer' && !isPlatformCard(m));
  // 方向可信 = 拿到了我的 uid **且** 历史里确实有「我」的消息 → from 是 uid 比对出来的，
  // 不存在「我的招呼语被记成对方发的」这回事，一条都不剔
  const directionTrusted = myUid !== undefined && ordered.some((m) => m.from === 'me');

  if (directionTrusted) {
    if (peerReal.length > 0) {
      const last = String(peerReal[peerReal.length - 1]?.text ?? '').trim().slice(0, 30);
      return {
        exchanged: true,
        detail: `对方回过 ${peerReal.length} 条人工消息（最近一条：「${last}」）—— 算交流过。`,
      };
    }
    return {
      exchanged: false,
      detail: '会话里对方没有人工回复（只有平台自动卡片）。',
    };
  }

  // 方向不可信 → 最早那条 peer 人工消息可能是我的招呼语被误记成对方发的，剔掉再判
  const real = peerReal.slice(1);
  if (real.length > 0) {
    return {
      exchanged: true,
      detail: `对方回过 ${real.length} 条人工消息（方向未校验，已剔除最早一条）—— 算交流过。`,
    };
  }
  return {
    exchanged: false,
    detail:
      '会话里看不到对方的人工回复（也可能是我方招呼语被服务端记成对方发的，方向无法校验）。' +
      'zhipin 的机制是**双方交流过才能发附件简历**。',
  };
}

export const sendResume: ToolDef<Record<string, never>> = {
  name: 'send_resume',
  label: '发附件简历',
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  description:
    '往**当前对话框**发送一份附件简历（用你在 zhipin 上已上传的那份）。**发出后无法撤回。**' +
    '需要先用「选定对话框」选好对象。zhipin 的机制要求双方有过交流 —— 对方没回过话时平台会把「发简历」按钮置灰。' +
    '这个工具会先自己查一遍（对方有没有真人回复过），**最终以平台上「发简历」按钮的状态为准**：' +
    '按钮禁用就拦下不发；工具侧没查到交流记录、但按钮可用时，按平台判定继续发。',
  parameters: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  handler: async (_args, ctx) => {
    const { chat, error } = currentChat(ctx);
    if (!chat) return error;

    const lines: string[] = [];
    lines.push(fields('对话框', `${chat.hrName || '?'}（${[chat.company, chat.jobName].filter(Boolean).join(' · ')}）`));
    lines.push('');

    /* ── ① 验活 ── */
    ctx.status('检查对话框…');
    const alive = await chatAlive(chat);
    if (!alive.alive) {
      const 原因 = alive.nameCheck === 'unreadable' ? '身份没法核对' : '对话框已失效';
      lines.push(`❌ ${原因}：${alive.detail}`);
      lines.push('');
      lines.push('**没有发送任何东西。** 重新调「选定对话框」再试。');
      return trim(lines.join('\n'));
    }

    /* ── ② 前置取证：双方交流过吗（工具侧判断；最终以平台按钮状态为准）── */
    ctx.status('检查双方是否交流过…');
    const client = await createBrowserClient();
    const ex = await hasRealExchange(client, chat);

    /* ── ③ 点「发简历」（先看按钮状态 —— 平台的拦截就在按钮上）── */
    const tabId = chat.tabId!;
    ctx.status('检查「发简历」按钮…');
    // ★ 平台在对方没回复时把「发简历」按钮置灰（class 带 unable）——
    //   实测（2026-11-23）：对仅沟通的会话点它**毫无反应**，什么都不发生。
    //   所以点之前先读状态，禁用就明确报错，不白点。
    const probe = await runPageFn(
      'probe2',
      { 选: '.toolbar-btn', 上溯: 0 },
      { tabId, keep: true, timeoutMs: 15_000 },
    ).catch(() => null);
    const btn = ((probe as any)?.元素 ?? []).find((e: any) => String(e.文案 ?? '').includes('发简历'));
    /** true=禁用 / false=可用 / null=读不到按钮 */
    const btnDisabled = btn ? /unable|disabled/i.test(String(btn.class ?? '')) : null;

    if (btnDisabled === true) {
      lines.push('❌ 平台不让发：「发简历」按钮当前是**禁用状态**（对方还没回复过）。');
      lines.push('');
      lines.push('**没有发送任何东西。** 等对方回复后这个按钮才会解禁。');
      return trim(lines.join('\n'));
    }
    if (!ex.exchanged && btnDisabled === null) {
      // 工具侧证明不了交流过 + 页面按钮状态也读不到 → 不白点
      lines.push(`❌ 现在还不能发附件简历：${ex.detail}`);
      lines.push('（页面上的「发简历」按钮状态也读不到，没法让平台来判定。）');
      lines.push('');
      lines.push('**没有发送任何东西。** 先正常沟通（等对方回复），或者由对方主动打招呼后再投。');
      return trim(lines.join('\n'));
    }
    lines.push(
      ex.exchanged
        ? `（前置检查通过：${ex.detail}）`
        : `（工具侧没能确认交流过：${ex.detail} 但平台上「发简历」按钮可用 —— 按平台判定继续。）`,
    );

    const sentAt = Date.now();
    ctx.status('点「发简历」…');
    const click = await runActionsInTab(tabId, [
      { type: 'click', selector: SEND_RESUME_BTN, after: 2500 },
      { type: 'wait', ms: 1200 },
      { type: 'dump', selector: PANEL, limit: 2, textLimit: 200 },
    ]).catch((e) => {
      return [{ type: 'error', text: (e as Error).message }] as any[];
    });
    const err = click.find((r) => r.type === 'error');
    if (err) {
      lines.push(`❌ 点「发简历」失败：${err.text}`);
      lines.push('');
      lines.push('**没有发送任何东西。**');
      return trim(lines.join('\n'));
    }
    const panel = String(click.find((r) => r.type === 'dump')?.items?.[0]?.text ?? '');

    /* ── ④ 两种投递形态：有弹窗点确定；没弹窗可能直接就发了 ── */
    if (panel) {
      ctx.status('弹窗确认…');
      const sure = await runActionsInTab(tabId, [
        { type: 'click', selector: PANEL_SURE, after: 2000 },
      ]).catch((e) => {
        return [{ type: 'error', text: (e as Error).message }] as any[];
      });
      const sureErr = sure.find((r) => r.type === 'error');
      if (sureErr) {
        lines.push(`❌ 确认弹窗点了但没成功：${sureErr.text}`);
        lines.push('⚠️ 弹窗当时显示：「' + panel.replace(/\s+/g, ' ').slice(0, 120) + '」');
        lines.push('');
        lines.push(
          '**不确定简历有没有发出去** —— 调「看聊天记录」核对；记录里出现附件简历卡片就是发出去了。',
        );
        return trim(lines.join('\n'));
      }
      lines.push('（弹窗确认：' + panel.replace(/\s+/g, ' ').slice(0, 60) + '）');
    } else {
      lines.push('（没有弹窗 —— 这个岗位是「直接发送」的形态）');
    }

    /* ── ⑤ 服务端验证：会话里出现附件简历消息 ── */
    ctx.status('服务端验证…');
    await sleep(2000);
    const sessions = await listSessions(client, { labelId: 0, enrich: 'none' });
    const session = chat.sessionKey
      ? sessions.find((s) => s.key === chat.sessionKey)
      : sessions.find((s) => chat.jobName && s.jobName && (s.jobName.includes(chat.jobName) || chat.jobName.includes(s.jobName)));
    let verified = false;
    if (session) {
      // 服务端返回顺序不保证（实测出现过与时间序相反）—— 按时间倒序看最新的一批
      const msgs = await listMessages(client, session, { limit: 30 }).catch(() => []);
      verified = [...msgs]
        .sort((a, b) => (b.time ?? 0) - (a.time ?? 0))
        .some((m) => (m.time ?? 0) >= sentAt - 5000 && isResumeMessage(m));
    }

    lines.push('');
    if (verified) {
      lines.push('✅ 附件简历已发出，服务端会话里确认有简历消息。');
    } else {
      lines.push(
        '⚠️ 页面上完成了投递动作，但**服务端没验证到**简历消息 —— ' +
          '可能没发出去（平台拦了 / 弹窗没确认成功）。调「看聊天记录」核对。',
      );
    }
    return trim(lines.join('\n'));
  },
};
