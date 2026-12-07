import {data,state} from './state.js';
import {derive,allocId} from './data.js';
import {store} from './store.js';
import {getTrees,activateTreeById} from './world-api.js';
import {merge3} from './sync-merge.js';


import {weekKeyOf,effTimeline,origTimeline} from './calendar.js';
import {appendEvent,appendGoalVersion,wouldCycle,isProbe,isSched,nearestGov,canType,probeUnsettled,effZone,completionBlockers,underT4,closedAncestor,
       isSchedCard,isActive,overdueLevels,periodOpen} from './governance.js';
import {treeOf} from './queries.js';
import {guardWrite,unsettledProbes,assertWritable,isWritable} from './write-pipeline.js';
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
/* 治理 / 结构原语只作用于活树里的节点（与 addSubtask 的守卫同源）。
   2026-12-06（用户：「不同的任务树上的任务都是等价的」「月度页所有任务平级、有平等权限」）：
   原先只认当前活动树——周 / 月页画的是全部活树，别的树上的卡能看、能拖，但定型 / 探针 / 依赖 /
   终点 / 挂起这些一概报"只作用于当前树"。现在任何一棵活树里的节点都能改：撤销快照按被改的树拍
   （pushUndo → treeToSnap）、事件记在节点所在树的根（appendEvent(treeOf(n))）、派生对全部活树重算
   （refresh）——实现本来就按节点所属的树走，拦着的只有这个守卫。
   临时任务不属于任何树、已归档的树不再是活树：照旧拦。 */
function assertInLiveTree(n){
  if(!n)throw new Error('缺少任务');
  const t=treeOf(n);
  if(t===data.root)return;
  const live=getTrees();
  /* 今日页的 data.root 是周虚拟树：那里列出的真实节点都属于世界里的活树。
     此前这个守卫在今日页对一切真实节点都抛"只作用于当前树"——记录放弃原因、
     标记外部前置已到货、探针落定这些入口因此在今日页不可用。
     （没有任何树被注册 = 没有注入世界数据的环境，如 node 单测：不存在"别的树"，放行。） */
  if(t&&isVirtualRoot()&&(live.length===0||live.indexOf(t)>=0))return;
  if(t&&live.length&&live.indexOf(t)>=0)return;    /* 别的活树（2026-12-06） */
  throw new Error('「'+((n&&n.title)||'')+'」不在活树里（临时任务，或所在的树已归档），不能做这个操作');
}
/* 排期类原语对全部活树开放（2026-12-04 跨树落日）：周页画的是全部活树，别的树的卡拖到日泡泡
   不再报"只作用于当前树"。仍然限定在活树里——节点必须属于世界里的某一棵活树（当前树也是其中之一）；
   今日页的周虚拟树里列出的真实节点同样属于活树。没有任何树被注册的环境（node 单测）不存在"别的树"，放行。
   建卡 / 改型 / 探针 / 关闭分支这些结构与治理原语不动，仍然只作用于当前树。 */
function assertLiveTree(n){
  if(!n)throw new Error('缺少任务');
  const live=getTrees();
  if(!live.length||isVirtualRoot())return;
  const t=treeOf(n);
  if(t&&(t===data.root||live.indexOf(t)>=0))return;
  throw new Error('「'+(n.title||'')+'」不在活树里（可能已归档），不能改排');
}
/* 一步撤销只有一份快照：一批操作里的树任务必须同属一棵树（临时任务不属树，不限） */
function assertOneTree(list){
  let tr=null;
  (list||[]).forEach(function(n){
    if(!n||n.lvl==='temp')return;
    const t=treeOf(n);
    if(!tr){tr=t;return}
    if(tr!==t)throw new Error('一步只能改同一棵树里的任务——请分开拖动');
  });
}

/* ================= 任务树变更服务（唯一收口） =================
   任何数据修改必须经由此模块：变更 → derive 重算聚合 → layout 重排 → rebuild 重建场景。
   这样 buckets/pct/agg/pos/标签/物候/统计条永远一致，未来加撤销栈/持久化也只动这里。

   节点字段约定见 data.js 顶部注释：leaf 节点持 planned/progress/overdue/abandoned，
   中间节点全部派生（H/buckets/pct/agg/leafCount/redCount）。 */

/* ================= 规则引擎（纯函数从 rules.js 导入） ================= */
import {assertInvariant,snapNode,reviveNode,createUndoStack,isAtomicField} from './rules.js';
export {assertInvariant};

const undoStack=createUndoStack(50);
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
   快照只记临时任务（temp 增删要能撤销），不记树 */
/* 当前活树里按 id 找对象。文档被整体替换（同步合并、备份导入）后树的 id 不变、对象会换新，
   所以撤销栈只认 id——此前按对象引用认树，任何一次远端同步都会让本地撤销历史整栈作废。
   测试环境没有 world（world-api 未注入），退回到 data.root。 */
function liveTree(id){
  if(id==null)return null;
  const t=getTrees().find(function(x){return x&&x.id===id});
  if(t)return t;
  return (data.root&&data.root.id===id&&!isVirtualRoot())?data.root:null;
}
function isVirtualRoot(){
  return !!(data.root&&(data.root._virtual||data.root._virtualRoot));
}
/* 快照打在哪棵树上（2026-12-04 跨树落日）：默认当前树。给了节点、且节点属于另一棵活树，就打在那棵树上——
   周页画的是全部活树，改别的树的卡时，快照必须是被改的那棵树，撤销才回得到原处。此前一律拍当前树：
   别的树的卡要么被当时「只认当前树」的守卫拦下，要么（没有树守卫的原语）撤销回退不到它、还会白拍一份当前树。
   没有注入世界数据的环境（node 单测）里只有 data.root 这一棵，一律是它。 */
