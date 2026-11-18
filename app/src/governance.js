/**
 * @file 方法论治理（模块 12 一期）——纯函数层
 * 开关表状态 / 封锁 / 探针 / 依赖 / 终点的派生与校验；无 DOM、node 可测。
 * 字段约定（docs/design/6-数据契约 §J，schema v3，全部可缺省）：
 *   kind:'task'|'probe'|'milestone'（缺省=task）
 *   gov:{type:'T1'|'T2'|'T3'|'T4',typedAt,goal:[0|1×3],method:[0|1×3],due}（容器专用 R59）
 *   frozen:时间戳（T2 方法区冻结，R64；与排期层 frozenM 无关——R65 防混淆）
 *   contract:{end,due,nonGoals}   lock:{scope:'self'|'down',mode:'transient'|'standing',reason}
 *   probe:{question,buy:'method'|'goal',goCond,stopCond,rolls,settled:{outcome,conclusion,at}}
 *          （hours=投入上限；settled=落定，结论必填——AI-DOC/11 M3 修订）
 *   dependsOn:[节点id]（限同树、无环 R69）  extWait:true（外部等待 R70）
 *   closed:{kind:'satisfied'|'abandoned',at,note}（分支终点 R73）  closeNote（叶级放弃原因）
 *   树根：goalVersions:[{v,at,goal,verify}]（R75）  events:[{type,nid,at,note}]（R76）
 */
import {effTimeline} from './calendar.js';
import {allocId} from './data.js';

/* ================= 通用判定 ================= */

/** 是否探针卡（kind='probe'）。 */
export function isProbe(n){return !!n&&n.kind==='probe'}

/**
 * 终态判定（R73 派生，不改写子叶）：自身 abandoned/closed，或任一祖先 closed。
 * 终态子树从负载/欠账/逾期统计中剔除（queries 层消费）。
 */
export function isTerminal(n){
  if(!n)return false;
  if(n.abandoned||n.closed)return true;
  for(var x=n.parent;x;x=x.parent){if(x.closed)return true}
  return false;
}

/** 探针未落定：未 settle、未完成、未放弃（名额占用中，R67）。 */
export function probeUnsettled(n){
  return isProbe(n)&&!(n.probe&&n.probe.settled)&&n.progress<1&&!n.abandoned;
}

/* ================= 封锁（R62/R63/R65） ================= */

/**
 * 有效封锁：沿祖先链（含自身）找到第一把未失效的锁。
 * 失效条件：锁所在节点已 frozen（冻结即整体解锁，R64）。
 * @returns {null|{by:Object,lock:Object}} by=持锁节点（toast 指明锁来源）
 */
export function effLock(n){
  for(var x=n;x;x=x.parent){
    if(x.lock&&!x.frozen)return{by:x,lock:x.lock};
  }
  return null;
}

/** 锁的中文描述（toast 用）。 */
export function lockDesc(lock){
  if(!lock)return'';
  return lock.scope==='self'
    ?'常态封锁（'+(lock.mode||'standing')+'）'
    :'下游封锁（'+(lock.mode||'transient')+'，方法冻结即解锁）';
}

/* ================= 探针（R66–R68） ================= */

/** 后代中未落定探针数（R86 名额：不含巡查根自身——
 *  分支下=整棵活跃探针树计 1 名额；探针下=逐层最多一个未落定子探针）。 */
export function activeProbeCount(branch){
  if(!branch)return 0;
  var c=0;
  (function w(n){n.children.forEach(function(ch){
    if(probeUnsettled(ch))c++;
    w(ch);
  })})(branch);
  return c;
}

/** 沿祖先找最近的指定型分支（如 T4——探针落定后置 due，R61）。 */
export function nearestGov(n,type){
  for(var x=n;x;x=x.parent){if(x.gov&&x.gov.type===type)return x}
  return null;
}

/* ================= 收敛件（12.12，R95–R99） ================= */

/** R95 排期主体：叶子且 kind∈{task,probe,increment}（里程碑不可排期）。
 *  粒度是排期层属性而非类别——lvl 不参与治理判定（冻结过渡，v4 移除）。 */
export function isSched(n){
  return !!n&&!(n.children&&n.children.length)&&
    (n.kind==null||n.kind==='task'||n.kind==='probe'||n.kind==='increment');
}

/** R96 分支谓词（单一权威判定点，视图与原语禁止自行按 leaf/depth 推断）：
 *  分支 = 树上的治理单元；探针/里程碑/投影壳不算。 */
export function isBranch(n){
  if(!n||!n.parent||n.kind==='probe'||n.kind==='milestone')return false;
  for(var x=n;x;x=x.parent){if(x._virtual||x._virtualRoot)return false}
  return true;
}

/** R96 一级分支（定型义务所在）：父即树根。 */
export function firstLevel(n){
  if(!isBranch(n))return false;
  return !n.parent.parent;
}

