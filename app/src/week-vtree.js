import {allTreeRoots} from './world-api.js';
import {projectWeek} from './week-projection.js';
import {derive} from './data.js';
import {data} from './state.js';
import {today,weekKeyOf,parse} from './calendar.js';

/* 周虚拟树（05.1）：主干 → 一级枝（每目标一枝 + 临时枝）→ 果。
   与周规划共用叶子投影：只有叶子决定归属，容器只为命中叶子重建路径。
   今日页与世界视角的卫星岛共用同一棵树（P1 从 today.js 抽出，拆 tree→today 环）。 */
export function buildWeekVTree(t0,vw){
  var vroot=projectWeek({
    roots:allTreeRoots(),temps:data.temps,wkKey:vw,
    includePool:vw===t0.w,       /* 未排期临时叶子只在当前周进日程池 */
    tempTitle:'临时任务',poolTitle:'临时任务',
    id:-1,title:'本周'
  });
  derive(vroot);
  return vroot;
}
/* 世界视角的卫星岛本周树：与今日页共用同一棵虚拟周树 */
export function makeWeekVTree(){
  var t0=today();
  return buildWeekVTree(t0,weekKeyOf(parse(t0.d)));
}
