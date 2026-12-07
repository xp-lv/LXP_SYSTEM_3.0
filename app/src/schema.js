/* ================= schema.js — 存档契约的类型与深度校验（P3） =================
   对齐 docs/design/6-数据契约.md（schema v3 + §J 治理扩展）。
   persistence.validate() 只做浅判（schema 版本 + 顶层数组）；这里补全
   字段级深校验：节点必需字段、治理/探针/依赖/终点的形状。
   validateDocDeep(doc) 返回问题列表（空数组=通过），不抛异常。 */

/** @typedef {'task'|'probe'|'milestone'|'increment'} NodeKind */

/**
 * @typedef {Object} PlainNode
 * @property {number} id
 * @property {string} title
 * @property {boolean} [leaf]
 * @property {number} [hours]            工时（叶子；0.5–8h 带宽 R24，0=里程碑语义外恒正）
 * @property {string} [assignM]          月键 YYYY-MM
 * @property {string} [assignW]          周键 YYYY-MM-DD（周三锚）
 * @property {string} [assignD]          日键 YYYY-MM-DD
 * @property {NodeKind} [kind]           卡型（缺省=task）
 * @property {'explore'|'execute'|'method'|'goal'} [zone]  T2 两区 / T4 双探针域
 * @property {{type:'T1'|'T2'|'T3'|'T4',typedAt:?number,goal:number[3],method:number[3],due:boolean,retypedFrom:?string}} [gov]
 * @property {{question:string,buy:'method'|'goal',goCond:string,stopCond:string,rolls:number,settled:?{outcome:string,conclusion:string,at:number}}} [probe]
 * @property {number[]} [dependsOn]      依赖节点 id（限同树、无环 R69）
 * @property {boolean} [extWait]         外部等待（R70）
 * @property {{kind:'satisfied'|'abandoned',at:number,note?:string}} [closed]  分支终点（R73）
 * @property {PlainNode[]} [children]
 */

/**
 * @typedef {Object} PlainDoc
 * @property {3} schema
 * @property {Array<{id:number,name:string,trees:number[]}>} domains
 * @property {{id:number,name:string}} active
 * @property {PlainNode[]} trees
 * @property {Object} island
 * @property {Array<Object>} [temps]
 * @property {{day:number,weekend:number}|null} [caps]
 */

var KINDS=['task','probe','milestone','increment'];
var TYPES=['T1','T2','T3','T4'];
var DAY=/^\d{4}-\d{2}-\d{2}$/;
var MON=/^\d{4}-\d{2}$/;

function isObj(x){return !!x&&typeof x==='object'&&!Array.isArray(x)}
function key(o,k){return Object.prototype.hasOwnProperty.call(o,k)}

