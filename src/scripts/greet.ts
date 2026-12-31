/** 主动打招呼（npm run greet）：推荐岗位 → 模型判断+写开场白 → 页面发送 → 服务端确认。参数：--dry-run / --once / --limit N */
import fs from 'node:fs';
import path from 'node:path';
import { bridge, bridgeStatus } from '../api/bridge.js';
import { createBrowserClient } from '../api/browser-client.js';
import { loadGreetConfig, type GreetConfig } from '../api/greet-config.js';
import { greetInPage, openJobPage, verifyGreeting, type JobPage } from '../api/greet.js';
import {
  backfillBosses, greetedRecently, JUDGE_TTL_MS, loadGreetState, loadJudgeCache, localDay, notePlatformQuota,
  noteQuotaDone, platformRemaining, quotaDoneToday, recordGreeting, saveGreetState, saveJudgeCache, sentToday, type GreetState,
} from '../api/greet-state.js';
import { fetchJobDetail, listExpects, listRecommendJobs, RateLimitedError, type Job } from '../api/jobs.js';
import { DATA_DIR, loadLlmConfig, llmMissingHint, type LlmConfig } from '../api/llm.js';
import { judgeJobs, type Judgement } from '../api/match.js';
import { closeTabs, closeTabsOpenedSince, tabIdsSnapshot, type TabSnapshot } from '../api/page-transport.js';
import { profileSignature, readMyProfile } from '../api/resume.js';
import { sleep, sleepUnless } from '../api/util.js';

const LOG_FILE = path.join(DATA_DIR, 'greet.log');
const EXPECT_CACHE_FILE = path.join(DATA_DIR, 'greet-expects.json');
/** 期望项接口失败时，最多沿用多久前的缓存 */
const EXPECT_FALLBACK_MAX_AGE_MS = 24 * 60 * 60 * 1000;
const LOCK_FILE = path.join(DATA_DIR, 'greet.lock');
/** 停止请求文件 —— 「停止主动打招呼」工具写它，greet 在**两次招呼之间**看到就收工 */
const STOP_FILE = path.join(DATA_DIR, 'greet.stop');
/** 就绪标记 —— greet 过了「配好模型 + 等到浏览器扩展」两关才写，内容是它的 pid（「启动主动打招呼」等它来确认真起来了） */
const READY_FILE = path.join(DATA_DIR, 'greet.ready');
/** 本次运行**实际生效**的配置 —— 「查打招呼进度」据此显示（覆盖值只在进程里，配置文件里没有） */
const RUN_FILE = path.join(DATA_DIR, 'greet-run.json');
/** 日志超过这个大小，就在**刚拿到锁**时轮转一次 */
const LOG_MAX_BYTES = 20 * 1024 * 1024;
/** 平台把整条路拦死的失败 —— 遇到就收工，不拿下一个岗位去白烧模型调用 */
const BLOCKING_STEPS = new Set(['quota-exhausted', 'notice-blocked', 'captcha']);
/** 连续这么多次没发出去就收工（平台多半在限流） */
const MAX_CONSECUTIVE_FAILS = 3;
const PLATFORM_WIPED = '平台的沟通机会已用完（按它自己报的数）';

let stopAll: string | null = null;
/** 当前这轮用的标签页（整轮只开一个，反复导航）；退出钩子靠它收孤儿页 */
let roundTabId: number | null = null;
/** 轮次开始前的标签页快照（收掉页面自己多开的那些） */
let roundTabsBefore: TabSnapshot | null = null;

const argv = process.argv.slice(2);
const has = (f: string) => argv.includes(f);
const valOf = (f: string) => { const i = argv.indexOf(f); return i >= 0 ? argv[i + 1] : undefined; };
const num = (f: string, d: number) => { const n = Number(valOf(f)); return Number.isFinite(n) && n >= 0 ? n : d; };

function log(msg: string) {
  const line = `${new Date().toLocaleString('zh-CN', { hour12: false })} ${msg}`;
  console.log(line);
  try { fs.mkdirSync(DATA_DIR, { recursive: true }); fs.appendFileSync(LOG_FILE, line + '\n', 'utf8'); } catch { /* 忽略 */ }
}

