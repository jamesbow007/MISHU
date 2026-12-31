/**
 * 「停止主动打招呼」—— 让后台那个 greet 进程收工。
 *
 * ★ 优先**优雅停止**：写 data/greet.stop，greet 在**两次招呼之间**看到就收工
 *   （自己收标签页、释放锁、清停止请求），绝不打断正在发的那一条。
 * ★ 等不到就**强制结束**（Windows 用 taskkill /T /F）—— 这时可能留下孤儿标签页，
 *   也可能有一条「已经发出去但没确认」的消息，要用「看聊天记录」核对。
 *
 * ★ 不碰浏览器、不碰桥接：POST /shutdown 停的是**桥接宿主**，宿主可能是别的进程
 *   （MCP server / watch），所以这条通道一律不用。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../../api/llm.js';
import { sleep } from '../../../api/util.js';
import { trim } from '../format.js';
import type { ToolDef } from '../types.js';
import { LOCK_FILE, READY_FILE, alive, briefCmdline, fileSize, probeGreetPid, readLockPid, readTextSince } from './greet-proc.js';

const STOP_FILE = path.join(DATA_DIR, 'greet.stop');
const LOG_FILE = path.join(DATA_DIR, 'greet.log');

export interface StopGreetArgs {
  最多等待秒?: number;
}



function removeQuiet(file: string): void {
  try {
    fs.unlinkSync(file);
  } catch {
    /* 不存在就算了 */
  }
}

/** 强制结束（连同它的子进程树） */
async function hardKill(pid: number): Promise<void> {
  if (process.platform === 'win32') {
    await new Promise<void>((resolve) => {
      execFile('taskkill', ['/PID', String(pid), '/T', '/F'], () => resolve());
    });
    return;
  }
  try {
    process.kill(pid, 'SIGKILL');
  } catch {
    /* 已经不在了 */
  }
}

