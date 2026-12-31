/**
 * 工具的类型契约。
 *
 * 三条准则（写工具前先定死，否则每个工具都会跑偏）：
 *
 * ① **参数用「用户的词」，不用「系统的词」**
 *    ✗ get_job(jobId, securityId, lid)
 *    ✓ 看岗位详情(岗位链接或名称)
 *    —— securityId / lid 是拼 URL 的内部细节，模型不该知道、也不该被要求填。
 *
 * ② **返回值是「能直接进上下文的话」，不是原始 JSON**
 *    模型读到的是一段人话 + 少量结构化标识（链接、jobId），
 *    不是 40 个字段的裸 JSON。
 *
 * ③ **写工具必须能单独试用**
 *    工具描述里写清副作用（例：「发之前一定会弹确认卡片」），
 *    模型看到自己调的工具有这个副作用，就知道该怎么向用户交代。
 */

/**
 * 「搜索岗位」的结果缓存 —— 让「看岗位详情」能按岗位名反查。
 *
 * ★ 为什么需要它：
 *   「看岗位详情」按**岗位名**找岗位时，原来的兜底路径只翻**推荐区**
 *   （`listExpects` + `listRecommendJobs`）——
 *   而 agent 的岗位大多来自「搜索岗位」，**推荐区里根本没有它们**。
 *   实测（2026-11-22，干净会话实测）：模型拿搜索结果的岗位名去查详情，
 *   **5 次全没找到**，最后改用链接才成功。
 *
 *   所以搜索工具把结果留一份在这儿，详情工具先查它，查不到再退回推荐区。
 */
export interface SearchEntry {
  jobId: string;
  securityId: string;
  lid: string;
  name: string;
  /** ⚠️ 搜索结果里的公司名是**脱敏**的（「某知名互联网公司」） */
  company: string;
}

/**
 * MCP 工具注解 —— 告诉客户端这个工具是否会修改环境、是否有不可逆副作用。
 *
 * 字段含义与 MCP 规范一致（都只是 hint，客户端可以据此决定要不要向用户确认）。
 */
export interface ToolAnnotations {
  /** 只读：不修改任何环境状态 */
  readOnlyHint?: boolean;
  /** 破坏性：可能产生不可撤销的外部副作用（发消息、投简历） */
  destructiveHint?: boolean;
  /** 幂等：同参数重复调用不会产生额外影响 */
  idempotentHint?: boolean;
  /** 与开放外部世界交互（BOSS 平台） */
  openWorldHint?: boolean;
}

export interface ToolContext {
  /** 把进度推给用户（对话框里显示） */
  status: (text: string) => void;
  /** 本轮共享状态（工具之间传东西用） */
  state: Record<string, any>;
  /**
   * 向用户要一个决定（勾选 / 确认）。
   *
   * ⚠️ MCP 路径没有这个能力 —— 不可逆写操作由 MCP 客户端根据 annotations
   *    （destructiveHint）自行向用户确认；以后本地 Agent 主循环若需要确认卡片再实现。
   */
  ask?: (card: { kind: 'checkboxes' | 'confirm'; title: string; options?: any[]; body?: string }) => Promise<any>;
}

export interface ToolDef<P = any> {
  /**
   * 给模型的 function name —— **必须匹配 `^[a-zA-Z0-9_-]+$`**。
   *
   * ⚠️ 中文名会被服务端直接 400 拒（实测 DeepSeek：
   *    "Invalid 'tools[0].function.name': string does not match pattern"）——
   *    注意**参数名**用中文没问题（那是 JSON 的键，不是标识符）。
   */
  name: string;
  /** 中文名 —— 给人看、提示词里用；模型靠 description 理解它对应哪个功能 */
  label: string;
  /** MCP 工具注解 —— 是否只读 / 是否有不可逆副作用 */
  annotations: ToolAnnotations;
  /** 给模型看的：什么时候用、前置条件、副作用 */
  description: string;
  /** JSON Schema —— 模型按这个填参数 */
  parameters: Record<string, unknown>;
  /**
   * 这个工具要不要浏览器扩展（默认 true）。
   *
   * 纯读本地文件 / 只起进程的工具体不该走扩展预检 —— 没开浏览器时预检会白等几秒，
   * 然后报「扩展没连上」，把一个本来能用的工具说成不可用。
   */
  needsBrowser?: boolean;
  handler: (args: P, ctx: ToolContext) => Promise<string>;
}

/**
 * 工具结果的统一形状。
 *
 * 为什么不让工具直接返回裸对象：
 * agent 的上下文里每多一个字段就多一份 token，而且模型要用它做判断时
 * 往往只需要其中几项。**先筛成一段话再给模型**。
 */
export interface ToolResult {
  /** 给模型看的正文 */
  text: string;
  /** 给程序用的结构化数据（不进上下文） */
  data?: any;
}
