/** 主动打招呼：打开岗位详情页、点「立即沟通」、写入开场白并发送、服务端确认。 */
import { type Job } from './jobs.js';
import { HISTORY_PATH, listMessages, listSessions, type ChatSession } from './messages.js';
import type { BossClient } from './client.js';
import { runPageFn, runPageFnFull } from './page-transport.js';
import { sleep } from './util.js';

const POLL_MS = 400;
const QUOTA_TOAST_RE = /(沟通|打招呼).{0,12}(上限|用完|次数)|今日.{0,8}(上限|次数)/;

/** 平台沟通额度提示框：continue = 「还剩M次」点「好」继续；done = 「已达到沟通上限」直接收工 */
export interface QuotaNotice { kind: 'continue' | 'done'; used?: number; remaining?: number; }

export function classifyQuotaNotice(title: unknown, text: unknown): QuotaNotice | null {
  const all = `${String(title ?? '')}｜${String(text ?? '')}`;
  const warn = all.match(/已与\s*(\d+)\s*位[^，,。｜]{0,12}沟通[^｜]{0,6}还剩\s*(\d+)\s*次/);
  if (warn && Number(warn[2]) > 0) return { kind: 'continue', used: Number(warn[1]), remaining: Number(warn[2]) };
  const used = all.match(/已与\s*(\d+)\s*位[^，,。｜]{0,12}沟通/);
  if (used || /沟通(上限|次数)|达到.{0,6}上限|明天再来/.test(all)) return { kind: 'done', used: used ? Number(used[1]) : undefined };
  return null;
}

export interface GreetOutcome { ok: boolean; step?: string; detail?: string; convName?: string; messages?: string[]; quota?: QuotaNotice; }

/** 岗位详情页地址：空值不拼参数（短链接也能打开） */
export function detailUrl(job: Job): string {
  const qs = new URLSearchParams();
  if (job.securityId) qs.set('securityId', job.securityId);
  if (job.lid) qs.set('lid', job.lid);
  const q = qs.toString();
  return `https://www.zhipin.com/job_detail/${job.jobId}.html${q ? '?' + q : ''}`;
}

/** 已打开并读好 JD 的岗位详情页 */
export interface JobPage { tabId: number; jd: string; name: string; job: Job; }

/** 打开（或复用 tab 导航到）岗位详情页，从页面读 JD（0 次接口请求） */
export async function openJobPage(job: Job, reuseTabId?: number | null): Promise<JobPage> {
  const read = (opts: Record<string, unknown>) =>
    runPageFnFull('detail', { mode: 'read' }, { keep: true, timeoutMs: 18_000, ...opts });
  let r: any;
  try {
    r = await read(reuseTabId ? { tabId: reuseTabId, goto: detailUrl(job) } : { own: true, url: detailUrl(job) });
  } catch (e) {
    // 复用的 tab 可能已死 —— 降级成新开一个
    if (!reuseTabId || !/标签页不在了/.test((e as Error).message)) throw e;
    r = await read({ own: true, url: detailUrl(job) });
  }
  const d = r.data ?? {};
  return { tabId: r.tabId!, jd: String(d.jd ?? ''), name: String(d.name || job.name), job };
}

type Surface = 'greet' | 'chat';
interface SendResult { ok: boolean; step?: string; detail?: string; convName?: string; quota?: QuotaNotice; }