export const stopGreet: ToolDef<StopGreetArgs> = {
  name: 'stop_greet',
  label: '停止主动打招呼',
  annotations: { readOnlyHint: false, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  needsBrowser: false,
  description:
    '停掉后台正在跑的 greet（主动打招呼）进程。' +
    '先请求它**优雅收工**：greet 会在两次招呼之间停下，自己收标签页、释放锁 —— 不会打断正在发的那一条。' +
    '等不到就强制结束（会留下孤儿标签页；正在发的那条可能已经发出去了，只是没确认）。' +
    '没在跑时调用不会报错，会如实说「没在跑」。' +
    '停完想看停在哪一步就调「查打招呼进度」（greet_status）。',
  parameters: {
    type: 'object',
    properties: {
      最多等待秒: { type: 'number', description: '等 greet 自己收工最多等几秒（默认 20，最多 40）；超时就强制结束' },
    },
    additionalProperties: false,
  },
  handler: async (args, ctx) => {
    const waitSec = Math.max(1, Math.min(40, Number(args.最多等待秒 ?? 20) || 20));
    const pid = readLockPid();

    /* ── ① 没在跑 ── */
    if (pid === null) {
      removeQuiet(STOP_FILE);
      return '没在跑（没有 data/greet.lock）。';
    }
    if (!alive(pid)) {
      removeQuiet(STOP_FILE);
      removeQuiet(READY_FILE);
      if (readLockPid() === pid) removeQuiet(LOCK_FILE);
      return `没在跑（锁里的 PID ${pid} 已不存在）—— 已清掉残留的锁和停止请求。`;
    }

    /* ── ①b 身份核对：锁里的 pid 真的是 greet 吗（pid 会被系统复用） ── */
    const first = await probeGreetPid(pid);
    if (first.verdict === 'other') {
      removeQuiet(STOP_FILE);
      removeQuiet(READY_FILE);
      if (readLockPid() === pid) removeQuiet(LOCK_FILE);
      return trim(
        [
          `没在跑：锁里的 PID ${pid} 已经不是 greet 进程（${briefCmdline(first.cmdline)}）。`,
          '已清掉残留的锁和停止请求 —— **没有结束任何进程**。',
        ].join('\n'),
      );
    }
    const unverified = first.verdict === 'unknown' ? '（没能核对进程身份，仍按 greet 处理）' : '';

    /* ── ② 优雅：写停止请求，等它自己在两次招呼之间收工 ── */
    ctx.status('请求 greet 收工…');
    fs.mkdirSync(DATA_DIR, { recursive: true });
    // 记下写停止请求那一刻的日志位置 —— 之后 greet 写下的「收到停止请求」就在这之后
    const logOffset = fileSize(LOG_FILE);
    fs.writeFileSync(STOP_FILE, new Date().toISOString(), 'utf8');

    const deadline = Date.now() + waitSec * 1000;
    while (Date.now() < deadline && alive(pid)) await sleep(250);

    if (!alive(pid)) {
      removeQuiet(STOP_FILE);
      removeQuiet(READY_FILE);
      if (readLockPid() === pid) removeQuiet(LOCK_FILE);
      // ★ 别急着说「优雅收工」：进程退出也可能是它自己退的（额度用完 / 平台拦住 / 跑完一轮 / 出错）。
      //   只有日志里确实出现了「收到停止请求」才敢这么断言 —— 否则就是给不可逆的状态打包票。
      const sawStop = readTextSince(LOG_FILE, logOffset).includes('收到停止请求');
      return trim(
        sawStop
          ? [
              `✅ 已停止（PID ${pid}，优雅收工）。`,
              '它是在两次招呼之间停的：自己收了标签页、释放了锁，没有打断正在发的那一条。',
              '要确认停在哪一步就调「查打招呼进度」（greet_status）。',
            ].join('\n')
          : [
              `⚠️ 进程已退出（PID ${pid}），但没看到它收到停止请求的收工记录。`,
              '它多半是自己退的（额度用完 / 平台拦住 / 跑完一轮 / 出错），不是被这次停止请求叫停的 ——',
              '· 标签页可能没收干净',
              '· 如果正好卡在发送中，那条消息**可能已经发出去了**，只是没确认 —— 用「看聊天记录」核对',
              '要弄清它为什么退就调「查打招呼进度」（greet_status）看最后几行。',
            ].join('\n'),
      );
    }

    /* ── ③ 兜底：强制结束 ── */
    ctx.status('等不到它自己收工，强制结束…');
    // ★ 动手前再核一次身份：等了这么久，pid 完全可能已经易主 —— 杀错一整棵进程树的代价太大
    const again = await probeGreetPid(pid);
    if (again.verdict === 'other') {
      removeQuiet(STOP_FILE);
      removeQuiet(READY_FILE);
      if (readLockPid() === pid) removeQuiet(LOCK_FILE);
      return trim(
        [
          `❌ 没有强制结束：PID ${pid} 现在已经不是 greet 进程（${briefCmdline(again.cmdline)}）。`,
          '锁和停止请求已清掉 —— **没有结束任何进程**。',
        ].join('\n'),
      );
    }
    await hardKill(pid);
    for (let i = 0; i < 20 && alive(pid); i++) await sleep(250);
    const dead = !alive(pid);
    removeQuiet(STOP_FILE);
    removeQuiet(READY_FILE);
    if (readLockPid() === pid) removeQuiet(LOCK_FILE);

    return trim(
      [
        dead
          ? `⚠️ 已强制结束（PID ${pid}）—— 它没在 ${waitSec} 秒内自己收工。${unverified}`
          : `❌ 强制结束失败：PID ${pid} 还在跑。${unverified}`,
        '',
        '强制结束的后果：',
        '· 可能留下孤儿标签页（greet 来不及收）',
        '· 如果正好卡在发送中，那条消息**可能已经发出去了**，只是没确认 —— 用「看聊天记录」核对',
        '',
        '锁和停止请求已清掉；要重新开始就调「启动主动打招呼」。',
      ].join('\n'),
    );
  },
};