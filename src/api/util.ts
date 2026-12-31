/**
 * 小工具。
 */

/**
 * 等一会儿（毫秒）。
 *
 * 守护进程的轮询、扩展自重载的等待、页面任务的节奏全靠它 ——
 * 之前每个文件各写一份 `new Promise((r) => setTimeout(r, ms))`。
 */
export const sleep = (ms: number): Promise<void> =>
  new Promise((resolve) => setTimeout(resolve, ms));

/**
 * 等一会儿，但每隔一小段就看一眼「要不要提前走」。
 *
 * ★ 返回 true = 被 shouldStop 打断（别再往下做事了）；false = 正常等满。
 * 一次 sleep(ms) 是不可中断的，而等待多长往往由配置决定（招呼间隔、轮间休眠），
 * 想要「随时能叫停」就得把长等待切成小段轮询。
 */
export async function sleepUnless(ms: number, shouldStop: () => boolean, tickMs = 250): Promise<boolean> {
  const deadline = Date.now() + ms;
  for (;;) {
    if (shouldStop()) return true;
    const left = deadline - Date.now();
    if (left <= 0) return false;
    await sleep(Math.min(tickMs, left));
  }
}
