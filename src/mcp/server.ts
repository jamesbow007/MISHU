/**
 * MISHU 的 MCP server —— 把 agent 工具层的工具暴露给任意 MCP 客户端
 * （Claude Code、别的 MCP 客户端、乃至以后接别的 agent）。
 *
 * ★ **stdio 传输的 stdout 是协议通道** —— 往 stdout 打一个字的日志，
 *   客户端那边就是一段 JSON 解析错误。
 *   所以：**所有日志走 stderr**（`console.error`），一个字都不许进 stdout。
 *
 * ★ **不重写工具逻辑** —— 工具层（`src/agent/tools/`）是唯一的真相，
 *   这里只做「MCP 协议形状 ↔ 工具层」的翻译。
 *   以后加工具，工具层改完这里自动就有，不用动两处。
 *
 * ★ **桥接不用自己管** —— `createBrowserClient()` 里的 `bridge.start()` 会自己判断：
 *   端口上已经有活着的桥接 → 连它；没有 → 自己当宿主。
 */
import { Server } from '@modelcontextprotocol/sdk/server/index.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { CallToolRequestSchema, ListToolsRequestSchema } from '@modelcontextprotocol/sdk/types.js';

/**
 * ★ 这里故意用**低层的 `Server`**（SDK 把它标了 deprecated）。
 *
 *   高层的 `McpServer.registerTool` 的 `inputSchema` 只吃 **Zod**
 *   （`AnySchema = ZodTypeAny | $ZodType`）——
 *   而工具层的 schema **本来就是 JSON Schema**（`ToolDef.parameters`，
 *   直接透传给模型最准，少一层 Zod 转换就少一层失真）。
 *   SDK 的弃用说明也留了口子：「Only use `Server` for advanced use cases」。
 */

import { bridge, bridgeStatus } from '../api/bridge.js';
import { sleep } from '../api/util.js';
import { ZHIPIN_TOOLS } from '../agent/tools/registry.js';
import { truncateToolResult } from '../agent/tools/format.js';
import type { ToolContext, ToolDef } from '../agent/tools/types.js';

/** 日志一律走 stderr —— stdout 是协议通道 */
function log(...args: unknown[]): void {
  console.error('[mishu-mcp]', ...args);
}

/**
 * 工具之间共享的东西 —— **模块级，跨调用存活**。
 *
 * ★ 为什么不是每次调用新建：
 *   「搜索岗位」的结果要留给「看岗位详情」按岗位名反查 ——
 *   agent 常是「先搜一批 → 再逐个看详情」，两次调用之间必须传得过去。
 */
const scratch: Record<string, any> = {};

/**
 * 结果被截断时，该让调用方怎么缩小范围 —— **按这个工具真实拥有的参数说**。
 *
 * ⚠️ 原来固定写「把「最多几个」调小再调一次」，但 read_chat 的参数叫「最多几条」、
 *    没有条数参数的工具照着调会撞 `additionalProperties: false` 的参数校验失败。
 */
function shrinkHint(tool: ToolDef): string {
  const props = ((tool.parameters as any)?.properties ?? {}) as Record<string, unknown>;
  if ('最多几个' in props) return '把「最多几个」调小再调一次';
  if ('最多几条' in props) return '把「最多几条」调小再调一次';
  return '换更具体的条件或翻页再调一次';
}

/**
 * 调工具前的预检 —— **把「等不到扩展」从「挂几分钟」变成「几秒内说清楚」**。
 *
 * 为什么要做：
 *   工具层要 cookie 才能干活，而 cookie 靠扩展回传。
 *   浏览器没开 / 扩展没加载 / 没登录 zhipin —— 这三种情况下
 *   底层会一直等到超时（实测能挂 3 分钟），用户只看到一句没头没脑的「超时」。
 *
 *   这里先花几秒确认「扩展连上了没」，没连上就直接告诉用户该做什么。
 *
 * ⚠️ **不猜状态、只等状态成立**：扩展没连上时它自己在重试（失败等 1 秒再来），
 *   所以这里就是**轮询等它连上**，给一个短窗口当兜底 —— 不是「等多久会好」。
 */
const PREFLIGHT_WINDOW_MS = Number(process.env.MISHU_MCP_PREFLIGHT_MS ?? 6_000);