function treeToSnap(node){
  const root=data.root;
  if(!root||!node||node.lvl==='temp')return root;
  const t=treeOf(node);
  return (t&&t!==root&&liveTree(t.id)===t)?t:root;
}
/* 一条撤销记录 = 一棵树的快照 + 当时的临时任务 + 树根的事件流 / 版本日志（J-3：治理动作一步 undo）。
   keepActive：这条是改「别的树」留下的——回放时原树原地还原，不把用户切到那棵树去 */
function snapEntry(tr,keepActive){
  const e={treeId:tr.id,snap:snapNode(tr),temps:tempsClone(),
    rootExtras:{goalVersions:(tr.goalVersions||[]).map(o=>Object.assign({},o)),
                events:(tr.events||[]).map(o=>Object.assign({},o))}};
  if(keepActive)e.keepActive=true;
  return e;
}
function pushUndo(node){
  if(!data.root)return;
  if(isVirtualRoot()){
    undoStack.push({treeId:null,snap:null,temps:tempsClone()});return}
  const tr=treeToSnap(node);
  undoStack.push(snapEntry(tr,tr!==data.root));
}
/* 显式快照入口：组合操作（如换月=删子树+落月）在改动前调一次，避免双份快照。
   node 可省略（= 当前树）；给了就按它所在的树拍 */
export function snapshot(node){pushUndo(node)}
/* ================= 文档整体替换时的撤销栈重定位 =================
   同步合并、备份导入会用一批新对象替换全部树。栈里的快照是相对"替换前的文档"拍的，直接套到
   新文档上会把刚同步过来的修改一并抹掉。做法：
   ① beforeDocReplace() 在替换前记下每棵活树当时的样子（撤销栈为空时什么都不做）；
   ② rebaseUndoStack(prev) 在替换后把栈里每个快照重定位——以"替换前的活树"为基准做三向合并
      （口径同 sync-merge：单边改动自动采用，双方改同一字段以快照为准），即把远端的变更叠加快照上。
   撤销侧与重做侧的快照用同一个公式都成立：快照相对基准的差异 = 那一步操作（或它的逆）。
   world.importDoc 负责成对调用。 */
export function beforeDocReplace(){
  if(!undoStack.depth)return [];
  return getTrees().filter(Boolean).map(function(t){
    return {id:t.id,snap:snapNode(t),temps:tempsClone()};
  });
}
export function rebaseUndoStack(prev){
  if(!prev||!prev.length)return;
  try{
    const byId=new Map(prev.map(function(p){return [p.id,p]}));
    const nowTemps=tempsClone();
    undoStack.map(function(entry){
      const p=entry.treeId!=null&&byId.get(entry.treeId);
      const live=p&&liveTree(entry.treeId);
      if(!live)return;
      const snap=merge3(p.snap,entry.snap,snapNode(live)).doc;
      delete snap.schema;delete snap.savedAt;      /* merge3 给文档加的字段，节点快照不需要 */
      entry.snap=snap;
      if(entry.temps!==undefined)
        entry.temps=merge3({t:p.temps||[]},{t:entry.temps},{t:nowTemps}).doc.t;
    });
  }catch(e){
    console.warn('[undo] 撤销栈重定位失败，本次替换之前的撤销历史作废：',e.message);
  }
}
/* 写原语的统一入口：先判终态只读（R106），再打撤销快照。
   任何会改动某个节点的原语都从这里走。此前各原语自己决定要不要过写管线，于是改名、
   删除、勾完成、改型、挂起、外部等待全都绕过了"终态分支只读"——在一个已经关闭的
   分支里这些操作都照常生效。直接打快照（不过这里）的只剩：临时任务增删、批量操作
   逐个判完之后、撤销终点 reopenBranch 本身。tests/run.mjs 有一条通用防护用例，
   自动枚举本模块的全部导出，逐个在终态分支里调用并断言文档不变。 */
function beginWrite(node,opts){
  assertWritable(node);
  if(!(opts&&opts.noUndo))pushUndo(node);
}
/* 这条快照该套到哪棵树的现对象上；需要切树的先切。套不上（树已不在 / 切不过去）返回 null。
   回放默认自动切回所属树；跨树落日留下的条目（keepActive）原树原地还原——用户正停在周页看着全部活树，
   撤销一步不该把当前树换掉。只记临时任务的条目（treeId 为空）恒可回放。 */