/** 内存快照（排查跑久后 heap OOM 用） */
function mem(tag: string) {
  const m = process.memoryUsage();
  const mb = (n: number) => Math.round(n / 1024 / 1024);
  log(`  [内存] ${tag} rss ${mb(m.rss)}MB · heap ${mb(m.heapUsed)}/${mb(m.heapTotal)}MB · 外部 ${mb(m.external)}MB`);
}

/** 今天已投递 / 上限（只数真正发出去的） */
function progressLine(state: GreetState, cfg: GreetConfig) {
  const done = quotaDoneToday(state), left = platformRemaining(state);
  const platform = done?.used !== undefined ? `（平台口径：今天已发起 ${done.used} 个会话）`
    : left !== null ? `（平台口径：还剩 ${left} 次沟通机会）` : '';
  log(`  [今天已投递 ${sentToday(state)} / 上限 ${cfg.dailyLimit > 0 ? cfg.dailyLimit : '不限'}]${platform}`);
}

/** 等扩展连上（看它最近一次轮询的新鲜度） */
async function waitForExtension(timeoutMs: number): Promise<boolean> {
  const deadline = Date.now() + timeoutMs;
  for (;;) {
    const st = await bridgeStatus();
    if (st && typeof st.lastPoll === 'number' && Date.now() - st.lastPoll < 30_000) return true;
    if (Date.now() >= deadline) return false;
    await sleep(1000);
  }
}

/* ---------------- 收集岗位 ---------------- */

/** 只走职位页「推荐」区，按 jobId 去重；撞风控（code=37）立刻停掉剩余列表请求 */
async function collectJobs(cfg: GreetConfig): Promise<Job[]> {
  const out = new Map<string, Job>();
  try {
    const expects = await loadExpects();
    if (!expects.length) {
      log('⚠️ 当前没有期望岗位 —— 请先到 BOSS 直聘「求职期望」添加期望岗位，本轮不投递。');
      stopAll = '没有期望岗位，请先在 BOSS 直聘添加期望岗位后再运行';
      return [];
    }
    log(`期望工作 ${expects.length} 项：${expects.map((e) => `${e.positionName}（${e.locationName}）`).join('、')}`);
    for (const e of expects) {
      let blocked = false;
      for (let p = 1; p <= cfg.pages; p++) {
        try {
          const jobs = await listRecommendJobs(e, p);
          log(`  推荐 ${e.positionName}（${e.locationName}）第 ${p} 页：${jobs.length} 条`);
          for (const j of jobs) if (j.jobId && !out.has(j.jobId)) out.set(j.jobId, j);
        } catch (err) {
          if (err instanceof RateLimitedError) { blocked = true; log('  ⚠️ 被风控了 —— 停止本轮剩下的列表请求（已拿到的照常用）'); break; }
          log('  ⚠️ 推荐页失败：' + (err as Error).message);
        }
      }
      if (blocked) break;
    }
  } catch (e) {
    log((e instanceof RateLimitedError ? '  ⚠️ 期望项被风控挡了 —— 停止本轮剩下的列表请求' : '⚠️ 读推荐区失败：' + (e as Error).message));
  }
  return [...out.values()];
}

