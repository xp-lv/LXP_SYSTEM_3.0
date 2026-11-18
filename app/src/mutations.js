import {data,state} from './state.js';
import {derive,allocId} from './data.js';
import {store} from './store.js';


import {weekKeyOf,effTimeline} from './calendar.js';
import {effLock,lockDesc,activeProbeCount,appendEvent,appendGoalVersion,
        wouldCycle,isProbe,isSched,isBranch,nearestGov,canType,probeUnsettled,effZone,
        completionBlockers,lockedBy,extWaitLocked,underT4} from './governance.js';
import {treeOf} from './queries.js';
import {guardWrite,unsettledProbes} from './write-pipeline.js';
let renderHook=null;
/* 渲染经注册回调（07.3：变更服务不直连渲染模块）；main 装配时注入 rebuild */
export function onRender(fn){renderHook=fn}
function render(){try{renderHook&&renderHook()}catch(e){console.warn('[mutations] render',e)}}
/* 周/月规划页的 3D canvas 是隐藏的：期间只标记脏，不重建 3D；
   回到世界/今日时由 views.js 调 renderIfDirty() 补一次。 */
var _renderDirty=false;
export function renderIfDirty(){
  if(!_renderDirty)return;
  _renderDirty=false;
  render();
}
/* world 依赖惰性化：undo 回放的切树仅浏览器运行期需要（node 单测无 three） */
var _world=null;function worldLazy(){if(!_world)try{_world=worldRef()}catch(e){}return _world}
var worldRef=function(){return null};
export function setWorldRef(fn){worldRef=fn}

/* ================= 统一变更管线（R98，12.12 ✅N） =================
   手工插桩废止：锁/型门槛/卡型/终态只读/不变量全部经 write-pipeline 的
   validators 链单点判定；本模块只负责：声明 ctx → 原子执行（pushUndo 单点）
   → post-derives（refresh 收口）。名额/预算（R86/R87）与治理门槛
  （R102/R103）因需跨节点聚合并给出对象级错误信息，在对应原语内执行。 */
function viaPipeline(ctx){
  guardWrite(ctx);
}
/* 探针滑移计数（M3 投入计量 v1 简化：有效日每变一次记一 roll） */
function bumpRolls(n){
  n.probe=n.probe||{question:n.title,stopCond:''};
  n.probe.rolls=(n.probe.rolls||0)+1;
}
/* 治理原语只作用于当前活动树（与 addSubtask 的守卫同源） */
function assertActiveTree(n){
  if(!n||treeOf(n)!==data.root)throw new Error('该操作只作用于当前树');
}

/* ================= 任务树变更服务（唯一收口） =================
   任何数据修改必须经由此模块：变更 → derive 重算聚合 → layout 重排 → rebuild 重建场景。
   这样 buckets/pct/agg/pos/标签/物候/统计条永远一致，未来加撤销栈/持久化也只动这里。

   节点字段约定见 data.js 顶部注释：leaf 节点持 planned/progress/overdue/abandoned，
   中间节点全部派生（H/buckets/pct/agg/leafCount/redCount）。 */

/* ================= 规则引擎（纯函数从 rules.js 导入） ================= */
import {assertInvariant,snapNode,reviveNode,createUndoStack} from './rules.js';
export {assertInvariant};

const undoStack=createUndoStack(50);
/* 树作用域解析器：world 在启动时注册，用于校验快照所属树仍种植在世界中
   （多树 undo 硬约束——跨树快照不得覆写他树，见功能说明 §3.7） */
var treeResolver=null;
export function setTreeResolver(fn){treeResolver=fn}
function cloneTemp(t){
  const o={};
  for(const k in t)if(k!=='parent'&&k!=='children')o[k]=t[k];
  o.children=(t.children||[]).map(cloneTemp);
  return o;
}
function linkTempParents(list,parent){
  (list||[]).forEach(function(t){
    t.parent=parent||null;
    linkTempParents(t.children,t);
  });
}
function tempsClone(){return (data.temps||[]).map(cloneTemp)}
/* 虚拟根判定：今日页用 _virtual，周规划页用 _virtualRoot——两者都不是真树，
   快照不得带树（否则 treeResolver 判废、temp 增删无法撤销） */
function isVirtualRoot(){
  return !!(data.root&&(data.root._virtual||data.root._virtualRoot));
}
function pushUndo(){
  if(!data.root)return;
  if(isVirtualRoot()){
    undoStack.push({tree:null,snap:null,temps:tempsClone()});return}
  undoStack.push({tree:data.root,snap:snapNode(data.root),temps:tempsClone(),
    /* J-3：治理动作一步 undo——树根事件流/版本日志随快照走 */
    rootExtras:{goalVersions:(data.root.goalVersions||[]).map(o=>Object.assign({},o)),
                events:(data.root.events||[]).map(o=>Object.assign({},o))}});
}
/* 显式快照入口：组合操作（如换月=删子树+落月）在改动前调一次，避免双份快照 */
export function snapshot(){pushUndo()}
function applySnap(entry){
  if(!entry)return false;
  if(entry.tree){
    if(treeResolver&&!treeResolver(entry.tree))return false;  // 树已不在世界中：快照作废
    if(entry.tree!==data.root){
      const sw=worldLazy()&&worldLazy().activateTreeByRef;   /* 回放自动切回所属树 */
      if(sw)sw(entry.tree);
    }
    const revived=reviveNode(entry.snap);
    const root=entry.tree;
    // 复制原子字段到现有 root 对象（保留引用，3D 模块仍指向它）
    ['id','title','leaf','hours','lvl','planned','progress','overdue','abandoned','completedAt',
     'assignM','assignW','assignD','makeup','order','wOrder','checklist',
     'kind','gov','frozen','contract','lock','zone','inc','probe','dependsOn','extWait','extWaitState','due','closed','closeNote',
     'extWaitAt','extWaitDue','suspendedAt']
      .forEach(k=>root[k]=revived[k]);
    root.children=revived.children;
    if(entry.rootExtras){   /* 治理事件流/版本日志整体回放 */
      root.goalVersions=entry.rootExtras.goalVersions.map(o=>Object.assign({},o));
      root.events=entry.rootExtras.events.map(o=>Object.assign({},o));
    }
    // 重建 depth 与 parent（快照不含派生字段）
    (function fixDepth(n,d){
      n.depth=d;
      n.children.forEach(c=>{c.parent=n;fixDepth(c,d+1)});
    })(root,0);
  }
  if(entry.temps!==undefined){
    data.temps=entry.temps.map(cloneTemp);
    linkTempParents(data.temps,null);
  }
  return true;
}
export function undo(){
  if(!undoStack.canUndo||!data.root)return false;
  const vir=isVirtualRoot();
  const current={tree:vir?null:data.root,snap:vir?null:snapNode(data.root),temps:tempsClone()};
  let prev=undoStack.undo(current);
  while(prev&&!applySnap(prev))prev=undoStack.undo(current);   // 跳过已作废快照
  if(prev){refresh();return true}
  return false;
}
export function redo(){
  if(!undoStack.canRedo||!data.root)return false;
  const vir=isVirtualRoot();
  const current={tree:vir?null:data.root,snap:vir?null:snapNode(data.root),temps:tempsClone()};
  let next=undoStack.redo(current);
  while(next&&!applySnap(next))next=undoStack.redo(current);
  if(next){refresh();return true}
  return false;
}

