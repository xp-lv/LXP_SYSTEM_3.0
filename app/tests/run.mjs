/* 纯逻辑单测（7号 §D：〔自〕断言全部进单测）
   只测零 DOM/零 three 的模块：data / persistence / slots / calendar。 */
import {derive,makeTopTree,makeBareTree,allocId,seedIds,maxIdOf,setIdSalt} from '../src/data.js';
import * as P from '../src/persistence.js';
import {allocateTreeSlot,slotOf,releaseTreeSlot,TREE_CAP,crownScaleOf,islandRadiusOf} from '../src/slots.js';
import {weekKeyOf,monthOf,dayCapOf,weekDays,isOverdue,effD,effTimeline} from '../src/calendar.js';
import {fallenFruits,leafPile,dayItems,pendingOverdue,isTreeComplete,weekLeaves} from '../src/queries.js';
import {projectWeek} from '../src/week-projection.js';
import {snapNode,reviveNode} from '../src/rules.js';
import * as G from '../src/governance.js';
import {undo,redo,updateTask,updateTemp,addSubtask,bulkMakeup,
        assignPeriod,removeNode,setGov,freezeMethod,addProbe,settleProbe,
        updateProbeSettled,setDeps,closeBranch,reopenBranch,addGoalVersion,
        setLock,setUnknowns} from '../src/mutations.js';
import {merge3,docEqual} from '../src/sync-merge.js';
import {data} from '../src/state.js';

let n=0,f=0;
function t(name,fn){try{fn();n++;console.log('  ✓ '+name)}
  catch(e){f++;console.error('  ✗ '+name+'\n    '+e.message)}}
function eq(a,b,msg){if(JSON.stringify(a)!==JSON.stringify(b))
  throw new Error((msg||'')+' 期望 '+JSON.stringify(b)+' 实得 '+JSON.stringify(a))}

console.log('[data] id 单口分配（机制 A）');
t('makeTopTree 两次调用 id 不重叠',()=>{
  const a=makeTopTree('A',['x']),b=makeTopTree('B',['y']);
  const ids=[...wa(a.root),...wa(b.root)];
  eq(new Set(ids).size,ids.length);
  function wa(r,o=[]){o.push(r.id);r.children.forEach(c=>wa(c,o));return o}
});
t('makeBareTree 同样全局唯一',()=>{
  const a=makeBareTree('A',[{name:'n',subs:['s']}]),b=makeBareTree('B',[]);
  const ids=[...wa(a.root),...wa(b.root)];
  eq(new Set(ids).size,ids.length);
  function wa(r,o=[]){o.push(r.id);r.children.forEach(c=>wa(c,o));return o}
});
t('seedIds 回播后不回退',()=>{
  seedIds(999);eq(allocId(),1000);seedIds(5);eq(allocId(),1001);
});
t('跨端会话 id 段不撞车',()=>{
  setIdSalt(1);const a=allocId(),b=allocId();
  setIdSalt(2);const c=allocId();
  if(a===b||a===c||b===c)throw new Error('id 段内/段间重复');
  setIdSalt(1);seedIds(a);
  if(allocId()!==b)throw new Error('seedIds 未回播本段');
  setIdSalt(0);seedIds(100000);              /* 复位并抬高序号，避免后续用例复用旧 id */
});

console.log('[data] derive（bare/桶/进度）');
t('bare=未排期未完成；排期/完成翻转',()=>{
  const r=makeTopTree('g',['a','b']).root;
  derive(r);
  eq(r.children[0].bare,true);
  r.children[0].assignW='2026-W42';derive(r);
  eq(r.children[0].bare,false);
  r.children[1].progress=1;derive(r);
  eq(r.pct,.5);
});
t('无 abandoned 桶（6号 §C 四桶）',()=>{
  const r=makeTopTree('g',['a']).root;r.children[0].abandoned=true;derive(r);
  eq(r.buckets.abandoned,undefined);
});
t('derive 逾期按 makeup||assignD 派生；放弃不计逾期',()=>{
  const r=makeTopTree('g',['a','b']).root;
  const a=r.children[0],b=r.children[1];
  a.assignD='2000-01-01';
  b.assignD='2000-01-01';b.makeup='2999-01-01';
  derive(r,'2026-10-28');
  if(!(r.buckets.overdue>0))throw new Error('旧落日未计入逾期');
  eq(a.redCount,1);
  eq(b.redCount,0);
  a.abandoned=true;
  derive(r,'2026-10-28');
  eq(r.buckets.overdue,0);
  eq(a.redCount,0);
});

console.log('[persistence] 序列化/回环（派生不入档 G5）');
t('roundtrip 保原子字段、丢派生',()=>{
  const r=makeTopTree('g',['a']).root;
  r.children[0].assignD='2026-10-12';r.children[0].progress=1;
  r.children[0].order=3;r.children[0].checklist=[{t:'x',done:true}];
  r._rec={x:1};r.pos={x:1};
  const p=P.serializeTree(r);
  const back=P.deserializeTree(JSON.parse(JSON.stringify(p)));
  eq(back.children[0].assignD,'2026-10-12');
  eq(back.children[0].checklist[0].t,'x');eq(back.children[0].checklist[0].done,true);
  eq(back._rec,undefined);eq(back.pos,undefined);
  derive(back);eq(back.pct,1);
});
t('abandoned 入档/回环（放弃状态不丢失）',()=>{
  const r=makeTopTree('g',['a']).root;r.children[0].abandoned=true;
  const back=P.deserializeTree(JSON.parse(JSON.stringify(P.serializeTree(r))));
  eq(back.children[0].abandoned,true);
});
t('临时任务子级序列化/回环（05.6 执行区可恢复）',()=>{
  const p={id:1,title:'父',hours:2,leaf:false,
    children:[{id:2,title:'子',hours:1,assignD:'2026-10-27',leaf:true}]};
  const s=P.serializeTemp(p);
  if(s.children.length!==1)throw new Error('子级未入档');
  const r=P.reviveTemp(s);
  eq(r.children.length,1);
  eq(r.children[0].id,2);
  eq(r.children[0].assignD,'2026-10-27');
  if(r.children[0].parent!==r)throw new Error('parent 未回链');
});
t('serializeWorld 结构=schema v3（domains/trees/island/active id/exec；R82 写出升 v3）',()=>{
  const doc=P.serializeWorld({domains:[{id:1,name:'d',color:2}],
    trees:[P.serializeTree(makeTopTree('t',[]))],
    island:{treeSlots:[{x:0,z:0,h:1,r:2,treeId:5}]},
    active:{domainId:1,treeId:5},temps:[],caps:null,orchard:[],
    exec:{items:[{nodeId:5,startedAt:1,decomposed:false,page:0}],collapsed:false}});
  eq(doc.schema,3);
  eq(Object.keys(doc).sort().join(','),['active','caps','domains','exec','island','orchard','savedAt','schema','temps','trees'].sort().join(','));
  eq(doc.exec.items[0].nodeId,5);              /* 05.6 v12：执行区状态入档透传 */
  eq(P.serializeWorld({}).exec,null);          /* 旧档无 exec → null 空默认 */
});

console.log('[slots] 坑位（墓碑制 R37/上限 R39）');
t('上限封顶 + 墓碑复用 + 活树不移动',()=>{
  const isl={treeSlots:[],trees:new Array(0)};
  const ids=[];
  for(let i=0;i<TREE_CAP;i++){const s=allocateTreeSlot(isl);s.treeId=100+i;ids.push(s)}
  eq(allocateTreeSlot(isl),null);
  const keep=ids.map(s=>({x:s.x,z:s.z}));
  releaseTreeSlot(isl,{id:100});
  const s2=allocateTreeSlot(isl);
  eq(s2.treeId,null);                       /* 复用墓碑坑 */
  isl.treeSlots.forEach((s,i)=>{if(i>0)eq({x:s.x,z:s.z},keep[i],'坑位不动')});
});
t('crownScale 单调不增且封底 0.5',()=>{
  let last=1.2;
  for(let i=1;i<=20;i++){const s=crownScaleOf(i);if(s>last+.0001)throw new Error('monotonic');last=s}
  eq(crownScaleOf(99),.5);
});