/** 写入开场白并发送（弹窗/聊天页两边自适应）：①等表面出现并处理提示框 ②写入 ③等解禁并发送 */
async function typeAndSend(tabId: number, greeting: string, reClick: () => Promise<void>): Promise<SendResult> {
  const surfaceDeadline = Date.now() + 30_000;
  const TYPE_BUDGET = 15_000, SEND_BUDGET = 15_000;
  const startAt = Date.now();
  let reClicked = false, mode: Surface | null = null, convName = '';
  const fail = (step: string, detail?: string, extra: Partial<SendResult> = {}): SendResult =>
    ({ ok: false, step, detail, convName, ...extra });

  const readSurfaces = async () => {
    const both: any = await runPageFn('surfaces', { mode: 'state' }, { tabId }).catch(() => null);
    if (both?.both) {
      return { g: both.both.greet, c: both.both.chat, notice: both.notice ?? { open: false }, toast: String(both.toast ?? ''), captcha: !!both.captcha };
    }
    const [g, c] = await Promise.all([
      runPageFn('greet', { mode: 'state' }, { tabId }).catch(() => null),
      runPageFn('chat', { mode: 'state' }, { tabId }).catch(() => null),
    ]);
    return { g, c, notice: { open: false }, toast: '', captcha: false };
  };

  let firstSeen: Surface | null = null, clickedNotice = '', noticeTries = 0;
  const noticeClicks = new Map<string, number>();
  let quotaSeen: QuotaNotice | undefined;

  /* ① 等能发消息的表面出现 */
  for (;;) {
    const { g, c, notice, toast, captcha } = await readSurfaces();
    if (g?.dialogOpen && g?.hasSend) { firstSeen = 'greet'; break; }
    if (c?.convName) convName = c.convName;
    if (c?.boxVisible && c?.hasInput) { firstSeen = 'chat'; break; }

    if (captcha) return fail('captcha', '页面弹出了滑块验证（zhipin 对高频访问触发）—— 去浏览器里手动过一下再跑');
    if (toast && QUOTA_TOAST_RE.test(toast)) {
      const used = String(toast).match(/已与\s*(\d+)\s*位/);
      return fail('quota-exhausted', `平台提示：${toast}`, { quota: { kind: 'done', used: used ? Number(used[1]) : undefined } });
    }
    if (notice?.open) {
      const text = String(notice.text ?? ''), title = String(notice.title ?? '');
      const btns = (notice.buttons ?? []).map((b: any) => String(b?.text ?? '')).join('/');
      const quota = classifyQuotaNotice(notice?.title, notice?.text);
      if (quota) quotaSeen = quota;
      // 不认识的提示框（完善信息 / 开通会员 / 解除拉黑…）—— 不乱点
      if (!quota) return fail('notice-blocked', `页面弹出了提示框「${title}」：${text}${btns ? `（按钮：${btns}）` : ''} —— 不认识它，没点`);
      if (quota.kind === 'done') return fail('quota-exhausted', `「${title}」${text}`, { quota });
      if (!(notice.buttons ?? []).some((b: any) => b?.sure)) {
        return fail('quota-exhausted', `平台的沟通额度提示没有可点的按钮：${text}`, { quota: { kind: 'done', used: quota.used } });
      }
      const n = noticeClicks.get(text) ?? 0;
      if (n < 2 && noticeTries < 4) {
        noticeTries++;
        const r: any = await runPageFn('surfaces', { mode: 'notice-click', expect: text }, { tabId }).catch(() => null);
        if (r?.ok) { noticeClicks.set(text, n + 1); clickedNotice = text; }
      }
      if (Date.now() >= surfaceDeadline) {
        return fail('greet-surface-not-ready', `点了提示框的「好」之后，弹窗和聊天页还是没出现（提示：${text}）`, { quota: quotaSeen });
      }
      await sleep(POLL_MS);
      continue;
    }
    // 12 秒还没出现才补点一次（弹窗可能要 20 多秒渲染）
    if (!reClicked && Date.now() - startAt > 12_000) { await reClick(); reClicked = true; }
    if (Date.now() >= surfaceDeadline) {
      return fail('greet-surface-not-ready',
        '点了按钮，但弹窗和聊天页都没出现' + (clickedNotice ? `（期间点过提示框的「好」：${clickedNotice}）` : ''), { quota: quotaSeen });
    }
    await sleep(POLL_MS);
  }

  /* ② 写入：只认「写进的表面 = 操作的那个表面」 */
  const tryType = async (fn: Surface) => {
    const r = await runPageFn(fn, { mode: 'type', text: greeting }, { tabId }).catch(() => null);
    return r?.ok && (!r.surface || r.surface === fn) ? r : null;
  };
  const order: Surface[] = firstSeen === 'chat' ? ['chat', 'greet'] : ['greet', 'chat'];
  const typeDeadline = Date.now() + TYPE_BUDGET;
  for (;;) {
    const a = await tryType(order[0]!);
    if (a) { mode = order[0]!; if (a.convName) convName = a.convName; break; }
    const b = await tryType(order[1]!);
    if (b) { mode = order[1]!; if (b.convName) convName = b.convName; break; }
    if (Date.now() >= typeDeadline) {
      const { g: g2, c: c2 } = await readSurfaces();
      return fail('no-input',
        `弹窗和聊天页的输入框都写不进 | greet{dialog=${g2?.dialogOpen} send=${g2?.hasSend} inputs=${JSON.stringify(g2?.inputs ?? [])} templates=${(g2?.templates ?? []).length}} ` +
        `chat{input=${c2?.hasInput} 可见=${c2?.boxVisible} url=${String(c2?.url ?? '').slice(-45)}}`);
    }
    await sleep(POLL_MS);
  }

  /* ③ 等发送键解禁 → 发送 */
  const sendDeadline = Date.now() + SEND_BUDGET;
  for (;;) {
    const st = await runPageFn(mode, { mode: 'state' }, { tabId }).catch(() => null);
    const stillThere = mode === 'greet' ? !!st?.dialogOpen : !!st?.boxVisible;
    const ready = mode === 'greet' ? st?.sendReady : st?.submitReady;
    if (ready) {
      const sent = await runPageFn(mode, { mode: mode === 'greet' ? 'send' : 'submit' }, { tabId }).catch(() => null);
      return sent?.ok ? { ok: true, convName, quota: quotaSeen } : fail(sent?.step ?? 'send-failed');
    }
    if (!stillThere) {
      // 表面被页面换掉 → 换边重写
      const other: Surface = mode === 'greet' ? 'chat' : 'greet';
      const os = await runPageFn(other, { mode: 'state' }, { tabId }).catch(() => null);
      const there = other === 'greet' ? os?.dialogOpen && os?.hasSend : os?.boxVisible && os?.hasInput;
      if (there) {
        const t: any = await runPageFn(other, { mode: 'type', text: greeting }, { tabId }).catch(() => null);
        if (t?.ok && (!t.surface || t.surface === other)) { mode = other; if (t.convName) convName = t.convName; }
      }
    }
    if (Date.now() >= sendDeadline) return fail('still-disabled', '输入了内容，但发送按钮一直不解禁');
    await sleep(POLL_MS);
  }
}

