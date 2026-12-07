/**
 * @file 查询层（选择器）——派生集合的唯一口径
 * 全部纯函数，入参显式传 root/roots，node 可单测。
 */
import {effTimeline,weekDays,origTimeline,timeOf} from './calendar.js';
import {isActive,isTerminal,isSchedCard,isProbe} from './governance.js';

/** @typedef {{id:number,title:string,depth:number,parent:Node|null,children:Node[],leaf?:boolean,hours?:number,lvl?:string,assignM?:string,assignW?:string,assignD?:string,planned?:boolean,progress?:number,overdue?:boolean,abandoned?:boolean,makeup?:string,order?:number,checklist?:Array<{t:string,done:boolean}>,ph?:string}} Node */

/**
 * @param {Node} n
 * @returns {boolean}
 */
export function isLeaf(n){return !n.children||!n.children.length}

/**
 * @param {Node} n
 * @returns {Node[]}
 */
export function leavesUnder(n){
  var out=[];
  if(isLeaf(n)){out.push(n);return out}
  (function w(x){x.children.forEach(function(c){
    if(isLeaf(c))out.push(c);else w(c)})})(n);
  return out;
}

export function treeLeaves(root){
  if(!root)return[];return leavesUnder(root)}

/** 整树是否“结束”：所有叶子已完成或已放弃。
 *  归档按钮只在这种情况下出现；空树不算完成。 */
export function isTreeComplete(root){
  const ls=treeLeaves(root);
  return ls.length>0 && ls.every(l=>l.progress>=1||l.abandoned);
}

/**
 * @param {Node} n
 * @returns {Node|null}
 */
export function nearestTop(n){
  for(var x=n;x;x=x.parent){if(x.lvl!=='month'&&x.lvl!=='week')return x}
  return null;
}

/**
 * @param {Node} root
 * @param {string} mk 月键 'YYYY-MM'
 * @returns {Node[]}
 */
export function monthTopEntries(root,mk){
  if(!root)return[];
  var out=[];
  (function w(n){n.children.forEach(function(c){
    if(c.abandoned||c.closed)return;   /* R73：已关闭分支不进分配区 */
    if(c.lvl!=='month'&&c.lvl!=='week'){
      if(c.assignM===mk)out.push(c);
      if(c.children.length)w(c);
    }
  })})(root);
  return out;
}

/**
 * P2 月度全任务视图的数据骨架（2026-11-06 · 三要素版，纯函数可单测）。
 * 月度页面只呈现三样：①分支名＋型 ②分支下的 Wood 任务 ③探针＋探针下的 Wood。
 * 口径：
 *  - 本月条目 = 排期主体卡型（task/probe/increment，缺省=task）且 assignM===mk 且非终态
 *    ——**含探针**（R95 探针可排期）；区容器（探索区/执行区/方法探针/目标探针）**不进月视图**；
 *  - 探针条目的子树（子探针＋Wood）由 probeSubtree 取，不按 assignM 过滤（探针内部=本月投入）；
 *  - 已被祖先条目（已分配探针）包含的条目不重复成卡（去重）；
 *  - 组内排序：Wood 在前、探针在后（对应 P2 §3.2 三要素枚举）。
 * @returns {Array<{branch:Node, self:boolean, cards:Node[]}>}
 */