/** 期望项每轮现取（BOSS 上删改期望要立刻反映到日志和推荐）；只有取不到且缓存未超过上限时才退回缓存 */
async function loadExpects(): Promise<Awaited<ReturnType<typeof listExpects>>> {
  try {
    const list = await listExpects();
    try {
      fs.mkdirSync(DATA_DIR, { recursive: true });
      fs.writeFileSync(EXPECT_CACHE_FILE, JSON.stringify({ at: Date.now(), list }), 'utf8');
    } catch { /* 忽略 */ }
    return list;
  } catch (e) {
    if (e instanceof RateLimitedError) throw e;
    let cached: { at?: number; list?: unknown } | null = null;
    try { cached = JSON.parse(fs.readFileSync(EXPECT_CACHE_FILE, 'utf8')); } catch { /* 没有缓存 */ }
    if (cached && Array.isArray(cached.list) && cached.list.length > 0) {
      const at = Number(cached.at ?? 0);
      const age = Date.now() - at;
      if (Number.isFinite(at) && at > 0 && age >= 0 && age < EXPECT_FALLBACK_MAX_AGE_MS) {
        const mins = Math.max(0, Math.round(age / 60000));
        log(`  ⚠️ 读期望项失败（${(e as Error).message}）—— 沿用上次缓存（${cached.list.length} 项，${mins} 分钟前取的）`);
        return cached.list;
      }
      if (Number.isFinite(at) && at > 0 && age >= EXPECT_FALLBACK_MAX_AGE_MS) {
        log(`  ⚠️ 读期望项失败（${(e as Error).message}）—— 上次缓存已过期（${Math.round(age / 60000)} 分钟前取的），不沿用`);
      }
    }
    throw e;
  }
}

/** 粗筛只挡已经联系过的（按 HR + 岗位去重），其余交给模型按 JD 内容判断 */
function filterJobs(jobs: Job[], cfg: GreetConfig, state: GreetState) {
  let dropped = 0;
  const kept = jobs.filter((j) => {
    if (!greetedRecently(state, j.jobId, cfg.cooldownDays, j.bossId)) return true;
    dropped++;
    return false;
  });
  return { kept, dropped };
}

/** 平台报过「还剩 M 次」且已用完 → 打日志并返回 true */
function platformExhausted(state: GreetState, inLoop: boolean): boolean {
  if (platformRemaining(state) !== 0) return false;
  const tail = inLoop ? '收工，不再去点下一个。'
    : '不做任何事。\n（如果之后又有了额度、今天还要跑：把 data/greet-state.json 里 stats.platform 这一项删掉）';
  log(`\n平台提示「还剩 M 次」以来，那 M 次已经发完了（今天已发出 ${sentToday(state)} 个）—— ${tail}`);
  return true;
}

/* ---------------- 一轮 ---------------- */

interface RoundOpts { dryRun: boolean; limit: number; }

