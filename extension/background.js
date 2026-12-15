/**
 * MISHU —— 后台 service worker
 *
 * 职责：把浏览器里的 zhipin cookie 明文交给本地 MCP 服务。
 * 不做任何页面操作 —— 只读 cookie。
 *
 * 协议（与本地 MCP 服务）：
 *   GET  /poll?wait=1   长轮询。有任务立刻返回 {taskId, kind}，否则挂起至多 25s
 *   POST /cookies       扩展 → MCP 服务，回传 cookie 明文 {taskId?, cookies:[...]}
 */

const LOCAL = 'http://127.0.0.1:39115';

/**
 * 往本地桥接 POST 一个 JSON。
 *
 * 回传结果、报诊断、回传 cookie、派任务结果 —— 四处都是同一段 fetch，
 * 之前各抄一遍。
 */
async function postJson(path, body) {
  try {
    await fetch(`${LOCAL}${path}`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify(body),
    });
    return true;
  } catch (e) {
    return false;
  }
}

let booted = false;

/**
 * 这个 service worker 实例的启动时刻 + 它正在跑的源码指纹。
 *
 * 用途：让本地脚本能判断「磁盘上的 background.js 是不是比我新」——
 * 新的话扩展就自己 chrome.runtime.reload()（省得每次都让人去
 * chrome://extensions/ 手动点「重新加载」）。
 *
 * 两个信号互补：
 *   SW_START  —— 磁盘文件比这个时间新，说明我跑的是旧代码
 *   selfHash  —— 把自己正在跑的源码算个指纹，跟磁盘上的对比
 *                （service worker 空闲重启后**不会**重新读磁盘，
 *                 所以光看时间会漏判）
 */
const SW_START = Date.now();
let selfHash = '';

async function hashText(text) {
  try {
    const buf = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(text));
    return Array.from(new Uint8Array(buf))
      .map((b) => b.toString(16).padStart(2, '0'))
      .join('');
  } catch (e) {
    return '';
  }
}

async function selfSourceHash() {
  try {
    const res = await fetch(chrome.runtime.getURL('background.js'), { cache: 'no-store' });
    return await hashText(await res.text());
  } catch (e) {
    return '';
  }
}

// 算一次就够 —— 源码在 SW 生命周期里不会变
selfSourceHash().then((h) => {
  selfHash = h;
});

/** 把任务结果回传给本地桥接 */
async function postResult(taskId, payload) {
  await postJson(`/result/${taskId}`, payload);
}

/**
 * 处理「自重载」任务：磁盘上的代码比我跑的旧 → 重载自己。
 *
 * 本地脚本（npm run ext:reload）把磁盘上 background.js 的修改时间和
 * 内容哈希发过来；两个信号任一表明「磁盘比我新」就重载。
 */
async function handleSelfReload(taskId, task) {
  const diskMtime = Number((task && task.diskMtime) || 0);
  const diskHash = String((task && task.diskHash) || '');

  const byTime = !!diskMtime && diskMtime > SW_START;
  const byHash = !!diskHash && !!selfHash && diskHash !== selfHash;

  if (!byTime && !byHash) {
    await postResult(taskId, {
      ok: true,
      data: { reloaded: false, swStart: SW_START, selfHash, reason: '跑的就是磁盘上这份代码' },
    });
    return;
  }
  // 磁盘上改过了 → 重载。SW 会死，所以不回报结果（调用方会超时，那是预期的）。
  chrome.runtime.reload();
}

/**
 * 常驻「自动投递」用的固定标签页。
 *
 * 为什么需要固定：
 *   - 每开一个新标签页都要等 SPA 渲染（实测 3~8 秒），而桥接任务有 20 秒硬上限；
 *   - 未读数靠 MQTT 推送，页面开着才有 —— 固定住一个标签页，MQTT 连接就一直活着。
 * 空闲太久（10 分钟）自动关掉，免得守护进程崩了之后留下一个永远开着的标签页。
 *
 * ⚠️ **固定页必须存在 SW 之外**：
 *   MV3 的 service worker 随时会被回收，模块里的变量一重置就忘了固定页是谁 ——
 *   下一轮就会另开一个，旧的那个再也关不掉（标签页会越攒越多）。
 *
 * ⚠️ **用 storage.local，不用 storage.session**：
 *   session 在扩展 reload / update 时会被**清空** —— 而我们自己的开发流程
 *   （npm run ext:reload）天天触发。账本一清零，旧固定页就成了没人认领的孤儿
 *   （泄漏 bug 换个马甲回来）。local 跨 reload 存活；
 *   浏览器重启后 tabId 全部失效也无妨 —— tabs.get 抛错就清空，
 *   sweepOrphans 对死 id 的 remove 会被 catch 掉，自愈。
 *
 * state = { tabId, at, opened: number[] }
 *   tabId —— 当前固定的那个标签页
 *   at    —— 最后一次使用它的时间（用来判断空闲）
 *   opened —— 本扩展开过的所有标签页，用来清理孤儿页
 */
const PIN_KEY = 'daemonTab';
const PIN_IDLE_MS = 10 * 60 * 1000;
/**
 * 页面加载最多等多久。
 *
 * 必须远小于桥接任务的 20 秒硬上限 —— 剩下的额度要留给
 * 渲染等待 + executeScript（扫一遍消息页实测 2.1 秒）。
 */
const PAGE_LOAD_BUDGET_MS = 10_000;

async function loadPin() {
  try {
    return (await chrome.storage.local.get(PIN_KEY))[PIN_KEY] ?? null;
  } catch (e) {
    return null;
  }
}

async function savePin(next) {
  try {
    if (next) await chrome.storage.local.set({ [PIN_KEY]: next });
    else await chrome.storage.local.remove(PIN_KEY);
  } catch (e) {
    /* ignore */
  }
}

/**
 * 读-改-写收在一处 —— 「谁在什么时候改 pin」只看这一个函数。
 * 之前五处调用点各自 loadPin → 展开 → savePin，await 的间隙里交错写
 * 会用旧 opened[] 覆盖掉别人的变更（比如把刚移除的死 id 又写回去）。
 */
async function updatePin(fn) {
  const next = fn((await loadPin()) || { tabId: null, at: 0, opened: [] });
  await savePin(next);
  return next;
}

/** 关掉本扩展开过、但已经不是固定页的那些标签页（孤儿页） */
/** 关掉本扩展开过、但已经不是固定页的那些标签页（孤儿页） */
async function sweepOrphans(keepTabId) {
  await updatePin((pin) => {
    const orphans = (pin.opened ?? []).filter((id) => id !== keepTabId);
    if (orphans.length) chrome.tabs.remove(orphans).catch(() => {});
    return { ...pin, opened: (pin.opened ?? []).filter((id) => id === keepTabId) };
  });
}

/**
 * 关掉我们开过的所有标签页（固定页 + 孤儿），并清空账本。
 *
 * 「释放固定页」（守护进程退出）和「空闲清理」（10 分钟闹钟）都走这里 ——
 * 两处各自手写的话迟早漂移（之前就漂过：一边有 tabId 兜底一边没有）。
 */
async function closeAllOpenedTabs() {
  const pin = await loadPin();
  const ids = [...new Set([...(pin?.opened ?? []), ...(pin?.tabId ? [pin.tabId] : [])])];
  if (ids.length) await chrome.tabs.remove(ids).catch(() => {});
  await savePin(null);
  return ids.length;
}

/**
 * tabs 域任务的统一信封 —— 加第三种 tabs 任务不用再抄一遍 try/postResult。
 */
async function tabsTask(taskId, compute) {
  try {
    await postResult(taskId, { ok: true, data: await compute() });
  } catch (e) {
    await postResult(taskId, { ok: false, error: String((e && e.message) || e) });
  }
}

/** 列出浏览器里所有的标签页 —— 排查「标签页是不是越攒越多」用 */
async function listTabsData() {
  const allTabs = await chrome.tabs.query({}); // 一次全量查询，客户端过滤，省一次 IPC
  const pin = await loadPin();
  return {
    totalTabs: allTabs.length,
    pinTabId: pin?.tabId ?? null,
    // 全部列出来（不只 BOSS 的）—— 万一泄漏的不是 BOSS 页面，也要看得见
    tabs: allTabs.slice(0, 200).map((t) => ({
      id: t.id,
      title: String(t.title || '').slice(0, 40),
      url: String(t.url || '').slice(0, 120),
      active: !!t.active,
      windowId: t.windowId,
      isZhipin: /^https:\/\/([^\/]+\.)?zhipin\.com\//.test(String(t.url || '')),
    })),
  };
}

/**
 * 清理「泄漏」出来的标签页。
 *
 * 之前有个 bug 会让守护进程每轮漏几个标签页，几小时就能攒几百个。
 * 修好之后不会再漏，但已经漏掉的那些还在浏览器里 —— 这个任务负责收尾。
 *
 * 规则：关掉所有 BOSS直聘 聊天页标签页，但**保留每个窗口当前正在看的那一个**
 * （免得把用户正在读的消息页也关了）。dryRun=true 时只报告不关。
 */
async function closeLeakedTabsData(task) {
  const dryRun = !!(task && task.dryRun);
  const allTabs = await chrome.tabs.query({});
  const pin = await loadPin();
  const chat = allTabs.filter((t) =>
    /^https:\/\/([^\/]+\.)?zhipin\.com\/web\/geek\/chat/.test(String(t.url || '')),
  );
  // 保留：每个窗口当前正在看的那一个 + 守护进程自己固定的那个
  // （注意是按「标签页」保留，不是按窗口 —— 一个窗口里可能攒了几十个）
  const keep = new Set([...allTabs.filter((t) => t.active).map((t) => t.id), ...(pin?.tabId ? [pin.tabId] : [])]);
  const targets = chat.filter((t) => !keep.has(t.id));
  // chrome.tabs.remove 接受 id 数组，一次调用关全部 ——
  // 这个命令的设计场景就是「攒了几百个」，逐个 await 会白白吃 20 秒预算
  if (!dryRun && targets.length) await chrome.tabs.remove(targets.map((t) => t.id)).catch(() => {});
  return { found: chat.length, closed: dryRun ? 0 : targets.length, kept: chat.length - targets.length };
}

/**
 * 释放固定标签页（守护进程退出时调用）。
 *
 * 单独做一个任务种类，而不是拿 `pin:false` 反义表示「释放」——
 * 一个布尔扛三种语义迟早会漏。
 */
async function releasePinnedTab(taskId) {
  const closed = await closeAllOpenedTabs();
  await postResult(taskId, { ok: true, data: { released: true, closed } });
}

async function collectCookies() {
  // 只查 zhipin 域。
  // 之前会枚举整个浏览器的 cookie 罐（getAll({})）只为打一行诊断日志 ——
  // 既浪费，又把无关站点的域名带出去了。
  try {
    const list = await chrome.cookies.getAll({ domain: 'zhipin.com' });
    const cookies = list.map((c) => ({
      name: c.name,
      value: c.value,
      domain: c.domain,
      path: c.path,
      secure: c.secure,
      httpOnly: c.httpOnly,
    }));
    await reportDiag({
      zhipinCount: cookies.length,
      zhipinNames: cookies.map((c) => c.name),
      // 供本地脚本判断「磁盘上的代码是不是比我新」
      swStart: SW_START,
      selfHash,
    });
    return cookies;
  } catch (e) {
    console.warn('[mishu] 取 cookie 失败', e);
    return [];
  }
}

/** 把诊断信息发给本地服务 */
async function reportDiag(diag) {
  await postJson('/diag', diag);
}

async function postCookies(taskId, cookies) {
  // postJson 出错时返回 false —— 所以这里要自己判，
  // 不然本地服务没起来的时候徽章还会显示「已同步 N 个 cookie」。
  const ok = await postJson('/cookies', { taskId: taskId ?? null, cookies });
  if (!ok) {
    await setBadge('!', '#dc2626');
    console.warn('[mishu] 回传 cookie 失败（本地服务没起来？）');
    return false;
  }
  await setBadge(String(cookies.length), cookies.length ? '#16a34a' : '#dc2626');
  if (!cookies.length) {
    console.warn(
      '[mishu] 拿到 0 个 cookie —— 检查 manifest 的 host_permissions 是否包含 https://*.zhipin.com/*，' +
        '以及浏览器是否已登录 zhipin.com',
    );
  }
  return true;
}

/** 状态徽章：让用户一眼看出通没通 */
async function setBadge(text, color) {
  try {
    await chrome.action.setBadgeText({ text });
    await chrome.action.setBadgeBackgroundColor({ color });
    await chrome.action.setTitle({
      title:
        text === '!'
          ? '本地服务未连接 —— 请先运行 npm run bridge 或 npm run watch'
          : `已同步 ${text} 个 cookie`,
    });
  } catch (e) {
    /* ignore */
  }
}

/**
 * 任务派发 —— pollOnce（定时）和 pollLoop（长轮询）共用一份。
 *
 * 以前两处各写一遍，加一种 kind（比如自重载）就得改两个地方，
 * 漏改一处会静默走 cookie 分支（任务没执行，也不报错）。
 */
async function dispatch(data) {
  if (!data || data.idle) return;
  if (data.kind === 'api') return runApiTask(data.taskId, data.task);
  if (data.kind === 'page') return runPageTask(data.taskId, data.task);
  if (data.kind === 'self-reload') return handleSelfReload(data.taskId, data.task);
  if (data.kind === 'tab-release') return releasePinnedTab(data.taskId);
  if (data.kind === 'tabs') return tabsTask(data.taskId, listTabsData);
  if (data.kind === 'tabs-close') return tabsTask(data.taskId, () => closeLeakedTabsData(data.task));
  // 关掉指定的几个标签页（主动打招呼流程自己开的标签页，用完要收掉）
  if (data.kind === 'tab-close') {
    return tabsTask(data.taskId, async () => {
      const ids = (data.task?.tabIds ?? []).map(Number).filter((n) => Number.isFinite(n) && n > 0);
      if (!ids.length) return { closed: 0 };
      // ⚠️ **只关还活着的页** —— chrome.tabs.remove 是**批量**操作，
      //    混一个不存在的 id 进去会整批失败（No tab with id），
      //    连还开着的那几个也关不掉（用户中途自己关了一个就中招）。
      const alive = [];
      for (const id of ids) {
        const t = await chrome.tabs.get(id).catch(() => null);
        if (t) alive.push(t);
      }
      if (!alive.length) return { closed: 0, gone: ids.length };
      // ⚠️ **别关用户正在看的那个** —— 「关掉这轮新开的」是按差集算的，
      //    万一用户中途自己开了个页、又切过去看了，那个页不该由我们关掉。
      //    但**窗口里只有它一个**时不用护：那种是自己新建窗口开的页
      //    （浏览器一个窗口都没有时的兜底路径），护了就永远关不掉。
      const all = await chrome.tabs.query({});
      const activeIds = new Set(all.filter((t) => t.active).map((t) => t.id));
      const perWindow = new Map();
      for (const t of all) perWindow.set(t.windowId, (perWindow.get(t.windowId) ?? 0) + 1);
      const targets = alive.filter((t) => {
        if (!activeIds.has(t.id)) return true;
        return (perWindow.get(t.windowId) ?? 0) <= 1; // 窗口里就它一个 → 关
      });
      if (targets.length) await chrome.tabs.remove(targets.map((t) => t.id)).catch(() => {});
      // closed 报**实际关掉的**数量（不是打算关的）——
      // 否则调用方会把同一个页算两次。
      return {
        closed: targets.length,
        skipped: alive.length - targets.length,
        gone: ids.length - alive.length,
      };
    });
  }
  // 重载标签页 —— 用来救「页面卡住、列表加载不出来」的标签页
  // （后台标签页被 Chrome 限流/冻结时，重载能让它把初始化重跑一遍）
  if (data.kind === 'tab-reload') {
    return tabsTask(data.taskId, async () => {
      const id = Number(data.task?.tabId);
      if (!id) return { reloaded: false };
      await chrome.tabs.reload(id).catch(() => {});
      return { reloaded: true, tabId: id };
    });
  }
  if (data.kind === 'cookies') {
    const cookies = await collectCookies();
    return postCookies(data.taskId, cookies);
  }
  // 兜底必须报错，不能静默走 cookie —— 上次泄漏事故的根因之一就是
  // 某个新任务种类被旧的派发链漏掉后，静默变成了「采集 cookie 还返回成功」。
  await postResult(data.taskId, { ok: false, error: '未知任务类型：' + String(data.kind) });
}

