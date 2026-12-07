
import {data} from './state.js';
import {today,effTimeline,timeOf} from './calendar.js';
import {closedAncestor,suspendedBy,staleLevels} from './node-status.js';

/* 任务字段约定（叶节点原子字段，物候态由此推导，杜绝矛盾组合）：
   planned 已排期 / progress 完成二值 0|1 / effort 投入度 0..1（驱动青柿→黄柿的连续物候）
   overdue 逾期 / abandoned 放弃 */





/* ================= 节点 id 分配器（单口，演示数据与后续变更共用） =================
   多端同步：每个客户端都从同一份存档续号会撞 id（两端各建一个任务分到同一个号，
   合并时被当成同一个任务而丢失）。浏览器每次启动随机一个 16bit 段：
   id = 段 × 2^37 + 段内序号，仍 ≤ 2^53（JSON 数值安全）。
   Node 单测不设段（salt=0），保持从 1 递增的原有行为。 */
const ID_BASE=137438953472;        /* 2^37 */
let _uid=1,_idSalt=0;             /* D1 已定：起始 1，避免 falsy 陷阱 */
export function setIdSalt(salt){
  const n=+salt|0;
  _idSalt=(n>0&&n<65536)?n:0;
  _uid=1;
}
export function allocId(){return _idSalt*ID_BASE+_uid++}
/* 持久化载入后回播既有 id，防重启后重新分配撞旧档（只回播本段） */
export function seedIds(id){
  if(id==null)return;
  const base=_idSalt*ID_BASE;
  if(id>=base&&id<base+ID_BASE){
    const seq=id-base+1;
    if(seq>_uid)_uid=seq;
  }
}
export function maxIdOf(root){var m=0;
  (function w(n){if(n.id>m)m=n.id;n.children.forEach(w)})(root);return m}

/* ================= 自底向上聚合：工时桶/完成率/告警态/物候键 =================
   任何数据变更后必须重跑（mutations.refresh 收口调用） */
export function derive(n,dayKey,t){
  dayKey=dayKey||today().d;
  t=t||timeOf(dayKey);                            /* 日 / 周 / 月三级"现在"（模块 14） */
  const B={done:0,overdue:0,assigned:0,floating:0};
  if(n.leaf){
    n._stage=null;
    const ab=!!n.abandoned;
    const done=n.progress>=1;
    const doneH=n.hours*(done?1:0);
    /* "算不算数"与查询层 / 周投影是同一个口径（node-status）。此前这里对 closed 和
       suspendedAt 毫无概念：放弃关闭的分支照样被算成浮动负载、照样亮红光；
       挂起分支里过了期的叶子照样算逾期。 */
    const closed=!!closedAncestor(n);          /* 自身或祖先已关闭（终态） */
    const susp=!closed&&!!suspendedBy(n);      /* 在挂起分支里：工时照计，但不催办 */
    if(closed&&!done){
      /* 终态分支里没做完的叶子不再是待办：不进任何桶、不计入工时合计、不亮红光。
         已经做完的叶子仍然计入"已完成"——那是已经发生的工作。 */
      n.H=0;n.leafCount=1;n.redCount=0;
    }else{
      B.done+=doneH;
      /* 超时按三级派生（模块 14 / R128：日超时 / 周超时 / 月超时，核心在 node-status.staleLevels，
         与界面标记同一份）；overdue 标志仅作历史事实。放弃任务不计超时（R16 四桶约束：不新增 abandoned 桶）。
         已完成、已放弃、挂起的都不计（R128：日超时 = 有效日已过期 ∧ 未完成）。staleLevels 只看时间线，
         完成态由调用方判（另一个调用方是 governance.overdueLevels）——2026-12-06 补上「未完成」：
         12-01 换成 staleLevels 时把原先 isOverdue 自带的这一条丢了，已完成的叶子照样算一次超时，
         分支角标「超时 N」和顶栏「过期 N」都跟着多算（用户：实用功能优化 17 个超时，其实都做完了） */
      const over=!ab&&!done&&!susp&&staleLevels(effTimeline(n),t).length>0;
      if(over)B.overdue+=n.hours-doneH;
      else if(ab)B.assigned+=n.hours-doneH;
      else if(!n.assignD&&!n.assignW&&!n.assignM)B.floating+=n.hours-doneH;
      else B.assigned+=n.hours-doneH;
      n.H=n.hours;n.leafCount=1;n.redCount=over?1:0;
    }
    if(done&&!n.completedAt)n.completedAt=Date.now();   /* R28：完成时间戳 */
  }else{
    n.children.forEach(function(c){derive(c,dayKey,t)});
    n.H=n.children.reduce((s,c)=>s+c.H,0);
    for(const k in B)B[k]=n.children.reduce((s,c)=>s+c.buckets[k],0);
    n.leafCount=n.children.reduce((s,c)=>s+c.leafCount,0);
    n.redCount=n.children.reduce((s,c)=>s+c.redCount,0)}
  n.buckets=B;n.pct=n.H>0?B.done/n.H:0;          // 空枝（H=0）防护：NaN% → 0%
  n.agg=B.overdue>0?'overdue':B.floating>0?'floating':n.pct>=1?'done':'assigned';
}

/* ================= 全芽态树（真实使用起点：所有任务未排期） ================= */
export function makeBareTree(title,topics){
  const root={id:allocId(),title:title,depth:0,parent:null,children:[],lvl:'top'};
  // topics: [{name, subs:['子项1','子项2']}];
  for(const tp of topics||[]){
    const b={id:allocId(),title:tp.name,depth:1,parent:root,children:[],lvl:'top'};
    root.children.push(b);
    for(const sub of tp.subs||[]){
      const n2={id:allocId(),title:sub,depth:2,parent:b,children:[],lvl:'top'};
      b.children.push(n2);
      // 每个二级下 2-3 个叶任务（全部未排期芽态）
      const leafCount=2+Math.floor(Math.random()*2);
      for(let li=1;li<=leafCount;li++){
        n2.children.push({id:allocId(),title:sub+'·任务'+li,depth:3,
          parent:n2,children:[],leaf:true,
          progress:0,overdue:false,
          hours:2+Math.round(Math.random()*6),lvl:'top'});
      }
    }
  }
  derive(root);
  return {root,taskLevels:4};
}
/* ================= 主干树（只有主目标+顶层分支，全部顶级目标域） ================= */
export function makeTopTree(title,branches){  /* id 一律走全局 allocId（机制：单口分配） */
  const root={id:allocId(),title:title,depth:0,parent:null,children:[],lvl:'top'};
  for(const b of branches||[]){
    root.children.push({id:allocId(),title:b,depth:1,parent:root,children:[],leaf:true,
      progress:0,overdue:false,hours:2,lvl:'top'});
  }
  derive(root);
  return {root,taskLevels:2};
}
/* ================= 节点查找工具 ================= */
export function byTitle(t){let r;(function w(n){if(!r&&n.title===t)r=n;n.children.forEach(w)})(data.root);return r}
export function byId(id){let r;(function w(n){if(n.id===id)r=n;n.children.forEach(w)})(data.root);return r}
export function pathTo(n){const p=[];for(let x=n;x;x=x.parent)p.unshift(x);return p}