const EXT_NOT_CONNECTED =
  '浏览器扩展没连上本地桥接（端口 39115）。请确认：\n' +
  '  ① Chrome 开着，且加载了 extension/ 目录里的那个扩展\n' +
  '  ② BOSS直聘 已登录（扩展要能读到登录态）\n' +
  '（桥接本身不需要你手动启动 —— 它会自己起来。）';

async function ensureExtension(): Promise<string | null> {
  // 先确保桥接在跑 —— 端口空着就自己当宿主
  await bridge.start().catch(() => {});
  const deadline = Date.now() + PREFLIGHT_WINDOW_MS;
  while (Date.now() < deadline) {
    const st = await bridgeStatus().catch(() => null);
    if (st?.connected) return null;
    await sleep(300);
  }
  return EXT_NOT_CONNECTED;
}

/**
 * ★ **串行锁** —— 同一时刻只跑一个工具调用。
 *
 * ★★ **真正的理由：防「关页竞态」**（不是防风控、也不是防排队）
 *
 *   扩展的 `/poll` **一次只处理一个任务**，再加上 bridge 的全局限速
 *   （列表类 3 秒/个、其他 1.2 秒/个）—— api 类工具本来就是串行的，
 *   **并发对它们没有速度收益**。
 *
 *   真正会被并发伤到的是 **page 类工具**（`view_job_detail`）：
 *     ① 它读不到 JD 时会**再发一个任务去轮询**（同一个页，第二次 executeScript）
 *        → 两个并发调用的任务序列会交错：A1 → B1 → A2 → B2
 *     ② 而它收尾关页用的是**快照差集** ——
 *        「这轮新开的页」是**推断**出来的（after − before），不是记账的，
 *        所以 A 结束时可能把**B 正在读的那个页**一起关掉
 *        → B 的 executeScript 落空 → B 报「打开岗位详情页失败」
 *
 *   全局串行让这种交错**根本不可能发生**。
 *
 * ⚠️ **为什么不修根因（把关页逻辑改精确）**：
 *    关页这块历史上出过事故 —— `page-transport.ts` 里明写着
 *    「**宁可漏关几个页，也不能误关**」（曾把关错页的代价写得很重）。
 *    为一个**已经被锁挡住**的场景去动它，风险 > 收益。
 *
 * ⚠️ **串行的代价**：排队的等待发生在 **MCP 客户端那一侧**，
 *    会吃掉客户端的预算 —— `MCP_TOOL_TIMEOUT` 默认 **75000ms**，
 *    而 bridge 的工具超时上限**也是 75 秒**（两个边界重合），
 *    所以另有 `CLIENT_SIDE_TIMEOUT_MS`（60 秒）兜底，让 bridge 的错误先到。
 *    单次调用必须远小于 75 秒（实测工具都在 20 秒内）。
 */
let toolChain: Promise<unknown> = Promise.resolve();

function serialize<T>(fn: () => Promise<T>): Promise<T> {
  const run = toolChain.then(fn, fn);
  toolChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

/**
 * 客户端侧的兜底超时。
 *
 * ★ **为什么需要它**：Claude Code 的 `MCP_TOOL_TIMEOUT` 默认 **75000ms**，
 *   而 bridge 的工具超时上限**也是 75 秒**（3 个窗口 × 25 秒）——
 *   **两个边界完全重合**。bridge 刚好耗满 75 秒才返回时，
 *   客户端那边已经先超时了，用户只看到一句没头没脑的「工具超时」，
 *   看不到 bridge 给出的具体原因（「扩展未响应」/「被风控」…）。
 *
 *   这里压到 60 秒 —— 比客户端的 75 秒短，让 **bridge 的错误先到**，
 *   用户能拿到能看懂的原因。
 */
const CLIENT_SIDE_TIMEOUT_MS = Number(process.env.MISHU_MCP_TOOL_TIMEOUT_MS ?? 60_000);

function withTimeout<T>(p: Promise<T>, ms: number, label: string): Promise<T> {
  let timer: NodeJS.Timeout | undefined;
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(
      () => reject(new Error(`工具「${label}」超过 ${Math.round(ms / 1000)} 秒还没返回（超时）`)),
      ms,
    );
    timer.unref?.();
  });
  return Promise.race([p, timeout]).finally(() => clearTimeout(timer)) as Promise<T>;
}