/** 在已打开的详情页里点「立即沟通 / 继续沟通」，写入并发送，可选服务端确认 */
export async function greetInPage(page: JobPage, greeting: string, verify?: (job: Job, greeting: string) => Promise<boolean>): Promise<GreetOutcome> {
  const job: Job = { ...page.job, name: page.name };
  try {
    const btnDeadline = Date.now() + 12_000;
    let clicked: any = null;
    for (;;) {
      clicked = await runPageFn('detail', { mode: 'chat-click' }, { tabId: page.tabId }).catch(() => null);
      if (clicked?.ok) break;
      if (Date.now() >= btnDeadline) return { ok: false, step: clicked?.step ?? 'no-chat-btn', detail: '页面上找不到「立即沟通」按钮' };
      await sleep(1000);
    }
    const r = await typeAndSend(page.tabId, greeting, async () => {
      // 重点前先确认上次点击没生效（「立即沟通」→「继续沟通」就不能再点）
      const sc = await runPageFn('detail', { mode: 'scan' }, { tabId: page.tabId }).catch(() => null);
      const btnText = String(sc?.btnText ?? '');
      if (sc?.alreadyTalked || (btnText && !/立即沟通/.test(btnText))) return;
      await runPageFn('detail', { mode: 'chat-click' }, { tabId: page.tabId }).catch(() => null);
    });
    const base = { convName: r.convName, quota: r.quota };
    if (!r.ok) return { ok: false, step: r.step, detail: r.detail, ...base };
    if (verify && !(await verify(job, greeting))) return { ok: false, step: 'not-sent', detail: '服务端会话里没找到这条消息', ...base };
    return { ok: true, step: 'sent', ...base };
  } catch (e) {
    return { ok: false, step: 'error', detail: (e as Error).message };
  }
}

/* ---------------- 服务端确认 ---------------- */

/** 服务端确认这个 HR 的会话里真的有这条消息（精确路径 historyMsg?bossId=…，失败时按名字兜底） */
export async function verifyGreeting(client: BossClient, job: Job, greeting: string, sessions?: ChatSession[], opt: { maxCandidates?: number } = {}): Promise<boolean> {
  const head = greeting.slice(0, 12);
  if (job.bossId) {
    try {
      const res: any = await client.request(HISTORY_PATH, { method: 'GET', query: { bossId: job.bossId } });
      const msgs: any[] = res?.zpData?.messages ?? [];
      return msgs.some((m) => String(m?.body?.text ?? '').includes(head));
    } catch (e) {
      // code=19：这个 HR 还没有会话 → 确实没发出去；其它错误落到旧路径兜底
      if ((e as any)?.code === 19) return false;
    }
  }
  let list: ChatSession[];
  try { list = sessions ?? (await listSessions(client, { labelId: 0, enrich: 'none' })); }
  catch { return false; }
  const cands = list.filter((s) => {
    const jobOk = !job.name || !s.jobName || s.jobName.includes(job.name) || job.name.includes(s.jobName);
    const nameOk = !job.bossName || !s.name || s.name === job.bossName;
    return jobOk && nameOk;
  });
  // 不要求 from === 'me'：服务端把打招呼消息记成 peer，只认内容
  for (const s of cands.slice(0, Math.max(1, opt.maxCandidates ?? 2))) {
    try {
      const msgs = await listMessages(client, s, { limit: 10 });
      if (msgs.some((m) => String(m.text ?? '').includes(head))) return true;
    } catch { /* ignore */ }
  }
  return false;
}