async function pollOnce() {
  try {
    const res = await fetch(`${LOCAL}/poll?wait=1`, { cache: 'no-store' });
    await dispatch(await res.json());
  } catch (e) {
    await setBadge('!', '#dc2626');
  }
}

/**
 * 长轮询循环：**处理完立刻进入下一轮**。
 *
 * 原来用 setInterval(3000) 节流，结果每个任务之间要等最多 3 秒 ——
 * 一条命令要发 6~10 个请求，光排队就得 20 秒（实测 read-unread 21 秒）。
 * 改成循环后：任务一派发就被挂起的 poll 立刻接走，单次请求回到 ~200ms。
 */
async function pollLoop() {
  for (;;) {
    try {
      const res = await fetch(`${LOCAL}/poll?wait=1`, { cache: 'no-store' });
      await dispatch(await res.json());
    } catch (e) {
      await setBadge('!', '#dc2626');
      await new Promise((r) => setTimeout(r, 1000));
    }
    // 不等 tick，直接下一轮
  }
}

/**
 * 打开一个页面（真实加载），提取其中的内容后关掉。
 *
 * 为什么不用 fetch 直接拉：岗位详情页受网关签名保护（__zp_stoken__），
 * 裸 fetch 会拿到 code=37。真实浏览器加载时，页面自己会跑安全 JS 刷新 token，
 * 我们只在渲染完成后把 DOM 读出来。
 */
async function runPageTask(taskId, task) {
  const send = (payload) => {
    postJson(`/result/${taskId}`, payload);
  };

  let tab = null;
  let reused = false; // 复用用户已有的标签页时不能关掉它
  let fromUser = false; // 复用「用户自己正在看的」标签页 —— 绝对不能被关掉
  let createdWindowId = null; // 自己建的窗口 → 收尾时连窗口一起关
  try {
    // ⓪ 指定标签页：直接在那个标签页里操作，不开新的也不复用别的。
    //    「点立即沟通」可能会开出一个新标签页（聊天页在那儿），
    //    往那个标签页里发消息就得指明是哪个 —— tabId 就是干这个的。
    if (task.tabId) {
      try {
        const t = await chrome.tabs.get(task.tabId);
        if (t) {
          tab = t;
          reused = true; // 不是我们开的，不能关
        } else {
          send({ ok: false, error: '标签页不在了：' + task.tabId, tabId: tab?.id ?? task.tabId });
          return;
        }
      } catch (e) {
        // ⚠️ 任务体里没有 taskId（id 在外层信封上）—— 拼 task.taskId 只会打出 undefined
        send({ ok: false, error: '标签页不在了：' + task.tabId, tabId: task.tabId });
        return;
      }

      // **把这个标签页导航到别的地址** ——
      // 「一个标签页来回用」的关键：不每个岗位都新开一个（用户看到一堆页面闪来闪去）。
      if (task.goto) {
        try {
          await chrome.tabs.update(tab.id, { url: task.goto });
          // ⚠️ **两步共用一个总预算** —— tabs.update 是「请求发出」就返回，
          //    status 要到新文档 commit 才变。这中间旧页面还是 complete，
          //    下面的 executeScript 会读到**上一个岗位**的 DOM。
          //    所以先等地址真的换过去，再等新页面加载完。
          //    （共用预算：两步各 10 秒的话最坏 20 秒会撞上桥接的硬上限。）
          const navDeadline = Date.now() + PAGE_LOAD_BUDGET_MS;
          const landed = await waitForTabUrl(tab.id, task.goto, Math.max(0, navDeadline - Date.now()));
          await waitForTabLoad(tab.id, Math.max(0, navDeadline - Date.now()));
          tab = (await chrome.tabs.get(tab.id)) ?? tab;
          // ⚠️ **没落到目标地址要报错** —— 跳了登录页/被改地址时，
          //    下面读到的会是空 DOM，静默下去会被误判成「这个岗位没有 JD」。
          if (landed && !landed.ok) {
            send({
              ok: false,
              error: '标签页没导航到目标地址（可能被重定向）：' + String(tab.url || '').slice(0, 120),
              tabId: tab.id,
            });
            return;
          }
        } catch (e) {
          send({ ok: false, error: '标签页导航失败：' + String((e && e.message) || e), tabId: tab.id });
          return;
        }
      }
    }

    // ① 固定标签页优先：省掉页面加载时间，也让 MQTT 连接常驻
    //
    // ⚠️ **只有明确要固定页的任务（task.pin）才复用它。**
    //    以前谁都能复用固定页 —— 打招呼流程传的是 own:true
    //    （=「开自己的页，别动我的界面」），却会落到守护进程钉住的聊天标签页上：
    //      · 读到的不是岗位页，是聊天页 → JD 读空、岗位名读空
    //      · 还会把那个锚点导航到岗位详情页 → 守护进程卡在岗位页上出不来
    //    守护进程自己（auto-deliver）传的就是 pin:true，所以它照旧复用固定页。
    if (!tab && task.type === 'dom' && task.pin) {
      const pin = await loadPin();
      if (pin?.tabId) {
        try {
          const t = await chrome.tabs.get(pin.tabId);
          if (t && !t.incognito) {
            tab = t;
            reused = true;
            await updatePin((p) => ({ ...p, at: Date.now() }));
          } else {
            await savePin(null); // 标签页没了
          }
        } catch (e) {
          await savePin(null); // 标签页被用户关了
        }
      }
    }

    // ② DOM 探针优先复用「已经打开的」消息页 —— 不新开标签页、不打断用户
    //    task.own = true 时跳过：守护进程要自己的标签页，不动用户正在看的页面
    if (!tab && task.type === 'dom' && !task.own) {
      try {
        const open = await chrome.tabs.query({ url: ['https://*.zhipin.com/web/geek/chat*'] });
        const hit = open.find((t) => !t.incognito);
        if (hit) {
          tab = hit;
          reused = true;
          fromUser = true;
        }
      } catch (e) {
        /* ignore */
      }
    }

    if (!tab) {
      // 后台打开，不打断用户当前标签页
      const opened = await openTabFor(task.url);
      tab = opened.tab;
      // 窗口是我们自己建的 → 收尾时连窗口一起关，别留空窗口壳
      if (opened.createdWindow) {
        createdWindowId = opened.windowId;
      }
      // ⚠️ **先固定，再等加载**。
      //   顺序反了会漏标签页：页面加载慢 → 这一次的任务撞上桥接的 20 秒上限超时 →
      //   固定页没设上（finally 里 task.pin 为真时又不关它）→
      //   下一轮又以为没有固定页，再开一个 → 每轮漏好几个，标签页越攒越多。
      //   只固定「我们自己开的」—— 用户正在看的页面绝不能被当成固定页。
      if (task.pin && tab && tab.id && !fromUser) {
        await updatePin((p) => ({
          tabId: tab.id,
          at: Date.now(),
          opened: [...new Set([...(p.opened ?? []), tab.id])],
        }));
      }
      await waitForTabLoad(tab.id, PAGE_LOAD_BUDGET_MS);
      // 上一轮留下的孤儿页（固定页换过、SW 重启过）顺手清掉
      if (task.pin) await sweepOrphans(tab.id);
    }

    // 给页面一点渲染时间；复用已有标签页时页面早加载好了，不用等
    await new Promise((r) => setTimeout(r, reused ? 300 : task.waitMs ?? 1200));

    // 「DOM 探针」任务：在页面上下文里跑一段固定脚本，把页面状态读回来。
    // 用 executeScript(func) 而不是 content script —— func 会被序列化注入，
    // 能直接拿到 DOM / computed style，不受扩展 CSP 的 eval 限制。
    // （固定页的写入在上面「新开标签页」分支里已经做过了 —— 这里不再写）
    if (task.type === 'dom') {
      try {
        const picked = task.fn ? getPageFn(task.fn) : null;
        // ⚠️ 未知页面函数要在**这里**报出去 —— 放后面的话 fn 会落到 domProbe
        //    （非空），真正炸的是下一行的 picked.surface，报出来的错是
        //    「Cannot read properties of null」而不是「未知页面函数：xxx」。
        if (task.fn && !picked) {
          send({ ok: false, error: '未知页面函数：' + task.fn, tabId: tab?.id ?? null });
          return;
        }
        const fn = picked ? picked.fn : task.actions ? domActions : domProbe;
        if (!fn) {
          send({ ok: false, error: '没有可执行的页面函数', tabId: tab?.id ?? null });
          return;
        }
        // surface 决定页面函数用哪套选择器（弹窗 / 聊天页 / 两个都要）
        const arg = task.fn
          ? { ...(task.arg ?? {}), ...(picked?.surface ? { surface: picked.surface } : {}) }
          : task.actions
            ? task.actions
            : task.probe || 'unread';
        const out = await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          func: fn,
          args: [arg],
        });
        // 把 tabId 一起报回去 —— 「点立即沟通」可能开新标签页，
        // 调用方得知道去哪个标签页里发消息
        send({ ok: true, data: out?.[0]?.result ?? null, tabId: tab.id ?? null });
      } catch (e) {
        send({ ok: false, error: 'DOM 操作失败：' + String((e && e.message) || e), tabId: tab?.id ?? null });
      }
      return;
    }

    let res;
    try {
      res = await chrome.tabs.sendMessage(tab.id, { type: 'extract' });
    } catch (e) {
      // content script 没注入 → 注入后重试
      try {
        await chrome.scripting.executeScript({
          target: { tabId: tab.id },
          files: ['content.js'],
        });
        await new Promise((r) => setTimeout(r, 400));
        res = await chrome.tabs.sendMessage(tab.id, { type: 'extract' });
      } catch (e2) {
        send({ ok: false, error: '提取失败：' + String((e2 && e2.message) || e2), tabId: tab?.id ?? null });
        return;
      }
    }

    send(res && res.ok ? res : { ok: false, error: '页面没有返回内容', tabId: tab?.id ?? null });
  } catch (e) {
    // ⚠️ 错误信封必须带 tabId —— 调用方可能刚开了个标签页，
    //    拿不到 id 就关不掉它（标签页泄漏）。
    send({ ok: false, error: String((e && e.message) || e), tabId: tab?.id ?? null });
  } finally {
    // 固定标签页不能关（守护进程还要用）；task.keep = 留着别关（调用方自己管）
    const closedTab = tab && tab.id && !reused && !task.pin && !task.keep;
    if (closedTab) chrome.tabs.remove(tab.id).catch(() => {});
    // 自己建的窗口，标签页关掉后窗口也关掉（别留空窗口壳）。
    // 标签页被固定住时不能关窗口 —— 关窗口等于把固定页一起关掉。
    if (createdWindowId && closedTab) chrome.windows.remove(createdWindowId).catch(() => {});
  }
}

/**
 * 通用 DOM 操作器：在页面上下文里按脚本执行一串动作。
 *
 * 为什么需要它：BOSS 的「投递简历 / 发附件简历」本质是**发一条聊天消息**（走 MQTT），
 * 没有可用的 HTTP 接口（onekeydeliver 对猎头岗位返回 code=1，
 * exchange/videoResume/accept 返回 code=1049）。
 * 所以只能模拟用户操作：点开会话 → 点「简历/附件」→ 选简历 → 发送。
 *
 * 动作用 args 传入（可序列化），func 本身自包含 —— 扩展 CSP 禁止 eval。
 */
async function domActions(actions) {
  const out = [];
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  for (const a of actions || []) {
    try {
      if (a.type === 'wait') {
        await sleep(a.ms || 500);
        out.push({ ok: true, type: 'wait' });
        continue;
      }

      if (a.type === 'click') {
        const el = document.querySelector(a.selector);
        if (!el) {
          out.push({ ok: false, type: 'click', error: '没找到 ' + a.selector });
          continue;
        }
        el.click();
        await sleep(a.after ?? 600);
        out.push({ ok: true, type: 'click', text: (el.innerText || '').slice(0, 80) });
        continue;
      }

      if (a.type === 'clickText') {
        const scope = a.scope ? document.querySelector(a.scope) : document;
        const root = scope || document;
        const els = Array.from(root.querySelectorAll(a.tag || 'a,button,div,span,li,em,i,p'));
        const hits = els.filter((e) => {
          const t = (e.innerText || e.textContent || '').trim();
          if (!t) return false;
          return a.exact ? t === a.text : t.includes(a.text);
        });
        // 取文本最贴近的那个（外层容器文本更长，排在前面）
        const el = hits.sort((x, y) => {
          const lx = (x.innerText || '').trim().length;
          const ly = (y.innerText || '').trim().length;
          return lx - ly;
        })[0];
        if (!el) {
          out.push({ ok: false, type: 'clickText', error: '没找到文字「' + a.text + '」' });
          continue;
        }
        el.click();
        await sleep(a.after ?? 800);
        out.push({
          ok: true,
          type: 'clickText',
          clicked: (el.innerText || '').trim().slice(0, 80),
          cls: String(el.className || '').slice(0, 140),
        });
        continue;
      }

      if (a.type === 'dump') {
        const els = Array.from(document.querySelectorAll(a.selector || '*')).slice(0, a.limit || 40);
        out.push({
          ok: true,
          type: 'dump',
          items: els.map((e) => ({
            tag: e.tagName,
            cls: String(e.className || '').slice(0, 160),
            text: (e.textContent || '').replace(/\s+/g, ' ').trim().slice(0, a.textLimit ?? 120),
            visible: !!(e.offsetParent || e.getClientRects().length),
            html: a.html ? e.outerHTML.slice(0, a.html) : undefined,
          })),
        });
        continue;
      }

      if (a.type === 'text') {
        out.push({
          ok: true,
          type: 'text',
          text: (document.body.innerText || '').slice(0, a.limit || 4000),
        });
        continue;
      }

      out.push({ ok: false, type: a.type, error: '未知动作' });
    } catch (e) {
      out.push({ ok: false, type: a.type, error: String((e && e.message) || e) });
    }
  }
  return out;
}

/**
 * 通用页面探索 —— 对**任意**页面都dump四样东西：
 *   ① 这个页面实际调了哪些接口（performance 里的 /wapi/ 请求）
 *   ② 页面上有哪些链接（导航 + 内容链接）
 *   ③ 可见文本
 *   ④ 一些关键元素的计数（行数、卡片数…）
 *
 * 用途：**摸清 zhipin 上到底有哪些数据面**。
 * 接口清单从 performance 拿最准 —— 那是页面自己真实发出去的请求，
 * 比我猜路径靠谱（猜到的多半 404）。
 */
function explorePage() {
  const txt = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();

  // ① 页面真实调过的接口
  const apis = [];
  try {
    for (const e of performance.getEntriesByType('resource')) {
      const u = e.name || '';
      if (u.includes('/wapi/')) {
        const p = u.replace(/^https?:\/\/[^/]+/, '');
        if (!apis.includes(p)) apis.push(p);
      }
    }
  } catch {
    /* performance 取不到就当没有 */
  }

  // ② 链接（去重，保留文本）
  const links = [];
  const seen = new Set();
  for (const a of Array.from(document.querySelectorAll('a[href]'))) {
    const href = a.href || '';
    const t = txt(a).slice(0, 40);
    if (!href || href.startsWith('javascript')) continue;
    const key = href.split('?')[0];
    if (seen.has(key)) continue;
    seen.add(key);
    links.push({ text: t, href: href.replace(/^https?:\/\/[^/]+/, '').slice(0, 160) });
  }

  // ③ 可见文本
  const body = txt(document.body).slice(0, 3000);

  // ④ 一些「这个页面上有多少条记录」的关键计数 —— 用来判断数据量
  const counts = {};
  const sels = {
    列表行: 'li',
    卡片: '[class*="card"]',
    职位条目: '[class*="job-item"], [class*="job-card"], [class*="job-list"] > *',
    会话行: '.friend-content, [class*="chat-item"]',
    链接: 'a',
    按钮: 'button',
    表单项: 'input, textarea, select',
    头像: '[class*="avatar"], img',
    标签: '[class*="tag"], [class*="label"]',
  };
  for (const k of Object.keys(sels)) {
    try {
      counts[k] = document.querySelectorAll(sels[k]).length;
    } catch {
      counts[k] = -1;
    }
  }

  return {
    url: location.href,
    title: document.title,
    apis: apis.slice(0, 60),
    links: links.slice(0, 80),
    text: body,
    counts,
  };
}