/**
 * 可定型判定（R59 管线细化，经 R96 谓词收敛）：
 * 一级分支可为未分解空壳（建分支→定型→配月后才 Wood）；更深须已是容器。
 */
export function canType(n){
  if(!isBranch(n))return false;
  return firstLevel(n)||!n.leaf;
}

/** 有效型（R92/§C 派生）：沿祖先链取最近 gov.type。 */
export function effTypeOf(n){
  for(var x=n;x;x=x.parent){if(x.gov&&x.gov.type)return x.gov.type}
  return null;
}

/** 有效区（T2 结构契约）：沿祖先链取最近 zone 标记（'explore'|'execute'）。 */
export function effZone(n){
  for(var x=n;x;x=x.parent){if(x.zone)return x.zone}
  return null;
}

/** T4 域判定：有效型为 T4（R118/T4 只做探索——探针落定不长 Wood；
 *  执行只走顶层画布的 ➜ 转化＝spawn T1/T2/T3 子分支）。
 *  探针在 T4 分支之下（双域内）→ true；spawn 出的 T1/T2/T3 子分支有自己的型 → false。 */
export function underT4(n){return effTypeOf(n)==='T4'}

/** 有效冻结（区级）：沿祖先链最近 zone 容器是否已冻结（冻结解锁探索区，
 *  冻结落在探索区节点上——freezeMethod 的转发目标）。 */
export function zoneFrozen(n){
  for(var x=n;x;x=x.parent){if(x.zone)return !!x.frozen}
  return false;
}

/** R97 分支月份集合（派生量）：其排期主体叶子 assignM 的并集——容器零分配字段。 */
export function branchMonths(branch){
  if(!branch)return[];
  var set={};
  (function w(n){
    if(isSched(n)&&n.assignM)set[n.assignM]=1;
    (n.children||[]).forEach(w);
  })(branch);
  return Object.keys(set).sort();
}

/**
 * 探针强制判定触发（AI-DOC/11 M3：投入上限耗尽→强制放弃判定，非自动放弃）。
 * v1 计量简化：rolls（滑移次数）≥2，或有效日已过仍未落定。
 */
export function probeNeedsJudgment(n,dayKey){
  if(!probeUnsettled(n))return false;
  if((n.probe&&n.probe.rolls||0)>=2)return true;
  var d=effTimeline(n).day;
  return !!d&&d<dayKey;
}

/* ================= 依赖（R69–R72） ================= */

/**
 * 成环检测：拟加 from→toIds 诸边；node X 的边语义为 X dependsOn Y。
 * 成环 ⇔ 从某个 to 出发沿 dependsOn 能回到 from。
 */
export function wouldCycle(root,fromId,toIds){
  var deps={};
  (function w(n){deps[n.id]=(n.dependsOn||[]).slice();n.children.forEach(w)})(root);
  function reach(start,target){
    var seen={};
    var st=[start];
    while(st.length){
      var id=st.pop();
      if(id===target)return true;
      if(seen[id])continue;seen[id]=1;
      (deps[id]||[]).forEach(function(d){st.push(d)});
    }
    return false;
  }
  return (toIds||[]).some(function(t){return reach(t,fromId)});
}

/**
 * 依赖逆序警示（R71：警示不拦截）：b dependsOn a 且 b 有效排期早于 a。
 * 比较口径：有效日，无日比有效周，无周比有效月。
 */
export function depOrderWarn(a,b){
  var ta=effTimeline(a),tb=effTimeline(b);
  var ka=ta.day||ta.week||ta.month,kb=tb.day||tb.week||tb.month;
  return !!(ka&&kb&&kb<ka);
}

/** 关键路径（R72：只呈现不约束）——按工时最长的 dependsOn 链。
 *  候选=参与至少一条依赖边的节点（无任何依赖边时返回空链）。 */
export function criticalPath(root){
  if(!root)return[];
  var map={};
  (function w(n){map[n.id]=n;n.children.forEach(w)})(root);
  var involved={};
  (function w2(n){
    (n.dependsOn||[]).forEach(function(d){
      if(map[d]){involved[n.id]=1;involved[d]=1}
    });
    n.children.forEach(w2);
  })(root);
  var ids=Object.keys(involved);
  if(!ids.length)return[];
  var memo={};
  function best(n){
    if(memo[n.id])return memo[n.id];
    memo[n.id]={h:0,chain:[]};                    /* 防御脏数据成环 */
    var bh=0,bl=null;
    (n.dependsOn||[]).forEach(function(d){
      var dn=map[d];if(!dn)return;
      var r=best(dn);if(r.h>bh){bh=r.h;bl=r}
    });
    var res={h:(n.H||n.hours||0)+bh,chain:bl?bl.chain.concat([n]):[n]};
    memo[n.id]=res;return res;
  }
  var top=null;
  ids.forEach(function(id){
    var r=best(map[id]);
    if(!top||r.h>top.h)top=r;
  });
  return top?top.chain:[];
}