console.log('[calendar] 周期键（周三锚点 · 周日始 R21/R32）');
t('weekKeyOf=该周周三；周日为周首日',()=>{
  eq(weekKeyOf(new Date('2026/10/11')),'2026-10-14');   /* 周日 → 本周三 */
  eq(weekKeyOf(new Date('2026/10/12')),'2026-10-14');   /* 周一 → 同周三 */
  eq(weekKeyOf(new Date('2026/10/17')),'2026-10-14');   /* 周六 → 同周三（周六收周） */
  eq(weekKeyOf(new Date('2026/10/18')),'2026-10-21');   /* 下周日 → 下周三 */
  eq(monthOf('2026-10-14'),'2026-10');
});
t('weekDays 周日起至周六止（R21 本周口径）',()=>{
  const ds=weekDays('2026-10-14');
  eq(ds[0],'2026-10-11');
  eq(ds[6],'2026-10-17');
  eq(ds.length,7);
});
t('dayCapOf 工作日/周末分桶',()=>{
  const caps={day:6,weekend:4};
  eq(dayCapOf(caps,'2026-10-12'),6);   /* 周一 */
  eq(dayCapOf(caps,'2026-10-18'),4);   /* 周日 */
});
t('isOverdue 按 makeup||assignD 与今天比较',()=>{
  const n={leaf:true,progress:0,assignD:'2026-10-11'};
  eq(isOverdue(n,'2026-10-12'),true);
  n.makeup='2026-10-13';eq(isOverdue(n,'2026-10-12'),false);
  n.makeup='2026-10-11';eq(isOverdue(n,'2026-10-12'),true);
  n.progress=1;eq(isOverdue(n,'2026-10-12'),false);
  n.progress=0;n.abandoned=true;eq(isOverdue(n,'2026-10-12'),false);
});
t('effTimeline：叶子自身日 > 祖先日；周由日反推；无日才继承 assignW',()=>{
  const p={id:1,title:'p',leaf:false,children:[],assignD:'2026-10-20',
    assignW:'2026-10-21',assignM:'2026-10',progress:0};
  const c={id:2,title:'c',parent:p,leaf:true,children:[],progress:0};
  p.children.push(c);
  let tl=effTimeline(c);
  eq(tl.day,'2026-10-20');eq(tl.daySource,'assignD');
  eq(tl.week,'2026-10-21');eq(tl.weekSource,'day');
  eq(tl.month,'2026-10');eq(tl.monthSource,'assignM');
  c.makeup='2026-10-25';
  tl=effTimeline(c);
  eq(tl.day,'2026-10-25');eq(tl.daySource,'makeup');
  c.makeup=null;c.assignD='2026-10-22';
  eq(effTimeline(c).day,'2026-10-22');
  c.assignD=null;p.assignD=null;
  tl=effTimeline(c);
  eq(tl.day,null);eq(tl.week,'2026-10-21');eq(tl.weekSource,'assignW');
});
t('effTimeline：未完成后代不继承已完成祖先的落日',()=>{
  const p={id:3,title:'p',leaf:false,children:[],assignD:'2020-01-01',progress:1};
  const c={id:4,title:'c',parent:p,leaf:true,children:[],progress:0};
  p.children.push(c);
  eq(effTimeline(c).day,null);
  c.progress=1;
  eq(effTimeline(c).day,'2020-01-01');
});
t('投影：容器未排期但子叶在旧周 → 当前周不得出现（制作汇报PPT 回归）',()=>{
  const WK_OLD=weekKeyOf(new Date('2026/10/28'));     /* 2026-10-28 */
  const WK_CUR=weekKeyOf(new Date('2026/11/01'));     /* 2026-11-04 */
  const root={id:67,title:'制作汇报PPT',parent:null,children:[],leaf:false,
    hours:0,lvl:'temp',progress:0};
  const a={id:671,title:'A',parent:root,children:[],leaf:true,hours:2,lvl:'temp',
    progress:0,assignD:'2026-10-28'};
  const b={id:672,title:'B',parent:root,children:[],leaf:true,hours:2,lvl:'temp',
    progress:0,assignD:'2026-10-28'};
  root.children=[a,b];
  const cur=projectWeek({roots:[],temps:[root],wkKey:WK_CUR,includePool:true});
  eq(cur.children.length,0,'当前周不应出现旧周任务');
  const old=projectWeek({roots:[],temps:[root],wkKey:WK_OLD,includePool:false});
  const tg=old.children[0];
  eq(tg._temp,true);eq(tg.children.length,1);
  eq(tg.children[0]._real.id,67);
  eq(tg.children[0].children.map(v=>v._real.id),[671,672]);
  /* 只把 A 挪到当前周：两周各只显示自己的叶子，互不复制 */
  a.assignD='2026-11-01';
  const cur2=projectWeek({roots:[],temps:[root],wkKey:WK_CUR,includePool:true});
  const old2=projectWeek({roots:[],temps:[root],wkKey:WK_OLD,includePool:false});
  eq(cur2.children[0].children[0].children.map(v=>v._real.id),[671]);
  eq(old2.children[0].children[0].children.map(v=>v._real.id),[672]);
  /* 全部补到今天：补点落在叶子，容器虽无自身排期，路径仍应随叶子进入当前周 */
  a.makeup='2026-11-01';b.makeup='2026-11-02';
  const cur3=projectWeek({roots:[],temps:[root],wkKey:WK_CUR,includePool:true});
  const old3=projectWeek({roots:[],temps:[root],wkKey:WK_OLD,includePool:false});
  eq(cur3.children[0].children[0].children.map(v=>v._real.id),[671,672]);
  eq(old3.children.length,0,'补点覆盖旧日期后，旧周不再显示');
  /* 真节点未被投影改写 */
  eq(root.children.length,2);
  eq(root._wkGroup,undefined);
  eq(a._wkGroup,undefined);
});
t('投影：未排期临时叶子只在当前周进日程池，未来周不复制',()=>{
  const WK_CUR=weekKeyOf(new Date('2026/11/01'));
  const WK_NEXT=weekKeyOf(new Date('2026/11/11'));
  const t={id:68,title:'随手记',parent:null,children:[],leaf:true,hours:1,
    lvl:'temp',progress:0};
  const cur=projectWeek({roots:[],temps:[t],wkKey:WK_CUR,includePool:true});
  eq(cur.children.length,1);
  eq(cur.children[0].title,'日程池');
  eq(cur.children[0].children[0]._real.id,68);
  eq(cur.children[0]._poolCount,1);
  const fut=projectWeek({roots:[],temps:[t],wkKey:WK_NEXT,includePool:false});
  eq(fut.children.length,0);
});
t('投影：目标树只挂命中叶子，未排期树叶子不混入本周',()=>{
  const WK_CUR=weekKeyOf(new Date('2026/11/01'));
  const WK_NEXT=weekKeyOf(new Date('2026/11/11'));
  const root={id:1,title:'目标',parent:null,children:[],leaf:false,lvl:'top',progress:0};
  const br={id:2,title:'分支',parent:root,children:[],leaf:false,lvl:'top',progress:0};
  const a={id:3,title:'本周',parent:br,children:[],leaf:true,hours:2,lvl:'top',
    progress:0,assignW:WK_CUR};
  const b={id:4,title:'下周',parent:br,children:[],leaf:true,hours:2,lvl:'top',
    progress:0,assignW:WK_NEXT};
  const c={id:5,title:'未排期',parent:br,children:[],leaf:true,hours:2,lvl:'top',progress:0};
  br.children=[a,b,c];root.children=[br];
  const p=projectWeek({roots:[root],temps:[],wkKey:WK_CUR,includePool:true});
  const group=p.children[0],top=group.children[0],leaf=top.children[0];
  eq(group._real.id,1);eq(top._real.id,2);eq(leaf._real.id,3);
  eq(top.children.length,1);
  eq(leaf.parent===top,true);eq(top.parent===group,true);eq(group.parent===p,true);
  eq(br._wkGroup,undefined,'投影不得给真节点挂组引用');
});

console.log('[mutations] undo/redo（G2：undo 到底=字节级还原）');
t('updateTask 可撤销且字节级还原',()=>{
  const r=makeTopTree('g',['a','b']).root;
  data.root=r;
  const before=JSON.stringify(P.serializeTree(r));
  updateTask(r.children[0],{progress:1});
  if(r.children[0].progress!==1)throw new Error('未生效');
  while(undo());
  const after=JSON.stringify(P.serializeTree(r));
  eq(after,before,'undo 到底');
});
t('undo 后 redo 恢复',()=>{
  const r=makeTopTree('g2',['a']).root;
  data.root=r;
  updateTask(r.children[0],{progress:1});
  while(undo());
  if(redo()&&r.children[0].progress!==1)throw new Error('redo 未恢复');
});
t('结构变更（addSubtask）可撤销',()=>{
  const r=mkT1('g3',['a']);
  const before=JSON.stringify(P.serializeTree(r));
  addSubtask(r.children[0],{title:'sub'});
  if(r.children[0].children.length!==1)throw new Error('未加');
  undo();   /* 结构变更=一步 undo（J-3；定型属 setup 步不参与本断言） */
  eq(JSON.stringify(P.serializeTree(r)),before,'结构还原');
});
t('完成节点新增未完成子任务：重开并清旧落日',()=>{
  const r=mkT1('reopen-leaf',['a']);
  const p=r.children[0];
  p.progress=1;p.completedAt=123;p.overdue=true;
  p.assignD='2020-01-01';p.makeup='2020-01-02';
  derive(r);
  const c=addSubtask(p,{title:'c',hours:1});
  eq(p.leaf,false);eq(p.progress,0);eq(p.completedAt,null);eq(p.overdue,false);
  eq(p.assignD,undefined);eq(p.makeup,undefined);
  eq(c.leaf,true);eq(c.progress,0);
});
t('完成容器新增未完成子任务：同样重开',()=>{
  const r=mkT1('reopen-cont',['a']);
  const p=r.children[0];
  const c1=addSubtask(p,{title:'c1',hours:1});
  c1.progress=1;derive(r);
  p.assignD='2020-01-01';p.makeup='2020-01-02';
  const c2=addSubtask(p,{title:'c2',hours:1});
  eq(p.progress,0);eq(p.assignD,undefined);eq(p.makeup,undefined);eq(c2.leaf,true);
});
t('未完成后代不继承已完成祖先的落日',()=>{
  const r=mkT1('eff-guard',['a']);
  const p=r.children[0];
  const c=addSubtask(p,{title:'c',hours:1});
  p.assignD='2020-01-01';p.progress=1;derive(r);
  eq(effD(c),null);
  c.progress=1;derive(r);
  eq(effD(c),'2020-01-01');
});
t('updateTask abandoned 可撤销（放弃状态入快照）',()=>{
  const r=makeTopTree('g4',['a']).root;
  data.root=r;
  updateTask(r.children[0],{abandoned:true});
  if(!r.children[0].abandoned)throw new Error('未放弃');
  while(undo());
  if(r.children[0].abandoned)throw new Error('undo 未恢复放弃状态');
});
t('bulkMakeup 批量补到同一天（全部补到今天）',()=>{
  const r=makeTopTree('g5',['a','b']).root;
  data.root=r;
  r.children[0].assignD='2000-01-01';r.children[1].assignD='2000-01-02';
  const n=bulkMakeup([r.children[0],r.children[1]],'2999-01-01');
  eq(n,2);
  eq(r.children[0].makeup,'2999-01-01');
  eq(r.children[1].makeup,'2999-01-01');
  derive(r,'2999-01-01');
  if(isOverdue(r.children[0],'2999-01-01'))throw new Error('补到当天仍逾期');
});

