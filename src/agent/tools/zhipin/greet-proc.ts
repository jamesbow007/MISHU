/**
 * greet 进程的身份核对 —— 「启动主动打招呼」「停止主动打招呼」共用。
 *
 * ★ 为什么不能只看「锁里的 pid 还活着」：pid 会被系统复用。锁文件残留（greet 崩溃、或异常退出没清锁）
 *   之后，那个数字可能已经属于一个毫不相干的进程 —— 照着它 taskkill /T /F 会杀掉一整棵无关进程树。
 *   所以动手之前先核对：那个 pid 的命令行里到底是不是 greet.ts。
 *
 * ★ 核不出来（查不到命令行 / 没有 PowerShell）时返回 'unknown'，**不当作「不是 greet」** ——
 *   宁可退回原来那种谨慎做法（按在跑处理），也不能因为查不到就乱杀或乱放行。
 */
import { execFile } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../../api/llm.js';

export const LOCK_FILE = path.join(DATA_DIR, 'greet.lock');
/** 就绪标记 —— greet 过了「配好模型 + 等到浏览器扩展」两关才写，内容是它的 pid */
export const READY_FILE = path.join(DATA_DIR, 'greet.ready');

/** 读一个只装着 pid 的文件；读不到 / 不是正整数 → null */
export function readPidFile(file: string): number | null {
  try {
    const pid = Number(fs.readFileSync(file, 'utf8').trim());
    return Number.isFinite(pid) && pid > 0 ? pid : null;
  } catch {
    return null;
  }
}

export function readLockPid(): number | null {
  return readPidFile(LOCK_FILE);
}

export function alive(pid: number): boolean {
  try {
    process.kill(pid, 0);
    return true;
  } catch {
    return false;
  }
}

export type PidVerdict = 'greet' | 'other' | 'unknown';

export interface PidProbe {
  verdict: PidVerdict;
  /** 查到的命令行（查不到为 null） */
  cmdline: string | null;
}

/** 命令行里同时有 greet.ts 和 node/tsx 才算 greet（挡掉「路径里碰巧带 greet.ts 的别的进程」） */
export function classifyCommandLine(cmdline: string | null): PidVerdict {
  if (cmdline === null) return 'unknown';
  return /greet\.ts/i.test(cmdline) && /node|tsx/i.test(cmdline) ? 'greet' : 'other';
}

async function readCommandLine(pid: number): Promise<string | null> {
  if (process.platform !== 'win32') {
    try {
      const raw = fs.readFileSync(`/proc/${pid}/cmdline`, 'utf8').replace(/\0/g, ' ').trim();
      return raw || null;
    } catch {
      return null;
    }
  }
  // pid 已经校验成正整数，拼进 -Filter 不会注入
  const ps = `Get-CimInstance Win32_Process -Filter "ProcessId=${pid}" | Select-Object -ExpandProperty CommandLine`;
  return new Promise((resolve) => {
    execFile(
      'powershell',
      ['-NoProfile', '-NonInteractive', '-Command', ps],
      { windowsHide: true, timeout: 8_000 },
      (err, stdout) => {
        if (err) return resolve(null);
        const out = String(stdout ?? '').trim();
        resolve(out || null);
      },
    );
  });
}

export async function probeGreetPid(pid: number): Promise<PidProbe> {
  const cmdline = await readCommandLine(pid);
  return { verdict: classifyCommandLine(cmdline), cmdline };
}

/** 文件大小（不存在按 0 算） */
export function fileSize(file: string): number {
  try {
    return fs.statSync(file).size;
  } catch {
    return 0;
  }
}

/** 只读：读文件里 offset 之后新写的内容（最多 maxBytes）—— 用来「只看这一次运行写的那一截」 */
export function readTextSince(file: string, offset: number, maxBytes = 64 * 1024): string {
  try {
    const size = fs.statSync(file).size;
    if (size <= offset) return '';
    const len = Math.min(maxBytes, size - offset);
    const fd = fs.openSync(file, 'r');
    try {
      const buf = Buffer.allocUnsafe(len);
      fs.readSync(fd, buf, 0, len, offset);
      return buf.toString('utf8');
    } finally {
      fs.closeSync(fd);
    }
  } catch {
    return '';
  }
}

/** 命令行摘要（给人看，别把一长串路径糊进结果） */
export function briefCmdline(cmdline: string | null): string {
  if (!cmdline) return '（查不到命令行）';
  const s = cmdline.replace(/\s+/g, ' ').trim();
  return s.length > 120 ? `${s.slice(0, 120)}…` : s;
}