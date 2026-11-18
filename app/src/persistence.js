import {derive} from './data.js';
import {validateDocDeep} from './schema.js';

/* ================= 持久化（schema v3，redesign《6-数据契约》§J） =================
   存档根 = { schema:3, savedAt,
     domains:[{id,name,color}],            领域=纯数据分组
     trees:[nodePlain…(根带 domainId/goalVersions/events)],  全部树平铺
     island:{ treeSlots:[{x,z,h,r,treeId}] },  单岛坑位表（treeId=null 墓碑）
     active:{domainId,treeId},             id 引用（弃用旧数组下标）
     temps, caps, orchard, exec }          exec=执行区状态（05.6 v10，随文档同步）

   v3 相对 v2（R82/H4）：节点/树根增治理扩展（§J1/§J2，全部可缺省）；
   v2 存档兼容载入（治理字段全缺省=未定型/普通任务，不迁移），程序写出升 schema=3；
   版本更高仍拒载（H1）。序列化为纯函数（派生字段不入档）。 */

const KEY='lxp_redesign';
const PREF='lxp_redesign.prefs';
/* 用户偏好（提示条记忆等）——存储单拥有者的唯一例外通道 */
export function getPref(k){try{return JSON.parse(localStorage.getItem(PREF)||'{}')[k]}catch(e){return null}}
export function setPref(k,v){try{const o=JSON.parse(localStorage.getItem(PREF)||'{}');o[k]=v;localStorage.setItem(PREF,JSON.stringify(o))}catch(e){}}
const BAK='lxp_redesign.bak';
const LEGACY='lxp.v1';   /* 旧 app 存档键：不迁移（H1 已定），但要告知用户 */

