/** 主动打招呼 —— 在已打开的岗位详情页里给 HR 发一条开场白（流程见 typeAndSend）。 */
import { type Job } from './jobs.js';
import { HISTORY_PATH, listMessages, listSessions, type ChatSession } from './messages.js';
import type { BossClient } from './client.js';
import { runPageFn, runPageFnFull } from './page-transport.js';
import { sleep } from './util.js';

const POLL_MS = 400;

/**
 * 页面上「沟通额度」提示框的两种形态（都是 2026-12-14 实测的原文）：
 *
 *   ① 还能继续打：标题「温馨提示」
 *      正文「您今天已与120位BOSS沟通，还剩30次沟通机会哦」  按钮「好」
 *      → **必须点「好」**：点完页面会重新发起一次沟通，服务端这才放行、跳聊天页。
 *        不点，聊天界面永远不会出现（只会等 30 秒然后报 greet-surface-not-ready）。
 *
 *   ② 硬上限：标题「您已达到沟通上限」
 *      正文「您今天已与150位BOSS沟通，休息一下，明天再来吧～」  按钮「确定」
 *      → 不点，直接收工。
 *
 * ⚠️ 两种的正文都以「您今天已与N位BOSS沟通」开头 —— 区别只在有没有「还剩M次」。
 *    之前只按正文里的「还剩/机会/上限」判，②被当成了「不认识的框」（标题里的「上限」没看）。
 */
interface QuotaNotice {
  kind: 'continue' | 'done';
  /** 平台口径：今天已与几位 BOSS 沟通 */
  used?: number;
  /** 还剩几次（只有「还能继续打」的形态有） */
  remaining?: number;
}

export function classifyQuotaNotice(title: unknown, text: unknown): QuotaNotice | null {
  const all = `${String(title ?? '')}｜${String(text ?? '')}`;
  const warn = all.match(/已与\s*(\d+)\s*位[^，,。｜]{0,12}沟通[^｜]{0,6}还剩\s*(\d+)\s*次/);
  if (warn && Number(warn[2]) > 0) {
    return { kind: 'continue', used: Number(warn[1]), remaining: Number(warn[2]) };
  }
  const used = all.match(/已与\s*(\d+)\s*位[^，,。｜]{0,12}沟通/);
  if (used || /沟通(上限|次数)|达到.{0,6}上限|明天再来/.test(all)) {
    return { kind: 'done', used: used ? Number(used[1]) : undefined };
  }
  return null;
}

/** 轻提示（toast）里的「额度用完」 */
const QUOTA_TOAST_RE = /(沟通|打招呼).{0,12}(上限|用完|次数)|今日.{0,8}(上限|次数)/;

export interface GreetOutcome {
  ok: boolean;
  /** 卡在哪一步 */
  step?: string;
  detail?: string;
  /** 会话里对方/我方的名字 */
  convName?: string;
  /** 发出后回读到的消息 */
  messages?: string[];
  /** 平台在这次弹出的「沟通额度」口径（没弹过就没有） */
  quota?: QuotaNotice;
}

/** 岗位详情页的地址 */
export function detailUrl(job: Job): string {
  // ⚠️ 空值**不拼**参数 —— 短链接（只有 jobId）也能正常打开详情页（实测），
  //   拼成 `?securityId=&lid=` 反而可能让页面认不出。
  const qs = new URLSearchParams();
  if (job.securityId) qs.set('securityId', job.securityId);
  if (job.lid) qs.set('lid', job.lid);
  const q = qs.toString();
  return `https://www.zhipin.com/job_detail/${job.jobId}.html${q ? '?' + q : ''}`;
}

/**
 * 一个岗位的详情页 —— 已经打开、JD 已经在页面里读好了。
 */
export interface JobPage {
  tabId: number;
  /** JD 正文（从页面读的，不走接口） */
  jd: string;
  /** 页面上读到的岗位名（verify 时以它为准） */
  name: string;
  /** 原始岗位 —— 服务端确认要 bossName 等完整身份，别用 `{name} as Job` 伪造 */
  job: Job;
}