/* 临时任务写口（G1：此前 today 直改字段绕过本模块） */
function findTemp(list,id){
  for(const t of list||[]){
    if(t.id===id)return t;
    const c=findTemp(t.children,id);
    if(c)return c;
  }
  return null;
}
export function updateTemp(id,patch){
  const t=findTemp(data.temps,id);
  if(!t)return null;
  Object.assign(t,patch||{});
  if(t.progress!==undefined){
    t.progress=t.progress>=1?1:0;
    if(t.progress===1){if(!t.completedAt)t.completedAt=Date.now()}   /* R28：完成盖戳 */
    else t.completedAt=null;                                        /* 撤回清戳（防旧戳误判） */
  }
  touch();
  return t;
}
/* 临时任务增删（交互优化：入 undo 栈 R34——此前直接 push/splice 不可撤销） */
export function addTemp(fields){
  pushUndo();
  data.temps=data.temps||[];
  const f=fields||{};
  const t={id:allocId(),title:f.title||'临时任务',hours:+f.hours||0,lvl:'temp',
    assignD:f.assignD||null,assignW:f.assignW||null,progress:0,
    order:f.order!=null?f.order:null,
    parent:null,depth:0,children:[],leaf:true};
  data.temps.push(t);
  touch();
  return t;
}
export function removeTemp(id){
  function find(list){
    for(let i=0;i<(list||[]).length;i++){
      const t=list[i];
      if(t.id===id)return{list,i,t};
      const hit=find(t.children);
      if(hit)return hit;
    }
    return null;
  }
  const loc=find(data.temps);
  if(!loc)return false;
  pushUndo();
  loc.list.splice(loc.i,1);
  if(loc.t.parent&&loc.t.parent.children&&loc.t.parent.children.length===0)
    loc.t.parent.leaf=true;
  touch();
  return true;
}
export function refresh(){
  /* 今日页 data.root 是虚拟周树——真树必须同时派生，
     否则 completedAt/桶/pct 停更（R28 撤回判定失效的根因） */
  const w=worldLazy();
  if(w&&w.getTrees)w.getTrees().forEach(function(t){if(t!==data.root)derive(t)});
  if(!data.root){render();touch();return}    /* 空树引导态：无数据可派生 */
  derive(data.root);
  if(state.view==='plan'||state.view==='week'){
    _renderDirty=true;                       /* 隐藏的 3D 留到回世界/今日再重建 */
  }else{
    render();
    _renderDirty=false;
  }
  touch();
}
/* 数据变更广播（分配类原语不重建，也走这里）；
   持久化由 main.js 的 store.on('data') 订阅者执行——mutations 不依赖 world */
export function touch(){
  store.emit('data',data.root);
}

/* 在 parent 下新增子任务（叶子）。
   fields: {title, hours, planned, progress, overdue, abandoned}
   若 parent 原是叶子，会自动升级为容器节点（其自身进度字段退役，聚合改由子节点决定）。 */
/** 分配继承（2026-11-06）：分支/探针详情里新增的卡，自动继承已确定的月/周分配——
 *  分支详情更新（新增 Wood/增量），被分配到的月或周随之更新，无需重拖分支。
 *  ① 最近祖先自身带排期（探针落周/落日）→ 新卡跟随探针；
 *  ② 同父已排期兄弟全部一致 → 新卡跟随兄弟的周/月（混排则不继承）。
 *  已显式传入排期的不覆盖；临时任务（日程池）不参与。 */
function inheritAssignment(node,parent){
  if(node.assignW||node.assignD||node.assignM)return;
  if(node.lvl==='temp'||node.lvl==='virtual')return;
  for(var x=parent;x;x=x.parent){
    if(x.assignW){node.assignW=x.assignW;node.assignM=String(x.assignW).slice(0,7);return}
    if(x.assignM){node.assignM=x.assignM;return}
  }
  var sibs=(parent.children||[]).filter(function(c){
    return c!==node&&!c.abandoned&&!c.closed&&(c.assignW||c.assignM);
  });
  if(!sibs.length)return;
  var w0=sibs[0].assignW;
  if(w0&&sibs.every(function(c){return c.assignW===w0})){
    node.assignW=w0;node.assignM=String(w0).slice(0,7);return;
  }
  var m0=sibs[0].assignM;
  if(m0&&sibs.every(function(c){return c.assignM===m0}))node.assignM=m0;
}
export function addSubtask(parent,fields,opts){
  if(!parent)throw new Error('addSubtask: 缺少父节点');
  const isTemp=parent.lvl==='temp';
  if(!isTemp&&parent.parent===null&&parent!==data.root)throw new Error('addSubtask: 非法父节点');
  const f=fields||{};
  if(f.kind==='probe')throw new Error('探针卡请用「建探针卡」入口创建（名额与必填校验）');
  /* T4 探针只做探索（2026-11-06 拍板）：落定之后不再长卡——不长 Wood、不长尝试。
     唯一执行出口＝顶层画布上对 T4 分支点 ➜ 转化为 T1/T2/T3 子分支（R118 spawn）。
     T2 探索区的落定探针不受此限（落定即长 Wood，12.10 ✅K）。 */
  if(isProbe(parent)&&parent.probe&&parent.probe.settled&&underT4(parent))
    throw new Error('T4 探针只做探索——落定后不长 Wood：回顶层画布对本分支点 ➜ 转化为 T1/T2/T3 执行分支');
  if(!isTemp)viaPipeline({action:'createChild',actionLabel:'建子任务',node:parent,
    child:{kind:(f.kind||'task')},opts});
  if(!(opts&&opts.noUndo))pushUndo();   /* 批量原语（部件刀清单等）外部打一次快照，这里跳过 */
  /* R2 顶层深度封顶属顶层结构域——探针子树（尝试动作）与 T2 两区子树（治理容器）
   *  均为系统结构，不在此域（12.10 ✅K / 两区契约） */
  if(!isTemp&&!isProbe(parent)&&!effZone(parent))assertInvariant(parent,{lvl:f.lvl||parent.lvl||'top'});
  parent.children=parent.children||[];
  const kids=parent.children;
  /* 已完成节点新增“未完成”子任务：重开父节点，并清掉落日/补点。
     否则新子任务会继承父节点以前的过去日期，被误判为逾期（感叹号）。 */
  const wasDone=(parent.progress||0)>=1||
    (parent.pct!=null&&parent.pct>=1)||
    (kids.length>0&&kids.every(function(c){return (c.progress||0)>=1}));
  if(wasDone&&!(f.progress>=1)){
    parent.progress=0;
    parent.completedAt=null;
    parent.overdue=false;
    delete parent.assignD;
    delete parent.makeup;
  }
  const node={
    id:allocId(),
    title:f.title||('新任务'+(parent.children.length+1)),
    depth:(parent.depth||0)+1,
    parent,
    children:[],
    leaf:true,
    progress:f.progress>=1?1:0,
    hours:Math.max(0.5,+f.hours||2),
    overdue:!!f.overdue,
    wlane:f.wlane||null,                            /* 探针下 Wood 巷道：'try'=探索期 / 'exec'=落定后执行 */
    goalRef:f.goalRef||null,                        /* T3：本 Wood 卡归属的目标版本（branch.goalTree.goals[id]） */
    lvl:f.lvl||(isTemp?'temp':parent.lvl)||'top'   // 临时任务子级仍是 temp
  };
  if(parent.leaf){                       // 叶 → 容器：退役自身物候字段
    parent.leaf=false;
    delete parent.ph;
  }
  parent.children.push(node);
  if(!isTemp&&!(f.assignW||f.assignD||f.assignM))inheritAssignment(node,parent);
  refresh();
  return node;
}