/* —— 纯序列化（原子字段） —— */
export function serializeTree(root){
  function plain(n){
    const o={id:n.id,title:n.title};
    if(n.leaf)o.leaf=true;
    if(n.hours!=null)o.hours=n.hours;
    if(n.lvl)o.lvl=n.lvl;
    if(n.progress){o.progress=1;if(n.completedAt)o.completedAt=n.completedAt;}
    if(n.overdue)o.overdue=true;
    if(n.abandoned)o.abandoned=true;
    if(n.t3drop)o.t3drop=true;   /* T3 出新版放弃的旧版已排期任务（留档标记） */
    if(n.assignM)o.assignM=n.assignM;
    if(n.assignW)o.assignW=n.assignW;
    if(n.assignD)o.assignD=n.assignD;
    if(n.makeup)o.makeup=n.makeup;
    if(n.order!=null)o.order=n.order;
    if(n.wOrder!=null)o.wOrder=n.wOrder;
    if(n.checklist)o.checklist=n.checklist.map(c=>({t:c.t,done:!!c.done}));
    /* 治理扩展（§J1/§J4，falsy-omit，旧数据零负担） */
    if(n.kind)o.kind=n.kind;
    if(n.zone)o.zone=n.zone;
    if(n.inc)o.inc={verify:n.inc.verify};
    if(n.gov)o.gov={type:n.gov.type,typedAt:n.gov.typedAt,
      goal:n.gov.goal&&n.gov.goal.slice(),method:n.gov.method&&n.gov.method.slice(),
      due:!!n.gov.due,retypedFrom:n.gov.retypedFrom||undefined};
    /* 已知未知清单（T2/T4 探针种子）：此前漏序列化，保存/加载即丢失 */
    if(n.gov&&n.gov.unknowns&&n.gov.unknowns.length)
      o.gov.unknowns=n.gov.unknowns.slice();
    if(n.frozen)o.frozen=n.frozen;
    if(n.contract)o.contract={end:n.contract.end,due:n.contract.due||undefined,
      nonGoals:n.contract.nonGoals&&n.contract.nonGoals.slice()};
    if(n.lock)o.lock={scope:n.lock.scope,mode:n.lock.mode,reason:n.lock.reason||undefined};
    if(n.probe)o.probe=JSON.parse(JSON.stringify(n.probe));
    if(n.dependsOn&&n.dependsOn.length)o.dependsOn=n.dependsOn.slice();
    if(n.extWait)o.extWait=true;
    if(n.extWaitState)o.extWaitState=n.extWaitState;
    if(n.extWaitAt)o.extWaitAt=n.extWaitAt;      /* 外等标记时刻 */
    if(n.extWaitDue)o.extWaitDue=n.extWaitDue;   /* 外等预计返回日 */
    if(n.suspendedAt)o.suspendedAt=n.suspendedAt;/* 分支挂起时刻 */
    if(n.due)o.due=n.due;
    if(n.wlane)o.wlane=n.wlane;                                  /* 探针 Wood 巷道 */
    if(n.goalRef)o.goalRef=n.goalRef;                            /* T3 Wood 归属目标 */
    if(n.goalTree)o.goalTree=JSON.parse(JSON.stringify(n.goalTree)); /* T3 目标版本树 */
    if(n.closed)o.closed={kind:n.closed.kind,at:n.closed.at,note:n.closed.note||undefined};
    if(n.closeNote)o.closeNote=n.closeNote;
    if(n.children&&n.children.length)o.children=n.children.map(plain);
    return o;
  }
  const o=plain(root);
  if(root.domainId!=null)o.domainId=root.domainId;
  if(root.goalVersions&&root.goalVersions.length)
    o.goalVersions=root.goalVersions.map(v=>({id:v.id, v:v.v,at:v.at,goal:v.goal,verify:v.verify||''}));
  if(root.events&&root.events.length)
    o.events=root.events.map(e=>({id:e.id,type:e.type,nid:e.nid!=null?e.nid:undefined,
      at:e.at,note:e.note||undefined,
      ref:e.ref?{id:e.ref.id,title:e.ref.title,kind:e.ref.kind||undefined,effType:e.ref.effType||undefined}:undefined}));
  return o;
}
export function deserializeTree(p){
  const root=revive(p,null,0);
  derive(root);
  if(p.domainId!=null)root.domainId=p.domainId;
  /* 治理账本载入：goalVersions 按 v、events 按 at+序 回填确定性 id——
     多设备三向合并按 id 求并集（R76：事件只追加不覆盖） */
  if(p.goalVersions)root.goalVersions=p.goalVersions.map(v=>
    Object.assign({},v,{id:v.id!=null?v.id:('gv-'+v.v)}));
  if(p.events)root.events=p.events.map((e,i)=>
    Object.assign({},e,{id:e.id!=null?e.id:((e.at||0)+'-'+i)}));
  return root;
}
function revive(p,parent,depth){
  const n={id:p.id,title:p.title,depth:depth,parent:parent,
    children:[],leaf:!!p.leaf,
    progress:p.progress?1:0,overdue:!!p.overdue,
    abandoned:!!p.abandoned,
    t3drop:!!p.t3drop,
    completedAt:p.completedAt||null,
    hours:p.hours!=null?+p.hours:2};
  if(p.lvl)n.lvl=p.lvl;
  if(p.assignM)n.assignM=p.assignM;
  if(p.assignW)n.assignW=p.assignW;
  if(p.assignD)n.assignD=p.assignD;
  if(p.makeup)n.makeup=p.makeup;
  if(p.order!=null)n.order=p.order;
  if(p.wOrder!=null)n.wOrder=p.wOrder;
  if(p.checklist)n.checklist=p.checklist.map(c=>({t:c.t,done:!!c.done}));
  /* 治理扩展（§J1/§J4；缺省=普通任务·未治理） */
  if(p.kind)n.kind=p.kind;
  if(p.zone)n.zone=p.zone;
  if(p.inc)n.inc={verify:p.inc.verify};
  if(p.gov)n.gov={type:p.gov.type,typedAt:p.gov.typedAt||null,
    goal:p.gov.goal||[0,0,0],method:p.gov.method||[0,0,0],due:!!p.gov.due,
    retypedFrom:p.gov.retypedFrom||null,
    unknowns:Array.isArray(p.gov.unknowns)?p.gov.unknowns.slice():[]};
  if(p.frozen)n.frozen=p.frozen;
  if(p.contract)n.contract={end:p.contract.end,due:p.contract.due||null,
    nonGoals:p.contract.nonGoals||null};
  if(p.lock)n.lock={scope:p.lock.scope,mode:p.lock.mode,reason:p.lock.reason||null};
  if(p.probe)n.probe=JSON.parse(JSON.stringify(p.probe));
  if(p.dependsOn&&p.dependsOn.length)n.dependsOn=p.dependsOn.slice();
  if(p.extWait)n.extWait=true;
  if(p.extWaitState)n.extWaitState=p.extWaitState;
  if(p.extWaitAt)n.extWaitAt=p.extWaitAt;
  if(p.extWaitDue)n.extWaitDue=p.extWaitDue;
  if(p.suspendedAt)n.suspendedAt=p.suspendedAt;
  if(p.due)n.due=p.due;
  if(p.wlane)n.wlane=p.wlane;
  if(p.goalRef)n.goalRef=p.goalRef;
  if(p.goalTree)n.goalTree=JSON.parse(JSON.stringify(p.goalTree));
  if(p.closed)n.closed={kind:p.closed.kind,at:p.closed.at,note:p.closed.note||''};
  if(p.closeNote)n.closeNote=p.closeNote;
  (p.children||[]).forEach(c=>{n.children.push(revive(c,n,depth+1))});
  if(n.children.length)n.leaf=false;
  return n;
}

