/**
 * @file 统一变更管线（R98，12.12 收敛 / 07 数据模块）
 * 一切写入：pre-validators 链 → 原子执行（beginWrite 统一入口，由 mutations 收口）
 *           → post-derives（事件值快照→计量→派生重算，由 mutations.refresh 收口）
 * 现存的校验器只有两个：终态只读（R106）与结构不变量（R95）。
 * 2026-11-05 拍板移除了锁 / 型门槛 / 卡型三个校验器（原则「入口即约束」：＋在哪里就只出
 * 那里的卡型表单）；2026-11 又把锁与冻结机制整体删除。终态只读另经 mutations.beginWrite
 * 对所有写原语强制，不依赖各原语是否走这条管线。
 * 规则出处：docs/design/5-业务规则 R95/R106（R62/R63/R84/R85/R102 已退役）。
 */
import {closedAncestor} from './governance.js';
import {assertInvariant} from './rules.js';


/* ============ 动作上下文（原语声明式传入） ============
 * ctx = {
 *   action: 'createChild'|'schedule'|'unassign'|'makeup'|'batchMonth'|'gov'|'complete'|'rename'|'remove',
 *   node:   目标节点（createChild 时=父节点）,
 *   child:  {kind, sched?} 新建卡的类别（createChild 时）,
 *   patch:  字段补丁（schedule/complete/rename 等）,
 *   opts:   原语选项（noUndo 等；校验器不读）,
 *   root:   所属树根（事件写入用；缺省由 treeOf 推导）
 * }
 * ==================================================== */

/** R106 终态只读的单一判定：自身或任一祖先已 closed → 该子树内禁一切写。
 *  唯一出口是撤销终点（reopenBranch 不经此处）。临时任务不受限。
 *  两条使用路径共用这一个函数：管线校验器 closedReadonly（按 ctx 走管线的原语）与
 *  mutations.beginWrite（所有写原语的统一入口）。 */
export function isWritable(n){
  return !n||n.lvl==='temp'||!closedAncestor(n);
}
export function assertWritable(n){
  if(isWritable(n))return;
  const c=closedAncestor(n);
  if(c)throw new Error('终态分支只读（R106）——「'+c.title+'」已'+
    (c.closed.kind==='satisfied'?'满意即止':'放弃关闭')+'；唯一出口是撤销终点');
}

const validators=[];   /* {id, order, check(ctx) -> Error|void}，order 小者先 */
let _seq=0;
export function registerValidator(id,order,check){
  validators.push({id,order,check,_s:_seq++});
  validators.sort((a,b)=>a.order-b.order||a._s-b._s);
}
/** 全链校验：返回首个违规。校验器没有可越过项——终态只读（R106）是处置义务。 */
export function preCheck(ctx){
  for(const v of validators){
    const err=v.check(ctx||{});
    if(err)return{ok:false,validator:v.id,error:err};
  }
  return{ok:true};
}
/** 便捷守卫：违规直接 throw（供 mutations 收口层使用）。 */
export function guardWrite(ctx){
  const r=preCheck(ctx);
  if(!r.ok)throw r.error;
  return r;
}
/* ====== R103 迁移门槛查询（供 gov 原语直接调用；R102 冻结门槛已随冻结机制删除） ====== */
import {probeUnsettled} from './governance.js';
/** 未落定探针清单（含子探针）——R103 迁移门槛的证据列举。 */
export function unsettledProbes(branch){
  const out=[];
  (function w(n){
    if(probeUnsettled(n))out.push(n);
    (n.children||[]).forEach(w);
  })(branch||{children:[]});
  return out;
}

/* ================= validator 注册（顺序即规则链） ================= */

/* ① 终态只读（R106）——最高优先：终态分支禁一切写（撤销终点 reopen 不经管线） */
registerValidator('closedReadonly',5,function(ctx){
  if(ctx.action==='reopen'||ctx.action==='gov')return;
  try{assertWritable(ctx.node)}catch(e){return e}
});

/* ② ~~封锁~~ / ③ ~~型门槛 R84~~ / ④ ~~卡型匹配 R85~~（2026-11-05 全部移除）：
   设计原则改为「每个入口单独设计点击逻辑」——＋在哪里就只出该处的卡型表单
   （探索区＋=探针表单、执行区＋=Wood 定刀、探针＋=子探针、T3＝增量、未定型＝定型表单），
   入口即约束，不再走通用通道后 throw。write-pipeline 只保留终态只读与结构不变量。
   （下方校验器已删除；effTypeOf/effZone 等判定函数仍在 governance 供 UI 路由用。） */

/* ⑤ 结构不变量（R95 ctx 化后的 rules 兜底；patch 存在时执行） */
registerValidator('invariant',50,function(ctx){
  if(!ctx.patch||!ctx.node)return;
  assertInvariant(ctx.node,ctx.patch);
});

/* 注：名额/预算（R86/R87）在 addProbe 内由 governance 计数执行——管线校验需跨节点聚合
   并给出"分支名+探针问题"级错误信息，保留在原语内最准确；本管线职责边界=横切单点判定
  （只读/锁/型/卡型/不变量）。见 12.12 §四注。 */