async function runRound(cfg: GreetConfig, llm: LlmConfig, opts: RoundOpts) {
  const state = loadGreetState();
  mem('轮初');

  // 平台今天已明确说过「沟通上限」/ 报过的「还剩 M 次」已用完 → 直接收工
  const done = quotaDoneToday(state);
  if (done) {
    const at = new Date(done.at).toLocaleTimeString('zh-CN', { hour12: false, hour: '2-digit', minute: '2-digit' });
    log(`\n平台今天已经提示过沟通上限（${at}）：${done.detail}\n今天已发出 ${sentToday(state)} 个招呼 —— 不做任何事。\n（如果之后又有了额度、今天还要跑：把 data/greet-state.json 里 stats.quotaDone 这一项删掉）`);
    stopAll = '平台今天的沟通额度已用完';
    return;
  }
  if (platformExhausted(state, false)) { stopAll = PLATFORM_WIPED; return; }

  log('读我的在线简历…');
  const profile = await readMyProfile();
  log(`  ${profile.name || '(没读到名字)'} · ${profile.experience || ''} · ${profile.degree || ''} · ${profile.status || ''}`);
  log(`  期望：${profile.expects.join('、') || '（没读到）'}`);

  log('收集岗位…');
  const all = await collectJobs(cfg);
  if (stopAll) return;
  log(`  合计 ${all.length} 条（去重后）`);
  backfillBosses(state, all); // 必须在粗筛之前（按人去重先查 bosses 表）
  const { kept, dropped } = filterJobs(all, cfg, state);
  saveGreetState(state);
  log(`  粗筛后 ${kept.length} 条${dropped ? `（去掉：已联系过${dropped}）` : ''}`);

  const cache = loadJudgeCache();
  const sig = profileSignature(profile.summary);
  const limit = opts.limit > 0 ? opts.limit : cfg.perRound;
  if (cfg.dailyLimit > 0 && sentToday(state) >= cfg.dailyLimit) {
    log(`\n今天已经打了 ${sentToday(state)} 个招呼（上限 ${cfg.dailyLimit}），本轮不做任何事。`);
    return;
  }
  const dailyLeft = () => (cfg.dailyLimit > 0 ? Math.max(0, cfg.dailyLimit - sentToday(state)) : Infinity);
  // 服务端确认用的登录态（发完一条查一次，不预拉会话列表）
  const client = opts.dryRun ? null : await createBrowserClient().catch((e) => {
    log('⚠️ 拿不到登录态，服务端确认用不了：' + (e as Error).message);
    return null;
  });

  let judged = 0, worthCount = 0, sentCount = 0, skipped = 0, consecutiveFails = 0, lastGreetAt = 0;
  let currentPage: JobPage | null = null;
  /** 本轮已联系过的 HR（历史冷却归粗筛） */
  const greetedBossesThisRound = new Set<string>();
  roundTabId = null;
  roundTabsBefore = await tabIdsSnapshot();

  const openFor = async (job: Job): Promise<JobPage | null> => {
    try { const p = await openJobPage(job, roundTabId); roundTabId = p.tabId; return p; }
    catch (e) {
      const tid = (e as any)?.tabId;
      if (typeof tid === 'number' && tid > 0) roundTabId = tid;
      log(`  ⚠️ ${job.name} 的详情页打不开：${(e as Error).message}`);
      return null;
    }
  };

  let todo: Job[] = kept;
  if (cfg.candidates > 0 && kept.length > cfg.candidates) {
    log(`  候选上限 ${cfg.candidates} 条 —— 只处理前 ${cfg.candidates} 条`);
    todo = kept.slice(0, cfg.candidates);
  }

  for (const job of todo) {
    // ★ 停止请求：只在**两次招呼之间**收工，绝不打断正在发的那一条
    if (stopRequested()) {
      log('\n⛔ 收到停止请求（data/greet.stop）—— 本轮到此为止');
      stopAll = '收到停止请求';
      break;
    }
    if (dailyLeft() <= 0) { log(`\n今天已经打了 ${sentToday(state)} 个招呼（上限 ${cfg.dailyLimit}），收工。`); break; }
    if (platformExhausted(state, true)) { stopAll = PLATFORM_WIPED; break; }
    if (sentCount >= limit && limit > 0) { log(`\n达到本轮上限 ${limit} 个，收工。`); break; }

    const bossId = job.bossId || state.greeted[job.jobId]?.bossId;
    if (bossId && greetedBossesThisRound.has(bossId)) {
      log(`  ${job.name} · ${job.company} —— 这位 HR 本轮已经联系过了，跳过`);
      continue;
    }

    /* 判断：缓存命中直接用，否则读 JD 问模型 */
    let j: Judgement | null = null;
    const cached = cache[job.jobId];
    if (cached && Date.now() - (cached.at ?? 0) < JUDGE_TTL_MS && cached.jobName === job.name && cached.profileSig === sig) {
      j = { jobId: job.jobId, worth: cached.worth, score: cached.score, reason: cached.reason, greeting: cached.greeting };
      skipped++;
    } else {
      currentPage = await openFor(job);
      if (!currentPage) continue;
      let jd = currentPage.jd;
      if (!jd || jd.length < 30) {
        // 页面还没渲染出 JD → 退回接口取一次（短 JD 是真 JD，仍交给模型）
        log(`  ⚠️ ${job.name} 页面里没读到 JD，退回接口取`);
        try { jd = (await fetchJobDetail(job)).jd; }
        catch (e) {
          await closeTabs([currentPage.tabId]).catch(() => {});
          currentPage = null;
          if (e instanceof RateLimitedError) { log('  ⚠️ 取 JD 时被风控 —— 这一轮到此为止（已打的招呼已经发出去了）'); break; }
          log(`  ⚠️ ${job.name} 的 JD 取不到：${(e as Error).message}`);
          continue;
        }
      }
      // 空 JD 不问模型、不入缓存（否则会被判「不值得投」缓存 24 小时）
      if (!jd) { log(`  ⚠️ ${job.name} 没读到 JD —— 跳过（不拿空 JD 去问模型）`); currentPage = null; continue; }

      const [r] = await judgeJobs(llm, profile.summary, [{ ...job, jd }], { batchSize: 1 });
      if (!r) { currentPage = null; continue; }
      judged++;
      if (r.error) { log(`  ⚠️ 模型没给出结论（${r.reason}）—— 不缓存，下轮再问`); currentPage = null; continue; }
      j = r;
      cache[job.jobId] = { at: Date.now(), jobName: job.name, company: job.company, worth: r.worth, score: r.score, reason: r.reason, greeting: r.greeting, profileSig: sig };
      if (!opts.dryRun) saveJudgeCache(cache); // 判完即落盘，防 Ctrl+C 丢失（干跑不写：免得干跑写的开场白被后面的真跑原样发出去）
    }
    if (!j) continue;

    log(`\n${job.name} · ${job.company} · ${job.bossName || '?'} · ${job.salary}`);
    log(`  ${j.score} 分 —— ${j.reason}`);
    if (!j.worth || !j.greeting) { log('  ✗ 不值得投，下一个'); currentPage = null; continue; }
    worthCount++;
    log(`  开场白：${j.greeting}`);

    // 两次「招呼」之间随机间隔（按距上次招呼补足，自然吸收中间夹着的岗位耗时）
    if (lastGreetAt && cfg.intervalMaxSec > 0) {
      const target = Math.floor(cfg.intervalMinSec + Math.random() * Math.max(0, cfg.intervalMaxSec - cfg.intervalMinSec));
      const elapsed = Math.round((Date.now() - lastGreetAt) / 1000);
      if (elapsed < target) {
        const wait = target - elapsed;
        if (opts.dryRun) log(`  [干跑] 距上次招呼 ${elapsed} 秒，真实发送时会再等 ${wait} 秒`);
        else {
          log(`  …距上次招呼 ${elapsed} 秒，再等 ${wait} 秒`);
          // ★ 等待期可随时安全中断：这条还没发，停下不浪费 —— 开场白已落盘缓存，下次跑会复用
          if (await sleepUnlessStopped(wait * 1000)) {
            log('\n⛔ 收到停止请求（data/greet.stop）—— 这条不发了，本轮到此为止');
            stopAll = '收到停止请求（等待期中断）';
            break;
          }
        }
      }
    }
    if (opts.dryRun) { sentCount++; currentPage = null; lastGreetAt = Date.now(); continue; }

    // 缓存命中的岗位刚才没开页 → 现在才开
    if (!currentPage) { currentPage = await openFor(job); if (!currentPage) continue; }
    const r = await greetInPage(currentPage, j.greeting, async (jb, g) => {
      if (!client) return true;
      const until = Date.now() + 15_000; // 落库要 1~3 秒：查到 15 秒为止
      for (;;) {
        if (await verifyGreeting(client, jb, g)) return true;
        if (Date.now() >= until) return false;
        await sleep(2000);
      }
    });

    // 平台报的 M 是「这一条发出之前」的数，必须赶在 recordGreeting 减一之前记下
    if (r.quota?.kind === 'continue' && r.quota.remaining !== undefined) notePlatformQuota(state, r.quota.used ?? 0, r.quota.remaining);

    if (r.ok) {
      recordGreeting(state, { jobId: job.jobId, bossId: job.bossId, name: job.bossName, company: job.company, status: 'sent', score: j.score, reason: j.reason });
      saveGreetState(state);
      if (bossId) greetedBossesThisRound.add(bossId);
      sentCount++; consecutiveFails = 0;
      log(`  ✅ 已发出${r.convName ? '（' + r.convName + '）' : ''}`);
    } else if (r.step === 'quota-exhausted') {
      // 平台说沟通上限：不是这个岗位的问题，不记失败、不占冷却，只记「今天额度用完」
      noteQuotaDone(state, r.detail ?? '', r.quota?.used);
      saveGreetState(state);
      consecutiveFails++;
      log(`  ❌ 没发出：${r.step} ${r.detail ?? ''}`);
      stopAll = `平台拦住了（quota-exhausted）：${r.detail ?? ''}`;
    } else {
      recordGreeting(state, { jobId: job.jobId, bossId: job.bossId, name: job.bossName, company: job.company, status: 'failed', score: j.score, reason: r.step });
      saveGreetState(state);
      if (bossId) greetedBossesThisRound.add(bossId);
      consecutiveFails++;
      log(`  ❌ 失败：${r.step} ${r.detail ?? ''}`);
      if (BLOCKING_STEPS.has(r.step ?? '')) stopAll = `平台拦住了（${r.step}）：${r.detail ?? ''}`;
      else if (r.quota) stopAll = `点过平台的额度提示之后还是进不了聊天：${r.detail ?? ''}`;
      else if (consecutiveFails >= MAX_CONSECUTIVE_FAILS) stopAll = `连续 ${consecutiveFails} 次没发出去（最近一次：${r.step} ${r.detail ?? ''}） —— 平台多半在限流，再点也是白点`;
    }

    if (r.quota?.used !== undefined) {
      const left = r.quota.remaining !== undefined ? `，还剩 ${r.quota.remaining} 次` : '';
      log(`  平台口径：今天已与 ${r.quota.used} 位 BOSS 沟通${left}（本工具今天发出 ${sentToday(state)} 条）`);
    }
    mem(`本条结束（${r.ok ? '已发出' : '失败'}）`);
    progressLine(state, cfg);
    currentPage = null; lastGreetAt = Date.now();
    if (stopAll) break;
  }

  if (!opts.dryRun) saveJudgeCache(cache); saveGreetState(state);
  await cleanupRoundTabs();
  mem('轮末');
  log(`\n本轮结束：候选 ${kept.length} 个，实际处理 ${judged + skipped} 个（问模型 ${judged}、命中缓存 ${skipped}），值得投 ${worthCount} 个，` +
    (opts.dryRun ? `打招呼 ${sentCount} 个（干跑，没发）` : `打招呼 ${sentCount} 个`));
  if (opts.dryRun) log('<dry-run> 一个字都没发。去掉 --dry-run 就会真的打招呼。');
}

