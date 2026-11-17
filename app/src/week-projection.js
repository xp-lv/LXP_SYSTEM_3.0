/* ================= 周投影（叶子唯一排期主体） =================
   周规划、今日周树、世界卫星树共用这一份投影：
   - 只有叶子参与“属于哪一周”的判定，口径 = effTimeline(leaf).week；
   - 容器不单独入周，只为命中叶子重建祖先路径（虚壳，_real 指回真节点）；
   - 同一容器如果只有部分叶子命中，只挂命中的那部分，其它叶子留在它们自己的周；
   - 临时任务中“没有日也没有周”的叶子只在当前周进入日程池，绝不在每个当前/未来周重复出现。
   投影返回的节点是只读展示壳；所有写操作必须先 realOf(n) 回到真节点。 */
import {effTimeline} from './calendar.js';
import {suspendedBy} from './governance.js';

export function realOf(n){return n&&n._real?n._real:n}

function isLeafN(n){return !(n.children&&n.children.length)}

function matches(tl,ctx){
  if(tl.week&&tl.week===ctx.wkKey)return true;
  if(ctx.temp&&ctx.includePool&&!tl.day&&!tl.week)return true;
  return false;
}

function wrapLeaf(real,tl,parent,depth,ctx){
  const v={
    id:real.id,title:real.title,depth:depth,parent:parent,children:[],
    leaf:true,
    kind:real.kind||null,                      /* 卡型上屏：探针/增量（R92 型是一级视觉信息） */
    inc:real.inc||null,
    hours:real.hours!=null?real.hours:0,
    progress:real.progress||0,
    overdue:!!real.overdue,
    abandoned:false,
    lvl:ctx.temp?'temp':(real.lvl||'top'),
    order:real.order,
    wOrder:real.wOrder,
    checklist:real.checklist,
    assignW:tl.week||null,
    _real:real,_tl:tl
  };
  if(tl.day){
    if(tl.daySource==='makeup')v.makeup=tl.day;
    else v.assignD=tl.day;
  }
  return v;
}

function wrapContainer(real,kids,parent,depth,ctx){
  const v={
    id:real.id,title:real.title,depth:depth,parent:parent,children:kids,
    leaf:false,
    hours:real.hours!=null?real.hours:0,
    progress:real.progress||0,
    overdue:false,
    abandoned:false,
    lvl:ctx.temp?'temp':(real.lvl||'top'),
    order:real.order,
    wOrder:real.wOrder,
    checklist:real.checklist,
    _real:real,_tl:null
  };
  kids.forEach(function(k){k.parent=v});
  return v;
}

/* 自顶向下重建：只有至少一个叶子命中才保留容器，天然按真实兄弟顺序输出。
   探针例外（2026-11-06，R95 探针可排期）：探针自身 assignW 命中即作为排期单元入周
   ——整卡呈现（内部分解 Wood/子探针不上周画布，点卡开悬浮窗查看）；
   探针自身未命中时，其命中的子级（子探针/试探落日）仍按各自周照常投影。 */
function projectBranch(real,parent,depth,ctx){
  if(!real||real.abandoned)return null;
  if(suspendedBy(real))return null;      /* 挂起分支不进周画布（2026-11-17） */
  if(real.kind==='probe'){
    const tl=effTimeline(real);
    if(matches(tl,ctx))return wrapLeaf(real,tl,parent,depth,ctx);
  }
  if(isLeafN(real)){
    const tl=effTimeline(real);
    if(!matches(tl,ctx))return null;
    return wrapLeaf(real,tl,parent,depth,ctx);
  }
  const kids=[];
  (real.children||[]).forEach(function(c){
    const v=projectBranch(c,null,depth+1,ctx);
    if(v){v.parent=null;kids.push(v)}
  });
  if(!kids.length)return null;
  return wrapContainer(real,kids,parent,depth,ctx);
}

/* 单节点投影：周画布内新增子级时，立即生成可编辑的虚壳并挂到当前画布；
   真实归属仍由 effTimeline 决定（调用方负责让新叶子落进当前周）。 */
export function projectNode(real,parent,depth,ctx){
  return projectBranch(real,parent,depth,ctx);
}

function sortWeekOrder(list){
  list.sort(function(a,b){
    const ao=(a._real||a).wOrder,bo=(b._real||b).wOrder;
    if(ao==null&&bo==null)return 0;
    if(ao==null)return 1;
    if(bo==null)return -1;
    return ao-bo;
  });
}

function projectGoal(root,ctx,id){
  const kids=[];
  (root.children||[]).forEach(function(c){
    const v=projectBranch(c,null,2,ctx);
    if(v){v.parent=null;kids.push(v)}
  });
  if(!kids.length)return null;              /* 空枝不挂：目标组只为真实命中叶子存在 */
  sortWeekOrder(kids);
  const group={
    id:id,title:root.title,depth:1,parent:null,children:kids,
    leaf:false,lvl:'top',_group:true,_real:root,_virtualGroup:true
  };
  kids.forEach(function(k){k.parent=group;k._wkGroup=group});
  return group;
}

function countLeaves(v,acc){
  if(isLeafN(v)){acc.total++;if(!v._tl||(!v._tl.day&&!v._tl.week))acc.pool++}
  else (v.children||[]).forEach(function(c){countLeaves(c,acc)});
}

function projectTemps(temps,ctx,id,o){
  const list=[],acc={total:0,pool:0};
  (temps||[]).forEach(function(t){
    const v=projectBranch(t,null,2,Object.assign({},ctx,{temp:true}));
    if(v){v.parent=null;list.push(v);countLeaves(v,acc)}
  });
  if(!list.length)return null;
  const allPool=acc.pool>0&&acc.pool===acc.total;
  const group={
    id:id,
    title:allPool?(o.poolTitle||'日程池'):(o.tempTitle||'日程'),
    depth:1,parent:null,children:list,
    leaf:false,lvl:'temp',_group:true,_temp:true,_virtualGroup:true,
    _poolCount:acc.pool,_leafCount:acc.total
  };
  list.forEach(function(v){v.parent=group});
  return group;
}

/**
 * @param {Object} o
 * @param {Node[]} o.roots 真实目标树根
 * @param {Object[]} [o.temps] 全局临时任务
 * @param {string} o.wkKey 周键（周三日期串）
 * @param {boolean} [o.includePool] 当前周=true：未排期临时叶子进日程池
 * @param {string} [o.tempTitle] 临时组标题（默认「日程」）
 * @param {string} [o.poolTitle] 全是未排期叶子时的标题（默认「日程池」）
 * @param {string|number} [o.id] 虚拟根 id（3D hash/种子稳定性）
 * @returns {Object} 周虚拟根（_virtualRoot）
 */
export function projectWeek(o){
  o=o||{};
  const ctx={wkKey:o.wkKey,includePool:!!o.includePool,temp:false};
  const vroot={
    id:o.id!=null?o.id:-1,title:o.title||'本周',depth:0,parent:null,children:[],
    leaf:false,lvl:'virtual',_virtual:true,_virtualRoot:true,_weekKey:o.wkKey,
    _includePool:!!o.includePool
  };
  (o.roots||[]).forEach(function(root){
    /* 组 id 由真实树 id 派生：前一组变空时，后一组 3D 枝形不会因序号漂移而变形 */
    const g=projectGoal(root,ctx,-(100000+(root.id||0)));
    if(g){g.parent=vroot;vroot.children.push(g)}
  });
  const tg=projectTemps(o.temps,ctx,-999999,o);
  if(tg){tg.parent=vroot;vroot.children.push(tg)}
  return vroot;
}
