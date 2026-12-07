/**
 * numbering.js · 任务树编号（2026-11-18 v2）
 * ------------------------------------------------------------
 * 规则的纯函数实现在 numbering-core.js（浏览器与服务端共用）：
 *   - 顶层目标（树）用**字母**编号：第 1 棵 = A、第 2 棵 = B …（满了 26 棵接 AA、AB…），
 *     字母段让顶层目标的表征空间独立出来，不会和层级数字混在一起
 *   - 每下一级 = 该子节点在 children 数组里的位置（1..n）
 *   - 严格按树：探索区 / 执行区 / 探针 各占一级
 *     → 第 3 棵树「发出第一篇论文」= C；了解最新…= C.1；探索区 = C.1.1；
 *       探针 = C.1.1.1；执行区 = C.1.2；E1 总览综述 = C.1.2.1
 * 兼容：旧全数字写法 3.1.2.1 仍可解析（首位数字按树序号换算成字母）。
 * 关闭/放弃的节点仍占号；节点移动/插入会让后面兄弟的编号变化（位置编号的定义）。
 * 本文件只负责把规则套到运行期的节点上（需要 world-api 的树表，仅浏览器）。
 */
import {getTrees} from './world-api.js';
import {letterCode} from './numbering-core.js';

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
