/* 纯逻辑单测（7号 §D：〔自〕断言全部进单测）
   只测零 DOM/零 three 的模块：data / persistence / slots / calendar。 */
import {derive,makeTopTree,makeBareTree,allocId,seedIds,maxIdOf,setIdSalt} from '../src/data.js';
import * as P from '../src/persistence.js';
import {allocateTreeSlot,slotOf,releaseTreeSlot,TREE_CAP,crownScaleOf,islandRadiusOf} from '../src/slots.js';
import {weekKeyOf,monthOf,dayCapOf,weekDays,isOverdue,effTimeline,weekLabel,dayStartMs,setClock,origTimeline,canWithdraw} from '../src/calendar.js';
import {fallenFruits,leafPile,dayItems,pendingOverdue,isTreeComplete,weekLeaves,periodStatement,monthsWithData} from '../src/queries.js';
import {projectWeek} from '../src/week-projection.js';
import {snapNode,reviveNode,isAtomicField} from '../src/rules.js';
import * as G from '../src/governance.js';
import * as HM from '../src/hud-model.js';   /* 世界外壳读数的纯模型：顶栏 / 悬停卡 / 提示条 */
import * as TL from '../src/tree-layout.js'; /* 果穗树的纯模型：枝 / 果划分、状态、螺旋排布、树高 */
import {crownT,prepareSpec} from '../../ez-tree/src/lxp/adapter.js';   /* ez-tree 的建造规格（纯函数）：顶端均衡分叉的挂点 */
import {fmtH,mulberry32} from '../src/utils.js';
import {planLeafPile,airLeafPose} from '../src/demo/leaf-pile-model.js';   /* 落叶堆的布局（纯计算） */
import {planFruits} from '../src/demo/fruit-layout.js';                   /* 落果的摆位（纯计算） */
import {makeStream,STREAM_BANK,STREAM_APRON} from '../src/demo/stream-model.js';          /* 卫星岛溪流的形状（纯计算） */
import * as Mut from '../src/mutations.js';
import {undo,redo,updateTask,updateTemp,addSubtask,bulkMakeup,
        assignPeriod,removeNode,setGov,addProbe,settleProbe,
        updateProbeSettled,setDeps,closeBranch,reopenBranch,addGoalVersion,
        setUnknowns,renameNode,setSuspended} from '../src/mutations.js';
import {merge3,docEqual} from '../src/sync-merge.js';
import {data} from '../src/state.js';
import {ribbonD,headD} from '../src/modules/decomposer.js';   /* 分解器连线的纯几何（锥形枝条 / 箭头三角） */
import {collectDayLeaves} from '../src/day-assign.js';        /* 落日排期叶的收集（周页拖拽 / 右键分配到今日共用） */
/* 钉死"今天"（模块 14 的 R129 守卫按真实时间判过期；套件不再随日历漂移）：
   2026-11-01（周日）——晚于所有"过去"夹具（10 月及更早），早于原语分配的全部目标（11-04 起）。 */
setClock('2026-11-01');

let n=0,f=0;
/* 同步用例。传进来的函数若返回 Promise，说明本该写 await ta(...)：直接判失败——
   t() 不会等待，否则异步断言还没跑到就"通过"了。 */
function t(name,fn){try{
    const r=fn();
    if(r&&typeof r.then==='function')throw new Error('异步用例必须写成 await ta(name, async () => {...})');
    n++;console.log('  ✓ '+name)}
  catch(e){f++;console.error('  ✗ '+name+'\n    '+e.message)}}
/* 异步用例：await ta(name, async () => {...}) */
async function ta(name,fn){
  try{await fn();n++;console.log('  ✓ '+name)}
  catch(e){f++;console.error('  ✗ '+name+'\n    '+((e&&e.stack)||e))}}
function eq(a,b,msg){if(JSON.stringify(a)!==JSON.stringify(b))
  throw new Error((msg||'')+' 期望 '+JSON.stringify(b)+' 实得 '+JSON.stringify(a))}