/**
 * 打开岗位详情页，把 JD 从**页面里**读出来。
 *
 * 为什么不用 job/detail.json 接口：
 *   详情页本身就渲染了 JD（服务端直出），所以读页面 = 0 次接口请求。
 *   而接口请求是**最容易被风控卡住的**稀缺资源（实测热了以后 3 分钟才放行 1 个）。
 *   代价是慢一点（页面加载 3~8 秒 vs 接口 1.4 秒）。
 *
 * ⚠️ 页面上的文字和接口返回的一样带「kanzhun」反爬替换（BOSS 故意把词换成这个），
 *    两边质量一样，所以读页面不吃亏。
 */
export async function openJobPage(job: Job, reuseTabId?: number | null): Promise<JobPage> {
  const read = (opts: Record<string, unknown>) =>
    // ⚠️ 超时必须**小于**桥接的 20 秒硬上限 —— 写了 30 秒也没用，
    //    bridge 到点就回 504（还不带 tabId，标签页就泄漏了）。
    //    18 秒：客户端自己收手，不至于让 bridge 那边悬着。
    runPageFnFull('detail', { mode: 'read' }, { keep: true, timeoutMs: 18_000, ...opts });

  let r: { data: any; tabId: number | null };
  if (reuseTabId) {
    // 复用上一个岗位的标签页 → **整轮只开一个页面**，用户看不到一堆页面闪
    try {
      r = await read({ tabId: reuseTabId, goto: detailUrl(job) });
    } catch (e) {
      // 复用的 tab 可能已死（用户关掉/浏览器回收）—— 不降级的话这个僵尸 id
      // 会废掉本轮剩下所有岗位（实测过的静默报废链）。降级成新开一个。
      if (!/标签页不在了/.test((e as Error).message)) throw e;
      r = await read({ own: true, url: detailUrl(job) });
    }
  } else {
    r = await read({ own: true, url: detailUrl(job) });
  }
  const d = r.data ?? {};
  return {
    tabId: r.tabId!,
    jd: String(d.jd ?? ''),
    // ⚠️ 用 || 不用 ?? —— 页面上读不到时给的是**空串**，
    //    `'' ?? job.name` 还是空串 → 岗位名这一半校验就被悄悄关掉了
    //    （只剩「张先生/李女士」这种重名匹配）。
    name: String(d.name || job.name),
    job,
  };
}

/**
 * 把开场白写进去并点发送 —— **不预设走弹窗还是聊天页**。
 *
 * 为什么不能在检测到「表面」时就锁死走哪条路（2026-11-15 实测）：
 *   点完「立即沟通」，弹「打招呼」弹窗和**直接跳聊天页**都可能发生、还可能先后发生 ——
 *   弹窗刚被检测到、页面就跳走了，对着已不存在的弹窗写 8 秒全失败（no-input）。
 *   所以：
 *     ① 先等「能发消息的地方」出现（弹窗 **或** 聊天页，哪个都行）
 *     ② 写入两边都试 —— 哪边写进用哪边
 *     ③ 等按钮解禁再点；写着写着页面换了输入框 → 换边重写
 */