/* —— 临时任务（全局日程池，《6》§B：含 order/completedAt；支持子级） —— */
export function serializeTemp(t){
  function plain(x){
    const o={id:x.id,title:x.title,hours:+x.hours||0};
    if(x.leaf===false)o.leaf=false;
    if(x.assignD)o.assignD=x.assignD;
    if(x.assignW)o.assignW=x.assignW;
    if(x.makeup)o.makeup=x.makeup;
    if(x.order!=null)o.order=x.order;
    if(x.progress){o.progress=1;if(x.completedAt)o.completedAt=x.completedAt}
    if(x.children&&x.children.length)o.children=x.children.map(plain);
    return o;
  }
  return plain(t);
}
export function reviveTemp(p,parent,depth){
  const t={id:p.id,title:p.title,hours:+p.hours||0,lvl:'temp',
    parent:parent||null,depth:depth||0,children:[],leaf:p.leaf!==false,
    assignD:p.assignD||null,assignW:p.assignW||null,makeup:p.makeup||null,
    order:p.order!=null?p.order:null,
    progress:p.progress?1:0,completedAt:p.completedAt||null};
  (p.children||[]).forEach(c=>{
    t.children.push(reviveTemp(c,t,(depth||0)+1));
  });
  if(t.children.length)t.leaf=false;
  return t;
}

/* —— 文档组装/校验 —— */
export function serializeWorld(doc){
  return{schema:3,savedAt:Date.now(),
    domains:doc.domains,active:doc.active,
    trees:doc.trees,island:doc.island,
    temps:(doc.temps||[]).map(serializeTemp),
    caps:doc.caps||null,orchard:doc.orchard||[],
    exec:doc.exec||null};
}
function validate(doc){
  /* R82/H4：v2 兼容载入（治理字段全缺省）；写出升 v3 */
  return!!(doc&&(doc.schema===2||doc.schema===3)
    &&Array.isArray(doc.domains)&&doc.domains.length
    &&Array.isArray(doc.trees)&&doc.island&&Array.isArray(doc.island.treeSlots));
}