console.log('[性能] 存档体积基准（N5）');
t('单树序列化 ≤8KB',()=>{
  const r=makeBareTree('大量任务',[{name:'A',subs:['a1','a2','a3']},{name:'B',subs:['b1','b2']}]).root;
  derive(r);
  const json=JSON.stringify(P.serializeTree(r));
  if(json.length>8192)throw new Error(json.length+' bytes > 8KB');
});
t('id 起始=1（D1 falsy 防护）',()=>{
  seedIds(0);                            /* 重置 */
  const first=allocId();
  if(first===0)throw new Error('id 从 0 开始（falsy 陷阱）');
  if(!first)throw new Error('id 为 falsy');
});
t('completedAt 在完成时写入',()=>{
  const r=makeTopTree('g',['a']).root;
  derive(r);
  if(r.children[0].completedAt)throw new Error('未完成就有时间戳');
  r.children[0].progress=1;derive(r);
  if(!r.children[0].completedAt)throw new Error('完成后无时间戳');
});
t('updateTask 完成盖戳 / 撤回清戳（R28 写入链）',()=>{
  const r=makeTopTree('g',['a']).root;
  data.root=r;
  updateTask(r.children[0],{progress:1});
  if(!r.children[0].completedAt)throw new Error('完成未盖戳');
  updateTask(r.children[0],{progress:0});
  if(r.children[0].completedAt)throw new Error('撤回未清戳');
});
t('updateTemp 完成盖戳 + order/completedAt 序列化往返',()=>{
  data.temps=[{id:9001,title:'t',hours:2,lvl:'temp',assignD:'2026-10-12',progress:0,order:2}];
  updateTemp(9001,{progress:1});
  if(!data.temps[0].completedAt)throw new Error('temp 完成未盖戳');
  const back=P.reviveTemp(JSON.parse(JSON.stringify(P.serializeTemp(data.temps[0]))));
  eq(back.order,2);
  if(!back.completedAt)throw new Error('completedAt 未入档');
  data.temps=[];
});
t('undo 快照保 checklist={t,done}（《6》§B 契约）',()=>{
  const r=makeTopTree('g',['a']).root;
  r.children[0].checklist=[{t:'x',done:true}];
  const back=reviveNode(snapNode(r));
  eq(back.children[0].checklist,[{t:'x',done:true}]);
});
console.log('[queries] R21 判定（落果/落叶堆；今日=2026-10-12 周一，本周=10-11~10-17）');
t('fallenFruits/leafPile：本周超时含 temp；过期补点在本周=落果、在周前=落叶堆',()=>{
  const r=makeTopTree('g',['A','B','C','D','E','F']).root;
  const L=r.children;
  L[0].assignD='2026-10-11';                                  /* 本周·昨天·未完成 → 落果 */
  L[1].assignD='2026-10-13';                                  /* 本周·明天 → 挂枝 */
  L[2].assignD='2026-10-10';                                  /* 上周 → 落叶堆 */
  L[3].assignD='2026-10-10';L[3].makeup='2026-10-15';         /* 有效补点 → 挂枝带补 */
  L[4].assignD='2026-10-10';L[4].makeup='2026-10-11';         /* 补点过期于本周 → 落果 */
  L[5].assignD='2026-10-11';L[5].progress=1;                  /* 已完成 → 不落 */
  const temps=[{id:9001,assignD:'2026-10-12',progress:0},
               {id:9002,assignD:'2026-10-11',progress:0},
               {id:9003,assignD:'2026-10-02',progress:0}];
  const fall=fallenFruits([r],temps,'2026-10-14','2026-10-12');
  eq(fall.map(x=>x.id).sort((a,b)=>a-b),[L[0].id,L[4].id,9002].sort((a,b)=>a-b));
  const pile=leafPile([r],temps,'2026-10-11','2026-10-12');
  eq(pile.map(x=>x.id).sort((a,b)=>a-b),[L[2].id,9003].sort((a,b)=>a-b));
});
t('abandoned 从落果/落叶堆/今日清单排除',()=>{
  const r=makeTopTree('g',['A','B','C']).root;
  const [a,b,c]=r.children;
  a.assignD='2026-10-11';a.abandoned=true;   /* 本周末完成但已放弃 */
  b.assignD='2026-10-12';b.abandoned=true;   /* 今日但已放弃 */
  c.assignD='2026-10-10';c.abandoned=true;   /* 历史欠账但已放弃 */
  eq(fallenFruits([r],[],'2026-10-14','2026-10-12').length,0);
  eq(leafPile([r],[],'2026-10-11','2026-10-12').length,0);
  eq(dayItems([r],'2026-10-12',[]).length,0);
});
t('pendingOverdue 用有效落日且排除放弃（5点扫描口径）',()=>{
  const r=makeTopTree('g',['a','b']).root;
  r.children[0].assignD='2000-01-01';
  r.children[1].assignD='2000-01-01';r.children[1].abandoned=true;
  const out=pendingOverdue([r],'2026-10-28');
  eq(out.length,1);
  eq(out[0].id,r.children[0].id);
});
t('bare 不受 assignM 影响',()=>{
  const r=makeTopTree('g',['a']).root;
  r.children[0].assignM='2026-10';derive(r);
  if(!r.children[0].bare)throw new Error('落月后 bare=false（应仍为 true）');
});

t('isTreeComplete：全完成/已放弃/仍有待办',()=>{
  const r=makeTopTree('complete-tree',['a','b','c']).root;
  const [a,b,c]=r.children;
  if(isTreeComplete(r))throw new Error('未完成树不应可归档');
  a.progress=1;b.progress=1;
  if(isTreeComplete(r))throw new Error('仍有待办时不应可归档');
  c.abandoned=true;derive(r);
  if(!isTreeComplete(r))throw new Error('全部完成/放弃后应可归档');
  const empty=makeTopTree('empty-tree',[]).root;
  if(isTreeComplete(empty))throw new Error('空树不应可归档');
});

console.log('[sync] 全量三向合并');
const baseDoc=()=>JSON.parse(JSON.stringify({
  schema:2,savedAt:1,
  domains:[{id:1,name:'默认',color:1}],
  trees:[{id:8,title:'目标',lvl:'top',domainId:1,children:[
    {id:10,title:'A',leaf:true,hours:1,children:[]},
    {id:11,title:'B',leaf:true,hours:1,children:[]}
  ]}],
  island:{treeSlots:[{x:0,z:0,h:10,r:10,treeId:8}]},
  active:{domainId:1,treeId:8},
  temps:[{id:100,title:'临时',hours:1,children:[]}],
  caps:{day:6,weekend:0},orchard:[],exec:{items:[],collapsed:false}
}));
const nodeOf=(doc,id)=>{let r=null;(function w(n){if(n.id===id)r=n;(n.children||[]).forEach(w)})({children:doc.trees});return r};
t('docEqual 忽略 savedAt',()=>{
  const a=baseDoc(),b=baseDoc();b.savedAt=999;
  if(!docEqual(a,b))throw new Error('savedAt 不应影响内容比较');
});
t('单边字段修改自动合并',()=>{
  const b=baseDoc(),l=baseDoc(),r=baseDoc();
  nodeOf(l,10).title='A-local';nodeOf(r,11).title='B-remote';
  const {doc,conflicts}=merge3(b,l,r);
  eq(nodeOf(doc,10).title,'A-local');eq(nodeOf(doc,11).title,'B-remote');eq(conflicts.length,0);
});
t('双方新增节点都保留',()=>{
  const b=baseDoc(),l=baseDoc(),r=baseDoc();
  nodeOf(l,8).children.push({id:12,title:'L',leaf:true,hours:1,children:[]});
  nodeOf(r,8).children.push({id:13,title:'R',leaf:true,hours:1,children:[]});
  const {doc}=merge3(b,l,r);
  eq(nodeOf(doc,12).title,'L');eq(nodeOf(doc,13).title,'R');
});
t('双方改同一字段：本地优先并记录冲突',()=>{
  const b=baseDoc(),l=baseDoc(),r=baseDoc();
  nodeOf(l,10).title='L';nodeOf(r,10).title='R';
  const {doc,conflicts}=merge3(b,l,r);
  eq(nodeOf(doc,10).title,'L');
  if(!conflicts.some(c=>String(c.path).includes('10')))throw new Error('未记录冲突');
});
t('本地删除 vs 远端修改：删除优先',()=>{
  const b=baseDoc(),l=baseDoc(),r=baseDoc();
  nodeOf(l,8).children=nodeOf(l,8).children.filter(n=>n.id!==11);
  nodeOf(r,11).title='R';
  const {doc,conflicts}=merge3(b,l,r);
  eq(nodeOf(doc,11),null);
  if(!conflicts.some(c=>c.kind==='local-deleted-remote-modified'))throw new Error('未记录删除冲突');
});
t('远端删除 vs 本地修改：本地修改保留',()=>{
  const b=baseDoc(),l=baseDoc(),r=baseDoc();
  nodeOf(l,11).title='L';
  nodeOf(r,8).children=nodeOf(r,8).children.filter(n=>n.id!==11);
  const {doc,conflicts}=merge3(b,l,r);
  eq(nodeOf(doc,11).title,'L');
  if(!conflicts.some(c=>c.kind==='remote-deleted-local-modified'))throw new Error('未记录删除冲突');
});
t('临时任务与顶层字段全量合并',()=>{
  const b=baseDoc(),l=baseDoc(),r=baseDoc();
  l.temps.push({id:101,title:'L-temp',hours:1,children:[]});
  r.temps.push({id:102,title:'R-temp',hours:1,children:[]});
  r.active={domainId:1,treeId:9};
  const {doc}=merge3(b,l,r);
  if(!doc.temps.some(t=>t.id===101)||!doc.temps.some(t=>t.id===102))throw new Error('临时任务未合并');
  eq(doc.active.treeId,9);
});
t('无 id 数组冲突时本地优先',()=>{
  const b=baseDoc(),l=baseDoc(),r=baseDoc();
  l.island.treeSlots=[{x:1,z:2,h:10,r:10,treeId:8}];
  r.island.treeSlots=[{x:3,z:4,h:10,r:10,treeId:8}];
  const {doc,conflicts}=merge3(b,l,r);
  eq(doc.island.treeSlots,[{x:1,z:2,h:10,r:10,treeId:8}]);
  if(!conflicts.length)throw new Error('未记录数组冲突');
});
t('合并 schema 取两侧最高（R82：v3 不被降级标注）',()=>{
  const b=baseDoc(),l=baseDoc(),r=baseDoc();
  l.schema=3;r.schema=3;
  eq(merge3(b,l,r).doc.schema,3);
  const l2=baseDoc(),r2=baseDoc();r2.schema=3;    /* 一端旧版 v2、一端 v3 → 取 3 */
  eq(merge3(baseDoc(),l2,r2).doc.schema,3);
});
t('治理事件流按 id 求并集（R76：只追加不覆盖）',()=>{
  const b=baseDoc(),l=baseDoc(),r=baseDoc();
  nodeOf(l,8).events=[{id:501,type:'retype',nid:10,at:2,note:'L端定型'}];
  nodeOf(r,8).events=[{id:502,type:'freeze',nid:10,at:3,note:'R端冻结'}];
  const {doc,conflicts}=merge3(b,l,r);
  const ev=nodeOf(doc,8).events;
  eq(ev.length,2);                                /* 双方追加的事件都保留 */
  if(!ev.some(e=>e.id===501)||!ev.some(e=>e.id===502))throw new Error('事件被整组替换');
  eq(conflicts.length,0);
});
t('目标版本按 id 求并集（R75）',()=>{
  const b=baseDoc(),l=baseDoc(),r=baseDoc();
  nodeOf(l,8).goalVersions=[{id:601,v:1,at:1,goal:'L端假设',verify:''}];
  nodeOf(r,8).goalVersions=[{id:602,v:1,at:2,goal:'R端假设',verify:''}];
  const {doc}=merge3(b,l,r);
  eq(nodeOf(doc,8).goalVersions.length,2);
});