/* 单个节点（含递归子树）的字段校验；path 形如 trees[2].children[0] */
function checkNode(n,path,issues,ctx){
  if(!isObj(n)){issues.push(path+': 不是对象');return}
  if(!key(n,'id')||typeof n.id!=='number')issues.push(path+': 缺 id 或非数字');
  else{
    if(ctx.ids.has(n.id))issues.push(path+': id 重复('+n.id+')');
    ctx.ids.add(n.id);
  }
  if(!key(n,'title')||typeof n.title!=='string'||!n.title.trim())issues.push(path+': 缺 title 或为空');
  if(n.children!=null&&!Array.isArray(n.children))issues.push(path+': children 非数组');
  if(n.kind!=null&&KINDS.indexOf(n.kind)<0)issues.push(path+': kind 非法('+n.kind+')');
  if(n.zone!=null&&['explore','execute','method','goal'].indexOf(n.zone)<0)issues.push(path+': zone 非法('+n.zone+')');
  if(n.hours!=null&&(typeof n.hours!=='number'||n.hours<0))issues.push(path+': hours 非数字或为负');
  if(n.assignM!=null&&!MON.test(String(n.assignM)))issues.push(path+': assignM 非月键('+n.assignM+')');
  if(n.extWaitDue!=null&&!DAY.test(String(n.extWaitDue)))issues.push(path+': extWaitDue 非日键('+n.extWaitDue+')');
  if(n.extWaitAt!=null&&typeof n.extWaitAt!=='number')issues.push(path+': extWaitAt 非数字');
  if(n.suspendedAt!=null&&typeof n.suspendedAt!=='number')issues.push(path+': suspendedAt 非数字');
  if(n.assignW!=null&&!DAY.test(String(n.assignW)))issues.push(path+': assignW 非日键('+n.assignW+')');
  if(n.assignD!=null&&!DAY.test(String(n.assignD)))issues.push(path+': assignD 非日键('+n.assignD+')');
  if(n.makeup!=null&&!DAY.test(String(n.makeup)))issues.push(path+': makeup 非日键('+n.makeup+')');
  if(n.orig!=null){                 /* 原分配快照（模块 14 / R134）：{m 月键, w 周键, d 日键, at}，子键可空 */
    if(!isObj(n.orig))issues.push(path+': orig 非对象');
    else['m','w','d'].forEach(function(k){
      var v=n.orig[k];
      if(v!=null&&(k==='m'?!MON.test(String(v)):!DAY.test(String(v))))issues.push(path+': orig.'+k+' 键非法('+v+')');
    });
  }
  if(n.dependsOn!=null){
    if(!Array.isArray(n.dependsOn))issues.push(path+': dependsOn 非数组');
    else n.dependsOn.forEach(function(d){
      if(typeof d!=='number')issues.push(path+': dependsOn 含非数字('+d+')');
      else ctx.deps.push({from:n.id,to:d,path:path});
    });
  }
  if(n.gov!=null){
    var g=n.gov;
    if(!isObj(g)||TYPES.indexOf(g.type)<0)issues.push(path+': gov.type 非法');
    else{
      if(g.goal&&!Array.isArray(g.goal))issues.push(path+': gov.goal 非数组');
      if(g.method&&!Array.isArray(g.method))issues.push(path+': gov.method 非数组');
      if(g.unknowns!=null){
        if(!Array.isArray(g.unknowns))issues.push(path+': gov.unknowns 非数组');
        else if(g.unknowns.some(function(x){return typeof x!=='string'}))
          issues.push(path+': gov.unknowns 含非字符串');
      }
    }
  }
  if(n.probe!=null){
    var p=n.probe;
    if(!isObj(p))issues.push(path+': probe 非对象');
    else{
      if(typeof p.question!=='string'||!p.question.trim())issues.push(path+': probe.question 缺失');
      if(p.buy!=null&&p.buy!=='method'&&p.buy!=='goal')issues.push(path+': probe.buy 非法('+p.buy+')');
      if(!p.settled&&(typeof p.stopCond!=='string'||!p.stopCond.trim()))issues.push(path+': probe.stopCond 缺失（GV6 必填）');
      if(p.settled&&!isObj(p.settled))issues.push(path+': probe.settled 非对象');
    }
  }
  if(n.inc!=null&&(!isObj(n.inc)||typeof n.inc.verify!=='string'))
    issues.push(path+': inc 形状非法（verify 应为字符串）');
  if(n.closed!=null){
    var c=n.closed;
    if(!isObj(c)||(c.kind!=='satisfied'&&c.kind!=='abandoned'))issues.push(path+': closed.kind 非法');
  }
  if(n.children)for(var i=0;i<n.children.length;i++)
    checkNode(n.children[i],path+'.children['+i+']',issues,ctx);
}

/* "结构性"问题的特征：节点不是对象 / 没有数字 id / id 重复 / children 不是数组。
   这些才会真正破坏多设备合并（按 id 合并）与载入；其余（空标题、非法日期键……）是数据质量问题，
   客户端在个别入口下会产生它们（例如新增子级后不输入直接失焦），不该因此拒收整份文档。 */
var HARD_ISSUE=/不是对象|缺 id|id 重复|children 非数组|trees 非数组/;

/** 深校验整份存档文档（schema v3）。
 *  opts.hardOnly=true 只返回结构性问题——服务端整包写入时用这一档（见 server.js PUT /api/data）。
 *  @returns {string[]} 问题列表，空=通过 */
export function validateDocDeep(doc,opts){
  var issues=[],ctx={ids:new Set(),deps:[]};
  if(!isObj(doc)){return['文档: 不是对象']}
  if(doc.schema!==3)issues.push('文档: schema='+doc.schema+'（深校验只认 v3；v2 由浅校验兼容）');
  if(!Array.isArray(doc.domains)||!doc.domains.length)issues.push('文档: domains 缺失或为空');
  if(!Array.isArray(doc.trees))issues.push('文档: trees 非数组');
  if(!isObj(doc.island))issues.push('文档: island 缺失');
  if(doc.caps!=null&&(!isObj(doc.caps)||typeof doc.caps.day!=='number'))
    issues.push('文档: caps 形状非法');
  if(Array.isArray(doc.temps))
    doc.temps.forEach(function(t,i){
      if(!isObj(t)||typeof t.id!=='number')issues.push('temps['+i+']: 缺 id');
      else{
        if(ctx.ids.has(t.id))issues.push('temps['+i+']: id 重复('+t.id+')');
        ctx.ids.add(t.id);
      }
      if(!isObj(t)||typeof t.title!=='string')issues.push('temps['+i+']: 缺 title');
    });
  if(Array.isArray(doc.trees))
    doc.trees.forEach(function(t,i){checkNode(t,'trees['+i+']',issues,ctx)});
  /* 依赖目标必须存在（限同树在运行期由 wouldCycle/交互保证，这里查 id 存在性） */
  ctx.deps.forEach(function(d){
    if(!ctx.ids.has(d.to))issues.push(d.path+': dependsOn 指向不存在 id('+d.to+')');
  });
  return opts&&opts.hardOnly?issues.filter(function(s){return HARD_ISSUE.test(s)}):issues;
}