/* 新增顶级目标分支（挂在根下） */
export function addTopBranch(fields){
  return addSubtask(data.root,fields);
}

/* 修改叶节点任务字段（排期/进度/逾期/放弃），随后统一刷新派生数据 */
export function updateTask(node,patch,opts){
  if(!node||!node.leaf)throw new Error('updateTask: 仅叶节点可直接修改');
  const p=patch||{};
  /* R62/R63：封锁区排期变更（含补点/解除）拒绝；探针投入放行 */
  if(p.assignM!==undefined||p.assignW!==undefined||p.assignD!==undefined||p.makeup!==undefined)
    viaPipeline({action:'schedule',actionLabel:'排期变更',node,patch:p,opts});
  const wasDay=effTimeline(node).day;   /* 探针滑移计数（M3 投入计量） */
  pushUndo();
  assertInvariant(node,patch);
  Object.assign(node,p);
  if(isProbe(node)){
    const nowDay=effTimeline(node).day;
    if(wasDay&&nowDay&&wasDay!==nowDay)bumpRolls(node);
  }
  if(node.progress!==undefined){
    node.progress=node.progress>=1?1:0;
    if(node.progress===1){if(!node.completedAt)node.completedAt=Date.now()}   /* R28：完成盖戳 */
    else node.completedAt=null;                                             /* 撤回清戳（防旧戳误判） */
  }
  refresh();
  return node;
}

/* 任意节点改名（规划页双击重命名） */
export function renameNode(node,title){
  if(!node||!title)return;
  pushUndo();
  node.title=title;
  refresh();
}

/* 批量补点（今日页「全部补到今天」）：一次快照 + 统一刷新；
   树任务与临时任务都走这里（临时任务不需要 derive，但统一 touch 持久化）。 */
export function bulkMakeup(items,dayKey,opts){
  const list=(items||[]).filter(Boolean);
  if(!list.length)return 0;
  list.forEach(function(n){viaPipeline({action:'makeup',actionLabel:'补点',node:n,opts})});
  pushUndo();
  list.forEach(function(n){
    if(isProbe(n)){const d=effTimeline(n).day;if(d&&d!==dayKey)bumpRolls(n)}
    n.makeup=dayKey||null});
  refresh();
  return list.length;
}

/* 批量标记逾期（今日页进入时推导：落日已过且未完成） */
export function bulkOverdue(nodes){
  if(!nodes||!nodes.length)return;
  nodes.forEach(function(n){n.overdue=true});
  refresh();
}

/* 同级排序：只移动 node 在 parent.children 中的位置，不改父级/层级/分配。
   before=null 表示移到末尾；after=true 表示插到 before 之后。 */
export function reorderSibling(node,before,after){
  if(!node||!node.parent)return false;
  const parent=node.parent;
  const arr=parent.children||[];
  const from=arr.indexOf(node);
  if(from<0)return false;
  if(before&&before.parent!==parent)return false;
  let to=before?arr.indexOf(before):arr.length;
  if(to<0)return false;
  if(after)to++;
  if(to>arr.length)to=arr.length;
  if(to===from||to===from+1)return false;   /* 落回原位：不产生撤销/持久化 */
  pushUndo();
  arr.splice(from,1);
  if(to>from)to--;
  arr.splice(to,0,node);
  refresh();
  return true;
}

/* 删除节点及其子树 */
export function removeNode(node){
  if(!node||!node.parent)throw new Error('removeNode: 不能删除根节点');
  pushUndo();
  const gone={};
  (function w(n){gone[n.id]=1;n.children.forEach(w)})(node);   /* R69：清理被删子树的依赖边 */
  const i=node.parent.children.indexOf(node);
  if(i>=0)node.parent.children.splice(i,1);
  if(node.parent.children.length===0){   // 父变回叶子：恢复默认物候字段
    node.parent.leaf=true;
    node.parent.progress=0;
  }
  (function clean(n){
    if(n.dependsOn){
      n.dependsOn=n.dependsOn.filter(id=>!gone[id]);
      if(!n.dependsOn.length)n.dependsOn=null;
    }
    n.children.forEach(clean);
  })(treeOf(node));
  refresh();
}

/* ================= 日历分配原语 ================= */
/** T4 探索完成 → 本分支原地回转型（2026-11-06 拍板：替代 spawn 子分支）：
 *  ① 吸收已有执行子分支（T1/T2/T3）的内容后移除该子分支节点；
 *  ② 本分支改型 gov.type=type，记 retypedFrom='T4'（徽标显示 T4→T1）；
 *  ③ 解除键入常态自锁（回转型后可直接分解/配月）；
 *  ④ 记 retype 事件（T4→type）。 */