console.log('[governance] 治理纯函数（模块 12 一期）');
function mkGov(){
  const r=makeTopTree('G',['方法区','已清区']).root;
  data.root=r;
  /* R84 教义：分支先定型（T1）再分解 */
  r.children.forEach(b=>setGov(b,{type:'T1',goal:[1,1,1],method:[1,1,1]}));
  addSubtask(r.children[0],{title:'垫底'});   /* 方法区升级为容器 */
  return r;
}
/* R84 教义助手：建树并给全部一级分支定型 T1（旧核心用例统一经此） */
function mkT1(title,branches){
  const r=makeTopTree(title,branches).root;
  data.root=r;
  r.children.forEach(b=>setGov(b,{type:'T1',goal:[1,1,1],method:[1,1,1]}));
  return r;
}
t('judgeType 两问组合判型（R60）',()=>{
  eq(G.judgeType([1,1,1],[1,1,1]),'T1');
  eq(G.judgeType([1,1,1],[0,1,1]),'T2');
  eq(G.judgeType([1,0,1],[1,1,1]),'T3');
  eq(G.judgeType([0,0,0],[0,0,0]),'T4');
});
t('effLock：T2 下游封锁派生，冻结即失效（R64/R65）',()=>{
  const r=mkGov();const M=r.children[0];
  M.lock={scope:'down',mode:'transient',reason:'方法区未冻结'};
  eq(!!G.effLock(M.children[0]),true);
  M.frozen=Date.now();
  eq(G.effLock(M.children[0]),null);
});
t('isTerminal：祖先 closed 传播为终态（R73）',()=>{
  const r=mkGov();const M=r.children[0];
  eq(G.isTerminal(M.children[0]),false);
  M.closed={kind:'abandoned',at:1,note:''};
  eq(G.isTerminal(M.children[0]),true);
  eq(G.isTerminal(r.children[1]),false);
});
t('activeProbeCount 名额（R67）',()=>{
  const r=mkGov();const M=r.children[0];
  const p={id:987654,kind:'probe',children:[],progress:0,probe:{question:'q',stopCond:'s'}};
  M.children.push(p);p.parent=M;
  eq(G.activeProbeCount(M),1);
  p.progress=1;
  eq(G.activeProbeCount(M),0);
});
t('wouldCycle 成环检测（R69）',()=>{
  const r=mkGov();const a=r.children[0],b=r.children[1];
  a.dependsOn=[b.id];
  eq(G.wouldCycle(r,a.id,[]),false);
  eq(G.wouldCycle(r,b.id,[a.id]),true);
  eq(G.wouldCycle(r,a.id,[b.id]),false);
});
t('appendGoalVersion v 单调递增（R75）',()=>{
  const r=mkGov();
  eq(G.appendGoalVersion(r,'假设v1','验证1'),1);
  eq(G.appendGoalVersion(r,'假设v2','验证2'),2);
  eq(r.goalVersions.length,2);
});
t('criticalPath 最长依赖链（R72）',()=>{
  const r=makeTopTree('G',['a','b','c']).root;
  const a=r.children[0],b=r.children[1],c=r.children[2];
  c.dependsOn=[b.id];b.dependsOn=[a.id];
  derive(r);
  eq(G.criticalPath(r).map(x=>x.id),[a.id,b.id,c.id]);
});
t('depOrderWarn 依赖逆序警示（R71）',()=>{
  const r=makeTopTree('G',['a','b']).root;
  const a=r.children[0],b=r.children[1];
  a.assignD='2026-11-10';b.assignD='2026-11-05';b.dependsOn=[a.id];
  eq(G.depOrderWarn(a,b),true);
  b.assignD='2026-11-20';
  eq(G.depOrderWarn(a,b),false);
});