async function typeAndSend(
  tabId: number,
  greeting: string,
  reClick: () => Promise<void>,
): Promise<{ ok: boolean; step?: string; detail?: string; convName?: string; quota?: QuotaNotice }> {
  // ⚠️ 三步**各给各的预算**，不共用一个 deadline。
  //    之前的教训：弹窗出现得慢（点了 20 多秒才渲染好），
  //    共用预算时「等表面」把额度吃光，「写入」只剩几秒 ——
  //    正好在输入框渲染出来之前放弃了（no-input 的真凶）。
  const surfaceDeadline = Date.now() + 30_000;
  const TYPE_BUDGET = 15_000;
  const SEND_BUDGET = 15_000;
  const startAt = Date.now();
  let reClicked = false;
  let mode: 'greet' | 'chat' | null = null;
  let convName = '';

  // 读两个表面（弹窗 / 聊天页）的状态。
  //
  // ⚠️ **一次往返拿两个** —— 桥接是单飞的（一次只处理一个任务），
  //    并发问两个也只是排队，省不掉往返。以前这一步每 400 毫秒要花两趟。
  //    顺带把页面上的「提示」也带回来：提示弹窗 / 轻提示 / 滑块验证。
  const readSurfaces = async (): Promise<{
    g: any;
    c: any;
    notice: any;
    toast: string;
    captcha: boolean;
  }> => {
    const both: any = await runPageFn('surfaces', { mode: 'state' }, { tabId }).catch(() => null);
    if (both?.both) {
      return {
        g: both.both.greet,
        c: both.both.chat,
        notice: both.notice ?? { open: false },
        toast: String(both.toast ?? ''),
        captcha: !!both.captcha,
      };
    }
    // 扩展还没更新（没返回 both）→ 退回分别问两次（老版本扩展：没有提示信息）
    const [g, c] = await Promise.all([
      runPageFn('greet', { mode: 'state' }, { tabId }).catch(() => null),
      runPageFn('chat', { mode: 'state' }, { tabId }).catch(() => null),
    ]);
    return { g, c, notice: { open: false }, toast: '', captcha: false };
  };

  /** 这个提示框是不是「沟通额度」那一类（标题 + 正文一起看） */
  const quotaOf = (notice: any): QuotaNotice | null =>
    classifyQuotaNotice(notice?.title, notice?.text);

  // ① 等「能发消息的地方」出现（弹窗 或 聊天页）。
  //    一直没动静 = 点击大概率没生效（页面 JS 未就绪，点击处理器还没挂上）→ 再点一次。
  //    判据是「两个表面都没出现」这个事实，不是猜时间。
  //
  //    ★ 期间平台可能先弹「温馨提示」（沟通额度提醒）—— 点它的「好」才继续，
  //      不点就永远等不到聊天界面（2026-12-14 实测，120 位之后每次都这样）。
  let firstSeen: 'greet' | 'chat' | null = null;
  /** 同一个文案的提示点过几次 —— 点了没用的别无限点 */
  const noticeClicks = new Map<string, number>();
  /** 点过「好」的提示文案 —— 超时的时候带上，别把「点过提示框」这个事实丢了 */
  let clickedNotice = '';
  /** 一共试过点几次提示框（含点不动的） */
  let noticeTries = 0;
  /** 这次见到的平台口径（提示框 / toast 里的「已与N位BOSS沟通」） */
  let quotaSeen: QuotaNotice | undefined;
  for (;;) {
    const { g, c, notice, toast, captcha } = await readSurfaces();
    if (g?.dialogOpen && g?.hasSend) { firstSeen = 'greet'; break; }
    if (c?.convName) convName = c.convName;
    if (c?.boxVisible && c?.hasInput) { firstSeen = 'chat'; break; }

    if (captcha) {
      return {
        ok: false,
        step: 'captcha',
        detail: '页面弹出了滑块验证（zhipin 对高频访问触发）—— 去浏览器里手动过一下再跑',
        convName,
      };
    }
    if (toast && QUOTA_TOAST_RE.test(toast)) {
      const used = String(toast).match(/已与\s*(\d+)\s*位/);
      return {
        ok: false,
        step: 'quota-exhausted',
        detail: `平台提示：${toast}`,
        convName,
        quota: { kind: 'done', used: used ? Number(used[1]) : undefined },
      };
    }
    if (notice?.open) {
      const text = String(notice.text ?? '');
      const title = String(notice.title ?? '');
      const btns = (notice.buttons ?? []).map((b: any) => String(b?.text ?? '')).join('/');
      const quota = quotaOf(notice);
      if (quota) quotaSeen = quota;
      if (!quota) {
        // 不认识的提示框（完善信息 / 开通会员 / 解除拉黑…）—— **不乱点**，交给用户
        return {
          ok: false,
          step: 'notice-blocked',
          detail: `页面弹出了提示框「${title}」：${text}${btns ? `（按钮：${btns}）` : ''} —— 不认识它，没点`,
          convName,
        };
      }
      if (quota.kind === 'done') {
        // 硬上限：「您已达到沟通上限 / 您今天已与150位BOSS沟通，休息一下，明天再来吧～」
        return {
          ok: false,
          step: 'quota-exhausted',
          detail: `「${title}」${text}`,
          convName,
          quota,
        };
      }
      const sure = (notice.buttons ?? []).some((b: any) => b?.sure);
      if (!sure) {
        return {
          ok: false,
          step: 'quota-exhausted',
          detail: `平台的沟通额度提示没有可点的按钮：${text}`,
          convName,
          quota: { kind: 'done', used: quota.used },
        };
      }
      const n = noticeClicks.get(text) ?? 0;
      // 点成功最多 2 次；点不动的（对不上文案 / 找不到按钮）最多试 4 次，别每 400ms 一直试
      if (n < 2 && noticeTries < 4) {
        noticeTries++;
        const r: any = await runPageFn(
          'surfaces',
          { mode: 'notice-click', expect: text },
          { tabId },
        ).catch(() => null);
        if (r?.ok) {
          noticeClicks.set(text, n + 1);
          clickedNotice = text;
        }
      }
      // 有提示框在的时候别去重点「立即沟通」—— 点「好」之后页面自己会重新发起
      if (Date.now() >= surfaceDeadline) {
        return {
          ok: false,
          step: 'greet-surface-not-ready',
          detail: `点了提示框的「好」之后，弹窗和聊天页还是没出现（提示：${text}）`,
          convName,
          quota: quotaSeen,
        };
      }
      await sleep(POLL_MS);
      continue;
    }
    // ⚠️ **12 秒才考虑重试点**（原来 6 秒）—— 弹窗实测要 20 多秒才渲染好，
    //    6 秒时第一次点击往往还在「打开中」，这时候再点一下
    //    可能把刚开的弹窗点没了、或者开出第二个会话。
    //    重点前还会先看一眼按钮状态（见 reClick 的实现），确认上次没生效才点。
    if (!reClicked && Date.now() - startAt > 12_000) {
      await reClick();
      reClicked = true;
    }
    if (Date.now() >= surfaceDeadline) {
      return {
        ok: false,
        step: 'greet-surface-not-ready',
        detail:
          '点了按钮，但弹窗和聊天页都没出现' +
          (clickedNotice ? `（期间点过提示框的「好」：${clickedNotice}）` : ''),
        convName,
        quota: quotaSeen,
      };
    }
    await sleep(POLL_MS);
  }

  // ② 写入 —— 两边都试，哪边写进用哪边（预算从现在起算，不受上一步影响）。
  //    先试 ① 刚确认的那个表面，别对着不存在的一边白写一发。
  // 每个表面只写自己的输入框，并回报 surface —— 写进哪个表面，
  // 就必须用**那个表面**的发送按钮（2026-11-15 的 still-disabled 就是这错配）。
  const tryType = async (fn: 'greet' | 'chat') => {
    const r = await runPageFn(fn, { mode: 'type', text: greeting }, { tabId }).catch(() => null);
    if (!r?.ok) return null;
    if (r.surface && r.surface !== fn) return null; // 写错地方了 → 不认
    return r;
  };
  const order: Array<'greet' | 'chat'> =
    firstSeen === 'chat' ? ['chat', 'greet'] : ['greet', 'chat'];
  const typeDeadline = Date.now() + TYPE_BUDGET;
  for (;;) {
    const a = await tryType(order[0]!);
    if (a) { mode = order[0]!; if (a.convName) convName = a.convName; break; }
    const b = await tryType(order[1]!);
    if (b) { mode = order[1]!; if (b.convName) convName = b.convName; break; }
    if (Date.now() >= typeDeadline) {
      // 取证：把失败瞬间的两个状态带回来 —— 不带证据的 no-input 没法修（这次的教训）
      const { g: g2, c: c2 } = await readSurfaces();
      return {
        ok: false,
        step: 'no-input',
        detail:
          `弹窗和聊天页的输入框都写不进 | ` +
          `greet{dialog=${g2?.dialogOpen} send=${g2?.hasSend} inputs=${JSON.stringify(g2?.inputs ?? [])} templates=${(g2?.templates ?? []).length}} ` +
          `chat{input=${c2?.hasInput} 可见=${c2?.boxVisible} url=${String(c2?.url ?? '').slice(-45)}}`,
        convName,
      };
    }
    await sleep(POLL_MS);
  }

  // ③ 等按钮解禁 → 点发送。等的过程中表面可能被页面换掉 → 换边并重写。
  const sendDeadline = Date.now() + SEND_BUDGET;
  for (;;) {
    const st = await runPageFn(mode, { mode: 'state' }, { tabId }).catch(() => null);
    // 表面被换掉了（弹窗没了 / 跳走了）→ 状态里没有它 → 换边重写
    const stillThere =
      mode === 'greet' ? !!st?.dialogOpen : !!st?.boxVisible;
    const ready = mode === 'greet' ? st?.sendReady : st?.submitReady;
    if (ready) {
      const sent = await runPageFn(mode, { mode: mode === 'greet' ? 'send' : 'submit' }, { tabId }).catch(() => null);
      if (sent?.ok) return { ok: true, convName, quota: quotaSeen };
      return { ok: false, step: sent?.step ?? 'send-failed', convName };
    }
    if (!stillThere) {
      // 我们那个表面没了（弹窗关了 / 跳到聊天页了）→ 字得在新的表面上重写
      const other: 'greet' | 'chat' = mode === 'greet' ? 'chat' : 'greet';
      const os = await runPageFn(other, { mode: 'state' }, { tabId }).catch(() => null);
      const there = other === 'greet' ? os?.dialogOpen && os?.hasSend : os?.boxVisible && os?.hasInput;
      if (there) {
        const t: any = await runPageFn(other, { mode: 'type', text: greeting }, { tabId }).catch(() => null);
        if (t?.ok && (!t.surface || t.surface === other)) {
          mode = other;
          if (t.convName) convName = t.convName;
        }
      }
    }
    if (Date.now() >= sendDeadline) {
      return { ok: false, step: 'still-disabled', detail: '输入了内容，但发送按钮一直不解禁', convName };
    }
    await sleep(POLL_MS);
  }
}

