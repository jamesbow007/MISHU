/**
 * 「读账号状态」—— 决定「接下来该谁说话」。
 *
 * ★ 最关键的一条：**自动招呼语开关**（2026-11-21 实测）
 *   `GET /wapi/zpchat/greeting/getGreetingList` → `greeting.enabled`
 *   · true  → 平台在沟通时**自动发**招呼语 → agent 再发一遍就是重复打扰
 *   · false → agent 需要自己写（可以从 90 个官方模板里挑）
 *
 * 这个开关**决定了链路的分叉**，所以 agent 在准备打招呼之前必须先读它。
 */
import { createBrowserClient } from '../../../api/browser-client.js';
import { callApi } from '../api.js';
import { fields, trim } from '../format.js';
import type { ToolDef } from '../types.js';

export interface AccountArgs {
  /** 要不要把 90 个官方招呼语模板列出来（很长，默认不列） */
  列模板?: boolean;
}

export const readAccountState: ToolDef<AccountArgs> = {
  name: 'read_account_state',
  label: '读账号状态',
  description:
    '读账号当前状态。**★ 最重要的一条是「自动招呼语是否开启」**：' +
    '开启时平台会在沟通时自动发招呼语，agent 就不要再自己发一遍（会重复打扰）；' +
    '关闭时 agent 才需要自己写开场白。' +
    '另外会读出简历是否被限制、常用语条数、已上传的附件简历数。',
  parameters: {
    type: 'object',
    properties: {
      列模板: { type: 'boolean', description: '是否列出 90 个官方招呼语模板（默认否）' },
    },
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const client = await createBrowserClient();
    const lines: string[] = [];

    /* ── 自动招呼语（关键分叉）── */
    ctx.status('读账号状态…');
    const gr = await callApi(client, '/wapi/zpchat/greeting/getGreetingList');
    if (!gr.ok) {
      lines.push(gr.msg);
    } else {
      const g = gr.data;
      const info = g?.zpData?.greeting ?? {};
      const enabled = !!info.enabled;
      lines.push(
        enabled
          ? '★ 自动招呼语：**已开启** —— 平台会在沟通时自动发送。**不要自己再发一遍招呼语**，' +
              '只负责跟进对方后续的回复。'
          : '★ 自动招呼语：**未开启** —— 平台的招呼语不会自动发，需要 agent 自己写开场白。',
      );
      if (!enabled) {
        const tpl = g?.zpData?.greetingTemplateList ?? [];
        const cur = tpl.find((t: any) => t.templateId === info.templateId);
        if (cur) lines.push(`  平台当前选中的模板：「${cur.template}」`);
        lines.push(`  官方模板库共 ${tpl.length} 条，可从中挑一个合适的。`);
        if (args.列模板 && tpl.length) {
          lines.push('', '—— 官方模板（前 30 条）——');
          tpl.slice(0, 30).forEach((t: any) => lines.push(`  · ${t.template}`));
        }
      }
    }

    /* ── 简历限制 ── */
    // ⚠️ 不读「简历完整度」（resume/complete/step.json）—— 实测（2026-11-23 用户确认）
    //   它返回「完整度 0 · 最近完善于 2023/2/6」，而用户在网页端根本看不到这个口径，
    //   数据是平台的旧指标（在线简历的旧完整度，与附件简历无关）。读出来只会误导
    //   （模型会拿去劝用户「去完善简历」）。不读。
    const rs = await callApi(client, '/wapi/zpgeek/resume/restrict/list.json');
    if (rs.ok) {
      const restricted = Number(rs.data?.zpData?.restrictStatus ?? 0) !== 0;
      if (restricted) lines.push('⚠️ 简历处于受限状态（可能影响投递与被搜到），去简历页看看原因。');
    }

    /* ── 常用语条数 ── */
    const fr = await callApi(client, '/wapi/zpchat/fastReply/userReplyWord/count');
    if (fr.ok) {
      const n = Number(fr.data?.zpData?.fastReplyCount ?? 0);
      if (n) lines.push(`常用语 ${n} 条（在聊天页可以调用）`);
    }

    /* ── 附件简历 ── */
    const at = await callApi(client, '/wapi/zpgeek/resume/attachment/checkbox.json');
    if (at.ok) {
      // ⚠️ **字段路径是 resumeList + showName** —— 实测（2026-11-23 独立测试组 A）：
      //   zpData 里既没有 attachmentList 也没有 list，只有 resumeList；
      //   标题字段是 showName（不是 title/name）。
      //   原来读错 key → `if (list.length)` 恒假 → **附件简历清单从来没输出过**
      //   （平台明明有 1 份）。同仓库 messages.ts:122 读的就是 resumeList。
      const list =
        at.data?.zpData?.resumeList ?? at.data?.zpData?.attachmentList ?? at.data?.zpData?.list ?? [];
      if (Array.isArray(list) && list.length) {
        lines.push(
          `附件简历 ${list.length} 份：${list.map((x: any) => x?.showName ?? x?.title ?? x?.name ?? '?').join('、')}`,
        );
      } else {
        const n = Number(at.data?.zpData?.resumeCount ?? 0);
        if (n) lines.push(`附件简历 ${n} 份`);
      }
    }

    return trim(lines.join('\n'));
  },
};