console.log('[mutations] 治理原语（R59–R76）');
t('setGov：落型+契约+retype 事件，改型留痕（R60；T2 不自动锁）',()=>{
  const r=mkGov();const M=r.children[0];
  setGov(M,{type:'T2',goal:[1,1,1],method:[0,0,0],contract:{end:'算法达到指标X'}});
  eq(M.gov.type,'T2');
  if(M.lock)throw new Error('T2 不应自动挂锁（方法区子分支手动锁）');
  eq(r.events[r.events.length-1].type,'retype');
  const evts=r.events.length;
  setGov(M,{type:'T1',goal:[1,1,1],method:[1,1,1]});
  eq(r.events.length,evts+1);
  eq(r.events[r.events.length-1].note,'T2→T1');
  eq(!!M.contract.end,true);
});
t('空壳一级分支可定型；二级叶子/探针拒绝；T4 自动常态自锁（R59 管线细化）',()=>{
  const r=makeTopTree('G',['一级A']).root;
  data.root=r;
  const b=r.children[0];                    /* 一级空壳叶子——管线：建分支→定型→配月才 Wood */
  setGov(b,{type:'T1',goal:[1,1,1],method:[1,1,1]});
  eq(b.gov.type,'T1');
  addSubtask(b,{title:'二级叶子'});
  let e=null;try{setGov(b.children[0],{type:'T1'})}catch(x){e=x}
  if(!e||!/分支/.test(e.message))throw new Error('二级叶子定型未拒绝');
  setGov(b,{type:'T4',goal:[0,0,0],method:[0,0,0]});   /* 改判 T4 → 常态自锁 */
  eq(b.lock.scope,'self');
  addProbe(b,{question:'q',stopCond:'s'});             /* T4：探针是唯一树上例外 */
  const p=b.children.find(c=>c.kind==='probe');
  if(!p)throw new Error('T4 分支建探针失败');
  let e2=null;try{setGov(p,{type:'T1'})}catch(x2){e2=x2}
  if(!e2)throw new Error('探针定型未拒绝');
});
t('深层叶子定型拒绝（R59）',()=>{
  const r=mkGov();
  let err=null;
  try{setGov(r.children[0].children[0],{type:'T1'})}catch(e){err=e}
  if(!err||!/分支/.test(err.message))throw new Error('未拒绝深层叶子定型');
});
t('空壳分支可执行终点动作（R73）',()=>{
  const r=makeTopTree('G',['路线X']).root;data.root=r;
  closeBranch(r.children[0],{kind:'abandoned',note:'不做'});
  eq(r.children[0].closed.kind,'abandoned');
});
t('封锁硬拦截/override 留痕/探针例外（R62/R63 ✅B·两区契约）',()=>{
  const r=mkGov();const M=r.children[0];
  setGov(M,{type:'T2',goal:[1,1,1],method:[0,0,0]});
  /* 定型即自动建区：探索区（挂锁）+ 执行区 */
  const ex=M.children.find(c=>c.zone==='explore');
  const zx=M.children.find(c=>c.zone==='execute');
  if(!ex||!zx)throw new Error('T2 定型未自动建两区');
  if(!ex.lock||ex.lock.scope!=='down')throw new Error('探索区未自动挂锁');
  /* 探索区（未冻结）建交付卡：封锁拒绝 */
  let e1=null;try{addSubtask(ex,{title:'结构'})}catch(e){e1=e}
  if(!e1)throw new Error('探索区建交付未被拦');
  if(!/封锁|探索区未冻结/.test(e1.message))throw new Error('拦截口径异常：'+e1.message);
  /* T2 本体直建卡：引导进区 */
  let e0=null;try{addSubtask(M,{title:'直建'})}catch(e){e0=e}
  if(!e0||!/请先选择区/.test(e0.message))throw new Error('T2 本体直建未引导进区');
  /* 执行区建探针：两区契约拒绝 */
  let e3=null;try{addProbe(zx,{question:'q',stopCond:'s'})}catch(e){e3=e}
  if(!e3||!/执行区只许交付卡/.test(e3.message))throw new Error('执行区建探针未拦');
  /* 执行区先建卡→手动锁→排期拦截→override 放行（锁域验证） */
  const t1=addSubtask(zx,{title:'执1',hours:1});
  setLock(zx,{scope:'down',mode:'transient',reason:'测试锁'});
  let e2=null;try{assignPeriod(t1,'w','2026-11-04')}catch(e){e2=e}
  if(!e2||!/封锁/.test(e2.message))throw new Error('未拦截排期');
  assignPeriod(t1,'w','2026-11-04',{override:true});
  eq(r.events[r.events.length-1].type,'override');
  /* 探索区探针：探针例外+投入排期放行 */
  addProbe(ex,{question:'跑通baseline?',stopCond:'两周环境不通',cap:10});
  const probe=ex.children[ex.children.length-1];
  eq(probe.kind,'probe');
  assignPeriod(probe,'d','2026-11-05');
  eq(probe.assignD,'2026-11-05');
});
t('探针必填与名额（R66/R67）',()=>{
  const r=mkGov();const M=r.children[0];
  setGov(M,{type:'T4',goal:[0,0,0],method:[0,0,0]});
  let e1=null;try{addProbe(M,{question:'q',stopCond:''})}catch(e){e1=e}
  if(!e1||!/放弃条件/.test(e1.message))throw new Error('未拦必填');
  addProbe(M,{question:'q1',stopCond:'s1'});
  let e2=null;try{addProbe(M,{question:'q2',stopCond:'s2'})}catch(e){e2=e}
  if(!e2||!/名额/.test(e2.message))throw new Error('未拦名额');
});
t('freezeMethod：冻结即解锁；undo 整体回退含事件（R64·两区）',()=>{
  const r=mkGov();const M=r.children[0];
  setGov(M,{type:'T2',goal:[1,1,1],method:[0,0,0]});
  freezeMethod(M);                       /* T2 分支调用 → 冻结转发探索区 */
  const ex=M.children.find(c=>c.zone==='explore');
  eq(ex.frozen!=null,true);
  /* 冻结后探索区开放 Wood（拍板：区保留解锁） */
  addSubtask(ex,{title:'冻结后可建'});
  eq(ex.children.length,1);
  const evts=r.events.length;
  undo();undo();
  /* undo 后 children 整树重建——重新取引用 */
  const M2=r.children[0];
  const ex2=M2.children.find(c=>c.zone==='explore');
  eq(ex2.frozen,null);
  eq(r.events.length,evts-1);
  let e=null;try{addSubtask(ex2,{title:'又锁了'})}catch(x){e=x}
  if(!e)throw new Error('undo 后未恢复封锁');
});
t('settleProbe：结论必填；继续=完成；T4 置 due（M3/R61）',()=>{
  const r=mkGov();const M=r.children[0];
  setGov(M,{type:'T4',goal:[0,0,0],method:[0,0,0]});
  addProbe(M,{question:'选哪条路线?',stopCond:'两周无结论',cap:6});
  const p=M.children[M.children.length-1];
  let e=null;try{settleProbe(p,{outcome:'continue'})}catch(x){e=x}
  if(!e||!/结论/.test(e.message))throw new Error('未拦空结论');
  settleProbe(p,{outcome:'continue',conclusion:'路线B可行，误差达标'});
  eq(p.progress,1);
  eq(p.probe.settled.outcome,'continue');
  eq(M.gov.due,true);
  eq(r.events[r.events.length-1].type,'probe-settle');
});
t('settleProbe 放弃=合法出口（closeNote 留痕）',()=>{
  const r=mkGov();const M=r.children[0];
  setGov(M,{type:'T4',goal:[0,0,0],method:[0,0,0]});
  addProbe(M,{question:'q',stopCond:'两周不通'});
  const p=M.children[M.children.length-1];
  settleProbe(p,{outcome:'abandon',conclusion:'环境不配套',note:'放弃：环境两周不通'});
  eq(p.abandoned,true);
  if(!p.closeNote)throw new Error('closeNote 缺失');
});
t('settleProbe 继续落定保留决策记录 note（此前 note 被丢弃）',()=>{
  const r=mkGov();const M=r.children[0];
  setGov(M,{type:'T4',goal:[0,0,0],method:[0,0,0]});
  addProbe(M,{question:'q',stopCond:'s'});
  const p=M.children[M.children.length-1];
  settleProbe(p,{outcome:'continue',conclusion:'路线A可行',note:'两组数据复现；下一步冻结方法'});
  eq(p.probe.settled.outcome,'continue');
  eq(p.probe.settled.note,'两组数据复现；下一步冻结方法');
});
t('updateProbeSettled：可改结论/理由，判定不变，记 probe-decide 事件',()=>{
  const r=mkGov();const M=r.children[0];
  setGov(M,{type:'T4',goal:[0,0,0],method:[0,0,0]});
  addProbe(M,{question:'q',stopCond:'s'});
  const p=M.children[M.children.length-1];
  settleProbe(p,{outcome:'continue',conclusion:'旧结论',note:'旧理由'});
  updateProbeSettled(p,{conclusion:'新结论',note:'新理由：数据补齐'});
  eq(p.probe.settled.outcome,'continue');
  eq(p.probe.settled.conclusion,'新结论');
  eq(p.probe.settled.note,'新理由：数据补齐');
  eq(r.events[r.events.length-1].type,'probe-decide');
});
t('updateProbeSettled 拒绝未落定探针',()=>{
  const r=mkGov();const M=r.children[0];
  setGov(M,{type:'T4',goal:[0,0,0],method:[0,0,0]});
  addProbe(M,{question:'q',stopCond:'s'});
  const p=M.children[M.children.length-1];
  let e=null;try{updateProbeSettled(p,{conclusion:'x'})}catch(x){e=x}
  if(!e)throw new Error('未落定探针未被拦');
});
t('探针 progress 直写拒绝（落定唯一通道）',()=>{
  const r=mkGov();const M=r.children[0];
  setGov(M,{type:'T4',goal:[0,0,0],method:[0,0,0]});
  addProbe(M,{question:'q',stopCond:'s'});
  const p=M.children[M.children.length-1];
  let e=null;try{updateTask(p,{progress:1})}catch(x){e=x}
  if(!e)throw new Error('探针 progress 未拦截');
});
t('setDeps：成环拒绝+删点清边（R69）',()=>{
  const r=mkGov();const M=r.children[0],C=r.children[1];
  setDeps(C,[M.id]);
  eq(C.dependsOn[0],M.id);
  let e=null;try{setDeps(M,[C.id])}catch(x){e=x}
  if(!e||!/成环/.test(e.message))throw new Error('未拦成环');
  removeNode(M);
  eq(C.dependsOn,null);
});
t('closeBranch：子树终态派生，欠账/周叶剔除（R73）',()=>{
  const r=mkGov();const M=r.children[0];
  const leaf=M.children[0];
  leaf.assignW='2026-10-07';                   /* 历史周 */
  derive(r);
  if(!leafPile([r],[],'2026-11-01','2026-11-04').some(x=>x.id===leaf.id))
    throw new Error('前置失败：未入落叶堆');
  closeBranch(M,{kind:'abandoned',note:'路线放弃'});
  if(leafPile([r],[],'2026-11-01','2026-11-04').some(x=>x.id===leaf.id))
    throw new Error('终态未剔除欠账');
  if(weekLeaves([r],'2026-10-07').some(x=>x.id===leaf.id))
    throw new Error('终态未剔除周叶');
  reopenBranch(M);
  if(!leafPile([r],[],'2026-11-01','2026-11-04').some(x=>x.id===leaf.id))
    throw new Error('重开后未恢复');
});
t('addGoalVersion：追加与 goalv 事件；undo 整体回退（R75/J-3）',()=>{
  const r=mkGov();
  const evBase=r.events.length;         /* mkGov 定型留 retype 基数 */
  eq(addGoalVersion(r,{goal:'假设目标v1',verify:'下一轮验证点'}),1);
  eq(r.events[r.events.length-1].type,'goalv');
  undo();
  eq(r.goalVersions.length,0);
  eq(r.events.length,evBase);           /* goalv 事件随 undo 消失，retype 基数保留 */
});
t('持久化：治理字段往返 + schema 3 写出 + v2/v3 可载、更高拒（R82·两区）',()=>{
  const r=mkGov();const M=r.children[0];
  setGov(M,{type:'T2',goal:[1,1,1],method:[0,0,0],contract:{end:'终态',nonGoals:['x']}});
  const ex=M.children.find(c=>c.zone==='explore');
  addProbe(ex,{question:'q?',stopCond:'两周不通',cap:8});
  setDeps(r.children[1],[M.id]);
  const plain=P.serializeTree(r);
  const back=P.deserializeTree(plain);
  eq(back.children[0].gov.type,'T2');
  const bkZone=back.children[0].children.find(c=>c.zone==='explore');
  eq(bkZone.zone,'explore');                       /* 区标记往返 */
  eq(bkZone.lock.scope,'down');                    /* 探索区锁在区上（两区契约） */
  eq(back.children[0].contract.end,'终态');
  const bkProbe=bkZone.children.find(c=>c.kind==='probe');
  eq(bkProbe.probe.stopCond,'两周不通');
  eq(bkProbe.hours,8);
  eq(back.children[1].dependsOn[0],M.id);
  if(!(back.events&&back.events.length>=1))throw new Error('事件流未往返');
  const w=P.serializeWorld({domains:[{id:1,name:'d',color:'#fff'}],trees:[plain],
    active:{domainId:1,treeId:r.id},island:{treeSlots:[]},temps:[],caps:null});
  eq(w.schema,3);
  if(!P.importJSON(JSON.stringify(Object.assign({},w,{schema:2}))))throw new Error('v2 未被接受');
  if(!P.importJSON(JSON.stringify(w)))throw new Error('v3 未被接受');
  eq(P.importJSON(JSON.stringify(Object.assign({},w,{schema:4}))),null);
});