export function convertT4(t4,type,res){
  if(!t4||!t4.parent)throw new Error('convertT4: 非法 T4 分支');
  assertActiveTree(t4);
  if(!t4.gov||t4.gov.type!=='T4')throw new Error('convertT4: 仅 T4 分支可回转型');
  if(type!=='T1'&&type!=='T2'&&type!=='T3')throw new Error('convertT4: 型须为 T1/T2/T3');
  const r=res||{};
  pushUndo();
  /* ① 吸收 spawn 执行子分支的内容（子树整体并入本体，再移除子分支节点） */
  (t4.children||[]).slice().forEach(function(c){
    if(c.zone||!c.gov||!c.gov.type)return;      /* 双域容器保留；只并执行子分支 */
    (c.children||[]).forEach(function(k){
      k.parent=t4;
      (function fixDepth(x,d){x.depth=d;(x.children||[]).forEach(function(y){fixDepth(y,d+1)})})(k,(t4.depth||0)+1);
      t4.children.push(k);
    });
    const i=t4.children.indexOf(c);
    if(i>=0)t4.children.splice(i,1);
  });
  /* ② 原地回转型（记来源型：徽标显示 T4→T1） */
  t4.gov={type:type,typedAt:Date.now(),
    goal:(r.goal||t4.gov.goal||[0,0,0]).slice(),
    method:(r.method||t4.gov.method||[0,0,0]).slice(),
    unknowns:(t4.gov.unknowns||[]).slice(),due:false,retypedFrom:'T4'};
  /* ③ T4 常态自锁解除（回转型后可正常分解与配月） */
  t4.lock=null;
  if(!(t4.children&&t4.children.length))t4.leaf=true;
  appendEvent(treeOf(t4),{type:'retype',node:t4,note:'T4→'+type+'（探索完成回转型）'});
  refresh();
  return t4;
}

/** 探针＝WOOD 分解包（2026-11-06）：分配探针时，其内部所有 Wood（含子探针之下的，递归）
 *  一并继承同一分配——已自带排期（assignD/assignW）的 Wood 保留自身排期不被覆盖；
 *  子探针本身不跟随（它有自己的排期与生命周期，仅其内部的 Wood 跟随）。
 *  @param level 'w'|'d' @returns {number} 跟随分配的内部 Wood 数 */
export function assignProbePackage(probe,level,key,opts){
  var moved=0;
  (function w(n){
    (n.children||[]).forEach(function(c){
      if(c.abandoned||c.closed)return;
      if(c.kind!=='probe'){
        var busy=c.assignD||(level==='w'&&c.assignW)||(level==='m'&&c.assignM);
        if(!busy){
          try{assignPeriod(c,level,key,{noUndo:true});moved++}catch(e){}
        }
      }
      w(c);
    });
  })(probe||{children:[]});
  return moved;
}
export function assignPeriod(node,level,key,opts){
  const o=opts||{};
  viaPipeline({action:'schedule',actionLabel:'排期',node,opts:o});
  const wasDay=effTimeline(node).day;       /* 探针滑移计数（M3 投入计量） */
  if(!o.noUndo)pushUndo();
  var frozenM=node.lvl==='month'&&node.assignM&&level!=='m';
  var prevM=node.assignM;
  if(level==='m')node.assignM=key;
  else if(level==='w'){node.assignW=key;node.assignM=key.slice(0,7)}
  else if(level==='d'){node.assignD=key;
    node.assignW=weekKeyOf(new Date(key.replace(/-/g,'/')));
    node.assignM=node.assignW.slice(0,7)}
  if(frozenM&&node.assignM!==prevM)node.assignM=prevM;
  if(isProbe(node)){
    const nd=effTimeline(node).day;
    if(wasDay&&nd&&wasDay!==nd)bumpRolls(node);
  }
  /* 排期变化影响枝形阶段/物候/果实显隐 → 走完整刷新链 */
  refresh();
}
export function unassignPeriod(node,level,opts){
  viaPipeline({action:'unassign',actionLabel:'解除排期',node,opts});
  pushUndo();
  if(level==='m'){node.assignM=null;node.assignW=null;node.assignD=null}
  else if(level==='w'){node.assignW=null;node.assignD=null;node.makeup=null}
  else if(level==='d')node.assignD=null;
  refresh();
}
/* 移出该月：顶层任务及其月度子孙解除月/周/日分配（节点保留，重新拖入可再规划）。
   收口原语——此前月卡×/月详情删除直接改字段，持久化与 3D 世界都不更新。 */
export function unassignFromMonthDeep(node,mk){
  if(!node)return;
  pushUndo();
  node.assignM=null;node.assignW=null;node.assignD=null;
  (function w(n){n.children.forEach(function(c){
    if(c.lvl==='month'&&(mk==null||c.assignM===mk)){
      c.assignM=null;c.assignW=null;c.assignD=null;c.makeup=null;  /* R7 已定 */
    }
    if(c.children.length)w(c);
  })})(node);
  refresh();
}

/* ================= 方法论治理原语（模块 12 一期；R59–R76） =================
   全部走 pushUndo/refresh 收口——一次治理动作 = 一步 undo（含事件流/版本日志）。 */

/** 分支定型（R60）：两问六勾选（组合判型，允许人工改判）+ 分支契约 + retype 事件。
 *  定型对象：一级分支（含未分解空壳——管线"建分支→定型→配月后 Wood"）或更深容器。
 *  封锁策略：T4 自动挂常态自锁（禁建结构，探针例外）；T2 **不**自动锁——
 *  下游封锁挂在"方法区子分支"上（先建方法区/已清楚区子分支，再对方法区🔒封锁），
 *  若锁在 T2 分支本身，两个子区都建不出来（两段式死锁）。 */
export function setGov(branch,res,opts){
  if(!canType(branch))
    throw new Error('定型只作用于分支：一级分支（可为空壳）或更深的容器（树根/叶任务/探针不可，R59）');
  assertActiveTree(branch);
  const r=res||{};
  if(!r.type)throw new Error('缺少型别');
  if(!(opts&&opts.noUndo))pushUndo();   /* 组合原语（建分支+定型一步）外部打一次快照 */
  const from=(branch.gov&&branch.gov.type)||'未定型';
  const prevType=from;
  branch.gov={type:r.type,typedAt:Date.now(),
    goal:(r.goal||[0,0,0]).slice(),method:(r.method||[0,0,0]).slice(),
    unknowns:(r.unknowns||[]).slice(),due:false};
  /* 契约：表单带回则覆写；未带回（改型未动契约）保留原值 */
  if(r.contract&&r.contract.end)
    branch.contract={end:r.contract.end,due:r.contract.due||null,
      nonGoals:(r.contract.nonGoals||[]).slice()};
  if(r.type==='T4'){
    _ensureT4Domains(branch);       /* T4 双域（2026-11-06）：方法域/目标域自动创建 */
  }
  /* ——T2 结构契约（拍板 2026-11-05）：定型即生出探索区/执行区—— */
  if(r.type==='T2'){
    ensureZones(branch);          /* 两区自动创建；探索区自动挂下游锁 */
  }else if(prevType==='T2'){
    unlockZones(branch);          /* 改型离开 T2：探索区解锁（区保留为历史结构） */
  }
  appendEvent(treeOf(branch),{type:'retype',node:branch,note:from+'→'+r.type});  /* R99：先写状态再记事件 */
  refresh();
  return branch;
}
/** 已知未知清单（T2/T4 探针种子）单独编辑：只改 gov.unknowns，不动型别/判型证据/定型时间。
 *  列表项去空白、去重、截断到 20 条；一次编辑 = 一步 undo。 */
