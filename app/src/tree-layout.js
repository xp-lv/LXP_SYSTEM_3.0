/* ================= 果穗树的纯模型（2026-11-24 拍板）=================
   世界里的 3D 任务树承接不了很多任务：高度写死、兄弟挤在枝梢、每个任务一根细枝。
   换成「果穗树」：枝 = 分解结构，果 = 任务。
     · 有下级的节点长一根枝；没有下级的节点是父枝枝头的一颗果
     · 自己带下级的排期卡（探针卡）既有枝、也有一颗果（居中）
     · 同一枝头的果按向日葵籽螺旋排成一串：第 i 颗的位置只跟 i 有关，加任务不挪旧果
   这里只算「谁是枝、谁是果、什么状态、摆哪、多大」，不碰 DOM / three：单测在 node 里直接跑。
   落网格在 demo/eztree.js（骨架 + 果穗位置），落点云在 demo/berries.js（渲染）。 */
import {effTimeline,today,timeOf} from './calendar.js';
import {isSchedCard,isActive,isDayUnscheduled,schedStats,overdueLevels} from './governance.js';
import {mulberry32} from './utils.js';

var GOLDEN=2.39996;          /* 黄金角 137.5° */

/** 果的状态（树上的唯一判定点）。红光只给 dayless / overdue：
 *  mark    不是排期卡（里程碑等）——淡色小菱点
 *  done    已完成
 *  dropped 已放弃，或处在终态 / 挂起分支里不算数——暗灰，不发光
 *  overdue 日 / 周 / 月超时（模块 14 / R128，governance.overdueLevels）——排到的周期已经过了、还没改排
 *  dayless 未排日（与规划页圆环、顶栏读数同一个判定 isDayUnscheduled；没落周又超时的块算超时不算未排日）
 *  day     已排 · 待执行 */
export function berryState(n,dayKey){
  if(!isSchedCard(n))return 'mark';
  if((n.progress||0)>=1)return 'done';
  if(n.abandoned||!isActive(n))return 'dropped';
  if(overdueLevels(n,timeOf(dayKey||today().d)).length)return 'overdue';
  if(isDayUnscheduled(n))return 'dayless';
  return 'day'}
export function berryGlows(state){return state==='dayless'||state==='overdue'}

/** 遍历一次（先父后子）：每个节点恰好是「一根枝」或「一颗果」。
 *  branches[i] = {node, berries:[{node,state}]}——枝与它枝头的果穗（子节点按原有先后；
 *                带下级的排期卡自己那颗排在最前，也就是果穗最靠里）
 *  cards = 排期卡总数（不含根；与顶栏读数同一个盘点 schedStats）
 *  berries = 果的总数（含里程碑等非排期卡的果；树高按它算） */
export function layoutTree(root,dayKey){
  var branches=[];
  (function walk(n){
    var kids=n.children||[],berries=[],sub=[];
    kids.forEach(function(k){
      if(k.children&&k.children.length)sub.push(k);           /* 有下级的子节点自己长枝 */
      else berries.push({node:k,state:berryState(k,dayKey)})});
    if(kids.length&&isSchedCard(n))berries.unshift({node:n,state:berryState(n,dayKey)});
    branches.push({node:n,berries:berries});
    sub.forEach(walk);
  })(root);
  return {branches:branches,cards:schedStats(root).total,
    berries:branches.reduce(function(a,b){return a+b.berries.length},0)}}

/** 果穗排布：第 i 颗在半径 c·√(i+0.5)、方位 i×137.5°（向日葵籽螺旋）。果心距约 1.8c；
 *  半径随 √n 长大——串的大小自然跟着任务数走。用 i+0.5 而不是 i：第 0 颗若落在正中，
 *  它和第 1 颗只隔 1 个系数，中心会比别处挤一倍。 */
export function bunchSlots(n,c){
  var out=[];
  for(var i=0;i<n;i++){var r=c*Math.sqrt(i+.5),a=i*GOLDEN;out.push({x:r*Math.cos(a),z:r*Math.sin(a)})}
  return out}
export function bunchRadius(n,c){return n?c*Math.sqrt(n-.5):0}

/** 螺旋系数与果距：都按树高等比（H=440 时果距 26、c≈14.7）。 */
export function bunchPitch(H){return H*0.0333}
export function bunchSpacing(H){return H*0.059}

/** 果的世界直径：约 0.62 个果距（读图距离下相邻的果不粘连），按工时略放大；
 *  灰果（已放弃 / 不算数）再小一号——它不发光、也不该抢眼 */
export function berrySize(spacing,hours,state){
  var k=Math.max(.78,Math.min(1.6,.8+.25*Math.sqrt((hours||2)/2)));
  return spacing*.62*k*(state==='dropped'?.72:1)}

/** 世界树高度：果越多树越高，封顶 900（再大就会挨到邻树）。
 *  440 是原来的固定高度；33·√n 是让果穗铺得开、互不压住的下限。 */
export function treeHeightFor(berries){
  return Math.min(900,Math.max(440,33*Math.sqrt(berries||0)))}

/** 木质蒙皮的径向段数：按枝的真实半径（骨架原生单位）定——主干约 19、主枝约 13、短枝约 10。
 *  库里原来按层级写死 10 / 8 / 7…，粗枝看着是明显的多边形。 */
export function ringSegments(r){
  return Math.max(8,Math.min(24,Math.round(8+60*(r||0))))}

/** 主干的根趾：条数、每条的方位与长度 / 粗细系数（mulberry32，同一个种子永远同一组）。
 *  只给走向与比例；落成几何在 demo/wood.js。 */
export function rootToes(seed,count){
  var rnd=mulberry32((seed|0)>>>0||1),out=[],n=count||5;
  for(var i=0;i<n;i++)out.push({az:i*Math.PI*2/n+(rnd()-.5)*.5,len:.85+rnd()*.3,r:.30+rnd()*.08});
  return out}