export function monthPlanTree(root,mk,opts){
  if(!root)return[];
  /* 月度条目按卡型判定（任务/探针/增量；缺省=任务）——不用 isSched：
     探针带子探针/尝试后不是叶子，但仍是本月的排期单元（R95 的本意是卡型可排期）。 */
  var isCardKind=function(n){
    return n.kind==null||n.kind==='task'||n.kind==='probe'||n.kind==='increment';
  };
  /* 条目的月份：当前月页按 assignM（当前分配）；历史月页（opts.history，R133）按原分配——
     存放原任务：已完成的原样在，超时后已改排到别月的也还在。 */
  var monOf=opts&&opts.history?function(x){return origTimeline(x).month}:function(x){return x.assignM};
  var isEntry=function(n){
    return isCardKind(n)&&monOf(n)===mk&&!n.abandoned&&!n.closed&&!isTerminal(n);
  };
  /* 分组锚点=与 P1 顶层画布同口径的分支：一级分支 ＋ T4 spawn 出的执行子分支 */
  var isBranchAnchor=function(c){
    if(c.zone||c.lvl==='month'||c.lvl==='week')return false;
    if(c.parent===root)return true;
    return !!(c.parent&&c.parent.gov&&c.parent.gov.type==='T4'&&c.gov);
  };
  /* ① 收集本月条目 ＋ 分支锚点 ＋ 是否已被祖先条目包含 */
  var found=[];
  var hasExecInMonth=function(p){
    return (p.children||[]).some(function(x){
      return x.kind!=='probe'&&x.wlane==='exec'&&
        !x.abandoned&&!x.closed&&monOf(x)===mk;
    });
  };
  (function w(n,branch,inEntry){
    (n.children||[]).forEach(function(c){
      if(c.abandoned||c.closed)return;
      var b=isBranchAnchor(c)?c:branch;
      var mine=isEntry(c);
      /* 落定探针的执行 Wood＝真实任务（2026-11-06）：Wood 落了月的，
         探针作为容器隐式进月视图——带着它的 Wood 呈现（否则真实任务没有着落） */
      if(!mine&&!inEntry&&isProbe(c)&&c.probe&&c.probe.settled&&hasExecInMonth(c)){
        mine=true;
      }
      if(mine&&!inEntry)found.push({node:c,branch:b});
      /* month/week 层级的子树属于落周/落日作用域——不再下穿（节点本身仍算条目） */
      if(c.children&&c.children.length&&c.lvl!=='month'&&c.lvl!=='week')w(c,b,inEntry||mine);
    });
  })(root,null,false);
  /* ② 分支分组；分支自身被分配（空壳）也成组 */
  var byBranch=new Map();
  found.forEach(function(f){
    var key=f.branch||f.node;
    if(!byBranch.has(key))byBranch.set(key,{branch:key,cards:[],self:false});
    var g=byBranch.get(key);
    if(f.node===f.branch){g.self=true;return}   /* 分支自身=本月条目（空壳分支）：组即卡 */
    g.cards.push(f.node);
  });
  /* ③ 组内排序：Wood 在前、探针在后 */
  byBranch.forEach(function(g){
    g.cards.sort(function(a,b){
      return ((a.kind==='probe')?1:0)-((b.kind==='probe')?1:0);
    });
  });
  return Array.from(byBranch.values());
}

/** T3 当前目标 id（2026-11-06）：goalTree.sel 优先；缺省取最高版本 v 的目标。
 *  分支拖月＝只配「当前目标」下的 Wood（goalRef 相符），旧版本 Wood 保留。
 *  返回**字符串 id**（goalTree.goals 的键口径）——goalRef/sel 在数据里可能是数字，
 *  调用方一律 String(ref)===curGoal 比较，避免 5 vs "5" 造成的"当前版高亮丢失"。 */
export function t3CurrentGoal(branch){
  const gt=branch&&branch.goalTree;
  if(!gt||!gt.goals)return null;
  /* 最后一个版本永远是当前版本（2026-11-14 拍板）：忽略 sel，取最高 v */
  let best=null;
  Object.keys(gt.goals).forEach(function(id){
    const g=gt.goals[id];
    if(!best||((g.v||0)>(gt.goals[best].v||0)))best=id;
  });
  return best;
}

/** 探针的活跃子树（子探针＋Wood，递归；跳过终态）——月视图里挂在探针卡下。
 *  month/week 层级的后代仍显示（探针内部=本月投入），只是不再下穿。 */
export function probeSubtree(probe){
  var out=[];
  (function w(n){
    (n.children||[]).forEach(function(c){
      if(c.abandoned||c.closed)return;
      out.push(c);
      if(c.lvl!=='month'&&c.lvl!=='week')w(c);
    });
  })(probe||{children:[]});
  return out;
}

/**
 * @param {Node} t 顶层任务
 * @param {string} mk
 * @returns {number} 月度分解工时合计
 */
export function monthLeafSum(t,mk){
  var s=0;
  (function w(n){n.children.forEach(function(c){
    if(c.children.length)w(c);
    else if(c.lvl==='month'&&c.assignM===mk&&!c.abandoned&&!isTerminal(c))s+=c.hours||0;
  })})(t);
  return s;
}

/**
 * @param {Node} t
 * @param {string} mk
 * @returns {number}
 */
export function countMonthLeaves(t,mk){
  var c=0;
  (function w(n){n.children.forEach(function(x){
    if(x.children.length)w(x);
    else if(x.lvl==='month'&&x.assignM===mk&&!x.abandoned&&!isTerminal(x))c++;
  })})(t);
  return c;
}