/* ---------------- 收尾 / 主流程 ---------------- */

/** 关掉这轮开的标签页：先关自己用的 tabId，再按快照差集收掉页面多开的 */
async function cleanupRoundTabs(): Promise<void> {
  if (roundTabId) {
    const closed = await closeTabs([roundTabId]).catch(() => 0);
    if (closed) log(`  已关闭 ${closed} 个标签页`);
    roundTabId = null;
  }
  if (roundTabsBefore) {
    const closed = await closeTabsOpenedSince(roundTabsBefore).catch(() => 0);
    if (closed) log(`  已关闭 ${closed} 个标签页`);
  }
}

/** 单实例锁 —— 两个 greet 并发跑会用旧内存状态互相覆盖记录 */
function acquireLock(): boolean {
  try {
    const pid = Number(fs.readFileSync(LOCK_FILE, 'utf8').trim());
    if (Number.isFinite(pid) && pid > 0) {
      try { process.kill(pid, 0); return false; } catch { /* 持有者已死 → 接管 */ }
    }
  } catch { /* 没有锁文件 */ }
  fs.mkdirSync(DATA_DIR, { recursive: true });
  fs.writeFileSync(LOCK_FILE, String(process.pid));
  return true;
}
function releaseLock(): void {
  // ★ 只清**自己**持有的锁：异常退出路径（没配模型、bridge.start 抛错）也会走到这里，
  //   万一锁已经被别的事拿走，盲删会放两个 greet 同时跑。
  let mine = false;
  try { mine = fs.readFileSync(LOCK_FILE, 'utf8').trim() === String(process.pid); } catch { /* 没有锁 */ }
  if (!mine) return;
  try { fs.unlinkSync(LOCK_FILE); } catch { /* ignore */ }
  // 停止请求也一并清掉 —— 否则残留的 stop 文件会让下一次运行一上来就收工
  try { fs.unlinkSync(STOP_FILE); } catch { /* ignore */ }
  try { fs.unlinkSync(READY_FILE); } catch { /* ignore */ }
  try { fs.unlinkSync(RUN_FILE); } catch { /* ignore */ }
}

