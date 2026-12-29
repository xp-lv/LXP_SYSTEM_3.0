/* ================= 右下角堆叠提示条（唯一实现） =================
   此前 views / planner / weekview / gov-ui 各有一份大同小异的副本，其中三份把消息直接拼进
   innerHTML——而消息里常常带着用户输入的任务标题（如 `govToast('分支「'+title+'」已建')`）。
   现在只有这一份，消息一律按纯文本写入（textContent）：调用方不需要、也不应该事先转义。
   kind：'ok' | 'warn'（带对应颜色的圆点）| 'none'（纯文字，如撤销/重做反馈）。
   ms：停留时长，缺省 2400。
   居中的短提示（notify.js 的胶囊）是另一种用途，不在此列。 */
let wrap=null;
export function toast(msg,kind,ms){
  if(typeof document==='undefined')return;
  const attached = wrap && wrap.isConnected &&
    wrap.parentNode === document.body && wrap.ownerDocument === document;
  if(!attached){
    wrap=document.createElement('div');
    wrap.className='toast-wrap';
    wrap.style.cssText='position:fixed;bottom:22px;right:22px;z-index:220;display:flex;flex-direction:column;gap:8px;pointer-events:none';
    document.body.appendChild(wrap);
  }
  const t=document.createElement('div');
  t.style.cssText='display:flex;align-items:center;gap:10px;min-width:200px;padding:10px 14px;'+
    'border-radius:8px;background:var(--lx-bg-2,#0E1119);border:1px solid var(--lx-line-2);'+
    'box-shadow:0 12px 40px rgba(0,0,0,.55);font-size:11.5px;color:var(--lx-text-1,#EDEFF7);'+
    'pointer-events:auto;opacity:0;transform:translateY(10px) scale(.97);'+
    'transition:opacity .22s ease,transform .3s var(--lx-m-spring,cubic-bezier(.34,1.56,.64,1))';
  if(kind&&kind!=='none'){
    const c=kind==='ok'?'var(--lx-ok,#4CC38A)':'var(--lx-warn,#D9A13E)';
    const dot=document.createElement('i');
    dot.style.cssText='width:7px;height:7px;border-radius:50%;flex:none;background:'+c+
      ';box-shadow:0 0 8px '+c;
    t.appendChild(dot);
  }
  const txt=document.createElement('span');
  txt.textContent=String(msg==null?'':msg);
  t.appendChild(txt);
  wrap.appendChild(t);
  requestAnimationFrame(function(){
    requestAnimationFrame(function(){t.style.opacity='1';t.style.transform='none'});
  });
  setTimeout(function(){
    t.style.opacity='0';
    t.style.transition='opacity .24s';
    setTimeout(function(){t.remove()},260);
  },+ms>0?+ms:2400);
}