console.log('[12.12/12.13] 收敛1：管线/门槛/路由/传播');
import {preCheck} from '../src/write-pipeline.js';
import {completeOf,assignBranchMonth,setGovChecked,freezeMethodChecked} from '../src/mutations.js';
t('R84 全门槛：未定型分支配月/建卡被拒（管线 typeGate）',()=>{
  const r=makeTopTree('G',['未定分支']).root;data.root=r;
  const b=r.children[0];
  let e1=null;try{addSubtask(b,{title:'x'})}catch(e){e1=e}
  if(!e1||!/未定型/.test(e1.message))throw new Error('建卡未拦');
  let e2=null;try{assignBranchMonth(b,'2026-12')}catch(e){e2=e}
  if(!e2||!/未定型/.test(e2.message))throw new Error('配月未拦');
  setGov(b,{type:'T1',goal:[1,1,1],method:[1,1,1]});
  addSubtask(b,{title:'ok'});                       /* 定型后放行 */
  eq(b.children.length,1);
});
t('R85 卡型匹配：T1 拒探针/增量；T3 拒探针；T4 只许探针（管线 cardKind）',()=>{
  const r=mkT1('K',['b1','b3','b4']);
  setGov(r.children[1],{type:'T3',goal:[0,1,1],method:[1,1,1]});
  setGov(r.children[2],{type:'T4',goal:[0,0,0],method:[0,0,0]});
  let e=null;
  try{addProbe(r.children[0],{question:'q',stopCond:'s'})}catch(x){e=x}
  if(!e||!/探针卡仅建于/.test(e.message))throw new Error('T1 建探针未拦');
  e=null;try{addSubtask(r.children[0],{title:'i',kind:'increment'})}catch(x){e=x}
  if(!e||!/增量卡仅 T3/.test(e.message))throw new Error('T1 建增量未拦');
  e=null;try{addProbe(r.children[1],{question:'q',stopCond:'s'})}catch(x){e=x}
  if(!e)throw new Error('T3 建探针未拦');
  e=null;try{addSubtask(r.children[2],{title:'t'})}catch(x){e=x}
  /* T4 的常态锁（R63）与卡型规则（R85）都会拒绝——先到先拦，信息均合法 */
  if(!e||!/T4 分支只许探针卡|封锁区内/.test(e.message))throw new Error('T4 建交付未拦');
  addProbe(r.children[2],{question:'q',stopCond:'s'});   /* T4 探针 ✓ */
  const probe=r.children[2].children[0];
  addSubtask(probe,{title:'尝试A'});                     /* 探针下尝试动作 ✓ */
  addProbe(probe,{question:'子问题：哪个参数？',stopCond:'s2'});  /* 子探针=addProbe 在探针父级上细化（✅K） */
  eq(probe.children.length,2);
  eq(probe.children[1].kind,'probe');
});
t('R106 终态只读：closed 分支禁建/禁排，reopen 唯一出口',()=>{
  const r=mkT1('CR',['b']);
  addSubtask(r.children[0],{title:'leaf'});
  closeBranch(r.children[0],{kind:'abandoned',note:'x'});
  let e1=null;try{addSubtask(r.children[0],{title:'y'})}catch(x){e1=x}
  if(!e1||!/终态分支只读/.test(e1.message))throw new Error('终态建卡未拦');
  let e2=null;try{assignPeriod(r.children[0].children[0],'w','2026-11-11')}catch(x){e2=x}
  if(!e2)throw new Error('终态排期未拦');
  reopenBranch(r.children[0]);
  addSubtask(r.children[0],{title:'z'});                 /* reopen 后放行 */
  eq(r.children[0].children.length,2);
});
t('R102 冻结门槛：未落定探针在→拒绝并列出（两区：探针在探索区）',()=>{
  const r=mkGov();
  setGov(r.children[0],{type:'T2',goal:[1,1,1],method:[0,0,0]});
  const ex=r.children[0].children.find(c=>c.zone==='explore');
  addProbe(ex,{question:'路线?',stopCond:'两周'});
  let e=null;try{freezeMethodChecked(r.children[0])}catch(x){e=x}
  if(!e||!/冻结门槛/.test(e.message)||!/路线\?/.test(e.message))throw new Error('门槛未生效或未列证据');
  settleProbe(ex.children[ex.children.length-1],{outcome:'continue',conclusion:'ok'});
  freezeMethodChecked(r.children[0]);                    /* 落定后放行：冻结转发探索区 */
  eq(ex.frozen!=null,true);
});
t('R103 迁移门槛：活跃探针→拒绝；abandonProbes→随迁移放弃',()=>{
  const r=mkT1('MG',['b']);
  setGov(r.children[0],{type:'T4',goal:[0,0,0],method:[0,0,0]});
  addProbe(r.children[0],{question:'q',stopCond:'s'});
  const probe=r.children[0].children[r.children[0].children.length-1];
  let e=null;try{setGovChecked(r.children[0],{type:'T2',goal:[1,1,1],method:[0,0,0]})}catch(x){e=x}
  if(!e||!/迁移门槛/.test(e.message))throw new Error('迁移未拦');
  setGovChecked(r.children[0],{type:'T2',goal:[1,1,1],method:[0,0,0],abandonProbes:true});
  eq(probe.abandoned,true);
  eq(r.children[0].gov.type,'T2');
});
t('R105 落定传播：尝试动作随终态',()=>{
  const r=mkT1('LP',['b']);
  setGov(r.children[0],{type:'T4',goal:[0,0,0],method:[0,0,0]});
  addProbe(r.children[0],{question:'q',stopCond:'s'});
  const probe=r.children[0].children[r.children[0].children.length-1];
  addSubtask(probe,{title:'尝试1'});
  settleProbe(probe,{outcome:'continue',conclusion:'done'});
  eq(probe.children[0].abandoned,true);
  eq(probe.children[0].closeNote,'探针已落定');
});
t('子探针＝笔记（2026-11-06）：父探针「继续」落定不随终态；子探针及其 Wood 保留为记录',()=>{
  const r=mkT1('SUB',['b']);
  setGov(r.children[0],{type:'T2',goal:[1,1,1],method:[0,0,0]});
  const ex=r.children[0].children.find(c=>c.zone==='explore');
  addProbe(ex,{question:'q',stopCond:'s'});
  const probe=ex.children[ex.children.length-1];
  addProbe(probe,{question:'sub?',stopCond:'s'});
  const sub=probe.children[probe.children.length-1];
  addSubtask(sub,{title:'sub try'});
  addSubtask(probe,{title:'try1'});
  settleProbe(probe,{outcome:'continue',conclusion:'done'});
  eq(!!sub.abandoned,false);                       /* 子探针收束为探针树记录 */
  eq(!!sub.children[0].abandoned,false);           /* 子探针内部 Wood 同为笔记 */
  eq(probe.children.find(c=>c.title==='try1').abandoned,true);  /* 本层尝试动作随终态（R105） */
});
t('R97 批量赋月：只写叶子、容器零赋值、一步 undo',()=>{
  const r=mkT1('BM',['b']);
  addSubtask(r.children[0],{title:'l1',hours:1});
  addSubtask(r.children[0],{title:'l2',hours:1});
  const res=assignBranchMonth(r.children[0],'2026-12');
  eq(res.assigned,2);
  eq(r.children[0].assignM||null,null);          /* 容器零赋值（R97） */
  eq(G.branchMonths(r.children[0]),['2026-12']); /* 分支月份=派生 */
  undo();
  eq(r.children[0].children[0].assignM||null,null);
  eq(G.branchMonths(r.children[0]),[]);
});
t('R98 completeOf 路由：probe→ROUTE_SETTLE；task→勾选；milestone→拒',()=>{
  const r=mkT1('CO',['b','b4']);
  setGov(r.children[1],{type:'T4',goal:[0,0,0],method:[0,0,0]});
  addSubtask(r.children[0],{title:'t1',hours:1});
  const leaf=r.children[0].children[0];
  eq(completeOf(leaf),  'done');
  eq(leaf.progress,1);
  addProbe(r.children[1],{question:'q',stopCond:'s'});   /* 探针须建在 T4（R85） */
  const probe=r.children[1].children[0];
  let e=null;try{completeOf(probe)}catch(x){e=x}
  if(!e||e.message!=='ROUTE_SETTLE')throw new Error('探针路由错误');
  const ms={kind:'milestone',children:[],parent:r.children[0]};
  let e2=null;try{completeOf(ms)}catch(x){e2=x}
  if(!e2||!/派生点亮/.test(e2.message))throw new Error('里程碑路由错误');
});
t('R99 事件值快照：删除对象后事件自足（ref.title 保留）',()=>{
  const r=mkT1('EV',['牺牲者']);
  const b=r.children[0];
  const titleAtType=b.title;
  const rt0=r.events.find(x=>x.type==='retype');
  if(!rt0)throw new Error('前置失败：无 retype 事件');
  removeNode(b);                                   /* 对象删除后事件必须自足 */
  const rt=r.events.find(x=>x.type==='retype');
  if(!rt||!rt.ref||rt.ref.title!==titleAtType)
    throw new Error('retype 事件缺 ref 快照或 title 不符');
  if(rt.ref.effType!=='T1')throw new Error('ref.effType 缺失');
});

console.log('[T2 两区] 定型自动建区 / 配月作用域（拍板 2026-11-05）');
t('T2 定型自动建两区（幂等）：探索区挂锁、执行区开放；改型离开 T2 解锁',()=>{
  const r=mkT1('Z2',['b']);
  setGov(r.children[0],{type:'T2',goal:[1,1,1],method:[0,0,0]});
  const M=r.children[0];
  const ex=M.children.find(c=>c.zone==='explore');
  const zx=M.children.find(c=>c.zone==='execute');
  if(!ex||!zx)throw new Error('两区未创建');
  eq(ex.lock.scope,'down');
  eq(zx.lock||null,null);
  setGov(M,{type:'T2',goal:[1,1,1],method:[0,0,0]});   /* 重定型 T2：幂等不重复建区 */
  eq(M.children.filter(c=>c.zone).length,2);
  setGov(M,{type:'T1',goal:[1,1,1],method:[1,1,1]});   /* 离开 T2：探索区解锁，区保留 */
  eq(ex.lock||null,null);
  eq(M.children.filter(c=>c.zone).length,2);
});
t('T2 批量赋月只作用执行区：探索区探针不锚月',()=>{
  const r=mkT1('Z3',['b']);
  setGov(r.children[0],{type:'T2',goal:[1,1,1],method:[0,0,0]});
  const M=r.children[0];
  const ex=M.children.find(c=>c.zone==='explore');
  const zx=M.children.find(c=>c.zone==='execute');
  addProbe(ex,{question:'q',stopCond:'s'});
  addSubtask(zx,{title:'交付1',hours:2});
  const res=assignBranchMonth(M,'2026-12');
  eq(res.assigned,1);                          /* 只有执行区的交付叶被赋月 */
  eq(zx.children[0].assignM,'2026-12');
  eq(ex.children[0].assignM||null,null);       /* 探针不锚月 */
  eq(G.branchMonths(M),['2026-12']);           /* 分支月份=执行区叶子的派生 */
});