/* —— localStorage 读写（含错误路径） —— */
/* 写档边界不变量（机制 A 的守门）：id 必须全局唯一 */
function assertUniqueIds(doc){
  const seen=new Set();
  for(const t of doc.trees||[]){
    (function w(n){
      if(seen.has(n.id))throw new Error('id 重复: '+n.id+'（'+n.title+'）');
      seen.add(n.id);(n.children||[]).forEach(w)})(t);
  }
  for(const tp of doc.temps||[]){
    (function w(t){
      if(seen.has(t.id))throw new Error('id 重复(temp): '+t.id);
      seen.add(t.id);(t.children||[]).forEach(w);
    })(tp);
  }
}
export function writeDoc(doc){
  try{
    assertUniqueIds(doc);                          /* 唯一性在写边界拦截 */
    if(typeof localStorage==='undefined')
      return{ok:false,notice:'浏览器存储不可用——数据仅保留在内存，建议立即用「⇩ 备份」导出'};
    const s=JSON.stringify(serializeWorld(doc));   /* 序列化成功才写（原子性 E2） */
    localStorage.setItem(KEY,s);
    return{ok:true};
  }catch(e){
    if(/id 重复/.test(String(e.message)))throw e;  /* 不变量违规：上抛，宁可写败不可写坏 */
    console.warn('[persistence] write 失败',e);
    return{ok:false,notice:'存档写入失败（存储可能已满）——建议用「⇩ 备份」导出后清理'};
  }
}
export function readDoc(){
  const out={doc:null,notice:null};
  try{
    if(typeof localStorage==='undefined'){
      out.notice='浏览器存储不可用——本次会话数据不会保存，可用「⇩ 备份」导出';
      return out}
    const raw=localStorage.getItem(KEY);
    if(raw){
      let doc=null,parseErr=false;
      try{doc=JSON.parse(raw)}catch(e){parseErr=true}
      if(parseErr){                                  /* 损坏：备份 + 全新（F 表） */
        try{localStorage.setItem(BAK,raw)}catch(e2){}
        out.notice='存档损坏——已自动备份（.bak），现以全新状态启动';
        return out;
      }
      if(doc&&doc.schema>3){                         /* 版本高：拒载 + 提示（F 表） */
        out.notice='存档由更新版本创建，本程序无法读取——请升级程序';
        return out;
      }
      if(!doc||(doc.schema!==2&&doc.schema!==3)){    /* 未知版本：H1 已定不迁移，明确告知 */
        out.notice='检测到未知/旧版存档，已忽略（不支持迁移）——旧数据未被删除';
        return out;
      }
      if(!validate(doc)){out.notice='存档结构校验失败，已忽略';return out}
      doc.trees=doc.trees.map(deserializeTree);
      doc.temps=(doc.temps||[]).map(reviveTemp);
      out.doc=doc;
      return out;
    }
    /* 无本系统存档，但存在旧 app 存档 → 告知不迁移 */
    try{
      if(typeof localStorage!=='undefined'&&localStorage.getItem(LEGACY))
        out.notice='检测到旧版（app）存档：按设计不迁移，如需保留请在旧版中导出';
    }catch(e){}
    return out;
  }catch(e){console.warn('[persistence] read 失败',e);return out}
}
export function exportJSON(doc){return JSON.stringify(serializeWorld(doc),null,2)}
export function importJSON(text){
  try{
    const doc=JSON.parse(text);
    if(!validate(doc))return null;
    if(doc.schema===3){                    /* P3：导入边界做字段级深校验（坏档拒载并留原因） */
      const issues=validateDocDeep(doc);
      if(issues.length){
        console.warn('[schema] 导入被拒，'+issues.length+' 处问题：'+'\n  '+issues.slice(0,8).join('\n  '));
        return null;
      }
    }
    doc.trees=doc.trees.map(deserializeTree);
    doc.temps=(doc.temps||[]).map(reviveTemp);
    return doc;
  }catch(e){return null}
}
