/**
 * 「启动主动打招呼」—— 在后台起一个**独立的 greet 进程**，立刻返回。
 *
 * ★ 为什么不是「跑完再返回」：greet 一轮要开详情页、问模型、按间隔等、页面发送、服务端确认，
 *   一轮几分钟到几十分钟；MCP 调用有 60 秒兜底超时 —— 只能「启动 + 立刻返回」，
 *   进度靠「查打招呼进度」（greet_status）轮询。
 *
 * ★ 进程独立于 MCP 客户端：detached + unref，客户端关掉也带不走它；不开窗口
 *   （greet 的 log() 本来就双写 data/greet.log，看进度用 greet_status）。
 *
 * ★★ 不可逆：greet 真的会向 HR 发招呼 —— 只有用户明确要求「用 greet 投递」时才该调它。
 */
import { spawn, type ChildProcess } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { DATA_DIR } from '../../../api/llm.js';
import { sleep } from '../../../api/util.js';
import { trim } from '../format.js';
import type { ToolDef } from '../types.js';
import { LOCK_FILE, READY_FILE, alive, briefCmdline, fileSize, probeGreetPid, readLockPid, readPidFile, readTextSince } from './greet-proc.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const LOG_FILE = path.join(DATA_DIR, 'greet.log');
/** 子进程的 stdout/stderr —— greet 的 console.error（早退原因）只走这里，不进 greet.log */
const OUT_FILE = path.join(DATA_DIR, 'greet-run.out');
/**
 * tsx 的两个加载器。★ 不用 `tsx/dist/cli.mjs`：它内部还会再 spawn 一个子进程，
 * 而 detached 时 Windows 会忽略 windowsHide（CREATE_NO_WINDOW 与 DETACHED_PROCESS 冲突），
 * 父进程没有控制台，那个子进程就会被系统分配一个**可见控制台（黑框）**。
 * 直接用 node + 这两个加载器跑，就只有一个进程、不弹窗（已实测）。
 */
const TSX_DIST = path.join(ROOT, 'node_modules', 'tsx', 'dist');
const TSX_PREFLIGHT = path.join(TSX_DIST, 'preflight.cjs');
const TSX_LOADER = pathToFileURL(path.join(TSX_DIST, 'loader.mjs')).href;
const SCRIPT = path.join(ROOT, 'src', 'scripts', 'greet.ts');
/**
 * 等 greet 写出**就绪标记**的上限 —— 兜底，不是「等多久会好」。
 * ★ 等的是「它真的起来了」：过了「配好模型 + 等到浏览器扩展（greet 自己最多等 15 秒）」才写。
 *   只等锁文件不够 —— 锁在模型/扩展检查之前就写了，等到锁也可能转头就退。
 */
const READY_WAIT_MS = 20_000;

export interface RunGreetArgs {
  间隔下限秒?: number;
  间隔上限秒?: number;
  本轮上限?: number;
  今日上限?: number;
  候选上限?: number;
  轮次间隔秒?: number;
  冷却天数?: number;
  每个期望翻几页?: number;
  只跑一轮?: boolean;
  干跑?: boolean;
}

function removeQuiet(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    /* 不存在就算了 */
  }
}

