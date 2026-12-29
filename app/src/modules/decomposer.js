
/* ============================================================
   decomposer.js — 可复用「任务分解」模块 v2.1（零依赖）
   ------------------------------------------------------------
   形态：无限横向树画布（根在对称轴，每深一级向右一列，
         画布随内容自动扩展、滚动、保持滚动位置）。

   createDecomposer(container, {
     data,                    // 根节点 {title, hours, children[]}
     height: '480px',         // 视口高度（内容超出出滚动条）
     onChange(root, action),  // 变更回调 {type:'divide'|'rename'|'remove'|'hours', node, path}
     hoursEditable: true,
     hint: '...底部提示文案',
     —— 数据操作适配层（默认=模块内部直接改纯树；宿主可注入自己的收口）——
     ops: { divide(parent,fields)->node, remove(node), rename(node,t), setHours(node,h) },
     —— 渲染扩展钩子 ——
     filter(node)->bool,             // 返回 false 的节点（含子树）不渲染
     canPlus(node)->bool,            // 该节点是否显示「＋」（默认全部）
     meta(node)->html,               // 自定义节点第二行（含 data-role="h" 可点改工时）
     mark(node)->string,          // 卡片左上角的标记：返回悬停说明，假值＝不标
     helpOf(node)->bool,             // 卡片右上角出「?」（宿主自绑悬停→属性检视栏）
     isSelected(node)->bool,         // 选中态描边
     onClick(node),                  // 单击（非拖拽）节点
     colorOf(node)->'css色值',        // 分支色：一级浅底、连线与箭头同色，写入 --dc-c
     reorder: {                      // 同级排序（只允许同一父级兄弟之间）
       canReorder(node)->bool,
       siblingsOf(node)->array,      // 可选：临时任务等没有 parent 的兄弟列表
       onReorder(node,before,after)->bool  // after=true 表示插到 before 之后；before=null 表示末尾
     },
     lanes: false,                   // 泳道模式：根节点不渲染，每个二级节点=一条横向泳道
     laneColor(node)->'css色值',      // 泳道左缘色（如按目标着色），写入 --cc
     infinite: false,                // 画布四周留超大空白：视觉上无边界，可自由平移
     offscreenArrow: false,          // 所有任务卡都在视口外时，屏幕边缘出箭头指向整棵树的中点；点击让树居中
     —— 拖拽钩子（把节点拖到宿主指定的落点元素上）——
     drag: { canDrag(node), dropSelector, ghostText(node,dropEl), onDrop(node,dropEl) },
   })
   返回 {render, getData, destroy, divide, rename, setHours, remove, nodeOfEl, elOfNode, reveal}
   ============================================================ */

/* ---------- 连线几何（纯函数，单测用） ----------
   锥形枝条：干线是一条三次贝塞尔（两端切线水平，控制距离 d），两侧各偏移半个线宽围成一个
   实心多边形；线宽从父端 RIB_W0 线性收到子端 RIB_W1。 */
const RIB_W0=2.6,RIB_W1=.7;                 /* 枝条线宽：父端 / 子端（CSS px） */
const RIB_HL=5.5,RIB_HH=2.8;                /* 箭头三角：长 / 半高 */
const RIB_DOT=1.5;                          /* 父卡出口圆点的半径 */
const RIB_OP=.78,RIB_HOP=.95,RIB_DOP=.9;    /* 枝条 / 箭头 / 圆点的不透明度 */
const r3=v=>Math.round(v*1000)/1000;        /* 路径数值留 3 位小数：对齐后的端点带画布原点的小数 */
export function ribbonD(x0,y0,x1,y1,d){
  const N=Math.max(10,Math.min(60,Math.ceil(Math.hypot(x1-x0,y1-y0)*1.12/4)));   /* 约每 4px 一段：短线不浪费，长线下落不出折角 */
  const p1x=x0+d,p2x=x1-d;
  const bez=t=>{const u=1-t,a=u*u*u,b=3*u*u*t,c=3*u*t*t,e=t*t*t;
    return[a*x0+b*p1x+c*p2x+e*x1,a*y0+b*y0+c*y1+e*y1]};
  const L=[],R=[];
  for(let i=0;i<=N;i++){
    /* 两端的切线是解析已知的水平方向（控制点 P1−P0 / P3−P2），直接用：差分估的会偏一点，
       线尾的截面跟着歪（长线下落时约偏 10%）。中间用前向差分，末端附近改成后向差分再翻回前进方向 */
    const t=i/N,[x,y]=bez(t);
    let tx=1,ty=0;
    if(!(d>0&&(i===0||i===N))){
      const s=t+.01<=1?1:-1,[bx,by]=bez(t+s*.01);
      tx=(bx-x)*s;ty=(by-y)*s;
    }
    const len=Math.hypot(tx,ty)||1,nx=-ty/len,ny=tx/len,w=(RIB_W0+(RIB_W1-RIB_W0)*t)/2;
    L.push(r3(x+nx*w)+' '+r3(y+ny*w));R.push(r3(x-nx*w)+' '+r3(y-ny*w));
  }
  return 'M'+L.join(' L')+' L'+R.reverse().join(' L')+' Z';
}
/* 箭头：实心等腰三角，尖在 (tip,ty)，底边竖直、半高 HH */
export function headD(tip,ty,HL,HH){
  return 'M'+r3(tip-HL)+' '+r3(ty-HH)+' L'+r3(tip)+' '+r3(ty)+' L'+r3(tip-HL)+' '+r3(ty+HH)+' Z';
}