/**
 * @param {Node} root
 * @param {string} mk
 * @returns {number}
 */
export function monthLoad(root,mk){
  if(!root)return 0;
  var s=0;
  monthTopEntries(root,mk).forEach(function(c){
    if(!c.children.length)s+=c.hours||0;
    else s+=monthLeafSum(c,mk);
  });
  (function w2(n){n.children.forEach(function(c){
    if(c.children.length)w2(c);
    else if(c.lvl==='month'&&c.assignM===mk&&!c.abandoned&&!isTerminal(c)){
      var t=nearestTop(c);
      if(!(t&&t!==root&&t.assignM===mk))s+=c.hours||0;
    }
  })})(root);
  return s;
}

/**
 * @param {Node} root
 * @param {string} mk
 * @returns {boolean}
 */
export function monthHasAssign(root,mk){
  if(!root)return false;
  return monthTopEntries(root,mk).length>0||monthLoad(root,mk)>0;
}

/**
 * @param {Node[]} roots
 * @param {string} wk 周键（周四日期串）
 * @returns {Node[]}
 */

/**
 * @param {Node[]} roots
 * @param {string} dayKey 'YYYY-MM-DD'
 * @returns {Node[]}
 */

/**
 * @param {Node[]} roots
 * @returns {Node[]}
 */

/**
 * @param {Node[]} roots
 * @param {string} dayKey
 * @returns {Node[]}
 */
export function pendingOverdue(roots,dayKey){
  var out=[];
  roots.forEach(function(root){
    treeLeaves(root).forEach(function(l){
      if(!isActive(l))return;            /* 终态子树 / 挂起分支：不催办 */
      var d=effTimeline(l).day;
      if(d&&d<dayKey&&!l.overdue&&!l.abandoned&&l.progress<1)
        out.push(l);
    });
  });
  return out;
}

/**
 * @param {Node[]} roots
 * @returns {Node[]}
 */
export function allLeaves(roots){
  if(!roots)return[]
  var out=[];
  roots.forEach(function(root){
    if(isLeaf(root)){out.push(root);return}
    out.push.apply(out,treeLeaves(root));
  });
  return out;
}

/**
 * 某周的任务叶集合（月度/周度域）——月详情周泡泡与周画布共用的口径：
 * 叶子的有效周（自身或最近祖先 assignW）命中该周，或补点落在本周。
 * 已分解的月度任务按其周级叶子计（父级非叶不重复计）。
 * @param {Node[]} roots
 * @param {string} wk 周键
 * @returns {Node[]}
 */
export function weekLeaves(roots,wk){
  var out=[];
  allLeaves(roots).forEach(function(l){
    if(!isActive(l))return;             /* 终态子树 / 挂起分支都不计入（node-status.isActive） */
    /* 口径＝有效时间线命中本周（effTimeline 沿父链取 assignW/assignD）；
       不按创建层级过滤——P1 建的卡（lvl=top）落周/落日同样是本周的活 */
    if(effTimeline(l).week===wk)out.push(l);
  });
  return out;
}

/**
 * 当日事项：有效落日（沿父链）或补点在该日的叶任务 + 落日临时任务。
 * 今日清单、补点满日灰显、周泡泡水位共用此口径。
 * @param {Node[]} roots
 * @param {string} dayKey 'YYYY-MM-DD'
 * @param {Object[]} [temps] 全局日程池
 * @returns {Node[]}
 */
export function dayItems(roots,dayKey,temps){
  var out=[];
  /* R17 展示层：归属按有效日 makeup||assignD（单日归属，不双列） */
  allLeaves(roots).forEach(function(l){
    if(!isActive(l))return;             /* 终态子树 / 挂起分支都不计入（node-status.isActive） */
    var d=effTimeline(l).day;
    if(d===dayKey)out.push(l);
  });
  /* 临时任务支持子级：只按叶子落日 */
  allLeaves(temps||[]).forEach(function(t){
    if(t.abandoned)return;
    if((effTimeline(t).day)===dayKey)out.push(t)});
  return out;
}

/**
 * R21 落果（展示层，不要求 overdue 标志）：
 * 有效日（makeup || 有效 assignD）在 weekKey 这一周 && 有效日 < dayKey(今天) && progress<1。
 * 含临时任务（有效日语义同树任务）。
 * @param {Node[]} roots
 * @param {Object[]} temps
 * @param {string} weekKey 查看日所属周
 * @param {string} dayKey 今天 'YYYY-MM-DD'
 * @returns {Node[]}
 */