/** 日志轮转：只在**刚拿到锁**时做一次 —— 中途换文件会把「查打招呼进度」的行号计数弄断 */
function rotateLogIfNeeded(): void {
  try {
    const st = fs.statSync(LOG_FILE);
    if (st.size <= LOG_MAX_BYTES) return;
    fs.renameSync(LOG_FILE, LOG_FILE + '.1'); // 覆盖更早的那一份
  } catch { /* 没有日志 / 被别的进程占用：照旧继续追加 */ }
}

/** 把本次运行**实际生效**的配置写下来 —— 「查打招呼进度」据此显示，而不是显示配置文件里的值 */
function writeRunInfo(cfg: GreetConfig, opts: { dryRun: boolean; once: boolean; limit: number }): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    const info = {
      pid: process.pid,
      at: new Date().toISOString(),
      mode: opts.dryRun ? 'dry-run' : opts.once ? 'once' : 'daemon',
      limit: opts.limit > 0 ? opts.limit : cfg.perRound,
      dailyLimit: cfg.dailyLimit,
      intervalMinSec: cfg.intervalMinSec,
      intervalMaxSec: cfg.intervalMaxSec,
      roundGapSec: cfg.roundGapSec,
      cooldownDays: cfg.cooldownDays,
      candidates: cfg.candidates,
      pages: cfg.pages,
    };
    fs.writeFileSync(RUN_FILE, JSON.stringify(info), 'utf8');
  } catch { /* 写不了就算了：只是状态显示退回配置文件 */ }
}