export function setUnknowns(branch,list,opts){
  if(!branch||!branch.gov)throw new Error('先定型再填已知未知');
  if(branch.gov.type!=='T2'&&branch.gov.type!=='T4')
    throw new Error('只有 T2/T4 分支需要已知未知清单');
  assertActiveTree(branch);
  if(!(opts&&opts.noUndo))pushUndo();
  var seen={},out=[];
  (list||[]).forEach(function(s){
    var v=String(s==null?'':s).trim();
    if(!v||seen[v])return;
    seen[v]=1;out.push(v);
  });
  branch.gov.unknowns=out.slice(0,20);
  refresh();
  return branch;
}
/** T2 两区保障：探索区（挂锁，只许探针）+ 执行区（不锁，只许 Wood 交付卡）。
 *  幂等：已存在同名区不重复创建。 */
function ensureZones(branch){
  const has={};
  branch.children.forEach(function(c){if(c.zone)has[c.zone]=c});
  if(!has.explore){
    const z={id:allocId(),title:'探索区',depth:(branch.depth||0)+1,parent:branch,
      children:[],leaf:true,lvl:branch.lvl||'top',zone:'explore'};
    z.lock={scope:'down',mode:'transient',reason:'方法区未冻结（R62：探针全部落定→冻结→解锁）'};
    branch.children.unshift(z);branch.leaf=false;
  }
  if(!has.execute){
    const z={id:allocId(),title:'执行区',depth:(branch.depth||0)+1,parent:branch,
      children:[],leaf:true,lvl:branch.lvl||'top',zone:'execute'};
    branch.children.push(z);branch.leaf=false;
  }
}
/** 离开 T2（改型）：解除探索区锁（区保留为历史，冻结路径经由 freezeMethod）。 */
function unlockZones(branch){
  branch.children.forEach(function(c){if(c.zone==='explore')c.lock=null});
}

/* —— T4 双域（2026-11-06）：方法探针域/目标探针域自动创建，遗留散探针按 buy 归域 —— */
const T4_ZONE_TITLES={method:'方法探针',goal:'目标探针'};
function _ensureT4Domains(branch){
  const has={method:null,goal:null};
  branch.children.forEach(function(c){
    if(c.zone==='method')has.method=c;
    if(c.zone==='goal')has.goal=c;
  });
  if(!has.method){
    has.method={id:allocId(),title:T4_ZONE_TITLES.method,depth:(branch.depth||0)+1,parent:branch,
      children:[],leaf:true,lvl:branch.lvl||'top',zone:'method'};
    branch.children.unshift(has.method);branch.leaf=false;delete branch.ph;
  }
  if(!has.goal){
    has.goal={id:allocId(),title:T4_ZONE_TITLES.goal,depth:(branch.depth||0)+1,parent:branch,
      children:[],leaf:true,lvl:branch.lvl||'top',zone:'goal'};
    const mi=branch.children.indexOf(has.method);
    branch.children.splice(mi+1,0,has.goal);branch.leaf=false;
  }
  /* 遗留散探针归域：buy=method→方法探针域 / buy=goal→目标探针域 */
  branch.children.slice().forEach(function(c){
    if(c.kind==='probe'&&c.probe){
      const target=c.probe.buy==='goal'?has.goal:has.method;
      if(c.parent!==target){
        branch.children.splice(branch.children.indexOf(c),1);
        target.children.push(c);
        c.parent=target;c.depth=target.depth+1;
      }
    }
  });
  return branch;
}
/** 域标题规范化：方法域→方法探针、目标域→目标探针（老档惰性改名）。 */
function _normalizeT4ZoneTitles(branch){
  let changed=false;
  (branch.children||[]).forEach(function(c){
    if(c.zone&&T4_ZONE_TITLES[c.zone]&&c.title!==T4_ZONE_TITLES[c.zone]){
      c.title=T4_ZONE_TITLES[c.zone];changed=true;
    }
  });
  return changed;
}
/** 幂等保障（旧 T4 分支首次选中时惰性迁移）：已有双域则原样返回（标题规范化仍生效）。 */
export function ensureT4Domains(branch){
  if(!branch)return branch;
  const hasZone=branch.children.some(function(c){return c.zone==='method'||c.zone==='goal'});
  const renamed=_normalizeT4ZoneTitles(branch);
  if(hasZone&&!renamed)return branch;
  pushUndo();
  _ensureT4Domains(branch);
  refresh();
  return branch;
}

/** 显式设/清封锁（分支菜单；T2 锁下游 / T4 锁自身，R65 命名与排期层 frozenM 无关）。 */
export function setLock(branch,lock){
  if(!branch||!branch.parent)throw new Error('封锁只作用于分支');
  assertActiveTree(branch);
  pushUndo();
  branch.lock=lock?{scope:lock.scope,mode:lock.mode,reason:lock.reason||null}:null;
  refresh();
  return branch;
}

/** 方法冻结（R64）：frozen 时间戳 + freeze 事件 → 该分支封锁即时失效（下游解锁为派生）。 */
/** 方法冻结（R64·两区）：冻结落在探索区（锁的持有者，zoneFrozen 据此派生）；
 *  在 T2 分支上调用时自动转发到其探索区。R102 门槛经 freezeMethodChecked。 */
export function freezeMethod(branch){
  if(!branch||!branch.parent)throw new Error('冻结只作用于分支');
  assertActiveTree(branch);
  var target=branch;
  if(!branch.zone){
    var ex=branch.children.find(function(c){return c.zone==='explore'});
    if(ex)target=ex;                 /* T2 分支调用 → 转发探索区 */
  }
  if(target.frozen)return target;
  pushUndo();
  target.frozen=Date.now();
  appendEvent(treeOf(target),{type:'freeze',node:target,
    note:target.title+' 方法冻结（下游解锁）'});
  refresh();
  return target;
}

