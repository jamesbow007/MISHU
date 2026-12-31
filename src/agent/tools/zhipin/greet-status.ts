/**
 * 「查打招呼进度」—— 只读、便宜、可以反复调（给主对话轮询用）。
 *
 * ★ 不碰浏览器、不起进程：只读 data/greet.lock（pid）、data/greet-run.json（本次运行**实际生效**的配置）、
 *   greet-state.json（今日统计/额度）、greet.log（尾部）。
 * ★ 日志可能很大（实测 21MB+），所以：
 *   · **增量扫** —— 记住上次扫到哪个字节、那是第几行，下次只扫新增部分；
 *   · **留尾部** —— 最近 500 行常驻内存，「最后 N 行」和「上次停止原因」都从这里取，不用重扫；
 *   · greet 自己会在启动时把超过 20MB 的日志轮转成 greet.log.1（见 src/scripts/greet.ts）。
 */
import fs from 'node:fs';
import path from 'node:path';
import { DATA_DIR } from '../../../api/llm.js';
import { loadGreetConfig } from '../../../api/greet-config.js';
import { loadGreetState, platformRemaining, quotaDoneToday, sentToday } from '../../../api/greet-state.js';
import { trim } from '../format.js';
import type { ToolDef } from '../types.js';
import { alive, readLockPid } from './greet-proc.js';

const LOG_FILE = path.join(DATA_DIR, 'greet.log');
const RUN_FILE = path.join(DATA_DIR, 'greet-run.json');
/** 日志超过这个大小就不读了（防一个失控的日志把工具拖死） */
const MAX_LOG_BYTES = 512 * 1024 * 1024;
const CHUNK = 1 << 20;
/** 尾部常驻多少行 —— 「最后 N 行」和找「上次停止原因」都从它取 */
const TAIL_KEEP = 500;
/** 头部指纹的字节数 —— 日志被轮转成新文件后，靠它认出「不是同一个文件了」 */
const FINGERPRINT_BYTES = 64;

export interface GreetStatusArgs {
  从第几行开始?: number;
  最多几行?: number;
}

/** greet 启动时写下的**本次运行实际生效**的配置（见 src/scripts/greet.ts 的 writeRunInfo） */
interface RunInfo {
  pid?: number;
  at?: string;
  mode?: string;
  limit?: number;
  dailyLimit?: number;
  intervalMinSec?: number;
  intervalMaxSec?: number;
  roundGapSec?: number;
}

interface LogView {
  /** 总行数；-1 = 日志太大没读 */
  total: number;
  first: number;
  lines: string[];
  /** 最近 TAIL_KEEP 行（找停止原因用） */
  tail: string[];
  mtime: number;
  size: number;
}

/** 增量扫描的检查点：offset 之前都是完整行，共 lineNo 行 */
interface LogCache {
  size: number;
  mtimeMs: number;
  offset: number;
  lineNo: number;
  total: number;
  tail: string[];
  fingerprint: string;
}

let cache: LogCache | null = null;

function decodeLine(b: Buffer): string {
  const s = b.toString('utf8');
  return s.endsWith('\r') ? s.slice(0, -1) : s;
}

function fingerprint(fd: number, size: number): string {
  const len = Math.min(FINGERPRINT_BYTES, size);
  if (len <= 0) return '';
  const buf = Buffer.allocUnsafe(len);
  fs.readSync(fd, buf, 0, len, 0);
  return buf.toString('base64');
}

/**
 * 从 from 字节起逐行回调（按字节找 \n，行内再解码 —— 换行不会出现在多字节字符中间，所以偏移是准的）。
 * 返回新的检查点：offset 只推进到「最后一个完整行」；末尾没换行的半行照样回调显示，
 * 但**不**计入检查点（它下次可能被补全，计进去就会重复数一行）。
 */