/**
 * 深度转储 —— 「人眼在这个页面上能看到什么」的完整清单。
 *
 * 比 explorePage 细得多，分四块：
 *   ① **区域**：页面被切成哪些区块（标题 + 容器 class + 内容量）
 *   ② **条目**：重复出现的卡片（职位卡）逐个的全字段
 *   ③ **交互**：所有能点的元素（按钮/tab/筛选/输入框）+ 它们的文案与目标
 *   ④ **状态**：带数字的徽标、红点、当前城市/职位这类「页面状态」
 *
 * 用途：搞清楚一个页面上**到底能拿到多少信息** —— 这决定 agent 的思考范围。
 */
function deepDumpPage() {
  const txt = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
  const cls = (e) => String((e && e.className) || '').replace(/\s+/g, ' ').slice(0, 100);
  const abs = (h) => {
    try {
      return new URL(h, location.href).pathname + new URL(h, location.href).search;
    } catch {
      return String(h || '').slice(0, 200);
    }
  };

  /* ── ① 区域 ── */
  const sections = [];
  const seenSec = new Set();
  const headSel = 'h1,h2,h3,h4,[class*="title"],[class*="Title"],[class*="module"],[class*="Module"],[class*="block"],[class*="panel"]';
  for (const el of Array.from(document.querySelectorAll(headSel))) {
    const t = txt(el);
    if (!t || t.length > 40) continue;
    let p = el.parentElement;
    let container = null;
    for (let i = 0; i < 7 && p && p !== document.body; i++) {
      const len = (p.innerText || '').length;
      if (len > 150 && len < 60000) {
        container = p;
        break;
      }
      p = p.parentElement;
    }
    if (!container) continue;
    const key = t + '|' + cls(container);
    if (seenSec.has(key)) continue;
    seenSec.add(key);
    sections.push({
      标题: t,
      容器class: cls(container),
      文本量: (container.innerText || '').length,
      元素数: container.querySelectorAll('*').length,
      片段: (container.innerText || '').replace(/\n+/g, ' | ').slice(0, 600),
    });
  }

  /* ── ② 职位卡片（页面里所有指向 job_detail 的链接，逐个挖出卡片全文） ── */
  const jobs = [];
  const seenJob = new Set();
  for (const a of Array.from(document.querySelectorAll('a[href*="/job_detail/"]'))) {
    const href = a.getAttribute('href') || '';
    if (seenJob.has(href)) continue;
    seenJob.add(href);
    let c = a;
    for (let i = 0; i < 6 && c.parentElement; i++) {
      c = c.parentElement;
      if ((c.innerText || '').length > 50) break;
    }
    const imgs = Array.from(c.querySelectorAll('img'))
      .map((i) => i.getAttribute('src') || '')
      .filter((s) => s && !s.startsWith('data:'))
      .slice(0, 2);
    jobs.push({
      链接: abs(href),
      全文: txt(c).slice(0, 400),
      行数: (c.innerText || '').split('\n').filter((x) => x.trim()).slice(0, 12),
      图片: imgs,
    });
    if (jobs.length >= 40) break;
  }

  /* ── ③ 交互元素 ── */
  const inter = [];
  const seenIn = new Set();
  const inSel =
    'button,a,[role="button"],[class*="tab"],[class*="Tab"],[class*="filter"],[class*="Filter"],[class*="switch"],[class*="Switch"],[class*="btn"],[class*="Btn"],[class*="more"],[class*="More"],input,select,textarea,[class*="card"],[class*="banner"]';
  for (const el of Array.from(document.querySelectorAll(inSel))) {
    const t = txt(el).slice(0, 40);
    const c = cls(el);
    const href = el.getAttribute && el.getAttribute('href');
    const ph = el.getAttribute && el.getAttribute('placeholder');
    const type = el.getAttribute && el.getAttribute('type');
    if (!t && !href && !ph) continue;
    const key = t + '|' + c + '|' + (href || '');
    if (seenIn.has(key)) continue;
    seenIn.add(key);
    inter.push({
      标签: el.tagName,
      文案: t,
      class: c,
      href: href ? abs(href) : undefined,
      placeholder: ph || undefined,
      type: type || undefined,
      可见: !!(el.offsetParent || el.getClientRects().length),
    });
    if (inter.length >= 220) break;
  }

  /* ── ④ 状态徽标 / 数字 ── */
  const badges = [];
  for (const el of Array.from(document.querySelectorAll('*'))) {
    if (el.children.length) continue;
    const t = (el.textContent || '').trim();
    if (!t || t.length > 12) continue;
    if (!/^\d{1,4}$/.test(t)) continue;
    const r = el.getBoundingClientRect();
    if (r.width === 0 || r.height === 0) continue;
    badges.push({ 数字: t, class: cls(el), 父class: cls(el.parentElement) });
    if (badges.length >= 40) break;
  }

  /* ── ⑤ 全量链接（人眼能点的全部出口） ── */
  const links = [];
  const seenL = new Set();
  for (const a of Array.from(document.querySelectorAll('a[href]'))) {
    const href = a.getAttribute('href') || '';
    if (!href || href.startsWith('javascript') || href.startsWith('#')) continue;
    const t = txt(a).slice(0, 40);
    const key = abs(href);
    if (seenL.has(key)) continue;
    seenL.add(key);
    links.push({ 文案: t, 链接: key });
  }

  return {
    url: location.href,
    title: document.title,
    区域: sections,
    职位卡: jobs,
    交互: inter,
    徽标: badges,
    全部链接: links,
    正文: (document.body.innerText || '').replace(/\n{3,}/g, '\n\n').slice(0, 20000),
  };
}

/**
 * 首页/列表页的深度转储 —— 比 deepDumpPage 多两块：
 *   ⑥ **公司卡片**（推荐位里的公司卡，href 指向 /gongsi/）
 *   ⑦ **下拉菜单**（hover 才展开，静态 DOM 里看不到 —— 必须真的去 hover）
 *
 * ⚠️ 完全自包含：executeScript 只序列化函数自己的源码，
 *    引用任何模块级 helper 都是 ReferenceError → Chrome 静默返回 null。
 */
async function deepDump2Page() {
  const txt = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
  const cls = (e) => String((e && e.className) || '').replace(/\s+/g, ' ').slice(0, 100);
  const abs = (h) => {
    try {
      return new URL(h, location.href).pathname + new URL(h, location.url).search;
    } catch {
      return String(h || '').slice(0, 200);
    }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /* ── ⑥ 公司卡片 ── */
  const brands = [];
  const seenB = new Set();
  for (const a of Array.from(document.querySelectorAll('a[href*="/gongsi/"]'))) {
    const href = a.getAttribute('href') || '';
    if (seenB.has(href)) continue;
    seenB.add(href);
    let c = a;
    for (let i = 0; i < 6 && c.parentElement; i++) {
      c = c.parentElement;
      if ((c.innerText || '').length > 25) break;
    }
    brands.push({
      链接: abs(href),
      全文: txt(c).slice(0, 300),
      行: (c.innerText || '').split('\n').filter((x) => x.trim()).slice(0, 10),
    });
    if (brands.length >= 25) break;
  }

  /* ── 输入框 ── */
  const inputs = Array.from(document.querySelectorAll('input, textarea')).map((i) => ({
    type: i.getAttribute('type') || i.tagName,
    placeholder: i.getAttribute('placeholder') || '',
    value: i.value || '',
    class: cls(i),
    name: i.getAttribute('name') || '',
  }));

  /* ── 隐藏但有内容的容器（下拉/弹层里的静态内容）── */
  const hiddenTexts = [];
  for (const el of Array.from(document.querySelectorAll('[class*="menu"],[class*="dropdown"],[class*="panel"],[class*="dialog"],[class*="modal"]'))) {
    const t = txt(el);
    if (!t || t.length < 4 || t.length > 400) continue;
    hiddenTexts.push({ class: cls(el), 文本: t.slice(0, 300) });
    if (hiddenTexts.length >= 30) break;
  }

  return {
    url: location.href,
    title: document.title,
    公司卡: brands,
    下拉菜单: [],
    输入框: inputs,
    隐藏容器文本: hiddenTexts,
  };
}

/**
 * 下拉菜单探针 —— 静态 DOM 里看不到 hover 才展开的内容，必须真的去 hover。
 *
 * ⚠️ **桥接任务服务端硬上限 20 秒**（含页面加载等待）——
 *    所以只挑少量触发器，每个只等 200ms。
 */
async function hoverDumpPage() {
  const txt = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
  const cls = (e) => String((e && e.className) || '').replace(/\s+/g, ' ').slice(0, 100);
  const abs = (h) => {
    try {
      return new URL(h, location.href).pathname + new URL(h, location.href).search;
    } catch {
      return String(h || '').slice(0, 200);
    }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  const sels = [
    '[class*="personal-center"]',
    '[class*="nav-user"]',
    '[class*="nav-msg"]',
    '[class*="switchover-city"]',
    '[class*="nav-chat"]',
    '[class*="header-resume"]',
  ];
  const menus = [];
  const done = new Set();

  for (const sel of sels) {
    for (const t of Array.from(document.querySelectorAll(sel)).slice(0, 2)) {
      const key = cls(t);
      if (done.has(key)) continue;
      done.add(key);

      const before = new Set(
        Array.from(document.querySelectorAll('a[href]')).map((a) => a.getAttribute('href') || ''),
      );
      for (const ev of ['mouseenter', 'mouseover', 'pointerenter']) {
        try {
          t.dispatchEvent(new MouseEvent(ev, { bubbles: true, cancelable: true, view: window }));
        } catch {
          /* ignore */
        }
      }
      await sleep(200);

      const fresh = [];
      for (const a of Array.from(document.querySelectorAll('a[href]'))) {
        const href = a.getAttribute('href') || '';
        if (before.has(href)) continue;
        if (!href || href.startsWith('javascript') || href.startsWith('#')) continue;
        const r = a.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        fresh.push({ 文案: txt(a).slice(0, 40), 链接: abs(href) });
        if (fresh.length >= 20) break;
      }
      // 展开的容器文字（不只链接）
      const panels = [];
      for (const el of Array.from(document.querySelectorAll('[class*="dropdown"],[class*="menu"],[class*="panel"]'))) {
        const r = el.getBoundingClientRect();
        if (r.width === 0 || r.height === 0) continue;
        const t2 = txt(el);
        if (t2 && t2.length < 500) panels.push({ class: cls(el), 文本: t2.slice(0, 300) });
        if (panels.length >= 8) break;
      }

      if (fresh.length || panels.length) {
        menus.push({
          触发器: txt(t).slice(0, 30) || cls(t),
          触发器class: cls(t),
          新链接: fresh,
          可见面板: panels,
        });
      }
    }
  }
  return { url: location.href, 下拉菜单: menus };
}

/**
 * 交互追踪 —— 「点了 A 之后会怎样」。
 *
 * 用途：验证页面上那些**只看见存在、没验证过点了去哪**的元素
 * （「谁看过我」的卡片、个人中心的 tab、「感兴趣」按钮、搜索框…）。
 * 对 agent 来说，工具的参数形状直接由这些关系决定，猜不得。
 *
 * 每一步：定位元素 → 点击 → 等 → 快照（URL/标题/关键文本/链接/按钮）。
 * ⚠️ 完全自包含：executeScript 只序列化函数自己的源码。
 */
async function tracePage(arg) {
  const steps = (arg && arg.steps) || [];
  const txt = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
  const cls = (e) => String((e && e.className) || '').replace(/\s+/g, ' ').slice(0, 70);
  const abs = (h) => {
    try {
      const u = new URL(h, location.href);
      return u.pathname + u.search;
    } catch {
      return String(h || '').slice(0, 200);
    }
  };
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));

  /** 按文本找元素：优先叶子节点（没有子元素的），避免命中外层容器 */
  const findByText = (s) => {
    const all = Array.from(
      document.querySelectorAll('a,button,li,span,div,p,label,[role="button"],[class*="tab"]'),
    );
    const leaves = all.filter((e) => !Array.from(e.children).some((c) => txt(c) === txt(e)));
    const hit =
      leaves.find((e) => txt(e) === s) ||
      leaves.find((e) => txt(e).includes(s)) ||
      all.find((e) => txt(e) === s) ||
      null;
    return hit;
  };

  const snap = (label) => {
    const body = (document.body.innerText || '').replace(/\n{3,}/g, '\n\n');
    const links = [];
    const seen = new Set();
    for (const a of Array.from(document.querySelectorAll('a[href]'))) {
      const h = abs(a.getAttribute('href'));
      if (!h || seen.has(h)) continue;
      seen.add(h);
      links.push({ 文案: txt(a).slice(0, 34), 链接: h });
    }
    const btns = [];
    const seenB = new Set();
    for (const el of Array.from(
      document.querySelectorAll('button,[role="button"],[class*="btn"],[class*="switch"],[class*="tab"]'),
    )) {
      const t = txt(el);
      if (!t || t.length > 26) continue;
      const k = t + '|' + cls(el);
      if (seenB.has(k)) continue;
      seenB.add(k);
      btns.push({ 文案: t, class: cls(el) });
      if (btns.length >= 24) break;
    }
    return {
      步骤: label,
      url: location.href,
      标题: document.title,
      关键文本: body.slice(0, 2200),
      链接: links.slice(0, 28),
      按钮: btns,
    };
  };

  const trace = [snap('起点')];
  for (const s of steps) {
    const label = s.描述 || s.文本 || s.选 || '(未命名)';

    /* ── 输入型步骤：填值 + 回车 ── */
    if (s.输入 !== undefined) {
      const inp = document.querySelector(s.选 || 'input');
      if (!inp) {
        trace.push({ 步骤: label, 错误: '没找到输入框' });
        continue;
      }
      try {
        inp.focus();
        inp.value = String(s.输入);
        inp.dispatchEvent(new Event('input', { bubbles: true }));
        inp.dispatchEvent(
          new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true }),
        );
        inp.form && inp.form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      } catch {
        /* ignore */
      }
      await sleep(Number(s.等待 || 2000));
      const si = snap(label);
      si.输入框 = { 选: s.选 || 'input', 值: String(s.输入) };
      trace.push(si);
      continue;
    }

    let el = null;
    try {
      if (s.选) el = document.querySelector(s.选);
      else if (s.文本) el = findByText(s.文本);
    } catch {
      el = null;
    }
    if (!el) {
      trace.push({ 步骤: label, 错误: '没找到元素' });
      continue;
    }
    const before = location.href;
    try {
      el.click();
    } catch {
      /* ignore */
    }
    await sleep(Number(s.等待 || 1200));
    const snapR = snap(label);
    snapR.点击前url = before;
    snapR.目标元素 = { 标签: el.tagName, 文案: txt(el).slice(0, 40), class: cls(el) };
    trace.push(snapR);
  }
  return { 轨迹: trace };
}

/**
 * 轻量定点探针 —— 「这个选择器命中的东西是什么」。
 *
 * ⚠️ 为什么要有它：deepdump / trace 那两个全页扫描在重页面上
 *    **会把扩展的 service worker 卡死**（MV3 里长时间 executeScript 阻塞 SW，
 *    它就响应不了任何新任务，连「列标签页」都超时）。
 *    所以查具体元素时用这个 —— 只查要的那几个，秒回。
 *
 * 用法：arg = { 选: 'css', 文本?: '包含这段文字', 上溯?: 3 }
 */
