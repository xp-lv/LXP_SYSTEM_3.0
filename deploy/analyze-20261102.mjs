/* 现状分析脚本：复用系统查询层口径，对 8080 实时数据做量化体检 */
import fs from 'node:fs';
import {effTimeline, weekDays, monthWeeks, today} from '../app/src/calendar.js';
import {allLeaves, weekLeaves, dayItems, leafPile, fallenFruits} from '../app/src/queries.js';

const d = JSON.parse(fs.readFileSync(new URL('./lxp-live-20261102.json', import.meta.url), 'utf8'));
/* 重建 parent 链（queries 依赖） */
function link(n, p){ n.parent = p; (n.children||[]).forEach(c=>link(c,n)); }
d.trees.forEach(t=>link(t.root||t,null));

const now = today(); // {m,w,d}
console.log('今天:', JSON.stringify(now), ' 数据时间:', new Date(d.savedAt).toISOString());

/* ── 1. 领域 vs 树健康 ── */
console.log('\n=== 1. 领域 ↔ 树 ===');
d.domains.forEach(dm=>{
  const ts = d.trees.filter(t=>t.domainId===dm.id);
  const orch = d.orchard.filter(o=>o.domainId===dm.id);
  const leaves = ts.flatMap(t=>allLeaves([t.root||t]));
  const done = leaves.filter(l=>(l.progress||0)>=1).length;
  console.log(`领域[${dm.name}] id=${dm.id} 活树:${ts.length}(ids:${ts.map(t=>t.id)}) 归档:${orch.length} 叶子:${leaves.length} 完成:${done}`);
});

/* ── 2. 完成率：树任务 vs 临时任务 ── */
console.log('\n=== 2. 完成情况 ===');
const treeLeaves = d.trees.flatMap(t=>allLeaves([t.root||t]));
const treeDone = treeLeaves.filter(l=>(l.progress||0)>=1);
const tempLeaves = allLeaves(d.temps);
const tempDone = tempLeaves.filter(l=>(l.progress||0)>=1);
console.log(`树任务叶子: ${treeLeaves.length}, 完成: ${treeDone.length}`);
console.log(`临时任务叶子: ${tempLeaves.length}, 完成: ${tempDone.length}`);
const doneAt = tempDone.map(t=>new Date(t.completedAt).toISOString().slice(0,10));
console.log('临时完成日期:', doneAt);

/* ── 3. 粒度：工时分布 ── */
console.log('\n=== 3. 粒度（工时分布） ===');
const dist = {};
[...treeLeaves, ...tempLeaves].forEach(l=>{ const h=l.hours??null; const k=h==null?'无时长':(h<=0.5?'≤0.5h':h<=2?'1-2h':h<=4?'2-4h':h<=8?'4-8h':'>8h'); dist[k]=(dist[k]||0)+1; });
console.log(JSON.stringify(dist));

/* ── 4. 周负载 vs 容量（caps.day=工作日, weekend） ── */
console.log('\n=== 4. 周负载 vs 容量 (caps=' + JSON.stringify(d.caps) + ') ===');
const wk = now.w;
// 覆盖近 6 周：过去 4 周 + 本周 + 下周
const weeks = [];
{
  // 由本周周三往前推
  let [y,m,dd]=wk.split('-').map(Number);
  for(let i=-4;i<=1;i++){
    const dt=new Date(y,m-1,dd+i*7);
    const w = dt.getFullYear()+'-'+String(dt.getMonth()+1).padStart(2,'0')+'-'+String(dt.getDate()).padStart(2,'0');
    weeks.push(w);
  }
}
weeks.forEach(w=>{
  const ls = weekLeaves([...d.trees.map(t=>t.root||t), ...d.temps], w);
  const hours = ls.reduce((s,l)=>s+(l.hours||0),0);
  const days = weekDays(w);
  const cap = days.reduce((s,day)=>{
    const dow = new Date(day).getDay();
    return s + (dow===0||dow===6 ? d.caps.weekend : d.caps.day);
  },0);
  const done = ls.filter(l=>(l.progress||0)>=1).length;
  console.log(`周 ${w}(${days[0]}~${days[6]}): 排了 ${ls.length} 项 / ${hours}h，容量 ${cap}h，负载率 ${cap?(hours/cap*100).toFixed(0):'∞'}%，已完成 ${done}/${ls.length}`);
});

