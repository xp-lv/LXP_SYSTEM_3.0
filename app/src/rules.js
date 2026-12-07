/**
 * @file 规则引擎——不变量守卫 + undo/redo 快照栈
 * 全部纯函数，node 可测。mutations.js 消费这些原语。
 */

/**
 * 在写操作前校验域模型不变量，违规抛 Error（被视图错误边界接住）。
 * @param {Object} node - 目标节点
 * @param {Object} patch - 补丁对象（字段名→新值）
 * @throws {Error} 顶级>3级 / 月度assignM冻结 / temp入树 / 容器直改工时
 */
export function assertInvariant(node,patch){
  if(!node)return;
  const p=patch||{};
  /* 顶层深度封顶（R2）已于 2026-11-05 移除：Wood 分解深度不限——粒度底线是 0.5–8h 带宽
     （R24 提示），不是层数。 */
  if(node.lvl==='month'&&p.assignM!==undefined&&node.assignM&&p.assignM!==node.assignM)
    throw new Error('月度任务的月份锚点已冻结为 '+node.assignM);
  if(p.lvl==='temp'&&node.parent)
    throw new Error('临时任务不挂任务树');
  if(p.hours!==undefined&&node.children&&node.children.length>0)
    throw new Error('容器节点的工时由子任务汇总，不可直接修改');
  /* 周度两层封顶（2026-12-03 撤）：R101 废除「周域只排不建」、R3 的「周内结构微切 ≤1 层」
     降为层级建议以后，这条硬拦截与四页通用的「往下建卡」相抵——第三层叶子在下一次建卡时
     会被这里拒掉（用户报的「周度叶子没有＋」根因之一）。保留语义：R24 的 0.5–8h 粒度提示。 */
  /* —— 方法论治理（模块 12 一期）—— */
  /* R59（管线细化）：定型作用于分支——一级分支可为未分解空壳（建分支→定型→配月后
     才 Wood 分解）；树根、特殊叶（探针/里程碑）、更深的叶任务不可 */
  if(p.gov!==undefined){
    let d=0;for(let x=node.parent;x;x=x.parent)d++;
    if(!(node.parent&&!node.kind&&(d===1||!node.leaf)))
      throw new Error('定型只作用于分支：一级分支（可为空壳）或更深的容器（树根/叶任务/探针不可，R59）');
  }
  /* R77：里程碑零工时状态锚，progress 写入拒绝（无"完成"语义） */
  if(node.kind==='milestone'&&(p.progress!==undefined||p.hours!==undefined))
    throw new Error('里程碑是派生点亮的状态锚，不可勾选完成或改工时');
  /* 探针以「落定」为唯一完成通道（AI-DOC/11 M3：结论必填），不直接勾选 */
  if(node.kind==='probe'&&p.progress!==undefined)
    throw new Error('探针以「落定」结束（结论+继续/放弃），不直接勾选完成');
  /* 探针建卡走专门入口（名额与必填校验在 addProbe） */
  if(p.kind==='probe')
    throw new Error('探针卡请用「建探针卡」入口创建（校验问题/放弃条件与名额）');
}

/**
 * 创建 undo/redo 快照栈。
 * @param {number} [maxSize=50] - 最大深度
 * @returns {{push:Function,undo:Function,redo:Function,map:Function,dropStale:Function,undoTop:Object|null,redoTop:Object|null,canUndo:boolean,canRedo:boolean,depth:number}}
 */