/** 建探针卡（R66/R67）：问题与放弃条件必填；每分支一个未落定名额；
 *  封锁分支唯一树上例外；hours=投入上限（≥0.5h 沿用）。 */
export function addProbe(parent,fields){
  if(!parent)throw new Error('addProbe: 缺少父分支');
  if(parent.lvl!=='temp')assertActiveTree(parent);
  const f=fields||{};
  if(!f.question||!String(f.question).trim())
    throw new Error('探针卡：问题必填（学习目标写法，不写指标）');
  if(!f.stopCond||!String(f.stopCond).trim())
    throw new Error('探针卡：放弃条件必填（探针不带放弃条件 = 1 号反模式）');
  if(parent.lvl!=='temp')
    viaPipeline({action:'createChild',actionLabel:'建探针卡',node:parent,child:{kind:'probe'},opts:{}});
  /* ~~R86 名额硬拦~~（2026-11-05 移除）：入口即约束——探针树自然由人管理，
     不再限制「每层一个未落定子探针」；树级聚焦由呈现（3 层折叠）承担。 */
  pushUndo();
  /* R2 顶层深度封顶属顶层结构域——探针父级与 T2 两区子树均不在此域 */
  if(parent.lvl!=='temp'&&!isProbe(parent)&&!effZone(parent))assertInvariant(parent,{lvl:parent.lvl||'top'});
  const node={
    id:allocId(),
    title:f.title||String(f.question).slice(0,24),
    depth:(parent.depth||0)+1,parent,
    children:[],leaf:true,kind:'probe',
    progress:0,hours:Math.max(0.5,+f.cap||2),overdue:false,
    lvl:parent.lvl==='temp'?'temp':(parent.lvl||'top'),
    probe:{question:String(f.question),
      buy:f.buy==='goal'?'goal':'method',
      goCond:String(f.goCond||''),stopCond:String(f.stopCond),rolls:0}
  };
  if(parent.leaf){parent.leaf=false;delete parent.ph;}
  parent.children.push(node);
  appendEvent(treeOf(parent),{type:'probe-set',nid:node.id,note:node.probe.question});
  refresh();
  return node;
}

/** 探针落定（AI-DOC/11 M3 修订）：结论必填 + 继续/放弃二选一，替代勾选完成；
 *  放弃=预设合法出口（closeNote 留痕）；落定后 T4 父支自动置待重定型（R61）。 */
export function settleProbe(node,res){
  if(!isProbe(node))throw new Error('落定只作用于探针卡');
  assertActiveTree(node);
  const r=res||{};
  if(!r.conclusion||!String(r.conclusion).trim())
    throw new Error('结论必填（落定 = 答案交割）');
  pushUndo();
  const outcome=r.outcome==='abandon'?'abandon':'continue';
  node.probe=node.probe||{question:node.title,stopCond:''};
  /* 决策记录（note）随落定一起存：结论=答案，note=为什么这样判断/证据/下一步。
     此前 continue 的 note 被丢弃，落定后只剩一个 20 字摘要——这是本次修复的缺陷。 */
  node.probe.settled={outcome:outcome,conclusion:String(r.conclusion),
    note:String(r.note||'').trim(),at:Date.now()};
  /* R105：未完成尝试动作随终态；子探针＝笔记——「继续」落定时不随父放弃，
     全部收束进探针树（父探针悬浮窗最下方，2026-11-06 修订 R88 门槛） */
  const carriedR105=propagateSettle(node,outcome==='abandon');
  appendEvent(treeOf(node),{type:'probe-settle',node:node,
    note:(outcome==='continue'?'继续':'放弃')+'：'+r.conclusion+
      (carriedR105.length?'（尝试动作随终态 '+carriedR105.length+' 项）':'')});
  if(outcome==='abandon'){
    node.abandoned=true;
    node.closeNote=r.note||('探针放弃（'+(node.probe.stopCond||'放弃条件达成')+'）');
  }else{
    node.progress=1;
    node.completedAt=Date.now();
  }
  const g=nearestGov(node,'T4');
  if(g&&g.gov)g.gov.due=true;          /* R61：每探针落定后重定型 */
  refresh();
  return node;
}

/** 已落定探针的决策记录修订（2026-11-18）：结论/理由可补可改，但继续/放弃的判定不变
 *  （改判定要重新落定，语义不同）。每次修订记 probe-decide 事件，undo 一步回退。 */
export function updateProbeSettled(node,res,opts){
  if(!isProbe(node)||!node.probe||!node.probe.settled)
    throw new Error('只修订已落定探针的决策记录');
  assertActiveTree(node);
  const r=res||{};
  const conclusion=r.conclusion!=null
    ?String(r.conclusion).trim():String(node.probe.settled.conclusion||'').trim();
  if(!conclusion)throw new Error('结论必填（落定 = 答案交割）');
  if(!(opts&&opts.noUndo))pushUndo();
  node.probe.settled.conclusion=conclusion;
  if(r.note!=null)node.probe.settled.note=String(r.note).trim();
  node.probe.settled.updatedAt=Date.now();
  appendEvent(treeOf(node),{type:'probe-decide',node:node,note:'修订决策记录'});
  refresh();
  return node;
}

/** 依赖设置（R69）：限同树、任意节点可依赖、成环拒绝；被删节点由 removeNode 清边。 */
export function setDeps(node,ids,opts){
  if(!node||!node.parent)throw new Error('setDeps: 非法节点');
  assertActiveTree(node);
  const root=treeOf(node);
  const list=[];const seen={};
  for(const raw of (ids||[])){
    const id=+raw;
    if(!id||id===node.id||seen[id])continue;
    seen[id]=1;
    if(!findInTree(root,id))throw new Error('依赖目标不在同一棵树内（R69 限同树）');
    list.push(id);
  }
  if(wouldCycle(root,node.id,list))
    throw new Error('依赖成环（R69）——请检查链条方向');
  if(!(opts&&opts.noUndo))pushUndo();   /* 组合原语（协调刀建卡+连边）外部打一次快照 */
  node.dependsOn=list.length?list:null;
  refresh();
  return node;
}
function findInTree(root,id){
  let hit=null;
  (function w(n){if(!hit&&n.id===id)hit=n;n.children.forEach(w)})(root);
  return hit;
}

/** 外部等待标记（R70）：周视图置顶+最早触发提示；不强制改排。
 *  时间维度（2026-11-17）：extWaitAt=标记时刻，extWaitDue=预计返回日（YYYY-MM-DD，可空）。 */
