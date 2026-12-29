/**
 * day-assign.js · 落日排期叶的收集（周页拖拽 / 右键「分配到今日」共用）
 * ------------------------------------------------------------
 * 只读收集，不写数据。语义与周页把卡拖到日期列完全一致：
 *   - 只收「算数」的排期叶：未完成、未放弃、未在终态/挂起分支里；
 *   - 普通排期叶落日前必须有工时；探针包内部的 Wood 跟随探针，不再单独要求工时；
 *   - 已经在目标日的叶不重复收；
 *   - 容器（分支/探针）展开成它下面的真实排期叶。
 */
import {isSchedCard,isActive} from './governance.js';
import {effTimeline} from './calendar.js';

export function collectDayLeaves(nodes,dk){
  var out=[],seen={};
  function add(r,pkg){
    if(!r||seen[r.id])return;
    if(!isSchedCard(r)||(r.progress||0)>=1||r.abandoned||r.closed)return;
    if(!pkg){
      if(!isActive(r))return;
      if(!(r.hours>0))return;                  /* 落日前必须有工时 */
    }
    if(effTimeline(r).day===dk)return;
    seen[r.id]=1;out.push(r);
  }
  function walk(v){
    var real=v&&(v._real||v);
    if(!real)return;
    if(real.kind==='probe'){
      add(real,false);
      (function wp(p){
        (p.children||[]).forEach(function(c){
          if(c.abandoned||c.closed)return;
          if(c.kind!=='probe'&&!c.assignD)add(c,true);
          wp(c);
        });
      })(real);
      return;
    }
    if(isSchedCard(real))add(real,false);
    (v.children||[]).forEach(walk);
  }
  (nodes||[]).forEach(walk);
  return out;
}