/* ================= 事件流与版本（R75/R76） ================= */

var EVENT_TYPES=['retype','freeze','goalv','close','override','probe-set','probe-settle','probe-decide'];

/** 追加治理事件（解锁/点亮/审计的唯一依据）。
 *  每条带稳定 id（单口分配器，多设备合并按 id 求并集，R76）；
 *  R99 值快照：携带对象 ref{id,title,kind,effType}——引用永不悬空，对象删除后事件自足可读，
 *  nid 降级为跳转索引。 */
export function appendEvent(root,evt){
  if(!root)return;
  if(EVENT_TYPES.indexOf(evt.type)<0)throw new Error('未知治理事件类型: '+evt.type);
  root.events=root.events||[];
  var node=evt.node||null;
  var ref=node?{id:node.id,title:node.title,kind:node.kind||null,effType:effTypeOf(node)}:null;
  root.events.push({id:allocId(),type:evt.type,
    nid:node?node.id:(evt.nid!=null?evt.nid:null),
    at:evt.at||Date.now(),note:evt.note||'',ref:ref});
}

/** 目标版本追加（R75：v 单调递增），返回新版本号。id 供合并按元素求并。 */
export function appendGoalVersion(root,goal,verify){
  if(!root)throw new Error('目标版本只作用于树根');
  if(!goal)throw new Error('假设目标一句话必填');
  root.goalVersions=root.goalVersions||[];
  var v=root.goalVersions.length?root.goalVersions[root.goalVersions.length-1].v+1:1;
  root.goalVersions.push({id:allocId(),v:v,at:Date.now(),goal:goal,verify:verify||''});
  return v;
}

/* ================= 定型判定（R60） ================= */

/**
 * 两问六勾选 → 自动判型（判定是启发不是权威，允许人工改判）：
 * 两清=T1 / 目标清方法糊=T2 / 方法清目标糊=T3 / 双糊=T4。
 * @param {[0|1,0|1,0|1]} goal 目标清晰三问（终态一句话/期限/非目标）
 * @param {[0|1,0|1,0|1]} method 方法清晰三问（第一步行动/链路/已知未知清单）
 */
export function judgeType(goal,method){
  var g=!!(goal&&goal[0]&&goal[1]&&goal[2]);
  var m=!!(method&&method[0]&&method[1]&&method[2]);
  if(g&&m)return'T1';
  if(g&&!m)return'T2';
  if(!g&&m)return'T3';
  return'T4';
}

/* ================= R109–R122（AI-DOC/3 §7，2026-11-05） ================= */

/** R109 依赖硬锁：前置存在未完成 → 本任务不可完成。
 *  @returns {Object[]} 未完成的前置节点列表（空=已解锁） */
export function lockedBy(node){
  if(!node||!node.dependsOn||!node.dependsOn.length)return[];
  var root=treeRootOf(node);
  if(!root)return[];
  var out=[];
  node.dependsOn.forEach(function(id){
    var d=findById(root,id);
    if(d&&d.progress<1&&!d.abandoned)out.push(d);
  });
  return out;
}
/** 分支挂起（2026-11-17）：沿祖先链找 suspendedAt（含自身）——挂起分支内的任务不催办、
 *  不算逾期、不进周/今日视图。 */
export function suspendedBy(n){
  for(var x=n;x;x=x.parent){if(x.suspendedAt)return x}
  return null;
}

/** R110 外部前置锁：extWait 且未 resolved → 不可完成。 */
export function extWaitLocked(node){
  return !!(node&&node.extWait&&node.extWaitState!=='resolved');
}
/** R109+R110 联合：不可完成的原因列表（空=可完成）。 */
export function completionBlockers(node){
  var reasons=[];
  lockedBy(node).forEach(function(d){
    reasons.push({kind:'dep',node:d,message:'等「'+d.title+'」完成'});
  });
  if(extWaitLocked(node))
    reasons.push({kind:'extWait',node:node,message:'等外部前置（未触发）'});
  return reasons;
}
function treeRootOf(n){for(var x=n;x;x=x.parent){if(!x.parent)return x}return null}
function findById(root,id){
  var r=null;
  (function w(n){if(!r&&n.id===id)r=n;n.children.forEach(w)})(root);
  return r;
}
/** R111 期限逾期：due 到日未完成 → true。 */
export function isDue(n,dayKey){
  if(!n||!n.due||n.progress>=1||n.abandoned)return false;
  if(suspendedBy(n))return false;     /* 挂起分支不催办 */
  var d=String(n.due);
  if(d.length===7)d+='-28';
  return d<dayKey;
}