/** 写就绪标记 —— 只有过了「配好模型 + 等到浏览器扩展」才会走到这里 */
function markReady(): void {
  try {
    fs.mkdirSync(DATA_DIR, { recursive: true });
    fs.writeFileSync(READY_FILE, String(process.pid), 'utf8');
  } catch { /* 写不了就算了：只是让「启动主动打招呼」多等一会儿 */ }
}

/** 有人请求停止吗（「停止主动打招呼」工具会写 data/greet.stop） */
function stopRequested(): boolean {
  try { return fs.existsSync(STOP_FILE); } catch { return false; }
}

/**
 * 等 ms 毫秒，期间每 250ms 看一眼停止请求 —— 被打断返回 true。
 *
 * ★ 招呼间隔和轮间休眠都用它：等待多长由配置决定（可能远大于「停止主动打招呼」的等待上限），
 *   不可中断的话，叫停必然超时、只能被强制结束。
 */
const sleepUnlessStopped = (ms: number): Promise<boolean> => sleepUnless(ms, stopRequested);

async function main() {
  process.env.BOSS_ZHIPIN_QUIET_DIAG = '1';
  // 上一次运行可能留下停止请求（崩溃时来不及清）—— 新一轮开始前先清掉
  try { fs.unlinkSync(STOP_FILE); } catch { /* 没有就没有 */ }
  try { fs.unlinkSync(READY_FILE); } catch { /* 没有就没有 */ }
  if (!acquireLock()) { console.error('❌ 已经有一个 greet 在跑（data/greet.lock）—— 同跑两个会用旧状态互相覆盖记录。'); process.exit(1); }
  // 锁到手了：现在动日志和本次运行信息是安全的（不会碰别人正在写的那份）
  rotateLogIfNeeded();
  try { fs.unlinkSync(RUN_FILE); } catch { /* 上一次运行留下的 */ }

  const dryRun = has('--dry-run'), once = has('--once');
  const limit = num('--limit', 0);

  /**
   * 本次运行的覆盖项（「启动主动打招呼」工具传的）。
   * ⚠️ 用**允许 0** 的解析 —— dailyLimit / perRound 里 0 = 不限，是合法值。
   */
  const overrides: Partial<GreetConfig> = {};
  const num0 = (f: string): number | undefined => {
    const i = argv.indexOf(f);
    if (i < 0) return undefined;
    const n = Number(argv[i + 1]);
    return Number.isFinite(n) && n >= 0 ? n : undefined;
  };
  const override = (flag: string, key: keyof GreetConfig) => {
    const v = num0(flag);
    if (v !== undefined) (overrides as Record<string, number>)[key as string] = v;
  };
  override('--interval-min', 'intervalMinSec');
  override('--interval-max', 'intervalMaxSec');
  override('--daily-limit', 'dailyLimit');
  override('--candidates', 'candidates');
  override('--round-gap', 'roundGapSec');
  override('--cooldown-days', 'cooldownDays');
  override('--pages', 'pages');
  const cfg: GreetConfig = { ...loadGreetConfig(), ...overrides };
  const llm = loadLlmConfig();
  if (!llm) { console.error('❌ 没配大模型。\n' + llmMissingHint()); releaseLock(); process.exit(1); }

  const d = new Date();
  log('════ 主动打招呼 ════');
  log(`  日期   : ${localDay(d)}（周${'日一二三四五六'[d.getDay()]}）`);
  progressLine(loadGreetState(), cfg);
  log(`  模型   : ${llm.model} @ ${llm.baseUrl}`);
  log(`  干跑   : ${dryRun ? '是（一个字都不发）' : '否（会真的打招呼）'}`);
  if (limit > 0) log(`  本轮上限: ${limit} 个`);
  log(`  打招呼间隔: ${cfg.intervalMinSec}~${cfg.intervalMaxSec} 秒`);
  log(`  今日上限 : ${cfg.dailyLimit || '不限'}`);
  if (Object.keys(overrides).length) log(`  本次覆盖: ${JSON.stringify(overrides)}`);

  await bridge.start();
  if (!(await waitForExtension(15_000))) {
    log('❌ 没等到 Chrome 扩展 —— 请确认 Chrome 开着、扩展已加载并启用');
    await bridge.stop(); releaseLock();
    return;
  }

  // ★ 就绪标记：模型配置、浏览器扩展都通了 —— 「启动主动打招呼」等到这个文件才敢说「起来了」
  markReady();

  const opts: RoundOpts = { dryRun, limit };
  writeRunInfo(cfg, { dryRun, once, limit });
  const safeRound = async () => {
    try { await runRound(cfg, llm, opts); }
    catch (e) { log('❌ 本轮出错：' + (e as Error).message); }
  };

  if (once || dryRun) {
    await safeRound();
    if (stopAll) log(`\n⛔ ${stopAll}`);
    await bridge.stop().catch(() => {});
    releaseLock();
    return;
  }

  // 常驻：一轮接一轮
  const shutdown = async () => {
    log('收到退出信号，正在退出…');
    await cleanupRoundTabs();
    await bridge.stop().catch(() => {});
    releaseLock();
    process.exit(0);
  };
  process.on('SIGINT', () => void shutdown());
  process.on('SIGTERM', () => void shutdown());
  process.on('uncaughtException', (e) => log('❌ 未捕获异常（继续跑）：' + (e as Error).message));

  for (;;) {
    await safeRound();
    // 轮间也可能才收到停止请求（这一轮没岗位可处理时，循环里的检查碰不到）
    if (!stopAll && stopRequested()) stopAll = '收到停止请求（data/greet.stop）';
    if (stopAll) {
      log(`\n⛔ ${stopAll}`);
      log('（本次运行到此为止 —— 不再开下一轮）');
      await cleanupRoundTabs().catch(() => {});
      await bridge.stop().catch(() => {});
      releaseLock();
      return;
    }
    const wait = Math.max(60, cfg.roundGapSec || cfg.intervalMaxSec);
    log(`\n（${wait} 秒后开始下一轮）`);
    // ★ 轮间休眠同样可中断 —— 否则叫停时它要睡满这一整段
    if (await sleepUnlessStopped(wait * 1000)) {
      stopAll = '收到停止请求（轮间休眠中断）';
      log(`\n⛔ ${stopAll}`);
      log('（本次运行到此为止 —— 不再开下一轮）');
      await cleanupRoundTabs().catch(() => {});
      await bridge.stop().catch(() => {});
      releaseLock();
      return;
    }
  }
}

main().catch((e) => { console.error('❌', (e as Error).message); releaseLock(); process.exit(1); });