export function createUndoStack(maxSize){
  const max=maxSize||50;
  const undoS=[];const redoS=[];
  return{
    /** @param {Object} snapshot */
    push(snapshot){
      undoS.push(snapshot);
      if(undoS.length>max)undoS.shift();
      redoS.length=0;
    },
    /**
     * @param {Object} current - 当前状态快照
     * @returns {Object|null} 上一个快照，空栈返回 null
     */
    undo(current){
      if(!undoS.length)return null;
      redoS.push(current);
      return undoS.pop();
    },
    /**
     * @param {Object} current
     * @returns {Object|null}
     */
    redo(current){
      if(!redoS.length)return null;
      undoS.push(current);
      return redoS.pop();
    },
    /** 对栈里每个快照（撤销侧与重做侧）就地改写——文档整体替换时用来重定位（见 mutations.rebaseUndoStack）。 */
    map(fn){undoS.forEach(fn);redoS.forEach(fn)},
    /** 栈顶那条作废（它所属的树已经不在了）：直接丢掉，不进对侧栈——此前是拿一份"现状"顶进对侧栈再跳过，重做时会多出一步空操作 */
    dropStale(side){const s=side==='redo'?redoS:undoS;if(s.length)s.pop()},
    /** 栈顶那条快照属于哪棵树（只看一眼，不取出来）：撤销 / 重做前要先知道给哪棵树拍反向快照（2026-12-04 跨树落日） */
    get undoTop(){return undoS.length?undoS[undoS.length-1]:null},
    get redoTop(){return redoS.length?redoS[redoS.length-1]:null},
    get canUndo(){return undoS.length>0},
    get canRedo(){return redoS.length>0},
    get depth(){return undoS.length}
  };
}

/* ================= 节点字段分类（撤销快照的依据） =================
   节点对象上除了原子数据，还挂着两类不该进快照的东西：
     · 结构/派生：parent children depth（恢复时重建）+ derive 的产物
       （H buckets pct agg leafCount redCount）
     · 运行期：渲染层写上去的 pos，以及一切下划线开头的界面状态
       （_p1fold _collapsed _y _rec …）
   规则只有一条：**不是下划线开头、且不在下面名单里的自有字段，都是原子数据，整体进快照。**
   此前快照靠手工列举字段名——suspendedAt / extWaitAt / extWaitDue / t3drop 写进了存档却
   没进快照，一次无关编辑再撤销就把它们丢了。按规则收录后，新增字段不可能再漏。
   存档（persistence.serializeTree）写的每个字段名都落在"原子"这一类里，由
   tests/run.mjs 的「存档字段 ⊆ 快照字段」用例守住。 */
const NOT_ATOMIC=new Set(['parent','children','depth',
  'H','buckets','pct','agg','leafCount','redCount','pos']);
export function isAtomicField(name){
  return typeof name==='string'&&name.length>0&&name[0]!=='_'&&!NOT_ATOMIC.has(name);
}
/* 对象深拷贝：快照不能和活动节点共享引用（旧快照里 gov/contract/lock/closed 是浅拷贝，
   之后原地改 node.gov.due 之类会连带改掉快照，撤销就还原不回来） */
function cloneValue(v){
  if(v===null||typeof v!=='object')return v;
  try{return JSON.parse(JSON.stringify(v))}catch(e){return v}
}
function atomicFields(n){
  const o={};
  for(const k of Object.keys(n)){
    if(!isAtomicField(k))continue;
    const v=n[k];
    if(v===undefined)continue;
    o[k]=cloneValue(v);
  }
  return o;
}

/**
 * 生成节点快照：全部原子字段（深拷贝）+ 子树。
 * @param {Object} n
 * @returns {Object}
 */
export function snapNode(n){
  return Object.assign(atomicFields(n),{children:(n.children||[]).map(snapNode)});
}

/**
 * 从快照恢复节点树（重建 parent 指针）。字段按快照原样还原，不做缺省值规整——
 * 撤销要做到"还原成改动前的样子"，而不是"规整后的等价形式"。
 * @param {Object} snap
 * @returns {Object}
 */
export function reviveNode(snap){
  const n=Object.assign(atomicFields(snap),{children:[]});
  (snap.children||[]).forEach(c=>{
    const child=reviveNode(c);child.parent=n;n.children.push(child);
  });
  return n;
}
