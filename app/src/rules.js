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
  /* ~~顶层3级封顶~~（R2，2026-11-05 移除）：四页面化后 P1 画布只呈现分支层，
     深度封顶失去场景；Wood 分解深度不限——粒度底线是 0.5–8h 带宽（R24 提示），
     不是层数。分支详情下探逐层可建可操作。 */
  if(false&&p.lvl==='top'&&node.depth>=2)
    throw new Error('顶级目标最多3级（当前深度'+node.depth+'），请在月度详情做月度分解');
  if(node.lvl==='month'&&p.assignM!==undefined&&node.assignM&&p.assignM!==node.assignM)
    throw new Error('月度任务的月份锚点已冻结为 '+node.assignM);
  if(p.lvl==='temp'&&node.parent)
    throw new Error('临时任务不挂任务树');
  if(p.hours!==undefined&&node.children&&node.children.length>0)
    throw new Error('容器节点的工时由子任务汇总，不可直接修改');
  /* 周度两层封顶：只拦「在二层周任务下再创建子级」（patch 带 lvl=week 的写入），
     不影响对已存在二层节点的普通修改（工时/进度/补点） */
  if(p.lvl==='week'&&node.lvl==='week'&&node.parent&&node.parent.lvl==='week')
    throw new Error('周度分解最多两层');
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
 * @returns {{push:Function,undo:Function,redo:Function,canUndo:boolean,canRedo:boolean,depth:number}}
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
    get canUndo(){return undoS.length>0},
    get canRedo(){return redoS.length>0},
    get depth(){return undoS.length}
  };
}

/**
 * 生成节点快照（仅原子字段，不含派生/parent/pos）。
 * @param {Object} n
 * @returns {Object}
 */
export function snapNode(n){
  return{id:n.id,title:n.title,leaf:!!n.leaf,hours:n.hours,lvl:n.lvl,
    progress:n.progress||0,overdue:!!n.overdue,abandoned:!!n.abandoned,
    completedAt:n.completedAt||null,
    assignM:n.assignM||null,assignW:n.assignW||null,assignD:n.assignD||null,
    makeup:n.makeup||null,order:n.order!=null?n.order:null,
    wOrder:n.wOrder!=null?n.wOrder:null,
    checklist:(n.checklist||null)&&n.checklist.map(c=>({t:c.t,done:!!c.done})),
    /* 治理扩展（schema v3 §J1/§J4；可缺省） */
    kind:n.kind||null,gov:n.gov||null,frozen:n.frozen||null,
    contract:n.contract||null,lock:n.lock||null,zone:n.zone||null,
    inc:n.inc?{verify:n.inc.verify}:null,
    probe:n.probe?JSON.parse(JSON.stringify(n.probe)):null,
    dependsOn:(n.dependsOn&&n.dependsOn.length)?n.dependsOn.slice():null,
    extWait:!!n.extWait,extWaitState:n.extWaitState||null,due:n.due||null,
    wlane:n.wlane||null,                            /* 探针下 Wood：'try'探索期 / 'exec'落定后执行 */
    goalRef:n.goalRef||null,                        /* T3：Wood 卡所属的目标版本 id */
    goalTree:n.goalTree?JSON.parse(JSON.stringify(n.goalTree)):null,  /* T3 目标版本树（分支持有） */
    closed:n.closed||null,closeNote:n.closeNote||null,
    children:(n.children||[]).map(snapNode)};
}

/**
 * 从快照恢复节点树（重建 parent 指针）。
 * @param {Object} snap
 * @returns {Object}
 */
export function reviveNode(snap){
  const n={id:snap.id,title:snap.title,leaf:!!snap.leaf,hours:snap.hours,
    lvl:snap.lvl,progress:snap.progress||0,
    overdue:!!snap.overdue,abandoned:!!snap.abandoned,
    completedAt:snap.completedAt||null,
    assignM:snap.assignM,assignW:snap.assignW,
    assignD:snap.assignD,makeup:snap.makeup||null,
    order:snap.order!=null?snap.order:null,
    wOrder:snap.wOrder!=null?snap.wOrder:null,
    checklist:(snap.checklist||null)&&snap.checklist.map(c=>({t:c.t,done:!!c.done})),
    /* 治理扩展（schema v3 §J1/§J4；缺省=普通任务·未治理） */
    kind:snap.kind||null,gov:snap.gov||null,frozen:snap.frozen||null,
    contract:snap.contract||null,lock:snap.lock||null,zone:snap.zone||null,
    inc:snap.inc?{verify:snap.inc.verify}:null,
    probe:snap.probe?JSON.parse(JSON.stringify(snap.probe)):null,
    dependsOn:(snap.dependsOn&&snap.dependsOn.length)?snap.dependsOn.slice():null,
    extWait:!!snap.extWait,extWaitState:snap.extWaitState||null,due:snap.due||null,
    wlane:snap.wlane||null,
    goalRef:snap.goalRef||null,
    goalTree:snap.goalTree?JSON.parse(JSON.stringify(snap.goalTree)):null,
    closed:snap.closed||null,closeNote:snap.closeNote||null,
    children:[]};
  (snap.children||[]).forEach(c=>{
    const child=reviveNode(c);child.parent=n;n.children.push(child);
  });
  return n;
}
