/**
 * @file 节点状态谓词（零依赖）——"这个任务现在算不算数"的唯一口径。
 *
 * 三个概念，各自的传播规则不同，不要混用：
 *   abandoned        只作用于节点自身（探针/增量随终态时是显式写到子节点上的，不是继承）；
 *   closed           作用于整棵子树：分支终点（R73，满意即止 / 放弃关闭）沿祖先链向下传播；
 *   suspendedAt      作用于整棵子树：分支挂起（2026-11-17）沿祖先链向下传播。
 *
 * isActive(n) = 不是终态、也不在挂起分支里。凡是问"这个任务现在要不要计入 / 呈现 / 催办"
 * 的地方——周叶、今日清单、欠账、落果、逾期扫描、周投影、derive 的红光与逾期——都只问它。
 *
 * 此前这里没有统一口径，各处各写一个子集：周投影漏了 closed、周叶漏了挂起、derive 两者都不看。
 * 同一份三个分支（已关闭 / 已挂起 / 正常）的数据，周画布画的卡、周负载统计、今日清单
 * 给出过三个互相矛盾的答案。tests/run.mjs 的「三个口径一致」用例守着这一点。
 *
 * 本模块不导入任何东西：data.js（derive）与 governance.js 都要用它，而 governance.js
 * 已经导入 data.js——放进去会形成静态循环依赖。
 */

/** 终态：自身 abandoned/closed，或任一祖先 closed。终态子树从负载/欠账/逾期统计中剔除。 */
export function isTerminal(n){
  if(!n)return false;
  if(n.abandoned||n.closed)return true;
  for(var x=n.parent;x;x=x.parent){if(x.closed)return true}
  return false;
}

/** 沿祖先链找到使 n 处于终态的那个 closed 节点（自身或祖先）；不在终态则返回 null。
 *  终态只读（R106）的判定点：write-pipeline.assertWritable 与这里同源。 */
export function closedAncestor(n){
  for(var x=n;x;x=x.parent){if(x.closed)return x}
  return null;
}

/** 沿祖先链（含自身）找到挂起的分支节点（suspendedAt）；没有则返回 null。 */
export function suspendedBy(n){
  for(var x=n;x;x=x.parent){if(x.suspendedAt)return x}
  return null;
}

/** "算数"：既不在终态，也不在挂起分支里。 */
export function isActive(n){
  return !isTerminal(n)&&!suspendedBy(n);
}

/** 三类超时的核心（零依赖，模块 14 / R128）：时间线 tl 相对"现在" t={d,w,m} 有哪几级已经过期。
 *  日：有效日 < t.d；周：有效周 < t.w；月：有效月 < t.m（月按周三归属，t.m＝当前周所属月）。
 *  返回层级数组（'d' 日 / 'w' 周 / 'm' 月，可叠加），不超时为空。完成态与"是否算数"由调用方判：
 *  governance.overdueLevels 给界面与守卫，data.derive 给聚合——同一份核心，不各写一套。 */
export function staleLevels(tl,t){
  var o=[];
  if(tl.day&&tl.day<t.d)o.push('d');
  if(tl.week&&tl.week<t.w)o.push('w');
  if(tl.month&&tl.month<t.m)o.push('m');
  return o
}