console.log('[AI-DOC/3 §7] 依赖硬锁·extWait·T4 spawn·T3 三出口（R109–R122）');
import {spawnChildBranch,goalVersionExit,resolveExtWait,toggleExtWait,ensureT4Domains,assignProbePackage,convertT4} from '../src/mutations.js';
import {monthPlanTree,probeSubtree,t3CurrentGoal} from '../src/queries.js';
t('R109 依赖硬锁：前置未完成→完成被拦；完成→解锁',()=>{
  const r=mkT1('DL',['b']);
  const a=addSubtask(r.children[0],{title:'前置A',hours:1});
  const b=addSubtask(r.children[0],{title:'后续B',hours:1});
  setDeps(b,[a.id]);
  let e=null;try{completeOf(b)}catch(x){e=x}
  if(!e||!/BLOCKED/.test(e.message))throw new Error('依赖锁未拦截');
  completeOf(a);                       /* 前置完成 → 自动解锁 */
  eq(completeOf(b),'done');            /* 解锁后可完成 */
  eq(b.progress,1);
});
t('R110 外部前置锁：未触发→不可完成；触发→解锁',()=>{
  const r=mkT1('EW',['b']);
  const t1=addSubtask(r.children[0],{title:'等耗材',hours:1});
  toggleExtWait(t1,true);
  let e=null;try{completeOf(t1)}catch(x){e=x}
  if(!e||!/外部前置/.test(e.message))throw new Error('外部前置锁未拦截');
  resolveExtWait(t1);
  eq(completeOf(t1),'done');
});
t('R112 多依赖全解锁',()=>{
  const r=mkT1('MD',['b']);
  const a=addSubtask(r.children[0],{title:'A',hours:1});
  const b=addSubtask(r.children[0],{title:'B',hours:1});
  const c=addSubtask(r.children[0],{title:'C',hours:1});
  setDeps(c,[a.id,b.id]);
  let e=null;try{completeOf(c)}catch(x){e=x}
  if(!e||!/A.*B|B.*A/.test(e.message))throw new Error('多依赖未全列');
  completeOf(a);
  e=null;try{completeOf(c)}catch(x){e=x}
  if(!e)throw new Error('部分完成不应解锁');
  completeOf(b);
  eq(completeOf(c),'done');
});
t('R118 T4 spawn：创建 T2 子分支（含两区），T4 保留',()=>{
  const r=mkT1('SP',['t4']);
  setGov(r.children[0],{type:'T4',goal:[0,0,0],method:[0,0,0]});
  const child=spawnChildBranch(r.children[0],'T2',{title:'探索后执行'});
  eq(r.children[0].gov.type,'T4');           /* T4 保留 */
  eq(child.gov.type,'T2');                    /* 子分支 T2 */
  const ex=child.children.find(c=>c.zone==='explore');
  const zx=child.children.find(c=>c.zone==='execute');
  if(!ex||!zx)throw new Error('T2 子分支未自动建两区');
  addProbe(ex,{question:'残余问题?',stopCond:'两周'});   /* 子分支探索区正常 */
});
t('R118 T4 spawn 禁嵌套 T4',()=>{
  const r=mkT1('SP4',['t4']);
  setGov(r.children[0],{type:'T4',goal:[0,0,0],method:[0,0,0]});
  let e=null;try{spawnChildBranch(r.children[0],'T4',{})}catch(x){e=x}
  if(!e||!/嵌套 T4/.test(e.message))throw new Error('嵌套 T4 未拦');
});
t('R116/R117 T3 三出口：出下一版',()=>{
  const r=mkT1('T3E',['b']);
  setGov(r.children[0],{type:'T3',goal:[0,1,1],method:[1,1,1]});
  const v=goalVersionExit(r.children[0],{choice:'next',goal:'v2 假设',verify:'下一轮'});
  eq(v,1);
  eq(r.goalVersions[r.goalVersions.length-1].goal,'v2 假设');
});
t('R116 T3 三出口：版本接受→转 T1',()=>{
  const r=mkT1('T3A',['b']);
  setGov(r.children[0],{type:'T3',goal:[0,1,1],method:[1,1,1]});
  addGoalVersion(r,{goal:'v1 最终目标',verify:''});
  goalVersionExit(r.children[0],{choice:'accept'});
  eq(r.children[0].gov.type,'T1');
});
t('R116 T3 三出口：满意即止→关闭',()=>{
  const r=mkT1('T3S',['b']);
  setGov(r.children[0],{type:'T3',goal:[0,1,1],method:[1,1,1]});
  goalVersionExit(r.children[0],{choice:'satisfied',note:'够了'});
  eq(r.children[0].closed.kind,'satisfied');
});
t('R111 due 字段持久化往返',()=>{
  const r=mkT1('DD',['b']);
  const l=addSubtask(r.children[0],{title:'有期限',hours:1});
  l.due='2026-12-31';
  const plain=P.serializeTree(r);
  const back=P.deserializeTree(plain);
  const bl=back.children[0].children[0];
  eq(bl.due,'2026-12-31');
});
t('R110 extWaitState 持久化往返',()=>{
  const r=mkT1('ES',['b']);
  const l=addSubtask(r.children[0],{title:'外部',hours:1});
  toggleExtWait(l,true);
  resolveExtWait(l);
  const plain=P.serializeTree(r);
  const back=P.deserializeTree(plain);
  const bl=back.children[0].children[0];
  eq(bl.extWaitState,'resolved');
});
t('已知未知清单持久化往返（T2/T4 探针种子）',()=>{
  const r=mkT1('UNK',['b']);
  const b=r.children[0];
  setGov(b,{type:'T2',goal:[1,1,1],method:[0],unknowns:['哪条路线可行','baseline 多少分']});
  const plain=P.serializeTree(r);
  const back=P.deserializeTree(plain);
  eq(back.children[0].gov.unknowns,['哪条路线可行','baseline 多少分']);
});
t('setUnknowns：去空白/去重/截断 20 条，不动型别与判型证据',()=>{
  const r=mkT1('UNK2',['b']);
  const b=r.children[0];
  setGov(b,{type:'T4',goal:[0,0,0],method:[0],unknowns:['旧']});
  const list=['  A  ','A','','B'];
  for(let i=0;i<25;i++)list.push('U'+i);
  setUnknowns(b,list);
  eq(b.gov.type,'T4');
  eq(b.gov.goal,[0,0,0]);
  eq(b.gov.unknowns.slice(0,3),['A','B','U0']);
  eq(b.gov.unknowns.length,20);
});
t('setUnknowns 拒绝非 T2/T4 分支',()=>{
  const r=mkT1('UNK3',['b']);
  const b=r.children[0];   /* mkT1 已定型 T1 */
  let threw=false;
  try{setUnknowns(b,['x'])}catch(e){threw=true}
  eq(threw,true);
});

console.log('[T4 决策节点] 双域 · 探针只做探索 · 执行走 ➜ 转化（2026-11-06）');
t('T4 定型自动建双域：方法探针域 / 目标探针域（标题规范化）',()=>{
  const r=mkT1('T4D',['t4']);
  setGov(r.children[0],{type:'T4',goal:[0,0,0],method:[0,0,0]});
  const b=r.children[0];
  const mz=b.children.find(c=>c.zone==='method');
  const gz=b.children.find(c=>c.zone==='goal');
  if(!mz||!gz)throw new Error('T4 双域未自动创建');
  eq(mz.title,'方法探针');
  eq(gz.title,'目标探针');
});
t('T4 旧档双域惰性改名（方法域→方法探针 · 目标域→目标探针）',()=>{
  const r=mkT1('T4N',['t4']);
  const b=r.children[0];
  setGov(b,{type:'T4',goal:[0,0,0],method:[0,0,0]});
  const mz=b.children.find(c=>c.zone==='method');
  const gz=b.children.find(c=>c.zone==='goal');
  mz.title='方法域';gz.title='目标域';            /* 模拟老档标题 */
  ensureT4Domains(b);
  eq(mz.title,'方法探针');
  eq(gz.title,'目标探针');
});
t('underT4 判定：T4 域内探针=true；T2 探索区探针=false；spawn 子分支内=false',()=>{
  const r=mkT1('T4U',['t4','t2']);
  const b4=r.children[0],b2=r.children[1];
  setGov(b4,{type:'T4',goal:[0,0,0],method:[0,0,0]});
  setGov(b2,{type:'T2',goal:[1,1,1],method:[0,0,0]});
  const mz=b4.children.find(c=>c.zone==='method');
  const p4=addProbe(mz,{question:'路线可行?',stopCond:'两周'});
  const ex2=b2.children.find(c=>c.zone==='explore');
  const p2=addProbe(ex2,{question:'方法?',stopCond:'两周'});
  eq(G.underT4(p4),true);
  eq(G.underT4(p2),false);
  const child=spawnChildBranch(b4,'T1',{title:'转化后执行'});
  eq(G.underT4(child),false);                    /* 子分支有自己的型 → 可执行 */
});
t('T4 探针落定后不长 Wood（唯一执行出口＝顶层画布 ➜ 转化）',()=>{
  const r=mkT1('T4W',['t4']);
  const b=r.children[0];
  setGov(b,{type:'T4',goal:[0,0,0],method:[0,0,0]});
  const mz=b.children.find(c=>c.zone==='method');
  const p=addProbe(mz,{question:'哪条路线?',stopCond:'两周无结论'});
  addSubtask(p,{title:'探索尝试·跑一次 demo'});      /* 探索期允许尝试动作 */
  settleProbe(p,{outcome:'continue',conclusion:'路线 B 可行'});
  let e=null;try{addSubtask(p,{title:'执行 Wood'})}catch(x){e=x}
  if(!e||!/不长 Wood/.test(e.message))throw new Error('T4 落定探针下仍可长 Wood');
  if(p.children.some(c=>c.wlane==='exec'))throw new Error('出现执行 Wood');
});
t('T2 探索区落定探针仍可长 Wood（落定即长 Wood 不受 T4 规则影响）',()=>{
  const r=mkT1('T2W',['t2']);
  const b=r.children[0];
  setGov(b,{type:'T2',goal:[1,1,1],method:[0,0,0]});
  const ex=b.children.find(c=>c.zone==='explore');
  const p=addProbe(ex,{question:'方法怎么定?',stopCond:'两周'});
  settleProbe(p,{outcome:'continue',conclusion:'方法冻结'});
  const w=addSubtask(p,{title:'执行 Wood'});
  if(!w)throw new Error('T2 落定探针下应可长 Wood');
});

