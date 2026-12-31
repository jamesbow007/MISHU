/**
 * MCP server 离线自测（不需要浏览器 / 扩展 / 登录）。
 *
 * 做两件事：
 *   ① 静态校验工具注册表：名字、label、description、JSON Schema、annotations 是否齐全；
 *   ② 启动真实的 stdio MCP server（跳过扩展预检），用 MCP Client 走 listTools、
 *      对比工具名/title/description/annotations/inputSchema，并验证未知工具的错误路径。
 *
 * 用法：npm run mcp:selftest
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { ZHIPIN_TOOLS } from '../agent/tools/registry.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const failures: string[] = [];

function check(cond: unknown, msg: string): void {
  if (!cond) failures.push(msg);
}

/* ── ① 工具注册表静态检查 ── */
const NAME_RE = /^[a-zA-Z0-9_-]+$/;
const seen = new Set<string>();

for (const t of ZHIPIN_TOOLS) {
  check(NAME_RE.test(t.name), '工具名不合法: ' + t.name);
  check(!seen.has(t.name), '工具名重复: ' + t.name);
  seen.add(t.name);
  check(typeof t.label === 'string' && t.label.length > 0, t.name + ' 缺少 label');
  check(typeof t.description === 'string' && t.description.length > 0, t.name + ' 缺少 description');
  check(!!t.parameters && (t.parameters as any).type === 'object', t.name + ' 的 parameters 不是 object schema');
  check(!!t.annotations && typeof t.annotations === 'object', t.name + ' 缺少 MCP annotations');
  const a = t.annotations ?? {};
  check(typeof a.readOnlyHint === 'boolean', t.name + ' 缺少 readOnlyHint');
  check(typeof a.destructiveHint === 'boolean', t.name + ' 缺少 destructiveHint');
  if (a.readOnlyHint === true) {
    check(a.destructiveHint === false, t.name + ' 标为只读却同时标为破坏性');
  }
}

const byName = new Map(ZHIPIN_TOOLS.map((t) => [t.name, t]));

/* 只读类（含草稿生成）：不修改环境 */
const READ_ONLY_TOOLS = [
  'read_resume',
  'search_jobs',
  'view_recommended_jobs',
  'view_job_detail',
  'view_conversations',
  'read_chat',
  'greet_status',
];
for (const name of READ_ONLY_TOOLS) {
  const t = byName.get(name);
  check(
    t?.annotations.readOnlyHint === true && t?.annotations.destructiveHint === false,
    name + ' 应标为只读（readOnlyHint=true, destructiveHint=false）',
  );
}

/* 定位类：会改变当前对话框，但不发送、不破坏 */
const sel = byName.get('select_chat');
check(
  sel?.annotations.readOnlyHint === false && sel?.annotations.destructiveHint === false,
  'select_chat 应标为非破坏性写操作（readOnlyHint=false, destructiveHint=false）',
);

/* 不可逆写类：发出无法撤回 */
for (const name of ['send_message', 'send_resume', 'run_greet']) {
  const t = byName.get(name);
  check(
    t?.annotations.readOnlyHint === false &&
      t?.annotations.destructiveHint === true &&
      t?.annotations.idempotentHint === false,
    name + ' 应标为不可逆写操作（readOnlyHint=false, destructiveHint=true, idempotentHint=false）',
  );
}

/* ── ② 真实 stdio MCP 协议检查 ── */
async function main(): Promise<void> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  env.MISHU_MCP_SKIP_PREFLIGHT = '1';

  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), path.join(ROOT, 'src/mcp/server.ts')],
    env,
  });
  const client = new Client({ name: 'mcp-selftest', version: '1.0.0' });
  await client.connect(transport);

  try {
    const listed = await client.listTools();
    check(
      listed.tools.length === ZHIPIN_TOOLS.length,
      'listTools 数量 ' + listed.tools.length + ' != 注册表 ' + ZHIPIN_TOOLS.length,
    );

    const listedNames = listed.tools.map((t) => t.name).sort().join(',');
    const regNames = ZHIPIN_TOOLS.map((t) => t.name).sort().join(',');
    check(listedNames === regNames, 'listTools 工具名与注册表不一致: ' + listedNames + ' vs ' + regNames);

    for (const t of listed.tools) {
      const def = byName.get(t.name);
      check(!!def, 'listTools 出现未知工具 ' + t.name);
      if (!def) continue;
      check(t.title === def.label, t.name + ' title 不一致');
      check(
        t.description === '【' + def.label + '】' + def.description,
        t.name + ' description 未按约定拼接',
      );
      const gotAnn = JSON.stringify(t.annotations ?? null);
      const wantAnn = JSON.stringify(def.annotations);
      check(gotAnn === wantAnn, t.name + ' annotations 未原样传递: ' + gotAnn + ' vs ' + wantAnn);
      check(
        !!t.inputSchema && (t.inputSchema as any).type === 'object',
        t.name + ' inputSchema 丢失',
      );
    }

    const bogus: any = await client.callTool({ name: 'no_such_tool', arguments: {} });
    const bogusText = (bogus.content ?? []).map((c: any) => c.text ?? '').join('\n');
    check(
      bogus.isError === true && bogusText.includes('没有这个工具'),
      '未知工具应返回 isError + 明确提示（实际: ' + JSON.stringify(bogus) + '）',
    );
  } finally {
    await client.close().catch(() => {});
  }

  if (failures.length) {
    console.error('✗ MCP 离线自测失败（' + failures.length + ' 项）：');
    for (const f of failures) console.error('  - ' + f);
    process.exit(1);
  }
  console.log(
    '✔ MCP 离线自测通过：' + ZHIPIN_TOOLS.length + ' 个工具；注解 / schema / listTools / 未知工具错误路径均正常',
  );
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
