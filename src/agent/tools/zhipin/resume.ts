/**
 * 「读在线简历」—— 读我在 BOSS 直聘维护的在线简历（/web/geek/resume）。
 *
 * 原子只读工具：一次读取，返回简历各模块内容；不做匹配评估、不写招呼语。
 */
import { readMyProfile } from '../../../api/resume.js';
import { fields, trim } from '../format.js';
import type { ToolDef } from '../types.js';

export const readResume: ToolDef<Record<string, never>> = {
  name: 'read_resume',
  label: '读在线简历',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: true },
  description:
    '读我在 BOSS 直聘上的在线简历（https://www.zhipin.com/web/geek/resume）全文：姓名、学历、经验、求职状态、联系方式、期望职位，' +
    '以及个人优势、工作经历、项目经历、教育经历等各模块内容。' +
    '只读，不修改任何内容。需要根据我的背景判断岗位或写招呼语时，先读它。',
  parameters: {
    type: 'object',
    properties: {},
    additionalProperties: false,
  },
  handler: async (_args, ctx) => {
    ctx.status('读在线简历…');
    try {
      const profile = await readMyProfile({ summaryMode: 'none' });
      if (!profile.blocks.length) {
        return '没读到在线简历内容（页面可能还在加载/改版了，或者简历为空）。';
      }
      const head = fields(
        '姓名', profile.name,
        '学历', profile.degree,
        '经验', profile.experience,
        '状态', profile.status,
      );
      const contact = fields('电话', profile.phone, '邮箱', profile.email);
      const lines: string[] = [];
      if (head) lines.push(head);
      if (contact) lines.push(contact);
      if (profile.expects.length) lines.push(`期望职位：${profile.expects.join('、')}`);
      if (lines.length) lines.push('');
      for (const b of profile.blocks) {
        const title = !b.title || b.title === 'userinfo' ? '个人信息' : b.title;
        lines.push(`【${title}】`, b.text, '');
      }
      return trim(lines.join('\n'));
    } catch (e) {
      return `读在线简历失败：${(e as Error).message}`;
    }
  },
};