export function createDecomposer(container, opts){
  const o=Object.assign({hoursEditable:true,height:'480px',lanes:false,padBottom:0,
    hint:'悬停节点点＋加子级 · 双击改名 · 悬停×删除 · 叶子工时点改 · 画布随内容自动扩展'},opts||{});
  const root=o.data;
  if(!root)throw new Error('decomposer: 缺少 data（根节点）');
  const COMPACT=!!o.compact;
  if(COMPACT)container.classList.add('dc-compact');
  const PAD_X=COMPACT?54:70,PAD_Y=COMPACT?44:56,COL_STEP=COMPACT?210:252,ROW_STEP=COMPACT?70:76,FREE_PAD=COMPACT?200:260;
  /* 无边际画布：四周留出超大空白。视觉上没有边界，用户可以把卡片拖到任意远处；
     真正需要回看时由「屏幕外箭头」把最近/选中的卡片拉回视口。 */
  const INFPAD=o.infinite?50000:0;
  let addCtx=null;
  let rowMap=[];
  /* 视口自适应缩放：只随屏幕尺寸变化，不随任务数量变化。
     大屏放大卡片/文字，小屏保持 1:1 可读尺寸，内容溢出交给画布平移。 */
  function baseZoom(){
    const vw=(typeof window!=='undefined'&&window.innerWidth)||1600;
    const vh=(typeof window!=='undefined'&&window.innerHeight)||1000;
    return Math.max(1,Math.min(1.6,Math.min(vw/1600,vh/800)));
  }
  let zoom=baseZoom();
  let baseOffsetX=null,baseOffsetY=null;   /* 画布原点（首次居中后固定，避免重排把画面整体挪走） */
  let viewportTO=null;
  let lastLayout=null;
  let destroyed=false;
  let scrollEl=null;
  let arrowEl=null;   /* 屏幕外箭头（o.offscreenArrow）：指向整棵树，点击让树居中 */

  /* ---------- 数据操作：默认实现（纯树直改），可被 ops 覆盖 ---------- */
  const OPS=Object.assign({
    divide(parent,fields){
      const f=fields||{};
      const c={title:f.title||('新任务'+(((parent.children)||[]).length+1)),
        hours:+f.hours||0,children:[],parent:parent};
      parent.children=parent.children||[];
      parent.children.push(c);
      return c;
    },
    remove(node){
      if(!node||!node.parent)return false;
      const list=node.parent.children;
      list.splice(list.indexOf(node),1);
      return true;
    },
    rename(node,title){if(node&&title)node.title=title},
    setHours(node,h){if(node)node.hours=Math.max(0,h)},
  },o.ops||{});

  function isLeaf(n){return !n.children||!n.children.length}
  function nodeH(n){return isLeaf(n)?(+n.hours||0):n.children.reduce((s,c)=>s+nodeH(c),0)}
  function leafCount(n){return isLeaf(n)?1:n.children.reduce((s,c)=>s+leafCount(c),0)}
  function pathOf(n){const p=[];for(let x=n;x&&x!==root&&x.parent;x=x.parent)p.unshift(x.title);return p}

  /* ---------- 样式 ---------- */
  let styleEl=null;
  function injectCSS(){
    if(styleEl)return;
    /* P5 样式收口：CSS 已迁 src/decomposer.css，无需运行时注入 */
  }

  /* ---------- 宿主回调的统一包装 ----------
     宿主的 ops / 拖拽回调会因业务规则抛错（如 R106 终态分支只读）。以前异常直接从事件
     处理器里飞出去：控制台报错，内联输入框或拖拽残影停在半截。现在统一接住并提示
     （宿主可用 opts.onError 接管），调用之后的重绘照常进行，画面回到干净状态。 */
  function host(fn){
    try{return fn()}
    catch(e){
      if(o.onError)o.onError(e);
      else if(typeof window!=='undefined'&&window.__notify&&window.__notify.toast)
        window.__notify.toast((e&&e.message)||String(e));
      else if(typeof console!=='undefined')console.warn('[decomposer]',e&&e.message);
      return undefined;
    }
  }

  /* ---------- 收口包装：op → onChange → 由调用方决定重渲染 ---------- */
  function opDivide(parent,fields){
    const c=host(()=>OPS.divide(parent,fields));
    if(c){if(!c.parent)c.parent=parent;          /* 宿主实现可能不带 parent 回填 */
      emit('divide',c)}                           /* 被规则拒绝时 c 为 undefined：不通知，只重绘 */
    render();
    return c;
  }
  function opRemove(node){
    const ok=host(()=>OPS.remove(node))===true;
    if(ok){if(addCtx===node||isAncestor(node,addCtx))addCtx=null;
      emit('remove',node);render()}
    return ok;
  }
  function opRename(node,title){host(()=>OPS.rename(node,title));emit('rename',node);render()}
  function opSetHours(node,h){host(()=>OPS.setHours(node,h));emit('hours',node);render()}
  function emit(type,node){
    if(o.onChange&&!destroyed)o.onChange(root,{type:type,node:node,path:pathOf(node)});
  }

  function isAncestor(a,n){for(let x=n;x;x=x.parent)if(x===a)return true;return false}

  /* ---------- 布局 ---------- */
  function showChild(c){return !o.filter||o.filter(c)}
  /* 展示子级：virtualChildren 钩子（探针 Wood 巷道/收束线等虚拟节点）＋
     depthLimit 层级折叠（超出默认深度的子级收起，卡片尾部展开钮/收起钮）。 */
  function rawKids(n){
    const ks=o.virtualChildren?o.virtualChildren(n):(n.children||[]);
    return ks&&ks.filter?ks.filter(showChild):[];
  }
  function kidsShown(n,d){
    const all=rawKids(n);
    if(n._collapsed){n._hiddenCount=all.length;n._expandedShown=false;return[]}  /* 手动折叠（点卡收起）优先 */
    if(!o.depthLimit||d+1<o.depthLimit||n._forceKids){n._hiddenCount=0;n._expandedShown=false;return all}
    if(n._expanded){n._hiddenCount=0;n._expandedShown=all.length>0;return all}
    n._hiddenCount=all.length;n._expandedShown=false;
    return [];
  }
  /* 卡片宽估算（flowColumns 用）：标题在 .n-name 处截断；CJK≈12.2px、ASCII≈6.8px。
     宿主可覆写 cardMaxW/nameMaxW（各页 CSS 的卡片上限不同）；
     右上角「?」会占 14px（.has-help .n-name padding-right），估算一并计入，
     否则长名称卡片的子列会被算近、连线贴死。 */
  function estCardW(n){
    const t=String(n.title||'');
    let tw=0;
    for(let i=0;i<t.length;i++)tw+=t.charCodeAt(i)>0xff?12.2:6.8;
    if(n._vzone)return 230;                   /* T3 版本框：实际 min/max 170–230，按上限留位 */
    const cardMax=o.cardMaxW||(COMPACT?190:206);
    const helpPad=o.helpOf&&o.helpOf(n)?14:0;
    if(n.kind==='probe')return cardMax+helpPad;   /* 探针 meta 最长（落定态/子探针/试探计数） */
    const nameMax=o.nameMaxW||(COMPACT?158:166);
    const pad=COMPACT?26:30;
    return Math.min(cardMax+helpPad,
      Math.max(76,pad+Math.min(tw,nameMax))+helpPad);
  }
  /* 卡片高度估算（2026-12-04，用户：布局按卡片尺寸动态调整间距）：
     标题超过名字宽就按两行算；行距＝本行最高的卡＋GAP。原先所有行固定 70/76，短卡显得空、长卡贴得紧。 */
  function estCardH(n){
    if(n._vzone)return 70;
    const t=String(n.title||'');
    let tw=0;
    for(let i=0;i<t.length;i++)tw+=t.charCodeAt(i)>0xff?12.2:6.8;
    const nameMax=o.nameMaxW||(COMPACT?158:166);
    const lines=tw>nameMax?2:1;
    let h=(COMPACT?54:50)+(lines-1)*16;
    if(n.kind==='probe')h+=4;
    if(n===root)h+=4;
    return h;
  }
  function layout(){
    let slot=0,md=0,maxRight=0,detailRows=0;   /* detailRows＝浮动详情实际占到的行（画布高度要算上） */
    const allNodes=[];
    (function walk(n,d,px){
      allNodes.push(n);
      const ex=(o.colOf&&o.colOf(n))||0;          /* 宿主层级列距（如探针子探针 +1 列） */
      if(o.flowColumns){
        /* 流式列：子卡 x＝父卡右缘＋间隙（父卡长→子卡退得远，不再贴着父卡） */
        n._colX=n===root?0:(px+estCardW(n.parent||root)+(o.flowGap!=null?o.flowGap:46)+(o.colGap?(o.colGap(n.parent||root)||0):0)+ex*COL_STEP);
      }else{
        n._colX=(d+ex)*COL_STEP+(o.colXExtra?(o.colXExtra(n)||0):0);   /* 宿主逐节点列偏移（如版本框→任务块拉开） */
      }
      if(d+ex>md)md=d+ex;
      const right=n._colX+estCardW(n);
      if(right>maxRight)maxRight=right;
      const kids=kidsShown(n,d);
      n._layoutKids=kids;
      if(!kids.length){n._y=slot++;return}
      /* 浮动详情（2026-11-06）：展开的分支只占 1 槽——兄弟分支不让位；
         详情子树用独立槽计数排布，随后整体以该分支为轴上下居中 */
      if(o.floatDetail&&o.floatDetail(n)){
        const base=slot;slot=base+1;             /* 父卡只占 1 槽——兄弟分支不让位 */
        const outer=slot;slot=0;                 /* 详情子树独立槽计数 */
        kids.forEach(c=>walk(c,d+1,n._colX));
        const hi=slot;
        slot=outer;                              /* 恢复全局计数 */
        const delta0=hi>0?base-(hi-1)/2:0;        /* 详情以父卡为轴上下居中 */
        /* 分支靠近画布顶时不让详情越出画布上沿（否则卡片坐标为负、滚不到）：
           改为向下生长，分支本身仍钉在原位 */
        const delta=(delta0< -base)?-base:delta0;
        const dBottom=base+delta+Math.max(0,hi-1)+1;   /* 详情最底行（不含则画布高度会短） */
        if(dBottom>detailRows)detailRows=dBottom;
        var shiftAll=function(k){
          if(k._y!=null)k._y+=delta;
          rawKids(k).forEach(shiftAll);
        };
        kids.forEach(shiftAll);
        n._y=base;
        return;
      }
      kids.forEach(c=>walk(c,d+1,n._colX));
      n._y=(kids[0]._y+kids[kids.length-1]._y)/2;
      if(o.lanes&&d===1)slot+=.7;   /* 泳道（二级节点）之间留垂直间隙 */
    })(root,0,0);
    /* 每行高度：该行最高的卡 + 10；行距由卡片尺寸决定（短卡收紧、两行卡放高） */
    const maxSlot=Math.max(1,Math.ceil(Math.max(slot,detailRows)));
    const rowH=[];
    for(let i=0;i<maxSlot;i++)rowH.push(COMPACT?56:52);
    allNodes.forEach(function(n){
      if(n._y==null)return;
      const i=Math.round(n._y);
      if(i<0||i>=maxSlot)return;
      const h=estCardH(n)+10;
      if(h>rowH[i])rowH[i]=h;
    });
    const rowTop=[0];
    for(let i=0;i<maxSlot;i++)rowTop.push(rowTop[i]+rowH[i]);
    const totalH=rowTop[maxSlot];
    /* 行高不等时，父卡的“槽位中点”不等于像素中点：按子卡的像素中点再定一次父卡位置，
       保证「关于父节点中心对称」在动态行距下仍然成立（2026-12-04）。浮动详情的父卡钉在槽位，不参与。 */
    function rowCenterPx(y){
      let i=Math.floor(y);if(i<0)i=0;if(i>=maxSlot)i=maxSlot-1;
      const f=y-i,c0=rowTop[i]+rowH[i]/2;
      const c1=i+1<maxSlot?(rowTop[i+1]+rowH[i+1]/2):c0;
      return c0+f*(c1-c0);
    }
    (function calcPy(n){
      const kids=n._layoutKids||[];
      if(!kids.length||(o.floatDetail&&o.floatDetail(n))){n._py=rowCenterPx(n._y);return}
      kids.forEach(calcPy);
      n._py=(kids[0]._py+kids[kids.length-1]._py)/2;
    })(root);
    const contentW=o.flowColumns
      ?PAD_X*2+maxRight+40
      :PAD_X*2+(md+1)*COL_STEP+40;
    const reserve=o.padBottom||0;
    /* 自由画布：四周预留 FREE_PAD 余量——内容不足视口大小时也能上下左右拖动。
       视口取值以窗口宽为上限（宿主容器一旦缺 min-width:0 约束会被内容撑爆，
       clientWidth 出现百万像素级正反馈——clamp 住，宁可少留余量不可爆炸）。 */
    const winW=(typeof window!=='undefined'&&window.innerWidth)||1600;
    const cw0=container.clientWidth||0;
    /* 页面在 display:none 里建画布时 clientWidth=0——原先只按 FREE_PAD 撑出 ~520px，
       卡片会落在画布外面被切（用户：竖屏卡片切割位置不是屏幕边缘、画布不够大）。
       有宽度就以容器为准（弹层可窄），没宽度退回窗口宽。 */
    const vw=Math.min((cw0>0?cw0:winW)+FREE_PAD*2,winW*1.5);
    const ch0=container.clientHeight||0;
    /* height:'100%' 这类非像素值不能当高度用（parseInt('100%')=100）：隐藏态退回窗口高，
       否则画布只有内容那么高，露出来后铺不满（竖屏目标画布，2026-12-04） */
    const ohNum=parseFloat(o.height);
    const baseH=ch0>0?ch0:(isFinite(ohNum)&&ohNum>0&&String(o.height).indexOf('%')<0
      ?ohNum:((typeof window!=='undefined'&&window.innerHeight)||480));
    const vh=baseH+FREE_PAD*2;
    const canvasW0=Math.max(contentW,vw);
    const canvasH0=Math.max(totalH+PAD_Y*2+reserve,vh);
    const availH=canvasH0-reserve;   /* padBottom=底部预留区（如浮动泡泡），内容不占 */
    /* 内容高过视口时居中会出负偏移——钳制到 PAD_Y，保证树顶不被顶出可视区（2026-11-06） */
    /* 垂直原点同口径（2026-11-06）：首次居中后固定，展开详情只向下/两侧生长，
       已有卡片屏幕位置不变（滚动锚定由宿主做最后补偿） */
    const visBox=container.clientWidth>0&&container.clientHeight>0;
    const baseY=Math.max((availH-totalH)/2,PAD_Y);
    if(o.pinOrigin&&baseOffsetY==null&&visBox)baseOffsetY=baseY;
    const offsetY=((o.pinOrigin&&baseOffsetY!=null)?baseOffsetY:baseY)+INFPAD;
    /* 水平原点一次定稳（2026-11-06）：内容变宽/展开详情不再把已有卡片整体左移——
       首次按视口居中算一次，之后固定；只有容器尺寸变化才重算（onViewportResize）。 */
    const baseX=PAD_X+Math.max(0,(vw-contentW)/2);
    if(o.pinOrigin&&baseOffsetX==null&&visBox&&vw>0)baseOffsetX=baseX;
    const offsetX=((o.pinOrigin&&baseOffsetX!=null)?baseOffsetX:baseX)+INFPAD;
    /* 原点固定后画布要覆盖「原点＋内容」：展开出来的卡片都能滚到/看到。
       无边际模式再在四周各留 INFPAD：画布本身足够大，平移不会撞到边界。 */
    const canvasW=(o.pinOrigin?Math.max(canvasW0,offsetX+contentW):canvasW0)+INFPAD*2;
    const canvasH=(o.pinOrigin?Math.max(canvasH0,offsetY+totalH+PAD_Y*2+reserve):canvasH0)+INFPAD*2;
    const contentLeft=offsetX;
    const contentRight=offsetX+(o.flowColumns?maxRight+24:md*COL_STEP+(COMPACT?190:214));
    const contentTop=offsetY;
    const contentBottom=offsetY+totalH;
    return{offsetY:offsetY,offsetX:offsetX,canvasW:canvasW,canvasH:canvasH,contentW:contentW,contentH:totalH+PAD_Y*2,contentLeft:contentLeft,contentRight:contentRight,contentTop:contentTop,contentBottom:contentBottom,rowH:rowH,rowTop:rowTop};
  }
  function depthOf(n){let d=0;for(let x=n;x&&x!==root;x=x.parent)d++;return d}
  function py(n,L){
    if(n&&n._py!=null)return n._py+(L?L.offsetY:0);
    if(!L||!L.rowH||!L.rowTop)return n._y*ROW_STEP+(L?L.offsetY:0);
    const y=n._y,last=L.rowH.length-1;
    if(last<0)return L.offsetY;
    let i=Math.floor(y);
    if(i<0)i=0;if(i>last)i=last;
    const f=y-i;
    const c0=L.rowTop[i]+L.rowH[i]/2;
    const c1=i<last?(L.rowTop[i+1]+L.rowH[i+1]/2):c0;
    return c0+f*(c1-c0)+L.offsetY;
  }
  function rowHalf(y,L){
    if(!L||!L.rowH||!L.rowH.length)return ROW_STEP/2;
    let i=Math.round(y);
    if(i<0)i=0;if(i>L.rowH.length-1)i=L.rowH.length-1;
    return L.rowH[i]/2;
  }

  /* ---------- 渲染 ---------- */
  function render(){
    if(destroyed)return;
    injectCSS();
    let sl=0,st=0,first=!scrollEl;
    if(!first){sl=scrollEl.scrollLeft;st=scrollEl.scrollTop}
    const L=layout();
    lastLayout=L;
    rowMap=[];
    const z=zoom;
    let h='<div class="dc-scroll"><div class="dc-canvas" style="width:'+(L.canvasW*z)+
      'px;height:'+(L.canvasH*z)+'px;transform:scale('+z+');transform-origin:0 0">';
    h+='<svg class="dc-svg" width="'+L.canvasW+'" height="'+L.canvasH+
      '" viewBox="0 0 '+L.canvasW+' '+L.canvasH+'"></svg>';
    if(o.lanes){                     /* 泳道模式：每个二级节点画一条背景泳道 */
      root.children.filter(showChild).forEach(function(c){
        let mn=1e9,mx=-1e9;
        (function w2(n){const ks=(n.children||[]).filter(showChild);
          if(!ks.length){if(n._y<mn)mn=n._y;if(n._y>mx)mx=n._y;return}
          ks.forEach(w2)})(c);
        c._laneTop=py({_y:mn},L)-rowHalf(mn,L)-4;
        c._laneH=py({_y:mx},L)+rowHalf(mx,L)-c._laneTop+4;
        c._laneColor=o.laneColor?o.laneColor(c):null;
        h+='<div class="dc-lane-bg" style="top:'+c._laneTop+'px;height:'+c._laneH+
          'px;width:'+(L.canvasW-32)+'px'+(c._laneColor?';--cc:'+c._laneColor:'')+'"></div>';
      });
    }
    h+=nodeHtml(root,0,L);
    (function walk(n,d){kidsShown(n,d).forEach(function(c){
      h+=nodeHtml(c,d+1,L);walk(c,d+1)})})(root,0);
    if(addCtx){
      const d=depthOf(addCtx)+(o.lanes?0:1);
      const kids=(addCtx.children||[]).filter(showChild);
      const last=kids.length?kids[kids.length-1]:null;
      const iy=last?py(last,L)+rowHalf(last._y,L)+8:py(addCtx,L);
      h+='<div class="dc-newrow" style="left:'+(L.offsetX+d*COL_STEP-10)+'px;top:'+
        Math.min(iy,L.canvasH-24)+'px">'+
        '<input placeholder="子任务名，回车连续创建" autocomplete="off">'+
        '<span class="nr-hint">Enter 下一个 · Esc 结束</span></div>';
    }
    h+=(o.hint?'<div class="dc-hint">'+o.hint+'</div>':'');
    h+='</div></div>';
    container.innerHTML=h;
    container._rowMap=rowMap;  /* 暴露行映射，供宿主拖拽按索引查找节点 */
    let _cl=L.contentLeft,_cr=L.contentRight,_ct=L.contentTop,_cb=L.contentBottom;
    const _nw=COMPACT?190:214;
    rowMap.forEach(function(n){
      if(n._baseX==null)return;
      const nx=n._baseX+(n._freeDX||0), ny=n._baseY+(n._freeDY||0);
      if(nx<_cl)_cl=nx; if(nx+_nw>_cr)_cr=nx+_nw;
      if(ny-24<_ct)_ct=ny-24; if(ny+24>_cb)_cb=ny+24;
    });
    L.contentLeft=_cl;L.contentRight=_cr;L.contentTop=_ct;L.contentBottom=_cb;
    scrollEl=container.querySelector('.dc-scroll');
    if(first){
      centerContent();                 /* 首次进入：内容居中 */
    }else{
      scrollEl.scrollLeft=sl;scrollEl.scrollTop=st;
      clampScroll();                   /* 重渲染保留用户当前平移位置 */
    }
    bind();
    if(o.offscreenArrow)mountArrow();
    if(o.afterRender)o.afterRender();   /* 宿主挂件（版本窗/探针窗）随内部重绘复位——
                                           内部 render 会清空容器，不重挂就会消失 */
    requestAnimationFrame(function(){paintMosaic();drawLinks();updateArrow();});
    /* 画布一滚，原点变了就重画连线（滚动量常是分数，不重画线就离开像素中心）。按帧合并 */
    scrollEl.addEventListener('scroll',function(){
      if(!destroyed)updateArrow();          /* 箭头即时跟随滚动，不依赖 rAF（后台标签页会被节流） */
      if(linkRAF)return;
      linkRAF=requestAnimationFrame(function(){linkRAF=0;if(!destroyed)drawLinks()});
    },{passive:true});
    /* 入场位移动画 / 宿主随后的滚动锚定改了原点：落定前每 200ms 比一次，变了就按最终原点重画；
       连线只有几十条 path，重画很便宜。
       停的条件：2.5s 后且祖先上没有还在跑的动画。只按时间停不够——标签页切走时动画会暂停，
       回来时早已超时，线就停在动画中途对齐的位置（差零点几像素）；60s 兜底必停。
       先比原点再判停：动画刚结束的那一拍要把最终原点画上，不能先停 */
    if(linkTO)clearInterval(linkTO);
    const born=Date.now();
    const stopWatch=function(){clearInterval(linkTO);linkTO=null};
    const ancestorsAnimating=function(){
      if(typeof document==='undefined'||!document.getAnimations)return false;
      try{
        return document.getAnimations().some(function(a){
          const t=a.effect&&a.effect.target;
          return a.playState==='running'&&t&&t!==container&&t.contains&&t.contains(container);
        });
      }catch(e){return false}
    };
    linkTO=setInterval(function(){
      if(destroyed){stopWatch();return}
      const cvc=container.querySelector('.dc-canvas'),r=cvc&&cvc.getBoundingClientRect();
      if(!r){stopWatch();return}
      if(linkOrigin&&(Math.abs(r.left-linkOrigin.l)>.01||Math.abs(r.top-linkOrigin.t)>.01))drawLinks();
      const age=Date.now()-born;
      if(age>60000||(age>2500&&!ancestorsAnimating()))stopWatch();
    },200);
  }
  /* 卡片底纹：像素海面（5px 方格、波场明暗）；原型页 ascii-blocks-proposal 已归档删除，见 git 历史 */
  function rgbOf(c){
    c=String(c||'').trim();
    var mv=/^var\([^,]+,\s*(#[0-9a-fA-F]{3,8})\s*\)$/.exec(c);
    if(mv)c=mv[1];
    if(c.charAt(0)==='#'){
      var h=c.slice(1);
      if(h.length===3)h=h.charAt(0)+h.charAt(0)+h.charAt(1)+h.charAt(1)+h.charAt(2)+h.charAt(2);
      var v=parseInt(h.slice(0,6),16);
      if(!isNaN(v))return ((v>>16)&255)+','+((v>>8)&255)+','+(v&255);
    }
    var mr=/rgba?\(([^)]+)\)/.exec(c);
    if(mr)return mr[1].split(',').slice(0,3).join(',');
    return '159,180,232';
  }
  function paintMosaic(){
    var cvs=container.querySelectorAll('.dc-node .dc-mos');
    for(var i=0;i<cvs.length;i++){
      var cv=cvs[i],host=cv.parentNode;
      var w=host.clientWidth,h=host.clientHeight;
      if(!w||!h)continue;
      var d2=Math.min(window.devicePixelRatio||1,2);
      cv.width=Math.round(w*d2);cv.height=Math.round(h*d2);
      var ctx=cv.getContext('2d');
      ctx.setTransform(d2,0,0,d2,0,0);
      var rgb=rgbOf(cv.dataset.c);
      var maxA=parseFloat(cv.dataset.a||'0.18');
      var cell=5;
      for(var y=0;y<h;y+=cell){
        for(var x=0;x<w;x+=cell){
          var v=0.5+0.32*Math.sin(x*0.11+y*0.06)+0.18*Math.sin(y*0.27-x*0.04);
          var a=0.04+maxA*Math.max(0,v);
          ctx.fillStyle='rgba('+rgb+','+a.toFixed(3)+')';
          ctx.fillRect(x+0.5,y+0.5,cell-1,cell-1);
        }
      }
    }
  }
  /* 把内容中心对齐到视口中心（只在首次/手动适应时调用；普通平移不再强制回中） */
  function centerContent(){
    if(!scrollEl||!lastLayout)return;
    const z=zoom||1;
    const cw=(lastLayout.contentRight-lastLayout.contentLeft)*z;
    const ch=(lastLayout.contentBottom-lastLayout.contentTop)*z;
    if(cw>scrollEl.clientWidth){
      /* 内容超宽时优先保证根节点可见，右侧继续平移 */
      scrollEl.scrollLeft=Math.max(0,(root._baseX||0)*z-24);
    }else{
      scrollEl.scrollLeft=lastLayout.contentLeft*z-(scrollEl.clientWidth-cw)/2;
    }
    scrollEl.scrollTop=lastLayout.contentTop*z-(scrollEl.clientHeight-ch)/2;
    clampScroll();
  }
  /* 画布平移：只限制在画布自身范围内，不再因为“内容比视口小”而回弹到中心 */
  function clampScroll(){
    if(!scrollEl)return;
    const maxX=Math.max(0,scrollEl.scrollWidth-scrollEl.clientWidth);
    const maxY=Math.max(0,scrollEl.scrollHeight-scrollEl.clientHeight);
    scrollEl.scrollLeft=Math.max(0,Math.min(maxX,scrollEl.scrollLeft));
    scrollEl.scrollTop=Math.max(0,Math.min(maxY,scrollEl.scrollTop));
  }

  /* ---------- 屏幕外箭头 ----------
     所有任务卡都移出视口时，在视口边缘放一个箭头指向整棵任务树的中点；
     点击把整棵树的中点滚回屏幕中央（不是某一张卡）。任务卡有任何一部分在视口内都不出箭头。 */
  function mountArrow(){
    if(!o.offscreenArrow||destroyed)return;
    if(!arrowEl){
      arrowEl=document.createElement('button');
      arrowEl.type='button';
      arrowEl.className='dc-offscreen-arrow';
      arrowEl.title='任务树在屏幕外 · 点击让整棵树回到屏幕中央';
      arrowEl.setAttribute('aria-label','任务树在屏幕外，点击让整棵树回到屏幕中央');
      arrowEl.innerHTML='<span class="dc-arrow-ico">➜</span>';
      arrowEl.addEventListener('click',function(e){
        e.preventDefault();e.stopPropagation();
        centerTree();
      });
    }
    container.appendChild(arrowEl);
    updateArrow();
  }
  /* 屏幕外箭头只认真正的任务卡：版本框 / 区 / 版本组 / 历史版本 / 分隔线这些呈现容器
     不算「任务块」——它们可见不代表有任务块在屏幕里。 */
  function isTaskCard(n){
    return !!(n&&!n._virtualRoot&&!n._vzone&&!n._vgroup&&!n._zoneNode&&!n._vro&&!n._group&&!n._tree&&!n._inlineHint&&!n.__v);
  }
  /* 整棵树（画出来的全部卡片）的包围盒；屏幕坐标 */
  function treeBox(){
    const els=container.querySelectorAll('.dc-node');
    let l=Infinity,t=Infinity,r=-Infinity,b=-Infinity,any=false;
    for(let i=0;i<els.length;i++){
      const rc=els[i].getBoundingClientRect();
      if(rc.width<1&&rc.height<1)continue;
      any=true;
      if(rc.left<l)l=rc.left;
      if(rc.top<t)t=rc.top;
      if(rc.right>r)r=rc.right;
      if(rc.bottom>b)b=rc.bottom;
    }
    return any?{left:l,top:t,right:r,bottom:b,cx:(l+r)/2,cy:(t+b)/2}:null;
  }
  /* 把整棵树的中点对到视口中心：按屏幕上的偏差反算滚动量（除以缩放） */
  function centerTree(){
    if(!scrollEl||destroyed)return;
    const box=treeBox();
    if(!box){updateArrow();return}
    const vr=scrollEl.getBoundingClientRect();
    const dx=box.cx-(vr.left+vr.width/2),dy=box.cy-(vr.top+vr.height/2);
    if(Math.abs(dx)>=1||Math.abs(dy)>=1){
      scrollEl.scrollLeft+=dx/zoom;
      scrollEl.scrollTop+=dy/zoom;
      clampScroll();
    }
    updateArrow();
  }
  function updateArrow(){
    if(!o.offscreenArrow||!arrowEl||destroyed)return;
    if(!scrollEl||!scrollEl.clientWidth||!scrollEl.clientHeight||!container.isConnected){
      arrowEl.style.display='none';return;
    }
    const vr=scrollEl.getBoundingClientRect();
    if(vr.width<2||vr.height<2){arrowEl.style.display='none';return}
    /* 页面转场（视图从下方滑入）时画布只露一条边，这时不出箭头——否则切换页面会闪一下 */
    const winW=(typeof window!=='undefined'&&window.innerWidth)||vr.width;
    const winH=(typeof window!=='undefined'&&window.innerHeight)||vr.height;
    const visW=Math.max(0,Math.min(vr.right,winW)-Math.max(vr.left,0));
    const visH=Math.max(0,Math.min(vr.bottom,winH)-Math.max(vr.top,0));
    if(visW<40||visH<40||visW<vr.width*.8||visH<vr.height*.8){
      arrowEl.style.display='none';return;
    }
    const els=container.querySelectorAll('.dc-node');
    let l=Infinity,t=Infinity,r=-Infinity,b=-Infinity,taskCount=0,visible=false;
    for(let i=0;i<els.length;i++){
      const el=els[i],n=rowMap[+el.dataset.i];
      const rc=el.getBoundingClientRect();
      if(rc.width<1&&rc.height<1)continue;
      /* 包围盒取整棵树（含呈现容器）；可见性只看真实任务卡 */
      if(rc.left<l)l=rc.left;
      if(rc.top<t)t=rc.top;
      if(rc.right>r)r=rc.right;
      if(rc.bottom>b)b=rc.bottom;
      if(isTaskCard(n)){
        taskCount++;
        const ix=Math.min(rc.right,vr.right)-Math.max(rc.left,vr.left);
        const iy=Math.min(rc.bottom,vr.bottom)-Math.max(rc.top,vr.top);
        if(ix>0.5&&iy>0.5){visible=true;break}
      }
    }
    if(taskCount===0||visible){arrowEl.style.display='none';return}
    const cx=(l+r)/2,cy=(t+b)/2;
    const vx=vr.left+vr.width/2,vy=vr.top+vr.height/2;
    const ang=Math.atan2(cy-vy,cx-vx);
    const m=36;
    const px=Math.max(vr.left+m,Math.min(vr.right-m,cx));
    const py=Math.max(vr.top+m,Math.min(vr.bottom-m,cy));
    const cr=container.getBoundingClientRect();
    arrowEl.style.display='flex';
    arrowEl.style.left=(px-cr.left)+'px';
    arrowEl.style.top=(py-cr.top)+'px';
    arrowEl.style.setProperty('--ang',(ang*180/Math.PI).toFixed(1)+'deg');
  }

  function defaultMeta(n){
    const leaf=isLeaf(n);
    if(leaf){
      const hrs='<span class="'+((+n.hours||0)?'':'z')+'" style="'+
        ((+n.hours||0)?'':'color:var(--lx-warn,#D9A13E);')+'">'+round(+n.hours||0)+'h</span>';
      return o.hoursEditable?'<span class="hz" data-role="h">'+hrs+'</span>':hrs;
    }
    return '<span class="sum" title="由子任务汇总">'+round(nodeH(n))+'h · '+leafCount(n)+' 叶</span>';
  }
  function nodeHtml(n,d,L){
    const i=rowMap.length;rowMap.push(n);
    if(o.lanes&&n===root)return'';   /* 泳道模式：根节点不渲染（标题由宿主头部承担） */
    const isLane=o.lanes&&d===1;
    const baseX=isLane?26:(o.lanes?L.offsetX+(d-1)*COL_STEP
      :(o.flowColumns?L.offsetX+(n._colX||0)
      :L.offsetX+(d+((o.colOf&&o.colOf(n))||0))*COL_STEP + (o.colXExtra?(o.colXExtra(n)||0):0)));   /* 宿主逐节点列偏移（版本框→任务拉开） */
    const baseY=isLane?(n._laneTop+13):py(n,L);
    n._baseX=baseX;n._baseY=baseY;
    const x=baseX+(n._freeDX||0), y=baseY+(n._freeDY||0);
    const meta=o.meta?o.meta(n):defaultMeta(n);
    const sel=o.isSelected&&o.isSelected(n)?' sel':'';
    const branch=o.colorOf?o.colorOf(n):null;
    const mark=o.mark?o.mark(n):null;   /* 宿主标记（未排日圆环）：返回悬停说明，假值＝不标 */
    /* 宿主警示徽标（超时未重新分配）：真值渲染红色感叹号；返回字符串时作为悬停说明（模块 14：按超时层级） */
    const al=o.alert?o.alert(n):null;
    const mosC=n.kind==='probe'?'#C9A0E8':(branch||'#8B96F8');
    const mosA=n===root?'0.24':(n.kind==='probe'?'0.20':'0.18');
    /* 宿主自定义节点内容（如 T3 目标版本框）：返回 HTML 时替换默认 名称/元信息/按钮 区 */
    const bodyHTML=o.nodeBody?o.nodeBody(n):null;
    /* 右上角「?」：宿主声明该卡有属性可看时渲染；显隐由 CSS（悬停/选中/检视栏打开）控制。
       点击/拖拽在 bind() 里被排除，不会触发卡片主操作。 */
    const hasHelp=!!(o.helpOf&&bodyHTML==null&&o.helpOf(n));
    return '<div class="dc-node'+(n===root?' root':'')+(n._virtualRoot?' dc-virtual':'')+(isLane?' dc-lane':'')+
      (n.__v&&n.kind==='divider'?' dc-divider':'')+(n.__v&&n.kind==='woodplus'?' dc-woodplus':'')+
      (n.kind==='probe'?' dc-probe':'')+
      (hasHelp?' has-help':'')+
      (o.nodeClass?(' '+o.nodeClass(n)):'')+
      (n.abandoned?' abandoned':'')+sel+
      '" data-i="'+i+'" data-depth="'+d+'" style="left:'+x+'px;top:'+y+'px;'+(isLane?'transform:none':'')+
      (isLane&&n._laneColor?';--cc:'+n._laneColor:'')+(branch?';--dc-c:'+branch:'')+'">'+
      (n.__v?'':'<canvas class="dc-mos" data-c="'+esc(mosC)+'" data-a="'+mosA+'"></canvas>')+
      (bodyHTML!=null?bodyHTML:('<div class="n-name" title="'+esc(n.title)+'">'+(n.kind==='probe'?'◇ ':'')+esc(n.title)+'</div>'+
      ((n.leaf&&n.progress>=1&&!n.abandoned)?'<span class="n-done" title="已完成">👍</span>':'')+
      (n.__v?'':'<div class="n-meta">'+meta+'</div>')+
      (mark?'<span class="n-mark" title="'+esc(mark)+'"></span>':'')+
      (al?'<span class="n-alert" title="'+esc(typeof al==='string'?al:'已超时 · 改排到未过期的周期即消除')+'">!</span>':'')+
      ((!n.abandoned&&!n.__v&&(!o.canPlus||o.canPlus(n)))?'<span class="n-plus" data-role="plus" title="加子级">+</span>':'')+
      /* 卡片尾箭头（宿主 tailOf/onTail）：如 T4 → 选 T1-T3 执行分支 */
      ((!n.abandoned&&!n.__v&&o.tailOf&&o.tailOf(n))?'<span class="n-tail" data-role="tail" title="'+
        esc(o.tailOf(n).title||'')+'">'+esc(o.tailOf(n).label||'➜')+'</span>':'')+
      ((n._hiddenCount&&!n.__v)?'<span class="n-exp" data-role="exp" title="展开更深子级">▸'+(n._hiddenCount>1?'×'+n._hiddenCount:'')+'</span>':'')+
      ((n._expandedShown&&!n.__v)?'<span class="n-exp open" data-role="exp" title="收起子级">▾</span>':'')))+
      (hasHelp?'<button type="button" class="n-help" data-role="help" aria-label="查看属性">?</button>':'')+
      '</div>';
  }
  /* 连线＝锥形枝条 + 实心箭头（2026-12-04 定稿；用户在六格对比页里选的方案 D）：
     · 干线：一条三次贝塞尔，两侧各偏移半个线宽围成实心多边形，线宽从父端 2.6px 收到子端 0.7px，
       呼应任务树「枝干分叉」。同一天的早些时候是 1px 描边的 S 形曲线 + 空心折角：1px 的斜线
       抗锯齿后发虚，线和「>」不像一体。
     · 箭头：5.5×5.6 的实心三角（95% 不透明）。干线尾端伸进三角里 0.8px——两个形状重叠而不是贴边，
       贴边会因抗锯齿露出一条浅缝。父子贴得很近时三角按间距收短，短到放不下干线就只画三角。
     · 起点圆点：父卡出口一个 r=1.5 的圆点（父卡的分支色），盖住几条枝条汇出处半透明叠出的深结；
       宿主用 linkFromEl 指定了别的出口（版本框的版本行）就按出口分别点。
     · 控制距离 min(间距/2, max(10, 落差×.55))：落差小时中段保持水平，不硬扭成一根竖线。
     · 100% 缩放时箭尖 / 端点的 y 仍对齐设备像素。实心形状不像 1px 线那样怕跨像素，对齐只为稳。
       对齐按画布此刻在屏幕上的真实原点算，画布一滚（滚动量常是分数）就重画；入场位移动画改了
       原点，render 末尾的看门狗在它落定后重画。
     · 悬停：干线 / 箭头 / 圆点都是实心件（.dc-rib），高亮＝换成强调色的填充（decomposer.css）。 */
  let linkTO=null,linkOrigin=null,linkRAF=0;
  function drawLinks(){
    const svg=container.querySelector('.dc-svg');
    if(!svg)return;
    svg.innerHTML='';
    const cv=container.querySelector('.dc-canvas');
    const cb=cv.getBoundingClientRect();
    /* 节点 → 卡片元素：一次建表（滚动中每帧重画，不能每个节点都全量扫一遍） */
    const elMap=new WeakMap();
    container.querySelectorAll('.dc-node').forEach(function(el){
      const n=rowMap[+el.dataset.i];
      if(n&&!elMap.has(n))elMap.set(n,el);
    });
    const elOf=n=>elMap.get(n)||null;
    const zz=zoom||1;
    const rel=el=>{const r=el.getBoundingClientRect();
      return{l:(r.left-cb.left)/zz,r:(r.right-cb.left)/zz,y:(r.top-cb.top+r.height/2)/zz}};
    const snap=Math.abs(zz-1)<.001;                  /* 非 100% 缩放不对齐（缩放后本来就没有整像素） */
    const ox=cb.left,oy=cb.top;
    linkOrigin={l:ox,t:oy};
    /* 对齐到设备像素：1 CSS px ＝ dpr 个设备像素。奇数/带小数个设备像素宽 → 落在设备像素中心；
       偶数个（2× 屏）→ 落在像素边界 */
    const dpr=(typeof window!=='undefined'&&+window.devicePixelRatio)||1;
    const half=(dpr%2===0)?0:.5;
    const snX=x=>snap?((Math.round((ox+x)*dpr-half)+half)/dpr-ox):x;
    const snY=y=>snap?((Math.round((oy+y)*dpr-half)+half)/dpr-oy):y;
    const NS='http://www.w3.org/2000/svg';
    const put=function(tag,fill,op,ai,bi){
      const e=document.createElementNS(NS,tag);
      e.setAttribute('class','dc-rib');
      e.style.fill=fill;
      e.setAttribute('fill-opacity',op);
      /* 卡片索引标记——悬停高亮直接连线用（虚拟节点无 id，不用 id 匹配） */
      if(ai!=null)e.dataset.fi=ai;
      if(bi!=null)e.dataset.ti=bi;
      svg.appendChild(e);
      return e;
    };
    const dots=new Map();                            /* 出口圆点：按「父卡 + 出口 y」去重，最后画在最上层 */
    (function walk(n){
      rawKids(n).forEach(c=>{
        if(o.depthLimit&&depthOf(n)+1>=o.depthLimit&&!n._expanded&&!n._forceKids)return;   /* 折叠层不画线 */
        const a=elOf(n),b=elOf(c);
        if(a&&b){
          const p1=rel(a),p2=rel(b);
          const dep=depthOf(c);
          const branch=n._laneColor||(o.colorOf?o.colorOf(c):null);
          const fill=branch||(dep<=1?'#A7AEC0':'#8C94A8');
          let y0=snY(p1.y);
          /* 宿主可指定连线起点元素（如版本框里的版本行）：线从该元素的竖直中点引出 */
          if(o.linkFromEl){
            const le=o.linkFromEl(n,c);
            if(le){const rr=le.getBoundingClientRect();y0=snY((rr.top-cb.top+rr.height/2)/zz)}
          }
          const x0=p1.r,tip=snX(p2.l-1),ty=snY(p2.y),g=tip-x0;   /* 箭尖离卡左缘 1px */
          if(g>=2){                                   /* 贴死 / 重叠（间距不足 2px）不画 */
            const HL=Math.min(RIB_HL,Math.max(2.5,g*.4)),HH=HL*RIB_HH/RIB_HL,base=tip-HL,gb=base-x0;
            if(gb>=1)put('path',fill,RIB_OP,a.dataset.i,b.dataset.i)
              .setAttribute('d',ribbonD(x0,y0,base+Math.min(.8,gb*.3),ty,Math.min(gb*.5,Math.max(10,Math.abs(ty-y0)*.55))));
            put('path',fill,RIB_HOP,a.dataset.i,b.dataset.i).setAttribute('d',headD(tip,ty,HL,HH));
            const dk=a.dataset.i+'|'+y0;
            if(!dots.has(dk))dots.set(dk,{x:x0,y:y0,ai:a.dataset.i,
              fill:n._laneColor||(o.colorOf?o.colorOf(n):null)||'#A7AEC0'});
          }
        }
        walk(c);
      });
    })(root);
    dots.forEach(function(d){
      const e=put('circle',d.fill,RIB_DOP,d.ai,null);
      e.setAttribute('cx',r3(d.x));e.setAttribute('cy',r3(d.y));e.setAttribute('r',RIB_DOT);
    });
  }

  /* ---------- 绑定 ---------- */
  let outsideBound=false,dragSt=null,dragEndAt=0,ghostEl=null;
  /* 多选（2026-12-04，Ctrl/⌘ 点选）：只存真实 id——虚拟壳每次 render 重建，不能存对象。
     宿主用 options.select 开启；没给 canSelect 时沿用拖拽资格（能拖的才能选）；
     给了 groupOf(n) 时选区限同一组（见 selToggle）。 */
  let selKeys=new Set(),selBound=false;
  function selKey(n){return (n&&n._real&&n._real.id!=null)?n._real.id:(n?n.id:null)}
  function selAllowed(n){
    if(!o.select||!n)return false;
    if(o.select.canSelect){try{return !!o.select.canSelect(n)}catch(e){return false}}
    return !o.drag||!o.drag.canDrag||!!o.drag.canDrag(n);
  }
  function selApply(){
    container.querySelectorAll('.dc-node').forEach(function(nd){
      const n=rowMap[+nd.dataset.i];
      nd.classList.toggle('sel',!!n&&selKeys.has(selKey(n)));
    });
  }
  function selChanged(){
    if(o.select&&o.select.onChange){try{o.select.onChange(selKeys.size)}catch(e){}}
  }
  function selClear(){
    if(!selKeys.size)return;
    selKeys.clear();selApply();selChanged();
  }
  function selToggle(n){
    const k=selKey(n);
    /* 宿主给了分组（周页＝卡所在的树）：选区只能落在同一组里——一批操作只有一份撤销快照。
       点到了别的组的卡，选区从这张重新开始（先清再加），不是拒选 */
    if(selKeys.size&&!selKeys.has(k)&&o.select.groupOf){
      let g=null,g0=null;
      try{
        g=o.select.groupOf(n);
        rowMap.forEach(function(r){if(r&&g0==null&&selKeys.has(selKey(r)))g0=o.select.groupOf(r)});
      }catch(e){}
      if(g!=null&&g0!=null&&g!==g0)selKeys.clear();
    }
    if(selKeys.has(k))selKeys.delete(k);else selKeys.add(k);
    selApply();selChanged();
  }
  function selNodes(){
    const out=[];
    rowMap.forEach(function(r){if(r&&selKeys.has(selKey(r)))out.push(r)});
    return out;
  }
  function onSelKey(e){
    if(e.key==='Escape'&&selKeys.size){selClear();e.stopPropagation()}
  }
  function nodeOf(el){
    const nd=el.closest('.dc-node');
    return nd?rowMap[+nd.dataset.i]:null;
  }
  /* 悬停 → 高亮该卡片的直接连线（父→它、它→子；按卡片索引匹配）。
     连线件都带 .dc-rib（枝条 / 箭头是 path，起点圆点是 circle） */
  function hlLinks(idx,on){
    const svg=container.querySelector('.dc-svg');
    if(!svg)return;
    svg.querySelectorAll('.dc-rib').forEach(function(p){
      if(p.dataset.fi==idx||p.dataset.ti==idx){
        if(on)p.classList.add('hl');
        else p.classList.remove('hl');
      }
    });
  }
  function bind(){
    container.querySelectorAll('.dc-node').forEach(function(nd){
      const n=rowMap[+nd.dataset.i];
      nd.addEventListener('mouseenter',function(){hlLinks(nd.dataset.i,true)});
      nd.addEventListener('mouseleave',function(){hlLinks(nd.dataset.i,false)});
      /* 改名已收进右键菜单（2026-11-06）：名称不再双击编辑，整卡点击＝主操作 */
      const pl=nd.querySelector('[data-role="plus"]');
      if(pl){
        pl.addEventListener('pointerdown',e=>e.stopPropagation());
        pl.onclick=function(e){
          e.stopPropagation();
          /* 宿主接管「＋」：探针卡＝Wood/子探针二选一；返回 true 表示已处理 */
          if(o.onPlus){
            try{ if(o.onPlus(n,pl))return; }catch(_){}
          }
          /* v2 交互：点＋ → 先创建节点 → 光标直接在新节点名里；
             空名失焦/Esc = 误触 → 撤销创建（不留"新任务"垃圾节点） */
          /* 新卡由宿主在重渲染后调用 editNode() 聚焦改名（周/月页会重建实例，这里拿不到新 DOM） */
          opDivide(n,{title:''});
        };
      }
      const ex=nd.querySelector('[data-role="exp"]');
      if(ex){
        ex.addEventListener('pointerdown',e=>e.stopPropagation());
        ex.onclick=function(e){
          e.stopPropagation();
          if(n._expandedShown){
            /* ▾ 收起：本子树整体收束 */
            (function w2(x){x._expanded=false;(rawKids(x)||[]).forEach(w2)})(n);
          }else{
            /* ▸ 展开：整棵剩余子树一次性全部展开（含全部深层） */
            (function w3(x){x._expanded=true;(rawKids(x)||[]).forEach(w3)})(n);
          }
          render();                                  /* 纯呈现折叠，不触数据变更 */
        };
      }
      const tl2=nd.querySelector('[data-role="tail"]');
      if(tl2){
        tl2.addEventListener('pointerdown',e=>e.stopPropagation());
        tl2.onclick=function(e){
          e.stopPropagation();
          if(o.onTail)host(()=>o.onTail(n));
        };
      }
      const hh=nd.querySelector('[data-role="h"]');
      if(hh&&o.hoursEditable)hh.addEventListener('click',function(e){
        e.stopPropagation();
        inline(hh,round(+n.hours||0)+'',function(v){opSetHours(n,parseFloat(v)||0)},true);
      });
      /* 单击（非拖拽） */
      nd.addEventListener('click',function(e){
        if(e.target.closest('.n-plus,.n-tail,.n-exp,.hz,.dc-input,.n-help,.n-mark'))return;
        if(Date.now()-dragEndAt<350)return;
        /* Ctrl/⌘ 点＝多选开关（2026-12-04）；普通点击先清选区，再走页面主操作 */
        if(o.select&&(e.ctrlKey||e.metaKey)){
          if(!selAllowed(n))return;
          e.preventDefault();
          selToggle(n);
          return;
        }
        selClear();
        if(o.onClick)host(()=>o.onClick(n));
      });
      /* 拖拽（宿主提供 drag 钩子时启用） */
      if(o.drag){
        nd.addEventListener('pointerdown',function(e){
          if(e.button!==0)return;
          if(e.target.closest('.n-plus,.n-tail,.n-exp,.hz,.n-help,.n-mark')||e.target.tagName==='INPUT')return;
          const canAssign=!o.drag.canDrag||o.drag.canDrag(n);
          const canFree=!!o.drag.free&&(!o.drag.canFreeDrag||o.drag.canFreeDrag(n));
          const canReorder=!!o.reorder&&(!o.reorder.canReorder||o.reorder.canReorder(n));
          if(!canAssign&&!canFree&&!canReorder)return;
          /* 选区：按下的卡不在选区里 → 先清（普通拖一张）；在选区里且多选 → 整包拖。
             Ctrl/⌘ 按住时不清——真实鼠标是 pointerdown → click，先清会把上一次选中的卡丢掉，
             结果永远只能选中一张（2026-12-04 用户报）。 */
          if(selKeys.size&&!selKeys.has(selKey(n))&&!(e.ctrlKey||e.metaKey))selClear();
          let list=[n];
          if(selKeys.size>1&&selKeys.has(selKey(n))){
            const sn=selNodes().filter(function(x){return !o.drag.canDrag||o.drag.canDrag(x)});
            if(sn.indexOf(n)<0)sn.unshift(n);
            if(sn.length>1)list=sn;
          }
          const multi=list.length>1;
          dragSt={n:n,el:nd,px0:e.clientX,py0:e.clientY,moved:false,canAssign:canAssign,
            canFree:canFree,canReorder:canReorder&&!multi,mode:null,list:list,multi:multi,
            freeDX:n._freeDX||0,freeDY:n._freeDY||0};
          window.addEventListener('pointermove',onDragMove);
          window.addEventListener('pointerup',onDragUp);
        });
      }
    });
    const inp=container.querySelector('.dc-newrow input');
    if(inp){
      inp.focus();
      inp.addEventListener('keydown',function(e){
        e.stopPropagation();
        if(e.key==='Enter'){
          const v=inp.value.trim();
          if(!v){addCtx=null;render();return}
          opDivide(addCtx,{title:v,hours:0});
          const nr=container.querySelector('.dc-newrow');
          if(nr&&scrollEl)scrollEl.scrollTo({top:nr.offsetTop-120,behavior:'smooth'});
        }
        if(e.key==='Escape'){addCtx=null;render()}
      });
    }
    if(!outsideBound){
      outsideBound=true;
      document.addEventListener('pointerdown',onOutside,true);
    }
    if(o.select&&!selBound){
      selBound=true;
      document.addEventListener('keydown',onSelKey,true);
    }
    selApply();     /* 重渲染后按 id 恢复选中样式（选区只活在实例里，页面重渲染即清空） */
    /* 新建/改名输入框被延迟重渲染拆掉时：真实节点上的 _editPending/_editDraft 还在——
       重开输入框并带回草稿（用户：改名的成功率不高；新建卡输入框会闪没，2026-12-04） */
    rowMap.forEach(function(n){
      const real=n&&(n._real||n);
      if(real&&real._editPending)beginEdit(n,true);
    });
  }
  function dropAt(px,py2){
    if(!o.drag)return null;
    if(o.drag.dropSelector){
      const els=document.querySelectorAll(o.drag.dropSelector);
      for(let i=0;i<els.length;i++){
        const r=els[i].getBoundingClientRect();
        if(px>=r.left&&px<=r.right&&py2>=r.top&&py2<=r.bottom)return els[i];
      }
    }
    /* 画布对象（货船/码头）没有 DOM 节点：由宿主提供坐标命中测试 */
    if(o.drag.hitTest){
      try{const h=o.drag.hitTest(px,py2);if(h)return h}catch(e){}
    }
    return null;
  }
  function nodeEl(n){
    const els=container.querySelectorAll('.dc-node');
    for(let i=0;i<els.length;i++)if(rowMap[+els[i].dataset.i]===n)return els[i];
    return null;
  }
  /* 新卡聚焦改名（2026-12-04）：宿主在重渲染后按真实节点调用；空名提交 = 撤销这张新卡 */
  function beginEdit(v,resume){
    const nd=nodeEl(v);if(!nd)return false;
    if(nd.querySelector('input.dc-input'))return true;      /* 已经在编辑：不重复开框 */
    const nameEl=nd.querySelector('.n-name');if(!nameEl)return false;
    const real=v._real||v;
    if(real){real._editPending=true;if(real._editDraft==null)real._editDraft=v.title||''}
    const cur=real&&real._editDraft!=null?real._editDraft:(v.title||'');
    nameEl.textContent='';
    inline(nameEl,cur,function(val){
      if(real){real._editPending=false;real._editDraft=null}
      const t=(val||'').trim();
      if(!t){opRemove(v);return}
      if(t===v.title)return;
      v.title=t;opRename(v,t);
    },false,function(val){if(real)real._editDraft=val},!!resume);
    return true;
  }
  function editNode(n){
    if(!n)return false;
    for(let i=0;i<rowMap.length;i++){
      const r=rowMap[i];
      if(r&&(r===n||r._real===n||String(r.id)===String(n.id)))return beginEdit(r);
    }
    return false;
  }
  /* 同级排序落点：只认同一父级、可见兄弟之间的空隙（含最前/最后）。
     返回 {before,after,y,left,right,noop}；不在合法空隙内返回 null。 */
  function reorderGap(n,px,py2){
    if(!o.reorder)return null;
    if(o.reorder.canReorder&&!o.reorder.canReorder(n))return null;
    const siblings=o.reorder.siblingsOf?o.reorder.siblingsOf(n):(n.parent?n.parent.children:[]);
    const sibs=(siblings||[]).filter(showChild);
    if(sibs.length<2)return null;
    const all=[];
    sibs.forEach(function(s){
      const el=nodeEl(s);if(!el)return;
      const r=el.getBoundingClientRect();
      all.push({n:s,el:el,rect:r});
    });
    if(all.length<2)return null;
    all.sort(function(a,b){return a.rect.top-b.rect.top});
    const others=all.filter(function(it){return it.n!==n});
    if(!others.length)return null;
    const left=Math.min.apply(null,all.map(function(it){return it.rect.left}));
    const right=Math.max.apply(null,all.map(function(it){return it.rect.right}));
    if(px<left-28||px>right+28)return null;
    const gaps=[];
    gaps.push({y:others[0].rect.top-8,before:others[0].n,after:false});
    for(let i=0;i<others.length-1;i++)
      gaps.push({y:(others[i].rect.bottom+others[i+1].rect.top)/2,before:others[i+1].n,after:false});
    const last=others[others.length-1];
    gaps.push({y:last.rect.bottom+8,before:null,after:true});
    let best=null;
    gaps.forEach(function(g){
      const d=Math.abs(py2-g.y);
      if(d<=20&&(!best||d<best.d))best={y:g.y,before:g.before,after:g.after,d:d};
    });
    if(!best)return null;
    const idx=all.findIndex(function(it){return it.n===n});
    const next=idx>=0&&all[idx+1]?all[idx+1].n:null;
    const noop=(best.before===next)||(best.before===null&&idx===all.length-1);
    return {before:best.before,after:best.after,y:best.y,left:left,right:right,noop:noop};
  }
  function clearInsert(){
    const el=container.querySelector('.dc-insert');
    if(el)el.remove();
  }
  function showInsert(gap){
    const cv=container.querySelector('.dc-canvas');
    if(!cv)return;
    clearInsert();
    const cr=cv.getBoundingClientRect(),z=zoom||1;
    const line=document.createElement('div');
    line.className='dc-insert';
    line.style.left=((gap.left-cr.left)/z)+'px';
    line.style.top=(((gap.y-cr.top)/z)-1)+'px';
    line.style.width=((gap.right-gap.left)/z)+'px';
    cv.appendChild(line);
  }
  function ensureGhost(){
    if(!ghostEl){ghostEl=document.createElement('div');ghostEl.className='dc-ghost';
      document.body.appendChild(ghostEl)}
    return ghostEl;
  }
  function onDragMove(e){
    if(!dragSt)return;
    if(!dragSt.moved&&Math.abs(e.clientX-dragSt.px0)+Math.abs(e.clientY-dragSt.py0)>4)
      dragSt.moved=true;
    if(!dragSt.moved)return;
    if(dragSt.multi)dragSt.list.forEach(function(x){const e2=nodeEl(x);if(e2)e2.classList.add('dragging')});
    else dragSt.el.classList.add('dragging');
    document.body.classList.add('dc-dragging');
    let hit=null,gap=null,mode=null;
    if(dragSt.canAssign)hit=dropAt(e.clientX,e.clientY);
    if(hit){
      mode='assign';
    }else if(dragSt.canReorder){
      gap=reorderGap(dragSt.n,e.clientX,e.clientY);
      mode=gap?(gap.noop?'noop':'reorder'):'invalid';
    }else if(dragSt.canFree){
      mode='free';
    }else{
      mode='invalid';
    }
    dragSt.mode=mode;
    if(o.drag&&o.drag.onHover){try{o.drag.onHover(mode==='assign'?hit:null)}catch(e){}}
    if(o.drag&&o.drag.dropSelector){
      document.querySelectorAll(o.drag.dropSelector).forEach(function(t){
        t.classList.toggle('dc-drop-in',mode==='assign'&&t===hit)});
    }
    if(mode==='reorder'||mode==='noop')showInsert(gap);
    else clearInsert();
    const g=ensureGhost();
    g.style.display='block';
    g.style.left=(e.clientX+14)+'px';
    g.style.top=(e.clientY-10)+'px';
    g.classList.toggle('bad',mode==='invalid');
    if(mode==='assign'&&dragSt.multi)
      g.textContent=o.drag&&o.drag.ghostListText?o.drag.ghostListText(dragSt.list,hit):(dragSt.list.length+' 项');
    else if(mode==='assign')g.textContent=o.drag&&o.drag.ghostText?o.drag.ghostText(dragSt.n,hit):dragSt.n.title;
    else if(mode==='reorder')g.textContent=dragSt.n.title+' · 同级排序';
    else if(mode==='noop')g.textContent=dragSt.n.title+' · 当前顺序';
    else if(mode==='invalid')g.textContent='不可放置 · 只能同级排序';
    else g.textContent=o.drag&&o.drag.ghostText?o.drag.ghostText(dragSt.n,null):dragSt.n.title;
  }
  function onDragUp(e){
    if(!dragSt)return;
    const d=dragSt;dragSt=null;
    window.removeEventListener('pointermove',onDragMove);
    window.removeEventListener('pointerup',onDragUp);
    document.body.classList.remove('dc-dragging');
    if(o.drag&&o.drag.onHover){try{o.drag.onHover(null)}catch(e){}}
    if(ghostEl){ghostEl.style.display='none';ghostEl.classList.remove('bad')}
    if(o.drag&&o.drag.dropSelector){
      document.querySelectorAll(o.drag.dropSelector).forEach(function(t){t.classList.remove('dc-drop-in')});
    }
    clearInsert();
    if(!d.moved)return;
    dragEndAt=Date.now();
    const hit=d.canAssign?dropAt(e.clientX,e.clientY):null;
    if(hit&&o.drag&&d.multi&&o.drag.onDropList){
      host(()=>o.drag.onDropList(d.list,hit));    /* 多选：交给宿主一次合并写（一步撤销） */
    }else if(hit&&o.drag&&!d.multi&&o.drag.onDrop){
      host(()=>o.drag.onDrop(d.n,hit));
    }else if(d.canReorder&&o.reorder&&o.reorder.onReorder){
      const gap=reorderGap(d.n,e.clientX,e.clientY);
      if(gap&&!gap.noop)host(()=>o.reorder.onReorder(d.n,gap.before,gap.after));
    }else if(o.drag&&o.drag.free&&scrollEl){
      const rect=scrollEl.getBoundingClientRect();
      if(e.clientX>=rect.left&&e.clientX<=rect.right&&e.clientY>=rect.top&&e.clientY<=rect.bottom){
        const z=zoom||1;
        d.n._freeDX=d.freeDX+(e.clientX-d.px0)/z;
        d.n._freeDY=d.freeDY+(e.clientY-d.py0)/z;
      }
    }
    render();                                    /* 落点无效/无操作时恢复卡片 */
  }
  function onOutside(ev){
    if(destroyed){document.removeEventListener('pointerdown',onOutside,true);return}
    if(!container.contains(ev.target))return;
    if(ev.target.closest('.dc-newrow,.n-plus'))return;
    if(selKeys.size&&!(ev.target.closest&&ev.target.closest('.dc-node')))selClear();   /* 点画布空白＝清选区 */
    if(addCtx){addCtx=null;render()}
  }

  /* ---------- 内联编辑（numMode：工时等数字窄框；名称宽框） ---------- */
  function inline(el,cur,done,numMode,onInput,caretEnd){
    const i=document.createElement('input');
    i.className='dc-input';i.value=cur;
    i.style.width=numMode?'52px':'150px';
    el.textContent='';el.appendChild(i);i.focus();
    if(caretEnd){try{i.setSelectionRange(cur.length,cur.length)}catch(e){}}
    else i.select();
    let fin=false;
    const finish=v=>{if(fin)return;fin=true;done(v)};
    i.onblur=()=>finish(i.value.trim()||cur);
    i.onkeydown=e=>{
      if(e.key==='Enter')finish(i.value.trim()||cur);
      if(e.key==='Escape')finish(cur);
      e.stopPropagation();
    };
    if(onInput)i.oninput=function(){onInput(i.value)};
  }

  /* 本组件零依赖，所以自带一份 HTML 转义（与 utils.escHtml 同规则）。结果既用于文本也用于
     属性值（title="…"）——此前这份不转义引号，标题里带一个 " 就能拼出额外的属性。 */
  function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;').replace(/"/g,'&quot;').replace(/'/g,'&#39;')}
  function round(v){return Math.round((+v||0)*10)/10}

  function fit(){
    if(!scrollEl||!lastLayout)return;
    const vw=scrollEl.clientWidth, vh=scrollEl.clientHeight;
    /* 手动“适应画布”仍可缩放；默认不再随任务数量自动缩小。
       宿主可用 fitMinZoom 放宽下限（小面板要一次看全整棵子树）。 */
    const minZ=(o.fitMinZoom!=null)?o.fitMinZoom:(COMPACT?0.8:0.7);
    const z=Math.max(minZ,Math.min(1.2,Math.min(vw/lastLayout.contentW,vh/lastLayout.contentH)));
    zoom=z;
    render();
    scrollEl=container.querySelector('.dc-scroll');
    if(scrollEl)centerContent();
  }
  function zoomBy(d){
    zoom=Math.max(.5,Math.min(1.6,zoom+d));
    render();
    scrollEl=container.querySelector('.dc-scroll');
    if(scrollEl)centerContent();
  }
  /* 宿主指定缩放（展开分支后「看全详情」用）：只重绘，不自动回中——
     滚动位置由宿主锚定，保证被展开的卡片屏幕位置不动 */
  function setZoom(z){
    zoom=Math.max(.45,Math.min(1.6,+z||1));
    render();
    scrollEl=container.querySelector('.dc-scroll');
  }
  function onViewportResize(){
    if(viewportTO)clearTimeout(viewportTO);
    viewportTO=setTimeout(function(){
      if(destroyed)return;
      zoom=baseZoom();
      baseOffsetX=null;baseOffsetY=null;
      render();
      requestAnimationFrame(function(){if(!destroyed)centerContent()});
    },120);
  }
  function getData(){return root}
  function destroy(){
    destroyed=true;
    if(viewportTO){clearTimeout(viewportTO);viewportTO=null}
    if(linkTO){clearInterval(linkTO);linkTO=null}
    if(linkRAF){cancelAnimationFrame(linkRAF);linkRAF=0}
    if(typeof window!=='undefined')window.removeEventListener('resize',onViewportResize);
    if(fitRO){fitRO.disconnect();fitRO=null}
    if(visRO){visRO.disconnect();visRO=null}
    if(outsideBound){document.removeEventListener('pointerdown',onOutside,true);outsideBound=false}
    if(selBound){document.removeEventListener('keydown',onSelKey,true);selBound=false}
    selKeys.clear();
    if(ghostEl)ghostEl.remove();
    if(arrowEl){arrowEl.remove();arrowEl=null}
    container.innerHTML='';
  }

  render();
  let fitRO=null;
  if(o.autoFit){
    fitRO=new ResizeObserver(function(){
      if(destroyed)return;
      clearTimeout(fitRO._t);
      fitRO._t=setTimeout(function(){if(!destroyed)fit()},120);
    });
    fitRO.observe(container);
    requestAnimationFrame(function(){if(!destroyed)fit()});
  }
  /* 首次可见时补一次居中（防止视图先渲染在 display:none 里，尺寸为 0） */
  let centeredOnce=false,visRO=null;
  if(scrollEl&&scrollEl.clientWidth>0&&scrollEl.clientHeight>0)centeredOnce=true;
  if(!centeredOnce){
    visRO=new ResizeObserver(function(){
      if(destroyed)return;
      if(scrollEl&&scrollEl.clientWidth>0&&scrollEl.clientHeight>0){
        centeredOnce=true;
        centerContent();
        visRO.disconnect();visRO=null;
      }
    });
    visRO.observe(container);
  }
  if(typeof window!=='undefined')window.addEventListener('resize',onViewportResize);
  /* ---- 一次性：右键拖动/空白左键拖动 → 画布平移（替代滚动条） ----
     panFromNode：左键从卡片上也能平移（小面板/无拖拽语义的画布用，如分支详情下探）。
     交互件（＋/×/输入框）不参与，仍走自身点击。 */
  if(!container._panBound){
    container._panBound=true;
    container.addEventListener('pointerdown',function(e){
      var se=container.querySelector('.dc-scroll');
      if(!se)return;
      if(e.target.closest&&e.target.closest('.dc-offscreen-arrow'))return;   /* 箭头自己处理点击 */
      var isCtrl=e.target.closest('.n-plus,.dc-input,.dc-newrow');
      var isCard=!!(e.target.closest('.dc-node')&&!isCtrl);
      var isRight=e.button===2;
      var isBlank=e.button===0&&!e.target.closest('.dc-node');
      var fromNode=o.panFromNode&&e.button===0&&isCard;
      if(!isRight&&!isBlank&&!fromNode)return;
      if(isRight)e.preventDefault();
      se.classList.add('panning');
      var sx=e.clientX,sy=e.clientY,ssl=se.scrollLeft,sst=se.scrollTop;
      var panBlank=isBlank,panMoved=false;
      function mv(ev){
        /* 微动阈值：位移<4px 视为点击（不滚动画布）——否则点卡的轻微手抖
           会挪动画布、改变元素落点，click 事件不再产生（点击=无声失效） */
        if(Math.abs(ev.clientX-sx)+Math.abs(ev.clientY-sy)<4)return;
        panMoved=true;
        se.scrollLeft=ssl-(ev.clientX-sx);
        se.scrollTop=sst-(ev.clientY-sy);
        clampScroll();
      }
      function up(){
        se.classList.remove('panning');
        window.removeEventListener('pointermove',mv);
        window.removeEventListener('pointerup',up);
        /* 点空白收束（2026-11-05）：空白处原地点击（未拖动）＝收起全部层级展开 */
        if(panBlank&&!panMoved){
          let any=false;
          (function w4(x){if(x._expanded){x._expanded=false;any=true}(rawKids(x)||[]).forEach(w4)})(root);
          if(any)render();
        }
      }
      window.addEventListener('pointermove',mv);
      window.addEventListener('pointerup',up);
    });
    /* 滚轮三段（2026-11-06）：滚轮=上下 · Shift+滚轮=左右 · Ctrl/Cmd+滚轮=缩放。
       画板本身 overflow:hidden（拖拽平移），滚轮改为手动驱动 scrollLeft/scrollTop。 */
    container.addEventListener('wheel',function(e){
      const se=container.querySelector('.dc-scroll');
      if(!se)return;
      if(e.ctrlKey||e.metaKey){
        e.preventDefault();                        /* 拦下浏览器整页缩放 */
        zoomBy(e.deltaY<0?.08:-.08);
        return;
      }
      e.preventDefault();
      if(e.shiftKey){                              /* Shift+滚轮＝左右移动 */
        se.scrollLeft+=(e.deltaY||e.deltaX);
        return;
      }
      if(Math.abs(e.deltaX)>Math.abs(e.deltaY)){   /* 横向滚动手势（触控板）＝左右 */
        se.scrollLeft+=e.deltaX;
        return;
      }
      /* 普通滚轮＝只上下移动：到顶/到底自然停住，不再转横向（2026-11-06 修订） */
      se.scrollTop+=e.deltaY;
    },{passive:false});
    container.addEventListener('contextmenu',function(e){
      e.preventDefault();
    });
  }
  function elOfNode(n){                            /* 节点→DOM（宿主锚定弹层用，如根卡树切换菜单） */
    const els=container.querySelectorAll('.dc-node');
    for(let i=0;i<els.length;i++)if(rowMap[+els[i].dataset.i]===n)return els[i];
    return null;
  }
  function reveal(n){                              /* 把某张卡滚到视口中央，返回它的 DOM（宿主定位用；没画出来返回 null） */
    const el=elOfNode(n);
    if(!el||!scrollEl)return null;
    /* 画布带缩放变换：按实测偏差逼近（除以缩放系数），再夹回画布范围 */
    for(let k=0;k<2;k++){
      const r=el.getBoundingClientRect(),s=scrollEl.getBoundingClientRect();
      const dx=(r.left+r.width/2)-(s.left+s.width/2),dy=(r.top+r.height/2)-(s.top+s.height/2);
      if(Math.abs(dx)<1&&Math.abs(dy)<1)break;
      scrollEl.scrollLeft+=dx/zoom;scrollEl.scrollTop+=dy/zoom;
      clampScroll();
    }
    updateArrow();
    return el;
  }
  return{render:render,getData:getData,destroy:destroy,fit:fit,zoomBy:zoomBy,
    getZoom:function(){return zoom},setZoom:setZoom,
    divide:opDivide,rename:opRename,setHours:opSetHours,remove:opRemove,
    nodeOfEl:function(el){                            /* DOM→节点（宿主右键菜单用） */
      const nd=el&&el.closest?el.closest('.dc-node'):null;
      return nd?rowMap[+nd.dataset.i]:null;
    },
    editNode:editNode,                                /* 重渲染后聚焦某张卡改名（周/月新建卡用） */
    elOfNode:elOfNode,
    reveal:reveal};
}
