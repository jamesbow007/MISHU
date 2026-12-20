/** 主动打招呼的配置（data/greet-config.json，可缺省）。间隔是两个招呼之间的礼貌节奏。 */
import fs from 'node:fs';
import path from 'node:path';

import { DATA_DIR } from './llm.js';
import type { LlmConfig } from './llm.js';

export const CONFIG_FILE = path.join(DATA_DIR, 'greet-config.json');

export interface GreetConfig {
  pages: number;            // 每个期望职位翻几页推荐
  candidates: number;       // 一轮最多处理几个岗位（开详情页 + 问模型）
  perRound: number;         // 每轮最多打几个招呼（0 = 不限）
  roundGapSec: number;      // 两轮之间休息多久（秒）
  dailyLimit: number;       // 每天最多打几个招呼（0 = 不限）
  intervalMinSec: number;   // 两个招呼之间的随机间隔（秒）
  intervalMaxSec: number;
  cooldownDays: number;     // 同一位 HR 多少天内不再打扰（天）
  llm?: Partial<LlmConfig>; // 大模型配置（可被环境变量覆盖）
}

export const DEFAULT_CONFIG: GreetConfig = {
  pages: 1, candidates: 30, perRound: 20, dailyLimit: 0,
  roundGapSec: 300, intervalMinSec: 120, intervalMaxSec: 300, cooldownDays: 30,
};

/** 读配置（文件里没写的项用默认值） */
export function loadGreetConfig(): GreetConfig {
  let file: any = {};
  try { file = JSON.parse(fs.readFileSync(CONFIG_FILE, 'utf8')) ?? {}; } catch { /* 用默认值 */ }
  return { ...DEFAULT_CONFIG, ...file, llm: file.llm };
}

export function saveGreetConfig(cfg: GreetConfig): void {
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(CONFIG_FILE, JSON.stringify(cfg, null, 2), 'utf8');
}
