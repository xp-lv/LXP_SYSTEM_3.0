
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
     —— 拖拽钩子（把节点拖到宿主指定的落点元素上）——
     drag: { canDrag(node), dropSelector, ghostText(node,dropEl), onDrop(node,dropEl) },
   })
   返回 {render, getData, destroy, divide, rename, setHours, remove}
   ============================================================ */

export function createDecomposer(container, opts){
  const o=Object.assign({hoursEditable:true,height:'480px',lanes:false,padBottom:0,
    hint:'悬停节点点＋加子级 · 双击改名 · 悬停×删除 · 叶子工时点改 · 画布随内容自动扩展'},opts||{});
  const root=o.data;
  if(!root)throw new Error('decomposer: 缺少 data（根节点）');
  const COMPACT=!!o.compact;
  if(COMPACT)container.classList.add('dc-compact');
  const PAD_X=COMPACT?54:70,PAD_Y=COMPACT?44:56,COL_STEP=COMPACT?210:252,ROW_STEP=COMPACT?70:76,FREE_PAD=COMPACT?200:260;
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

  /* ---------- 收口包装：op → onChange → 由调用方决定重渲染 ---------- */
  function opDivide(parent,fields){
    const c=OPS.divide(parent,fields);
    if(c&&!c.parent)c.parent=parent;          /* 宿主实现可能不带 parent 回填 */
    emit('divide',c);
    render();
    return c;
  }
  function opRemove(node){
    const ok=OPS.remove(node);
    if(ok){if(addCtx===node||isAncestor(node,addCtx))addCtx=null;
      emit('remove',node);render()}
    return ok;
  }
  function opRename(node,title){OPS.rename(node,title);emit('rename',node);render()}
  function opSetHours(node,h){OPS.setHours(node,h);emit('hours',node);render()}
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
  function layout(){
    let slot=0,md=0,maxRight=0,detailRows=0;   /* detailRows＝浮动详情实际占到的行（画布高度要算上） */
    (function walk(n,d,px){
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
    const totalH=Math.max(slot,detailRows)*ROW_STEP;
    const contentW=o.flowColumns
      ?PAD_X*2+maxRight+40
      :PAD_X*2+(md+1)*COL_STEP+40;
    const reserve=o.padBottom||0;
    /* 自由画布：四周预留 FREE_PAD 余量——内容不足视口大小时也能上下左右拖动。
       视口取值以窗口宽为上限（宿主容器一旦缺 min-width:0 约束会被内容撑爆，
       clientWidth 出现百万像素级正反馈——clamp 住，宁可少留余量不可爆炸）。 */
    const winW=(typeof window!=='undefined'&&window.innerWidth)||1600;
    const vw=Math.min((container.clientWidth||0)+FREE_PAD*2,winW*1.5);
    const vh=(container.clientHeight||parseInt(o.height)||480)+FREE_PAD*2;
    const canvasW0=Math.max(contentW,vw);
    const canvasH0=Math.max(totalH+PAD_Y*2+reserve,vh);
    const availH=canvasH0-reserve;   /* padBottom=底部预留区（如浮动泡泡），内容不占 */
    /* 内容高过视口时居中会出负偏移——钳制到 PAD_Y，保证树顶不被顶出可视区（2026-11-06） */
    /* 垂直原点同口径（2026-11-06）：首次居中后固定，展开详情只向下/两侧生长，
       已有卡片屏幕位置不变（滚动锚定由宿主做最后补偿） */
    const visBox=container.clientWidth>0&&container.clientHeight>0;
    const baseY=Math.max((availH-totalH)/2,PAD_Y)+ROW_STEP/2;
    if(o.pinOrigin&&baseOffsetY==null&&visBox)baseOffsetY=baseY;
    const offsetY=(o.pinOrigin&&baseOffsetY!=null)?baseOffsetY:baseY;
    /* 水平原点一次定稳（2026-11-06）：内容变宽/展开详情不再把已有卡片整体左移——
       首次按视口居中算一次，之后固定；只有容器尺寸变化才重算（onViewportResize）。 */
    const baseX=PAD_X+Math.max(0,(vw-contentW)/2);
    if(o.pinOrigin&&baseOffsetX==null&&visBox&&vw>0)baseOffsetX=baseX;
    const offsetX=(o.pinOrigin&&baseOffsetX!=null)?baseOffsetX:baseX;
    /* 原点固定后画布要覆盖「原点＋内容」：展开出来的卡片都能滚到/看到 */
    const canvasW=o.pinOrigin?Math.max(canvasW0,offsetX+contentW):canvasW0;
    const canvasH=o.pinOrigin?Math.max(canvasH0,offsetY+totalH+PAD_Y*2+reserve):canvasH0;
    const contentLeft=offsetX;
    const contentRight=offsetX+(o.flowColumns?maxRight+24:md*COL_STEP+(COMPACT?190:214));
    const contentTop=offsetY-ROW_STEP/2;
    const contentBottom=offsetY+Math.max(0,slot-1)*ROW_STEP+ROW_STEP/2;
    return{offsetY:offsetY,offsetX:offsetX,canvasW:canvasW,canvasH:canvasH,contentW:contentW,contentH:totalH+PAD_Y*2,contentLeft:contentLeft,contentRight:contentRight,contentTop:contentTop,contentBottom:contentBottom};
  }
  function depthOf(n){let d=0;for(let x=n;x&&x!==root;x=x.parent)d++;return d}
  function py(n,L){return n._y*ROW_STEP+L.offsetY}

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
        c._laneTop=mn*ROW_STEP+L.offsetY-ROW_STEP/2-4;
        c._laneH=(mx-mn+1)*ROW_STEP+8;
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
      const iy=kids.length?py(kids[kids.length-1],L)+ROW_STEP:py(addCtx,L);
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
    if(o.afterRender)o.afterRender();   /* 宿主挂件（版本窗/探针窗）随内部重绘复位——
                                           内部 render 会清空容器，不重挂就会消失 */
    requestAnimationFrame(function(){paintMosaic();drawLinks();});
  }
  /* 卡片底纹：与 assets/ascii-blocks-proposal 同一套像素海面（5px 方格、波场明暗） */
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
    const broken=!!(o.brokenTip&&o.brokenTip(n));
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
      (n.abandoned?' abandoned':'')+(broken?' broken-tip':'')+sel+
      '" data-i="'+i+'" data-depth="'+d+'" style="left:'+x+'px;top:'+y+'px;'+(isLane?'transform:none':'')+
      (isLane&&n._laneColor?';--cc:'+n._laneColor:'')+(branch?';--dc-c:'+branch:'')+'">'+
      (n.__v?'':'<canvas class="dc-mos" data-c="'+esc(mosC)+'" data-a="'+mosA+'"></canvas>')+
      (bodyHTML!=null?bodyHTML:('<div class="n-name" title="'+esc(n.title)+'">'+(n.kind==='probe'?'◇ ':'')+esc(n.title)+'</div>'+
      ((n.leaf&&n.progress>=1&&!n.abandoned)?'<span class="n-done" title="已完成">👍</span>':'')+
      (n.__v?'':'<div class="n-meta">'+meta+'</div>')+
      ((o.badge&&o.badge(n))?'<span class="n-dot" title="未落日"></span>':'')+
      ((o.alert&&o.alert(n))?'<span class="n-alert" title="已逾期 · 补到今天或以后即消除">!</span>':'')+
      ((!n.abandoned&&!n.__v&&(!o.canPlus||o.canPlus(n)))?'<span class="n-plus" data-role="plus" title="加子级">+</span>':'')+
      /* 卡片尾箭头（宿主 tailOf/onTail）：如 T4 → 选 T1-T3 执行分支 */
      ((!n.abandoned&&!n.__v&&o.tailOf&&o.tailOf(n))?'<span class="n-tail" data-role="tail" title="'+
        esc(o.tailOf(n).title||'')+'">'+esc(o.tailOf(n).label||'➜')+'</span>':'')+
      ((n._hiddenCount&&!n.__v)?'<span class="n-exp" data-role="exp" title="展开更深子级">▸'+(n._hiddenCount>1?'×'+n._hiddenCount:'')+'</span>':'')+
      ((n._expandedShown&&!n.__v)?'<span class="n-exp open" data-role="exp" title="收起子级">▾</span>':'')))+
      (hasHelp?'<button type="button" class="n-help" data-role="help" aria-label="查看属性">?</button>':'')+
      '</div>';
  }
  function drawLinks(){
    const svg=container.querySelector('.dc-svg');
    if(!svg)return;
    svg.innerHTML='';
    const cv=container.querySelector('.dc-canvas');
    const cb=cv.getBoundingClientRect();
    const elCache=new Map();
    const elOf=n=>{
      if(elCache.has(n))return elCache.get(n);
      let r=null;
      const els=container.querySelectorAll('.dc-node');
      for(let i=0;i<els.length;i++)if(rowMap[+els[i].dataset.i]===n){r=els[i];break}
      elCache.set(n,r);return r};
    const zz=zoom||1;
    const rel=el=>{const r=el.getBoundingClientRect();
      return{l:(r.left-cb.left)/zz,r:(r.right-cb.left)/zz,y:(r.top-cb.top+r.height/2)/zz}};
    (function walk(n){
      rawKids(n).forEach(c=>{
        if(o.depthLimit&&depthOf(n)+1>=o.depthLimit&&!n._expanded&&!n._forceKids)return;   /* 折叠层不画线 */
        const a=elOf(n),b=elOf(c);
        if(a&&b){
          const p1=rel(a),p2=rel(b);
          const dep=depthOf(c);
          const branch=n._laneColor||(o.colorOf?o.colorOf(c):null);
          const stroke=branch||(dep<=1?'rgba(167,174,192,.62)':'rgba(140,148,168,.52)');
          const op=n._laneColor?.30:(dep<=1?.40:.28);
          const p=document.createElementNS('http://www.w3.org/2000/svg','path');
          const mx=(p1.r+p2.l)/2;
          /* 宿主可指定连线起点元素（如版本框里的版本行）：线从该元素的竖直中点引出 */
          let sy=p1.y;
          if(o.linkFromEl){
            const le=o.linkFromEl(n,c);
            if(le){const rr=le.getBoundingClientRect();sy=(rr.top-cb.top+rr.height/2)/zz}
          }
          p.setAttribute('d','M'+p1.r+' '+sy+' C'+mx+' '+sy+' '+mx+' '+p2.y+' '+p2.l+' '+p2.y);
          p.setAttribute('class','dc-edge');
          p.style.stroke=stroke;
          p.setAttribute('stroke-opacity',op);
          p.dataset.fi=a.dataset.i;p.dataset.ti=b.dataset.i;  /* 卡片索引标记——悬停高亮直接连线用（虚拟节点无 id，不用 id 匹配） */
          svg.appendChild(p);
          /* 开放 V 形箭头：飞书画板的“细线折角”，不是实心三角 */
          const ar=document.createElementNS('http://www.w3.org/2000/svg','path');
          ar.setAttribute('d','M'+(p2.l-8)+' '+(p2.y-4.5)+' L'+p2.l+' '+p2.y+' L'+(p2.l-8)+' '+(p2.y+4.5));
          ar.setAttribute('class','dc-arrow');
          ar.style.stroke=stroke;
          ar.setAttribute('stroke-opacity',op);
          ar.dataset.fi=a.dataset.i;ar.dataset.ti=b.dataset.i;
          svg.appendChild(ar);
        }
        walk(c);
      });
    })(root);
  }

  /* ---------- 绑定 ---------- */
  let outsideBound=false,dragSt=null,dragEndAt=0,ghostEl=null;
  function nodeOf(el){
    const nd=el.closest('.dc-node');
    return nd?rowMap[+nd.dataset.i]:null;
  }
  /* 悬停 → 高亮该卡片的直接连线（父→它、它→子；按卡片索引匹配） */
  function hlLinks(idx,on){
    const svg=container.querySelector('.dc-svg');
    if(!svg)return;
    svg.querySelectorAll('path').forEach(function(p){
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
          var child=opDivide(n,{title:''});
          if(child){
            /* render 后找到新节点，进入改名编辑（不滚动画布——新节点就在父节点旁边，本来就在视野内） */
            requestAnimationFrame(function(){
              var els=container.querySelectorAll('.dc-node');
              for(var i=0;i<els.length;i++){
                if(rowMap[+els[i].dataset.i]===child){
                  var nameEl=els[i].querySelector('.n-name');
                  if(nameEl){
                    nameEl.textContent='';
                    inline(nameEl,'',function(v){
                      var t=v.trim();
                      if(!t){opRemove(child);return}
                      child.title=t;opRename(child,t);
                    });
                  }
                  break;
                }
              }
            });
          }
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
          if(o.onTail)o.onTail(n);
        };
      }
      const hh=nd.querySelector('[data-role="h"]');
      if(hh&&o.hoursEditable)hh.addEventListener('click',function(e){
        e.stopPropagation();
        inline(hh,round(+n.hours||0)+'',function(v){opSetHours(n,parseFloat(v)||0)},true);
      });
      /* 单击（非拖拽） */
      nd.addEventListener('click',function(e){
        if(e.target.closest('.n-plus,.n-tail,.n-exp,.hz,.dc-input,.n-help'))return;
        if(Date.now()-dragEndAt<350)return;
        if(o.onClick)o.onClick(n);
      });
      /* 拖拽（宿主提供 drag 钩子时启用） */
      if(o.drag){
        nd.addEventListener('pointerdown',function(e){
          if(e.button!==0)return;
          if(e.target.closest('.n-plus,.n-tail,.n-exp,.hz,.n-help')||e.target.tagName==='INPUT')return;
          const canAssign=!o.drag.canDrag||o.drag.canDrag(n);
          const canFree=!!o.drag.free&&(!o.drag.canFreeDrag||o.drag.canFreeDrag(n));
          const canReorder=!!o.reorder&&(!o.reorder.canReorder||o.reorder.canReorder(n));
          if(!canAssign&&!canFree&&!canReorder)return;
          dragSt={n:n,el:nd,px0:e.clientX,py0:e.clientY,moved:false,canAssign:canAssign,
            canFree:canFree,canReorder:canReorder,mode:null,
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
    dragSt.el.classList.add('dragging');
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
    if(mode==='assign')g.textContent=o.drag&&o.drag.ghostText?o.drag.ghostText(dragSt.n,hit):dragSt.n.title;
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
    if(hit&&o.drag&&o.drag.onDrop){
      o.drag.onDrop(d.n,hit);
    }else if(d.canReorder&&o.reorder&&o.reorder.onReorder){
      const gap=reorderGap(d.n,e.clientX,e.clientY);
      if(gap&&!gap.noop)o.reorder.onReorder(d.n,gap.before,gap.after);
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
    if(addCtx){addCtx=null;render()}
  }

  /* ---------- 内联编辑（numMode：工时等数字窄框；名称宽框） ---------- */
  function inline(el,cur,done,numMode){
    const i=document.createElement('input');
    i.className='dc-input';i.value=cur;
    i.style.width=numMode?'52px':'150px';
    el.textContent='';el.appendChild(i);i.focus();i.select();
    let fin=false;
    const finish=v=>{if(fin)return;fin=true;done(v)};
    i.onblur=()=>finish(i.value.trim()||cur);
    i.onkeydown=e=>{
      if(e.key==='Enter')finish(i.value.trim()||cur);
      if(e.key==='Escape')finish(cur);
      e.stopPropagation();
    };
  }

  function esc(s){return String(s).replace(/&/g,'&amp;').replace(/</g,'&lt;').replace(/>/g,'&gt;')}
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
    if(typeof window!=='undefined')window.removeEventListener('resize',onViewportResize);
    if(fitRO){fitRO.disconnect();fitRO=null}
    if(visRO){visRO.disconnect();visRO=null}
    if(outsideBound){document.removeEventListener('pointerdown',onOutside,true);outsideBound=false}
    if(ghostEl)ghostEl.remove();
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
  return{render:render,getData:getData,destroy:destroy,fit:fit,zoomBy:zoomBy,
    getZoom:function(){return zoom},setZoom:setZoom,
    divide:opDivide,rename:opRename,setHours:opSetHours,remove:opRemove,
    nodeOfEl:function(el){                            /* DOM→节点（宿主右键菜单用） */
      const nd=el&&el.closest?el.closest('.dc-node'):null;
      return nd?rowMap[+nd.dataset.i]:null;
    },
    elOfNode:function(n){                             /* 节点→DOM（宿主锚定弹层用，如根卡树切换菜单） */
      const els=container.querySelectorAll('.dc-node');
      for(let i=0;i<els.length;i++)if(rowMap[+els[i].dataset.i]===n)return els[i];
      return null;
    }};
}