/* 一次性临时数据目录（附件库 / 服务端用例用），测试结束后整体删除 */
import {mkdtempSync,rmSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
const tmpDirs=[];
function tmp(prefix){
  const d=mkdtempSync(join(tmpdir(),'lxp-test-'+prefix+'-'));
  tmpDirs.push(d);return d}
const T={ta,eq,tmp};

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

console.log('[data] derive（桶/进度）');
t('完成率按工时汇总；完成后翻转',()=>{
  const r=makeTopTree('g',['a','b']).root;
  derive(r);
  eq(r.pct,0);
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
t('dayStartMs 应用日的分界：凌晨 5 点前还算前一天（执行区隔天清用，2026-12-01）',()=>{
  eq(dayStartMs(new Date('2026/11/30 10:00').getTime()),new Date('2026/11/30 05:00').getTime());
  eq(dayStartMs(new Date('2026/12/01 02:00').getTime()),new Date('2026/11/30 05:00').getTime());   /* 0–5 点：仍是 30 日那天 */
  eq(dayStartMs(new Date('2026/12/01 04:59').getTime()),new Date('2026/11/30 05:00').getTime());
  eq(dayStartMs(new Date('2026/12/01 05:00').getTime()),new Date('2026/12/01 05:00').getTime());   /* 过了 5 点才算新的一天 */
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
  eq(effTimeline(c).day,null);
  c.progress=1;derive(r);
  eq(effTimeline(c).day,'2020-01-01');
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

console.log('[undo] 撤销快照按规则收录字段（2026-11 撤销丢字段事故的回归）');
t('#1 无关编辑再撤销：挂起 / 外等时刻与预计返回日 / T3 放弃标记全部保留',()=>{
  const r=makeTopTree('u1',['a','b','c']).root;
  data.root=r;
  setSuspended(r.children[0],true);
  toggleExtWait(r.children[1],true,'2026-12-01');
  r.children[1].t3drop=true;
  const before=JSON.stringify(P.serializeTree(r));
  renameNode(r.children[2],'c renamed');
  eq(undo(),true);
  eq(JSON.stringify(P.serializeTree(r)),before,'撤销后与改动前逐字节一致');
  if(!r.children[0].suspendedAt)throw new Error('suspendedAt 丢失');
  if(!r.children[1].extWaitAt||r.children[1].extWaitDue!=='2026-12-01')throw new Error('外等字段丢失');
  if(!r.children[1].t3drop)throw new Error('t3drop 丢失');
});
t('#1 存档写的每个字段都在撤销快照里（结构性保证：往存档加字段不可能再漏出快照）',()=>{
  const sink={id:1,title:'k',leaf:true,hours:2,lvl:'top',progress:1,completedAt:5,overdue:true,abandoned:true,t3drop:true,
    assignM:'2026-11',assignW:'2026-11-04',assignD:'2026-11-04',makeup:'2026-11-05',order:2,wOrder:3,checklist:[{t:'x',done:true}],
    kind:'probe',zone:'execute',inc:{verify:'v'},
    gov:{type:'T2',typedAt:1,goal:[1,0,0],method:[0,0,0],due:true,retypedFrom:'T4',unknowns:['u']},
    contract:{end:'e',due:'2026-12-01',nonGoals:['n']},
    probe:{question:'q',buy:'goal',goCond:'g',stopCond:'s',rolls:2,settled:{outcome:'continue',conclusion:'c',at:1}},
    dependsOn:[9],extWait:true,extWaitState:'resolved',extWaitAt:3,extWaitDue:'2026-12-01',suspendedAt:4,due:'2026-12-31',
    wlane:'exec',goalRef:'5',goalTree:{goals:{},sel:null},closed:{kind:'satisfied',at:6,note:'n'},closeNote:'cn',children:[]};
  const archived=Object.keys(P.serializeTree(sink)).filter(k=>k!=='children');
  if(archived.length<33)throw new Error('样板节点字段不全：只写了 '+archived.length+' 个');
  const snap=snapNode(sink);
  for(const k of archived){
    if(!isAtomicField(k))throw new Error('存档字段不是原子字段（会被快照排除）：'+k);
    if(!(k in snap))throw new Error('存档字段没进撤销快照：'+k);
  }
  const back=reviveNode(snap);
  for(const k of archived)eq(JSON.stringify(back[k]),JSON.stringify(sink[k]),k);
  /* 运行期 / 结构 / 派生字段不进快照 */
  sink.pos={x:1};sink._p1fold=true;sink.H=99;sink.buckets={};sink.depth=3;sink.parent={};
  const snap2=snapNode(sink);
  eq(['pos','_p1fold','H','buckets','depth','parent'].filter(k=>k in snap2),[]);
});
t('#1 快照不与活动节点共享引用：settleProbe 原地改 gov.due 后，撤销能还原',()=>{
  const r=makeTopTree('u2',['a']).root;
  data.root=r;
  const b=r.children[0];
  setGov(b,{type:'T4',goal:[0,0,0],method:[0,0,0]});
  addProbe(b,{question:'q',stopCond:'s'});
  const probe=b.children.find(c=>c.kind==='probe');
  settleProbe(probe,{outcome:'continue',conclusion:'ok'});
  eq(r.children[0].gov.due,true);
  undo();                                      /* 撤销落定 */
  eq(!!r.children[0].gov.due,false);           /* 旧快照里 gov 是浅拷贝，这里会残留 true */
});
t('#1 将来新增的节点字段自动进快照（不需要记得去改快照清单）',()=>{
  const r=makeTopTree('u3',['a','b']).root;
  data.root=r;
  r.children[0].brandNewField={nested:[1,2]};
  renameNode(r.children[1],'b2');
  undo();
  eq(r.children[0].brandNewField,{nested:[1,2]});
});
t('#7 撤销栈按树 id 认树：树的对象被整体换新（同步 / 导入）后仍能撤销，作用于新对象',()=>{
  const r=makeTopTree('u4',['a','b']).root;
  data.root=r;
  renameNode(r.children[0],'a-renamed');
  data.root=P.deserializeTree(P.serializeTree(r));           /* 同一棵树，对象全部换新 */
  eq(undo(),true);                                           /* 此前：按对象引用认树，整栈作废 */
  eq(data.root.children[0].title,'a');
});
t('#7 文档替换时撤销栈重定位：撤销只回退自己的操作，保留替换带进来的远端修改；重做同理',()=>{
  const r=makeTopTree('u5',['a','b']).root;
  data.root=r;
  renameNode(r.children[0],'a-renamed');                     /* 我的操作 */
  const base={id:r.id,snap:snapNode(r),temps:[]};           /* 替换前活树的样子（world.importDoc 会成对记录） */
  const remote=JSON.parse(JSON.stringify(P.serializeTree(r)));
  remote.children[1].title='b-renamed-remotely';             /* 另一台设备在此期间的修改 */
  data.root=P.deserializeTree(remote);
  Mut.rebaseUndoStack([base]);
  eq(undo(),true);
  eq(data.root.children[0].title,'a');                      /* 我的改名被撤销 */
  eq(data.root.children[1].title,'b-renamed-remotely');     /* 远端的修改保留 */
  eq(redo(),true);
  eq(data.root.children[0].title,'a-renamed');
  eq(data.root.children[1].title,'b-renamed-remotely');     /* 重做只重放自己的操作 */
  /* 远端新增的节点不会因为撤销而消失 */
  const base2={id:r.id,snap:snapNode(data.root),temps:[]};
  const remote2=JSON.parse(JSON.stringify(P.serializeTree(data.root)));
  remote2.children.push({id:999001,title:'远端新建',leaf:true,hours:1});
  data.root=P.deserializeTree(remote2);
  Mut.rebaseUndoStack([base2]);
  eq(undo(),true);
  eq(data.root.children[0].title,'a');
  eq(data.root.children.map(function(c){return c.title}).indexOf('远端新建')>=0,true);
});
t('#7 撤销栈为空时 beforeDocReplace 不拍快照；所属的树已不在时快照作废而不是写到别的树上',()=>{
  const r=makeTopTree('u6',['a']).root;
  data.root=r;
  eq(Mut.beforeDocReplace(),[]);                            /* 没有可撤销的操作：不做任何工作 */
  renameNode(r.children[0],'x');
  const other=makeTopTree('u6b',['z']).root;
  data.root=other;                                          /* 用户切到了另一棵树，而原树已不存在 */
  eq(undo(),false);                                         /* 不得把原树的快照套到当前树上 */
  eq(other.children[0].title,'z');
});
console.log('[写原语] 清单 / 排序 / 目标版本树（此前界面直接改字段：不进撤销栈、不过终态只读）');
t('#4 清单增删改勾选：可撤销、存档往返、空清单不留字段、受终态只读约束',()=>{
  const r=makeTopTree('ck',['a','b']).root;data.root=r;
  Mut.addChecklistItem(r.children[0],'x');Mut.addChecklistItem(r.children[0],'y');
  Mut.toggleChecklistItem(r.children[0],0);
  Mut.renameChecklistItem(r.children[0],1,'z');Mut.removeChecklistItem(r.children[0],0);
  eq(r.children[0].checklist,[{t:'z',done:false}]);
  eq(undo(),true);eq(r.children[0].checklist.map(function(c){return c.t}),['x','z']);   /* 撤销最后一步（删除）；此前这些编辑不进撤销栈 */
  eq(undo(),true);eq(r.children[0].checklist.map(function(c){return c.t}),['x','y']);   /* 再撤销改名 */
  eq(r.children[0].checklist[0].done,true);
  Mut.renameChecklistItem(r.children[0],1,'z');Mut.removeChecklistItem(r.children[0],1);   /* 删掉 z，留下已勾选的 x */
  const back=P.deserializeTree(P.serializeTree(r));
  eq(back.children[0].checklist[0].done,true);
  Mut.removeChecklistItem(r.children[0],0);Mut.removeChecklistItem(r.children[0],0);
  eq('checklist' in r.children[0],false);                                              /* 空清单不留字段 */
  const c=r.children[1];closeBranch(c,{kind:'abandoned'});
  let e=null;try{Mut.addChecklistItem(c,'q')}catch(x){e=x}
  if(!e||!/终态分支只读/.test(e.message))throw new Error('终态分支里的清单写入未拦');
});
t('#4 排序：setOrder / setWOrder 一次写入 = 一步撤销，树任务与临时任务通用；reorderTemp 可撤销；ensureOrder 只补缺失值',()=>{
  const r=makeTopTree('so',['a','b']).root;data.root=r;
  const a=r.children[0],b=r.children[1];
  eq(Mut.setOrder([[a,1],[b,0]]),2);eq(a.order,1);eq(b.order,0);
  undo();eq('order' in r.children[0],false);eq('order' in r.children[1],false);
  Mut.setWOrder([[a,5]]);eq(a.wOrder,5);undo();eq('wOrder' in r.children[0],false);
  Mut.addTemp({title:'t1'});Mut.addTemp({title:'t2'});Mut.addTemp({title:'t3'});
  eq(Mut.reorderTemp(data.temps[2],data.temps[0]),true);
  eq(data.temps.map(function(t){return t.title}),['t3','t1','t2']);
  eq(Mut.reorderTemp(data.temps[0],data.temps[0]),false);            /* 落回原位：不产生撤销 */
  undo();eq(data.temps.map(function(t){return t.title}),['t1','t2','t3']);
  data.temps=[];
  /* 撤销会重建子节点对象：上面的 a / b 已是脱离树的旧对象，这里重新取 */
  eq(Mut.ensureOrder([[r.children[0],7],[r.children[1],8]]),2);eq(r.children[0].order,7);eq(r.children[1].order,8);
  eq(Mut.ensureOrder([[r.children[0],9]]),0);eq(r.children[0].order,7);   /* 已有值的不动 */
});
t('#4 目标版本树：addTreeGoalVersion 追加版本、可继承（排期清零）、旧版已排期任务标 t3drop，一步撤销；migrateGoalRefs 只补缺失',()=>{
  const r=mkT1('gv',['b']);
  const b=r.children[0];
  const c1=addSubtask(b,{title:'v1 任务',hours:2});
  const v1=Mut.addTreeGoalVersion(b,{goal:'目标 v1'});
  eq(v1.v,1);eq(b.goalTree.sel,v1.id);
  eq(Mut.migrateGoalRefs(b,v1.id),1);eq(c1.goalRef,v1.id);
  eq(Mut.migrateGoalRefs(b,v1.id),0);
  assignPeriod(c1,'m','2026-12');
  const v2=Mut.addTreeGoalVersion(b,{goal:'目标 v2',inheritFrom:v1.id});
  eq(v2.v,2);eq(v2.made,1);eq(v2.dropped,1);
  eq(c1.abandoned,true);eq(c1.t3drop,true);
  const copy=b.children.filter(function(c){return c.goalRef===v2.id});
  eq(copy.length,1);eq(copy[0].title,'v1 任务');eq(copy[0].assignM,undefined);
  eq(Object.keys(b.goalTree.goals).length,2);
  undo();
  const b2=r.children[0];
  eq(Object.keys(b2.goalTree.goals).length,1);eq(b2.goalTree.sel,v1.id);
  eq(b2.children.filter(function(c){return c.goalRef===v2.id}).length,0);
  const c1b=b2.children.find(function(c){return c.title==='v1 任务'});
  eq(!!c1b.abandoned,false);eq('t3drop' in c1b,false);eq(c1b.assignM,'2026-12');   /* 撤销=精确还原：字段回到不存在，而不是 false */
  let e=null;try{Mut.addTreeGoalVersion(b2,{goal:'  '})}catch(x){e=x}
  if(!e||!/必填/.test(e.message))throw new Error('空目标未拦');
});
t('#4 assertActiveTree 在今日页（data.root 被换成周虚拟树）不再误拒真实节点',()=>{
  const r=makeTopTree('vt',['a']).root;data.root=r;
  const a=r.children[0];
  data.root={id:-1,title:'本周',children:[],parent:null,_virtual:true,_virtualRoot:true};   /* 今日页 */
  let e=null;try{Mut.setSuspended(a,true)}catch(x){e=x}
  if(e)throw new Error('今日页上对真实节点的治理原语被误拒：'+e.message);
  eq(a.suspendedAt!=null,true);
  Mut.setSuspended(a,false);
  data.root=r;
});

console.log('[node-status] 「任务算不算数」的单一口径（终态 / 挂起）');
import {addDays,parse} from '../src/calendar.js';
t('#3 三个口径一致：周画布画的卡 = 周负载统计的叶；今日清单 = 其中落到当天的叶',()=>{
  const r=makeTopTree('C3',['open','closedB','suspB','abandB']).root;
  data.root=r;
  const wk=weekKeyOf(addDays(parse('2026-12-01'),14)),other=weekKeyOf(addDays(parse(wk),-7));
  const days=weekDays(wk);
  const put=function(branch,title,assign){const l=addSubtask(branch,{title:title,hours:1});Object.assign(l,assign);return l};
  put(r.children[0],'o-day',{assignD:days[1]});
  put(r.children[0],'o-week',{assignW:wk});
  put(r.children[0],'o-other',{assignW:other});
  put(r.children[1],'c-day',{assignD:days[2]});
  put(r.children[1],'c-week',{assignW:wk});
  put(r.children[2],'s-day',{assignD:days[3]});
  put(r.children[2],'s-week',{assignW:wk});
  put(r.children[3],'a-day',{assignD:days[4]});
  closeBranch(r.children[1],{kind:'abandoned'});          /* 已关闭的分支 */
  setSuspended(r.children[2],true);                       /* 已挂起的分支 */
  updateTask(r.children[3].children[0],{abandoned:true}); /* 自己放弃的叶子 */
  derive(r);
  const byId={};(function w(n){byId[n.id]=n.title;n.children.forEach(w)})(r);
  const titles=list=>list.map(l=>byId[l.id]).sort();
  const flat=function v(n,o){(n.children||[]).forEach(function(c){c.children&&c.children.length?v(c,o):o.push(c)});return o};
  const expectations={[wk]:['o-day','o-week'],[other]:['o-other']};
  for(const W of [wk,other]){
    eq(titles(flat(projectWeek({roots:[r],wkKey:W,id:1}),[]).map(c=>c._real)),expectations[W],'第 '+W+' 周画布');
    eq(titles(weekLeaves([r],W)),expectations[W],'第 '+W+' 周负载统计');
    /* 落果 / 欠账里不得出现终态或挂起的叶子 */
    if(fallenFruits([r],[],W,'2999-01-01').some(l=>!G.isActive(l)))throw new Error('落果里出现了终态/挂起的叶子');
    for(const d of weekDays(W))
      eq(titles(dayItems([r],d,[])),titles(weekLeaves([r],W).filter(l=>effTimeline(l).day===d)),W+' 的 '+d+'：今日清单');
  }
  eq(titles(dayItems([r],days[2],[])),[]);eq(titles(dayItems([r],days[3],[])),[]);eq(titles(dayItems([r],days[4],[])),[]);
  if(leafPile([r],[],'2999-01-01','2999-01-01').some(l=>!G.isActive(l)))throw new Error('欠账里出现了终态/挂起的叶子');
});
t('#3 derive 与查询同口径：放弃关闭的分支不计为待办负载、不亮红光；挂起分支不催办',()=>{
  const r=makeTopTree('D3',['open','closedB','suspB']).root;
  data.root=r;
  const open=r.children[0],cB=r.children[1],sB=r.children[2];
  addSubtask(open,{title:'o',hours:2});addSubtask(cB,{title:'c',hours:3});addSubtask(sB,{title:'s',hours:4});
  open.children[0].assignW='2027-01-06';
  cB.children[0].assignD='2000-01-01';                     /* 早就过了日：若仍算数就是逾期 */
  sB.children[0].assignD='2000-01-01';
  closeBranch(cB,{kind:'abandoned'});
  setSuspended(sB,true);
  derive(r,'2026-12-01');
  eq(cB.H,0);eq(cB.buckets,{done:0,overdue:0,assigned:0,floating:0});
  eq(G.isDayUnscheduled(cB.children[0]),false);eq(cB.children[0].redCount,0);   /* 此前：放弃的分支照样亮红光 */
  eq(sB.H,4);eq(sB.buckets,{done:0,overdue:0,assigned:4,floating:0});   /* 挂起：工时照计，不算逾期 */
  eq(G.isDayUnscheduled(sB.children[0]),false);eq(sB.children[0].redCount,0);
  eq(r.H,6);eq(r.buckets,{done:0,overdue:0,assigned:6,floating:0});eq(r.redCount,0);
  eq(r.agg,'assigned');                                            /* 此前：root.agg='floating' */
  /* 做完的叶子即使之后分支被关闭，已完成工时仍然计入 */
  const r2=makeTopTree('D3b',['b']).root;data.root=r2;
  addSubtask(r2.children[0],{title:'done',hours:5});updateTask(r2.children[0].children[0],{progress:1});
  closeBranch(r2.children[0],{kind:'satisfied'});
  derive(r2,'2026-12-01');
  eq(r2.buckets,{done:5,overdue:0,assigned:0,floating:0});eq(r2.pct,1);
  /* 重开 / 恢复之后回到正常口径 */
  data.root=r;reopenBranch(cB);setSuspended(sB,false);derive(r,'2026-12-01');
  eq(r.buckets,{done:0,overdue:7,assigned:2,floating:0});eq(r.redCount,2);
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
t('未排日 不受 assignM 影响（配了月仍算未排日）',()=>{
  const r=makeTopTree('g',['a']).root;
  r.children[0].assignM='2026-10';derive(r);
  if(!G.isDayUnscheduled(r.children[0]))throw new Error('配月后被判成已排日（应仍为未排日）');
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

console.log('[未排日] 卡片标记的单一判定（2026-11-24 拍板：「断梢」概念作废）');
t('未排日 = 排期卡片未完成、仍算数、且沿父链排不到日',()=>{
  const r=makeTopTree('G',['a','b','c']).root;
  const a=r.children[0],b=r.children[1],c=r.children[2];
  eq(G.isDayUnscheduled(a),true);
  a.progress=1;eq(G.isDayUnscheduled(a),false);
  b.abandoned=true;eq(G.isDayUnscheduled(b),false);
  c.assignD='2026-12-03';eq(G.isDayUnscheduled(c),false);
  c.assignD=null;c.makeup='2026-12-04';eq(G.isDayUnscheduled(c),false);
});
t('落日可以从祖先继承；继承不到就是未排日',()=>{
  const r=mkT1('G',['br']);const br=r.children[0];
  const leaf=addSubtask(br,{title:'x'});
  eq(G.isDayUnscheduled(br),false);                /* 容器不是排期卡片 */
  eq(G.isDayUnscheduled(leaf),true);
  br.assignD='2026-12-03';eq(G.isDayUnscheduled(leaf),false);
  br.assignD=null;eq(G.isDayUnscheduled(leaf),true);
});
t('只落周 / 只配月仍算未排日；悬停说明写出排到了哪一级',()=>{
  const r=makeTopTree('G',['a','b']).root;
  const a=r.children[0],b=r.children[1];
  a.assignW='2026-12-02';eq(G.isDayUnscheduled(a),true);
  b.assignM='2026-12';eq(G.isDayUnscheduled(b),true);
  eq(G.daylessTip(a),'未排日 · 已落周 12月'+weekLabel('2026-12','2026-12-02'));
  eq(G.daylessTip(b),'未排日 · 只配了 12月');
  eq(G.daylessTip(makeTopTree('G2',['z']).root.children[0]),'未排日 · 还没有排期');
});
t('探针带子级仍是排期卡片；里程碑、终态 / 挂起分支里的不算',()=>{
  const r=mkT1('G',['br']);const br=r.children[0];
  const p=addProbe(br,{question:'q',stopCond:'s'});
  const sub=addProbe(p,{question:'q2',stopCond:'s2'});
  eq(p.children.length,1);eq(G.isDayUnscheduled(p),true);
  p.kind='milestone';eq(G.isDayUnscheduled(p),false);p.kind='probe';
  setSuspended(br,true);eq(G.isDayUnscheduled(p),false);eq(G.isDayUnscheduled(sub),false);
  setSuspended(br,false);eq(G.isDayUnscheduled(p),true);
  closeBranch(br,{kind:'abandoned'});eq(G.isDayUnscheduled(p),false);
});

console.log('[世界外壳] 顶栏读数 / 悬停卡 / 提示条（hud-model，2026-11-24 第一批修正）');
t('schedStats：未排日 + 已排 + 完成 + 不算数 = 全部排期卡；dayless 与逐个问 isDayUnscheduled 一致',()=>{
  const r=mkT1('H',['br']);const br=r.children[0];
  const l1=addSubtask(br,{title:'a'}),l2=addSubtask(br,{title:'b'}),l3=addSubtask(br,{title:'c'});
  const p=addProbe(br,{question:'q',stopCond:'s'});addProbe(p,{question:'q2',stopCond:'s2'});
  eq(G.schedStats(r),{dayless:5,dayed:0,done:0,out:0,total:5});   /* 3 张叶子 + 探针卡 + 它的子探针卡 */
  l1.progress=1;l2.assignD='2026-12-03';l3.abandoned=true;
  const st=G.schedStats(r);
  eq(st,{dayless:2,dayed:1,done:1,out:1,total:5});
  eq(st.dayless+st.dayed+st.done+st.out,st.total);
  let n=0;(function w(m){(m.children||[]).forEach(function(x){if(G.isDayUnscheduled(x))n++;w(x)})})(r);
  eq(st.dayless,n);
  eq(G.schedStats(br).total,5);                                 /* 从分支起算：悬停卡的分支汇总用 */
  eq(G.schedStats(null).total,0);
});
t('hudModel：条目按优先级排好（越靠后越先给窄窗口让位）；fitPrefix 从最后一项起摘，第一项永远留着',()=>{
  const r=makeTopTree('H',['a','b']).root;
  const m=HM.hudModel(r);
  eq(m.items.map(function(i){return i.k}),['dayless','done','dayed','overdue']);
  eq([m.stage,m.items[0].value,m.items[0].label],['荒芜',2,'未排日']);
  eq(m.items[3].onlyIf,true);                                    /* 过期为 0 时干脆不出现 */
  r.pct=.3;eq(HM.hudModel(r).stage,'半坡');
  const seen=[];const keep=HM.fitPrefix(['a','b','c','d'],function(k){seen.push(k.length);return k.length>2});
  eq(keep,['a','b']);eq(seen,[4,3,2]);
  eq(HM.fitPrefix(['a'],function(){return true}),['a']);          /* 只剩一项就不再问 */
  eq([1,.6,.5,.25,.01,0].map(HM.stageName),['圆满','丰收','半坡','破土','破土','荒芜']);
});
t('cardModel：排期卡给四态 + 工时 + 排到哪一级；分支给一行汇总；根节点没有"去规划页"',()=>{
  /* 不走 mkT1：它会定型配月，叶子就继承了周——这里要先看"什么都没排"的样子 */
  const r=makeTopTree('H',['br']).root;data.root=r;const br=r.children[0];
  const a=addSubtask(br,{title:'x'});
  const views=function(m){return m.go.map(function(g){return g.view+(g.main?'*':'')})};
  let m=HM.cardModel(a,'2026-11-24');
  eq([m.kind,m.state,m.sched,m.path],['card','未排日','未排期',['br']]);
  eq(views(m),['plan','month*']);                             /* 没落周：周度页里没有它，不给周度；主按钮是月度 */
  eq(HM.cardModel(br,'2026-11-24').sum,'分支 · 0% · 含 1 张卡 · 未排日 1 · Σ '+fmtH(br.H));
  eq(HM.cardModel(r,'2026-11-24').go,null);
  a.assignW='2026-12-02';m=HM.cardModel(a,'2026-11-24');
  eq([m.state,m.sched],['未排日','落周 12月'+weekLabel('2026-12','2026-12-02')]);
  eq(m.tip,'未排日 · 已落周 12月'+weekLabel('2026-12','2026-12-02'));
  eq(views(m),['plan','month','week*']);                       /* 落了周：给周度去落日，并作主按钮 */
  a.assignW=null;a.assignM='2026-11';eq(HM.cardModel(a,'2026-11-24').sched,'只配了 11月');
  a.assignM=null;a.assignD='2026-11-20';m=HM.cardModel(a,'2026-11-24');
  /* 11-20 在 11-18 那周：日过了、周也过了 → 日超时·周超时（模块 14 / R128：三级都算过期，文案带层级） */
  eq([m.state,m.late,m.sched],['日超时·周超时',true,'11月20日']);
  a.assignD='2026-11-28';m=HM.cardModel(a,'2026-11-24');eq([m.state,m.late],['已排期',false]);
  a.progress=1;eq(HM.cardModel(a,'2026-11-24').state,'已完成');
  a.progress=0;a.abandoned=true;eq(HM.cardModel(a,'2026-11-24').state,'已放弃');
  eq(HM.schedText(a),'11月28日');
});
t('cardPos：默认落在鼠标右下；右边放不下翻到左边；下方放不下挪到上面；四边不出屏',()=>{
  const P=HM.cardPos;
  eq(P(300,200,260,120,1280,720,12),{x:316,y:218,side:'right'});
  eq(P(1100,200,260,120,1280,720,12),{x:824,y:218,side:'left'});
  eq(P(300,640,260,120,1280,720,12),{x:316,y:512,side:'right'});
  eq(P(5,5,260,120,800,600,12),{x:21,y:23,side:'right'});
  eq(P(799,599,260,120,800,600,12),{x:523,y:471,side:'left'});
});
t('hintText：按 5 点分界的"今天"给出星期和日期；操作提示里有单击选中',()=>{
  const h=HM.hintText('2026-11-24');
  eq([h.date,h.wd],['11月24日','周二']);
  eq(h.ops.indexOf('单击任务＝选中')>=0,true);
  eq(/^\d{1,2}月\d{1,2}日$/.test(HM.hintText().date),true);
});

console.log('[果穗树] tree-layout：枝 / 果划分、状态、螺旋排布、树高（2026-11-24 拍板）');
t('layoutTree：每个节点恰好是「一根枝」或「一颗果」；带下级的排期卡既有枝也有果（居中）',()=>{
  const r=mkT1('B',['br']);const br=r.children[0];
  const a=addSubtask(br,{title:'a'}),b=addSubtask(br,{title:'b'});
  const p=addProbe(br,{question:'q',stopCond:'s'});addProbe(p,{question:'q2',stopCond:'s2'});
  const L=TL.layoutTree(r,'2026-11-24');
  eq(L.branches.map(x=>x.node.id),[r.id,br.id,p.id]);      /* 根、一级分支、带下级的探针卡长枝 */
  eq(L.branches.find(x=>x.node===br).berries.map(y=>y.node.id),[a.id,b.id]);   /* 没有下级的子节点 = 父枝的果 */
  eq(L.branches.find(x=>x.node===p).berries[0].node.id,p.id);                  /* 探针卡自己那颗在果穗正中 */
  const branchIds=L.branches.map(x=>x.node.id),berryIds=[].concat(...L.branches.map(x=>x.berries.map(y=>y.node.id)));
  const seen={};branchIds.forEach(i=>{seen[i]=(seen[i]||0)+1});berryIds.forEach(i=>{seen[i]=(seen[i]||0)+1});
  const all=[];(function w(n){all.push(n);(n.children||[]).forEach(w)})(r);
  /* 根只长枝；其余节点要么是枝、要么是果，只有「带下级的排期卡」既是枝又是果 */
  eq(all.filter(n=>n!==r).every(n=>seen[n.id]===(G.isSchedCard(n)&&n.children.length?2:1)),true);
  eq([L.berries,L.cards],[4,4]);                             /* 4 颗果 = 4 张排期卡（其中带下级的探针卡既有枝也有果）；与顶栏盘点同口径 */
  eq(L.cards,G.schedStats(r).total);
  /* 空目标：只有一根光杆，没有果 */
  const e=TL.layoutTree(makeTopTree('E',[]).root,'2026-11-24');
  eq([e.branches.length,e.berries,e.branches[0].node.children.length],[1,0,0]);
});
t('berryState：已排日 / 逾期 / 已完成 / 未排日；已放弃 = 灰果不发光；里程碑 = 淡点',()=>{
  const r=makeTopTree('S',['z']).root;data.root=r;const z=r.children[0];
  eq(TL.berryState(z,'2026-11-24'),'dayless');eq(TL.berryGlows('dayless'),true);
  z.assignD='2026-11-28';eq(TL.berryState(z,'2026-11-24'),'day');eq(TL.berryGlows('day'),false);
  z.assignD='2026-11-20';eq(TL.berryState(z,'2026-11-24'),'overdue');eq(TL.berryGlows('overdue'),true);
  z.progress=1;eq(TL.berryState(z,'2026-11-24'),'done');
  z.progress=0;z.abandoned=true;eq([TL.berryState(z,'2026-11-24'),TL.berryGlows('dropped')],['dropped',false]);
  z.abandoned=false;z.kind='milestone';eq(TL.berryState(z,'2026-11-24'),'mark');
});
t('挂起 / 已收尾分支里的果不算数：灰果、不发光（原先会发红光，和顶栏读数对不上）',()=>{
  const r=mkT1('S',['br']);const br=r.children[0];const a=addSubtask(br,{title:'a'});
  setSuspended(br,true);eq(TL.berryState(a,'2026-11-24'),'dropped');
  setSuspended(br,false);eq(TL.berryState(a,'2026-11-24'),'dayless');
});
t('bunchSlots：第 i 颗的位置只跟 i 有关（加果不挪旧果）；果心距恒定',()=>{
  const a=TL.bunchSlots(5,10),b=TL.bunchSlots(40,10);
  eq(a,b.slice(0,5));
  eq(a.map(p=>+Math.hypot(p.x,p.z).toFixed(3)),[7.071,12.247,15.811,18.708,21.213]);
  let min=Infinity;for(let i=1;i<40;i++)for(let j=0;j<i;j++)min=Math.min(min,Math.hypot(b[i].x-b[j].x,b[i].z-b[j].z));
  eq(min>15&&min<22,true);                                    /* 系数 10 → 最近的两颗也隔着约 1.8 */
  eq([+TL.bunchRadius(1,10).toFixed(3),+TL.bunchRadius(10,10).toFixed(3)],[7.071,30.822]);
});
t('treeHeightFor：果少时维持原高度 440，随 √果数 长大，封顶 900',()=>{
  eq([0,30,100,177,400,1000].map(n=>Math.round(TL.treeHeightFor(n))),[440,440,440,440,660,900]);
  eq([+TL.bunchSpacing(440).toFixed(2),+TL.bunchPitch(440).toFixed(2)],[25.96,14.65]);   /* 果距 ≈ 1.77 × 螺旋系数 */
});

console.log('[树干 · 叶片 · 分叉] 木质蒙皮与分叉的纯规则（2026-11-24 拍板）');
t('ringSegments：径向段数按粗细定——细枝 8 起、短枝约 13、主干约 22，封顶 24',()=>{
  eq([0,.05,.08,.137,.24,1].map(TL.ringSegments),[8,11,13,16,22,24]);
});
t('rootToes：同一个种子永远同一组根趾；方位绕一圈错开、长度与粗细都落在收敛后的范围内',()=>{
  const a=TL.rootToes(12345),b=TL.rootToes(12345),c=TL.rootToes(54321);
  eq(a,b);eq(a.length,5);
  eq(a.every(x=>x.r>=.30&&x.r<=.38&&x.len>=.85&&x.len<=1.15),true);
  const az=a.map(x=>x.az).slice().sort((p,q)=>p-q);
  eq(az.every((v,i)=>i===0||v-az[i-1]>.6),true);               /* 两两至少隔 34°，不会挤成一坨 */
  eq(JSON.stringify(a)===JSON.stringify(c),false);
});
t('crownT：顶端均衡分叉的挂点向顶端收拢、单调递增、不超过 0.97',()=>{
  eq([0,1,2,3,4,8].map(crownT).map(x=>+x.toFixed(3)),[.72,.833,.894,.928,.947,.968]);
  eq(Math.abs(crownT(50)-.97)<1e-6,true);
});
t('prepareSpec(crown:"even")：主干的下级不再有延续枝、主干出口径更粗；默认模式的规格一字不变；加主枝不挪旧枝',()=>{
  const t4={id:'g',name:'g',est:400,ch:['a','b','c','d'].map(k=>({id:k,name:k,est:100,ch:[{id:k+'1',name:k+'1',est:50},{id:k+'2',name:k+'2',est:50}]}))};
  const d=prepareSpec(t4).spec,e=prepareSpec(t4,{crown:'even'}).spec;
  eq(d.crown,undefined);eq(e.crown,'even');
  eq(e.exitR>d.exitR,true);                                   /* 主干到顶部还撑得住几根主枝 */
  eq(e.entryR,d.entryR);                                      /* 主干基部不变 */
  eq(prepareSpec(t4,{crown:'even'}).spec,e);                  /* 确定性 */
  const t5=JSON.parse(JSON.stringify(t4));t5.ch.push({id:'z',name:'z',est:100,ch:[{id:'z1',name:'z1',est:100}]});
  eq(prepareSpec(t5,{crown:'even'}).spec.ch.slice(0,4),e.ch); /* 只追加不挪位 */
});

console.log('[mutations] 治理原语（R59–R76）');
t('setGov：落型+契约+retype 事件，改型留痕（R60）',()=>{
  const r=mkGov();const M=r.children[0];
  setGov(M,{type:'T2',goal:[1,1,1],method:[0,0,0],contract:{end:'算法达到指标X'}});
  eq(M.gov.type,'T2');
  eq(r.events[r.events.length-1].type,'retype');
  const evts=r.events.length;
  setGov(M,{type:'T1',goal:[1,1,1],method:[1,1,1]});
  eq(r.events.length,evts+1);
  eq(r.events[r.events.length-1].note,'T2→T1');
  eq(!!M.contract.end,true);
});
t('空壳一级分支可定型；二级叶子/探针拒绝；T4 定型自动建双域（R59；T4 常态自锁随封锁门槛于 2026-11-05 退役）',()=>{
  const r=makeTopTree('G',['一级A']).root;
  data.root=r;
  const b=r.children[0];                    /* 一级空壳叶子——管线：建分支→定型→配月才 Wood */
  setGov(b,{type:'T1',goal:[1,1,1],method:[1,1,1]});
  eq(b.gov.type,'T1');
  addSubtask(b,{title:'二级叶子'});
  let e=null;try{setGov(b.children[0],{type:'T1'})}catch(x){e=x}
  if(!e||!/分支/.test(e.message))throw new Error('二级叶子定型未拒绝');
  setGov(b,{type:'T4',goal:[0,0,0],method:[0,0,0]});   /* 改判 T4 → 双域（2026-11-06） */
  eq(b.children.filter(c=>c.zone==='method'||c.zone==='goal').length,2);
  addProbe(b,{question:'q',stopCond:'s'});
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
t('卡型门槛已移除（2026-11-05 拍板「入口即约束」）：领域层不再按分支所在区域拒卡',()=>{
  const r=mkGov();const M=r.children[0];
  setGov(M,{type:'T2',goal:[1,1,1],method:[0,0,0]});
  /* 定型即自动建区：探索区 + 执行区 */
  const ex=M.children.find(c=>c.zone==='explore');
  const zx=M.children.find(c=>c.zone==='execute');
  if(!ex||!zx)throw new Error('T2 定型未自动建两区');
  /* 此前由 write-pipeline 的封锁/卡型校验器拦截；现由各入口的表单约束 */
  addSubtask(ex,{title:'探索区直建卡'});
  eq(ex.children.length,1);
  addSubtask(M,{title:'T2 本体直建卡'});
  eq(M.children.length,4);                              /* 探索区 + 垫底 + 执行区 + 新卡 */
  addProbe(zx,{question:'q',stopCond:'s'});
  eq(zx.children[0].kind,'probe');
  const t1=addSubtask(zx,{title:'执1',hours:1});
  assignPeriod(t1,'w','2026-11-04');
  eq(t1.assignW,'2026-11-04');
  /* 探针投入排期照常 */
  addProbe(ex,{question:'跑通baseline?',stopCond:'两周环境不通',cap:10});
  const probe=ex.children[ex.children.length-1];
  eq(probe.kind,'probe');
  assignPeriod(probe,'d','2026-11-05');
  eq(probe.assignD,'2026-11-05');
});
t('探针必填（R66）；名额限制已移除（2026-11-05：同层可建多个未落定探针）',()=>{
  const r=mkGov();const M=r.children[0];
  setGov(M,{type:'T4',goal:[0,0,0],method:[0,0,0]});
  let e1=null;try{addProbe(M,{question:'q',stopCond:''})}catch(e){e1=e}
  if(!e1||!/放弃条件/.test(e1.message))throw new Error('未拦必填');
  addProbe(M,{question:'q1',stopCond:'s1'});
  addProbe(M,{question:'q2',stopCond:'s2'});
  eq(G.activeProbeCount(M),2);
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

console.log('[今日 · 05.3] 落叶堆的布局（leaf-pile-model，2026-12-01：纯计算，today.js 只管建网格）');
{
  /* 小岛的世界单位：石圈内壁在 150 左右、心形田在岛心 ±106 × ±98、地面高 50 上下 */
  const ground=(x,z)=>50+0.01*x;
  const mk=(seed,count,heart)=>planLeafPile({count,rnd:mulberry32(seed),ground,clamp:(x,z)=>[Math.min(x,150),z],centre:[-143,41],heart,tree:[0,0],treeH:170});
  const HEART={x:0,z:0,hw:106,hh:98};
  t('落叶堆布局：按种子可复现；欠得越多堆越大、叶越多',()=>{
    const a=mk(7,6,HEART),b=mk(7,6,HEART),one=mk(7,1,HEART);
    eq(a.leaves.map(l=>l.length),b.leaves.map(l=>l.length));
    eq(a.leaves[0][0],b.leaves[0][0]);
    const n=p=>p.leaves[0].length+p.leaves[1].length;
    if(!(a.Rb>one.Rb&&n(a)>n(one)))throw new Error('欠得越多堆应越大、叶应更多');
  });
  t('落叶堆布局：每片叶子贴着地面、在石圈里、不压心形田；堆上的叶子叶尖朝坡下（瓦片，不像花瓣）、散尾的叶子平躺在草上',()=>{
    const p=mk(11,6,HEART);
    let n=0,heap=0,skirt=0;
    p.leaves.forEach(arr=>arr.forEach(l=>{
      n++;
      if(l.y<ground(l.x,l.z)-0.01)throw new Error('叶子埋到地面以下');
      if(l.x>150)throw new Error('叶子伸到石圈外');
      if(Math.abs(l.x)<HEART.hw&&Math.abs(l.z)<HEART.hh)throw new Error('叶子压到心形田上');
      if(!(l.s>0&&l.b>0))throw new Error('叶子的大小 / 明暗不对');
      const up=[l.m[1],l.m[4],l.m[7]],tip=[l.m[2],l.m[5],l.m[8]];
      if(l.heap){heap++;if(tip[0]*up[0]+tip[1]*up[1]+tip[2]*up[2]>0.02)throw new Error('堆上的叶子叶尖不该往上翘（像花瓣）');}   /* 顶上那层是平铺的：0 */
      else{skirt++;if(up[1]<0.95)throw new Error('散尾的叶子该平躺在草上');}
    }));
    if(n<200)throw new Error('叶子太少：'+n);
    if(heap<150||skirt<10)throw new Error('堆上 / 散尾的叶子数不对：'+heap+' / '+skirt);
  });
  t('落叶堆布局：顶上盖得住（不留「花心」）；芯是三个鼓包、都比叶子壳矮；散尾让得开没给心形田的时候',()=>{
    const p=mk(11,6,HEART),L0=p.lobes[0];
    const all=p.leaves[0].concat(p.leaves[1]);
    const covered=all.some(l=>l.heap&&Math.hypot(l.x-L0.x,l.z-L0.z)<0.2*p.Rb&&l.y>L0.y+L0.ry);
    if(!covered)throw new Error('主鼓包顶上空着');
    eq(p.lobes.length,3);
    p.lobes.forEach(L=>{if(!(L.ry<p.H))throw new Error('芯不该高过叶子壳')});
    const q=mk(11,6,null),nq=q.leaves[0].length+q.leaves[1].length;
    if(!(nq>=all.length))throw new Error('不用让开心形田时叶子不该更少');
  });
  t('飘叶：从树冠落进堆里，落地前缩没，歇一会儿再落；循环',()=>{
    const p=mk(3,6,HEART),L=p.air[0],gy=ground(p.shadow.x,p.shadow.z),T=L.fallT+L.waitT;
    let seenAir=0,seenGone=0;
    for(let k=0;k<200;k++){
      const P=airLeafPose(L,k*T/200*3,gy,p.H);          /* 采样 3 个周期 */
      if(P.s>0){seenAir++;if(!(P.p[1]<=L.top+0.01&&P.p[1]>=gy-0.01))throw new Error('飘叶跑出了树冠和堆面之间');}
      else seenGone++;
    }
    if(!(seenAir>20&&seenGone>20))throw new Error('飘叶该有一段在落、有一段歇着：'+seenAir+' / '+seenGone);
    const end=airLeafPose(L,L.fallT*0.999-L.ph*T+2*T,gy,p.H);   /* 这一刻 u ≈ 0.999：快落地 */
    if(!(end.s<L.s*0.1))throw new Error('快落地时该缩没');
  });
  t('飘叶（2026-12-06）：从堆的正上方落下来，不从离树轴很近的树冠里斜着飞过去；给了 airTop 就从那个高度起落',()=>{
    const p=mk(5,12,HEART),top=ground(p.shadow.x,p.shadow.z)+40;
    if(p.air.length!==4)throw new Error('该有 4 片飘叶');
    p.air.forEach(L=>{
      if(Math.hypot(L.sx-p.shadow.x,L.sz-p.shadow.z)>1.3*p.Rb)throw new Error('飘叶的起点不在堆的上空：离堆心 '+Math.hypot(L.sx-p.shadow.x,L.sz-p.shadow.z).toFixed(1)+'，堆半径 '+p.Rb.toFixed(1));
      if(!(L.top>ground(L.sx,L.sz)+30))throw new Error('飘叶该从高处落');
    });
    const q=planLeafPile({count:12,rnd:mulberry32(5),ground,clamp:(x,z)=>[Math.min(x,150),z],centre:[-143,41],heart:HEART,tree:[0,0],treeH:170,airTop:top});
    if(!q.air.every(L=>L.top===top))throw new Error('airTop 没生效');
  });
}

console.log('[今日 · 05.3] 落果的摆位（fruit-layout，2026-12-06：纯计算，today.js 只管建网格）');
{
  /* 卫星岛的世界单位：石圈内壁离树轴 171；落叶堆在 (−115, 29) 一带（半径留到 45）、缺口里的源头潭在 (102, 142) */
  const seedOf=id=>(((id%2147483647)*48271+11)|0)>>>0;
  const mk=(ids,rootR,innerR=171)=>planFruits(ids.map(id=>({id})),{axis:{x:0,z:0},rootR,innerR,
    avoid:[{x:-115,z:29,r:45},{x:102,z:142,r:31}],seedOf});
  const ids=Array.from({length:40},(_,i)=>2306363078213607+i*7);
  const dist=(cx,cz,pile)=>{const d=Math.hypot(cx-pile.x,cz-pile.z);return +(d-pile.r).toFixed(2)};
  t('落果摆位：都在树根脚印之外、石圈内壁之内、让开圆地；果与果不互相插进去（树从没有树到最大都一样）',()=>{
    for(const rootR of [0,19,49,74]){
      const P=mk(ids,rootR);
      eq(P.map(f=>f.id),ids);                                  /* 与入参同序 */
      P.forEach(a=>{
        const d=Math.hypot(a.x,a.z);
        if(!(a.r>=6&&a.r<=9))throw new Error('果的大小不对：'+a.r);
        if(d<rootR+a.r)throw new Error('果埋进树根：'+a.id+' 离树轴 '+d.toFixed(1)+'，树根 '+rootR+'，果半径 '+a.r.toFixed(1));
        if(d+a.r>171)throw new Error('果伸进石圈：'+a.id);
        for(const pile of [{x:-115,z:29,r:45},{x:102,z:142,r:31}])
          if(dist(a.x,a.z,pile)<a.r)throw new Error('果压着要让开的地：'+a.id);
      });
      for(let i=0;i<P.length;i++)for(let j=i+1;j<P.length;j++){
        const a=P[i],b=P[j],gap=Math.hypot(a.x-b.x,a.z-b.z)-a.r-b.r;
        if(gap<2.9)throw new Error('两颗果插在一起：'+a.id+' / '+b.id+'，间隙 '+gap.toFixed(2));
      }
    }
  });
  t('落果摆位：同一条任务每次都落在同一处；新来一颗 id 更大的，原来的都不挪；拿掉一颗，只有被它挤过的会回到自己的槽',()=>{
    const a=mk(ids,49),b=mk(ids,49);
    eq(a.map(f=>[f.x,f.z,f.r]),b.map(f=>[f.x,f.z,f.r]));
    const off=(P,Q)=>P.filter(f=>{const g=Q.find(x=>x.id===f.id);return g&&(g.x!==f.x||g.z!==f.z)}).length;
    eq(off(a,mk(ids.concat([ids[39]+7]),49)),0);
    if(off(a,mk(ids.filter(id=>id!==ids[7]),49))>3)throw new Error('拿掉一颗，挪动的果子不该超过 3 颗');
  });
  t('落果摆位：树一大，果子自己往外让；岛再小也每颗都有落点',()=>{
    const near=P=>Math.min(...P.map(f=>Math.hypot(f.x,f.z)-f.r));
    if(!(near(mk(ids,49))>=49&&near(mk(ids,19))>=19))throw new Error('离树根的余量不够');
    if(!(near(mk(ids,49))>near(mk(ids,19))+20))throw new Error('树大了果子该往外让');
    const tiny=mk(ids.slice(0,6),0,30);
    eq(tiny.length,6);
    if(!tiny.every(f=>Number.isFinite(f.x)&&Number.isFinite(f.z)))throw new Error('小岛上出现了 NaN');
  });
}

console.log('[今日 · 05] 卫星岛溪流的形状（stream-model，2026-12-01：纯计算，floatingIsland.js 只管建网格）');
{
  /* 小岛自己的单位：半径 7，流向 0.95，从石圈缺口里（r 4.05）到岛沿（r 6.69） */
  const mk = () => makeStream({ theta: 0.95, y0: 1.15, y1: 0.8, ctrl: [[4.05, 0.02], [4.75, 0], [5.5, 0.275], [6.3, 0.126], [6.69, 0]] });
  t('溪流形状：起终点水位对得上；一路往下不倒流；宽度都是正的、源头潭和跌口潭最宽、浅滩最窄', () => {
    const S = mk(), P = S.pts;
    eq([+P[0].y.toFixed(6), +P[S.N].y.toFixed(6)], [1.15, 0.8]);
    for (let i = 1; i <= S.N; i++) if (P[i].y > P[i - 1].y + 1e-12) throw new Error('水往源头上流：u=' + P[i].u);
    const w = u => S.at(u).hw * 2;
    for (const u of [0.08, 0.3, 0.5, 0.7, 0.9, 1]) if (!(w(u) > 0.25 && w(u) < 0.7)) throw new Error('宽度出界：' + u + ' → ' + w(u));
    if (!(w(0) > 0.15 && w(0) < w(0.08) * 0.45)) throw new Error('起点该收成一道细的渗水、比源头潭窄得多：' + w(0).toFixed(3) + ' 对 ' + w(0.08).toFixed(3));
    if (!(w(0.08) > w(0.34) + 0.2 && w(0.92) > w(0.63) + 0.2)) throw new Error('源头潭 / 跌口潭该比浅滩宽得多');
    if (!(w(0.34) < w(0.48) && w(0.63) < w(0.76))) throw new Error('浅滩该是当地最窄的');
  });
  t('溪流形状：两道浅滩上各跌一级（约 0.05），其余是缓坡', () => {
    const S = mk();
    for (const d of S.drops) {
      const up = S.at(d.u - 0.01).y, down = S.at(d.u + d.du + 0.01).y;
      const drop = up - down, glide = (S.at(d.u - 0.06).y - S.at(d.u - 0.01).y) / 5;     /* 同样长的缓坡上只降这么多 */
      if (!(drop > d.h * 0.9 && drop < d.h + 0.04)) throw new Error('跌水的高度不对：' + drop.toFixed(3));
      if (!(drop > glide * 3)) throw new Error('跌水该比缓坡陡得多：' + drop.toFixed(3) + ' 对 ' + glide.toFixed(3));
    }
  });
  t('溪流形状：断面——河床在水下，水边升到岸顶，岸顶不高过草地，外沿接回草地；地形只挖不填', () => {
    const S = mk();
    const lawn = 1.3;
    for (const u of [0.05, 0.2, 0.4, 0.55, 0.75, 0.95]) {
      const p = S.at(u), si = { hw: p.hw, y: p.y, dep: S.pts[Math.round(u * S.N)].dep };
      const bed = S.channelHeight({ ...si, d: 0 }, lawn), edge = S.channelHeight({ ...si, d: p.hw }, lawn);
      const top = S.channelHeight({ ...si, d: p.hw + STREAM_BANK }, lawn), out = S.channelHeight({ ...si, d: p.hw + STREAM_APRON }, lawn);
      if (!(bed < p.y - 0.05)) throw new Error('河床该在水下：' + bed.toFixed(3) + ' 对 ' + p.y.toFixed(3));
      if (!(edge <= p.y && edge > p.y - 0.05)) throw new Error('水边该比水面略低：' + edge.toFixed(3));
      if (!(top > p.y && top <= Math.min(lawn, p.y + 0.07) + 1e-9)) throw new Error('岸顶该比水高、不高过草地：' + top.toFixed(3));
      if (Math.abs(out - lawn) > 1e-9) throw new Error('外沿该接回草地：' + out.toFixed(3));
    }
    /* 地形比草地低的地方，断面不许把地抬起来（只挖不填） */
    const low = 0.9, p = S.at(0.5);
    const h = S.channelHeight({ hw: p.hw, y: p.y, dep: 0.1, d: p.hw + STREAM_BANK }, low);
    if (h > low + 1e-9) throw new Error('岸顶把低洼的草地抬起来了：' + h.toFixed(3));
  });
  t('溪流形状：info——中线上的点距离约 0、水位对得上；远处不算；起点往里（上游）距离被拉远，不会挖出一个没有水的干盆', () => {
    const S = mk(), p = S.at(0.5);
    const si = S.info(p.x, p.z);
    if (!(si.d < 0.03 && Math.abs(si.y - p.y) < 0.02)) throw new Error('中线上的点：' + JSON.stringify(si));
    if (S.info(0, 0).d < 5) throw new Error('岛心离溪流很远，不该算近');
    const head = S.pts[0];
    const dx = S.dir.dx, dz = S.dir.dz;
    const justUp = S.info(head.x - dx * 0.08, head.z - dz * 0.08), justDown = S.info(head.x + dx * 0.08, head.z + dz * 0.08);
    if (!(justUp.d > justDown.d + 0.15)) throw new Error('起点往里该很快算远：' + justUp.d.toFixed(3) + ' 对 ' + justDown.d.toFixed(3));
  });
}

console.log('[12.12/12.13] 收敛1：管线/门槛/路由/传播');
import {preCheck} from '../src/write-pipeline.js';
import {completeOf,assignBranchMonth,setGovChecked} from '../src/mutations.js';
t('R84 型门槛已移除（2026-11-05 拍板「入口即约束」）：未定型分支可直接建卡/配月',()=>{
  const r=makeTopTree('G',['未定分支']).root;data.root=r;
  const b=r.children[0];
  addSubtask(b,{title:'x'});
  eq(b.children.length,1);
  const res=assignBranchMonth(b,'2026-12');
  eq(res.assigned,1);
  eq(b.children[0].assignM,'2026-12');
});
t('R85 卡型门槛已移除（2026-11-05：卡型由入口表单决定）；T4 探针树仍可建尝试与子探针',()=>{
  const r=mkT1('K',['b1','b3','b4']);
  setGov(r.children[1],{type:'T3',goal:[0,1,1],method:[1,1,1]});
  setGov(r.children[2],{type:'T4',goal:[0,0,0],method:[0,0,0]});
  /* 领域层不再按分支型别拒卡（探针/增量各有专用入口与必填校验） */
  addProbe(r.children[0],{question:'q',stopCond:'s'});
  eq(r.children[0].children[0].kind,'probe');
  addProbe(r.children[1],{question:'q',stopCond:'s'});
  eq(r.children[1].children[0].kind,'probe');
  addProbe(r.children[2],{question:'q',stopCond:'s'});   /* T4 探针 ✓ */
  const probe=r.children[2].children.find(c=>c.kind==='probe');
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
t('#2 R106 终态只读对所有写原语生效（通用防护：自动枚举 mutations 的全部导出）',()=>{
  const r=makeTopTree('RO',['open','locked']).root;
  data.root=r;
  const open=r.children[0],B=r.children[1];
  addSubtask(open,{title:'o1'});
  setGov(B,{type:'T4',goal:[0,0,0],method:[0,0,0]});     /* T4 → 自动建双域容器 */
  const z=B.children.find(c=>c.zone==='method');
  addProbe(z,{question:'q',stopCond:'s'});                /* 未落定探针 */
  const unsettled=z.children[z.children.length-1];
  addProbe(z,{question:'q2',stopCond:'s2'});
  const settled=z.children[z.children.length-1];
  settleProbe(settled,{outcome:'continue',conclusion:'ok'});
  addSubtask(B,{title:'l1',hours:1});addSubtask(B,{title:'l2',hours:1});
  const l1=B.children.find(c=>c.title==='l1'),l2=B.children.find(c=>c.title==='l2');
  toggleExtWait(l2,true,'2026-12-01');
  closeBranch(B,{kind:'abandoned',note:'x'});             /* B 进入终态；其下一切写都应被拒 */
  /* 每个写原语各给一组"落在终态分支里"的调用 */
  const CALLS={
    addSubtask:[B,{title:'x'}],updateTask:[l1,{hours:5}],renameNode:[l1,'x'],reorderSibling:[l2,l1],
    removeNode:[l1],convertT4:[B,'T1',{}],assignProbePackage:[unsettled,'w','2026-11-25'],
    assignPeriod:[l1,'w','2026-11-25'],unassignPeriod:[l1,'w'],unassignFromMonthDeep:[B,'2026-11'],
    setGov:[B,{type:'T1'}],setUnknowns:[B,['a']],ensureT4Domains:[B],addProbe:[B,{question:'q',stopCond:'s'}],
    settleProbe:[unsettled,{outcome:'continue',conclusion:'x'}],updateProbeSettled:[settled,{conclusion:'y'}],
    setDeps:[l2,[open.children[0].id]],toggleExtWait:[l1,true,'2026-12-01'],setSuspended:[B,true],
    closeBranch:[B,{kind:'satisfied'}],setCloseNote:[l1,'n'],addIncrement:[B,{verify:'v'}],
    assignBranchMonth:[B,'2026-12'],completeOf:[l1,true],resolveExtWait:[l2],
    reassignSubtree:[B,'w','2026-11-25'],reassignList:[[l1,l2],'w','2026-11-25'],
    reassignListToDay:[[l1,l2],'2026-11-25'],
    spawnChildBranch:[B,'T1',{}],goalVersionExit:[B,{choice:'satisfied'}],setGovChecked:[B,{type:'T1'}],
    bulkMakeup:[[l1,l2],'2026-11-25'],bulkOverdue:[[l1,l2]],
    toggleChecklistItem:[l1,0],addChecklistItem:[l1,'x'],removeChecklistItem:[l1,0],renameChecklistItem:[l1,0,'x'],
    setOrder:[[l1,1]],setWOrder:[[l1,1]],ensureOrder:[[[l1,1]]],
    migrateGoalRefs:[B,'g'],addTreeGoalVersion:[B,{goal:'g'}],
  };
  /* 不作用于树节点的导出：装配/广播、撤销重做、纯校验、终态的唯一出口、只写树根的、临时任务的、
     撤销栈维护（beforeDocReplace 只读、rebaseUndoStack 只改撤销栈） */
  const EXEMPT={onRender:1,renderIfDirty:1,setWorldRef:1,setTreeResolver:1,snapshot:1,undo:1,redo:1,refresh:1,touch:1,
    assertInvariant:1,reopenBranch:1,addTopBranch:1,addGoalVersion:1,updateTemp:1,addTemp:1,removeTemp:1,
    beforeDocReplace:1,rebaseUndoStack:1,
    reorderTemp:1,        /* 只动日程池（临时任务），不在任务树里 */
    setExec:1};           /* 执行区界面状态（随文档同步），不是任务节点 */
  const blocked=[];
  for(const name of Object.keys(Mut)){
    if(EXEMPT[name])continue;
    const args=CALLS[name];
    if(!args)throw new Error('新导出的写原语「'+name+'」还没纳入终态只读防护：让它经 beginWrite，并在这里补一组调用');
    const before=JSON.stringify(P.serializeTree(r));
    let threw=false;
    try{Mut[name](...args)}catch(e){threw=true}
    eq(JSON.stringify(P.serializeTree(r)),before,name+' 在终态分支里改动了文档');
    if(threw)blocked.push(name);
  }
  /* 事故原型的六个操作必须是被 R106 明确拦下的，而不是碰巧没改动 */
  for(const [name,args] of Object.entries({renameNode:[l1,'x'],removeNode:[l1],updateTask:[l1,{progress:1}],
      setGov:[B,{type:'T1'}],setSuspended:[B,true],toggleExtWait:[l1,true,'2026-12-01']})){
    let e=null;try{Mut[name](...args)}catch(x){e=x}
    if(!e||!/终态分支只读/.test(e.message))throw new Error(name+' 未按 R106 拦截：'+(e&&e.message));
  }
  if(blocked.length<22)throw new Error('被明确拦截的原语太少：'+blocked.length);
  /* 唯一出口照常可用，出口之内恢复可写 */
  reopenBranch(B);
  renameNode(l1,'renamed after reopen');
  eq(l1.title,'renamed after reopen');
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
  addProbe(r.children[1],{question:'q',stopCond:'s'});   /* T4 定型已自动建双域：按卡型取探针，不能按下标 */
  const probe=r.children[1].children.find(c=>c.kind==='probe');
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

console.log('[封锁/冻结] 机制已整体删除（2026-11 拍板）');
t('#12 相关原语与判定函数不存在；旧档里的 lock/frozen 字段被忽略且不再写回；freeze/override 事件不再接受',()=>{
  for(const name of ['setLock','freezeMethod','freezeMethodChecked'])if(name in Mut)throw new Error('mutations 仍导出 '+name);
  for(const name of ['effLock','lockDesc','zoneFrozen'])if(name in G)throw new Error('governance 仍导出 '+name);
  /* 旧档：节点上还带着锁与冻结时间戳 */
  const legacy=P.deserializeTree({id:1,title:'旧档',children:[{id:2,title:'带锁的旧节点',leaf:true,hours:1,
    lock:{scope:'down',mode:'transient',reason:'方法区未冻结'},frozen:1700000000000}]});
  const n=legacy.children[0];
  eq('lock' in n,false);eq('frozen' in n,false);
  eq(/"(lock|frozen)"/.test(JSON.stringify(P.serializeTree(legacy))),false);   /* 再次存档时不会把它们带回去 */
  data.root=legacy;
  let e=null;try{G.appendEvent(legacy,{type:'freeze',node:n,note:'x'})}catch(x){e=x}
  if(!e||!/未知治理事件类型/.test(e.message))throw new Error('freeze 事件仍可追加');
});
console.log('[T2 两区] 定型自动建区 / 配月作用域（拍板 2026-11-05）');
t('T2 定型自动建两区（幂等）；改型离开 T2 后区保留；节点上不再带锁',()=>{
  const r=mkT1('Z2',['b']);
  setGov(r.children[0],{type:'T2',goal:[1,1,1],method:[0,0,0]});
  const M=r.children[0];
  const ex=M.children.find(c=>c.zone==='explore');
  const zx=M.children.find(c=>c.zone==='execute');
  if(!ex||!zx)throw new Error('两区未创建');
  eq('lock' in ex,false);                       /* 封锁机制已删除：探索区不再带锁 */
  setGov(M,{type:'T2',goal:[1,1,1],method:[0,0,0]});   /* 重定型 T2：幂等不重复建区 */
  eq(M.children.filter(c=>c.zone).length,2);
  setGov(M,{type:'T1',goal:[1,1,1],method:[1,1,1]});   /* 离开 T2：区保留为历史结构 */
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
t('R109/R110 提示不拦截（2026-12-01 今日页对齐规则书）：默认照旧拦下（抛 BLOCKED 给调用方弹确认），确认后带 {force:true} 放行',()=>{
  const r=mkT1('FZ',['b']);
  const a=addSubtask(r.children[0],{title:'前置A',hours:1});
  const b=addSubtask(r.children[0],{title:'后续B',hours:1});
  setDeps(b,[a.id]);
  let e=null;try{completeOf(b)}catch(x){e=x}
  if(!e||!/BLOCKED/.test(e.message))throw new Error('不带 force 时应当拦下');
  eq(a.progress||0,0);                 /* 前置没完成 */
  eq(completeOf(b,true,{force:true}),'done');   /* 用户在确认框里点了「仍然完成」 */
  eq(b.progress,1);
  const w=addSubtask(r.children[0],{title:'等耗材',hours:1});
  toggleExtWait(w,true);
  eq(completeOf(w,true,{force:true}),'done');   /* R110 同理 */
  eq(w.progress,1);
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
t('convertT4：T4 原地回转型（旧 spawn 内容并入本体、记来源型）',()=>{
  const r=mkT1('CV',['t4']);
  const b=r.children[0];
  setGov(b,{type:'T4',goal:[0,0,0],method:[0,0,0]});
  const child=spawnChildBranch(b,'T1',{title:'旧转化执行'});
  const w=addSubtask(child,{title:'执行卡'});
  convertT4(b,'T1');
  eq(b.gov.type,'T1');                          /* 本分支回转型 */
  eq(b.gov.retypedFrom,'T4');                   /* 徽标显示来源型 T4→T1 */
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

console.log('[numbering] 编号规则（浏览器与服务端共用的唯一实现）');
import {readFileSync} from 'node:fs';
import {letterCode,normalizeNumber} from '../src/numbering-core.js';
t('letterCode 双射 26 进制：1→A、26→Z、27→AA、52→AZ、53→BA、703→AAA',()=>{
  eq([1,2,26,27,28,52,53,703].map(letterCode),['A','B','Z','AA','AB','AZ','BA','AAA']);
});
t('normalizeNumber 统一写法：大小写/旧全数字；非编号 token 返回 null',()=>{
  eq(normalizeNumber('c.1.2.1'),'C.1.2.1');
  eq(normalizeNumber('3.1.2.1'),'C.1.2.1');        /* 旧全数字：首位按树序号换算 */
  eq(normalizeNumber(' C '),'C');
  eq(normalizeNumber('e1'),null);                 /* 标题里的代码不是编号 */
  eq(normalizeNumber('v1.2'),null);
  eq(normalizeNumber('C.0'),null);                /* 位置从 1 起 */
  eq(normalizeNumber('C.1.'),null);
  eq(normalizeNumber(''),null);
});
t('服务端附件库与客户端走同一实现（不是各抄一份）',()=>{
  const src=readFileSync(new URL('../attachments-store.js',import.meta.url),'utf8');
  if(!/from '\.\/src\/numbering-core\.js'/.test(src))throw new Error('attachments-store 未从 numbering-core 导入编号规则');
  if(/function letterCode\(/.test(src))throw new Error('attachments-store 仍有本地 letterCode 副本');
});

console.log('[csp] 页面入口：除 importmap 外没有内联脚本、不从第三方加载脚本（CSP script-src \'self\' 的前提）');
t('#9 index.html 只有一段内联脚本（importmap），其余脚本全部同源；看门狗最先加载；不再回退 CDN',()=>{
  const html=readFileSync(new URL('../index.html',import.meta.url),'utf8');
  const scripts=[...html.matchAll(/<script\b([^>]*)>([\s\S]*?)<\/script>/g)].map(m=>({attrs:m[1],body:m[2].trim()}));
  if(!scripts.length)throw new Error('没找到 script 标签');
  /* importmap 按规范必须内联，服务端按内容哈希放行（见 server.js）；别的内联脚本一律不许有 */
  const inline=scripts.filter(s=>!/\bsrc=/.test(s.attrs)&&s.body);
  eq(inline.length,1);
  if(!/\btype="importmap"/.test(inline[0].attrs))throw new Error('内联脚本只允许是 importmap');
  const foreign=scripts.filter(s=>/\bsrc="(https?:)?\/\//.test(s.attrs));
  if(foreign.length)throw new Error('存在外部脚本来源：'+foreign.map(s=>s.attrs).join(' | '));
  eq(scripts.filter(s=>/\bsrc=/.test(s.attrs)).map(s=>(/src="([^"]+)"/.exec(s.attrs)||[])[1]),['src/boot-guard.js','vendor/three.min.js','src/main.js']);
  if(/cdn\./.test(html))throw new Error('仍有 CDN 回退');
  const guard=readFileSync(new URL('../src/boot-guard.js',import.meta.url),'utf8');
  if(!/window\.__errs\s*=\s*\[\]/.test(guard))throw new Error('boot-guard 未初始化 __errs');
  if(!/__BOOT_OK/.test(guard))throw new Error('boot-guard 没有看门狗');
});

console.log('[backup] 滚动备份的分级保留（backup-retention.js）');
import {pruneBackups} from '../backup-retention.js';
function bkNames(days,perDay){
  const out=[];
  for(let d=1;d<=days;d++){
    const day=new Date(Date.UTC(2026,0,1)+(d-1)*86400000).toISOString().slice(0,10);
    for(let k=0;k<perDay;k++)out.push('data-'+day+'T0'+k+'-00-00-000Z.json');
  }
  return out;
}
t('最近 20 份全留；更早的每天只留最后一份；认不出时间的文件不动',()=>{
  eq(pruneBackups([]),[]);
  eq(pruneBackups(['README.txt','notes.json']),[]);                  /* 不是本策略产生的文件 */
  const names=bkNames(40,3);                                        /* 120 份，40 天，每天 3 份 */
  const del=pruneBackups(names);
  for(const n of names.slice(-20))if(del.indexOf(n)>=0)throw new Error('最近 20 份里被删了：'+n);
  const dayOf=n=>n.slice(5,15);
  const byDay={};
  names.forEach(function(n){(byDay[dayOf(n)]=byDay[dayOf(n)]||[]).push(n)});
  let daysWithOne=0;
  const weekOf=function(n){
    const t=Date.parse(dayOf(n)+'T00:00:00Z'),dow=(new Date(t).getUTCDay()+6)%7;
    return new Date(t-dow*86400000).toISOString().slice(0,10);
  };
  const byWeek={};
  for(const day in byDay){
    const list=byDay[day],keptList=list.filter(function(n){return del.indexOf(n)<0});
    (byWeek[weekOf(list[0])]=byWeek[weekOf(list[0])]||[]).push(keptList.length);
    if(!keptList.length)continue;
    /* 一个日子只要留了，留的就得是当天最后一份 */
    if(keptList.indexOf(list[list.length-1])<0)throw new Error(day+' 留的不是当天最后一份');
    /* 最近 20 份之外的日子至多留一份（窗口边界上的那一天可以留 1–3 份） */
    if(keptList.length>1&&names.indexOf(keptList[0])<names.length-20)throw new Error(day+' 在最近 20 份之外还留了多份');
    if(keptList.length===1&&names.indexOf(list[list.length-1])<names.length-20)daysWithOne++;
  }
  /* 落在「每天一份」30 天窗口之外的日子（样本里是最早的 3 天）：按周留——那一周至少要有一份 */
  for(const w in byWeek)if(byWeek[w].every(function(k){return !k}))throw new Error('整周一份都没留：'+w);
  if(daysWithOne<25)throw new Error('按天保留的天数太少：'+daysWithOne);
});
t('超过 30 天后按周保留：每周留最后一份，最多 12 周；再早的清理掉',()=>{
  const names=bkNames(400,1);                                       /* 400 天，每天 1 份 */
  const del=pruneBackups(names);
  const kept=names.filter(function(n){return del.indexOf(n)<0});
  eq(kept.length,20+30+12);                                         /* 20 最近 + 30 每天 + 12 每周 */
  if(del.indexOf(names[0])<0)throw new Error('最早的备份没有被清理');
  /* 每个被保留的周文件，都晚于同一周里所有被删除的文件 */
  const keptSet=new Set(kept);
  const weekOf=n=>{const t=Date.parse(n.slice(5,15)+'T00:00:00Z');const dow=(new Date(t).getUTCDay()+6)%7;return new Date(t-dow*86400000).toISOString().slice(0,10)};
  const lastKeptInWeek={};
  keptSet.forEach(function(n){const w=weekOf(n);if(!lastKeptInWeek[w]||n>lastKeptInWeek[w])lastKeptInWeek[w]=n});
  for(const n of names)if(!keptSet.has(n)&&lastKeptInWeek[weekOf(n)]&&n>lastKeptInWeek[weekOf(n)])
    throw new Error('周内更新的备份被删而更旧的留下：'+n);
});
t('深校验的「只查结构性问题」一档：重复 id / 缺 id / children 非数组在内，空标题不在内',()=>{
  const d={schema:3,domains:[{id:1,name:'d',color:'#fff'}],active:{domainId:1,treeId:1},island:{treeSlots:[]},temps:[],
    trees:[{id:1,title:'goal',children:[{id:2,title:'',leaf:true},{id:2,title:'dup',children:'x'},{title:'no id'}]}]};
  const hard=validateDocDeep(d,{hardOnly:true});
  eq(hard.some(function(x){return /id 重复/.test(x)}),true);
  eq(hard.some(function(x){return /children 非数组/.test(x)}),true);
  eq(hard.some(function(x){return /缺 id/.test(x)}),true);
  eq(hard.some(function(x){return /title/.test(x)}),false);          /* 数据质量问题不在这一档 */
  eq(validateDocDeep(d).some(function(x){return /title/.test(x)}),true);   /* 完整校验仍然报 */
});

console.log('[locate] 跟着果实走：按真实节点找画布上的卡 / 交接只认 id');
{
  const {findRendered,setPendingLocate,takePendingLocate}=await import('../src/locate.js');
  const {setWorldApi}=await import('../src/world-api.js');
  t('虚壳经 _real 对上真身；自身没画出来时退到最近的画出来的祖先',()=>{
    const br={id:1,title:'br',parent:null,children:[]};
    const zone={id:2,title:'zone',parent:br,children:[]};
    const leaf={id:3,title:'leaf',parent:zone,children:[]};
    const rows=[br,{_real:zone},{_real:leaf},{_real:{id:9,title:'x',parent:null,children:[]}}];
    const host={_rowMap:rows};
    if(findRendered(host,leaf)!==rows[2])throw new Error('叶子没对上自己的卡（虚壳要经 _real 才是真身）');
    if(findRendered(host,zone)!==rows[1])throw new Error('虚壳没有对上');
    if(findRendered(host,br)!==br)throw new Error('真节点应直接对上');
    const less={_rowMap:[br,{_real:zone}]};
    if(findRendered(less,leaf)!==less._rowMap[1])throw new Error('没画出来时应退到最近的画出来的祖先');
    if(findRendered(less,{id:8,title:'other',parent:null,children:[]})!==null)throw new Error('别处的节点应返回 null');
    if(findRendered({},leaf)!==null)throw new Error('画布还没建好应返回 null');
  });
  t('交接只记 id：页面取到的是当前文档里的那个节点（对象换新也对得上）',()=>{
    const root={id:1,title:'t',parent:null,children:[{id:2,title:'a',parent:null,children:[]}]};
    root.children[0].parent=root;
    setWorldApi({getIslands:function(){return [{trees:[root]}]}});
    try{
      setPendingLocate({id:2,title:'a（锁定时的旧对象）',parent:null,children:[]});
      if(takePendingLocate()!==root.children[0])throw new Error('没有按 id 取回当前文档里的节点');
      if(takePendingLocate()!==null)throw new Error('只能取一次');
      setPendingLocate({title:'没有 id 的节点'});
      if(takePendingLocate()!==null)throw new Error('没有 id 的节点不应交接');
    }finally{setWorldApi({getIslands:function(){return []}})}   /* 还原成"没有注入世界数据"的缺省行为 */
  });
}

console.log('[veil] 云幕：相位 0→1 盖满、1→2 散尽');
{
  const V=await import('../src/veil.js');
  const W=1200,H=800,P=V.makePuffs(W,H,V.VEIL_SEED);
  t('相位 0 时整层云都在屏幕下方；相位 2 时都在屏幕上方',()=>{
    for(const q of P){
      const a=V.puffState(q,0,W,H),b=V.puffState(q,2,W,H);
      if(!(a.y-a.h/2>H))throw new Error('相位 0 有云露在屏幕里');
      if(!(b.y+b.h/2<0))throw new Error('相位 2 有云留在屏幕里');
    }
  });
  t('相位 1 时屏幕上每一点都有不止一朵云盖着（换页那一瞬不留缝）',()=>{
    let worst=99;
    for(let x=.04;x<1;x+=.08)for(let y=.04;y<1;y+=.08){
      let n=0;
      for(const q of P){const s=V.puffState(q,1,W,H);if(Math.abs(x*W-s.x)<=s.w/2&&Math.abs(y*H-s.y)<=s.h/2)n++}
      worst=Math.min(worst,n);
    }
    if(!(worst>=2))throw new Error('有的位置只有 '+worst+' 朵云盖着');
  });
  t('云一路向上走、不回头；近处的云走得快一些（视差）',()=>{
    for(const q of P){
      let prev=Infinity;
      for(let p=0;p<=2;p+=.1){const s=V.puffState(q,p,W,H);if(!(s.y<prev))throw new Error('云没有一直向上走');prev=s.y}
    }
    const drop=q=>V.puffState(q,1,W,H).y-V.puffState(q,0,W,H).y;
    if(!(Math.abs(drop(P.find(q=>q.near)))>Math.abs(drop(P.find(q=>!q.near)))))throw new Error('近处的云应该走得更快');
  });
  t('薄雾只在盖满前后出现：盖满那一瞬最浓，散开三成多以后退干净',()=>{
    if(!(V.washOf(0)===0&&V.washOf(.7)===0))throw new Error('还没盖到就有薄雾');
    if(!(V.washOf(1)>.6))throw new Error('盖满时薄雾不够浓');
    if(!(V.washOf(1.4)===0))throw new Error('散云后还留着薄雾');
  });
  t('同一份种子得到同一层云；不同屏幕大小都排得出来',()=>{
    eq(V.makePuffs(W,H,V.VEIL_SEED),P);
    if(!(V.makePuffs(400,800,V.VEIL_SEED).length>0&&V.makePuffs(2400,800,V.VEIL_SEED).length>P.length))throw new Error('宽屏应该排下更多云');
  });
  t('散开的方向：盖满了就继续往上飘出屏幕；盖到一半被打断就退回去',()=>{
    eq(V.veilOutTarget(1,null),2);eq(V.veilOutTarget(1.3,2),2);          /* 盖着 / 正在散 */
    eq(V.veilOutTarget(.4,1),0);eq(V.veilOutTarget(.4,null),0);          /* 盖到一半 */
    eq(V.veilOutTarget(0.9,2),2);                                         /* 从盖满往回散的半途又叫散：接着散 */
  });
  t('没有画布的环境（node）里三个入口都能调用、不抛错：veilIn 立即回调，veilOut 空操作',()=>{
    let called=0;
    V.veilIn(500,function(){called++});
    eq(called,1);                              /* 换页靠这个回调往下走，不能被吞掉 */
    eq(V.veilHeld(),false);
    V.veilOut(500);
    eq(V.paintVeil(.5),false);
  });
}

console.log('[island] 岛上会动的东西的纯计算：云的循环 / 水花 / 鸟 / 蝴蝶 / 飘叶');
{
  const L=await import('../src/demo/island-life-model.js');
  const near=(a,b,eps=1e-6)=>Math.abs(a-b)<=eps;
  t('云围着出发点循环：一直往一个方向漂，最终从另一头回来，始终不出 ±span',()=>{
    const base=-31,span=78;
    let x=base,wentOut=false;
    for(let i=0;i<4000;i++){
      x=L.driftWrap(x+0.37,base,span);                        /* 每步漂 0.37，4000 步 ≈ 19 个来回 */
      if(!(x>=base-span-1e-9&&x<=base+span+1e-9))throw new Error('云漂出了循环范围：'+x);
      if(x<base-70)wentOut=true;
    }
    if(!wentOut)throw new Error('云没有绕到另一头');
    if(!near(L.driftWrap(base+span+5,base,span),base-span+5))throw new Error('漂出边界 5 之后应该从另一头进来 5');
  });
  t('水花顺着河往下走：位置对全程取余、始终在 0–1 之间、越走越靠下游',()=>{
    let prev=-1,wrapped=0;
    for(let i=0;i<600;i++){
      const v=L.foamT(0.93,0.03,i*0.05);
      if(!(v>=0&&v<1))throw new Error('水花位置越界：'+v);
      if(v<prev)wrapped++;
      prev=v;
    }
    if(wrapped!==1)throw new Error('30 秒里水花应该恰好从跌水口回到源头一次，实得 '+wrapped);
  });
  t('水花在源头和跌水口前后淡出，中段不淡',()=>{
    if(!(L.foamAlpha(0,0.08,0.10)===0&&L.foamAlpha(1,0.08,0.10)===0))throw new Error('两头应该完全透明');
    if(!(L.foamAlpha(0.08,0.08,0.10)===1&&L.foamAlpha(0.5,0.08,0.10)===1&&L.foamAlpha(0.85,0.08,0.10)===1))throw new Error('中段应该不淡');
    if(!near(L.foamAlpha(0.04,0.08,0.10),0.5)||!near(L.foamAlpha(0.95,0.08,0.10),0.5))throw new Error('淡出应该是线性的');
  });
  t('鸟头朝着飞行的方向——速度取负（倒着绕圈）的那只也是头朝前',()=>{
    for(const spd of[0.12,-0.12]){
      const b={cx:3,cz:-4,rx:26,rz:21,h:9,ph:1.1,spd,bobA:1.5,bobF:0.6};
      for(const time of[0,7,23]){
        const p1=L.birdPose(b,time),p2=L.birdPose(b,time+0.01);
        const heading=Math.atan2(p2.x-p1.x,p2.z-p1.z);
        let d=Math.abs(p1.yaw-heading);
        d=Math.min(d,Math.PI*2-d);
        /* 朝向是按速度方向解析地算的；这里用 0.01 秒的位移去比，弦和切线本来就差半个步长（约 0.0006） */
        if(!(d<2e-3))throw new Error('朝向和速度方向差了 '+d.toFixed(4));
      }
    }
    const l=L.birdPose({cx:0,cz:0,rx:10,rz:10,h:5,ph:0,spd:0.2},0),r=L.birdPose({cx:0,cz:0,rx:10,rz:10,h:5,ph:0,spd:-0.2},0);
    if(!(l.roll*r.roll<0))throw new Error('一左一右绕圈的两只鸟应该向各自的弯里压');
  });
  t('蝴蝶不离花丛太远：水平和上下都留在锚点旁边的一小圈里，朝向有限',()=>{
    const b={x:2,y:1.5,z:-3,r:0.9,h:0.9,f1:0.7,f2:0.55,ph:2.2};
    for(let time=0;time<60;time+=0.05){
      const p=L.butterflyPose(b,time);
      /* 横竖两个方向各是 r·(1+0.45)，合起来的上限是它的 √2 倍 */
      if(!(Math.hypot(p.x-b.x,p.z-b.z)<=b.r*1.45*Math.SQRT2+1e-9))throw new Error('蝴蝶飞出了花丛');
      if(!(p.y>=b.y-1e-9&&p.y<=b.y+b.h+1e-9))throw new Error('蝴蝶飞离了草面这一层');
      if(!Number.isFinite(p.yaw))throw new Error('朝向不是有限数');
    }
  });
  t('飘叶：进度 0→1 是下落，之后是一段等待；过完一个周期回到原处',()=>{
    const fallT=8,waitT=4;
    eq(L.leafCycle(0,0,fallT,waitT),{fall:0,wait:0});
    eq(L.leafCycle(0,4,fallT,waitT),{fall:0.5,wait:0});
    eq(L.leafCycle(0,8,fallT,waitT),{fall:1,wait:0});
    eq(L.leafCycle(0,10,fallT,waitT),{fall:1,wait:2});
    for(let time=0;time<40;time+=0.37){
      const c=L.leafCycle(5,time,fallT,waitT);
      if(!(c.fall>=0&&c.fall<=1&&c.wait>=0&&c.wait<=waitT))throw new Error('飘叶的状态越界');
      const again=L.leafCycle(5,time+fallT+waitT,fallT,waitT);
      if(!near(c.fall,again.fall,1e-9)||!near(c.wait,again.wait,1e-9))throw new Error('过一个周期应该回到原处');
    }
    if(!(L.leafCycle(1,0,fallT,waitT).fall>0))throw new Error('不同的叶子应该错开出发');
  });
}

console.log('[油画背景] 贴在屏幕上的画：尺寸 / 坐标换算不露边 / 视差 / 作画计划 / 权重');
{
  const B=await import('../src/demo/backdrop-model.js');
  const corners=(vw,vh,par,zoom)=>[[0,0],[vw,0],[0,vh],[vw,vh],[vw/2,vh/2]].map(([x,y])=>B.coverUv(x,y,vw,vh,par,zoom));
  t('画的大小跟着窗口走：1280×720 是 2048×1024（demo 那张的尺寸），大窗口按 64 的倍数放大，最大 4096',()=>{
    eq(B.paintingSize(1280,720),{W:2048,H:1024,aspect:2});
    eq(B.paintingSize(1920,1080),{W:2688,H:1344,aspect:2});
    eq(B.paintingSize(3840,2160),{W:4096,H:2048,aspect:2});
    eq(B.paintingSize(900,1200),{W:2048,H:2276,aspect:0.9});   /* 竖屏：按屏幕比例 0.9 画（2026-12-04） */
    eq(B.paintingSize(600,1400),{W:2048,H:2276,aspect:0.9});
    for(const[w,h]of[[320,200],[800,600],[2560,1080],[3440,1440],[600,1400],[4096,2160]]){
      const s=B.paintingSize(w,h);
      if(!(s.W>=2048&&s.W<=4096&&s.W%64===0))throw new Error('宽不在 2048–4096 之间或不是 64 的倍数：'+w+'×'+h+' → '+JSON.stringify(s));
      if(Math.abs(s.W/s.H-s.aspect)>0.002)throw new Error('比例不对：'+JSON.stringify(s));
      if(s.W*(s.W/s.aspect)>12e6+1)throw new Error('面积超上限：'+JSON.stringify(s));
    }
  });
  t('视差挪到头、镜头拉到最近，画也盖得住屏幕：各种窗口比例下四个角都落在画里',()=>{
    let worst=1;
    for(const[vw,vh]of[[600,1200],[800,600],[1280,720],[1920,1080],[2560,1080],[3440,1440],[900,1200]]){
      for(const px of[-B.PARALLAX.x,0,B.PARALLAX.x])for(const py of[-B.PARALLAX.y,0,B.PARALLAX.y]){
        for(const z of[B.PARALLAX.zoom*-0.6,B.PARALLAX.zoom*0.8]){
          for(const[u,v]of corners(vw,vh,{x:px,y:py},z)){
            for(const c of[u,v]){
              if(!(c>=0&&c<=1))throw new Error(vw+'×'+vh+' 露边了：'+[u,v].map(x=>x.toFixed(3))+' 视差 '+[px,py,z]);
              worst=Math.min(worst,c,1-c);
            }
          }
        }
      }
    }
    if(!(worst>0.004))throw new Error('留边太薄：'+worst.toFixed(4));
  });
  t('镜头带动画：转到远处就停住，不超出留的那点幅度；全景机位上一点不挪；往一处转得越多挪得越多',()=>{
    const home={t:0,p:0.85,r:1900};
    eq(B.parallaxOf(0,0.85,1900,home),{x:0,y:0,zoom:0});
    for(let i=0;i<400;i++){
      const t0=(i/200-1)*12,p=0.15+(i%40)/39*1.35,r=150+(i%37)/36*3450;
      const q=B.parallaxOf(t0,p,r,home);
      if(Math.abs(q.x)>B.PARALLAX.x+1e-9||Math.abs(q.y)>B.PARALLAX.y+1e-9)throw new Error('视差超出幅度：'+JSON.stringify(q));
      if(!(q.zoom>=B.PARALLAX.zoom*-0.6-1e-9&&q.zoom<=B.PARALLAX.zoom*0.8+1e-9))throw new Error('缩放超出幅度：'+q.zoom);
    }
    const a=Math.abs(B.parallaxOf(0.5,0.85,1900).x),b=Math.abs(B.parallaxOf(3,0.85,1900).x),c=Math.abs(B.parallaxOf(30,0.85,1900).x);
    if(!(a<b&&b<c&&c<=B.PARALLAX.x+1e-9))throw new Error('应该越转挪得越多、到最后停在幅度上：'+[a,b,c]);
    if(!(B.parallaxOf(0,0.3,1900).y>0&&B.parallaxOf(0,1.4,1900).y<0))throw new Error('镜头抬高（俯视更陡）时画该往上挪，压低时往下挪');
    if(!(B.parallaxOf(0,0.85,400).zoom>0&&B.parallaxOf(0,0.85,3400).zoom<0))throw new Error('拉近画该放大、拉远画该缩小');
  });
  t('画跟着视角动（2026-11-27 再修订）：只由现在的视角定——绕着岛转镜头时画往拖动的反方向挪、越转越多、不回头；往上拖画往下挪；平移时跟着岛挪一点点；怎么叠都夹在留边以内、各种窗口下都不露边',()=>{
    const HOME={t:0,p:0.85,r:2376};
    const px=(t,p,r,pan)=>{const q=B.followOf({t,p,r,pan},HOME),K=B.paintK(16/9,q.zoom);return {x:-q.x/K.x*(16/9)*900,y:-q.y/K.y*900}};   /* 画在屏幕上挪了多少像素（1600×900，向右、向下为正） */
    eq(B.followOf({t:0,p:0.85,r:2376},HOME),{x:0,y:0,zoom:0});
    /* 往右拖：镜头方位角变小，画往左挪，越拖越多；往左拖对称 */
    let last=0;
    for(const t of[-0.1,-0.3,-0.6,-0.864,-1.5,-2.5,-6]){
      const x=px(t,0.85,2376).x;
      if(!(x<last))throw new Error('越往右拖画该越往左挪、不该回头：'+[t,x,last]);
      last=x;
      if(Math.abs(px(-t,0.85,2376).x+x)>1e-9)throw new Error('往左拖该和往右拖对称');
    }
    const d=px(-0.864,0.85,2376).x;                                    /* 往右拖 192px（镜头转约 50°） */
    if(!(-d>15&&-d<25))throw new Error('拖 192px 画该往左挪 15–25px：'+d);
    /* 往上拖：镜头压低（p 变大），画往下挪；往下拖：镜头抬高，画往上挪 */
    for(const p of[0.95,1.1,1.3,1.5])if(!(px(0,p,2376).y>0))throw new Error('往上拖画该往下挪：'+px(0,p,2376).y);
    if(!(px(0,0.7,2376).y<0&&px(0,0.15,2376).y<px(0,0.7,2376).y))throw new Error('往下拖画该往上挪、越拖越多');
    /* 平移：岛在屏幕上往右走了屏幕宽的 5%，画跟着往右挪一点点（不到岛的十分之一） */
    const panning=px(0,0.85,2376,{x:0.05,y:0});
    if(!(panning.x>0&&panning.x<0.05*1600*0.1))throw new Error('平移时画该跟着岛往右挪一点点：'+JSON.stringify(panning));
    /* 怎么叠都不超出留边 */
    const far=B.followOf({t:-1e6,p:1e6,r:150,pan:{x:100,y:-100}},HOME);
    if(!(Math.abs(far.x)<=B.PARALLAX.x+1e-12&&Math.abs(far.y)<=B.PARALLAX.y+1e-12&&far.zoom<=B.PARALLAX.zoom*0.8+1e-12))throw new Error('挪出留边了：'+JSON.stringify(far));
    let seed=7;const rnd=()=>{seed=(seed*1664525+1013904223)>>>0;return seed/4294967296};
    const corners=(vw,vh,par,zoom)=>[[0,0],[vw,0],[0,vh],[vw,vh],[vw/2,vh/2]].map(([x,y])=>B.coverUv(x,y,vw,vh,par,zoom));
    for(const[vw,vh]of[[600,1200],[800,600],[1280,720],[1920,1080],[2560,1080],[3440,1440]])for(let i=0;i<300;i++){
      const q=B.followOf({t:(rnd()-.5)*24,p:.15+rnd()*1.35,r:150+rnd()*3450,pan:{x:(rnd()-.5)*8,y:(rnd()-.5)*8}},HOME);
      if(!(Math.abs(q.x)<=B.PARALLAX.x+1e-12&&Math.abs(q.y)<=B.PARALLAX.y+1e-12))throw new Error('挪出留边了：'+JSON.stringify(q));
      for(const[u,v]of corners(vw,vh,{x:q.x,y:q.y},q.zoom))for(const c of[u,v])if(!(c>=0&&c<=1))throw new Error(vw+'×'+vh+' 露边了：'+[u,v].map(x=>x.toFixed(3)));
    }
    /* 屏幕的一个画幅对应画上的多大：16:9、不缩放时横竖各约 0.73、0.82（留边 22%）。zoom > 0 是镜头拉近：画放大，画幅按比例变小，
       按屏幕中心放大（2026-11-29 改正：原先画幅反而变大，拉近时画缩小，和云接不上） */
    const K=B.paintK(16/9,0);if(!(Math.abs(K.x-0.7286)<1e-3&&Math.abs(K.y-0.8197)<1e-3))throw new Error('paintK 不对：'+JSON.stringify(K));
    if(!(Math.abs(B.paintK(16/9,0.06).y-K.y/1.06)<1e-12))throw new Error('拉近 6%：画该放大 6%，画幅缩到 1/1.06');
    if(!(Math.abs(B.coverUv(800,450,1600,900,null,0.06)[0]-0.5)<1e-12))throw new Error('画该按屏幕中心放大');
    if(!(B.coverUv(1600,900,1600,900,null,0.06)[1]<B.coverUv(1600,900,1600,900,null,0)[1]))throw new Error('拉近时画放大：右下角落在画里更靠里的地方');
    if(!(B.paintK(16/9,-0.036).y>K.y))throw new Error('拉远时画缩小：画幅变大');
  });
  t('岛在屏幕上挪了多少（平移）：镜头目标往左挪，屏幕上的东西往右走，走多远有数；镜头转了，左右跟着转；目标往下挪，东西往上走',()=>{
    const R=2376,F=50*Math.PI/180,A=16/9,T=[868,80,712];
    const one=B.islandShift([T[0]-1,T[1],T[2]],T,0,0.85,R,F,A);                 /* 目标往左挪一个世界单位 */
    if(!(Math.abs(one.x-1/(2*Math.tan(F/2)*A*R))<1e-15&&Math.abs(one.y)<1e-15))throw new Error('往右走一个世界单位该挪这么多：'+JSON.stringify(one));
    const turned=B.islandShift([T[0]-1,T[1],T[2]],T,Math.PI/2,0.85,R,F,A);      /* 镜头转到侧面：x 成了「前」，不再是左右 */
    if(!(Math.abs(turned.x)<1e-15))throw new Error('镜头转了 90°，x 就不是左右了：'+JSON.stringify(turned));     /* 这时候挪 x 是顺着看的方向走，屏幕上只剩一点上下（镜头是俯视的） */
    const side=B.islandShift([T[0],T[1],T[2]-1],T,Math.PI/2,0.85,R,F,A);        /* 这时候 z 才是左右 */
    if(!(Math.abs(side.x+1/(2*Math.tan(F/2)*A*R))<1e-15))throw new Error('转到侧面后 −z 是镜头的右：目标往右挪，岛该往左走：'+JSON.stringify(side));
    const dy=B.islandShift([T[0],T[1]-100,T[2]],T,0,0.85,R,F,A);
    if(!(dy.y<0))throw new Error('目标往下挪（镜头跟着往下），岛该往上走：'+JSON.stringify(dy));
    /* 镜头的右、上方向同 three.js 的 lookAt：正对着看，右是 +x，上朝着镜头这边倒 */
    const X=B.cameraAxes(0,0.85);
    eq([+X.right[0].toFixed(6),+X.right[2].toFixed(6),+X.up[1].toFixed(6),+X.up[2].toFixed(6)],[1,0,+Math.sin(0.85).toFixed(6),+(-Math.cos(0.85)).toFixed(6)]);
  });
  t('作画计划是确定的：同一种子同一尺寸每次一样，换个种子就不一样；里面全是有限的数',()=>{
    const a=B.planPainting('night',B.PAINT_SEED,2048,1024);
    eq(a,B.planPainting('night',B.PAINT_SEED,2048,1024));
    if(JSON.stringify(a)===JSON.stringify(B.planPainting('night',B.PAINT_SEED+1,2048,1024)))throw new Error('换种子应该换一张画');
    const walk=o=>{if(typeof o==='number'){if(!Number.isFinite(o))throw new Error('计划里有不是有限数的数');return}
      if(o&&typeof o==='object')Object.values(o).forEach(walk)};
    for(const p of B.PERIODS)walk(B.planPainting(p,B.PAINT_SEED,2688,1344));
  });
  t('笔触的数量跟着面积走：2048×1024 是一整张画（大笔 240、小笔 2600……），放大四倍就四倍',()=>{
    const n=(plan,key)=>plan[key].length;
    const a=B.planPainting('night',B.PAINT_SEED,2048,1024),big=B.planPainting('night',B.PAINT_SEED,4096,2048),small=B.planPainting('night',B.PAINT_SEED,1024,512);
    eq([n(a,'flow'),n(a,'dabs'),n(a,'dark'),n(a,'ridge'),a.sea.blobs.length,a.sea.hi.length,a.sea.warm.length,n(a,'path'),a.vortex.length],
      [240,2600,1500,1400,190,240,60,260,0]);
    for(const k of['flow','dabs','dark','ridge','path']){
      if(!(n(big,k)===n(a,k)*4&&n(small,k)===Math.round(n(a,k)/4)))throw new Error(k+' 的数量没有按面积缩放：'+[n(a,k),n(big,k),n(small,k)]);
    }
    eq(n(big,'stars'),n(a,'stars'));
  });
  t('星、月、日只出现在该出现的时段：夜里八颗星加月亮，白天没有星只有太阳，黄昏三颗淡淡的早星加又大又低的落日',()=>{
    const P=B.PERIODS.map(p=>B.planPainting(p,B.PAINT_SEED,2048,1024)),[day,dusk,night]=P;
    eq([night.stars.length,day.stars.length,dusk.stars.length],[8,0,3]);
    if(!(night.starAlpha===1&&day.starAlpha===0&&dusk.starAlpha>0&&dusk.starAlpha<1))throw new Error('星的浓淡不对');
    for(const p of P){
      if(!p.celestial)throw new Error(p.period+' 没有月 / 日');
      const c=p.celestial;
      if(!(c.x>0.2&&c.x<0.8&&c.y>0.15&&c.y<0.5))throw new Error(p.period+' 的月 / 日不在屏幕露得出来的地方：'+c.x+','+c.y);
    }
    if(!(dusk.celestial.rad>night.celestial.rad&&dusk.celestial.y>day.celestial.y))throw new Error('黄昏的落日应该比月亮大、比白天的太阳低');
    eq(B.twinkleStars().map(s=>[s.x,s.y]),night.stars.map(s=>[s.x,s.y]));
  });
  t('三张画的权重：都画好了就按缓动出来的数归一；哪张没画好它的份额按 0 算，剩下的重新分；一张都没有返回 null',()=>{
    const all={day:true,dusk:true,night:true};
    eq(B.blendWeights({day:1,dusk:0,night:0},all),{day:1,dusk:0,night:0});
    const mid=B.blendWeights({day:0.25,dusk:0.25,night:0.5},all);
    if(!(Math.abs(mid.day-0.25)<1e-9&&Math.abs(mid.night-0.5)<1e-9))throw new Error('中间态的权重不对');
    const part=B.blendWeights({day:0.5,dusk:0,night:0.5},{day:true,dusk:true,night:false});
    if(!(part.day===1&&part.night===0))throw new Error('夜里的画没好时应该整张显示白天的：'+JSON.stringify(part));
    if(B.blendWeights({day:0,dusk:0,night:0},all)!==null)throw new Error('权重全是 0 时应该返回 null');
    if(B.blendWeights({day:1,dusk:1,night:1},{day:false,dusk:false,night:false})!==null)throw new Error('一张画都没好时应该返回 null');
    const junk=B.blendWeights({day:NaN,dusk:-1,night:2},all);
    if(!(junk&&junk.night===1))throw new Error('不是正数的权重应该按 0 算：'+JSON.stringify(junk));
  });
  t('顺光罩层：位置和颜色按三张画的权重混合，背光的那团在日 / 月的对面、更低；权重全是 0 返回 null（2026-11-27）',()=>{
    const day=B.lightOf({day:1,dusk:0,night:0}),night=B.lightOf({day:0,dusk:0,night:1});
    const P=B.PERIODS.map(p=>B.planPainting(p,B.PAINT_SEED,2048,1024));
    eq([day.u,day.v],[P[0].celestial.x,P[0].celestial.y]);
    eq([night.u,night.v],[P[2].celestial.x,P[2].celestial.y]);
    eq(day.warm,[255,238,205]);eq(night.cool,[18,28,60]);
    const mid=B.lightOf({day:0.5,dusk:0,night:0.5});
    if(Math.abs(mid.u-(day.u+night.u)/2)>1e-9)throw new Error('位置没有按权重混合：'+mid.u);
    if(mid.warm.some((v,i)=>Math.abs(v-(day.warm[i]+night.warm[i])/2)>1))throw new Error('颜色没有按权重混合：'+mid.warm);
    if(!(mid.su===1-mid.u&&mid.sv>mid.v))throw new Error('背光的那团应该在日 / 月的对面、更低');
    if(B.lightOf({day:0,dusk:0,night:0})!==null)throw new Error('权重全是 0 时应该返回 null');
  });
  t('云海分远近（2026-11-27）：低的云（近）平均比高的云（远）大，云色也更足；大气罩是竖向的渐变，云海带最浓',()=>{
    for(const period of B.PERIODS){
      const plan=B.planPainting(period,B.PAINT_SEED,2048,1024),blobs=plan.sea.blobs;
      const far=blobs.filter(b=>b.y<0.635),near=blobs.filter(b=>b.y>0.715);
      const mean=(list,f)=>list.reduce((s,b)=>s+f(b),0)/list.length;
      if(!(mean(near,b=>b.rx)>mean(far,b=>b.rx)*1.5))throw new Error(period+'：近处的云没有明显比远处的大');
      if(!(mean(near,b=>b.t)>mean(far,b=>b.t)))throw new Error(period+'：远处的云应该更往天色里靠');
      const hz=plan.haze;
      eq(hz.y,[...hz.y].sort((a,b)=>a-b));
      if(!(hz.a.every(a=>a>=0&&a<=1)&&hz.a[2]===Math.max(...hz.a)))throw new Error(period+'：大气罩应该是云海带最浓、浓淡都在 0–1 之间：'+JSON.stringify(hz.a));
    }
  });
  t('天色渐变：两头取端点，中间在两端之间，越界夹住',()=>{
    const stops=[[0,0x000000],[1,0xffffff]];
    eq(B.skyAt(stops,0),[0,0,0]);
    eq(B.skyAt(stops,1),[255,255,255]);
    const m=B.skyAt(stops,0.5);
    if(!(m[0]>126&&m[0]<130&&m[0]===m[1]&&m[1]===m[2]))throw new Error('中点应该是灰：'+m);
    eq(B.skyAt(stops,-1),[0,0,0]);
    eq(B.skyAt(stops,2),[255,255,255]);
  });
}

console.log('[二维云团] 摆位 / 拖动时按远近挪动 / 前面的云留在下缘 / 拉近时淡出 / 按时段染色 / 长相计划');
{
  const C=await import('../src/demo/clouds-model.js');
  const B=await import('../src/demo/backdrop-model.js');
  const ZERO={x:0,y:0,zoom:0},aspect=16/9;
  const sorted=C.CLOUDS.slice().sort((a,b)=>a.depth-b.depth);
  t('二十二团云（2026-11-29）：七团比岛还远、六团在岛后面、九团在岛前面；比岛还远的 depth 是负的、离镜头 1–4 倍岛距；岛后面的 0.88–0.97，前面的 0.6–0.82；大小为正、浓淡不超过 1，编号和种子都不重样',()=>{
    eq(C.CLOUDS.length,22);
    eq(C.CLOUDS.filter(g=>g.front).length,9);
    eq(C.CLOUDS.filter(g=>!g.front&&g.reach>1).length,7);
    for(const g of C.CLOUDS){
      const far=!g.front&&g.reach>1;
      if(far){if(!(g.depth<0&&g.reach<=4))throw new Error(g.id+' 比岛还远：depth 该是负的、离镜头不到 4 倍岛距：'+[g.depth,g.reach]);}
      else if(!(g.depth>=0&&g.depth<=1))throw new Error(g.id+' 的远近不在 0–1');
      if(!(g.reach>0.5&&(far?g.reach>1:g.front?g.reach<0.85:g.reach>0.85)))throw new Error(g.id+' 离镜头的远近不对（比岛还远的 >1，后面的 0.88–0.97，前面的 0.6–0.82）：'+g.reach);
      if(!(g.size>0&&g.opacity>0&&g.opacity<=1))throw new Error(g.id+' 的大小或浓淡不对');
    }
    eq(new Set(C.CLOUDS.map(g=>g.id)).size,22);
    eq(new Set(C.CLOUDS.map(g=>g.seed)).size,22);
  });
  /* 镜头离全景机位差了多少：方位角 t、极角 p、距离 r，镜头的目标比全景机位挪了 dT（数组，可省） */
  const HOME={t:0,p:0.85,r:2376},T0=[868,80,712],FOV=50*Math.PI/180;
  const camOf=(t,p,r,dT)=>{
    const tgt=[T0[0]+(dT?dT[0]:0),T0[1]+(dT?dT[1]:0),T0[2]+(dT?dT[2]:0)],island=B.islandShift(tgt,T0,t,p,r,FOV,aspect);
    return { par:B.followOf({t,p,r,pan:island},HOME), island:{x:island.x*aspect,y:island.y}, home:{r:HOME.r}, r };
  };
  const paintPx=cam=>{const K=B.paintK(aspect,cam.par.zoom);return {x:-cam.par.x/K.x*aspect*900,y:-cam.par.y/K.y*900}};   /* 画在屏幕上挪了多少像素（1600×900，向右、向下为正） */
  const HOME_CAM=camOf(0,HOME.p,HOME.r);
  /* 这团云因为镜头挪了而挪了多少像素（漂移是加在上面的，和镜头无关，相减就没了）；h 是大小变了几倍，base 是云脚线在屏幕高的哪儿 */
  const shift=(g,cam)=>{const a=C.cloudRect(g,cam,5,aspect),b=C.cloudRect(g,HOME_CAM,5,aspect);return {x:(a.cx-b.cx)*900,y:(a.cy-b.cy)*900,h:a.h/b.h,op:a.opacity,base:a.cy+(C.CLOUD_BASE-0.5)*a.h}};
  t('拖动岛＝绕着岛转镜头（2026-11-27 再修订）：岛后面的云和画往同一个方向挪、比画挪得少，岛前面的云往反方向挪、也比画挪得少；越转越多、不回头；全景机位上谁都不挪',()=>{
    for(const g of C.CLOUDS){const s=shift(g,HOME_CAM);if(!(Math.abs(s.x)<1e-7&&Math.abs(s.y)<1e-7&&Math.abs(s.h-1)<1e-12))throw new Error('全景机位上不该挪：'+g.id);}
    let last=0;
    for(const t of[-0.1,-0.3,-0.6,-0.864,-1.5]){
      const cam=camOf(t,HOME.p,HOME.r),ps=paintPx(cam);
      if(!(ps.x<0))throw new Error('往右拖，画该往左挪：'+ps.x);
      for(const g of C.CLOUDS){
        const s=shift(g,cam),m=C.cloudFollow(g.depth,g.front).x;
        if(g.front){if(!(s.x>0&&s.x<-ps.x))throw new Error(g.id+' 在岛前面：该往右挪、比画挪得少：'+[s.x,ps.x]);}
        else{if(!(s.x<0&&-s.x<-ps.x))throw new Error(g.id+' 在岛后面：该和画一样往左挪、比画挪得少：'+[s.x,ps.x]);
          if(g.reach>1&&!(m>0.8))throw new Error(g.id+' 比岛还远：该挪得更接近画：'+m);}      /* 越远越像画：比岛还远的挪八成到九成多，岛后面的三成到八成 */
        if(t===-0.864&&Math.abs(s.x)>25)throw new Error(g.id+' 拖 192px 不该挪过 25px：'+s.x);
        if(!(Math.abs(s.x-ps.x*m)<1e-7))throw new Error(g.id+' 该挪「画挪的 × 它的倍数」：'+[s.x,ps.x,m]);
      }
      if(!(-ps.x>-last))throw new Error('越拖该挪得越多：'+[t,ps.x]);
      last=ps.x;
    }
    const l=paintPx(camOf(-0.864,HOME.p,HOME.r)).x,r=paintPx(camOf(0.864,HOME.p,HOME.r)).x;
    if(!(Math.abs(l+r)<1e-7))throw new Error('往左拖该和往右拖对称：'+[l,r]);
    /* 上下同理：往上拖（镜头压低），画往下挪，后面的云跟着往下、比画少，前面的云往上一点点 */
    const cam=camOf(0,1.1,HOME.r),ps=paintPx(cam);
    if(!(ps.y>0))throw new Error('往上拖画该往下挪：'+ps.y);
    for(const g of C.CLOUDS){
      const s=shift(g,cam);
      if(g.front){if(!(s.y<0&&-s.y<ps.y))throw new Error(g.id+' 在岛前面：该往上挪一点点、比画挪得少：'+[s.y,ps.y]);}
      else if(!(s.y>0&&s.y<ps.y))throw new Error(g.id+' 在岛后面：该跟着画往下挪、比画少：'+[s.y,ps.y]);
    }
  });
  t('平移（按住 Shift 拖）：云跟着岛走——后面的和岛差不多一样远、一起走，前面的比岛近、走得更远；画只跟着走一点点；只看镜头在哪儿，不回弹',()=>{
    let lastI=0;
    for(const dx of[-130,-260,-520,-1040]){                              /* 镜头目标往左挪，屏幕上的东西往右走 */
      const cam=camOf(0,HOME.p,HOME.r,[dx,0,0]),ip=cam.island.x*900,ps=paintPx(cam);
      if(!(ip>lastI))throw new Error('越平移岛该挪得越多');
      lastI=ip;
      if(!(ps.x>0&&ps.x<ip*0.1))throw new Error('画该跟着往右挪一点点、不到岛的一成：'+[ps.x,ip]);
      for(const g of C.CLOUDS){
        const s=shift(g,cam),m=C.cloudFollow(g.depth,g.front).x;
        if(g.reach>1){                                                        /* 比岛还远的云：挪岛的那 1 / reach 份，再带上画自己挪的那一点——越远挪得越少，比岛少 */
          if(!(s.x<ip&&Math.abs(s.x-(ip/g.reach+ps.x*m))<1e-7&&Math.abs(s.h-1)<1e-12))throw new Error(g.id+' 比岛还远，平移时该挪岛的那 1/'+g.reach+' 份：'+[s.x,ip,ps.x]);
        }else{
          if(!(s.x>ip*0.98&&Math.abs(s.h-1)<1e-12))throw new Error(g.id+' 平移时该跟着岛往右挪、大小不变：'+[s.x,ip]);
          if(g.front&&!(s.x>ip*1.15))throw new Error(g.id+' 比岛近，该比岛挪得多（离岛不远的挪一两成，贴边的三四成）：'+[s.x,ip]);
        }
      }
    }
  });
  t('拉近镜头：云按远近放大、往画面外滑、淡出，越近的放大得越快、先滑出去；镜头推到它背后就不画；拉远时缩小；拉近时画不挪',()=>{
    for(const r of[1900,1500,1100]){
      const cam=camOf(0,HOME.p,r),ps=paintPx(cam);
      if(!(Math.abs(ps.x)<1e-9&&Math.abs(ps.y)<1e-9))throw new Error('拉近时画不该挪：'+JSON.stringify(ps));
      let prev=0;
      for(const g of C.CLOUDS.slice().sort((a,b)=>b.reach-a.reach).filter(g=>C.zoomFactor(g.reach,r,HOME.r)>0)){   /* 从远的到近的；镜头已经推到它背后的不画 */
        const s=shift(g,cam);
        if(!(s.h>1))throw new Error(g.id+' 拉近时该放大：'+s.h);
        if(!(s.h>=prev-1e-12))throw new Error('越近的云该放大得越多：'+g.id);
        prev=s.h;
      }
      const back=shift(C.CLOUDS.find(g=>g.id==='b1'),cam),front=shift(C.CLOUDS.find(g=>g.id==='f2'),cam);
      if(!(front.h>back.h*1.1&&front.y>back.y))throw new Error('近的云该放大得更快、先往下滑出画面：'+JSON.stringify([back,front]));
    }
    const near=shift(C.CLOUDS.find(g=>g.id==='b5'),camOf(0,HOME.p,600));
    if(!(near.op<0.2))throw new Error('拉到很近时云该淡下去：'+near.op);
    const passed=C.cloudRect(C.CLOUDS.find(g=>g.id==='f2'),camOf(0,HOME.p,HOME.r*(1-0.64)+5),5,aspect);
    if(!(passed.opacity===0&&passed.h===0))throw new Error('镜头推到云背后就不该再画');
    if(!(shift(C.CLOUDS.find(g=>g.id==='b1'),camOf(0,HOME.p,HOME.r*1.5)).h<1))throw new Error('拉远时云该缩小');
    /* 贴着下缘的那几团，不管镜头怎么转、怎么抬、拉多远，云脚始终在画面下沿附近，不会整团跑进画面 */
    for(const g of C.CLOUDS.filter(c=>c.front))for(const t of[-2,0,2])for(const p of[0.15,0.85,1.5])for(const r of[900,HOME.r,3400]){
      const s=shift(g,camOf(t,p,r));
      if(!(s.base>=1-(1-(g.y-0.07))*s.h-1e-9))throw new Error(g.id+' 的云脚跑到下沿上面去了：'+JSON.stringify([s.base,t,p,r]));
    }
  });
  t('拉近时是一条连续的阶梯（2026-11-29，用户：拉近时一眼看出来只有三层）：从画到岛后面的云，相邻两层放大倍数之差不超过 0.2（拉到一半以内不超过 0.1）；画放大得最少；越远的淡得越晚——近的先让路，后面的次之，比岛还远的托到最后；拉到很近时都淡下去',()=>{
    const paint=r=>1+B.followOf({t:0,p:HOME.p,r},HOME).zoom;                       /* 画放大了几倍 */
    const backClouds=C.CLOUDS.filter(g=>!g.front);
    for(const r of[1850,1500,1200]){
      const cam=camOf(0,HOME.p,r),steps=[paint(r),...backClouds.map(g=>shift(g,cam).h).sort((a,b)=>a-b)];
      let gap=0;for(let i=1;i<steps.length;i++)gap=Math.max(gap,steps[i]-steps[i-1]);
      if(!(gap<=(r>=1500?0.1:0.2)))throw new Error('相邻两层差太多（'+gap.toFixed(3)+'）：'+steps.map(v=>v.toFixed(2)).join(' '));
      if(!(steps[1]>steps[0]&&steps[0]>1))throw new Error('画该放大，且是放大得最少的一层：'+steps.slice(0,2));
    }
    /* 原先只有岛后面那六团：画到最近的一层一下就跳到岛的倍数 */
    const cam=camOf(0,HOME.p,1500),old=Math.min(...backClouds.filter(g=>g.reach<1).map(g=>shift(g,cam).h))-paint(1500);
    if(!(old>0.5))throw new Error('原先从画到岛后面最近的一层该差半个身位：'+old);
    const plain=C.CLOUDS.filter(g=>!g.wide),far=plain.filter(g=>g.reach>1),back=plain.filter(g=>!g.front&&g.reach<1),front=plain.filter(g=>g.front);
    const mean=(list,cam)=>list.reduce((s,g)=>s+shift(g,cam).op/g.opacity,0)/list.length;
    for(const r of[1500,1200,900]){
      const c=camOf(0,HOME.p,r),f=mean(far,c),b=mean(back,c),n=mean(front,c);
      if(!(f>b&&b>n))throw new Error('该是近的先淡、后面的次之、比岛还远的最后：'+[r,f,b,n]);
    }
    for(const g of C.CLOUDS){const op=shift(g,camOf(0,HOME.p,500)).op;if(!(op<0.2))throw new Error(g.id+' 拉到很近时该淡下去：'+op);}
  });
  t('宽屏才出来的那几团：16:9 几乎看不见，21:9 全出来',()=>{
    if(!(C.wideK(16/9)<0.02&&C.wideK(21/9)>0.99))throw new Error([C.wideK(16/9),C.wideK(21/9)].join());
    const g=C.CLOUDS.find(c=>c.wide);
    const still={par:{x:0,y:0,zoom:0},island:{x:0,y:0},home:{r:HOME.r},r:HOME.r};                     /* 全景机位、镜头没动 */
    if(!(C.cloudRect(g,still,5,16/9).opacity<0.02&&C.cloudRect(g,still,5,21/9).opacity>0.9))throw new Error('宽屏那几团的浓淡不对');
  });
  const sum3=c=>c[0]+c[1]+c[2];
  const okColour=t=>['tiers','base','haze'].every(k=>t[k]&&t[k].length===(k==='tiers'?4:3))&&JSON.stringify(t).replace(/[^0-9.]/g,'.').split('.').filter(v=>v!=='').every(v=>Number.isInteger(+v)&&+v>=0&&+v<=255);
  t('按时段染色：四档云色、底子、大气罩都是 0–255 的整数；受光的顶比云底的影亮，底子夹在中间；三个时段各不相同；夜里比白天暗；按权重混合；权重全是 0 返回 null',()=>{
    const day=C.cloudTint({day:1,dusk:0,night:0}),dusk=C.cloudTint({day:0,dusk:1,night:0}),night=C.cloudTint({day:0,dusk:0,night:1});
    for(const t of[day,dusk,night]){
      if(!okColour(t))throw new Error('颜色不是几组 0–255 的整数：'+JSON.stringify(t));
      if(!(sum3(t.tiers[0])>sum3(t.tiers[1])&&sum3(t.tiers[1])>sum3(t.tiers[2])&&sum3(t.tiers[2])>sum3(t.tiers[3])))throw new Error('四档应该从受光的顶到云底的影一路变暗：'+JSON.stringify(t.tiers));
      /* 底子是云海带底下的天色：白天、黄昏天比云底的影亮，夹在四档中间；夜里的天比云还暗——画里就是这样 */
      if(!(sum3(t.tiers[1])>sum3(t.base)))throw new Error('底子不该比受光的云还亮：'+JSON.stringify(t));
    }
    if(JSON.stringify(day)===JSON.stringify(dusk)||JSON.stringify(day)===JSON.stringify(night))throw new Error('三个时段的颜色不该一样');
    if(!(sum3(night.tiers[0])<sum3(day.tiers[0])))throw new Error('夜里的云应该比白天暗');
    const mid=C.cloudTint({day:0.5,dusk:0,night:0.5});
    if(mid.tiers[0].some((v,i)=>Math.abs(v-(day.tiers[0][i]+night.tiers[0][i])/2)>1))throw new Error('颜色没有按权重混合：'+mid.tiers[0]);
    if(C.cloudTint({day:0,dusk:0,night:0})!==null)throw new Error('权重全是 0 时应该返回 null');
    const P=B.PERIODS.map(p=>B.periodCloudColours(p));   /* 取自背景画调色板里云海的颜色 */
    eq(day.tiers,P[0].tiers.map(c=>c.map(Math.round)));
    if(mid.tiers.flat(2).some(v=>!Number.isInteger(v)))throw new Error('混合之后还是该是整数');
  });
  t('水墨时的颜色：白天是纸上淡淡的墨（顶挨着纸、影往淡墨里走），夜里纸是深色的，倒过来——顶最亮、影挨着纸',()=>{
    const day=C.cloudInkTint({day:1,dusk:0,night:0}),night=C.cloudInkTint({day:0,dusk:0,night:1});
    for(const t of[day,night]){
      if(!okColour(t))throw new Error('颜色不是几组 0–255 的整数：'+JSON.stringify(t));
      if(!(sum3(t.tiers[0])>sum3(t.tiers[1])&&sum3(t.tiers[1])>sum3(t.tiers[2])&&sum3(t.tiers[2])>sum3(t.tiers[3])))throw new Error('四档应该从顶到影一路变暗：'+JSON.stringify(t.tiers));
    }
    if(!(sum3(day.tiers[0])>sum3(day.haze)-45&&sum3(day.tiers[3])<sum3(day.haze)-60))throw new Error('白天：顶该挨着纸、影该明显比纸深：'+JSON.stringify(day));
    if(!(sum3(night.tiers[3])>sum3(night.haze)&&sum3(night.tiers[3])<sum3(night.tiers[0])))throw new Error('夜里：影该比纸亮一点、顶最亮：'+JSON.stringify(night));
    if(C.cloudInkTint({day:0,dusk:0,night:0})!==null)throw new Error('权重全是 0 时应该返回 null');
  });
  t('每团云的长相是定的：同一种子同一尺寸每次一样，换个种子就不一样；3–5 个云肚、60–190 块云；云肚和云块都整个留在画里（贴图的边才不会是直切口）；里面全是有限的数',()=>{
    for(const[W,H]of[[1024,512],[512,256]])for(const seed of[11,23,37,41,53,67,71,83,97,101,113,127,131,5,900]){
      const a=C.planCloud(seed,W,H);
      eq(a,C.planCloud(seed,W,H));
      if(!(a.guides.length>=3&&a.guides.length<=5))throw new Error('云肚的数目不对：'+a.guides.length);
      if(!(a.blobs.length>=60&&a.blobs.length<=190))throw new Error('云块的数目不对：'+a.blobs.length);
      if(a.baseY!==C.CLOUD_BASE*a.H)throw new Error('云脚线的位置不对');
      for(const g of a.guides)if(!(g.x/W-g.rx/W*1.12>=0.039&&g.x/W+g.rx/W*1.12<=0.961))throw new Error('云肚顶到画边了：'+[g.x/W,g.rx/W]);
      for(const b of a.blobs){
        if(!(b.x-b.rx*1.1>=0.007&&b.x+b.rx*1.1<=0.993))throw new Error('云块顶到画边了：'+[b.x,b.rx]);
        if(!(b.tier>=0&&b.tier<=3&&Number.isInteger(b.tier)))throw new Error('档位不对：'+b.tier);
        if(!(b.ryk>=0.22&&b.ryk<=0.48))throw new Error('云块该是扁的：'+b.ryk);
      }
      const walk=o=>{if(typeof o==='number'){if(!Number.isFinite(o))throw new Error('计划里有不是有限数的数');return}
        if(o&&typeof o==='object')Object.values(o).forEach(walk)};
      walk(a);
    }
    if(JSON.stringify(C.planCloud(11,1024,512))===JSON.stringify(C.planCloud(12,1024,512)))throw new Error('换种子应该换一团云');
    /* 压扁（比岛还远的云）：云肚矮了，云块按面积跟着少，密度不变；不传 flat 和传 1 一样 */
    for(const[W,H]of[[1024,512],[512,256]])for(const seed of[139,149,151,157,163,167,173]){
      const a=C.planCloud(seed,W,H),f=C.planCloud(seed,W,H,0.6);
      eq(a,C.planCloud(seed,W,H,1));
      if(!(f.guides.length===a.guides.length&&f.blobs.length<a.blobs.length&&f.blobs.length>=30))throw new Error('压扁的云块该少一些：'+[seed,f.blobs.length,a.blobs.length]);
      f.guides.forEach((g,i)=>{
        if(!(g.ry<a.guides[i].ry*0.61&&g.rx===a.guides[i].rx))throw new Error('云肚该矮四成、宽不变');
        if(!(g.x/W-g.rx/W*1.12>=0.039&&g.x/W+g.rx/W*1.12<=0.961))throw new Error('云肚顶到画边了');
      });
      for(const b of f.blobs)if(!(b.x-b.rx*1.1>=0.007&&b.x+b.rx*1.1<=0.993))throw new Error('云块顶到画边了：'+[b.x,b.rx]);
    }
  });
}

console.log('[岛的调色板] 岛的绿和水收在油画背景的调子里 / 水映的天色就是画里的天（2026-11-28）');
{
  const P=await import('../src/demo/island-palette.js');
  const B=await import('../src/demo/backdrop-model.js');
  const PAL=P.ISLAND_PALETTE,hsv=P.hsv,hex=c=>(c[0]<<16)|(c[1]<<8)|c[2];
  t('绿的一族：草坪 / 苔藓 / 藤叶的饱和度都在 20%–50%（原先 60%–75%），色相是绿；草丛从根到梢没有一处近黑（明度不低于 0.3，原先根部 0.17）',()=>{
    const greens=[PAL.terrain.grassDark,PAL.terrain.grassDeep,PAL.terrain.grassLight,PAL.terrain.grassDry,PAL.terrain.moss,
      ...PAL.moss.palette,PAL.moss.plain,PAL.moss.face,...PAL.vine.leaves,PAL.vine.stem,PAL.vine.stemDark];
    for(const c of greens){
      const x=hsv(c);
      if(!(x.s>=0.2&&x.s<=0.5))throw new Error('饱和度该在 20%–50%：#'+c.toString(16)+' '+(100*x.s).toFixed(0)+'%');
    }
    for(const c of[...greens.filter(c=>c!==PAL.terrain.grassDry),PAL.mini.lip,PAL.mini.stem]){   /* 干草偏黄，不查色相 */
      const x=hsv(c);
      if(!(x.h>=80&&x.h<=140))throw new Error('该是绿（色相 80–140°）：#'+c.toString(16)+' '+x.h.toFixed(0)+'°');
    }
    for(const[,c]of[...PAL.blade.stops,...PAL.blade.dryStops,...PAL.mini.blade.stops]){
      if(hsv(hex(c)).v<0.3)throw new Error('草有一处近黑（明度低于 0.3）：'+c.slice(0,3).join(','));
    }
  });
  t('水映的天色就是画里那张天：三个时段各取画的顶、岛背后那一片、云海上面那一线；都不艳（三个通道最多差 70，原先老天穹的蓝差 105），从上到下一次比一次亮',()=>{
    const LEVELS=[0.02,0.48,0.8];
    for(const p of B.PERIODS){
      const ref=P.SKY_REFLECTION[p];
      eq(ref.length,3);
      ref.forEach((c,i)=>{
        eq([c>>16&255,c>>8&255,c&255],B.skyAt(B.SKY[p],LEVELS[i]));
        const rgb=[c>>16&255,c>>8&255,c&255];
        if(Math.max(...rgb)-Math.min(...rgb)>70)throw new Error(p+' 的天色太艳：#'+c.toString(16));
      });
      if(!(hsv(ref[0]).v<hsv(ref[1]).v&&hsv(ref[1]).v<hsv(ref[2]).v))throw new Error(p+'：天色该从上到下一次比一次亮');
    }
  });
  t('水自己的颜色是画里天空那个蓝灰（色相 185–225°，画里天空是 206°），河最深、塘其次、泉最浅；塘边那圈石头也是蓝灰，不是青的',()=>{
    const w=PAL.water;
    for(const c of[w.river,w.pond,w.spring]){
      const x=hsv(c);
      if(!(x.h>=185&&x.h<=225))throw new Error('水的色相该在天空的蓝灰一带：#'+c.toString(16)+' '+x.h.toFixed(0)+'°');
      if(x.s>0.55)throw new Error('水太艳：#'+c.toString(16));
    }
    if(!(hsv(w.river).v<hsv(w.pond).v&&hsv(w.pond).v<hsv(w.spring).v))throw new Error('该是河最深、泉最浅');
    for(const c of[...w.pondStones,...w.pondBase])if(hsv(c).h<170)throw new Error('塘边那圈石头该是蓝灰：#'+c.toString(16));
  });
}

console.log('[岛底的老根] 粗柱子由人定走向、中等根用空间填充长（2026-11-29）');
{
  const M=await import('../src/demo/roots-model.js');
  /* 拿一个圆锥面当壁面：岛沿半径 21.5、深 27，越往下越窄（同真岛底的比例）。project 是解析的精确反推 */
  const TAU=Math.PI*2,R0=21.5,D=27;
  const rad=t=>R0*(1-0.9*Math.pow(Math.min(1,Math.max(0,t)),1.2))+0.1,yy=t=>-D*(0.22*t+0.78*Math.pow(Math.max(0,t),1.8));
  const surf=(th,t)=>[Math.cos(th)*rad(t),yy(t),Math.sin(th)*rad(t)];
  const project=(uv,d)=>{
    const p=surf(uv[0],uv[1]),y=p[1]+d[1],z=p[2]+d[2],x=p[0]+d[0];
    if(y>yy(0.02)||y<yy(0.97))return null;
    let lo=0.02,hi=0.97;
    for(let k=0;k<30;k++){const m=(lo+hi)/2;if(yy(m)>y)lo=m;else hi=m;}
    return [Math.atan2(z,x),(lo+hi)/2];
  };
  const away=th=>Math.abs(((th-0.9+Math.PI)%TAU+TAU)%TAU-Math.PI);
  /* 跌水口底下不长；岩台那一圈（下半截三道）不长——同真岛上的 rootBlocked */
  const blocked=(th,t)=>(t<0.3&&away(th)<0.2)||Math.abs(t-0.6)<0.045||Math.abs(t-0.76)<0.045||Math.abs(t-0.9)<0.04;
  const line=(th0,t0,t1,sweep,n)=>{const a=[];for(let k=0;k<n;k++){const u=k/(n-1);a.push([th0+sweep*u,t0+(t1-t0)*u]);}return a;};
  const trunks=[
    {points:line(0.4,0.1,0.85,0.8,20),rMax:2,rMin:0.6},
    {points:line(3.0,0.1,0.7,0.6,16),rMax:1.8,rMin:0.5},
    {points:line(0.4+0.8*0.4,0.1+0.75*0.4,0.85,0.3,12),rMax:0.9,rMin:0.25,from:[0,8]}   /* 从第一条柱子的第 8 个点上分出来的岔枝 */
  ];
  const fine={attractors:120,influence:6,kill:1.6,step:0.5,downBias:0.4,rMax:0.4,rMin:0.1,seed:5,tMin:0.12,tMax:0.9,clearance:0.4,
    sources:[{th:0.4+0.8*3/19,t:0.1+0.75*3/19,from:[0,3]},{th:0.4+0.8*7/19,t:0.1+0.75*7/19,from:[0,7]},{th:0.4+0.8*11/19,t:0.1+0.75*11/19,from:[0,11]},
             {th:3.0+0.6*4/15,t:0.1+0.6*4/15,from:[1,4]},{th:3.0+0.6*9/15,t:0.1+0.6*9/15,from:[1,9]},{th:1.7,t:0.2},{th:4.6,t:0.2}]};
  const run=(f)=>M.growRootNet({surf,project,blocked,inertia:0.5,maxTurn:0.7,trunks,passes:[f||fine]});
  /* 柱子的让开圈：离任何柱子的轴不足 1.35·柱子半径 + clearance */
  const insideTrunk=(r,q)=>{const ND=r.nodes;for(let j=0;j<ND.p.length;j++){if(ND.pass[j]!==0)continue;const d=Math.hypot(ND.p[j][0]-q[0],ND.p[j][1]-q[1],ND.p[j][2]-q[2]);if(d<1.35*ND.r[j]+fine.clearance)return true;}return false;};
  const near=(a,b,e)=>Math.abs(a-b)<=(e||1e-9);
  const shape=r=>JSON.stringify([r.chains.map(c=>[c.pass,c.points.length,c.radii[0],c.radii[c.radii.length-1]]),r.nodes.r,r.stats.nodes,r.stats.iters]);
  t('可复现：同一份输入长出同一张网；换一个种子长出来的就不一样',()=>{
    const a=run(),b=run();
    if(shape(a)!==shape(b))throw new Error('两次长出来的不一样');
    const c=run(Object.assign({},fine,{seed:6}));
    if(shape(a)===shape(c))throw new Error('换了种子还是同一张网');
  });
  t('柱子：两条母枝、一条岔枝（有岔枝的那条母枝在分叉点断成两节，一共 4 节）；根头就是 rMax，到梢收到 rMin，一路只细不粗',()=>{
    const r=run(),ND=r.nodes,thick=r.chains.filter(c=>c.pass===0);
    if(thick.length!==4)throw new Error('柱子该是 4 节（母枝一 + 分叉的母枝二 + 岔枝），实际 '+thick.length);
    for(const c of thick){
      for(let i=1;i<c.radii.length;i++)if(c.radii[i]>c.radii[i-1]+1e-9)throw new Error('柱子有一段越往梢越粗');
    }
    const mains=thick.filter(c=>ND.parent[c.ids[0]]<0);
    if(mains.length!==2)throw new Error('根头该有 2 个');
    const heads=mains.map(c=>c.radii[0]).sort((a,b)=>b-a);
    if(!(near(heads[0],2)&&near(heads[1],1.8)))throw new Error('根头的半径该是 rMax：'+heads);
    /* 岔枝：一节的第二个点就是它自己的根头（半径 0.9）；它的第一个点是母枝上的分叉点 */
    const branch=thick.find(c=>near(c.radii[1],0.9));
    if(!branch)throw new Error('找不到岔枝');
    if(!near(branch.radii[0],branch.radii[1]))throw new Error('岔枝带上的分叉点该用岔枝自己的粗细（不然管子一个截面里从母枝那么粗收下来，是一个裹在母枝上的扁环）：'+branch.radii[0]);
    const fork=branch.ids[0],host=mains.find(c=>near(c.radii[0],2));
    if(host.ids[8]!==fork)throw new Error('岔枝该从母枝的第 8 个点上分出来');
    const rest=thick.find(c=>c!==branch&&c!==host&&c.ids[0]===fork);
    if(!rest||!near(rest.radii[0],host.radii[8]))throw new Error('分叉以后母枝接着往下那一节该从分叉点出来、粗细接得上');
    for(const c of thick){
      const tip=c.ids[c.ids.length-1],rr=c.radii[c.radii.length-1];
      if(!r.tips.includes(tip))continue;
      /* 梢的半径 = rMin + (rMax − rMin)·(1 / 这一条柱子的总份数)^1.3，比 rMin 略粗一点 */
      if(!trunks.some(tr=>rr>=tr.rMin-1e-9&&rr<=tr.rMin+0.1*(tr.rMax-tr.rMin)))throw new Error('柱子的梢该收到 rMin 上下，实际 '+rr);
    }
  });
  t('粗细级联（2026-11-30 按调研重做，Gao & Newberry 2025）：中等根的根头 = k × 柱子上那一点的粗细（k 0.42、每根 ±15%），从出发点到梢只细不粗；它自己分叉处各支的 r^α 加起来不超过上游的 r^α；每一根中等根都从给定的出发点上长出来',()=>{
    const r=run(),ND=r.nodes,a=r.alpha,k=fine.k||0.42;
    if(!near(a,2.2))throw new Error('粗细的指数该是 2.2，实际 '+a);
    for(const c of r.chains.filter(c=>c.pass===1)){
      for(let i=1;i<c.radii.length;i++)if(c.radii[i]>c.radii[i-1]+1e-9)throw new Error('中等根有一段越往梢越粗');
      const p0=ND.parent[c.ids[0]];
      if(!(p0<0||ND.pass[p0]===0))continue;                       /* 从别的中等根上分出来的不查出发点 */
      const q=ND.uv[c.ids[0]],hit=fine.sources.some(s=>near(s.t,q[1],1e-9)&&near(((s.th-q[0])%TAU+TAU)%TAU,0,1e-6));
      if(!hit)throw new Error('有一根中等根不是从给定的出发点长出来的：'+q);
      if(p0>=0){                                                   /* 从柱子身上长出来的：根头 = k × 柱子上那一点 */
        const ratio=ND.r[c.ids[0]]/ND.r[p0];
        if(!(ratio>=k*0.85-1e-9&&ratio<=k*1.15+1e-9))throw new Error('中等根的根头该是柱子那一点的 '+k+' 倍（±15%），实际 '+ratio.toFixed(3));
      }
    }
    /* 分叉处守恒：各支的 r^α 加起来不超过上游的 r^α（差一个梢） */
    let forks=0;
    for(let i=0;i<ND.p.length;i++){
      if(ND.pass[i]!==1)continue;
      let sum=0,n=0;
      for(let j=0;j<ND.p.length;j++)if(ND.parent[j]===i&&ND.pass[j]===1){sum+=Math.pow(ND.r[j],a);n++;}
      if(n<2||ND.r[i]<fine.rMin*1.5)continue;                    /* 到了最细的下限（rMin）就不再收细，那一处不守恒是有意的 */
      forks++;
      if(sum>Math.pow(ND.r[i],a)+1e-9)throw new Error('中等根分叉处下游的面积超过了上游：'+sum.toFixed(4)+' > '+Math.pow(ND.r[i],a).toFixed(4));
    }
    if(!forks)throw new Error('中等根一次都没分叉，守恒没查到');
    if(!r.chains.some(c=>c.pass===1&&c.points.length>=5))throw new Error('该至少有一根够长的中等根（5 个点以上）');
  });
  t('柱子分叉处守恒（2026-11-30 按调研重做）：岔枝 = 0.55 × 母枝在分叉点的粗细，母枝过了分叉点只细掉一成多（原先按点数掉四成），再一路缓缓收到梢',()=>{
    const trunks2=[{points:line(0.4,0.1,0.85,0.8,20),rMax:2,rMin:0.6},{points:line(0.4+0.8*0.4,0.1+0.75*0.4,0.85,0.3,12),k:0.55,rMin:0.2,from:[0,8]}];
    const r=M.growRootNet({surf,project,blocked,inertia:0.5,maxTurn:0.7,trunks:trunks2,passes:[Object.assign({},fine,{attractors:20,sources:[]})]}),ND=r.nodes,a=r.alpha;
    const thick=r.chains.filter(c=>c.pass===0),host=thick.find(c=>ND.parent[c.ids[0]]<0),rest=thick.find(c=>c!==host&&c.ids[0]===host.ids[8]&&c.ids[1]===host.ids[8]+1),branch=thick.find(c=>c!==host&&c!==rest);
    if(!host||!branch||!rest||host.ids.length!==9||rest.ids[0]!==host.ids[8])throw new Error('柱子该是 3 节：母枝到分叉点、分叉以后的、岔枝');
    if(!near(host.radii[0],2))throw new Error('根头该是 rMax：'+host.radii[0]);
    /* 不带岔枝时母枝在分叉点上的粗细：面积从 2^α 按长度的份数线性收到 0.6^α */
    const x=8/19,plain=Math.pow(Math.pow(0.6,a)+(Math.pow(2,a)-Math.pow(0.6,a))*(1-x),1/a);
    if(!near(branch.radii[1],0.55*plain,1e-9))throw new Error('岔枝的根头该是 0.55 × 母枝在分叉点上的粗细（'+plain.toFixed(3)+'），实际 '+branch.radii[1]);
    if(!near(branch.radii[branch.radii.length-1],0.2,1e-9))throw new Error('岔枝的梢该是 rMin：'+branch.radii[branch.radii.length-1]);
    if(!near(rest.radii[0],host.radii[8]))throw new Error('分叉以后母枝接着往下那一节该从分叉点出来、粗细接得上');
    const step=rest.radii[1]/host.radii[8];
    if(!(step>0.8&&step<0.93))throw new Error('母枝过了分叉点该只细掉一成多（0.8–0.93），实际 '+step.toFixed(3));
    for(const c of [host,rest,branch])for(let i=1;i<c.radii.length;i++)if(c.radii[i]>c.radii[i-1]+1e-9)throw new Error('柱子有一段越往梢越粗');
    if(!near(rest.radii[rest.radii.length-1],0.6,1e-9))throw new Error('母枝的梢该是 rMin：'+rest.radii[rest.radii.length-1]);
  });
  t('都贴着壁面长：每个节点就是它壁面坐标上的那个点；中等根不往上长、不进跌水口和岩台那一圈',()=>{
    const r=run(),ND=r.nodes;
    for(let i=0;i<ND.p.length;i++){
      const q=surf(ND.uv[i][0],ND.uv[i][1]);
      if(!near(q[0],ND.p[i][0],1e-9)||!near(q[1],ND.p[i][1],1e-9)||!near(q[2],ND.p[i][2],1e-9))throw new Error('节点 '+i+' 不在壁面上');
      if(ND.pass[i]>0&&blocked(ND.uv[i][0],ND.uv[i][1]))throw new Error('中等根长进了跌水口或岩台那一圈：'+ND.uv[i]);
    }
    for(const c of r.chains){
      if(c.pass===0)continue;
      for(let i=1;i<c.points.length;i++){
        if(ND.parent[c.ids[i]]!==c.ids[i-1])continue;            /* 跳过分叉处重复的前一点 */
        if(c.points[i][1]>c.points[i-1][1]+0.3*fine.step+1e-9)throw new Error('中等根往上长了');
      }
    }
  });
  t('每个节点都在某一节里、只在一节里（分叉点除外）；梢是各节的结尾',()=>{
    const r=run(),ND=r.nodes,seen=new Map();
    for(const c of r.chains)for(const id of c.ids)seen.set(id,(seen.get(id)||0)+1);
    for(let i=0;i<ND.p.length;i++)if(!seen.has(i))throw new Error('节点 '+i+' 不在任何一节里');
    const dup=[...seen.entries()].filter(([,k])=>k>1).map(([id])=>id);
    for(const id of dup){                                        /* 重复的只能是分叉点：至少有两个同一遍的下游 */
      let kids=0;for(let j=0;j<ND.parent.length;j++)if(ND.parent[j]===id&&ND.pass[j]===ND.pass[id])kids++;
      if(kids<2)throw new Error('节点 '+id+' 重复出现却不是分叉点');
    }
    const ends=new Set(r.chains.map(c=>c.ids[c.ids.length-1]));
    for(const id of r.tips)if(!ends.has(id))throw new Error('梢 '+id+' 不是任何一节的结尾');
    for(const id of ends){                                       /* 一节的结尾：有同一遍的下游（分叉点）就不是梢，没有就是 */
      let kids=0;for(let j=0;j<ND.parent.length;j++)if(ND.parent[j]===id&&ND.pass[j]===ND.pass[id])kids++;
      if((kids===0)!==r.tips.includes(id))throw new Error('一节的结尾 '+id+' 是不是梢搞错了（同一遍的下游 '+kids+' 个）');
    }
  });
  t('中等根不钻进柱子（2026-11-30 修穿模）：长在让开圈外的，下一步不落进圈里；圈里的只有从柱子身上出发、正在往外走的那几截',()=>{
    const r=run(),ND=r.nodes;
    for(const c of r.chains){
      if(c.pass===0)continue;
      for(let i=1;i<c.points.length;i++){
        if(ND.parent[c.ids[i]]!==c.ids[i-1])continue;
        if(!insideTrunk(r,c.points[i-1])&&insideTrunk(r,c.points[i]))throw new Error('中等根从圈外钻进了柱子的让开圈：'+ND.uv[c.ids[i]]);
      }
    }
    for(let i=0;i<ND.p.length;i++){
      if(ND.pass[i]===0||!insideTrunk(r,ND.p[i]))continue;
      const p0=ND.parent[i];
      if(p0>=0&&ND.pass[p0]===0)continue;                     /* 从柱子身上出发的 */
      if(p0>=0&&insideTrunk(r,ND.p[p0]))continue;             /* 还在往外走的 */
      throw new Error('有一截中等根凭空出现在柱子的让开圈里：'+ND.uv[i]);
    }
  });
  t('每一步最多转 maxTurn：够着下一个吸引点要掉头的话分几步转，不是一折（2026-11-30）',()=>{
    const r=run(),ND=r.nodes;
    for(const c of r.chains){
      if(c.pass===0)continue;
      for(let i=2;i<c.points.length;i++){
        if(ND.parent[c.ids[i-1]]!==c.ids[i-2]||ND.parent[c.ids[i]]!==c.ids[i-1])continue;
        const a=c.points[i-1],b=c.points[i-2],d=c.points[i];
        const u=[a[0]-b[0],a[1]-b[1],a[2]-b[2]],v=[d[0]-a[0],d[1]-a[1],d[2]-a[2]];
        const lu=Math.hypot(...u)||1,lv=Math.hypot(...v)||1,cos=Math.max(-1,Math.min(1,(u[0]*v[0]+u[1]*v[1]+u[2]*v[2])/(lu*lv)));
        if(Math.acos(cos)>0.7+1e-6)throw new Error('转角超过了 maxTurn：'+(Math.acos(cos)*180/Math.PI).toFixed(0)+'°');
      }
    }
  });
  t('不空转：够不着的吸引点留着就停了（轮数远不到上限、最后一轮一截都没长），整个长完不到一秒',()=>{
    const t0=Date.now(),r=run(),ms=Date.now()-t0,last=r.stats.trace[r.stats.trace.length-1];
    if(r.stats.iters>=900)throw new Error('长到了轮数上限：'+r.stats.iters);
    if(!(last[1]===0||last[0]===0))throw new Error('最后一轮还在长：'+last);
    if(ms>1500)throw new Error('长完花了 '+ms+' 毫秒');
    if(r.stats.eaten<40)throw new Error('吃掉的吸引点太少（'+r.stats.eaten+'）：根没怎么长');
  });
}

/* ── 周期清算与超时（模块 14，R125–R134，2026-12-01）──
   今天默认钉在 2026-11-01（见文件头）；本段各用例自带"今天"，用完复位。 */
console.log('[settle] 周期清算与超时：三类超时 / 重新分配守卫 / 原分配保留 / 历史页');
const CL='2026-11-01';
function withClock(iso,fn){setClock(iso);try{return fn()}finally{setClock(CL)}}
const throwRe=(re,f)=>{let e=null;try{f()}catch(x){e=x}if(!e||!re.test(e.message))throw new Error('未按预期拦截：'+(e&&e.message))};
const ids=list=>list.map(x=>x.id).sort((a,b)=>a-b);
const titles=list=>list.map(x=>x.title).sort();
t('setClock：钉死"今天"，today() 按钉的日取月 / 周（周按周三归属）',()=>withClock('2027-01-01',()=>{
  eq(CAL.today(),{m:'2026-12',w:'2026-12-30',d:'2027-01-01'});              /* 1 月 1 日属于 12 月的 W5 */
}));
t('overdueLevels：日 / 周 / 月三级与叠加；完成、放弃、挂起、终态不参与（R128，14 号 §十 例 1–5）',()=>withClock('2026-12-01',()=>{
  const r=makeTopTree('S',['A','B','C','D','E','F','G','H']).root;
  const [A,B,C,D,E,F,N,H]=r.children;
  A.assignM='2026-12';A.assignW='2026-12-02';A.assignD='2026-11-30';        /* 本周的周一：日超时 */
  B.assignM='2026-11';B.assignW='2026-11-25';                               /* 11 月 W4 只排到周：周超时 + 月超时 */
  C.assignM='2026-11';                                                      /* 只配了 11 月：月超时 */
  D.assignM='2026-12';D.assignW='2026-12-09';D.assignD='2026-12-07';         /* 未来周 */
  E.assignM='2026-12';E.assignW='2026-12-30';E.assignD='2026-12-31';         /* 12 月 W5：要到 2027-01-03 才清算 */
  F.assignM='2026-12';F.assignW='2026-12-02';F.assignD='2026-11-30';F.makeup='2026-12-03';  /* 补点在未来 */
  N.assignM='2026-12';N.assignW='2026-12-02';N.assignD='2026-11-30';N.progress=1;
  H.assignM='2026-11';H.assignW='2026-11-11';
  eq(G.overdueLevels(A),['d']);eq(G.overdueLevels(B),['w','m']);eq(G.overdueLevels(C),['m']);
  eq(G.overdueLevels(D),[]);eq(G.overdueLevels(E),[]);eq(G.overdueLevels(F),[]);eq(G.overdueLevels(N),[]);
  eq(G.overdueLevels(H),['w','m']);
  eq(G.overdueLabel(['d','w','m']),'日超时·周超时·月超时');
  withClock('2026-11-30',()=>eq(G.overdueLevels(A),[]));                     /* 11-30 当天：还没过期 */
  withClock('2027-01-01',()=>eq(G.overdueLevels(E),['d']));                  /* 例 5：1 月 1 日起日超时，周与月未过期 */
  withClock('2027-01-03',()=>eq(G.overdueLevels(E),['d','w','m']));          /* 1 月 3 日 05:00：周清算与月清算同时发生 */
  const s=r.children[2];s.suspendedAt=1;eq(G.overdueLevels(s),[]);s.suspendedAt=null;  /* C */
  r.closed={kind:'abandoned',at:1};eq(G.overdueLevels(C),[]);r.closed=null;
  A.abandoned=true;eq(G.overdueLevels(A),[]);
}));
t('derive / berryState：周超时、月超时也计入 overdue 桶、红果与 redCount（原来只算日级）',()=>withClock('2026-12-01',()=>{
  const r=makeTopTree('S2',['w','m','ok']).root;const [W,M,OK]=r.children;
  W.assignM='2026-11';W.assignW='2026-11-25';M.assignM='2026-11';
  OK.assignM='2026-12';OK.assignW='2026-12-09';
  derive(r);
  eq(r.buckets,{done:0,overdue:4,assigned:2,floating:0});eq(r.redCount,2);eq(r.agg,'overdue');
  eq([W,M,OK].map(x=>TL.berryState(x,'2026-12-01')),['overdue','overdue','dayless']);
  withClock('2026-11-20',()=>{derive(r);eq(r.buckets,{done:0,overdue:0,assigned:6,floating:0})});
}));
t('derive：已完成且周期已过的叶子不计超时——redCount 与单卡判定 overdueLevels、overdue 桶同一个口径（2026-12-06 修）',()=>withClock('2026-12-06',()=>{
  /* 用户：「实用功能优化有 17 个超时，但是实际上都完成了」——那 17 张都排在 12-02 那周的 12-04、都做完了。
     12-01 换成三级超时的核心 staleLevels 时这里漏了「未完成」：staleLevels 按约定不看完成态（由调用方判），
     另一个调用方 governance.overdueLevels 自己判了，derive 没判——已完成的叶子一张算一次超时 */
  const r=makeTopTree('S2b',['done','late','ok']).root;const [DONE,LATE,OK]=r.children;
  DONE.assignW='2026-12-02';DONE.assignD='2026-12-04';DONE.progress=1;
  LATE.assignW='2026-12-02';LATE.assignD='2026-12-04';
  OK.assignW='2026-12-09';
  derive(r);
  eq([DONE,LATE,OK].map(x=>x.redCount),[0,1,0]);eq(r.redCount,1);
  eq([DONE,LATE,OK].map(x=>G.overdueLevels(x).length>0?1:0),[0,1,0]);   /* 与单卡判定逐张一致 */
  eq(r.buckets,{done:2,overdue:2,assigned:2,floating:0});
}));
t('leafPile：不再豁免探针，纳入月超时（R128）；本周内的日落走落果，不进落叶堆',()=>withClock('2026-12-01',()=>{
  const r=makeTopTree('S3',['p','m','w','td']).root;const [p,m,w,td]=r.children;
  p.kind='probe';p.probe={question:'q',stopCond:'s'};p.assignM='2026-11';p.assignW='2026-11-25';
  m.assignM='2026-11';
  w.assignM='2026-11';w.assignW='2026-11-25';w.assignD='2026-11-27';
  td.assignM='2026-12';td.assignW='2026-12-02';td.assignD='2026-11-30';
  eq(ids(leafPile([r],[],'2026-11-29','2026-12-01')),ids([p,m,w]));
  eq(ids(fallenFruits([r],[],'2026-12-02','2026-12-01')),[td.id]);
  /* 没有任何分配的临时任务不属于任何周期：不进落叶堆 */
  eq(leafPile([],[{id:9001,progress:0}],'2026-11-29','2026-12-01'),[]);
}));
t('R127：已完成的任务块不可重新分配——原语一律拒绝且文档不变；未完成的照常可改排',()=>withClock('2026-12-01',()=>{
  const r=makeTopTree('S4',['d1','d2']).root;data.root=r;const [a,b]=r.children;
  a.assignM='2026-12';a.assignW='2026-12-02';a.progress=1;
  b.assignM='2026-12';b.assignW='2026-12-02';
  const before=JSON.stringify(P.serializeTree(r));
  throwRe(/R127/,()=>assignPeriod(a,'w','2026-12-09'));
  throwRe(/R127/,()=>updateTask(a,{assignD:'2026-12-03'}));
  throwRe(/R127/,()=>bulkMakeup([a],'2026-12-03'));
  throwRe(/R127/,()=>Mut.unassignPeriod(a,'w'));
  eq(JSON.stringify(P.serializeTree(r)),before);
  eq(Mut.reassignSubtree(r,'w','2026-12-09'),{moved:1});      /* 批量：已完成的跳过，只带走未完成的 */
  eq([a.assignW,b.assignW],['2026-12-02','2026-12-09']);
}));
t('R129：只能排进未过期的周期——过去的日 / 周 / 月都拒绝；今天、本周、本月可以',()=>withClock('2026-12-01',()=>{
  const r=makeTopTree('S5',['x']).root;data.root=r;const x=r.children[0];
  throwRe(/R129/,()=>assignPeriod(x,'d','2026-11-30'));
  throwRe(/R129/,()=>assignPeriod(x,'w','2026-11-25'));
  throwRe(/R129/,()=>assignPeriod(x,'m','2026-11'));
  throwRe(/R129/,()=>updateTask(x,{makeup:'2026-11-30'}));
  throwRe(/R129/,()=>Mut.reassignSubtree(r,'w','2026-11-25'));
  eq([x.assignM,x.assignW,x.assignD],[undefined,undefined,undefined]);
  assignPeriod(x,'d','2026-12-01');eq([x.assignM,x.assignW,x.assignD],['2026-12','2026-12-02','2026-12-01']);
}));
t('R130 / R134：改周清日、改月清周与日；改排超时块前冻结原分配（只冻一次）；未超时改排不产生 orig；补点不产生 orig',()=>withClock('2026-12-01',()=>{
  const r=makeTopTree('S6',['a','b']).root;data.root=r;const [a,b]=r.children;
  a.assignM='2026-11';a.assignW='2026-11-25';a.assignD='2026-11-25';        /* 11 月 W4：周超时 + 月超时 */
  b.assignM='2026-12';b.assignW='2026-12-02';b.assignD='2026-11-30';         /* 本周：日超时 */
  eq(G.overdueLevels(a),['d','w','m']);
  assignPeriod(a,'w','2026-12-09');
  eq(a.orig,{m:'2026-11',w:'2026-11-25',d:'2026-11-25',at:a.orig.at});
  eq([a.assignM,a.assignW,a.assignD,a.makeup],['2026-12','2026-12-09',null,null]);
  eq(G.overdueLevels(a),[]);
  eq(origTimeline(a),{day:'2026-11-25',week:'2026-11-25',month:'2026-11'});
  const at0=a.orig.at;
  assignPeriod(a,'w','2026-12-16');
  eq([a.orig.at,origTimeline(a).week],[at0,'2026-11-25']);                   /* 再改一次：原分配不变 */
  undo();let a2=r.children[0];eq(a2.assignW,'2026-12-09');                    /* 撤销后节点对象会换新，重新取 */
  undo();a2=r.children[0];eq([a2.assignW,a2.assignD,a2.orig],['2026-11-25','2026-11-25',undefined]);   /* 撤销还原"无 orig" */
  redo();a2=r.children[0];eq(a2.orig.m,'2026-11');
  const back=P.deserializeTree(P.serializeTree(r));eq(back.children[0].orig.m,'2026-11');   /* 入档往返 */
  /* 本周的日超时：补点即可（R17 原排期不动），不产生 orig */
  const b2=r.children[1];
  updateTask(b2,{makeup:'2026-12-03'});
  eq([b2.orig,b2.assignD,effTimeline(b2).day,G.overdueLevels(b2).length],[undefined,'2026-11-30','2026-12-03',0]);
  /* 未超时的块：改周 → 日重置、不产生 orig；同周改排 → 日保留；改月 → 周与日重置 */
  const c=addSubtask(r,{title:'c',hours:2});
  c.assignM='2026-12';c.assignW='2026-12-09';c.assignD='2026-12-10';
  assignPeriod(c,'d','2026-12-10');assignPeriod(c,'w','2026-12-09');eq([c.assignD,c.orig],['2026-12-10',undefined]);   /* 同周：日保留 */
  assignPeriod(c,'w','2026-12-09');eq(c.assignD,'2026-12-10');                /* 本来就在这一周：什么都不清 */
  assignPeriod(c,'w','2026-12-16');eq([c.assignW,c.assignD],['2026-12-16',null]);   /* 换了周：日作废 */
  updateTask(c,{assignD:'2026-12-17'});updateTask(c,{assignM:'2027-01'});eq([c.assignM,c.assignW,c.assignD],['2027-01',null,null]);
  eq(c.orig,undefined);
}));
t('R130 批量 reassignSubtree：未完成的跟随并重置，已完成 / 已在目标周期 / 已放弃的不动，一步撤销；filter 传页面策略',()=>withClock('2026-12-01',()=>{
  const r=makeTopTree('S7',['br']).root;data.root=r;const br=r.children[0];
  const done=addSubtask(br,{title:'done',hours:1});done.assignM='2026-11';done.assignW='2026-11-18';done.assignD='2026-11-05';done.progress=1;
  const od=addSubtask(br,{title:'od',hours:1});od.assignM='2026-11';od.assignW='2026-11-25';od.assignD='2026-11-26';
  const same=addSubtask(br,{title:'same',hours:1});same.assignM='2026-12';same.assignW='2026-12-09';
  const ab=addSubtask(br,{title:'ab',hours:1});ab.assignM='2026-11';ab.abandoned=true;
  eq(Mut.reassignSubtree(br,'w','2026-12-09',{filter:l=>l.title==='nobody'}),{moved:0});
  eq(Mut.reassignSubtree(br,'w','2026-12-09'),{moved:1});
  eq([od.assignM,od.assignW,od.assignD],['2026-12','2026-12-09',null]);
  eq(origTimeline(od),{day:'2026-11-26',week:'2026-11-25',month:'2026-11'});
  eq([done.assignW,done.assignD],['2026-11-18','2026-11-05']);
  eq([same.assignW,same.assignM,ab.assignM,ab.abandoned],['2026-12-09','2026-12','2026-11',true]);
  undo();const br2=r.children[0],od2=br2.children.find(x=>x.title==='od');       /* 撤销后重新取节点 */
  eq([od2.assignW,od2.assignD,od2.orig],['2026-11-25','2026-11-26',undefined]);
  /* 改月：周与日一起重置 */
  eq(Mut.reassignSubtree(br2,'m','2026-12'),{moved:1});
  const od3=br2.children.find(x=>x.title==='od');
  eq([od3.assignM,od3.assignW,od3.assignD],['2026-12',null,null]);
}));
t('effTimeline 一致性（R130 的前提）：自身落了周就不继承别的周的祖先日；自身配了月就不继承别的月的祖先周',()=>{
  const r=makeTopTree('S8',['p']).root;data.root=r;const p=r.children[0];
  p.assignM='2026-12';p.assignW='2026-12-02';p.assignD='2026-12-01';
  const c=addSubtask(p,{title:'c',hours:1});
  eq([effTimeline(c).day,effTimeline(c).week],['2026-12-01','2026-12-02']);    /* 同周的祖先日照常继承 */
  c.assignW='2026-12-09';
  eq(effTimeline(c),{day:null,week:'2026-12-09',month:'2026-12',daySource:null,weekSource:'assignW',monthSource:'assignM'});
  c.assignM='2027-01';c.assignW=null;
  eq([effTimeline(c).week,effTimeline(c).month],[null,'2027-01']);
});
t('R131 / R133：历史月按原分配存放原任务（含已完成、含已改排走）；账单纯派生；有记录的月份清单',()=>withClock('2026-12-01',()=>{
  const r=makeTopTree('S9',['br']).root;data.root=r;const br=r.children[0];
  const done=addSubtask(br,{title:'done',hours:1});done.assignM='2026-11';done.assignW='2026-11-18';done.progress=1;
  const here=addSubtask(br,{title:'here',hours:1});here.assignM='2026-11';here.assignW='2026-11-25';
  const moved=addSubtask(br,{title:'moved',hours:1});moved.assignM='2026-11';moved.assignW='2026-11-25';moved.assignD='2026-11-26';
  const dec=addSubtask(br,{title:'dec',hours:1});dec.assignM='2026-12';dec.assignW='2026-12-09';
  assignPeriod(moved,'w','2026-12-09');                                      /* 11 月的块改排到 12 月 */
  eq(titles(monthPlanTree(r,'2026-12')[0].cards),['dec','moved']);            /* 当前月页按当前分配 */
  eq(titles(monthPlanTree(r,'2026-11')[0].cards),['done','here']);            /* 当前口径：11 月只剩没改排走的 */
  eq(titles(monthPlanTree(r,'2026-11',{history:true})[0].cards),['done','here','moved']);   /* 历史页：原任务都在 */
  eq(monthsWithData([r]),['2026-12','2026-11']);
  eq(periodStatement([r],'m','2026-11'),{total:3,done:1,here:1,moved:1,abandoned:0,out:0});
  eq(periodStatement([r],'w','2026-11-18'),{total:1,done:1,here:0,moved:0,abandoned:0,out:0});
  eq(periodStatement([r],'d','2026-11-26'),{total:1,done:0,here:0,moved:1,abandoned:0,out:0});
}));
t('R28：撤回边界与清算同界（05:00）——今天完成的可撤，昨天的不行',()=>{
  const D=(mo,d,h)=>new Date(2026,mo-1,d,h).getTime();
  const night=D(12,2,2);                         /* 12-02 02:00：按 5 点分界仍是 12-01 这一天 */
  eq([canWithdraw(D(12,1,23),night),canWithdraw(D(11,30,23),night)],[true,false]);
  eq([canWithdraw(D(12,1,23),D(12,2,6)),canWithdraw(null,D(12,2,6))],[false,false]);   /* 过了 5 点：昨天的不行 */
});
t('orig 形状校验：月 / 周 / 日键合法才通过；入档字段进快照',()=>{
  const doc=orig=>({schema:3,domains:[{id:1,name:'d',trees:[1]}],active:{id:1},
    trees:[{id:1,title:'t',children:[{id:2,title:'a',orig}]}],island:{treeSlots:[]}});
  eq(validateDocDeep(doc({m:'2026-11',w:'2026-11-25',d:null,at:1})),[]);
  if(!validateDocDeep(doc({m:'202611',w:'2026-11-25',d:null,at:1})).some(s=>/orig\.m/.test(s)))throw new Error('坏月键未报');
  const sink={id:7,title:'k',leaf:true,hours:1,children:[],orig:{m:'2026-11',w:null,d:null,at:3}};
  eq(reviveNode(snapNode(sink)).orig,{m:'2026-11',w:null,d:null,at:3});
});
t('collectDayLeaves：只收未完成 / 有工时 / 未在目标日 / 算数的排期叶；探针包内的 Wood 跟随',()=>{
  const dk='2026-12-07';
  const suspended={id:9,title:'s',suspendedAt:1,children:[{id:10,title:'x',hours:2,children:[]}]};
  suspended.children[0].parent=suspended;
  const root={id:1,title:'r',children:[
    {id:2,title:'a',hours:2,children:[]},
    {id:3,title:'b',hours:0,children:[]},                 /* 无工时：落日前必须有工时 */
    {id:4,title:'c',hours:2,progress:1,children:[]},      /* 已完成：R127 */
    {id:5,title:'p',kind:'probe',hours:2,children:[{id:6,title:'w',hours:0,children:[]}]},
    {id:7,title:'d',hours:2,assignD:dk,children:[]},      /* 已在目标日：不重复收 */
    {id:8,title:'e',hours:2,abandoned:true,children:[]},  /* 放弃：不算数 */
    suspended
  ]};
  eq(collectDayLeaves([root],dk).map(x=>x.id),[2,5,6]);
});
/* ── 跨树落日（2026-12-04）：撤销快照按「被改的树」拍 ──
   周页画的是全部活树。此前快照一律拍当前树：别的树的卡被当时「只认当前树」的守卫拦下，
   没有树守卫的原语则撤销回退不到它、还会白拍一份当前树。现在快照拍被改的那棵树，回放时原树原地还原、不切树。
   2026-12-06（月度页所有任务平级）：治理 / 结构原语也放开到任何一棵活树（mutations.assertInLiveTree）。 */
console.log('[写原语] 跨树落日（2026-12-04）：快照按「被改的树」拍，回放不切树');
{
  const {setWorldApi}=await import('../src/world-api.js');
  const {createUndoStack}=await import('../src/rules.js');
  const mk=function(name,leaves){return makeTopTree(name,leaves).root};   /* 叶子自带 2h */
  /* 两棵活树的世界；记下切树次数（原地还原的一步不该切树）。用完还原成"没有注入世界数据" */
  function withWorld(trees,fn){
    const st={switches:0};
    setWorldApi({
      getTrees:function(){return trees},
      activateTreeById:function(id){if(!trees.some(function(t){return t.id===id}))return false;st.switches++;return true}});
    try{return fn(st)}finally{setWorldApi({getTrees:function(){return []},activateTreeById:function(){return false}})}
  }
  /* 整棵树比快照。树根上的 goalVersions / events 略去：撤销后 applySnap 总会把它们补成空数组（既有行为），不算差异 */
  const J=x=>JSON.stringify(x);
  const snapJ=function(r){const s=snapNode(r);delete s.goalVersions;delete s.events;return J(s)};
  t('周页把别的树的卡拖到日泡泡：写进那棵树、当前树不动；一步撤销原树原地还原、不切树；重做再落回去',()=>{
    const A=mk('A',['a1','a2']),B=mk('B',['b1','b2']);
    data.root=A;                                           /* 当前树是 A，卡在 B 里 */
    withWorld([A,B],function(st){
      const a0=snapJ(A),b0=snapJ(B);
      eq(Mut.reassignListToDay([B.children[0]],'2026-11-06'),{moved:1,makeup:0});
      eq(B.children[0].assignD,'2026-11-06');
      eq(snapJ(A),a0);                                     /* 当前树分毫未动 */
      eq(undo(),true);
      eq([data.root===A,st.switches],[true,0]);           /* 没有被切到 B */
      eq(snapJ(B),b0);                                     /* B 原地还原 */
      eq(redo(),true);
      eq(st.switches,0);
      eq(B.children[0].assignD,'2026-11-06');              /* 重做也落回 B */
      eq(snapJ(A),a0);
    });
  });
  t('没有树守卫的原语（改排 / 解除排期 / 改名）改到别的树：快照拍的是那棵树，撤销回得到（此前拍的是当前树）',()=>{
    const A=mk('A2',['a']),B=mk('B2',['b']);
    data.root=A;
    withWorld([A,B],function(st){
      const nb=function(){return B.children[0]};           /* 撤销后节点对象换新，每次重新取 */
      assignPeriod(nb(),'w','2026-11-04');
      eq([nb().assignW,nb().assignM],['2026-11-04','2026-11']);
      eq(undo(),true);eq([nb().assignW,nb().assignM],[undefined,undefined]);
      eq(redo(),true);eq(nb().assignW,'2026-11-04');
      Mut.unassignPeriod(nb(),'w');
      eq(nb().assignW,null);
      eq(undo(),true);eq(nb().assignW,'2026-11-04');
      renameNode(nb(),'b2');
      eq(undo(),true);eq(nb().title,'b');
      eq([st.switches,data.root===A],[0,true]);           /* 全程没切树 */
    });
  });
  t('一批里混着两棵树的卡：整批拒绝，两棵树都不动',()=>{
    const A=mk('A3',['a']),B=mk('B3',['b']);
    data.root=A;
    withWorld([A,B],function(){
      const a0=snapJ(A),b0=snapJ(B);
      throwRe(/同一棵树/,()=>Mut.reassignListToDay([A.children[0],B.children[0]],'2026-11-06'));
      throwRe(/同一棵树/,()=>Mut.reassignList([A.children[0],B.children[0]],'w','2026-11-04'));
      eq([snapJ(A),snapJ(B)],[a0,b0]);
    });
  });
  t('治理原语对别的活树开放（2026-12-06 平级）：定型 / 外部等待 / 挂起 / 放弃原因都写进那棵树；一步撤销原树原地还原、事件流一并回退、不切树',()=>{
    const A=mk('A4',['a']),B=mk('B4',['b']);
    data.root=A;
    withWorld([A,B],function(st){
      const a0=snapJ(A),b0=snapJ(B),ev0=JSON.stringify(B.events||[]);
      const nb=function(){return B.children[0]};
      Mut.setGov(nb(),{type:'T1',goal:[1,0,0],method:[0,0,0]});              /* 原先在这里报「只作用于当前树」 */
      eq([nb().gov.type,(B.events||[]).map(function(e){return e.type}).join()],['T1','retype']);
      eq((A.events||[]).length,0);                      /* 事件记在节点所在的树，不记到当前树 */
      eq(snapJ(A),a0);                                  /* 当前树分毫未动 */
      eq(undo(),true);
      eq([nb().gov,st.switches,data.root===A,JSON.stringify(B.events||[])],[undefined,0,true,ev0]);
      eq(snapJ(B),b0);
      eq(redo(),true);
      eq([nb().gov.type,st.switches],['T1',0]);
      Mut.toggleExtWait(nb(),true,'2026-11-20');eq([nb().extWait,nb().extWaitDue],[true,'2026-11-20']);
      Mut.setSuspended(nb(),true);eq(typeof nb().suspendedAt,'number');
      Mut.setCloseNote(nb(),'先放一放');eq(nb().closeNote,'先放一放');
      Mut.toggleExtWait(nb(),false);eq(nb().extWait,undefined);
      eq([nb().closeNote,snapJ(A)],[ '先放一放',a0]);
      eq([undo(),undo(),undo()], [true,true,true]);     /* 撤销三步：关掉外部等待 → 放弃原因 → 挂起 */
      eq([nb().extWait,nb().suspendedAt,nb().closeNote,nb().gov.type],[true,undefined,undefined,'T1']);
      eq([undo(),undo()], [true,true]);                 /* 打开外部等待 → 定型 */
      eq([nb().extWait,nb().gov,st.switches],[undefined,undefined,0]);
      eq(snapJ(B),b0);                                  /* 整棵树回到操作前 */
      eq([redo(),redo(),redo(),redo(),redo()], [true,true,true,true,true]);
      eq([nb().gov.type,nb().extWait,nb().suspendedAt!=null,nb().closeNote],['T1',undefined,true,'先放一放']);
    });
  });
  t('别的树上终点 / 撤销终点：写进那棵树，事件记在那棵树的根上；当前树没有事件',()=>{
    const A=mk('A8',['a']),B=mk('B8',['b']);
    data.root=A;
    withWorld([A,B],function(st){
      const nb=function(){return B.children[0]};
      Mut.closeBranch(nb(),{kind:'satisfied'});
      eq([nb().closed.kind,(B.events||[]).map(function(e){return e.type}).join(),(A.events||[]).length],['satisfied','close',0]);
      eq(undo(),true);eq([nb().closed,st.switches],[undefined,0]);
      eq((B.events||[]).length,0);
      eq(redo(),true);eq(nb().closed.kind,'satisfied');
      Mut.reopenBranch(nb());eq(nb().closed,null);
      eq(undo(),true);eq(nb().closed.kind,'satisfied');
    });
  });
  t('依赖：别的树的卡只能依赖它自己那棵树里的任务（R69 限同树）；同树的依赖边写进那棵树、一步撤销',()=>{
    const A=mk('A9',['a1','a2']),B=mk('B9',['b1','b2']);
    data.root=A;
    withWorld([A,B],function(){
      throwRe(/同一棵树/,()=>Mut.setDeps(B.children[0],[A.children[0].id]));
      eq(B.children[0].dependsOn,undefined);
      Mut.setDeps(B.children[0],[B.children[1].id]);
      eq(B.children[0].dependsOn,[B.children[1].id]);
      eq(undo(),true);eq(B.children[0].dependsOn,undefined);
    });
  });
  t('临时任务 / 已归档的树：治理原语照旧拦（报「不在活树里」，文档不变）',()=>{
    const A=mk('A10',['a']),B=mk('B10',['b']),C=mk('C10',['c']);
    data.root=A;
    const temps=JSON.stringify(data.temps||[]);
    data.temps=[{id:9900001,title:'临时',hours:1,leaf:true,progress:0,children:[],lvl:'temp',parent:null}];
    try{
      withWorld([A,B],function(){
        const a0=snapJ(A),b0=snapJ(B),c0=snapJ(C);
        throwRe(/不在活树里/,()=>Mut.setCloseNote(data.temps[0],'x'));   /* 临时任务不属于任何树 */
        throwRe(/不在活树里/,()=>Mut.setGov(C.children[0],{type:'T1'}));  /* C 不在活树里（已归档） */
        throwRe(/不在活树里/,()=>Mut.toggleExtWait(C.children[0],true));
        throwRe(/不在活树里/,()=>Mut.closeBranch(C.children[0],{kind:'satisfied'}));
        eq([snapJ(A),snapJ(B),snapJ(C)],[a0,b0,c0]);
        eq(data.temps[0].closeNote,undefined);
      });
    }finally{data.temps=JSON.parse(temps)}
  });
  t('别的树后来归档了：它留下的记录作废跳过，不占重做栈（此前重做会多出一步空操作）',()=>{
    const A=mk('A5',['a']),B=mk('B5',['b']),trees=[A,B];
    data.root=A;
    withWorld(trees,function(){
      Mut.reassignListToDay([B.children[0]],'2026-11-06');     /* ① 改 B（跨树） */
      renameNode(A.children[0],'a2');                          /* ② 改 A */
      trees.splice(1,1);                                       /* B 归档：不再是一棵活树 */
      eq(undo(),true);eq(A.children[0].title,'a');             /* ② 撤销 */
      eq(undo(),false);                                        /* ① 作废：什么都没撤销 */
      eq(redo(),true);eq(A.children[0].title,'a2');            /* 重做栈里只有 ② */
      eq(redo(),false);
    });
  });
  t('在 B 树里做的操作，切到 A 后撤销：照旧切回 B；再切到 A 重做：落回 B（此前重做回不到 B）',()=>{
    const A=mk('A6',['a']),B=mk('B6',['b']);
    data.root=B;
    withWorld([A,B],function(st){
      renameNode(B.children[0],'b2');
      data.root=A;                                   /* 用户切到 A */
      eq(undo(),true);
      eq([st.switches,B.children[0].title],[1,'b']); /* 自动切回 B */
      data.root=A;                                   /* 又切回 A */
      eq(redo(),true);
      eq([st.switches,B.children[0].title],[2,'b2']);/* 重做落回 B */
    });
  });
  t('周页上别的树的目标组排序（setWOrder）：写进那棵树，一步撤销原树还原',()=>{
    const A=mk('A7',['a']),B=mk('B7',['b1','b2']);
    data.root=A;
    withWorld([A,B],function(st){
      eq(Mut.setWOrder([[B.children[0],1],[B.children[1],0]]),2);
      eq([B.children[0].wOrder,B.children[1].wOrder],[1,0]);
      eq(undo(),true);eq(st.switches,0);
      eq([B.children[0].wOrder,B.children[1].wOrder],[undefined,undefined]);
    });
  });
  t('撤销栈：能看栈顶、能把作废的栈顶丢掉（不进对侧栈）',()=>{
    const st=createUndoStack(3);
    st.push({treeId:1});st.push({treeId:2});
    eq([st.undoTop.treeId,st.redoTop,st.canUndo],[2,null,true]);
    st.dropStale('undo');
    eq(st.undoTop.treeId,1);
    st.undo({treeId:9});                       /* 取出 1，现状进重做栈 */
    eq([st.canUndo,st.redoTop.treeId,st.canRedo],[false,9,true]);
    st.dropStale('redo');
    eq([st.canUndo,st.canRedo,st.undoTop,st.redoTop],[false,false,null,null]);
    st.dropStale('undo');st.dropStale('redo'); /* 空栈上丢：不出错 */
  });
}
/* calendar 的 today()：本段按命名空间取（run.mjs 顶部只按需导入具名函数） */
import * as CAL from '../src/calendar.js';

/* ── 连线：锥形枝条（2026-12-04，用户在六格对比页里选的方案 D）──
   干线＝三次贝塞尔两侧各偏半个线宽围成的实心多边形（父端 2.6px → 子端 0.7px），箭头＝实心三角。 */
console.log('[连线] 锥形枝条（2026-12-04）：干线多边形 / 箭头三角的几何');
{
  const pts=d=>d.slice(1).replace(/ Z$/,'').split(' L').map(s=>s.split(' ').map(Number));
  const near=(a,b,tol)=>{const T=tol==null?.011:tol;if(Math.abs(a-b)>T)throw new Error('期望 ≈'+b+'（±'+T+'），实得 '+a)};
  const must=(c,m)=>{if(!c)throw new Error(m)};
  const width=(p,i)=>Math.hypot(p[i][0]-p[p.length-1-i][0],p[i][1]-p[p.length-1-i][1]);   /* 第 i 段左右两沿的间距 */
  t('干线：闭合多边形，先沿一侧走到子端、再沿另一侧回到父端（左右点数相等）',()=>{
    const d=ribbonD(100,50,150,50,20),p=pts(d),h=p.length/2;
    must(d.slice(-2)===' Z','以 Z 闭合');
    eq(p.length%2,0);must(p.length>=22&&p.length<=122,'点数 2×(10..60 段+1)：'+p.length);
    near(p[0][0],100);near(p[h-1][0],150);near(p[h][0],150);near(p[p.length-1][0],100);
  });
  t('线宽：父端 2.6px 线性收到子端 0.7px，每一段左右两沿都对称于中线',()=>{
    const p=pts(ribbonD(100,50,150,50,20)),h=p.length/2,N=h-1,i=Math.floor(N/2);
    near(width(p,0),2.6);near(width(p,N),.7);near(width(p,i),2.6+(.7-2.6)*(i/N));
    for(let k=0;k<h;k++)near((p[k][1]+p[p.length-1-k][1])/2,50);          /* 落差 0：中线是 y=50 */
  });
  t('落差 0 的干线是一条水平的带子：所有点都在 y=50±1.3 之间、x 不越出两端',()=>{
    pts(ribbonD(100,50,150,50,20)).forEach(q=>{
      must(q[1]>=50-1.311&&q[1]<=50+1.311,'y '+q[1]);must(q[0]>=100-.011&&q[0]<=150+.011,'x '+q[0])});
  });
  t('下落的干线：采样段数随弧长涨到上限 60、末端仍是 0.7px 宽（不是尖）、不越出两端',()=>{
    const p=pts(ribbonD(0,0,40,200,20)),h=p.length/2,N=h-1,i=Math.floor(N/2),tI=i/N;
    must(N>=40&&N<=60,'长线采样段数 '+N);
    near(width(p,0),2.6);near(width(p,N),.7);near(p[N][0],40);near(p[N+1][0],40);
    p.forEach(q=>must(q[0]>=-1&&q[0]<=41.5,'x '+q[0]));
    /* 贝塞尔 t 处：y=200·t²·(3−2t)（控制点 (20,0)/(20,200)）——采样点落在曲线上 */
    near((p[i][1]+p[p.length-1-i][1])/2,200*tI*tI*(3-2*tI));
  });
  t('箭头：实心等腰三角——尖在 (tip,ty)，底边竖直、半高 HH',()=>{
    eq(headD(150,50,5.5,2.8),'M144.5 47.2 L150 50 L144.5 52.8 Z');
  });
}

/* ── 异步套件（各自独立成文件）──
   顺序有讲究：sync 套件会临时接管 localStorage/document/window/fetch 等全局对象，必须最后跑。 */
console.log('[attachments-store] 附件库存储层（含 #6 清单故障态）');
await (await import('./suite-attachments.mjs')).run(T);
console.log('[server] 服务端 HTTP 级（createApp · 乐观锁 · 鉴权 · agent API）');
await (await import('./suite-server.mjs')).run(T);
console.log('[paper-library] 文献库存储层 + HTTP（路线 A）');
await (await import('./suite-paper-library.mjs')).run(T);
console.log('[paper-links-ui] 文献库切片 2 关系前端（纯函数 + DOM 桩）');
await (await import('./suite-paper-links-ui.mjs')).run(T);
console.log('[paper-links-queue] 切片 2 待存连线队列（T-95 / T-96 / D-43 缺陷回归）');
await (await import('./suite-paper-links-queue.mjs')).run(T);
console.log('[pdf-reader-rotation] 旋转页文本层与选区坐标（K-42 / T-92）');
await (await import('./suite-pdf-reader-rotation.mjs')).run(T);
console.log('[paper-canvas] 文献库切片 2 画布（纯函数 + DOM 桩）');
await (await import('./suite-paper-canvas.mjs')).run(T);
console.log('[paper-editor] 文献库切片 2 编辑器（纯函数 + DOM 桩）');
await (await import('./suite-paper-editor.mjs')).run(T);
console.log('[paper-live-channel] 切片 5 实时通道与阅读器页控制器（纯逻辑 + DOM 桩）');
await (await import('./suite-paper-live-channel.mjs')).run(T);
console.log('[paper-dual-window] 切片 5 双窗口集成与画布 canvas-remote（DOM 桩 + 服务端）');
await (await import('./suite-paper-dual-window.mjs')).run(T);
console.log('[paper-migration] 切片 4 Zotero 迁移（T-185..T-192）');
await (await import('./suite-paper-migration.mjs')).run(T);
console.log('[paper-reanchor-backup] 切片 4 重锚 / 批量导入导出 / 备份恢复 / purge / schema 迁移（T-193..T-214）');
await (await import('./suite-paper-reanchor-backup.mjs')).run(T);
console.log('[paper-context-sse] 切片 6 上下文槽 / 问题槽 / 页文本 / SSE（T-127..T-133、T-141..T-148、T-155）');
await (await import('./suite-paper-context-sse.mjs')).run(T);
console.log('[paper-mcp] 切片 6 MCP 工具 / 命令模板 / 安装器（T-134..T-140、T-149..T-154、T-156）');
await (await import('./suite-paper-mcp.mjs')).run(T);
console.log('[paper-metadata] 切片 3 外部元数据抓取 T-157..T-166、T-179、T-180、T-182');
await (await import('./suite-paper-metadata.mjs')).run(T);
console.log('[paper-search-export] 切片 3 搜索索引 / 单篇导出 / 权限 T-167..T-177、T-181、T-184');
await (await import('./suite-paper-search-export.mjs')).run(T);
console.log('[paper-slice7] 切片 7 阅读入口独立缩放与联通高亮 T-215..T-230');
await (await import('./suite-paper-slice7.mjs')).run(T);
console.log('[paper-slice8] 切片 8 多区域锚点与笔记规范排版 T-231..T-254');
await (await import('./suite-paper-slice8.mjs')).run(T);
console.log('[slice9-reader-quota] 切片 9 阅读器窗口复用、订阅额度面板与全连通轮廓（T-255..T-274）');
await (await import('./suite-slice9-reader-quota.mjs')).run(T);
console.log('[slice10-quota-panel-2] 切片 10 额度面板二期：去 Qwen、OpenDesign 与匀速参考线（T-275..T-284）');
await (await import('./suite-slice10-quota-panel-2.mjs')).run(T);
console.log('[slice11-pdf-text] 切片 11 PDF 页文本真实提取与 422 纠偏（T-285..T-294）');
await (await import('./suite-slice11-pdf-text.mjs')).run(T);
console.log('[slice12-notes-reader] 切片 12 概念笔记、配色标记联动与公式划词（T-295..T-310）');
await (await import('./suite-slice12-notes-reader.mjs')).run(T);
console.log('[sync] 同步引擎（桩浏览器 + 假服务端 · 含 #8 推送重试与盲写）');
await (await import('./suite-sync.mjs')).run(T);

for(const d of tmpDirs){try{rmSync(d,{recursive:true,force:true})}catch(_){}}

console.log('────────────────────────');
console.log(`Pass ${n} / Fail ${f}`);
process.exit(f?1:0);