function probeElements(arg) {
  const a = arg || {};
  const txt = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
  const cls = (e) => String((e && e.className) || '').replace(/\s+/g, ' ').slice(0, 120);
  const abs = (h) => {
    try {
      const u = new URL(h, location.href);
      return u.pathname + u.search;
    } catch {
      return String(h || '').slice(0, 200);
    }
  };

  let list = [];
  try {
    list = Array.from(document.querySelectorAll(a.选 || '*'));
  } catch {
    list = [];
  }
  if (a.文本) {
    const t = String(a.文本);
    list = list.filter((e) => txt(e).includes(t));
  }

  const out = [];
  for (const el of list.slice(0, 12)) {
    const anc = [];
    let p = el.parentElement;
    for (let i = 0; i < Number(a.上溯 || 2) && p && p !== document.body; i++) {
      anc.push({ 标签: p.tagName, class: cls(p), 文本: txt(p).slice(0, 120) });
      p = p.parentElement;
    }
    out.push({
      标签: el.tagName,
      文案: txt(el).slice(0, 80),
      class: cls(el),
      href: el.getAttribute ? el.getAttribute('href') : null,
      绝对href: el.getAttribute && el.getAttribute('href') ? abs(el.getAttribute('href')) : null,
      role: el.getAttribute ? el.getAttribute('role') : null,
      title: el.getAttribute ? el.getAttribute('title') : null,
      html: (el.outerHTML || '').slice(0, 500),
      祖先: anc,
    });
  }
  return { url: location.href, 命中数: list.length, 元素: out };
}

/**
 * DOM 探针：在页面上下文里读取「未读」相关的页面状态。
 *
 * 用 executeScript({func}) 而不是 content script：
 *   - func 会被序列化后注入页面，能直接访问 DOM 与 computed style
 *   - 不受扩展 CSP 的 eval 限制（不能传字符串脚本）
 *   - 自包含：不能引用外部变量
 */
async function domProbe(probe) {
  const out = { url: location.href, title: document.title, probe };

  // ⚠️ **这个函数必须保持完全自包含** ——
  //    executeScript 只序列化「函数自己的源码」，引用任何模块级 helper
  //    在注入页面里都是 ReferenceError → Chrome 静默返回 null（探针看起来「没反应」）。
  //    所以 explore / deepdump 要用，走 getPageFn 注册成独立的页面函数，
  //    **不要在这里加分支去调它们**（加一行就等于把整个 domProbe 弄坏，
  //    连原来的 unread 探针一起废掉）。

  // 等会话列表渲染出来。
  // 消息页是 SPA：HTML 加载完 ≠ 列表有了（要等接口回来 + Vue 渲染）。
  // 之前固定等 1.2~1.5 秒就开读，常常读到一个空页面，
  // 误报成「没有未读消息」—— 而其实页面上一片红点。
  for (let i = 0; i < 24; i++) {
    if (document.querySelectorAll('.friend-content').length > 0) break;
    await new Promise((r) => setTimeout(r, 500));
  }

  // 1) 找到「未读」这个 tab
  const leafs = Array.from(document.querySelectorAll('*')).filter(
    (e) => e.children.length === 0 && (e.textContent || '').trim() === '未读',
  );
  out.unreadMatches = leafs.length;
  if (leafs.length) {
    const el = leafs[0];
    const ancestors = [];
    let p = el;
    for (let i = 0; i < 5 && p && p !== document.body; i++) {
      ancestors.push({
        tag: p.tagName,
        cls: String(p.className || '').slice(0, 140),
        text: (p.innerText || '').replace(/\s+/g, ' ').slice(0, 140),
      });
      p = p.parentElement;
    }
    out.unread = {
      outer: el.outerHTML.slice(0, 800),
      parentOuter: (el.parentElement ? el.parentElement.outerHTML : '').slice(0, 1500),
      before: getComputedStyle(el, '::before').content,
      after: getComputedStyle(el, '::after').content,
      ancestors,
    };
  }

  // 2) 会话列表项的 class —— 未读通常有专门的 class / 红点
  const items = Array.from(
    document.querySelectorAll(
      '[class*="friend"], [class*="chat-item"], [class*="user-item"], [class*="card"], li',
    ),
  );
  out.itemClasses = items.slice(0, 60).map((e) => ({
    cls: String(e.className || '').slice(0, 140),
    text: (e.innerText || '').replace(/\s+/g, ' ').slice(0, 90),
  }));

  // 3) 页面文本
  out.bodyText = (document.body.innerText || '').slice(0, 4000);

  // 4) 前端自己的 store —— 未读数是前端本地算出来的，
  //    直接读它的 state 比猜接口可靠得多。
  out.store = null;
  try {
    const els = document.querySelectorAll('body *');
    for (let i = 0; i < els.length && i < 3000; i++) {
      const vm = els[i].__vue__;
      if (!vm) continue;
      const store = vm.$store || (vm.$children && vm.$children[0] && vm.$children[0].$store);
      const state = store && store.state;
      if (!state) continue;

      // 找到装着会话数组的那个 state 节点
      let friends = null;
      let where = '';
      const candidates = [
        ['friends', state.friends],
        ['localFriends', state.localFriends],
        ['chat.friends', state.chat && state.chat.friends],
        ['chatStore.friends', state.chatStore && state.chatStore.friends],
      ];
      for (const [label, arr] of candidates) {
        if (Array.isArray(arr) && arr.length) {
          friends = arr;
          where = label;
          break;
        }
      }

      out.store = {
        stateKeys: Object.keys(state).slice(0, 40),
        where,
        friendsCount: friends ? friends.length : 0,
        sampleKeys: friends && friends[0] ? Object.keys(friends[0]).slice(0, 40) : [],
        unread: friends
          ? friends
              .filter((f) => Number(f && f.unreadCount) > 0)
              .slice(0, 20)
              .map((f) => ({
                name: f.name,
                unreadCount: f.unreadCount,
                lastText: f.lastText,
                relationType: f.relationType,
                uniqueId: f.uniqueId,
                lastTS: f.lastTS,
                lastMsgId: f.lastMsgId,
              }))
          : [],
        totalUnread: friends
          ? friends.reduce((a, f) => a + (Number(f && f.unreadCount) || 0), 0)
          : 0,
      };
      break;
    }
  } catch (e) {
    out.storeError = String((e && e.message) || e);
  }

  // 5) 精确定位未读徽标：
  //    列表行首的小圆点里是未读条数（纯数字文本），所属会话由最近的
  //    .friend-content 祖先决定；tab 上的总数在「未读(N)」文本里。
  out.unreadTotal = null;
  out.unreadTabText = '';
  const tabCandidates = Array.from(document.querySelectorAll('*')).filter((e) =>
    /^\s*未读\s*(\(\d+\))?\s*$/.test(e.textContent || ''),
  );
  // 取最深的那一个（文档顺序里靠后的通常是内层元素）
  const tabEl = tabCandidates.length ? tabCandidates[tabCandidates.length - 1] : null;
  if (tabEl) {
    out.unreadTabText = (tabEl.textContent || '').trim();
    const m = (tabEl.textContent || '').match(/\((\d+)\)/);
    out.unreadTotal = m ? Number(m[1]) : null;
  }

  // 未读徽标：文本是纯数字、且是个很小的方块（圆点）
  const badges = Array.from(document.querySelectorAll('*')).filter((e) => {
    if (e.children.length) return false;
    const t = (e.textContent || '').trim();
    if (!/^\d{1,3}$/.test(t)) return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.width <= 26 && r.height > 0 && r.height <= 26;
  });

  out.unreadBadges = badges.map((b) => {
    const row = b.closest('.friend-content') || b.closest('[class*="friend"]');
    const text = row ? (row.innerText || '').replace(/\s+/g, ' ').trim() : '';
    // 从行文本里剥掉开头的未读数字，剩下的就是 时间 + 名字 + 公司 + 职位 + 最后一句
    const clean = text.replace(/^\d{1,3}\s*/, '');
    const lines = (row ? row.innerText || '' : '').split('\n').map((l) => l.trim()).filter(Boolean);
    return {
      count: Number((b.textContent || '').trim()),
      cls: String(b.className || '').slice(0, 120),
      rowText: text.slice(0, 200),
      clean: clean.slice(0, 200),
      lines: lines.slice(0, 8),
    };
  });

  // 5b) 完整映射：每一行会话 + 它自己的未读数
  //     （HTTP 接口给的 unreadMsgCount 恒为 0，这里给出网页的真实值，用来对账）
  const isBadge = (e) => {
    if (e.children.length) return false;
    const t = (e.textContent || '').trim();
    if (!/^\d{1,3}$/.test(t)) return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.width <= 26 && r.height > 0 && r.height <= 26;
  };
  const rowEls = Array.from(document.querySelectorAll('.friend-content'));
  out.allRows = rowEls.slice(0, 400).map((row) => {
    const badge = Array.from(row.querySelectorAll('*')).find(isBadge);
    const lines = (row.innerText || '')
      .split('\n')
      .map((l) => l.trim())
      .filter(Boolean);
    return {
      unread: badge ? Number((badge.textContent || '').trim()) : 0,
      lines: lines.slice(0, 8),
    };
  });
  out.rowCount = rowEls.length;

  // 6) 点开「未读」tab，把里面的列表读出来。
  //    点 tab 不会标记已读 —— 前端只在点开【某个会话】时才发 MQTT read 消息。
  if (probe === 'unread-list' && tabEl) {
    const before = (document.body.innerText || '').slice(0, 400);
    tabEl.click();
    await new Promise((r) => setTimeout(r, 1800));
    out.beforeClick = before;
    out.afterClick = (document.body.innerText || '').slice(0, 3000);
    // 未读 tab 里每一条会话的 DOM（class 常带未读标记）
    const rows = Array.from(document.querySelectorAll('[class*="friend"], [class*="item"], li'))
      .map((e) => ({
        cls: String(e.className || '').slice(0, 140),
        text: (e.innerText || '').replace(/\s+/g, ' ').slice(0, 100),
      }))
      .filter((r) => r.text && r.text.length > 2);
    out.rows = rows.slice(0, 40);
  }

  return out;
}

/**
 * 页面函数派发。
 *
 * executeScript({func}) 传的是**函数本身**，不是字符串（扩展 CSP 禁止 eval）。
 * 所以要用哪个页面函数，得在扩展侧先映射好。
 *
 * 返回 {fn, surface} —— surface 是传给页面函数的选择器分流参数
 * （'greet' 弹窗 / 'chat' 聊天页 / 'both' 两个都要）。
 */
function getPageFn(name) {
  if (name === 'greeting') return { fn: pageGreetingTask };
  if (name === 'resume') return { fn: pageResumeTask };
  if (name === 'chat') return { fn: pageSurfaceTask, surface: 'chat' };
  if (name === 'detail') return { fn: pageDetailTask };
  if (name === 'greet') return { fn: pageSurfaceTask, surface: 'greet' };
  if (name === 'surfaces') return { fn: pageSurfaceTask, surface: 'both' };
  // 通用页面探索：dump 任意页面的接口清单/链接/文本/元素计数
  if (name === 'explore') return { fn: explorePage };
  // 深度转储：dump 任意页面的「人眼所见」（区域/职位卡/交互元素/徽标/链接）
  if (name === 'deepdump') return { fn: deepDumpPage };
  // 深度转储 2：加上公司卡片 + 输入框 + 隐藏容器
  if (name === 'deepdump2') return { fn: deepDump2Page };
  // 下拉菜单：hover 才展开的内容（单独一个探针 —— 有 20 秒桥接上限）
  if (name === 'hoverdump') return { fn: hoverDumpPage };
  // 交互追踪：「点了 A 之后会怎样」（验证只看见存在、没验证过去向的元素）
  if (name === 'trace') return { fn: tracePage };
  // 轻量定点探针：查具体元素（重页面不会被卡死）
  if (name === 'probe2') return { fn: probeElements };
  // 网络探针：这个页面已经发过哪些接口请求
  if (name === 'netprobe') return { fn: netProbePage };
  return null;
}

/**
 * 「打招呼」弹窗任务 —— 点「立即沟通」之后弹出来的那个。
 *
 * 结构（实测）：
 *   BODY.dialog-open            ← 弹窗打开时 body 上加这个 class
 *   UL.message > LI > SPAN.text ← 招呼语模板（BOSS 里存的那几条）
 *   DIV.send-message「发送」     ← 初始带 .disable
 *
 * 模式（arg.mode）：
 *   state   弹窗开了没？发送按钮解禁没？有哪些模板？有没有输入框？
 *   type    把 arg.text 写进自定义输入框
 *   send    点「发送」
 *   dump    弹窗容器的原始 HTML（排查用）
 */
/**
 * 「打招呼表面」任务 —— 弹窗（greet）和聊天页（chat）两套 UI。
 *
 * 为什么合成一个函数：
 *   两个表面要用的「把文字写进输入框」那段逻辑一模一样，
 *   复制两份的话迟早漂移（已经漂过一次：注释还写着「设 textContent」，
 *   代码早就换成 execCommand 了）。表面差异只在**选择器**上，
 *   用 arg.surface 分流就够。
 *
 * ⚠️ 页面函数会被 executeScript 序列化后注入页面 —— 注入的只有函数自己的源码，
 *    所以 writeInto 必须定义在**这个函数里面**（引用模块级函数在页面里是
 *    ReferenceError，而且表现为静默的 null）。
 *    2026-11-15 实测：type 模式调了模块级的 writeInto → 一整晚 no-input。
 *
 * 模式（arg.mode）：
 *   state   表面开没开？输入框在不在？发送按钮解禁没？
 *   type    把 arg.text 写进这个表面的输入框
 *   send    点这个表面的发送按钮（greet=「发送」，chat=「提交」）
 *   dump    弹窗容器的原始 HTML（排查用）
 *
 * arg.surface：'greet' | 'chat' | 'both'
 *   'both' 只在 state 模式下有意义 —— 一次往返拿到两个表面的状态。
 *   （桥接是单飞的，并发两个请求也只是排队，省一次往返是实打实的快。）
 */
