/**
 * 工具注册表 —— agent 能调的全部能力。
 *
 * 顺序 = 建议的调用顺序（写进工具描述里给模型看，提示词也按这个写）。
 *
 * ⚠️ **只放「读」的工具**。写操作（发消息/发简历/打招呼）等只读层稳了再做 ——
 *    它们全部不可逆（收不回），而求职场景里误操作的代价是真人际成本。
 */
import type { ToolSpec } from '../../api/llm.js';
import { readAccountState } from './zhipin/account.js';
import { readChat, viewConversations } from './zhipin/chat.js';
import { viewJobDetail } from './zhipin/detail.js';
import { viewInterestedInMe, viewRecommendedJobs } from './zhipin/jobs.js';
import { viewProgress } from './zhipin/progress.js';
import { searchJobs } from './zhipin/search.js';
import type { ToolDef } from './types.js';

export const ZHIPIN_TOOLS: ToolDef[] = [
  // ① 先看账号状态（决定后面走哪条路）
  readAccountState,
  // ② 找机会（三条路）
  searchJobs,
  viewRecommendedJobs,
  viewInterestedInMe,
  // ③ 看机会
  viewJobDetail,
  // ④ 看人（沟通）
  viewConversations,
  readChat,
  // ⑤ 复盘
  viewProgress,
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

export { searchJobs, viewRecommendedJobs, viewInterestedInMe, viewJobDetail, viewConversations, readChat, viewProgress, readAccountState };
export type { ToolDef, ToolContext } from './types.js';