/* ── 5. 本周（上周刚结束的 W10-28）遗留：落叶堆/落果 ── */
console.log('\n=== 5. 欠账（leafPile，有效日/周 < 本周起点） ===');
const ws = weekDays(now.w)[0];
const pile = leafPile([...d.trees.map(t=>t.root||t)], d.temps, ws, now.d);
console.log(`落叶堆 ${pile.length} 项:`);
pile.forEach(l=>console.log('  -', l.title, (l.hours||0)+'h', 'lvl='+(l.lvl||'?'), '日='+(effTimeline(l).day||'-'), '周='+(effTimeline(l).week||'-'), l.makeup?('补点='+l.makeup):''));

/* ── 6. 今天排了什么（dayItems） ── */
console.log('\n=== 6. 今日清单 ' + now.d + ' ===');
dayItems([...d.trees.map(t=>t.root||t)], now.d, d.temps).forEach(l=>
  console.log('  -', l.title, (l.hours||0)+'h', effTimeline(l).daySource||''));

/* ── 7. 未排期的周级任务（有周级lvl但没有周也没有日） ── */
console.log('\n=== 7. 悬空任务（无有效日也无有效周） ===');
allLeaves([...d.trees.map(t=>t.root||t)]).forEach(l=>{
  const tl = effTimeline(l);
  if(!tl.day && !tl.week && !l.abandoned) console.log('  -', l.title, (l.hours||0)+'h', 'lvl='+(l.lvl||'?'));
});

/* ── 8. 父子同名 / 命名问题 ── */
console.log('\n=== 8. 命名问题 ===');
(function w(n, trail){
  (n.children||[]).forEach(c=>{
    if(c.title.trim()===n.title.trim()) console.log('  父子同名:', n.title);
    if(/完成成|进行一下|这个/.test(c.title)) console.log('  口语/笔误:', c.title);
    w(c, trail);
  });
})( {title:'', children: [...d.trees.map(t=>t.root||t), ...d.temps].map(r=>({title:r.title,children:r.children}))}, '');

/* ── 9. 顶层目标分解覆盖 ── */
console.log('\n=== 9. 顶层目标覆盖 ===');
d.trees.forEach(t=>{
  const r=t.root||t;
  (r.children||[]).forEach(g=>{
    const ls = allLeaves([g]);
    const done = ls.filter(l=>(l.progress||0)>=1).length;
    console.log(`  树${t.id} 目标[${g.title}] ${g.assignM||'未落月'}: 叶子${ls.length} 完成${done} 直接子级${(g.children||[]).length}`);
  });
});

/* ── 10. 父节点声明工时 vs 子树实工时 ── */
console.log('\n=== 10. 父工时 vs 子树合计（>2h 偏差） ===');
(function w(n){
  (n.children||[]).forEach(c=>{
    const sum = allLeaves([c]).reduce((s,l)=>s+(l.hours||0),0);
    if((c.children||[]).length && c.hours!=null && Math.abs((c.hours||0)-sum)>2)
      console.log(`  [${c.title}] 声明${c.hours}h vs 子叶合计${sum}h`);
    w(c);
  });
})( {children: d.trees.map(t=>t.root||t)} );

/* ── 11. temps 的补点漂移 ── */
console.log('\n=== 11. 临时任务补点漂移 ===');
allLeaves(d.temps).forEach(t=>{
  if(t.assignD && t.makeup && t.makeup>t.assignD) console.log(`  [${t.title}] 原定${t.assignD} → 补到${t.makeup} ${t.progress>=1?'(已完成)':'(未完成)'}`);
});