function pageSurfaceTask(arg) {
  const A = arg || {};
  const mode = A.mode || 'state';
  const surface = A.surface === 'chat' ? 'chat' : A.surface === 'both' ? 'both' : 'greet';
  const txt = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
  const visible = (e) => !!(e && (e.offsetParent || e.getClientRects().length));
  const out = { mode, ok: false, step: mode, at: Date.now(), surface };

  /**
   * 把文字写进输入框，并让 Vue 知道。
   *
   * - contenteditable 的 div（新版聊天页的 #chat-input）：用 execCommand 插入
   * - textarea：走原生 value setter（直接赋值 Vue 的 v-model 收不到）
   * 两种都要再派发 input / change 事件。
   */
  const writeInto = (el, text) => {
    if (el.isContentEditable) {
      // contenteditable（聊天页的 #chat-input）：**用 execCommand 插入**。
      //
      // 为什么不能只设 textContent + input 事件：
      //   BOSS 聊天框是自家编辑器，它认的是「真的编辑动作」——
      //   execCommand('insertText') 会派发 beforeinput/input（带正确的数据），
      //   而合成的 input 事件它不一定接 → 文字进去了，发送按钮却不解禁
      //   （2026-11-15 实测：24/100 次失败都是 still-disabled）。
      //   execCommand 失败再退回 textContent + input。
      let inserted = false;
      try {
        el.focus();
        const sel = window.getSelection();
        if (sel) {
          const range = document.createRange();
          range.selectNodeContents(el);
          sel.removeAllRanges();
          sel.addRange(range);
        }
        inserted = document.execCommand('insertText', false, text);
      } catch (e) {
        inserted = false;
      }
      if (!inserted || !el.textContent) {
        el.textContent = text;
        el.dispatchEvent(new Event('input', { bubbles: true }));
      }
      el.dispatchEvent(new Event('change', { bubbles: true }));
      return;
    }
    try {
      const proto = Object.getPrototypeOf(el);
      const setter = Object.getOwnPropertyDescriptor(proto, 'value').set;
      setter.call(el, text);
    } catch (e) {
      el.value = text;
    }
    el.dispatchEvent(new Event('input', { bubbles: true }));
    el.dispatchEvent(new Event('change', { bubbles: true }));
  };

  /* ---------------- 弹窗表面（greet） ---------------- */

  /** 弹窗的「发送」按钮 */
  const sendBtn = () =>
    Array.from(document.querySelectorAll('.send-message, [class*="send-message"]')).filter(visible)[0] ||
    null;

  /** 弹窗容器：从发送按钮往上找带 dialog/modal/greet/chat 的祖先 */
  const dialogEl = () => {
    const b = sendBtn() || document.querySelector('ul.message');
    let p = b;
    for (let i = 0; i < 6 && p && p !== document.body; i++) {
      if (/dialog|modal|greet|chat|popup/i.test(String(p.className || ''))) return p;
      p = p.parentElement;
    }
    return null;
  };

  /**
   * 弹窗自己的输入框。
   *
   * ⚠️ **只认弹窗自己的**（textarea.input-area），不许回退到别的框。
   *    2026-11-15 实测的 bug：原来有一串 fallback（任意可见 textarea →
   *    任意可见 contenteditable）。弹窗刚被检测到、页面就跳到聊天页时，
   *    文字被写进了**聊天页的输入框**，但调用方以为写的是弹窗 → 去等弹窗的
   *    「发送」解禁 → 那个按钮从没被写过 → 永远不解禁（still-disabled），
   *    而且那句话还留在聊天输入框里没发出去。
   */
  const greetInput = () =>
    Array.from(document.querySelectorAll('textarea.input-area')).filter(visible)[0] || null;

  /* ---------------- 聊天页表面（chat） ---------------- */

  /**
   * 聊天页的输入框 —— **有两个**，别搞错：
   *   DIV#chat-input.chat-input  contenteditable  ← 真正能用的（新版聊天页）
   *   DIV.input-box > textarea.input                ← 旧版残留，**一直隐藏**
   * 早期对着后者写，怎么都写不进去（消息发不出去就是这个原因）。
   */
  const inputBox = () => document.querySelector('.input-box');
  // ⚠️ 只认**聊天页自己的**输入框：#chat-input（新版）或 .input-box 里的旧版 textarea。
  //    不能拿「任意可见 textarea」—— 详情页/弹窗里也有 textarea，会写错地方。
  const chatInput = () => {
    const real = document.querySelector('#chat-input.chat-input');
    if (real && visible(real)) return real;
    return (
      Array.from(document.querySelectorAll('.input-box textarea.input')).filter(visible)[0] ?? null
    );
  };
  /**
   * 聊天页的「发送」按钮 —— **必须挑可见的那个**。
   *
   * ⚠️ 聊天页里有两个发送按钮：
   *    button.btn-send            ← 新的，真按钮
   *    .input-box .btn-sure-v2    ← 旧版残留，**一直 hidden、一直带 disabled 类**
   *  用 querySelector（逗号列表按文档顺序取第一个匹配）会拿到**那个隐藏的旧按钮**
   *  → submitReady 永远是 false（2026-11-15 实测：24/100 次失败都是 still-disabled）
   *  → 而且点发送也是点它，等于什么都没发。
   */
  const submitBtn = () => {
    const cands = Array.from(
      document.querySelectorAll('button.btn-send, .input-box .btn-sure-v2, .input-box .btn-v2'),
    );
    return cands.find(visible) ?? null;
  };

  /* ---------------- 两个表面的状态 ---------------- */

  const greetState = () => {
    const o = {};
    o.dialogOpen = /dialog-open/.test(String(document.body.className || ''));
    const btn = sendBtn();
    o.hasSend = !!btn;
    o.sendText = txt(btn);
    o.sendReady = !!btn && !/disable/i.test(String(btn.className || ''));
    // 招呼语模板
    o.templates = Array.from(document.querySelectorAll('ul.message > li'))
      .map((li) => txt(li))
      .filter(Boolean);
    // 可见的输入框（自定义招呼语）
    o.inputs = Array.from(
      document.querySelectorAll('textarea, input[type="text"], [contenteditable="true"]'),
    )
      .filter(visible)
      .map((el) => ({
        tag: el.tagName,
        cls: String(el.className || ''),
        placeholder: String(el.getAttribute('placeholder') || ''),
        value: String(el.value ?? ''),
        maxlength: Number(el.getAttribute('maxlength') || 0),
      }));
    o.url = location.href;
    return o;
  };

  const chatState = () => {
    const o = {};
    o.url = location.href;
    const ta = chatInput();
    const btn = submitBtn();
    o.hasInput = !!ta;
    o.hasBox = !!inputBox();
    // ⚠️ **可见性很关键**：消息页没打开会话时，输入框在 DOM 里但**是隐藏的**
    //    （那时候往里写字是白写 —— 消息根本没地方发）。
    o.boxVisible = !!(ta && visible(ta));
    o.value = ta ? String(ta.value || '') : '';
    o.submitExists = !!btn;
    // 提交按钮是「有内容才解禁」的 —— 解禁了才能点
    o.submitReady = !!btn && visible(btn) && !/disabled/.test(String(btn.className || ''));
    // 当前会话是谁
    const head = document.querySelector('.chat-conversation .name-text, .top-info-content .name-text');
    o.convName = txt(head);
    // 最近几条消息（确认发出去了没有）
    const items = document.querySelectorAll('.im-list .message-item');
    const msgs = [];
    for (let i = Math.max(0, items.length - 5); i < items.length; i++) {
      msgs.push(txt(items[i]).slice(0, 80));
    }
    o.messages = msgs;
    o.messageCount = items.length;
    return o;
  };

  /* ---------------- 页面提示：弹窗 + 轻提示 + 验证码 ---------------- */

  /**
   * 提示弹窗 —— 点「立即沟通」**不一定直接进聊天**，服务端可以先弹一个提示。
   *
   * 2026-12-14 实测：当天沟通到 120 位时点「立即沟通」，页面弹
   * 「温馨提示：您今天已与120位BOSS沟通，还剩30次沟通机会哦」，只有一个「好」。
   * 点「好」的回调是**重新发起一次**沟通，服务端这才放行、跳聊天页。
   * 不处理它，上层只会等 30 秒然后报「弹窗和聊天页都没出现」。
   *
   * 结构来自页面自己的 $.dialog 插件（static.zhipin.com/zhipin-geek-seo/…/web/geek/js/main.js）：
   *   body > div.dialog-wrap[.greet-pop]
   *     div.dialog-layer
   *     div.dialog-container
   *       div.dialog-title > h3.title「温馨提示」
   *       div.dialog-con「您今天已与…」
   *       div.dialog-footer > div.btns > span.btn.btn-sure「好」[span.btn.btn-outline.btn-cancel]
   *
   * ⚠️ 「打招呼」弹窗也是这个插件生成的（.dialog-wrap.startchat-dialog），
   *    但它**没有底部按钮** —— 所以这里只认「带底部按钮的」弹窗，不会把它当成提示。
   */
  const noticeBox = () => {
    const wraps = Array.from(document.querySelectorAll('.dialog-wrap')).filter(visible);
    // 有底部按钮的优先 —— 「温馨提示」那一类（点「好」才继续）
    const withBtns = wraps.find((w) =>
      Array.from(w.querySelectorAll('.dialog-footer .btns .btn')).some(visible),
    );
    if (withBtns) return withBtns;
    // 没按钮、但文案是「沟通额度」的 —— 平台硬拦（点不掉），也报上去让上层收工
    return wraps.find((w) => /沟通/.test(txt(w)) && /还剩|机会|上限|已达/.test(txt(w))) || null;
  };
  const noticeInfo = (w) => ({
    open: true,
    title: txt(w.querySelector('.dialog-title .title')),
    text: txt(w.querySelector('.dialog-con')),
    buttons: Array.from(w.querySelectorAll('.dialog-footer .btns .btn'))
      .filter(visible)
      .map((b) => ({ text: txt(b), sure: /\bbtn-sure\b/.test(String(b.className || '')) })),
  });

  /** 轻提示（$.toast）—— 只显示 2 秒多，state 里碰到就带回去 */
  const toastText = () => {
    const t = document.querySelector('#toast .toast-con');
    return t && visible(t) ? txt(t) : '';
  };

  /** 滑块验证（zhipin 对高频访问触发的 geetest）—— 和 pageDetailTask 用同一组选择器 */
  const captchaSeen = () => {
    const cap = document.querySelector(
      '.verify-container, .geetest_holder, .page-verify, [class*="verify-container"], [class*="captcha"]',
    );
    return !!(cap && visible(cap));
  };

  /* ---------------- 分派 ---------------- */

  if (mode === 'state') {
    // 页面提示（弹窗 / 轻提示 / 验证码）—— 每个表面都带，调用方按需读
    const nb = noticeBox();
    out.notice = nb ? noticeInfo(nb) : { open: false };
    out.toast = toastText();
    out.captcha = captchaSeen();
    if (surface === 'both') {
      out.both = { greet: greetState(), chat: chatState() };
      out.ok = true;
      out.step = 'state';
      return out;
    }
    Object.assign(out, surface === 'greet' ? greetState() : chatState());
    out.ok = true;
    out.step = 'state';
    return out;
  }

  if (mode === 'dump') {
    const d = dialogEl();
    out.html = d ? d.outerHTML.slice(0, 6000) : '(没找到弹窗容器)';
    out.ok = true;
    return out;
  }

  if (mode === 'type') {
    if (surface === 'greet') {
      const el = greetInput();
      if (!el) {
        out.ok = false;
        out.step = 'no-input';
        out.surface = 'greet';
        return out;
      }
      out.surface = 'greet';
      writeInto(el, String(A.text ?? ''));
      out.ok = true;
      out.step = 'typed';
      out.value = String(el.value ?? '');
      out.used = el.tagName + '.' + String(el.className || '');
      const btn = sendBtn();
      out.sendReady = !!btn && !/disable/i.test(String(btn.className || ''));
      return out;
    }
    const ta = chatInput();
    if (!ta || !visible(ta)) {
      out.ok = false;
      out.step = 'no-input';
      out.detail = ta ? '输入框在，但不可见（会话没打开）' : '没有输入框';
      return out;
    }
    writeInto(ta, String(A.text ?? ''));
    out.ok = true;
    out.step = 'typed';
    out.surface = 'chat';
    out.value = ta.isContentEditable ? String(ta.textContent || '') : String(ta.value || '');
    const btn = submitBtn();
    out.submitReady = !!btn && !/disabled/.test(String(btn.className || ''));
    return out;
  }

  if (mode === 'send' || mode === 'submit') {
    if (surface === 'greet') {
      const btn = sendBtn();
      if (!btn) {
        out.ok = false;
        out.step = 'no-send';
        return out;
      }
      if (/disable/i.test(String(btn.className || ''))) {
        out.ok = false;
        out.step = 'still-disabled';
        return out;
      }
      btn.click();
      out.ok = true;
      out.step = 'sent';
      return out;
    }
    const btn = submitBtn();
    if (!btn) {
      out.ok = false;
      out.step = 'no-submit';
      return out;
    }
    if (/disabled/.test(String(btn.className || ''))) {
      out.ok = false;
      out.step = 'still-disabled';
      return out;
    }
    btn.click();
    out.ok = true;
    out.step = 'submitted';
    return out;
  }

  if (mode === 'notice-click') {
    // 点提示弹窗的确认键（「好」/「确定」）。
    // ⚠️ expect：调用方认过的文案片段 —— 对不上就**不点**。
    //    这个插件生成的弹窗什么都有（解除拉黑 / 开通会员 / 跳购买页…），盲点会出事。
    const w = noticeBox();
    if (!w) {
      out.ok = false;
      out.step = 'no-notice';
      return out;
    }
    out.notice = noticeInfo(w);
    if (A.expect && !out.notice.text.includes(String(A.expect))) {
      out.ok = false;
      out.step = 'notice-mismatch';
      return out;
    }
    const sure = Array.from(w.querySelectorAll('.dialog-footer .btns .btn-sure')).filter(visible)[0];
    if (!sure) {
      out.ok = false;
      out.step = 'no-sure-btn';
      return out;
    }
    sure.click();
    out.ok = true;
    out.step = 'notice-clicked';
    out.clicked = txt(sure);
    return out;
  }

  out.ok = false;
  out.step = 'unknown-mode';
  return out;
}

/**
 * 「岗位详情页」任务 —— /job_detail/<encryptJobId>.html
 *
 * 为什么走详情页而不是职位列表：
 *   列表页的 DOM 里只有**推荐区**那十几个卡片，
 *   搜索接口拿到的岗位根本不在那一页里（实测：点「立即沟通」找不到这个岗位）。
 *   详情页对**任何来源**的岗位都能直接打开，是唯一通用的入口。
 *
 * 模式（arg.mode）：
 *   scan       读岗位名/薪资/HR/「立即沟通」按钮
 *   chat-click 点「立即沟通」（异步点 —— 点了会跳转到消息页，
 *              同步点会让 executeScript 的执行上下文被销毁，结果就丢了）
 */
/**
 * 网络探针 —— 读「这个页面已经发过哪些接口请求」。
 *
 * 用途：页面文本上看不出背后调了哪个接口时，用它反查。
 * 手段：`performance.getEntriesByType('resource')` ——
 *      XHR / fetch 都会作为 resource entry 留下来
 *      （比 hook fetch 简单，不用往页面里注入代码、也不用改页面行为）。
 *
 * ⚠️ **只读已经发过的** —— 探针在页面加载后执行，
 *    所以只能看到「探针跑之前」发出去的请求。
 *    想看「点某个 tab 之后才发的」，要点完再探（两步分开跑）。
 */