/** 读文件尾部若干字节（早退原因 / 日志尾部） */
function tail(file: string, bytes = 1200): string {
  try {
    const stat = fs.statSync(file);
    const len = Math.min(bytes, stat.size);
    if (len <= 0) return '';
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, stat.size - len);
      return buf.toString('utf8').trim();
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

export const runGreet: ToolDef<RunGreetArgs> = {
  name: 'run_greet',
  label: '启动主动打招呼',
  annotations: { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
  needsBrowser: false,
  description:
    '在后台启动一个独立的 greet 进程（主动打招呼：推荐岗位 → 模型判断+写开场白 → 页面发送 → 服务端确认），' +
    '**确认 greet 真的起来了才返回成功**（等它过了「配好模型 + 等到浏览器扩展」两关，最多 20 秒），不等到跑完。默认**常驻多轮**（一轮接一轮，轮间按间隔歇）。' +
    '★ **不可逆：greet 真的会向 HR 发招呼** —— 只有用户明确说「用 greet 投递 / 帮我打招呼」时才调它；' +
    '用户只是问进度时请调「查打招呼进度」（greet_status）。' +
    '所有参数都可省略：省略就用 data/greet-config.json 里的值（再没有就用内置默认），' +
    '传了只影响这一次运行，**不会改写配置文件**。启动后要查进展就反复调 greet_status。',
  parameters: {
    type: 'object',
    properties: {
      间隔下限秒: { type: 'number', description: '两个招呼之间随机间隔的下限（秒），对应配置 intervalMinSec' },
      间隔上限秒: { type: 'number', description: '两个招呼之间随机间隔的上限（秒），对应配置 intervalMaxSec' },
      本轮上限: { type: 'number', description: '这一轮最多打几个招呼；**0 或不传 = 用配置的 perRound**（配置里 perRound 为 0 才是「不限」）' },
      今日上限: { type: 'number', description: '今天最多打几个招呼，0 = 不限（对应配置 dailyLimit）' },
      候选上限: { type: 'number', description: '一轮最多处理几个岗位（开详情页 + 问模型），0 = 不限（对应配置 candidates）' },
      轮次间隔秒: { type: 'number', description: '两轮之间歇多久（秒），对应配置 roundGapSec' },
      冷却天数: { type: 'number', description: '同一位 HR 多少天内不再打扰，对应配置 cooldownDays' },
      每个期望翻几页: { type: 'number', description: '每个期望职位翻几页推荐，对应配置 pages' },
      只跑一轮: { type: 'boolean', description: '跑完一轮就退出（默认 false = 常驻多轮）' },
      干跑: { type: 'boolean', description: '只看不发，也不写判断缓存（默认 false = 真的会打招呼）' },
    },
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    /* ── ① 已在跑？（greet 自己也有锁；先查一遍免得白起一个进程） ── */
    let staleLockNote = '';
    const locked = readLockPid();
    if (locked && alive(locked)) {
      const { verdict, cmdline } = await probeGreetPid(locked);
      if (verdict === 'greet' || (verdict === 'unknown' && alive(locked))) {
        return `已经在跑了（PID ${locked}）—— 不重复启动。\n要查进度就调「查打招呼进度」（greet_status）。`;
      }
      // 锁里的 pid 已经不属于 greet（残留锁 + pid 复用）：清掉，否则新 greet 会被自己那道锁挡住
      removeQuiet(LOCK_FILE);
      staleLockNote = `（顺手清掉了残留的 data/greet.lock：里面的 PID ${locked} 现在是别的进程 —— ${briefCmdline(cmdline)}）`;
    }

    /* ── ② 入参 → CLI flag（不改写 data/greet-config.json） ── */
    const flags: string[] = [];
    const pushNum = (flag: string, v: unknown) => {
      if (v === undefined || v === null) return;
      const n = Number(v);
      if (Number.isFinite(n) && n >= 0) flags.push(flag, String(n));
    };
    pushNum('--interval-min', args.间隔下限秒);
    pushNum('--interval-max', args.间隔上限秒);
    pushNum('--limit', args.本轮上限);
    pushNum('--daily-limit', args.今日上限);
    pushNum('--candidates', args.候选上限);
    pushNum('--round-gap', args.轮次间隔秒);
    pushNum('--cooldown-days', args.冷却天数);
    pushNum('--pages', args.每个期望翻几页);
    if (args.只跑一轮) flags.push('--once');
    if (args.干跑) flags.push('--dry-run');

    /* ── ③ 起进程：detached + unref + 自己的输出文件，绝不占 MCP 的 stdio ── */
    ctx.status('启动 greet…');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    // 上一次运行留下的就绪标记必须先清掉 —— 否则会把「上次已经就绪」误当成这次起来了
    removeQuiet(READY_FILE);
    let spawnError = '';
    let exitCode: number | null = null;
    let child: ChildProcess;
    // ★ greet-run.out 是只追加的：记下这次从哪个字节开始写，失败时只看这一截（否则会贴出上一次运行的输出）
    const outStart = fileSize(OUT_FILE);
    const out = fs.openSync(OUT_FILE, 'a');
    try {
      child = spawn(process.execPath, ['--require', TSX_PREFLIGHT, '--import', TSX_LOADER, SCRIPT, ...flags], {
        cwd: ROOT,
        detached: true,
        stdio: ['ignore', out, out],
        windowsHide: true,
      });
    } finally {
      fs.closeSync(out);
    }
    child.unref();
    child.on('error', (e) => {
      spawnError = (e as Error).message;
    });
    child.on('exit', (code) => {
      exitCode = code;
    });

    /* ── ④ 等 greet 写出**就绪标记**（过了「配好模型 + 等到扩展」才写）—— 等状态，不等时长 ── */
    const deadline = Date.now() + READY_WAIT_MS;
    let pid: number | null = null;
    while (Date.now() < deadline) {
      if (exitCode !== null || spawnError) break;
      const p = readLockPid();
      if (p && readPidFile(READY_FILE) === p && alive(p)) {
        pid = p;
        break;
      }
      await sleep(250);
    }

    const 模式 = args.干跑 ? '干跑（一个字都不发）' : args.只跑一轮 ? '只跑一轮' : '常驻多轮';
    const 覆盖 = flags.length ? flags.join(' ') : '无（全部用 data/greet-config.json / 内置默认）';

    if (!pid) {
      const lockPid = readLockPid();
      const stillAlive = lockPid !== null && alive(lockPid);
      const lines = [
        stillAlive
          ? `⏳ 起了进程（PID ${lockPid}），但 ${Math.round(READY_WAIT_MS / 1000)} 秒内没等到它就绪。`
          : '❌ 起了进程，但没确认到 greet 起来了。',
        '',
      ];
      if (spawnError) lines.push(`起进程失败：${spawnError}`);
      if (exitCode !== null) lines.push(`进程已退出（退出码 ${exitCode}）。`);
      const outTail = readTextSince(OUT_FILE, outStart, 1200).trim();
      if (outTail) lines.push('', '进程输出尾部：', outTail);
      const logTail = tail(LOG_FILE, 600);
      if (logTail) lines.push('', 'greet.log 尾部：', logTail);
      lines.push('', '**没有发出任何招呼。**（就绪之前 greet 不会开任何一轮）');
      lines.push(
        stillAlive
          ? '它可能只是启动慢 —— 用「查打招呼进度」（greet_status）看它在做什么；要停就调「停止主动打招呼」（stop_greet）。'
          : '用「查打招呼进度」（greet_status）看最后几行日志找原因。',
      );
      return trim(lines.join('\n'));
    }

    return trim(
      [
        `✅ 已在后台启动 greet（PID ${pid}）—— 已确认就绪（模型配置、浏览器扩展都通了）。`,
        `模式 ${模式}`,
        `本次覆盖 ${覆盖}`,
        `日志 ${LOG_FILE}`,
        ...(staleLockNote ? [staleLockNote] : []),
        '',
        '要查进展就调「查打招呼进度」（greet_status），可以反复调；只看新增就把上次返回的「日志 共 N 行」+1 传给「从第几行开始」。',
        '（常驻多轮不会自己结束 —— 要停就调「停止主动打招呼」（stop_greet），它会让 greet 在两次招呼之间收工。）',
      ].join('\n'),
    );
  },
};