function snapTarget(entry){
  if(entry.treeId==null)return true;
  const root=liveTree(entry.treeId);
  if(!root)return null;                                     // 树已被删除/归档：快照作废
  if(root!==data.root&&!entry.keepActive&&!activateTreeById(entry.treeId))return null;
  return root;
}
function applySnap(entry,root){
  if(entry.treeId!=null){
    const revived=reviveNode(entry.snap);
    // 用快照的原子字段整体替换 root 上的原子字段（保留 root 对象引用，3D 模块仍指向它）。
    // 哪些字段算"原子"由 rules.isAtomicField 统一判定——这里不再手工列举字段名
    // （旧清单漏了 wlane/goalRef/goalTree/t3drop，又把 snapNode 根本没有的字段写成 undefined）。
    for(const k of Object.keys(root))if(isAtomicField(k))delete root[k];
    Object.assign(root,revived);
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
/* 回放前给「即将被改的那棵树」拍一份现状，作为对侧栈里的那一条（撤销之后的重做、重做之后的撤销都用它）。
   现状属于栈顶那条快照的树，不是当前树——此前按 data.root 拍，跨树的一步重做时回不到原来的那棵树 */
function currentOf(entry,root){
  if(entry.treeId==null)return {treeId:null,snap:null,temps:tempsClone()};
  return snapEntry(root,!!entry.keepActive);     /* 回放方式随原来那一步：原地还原的，重做也原地 */
}
export function undo(){
  if(!data.root)return false;
  for(;;){
    const top=undoStack.undoTop;
    if(!top)return false;
    const root=snapTarget(top);
    if(root===null){undoStack.dropStale('undo');continue}   // 树已不在 / 切不过去：这条作废，不占重做栈
    undoStack.undo(currentOf(top,root));
    applySnap(top,root);
    refresh();return true;
  }
}
export function redo(){
  if(!data.root)return false;
  for(;;){
    const top=undoStack.redoTop;
    if(!top)return false;
    const root=snapTarget(top);
    if(root===null){undoStack.dropStale('redo');continue}
    undoStack.redo(currentOf(top,root));
    applySnap(top,root);
    refresh();return true;
  }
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
  getTrees().forEach(function(t){if(t!==data.root)derive(t)});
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
  beginWrite(parent,opts);                             /* 批量原语（部件刀清单等）外部打一次快照，这里跳过 */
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
  const moved=p.assignM!==undefined||p.assignW!==undefined||p.assignD!==undefined;
  /* 排期类补丁（含补点/解除）过写管线：终态分支只读（R106）在这里拦 */
  if(moved||p.makeup!==undefined)
    viaPipeline({action:'schedule',actionLabel:'排期变更',node,patch:p,opts});
  if(moved||p.makeup!==undefined)assertReallocatable(node);   /* R127 */
  if(p.makeup)assertTargetOpen('d',p.makeup);                 /* R129：补点只能补到未过期的日 */
  const wasDay=effTimeline(node).day;   /* 探针滑移计数（M3 投入计量） */
  beginWrite(node);
  assertInvariant(node,patch);
  const reset={};                       /* R130：改上级时下级重置（补丁没明写的才补清） */
  if(moved){
    freezeOrig(node);                   /* R134：超时的块改排前先冻结原分配 */
    const tl0=effTimeline(node);
    if(p.assignW&&tl0.week!==p.assignW){
      if(p.assignD===undefined)reset.assignD=null;
      if(p.makeup===undefined)reset.makeup=null}
    if(p.assignM&&tl0.month!==p.assignM){
      if(p.assignW===undefined)reset.assignW=null;
      if(p.assignD===undefined)reset.assignD=null;
      if(p.makeup===undefined)reset.makeup=null}
  }
  Object.assign(node,p,reset);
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
  beginWrite(node);
  node.title=title;
  refresh();
}

/* 批量补点（今日页「全部补到今天」）：一次快照 + 统一刷新；
   树任务与临时任务都走这里（临时任务不需要 derive，但统一 touch 持久化）。 */
export function bulkMakeup(items,dayKey,opts){
  const list=(items||[]).filter(Boolean);
  if(!list.length)return 0;
  list.forEach(function(n){viaPipeline({action:'makeup',actionLabel:'补点',node:n,opts})});
  list.forEach(function(n){assertReallocatable(n)});      /* R127：已完成的不补点 */
  assertTargetOpen('d',dayKey);                            /* R129：只能补到未过期的日 */
  list.forEach(function(n){assertWritable(n)});pushUndo(list[0]);   /* 批量：先逐个判可写，再一次快照 */
  list.forEach(function(n){
    if(isProbe(n)){const d=effTimeline(n).day;if(d&&d!==dayKey)bumpRolls(n)}
    n.makeup=dayKey||null});
  refresh();
  return list.length;
}

/* 批量标记逾期（今日页进入时推导：落日已过且未完成） */
export function bulkOverdue(nodes){
  if(!nodes||!nodes.length)return;
  nodes.forEach(function(n){assertWritable(n)});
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
  beginWrite(node);
  arr.splice(from,1);
  if(to>from)to--;
  arr.splice(to,0,node);
  refresh();
  return true;
}

/* 删除节点及其子树 */
export function removeNode(node){
  if(!node||!node.parent)throw new Error('removeNode: 不能删除根节点');
  beginWrite(node);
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
  assertInLiveTree(t4);
  if(!t4.gov||t4.gov.type!=='T4')throw new Error('convertT4: 仅 T4 分支可回转型');
  if(type!=='T1'&&type!=='T2'&&type!=='T3')throw new Error('convertT4: 型须为 T1/T2/T3');
  const r=res||{};
  beginWrite(t4);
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
/* ================= 周期清算的守卫（模块 14，R127–R134，2026-12-01）=================
   重新分配的规则集中在写原语里，页面只负责拖拽与提示：
   R127 已完成的任务块不可重新分配；R129 只能排进未过期的周期（周分配以月未超时为前提，
   日分配以周未超时为前提）；R134 改排一个此刻超时的块之前，先把它的原分配冻结进 orig
   （只冻一次，之后永不改——历史页据 orig 存放原任务）；R130 改上级时下级重置
   （改到的周不是原来的周，日就作废；改到的月不是原来的月，周与日都作废）。 */
function assertReallocatable(node){
  if(node&&(node.progress||0)>=1&&!node.abandoned)
    throw new Error('「'+node.title+'」已完成，不可重新分配（R127）');
}
function assertTargetOpen(level,key){
  if(!periodOpen(level,key))
    throw new Error('目标'+(level==='d'?'日':level==='w'?'周':'月')+' '+key+' 已过期，不能排入（R129）——改排到未过期的周期');
}
function freezeOrig(node){
  if(!node||node.orig||!isSchedCard(node))return;
  if((node.progress||0)>=1||node.abandoned||!overdueLevels(node).length)return;
  var o=origTimeline(node);
  node.orig={m:o.month||null,w:o.week||null,d:o.day||null,at:Date.now()};
}
export function assignPeriod(node,level,key,opts){
  const o=opts||{};
  viaPipeline({action:'schedule',actionLabel:'排期',node,opts:o});
  assertReallocatable(node);                      /* R127 */
  assertTargetOpen(level,key);                    /* R129 */
  const wasDay=effTimeline(node).day;       /* 探针滑移计数（M3 投入计量） */
  beginWrite(node,o);
  freezeOrig(node);                               /* R134 */
  const tl0=effTimeline(node);
  var frozenM=node.lvl==='month'&&node.assignM&&level!=='m';
  var prevM=node.assignM;
  if(level==='m')node.assignM=key;
  else if(level==='w'){node.assignW=key;node.assignM=key.slice(0,7)}
  else if(level==='d'){node.assignD=key;
    node.assignW=weekKeyOf(new Date(key.replace(/-/g,'/')));
    node.assignM=node.assignW.slice(0,7)}
  if(frozenM&&node.assignM!==prevM)node.assignM=prevM;
  /* R130：只清自身字段——继承来的下级分配由 effTimeline 的一致性规则自动失效 */
  if(level==='w'&&tl0.week!==key){node.assignD=null;node.makeup=null}
  if(level==='m'&&tl0.month!==key){node.assignW=null;node.assignD=null;node.makeup=null}
  if(isProbe(node)){
    const nd=effTimeline(node).day;
    if(wasDay&&nd&&wasDay!==nd)bumpRolls(node);
  }
  /* 排期变化影响枝形阶段/物候/果实显隐 → 走完整刷新链 */
  refresh();
}
/* R130 批量的执行核：list 里的排期叶逐个 assignPeriod(level,key)——单块的 R127/R129/R134/R130
   语义都在 assignPeriod 里；这里只负责"一次快照、一次刷新"（一步 undo）。 */
export function reassignList(list,level,key,opts){
  list=(list||[]).filter(Boolean);
  if(!list.length)return{moved:0};
  assertOneTree(list);                              /* 2026-12-04 跨树落日：可以是任何一棵活树，但一批只能是一棵 */
  list.forEach(function(n){if(n.lvl!=='temp')assertLiveTree(n)});
  list.forEach(function(n){viaPipeline({action:'schedule',actionLabel:'改排',node:n,opts})});
  assertTargetOpen(level,key);                    /* R129 */
  list.forEach(function(n){assertWritable(n)});beginWrite(list[0],opts);
  var moved=0;
  list.forEach(function(l){try{assignPeriod(l,level,key,{noUndo:true});moved++}catch(e){}});
  refresh();
  return{moved:moved};
}
/* 批量落日（2026-12-04，Ctrl 多选 / 周页容器拖到日期列）：一次快照、一次刷新、一步撤销。
   语义与周页单叶一致：此刻超时的块写 makeup（原排期不动，按补点留痕），其余走 assignPeriod('d')；
   R127 已完成 / R129 目标日过期 / R134 冻结原分配都在 assignPeriod 里，写前逐个判可写。 */
export function reassignListToDay(list,dayKey,opts){
  var seen={},arr=[];
  (list||[]).forEach(function(n){
    if(!n||!isSchedCard(n)||seen[n.id])return;
    seen[n.id]=1;arr.push(n);
  });
  if(!arr.length)return{moved:0,makeup:0};
  /* 批量只在同一棵活树内（一步撤销只有一份快照，按这棵树拍——见 pushUndo）；临时任务不属树，放行。
     2026-12-04 起可以是任何一棵活树（跨树落日），不再限当前树 */
  assertOneTree(arr);
  arr.forEach(function(n){if(n.lvl!=='temp')assertLiveTree(n)});
  arr.forEach(function(n){
    var mk=overdueLevels(n).length>0;
    viaPipeline({action:mk?'makeup':'schedule',actionLabel:mk?'补点':'排期',node:n,opts:opts});
  });
  assertTargetOpen('d',dayKey);                        /* R129 */
  arr.forEach(function(n){assertWritable(n);assertReallocatable(n)});
  beginWrite(arr[0],opts);                             /* 批量：所有节点共用这一份快照 */
  var moved=0,makeup=0;
  arr.forEach(function(n){
    if(overdueLevels(n).length){
      if(isProbe(n)){var d=effTimeline(n).day;if(d&&d!==dayKey)bumpRolls(n)}
      n.makeup=dayKey||null;makeup++;
    }else{
      try{assignPeriod(n,'d',dayKey,{noUndo:true})}catch(e){return}
    }
    moved++;
  });
  refresh();
  return{moved:moved,makeup:makeup};
}
/* R130 批量（改上级：未完成的下级都跟随并重置）：把 node 子树里"未完成、算数、该层级有效值≠key"
   的排期叶收进一张清单，交给 reassignList。opts.filter(leaf) 由页面传策略（T2 只带执行区、T3 只带
   当前目标的 Wood）；opts.self 把 node 自身（它也是排期叶时）算进来。
   已完成的、已经在这个周期里的、放弃 / 终态 / 挂起分支里的，一律不动。 */
export function reassignSubtree(node,level,key,opts){
  if(!node)throw new Error('reassignSubtree: 缺少节点');
  assertLiveTree(node);                             /* 2026-12-04：子树在同一棵树里，可以是任何一棵活树 */
  viaPipeline({action:'schedule',actionLabel:'改排',node,opts});
  assertTargetOpen(level,key);                    /* R129 */
  var o=opts||{},pick=level==='d'?'day':level==='w'?'week':'month',list=[];
  function take(c){
    if(!isSchedCard(c)||(c.progress||0)>=1)return false;
    if(effTimeline(c)[pick]!==key&&(!o.filter||o.filter(c))){list.push(c);return true}
    return false;
  }
  (function w(x){
    (x.children||[]).forEach(function(c){
      if(c.abandoned||c.closed||!isActive(c))return;
      var sched=isSchedCard(c);
      if(sched)take(c);
      if(sched&&c.kind!=='probe')return;      /* 普通排期叶没有子树 */
      w(c);                                   /* 探针既是排期单元又是父：其内部的 Wood / 子探针各自是排期叶 */
    });
  })(node);
  if(o.self&&node.parent&&!node.abandoned&&isActive(node))take(node);
  return reassignList(list,level,key,opts);
}
export function unassignPeriod(node,level,opts){
  viaPipeline({action:'unassign',actionLabel:'解除排期',node,opts});
  assertReallocatable(node);                      /* R127 */
  beginWrite(node,opts);
  freezeOrig(node);                               /* R134：解除的若是超时块，原分配留痕 */
  if(level==='m'){node.assignM=null;node.assignW=null;node.assignD=null}
  else if(level==='w'){node.assignW=null;node.assignD=null;node.makeup=null}
  else if(level==='d')node.assignD=null;
  refresh();
}
/* 移出该月：顶层任务及其月度子孙解除月/周/日分配（节点保留，重新拖入可再规划）。
   收口原语——此前月卡×/月详情删除直接改字段，持久化与 3D 世界都不更新。 */
export function unassignFromMonthDeep(node,mk){
  if(!node)return;
  beginWrite(node);
  assertReallocatable(node);                      /* R127 */
  freezeOrig(node);                               /* R134 */
  node.assignM=null;node.assignW=null;node.assignD=null;
  (function w(n){n.children.forEach(function(c){
    if(c.lvl==='month'&&(mk==null||c.assignM===mk)){
      if((c.progress||0)>=1)return;               /* R127：已完成的块不动 */
      freezeOrig(c);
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
 *  结构副作用：T2 自动建探索区/执行区；T4 自动建方法探针域/目标探针域。
 *  （定型不再附带任何封锁——封锁机制已整体删除。） */
export function setGov(branch,res,opts){
  if(!canType(branch))
    throw new Error('定型只作用于分支：一级分支（可为空壳）或更深的容器（树根/叶任务/探针不可，R59）');
  assertInLiveTree(branch);
  const r=res||{};
  if(!r.type)throw new Error('缺少型别');
  beginWrite(branch,opts);   /* 组合原语（建分支+定型一步）外部打一次快照 */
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
    ensureZones(branch);          /* 两区自动创建（改型离开 T2 也不回收，保留为历史结构） */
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
  assertInLiveTree(branch);
  beginWrite(branch,opts);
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
/** T2 两区保障：探索区（只许探针卡）+ 执行区（只许 Wood 交付卡）——由各自的「＋」入口约束。
 *  幂等：已存在同名区不重复创建。 */
function ensureZones(branch){
  const has={};
  branch.children.forEach(function(c){if(c.zone)has[c.zone]=c});
  if(!has.explore){
    const z={id:allocId(),title:'探索区',depth:(branch.depth||0)+1,parent:branch,
      children:[],leaf:true,lvl:branch.lvl||'top',zone:'explore'};
    branch.children.unshift(z);branch.leaf=false;
  }
  if(!has.execute){
    const z={id:allocId(),title:'执行区',depth:(branch.depth||0)+1,parent:branch,
      children:[],leaf:true,lvl:branch.lvl||'top',zone:'execute'};
    branch.children.push(z);branch.leaf=false;
  }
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
    branch.children.unshift(has.method);branch.leaf=false;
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
  if(closedAncestor(branch))return branch;pushUndo(branch);    /* 终态分支不做惰性迁移 */
  _ensureT4Domains(branch);
  refresh();
  return branch;
}

/** 建探针卡（R66）：问题与放弃条件必填；hours=投入上限（≥0.5h 沿用）。
 *  （R67"每分支一个未落定名额"与"封锁分支例外"均已随各自的机制移除。） */
export function addProbe(parent,fields){
  if(!parent)throw new Error('addProbe: 缺少父分支');
  if(parent.lvl!=='temp')assertInLiveTree(parent);
  const f=fields||{};
  if(!f.question||!String(f.question).trim())
    throw new Error('探针卡：问题必填（学习目标写法，不写指标）');
  if(!f.stopCond||!String(f.stopCond).trim())
    throw new Error('探针卡：放弃条件必填（探针不带放弃条件 = 1 号反模式）');
  if(parent.lvl!=='temp')
    viaPipeline({action:'createChild',actionLabel:'建探针卡',node:parent,child:{kind:'probe'},opts:{}});
  /* ~~R86 名额硬拦~~（2026-11-05 移除）：入口即约束——探针树自然由人管理，
     不再限制「每层一个未落定子探针」；树级聚焦由呈现（3 层折叠）承担。 */
  beginWrite(parent);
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
  if(parent.leaf){parent.leaf=false;}
  parent.children.push(node);
  appendEvent(treeOf(parent),{type:'probe-set',nid:node.id,note:node.probe.question});
  refresh();
  return node;
}

/** 探针落定（AI-DOC/11 M3 修订）：结论必填 + 继续/放弃二选一，替代勾选完成；
 *  放弃=预设合法出口（closeNote 留痕）；落定后 T4 父支自动置待重定型（R61）。 */
export function settleProbe(node,res){
  if(!isProbe(node))throw new Error('落定只作用于探针卡');
  assertInLiveTree(node);
  const r=res||{};
  if(!r.conclusion||!String(r.conclusion).trim())
    throw new Error('结论必填（落定 = 答案交割）');
  beginWrite(node);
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
  assertInLiveTree(node);
  const r=res||{};
  const conclusion=r.conclusion!=null
    ?String(r.conclusion).trim():String(node.probe.settled.conclusion||'').trim();
  if(!conclusion)throw new Error('结论必填（落定 = 答案交割）');
  beginWrite(node,opts);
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
  assertInLiveTree(node);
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
  beginWrite(node,opts);   /* 组合原语（协调刀建卡+连边）外部打一次快照 */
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
  assertInLiveTree(node);
  beginWrite(node);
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
  assertInLiveTree(node);
  beginWrite(node);
  if(on)node.suspendedAt=Date.now();
  else delete node.suspendedAt;
  refresh();
  return node;
}

/** 分支终点（R73）：满意即止/放弃关闭；子树终态为派生（effAbandoned），统计自动剔除。
 *  空壳分支（从未分解的一级分支）亦可执行终点——放弃一条路线不必先编结构。 */
export function closeBranch(branch,res){
  if(!branch||!branch.parent)throw new Error('终点动作只作用于分支（树根除外）');
  assertInLiveTree(branch);
  const r=res||{};
  beginWrite(branch);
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
  assertInLiveTree(branch);
  pushUndo(branch);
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
  beginWrite(root);
  const v=appendGoalVersion(root,String(r.goal),r.verify||'');
  appendEvent(root,{type:'goalv',note:'v'+v+' '+r.goal});
  refresh();
  return v;
}

/** 叶级放弃原因（GV10 配套；放弃是预设合法出口，不是失败）。 */
export function setCloseNote(node,note){
  if(!node)return;
  assertInLiveTree(node);
  beginWrite(node);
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
  if(parent.lvl!=='temp')assertInLiveTree(parent);
  const f=fields||{};
  if(!f.verify||!String(f.verify).trim())
    throw new Error('增量卡：本轮验证点必填（R85）——这个增量交付后要验证什么假设');
  if(parent.lvl!=='temp')
    viaPipeline({action:'createChild',actionLabel:'建增量卡',node:parent,child:{kind:'increment'},opts:{}});
  beginWrite(parent);
  const node={
    id:allocId(),
    title:f.title||String(f.verify).slice(0,24),
    depth:(parent.depth||0)+1,parent,
    children:[],leaf:true,kind:'increment',
    inc:{verify:String(f.verify)},
    progress:0,hours:Math.max(0.5,+f.hours||2),overdue:false,
    lvl:parent.lvl==='temp'?'temp':(parent.lvl||'top')
  };
  if(parent.leaf){parent.leaf=false;}
  parent.children.push(node);
  inheritAssignment(node,parent);            /* T3 分支已配月 → 新增量卡跟随（分配继承） */
  refresh();
  return node;
}

export function assignBranchMonth(branch,mk,opts){
  if(!branch||!branch.parent)throw new Error('assignBranchMonth: 非法分支');
  assertInLiveTree(branch);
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
  beginWrite(branch,opts);
  leaves.forEach(function(l){l.assignM=mk});
  refresh();
  return{assigned:leaves.length,skipped:[]};
}

/** R98 完成动词路由 completeOf(kind)——视图唯一完成入口。
 *  前置没满足（依赖未完成 / 外部前置未触发，R109/R110）时默认拦下并抛 BLOCKED：这是「提示」的那一步，
 *  调用方据此弹确认。规则是提示不拦截（2026-11-05 放宽，AI-DOC/2 的 A1 待对齐项——2026-12-01 今日页对齐）：
 *  用户确认以后带 {force:true} 再调一次就放行。不传 o 的调用方照旧被拦（单测盯着的就是这个默认）。 */
export function completeOf(node,val,o){
  if(!node)throw new Error('completeOf: 缺少节点');
  if(node.kind==='probe')
    throw new Error('ROUTE_SETTLE');
  if(node.kind==='milestone')
    throw new Error('里程碑为派生点亮，无完成动作（R77）');
  if(val!==false&&!(o&&o.force)){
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
  beginWrite(node);
  node.extWaitState='resolved';
  refresh();
  return node;
}

/** R118 T4 spawn：在 T4 下新建 T1/T2/T3 子分支（非 retype）；定型表单预填探针结论。
 *  注：界面已改走 convertT4（原地回转型），本原语目前只有测试在用。 */
export function spawnChildBranch(t4,type,res){
  if(!t4||!t4.parent)throw new Error('spawnChildBranch: 非法 T4 分支');
  assertInLiveTree(t4);
  if(!t4.gov||t4.gov.type!=='T4')throw new Error('spawnChildBranch: 父分支须为 T4');
  if(type==='T4')throw new Error('R119: 禁止嵌套 T4（探索的探索没有意义）');
  const r=res||{};
  beginWrite(t4);
  const child={
    id:allocId(),
    title:r.title||('基于探索的'+type+'分支'),
    depth:(t4.depth||0)+1,parent:t4,
    children:[],leaf:true,
    progress:0,overdue:false,
    lvl:t4.lvl||'top'
  };
  if(t4.leaf)t4.leaf=false;
  t4.children.push(child);
  child.gov={type:type,typedAt:Date.now(),
    goal:(r.goal||[0,0,0]).slice(),method:(r.method||[0,0,0]).slice(),due:false};
  if(r.contract&&r.contract.end)
    child.contract={end:r.contract.end,due:r.contract.due||null,
      nonGoals:(r.contract.nonGoals||[]).slice()};
  if(type==='T2')ensureZones(child);   /* T2 子分支自动建两区——与 setGov 同一个函数，不再手抄一份 */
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

/** R103 迁移门槛（12.13）：改型换挡前活跃探针必须处置；
 *  opts.abandonProbes=true → 随迁移放弃（传播留痕）；否则未落定即拒绝。 */
export function setGovChecked(branch,res){
  const r=res||{};
  if(r.type&&r.type!==branch.gov?.type){
    const pending=unsettledProbes(branch);
    if(pending.length){
      if(r.abandonProbes){
        beginWrite(branch);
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

/* ================= 清单 / 排序 / 执行区 / 目标版本树 =================
   这些字段此前由界面直接改再调 touch()：不进撤销栈（按 Ctrl+Z 会撤掉更早的别的操作），
   也不过终态只读。现在一律经原语；tests/check.mjs 有一条规则禁止 mutations.js / world.js
   之外出现 touch()。 */
/* 清单：取出副本 → fn 就地修改 → 整体写回；空清单不保留字段（存档里零负担）。 */
function applyChecklist(node,opts,fn){
  if(!node)throw new Error('checklist: 缺少节点');
  beginWrite(node,opts);
  const list=(node.checklist||[]).map(c=>({t:c.t,done:!!c.done}));
  fn(list);
  if(list.length)node.checklist=list;
  else delete node.checklist;        /* 清空 = 字段不存在（与初始状态一致，存档里零负担） */
  refresh();
  return node;
}
export function toggleChecklistItem(node,i,opts){
  return applyChecklist(node,opts,function(list){if(list[+i])list[+i].done=!list[+i].done});
}
export function addChecklistItem(node,text,opts){
  return applyChecklist(node,opts,function(list){list.push({t:String(text==null?'':text),done:false})});
}
export function removeChecklistItem(node,i,opts){
  return applyChecklist(node,opts,function(list){if(+i>=0&&+i<list.length)list.splice(+i,1)});
}
export function renameChecklistItem(node,i,text,opts){
  return applyChecklist(node,opts,function(list){if(list[+i])list[+i].t=String(text==null?'':text)});
}
/* 排序值：[[节点, 值], …] 一次写入 = 一步撤销。树任务与临时任务通用。
   2026-12-04 跨树落日：可以是任何一棵活树（周页上别的树的目标组也能排序），一批只能是一棵树；
   今日页的清单横跨全部活树、撤销只记临时任务（见 pushUndo），不在"一棵树"的限制里 */
function setOrderField(field,entries,opts){
  const list=(entries||[]).filter(function(e){return e&&e[0]});
  if(!list.length)return 0;
  if(!isVirtualRoot())assertOneTree(list.map(function(e){return e[0]}));
  list.forEach(function(e){
    if(e[0].lvl!=='temp')assertLiveTree(e[0]);
    assertWritable(e[0]);
  });
  if(!(opts&&opts.noUndo))pushUndo(list[0][0]);
  let n=0;
  list.forEach(function(e){if(e[0][field]!==e[1]){e[0][field]=e[1];n++}});
  if(n)refresh();
  return n;
}
export function setOrder(entries,opts){return setOrderField('order',entries,opts)}
export function setWOrder(entries,opts){return setOrderField('wOrder',entries,opts)}
/** 补齐缺失的排序值（今日页首次显示时）：entries=[[节点, 值], …]，只写缺值的节点。
 *  属于初始化而不是用户操作：不进撤销栈，但同样受终态只读约束。 */
export function ensureOrder(entries){
  const missing=(entries||[]).filter(function(e){return e&&e[0]&&e[0].order==null});
  if(!missing.length)return 0;
  missing.forEach(function(e){assertWritable(e[0])});
  missing.forEach(function(e){e[0].order=e[1]});
  touch();
  return missing.length;
}
/* 临时任务同级排序（周画布）：与树的 reorderSibling 同一套算法，作用在日程池上。 */
export function reorderTemp(node,before,after){
  if(!node)return false;
  const arr=node.parent?node.parent.children:data.temps;
  const from=arr.indexOf(node);
  if(from<0)return false;
  if(before&&before!==node&&before.parent!==node.parent)return false;
  let to=before?arr.indexOf(before):arr.length;
  if(to<0)return false;
  if(after)to++;
  if(to>arr.length)to=arr.length;
  if(to===from||to===from+1)return false;    /* 落回原位：不产生撤销/持久化 */
  pushUndo();
  arr.splice(from,1);
  if(to>from)to--;
  arr.splice(to,0,node);
  refresh();
  return true;
}
/* 执行区状态（随文档同步的界面状态，05.6 v10）：整体替换，不进撤销栈。 */
export function setExec(exec){
  data.exec=exec;
  touch();
}
/* 存量修正（2026-11-14）：历史任务创建时没写 goalRef——归入当前版本，否则它们没有版本归属。
 *  渲染时的惰性迁移：只补缺失值，不进撤销栈，但同样受终态只读约束。返回补了几张。 */
export function migrateGoalRefs(branch,goalRef){
  if(!branch||goalRef==null)return 0;
  assertInLiveTree(branch);
  let n=0;
  (branch.children||[]).forEach(function(c){
    if(c.goalRef==null&&!c.closed&&isWritable(c)){c.goalRef=String(goalRef);n++}
  });
  if(n)touch();
  return n;
}
/* 版本继承：复制 fromRef 版本的任务树（标题/工时/结构/依赖边；排期·进度清零，
   探针不随版本复制——探索过程留在旧版档案里）。 */
function copyVersionTasks(br,fromRef,newRef){
  const idMap={},pairs=[];
  function cp(src,parent){
    const n=addSubtask(parent,{title:src.title,hours:src.hours||0,
      lvl:src.lvl||'top',
      kind:src.kind==='increment'?'increment':'task',
      wlane:src.wlane||undefined,
      extWait:src.extWait?true:undefined,
      goalRef:src.goalRef?newRef:undefined},{noUndo:true});
    /* 排期清零：addSubtask 的「分配继承」会把兄弟/祖先的 assignM/W/D 带上新卡——
       版本继承只复制结构（标题/工时/依赖），新版本是新的一轮执行（2026-11-14 拍板） */
    delete n.assignM;delete n.assignW;delete n.assignD;delete n.makeup;
    idMap[src.id]=n;pairs.push({src:src,node:n});
    (src.children||[]).forEach(function(ch){
      if(ch.abandoned||ch.closed)return;
      if(ch.kind==='probe')return;
      cp(ch,n);
    });
    return n;
  }
  let made=0;
  (br.children||[]).slice().forEach(function(c){    /* slice：边遍历边追加新卡 */
    if(c.abandoned||c.closed)return;
    if(String(c.goalRef||'')!==String(fromRef))return;
    cp(c,br);made++;
  });
  /* 依赖边按 idMap 重挂（指向复制集之外的依赖丢弃） */
  pairs.forEach(function(p){
    if(!p.src.dependsOn||!p.src.dependsOn.length)return;
    const ids=p.src.dependsOn.map(function(id){return idMap[id]}).filter(function(x){return !!x});
    if(ids.length)setDeps(p.node,ids,{noUndo:true});
  });
  return made;
}
/** 出目标树的下一个版本（T3，2026-11-14 内化进树）：
 *  goal 一句话 + 验证点；可选继承某旧版本的任务（复制结构，排期清零）；
 *  旧版本里已排期的任务标为 T3 已放弃（t3drop：脱离排期、留档只读）。一次调用 = 一步撤销。
 *  @returns {{id:string,v:number,made:number,dropped:number}} */
export function addTreeGoalVersion(branch,res){
  if(!branch||!branch.parent)throw new Error('目标版本只作用于分支');
  assertInLiveTree(branch);
  const r=res||{};
  if(!r.goal||!String(r.goal).trim())throw new Error('目标一句话必填');
  beginWrite(branch);
  const g=branch.goalTree||(branch.goalTree={goals:{},sel:null});
  let maxV=0;
  Object.keys(g.goals).forEach(function(k){maxV=Math.max(maxV,g.goals[k].v||0)});
  const nid=String(allocId());
  g.goals[nid]={v:maxV+1,goal:String(r.goal),verify:r.verify||'',parents:g.sel?[g.sel]:[]};
  g.sel=nid;                          /* 当前版本推进（只能靠新增推进） */
  const made=r.inheritFrom?copyVersionTasks(branch,String(r.inheritFrom),nid):0;
  let dropped=0;
  Object.keys(g.goals).forEach(function(ref){
    if(ref===nid)return;
    (branch.children||[]).forEach(function(c){
      if(String(c.goalRef||'')!==ref)return;
      (function w(x){
        if((x.assignM||x.assignW||x.assignD)&&!x.abandoned&&!x.closed){x.abandoned=true;x.t3drop=true;dropped++}
        (x.children||[]).forEach(w);
      })(c);
    });
  });
  refresh();
  return {id:nid,v:maxV+1,made:made,dropped:dropped};
}