async function netProbePage() {
  const abs = (h) => {
    try {
      const u = new URL(h, location.href);
      return u.pathname + u.search;
    } catch {
      return String(h || '').slice(0, 200);
    }
  };
  let entries = [];
  try {
    entries = performance.getEntriesByType('resource') || [];
  } catch (e) {
    entries = [];
  }
  const apis = [];
  const seen = new Set();
  for (const e of entries) {
    const u = String(e.name || '');
    if (!/\/(wapi|api)\//.test(u)) continue;
    const p = abs(u);
    if (seen.has(p)) continue;
    seen.add(p);
    apis.push(p);
    if (apis.length >= 80) break;
  }
  return {
    url: location.href,
    title: document.title,
    总请求数: entries.length,
    接口: apis,
  };
}

function pageDetailTask(arg) {
  const A = arg || {};
  const mode = A.mode || 'scan';
  const txt = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
  const visible = (e) => !!(e && (e.offsetParent || e.getClientRects().length));
  const out = { mode, ok: false, step: mode, at: Date.now() };

  // ★★ **验证码页检测**（放最前面，所有 mode 都适用）
  //   zhipin 对高频访问会弹滑块验证（geetest）—— 实测 2026-11-23 高频测试时触发，
  //   页面 class 变成 page-verify / verify-container / geetext_holder。
  //   ⚠️ 不检测的话：详情页渲染不出来 → 工具只会说「没读到 JD，轮询 N 次都没渲染出来」，
  //      用户完全不知道为什么 —— 看起来像工具坏了，其实是账号被要求验证。
  //   检测到就明确报「验证码」，让用户去浏览器里过一下。
  try {
    const cap = document.querySelector(
      '.verify-container, .geetest_holder, .page-verify, [class*="verify-container"], [class*="captcha"]',
    );
    if (cap && visible(cap)) {
      out.ok = false;
      out.step = 'captcha';
      out.captcha = true;
      out.detail = '页面是滑块验证页（zhipin 对频繁访问触发了验证）';
      return out;
    }
  } catch (e) {
    /* 检测失败不影响主流程 */
  }

  /** 「立即沟通」按钮：页面里有两个（一个在顶部、一个在吸顶小条里），要挑**可见的**那个 */
  const chatBtn = () => {
    // ⚠️⚠️ **只认详情页头部主区域的按钮，没有全局兜底** —— 页面下方「更多职位 /
    //   看过该职位的人还看了」区块里每个岗位也有 a.btn-startchat（有的还是「继续沟通」）。
    //   之前留了「全局兜底」：主按钮没渲染好时（SPA 慢）兜底取到下方聊过岗位的
    //   「继续沟通」→ alreadyTalked 误判 → select 静默建立会话还报「之前就聊过」
    //   → 上层模型把平台自动发的岗位卡片归因成「HR 主动打招呼」（2026-11-23 实测两次）。
    //   所以兜底已删：banner 里没有就返回 null —— 上层的 chat-click 会轮询重试
    //   （等主按钮渲染），比取错按钮好得多。
    const scopes = ['.job-banner', '.info-primary', '.job-detail .job-banner'];
    for (const sel of scopes) {
      const root = document.querySelector(sel);
      const btn = root && Array.from(root.querySelectorAll('a.btn-startchat')).filter(visible)[0];
      if (btn) return btn;
    }
    return null;
  };

  if (mode === 'scan' || mode === 'chat-click' || mode === 'read' || mode === 'read-full') {
    const banner = document.querySelector('.job-banner');
    const btn = chatBtn();
    out.name = txt(banner && banner.querySelector('.name, .job-name'));
    out.salary = txt(banner && banner.querySelector('.salary'));
    out.city = txt(banner && banner.querySelector('.location, .text-city'));
    out.hasBtn = !!btn;
    out.btnKa = btn ? String(btn.getAttribute('ka') || '') : '';
    // 按钮文案决定走哪条路：
    //   「立即沟通」→ 还没聊过 → 点了弹「打招呼」弹窗
    //   「继续沟通」→ 已经聊过 → 点了直接进聊天页
    out.btnText = txt(btn);
    out.alreadyTalked = /继续沟通/.test(out.btnText);
    // 点完会跳到哪 —— 消息页的地址在按钮上写着
    out.redirectUrl = btn ? String(btn.getAttribute('redirect-url') || '') : '';
    out.url = location.href;

    if (mode === 'read') {
      // JD 正文：页面顺序是「职位描述 → 公司介绍 → 竞争力分析 → 更多职位」。
      //
      // ⚠️ **不能先按长度过滤再取第 0 个** —— JD 短于阈值时会被过滤掉，
      //    第 0 个就变成「公司介绍」了；而调用方只在校验结果为空时才退回接口，
      //    于是大模型拿着公司简介去判断岗位。
      //    所以：先按**标题**认出哪一块是职位描述，取不到再按页面顺序取第一个。
      const sections = Array.from(
        document.querySelectorAll('.job-sec-text, .job-detail-text, .job-detail-desc'),
      )
        .map((el) => {
          const holder = el.closest('.job-sec, .job-detail-section') || el.parentElement;
          const title = txt(holder && holder.querySelector('h3, h4, .job-sec-title, .job-detail-title'));
          return { title, text: txt(el) };
        })
        .filter((s) => s.text.length > 0);

      const jdSection =
        sections.find((s) => /职位描述|岗位描述|工作职责|职位信息|岗位职责/.test(s.title)) ||
        sections[0] ||
        null;
      out.jd = jdSection ? jdSection.text : '';
      out.jdTitle = jdSection ? jdSection.title : '';
      out.jdLen = out.jd.length;
      out.ok = true;
      out.step = 'read';
      return out;
    }

    if (mode === 'scan') {
      out.ok = true;
      out.step = 'scan';
      return out;
    }

    if (mode === 'read-full') {
      // 详情页的完整信息面 —— agent 判断「这个岗位怎么样」需要的东西。
      // ⚠️ **定点取，不做全页扫描**（重页面的全扫会把 SW 卡死）。
      const info = document.querySelector('.info-primary') || document.querySelector('.job-banner');
      const q = (root, sel) => (root ? root.querySelector(sel) : null);
      const qa = (root, sel) => (root ? Array.from(root.querySelectorAll(sel)) : []);

      // 岗位头
      out.name = txt(q(info, '.name h1') || q(info, '.name') || q(info, 'h1'));
      out.salary = txt(q(info, '.salary') || q(info, '.badge'));
      out.city = txt(q(info, '.text-city') || q(info, '.location'));
      // 「最新」「招聘中」「急聘」这类状态标
      out.status = qa(info, '.job-status span').map(txt).filter(Boolean).join('/');
      out.hunter = !!q(info, '.job-medium-icon[alt*="猎头"]') || !!q(info, 'img[alt*="猎头"]');
      // 经验 / 学历：banner 里那两个独立的短字段
      const bannerText = txt(info);
      out.rawBanner = bannerText.slice(0, 400);

      // 福利标签
      // ⚠️ 选择器实测校准（2026-11-23）：真实结构是 `.job-tags > span`（每个标签一个 span），
      //   原来的 `[class*="welfare"] li, ...` 一个都匹配不到 → 福利字段**一直是空的**
      //   （测试组 B 实测 3/3 岗位全空，当时误以为是页面结构问题）。
      // ⚠️ **要去重** —— `.job-tags` 和 `.tag-container-new` 两个容器里是**同一批**
      //   span（实测不 dedupe 会把「生日福利、节日福利…」输出两遍）
      const wTags = qa(document, '.job-tags span, .tag-container-new span')
        .map(txt)
        .filter((s) => s && s.length <= 12);
      out.welfare = [...new Set(wTags)].slice(0, 24);

      // HR
      const boss = document.querySelector('.job-boss-info');
      // ⚠️ 名字要从 `<h2 class="name">` 里**只取直接文本** ——
      //   h2 里还嵌着 `<span class="boss-online-tag">在线</span>`，
      //   直接 innerText 会得到「余先生 在线」（把在线状态混进名字里）。
      const nameEl = boss && (boss.querySelector('h2.name') || boss.querySelector('.boss-name'));
      out.bossName = nameEl
        ? Array.from(nameEl.childNodes)
            .filter((n) => n.nodeType === 3) // 3 = 纯文本节点（排除里面的 span）
            .map((n) => n.textContent || '')
            .join('')
            .replace(/\s+/g, ' ')
            .trim()
        : '';
      // 在线 ≠ 活跃 —— 分成两个字段，别混
      out.bossOnline = !!txt(boss && boss.querySelector('.boss-online-tag'));
      // 头衔：`.boss-info-attr` 的文本是「公司名 · 头衔」→ **最后一段**才是头衔
      const attr = txt(boss && boss.querySelector('.boss-info-attr'));
      const segs = attr.split('·').map((s) => s.trim()).filter(Boolean);
      out.bossTitle = segs.length > 1 ? segs[segs.length - 1] : '';
      out.bossAttr = attr;
      out.bossActive = /今日活跃|本周活跃|刚刚活跃|活跃/.test(txt(boss));
      out.bossAvatar = (q(boss, 'img') || {}).src || '';

      // 公司（**真名** —— 列表里是脱敏的）
      out.companyName = txt(q(document, '.company-name'));
      // ⚠️⚠️ **公司名不能用 `document.querySelector('.company-name')`** ——
      //   实测（2026-11-22）：那个岗位详情页上有 **6 个** `.company-name`：
      //     ①~⑤ 在「更多职位 / 看过该职位的人还看了」区块（字节跳动、京东物流…）
      //     ⑥ 在工商信息里（`<LI class="company-name">`）
      //   `querySelector` 取**第一个** → 拿到的是**完全无关的公司**
      //   （实测：森旭通用设备的一个岗，报成了「字节跳动」）。
      //
      //   **真正的公司简称在 `.sider-company` 里那个 `<a title="公司名">` 上**
      //   （侧栏「公司基本信息」区块）。
      const sider = document.querySelector('.sider-company');
      const siderLink = sider && sider.querySelector('a[title]');
      out.companyName = String((siderLink && siderLink.getAttribute('title')) || '').trim() ||
        txt(sider && sider.querySelector('.company-info'));
      // 工商信息里的公司全称（「公司名称 广东森旭通用设备科技有限公司」）
      const bizLi = document.querySelector('.level-list .company-name');
      out.companyFullName = String((bizLi && bizLi.textContent) || '')
        .replace(/^公司名称\s*/, '')
        .trim();
      // 规模 / 阶段 / 行业（「公司基本信息 森旭服务 未融资 100-499人 通用设备 …」）
      out.companyInfo = txt(sider).replace(/^公司基本信息\s*/, '').slice(0, 160);
      // 公司介绍正文 —— ⚠️ 原来取的是 `.company-info`，
      //   而页面上**第一个** `.company-info` 是岗位名+薪资（不是公司信息！）
      out.companyIntro = txt(
        document.querySelector('.job-detail-section.job-detail-company .job-sec-text') ||
          document.querySelector('.job-detail-company .job-sec-text'),
      ).slice(0, 800);
      out.companyTag = txt(q(document, '.company-tag') || q(document, '[class*="company-stage"]'));

      // JD（沿用 read 的取法）
      const sections = Array.from(
        document.querySelectorAll('.job-sec-text, .job-detail-text, .job-detail-desc'),
      )
        .map((el) => {
          const holder = el.closest('.job-sec, .job-detail-section') || el.parentElement;
          return { title: txt(holder && holder.querySelector('h3, h4, .job-sec-title, .job-detail-title')), text: txt(el) };
        })
        .filter((s) => s.text.length > 0);
      const jdSection =
        sections.find((s) => /职位描述|岗位描述|工作职责|职位信息|岗位职责/.test(s.title)) ||
        sections[0] ||
        null;
      out.jd = jdSection ? jdSection.text : '';
      out.jdTitle = jdSection ? jdSection.title : '';
      out.jdLen = out.jd.length;

      // 按钮（立即沟通 / 继续沟通）
      const b = chatBtn();
      out.btnText = txt(b);
      out.alreadyTalked = /继续沟通/.test(out.btnText);
      out.redirectUrl = b ? String(b.getAttribute('redirect-url') || '') : '';

      out.ok = true;
      out.step = 'read-full';
      return out;
    }

    if (!btn) {
      out.ok = false;
      out.step = 'no-chat-btn';
      return out;
    }
    try {
      setTimeout(() => {
        try { btn.click(); } catch (e) { /* ignore */ }
      }, 0);
    } catch (e) {
      /* ignore */
    }
    out.ok = true;
    out.step = 'chat-clicked';
    return out;
  }

  out.ok = false;
  out.step = 'unknown-mode';
  return out;
}

/**
 * 「聊天」页任务 —— 主动打招呼的发消息那一步。
 *
 * 页面：/web/geek/chat（也可能是点「立即沟通」后弹出来的聊天面板）
 *
 * 模式（arg.mode）：
 *   state    我在哪？聊天面板开了没？输入框在不在？提交按钮解禁了没？
 *   type     把 arg.text 写进输入框
 *   submit   点「提交」
 *
 * ⚠️ **页面侧不许等待**：所有 sleep 放 Node 侧（后台标签页的定时器会被限流/冻结）。
 */


/**
 * 「我的在线简历」任务 —— /web/geek/resume
 *
 * 返回分块的内容（每一块 = 简历的一个模块），够喂给大模型了。
 * 不去抠每一个子选择器 —— 简历页结构一改就废，而「分块的原文」对模型来说信息是全的。
 */
function pageResumeTask(arg) {
  const A = arg || {};
  const txt = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
  const out = { mode: A.mode || 'read', ok: false, step: 'read', at: Date.now() };

  // 个人信息那一栏：图标 span 里带值（<i class="fz-resume fz-experience"></i>4年经验）
  const info = {};
  try {
    const box = document.querySelector('.info-flex-item');
    if (box) {
      const spans = Array.from(box.querySelectorAll('span'));
      for (const s of spans) {
        const icon = s.querySelector('i');
        const cls = icon ? String(icon.className || '') : '';
        const v = txt(s).replace(txt(icon), '').trim();
        if (!v) continue;
        if (/fz-experience/.test(cls)) info.experience = v;
        else if (/fz-degree/.test(cls)) info.degree = v;
        else if (/fz-status/.test(cls)) info.status = v;
        else if (/fz-tel/.test(cls)) info.phone = v;
        else if (/fz-mail/.test(cls)) info.email = v;
        else if (/fz-weixin/.test(cls)) info.weixin = v;
      }
      // 姓名：整块文本里的第一段
      const all = txt(box);
      const nm = all.match(/^([一-龥]{2,4})\s/);
      if (nm) info.name = nm[1];
    }
  } catch (e) {
    /* ignore */
  }

  // 每个简历模块一块
  const blocks = [];
  try {
    for (const el of Array.from(document.querySelectorAll('.resume-item'))) {
      const h = el.querySelector('h3.title, .title');
      const title = txt(h).replace(/编辑|预览/g, '').trim();
      const body = txt(el).replace(txt(h), '').trim();
      if (!body) continue;
      blocks.push({ id: el.id || '', title, text: body.slice(0, 4000) });
    }
  } catch (e) {
    /* ignore */
  }

  // 期望职位：单独再抓一份（它在「期望职位」模块里，但要拆成「职位/城市/薪资」才好用）
  const expects = [];
  try {
    const exp = document.querySelector('#expectList, [id*="expect"]');
    if (exp) {
      for (const li of Array.from(exp.querySelectorAll('li'))) {
        const t = txt(li);
        if (t) expects.push(t);
      }
    }
  } catch (e) {
    /* ignore */
  }

  out.info = info;
  out.blocks = blocks;
  out.expects = expects;
  out.ok = true;
  return out;
}

/**
 * 「新招呼」任务 —— 在页面上下文里执行。
 *
 * ⚠️ **页面侧不许等待**：所有 sleep 都放到 Node 侧。
 *   守护进程用的是**后台标签页**，Chrome 会限流、甚至冻结后台页的定时器 ——
 *   定时器不触发，await 就永远挂着，桥接任务必然 20 秒超时（实测踩过）。
 *   所以这里每一步只做**同步**的读/点；等页面渲染由 Node 侧用 setTimeout 控制。
 *
 * 模式（arg.mode）：
 *   inspect       探测：把 tab / store / 会话行结构原样吐出来
 *   scan          列出「新招呼」tab 里所有带红点的会话
 *   switch-tab    点一下「新招呼」tab
 *   open          找一个带红点的会话并点开它（返回名字）
 *   verify-conv   读会话头部（用来核对有没有点错人）
 *   send-resume   点「发简历」
 *   check-panel   读简历确认弹窗
 *   confirm       点弹窗里的「确定」（这一步才真的发起投递）
 *   read-messages 回读最近的消息
 *
 * 关键事实：
 *   - 未读红点**只存在于浏览器**（服务端 unreadMsgCount 恒为 0），靠 MQTT 推给前端
 *   - 红点徽标没有专属 class，只能靠几何特征认：叶子节点 + 纯数字 + 盒子 ≤26px
 *   - 点开会话会发 MQTT read 消息 → 红点消失（所以红点天然就是「已处理」标记）
 */
function pageGreetingTask(arg) {
  const A = arg || {};
  const mode = A.mode || 'scan';
  const txt = (e) => ((e && (e.innerText || e.textContent)) || '').replace(/\s+/g, ' ').trim();
  const out = { mode, ok: false, step: mode, at: Date.now() };

  /** 未读徽标：叶子节点 + 纯数字文本 + 渲染盒子 ≤26px */
  const isBadge = (e) => {
    if (!e || e.children.length) return false;
    const t = (e.textContent || '').trim();
    if (!/^\d{1,3}$/.test(t)) return false;
    const r = e.getBoundingClientRect();
    return r.width > 0 && r.width <= 26 && r.height > 0 && r.height <= 26;
  };

  /** Vue 响应式对象可能带循环引用，序列化要兜住 */
  const safe = (o) => {
    try {
      return JSON.parse(JSON.stringify(o));
    } catch (e) {
      return { __unserializable: true };
    }
  };

  /**
   * 一次遍历找出所有 tab 元素（全部 / 未读 / 新招呼 / …）。
   *
   * 为什么不用 querySelectorAll('*') + textContent：
   *   那样会对页面上**每一个**元素读 textContent，而 textContent 要走整棵子树 ——
   *   消息页上万个元素，7 个 tab 就是 7 遍全页遍历，实测单次 scan 要 19 秒，
   *   直接撞上桥接任务 20 秒的上限。走 TreeWalker 只看文本节点，毫秒级。
   */
  const TAB_LABELS = ['全部', '未读', '新招呼', '仅沟通', '有交换', '有面试', '不感兴趣'];
  const findTabs = () => {
    const cands = {};
    let node;
    const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
    while ((node = walker.nextNode())) {
      const t = (node.nodeValue || '').trim();
      if (!t || t.length > 12) continue;
      const el = node.parentElement;
      if (!el || el === document.body) continue;
      for (const lb of TAB_LABELS) {
        if (t !== lb && !(t.startsWith(lb) && t.length <= lb.length + 8)) continue;
        (cands[lb] = cands[lb] || []).push(el);
        break;
      }
    }
    // 优先挑「tab 列表」里的那个（UL.label-list / UL.more-label）
    const pick = (arr) => {
      if (!arr || !arr.length) return null;
      for (const el of arr) {
        let p = el.parentElement;
        for (let i = 0; i < 4 && p; i++) {
          if (p.tagName === 'UL' && /label/i.test(String(p.className || ''))) return el;
          p = p.parentElement;
        }
      }
      return arr[0];
    };
    const out2 = {};
    for (const lb of TAB_LABELS) out2[lb] = pick(cands[lb]);
    return out2;
  };

  /**
   * 读会话列表的每一行。
   *
   * debug=false（生产路径 scan/open）时跳过只给排查用的字段：
   *   - badgeCls / nameCls / attrs：只有 inspect 会读
   *   - html：outerHTML 序列化不便宜（整棵子树），每行都算就是纯浪费
   * 之前每投一个人都要重新扫一遍全部行，等于白算几百次。
   */
  const collectRows = (debug) => {
    const els = Array.from(document.querySelectorAll('.friend-content'));
    return els.map((row, idx) => {
      const badge = Array.from(row.querySelectorAll('*')).find(isBadge);
      const nameEl = row.querySelector('.name-text') || row.querySelector('[class*="name"]');
      // innerText 只读一次 —— 读两遍会把整棵子树的文本各遍历一次
      const inner = row.innerText || '';
      const lines = inner
        .split('\n')
        .map((s) => s.trim())
        .filter(Boolean);
      const base = {
        idx,
        badge: badge ? Number((badge.textContent || '').trim()) : 0,
        name: txt(nameEl),
        dc: row.getAttribute('d-c') || '',
        lines: lines.slice(0, 6),
        // 单行版文本 —— 从上面那份 innerText 折出来，不再读一遍（读 innerText 要走整棵子树）
        text: inner.replace(/\s+/g, ' ').trim().slice(0, 200),
      };
      if (!debug) return base;
      // 行上可能带稳定的 id（d-c / data-*），有的话就能精确锁定某个会话
      const attrs = {};
      for (const a of Array.from(row.attributes)) {
        if (a.name.startsWith('data-') || a.name === 'd-c') attrs[a.name] = a.value;
      }
      return {
        ...base,
        badgeCls: badge ? String(badge.className || '') : '',
        nameCls: nameEl ? String(nameEl.className || '') : '',
        attrs,
        // outerHTML 序列化不便宜，只给前几行要（排查用）
        html: idx < 6 ? row.outerHTML.slice(0, 700) : '',
      };
    });
  };

  /**
   * 找前端的状态容器。
   *
   * Vue 2：元素上有 __vue__，vm.$store.state
   * Vue 3：根元素上有 __vue_app__，store 挂在 app.config.globalProperties.$store
   *         或 app._context.provides 里（Vuex 的 key 是 Symbol）
   */
  const findStore = () => {
    const roots = Array.from(document.querySelectorAll('body > div, body > div > div, #app'));
    for (const el of roots) {
      const app = el.__vue_app__;
      if (!app) continue;
      const gp = app.config && app.config.globalProperties;
      if (gp && gp.$store && gp.$store.state) return gp.$store;
      const provides = app._context && app._context.provides;
      if (provides) {
        for (const k of Reflect.ownKeys(provides)) {
          const v = provides[k];
          if (v && typeof v === 'object' && v.state && typeof v.state === 'object') return v;
        }
      }
    }
    const els = document.querySelectorAll('body *');
    for (let i = 0; i < els.length && i < 4000; i++) {
      const vm = els[i].__vue__;
      if (!vm) continue;
      const store = vm.$store || (vm.$children && vm.$children[0] && vm.$children[0].$store);
      if (store && store.state) return store;
    }
    return null;
  };

  /** 读前端自己的 store —— 未读数是它从 MQTT 收到后自己算的 */
  const readStore = () => {
    try {
      const store = findStore();
      const state = store && store.state;
      if (!state) return { ok: false, error: '页面里没找到 store（Vue2 __vue__ / Vue3 __vue_app__ 都没命中）' };

      const cands = [
        ['friends', state.friends],
        ['localFriends', state.localFriends],
        ['chat.friends', state.chat && state.chat.friends],
        ['chatStore.friends', state.chatStore && state.chatStore.friends],
      ];
      let friends = null;
      let where = '';
      for (const [label, arr] of cands) {
        if (Array.isArray(arr) && arr.length) {
          friends = arr;
          where = label;
          break;
        }
      }
      if (!friends) {
        return {
          ok: true,
          where: '(没找到 friends 数组)',
          stateKeys: Object.keys(state).slice(0, 60),
          allKeys: Object.keys(state).slice(0, 80).map((k) => {
            const v = state[k];
            return `${k}:${Array.isArray(v) ? 'array(' + v.length + ')' : typeof v}`;
          }),
        };
      }

      const relCount = {};
      let unread = 0;
      for (const f of friends) {
        const r = Number(f && f.relationType);
        relCount[String(r)] = (relCount[String(r)] || 0) + 1;
        if (Number(f && f.unreadCount) > 0) unread++;
      }
      const unreadOnes = friends.filter((f) => Number(f && f.unreadCount) > 0);
      return {
        ok: true,
        where,
        count: friends.length,
        unreadCount: unread,
        relCount,
        stateKeys: Object.keys(state).slice(0, 60),
        friendKeys: friends[0] ? Object.keys(friends[0]) : [],
        sample: friends[0] ? safe(friends[0]) : null,
        sampleUnread: unreadOnes.slice(0, 6).map(safe),
      };
    } catch (e) {
      return { ok: false, error: String((e && e.message) || e) };
    }
  };

  /** 列出所有 tab 的结构 */
  const listTabs = () => {
    const map = findTabs();
    return TAB_LABELS.map((lb) => {
      const el = map[lb];
      const ancestors = [];
      let p = el;
      for (let i = 0; i < 4 && p && p !== document.body; i++) {
        ancestors.push({
          tag: p.tagName,
          cls: String(p.className || '').slice(0, 140),
          text: txt(p).slice(0, 100),
        });
        p = p.parentElement;
      }
      return {
        label: lb,
        found: !!el,
        cls: el ? String(el.className || '') : '',
        outer: el ? el.outerHTML.slice(0, 400) : '',
        parentOuter: el && el.parentElement ? el.parentElement.outerHTML.slice(0, 1000) : '',
        ancestors,
      };
    });
  };

  /**
   * 本轮已试过的会话（同名 HR 靠公司名区分）。
   *
   * ⚠️ 这里**不是**「投过的人的名单」—— 那个由红点天然承担了。
   * 这份只是防止一轮里反复挑中同一个「点了没打开」的会话。
   */
  const isExcluded = (r) => {
    const exclude = Array.isArray(A.exclude) ? A.exclude : [];
    return exclude.some((ex) => {
      if (!ex || !ex.name || ex.name !== r.name) return false;
      // 行文本里就是「名字+公司+HR职位」，公司名对不上就不是同一个人
      const ec = ex.company || '';
      if (ec && r.text && !r.text.includes(ec)) return false;
      return true;
    });
  };

  /** 「新招呼」是不是当前选中的 tab（切 tab 后列表要重新拉，这中间读到的是旧列表） */
  const isOnNewTab = () => {
    const tab = findTabs()['新招呼'];
    if (!tab) return false;
    const li = tab.closest ? tab.closest('li') : null;
    return !!(li && /selected|active/i.test(String(li.className || '')));
  };

  /**
   * 切到「新招呼」之后，列表接口回来了没有？
   *
   * 列表内容是异步拉的：切 tab → 页面发请求 → 回来才渲染。
   * 界面挂上了不代表列表到货 —— 这中间差着一次网络往返，弱网时能差好几秒。
   *
   * 判据用「切 tab 之后有没有发出过列表请求」（performance 的 resource 记录），
   * 而不是「等 N 毫秒」。
   */
  const listFetchedAfterSwitch = () => {
    const switchedAt = Number((window && window.__mishuSwitchedAt) || 0);
    if (!switchedAt) return true; // 没切过 tab → 列表本来就是加载好的
    try {
      return performance.getEntriesByType('resource').some((e) => {
        if (!e.name.includes('geekFilterByLabel')) return false;
        const at = performance.timeOrigin + e.startTime;
        return at >= switchedAt - 500;
      });
    } catch (e) {
      return true; // 读不到就当它好了，别卡死
    }
  };

  /* ================= 分派 ================= */

  if (mode === 'inspect') {
    out.ok = true;
    out.step = 'inspect';
    out.url = location.href;
    out.title = document.title;
    out.tabs = listTabs();
    out.store = readStore();
    const allRows = collectRows(true);
    out.rows = allRows.slice(0, 8);
    out.allRows = allRows.map((r) => ({
      idx: r.idx,
      badge: r.badge,
      badgeCls: r.badgeCls,
      name: r.name,
      nameCls: r.nameCls,
      dc: r.dc,
      attrs: r.attrs,
      lines: r.lines,
    }));
    // 页面上所有「像徽标」的 class（找红点的真实 class 用）
    out.badgeLike = Array.from(
      document.querySelectorAll('[class*="badge"],[class*="notice"],[class*="red"],[class*="dot"],[class*="unread"]'),
    )
      .slice(0, 30)
      .map((e) => {
        const r = e.getBoundingClientRect();
        return {
          cls: String(e.className || '').slice(0, 140),
          text: txt(e).slice(0, 40),
          w: Math.round(r.width),
          h: Math.round(r.height),
        };
      });
    out.bodyHead = (document.body.innerText || '').slice(0, 1200);
    return out;
  }

  if (mode === 'scan') {
    const rows = collectRows(false);
    out.rowCount = rows.length;
    // 当前选中的是不是「新招呼」—— 切 tab 后列表要重新拉，
    // 这中间读到的可能是上一个 tab 的旧列表。Node 侧靠这个判断该不该等。
    out.onNewTab = isOnNewTab();
    // 页面**有没有真的去要过会话列表**。
    //
    // 为什么要这个：后台标签页有时会把页面卡在初始化之前 ——
    // 列表请求压根没发出去（实测：performance 里一个 resource 都没有），
    // 页面就一直显示「30天内暂无联系人」。
    // 这种情况下「0 行」不是「没有新招呼」，是**页面坏了**。
    // 判据就是「有没有发过列表请求」，比猜时间可靠。
    out.listRequested = false;
    try {
      out.listRequested = performance
        .getEntriesByType('resource')
        .some((e) => String(e.name || '').includes('geekFilterByLabel'));
    } catch (e) {
      out.listRequested = true; // 读不到就当它正常
    }
    // 切 tab 之后列表是**重新拉接口**才有的。
    //   界面挂上了 ≠ 列表到货 —— 冷启动时这两件事差着一次网络往返。
    //   用「切 tab 之后有没有发出过列表请求」这个事实来判断，别猜时间。
    out.listFresh = listFetchedAfterSwitch();
    // 页面是否就绪 —— 用来区分「列表是空的」和「列表还没渲染出来」。
    // 聊天页一加载完就有 tab 栏和会话面板，哪怕一条会话都没有。
    out.ready = !!(
      document.querySelector('.label-list') ||
      document.querySelector('.chat-conversation') ||
      document.querySelector('.friend-content')
    );
    out.badges = rows
      .filter((r) => r.badge > 0)
      .map((r) => ({ idx: r.idx, badge: r.badge, name: r.name, lines: r.lines, text: r.text }));
    out.ok = true;
    out.step = 'scan';
    return out;
  }

  if (mode === 'switch-tab') {
    const tab = findTabs()['新招呼'];
    if (!tab) {
      out.step = 'no-tab';
      out.detail = '页面上找不到「新招呼」这个 tab';
      return out;
    }
    out.tabCls = String(tab.className || '');
    // 已经在「新招呼」上了就**别再点** ——
    //   ① 点了会触发列表重载，白等 1.2 秒；
    //   ② 更要命的是重载那一瞬间列表是 0 行，会被误判成「列表空了」。
    const li = tab.closest ? tab.closest('li') : null;
    out.alreadyOn = !!(li && /selected|active/i.test(String(li.className || '')));
    if (!out.alreadyOn) {
      tab.click();
      // 记下切的时间 —— 后面 scan 用它判断「列表接口回来了没有」
      try { window.__mishuSwitchedAt = Date.now(); } catch (e) { /* ignore */ }
    }
    out.ok = true;
    out.step = 'switched';
    return out;
  }

  if (mode === 'open') {
    // 还没切到「新招呼」→ 读到的可能是上一个 tab 的旧列表，不能拿它选人
    if (!isOnNewTab()) {
      out.ok = false;
      out.step = 'not-on-tab';
      return out;
    }
    const rows = collectRows(false);
    out.rowCount = rows.length;
    if (!rows.length) {
      // 列表 0 行 —— **不要**在这里判「没红点了」。
      //   切 tab / 点开会话之后列表会重渲染（要重新拉接口），那一瞬间正好是 0 行；
      //   这时候判「收工」会把后面还没投的人整个跳过。
      // 交给 Node 侧重试（重试完还是空，才算真的收工）。
      out.ok = false;
      out.step = 'list-empty';
      return out;
    }
    // 投递判据 = **红点**。
    //   红点 = 没人打开过这个会话；投递必然要打开会话 → 投过的人红点必然消失
    //   → 红点自己就是「还没投过」的标记，不需要另设排除名单。
    // A.exclude 只用来挡「本轮已经试过、但没打开成功」的会话（防止一轮里反复挑中它）。
    const target = A.pick
      ? rows.find((r) => r.name === String(A.pick))
      : rows.find((r) => r.badge > 0 && !isExcluded(r));
    if (!target) {
      out.ok = true;
      out.step = 'done';
      out.done = true;
      out.detail = A.pick
        ? `列表里没有叫「${A.pick}」的人`
        : rows.filter((r) => r.badge > 0).length
          ? '剩下的红点都在跳过名单里'
          : '没有带红点的会话了';
      return out;
    }
    if (!target.name) {
      out.ok = false;
      out.step = 'row-name-unknown';
      out.detail = target.text.slice(0, 120);
      return out;
    }
    // 点**行内**的名字，不能全文档按名字找
    // （同一个账号里可能有好几个同名 HR，全文档找会点错人）
    const rowEls = document.querySelectorAll('.friend-content');
    const rowEl = rowEls[target.idx];
    const nameEl = rowEl ? rowEl.querySelector('.name-text') || rowEl.querySelector('[class*="name"]') : null;
    const clickEl = nameEl || rowEl;
    if (!clickEl) {
      out.ok = false;
      out.step = 'row-missing';
      return out;
    }
    clickEl.click();
    out.ok = true;
    out.step = 'opened';
    out.name = target.name;
    out.badge = target.badge;
    out.dc = target.dc || '';
    out.lines = target.lines;
    return out;
  }

  if (mode === 'open-by-name') {
    // 在**当前显示的 tab** 里按名字点开一行。
    //
    // 为什么不能复用 open 模式：那个只在「新招呼」tab 里找，
    // 而要复查的会话（比如已经投过的）早就离开新招呼 tab 了。
    const want = String(A.name ?? '');
    const rows = Array.from(document.querySelectorAll('.friend-content'));
    const hit = rows.find((r) => {
      const n = r.querySelector('.name-text');
      return n && txt(n) === want;
    });
    if (!hit) {
      out.ok = false;
      out.step = 'no-row';
      out.detail = '当前列表里没有「' + want + '」这一行（可见 ' + rows.length + ' 行）';
      return out;
    }
    const el = hit.querySelector('.name-text') || hit;
    el.click();
    out.ok = true;
    out.step = 'opened';
    out.name = want;
    return out;
  }

  if (mode === 'verify-conv') {
    // 「会话有没有真的打开」—— 判据是**会话头的 .name-text 在不在**。
    // 没打开时这个面板显示的是空状态文案（「与您进行过沟通的 Boss 都会在左侧列表中显示」），
    // 靠判空/判文案都不可靠，靠结构最稳。
    //
    // ⚠️ 这里**不**拿名字跟点开的那个行比对：
    //   红点本来就只出现在一行上，点哪行就是哪个人，没有认错的余地。
    //   之前拿名字比对反而误伤了 —— 会话加载慢一点就判成「同名 HR 对不上」，
    //   活生生的招呼就这么被跳过。
    const panel = document.querySelector('.chat-conversation');
    const head = panel ? panel.querySelector('.name-text') : null;
    out.ok = true;
    out.step = 'conv';
    out.open = !!head;
    out.name = head ? txt(head) : '';
    out.conv = txt(panel).slice(0, 200);
    return out;
  }

  if (mode === 'send-resume') {
    // 已经有弹窗开着（上一轮残留）就直接用，别再点一次把弹窗关掉
    if (document.querySelector('.panel-resume')) {
      out.ok = true;
      out.step = 'resume-panel-already-open';
      return out;
    }
    const btn = document.querySelector('.toolbar-btn:not([class*="btn-"])');
    if (!btn) {
      out.ok = false;
      out.step = 'no-resume-btn';
      return out;
    }
    btn.click();
    out.ok = true;
    out.step = 'resume-clicked';
    return out;
  }

  if (mode === 'check-panel') {
    const el = document.querySelector('.panel-resume');
    const panel = txt(el);
    out.ok = true;
    out.step = 'panel';
    out.panel = panel.slice(0, 200);
    // hasPanel = 弹窗出现了；ready = 弹窗内容是「发送简历」（可以点确定了）
    out.hasPanel = !!el;
    out.ready = !!el && panel.includes('发送简历');
    return out;
  }

  if (mode === 'confirm') {
    const sure = document.querySelector('.panel-resume .btn-sure-v2');
    if (!sure) {
      out.ok = false;
      out.step = 'no-sure-btn';
      return out;
    }
    sure.click();
    out.ok = true;
    out.step = 'confirmed';
    return out;
  }

  if (mode === 'read-messages') {
    const items = document.querySelectorAll('.im-list .message-item');
    const n = items.length;
    out.messages = [];
    for (let i = Math.max(0, n - 6); i < n; i++) out.messages.push(txt(items[i]).slice(0, 100));
    out.ok = true;
    out.step = 'messages';
    return out;
  }

  if (mode === 'check-resume-sent') {
    // 「简历到底发出去了没有」—— **页面上的状态**，不用去问服务端。
    //
    // 投递成功后会话里会出现（实测 2026-11-15，四种情形都验过）：
    //   「附件简历请求已发送」                              （弹窗确认后走的流程）
    //   「您的附件简历 张铸简历-… 已发送给Boss点击查看附件」   （直接发出走的流程）
    //   「张铸简历-20261112.pdf 点击预览附件简历」
    //
    // ⚠️ **判据不能用「附件简历」四个字** ——
    //    HR 在打招呼时带的简历请求卡片上就写着「我想要一份您的附件简历，您是否同意」，
    //    用那四个字会把**HR 的请求**当成**我发出的简历**，
    //    于是「点完发简历其实啥也没发」也会被判成成功。
    //    只用「投递完成」才出现的标记。
    const SENT_MARKERS = /附件简历请求已发送|已发送给Boss|点击预览附件简历/;
    const items = document.querySelectorAll('.im-list .message-item');
    const texts = [];
    let delivered = false;
    for (const it of items) {
      const t = txt(it);
      texts.push(t.slice(0, 100));
      if (SENT_MARKERS.test(t)) delivered = true;
    }
    out.ok = true;
    out.step = 'check-resume-sent';
    out.delivered = delivered;
    out.messageCount = items.length;
    out.messages = texts.slice(-6);
    return out;
  }

  out.ok = false;
  out.step = 'unknown-mode';
  return out;
}

/**
 * 把接口请求转给 zhipin 页面里的 content script 执行。
 * 页面上下文的 fetch 会自动带上完整登录 cookie —— 这是扩展读不到 cookie 时的兜底通道。
 */
async function runApiTask(taskId, task) {
  const send = (payload) => {
    postJson(`/result/${taskId}`, payload);
  };

  // 临时开的标签页，用完要关掉
  let tempTabId = null;
  // 如果这个窗口也是我们自己建的，标签页关掉后连窗口一起关（别留空窗口壳）
  let tempWindowId = null;

  try {
    const allTabs = await chrome.tabs.query({ url: ['https://*.zhipin.com/*'] });
    // 隐身窗口有独立的 cookie jar（未登录），必须排除
    const normalTabs = allTabs.filter((t) => !t.incognito);
    const tabs = normalTabs.length ? normalTabs : allTabs;

    await reportDiag({
      tabCandidates: allTabs.map((t) => ({
        id: t.id,
        url: t.url,
        incognito: !!t.incognito,
        active: !!t.active,
      })),
    });

    if (!tabs.length) {
      // 一个 zhipin 页面都没有 —— 自己临时开一个（后台标签页，用完关掉）。
      // 否则「用户一个页面都没开」这种最常见的状态就直接报错了。
      const tmp = await openTempTab();
      if (!tmp) {
        send({
          ok: false,
          error:
            '打不开 BOSS直聘 页面 —— Chrome 是不是没开、或者扩展被停用了？（临时标签页创建失败）',
        });
        return;
      }
      tabs.push(tmp.tab);
      tempTabId = tmp.tab.id;
      // 窗口是我们自己建的 → 用完连窗口一起关，否则会留下一个空窗口壳
      tempWindowId = tmp.createdWindow ? tmp.windowId : null;
    }

    const payload = {
      type: 'api',
      url: task.url,
      method: task.method,
      headers: task.headers,
      body: task.body,
    };

    // 逐个尝试：固定页 → active → 其它；content script 没注入就自动注入后重试
    //
    // 为什么要限量：标签页一多（曾经因为泄漏攒到几百个），每个都试一遍
    // 就会超过桥接任务 20 秒的上限 —— 请求直接超时。
    // content script 是按 manifest 注入的，任意一个 zhipin 页面都有，
    // 前几个都失败的话基本就是「页面还没加载好」，试再多也没用。
    const pin = await loadPin();
    const ordered = [...tabs].sort((a, b) => {
      if (a.id === pin?.tabId) return -1;
      if (b.id === pin?.tabId) return 1;
      return (b.active ? 1 : 0) - (a.active ? 1 : 0);
    });
    const MAX_TRY_TABS = 5;
    const errors = [];

    for (const tab of ordered.slice(0, MAX_TRY_TABS)) {
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          const res = await chrome.tabs.sendMessage(tab.id, payload);
          if (res && res.ok) {
            send(res);
            return;
          }
          if (res) {
            errors.push(`tab${tab.id}: ${res.error || '返回为空'}`);
            break; // 有响应但失败，换下一个 tab
          }
        } catch (e) {
          errors.push(`tab${tab.id}: ${String((e && e.message) || e).slice(0, 60)}`);
          if (attempt === 0) {
            // 第一次失败 → 尝试注入 content script 再来一次
            try {
              await chrome.scripting.executeScript({
                target: { tabId: tab.id },
                files: ['content.js'],
              });
              await new Promise((r) => setTimeout(r, 400));
              continue;
            } catch {
              /* ignore */
            }
          }
          break;
        }
      }
    }

    send({
      ok: false,
      error:
        '所有 BOSS直聘 标签页都不可用：' +
        errors.slice(0, 3).join(' | ') +
        (ordered.length > MAX_TRY_TABS ? `（共 ${ordered.length} 个标签页，只试了前 ${MAX_TRY_TABS} 个）` : ''),
    });
  } catch (e) {
    send({ ok: false, error: String((e && e.message) || e) });
  } finally {
    // 临时开的标签页用完就关；窗口是自己建的话连窗口一起关
    if (tempTabId) chrome.tabs.remove(tempTabId).catch(() => {});
    if (tempWindowId) chrome.windows.remove(tempWindowId).catch(() => {});
  }
}