/**
 * 在**已经打开的**详情页里，给这个 HR 发一条消息。
 *
 * 只做两件事：点按钮（「立即沟通」/「继续沟通」是同一个按钮，文案不同），
 * 然后把剩下的交给 typeAndSend（它自己判断弹窗还是聊天页，两边都试）。
 */
export async function greetInPage(
  page: JobPage,
  greeting: string,
  verify?: (job: Job, greeting: string) => Promise<boolean>,
): Promise<GreetOutcome> {
  const out: GreetOutcome = { ok: false };
  // 以页面读到的岗位名为准，但保留 bossName 等完整身份 —— verify 靠它按人匹配
  const job: Job = { ...page.job, name: page.name };

  try {
    // 点「立即沟通 / 继续沟通」。
    // ⚠️ **按钮可能还没渲染出来** —— 详情页是 SPA，页面加载完 ≠ 按钮画好了。
    //    以前找不到按钮就直接判失败（no-chat-btn），现在轮询到按钮真的在为止
    //    （等状态，不等时长）。
    //    注意：扩展端「按钮不存在」才返回失败，「按钮在」就点一下并返回成功 ——
    //    所以这个循环**不会连点**，只是在等按钮出现。
    const btnDeadline = Date.now() + 12_000;
    let clicked: any = null;
    for (;;) {
      clicked = await runPageFn('detail', { mode: 'chat-click' }, { tabId: page.tabId }).catch(() => null);
      if (clicked?.ok) break;
      if (Date.now() >= btnDeadline) {
        out.step = clicked?.step ?? 'no-chat-btn';
        out.detail = '页面上找不到「立即沟通」按钮';
        return out;
      }
      await sleep(1000);
    }

    const r = await typeAndSend(page.tabId, greeting, async () => {
      // ⚠️ **重点之前先看一眼按钮** —— 如果上一次点击其实生效了
      //    （按钮文案从「立即沟通」变成「继续沟通」），再点一下只会开出第二个会话，
      //    反而把局面搞坏。确认还没生效才点。
      const sc = await runPageFn('detail', { mode: 'scan' }, { tabId: page.tabId }).catch(() => null);
      const btnText = String(sc?.btnText ?? '');
      if (sc?.alreadyTalked || (btnText && !/立即沟通/.test(btnText))) return;
      await runPageFn('detail', { mode: 'chat-click' }, { tabId: page.tabId }).catch(() => null);
    });
    if (!r.ok) {
      out.step = r.step;
      out.detail = r.detail;
      out.convName = r.convName;
      out.quota = r.quota;
      return out;
    }
    out.convName = r.convName;
    out.quota = r.quota;

    // 服务端确认
    if (verify) {
      const ok = await verify(job, greeting);
      if (!ok) {
        out.step = 'not-sent';
        out.detail = '服务端会话里没找到这条消息';
        return out;
      }
    }

    out.ok = true;
    out.step = 'sent';
    return out;
  } catch (e) {
    out.step = out.step ?? 'error';
    out.detail = (e as Error).message;
    return out;
  }
}

