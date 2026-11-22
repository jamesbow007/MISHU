/**
 * 调接口的统一封装 —— 把「风控」和「普通错误」分开。
 *
 * ⚠️ **code=37 必须立刻返回，不能干等** ——
 *    bridge 对 37 会走「安静期 + 重试」（90 秒 × 2 次），
 *    实测一个工具能卡 **184 秒**才失败。
 *    在 agent 上下文里，一个工具堵三分钟是不可接受的 ——
 *    应该立刻告诉模型「被风控了，等会儿再试」，让它去做别的事。
 */
import { BossApiError, type BossClient } from '../../api/client.js';

export interface ApiOk<T = any> {
  ok: true;
  data: T;
  zp: any;
}
export interface ApiErr {
  ok: false;
  msg: string;
}

/**
 * 调接口 —— 第三个参数**就是查询参数本身**。
 *
 * ⚠️ 形状必须是「路径 + 查询参数」，不能嵌套一层 `query` ——
 *    之前写成 `callApi(client, path, { query: {...} })`，结果调用时直接把
 *    查询对象当第三个参数传 → `opt.query` 变成了关键词字符串，
 *    **city / page / pageSize 全被丢掉**，接口按默认城市返回（实测搜「北京」返回深圳）。
 *    这种错不报错，只是结果不对 —— 所以这里定成最不容易搞错的形状。
 */
export async function callApi(
  client: BossClient,
  path: string,
  params: Record<string, string> = {},
  opt: { method?: 'GET' | 'POST'; body?: any; headers?: Record<string, string> } = {},
): Promise<ApiOk | ApiErr> {
  try {
    const res = await client.request(path, {
      method: opt.method ?? 'GET',
      ...(Object.keys(params).length ? { query: params } : {}),
      ...(opt.body ? { body: opt.body } : {}),
      ...(opt.headers ? { headers: opt.headers } : {}),
    });
    return { ok: true, data: res, zp: res?.zpData ?? res };
  } catch (e) {
    if (e instanceof BossApiError && e.code === 37) {
      return {
        ok: false,
        msg:
          '这个接口被 BOSS 风控了（code=37「您的环境存在异常」）。' +
          '**不要重试** —— 越试冷却越久。等 10 分钟以上再来，或者换个接口/页面。',
      };
    }
    return { ok: false, msg: `接口报错：${(e as Error).message}` };
  }
}
