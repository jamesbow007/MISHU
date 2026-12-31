/**
 * 工具注册表 —— agent 能调的全部能力。
 *
 * 工具按**原子能力**组织：一次查询或一次平台动作，不封装整条业务流程。
 *
 * ⚠️ **工具按副作用分三类**（MCP 注解 `annotations` 里有对应标注）：
 *    · 只读查询：不修改任何环境状态；
 *    · 定位：select_chat 只选定当前对话框；
 *    · 不可逆写操作：send_message / send_resume —— 发出无法撤回，
 *      MCP 客户端应标为 destructiveHint 并在调用前向用户确认。
 */
import type { ToolSpec } from '../../api/llm.js';
import { readChat, viewConversations } from './zhipin/chat.js';
import { viewJobDetail } from './zhipin/detail.js';
import { viewRecommendedJobs } from './zhipin/jobs.js';
import { readResume } from './zhipin/resume.js';
import { sendMessage } from './zhipin/send.js';
import { sendResume } from './zhipin/resume-send.js';
import { selectChat } from './zhipin/select.js';
import { searchJobs } from './zhipin/search.js';
import { runGreet } from './zhipin/greet-run.js';
import { greetStatus } from './zhipin/greet-status.js';
import { stopGreet } from './zhipin/greet-stop.js';
import type { ToolDef } from './types.js';

export const ZHIPIN_TOOLS: ToolDef[] = [
  // ① 读我（后续判断/写文案靠它）
  readResume,
  // ② 找机会
  searchJobs,
  viewRecommendedJobs,
  // ③ 看机会
  viewJobDetail,
  // ④ 看人（沟通）
  viewConversations,
  readChat,
  // ⑥ 选定对话框（定位 —— 之后的一切都针对当前对话框）
  selectChat,
  // ⑦ 发送（通用原语：往当前对话框发任何文本，不可逆）
  sendMessage,
  // ⑧ 投附件简历（前置：双方交流过；zhipin 机制，工具层硬拦）
  sendResume,
  // ⑨ 自动化：起一个独立的 greet 进程（不可逆 —— 它会真的打招呼）+ 只读进度查询
  runGreet,
  greetStatus,
  stopGreet,
];

export function getTool(name: string): ToolDef | undefined {
  return ZHIPIN_TOOLS.find((t) => t.name === name);
}

/**
 * 给模型的工具声明。
 *
 * ★ description 前面拼上中文名 —— 模型调的是 ASCII 名（`search_jobs`），
 *   但用户嘴里说的是「搜索岗位」。把中文名放进描述里，模型才能对上号。
 */
export function toolSpecsOf(tools: ToolDef[]): ToolSpec[] {
  return tools.map((t) => ({
    name: t.name,
    description: `【${t.label}】${t.description}`,
    parameters: t.parameters,
  }));
}

export function toolSpecs(): ToolSpec[] {
  return toolSpecsOf(ZHIPIN_TOOLS);
}

/** 中文工具名清单 —— 提示词和 CLI 展示用 */
export function toolLabels(): string[] {
  return ZHIPIN_TOOLS.map((t) => t.label);
}

export { readResume, searchJobs, viewRecommendedJobs, viewJobDetail, viewConversations, readChat, selectChat, sendMessage, sendResume, runGreet, greetStatus, stopGreet };
export type { ToolDef, ToolContext } from './types.js';
