# MISHU

> BOSS直聘 个人自动化助手：
>
> - **自动投递**（`npm run watch`）：HR 向你发来招呼、你还没看过 → 自动回一份附件简历
> - **主动打招呼**（`npm run greet`）：从推荐岗位里挑和你匹配的 → 大模型逐条写开场白 → 主动联系 HR

---

## 安装

```bash
git clone https://github.com/jamesbow007/MISHU.git
cd MISHU
npm install
```

然后：

1. 打开 `chrome://extensions/`，右上角开启「开发者模式」
2. 点「加载已解压的扩展程序」，选项目里的 **`extension/`** 目录（图标亮着 = 已连上）
3. 用你日常那个 Chrome 登录 zhipin.com
4. 配一个大模型（只有「主动打招呼」需要）—— 任何 **OpenAI 兼容接口**都行：

```bash
cp .env.example .env
```

```
BASE_URL = "https://api.deepseek.com/v1"
API_KEY  = "sk-xxx"
MODEL    = "模型名"
```

---

## 自动投递

```bash
npm run watch
```

每 5 分钟扫一次「新招呼」里**带红点**的会话（红点 = 你还没点开过），自动发一份附件简历。
发送路径和你手动点「发简历 → 确定」一模一样，每一步都核对会话对没对上人，**对不上就停手**；
发完回服务端确认一次，确认到了才记「已投递」。同一个 HR 12 小时内不重复投。

| 参数 | 作用 |
|---|---|
| `--once` | 只跑一轮就退出 |
| `--dry-run` | 只扫描打印，一个不投 |
| `--limit N` | 本轮最多投 N 个 |
| `--bg` / `--stop` / `--status` | 后台跑 / 停掉 / 看状态 |

日志：`data/watch.log`。

---

## 主动打招呼

```bash
npm run greet -- --dry-run    # 先干跑：只打印挑了哪些岗位、开场白长什么样
npm run greet                  # 实跑，常驻，Ctrl+C 停
```

一轮的流程：

1. **找岗位** —— 只从职位页的**推荐区**抓（按你简历里的期望职位推荐的那批）
2. **逐个判断** —— 打开岗位详情页读 JD，交给大模型打分：匹配吗？值得打招呼吗？
3. **写开场白** —— 值得的，大模型**根据你简历的「个人优势」**单独写一句，一岗一句
4. **发出去** —— 在岗位页点「立即沟通」，只发**文字**；发完到服务端确认真的发出去了
5. **记账防重复** —— 按 **HR（人）** 去重：同一位 HR 30 天内不打扰（哪怕他挂了好几个岗位）

| 参数 | 作用 |
|---|---|
| `--once` | 只跑一轮 |
| `--dry-run` | 只看判断和文案，不发 |
| `--limit N` | 本轮最多打 N 个招呼 |

日志：`data/greet.log`（`tail -f` 实时跟）。

---

## MCP 接入（可选）

项目内置一个 MCP server（stdio），把 `src/agent/tools/` 里的 12 个工具暴露给 Claude Code 等 MCP 客户端；
工具实现只有一份，MCP 层只做协议翻译。

前提：Chrome 已加载 `extension/` 扩展并登录 zhipin —— 工具通过扩展在页面里执行。

### 启动方式

**不用手动启动** —— MCP 客户端会照下面的配置自己拉起这个 server。

```bash
npm run mcp   # 仅用于排查：确认进程能起来（起来后它安静等 stdin，Ctrl+C 退出）
```

在 MCP 客户端（以项目根 `.mcp.json` 为例）里配置 stdio 启动：

```json
{
  "mcpServers": {
    "mishu": {
      "command": "node",
      "args": [
        "<项目绝对路径>/node_modules/tsx/dist/cli.mjs",
        "<项目绝对路径>/src/mcp/server.ts"
      ]
    }
  }
}
```

### 工具清单（12 个）

| 类别 | 工具 | 说明 |
|---|---|---|
| 只读 | `read_resume`、`search_jobs`、`view_recommended_jobs`、`view_job_detail`、`view_conversations`、`read_chat` | 查询（读在线简历 / 岗位 / 会话），不修改平台状态 |
| 定位 | `select_chat` | 打开并选定当前对话框（后续写操作的目标） |
| 不可逆写 | `send_message`、`send_resume` | 发出后无法撤回，调用前必须先向用户确认 |
| 自动化（不可逆写） | `run_greet` | 在后台起一个独立的 greet 进程（主动打招呼，默认常驻多轮）；入参只覆盖本次运行，不改配置文件 |
| 自动化（只读） | `greet_status` | 查 greet 进度：进程在不在、今日已打招呼/上限、平台额度、日志尾部（可按行号增量轮询） |
| 自动化（控制） | `stop_greet` | 停掉后台 greet：先请求它在两次招呼之间优雅收工，等不到再强制结束 |

MCP 的 `annotations` 会标出 `readOnlyHint` / `destructiveHint`：
`send_message`、`send_resume` 是 `destructiveHint: true`，客户端应在执行前让用户确认；其余工具为只读或非破坏性操作。

### 行为与调参

- 日志全部走 stderr（stdout 是 MCP 协议通道）。
- 工具调用全局串行执行（避免页面竞态）；单次工具结果最多 6000 字。
- 环境变量：`MISHU_MCP_PREFLIGHT_MS`（扩展预检窗口，默认 6000）、
  `MISHU_MCP_TOOL_TIMEOUT_MS`（客户端侧兜底超时，默认 60000）、
  `MISHU_MCP_SKIP_PREFLIGHT=1`（调试时跳过扩展预检）。

### 自测

```bash
npm run mcp:selftest   # 离线：校验工具注册表 + MCP listTools / 注解 / 未知工具错误路径（不需要扩展）
npm run verify         # 实连：调用真实只读工具（需要 Chrome + 扩展 + 已登录）
```

## 配置

没有配置文件就全用默认值。想改就在 `data/greet-config.json` 写一个 JSON：

| 字段 | 默认 | 含义 |
|---|---|---|
| `intervalMinSec` / `intervalMaxSec` | 120 / 300 | 两个招呼之间随机间隔（秒） |
| `perRound` | 20 | 每轮最多打几个（0 = 不限） |
| `dailyLimit` | 0 | 每天最多打几个（0 = 不限） |
| `cooldownDays` | 30 | 同一位 HR 多久之内不再打扰（天） |
| `candidates` | 30 | 一轮最多处理几个岗位（开页面 + 问模型） |
| `roundGapSec` | 300 | 两轮之间歇多久（秒） |
| `pages` | 1 | 每个期望职位翻几页推荐 |

判断结果缓存 24 小时 —— 重复推的岗位不会重复问模型、重复花钱。

---

## 常见问题

**「扩展未响应」**
Chrome 没开，或扩展被停用了 —— 到 `chrome://extensions/` 里点一下 🔄。

**浏览器里 BOSS 页面越开越多？**
正常只会留一个。先 `npm run watch -- --tabs` 看一眼，多了就 `--cleanup-tabs` 清掉。

**改了扩展代码没生效**
Chrome 缓存住了 —— 跑 `npm run ext:reload` 让扩展自己重载。

---

## 许可

仅供个人使用。请遵守 BOSS直聘 用户协议 —— 自动化行为可能触发平台风控，账号风险自负。