export function fallenFruits(roots,temps,weekKey,dayKey){
  var out=[];
  allLeaves(roots).forEach(function(l){
    if(!isActive(l))return;             /* 终态子树 / 挂起分支都不计入（node-status.isActive） */
    var tl=effTimeline(l),d=tl.day;
    if(!d||l.progress>=1)return;
    if(tl.week===weekKey&&d<dayKey)out.push(l);
  });
  allLeaves(temps||[]).forEach(function(t){
    if(t.abandoned)return;
    var tl=effTimeline(t),d=tl.day;
    if(!d||t.progress>=1)return;
    if(tl.week===weekKey&&d<dayKey)out.push(t);
  });
  return out;
}

/**
 * R21 落叶堆（历史欠账）+ R58 跨周未落日欠账。
 * R21：有效日 < weekStart(本周起始日=周日) && 无有效补点 && progress<1。
 * R58：有效日为空、有效周为历史周（周起始日 < 本周起始日）&& 无有效补点 && progress<1。
 * 含临时任务；没有任何分配的临时任务不属于任何周期，不进落叶堆。
 * @param {Node[]} roots
 * @param {Object[]} temps
 * @param {string} weekStart 本周起始日 'YYYY-MM-DD'（weekDays(weekKey)[0]）
 * @param {string} dayKey 今天
 * @returns {Node[]}
 */
export function leafPile(roots,temps,weekStart,dayKey){
  var curM=timeOf(dayKey).m;            /* 当前月＝今天这周（周三）所属的月（R132） */
  var valid=function(n){
    if(n.progress>=1||n.abandoned)return false;
    if(!isActive(n))return false;      /* 终态子树 / 挂起分支：不计欠账 */
    var tl=effTimeline(n);
    if(tl.day)return tl.day<weekStart;               /* R21：日级历史欠账（补点已包含） */
    /* R58：没有有效日，但有效周已经是历史周 */
    if(tl.week)return weekDays(tl.week)[0]<weekStart;
    /* 月超时（模块 14 / R128）：只配了月、月已过期。探针不再豁免（与任务块同一套清算）。 */
    return !!tl.month&&tl.month<curM;
  };
  var out=allLeaves(roots).filter(valid);
  return out.concat(allLeaves(temps||[]).filter(valid));
}

/**
 * 当日已排工时（含临时/补点）。
 * @param {Node[]} roots
 * @param {string} dayKey
 * @param {Object[]} [temps]
 * @returns {number}
 */
export function dayHours(roots,dayKey,temps){
  return dayItems(roots,dayKey,temps).reduce(function(s,l){return s+(l.hours||0)},0);
}

/**
 * @param {Node} n
 * @returns {Node}
 */
export function treeOf(n){for(var x=n;x;x=x.parent)if(!x.parent)return x;return n}

/* ================= 周期清算（模块 14，R131 / R133，2026-12-01） ================= */

/** R131 周期账单（纯派生，不存档）：按**原分配**盘点落在某个周期里的全部任务块。
 *  level：'m' 月键 | 'w' 周键 | 'd' 日键。返回
 *  {total, done, here（未完成、仍在该周期）, moved（未完成、已改排到别处）, abandoned, out（终态 / 挂起里未完成的）}。
 *  历史页横幅用它结账。 */
export function periodStatement(roots,level,key,dayKey){
  var pick=function(tl){return level==='m'?tl.month:level==='w'?tl.week:tl.day};
  var s={total:0,done:0,here:0,moved:0,abandoned:0,out:0};
  allLeaves(roots).forEach(function(n){
    if(!isSchedCard(n)||pick(origTimeline(n))!==key)return;
    s.total++;
    if((n.progress||0)>=1)s.done++;
    else if(n.abandoned)s.abandoned++;
    else if(!isActive(n))s.out++;
    else if(pick(effTimeline(n))===key)s.here++;
    else s.moved++;
  });
  return s;
}

/** R133 入口的数据：有任务块记录过的全部月份（按原分配，任何状态都算），新的在前。 */
export function monthsWithData(roots){
  var set={};
  allLeaves(roots).forEach(function(n){
    if(!isSchedCard(n))return;
    var m=origTimeline(n).month;
    if(m)set[m]=1;
  });
  return Object.keys(set).sort().reverse();
}