export function toggleExtWait(node,on,due){
  if(!node)return;
  assertActiveTree(node);
  pushUndo();
  if(on){
    node.extWait=true;
    node.extWaitAt=Date.now();
    if(due&&/^\d{4}-\d{2}-\d{2}$/.test(due))node.extWaitDue=due;
    else delete node.extWaitDue;
  }else{
    delete node.extWait;delete node.extWaitState;delete node.extWaitAt;delete node.extWaitDue;
  }
  refresh();
  return node;
}

/** 分支挂起（2026-11-17）：暂停催办/逾期/周与今日展示；数据与结构不动。 */
export function setSuspended(node,on){
  if(!node)return;
  assertActiveTree(node);
  pushUndo();
  if(on)node.suspendedAt=Date.now();
  else delete node.suspendedAt;
  refresh();
  return node;
}

/** 分支终点（R73）：满意即止/放弃关闭；子树终态为派生（effAbandoned），统计自动剔除。
 *  空壳分支（从未分解的一级分支）亦可执行终点——放弃一条路线不必先编结构。 */
export function closeBranch(branch,res){
  if(!branch||!branch.parent)throw new Error('终点动作只作用于分支（树根除外）');
  assertActiveTree(branch);
  const r=res||{};
  pushUndo();
  const kind=r.kind==='satisfied'?'satisfied':'abandoned';
  branch.closed={kind:kind,at:Date.now(),note:r.note||''};
  /* R104 分支关闭传播：未落定探针/未完成尝试/未完成增量全部随终态，清单随事件 */
  var carried=[];
  (function w(n){(n.children||[]).forEach(function(c){
    var take=false,note='';
    if(probeUnsettled(c)){take=true;note='随分支关闭'}
    else if(isProbe(c)&&c.progress<1&&!c.abandoned){take=true;note='随分支关闭'}
    else if(c.kind==='increment'&&c.progress<1&&!c.abandoned){take=true;note='随分支关闭'}
    if(take){c.abandoned=true;c.closeNote=note;carried.push(c.title)}
    if(c.children&&c.children.length)w(c);
  })})(branch);
  appendEvent(treeOf(branch),{type:'close',node:branch,
    note:branch.title+(kind==='satisfied'?' 满意即止':' 放弃关闭')+(r.note?'：'+r.note:'')+
      (carried.length?'（随终态 '+carried.length+' 项：'+carried.slice(0,3).join('／')+(carried.length>3?'…':'')+'）':'')});
  refresh();
  return branch;
}

/** 撤销终点（显式入口；一步 undo 亦可整体回退，R74）。 */
export function reopenBranch(branch){
  if(!branch||!branch.closed)return;
  assertActiveTree(branch);
  pushUndo();
  branch.closed=null;
  refresh();
  return branch;
}

/** 目标版本追加（R75，T3）：假设目标一句话 + 下一轮验证点；v 单调递增。 */
export function addGoalVersion(root,res){
  if(!root||root.parent)throw new Error('目标版本只作用于树根');
  if(root!==data.root)throw new Error('该操作只作用于当前树');
  const r=res||{};
  if(!r.goal||!String(r.goal).trim())throw new Error('假设目标一句话必填');
  pushUndo();
  const v=appendGoalVersion(root,String(r.goal),r.verify||'');
  appendEvent(root,{type:'goalv',note:'v'+v+' '+r.goal});
  refresh();
  return v;
}

/** 叶级放弃原因（GV10 配套；放弃是预设合法出口，不是失败）。 */
export function setCloseNote(node,note){
  if(!node)return;
  assertActiveTree(node);
  pushUndo();
  node.closeNote=note||null;
  refresh();
  return node;
}

/* ================= 收敛1与12.13 引擎原语（R97/R98/R102–R106/R108） ================= */

/** R97 批量赋月原语：给分支下未排期的排期主体叶子赋月（一次 undo）；
 *  分支月份=派生呈现，容器零赋值（12.12 ✅M）；月键校验；锁/只读/型门槛经管线。 */
/** 建增量卡（R85/✅F）：仅 T3 分支一级分解；inc.verify（本轮验证点）必填；
 *  工时/排期/完成沿用交付卡；完成（completeOf）后由视图触发 R90 回问。 */
export function addIncrement(parent,fields){
  if(!parent)throw new Error('addIncrement: 缺少父分支');
  if(parent.lvl!=='temp')assertActiveTree(parent);
  const f=fields||{};
  if(!f.verify||!String(f.verify).trim())
    throw new Error('增量卡：本轮验证点必填（R85）——这个增量交付后要验证什么假设');
  if(parent.lvl!=='temp')
    viaPipeline({action:'createChild',actionLabel:'建增量卡',node:parent,child:{kind:'increment'},opts:{}});
  pushUndo();
  const node={
    id:allocId(),
    title:f.title||String(f.verify).slice(0,24),
    depth:(parent.depth||0)+1,parent,
    children:[],leaf:true,kind:'increment',
    inc:{verify:String(f.verify)},
    progress:0,hours:Math.max(0.5,+f.hours||2),overdue:false,
    lvl:parent.lvl==='temp'?'temp':(parent.lvl||'top')
  };
  if(parent.leaf){parent.leaf=false;delete parent.ph;}
  parent.children.push(node);
  inheritAssignment(node,parent);            /* T3 分支已配月 → 新增量卡跟随（分配继承） */
  refresh();
  return node;
}

export function assignBranchMonth(branch,mk,opts){
  if(!branch||!branch.parent)throw new Error('assignBranchMonth: 非法分支');
  assertActiveTree(branch);
  if(!/^\d{4}-\d{2}$/.test(String(mk||'')))throw new Error('月份键非法（YYYY-MM）');
  viaPipeline({action:'batchMonth',actionLabel:'配月 '+mk,node:branch,opts});  /* R84：分支层型门槛/锁/只读 */
  var leaves=[];
  (function w(n){(n.children||[]).forEach(function(c){
    /* 拍板 2026-11-05：T2 批量赋月只作用执行区——探索区（探针投入）不锚月 */
    if(c.zone==='explore')return;
    if(isSched(c)&&!c.assignM&&!c.abandoned&&!c.closed)leaves.push(c);
    if(c.children&&c.children.length)w(c);
  })})(branch);
  if(!leaves.length)return{assigned:0,skipped:[]};
  leaves.forEach(function(l){
    viaPipeline({action:'batchMonth',actionLabel:'批量赋月 '+mk,node:l,opts});
  });
  pushUndo();
  leaves.forEach(function(l){l.assignM=mk});
  refresh();
  return{assigned:leaves.length,skipped:[]};
}