/**
 * 开一个后台标签页。
 *
 * Chrome 一个窗口都没有的时候（用户把窗口全关了、只留后台进程），
 * chrome.tabs.create 会直接报 "No current window" —— 因为它默认把标签页
 * 放进「当前窗口」。这时**直接建窗口、标签页就是目标页面**，
 * 不要多开一个空白页（用户会看到凭空冒出来的空白窗口）。
 *
 * 有窗口时就挂在已有窗口里，不抢焦点。
 */
async function openTabFor(url) {
  const wins = await chrome.windows.getAll({});
  if (wins.length) {
    const tab = await chrome.tabs.create({ url, active: false, windowId: wins[0].id });
    return { tab, windowId: wins[0].id, createdWindow: false };
  }
  // 没有窗口 → 建一个，标签页直接是目标页面
  const w = await chrome.windows.create({ url, focused: false });
  let tab = w.tabs && w.tabs[0] ? w.tabs[0] : null;
  if (!tab) {
    const tabs = await chrome.tabs.query({ windowId: w.id });
    tab = tabs[0];
  }
  // createdWindow=true → 用完要把整个窗口关掉，
  // 否则关掉最后一个标签页会留下一个空窗口壳。
  return { tab, windowId: w.id, createdWindow: true };
}

/**
 * 等标签页加载完（已经加载完就直接返回，不用干等）。
 *
 * ⚠️ **必须先订阅、再读状态** —— 反过来的话，
 *    「状态读完」到「订阅成功」之间正好完成的那次加载会被漏掉，
 *    只能干等到超时（10 秒白等一轮）。
 */
