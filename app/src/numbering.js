/**
 * numbering.js · 任务树编号（2026-11-18 v2）
 * ------------------------------------------------------------
 * 规则（与 app/attachments-store.js 的 walkTrees 完全一致）：
 *   - 顶层目标（树）用**字母**编号：第 1 棵 = A、第 2 棵 = B …（满了 26 棵接 AA、AB…），
 *     字母段让顶层目标的表征空间独立出来，不会和层级数字混在一起
 *   - 每下一级 = 该子节点在 children 数组里的位置（1..n）
 *   - 严格按树：探索区 / 执行区 / 探针 各占一级
 *   → 第 3 棵树「发出第一篇论文」= C；了解最新… = C.1；探索区 = C.1.1；
 *     探针 = C.1.1.1；执行区 = C.1.2；E1 总览综述 = C.1.2.1
 * 兼容：旧全数字写法 3.1.2.1 仍可解析（首位数字按树序号换算成字母）。
 * 关闭/放弃的节点仍占号；节点移动/插入会让后面兄弟的编号变化（位置编号的定义）。
 */
import {getTrees} from './world-api.js';

/** 1→A … 26→Z，27→AA（双射 26 进制，树的数量不受限） */
export function letterCode(n){
  var s='';
  n=Math.max(1,Math.floor(n));
  while(n>0){
    var m=(n-1)%26;
    s=String.fromCharCode(65+m)+s;
    n=Math.floor((n-1)/26);
  }
  return s;
}
/** 'C'→3；'AA'→27；'' → null */
export function letterIndex(s){
  var t=String(s||'').trim().toUpperCase();
  if(!/^[A-Z]+$/.test(t))return null;
  var v=0;
  for(var i=0;i<t.length;i++)v=v*26+(t.charCodeAt(i)-64);
  return v;
}
/** 统一编号写法：接受 C.1.2.1 / c.1.2.1 / 3.1.2.1（旧全数字），返回规范形或 null */
export function normalizeNumber(s){
  var t=String(s||'').trim();
  if(!t)return null;
  var parts=t.split('.');
  var head=parts[0];
  if(/^[A-Za-z]+$/.test(head)){
    if(parts.length===1)return head.toUpperCase();
    if(parts.slice(1).every(x=>/^\d+$/.test(x)&&+x>0))return head.toUpperCase()+'.'+parts.slice(1).join('.');
    return null;
  }
  if(/^\d+$/.test(head)&&+head>0&&parts.slice(1).every(x=>/^\d+$/.test(x)&&+x>0)){
    return letterCode(+head)+(parts.length>1?'.'+parts.slice(1).join('.'):'');
  }
  return null;
}

/** 取节点编号；不在任务树里（临时任务等）返回 ''。 */
export function numberOf(node){
  if(!node) return '';
  var chain=[],x=node;
  while(x){chain.unshift(x);x=x.parent}
  if(!chain.length) return '';
  var ti=getTrees().indexOf(chain[0]);
  if(ti<0) return '';
  var parts=[letterCode(ti+1)];
  for(var i=1;i<chain.length;i++){
    var p=chain[i-1],n=chain[i];
    var idx=(p.children||[]).indexOf(n);
    if(idx<0) return '';
    parts.push(String(idx+1));
  }
  return parts.join('.');
}

/** 编号 → 节点（按同一规则遍历；接受新旧两种写法）。 */
export function findByNumber(num){
  var want=normalizeNumber(num);
  if(!want) return null;
  var hit=null;
  getTrees().forEach(function(tree,ti){
    (function walk(n,base){
      if(!n||hit)return;
      if(base===want){hit=n;return}
      (n.children||[]).forEach(function(c,i){walk(c,base+'.'+(i+1))});
    })(tree,letterCode(ti+1));
  });
  return hit;
}