const server = new Server(
  { name: 'mishu', version: '0.4.0' },
  { capabilities: { tools: {} } },
);

/* ── 列工具 ── */
server.setRequestHandler(ListToolsRequestSchema, async () => ({
  tools: ZHIPIN_TOOLS.map((t) => ({
    name: t.name,
    title: t.label,
    description: `【${t.label}】${t.description}`,
    // 工具层本来就是 JSON Schema，直接用 —— 不做 Zod 转换（少一层失真）
    inputSchema: t.parameters as { type: 'object' },
    // ★ 读写风险注解原样透传（readOnlyHint / destructiveHint …）
    annotations: t.annotations,
  })),
}));

/* ── 调工具 ── */
server.setRequestHandler(CallToolRequestSchema, async (req) => {
  const name = req.params.name;
  const tool = ZHIPIN_TOOLS.find((t) => t.name === name);
  if (!tool) {
    const avail = ZHIPIN_TOOLS.map((t) => `${t.name}（${t.label}）`).join('、');
    return {
      content: [{ type: 'text' as const, text: `没有这个工具「${name}」。可用工具：${avail}。` }],
      isError: true,
    };
  }

  const args = (req.params.arguments ?? {}) as Record<string, unknown>;
  log(`调用 ${tool.name}(${tool.label})`, JSON.stringify(args).slice(0, 200));

  // ★ 串行执行 —— 详见上面 serialize() 的说明
  // ★ 纯本地工具（needsBrowser === false，就是 greet 三件套）**不排队**：它们不碰页面，
  //   而 stop_greet 要是排在一次 60 秒的浏览器调用后面，客户端 75 秒超时先到，
  //   用户只看到一句「工具超时」，根本不知道到底停没停。
  const run = async () => {
    // ★ 预检：扩展连上了吗？连不上就别进工具了 —— 进去了也是干等超时
    //   （MISHU_MCP_SKIP_PREFLIGHT=1 可跳过 —— 调试/自测用，
    //     跳过后工具照样会失败，只是失败得更慢，没有别的含义）
    // ★ 纯本地工具（读文件 / 起进程）不走预检 —— 没开浏览器时它们照样能用
    if (!process.env.MISHU_MCP_SKIP_PREFLIGHT && tool.needsBrowser !== false) {
      const notReady = await ensureExtension();
      if (notReady) {
        return { content: [{ type: 'text' as const, text: notReady }], isError: true };
      }
    }

    // 工具之间共享的东西
    // ★ **模块级** —— 跨调用共享（「搜索岗位」的结果要给「看岗位详情」反查用）。
    //   如果每次调用都新建，工具之间就没法传东西了。
    const ctx: ToolContext = {
      status: (text) => log('  ·', text),
      state: scratch,
    };

    try {
      const raw = await withTimeout(
        tool.handler(args as any, ctx),
        CLIENT_SIDE_TIMEOUT_MS,
        tool.label,
      );
      // ★ 截断保护 —— 工具层有 6000 字上限，但那是给主循环用的；
      //   MCP 这条路必须自己截（实测「搜索岗位」能返回 17000+ 字）。
      //   不截的话会全量灌进上下文，行为还取决于客户端怎么截 —— 不可控。
      const text = truncateToolResult(raw, shrinkHint(tool));
      if (text !== raw) {
        log(`  · 输出 ${raw.length} 字 → 截到 ${text.length} 字`);
      }
      return { content: [{ type: 'text' as const, text }] };
    } catch (e) {
      const msg = (e as Error)?.message ?? String(e);
      log('工具失败:', msg);
      return {
        content: [{ type: 'text' as const, text: `工具「${tool.label}」执行失败：${msg}` }],
        isError: true,
      };
    }
  };
  return tool.needsBrowser === false ? run() : serialize(run);
});

/* ── 起服务 ── */
const transport = new StdioServerTransport();
await server.connect(transport);
log(`已启动，暴露 ${ZHIPIN_TOOLS.length} 个工具：${ZHIPIN_TOOLS.map((t) => t.name).join(', ')}`);