console.log('[P2 月度全任务] 三要素分组 · 探针子树 · 去重（2026-11-06）');
t('三要素：分支组直挂本月条目（无区容器）；Wood 在前探针在后；别月的卡不进',()=>{
  const r=mkT1('MP',['t2']);
  const b=r.children[0];
  setGov(b,{type:'T2',goal:[1,1,1],method:[0,0,0]});
  const ex=b.children.find(c=>c.zone==='explore');
  const zx=b.children.find(c=>c.zone==='execute');
  const p=addProbe(ex,{question:'哪条路线?',stopCond:'两周'});
  assignPeriod(p,'m','2026-12');
  const t1=addSubtask(zx,{title:'执行卡',lvl:'month'});
  assignPeriod(t1,'m','2026-12');
  const tOther=addSubtask(zx,{title:'别月的卡',lvl:'month'});
  assignPeriod(tOther,'m','2027-01');
  const gs=monthPlanTree(r,'2026-12');
  eq(gs.length,1);
  const g=gs[0];
  eq(g.branch.id,b.id);
  if(g.zones)throw new Error('三要素版不应有区容器组');
  eq(g.cards.map(c=>c.id),[t1.id,p.id]);            /* Wood 在前、探针在后 */
  if(g.cards.some(c=>c.id===tOther.id))throw new Error('别月的卡不进本月视图');
});
t('探针条目挂全部活跃子树（子探针＋Wood，不按 assignM 过滤）；祖先条目去重',()=>{
  const r=mkT1('MP2',['t2']);
  const b=r.children[0];
  setGov(b,{type:'T2',goal:[1,1,1],method:[0,0,0]});
  const ex=b.children.find(c=>c.zone==='explore');
  const p=addProbe(ex,{question:'根问题?',stopCond:'两周'});
  assignPeriod(p,'m','2026-12');
  const sub=addProbe(p,{question:'子问题?',stopCond:'一周'});
  const try1=addSubtask(p,{title:'尝试·跑demo'});
  const w2=addSubtask(sub,{title:'子探针下的尝试'});
  assignPeriod(w2,'m','2026-12');                    /* 已分配的祖先条目内部 → 不重复成卡 */
  const gs=monthPlanTree(r,'2026-12');
  eq(gs.length,1);
  eq(gs[0].cards.map(c=>c.id),[p.id]);               /* 只有根探针成卡 */
  const st=probeSubtree(p);
  if(!st.includes(sub)||!st.includes(try1)||!st.includes(w2))
    throw new Error('探针子树缺子探针/尝试');
});
t('spawn 子分支各自成组（不并入 T4 父组）；P2 建的 lvl=month 卡计入',()=>{
  const r=mkT1('MP3',['t4']);
  const b4=r.children[0];
  setGov(b4,{type:'T4',goal:[0,0,0],method:[0,0,0]});
  const child=spawnChildBranch(b4,'T1',{title:'转化执行'});
  const c1=addSubtask(child,{title:'转化后的卡',lvl:'month'});
  assignPeriod(c1,'m','2026-12');
  const gs=monthPlanTree(r,'2026-12');
  eq(gs.length,1);
  eq(gs[0].branch.id,child.id);                      /* 最近分支锚点=spawn 子分支 */
  eq(gs[0].cards.map(c=>c.id),[c1.id]);
});
t('落定探针的执行 Wood 落月 → 探针隐式进月视图（Wood 在子树里，不重复成卡）',()=>{
  const r=mkT1('MP4',['t2']);
  const b=r.children[0];
  setGov(b,{type:'T2',goal:[1,1,1],method:[0,0,0]});
  const ex=b.children.find(c=>c.zone==='explore');
  const p=addProbe(ex,{question:'方法?',stopCond:'两周'});
  settleProbe(p,{outcome:'continue',conclusion:'方法冻结'});
  const exec=addSubtask(p,{title:'执行 Wood',wlane:'exec'});
  assignPeriod(exec,'m','2026-12');                  /* 探针未落月，Wood 落月 */
  const gs=monthPlanTree(r,'2026-12');
  eq(gs.length,1);
  eq(gs[0].cards.map(c=>c.id),[p.id]);               /* 探针隐式成卡（容器） */
  const st=probeSubtree(p);
  if(!st.includes(exec))throw new Error('执行 Wood 应在探针子树里呈现');
});
t('convertT4：T4 原地回转型（旧 spawn 内容并入本体、解除自锁、记来源型）',()=>{
  const r=mkT1('CV',['t4']);
  const b=r.children[0];
  setGov(b,{type:'T4',goal:[0,0,0],method:[0,0,0]});
  setLock(b,{scope:'self',mode:'standing',reason:'T4 常态'});
  const child=spawnChildBranch(b,'T1',{title:'旧转化执行'});
  const w=addSubtask(child,{title:'执行卡'});
  convertT4(b,'T1');
  eq(b.gov.type,'T1');                          /* 本分支回转型 */
  eq(b.gov.retypedFrom,'T4');                   /* 徽标显示来源型 T4→T1 */
  eq(b.lock,null);                              /* 自锁解除 */
  if(b.children.includes(child))throw new Error('旧 spawn 子分支未移除');
  if(!b.children.includes(w))throw new Error('执行卡未并入本体');
  eq(w.parent===b,true);
});
t('assignProbePackage：分配探针带动内部所有未排期 Wood（递归）；子探针与已排期的保留',()=>{
  const r=mkT1('PKG',['t4']);
  const b=r.children[0];
  setGov(b,{type:'T4',goal:[0,0,0],method:[0,0,0]});
  const mz=b.children.find(c=>c.zone==='method');
  const p=addProbe(mz,{question:'WOOD 包?',stopCond:'两周'});
  const sub=addProbe(p,{question:'子问题?',stopCond:'一周'});
  const a1=addSubtask(p,{title:'试探1'});
  const a2=addSubtask(sub,{title:'子探针的试探'});
  const busy=addSubtask(sub,{title:'已排期的'});
  assignPeriod(busy,'w','2026-12-02');               /* 已自带排期 */
  const moved=assignProbePackage(p,'w','2026-12-09');
  eq(a1.assignW,'2026-12-09');                       /* 未排期 Wood 跟随（递归到子探针之下） */
  eq(a2.assignW,'2026-12-09');
  if(sub.assignW)throw new Error('子探针自身不跟随（有自己的排期生命周期）');
  eq(busy.assignW,'2026-12-02');                     /* 已排期的保留不覆盖 */
  if(moved!==2)throw new Error('moved='+moved+'（应带动 2 张未排期 Wood）');
});
t('分配继承：分支详情新增 Wood 自动跟随已确定的月（无需重拖分支）',()=>{
  const r=mkT1('INH',['t2']);
  const b=r.children[0];
  setGov(b,{type:'T2',goal:[1,1,1],method:[0,0,0]});
  const zx=b.children.find(c=>c.zone==='execute');
  const w1=addSubtask(zx,{title:'已有卡',lvl:'month'});
  assignPeriod(w1,'m','2026-12');
  const w2=addSubtask(zx,{title:'详情里新增的卡',lvl:'month'});
  eq(w2.assignM,'2026-12');                          /* 详情更新 → 分配自动更新 */
});
t('分配继承：探针祖先落周 → 新试探跟随周；兄弟混排则不继承',()=>{
  const r=mkT1('INH2',['t2']);
  const b=r.children[0];
  setGov(b,{type:'T2',goal:[1,1,1],method:[0,0,0]});
  const ex=b.children.find(c=>c.zone==='explore');
  const p=addProbe(ex,{question:'探针?',stopCond:'两周'});
  assignPeriod(p,'w','2026-12-09');                  /* 探针落周 */
  const t1=addSubtask(p,{title:'新试探'});
  eq(t1.assignW,'2026-12-09');                       /* 跟随探针的周 */
  const zx=b.children.find(c=>c.zone==='execute');
  const x1=addSubtask(zx,{title:'11月卡',lvl:'month'});assignPeriod(x1,'m','2026-11');
  const x2=addSubtask(zx,{title:'12月卡',lvl:'month'});assignPeriod(x2,'m','2026-12');
  const x3=addSubtask(zx,{title:'混排下的新卡',lvl:'month'});
  if(x3.assignM)throw new Error('兄弟混排不应继承（实际 '+x3.assignM+'）');
});
t('t3CurrentGoal：最后一个版本永远是当前版本（忽略 sel）；无 goalTree 为 null',()=>{
  const r=mkT1('T3G',['t3']);
  const b=r.children[0];
  setGov(b,{type:'T3',goal:[0,1,1],method:[1,1,1]});
  eq(t3CurrentGoal(b),null);                          /* 还没建目标 */
  b.goalTree={goals:{g1:{v:1,goal:'v1',verify:'',parents:[]},
                    g2:{v:2,goal:'v2',verify:'',parents:['g1']}},sel:null};
  eq(t3CurrentGoal(b),'g2');                          /* 当前＝最高版本 */
  b.goalTree.sel='g1';
  eq(t3CurrentGoal(b),'g2');                          /* 2026-11-14 拍板：无视 sel，最后版本永远是当前 */
});


console.log('[schema] 深校验（P3：字段级契约）');
import {validateDocDeep} from '../src/schema.js';
let _savedRootForSchema=data.root;
function mkDoc(mut){
  const r=makeTopTree('S',['a','b']).root;
  data.root=r;                                   /* 治理写操作要求当前树 */
  setGov(r.children[0],{type:'T1',goal:[1,1,1],method:[1,1,1]});
  const plain=P.serializeTree(r);
  const w=P.serializeWorld({domains:[{id:1,name:'d',color:'#fff'}],trees:[plain],
    active:{domainId:1,treeId:r.id},island:{treeSlots:[]},temps:[],caps:null});
  if(mut)mut(w,plain);
  return w;
}
t('合法 v3 文档零问题',()=>{
  eq(validateDocDeep(mkDoc()),[]);
});
t('缺 id / id 重复被拦',()=>{
  const w=mkDoc(x=>{delete x.trees[0].children[0].id});
  if(!validateDocDeep(w).some(s=>/缺 id/.test(s)))throw new Error('缺 id 未拦');
  const w2=mkDoc(x=>{x.trees[0].children[1].id=x.trees[0].children[0].id});
  if(!validateDocDeep(w2).some(s=>/id 重复/.test(s)))throw new Error('重复未拦');
});
t('kind/zone/closed 非法值被拦',()=>{
  const w=mkDoc(x=>{x.trees[0].children[0].kind='warp'});
  if(!validateDocDeep(w).some(s=>/kind 非法/.test(s)))throw new Error('kind 未拦');
  const w2=mkDoc(x=>{x.trees[0].children[0].zone='limbo'});
  if(!validateDocDeep(w2).some(s=>/zone 非法/.test(s)))throw new Error('zone 未拦');
  const w3=mkDoc(x=>{x.trees[0].closed={kind:'vanished',at:1}});
  if(!validateDocDeep(w3).some(s=>/closed.kind 非法/.test(s)))throw new Error('closed 未拦');
});
t('dependsOn 指向不存在 id / 非数字被拦',()=>{
  const w=mkDoc(x=>{x.trees[0].children[0].dependsOn=[99999]});
  if(!validateDocDeep(w).some(s=>/不存在 id/.test(s)))throw new Error('悬空依赖未拦');
  const w2=mkDoc(x=>{x.trees[0].children[0].dependsOn=['abc']});
  if(!validateDocDeep(w2).some(s=>/非数字/.test(s)))throw new Error('非数字未拦');
});
t('探针缺 stopCond（未落定）被拦；settled 后放行',()=>{
  const w=mkDoc(x=>{const c=x.trees[0].children[0];c.kind='probe';
    c.probe={question:'q?',buy:'method'}});
  if(!validateDocDeep(w).some(s=>/stopCond 缺失/.test(s)))throw new Error('stopCond 未拦');
  const w2=mkDoc(x=>{const c=x.trees[0].children[0];c.kind='probe';
    c.probe={question:'q?',buy:'method',settled:{outcome:'continue',conclusion:'ok',at:1}}});
  eq(validateDocDeep(w2).filter(s=>/probe/.test(s)),[]);
});
t('月键/日键格式被拦',()=>{
  const w=mkDoc(x=>{x.trees[0].children[0].assignM='2026_11'});
  if(!validateDocDeep(w).some(s=>/assignM/.test(s)))throw new Error('月键未拦');
  const w2=mkDoc(x=>{x.trees[0].children[0].assignD='2026/11/08'});
  if(!validateDocDeep(w2).some(s=>/assignD/.test(s)))throw new Error('日键未拦');
});
t('importJSON 对深校验失败的文档拒载',()=>{
  const w=mkDoc(x=>{x.trees[0].children[0].dependsOn=[424242]});
  eq(P.importJSON(JSON.stringify(w)),null);
});

console.log('────────────────────────');
console.log(`Pass ${n} / Fail ${f}`);
process.exit(f?1:0);
