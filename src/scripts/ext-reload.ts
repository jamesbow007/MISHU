/**
 * 让扩展自己重载 —— 改完 extension/background.js 后跑这个就行。
 *
 * 为什么需要它：
 *   Chrome 加载扩展时会把资源（background.js 等）**缓存住**，磁盘上改了不重载不生效；
 *   而重载的入口 chrome.runtime.reload() 只有扩展自己的代码能调用。
 *   于是每次改完扩展都得手动去 chrome://extensions/ 点「🔄 重新加载」。
 *
 * 怎么绕开这个死结：
 *   扩展启动时记下自己的启动时刻（SW_START）和正在跑的源码指纹（selfHash），
 *   并在 /diag 里报上来。本脚本把磁盘上 background.js 的**修改时间**和
 *   **内容哈希**发过去，扩展比一下：
 *     · 磁盘比我新（mtime > SW_START，或哈希不同）→ chrome.runtime.reload()
 *     · 一样 → 跑的就是磁盘上这份，不用重载
 *
 * ⚠️ 这个脚本**不修改任何文件** —— 磁盘上的 background.js 保持原样，
 *    git 里不会有任何多余改动。
 *
 * 用法：npm run ext:reload
 */
import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';
import vm from 'node:vm';
import { fileURLToPath } from 'node:url';

import { bridge, bridgeStatus } from '../api/bridge.js';
import { sleep } from '../api/util.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', '..');
const BG = path.join(ROOT, 'extension', 'background.js');

const sha256 = (text: string) => crypto.createHash('sha256').update(text, 'utf8').digest('hex');

/**
 * 语法检查 —— **必须在把代码推给扩展之前**。
 *
 * 为什么这道检查值得加：
 *   background.js 一旦有语法错误，扩展的 service worker **直接起不来**，
 *   而 Chrome 还会把这份坏文件**缓存住** —— 之后连「SW 停了再启动」都读不回磁盘，
 *   只能去 chrome://extensions/ 手动点「🔄 重新加载」才能救回来。
 *   （这个坑 2026-11-15 实测踩过一次：一句 await 写在了非 async 函数里。）
 *
 * ⚠️ **必须用「经典脚本」目标解析** —— manifest.json 里 background.js 是
 *    普通 service worker（没有 "type": "module"），而 node --check 会照着
 *    本仓库 package.json 的 "type": "module" 走 **ESM**：
 *    顶层 await、import 语句在 ESM 里合法、在经典 SW 里是致命 SyntaxError ——
 *    也就是说 node --check 恰好放过了它最该拦的那类错。
 *    node:vm 的 Script 用的就是经典脚本目标。
 */
function checkSyntax(): void {
  const src = fs.readFileSync(BG, 'utf8');
  try {
    new vm.Script(src, { filename: BG });
  } catch (e: any) {
    const out = String(e?.stack ?? e?.message ?? e).trim();
    console.error('❌ extension/background.js 语法有问题 —— **没有推给扩展**（推了扩展就起不来了）');
    console.error(out.split('\n').slice(0, 8).join('\n'));
    console.error('\n改好再跑一次 npm run ext:reload。');
    process.exit(1);
  }
}

