/**
 * 格式化 —— 把原始数据筛成「能直接进上下文的一段话」。
 *
 * 这是工具层最容易被做糟的一层：
 *   ✗ 把接口返回的 40 个字段原样 JSON 化塞给模型（费 token、模型也用不上）
 *   ✓ 筛出判断时真正要用的几项，排成一眼能扫的格式
 *
 * 格式约定：
 *   · 一条记录 = 两行（标题行 + 条件行），编号开头，方便模型引用「第 3 条」
 *   · 空字段直接不出现（不要「公司: 」这种空壳）
 *   · 链接放最后 —— 模型要用它去调下一个工具
 */
import type { Job } from '../../api/jobs.js';

/**
 * 一行里的字段 —— 空值跳过。
 *
 * 用法：`fields('城市', j.city, '经验', j.experience)`（键值成对，变参）
 *
 * ⚠️ 之前是 `fields(k, v, k, v)` 的写法 —— 少写一个键就会静默丢字段，
 *    而且报错也不会报（解构出来 v 是 undefined，被「空值跳过」吃掉了）。
 *    所以改成变参成对：个数不对时长度不对等，行为更明显。
 */
export function fields(
  ...parts: (string | number | undefined | null | false)[]
): string {
  const out: string[] = [];
  for (let i = 0; i + 1 < parts.length; i += 2) {
    const k = parts[i]!;
    const v = parts[i + 1];
    if (v === undefined || v === null || v === false || String(v).trim() === '') continue;
    out.push(`${k} ${v}`);
  }
  return out.join(' · ');
}

/**
 * 岗位的一行摘要。
 *
 * 「标题行」= 岗位名 + 薪资（模型最先看这两个）
 * 「条件行」= 城市 / 经验 / 学历 / 公司 / 行业 / 规模 / 阶段 / 标签
 */
export function jobLine(j: Job, index?: number): string {
  const head = fields('岗位', j.name, '薪资', j.salary);
  const cond = fields(
    '地点', j.city || j.district ? j.city + (j.district ? '·' + j.district : '') : '',
    '经验', j.experience,
    '学历', j.degree,
    '公司', j.company,
    '行业', j.industry,
    '规模', j.scale,
    '阶段', j.stage,
    '标签', j.tags.length ? j.tags.slice(0, 5).join('/') : '',
  );
  // 头衔为 'HR' 时不重复写「HR」（会变成「HR 罗女士（HR）」）
  const who = j.bossName
    ? `HR ${j.bossName}` + (j.bossTitle && j.bossTitle !== 'HR' ? `（${j.bossTitle}）` : '')
    : '';
  const n = index === undefined ? '' : `${index}. `;
  const lines = [`${n}${head}`];
  if (cond) lines.push(`   ${cond}`);
  if (who) lines.push(`   ${who}`);
  return lines.join('\n');
}

/** 岗位详情链接 —— 模型拿它去调「看岗位详情」 */
export function jobLink(j: Job): string {
  const qs = new URLSearchParams();
  if (j.securityId) qs.set('securityId', j.securityId);
  if (j.lid) qs.set('lid', j.lid);
  const q = qs.toString();
  return `https://www.zhipin.com/job_detail/${j.jobId}.html${q ? '?' + q : ''}`;
}

/** 一组岗位 → 一段话 */
export function jobList(jobs: Job[], opts: { total?: number; hasMore?: boolean; note?: string } = {}): string {
  if (!jobs.length) return '没有找到符合条件的岗位。';
  let head = `找到 ${jobs.length} 个岗位`;
  if (opts.total && opts.total > jobs.length) head += `（共 ${opts.total} 个，这是前 ${jobs.length} 个）`;
  if (opts.hasMore) head += '，还有更多';
  const lines = [head + '：', ''];
  jobs.forEach((j, i) => {
    lines.push(jobLine(j, i + 1));
    lines.push(`   链接 ${jobLink(j)}`);
    lines.push('');
  });
  if (opts.note) lines.push(opts.note);
  return lines.join('\n').trim();
}

/** 去掉空白的尾巴 */
export function trim(s: string): string {
  return s.replace(/\n{3,}/g, '\n\n').trim();
}

/**
 * 单条工具结果的上限（字符）。
 *
 * 为什么要截：**工具结果是往上下文里灌的**，而岗位列表那种能一次吐 17000 字
 * （实测「搜索岗位」北京+AI 那次就是 17080 字）。
 * 不截的话，几个工具就把上下文吃光了，后面模型既没预算也没脑子。
 *
 * 截断时**留头留尾** —— 头是标题（用户最关心「找到 17 个岗位」），
 * 尾是链接和提示（模型要靠链接调下一个工具）。中间砍掉。
 */
export const MAX_TOOL_RESULT_CHARS = 6000;

export function truncateToolResult(text: string): string {
  const s = String(text ?? '');
  if (s.length <= MAX_TOOL_RESULT_CHARS) return s;
  const head = Math.floor(MAX_TOOL_RESULT_CHARS * 0.45);
  const tail = Math.floor(MAX_TOOL_RESULT_CHARS * 0.35);
  const cut = s.length - head - tail;
  return (
    s.slice(0, head) +
    `\n\n…（中间 ${cut} 字已省略；要看全可以把「最多几个」调小再调一次）…\n\n` +
    s.slice(s.length - tail)
  );
}