async function waitForTabLoad(tabId, timeoutMs) {
  await new Promise((resolve) => {
    let settled = false;
    const done = () => {
      if (settled) return;
      settled = true;
      try { chrome.tabs.onUpdated.removeListener(onUpdated); } catch (e) { /* ignore */ }
      resolve();
    };
    const onUpdated = (id, info) => {
      if (id === tabId && info.status === 'complete') done();
    };
    chrome.tabs.onUpdated.addListener(onUpdated);
    // 订阅好了再看状态 —— 已经加载完就别等了
    chrome.tabs.get(tabId).then((t) => {
      if (!t || t.status === 'complete') done();
    }).catch(() => done());
    setTimeout(done, timeoutMs); // 超时兜底
  });
}

/**
 * 等标签页的**地址**真的换成 wantUrl（轮询到状态成立为止）。
 *
 * 为什么需要它：chrome.tabs.update 是「导航**请求**发出」就返回，
 * 而 tabs.get().status 要到新文档 commit 才翻成 'loading' ——
 * 这中间旧页面还是 'complete'，waitForTabLoad 会立刻返回，
 * executeScript 就跑在**上一个岗位**的 DOM 上（读到的 JD、岗位名全是上一个的）。
 * 所以导航完必须确认地址真的换过去了。
 *
 * 比的是 **pathname**：页面的 query 可能被改写（安全参数），pathname 不会。
 */
async function waitForTabUrl(tabId, wantUrl, timeoutMs) {
  const wantPath = (() => {
    try { return new URL(wantUrl).pathname; } catch (e) { return ''; }
  })();
  const deadline = Date.now() + timeoutMs;
  // ⚠️ **必须先观察到「导航在途」才允许收手** ——
  //    tabs.update 之后的几毫秒里，tab.url 还是**旧地址**、status 还是
  //    **旧页面的 complete**（新文档要等 commit 才会换）——
  //    这时候看到 complete 绝不能当成「加载完了」。
  //    真正能区分的信号有两个：
  //      · tab.pendingUrl —— 导航在途时才有值（Chrome 把在途地址放这儿）
  //      · status 翻成 'loading'
  let sawNavigating = false;
  for (;;) {
    let t = null;
    try {
      t = await chrome.tabs.get(tabId);
    } catch (e) {
      return null; // 标签页没了
    }
    if (!t) return null;
    let path = '';
    try { path = new URL(String(t.url || '')).pathname; } catch (e) { path = ''; }
    // ok=false = 没落到目标地址（重定向 / 超时）
    if (wantPath && path === wantPath) return { tab: t, ok: true };
    const pending = String(t.pendingUrl || '');
    if (pending) {
      sawNavigating = true; // 观察到导航在途
    } else if (sawNavigating) {
      // 导航结束了、pendingUrl 清空、但地址不是我们要的 → 重定向（跳登录页等）。
      // 这时再等也是白等，返回让调用方看到真实地址。
      return { tab: t, ok: false };
    }
    if (Date.now() >= deadline) return { tab: t, ok: false };
    await new Promise((r) => setTimeout(r, 150));
  }
}

/**
 * 临时开一个 zhipin 页面（后台标签页），等它加载完。
 *
 * 为什么需要：接口请求必须在**页面上下文**里发（浏览器才会带齐全部登录 cookie），
 * 所以至少要有一个 zhipin 页面开着。用户一个页面都没开的时候，就自己开一个临时的。
 */
async function openTempTab(url = 'https://www.zhipin.com/web/geek/chat') {
  try {
    const opened = await openTabFor(url);
    await waitForTabLoad(opened.tab.id, PAGE_LOAD_BUDGET_MS);
    return opened;
  } catch (e) {
    return null;
  }
}

/**
 * 启动引导。
 * MV3 的 service worker 安装后不会自己启动，必须靠事件唤醒 ——
 * 这里用四种触发源保证一定能起来：安装/更新、浏览器启动、用户点图标、页面 content script。
 */
async function boot() {
  if (booted) {
    await syncNow();
    return;
  }
  booted = true;

  try {
    chrome.alarms.create('boss-poll', { periodInMinutes: 0.5 });
    chrome.alarms.onAlarm.addListener(async () => {
      pollOnce();
      // 固定标签页空闲太久就关掉（守护进程崩了也不留尾巴）
      const pin = await loadPin();
      if (pin?.tabId && Date.now() - (pin.at ?? 0) > PIN_IDLE_MS) {
        await closeAllOpenedTabs();
      }
    });
  } catch (e) {
    console.warn('[mishu] alarms 不可用', e);
  }

  // 立即同步一次
  await syncNow();

  // 保持长轮询（处理完立刻再 poll，任务之间不排队）
  if (!loopStarted) {
    loopStarted = true;
    pollLoop();
  }
}

let loopStarted = false;

async function syncNow() {
  const cookies = await collectCookies();
  await postCookies(null, cookies);
}

// —— 触发源 1/2：安装/更新、浏览器启动 ——
chrome.runtime.onInstalled.addListener(() => boot());
chrome.runtime.onStartup.addListener(() => boot());

// —— 触发源 3：用户点工具栏图标 ——
chrome.action.onClicked.addListener(() => boot());

// —— 用户把我们开的标签页关了：从账本里划掉，别再去用死掉的 tabId ——
try {
  chrome.tabs.onRemoved.addListener((tabId) => {
    void updatePin((pin) =>
      pin.tabId === tabId || (pin.opened ?? []).includes(tabId)
        ? {
            ...pin,
            tabId: pin.tabId === tabId ? null : pin.tabId,
            opened: (pin.opened ?? []).filter((id) => id !== tabId),
          }
        : pin,
    );
  });
} catch (e) {
  /* ignore */
}

// —— 触发源 4：页面里的 content script 发消息 ——
chrome.runtime.onMessage.addListener((msg, sender, sendResponse) => {
  if (msg?.type === 'ping') {
    // 只唤醒 service worker，不在这里采集 cookie ——
    // 每个 zhipin 页面加载都会 ping 一次，采集要等到真有任务时再做。
    boot().then(() => sendResponse({ ok: true }));
    return true; // 异步响应
  }
  return false;
});

// 脚本被直接加载时（SW 首次启动）也走一遍引导
boot();