async function main() {
  // 扩展的诊断信息刷屏 —— 关掉
  process.env.BOSS_ZHIPIN_QUIET_DIAG = '1';

  // ⓪ 语法先过一遍 —— 坏代码绝不能推给扩展
  checkSyntax();

  await bridge.start();

  // ① 等扩展连上（桥接刚起来时扩展要重连一次）
  let connected = false;
  for (let i = 0; i < 24; i++) {
    if ((await bridgeStatus())?.connected) {
      connected = true;
      break;
    }
    await sleep(500);
  }
  if (!connected) {
    console.error('❌ 扩展没连上本地桥接。可能是这几种情况：');
    console.error('   ① chrome://extensions/ 里扩展被停用了 → 点「🔄 重新加载」');
    console.error('   ② 扩展的 background.js 有语法错误 → SW 起不来（改完先跑 node --check extension/background.js）');
    console.error('   ③ 端口 39115 被别的进程占着 → 那个僵尸桥接把扩展的任务都吃掉了');
    process.exit(1);
  }

  // ② 触发一次 cookie 采集 —— 扩展借这个机会把 swStart / selfHash 报上来。
  //    必须显式派任务：远程模式下 requestCookies 可能直接返回宿主缓存，
  //    拿到的就是**旧**的诊断数据（swStart / selfHash 都是过期的）。
  try {
    await bridge.runTask({ kind: 'cookies' }, 8000);
  } catch {
    /* ignore */
  }
  await sleep(300);
  const st = await bridgeStatus();

  // ③ 磁盘上的代码 —— 只读，不改
  const stat = fs.statSync(BG);
  const diskHash = sha256(fs.readFileSync(BG, 'utf8'));
  console.log(`磁盘上的 background.js：${stat.size} 字节，修改于 ${new Date(stat.mtimeMs).toLocaleString('zh-CN', { hour12: false })}`);
  console.log(`扩展当前：SW 启动于 ${st?.swStart ? new Date(st.swStart).toLocaleString('zh-CN', { hour12: false }) : '(未知)'}`);

  // ④ 派「自重载」任务。
  //    扩展要重载时会直接 chrome.runtime.reload()，**故意不回结果** ——
  //    所以这里只等 2.5 秒：回不来就是「正在重载」，等满 12 秒纯属白等。
  //
  // ★ **无条件强制重载**（diskMtime 传**未来时间戳**）。
  //
  //   为什么不能靠扩展自己判断「磁盘比我新」—— **它判定不了**：
  //     · selfHash：扩展用 fetch(chrome.runtime.getURL('background.js')) 算，
  //       在**已解压扩展**模式下读到的就是磁盘那份 → **恒等于**磁盘 hash
  //       → 两个信号没有一个能反映「内存里跑的是哪一版」
  //     · SW_START：只是**本次 SW 的启动时刻**（MV3 空闲 30 秒就回收）
  //       → 反映的是 SW 生命周期，不是代码版本
  //     · 而 Chrome 对扩展资源有缓存 → **SW 重启 ≠ 重新从磁盘加载**
  //       （只有 chrome.runtime.reload() 才强制重载）
  //
  //   实测（2026-11-22）：改了扩展跑这个脚本，它说「不用重载」，
  //   但新代码**确实没生效** —— 手动强制 reload 之后才生效。
  //
  //   这个脚本的用途本来就是「让扩展跑到磁盘上的代码」→ 无条件 reload 就对了。
  let triggered = false;
  try {
    const r = await bridge.runTask(
      { kind: 'self-reload', diskMtime: Date.now() + 60_000, diskHash },
      2_500,
    );
    if (r?.ok && r?.data?.reloaded === false) {
      console.log('ℹ️  扩展跑的就已经是磁盘上的代码 —— 不用重载。');
      process.exit(0);
    }
    triggered = true;
  } catch {
    // 重载会让 SW 当场死掉，结果回不来 —— 那正是重载成功的信号
    triggered = true;
  }

  // ⑤ 等扩展重新连上，并确认它跑的是新代码
  for (let i = 0; i < 40; i++) {
    await sleep(500);
    const s2 = await bridgeStatus();
    if (!s2?.connected) continue;
    // ⚠️ 原来的 `|| selfHash === diskHash` 是**恒真**的（已解压模式下 selfHash
    //    恒等于磁盘 hash）→ 等于没判。只看 swStart：reload 一定让它变成当前时刻。
    const fresh = (s2.swStart ?? 0) > stat.mtimeMs;
    if (fresh) {
      console.log('✅ 扩展已重载，跑的是磁盘上的新代码。');
      process.exit(0);
    }
  }
  console.log(
    triggered
      ? '⚠️ 已发出重载指令，但没确认到新代码生效 —— 去 chrome://extensions/ 手动点一下「🔄 重新加载」。'
      : '⚠️ 没确认到扩展状态。',
  );
  process.exit(1);
}

main().catch((e) => {
  console.error('❌', (e as Error).message);
  process.exit(1);
});