function scanFrom(
  fd: number,
  from: number,
  startLine: number,
  onLine: (line: string, lineNo: number) => void,
): { offset: number; lineNo: number; total: number } {
  const buf = Buffer.allocUnsafe(CHUNK);
  let pos = from;
  let lineNo = startLine;
  let partial: Buffer | null = null;
  let cpOffset = from;
  let cpLineNo = startLine;

  for (;;) {
    const n = fs.readSync(fd, buf, 0, CHUNK, pos);
    if (n <= 0) break;
    const chunk = buf.subarray(0, n);
    let start = 0;
    for (let i = 0; i < n; i++) {
      if (chunk[i] !== 0x0a) continue;
      const piece = chunk.subarray(start, i);
      const line = partial ? Buffer.concat([partial, piece]) : piece;
      partial = null;
      lineNo++;
      onLine(decodeLine(line), lineNo);
      start = i + 1;
    }
    pos += n;
    if (start < n) {
      const rest = chunk.subarray(start, n);
      partial = partial ? Buffer.concat([partial, rest]) : Buffer.from(rest);
    }
    if (partial) {
      cpOffset = pos - partial.length;
      cpLineNo = lineNo;
    } else {
      cpOffset = pos;
      cpLineNo = lineNo;
    }
  }

  let total = lineNo;
  if (partial && partial.length) {
    total++;
    onLine(decodeLine(partial), total);
  }
  return { offset: cpOffset, lineNo: cpLineNo, total };
}

/**
 * 读日志：数总行数 + 取一段行。
 * 不传 fromLine → 只留最后 maxLines 行；传了 → 取第 fromLine 行起最多 maxLines 行。
 * ★ 第二次起只扫新增部分（检查点 + 头部指纹）；文件被轮转/截断过就整份重扫。
 */
function readLog(file: string, fromLine: number | undefined, maxLines: number): LogView | null {
  let stat: fs.Stats;
  try {
    stat = fs.statSync(file);
  } catch {
    return null;
  }
  if (stat.size > MAX_LOG_BYTES) {
    return { total: -1, first: 0, lines: [], tail: [], mtime: stat.mtimeMs, size: stat.size };
  }

  const fd = fs.openSync(file, 'r');
  try {
    const fp = fingerprint(fd, stat.size);
    const reusable =
      cache !== null &&
      cache.fingerprint === fp &&
      cache.offset <= stat.size &&
      stat.mtimeMs >= cache.mtimeMs &&
      (fromLine === undefined || fromLine > cache.lineNo);

    const startOffset = reusable ? cache!.offset : 0;
    const startLine = reusable ? cache!.lineNo : 0;
    const tail = reusable ? cache!.tail.slice() : [];
    const picked: string[] = [];

    const cp = scanFrom(fd, startOffset, startLine, (line, no) => {
      tail.push(line);
      if (tail.length > TAIL_KEEP) tail.shift();
      if (fromLine !== undefined && no >= fromLine && picked.length < maxLines) picked.push(line);
    });

    cache = { size: stat.size, mtimeMs: stat.mtimeMs, offset: cp.offset, lineNo: cp.lineNo, total: cp.total, tail, fingerprint: fp };

    const lines = fromLine === undefined ? tail.slice(-maxLines) : picked;
    const first = fromLine === undefined ? Math.max(1, cp.total - lines.length + 1) : fromLine;
    return { total: cp.total, first, lines, tail, mtime: stat.mtimeMs, size: stat.size };
  } finally {
    fs.closeSync(fd);
  }
}

function readRunInfo(): RunInfo | null {
  try {
    const raw = JSON.parse(fs.readFileSync(RUN_FILE, 'utf8'));
    return raw && typeof raw === 'object' ? (raw as RunInfo) : null;
  } catch {
    return null;
  }
}