/** R98 完成动词路由 completeOf(kind)——视图唯一完成入口：
 *  R109/R110 硬锁在此拦截（依赖未满足/外部前置未触发 → 不可完成）。 */
export function completeOf(node,val){
  if(!node)throw new Error('completeOf: 缺少节点');
  if(node.kind==='probe')
    throw new Error('ROUTE_SETTLE');
  if(node.kind==='milestone')
    throw new Error('里程碑为派生点亮，无完成动作（R77）');
  if(val!==false){
    const blockers=completionBlockers(node);
    if(blockers.length)
      throw new Error('BLOCKED: '+blockers.map(b=>b.message).join('；'));
  }
  if(node.lvl==='temp'){updateTemp(node.id,{progress:val===false?0:1});return'done'}
  updateTask(node,{progress:val===false?0:1});
  return'done';
}

/** R110 外部前置触发：标记已到货/已回复 → 解锁自身+依赖链。 */
export function resolveExtWait(node){
  if(!node||!node.extWait)throw new Error('resolveExtWait: 非外部前置卡');
  pushUndo();
  node.extWaitState='resolved';
  refresh();
  return node;
}

/** R118 T4 spawn：在 T4 下新建 T1/T2/T3 子分支（非 retype）。
 *  定型表单预填探针结论；T4 的常态封锁允许此操作（R119 锁例外）。 */
export function spawnChildBranch(t4,type,res){
  if(!t4||!t4.parent)throw new Error('spawnChildBranch: 非法 T4 分支');
  assertActiveTree(t4);
  if(!t4.gov||t4.gov.type!=='T4')throw new Error('spawnChildBranch: 父分支须为 T4');
  if(type==='T4')throw new Error('R119: 禁止嵌套 T4（探索的探索没有意义）');
  const r=res||{};
  pushUndo();
  const child={
    id:allocId(),
    title:r.title||('基于探索的'+type+'分支'),
    depth:(t4.depth||0)+1,parent:t4,
    children:[],leaf:true,
    progress:0,overdue:false,
    lvl:t4.lvl||'top'
  };
  if(t4.leaf){t4.leaf=false;delete t4.ph;}
  t4.children.push(child);
  child.gov={type:type,typedAt:Date.now(),
    goal:(r.goal||[0,0,0]).slice(),method:(r.method||[0,0,0]).slice(),due:false};
  if(r.contract&&r.contract.end)
    child.contract={end:r.contract.end,due:r.contract.due||null,
      nonGoals:(r.contract.nonGoals||[]).slice()};
  if(type==='T2'){
    /* T2 子分支自动建两区（沿用 ensureZones 的逻辑） */
    const zEx={id:allocId(),title:'探索区',depth:child.depth+1,parent:child,
      children:[],leaf:true,lvl:child.lvl,zone:'explore',
      lock:{scope:'down',mode:'transient',reason:'方法区未冻结'}};
    const zExe={id:allocId(),title:'执行区',depth:child.depth+1,parent:child,
      children:[],leaf:true,lvl:child.lvl,zone:'execute'};
    child.children.push(zEx,zExe);child.leaf=false;
  }
  if(type==='T4'){/* 不会到这里——上面已拦 */}
  appendEvent(treeOf(t4),{type:'retype',node:child,
    note:'T4 spawn → '+type+'（'+(r.note||'基于探针结论')+'）'});
  refresh();
  return child;
}

/** R114/R116 T3 回问三出口：出下一版 / 版本接受→转 T1/T2 / 满意即止。
 *  入参 = T3 分支（非树根）；'next' 时由 treeOf 取根调用 addGoalVersion。 */
export function goalVersionExit(branch,exit){
  if(!branch||!branch.parent)throw new Error('goalVersionExit: 作用于 T3 分支');
  const root=treeOf(branch);
  const r=exit||{};
  if(r.choice==='next'){
    return addGoalVersion(root,{goal:r.goal,verify:r.verify});
  }
  if(r.choice==='accept'){
    const lastV=(root.goalVersions||[]).slice(-1)[0];
    return setGov(branch,{type:r.toType||'T1',goal:[1,1,1],method:[1,1,1],
      contract:{end:lastV?lastV.goal:''}});
  }
  if(r.choice==='satisfied'){
    return closeBranch(branch,{kind:'satisfied',note:r.note||''});
  }
  throw new Error('goalVersionExit: 未知出口 '+r.choice);
}

/** R102 冻结门槛+冻结（12.13）：方法区存在未落定探针 → 拒绝并列出；通过则冻结。 */
export function freezeMethodChecked(branch){
  if(!branch||!branch.parent)throw new Error('冻结只作用于分支');
  assertActiveTree(branch);
  const pending=unsettledProbes(branch);
  if(pending.length)
    throw new Error('冻结门槛（R102）：方法区还有 '+pending.length+' 个未落定探针——'+
      pending.slice(0,3).map(p=>'「'+(p.title)+'」').join('')+' 先落定（结论+继续/放弃）再冻结；落定是冻结的证据');
  return freezeMethod(branch);
}

/** R103 迁移门槛（12.13）：改型换挡前活跃探针必须处置；
 *  opts.abandonProbes=true → 随迁移放弃（传播留痕）；否则未落定即拒绝。 */
export function setGovChecked(branch,res){
  const r=res||{};
  if(r.type&&r.type!==branch.gov?.type){
    const pending=unsettledProbes(branch);
    if(pending.length){
      if(r.abandonProbes){
        pushUndo();
        pending.forEach(function(p){
          p.abandoned=true;
          p.closeNote='随迁移放弃（'+(branch.gov&&branch.gov.type)+'→'+r.type+'）';
          appendEvent(treeOf(branch),{type:'probe-settle',node:p,note:'随迁移放弃'});
        });
        refresh();
      }else{
        throw new Error('迁移门槛（R103）：活跃探针未处置 '+pending.length+' 个——'+
          '先落定，或在迁移表单勾选「随迁移放弃」');
      }
    }
  }
  return setGov(branch,r);
}

/** R105 探针落定传播（12.13）：落定时未完成尝试动作全部随终态。
 *  在 settleProbe 内部调用（同一 undo 步）。 */
function propagateSettle(node,includeProbes){
  var carried=[];
  (function w(n){(n.children||[]).forEach(function(c){
    if(c.kind==='probe'&&!includeProbes)return;   /* 子探针＝笔记：保留为探针树记录 */
    if(!c.abandoned&&c.progress<1){c.abandoned=true;c.closeNote=includeProbes?'随父探针放弃':'探针已落定';carried.push(c.title)}
    if(c.children&&c.children.length)w(c);
  })})(node);
  return carried;
}
