/**
 * MCP 层端到端验证：用 MCP 客户端连接 src/mcp/server.ts，真实调用只读工具。
 * 需要：Chrome 开着 + 已加载 extension/ 扩展 + 已登录 zhipin。
 * 离线结构自测（不需要浏览器）用 npm run mcp:selftest。
 * 用法：npm run verify
 */
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');

function cleanEnv(): Record<string, string> {
  const env: Record<string, string> = {};
  for (const [k, v] of Object.entries(process.env)) {
    if (v !== undefined) env[k] = v;
  }
  return env;
}

function textOf(res: any): string {
  return (res?.content ?? []).map((c: any) => c.text ?? '').join('\n');
}

async function main() {
  const transport = new StdioClientTransport({
    command: process.execPath,
    args: [path.join(ROOT, 'node_modules/tsx/dist/cli.mjs'), path.join(ROOT, 'src/mcp/server.ts')],
    env: cleanEnv(),
  });
  const client = new Client({ name: 'verify', version: '1.0.0' });
  await client.connect(transport);
  console.log('✔ MCP 客户端已连接');

  const listed = await client.listTools();
  console.log('工具（' + listed.tools.length + ' 个）：' + listed.tools.map((t) => t.name).join(', '));

  async function call(name: string, args: Record<string, unknown>) {
    console.log('\n══════ ' + name + ' ══════');
    const res: any = await client.callTool({ name, arguments: args });
    if (res.isError) console.log('（isError=true）');
    console.log(textOf(res));
    return res;
  }

  await call('read_resume', {});
  await call('view_conversations', { 最多几个: 5 });

  await client.close();
  process.exit(0);
}

main().catch((e) => {
  console.error(e);
  process.exit(1);
});