export const greetStatus: ToolDef<GreetStatusArgs> = {
  name: 'greet_status',
  label: '查打招呼进度',
  annotations: { readOnlyHint: true, destructiveHint: false, idempotentHint: true, openWorldHint: false },
  needsBrowser: false,
  description:
    '查主动打招呼（greet）的当前状况：进程在不在跑、本次运行的模式与实际生效的间隔/上限、今日已打招呼数与上限、' +
    '平台口径的剩余沟通额度、平台今天是否已提示额度用完，以及 data/greet.log 的尾部。' +
    '**只读、不碰浏览器、可以反复调** —— 启动 greet 之后就用它轮询进展；没开浏览器也能用。' +
    '想只看新增内容，就把上次返回的「日志 共 N 行」+1 传给「从第几行开始」。',
  parameters: {
    type: 'object',
    properties: {
      从第几行开始: { type: 'number', description: '只看这一行及之后的日志（轮询增量用：填上次返回的「共 N 行」+1）；不填就显示最后「最多几行」行' },
      最多几行: { type: 'number', description: '最多返回多少行日志，默认 30，最多 500' },
    },
    additionalProperties: false,
  },
  handler: async (args) => {
    const maxLines = Math.max(1, Math.min(TAIL_KEEP, Number(args.最多几行 ?? 30) || 30));
    const fromRaw = args.从第几行开始;
    const fromLine =
      fromRaw === undefined || fromRaw === null
        ? undefined
        : Math.max(1, Math.floor(Number(fromRaw) || 1));

    const pid = readLockPid();
    const running = pid !== null && alive(pid);

    const cfg = loadGreetConfig();
    const state = loadGreetState();
    const today = sentToday(state);
    const done = quotaDoneToday(state);
    const left = platformRemaining(state);

    // ★ 本次运行**实际生效**的配置：run_greet 传的覆盖值只在进程里生效，配置文件里没有
    const runInfo = running ? readRunInfo() : null;
    const mine = runInfo !== null && pid !== null && runInfo.pid === pid;
    const num = (v: unknown, fallback: number) => (typeof v === 'number' && Number.isFinite(v) ? v : fallback);
    const dailyLimit = mine ? num(runInfo!.dailyLimit, cfg.dailyLimit) : cfg.dailyLimit;
    const perRound = mine ? num(runInfo!.limit, cfg.perRound) : cfg.perRound;
    const iMin = mine ? num(runInfo!.intervalMinSec, cfg.intervalMinSec) : cfg.intervalMinSec;
    const iMax = mine ? num(runInfo!.intervalMaxSec, cfg.intervalMaxSec) : cfg.intervalMaxSec;
    const roundGap = mine ? num(runInfo!.roundGapSec, cfg.roundGapSec) : cfg.roundGapSec;

    const lines: string[] = [];
    lines.push(
      running
        ? `状态 运行中（PID ${pid}）`
        : pid
          ? `状态 没在跑（greet.lock 里的 PID ${pid} 已不存在）`
          : '状态 没在跑',
    );
    if (mine) {
      const mode = runInfo!.mode === 'dry-run' ? '干跑（一个字都不发）' : runInfo!.mode === 'once' ? '只跑一轮' : '常驻多轮';
      const at = runInfo!.at ? new Date(runInfo!.at).toLocaleString('zh-CN', { hour12: false }) : '未知时间';
      lines.push(`本次运行 ${mode}（${at} 开始）`);
    }
    lines.push(`今日已打招呼 ${today} 个 / 上限 ${dailyLimit > 0 ? dailyLimit : '不限'}`);
    if (left !== null) lines.push(`平台口径 今天已发起 ${state.stats.platform?.used ?? '?'} 个会话，还剩 ${left} 次`);
    if (done) {
      lines.push(
        `⛔ 平台今天已提示沟通上限（${new Date(done.at).toLocaleString('zh-CN', { hour12: false })}）：${done.detail}`,
      );
    }
    lines.push(
      `配置 间隔 ${iMin}~${iMax} 秒 · 每轮上限 ${perRound || '不限'} · 轮间歇 ${roundGap} 秒` +
        `（${mine ? '本次运行的实际值' : '来自 data/greet-config.json'}）`,
    );

    const log = readLog(LOG_FILE, fromLine, maxLines);
    if (!log) {
      lines.push('', `日志 ${LOG_FILE} 还不存在（greet 没跑过）。`);
      return trim(lines.join('\n'));
    }
    if (log.total < 0) {
      lines.push('', `日志太大（${log.size} 字节），不读。`);
      return trim(lines.join('\n'));
    }

    lines.push('', `日志 共 ${log.total} 行 · 最后写入 ${new Date(log.mtime).toLocaleString('zh-CN', { hour12: false })}`);
    if (log.lines.length) {
      lines.push(`—— 第 ${log.first}–${log.first + log.lines.length - 1} 行 ——`);
      lines.push(...log.lines);
    } else {
      lines.push('（这一段没有新行）');
    }

    if (!running) {
      // ★ 在常驻的尾部里找，不受「这次返回了哪几行」影响（增量轮询时那行通常不在切片里）
      const stop = [...log.tail].reverse().find((l) => l.includes('⛔') || l.includes('❌'));
      if (stop) lines.push('', `上次停止原因：${stop.trim()}`);
    }
    lines.push('', '轮询：把上面的「共 N 行」+1 传给「从第几行开始」，就只看新增。');
    return trim(lines.join('\n'));
  },
};