/* ---------------- 服务端确认 ---------------- */

/**
 * 服务端确认：这个会话里真的有我刚发的那句话。
 *
 * 为什么用服务端而不是页面 DOM：
 *   页面上的消息列表选择器（.im-list .message-item）在不同版本的消息页里
 *   并不一致 —— 实测按它回读会得到「一条消息都没有」，而服务端明明有会话。
 *   服务端是唯一可靠的判据。
 *
 * 找会话：按「职位名 + HR 名字」匹配 —— 同一个账号里可能有多个同名 HR。
 *
 * ⚠️ **只能靠 historyMsg，没法只看会话列表**：
 *   会话列表接口（labelId=0）返回的字段里**没有最后一条消息**
 *   （实测 470 条会话全是空的）—— lastMsg 是「补详情」那一步才有的字段。
 *   而且就算补上了也不能只看最后一条：系统消息（附件简历）和 HR 的回复
 *   都会把招呼语顶下去 —— 实测三个已联系过的 HR，lastMsg 都不是招呼语。
 *   所以老老实实拉消息历史。
 */
export async function verifyGreeting(
  client: BossClient,
  job: Job,
  greeting: string,
  sessions?: ChatSession[],
  opt: { maxCandidates?: number } = {},
): Promise<boolean> {
  const head = greeting.slice(0, 12);

  // ★★ **精确路径（有 bossId 就走这条）**：`historyMsg?bossId=<这个岗位的 HR>` ——
  //   一次轻请求，直接看这句话在不在**这个 HR 的会话**里。
  //
  //   为什么要换掉下面那条「按名字匹配会话列表」的路（2026-12-14 实测）：
  //   · `enrich:'none'` 的列表项**没有 name / jobName 字段**（实测 1028 条全空），
  //     过滤条件里的 `!s.name || !s.jobName` 直接放行 → 等于**全通过**；
  //   · 于是实际只查了列表最前面 2 个会话 —— 有 HR 回消息把新会话挤到第 3 位，
  //     就会把「没发出去」误判成 not-sent；反过来也会把别人的会话当成「发出去了」。
  //   · 而且为了拿到新会话还得刷 1~2 次**全量会话列表**（重接口，最容易被风控盯上）。
  if (job.bossId) {
    try {
      const res: any = await client.request(HISTORY_PATH, { method: 'GET', query: { bossId: job.bossId } });
      const msgs: any[] = res?.zpData?.messages ?? [];
      return msgs.some((m) => String(m?.body?.text ?? '').includes(head));
    } catch (e) {
      // code=19「参数值错误」= 这个 HR 还没有会话（点「立即沟通」没生效）→ 确实没发出去
      if ((e as any)?.code === 19) return false;
      // 其它错误（风控 / 网络）→ 落到下面的旧路径兜底
    }
  }

  let list: ChatSession[];
  try {
    list = sessions ?? (await listSessions(client, { labelId: 0, enrich: 'none' }));
  } catch {
    return false;
  }

  const cands = list.filter((s) => {
    const jobOk = !job.name || !s.jobName || s.jobName.includes(job.name) || job.name.includes(s.jobName);
    const nameOk = !job.bossName || !s.name || s.name === job.bossName;
    return jobOk && nameOk;
  });
  if (!cands.length) return false;

  // ⚠️ **候选要封顶** —— bossName / 岗位名 为空时，上面的过滤对
  //    **全部**会话都成立（几百条），每个候选一次 historyMsg
  //    就是几百次请求。列表按最近活跃排序，取最前面几个足够。
  const use = cands.slice(0, Math.max(1, opt.maxCandidates ?? 2));
  for (const s of use) {
    try {
      const msgs = await listMessages(client, s, { limit: 10 });
      // ⚠️ **不能要求 from === 'me'**：服务端把「打招呼」这类消息记成对方发的
      //    （实测：发出去的招呼语在 historyMsg 里 from = peer）。
      //    所以只认「内容对得上」。
      if (msgs.some((m) => String(m.text ?? '').includes(head))) return true;
    } catch {
      /* ignore */
    }
  }
  return false;
}
