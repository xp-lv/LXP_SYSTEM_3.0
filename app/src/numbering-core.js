/**
 * numbering-core.js · 任务树编号的纯函数规则（零依赖——浏览器与服务端共用）
 * ------------------------------------------------------------
 * 规则的唯一实现：app/src/numbering.js（客户端显示）与 app/attachments-store.js
 * （agent API 的编号查询）都从这里导入——两端不再各抄一份靠注释保证一致。
 *   - 顶层目标（树）用**字母**编号：第 1 棵 = A、第 2 棵 = B …（满了 26 棵接 AA、AB…）
 *   - 每下一级 = 该子节点在 children 数组里的位置（1..n）
 *   - 旧全数字写法 3.1.2.1 仍可解析：首位数字按树序号换算成字母
 *   - 关闭/放弃的节点仍占号；节点移动/插入会让后面兄弟的编号变化（位置编号的定义）
 */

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

/** 统一编号写法：接受 C.1.2.1 / c.1.2.1 / 3.1.2.1（旧全数字），返回规范形或 null。
 *  混合了字母和数字的 token（如 e1、v1.2）不是编号，返回 null。 */
export function normalizeNumber(s){
  var t=String(s||'').trim();
  if(!t)return null;
  var parts=t.split('.');
  var head=parts[0];
  var tailOk=parts.slice(1).every(function(x){return /^\d+$/.test(x)&&+x>0});
  if(/^[A-Za-z]+$/.test(head)){
    return tailOk?head.toUpperCase()+(parts.length>1?'.'+parts.slice(1).join('.'):''):null;
  }
  if(/^\d+$/.test(head)&&+head>0&&tailOk){
    return letterCode(+head)+(parts.length>1?'.'+parts.slice(1).join('.'):'');
  }
  return null;
}
