/* ================= ASCII 海饰层（ascii-sea.js） =================
   P1/P2/P3 的装饰性 ASCII 水景，全部走 #decoSea 画布（chrome 层，页面之下）：
     · plan  ：左下 4 条货运船头
     · month ：左下 N 条货运船头（N = 当前查看月份的周数，动态）
     · week  ：左下像素码头群（7 座码头 + 礁石拍浪 + 今天的小船，见 week-docks-pixel）
   左上角返回按钮 = #backBoat 竞速艇（仅 month/week 显示，点击派发 deco-back 事件）。
   循环：定时器 33ms 驱动（本宿主 rAF 会饿死；海面主循环的帧泵已在强制重绘）。
   装饰件永不影响应用本体：失败仅告警。 */

import {monthWeeks, today} from './calendar.js';
import {CUR_SHIP} from './cursors.js';
import {SEA_T} from './transitions.js';
import {store} from './store.js';
import {drawWeekPixelDocks,weekDocksViewport,weekDockHitAreas} from './week-docks-pixel.js';

var decoCv=null,backCv=null,dctx=null,bctx=null;
var mode='plan';
/* —— 性能（无损）：每帧重复的只读样式/布局查询全部缓存，返回值与直读完全一致 —— */
var _decoFont=null;            /* 画布字体族：静态值，读一次 */
var _blockFont={};             /* 各画布字体族（asciiBlocksAt 用），按 id 缓存 */
var _stripCache={h:0,at:0};    /* 月度海面条高度：CSS 固定 120px，1s 兜底刷新 */
function seastripH(now){
  if(now-_stripCache.at>1000){
    var el=document.querySelector('#viewMonth .mp-seastrip');
    var h=el?el.getBoundingClientRect().height:120;
    _stripCache={h:(h||120),at:now};   /* 月度页隐藏时 rect=0 → 回落 120，避免切页瞬间船位跳变 */
  }
  return _stripCache.h;
}

/* 各画布字体族缓存：cachedFont(cv) 为静态值，按 id 记住（无损） */
function cachedFont(cvEl){
  var k=cvEl&&cvEl.id;
  if(k&&_blockFont[k])return _blockFont[k];
  var f=getComputedStyle(cvEl).fontFamily;
  if(k)_blockFont[k]=f;
  return f;
}

/* 复用式离屏画布（无损）：船体低分辨率栅格化不再逐帧 createElement——分配+GC 是帧尖刺来源。
   槽 0=运动货船路径，槽 1=返回小船/大货轮（互不嵌套，防踩踏）。
   ⚠ 尺寸必须精确等于 w×h（与原「每帧新建画布」语义一致）：调用方用 5 参
   drawImage(low, dx,dy, dw,dh) 会绘制**整张源画布**——画布若大于 w×h，
   旧内容会被一起压进船位（曾导致船模型错乱）。尺寸不变时手动整幅清空。 */
var _scratch=[null,null,null];
function scratchCv(slot){return _scratch[slot]}
function scratchLow(slot,w,h){
  var cv=_scratch[slot];
  if(!cv){cv=document.createElement('canvas');_scratch[slot]=cv;}
  if(cv.width!==w||cv.height!==h){cv.width=w;cv.height=h;}   /* 赋值即清空+重置上下文 */
  var c=cv.getContext('2d');
  c.setTransform(1,0,0,1,0,0);
  c.clearRect(0,0,w,h);                                      /* 尺寸未变时也要清掉上一帧内容 */
  c.imageSmoothingEnabled=false;
  return c;
}
var shipCount=4;
var shipWeeks=[];      /* 每艘船对应的周 key（点击船→进该周） */
var shipHits=[];       /* 每帧的船包围盒（画布坐标） */
var dockHits=[];       /* 每帧的码头包围盒（画布坐标） */
var weekDockLevels=null;  /* 每座码头的堆积等级 0~10（按码头序号；由周视图按当日工时写入） */
var dropHover=null;       /* 拖拽悬停的画布目标 {kind:'ship'|'dock',idx} */
var W=0,H=0,dpr=1,cw=6,ch=9,cols=0,rows=0;
var rings=[],sprays=[];
var shipCache=null,shipCacheCtx=null;   /* 月度小货船离屏缓存（防闪烁） */
var shipImgsEnter=-1;                     /* 月度小船就绪事件键（旧的逐船预渲染图已取消，统一走静态模型） */
var shipExitT=0;                           /* 月度页离场：小货船按随机速度向前开出去 */
var shipExitSpeeds=[];                     /* 本次离场：每艘小货船的速度（4 档随机分配） */
var shipExitDelays=[];                     /* 每艘船的出发延迟：留两艘等镜头到位后再开 */
var EXIT_SPEEDS=[420,560,740,960];
var shipEntryTotal=2000;                   /* 底部入场总时长（预演含切页等待，页内可见段仍为 2s） */
var SHIP_V0=400;                           /* 小货船入场初速度 px/s（所有船一致） */
/* 末段减速距离 = 一截船身（按每艘船的实际长度 L 计算） */
var shipMotions=null;                      /* 本次入场每艘船的分段运动参数（按实际船位动态计算） */
var shipMotionsKey='';
var shipEntryDur=800;                      /* 单船入场时长：按“下一艘在上一艘走到一半时出发”反推 */
var SHIP_RIGHT_DUR=SEA_T.shipRight;                   /* 周度→月度：右上角弧线入场的单船时长（旧版 1s 偏快） */
var shipEntryStep=400;                     /* 相邻两艘的出发间隔（= 单船时长 × 0.2063） */
var shipEntryRanks=[];                     /* 本次入场的先后顺序（随机打乱） */
var shipEntryRight=false;                  /* 周度→月度：小货船从右侧滑入 */
var shipCountReady=false;                  /* 当月周数是否已算出（未算出前不画小船，避免数量先错后变） */
var shipEnterT=0,backEnterT=0;             /* 入场动画起点（货船从底部开出 / 单人船从左侧划入） */
var backExitT=0;                           /* 单人船出场起点（点返回→横着划回去） */
var weekEnterT=0;
var weekDocksEarly=false;   /* 月度→周度：码头提前在月度页退场期间升起 */
var weekExitT=0;
var monthEntryPreview=false;
var monthPreviewUsed=false;   /* 本次月度入场是否走了预演（小船已提前出发） */
var lastMonthKey='';                      /* 最近查看的月份 key（预演同步计算周数用） */               /* 周度退场期间提前开演月度小船入场 */                           /* 周度页离场：码头+任务树向下退场 */                          /* 周度页入场起点（码头从下方升起） */
var bulkEnterT=0;                          /* 大货轮入场起点（P1 底部开出、朝左前方） */
var bulkEnterDur=1500;                     /* 入场时长（月度→宏观过渡用更慢的 2s，避免追尾小船） */
var bulkExitT=0;                           /* 大货轮出场起点（点月度→直航开出） */
var bulkPose=null;
var bulkImgBig=null,bulkImgBigKey='',bulkImgRock=0;  /* 大货轮入场/出场预渲染图（整图位移，避免重画卡顿） */                         /* 最近一次绘制的船位姿（标签跟随用） */
var bulkHeading=-0.35;                     /* 停靠朝向：每次进场在 90°~120°（画布 0~-30°）内随机 */
var bulkCache=null,bulkCacheCtx=null;      /* 大货轮离屏缓存 */
var bulkImg=null,bulkImgCtx=null;          /* 大货轮像素图（含字符块，整图旋转贴出） */
var bulkBoxes=[],bulkSel=-1,bulkDrag=null; /* 舱内集装箱：屏幕包围盒 / 选中 / 拖拽 */
var BULK_PAL=[['#8A5A3C','#5A3A24'],['#8E3B3B','#5E2424'],['#3E6B4A','#26452F'],['#35507A','#20334E'],['#6E6C62','#4A4A44'],['#7A5A7A','#4A3A4A']];
var shipFullIdx=0,shipDepths=[];            /* 本周整艘船索引 / 其余船的随机埋深 */
var started=false;

function clamp(v,a,b){return v<a?a:v>b?b:v}
function hash(c,r,s){var h=(c*374761393+r*668265263+s*1274126177)>>>0;h=(h^(h>>>13))*1274126177>>>0;return ((h^(h>>>16))>>>0)/4294967295}

/* —— 网格 ——
   性能（无损）：画布尺寸只随窗口变化，resize 置脏重读，平时走缓存——
   逐帧 getBoundingClientRect 是强制布局读。隐藏态保持脏标记（rect=0 时早退）。 */
var _gridDirty=true;
function grid(){
  if(!_gridDirty&&W>0)return true;
  var r=decoCv.getBoundingClientRect();
  if(r.width<1||r.height<1)return false;
  W=r.width;H=r.height;
  _gridDirty=false;
  dpr=Math.min(window.devicePixelRatio||1,2);
  cw=clamp(Math.round(W/240),5,12);
  ch=Math.round(cw*1.45);
  cols=Math.ceil(W/cw);rows=Math.ceil(H/ch);
  var nw=Math.round(W*dpr),nh=Math.round(H*dpr);
  if(decoCv.width!==nw)decoCv.width=nw;
  if(decoCv.height!==nh)decoCv.height=nh;
  return true;
}

/* —— 粒子/环 —— */
function addRing(x,y,amp){rings.push({x:x,y:y,t0:performance.now(),amp:amp});if(rings.length>90)rings.shift()}
function addSpray(x,y,dx,dy,n,base){
  var now=performance.now();
  for(var i=0;i<n;i++){
    var ang=(dx||dy)?Math.atan2(dy,dx)+(Math.random()-0.5)*1.6:Math.random()*6.28;
    var spd=(14+Math.random()*36)*base;
    sprays.push({x:x,y:y,vx:Math.cos(ang)*spd,vy:Math.sin(ang)*spd,born:now,life:0.4+Math.random()*0.45});
  }
  if(sprays.length>180)sprays.splice(0,sprays.length-180);
}
function drawRings(now){
  for(var i=rings.length-1;i>=0;i--){
    var g=rings[i],age=(now-g.t0)/1000;
    if(age>1.2){rings.splice(i,1);continue}
    var rad=2+age*26,alpha=Math.min(0.8,g.amp*(1-age/1.2));
    if(alpha<0.06)continue;
    var steps=Math.max(8,Math.round(rad*0.9));
    for(var k=0;k<steps;k++){
      var a=k/steps*Math.PI*2;
      var px=g.x+Math.cos(a)*rad,py=g.y+Math.sin(a)*rad*0.7;
      var c=Math.floor(px/cw),r=Math.floor(py/ch);
      if(c<0||r<0||c>=cols||r>=rows)continue;
      if(hash(c,r,Math.floor(now/90))<0.45)continue;
      dctx.fillStyle='rgba(143,168,200,'+alpha.toFixed(2)+')';
      var size=Math.max(1.2,cw*0.16);
      dctx.fillRect(c*cw+cw/2-size/2,r*ch+ch/2-size/2,size,size);
    }
  }
}
function drawSprays(now){
  for(var i=sprays.length-1;i>=0;i--){
    var p=sprays[i],age=(now-p.born)/1000;
    if(age>p.life){sprays.splice(i,1);continue}
    var px=p.x+p.vx*age,py=p.y+p.vy*age+age*age*24;
    var c=Math.floor(px/cw),r=Math.floor(py/ch);
    if(c<0||r<0||c>=cols||r>=rows)continue;
    var alpha=(1-age/p.life)*0.85;
    dctx.fillStyle=age<0.16?'rgba(240,244,252,'+alpha.toFixed(2)+')':
      (age<0.3?'rgba(200,210,228,'+alpha.toFixed(2)+')':'rgba(143,168,200,'+alpha.toFixed(2)+')');
    dctx.fillText(age<0.13?'*':(age<0.28?'+':'·'),c*cw+cw/2,r*ch+ch/2+1);
  }
}

/* —— 货船（左下装饰，侧视 ASCII 造型，2026-11-07 按参考图重绘） ——
   低长船体＋艉楼窗排＋烟囱＋单吊杆；水面一行，随月内周数排成一列小船队。 */
var CARGO=[
"          \      ____",
"           \    |o  o|",
"  __________\___|____|",
"  \###################/",
"   \#################/",
"    ~~~~~~~~~~~~~~~~~~"
];
function drawSprite(ctx,art,cx,bottom,cw2,ch2,colorOf){
  var w=art[0].length,h=art.length;
  var x0=Math.round((cx-w*cw2/2)/cw2)*cw2;
  var y0=bottom-h*ch2;
  ctx.textAlign='center';
  for(var r=0;r<h;r++){
    var line=art[r];
    for(var c=0;c<w;c++){
      var g=line[c]||' ';
      if(g===' ')continue;
      ctx.fillStyle=colorOf?colorOf(g,r,c):'#C8D2E4';
      ctx.fillText(g,x0+c*cw2+cw2/2,y0+r*ch2+ch2/2+1);
    }
  }
  return {x0:x0,y0:y0,w:w*cw2,h:h*ch2};
}
function drawCargoBow(x,bottom,size,now,rot){
  /* 货船俯视图（参照视频右船）：长尖艏、艏甲板设备（锚机/舱盖/系缆桩）、
     前后两个大货舱（深井+围板+角柱）、舷侧系缆桩。
     世界坐标取格、字符正立；rot 旋转仅作用于几何。 */
  var Wd=size*0.44,Hd=size*1.22;
  var wx=x,wy=bottom;
  var cosR=Math.cos(rot||0),sinR=Math.sin(rot||0);
  function toLocal(X,Y){
    var dx=X-wx,dy=Y-wy;
    return {x:dx*cosR+dy*sinR,y:-dx*sinR+dy*cosR};
  }
  var top=-Hd,left=-Wd/2,right=Wd/2;
  var hull=new Path2D();
  hull.moveTo(0,top);
  hull.bezierCurveTo(Wd*0.20,top+Hd*0.05, right,top+Hd*0.16, right,-Hd*0.10);
  hull.quadraticCurveTo(right-Wd*0.06,0, Wd*0.40,0);
  hull.lineTo(-Wd*0.40,0);
  hull.quadraticCurveTo(left+Wd*0.06,0, left,-Hd*0.10);
  hull.bezierCurveTo(left,top+Hd*0.16, -Wd*0.20,top+Hd*0.05, 0,top);
  hull.closePath();
  var corners=[[0,top],[right,top],[right,0],[left,0]];
  var minX=1e9,maxX=-1e9,minY=1e9,maxY=-1e9;
  corners.forEach(function(pt){
    var X=wx+pt[0]*cosR-pt[1]*sinR, Y=wy+pt[0]*sinR+pt[1]*cosR;
    if(X<minX)minX=X;if(X>maxX)maxX=X;
    if(Y<minY)minY=Y;if(Y>maxY)maxY=Y;
  });
  dctx.save();
  dctx.setTransform(1,0,0,1,0,0);
  dctx.font='600 '+Math.round(ch*0.74)+'px '+cachedFont(decoCv);
  dctx.textAlign='center';dctx.textBaseline='alphabetic';
  function inHull(lx,ly){return dctx.isPointInPath(hull,lx,ly)}
  /* 两个大货舱（局部） */
  var hold1={x0:left+Wd*0.19,x1:left+Wd*0.81,y0:top+Hd*0.30,y1:top+Hd*0.52};
  var hold2={x0:left+Wd*0.16,x1:left+Wd*0.84,y0:top+Hd*0.60,y1:top+Hd*0.90};
  /* 艏甲板设备：锚机（中央小箱）与舱盖横条 */
  var wind={x0:-Wd*0.10,x1:Wd*0.10,y0:top+Hd*0.13,y1:top+Hd*0.19};
  var hatchTip={x0:-Wd*0.07,x1:Wd*0.07,y0:top+Hd*0.05,y1:top+Hd*0.09};
  var c0=Math.max(0,Math.floor(minX/cw)),c1=Math.min(cols-1,Math.ceil(maxX/cw));
  var r0=Math.max(0,Math.floor(minY/ch)),r1=Math.min(rows-1,Math.ceil(maxY/ch));
  function inRect(rc,lx,ly){return lx>rc.x0&&lx<rc.x1&&ly>rc.y0&&ly<rc.y1}
  function rectE(rc,lx,ly,ex,ey){return (lx-rc.x0<ex||rc.x1-lx<ex||ly-rc.y0<ey||rc.y1-ly<ey)}
  for(var r=r0;r<=r1;r++){
    for(var c=c0;c<=c1;c++){
      var X=(c+0.5)*cw,Y=(r+0.5)*ch;
      var Lp=toLocal(X,Y);
      if(!inHull(Lp.x,Lp.y))continue;
      var eL=!inHull(Lp.x-cw,Lp.y), eR=!inHull(Lp.x+cw,Lp.y);
      var eT=!inHull(Lp.x,Lp.y-ch), eB=!inHull(Lp.x,Lp.y+ch);
      var g,col,gshade=0.55;
      if(eL||eR||eT||eB){
        if((eL||eR)&&!(eT||eB))g='|';
        else if((eT||eB)&&!(eL||eR))g='-';
        else g=(Lp.x<0?'/':'\\');
        if(Lp.y<top+Hd*0.04)g='^';
        col='#C8D2E4';
      }else{
        var inH1=inRect(hold1,Lp.x,Lp.y), inH2=inRect(hold2,Lp.x,Lp.y);
        var inW=inRect(wind,Lp.x,Lp.y), inT=inRect(hatchTip,Lp.x,Lp.y);
        if(inH1||inH2){
          var rc=inH1?hold1:hold2;
          var he=rectE(rc,Lp.x,Lp.y,cw*1.0,ch*0.85);
          if(he){
            /* 围板亮框；四角用暖色角柱字符 */
            var corner=((Lp.x-rc.x0<cw*1.4||rc.x1-Lp.x<cw*1.4)&&(Lp.y-rc.y0<ch*1.4||rc.y1-Lp.y<ch*1.4));
            if(corner){g='|';col='rgba(180,140,90,.75)'}
            else{g='#';col='rgba(200,210,228,.9)'}
          }else{
            g=(Math.round((Lp.y-rc.y0)/ch)%2===0)?'-':':';
            col='rgba(150,162,190,.55)';
          }
        }else if(inW||inT){
          g='=';col='rgba(210,220,240,.9)';
        }else{
          /* 舷侧系缆桩：贴舷每几行一个小亮块 */
          var sideBollard=((eL||eR)===false)&&(Math.abs(Math.abs(Lp.x)-Wd*0.44)<cw*1.2)&&(r%4===0);
          if(sideBollard){g='o';col='rgba(220,228,244,.9)'}
          else if(Math.abs(Lp.x)<cw*0.55){g='|';col='rgba(198,208,230,.85)'}
          else if(r%4===0){g='=';col='rgba(146,158,184,.65)'}
          else{g='·';col='rgba(100,112,138,.5)'}
        }
      }
      dctx.fillStyle=col;
      dctx.fillText(g,c*cw+cw/2,r*ch+ch/2+1);
    }
  }
  dctx.restore();
  var bowX=rot?wx+Hd:wx, bowY=rot?wy:(wy-Hd);
  if(Math.random()<0.18){
    addRing(rot?wx+Hd*0.5:wx,wy,0.10);
  }
  if(now>drawCargoBow._next||!drawCargoBow._next){
    drawCargoBow._next=now+2400+Math.random()*1800;
    addRing(bowX,bowY,0.4);
    addRing(wx,wy,0.22);
  }
  return {W:Wd,H:Hd};
}

/* —— 底部小码头（周视图 7 座，2026-11-07 按参考图重绘） ——
   灯柱＋栏杆＋甲板＋双桩柱＋水线：与实验室的落地稿一致。 */
var DOCK=[
"    (o)    ",
"    ||     ",
" |_|_|_|_| ",
" ========= ",
" |_______| ",
"  ||   ||  ",
"  ||   ||  ",
"~~~~~~~~~~~"
];
/* —— 月卡载体：大型轮船（俯视，P1 月度分配用，2026-11-07） ——
   比 P2 的货船更大：尖艏、宽船体、两层客舱（窗排）、双烟囱、艉部月份铭牌、尾迹。
   拖入卡片=配月、点击=进月度详情（事件由 .month-card 承担）。 */
/* —— 鲨鱼同款马赛克：小方格点阵（亮度分级、带 1px 缝） —— */
function mosaicCell(ctx,x,y,cw2,ch2,shade){
  var r=90+112*shade, g=98+114*shade, b=118+122*shade;
  var a=0.20+0.74*shade;
  ctx.fillStyle='rgba('+(r|0)+','+(g|0)+','+(b|0)+','+a.toFixed(3)+')';
  ctx.fillRect(x+0.45,y+0.45,cw2-0.9,ch2-0.9);
}
export function paintShipCanvas(cv,label,now){
  /* 小货船俯视图（参照视频左船）：尖艏、艏部小驾驶楼、
     前甲板 2 列 × 4 排集装箱堆（浅灰箱顶 + 深框）、平艉甲板。
     鲨鱼同款明暗马赛克；now 传入时叠加动态海浪。 */
  if(!cv||!cv.getContext)return;
  var rect=cv.getBoundingClientRect();
  var w=Math.max(80,Math.round(rect.width||150));
  var h=Math.max(80,Math.round(rect.height||150));
  var d2=Math.min(window.devicePixelRatio||1,2);
  cv.width=Math.round(w*d2);cv.height=Math.round(h*d2);
  var ctx=cv.getContext('2d');
  ctx.setTransform(d2,0,0,d2,0,0);
  ctx.clearRect(0,0,w,h);
  var cw2=7,ch2=Math.round(cw2*1.45);
  ctx.font='600 '+Math.round(ch2*0.74)+'px '+cachedFont(cv);
  ctx.textAlign='center';ctx.textBaseline='alphabetic';
  var cx=w/2;
  var L=h*0.90, B=w*0.64;
  var bowY=h*0.03, sternY=bowY+L;
  var phase=(label||'').length?((label.charCodeAt(0)||0)%97)/97*6.28:0;
  var bob=(now?Math.sin(now*0.0012+phase)*1.1:0);
  bowY+=bob;
  /* 船体：尖艏→近直舷→平艉（集装箱船型） */
  var hull=new Path2D();
  hull.moveTo(cx,bowY);
  hull.bezierCurveTo(cx+B*0.22,bowY+L*0.05, cx+B*0.50,bowY+L*0.15, cx+B*0.50,bowY+L*0.28);
  hull.lineTo(cx+B*0.48,sternY-L*0.05);
  hull.quadraticCurveTo(cx+B*0.44,sternY, cx,sternY);
  hull.quadraticCurveTo(cx-B*0.44,sternY, cx-B*0.48,sternY-L*0.05);
  hull.lineTo(cx-B*0.50,bowY+L*0.28);
  hull.bezierCurveTo(cx-B*0.50,bowY+L*0.15, cx-B*0.22,bowY+L*0.05, cx,bowY);
  hull.closePath();
  ctx.fillStyle='rgb(10,13,20)';
  ctx.fill(hull);
  function inside(x,y){return ctx.isPointInPath(hull,x,y)}
  /* 艏部小驾驶楼 + 2×4 集装箱 */
  var bridge={x0:cx-B*0.15,x1:cx+B*0.15,y0:bowY+L*0.10,y1:bowY+L*0.17};
  var conts=[];
  for(var row=0;row<4;row++){
    for(var col=0;col<2;col++){
      conts.push({x0:cx+B*(-0.34+col*0.20),x1:cx+B*(-0.16+col*0.20),
        y0:bowY+L*(0.22+row*0.115),y1:bowY+L*(0.315+row*0.115)});
    }
  }
  /* 第二排右侧的小箱 */
  var mini={x0:cx+B*0.24,x1:cx+B*0.40,y0:bowY+L*0.335,y1:bowY+L*0.43};
  var RAMP=':;t%SX8#@';
  var cols2=Math.ceil(w/cw2),rows2=Math.ceil(h/ch2);
  var rowSpan=[];
  for(var rr=0;rr<rows2;rr++){
    var yy=(rr+0.5)*ch2,xl=-1,xr=-1;
    for(var cc=0;cc<cols2;cc++){
      if(inside((cc+0.5)*cw2,yy)){if(xl<0)xl=cc;xr=cc}
    }
    rowSpan.push(xl<0?null:{xl:xl,xr:xr});
  }
  function rectE(rc,px,py,ex,ey){return (px-rc.x0<ex||rc.x1-px<ex||py-rc.y0<ey||rc.y1-py<ey)}
  for(var r=0;r<rows2;r++){
    var sp=rowSpan[r];if(!sp)continue;
    var rowCx=(sp.xl+sp.xr+1)/2*cw2;
    var rowHw=Math.max(cw2,(sp.xr-sp.xl+1)/2*cw2);
    for(var c=sp.xl;c<=sp.xr;c++){
      var px=(c+0.5)*cw2,py=(r+0.5)*ch2;
      if(!inside(px,py))continue;
      var edge=(!inside(px-cw2,py))||(!inside(px+cw2,py))||(!inside(px,py-ch2))||(!inside(px,py+ch2));
      var across=(px-rowCx)/rowHw;
      var shade=0.56-across*across*0.40+0.13*(0.5-across*0.5);
      var inB=px>bridge.x0&&px<bridge.x1&&py>bridge.y0&&py<bridge.y1;
      var ct=null;
      for(var i2=0;i2<conts.length;i2++){
        var c2=conts[i2];
        if(px>c2.x0&&px<c2.x1&&py>c2.y0&&py<c2.y1){ct=c2;break}
      }
      if(!ct&&px>mini.x0&&px<mini.x1&&py>mini.y0&&py<mini.y1)ct=mini;
      if(edge){
        var eg=(shade>=0.5?':;':".',");
        ctx.fillStyle='rgba('+Math.round((70+shade*85)*0.95)+','+Math.round((70+shade*85)*0.99)+','+Math.round((70+shade*85)*1.1)+',0.9)';
        ctx.fillText(eg[(r+c)%eg.length],c*cw2+cw2/2,r*ch2+ch2/2+1);
        continue;
      }
      var glyph='',gshade=shade;
      if(inB){
        var be=rectE(bridge,px,py,cw2*1.0,ch2*0.85);
        if(be){gshade=0.9;glyph='='}
        else{gshade=0.78;glyph=(c%2===0)?'o':'S'}
      }else if(ct){
        var ce=rectE(ct,px,py,cw2*1.0,ch2*0.85);
        if(ce){gshade=0.35;glyph='#'}
        else{
          gshade=0.72;
          glyph=(Math.round((py-ct.y0)/ch2)%2===0)?'S':'=';
        }
      }else{
        var gi=Math.max(0,Math.min(RAMP.length-1,Math.floor((1-gshade)*8.99)));
        if((c+r)%3===0&&gi>0)gi-=1;
        glyph=RAMP[gi];
      }
      var lvl=40+gshade*150;
      var ta=0.32+0.30*gshade;
      ctx.fillStyle='rgba('+Math.round(Math.min(255,lvl*0.95))+','+Math.round(Math.min(255,lvl*0.99))+','+Math.round(Math.min(255,lvl*1.10))+','+ta.toFixed(2)+')';
      ctx.fillRect(c*cw2+0.5,r*ch2+0.5,cw2-0.5,ch2-0.5);
      ctx.fillStyle=(gshade>0.55?'#0e0f13':'#C8D2E4');
      ctx.fillText(glyph,c*cw2+cw2/2,r*ch2+ch2/2+1);
    }
  }
  /* —— 动态海浪 —— */
  if(now){
    for(var rw=0;rw<rows2;rw++){
      var spr=rowSpan[rw];if(!spr)continue;
      for(var cw3=0;cw3<cols2;cw3++){
        var wx2=(cw3+0.5)*cw2,wy2=(rw+0.5)*ch2;
        if(inside(wx2,wy2))continue;
        var near=inside(wx2-cw2*2,wy2)||inside(wx2+cw2*2,wy2)||inside(wx2,wy2-ch2*2)||inside(wx2,wy2+ch2*2)
              ||inside(wx2-cw2,wy2)||inside(wx2+cw2,wy2)||inside(wx2,wy2-ch2)||inside(wx2,wy2+ch2);
        if(!near)continue;
        var ph=(wx2*0.11+wy2*0.17);
        var wv=Math.sin(now*0.0021+ph+phase);
        if(wv<0.18)continue;
        var walpha=0.10+0.32*wv;
        var wg=(wv>0.82&&((cw3+rw)%5===0))?'*':['~','.',',','·'][((wx2*7+wy2*13)|0)%4];
        ctx.fillStyle='rgba(143,168,200,'+walpha.toFixed(2)+')';
        ctx.fillText(wg,cw3*cw2+cw2/2,rw*ch2+ch2/2+1);
      }
    }
    var surge=((now*0.0008+phase)%1);
    if(surge<0.30){
      var sk=surge/0.30;
      ctx.fillStyle='rgba(210,220,240,'+(0.75*(1-sk)).toFixed(2)+')';
      ctx.fillText(sk<0.5?'*':'+',cx-B*0.18-sk*4,bowY+ch2*0.5-sk*3);
      ctx.fillText(sk<0.5?'*':'+',cx+B*0.18+sk*4,bowY+ch2*0.5-sk*3);
    }
    for(var wi=0;wi<6;wi++){
      var flick=0.25+0.3*Math.abs(Math.sin(now*0.002+wi*0.9+phase));
      ctx.fillStyle='rgba(143,168,200,'+flick.toFixed(2)+')';
      ctx.fillText('·',cx-16+wi*6,sternY+ch2*0.6);
    }
  }else{
    ctx.fillStyle='rgba(143,168,200,.45)';
    for(var wi0=0;wi0<6;wi0++){
      ctx.fillText('·',cx-16+wi0*6,sternY+ch2*0.6);
    }
  }
  /* 月份铭牌（艉部甲板） */
  if(label){
    var ly=bowY+L*0.80;
    ctx.font='600 12px '+cachedFont(cv);
    ctx.textAlign='center';
    var tw=ctx.measureText(label).width;
    ctx.fillStyle='rgba(10,13,20,.85)';
    ctx.fillRect(cx-tw/2-7,ly-10,tw+14,19);
    ctx.strokeStyle='rgba(200,210,228,.35)';
    ctx.strokeRect(cx-tw/2-7+.5,ly-10+.5,tw+13,18);
    ctx.fillStyle='#EDEFF7';
    ctx.fillText(label,cx,ly+4);
  }
}

/* —— 返回按钮：单人小艇（俯视，鲨鱼同款点阵） ——
   艏朝左、双桨划动＋水花，艇身点阵明暗；底部「‹ 返回上一级」。 */
var backBoat=null,backCtx=null,backDrops=[];
function drawBackBoat(now){
  if(!backCv||!backCtx)return;
  var w=backCv.width/backCv.__dpr,h=backCv.height/backCv.__dpr;
  backCtx.setTransform(1,0,0,1,0,0);
  backCtx.clearRect(0,0,backCv.width,backCv.height);
  backCtx.setTransform(backCv.__dpr,0,0,backCv.__dpr,0,0);
  /* 入场：横着从左侧划入（船头朝右）；出场：船头朝左横着划回去；全程不转圈 */
  var p=backEnterT?Math.min(1,Math.max(0,(now-backEnterT)/900)):1;
  var ease=1-Math.pow(1-p,3);
  var cx,rot,alpha,oarRev=0;
  if(backExitT){
    var pe=Math.min(1,Math.max(0,(now-backExitT)/700));
    var ee=1-Math.pow(1-pe,3);
    cx=(w*0.5)-((w*0.5)+(w*0.55))*ee;
    rot=Math.PI/2;
    oarRev=1;
    alpha=1-pe;
  }else{
    cx=(-w*0.55)+((w*0.5)+(w*0.55))*ease;
    rot=Math.PI/2;
    alpha=Math.min(1,Math.max(0,(p-0.6)/0.3));
  }
  drawRowboatAt(backCtx,backCv,cx,h*0.50,w*0.43,w*0.24,now,2.1,4,'',rot,oarRev);
  /* 返回文字固定在停靠位下方，随靠岸淡入 / 出发淡出 */
  if(alpha>0.02){
    backCtx.globalAlpha=alpha;
    backCtx.font='600 11px '+cachedFont(backCv);
    backCtx.textAlign='center';backCtx.textBaseline='alphabetic';
    backCtx.fillStyle='rgba(155,163,184,.9)';
    backCtx.fillText('‹ 返回上一级',w*0.5,h-6);
    backCtx.globalAlpha=1;
  }
}


/* ================= 像素船（与 ascii-three-ships 演示同款画法） =================
   低分辨率离屏画布 + 整数像素块 + ASCII 字符块叠加：
     · drawRowboatAt     单人船（返回按钮）
     · drawContainerShipAt 小货船（月度页底部，每艘对应一周） */

function cargoOrder(lvl){
  /* 按货量种子洗牌：同一货量堆放稳定，不同货量随机换位 */
  var ord=[0,1,2,3,4,5,6,7,8,9];
  var seed=(lvl*7919+12345)>>>0;
  function rnd(){seed=(seed*1664525+1013904223)>>>0;return seed/4294967296}
  for(var oi=ord.length-1;oi>0;oi--){
    var oj=Math.floor(rnd()*(oi+1));
    var ot=ord[oi];ord[oi]=ord[oj];ord[oj]=ot;
  }
  return ord;
}

function asciiBlocksAt(ctx,cvEl,lctx,lowW,lowH,sx0,sy0,PIX){
  var img=lctx.getImageData(0,0,lowW,lowH).data;
  ctx.font='600 '+Math.round(PIX*0.95)+'px '+cachedFont(cvEl);
  ctx.textAlign='center';ctx.textBaseline='middle';
  for(var by=0;by<lowH;by++){
    for(var bx=0;bx<lowW;bx++){
      var i=(by*lowW+bx)*4;
      if(img[i+3]<40)continue;
      var r=img[i],g=img[i+1],b=img[i+2];
      var lum=(r+g+b)/3;
      var ch,col;
      if(r-b>40&&r>120){ch='=';col='rgba(232,192,140,.65)'}
      else if(lum>210){ch='#';col='rgba(64,74,94,.6)'}
      else if(lum>160){ch='=';col='rgba(58,68,88,.55)'}
      else if(lum>105){ch=':';col='rgba(205,216,238,.5)'}
      else if(lum>55){ch='·';col='rgba(170,186,214,.5)'}
      else{ch=':';col='rgba(140,158,190,.38)'}
      ctx.fillStyle=col;
      ctx.fillText(ch,sx0+(bx+0.5)*PIX,sy0+(by+0.5)*PIX);
    }
  }
}

/* —— 小货船（集装箱船，俯视） —— */
function drawContainerShipAt(ctx,cvEl,cx,bottom,L,B,now,phase,lvl,PIX,rot,hullOnly,waterOnly){
  PIX=PIX||6;
  rot=rot||0;
  var cy=bottom-L/2;
  cx=cx+Math.sin(now*0.001+phase*2.1)*1.2;
  var rockRaw=Math.sin(now*0.0015+phase)*0.03;
  var rock=Math.round(rockRaw/0.02)*0.02;
  var bobY=Math.sin(now*0.0011+phase*1.4)*1.5;
  if(hullOnly||waterOnly){rock=0;bobY=0;}   /* 运动中：只保留航向旋转，水花按世界坐标 */
  var cosR=Math.cos(rock),sinR=Math.sin(rock);
  var cosT=Math.cos(rock+rot),sinT=Math.sin(rock+rot);
  var lowW=Math.ceil((B+48)/PIX), lowH=Math.ceil((L+36)/PIX);
  var low=null,lc=null;
  if(!waterOnly){
    lc=scratchLow(0,lowW,lowH);   /* 复用离屏槽 0（无损） */
    low=scratchCv(0);
  }
  var ox=Math.round(lowW/2), oy=Math.round(lowH/2);
  var b=Math.round(B/2/PIX), l=Math.round(L/2/PIX);
  function hull(sc){
    var bb=b*sc, ll=l*sc;
    var p=new Path2D();
    p.moveTo(0,-ll);
    p.lineTo(bb*0.62,-ll*0.72);
    p.quadraticCurveTo(bb*0.92,-ll*0.50, bb,-ll*0.38);
    p.lineTo(bb, ll*0.78);
    p.quadraticCurveTo(bb, ll*0.97, bb*0.62, ll*0.99);
    p.lineTo(-bb*0.62, ll*0.99);
    p.quadraticCurveTo(-bb, ll*0.97, -bb, ll*0.78);
    p.lineTo(-bb, -ll*0.38);
    p.quadraticCurveTo(-bb*0.92,-ll*0.50, -bb*0.62,-ll*0.72);
    p.closePath();
    return p;
  }
  if(!waterOnly){
  lc.save();
  lc.translate(ox,oy);
  lc.rotate(rock+rot);
  lc.fillStyle='#F2F5FB';
  lc.fill(hull(1));
  lc.fillStyle='#3A3B38';
  lc.fill(hull(0.80));
  /* 横向白条 + 暗端头 */
  lc.fillStyle='#E8ECF4';
  lc.fillRect(-Math.round(b*0.76),-Math.round(l*0.495),Math.round(b*1.52),2);
  lc.fillStyle='#2A3038';
  lc.fillRect(-Math.round(b*0.76),-Math.round(l*0.495),2,2);
  lc.fillRect(Math.round(b*0.76)-2,-Math.round(l*0.495),2,2);
  /* 白驾驶楼 + 中央暗窗 */
  lc.fillStyle='#E8ECF4';
  lc.fillRect(-Math.round(b*0.26),-Math.round(l*0.44),Math.round(b*0.52),Math.max(3,Math.round(l*0.09)));
  lc.fillStyle='#20242C';
  lc.fillRect(-Math.round(b*0.08),-Math.round(l*0.425),Math.round(b*0.16),Math.max(2,Math.round(l*0.05)));
  /* 集装箱（伪 3D 顶面） */
  function box(x0,x1,y0,y1){
    if(x1-x0<3||y1-y0<3)return;
    lc.fillStyle='#6E6E64';
    lc.fillRect(x0,y0,x1-x0,y1-y0);
    var topH=Math.max(2,Math.round((y1-y0-2)*0.62));
    lc.fillStyle='#D8D8CC';
    lc.fillRect(x0+1,y0+1,x1-x0-2,topH);
    lc.fillStyle='#B8B8AC';
    lc.fillRect(x0+1,y0+1+topH,x1-x0-2,Math.max(0,y1-y0-2-topH));
    lc.fillStyle='#ECECE0';
    lc.fillRect(x0+1,y0+1,x1-x0-2,1);
    lc.fillStyle='#9A9A8E';
    lc.fillRect(x0+1,y1-2,x1-x0-2,1);
    lc.fillRect(x1-2,y0+1,1,y1-y0-2);
    lc.strokeStyle='#B0B0A4';
    lc.lineWidth=1;
    lc.strokeRect(x0+2.5,y0+2.5,Math.max(1,x1-x0-5),Math.max(1,topH-3));
  }
  /* 两列之间纵向暗走道 */
  var slotBot=Math.round(12*l/25);
  lc.fillStyle='#4E4E46';
  lc.fillRect(-Math.round(b*0.08),slotBot,Math.round(b*0.10),2);
  /* 货位槽（10 个，按演示 l=25 的比例缩放） */
  var SLOTS=[
    {x0:-0.72,x1:-0.12,y0:-9,y1:-5},
    {x0:-0.72,x1:-0.12,y0:-4,y1:0},
    {x0:-0.72,x1:-0.12,y0:1,y1:5},
    {x0:-0.72,x1:-0.12,y0:6,y1:10},
    {x0:0.06,x1:0.66,y0:-9,y1:-5},
    {x0:0.06,x1:0.66,y0:-4,y1:0},
    {x0:0.20,x1:0.48,y0:1,y1:4},
    {x0:0.50,x1:0.74,y0:1,y1:4},
    {x0:0.20,x1:0.66,y0:5,y1:8},
    {x0:0.20,x1:0.66,y0:9,y1:12}
  ];
  var lvl2=Math.max(1,Math.min(10,Math.round(lvl||10)));
  var ord=cargoOrder(lvl2);
  for(var si=0;si<lvl2&&si<SLOTS.length;si++){
    var sl=SLOTS[ord[si]];
    box(Math.round(b*sl.x0),Math.round(b*sl.x1),
        Math.round(sl.y0*l/25),Math.round(sl.y1*l/25));
  }
  /* 走道亮条 */
  lc.fillStyle='#8A9098';
  lc.fillRect(-Math.round(b*0.72),slotBot,Math.round(b*1.44),2);
  /* 艉部白横条 + 双角块 + 艉底缘 */
  lc.fillStyle='#E8ECF4';
  lc.fillRect(-Math.round(b*0.56),l-7,Math.round(b*1.12),2);
  lc.fillRect(-Math.round(b*0.60),l-3,Math.round(b*0.18),2);
  lc.fillRect(Math.round(b*0.42),l-3,Math.round(b*0.18),2);
  lc.fillRect(-Math.round(b*0.62),l-1,Math.round(b*1.24),1);
  /* 舷缘接缝 */
  lc.fillStyle='#8A929F';
  for(var yy=-Math.round(l*0.34);yy<=Math.round(l*0.62);yy+=3){
    lc.fillRect(-b,yy,1,1);
    lc.fillRect(b-1,yy,1,1);
  }
  [0.12,0.28,0.44,0.60,0.76].forEach(function(t){
    var bx2=Math.round(b*0.62+(b*0.38)*t), by2=Math.round(-l*0.72+(l*0.34)*t);
    lc.fillRect(-bx2,by2,2,1);
    lc.fillRect(bx2-1,by2,2,1);
  });
  lc.restore();
  ctx.imageSmoothingEnabled=false;
  ctx.drawImage(low, Math.round(cx-ox*PIX), Math.round(cy+bobY-oy*PIX), lowW*PIX, lowH*PIX);
  ctx.imageSmoothingEnabled=true;
  asciiBlocksAt(ctx,cvEl,lc,lowW,lowH,Math.round(cx-ox*PIX),Math.round(cy+bobY-oy*PIX),PIX);
  }
  if(hullOnly)return;
  /* —— ASCII 水 —— */
  var hctx=waterOnly?getShipHitCtx():lc;
  function hullTest(x,y){
    var hx=(x-cx)/PIX, hy=(y-(cy+bobY))/PIX;
    var lx0=hx*cosR+hy*sinR, ly0=-hx*sinR+hy*cosR;
    var lx=lx0*Math.cos(rot)+ly0*Math.sin(rot), ly=-lx0*Math.sin(rot)+ly0*Math.cos(rot);
    return hctx.isPointInPath(hull(1),lx,ly);
  }
  ctx.font='600 '+Math.max(6,Math.round(PIX*1.3))+'px '+cachedFont(cvEl);
  ctx.textAlign='center';ctx.textBaseline='alphabetic';
  /* 横向波浪带（运动中的船省略远处浪带，减少每帧字符量） */
  if(!waterOnly){
  for(var wy2=cy-L/2-40;wy2<=cy+L/2+40;wy2+=13){
    var band=Math.sin(now*0.0012+wy2*0.13+phase);
    if(band<0.2)continue;
    for(var wx2=cx-B-90;wx2<=cx+B+90;wx2+=8){
      if(hullTest(wx2,wy2))continue;
      var bh=hash((wx2/8)|0,(wy2/13)|0,Math.floor(now/220));
      if(bh<0.5)continue;
      ctx.fillStyle=bh<0.72?'rgba(110,132,168,.42)':'rgba(85,105,140,.55)';
      ctx.fillText(bh<0.62?'~':'-',wx2,wy2);
    }
  }
  }
  /* 亮白水线泡沫 */
  var NL=Math.ceil(L/2/6)+3,NB=Math.ceil(B/2/4)+3;
  for(var jw=-NL;jw<=NL;jw++){
    for(var iw=-NB;iw<=NB;iw++){
      var qx2=cx+iw*4,qy2=cy+jw*6;
      if(hullTest(qx2,qy2))continue;
      var wl=hullTest(qx2-4,qy2)||hullTest(qx2+4,qy2)||hullTest(qx2,qy2-6)||hullTest(qx2,qy2+6);
      if(!wl)continue;
      var wlh=hash(iw,jw,Math.floor(now/200));
      ctx.fillStyle=wlh<0.5?'rgba(235,240,250,.8)':'rgba(210,220,240,.55)';
      ctx.fillText(wlh<0.3?':':'.',qx2,qy2+3);
    }
  }
  /* 两大块泡沫 */
  [-1,1].forEach(function(side){
    [-0.16,0.30].forEach(function(yf){
      var ccx=cx+side*(B/2+12)*cosT-(yf*L)*sinT;
      var ccy=cy+bobY+side*(B/2+12)*sinT+(yf*L)*cosT;
      var ry=Math.max(34,L*0.20), rx=Math.max(12,B*0.10);
      for(var gy=-ry;gy<=ry;gy+=5){
        for(var gx=-rx;gx<=rx;gx+=4){
          var d2=(gx*gx)/(rx*rx)+(gy*gy)/(ry*ry);
          if(d2>1)continue;
          if(hullTest(ccx+gx,ccy+gy))continue;
          var fh=hash((ccx+gx)|0,(ccy+gy)|0,Math.floor(now/170));
          if(fh<0.62){
            ctx.fillStyle=fh<0.3?'rgba(235,240,250,.85)':'rgba(200,212,236,.6)';
            ctx.fillText(fh<0.14?'*':(fh<0.3?'+':(fh<0.46?':':'.')),ccx+gx,ccy+gy+3);
          }
        }
      }
    });
  });
  /* 四叶螺旋桨 */
  var propx=cx-Math.sin(rot)*(L/2+10)+Math.sin(now*0.0018+phase)*2;
  var propy=cy+Math.cos(rot)*(L/2+10);
  var propRot=now*0.006;
  for(var pk=0;pk<4;pk++){
    var pa=propRot+pk*Math.PI/2;
    for(var rk=7;rk<=17;rk+=3){
      var bx3=propx+Math.cos(pa)*rk, by3=propy+Math.sin(pa)*rk*0.55;
      ctx.fillStyle=rk<14?'rgba(240,244,252,.92)':'rgba(210,220,240,.55)';
      ctx.fillText(rk<14?'·':'.',bx3,by3);
    }
  }
  ctx.fillStyle='rgba(240,244,252,.95)';
  ctx.fillText('+',propx,propy);
}

/* —— 运动中的小货船：船体贴图只画一次（含 ASCII 块），每帧只贴图 + 轻量水花 —— */
var shipHitCv=null,shipHitCtx=null;
function getShipHitCtx(){
  if(!shipHitCtx){shipHitCv=document.createElement('canvas');shipHitCv.width=1;shipHitCv.height=1;shipHitCtx=shipHitCv.getContext('2d');}
  return shipHitCtx;
}
var shipHullSprites=[];
function shipHullSprite(idx,L,B,lvl){
  var key=L+'|'+B+'|'+lvl;
  var slot=shipHullSprites[idx];
  if(slot&&slot.key===key)return slot;
  var PIX=4;
  var w=Math.ceil(B+80), h=Math.ceil(L+60);
  var cv=document.createElement('canvas');
  cv.width=Math.ceil(w*dpr);cv.height=Math.ceil(h*dpr);
  var c=cv.getContext('2d');
  c.setTransform(dpr,0,0,dpr,0,0);
  drawContainerShipAt(c,decoCv,w/2,h/2+L/2,L,B,performance.now(),0.7+idx*1.3,lvl,PIX,0,true,false);
  slot={key:key,cv:cv,w:w,h:h};
  shipHullSprites[idx]=slot;
  return slot;
}
function drawMovingShip(ctx,idx,cx,bottom,L,B,now,rot){
  var lvl=4+((idx*3)%7);
  var spr=shipHullSprite(idx,L,B,lvl);
  if(spr){
    ctx.save();
    ctx.translate(cx,bottom-L/2);
    ctx.rotate(rot||0);
    ctx.drawImage(spr.cv,-spr.w/2,-spr.h/2,spr.w,spr.h);
    ctx.restore();
  }
  drawContainerShipAt(ctx,decoCv,cx,bottom,L,B,now,0.7+idx*1.3,lvl,4,rot||0,false,true);
}

/* —— 单人船（双桨划艇，俯视） —— */
function drawRowboatAt(ctx,cvEl,cx,cy,L,B,now,phase,PIX,labelText,rot,oarRev){
  PIX=PIX||6;
  rot=rot||0;
  cx=cx+Math.sin(now*0.0011+phase*2.3)*1.2;
  var rockRaw=Math.sin(now*0.0018+phase)*0.05;
  var rock=Math.round(rockRaw/0.025)*0.025;
  var bobY=Math.sin(now*0.0013+phase*1.7)*1.5;
  var cosR=Math.cos(rock),sinR=Math.sin(rock);
  var lowW=Math.ceil((B+56)/PIX), lowH=Math.ceil((L+40)/PIX);
  var lc=scratchLow(2,lowW,lowH),low=scratchCv(2);   /* 复用离屏槽 2（无损） */
  var ox=Math.round(lowW/2), oy=Math.round(lowH/2);
  var b=Math.round(B/2/PIX), l=Math.round(L/2/PIX);
  function hull(sc){
    var bb=b*sc, ll=l*sc;
    var p=new Path2D();
    p.moveTo(0,-ll);
    p.quadraticCurveTo(bb*0.52,-ll*0.80, bb*0.92,-ll*0.46);
    p.quadraticCurveTo(bb,-ll*0.40, bb,-ll*0.30);
    p.lineTo(bb, ll*0.30);
    p.quadraticCurveTo(bb, ll*0.44, bb*0.80, ll*0.62);
    p.quadraticCurveTo(bb*0.40, ll*0.88, 0, ll);
    p.quadraticCurveTo(-bb*0.40, ll*0.88, -bb*0.80, ll*0.62);
    p.quadraticCurveTo(-bb, ll*0.44, -bb, ll*0.30);
    p.lineTo(-bb, -ll*0.30);
    p.quadraticCurveTo(-bb,-ll*0.40, -bb*0.92,-ll*0.46);
    p.quadraticCurveTo(-bb*0.52,-ll*0.80, 0,-ll);
    p.closePath();
    return p;
  }
  lc.save();
  lc.translate(ox,oy);
  lc.rotate(rock);
  if(rot)lc.rotate(rot);
  lc.fillStyle='#F2F5FB';
  lc.fill(hull(1));
  lc.fillStyle='#1E222B';
  lc.fill(hull(0.86));
  lc.fillStyle='#4A505C';
  lc.fill(hull(0.80));
  /* 舱底纵向龙骨板缝 + 中央亮带 */
  lc.fillStyle='#565D6B';
  lc.fillRect(-Math.round(b*0.14),-Math.round(l*0.62),Math.round(b*0.28),Math.round(l*1.24));
  lc.fillStyle='#3A404C';
  lc.fillRect(-Math.round(b*0.32),-Math.round(l*0.58),1,Math.round(l*1.16));
  lc.fillRect(Math.round(b*0.32),-Math.round(l*0.58),1,Math.round(l*1.16));
  /* 横座 */
  var benches=[-0.20,-0.02,0.16,0.34];
  benches.forEach(function(by){
    var y=Math.round(by*l*2);
    lc.fillStyle='#C9D0DC';
    lc.fillRect(-Math.round(b*0.62),y,Math.round(b*1.24),2);
    lc.fillStyle='#1E222B';
    lc.fillRect(-Math.round(b*0.62),y+2,Math.round(b*1.24),1);
  });
  /* 划手 */
  lc.fillStyle='#1E222B';
  lc.fillRect(-Math.round(b*0.16),-Math.round(l*0.09),Math.round(b*0.32),2);
  lc.fillRect(-Math.round(b*0.13),-Math.round(l*0.09)+2,Math.round(b*0.26),3);
  lc.fillRect(-1,-Math.round(l*0.14),3,3);
  lc.fillRect(-Math.round(b*0.24),-Math.round(l*0.07),2,1);
  lc.fillRect(Math.round(b*0.22),-Math.round(l*0.07),2,1);
  lc.fillRect(-Math.round(b*0.30),-Math.round(l*0.05),2,1);
  lc.fillRect(Math.round(b*0.28),-Math.round(l*0.05),2,1);
  /* 艏橙点 + 艉板 */
  lc.fillStyle='#D2743A';
  lc.fillRect(-1,-l+2,2,2);
  lc.fillStyle='#F2F5FB';
  lc.fillRect(-2,l-2,4,2);
  /* 舷缘接缝 */
  lc.fillStyle='#8A929F';
  for(var yy=-Math.round(l*0.26);yy<=Math.round(l*0.26);yy+=3){
    lc.fillRect(-b,yy,1,1);
    lc.fillRect(b-1,yy,1,1);
  }
  function qpoint(p0,c1,p1,t){
    var mt=1-t;
    return {x:mt*mt*p0.x+2*mt*t*c1.x+t*t*p1.x, y:mt*mt*p0.y+2*mt*t*c1.y+t*t*p1.y};
  }
  var bowA={x:0,y:-l},bowC1={x:b*0.52,y:-l*0.80},bowP1={x:b*0.92,y:-l*0.46};
  var stA={x:0,y:l},stC1={x:b*0.40,y:l*0.88},stP1={x:b*0.80,y:l*0.62};
  [0.2,0.45,0.7].forEach(function(t){
    var p1=qpoint(bowA,bowC1,bowP1,t);
    lc.fillRect(Math.round(p1.x)-1,Math.round(p1.y),2,1);
    lc.fillRect(Math.round(-p1.x)-1,Math.round(p1.y),2,1);
    var p2=qpoint(stA,stC1,stP1,t);
    lc.fillRect(Math.round(p2.x)-1,Math.round(p2.y),2,1);
    lc.fillRect(Math.round(-p2.x)-1,Math.round(p2.y),2,1);
  });
  /* 双桨：细长渐宽桨叶 */
  var sweep=Math.sin(now/1000*2.6+phase);
  var lastSweep=drawRowboatAt._lastSweep;
  var ang=0.62+sweep*0.35;
  var tips=[];
  [-1,1].forEach(function(side){
    var pvx=side*Math.round(b*0.30), pvy=Math.round(b*0.10);
    var dx=side*Math.cos(ang), dy=(oarRev?-1:1)*Math.sin(ang);
    var len=Math.round(l*0.95);
    for(var k=1;k<=len;k++){
      var qx=Math.round(pvx+dx*k), qy=Math.round(pvy+dy*k);
      var tt=k/len;
      if(tt>0.66){
        var bt=(tt-0.66)/0.34;
        var w=bt<0.5?(2+Math.round(bt*2)):(4-Math.round((bt-0.5)*1.2));
        lc.fillStyle='#5A3C24';
        lc.fillRect(qx-1,qy-1,Math.max(2,w),3);
        lc.fillStyle='#6B4A2C';
        lc.fillRect(qx-1,qy-1,Math.max(2,w),1);
      }else{
        lc.fillStyle='#A87848';
        lc.fillRect(qx,qy,2,1);
      }
    }
    var tlx=pvx+dx*len, tly=pvy+dy*len;
    var trx=tlx*Math.cos(rot)-tly*Math.sin(rot), try_=tlx*Math.sin(rot)+tly*Math.cos(rot);
    var wxr=trx*cosR-try_*sinR, wyr=trx*sinR+try_*cosR;
    tips.push({x:cx+wxr*PIX, y:cy+bobY+wyr*PIX, side:side});
  });
  lc.restore();
  ctx.imageSmoothingEnabled=false;
  ctx.drawImage(low, Math.round(cx-ox*PIX), Math.round(cy+bobY-oy*PIX), lowW*PIX, lowH*PIX);
  ctx.imageSmoothingEnabled=true;
  asciiBlocksAt(ctx,cvEl,lc,lowW,lowH,Math.round(cx-ox*PIX),Math.round(cy+bobY-oy*PIX),PIX);
  /* —— 字符块混排 —— */
  (function(){
    var cell=PIX;
    var iMax=Math.ceil((B/2+14)/cell), jMax=Math.ceil((L/2+14)/cell);
    ctx.font='600 '+Math.round(cell*0.92)+'px '+cachedFont(cvEl);
    ctx.textAlign='center';ctx.textBaseline='middle';
    function inN(x,y,sc){
      var hx=(x-cx)/PIX, hy=(y-(cy+bobY))/PIX;
      var lx0=hx*cosR+hy*sinR, ly0=-hx*sinR+hy*cosR;
      var lx=lx0*Math.cos(rot)+ly0*Math.sin(rot), ly=-lx0*Math.sin(rot)+ly0*Math.cos(rot);
      return lc.isPointInPath(hull(sc),lx,ly);
    }
    var benchYs=[-0.20,-0.02,0.16,0.34].map(function(by){return cy+bobY+by*L});
    for(var jj=-jMax;jj<=jMax;jj++){
      for(var ii=-iMax;ii<=iMax;ii++){
        var gx=cx+(ii+0.5)*cell, gy=cy+bobY+(jj+0.5)*cell;
        if(!inN(gx,gy,1))continue;
        var fh=hash(ii,jj,77);
        if(!inN(gx,gy,0.86)){
          if(fh<0.22){ctx.fillStyle='rgba(150,158,172,.38)';ctx.fillText('#',gx,gy)}
          continue;
        }
        if(!inN(gx,gy,0.80))continue;
        var onBench=false;
        for(var bi=0;bi<benchYs.length;bi++){if(Math.abs(gy-benchYs[bi])<cell*0.6){onBench=true;break}}
        if(onBench){
          if(fh<0.35){ctx.fillStyle='rgba(92,100,114,.45)';ctx.fillText('=',gx,gy)}
          continue;
        }
        if(Math.abs(gx-cx)<B*0.14&&Math.abs(gy-(cy+bobY))<L*0.10){
          if(fh<0.35){ctx.fillStyle='rgba(10,12,16,.42)';ctx.fillText('@',gx,gy)}
          continue;
        }
        if(fh<0.18){ctx.fillStyle='rgba(150,160,178,.3)';ctx.fillText(fh<0.08?':':'·',gx,gy)}
      }
    }
  })();
  /* —— ASCII 水 —— */
  function hullTest(x,y){
    var hx=(x-cx)/PIX, hy=(y-(cy+bobY))/PIX;
    var lx0=hx*cosR+hy*sinR, ly0=-hx*sinR+hy*cosR;
    var lx=lx0*Math.cos(rot)+ly0*Math.sin(rot), ly=-lx0*Math.sin(rot)+ly0*Math.cos(rot);
    return lc.isPointInPath(hull(1),lx,ly);
  }
  ctx.font='600 '+Math.max(6,Math.round(PIX*1.3))+'px '+cachedFont(cvEl);
  ctx.textAlign='center';ctx.textBaseline='alphabetic';
  /* 吃水线暗环 */
  for(var jw=-Math.ceil(L/2/6)-2;jw<=Math.ceil(L/2/6)+2;jw++){
    for(var iw=-Math.ceil(B/2/4)-2;iw<=Math.ceil(B/2/4)+2;iw++){
      var qx2=cx+iw*4,qy2=cy+jw*6;
      if(hullTest(qx2,qy2))continue;
      var wl=hullTest(qx2-4,qy2)||hullTest(qx2+4,qy2)||hullTest(qx2,qy2-6)||hullTest(qx2,qy2+6);
      if(!wl)continue;
      ctx.fillStyle='rgba(36,52,78,.75)';
      ctx.fillText(':',qx2,qy2+3);
    }
  }
  /* 桨尖溅花 */
  tips.forEach(function(tp){
    if(lastSweep!==undefined&&lastSweep<0&&sweep>=0){
      ctx.fillStyle='rgba(235,240,250,.8)';
      ctx.fillText('*',tp.x,tp.y+2);
    }
    if(sweep>0.15){
      ctx.fillStyle='rgba(240,244,252,.85)';
      ctx.fillText('*',tp.x,tp.y+2);
      ctx.fillStyle='rgba(225,232,246,.55)';
      ctx.fillText('+',tp.x-4,tp.y+2);
      ctx.fillText('+',tp.x+4,tp.y+2);
      ctx.fillText('.',tp.x,tp.y+9);
    }
  });
  drawRowboatAt._lastSweep=sweep;
  if(labelText&&!rot){
    ctx.font='600 11px '+cachedFont(cvEl);
    ctx.fillStyle='rgba(155,163,184,.9)';
    ctx.fillText(labelText,cx,cy+L/2+16);
  }
}


/* ================= 大货轮（散货轮，俯视）· P1 左下 =================
   与 ascii-three-ships 演示同款画法（像素块 + ASCII 字符块），
   舱内摆放可交互的集装箱：点击选中、拖拽拿起（松手回舱）。 */
function drawBulkCarrierAt(ctx,cvEl,cx,bottom,L,B,now,phase,rot,PIX,skipIdx,boxesOut){
  PIX=PIX||6;
  rot=rot||0;
  var cy=bottom-L/2;
  cx=cx+Math.sin(now*0.0009+phase*1.9)*1.2;
  var rockRaw=Math.sin(now*0.0013+phase)*0.025;
  var rock=Math.round(rockRaw/0.02)*0.02;
  var bobY=Math.sin(now*0.001+phase*1.3)*1.5;
  var cosR=Math.cos(rock),sinR=Math.sin(rock),cosT=Math.cos(rot),sinT=Math.sin(rot);
  var b=Math.round(B/2/PIX), l=Math.round(L/2/PIX);
  var lowW=Math.ceil((B+56)/PIX), lowH=Math.ceil((L+40)/PIX);
  var lc=scratchLow(1,lowW,lowH),low=scratchCv(1);   /* 复用离屏槽 1（无损） */
  var ox=Math.round(lowW/2), oy=Math.round(lowH/2);
  function hull(sc){
    var bb=b*sc, ll=l*sc;
    var p=new Path2D();
    p.moveTo(0,-ll);
    p.lineTo(bb,-ll*0.78);
    p.lineTo(bb, ll*0.90);
    p.quadraticCurveTo(bb, ll*0.98, bb*0.66, ll*0.99);
    p.lineTo(-bb*0.66, ll*0.99);
    p.quadraticCurveTo(-bb, ll*0.98, -bb, ll*0.90);
    p.lineTo(-bb, -ll*0.78);
    p.closePath();
    return p;
  }
  lc.save();
  lc.translate(ox,oy);
  lc.rotate(rock);
  lc.fillStyle='#F2F5FB';
  lc.fill(hull(1));
  lc.strokeStyle='#F2F5FB';
  lc.lineWidth=2;
  lc.stroke(hull(1));
  lc.fillStyle='#4E5152';
  lc.fill(hull(0.80));
  lc.strokeStyle='#3E4246';
  lc.lineWidth=1;
  lc.stroke(hull(0.80));
  /* 甲板板缝 + 铆钉 */
  lc.save();
  lc.clip(hull(0.80));
  lc.fillStyle='#45484C';
  for(var px2=-b+2;px2<b-1;px2+=3){
    lc.fillRect(px2,-l+1,1,l*2-2);
  }
  for(var px3=-b+4;px3<b-2;px3+=7){
    for(var ry2=-l+4;ry2<l-3;ry2+=4){
      lc.fillRect(px3,ry2,1,1);
    }
  }
  lc.restore();
  /* 艏楼块 */
  lc.fillStyle='#F2F5FB';
  lc.fillRect(-3,-l,7,4);
  lc.fillStyle='#9AA0A8';
  lc.fillRect(-2,-l+1,5,2);
  lc.fillStyle='#F2F5FB';
  lc.fillRect(-1,-l+6,2,2);
  /* 艏斜缘断续白块 */
  function rimGap(gx,gy,ang){
    lc.save();
    lc.translate(gx,gy);
    lc.rotate(ang);
    lc.fillStyle='#0A0F16';
    lc.fillRect(-0.6,-2.8,1.2,5.6);
    lc.restore();
  }
  var aBow=Math.atan2(l*0.22,b-3.5);
  [0.12,0.32,0.52,0.72,0.92].forEach(function(t){
    var ex=(3.5+(b-3.5)*t)*0.90, ey=(-l+l*0.22*t)*0.90;
    rimGap(ex,ey,aBow); rimGap(-ex,ey,-aBow);
  });
  /* 艏甲板设备 */
  lc.fillStyle='rgba(0,0,0,.22)';
  [-1,1].forEach(function(sd){
    lc.fillRect(Math.round(sd*b*0.21),-l+Math.round(l*0.30)+2,2,1);
    lc.fillRect(Math.round(sd*b*0.55),-l+Math.round(l*0.40)+2,2,1);
    lc.fillRect(Math.round(sd*b*0.28),-l+Math.round(l*0.40)+2,2,1);
    lc.fillRect(Math.round(sd*b*0.55),-l+Math.round(l*0.50)+2,2,1);
  });
  lc.fillStyle='#E8ECF4';
  [-1,1].forEach(function(sd){
    lc.fillRect(Math.round(sd*b*0.21)-1,-l+Math.round(l*0.30),2,2);
    lc.fillRect(Math.round(sd*b*0.55)-1,-l+Math.round(l*0.40),2,2);
    lc.fillRect(Math.round(sd*b*0.28)-1,-l+Math.round(l*0.40),2,2);
    lc.fillRect(Math.round(sd*b*0.55)-1,-l+Math.round(l*0.50),2,2);
  });
  /* 中央舱盖 */
  var hx0=-Math.round(b*0.32), hx1=Math.round(b*0.32);
  var hy0=-l+Math.round(l*0.50), hh=Math.max(4,Math.round(l*0.10));
  lc.fillStyle='#6E6C62';
  lc.fillRect(hx0,hy0,hx1-hx0,hh);
  lc.strokeStyle='#E8ECF4';
  lc.lineWidth=1;
  lc.strokeRect(hx0+0.5,hy0+0.5,hx1-hx0-1,hh-1);
  lc.fillStyle='#4A4A44';
  var hw3=(hx1-hx0)/3;
  lc.fillRect(Math.round(hx0+hw3),hy0+1,1,hh-2);
  lc.fillRect(Math.round(hx0+hw3*2),hy0+1,1,hh-2);
  /* 两舷大绞盘 */
  lc.fillStyle='rgba(0,0,0,.22)';
  lc.fillRect(-Math.round(b*0.82)-1,-l+Math.round(l*0.66)+2,4,1);
  lc.fillRect(Math.round(b*0.82)-1,-l+Math.round(l*0.66)+2,4,1);
  lc.fillStyle='#E8ECF4';
  lc.fillRect(-Math.round(b*0.82)-2,-l+Math.round(l*0.66),4,2);
  lc.fillRect(Math.round(b*0.82)-2,-l+Math.round(l*0.66),4,2);
  lc.fillStyle='#8A9098';
  lc.fillRect(-Math.round(b*0.82)-1,-l+Math.round(l*0.66)+1,2,1);
  lc.fillRect(Math.round(b*0.82)-1,-l+Math.round(l*0.66)+1,2,1);
  /* 两舷系缆桩 */
  for(var by2=-Math.round(l*0.70);by2<=Math.round(l*0.80);by2+=14){
    lc.fillStyle='#E8ECF4';
    lc.fillRect(-b-2,by2,4,3);
    lc.fillRect(b-2,by2,4,3);
    lc.fillStyle='#39404E';
    lc.fillRect(-b-1,by2+1,1,1);
    lc.fillRect(b-1,by2+1,1,1);
  }
  /* 货舱（返回舱井矩形） */
  function hold(y0,y1,hwF){
    var x0=-Math.round(b*hwF), x1=Math.round(b*hwF);
    var w=x1-x0, h=y1-y0;
    if(w<8||h<8)return null;
    lc.fillStyle='#E8ECF4';
    lc.fillRect(x0,y0,w,h);
    lc.fillStyle='#2A323E';
    lc.fillRect(x0+1,y0+2,w-2,h-4);
    lc.fillStyle='rgba(130,160,200,.20)';
    lc.fillRect(x1-5,y0+2,4,h-4);
    lc.fillStyle='rgba(0,0,0,.38)';
    lc.fillRect(x0+1,y0+2,3,h-4);
    lc.fillStyle='rgba(150,175,205,.14)';
    lc.fillRect(x0+1,y1-4,w-2,2);
    lc.fillStyle='#3A4350';
    for(var gx=x0+3;gx<x1-2;gx+=3){
      lc.fillRect(gx,y0+2,1,h-4);
    }
    for(var gy=y0+4;gy<y1-3;gy+=4){
      lc.fillRect(x0+1,gy,w-2,1);
    }
    lc.fillStyle='#2E3338';
    for(var sx=x0+3;sx<x1-2;sx+=3){
      lc.fillRect(sx,y0,1,1);
      lc.fillRect(sx,y1-2,1,1);
    }
    lc.fillStyle='#A87848';
    lc.fillRect(x0,y0,2,2);
    lc.fillRect(x1-2,y0,2,2);
    lc.fillRect(x0,y1-2,2,2);
    lc.fillRect(x1-2,y1-2,2,2);
    lc.fillRect(x0+Math.round(w*0.25),y0,2,2);
    lc.fillRect(x0+Math.round(w*0.75)-1,y0,2,2);
    lc.fillRect(x0+Math.round(w*0.25),y1-2,2,2);
    lc.fillRect(x0+Math.round(w*0.75)-1,y1-2,2,2);
    lc.fillRect(x0,y0+Math.round(h*0.5)-1,2,2);
    lc.fillRect(x1-2,y0+Math.round(h*0.5)-1,2,2);
    return {x0:x0+1,y0:y0+2,x1:x1-1,y1:y1-2};
  }
  var well1=hold(-l+Math.round(l*0.82), -l+Math.round(l*1.36), 0.90);
  var well2=hold(-l+Math.round(l*1.60), l-1, 0.90);
  /* 舱内不再画集装箱：4 个月份舱位由 #plMonthTrack 的 DOM 叠层承担 */
  /* 双层舷缘暗线 */
  lc.fillStyle='#39404E';
  lc.fillRect(-Math.round(b*0.94),-Math.round(l*0.78),1,Math.round(l*1.68));
  lc.fillRect(Math.round(b*0.94)-1,-Math.round(l*0.78),1,Math.round(l*1.68));
  lc.restore();
  /* 像素图 + 字符块（整图可旋转贴出） */
  var iw=lowW*PIX, ih=lowH*PIX;
  if(!bulkImg||bulkImg.width!==iw||bulkImg.height!==ih){
    bulkImg=document.createElement('canvas');
    bulkImg.width=iw;bulkImg.height=ih;
    bulkImgCtx=bulkImg.getContext('2d');
  }
  bulkImgCtx.setTransform(1,0,0,1,0,0);
  bulkImgCtx.clearRect(0,0,iw,ih);
  bulkImgCtx.imageSmoothingEnabled=false;
  bulkImgCtx.drawImage(low,0,0,iw,ih);
  asciiBlocksAt(bulkImgCtx,cvEl,lc,lowW,lowH,0,0,PIX);
  ctx.imageSmoothingEnabled=false;
  ctx.save();
  ctx.translate(cx,cy+bobY);
  if(rot)ctx.rotate(rot);
  ctx.drawImage(bulkImg,-iw/2,-ih/2,iw,ih);
  ctx.restore();
  ctx.imageSmoothingEnabled=true;
  /* 船体外轮廓暗线 */
  ctx.save();
  ctx.translate(cx,cy+bobY);
  if(rot)ctx.rotate(rot);
  ctx.rotate(rock);
  ctx.scale(PIX,PIX);
  ctx.strokeStyle='rgba(14,20,30,.85)';
  ctx.lineWidth=0.35;
  ctx.stroke(hull(1));
  ctx.restore();
  /* —— ASCII 水 —— */
  function hullTest(x,y){
    var hx=(x-cx)/PIX, hy=(y-(cy+bobY))/PIX;
    var rx=hx*cosT+hy*sinT, ry=-hx*sinT+hy*cosT;
    var lx=rx*cosR+ry*sinR, ly=-rx*sinR+ry*cosR;
    return lc.isPointInPath(hull(1),lx,ly);
  }
  var totA=rot+rock, cosA=Math.cos(totA), sinA=Math.sin(totA);
  ctx.font='600 '+Math.max(6,Math.round(PIX*1.2))+'px '+cachedFont(cvEl);
  ctx.textAlign='center';ctx.textBaseline='alphabetic';
  /* 横向波浪带 */
  for(var wy2=cy-L/2-40;wy2<=cy+L/2+40;wy2+=13){
    var band=Math.sin(now*0.0011+wy2*0.13+phase);
    if(band<0.22)continue;
    for(var wx2=cx-B-90;wx2<=cx+B+90;wx2+=8){
      if(hullTest(wx2,wy2))continue;
      var bh=hash((wx2/8)|0,(wy2/13)|0,Math.floor(now/220));
      if(bh<0.5)continue;
      ctx.fillStyle=bh<0.72?'rgba(110,132,168,.42)':'rgba(85,105,140,.55)';
      ctx.fillText(bh<0.62?'~':'-',wx2,wy2);
    }
  }
  /* 贴舷泡沫 */
  var NL=Math.ceil(L/2/6)+3,NB=Math.ceil(B/2/4)+3;
  for(var jw=-NL;jw<=NL;jw++){
    for(var iw2=-NB;iw2<=NB;iw2++){
      var qx2=cx+iw2*4,qy2=cy+jw*6;
      if(hullTest(qx2,qy2))continue;
      var wl=hullTest(qx2-4,qy2)||hullTest(qx2+4,qy2)||hullTest(qx2,qy2-6)||hullTest(qx2,qy2+6);
      if(!wl)continue;
      var wlh=hash(iw2,jw,Math.floor(now/200));
      ctx.fillStyle=wlh<0.5?'rgba(235,240,250,.8)':'rgba(210,220,240,.55)';
      ctx.fillText(wlh<0.3?':':'.',qx2,qy2+3);
    }
  }
  /* 艏尖 V 形泡沫 */
  var tipX=cx+Math.sin(totA)*L/2, tipY=cy+bobY-Math.cos(totA)*L/2;
  for(var gy2=-8;gy2<=52;gy2+=4){
    for(var gx2=-38;gx2<=38;gx2+=4){
      if((gx2*gx2)/1444+((gy2-20)*(gy2-20))/1936>1)continue;
      var ox2=gx2*cosA-gy2*sinA, oy2=gx2*sinA+gy2*cosA;
      var qx3=tipX+ox2, qy3=tipY+oy2;
      if(hullTest(qx3,qy3))continue;
      var th=hash(gx2|0,gy2|0,Math.floor(now/170));
      if(th<0.62){
        ctx.fillStyle=th<0.28?'rgba(235,240,250,.85)':'rgba(200,212,236,.55)';
        ctx.fillText(th<0.13?'*':(th<0.28?'+':(th<0.42?':':'.')),qx3,qy3+3);
      }
    }
  }
  /* 两大块泡沫 */
  [-1,1].forEach(function(side){
    [-0.14,0.30].forEach(function(yf){
      var ccx=cx+side*(B/2+3)*cosA-(yf*L)*sinA;
      var ccy=cy+bobY+side*(B/2+3)*sinA+(yf*L)*cosA;
      var ry=Math.max(36,L*0.22), rx=Math.max(8,B*0.07);
      for(var gy=-ry;gy<=ry;gy+=5){
        for(var gx=-rx;gx<=rx;gx+=4){
          var d2=(gx*gx)/(rx*rx)+(gy*gy)/(ry*ry);
          if(d2>1)continue;
          var ox3=gx*cosA-gy*sinA, oy3=gx*sinA+gy*cosA;
          var px3=ccx+ox3, py3=ccy+oy3;
          if(hullTest(px3,py3))continue;
          var fh=hash(px3|0,py3|0,Math.floor(now/170));
          if(fh<0.6){
            ctx.fillStyle=fh<0.3?'rgba(235,240,250,.85)':'rgba(200,212,236,.6)';
            ctx.fillText(fh<0.14?'*':(fh<0.3?'+':(fh<0.46?':':'.')),px3,py3+3);
          }
        }
      }
    });
  });
  return {cx:cx, cy:cy+bobY, rot:rot+rock};
}

/* 大货轮交互覆盖层：选中描边 + 拖拽中的箱体 */



/* —— 大货轮：入场/出场位移 + 缓存重画 + 贴图（P1 与月度过渡共用） —— */
function drawBulkScene(now){
  var bL=420,bB=Math.round(bL*0.355);
  var targetCx=bulkHomeX(),targetCy=H-350;
  syncBulkDx();
  var brot=bulkHeading;
  var fwdX=Math.sin(brot),fwdY=-Math.cos(brot);
  var bp=bulkEnterT?Math.min(1,Math.max(0,(now-bulkEnterT)/bulkEnterDur)):1;
  var be=1-Math.pow(1-bp,3);
  var bd=-700*(1-be);
  if(bulkExitT){
    var ep=Math.min(1,Math.max(0,(now-bulkExitT)/2000));   /* 出场与入场严格对称（2s） */
    bd=700*Math.pow(ep,3);   /* 入场 bd=-700*(1-p)^3 的时间镜像 */
  }
  var ccx=targetCx+fwdX*bd, ccy=targetCy+fwdY*bd;
  var animating=(bp<1)||!!bulkExitT;
  if(animating){
    /* —— 入场/出场：整船预渲染一次，逐帧只做整图位移（大幅降低开销，不卡顿不跳帧） —— */
    var key=brot.toFixed(3);
    if(!bulkImgBig||bulkImgBigKey!==key){
      var iw=Math.ceil(bB*2+200), ih=Math.ceil(bL+160);
      bulkImgBig=document.createElement('canvas');
      bulkImgBig.width=Math.ceil(iw*dpr);bulkImgBig.height=Math.ceil(ih*dpr);
      var bic=bulkImgBig.getContext('2d');
      bic.setTransform(dpr,0,0,dpr,0,0);
      var rr=Math.sin(now*0.0013+4.0)*0.025;
      bulkImgRock=Math.round(rr/0.02)*0.02;
      drawBulkCarrierAt(bic,decoCv,iw/2,ih/2+bL/2,bL,bB,now,4.0,brot,6,-1,null);
      bulkImgBig._w=iw;bulkImgBig._h=ih;
      bulkImgBigKey=key;
    }
    dctx.drawImage(bulkImgBig,ccx-bulkImgBig._w/2,ccy-bulkImgBig._h/2,bulkImgBig._w,bulkImgBig._h);
    bulkPose={cx:ccx,cy:ccy,rot:brot+bulkImgRock};
  }else{
    if(!bulkCache||bulkCache.width!==decoCv.width||bulkCache.height!==decoCv.height){
      bulkCache=document.createElement('canvas');
      bulkCache.width=decoCv.width;bulkCache.height=decoCv.height;
      bulkCacheCtx=bulkCache.getContext('2d');
      drawScene._lastBulk=0;
    }
    if(!drawScene._lastBulk||now-drawScene._lastBulk>90){
      drawScene._lastBulk=now;
      var bctx2=bulkCacheCtx;
      bctx2.setTransform(dpr,0,0,dpr,0,0);
      bctx2.clearRect(0,0,W,H);
      bulkPose=drawBulkCarrierAt(bctx2,decoCv,targetCx,targetCy+bL/2,bL,bB,now,4.0,brot,6,-1,null);
    }
    dctx.drawImage(bulkCache,0,0,W,H);
  }
}

/* —— 竖屏（2026-12-01）下船的「家」 ——
   横屏画面宽：月度的小货船一排从 x=80 起贴着左边（右边留给标签和进出场的船道），宏观的大货轮停在左下角、
   船尾埋进屏幕左边（x=150）。竖屏横向只有一半，这样摆一排船挤在左下、货轮一半在屏幕外——
   小货船整排居中；大货轮居中，四个舱位都够得着。货舱上的月份舱位（planner.css 的 .mo-slot）靠 --bulk-dx 跟着挪 */
var _bulkDx=null;
function isPortraitSea(){return H>W}
function fleetX0(gap,B){
  if(!isPortraitSea())return 80;
  return Math.max(80,Math.round((W-((shipCount-1)*gap+B))/2));
}
function bulkHomeX(){return isPortraitSea()?Math.round(W/2):150}
function syncBulkDx(){
  var bx=bulkHomeX();
  if(bx===_bulkDx)return;
  _bulkDx=bx;
  try{document.documentElement.style.setProperty('--bulk-dx',(bx-150)+'px')}catch(e){}
}

/* —— 当前镜头 Y 偏移（两屏池塘：#plannerOcean 的 translateY） ——
   性能（无损）：同一 30ms 窗口（≈一个 tick）内的多次调用必然读到同一个 computed
   transform——期间没有其他代码运行——合并为一次解析，值与逐次直读完全一致。 */
var _camYBucket=-1,_camYVal=0;
function oceanCamY(){
  try{
    var bucket=Math.floor(performance.now()/30);
    if(bucket===_camYBucket)return _camYVal;
    var oc=document.getElementById('plannerOcean');
    if(!oc){_camYBucket=bucket;_camYVal=0;return 0}
    var tf=getComputedStyle(oc).transform;
    var v=0;
    if(tf&&tf!=='none'){
      var m=tf.match(/matrix\(([^)]+)\)/);
      if(m){var p=m[1].split(',');v=parseFloat(p[5])||0}
    }
    _camYBucket=bucket;_camYVal=v;
    return v;
  }catch(e){return 0}
}

/* —— 月份标签跟随船体：位置 + 旋转同步（船中心在 viewport 的 (150, VH-350)） —— */
var SLOT_BASE=[[386,134],[284,90],[224,48],[158,54]];  /* 每个区域的 bottom,height（与 CSS 一致） */
function updateMonthLabels(){
  var els=document.querySelectorAll('#plMonthTrack .mo-slot');
  if(!els.length)return;
  var VH=window.innerHeight;
  var p=bulkPose;
  var total=p?(p.rot||0):0;
  var cosT=Math.cos(total),sinT=Math.sin(total);
  var bx=bulkHomeX();
  var shipCx=p?p.cx:bx, shipCy=p?(p.cy+54):(VH-350);
  for(var i=0;i<els.length&&i<4;i++){
    var b=SLOT_BASE[i];
    var baseCy=VH-b[0]-b[1]/2;
    var rel=baseCy-(VH-350);
    var tx=shipCx-rel*sinT;
    var ty=shipCy+rel*cosT;
    els[i].style.transform='translate('+(tx-bx).toFixed(1)+'px,'+(ty-baseCy).toFixed(1)+'px) rotate('+(total*180/Math.PI).toFixed(2)+'deg)';
  }
}

/* 周视图按当日工时设置码头堆积物：arr[码头序号]=0~10 */
export function setWeekDockLevels(arr){weekDockLevels=arr||null;}

/* 拖拽悬停高亮（由月/周视图的 drag.onHover 调用） */
export function setDropHover(kind,idx){dropHover=kind?{kind:kind,idx:idx}:null;}

/* 画布对象命中测试（视口坐标）：月度货船 / 周度码头 */
export function shipHitAt(cx,cy){
  try{
    if(mode!=='month'||!decoCv||decoCv.style.display==='none')return null;
    var r=decoCv.getBoundingClientRect();
    var x=cx-r.left,y=cy-r.top;
    for(var i=0;i<shipHits.length;i++){
      var h=shipHits[i];
      if(h.wk&&x>=h.x&&x<=h.x+h.w&&y>=h.y&&y<=h.y+h.h)return {i:i,wk:h.wk};
    }
  }catch(e){}
  return null;
}
export function dockHitAt(cx,cy){
  try{
    if(mode!=='week'||!decoCv||decoCv.style.display==='none')return null;
    var r=decoCv.getBoundingClientRect();
    var x=cx-r.left,y=cy-r.top;
    for(var i=0;i<dockHits.length;i++){
      var h=dockHits[i];
      var dx=x-h.ox,dy=y-h.oy;
      var det=h.ux*h.vy-h.uy*h.vx;
      if(Math.abs(det)<1e-6)continue;
      var u=(dx*h.vy-dy*h.vx)/det;
      var v=(h.ux*dy-h.uy*dx)/det;
      if(u>=0&&u<=1&&v>=0&&v<=1)return {i:i,wd:h.wd};
    }
  }catch(e){}
  return null;
}

/* —— 宏观/周度→月度：点击瞬间就让小船开始入场（不用等切页） —— */
export function startMonthEntryPreview(mk, fromRight){
  if(monthEntryPreview)return;
  monthEntryPreview=true;
  monthPreviewUsed=true;
  shipExitT=0;
  shipEntryRight=(fromRight!==false);   /* 周度线从右侧斜入；宏观线从底部开出 */
  shipEntryTotal=(fromRight?2000:4050);   /* 预演到切页约 2.05s：页内可见入场仍保持 2s */
  shipEnterT=performance.now();
  drawScene._lastShip=0;
  /* 同步计算（monthWeeks 已静态导入）：点击瞬间就能开始画小船 */
  try{
    var key=mk||lastMonthKey||today().m;
    lastMonthKey=key;   /* 预演后保持当前月份，供下一次周度→月度预演同步计算 */
    shipWeeks=monthWeeks(key);
    shipCount=Math.max(1,shipWeeks.length);
    shipEntryRanks=makeEntryRanks(shipCount);
    shipTiming();
    var tw=today().w;
    shipFullIdx=shipWeeks.indexOf(tw);
    if(shipFullIdx<0)shipFullIdx=0;
    shipDepths=[];
    for(var si=0;si<shipCount;si++){
      shipDepths.push(si===shipFullIdx?0:(0.30+Math.random()*0.36));
    }
    shipCountReady=true;
  }catch(e){shipCount=4;shipFullIdx=0;shipDepths=[0,0.42,0.58,0.50];shipEntryRanks=makeEntryRanks(shipCount);shipCountReady=true;}
}

/* —— 周度页向下退场（码头+任务树） —— */
export function startWeekExit(){
  if(weekExitT)return;
  weekExitT=performance.now();
}

/* —— 单人船先开出去（月度→其它页面） —— */
export function startBackExit(){
  if(backExitT)return;
  backExitT=performance.now();
}

/* —— 离开月度页：4 艘小货船按不同速度向前开出去（供 views 延迟切页） —— */
export function startMonthExit(){
  if(shipExitT)return;
  monthPreviewUsed=false;
  shipExitT=performance.now();
  weekEnterT=0;   /* 码头相对水面静止：不升起，随镜头下拉进入画面 */
  weekDocksEarly=true;
  /* 4 档速度随机分配给每艘船：每次离场的快慢组合都不同，制造随机感 */
  shipExitSpeeds=[];
  shipExitDelays=[];
  for(var i=0;i<shipCount;i++){
    shipExitSpeeds.push(EXIT_SPEEDS[Math.floor(Math.random()*EXIT_SPEEDS.length)]);
    shipExitDelays.push(0);
  }
}

/* —— 大货轮入场：统一入口（序号防止旧定时器截断新动画） —— */
var bulkEnterSeq=0;
function beginBulkEnter(dur){
  bulkEnterDur=dur||1500;
  bulkEnterT=performance.now();
  var seq=++bulkEnterSeq;
  setTimeout(function(){ if(seq===bulkEnterSeq)bulkEnterT=0; },bulkEnterDur+200);
}
/* —— 页面读取：本次月度入场是否已由预演提前启动小船（消费一次） —— */
export function takeMonthPreviewUsed(){
  var v=monthPreviewUsed;
  monthPreviewUsed=false;
  return v;
}

/* —— 月度→宏观：数值模拟两船轨迹，算出“最近但不碰撞”的大货轮出发延迟 —— */
function computeBulkEntryDelay(){
  var strip=seastripH(performance.now());
  var L=Math.min(170,Math.max(130,strip*1.3));
  var B=Math.round(L*0.465);
  var gap=Math.max(112,B+42);
  var startX=fleetX0(gap,B);
  var bigL=420,bigB=Math.round(bigL*0.355);
  var fwdX=Math.sin(bulkHeading),fwdY=-Math.cos(bulkHeading);
  var tgtX=bulkHomeX(),tgtY=H-350;
  var bigDur=2000;
  /* 小货船出画轨迹：ab = tb - dist*p^3，p=t/dur（和实际绘制同一公式） */
  var ships=[];
  for(var i=0;i<shipCount;i++){
    var isFull=(i===shipFullIdx);
    var dep=shipDepths[i]||0;
    var tb=isFull?(H-34):(H+Math.round(dep*L));
    var spd=shipExitSpeeds[i]||600;
    var dist=tb+L+80;
    ships.push({x:startX+i*gap,tb:tb,dist:dist,dur:dist/spd*1000,L:L,B:B});
  }
  function bigOBB(tBig){
    var p=Math.min(1,Math.max(0,tBig/bigDur));
    var bd=-700*Math.pow(1-p,3);
    return {cx:tgtX+fwdX*bd,cy:tgtY+fwdY*bd,ux:fwdX,uy:fwdY,hw:bigL/2,hu:bigB/2};
  }
  function littleRect(t){
    var out=[];
    for(var i=0;i<ships.length;i++){
      var sh=ships[i];
      var p=Math.min(1,Math.max(0,t/sh.dur));
      var ab=sh.tb-sh.dist*Math.pow(p,3);
      if(ab<-sh.L-30)continue;
      out.push({cx:sh.x,cy:ab-sh.L/2,hw:sh.B/2,hh:sh.L/2});
    }
    return out;
  }
  function hit(o,r,m){
    var dx=o.cx-r.cx,dy=o.cy-r.cy;
    var axes=[[o.ux,o.uy],[-o.uy,o.ux],[1,0],[0,1]];
    for(var a=0;a<4;a++){
      var ax=axes[a][0],ay=axes[a][1];
      var d=Math.abs(dx*ax+dy*ay);
      var ro=(o.hw+m)*Math.abs(o.ux*ax+o.uy*ay)+(o.hu+m)*Math.abs(-o.uy*ax+o.ux*ay);
      var rr=(r.hw+m)*Math.abs(ax)+(r.hh+m)*Math.abs(ay);
      if(d>ro+rr)return false;
    }
    return true;
  }
  var horizon=4200,step=20,margin=L/2;   /* 船体之间至少留一整条小货轮 */
  for(var delay=0;delay<=1950;delay+=step){   /* 上限 1.95s：保证宏观页出现时大货轮已开始入场 */
    var ok=true;
    for(var t=delay;t<=horizon;t+=step){
      var o=bigOBB(t-delay);
      var rs=littleRect(t);
      for(var k=0;k<rs.length;k++){
        if(hit(o,rs[k],margin)){ok=false;break;}
      }
      if(!ok)break;
    }
    if(ok)return delay;
  }
  return 1950;
}
export function startBulkEnter(){
  if(bulkEnterT||bulkExitT)return;
  var delay=550;
  try{delay=computeBulkEntryDelay();}catch(e){}
  setTimeout(function(){
    if(bulkEnterT||bulkExitT)return;
    beginBulkEnter(SEA_T.bulkEnter);   /* 按模拟结果出发：两船可以贴近，但不重叠 */
  },delay);
}

/* —— 页面退场动画用：大货轮出场总 Y 位移与时长（任务树同速上飞） —— */
export function bulkExitMotion(){
  return {y:Math.cos(bulkHeading)*700,dur:1200};   /* 宏观页树 1.2s 退场，给月度页留出同框时间 */
}

/* —— 月度页任务树用：第一艘小船从屏幕外一截船身升到画面所需时间 —— */
export function shipAppearDelay(){
  var strip=seastripH(performance.now());
  var L=Math.min(170,Math.max(130,strip*1.3));
  return Math.round(L/SHIP_V0*1000);
}

/* —— 页面入场动画用：大货轮当前 Y 偏移、剩余时长与曲线参数（与船体同一缓动） —— */
export function bulkEntryMotion(){
  var dur=bulkEnterDur||1500;
  var t=bulkEnterT?Math.min(dur,Math.max(0,performance.now()-bulkEnterT)):dur;
  var p0=dur?t/dur:1;
  var y0=Math.cos(bulkHeading)*700;   /* 入场起点相对停靠位的 Y 距离（向下为正） */
  return {p0:p0,y0:y0,y:y0*Math.pow(1-p0,3),remain:Math.max(0,dur-t)};
}

/* —— 点月度：船沿航向直接开出去，动画结束后再进月度页 —— */
export function sailBulkOut(done){
  if(bulkExitT)return;
  bulkExitT=performance.now();   /* 点击月份：大货轮立即出场（2s，与入场镜像） */
  setTimeout(function(){ if(done)done(); },1250);   /* 宏观页 1.2s 退场后立刻切月度页 */
  setTimeout(function(){ bulkExitT=0; },2100);
}

/* —— 小货船入场间隔：底部入场距离短，用船与船的先后把总时长拉到约 2s —— */
function makeEntryRanks(n){
  var a=[];
  for(var i=0;i<n;i++)a.push(i);
  for(var j=a.length-1;j>0;j--){                         /* Fisher-Yates 洗牌：入场先后随机 */
    var k=Math.floor(Math.random()*(j+1));
    var t=a[j];a[j]=a[k];a[k]=t;
  }
  return a;
}
/* 底部入场：让“下一艘出现”正好落在“上一艘走到视觉一半”的时刻。
   easeOutCubic 走到一半的时间比例 = 1-0.5^(1/3) ≈ 0.2063。 */
var SHIP_HALF_T=1-Math.pow(0.5,1/3);
function shipTiming(){
  var n2=Math.max(1,shipCount-1);
  shipEntryDur=shipEntryTotal/(1+SHIP_HALF_T*n2);
  shipEntryStep=shipEntryDur*SHIP_HALF_T;
}
/* 每艘船：从屏幕底边外“一截船身”处出发，先以同一初速度 SHIP_V0 匀速，
   再在最后“一截船身 L”内按 easeOutCubic 减速到 0。出发间隔固定 0.25s，顺序随机。 */
function buildShipMotions(L,H){
  var startBottom=H+2*L;   /* 船头在屏幕底边外一截船身（ab = 船头 + L） */
  var arr=[],byRank=[];
  var decel=L;             /* 减速距离 = 一截船身 */
  var Td=3*decel/SHIP_V0*1000;   /* ms */
  for(var i=0;i<shipCount;i++){
    var isFull=(i===shipFullIdx);
    var d=shipDepths[i]||0;
    var target=isFull?(H-34):(H+Math.round(d*L));
    var dist=Math.max(1,startBottom-target);
    var C=Math.max(0,dist-decel);
    var Tc=C/SHIP_V0*1000;   /* ms */
    var T=Tc+Td;
    arr[i]={dist:dist,C:C,Tc:Tc,Td:Td,T:T,decel:decel,delay:0};
    var rank=(shipEntryRanks&&shipEntryRanks[i]!=null)?shipEntryRanks[i]:i;
    byRank[rank]=i;
  }
  for(var rk=0;rk<shipCount;rk++){
    var idx=byRank[rk];
    if(idx==null)continue;
    arr[idx].delay=rk*250;   /* 每 0.25s 出发一艘，顺序随机 */
  }
  return arr;
}
function shipEnterDelay(i, right){
  if(right)return i*280;                                 /* 周度→月度：按一截船身的间距错开发船，避免途中重合 */
  return shipMotions&&shipMotions[i]?shipMotions[i].delay:0;
}

/* —— 周度→月度：小船从页面右上角外驶入，临近泊位时向下压一个弧（快艇甩尾），
      再从弧底收进泊位；船头沿路径切线，最后自然朝上 —— */
function shipEntryU(p){
  if(p<=0.6)return p;                              /* 前 60% 匀速 */
  var q=(p-0.6)/0.4;
  return 0.6+0.4*(1-Math.pow(1-q,2.5));            /* 后 40% 减速 */
}
function shipEntryCurve(ox,target,u,W,idx){
  var k=idx||0;
  var x0=W+90-k*24, y0=H-220+150-k*16;  /* 码头域右上（周度页右上角外；船头恰在码头域上边界） */
  var x1=W*0.55,     y1=H-220+160;      /* 沿码头域上沿向左滑行 */
  var x2=ox,         y2=target+260;  /* 临近泊位：控制点压到泊位正下方，向下兜一个弧再竖直收进 */
  var x3=ox,         y3=target;
  var mt=1-u;
  var bx=mt*mt*mt*x0+3*mt*mt*u*x1+3*mt*u*u*x2+u*u*u*x3;
  var by=mt*mt*mt*y0+3*mt*mt*u*y1+3*mt*u*u*y2+u*u*u*y3;
  var dx=3*mt*mt*(x1-x0)+6*mt*u*(x2-x1)+3*u*u*(x3-x2);
  var dy=3*mt*mt*(y1-y0)+6*mt*u*(y2-y1)+3*u*u*(y3-y2);
  return {x:bx,y:by,rot:Math.atan2(dx,-dy)};
}

/* 拖拽悬停高亮：货船/码头外圈虚线光晕 */
function drawDropHover(){
  if(!dropHover||!dctx)return;
  var box=null,poly=null;
  if(dropHover.kind==='ship')box=shipHits[dropHover.idx];
  else if(dropHover.kind==='dock'){var dh=dockHits[dropHover.idx];if(dh)poly=dh.pts;}
  if(!box&&!poly)return;
  try{
    dctx.save();
    dctx.strokeStyle='rgba(139,150,248,.95)';
    dctx.lineWidth=1.5;
    dctx.setLineDash([5,4]);
    dctx.shadowColor='rgba(139,150,248,.65)';
    dctx.shadowBlur=10;
    if(poly){
      dctx.beginPath();
      dctx.moveTo(poly[0].x,poly[0].y);
      for(var pi=1;pi<poly.length;pi++)dctx.lineTo(poly[pi].x,poly[pi].y);
      dctx.closePath();dctx.stroke();
    }else{
      var x=box.x-4,y=box.y-4,w=box.w+8,h=box.h+8;
      if(dctx.roundRect){dctx.beginPath();dctx.roundRect(x,y,w,h,6);dctx.stroke();}
      else dctx.strokeRect(x,y,w,h);
    }
    dctx.restore();
  }catch(e){}
}

/* —— 场景绘制 —— */
function drawScene(now){
  if(!grid())return;
  dctx.setTransform(1,0,0,1,0,0);
  dctx.clearRect(0,0,decoCv.width,decoCv.height);
  dctx.setTransform(dpr,0,0,dpr,0,0);
  dctx.font='600 '+Math.round(ch*0.74)+'px '+cachedFont(decoCv);
  dctx.textAlign='center';
  if(mode==='plan'){
    /* 左下唯一一艘大货轮：固定朝向 -20°（数学角 110°），沿航向直进直出，不转向。
       点月度→船直接开出去，标签随船一起动。 */
    drawBulkScene(now);
    updateMonthLabels();
    /* 月度离场的小货船：切到本页后继续沿航向开出画面（与大货轮同屏一段时间，不直接消失） */
    if(shipExitT){
      var seT=(now-shipExitT)/1000;
      var seStrip=seastripH(performance.now());
      var seL=Math.min(170,Math.max(130,seStrip*1.3));
      var seB=Math.round(seL*0.465);
      var seGap=Math.max(112,seB+42);
      var seX=fleetX0(seGap,seB);
      var seAny=false;
      for(var si=0;si<shipCount;si++){
        var sx0=seX+si*seGap;
        var sFull=(si===shipFullIdx);
        var sd=shipDepths[si]||0;
        var stb=sFull?(H-34):(H+Math.round(sd*seL));
        var spdE2=shipExitSpeeds[si]||600;
        var distE2=stb+seL+80;
        var durE2=distE2/spdE2;
        var eDelay2=(shipExitDelays[si]||0)/1000;
        var pe2=Math.min(1,Math.max(0,(seT-eDelay2)/durE2));
        var sab=stb-distE2*Math.pow(pe2,3);
        if(sab>-(seL+80))seAny=true;
        drawMovingShip(dctx,si,sx0,sab,seL,seB,now+si*337,0);
      }
      if(!seAny){shipExitT=0;}
    }
  }else if(mode==='month'){
    /* 从 P1 进入月度页时，大货轮可能还在出场：继续绘制它，形成两船同框 */
    if(bulkExitT||bulkEnterT)drawBulkScene(now);
    if(shipCountReady){
    /* 左下 N 艘小货船（=当月周数）：本周那艘整艘完整展示，其余按随机深度
       半埋进屏幕底缘（船头高低错落）。先画进离屏缓存、再每帧整块贴上，
       避免节流重画时画布被清空造成的闪烁。 */
    if(!shipCache||shipCache.width!==decoCv.width||shipCache.height!==decoCv.height){
      shipCache=document.createElement('canvas');
      shipCache.width=decoCv.width;shipCache.height=decoCv.height;
      shipCacheCtx=shipCache.getContext('2d');
      drawScene._lastShip=0;
    }
    var enterT=shipEnterT||0;
    var strip=seastripH(performance.now());
    var L=Math.min(170,Math.max(130,strip*1.3));
    var B=Math.round(L*0.465);
    var gap=Math.max(112,B+42);
    var startX=fleetX0(gap,B);
    var mkey=enterT+'|'+shipCount+'|'+shipFullIdx+'|'+shipDepths.join(',')+'|'+L+'|'+H+'|'+startX;
    if(shipMotionsKey!==mkey){shipMotionsKey=mkey;shipMotions=buildShipMotions(L,H);}
    var animating=false;
    if(enterT){
      for(var ai=0;ai<shipCount;ai++){
        if(shipEntryRight){
          if((now-enterT-shipEnterDelay(ai,true))<SHIP_RIGHT_DUR){animating=true;break}
        }else{
          var smA=shipMotions&&shipMotions[ai];
          if(smA&&(now-enterT-smA.delay)<smA.T){animating=true;break}
        }
      }
    }
    var exiting=!!shipExitT;
    var camY=oceanCamY();
    var camMoving=Math.abs(camY)>1;   /* 镜头还在移动：船跟着池塘平移 */
    if(animating||exiting||camMoving){
      shipHits=[];                    /* 只在逐帧重画时重建（2026-12-03 修） */
      /* —— 入场/离场：与停靠状态同一套模型（drawContainerShipAt 直接绘制） —— */
      var readyKey=enterT+'|'+shipCount;
      if(shipImgsEnter!==readyKey){
        shipImgsEnter=readyKey;
        shipMotionsKey='';
        drawScene._lastShip=0;
        try{store.emit('deco:monthShipsReady');}catch(e){}   /* 通知任务树：小船已可开始入场 */
      }
      var et=exiting?((now-shipExitT)/1000):0;
      for(var i=0;i<shipCount;i++){
        var ox=startX+i*gap;
        var isFull=(i===shipFullIdx);
        var d=shipDepths[i]||0;
        var targetBottom=isFull?(H-34):(H+Math.round(d*L));
        var ab;
        var bx=ox;
        var shipRot=0;
        var sm0=shipMotions&&shipMotions[i];
        if(!exiting&&enterT&&(now-enterT)<shipEnterDelay(i,shipEntryRight))continue;   /* 还没到出发时间：先不画，避免起点重合 */
        if(exiting){
          /* 出画：锚定水面（+camY），从静止加速；两艘延迟到镜头到位后再开 */
          var spdE=shipExitSpeeds[i]||600;
          var distE=targetBottom+L+80;
          var durE=distE/spdE;
          var eDelay=(shipExitDelays[i]||0)/1000;
          var pe=Math.min(1,Math.max(0,(et-eDelay)/durE));
          ab=targetBottom-distE*Math.pow(pe,3)+camY;
        }else if(!animating&&camMoving){
          /* 船已到位但镜头仍在移动：船随池塘一起平移 */
          ab=targetBottom+camY;
        }else{
          var pi=Math.min(1,Math.max(0,(now-enterT-shipEnterDelay(i,shipEntryRight))/(shipEntryRight?SHIP_RIGHT_DUR:shipEntryDur)));
          var e2=1-Math.pow(1-pi,3);
          if(shipEntryRight){
            /* 快艇式弧线：前 60% 匀速、后 40% 减速；船头沿切线，最后朝上 */
            var cur=shipEntryCurve(ox,targetBottom,shipEntryU(pi),W,i);
            bx=cur.x;
            ab=cur.y+camY;
            shipRot=cur.rot;
          }else{
            var startBottom=H+2*L;   /* 船头在屏幕底边外一截船身 */
            if(sm0){
              var tm=Math.max(0,now-enterT-sm0.delay);
              var sdist;
              if(tm<sm0.Tc)sdist=SHIP_V0*(tm/1000);
              else{
                var um=Math.min(1,(tm-sm0.Tc)/sm0.Td);
                sdist=sm0.C+sm0.decel*(1-Math.pow(1-um,3));
              }
              ab=startBottom-sdist;
            }else{
              ab=startBottom+(targetBottom-startBottom)*e2;
            }
          }
        }
        drawMovingShip(dctx,i,bx,ab,L,B,now,shipRot);
        if(!exiting){
          var topY=ab-L;
          var hitY=Math.max(0,topY-8);
          shipHits.push({x:ox-B/2-10,y:hitY,w:B+20,h:isFull?(L+28):(H-hitY),wk:shipWeeks[i]||null});
        }
      }
    }else{
      if(!drawScene._lastShip||now-drawScene._lastShip>90){
        drawScene._lastShip=now;
        /* 停靠状态：船体缓存每 90ms 才重画一次，命中框也只在重画时重建。
           原先 shipHits=[] 写在这个 if 外面、每个海面 tick 清一次——两次重画之间船全是「打不中」的，
           拖着卡片停在船上时高亮和 ghost 文字按 90ms 的节奏闪（用户 2026-12-03：「拖到小船上会闪烁」），
           pointerup 恰好落在空档里还会放不下去。现在只在重建时清空。 */
        shipHits=[];
        var sc2=shipCacheCtx;
        sc2.setTransform(dpr,0,0,dpr,0,0);
        sc2.clearRect(0,0,W,H);
        for(var i=0;i<shipCount;i++){
          var ox=startX+i*gap;
          var isFull=(i===shipFullIdx);
          var d=shipDepths[i]||0;
          var targetBottom=isFull?(H-34):(H+Math.round(d*L));
          var lvl=4+((i*3)%7);
          drawContainerShipAt(sc2,decoCv,ox,targetBottom,L,B,now+i*337,0.7+i*1.3,lvl,4);
          var topY=targetBottom-L;
          var hitY=Math.max(0,topY-8);
          shipHits.push({x:ox-B/2-10,y:hitY,w:B+20,h:isFull?(L+28):(H-hitY),wk:shipWeeks[i]||null});
        }
      }
      dctx.drawImage(shipCache,0,0,W,H);
    }
    /* 退场/返程期间：码头锚定水面，随镜头进出画面（周→月交接后继续画到完全出屏） */
    if(shipExitT||camY<-1){
      drawWeekPixelDocks(dctx,2*H-220+camY,now,H,weekDockLevels);
    }
    }
  }else if(mode==='week'){
    /* 底边海浪（两行错相，带白浪）：先铺一层 ASCII 浪，再压像素码头群。
       码头群占据左下后，ASCII 浪在它下方淡出，避免两种材质硬碰。 */
    var dsz=weekDocksViewport();
    var wFadeFrom=Math.max(0,dsz.w-220);
    dctx.textAlign='center';
    for(var row2=0;row2<2;row2++){
      for(var wx=0;wx<W;wx+=cw*1.6){
        var ph2=Math.sin(now/460+wx*0.013+row2*1.7);
        var wf=Math.min(1,Math.max(0.05,(wx-wFadeFrom)/220));
        dctx.fillStyle='rgba(160,180,210,'+((0.26+0.20*Math.abs(ph2))*wf).toFixed(2)+')';
        var glyph=ph2>0.35?'~':(ph2<-0.35?'-':'~');
        dctx.fillText(glyph,wx,H-6-row2*7+ph2*2.4);
      }
    }
    /* 偶发白浪花 */
    if(Math.random()<0.25){
      var sx2=Math.random()*W;
      if(sx2>dsz.w-80){
        dctx.fillStyle='rgba(230,236,246,.5)';
        dctx.fillText('*',sx2,H-10-Math.random()*8);
      }
    }
    /* 左下像素码头群：7 座码头（下排 4 + 左列 3）+ 礁石拍浪 + 今天的小船
       ——移植自原型页 dock-pixel.html（原型页已归档删除，见 git 历史），近端埋进屏幕左/下边缘 */
    /* 码头锚定水面：屏幕位置 = 周度位 + 镜头相对周度位的偏移。
       周度位镜头偏移 = H-220（与 router.moveOceanCamera 的
       -(innerHeight-54-220) 同一量；H=innerHeight-54）。
       ⚠ 曾写死 514（=开发视口 788 高时的 H-220），窗口高度不同的浏览器
       （如 Edge）里码头会整体上下错位、贴不住画面底边。 */
    var wCam=oceanCamY();
    drawWeekPixelDocks(dctx,2*H-220+wCam,now,H,weekDockLevels);
    dockHits=weekDockHitAreas(dctx,2*H-220+wCam,H);
    /* 月度→周度：剩下的小货船继续锚定水面开出 */
    if(shipExitT&&shipCountReady){
      var camY2=oceanCamY();
      var sStrip=seastripH(performance.now());
      var sL=Math.min(170,Math.max(130,sStrip*1.3));
      var sB=Math.round(sL*0.465);
      var sGap=Math.max(112,sB+42);
      var sX=fleetX0(sGap,sB);
      var seT2=(now-shipExitT)/1000;
      var anyLeft=false;
      for(var si2=0;si2<shipCount;si2++){
        var sFull2=(si2===shipFullIdx);
        var sd2=shipDepths[si2]||0;
        var stb2=sFull2?(H-34):(H+Math.round(sd2*sL));
        var spd2=shipExitSpeeds[si2]||600;
        var dist2=stb2+sL+80;
        var dur2=dist2/spd2;
        var dly2=(shipExitDelays[si2]||0)/1000;
        var p2=Math.min(1,Math.max(0,(seT2-dly2)/dur2));
        var sab2=stb2-dist2*Math.pow(p2,3)+camY2;
        if(sab2>-(sL+80))anyLeft=true;
        drawMovingShip(dctx,si2,sX+si2*sGap,sab2,sL,sB,now+si2*337,0);
      }
      if(!anyLeft){shipExitT=0;}
    }
  }

  /* 周度→月度预演：返回瞬间小船就从码头域右侧开出（周度页退场期间可见） */
  if(monthEntryPreview&&(mode==='week'||mode==='plan')&&shipCountReady){
    var camY=oceanCamY();
    var pStrip=seastripH(performance.now());
    var pL=Math.min(170,Math.max(130,pStrip*1.3));
    var pB=Math.round(pL*0.465);
    var pGap=Math.max(112,pB+42);
    var pX=fleetX0(pGap,pB);
    var pT=shipEnterT||0;
    var pRight=shipEntryRight;
    for(var pi3=0;pi3<shipCount;pi3++){
      if((now-pT)<shipEnterDelay(pi3,pRight))continue;   /* 未出发：先不画，避免起点重合 */
      var pox=pX+pi3*pGap;
      var pFull=(pi3===shipFullIdx);
      var pd=shipDepths[pi3]||0;
      var ptb=pFull?(H-34):(H+Math.round(pd*pL));
      var ppi=Math.min(1,Math.max(0,(now-pT-shipEnterDelay(pi3,pRight))/(pRight?SHIP_RIGHT_DUR:shipEntryDur)));
      var pe2=1-Math.pow(1-ppi,3);
      var pcur=pRight?shipEntryCurve(pox,ptb,shipEntryU(ppi),W,pi3):null;
      var pbx=pRight?pcur.x:pox;
      var pab=pRight?pcur.y+camY:(H+pL+30)+(ptb-(H+pL+30))*pe2;
      var psRot=pRight?pcur.rot:0;   /* 周度线沿弧线切线；宏观线从底部直上 */
      drawMovingShip(dctx,pi3,pbx,pab,pL,pB,now+pi3*337,psRot);
    }
  }
  drawDropHover();
  drawRings(now);
  drawSprays(now);
}

/* —— 循环 + 状态 —— */
var _shipNext=0;
function animateShipCards(now){
  if(now<_shipNext)return;
  _shipNext=now+120;                 /* 8fps：海浪闪动足够，避免高频噪点抖动 */
  var ships=document.querySelectorAll('#plMonthTrack .mc-ship');
  for(var i=0;i<ships.length;i++){
    var cv=ships[i];
    if(!cv.offsetParent)continue;
    paintShipCanvas(cv,cv.dataset.label||'',now);
  }
}
function tick(){
  try{
    if(decoCv&&decoCv.style.display!=='none'&&(mode==='plan'||mode==='month'||mode==='week'))drawScene(performance.now());
    if(backCv&&backCv.style.display!=='none')drawBackBoat(performance.now());
    if(mode==='plan')animateShipCards(performance.now());   /* 月卡小船：动态海浪 */
  }catch(e){console.warn('[sea]',e&&e.message)}
}

export function initAsciiSea(){
  if(started)return;
  started=true;
  decoCv=document.getElementById('decoSea');
  backCv=document.getElementById('backBoat');
  if(decoCv)dctx=decoCv.getContext('2d');
  if(backCv){
    backCv.__dpr=Math.min(window.devicePixelRatio||1,2);
    backCv.width=Math.round(168*backCv.__dpr);backCv.height=Math.round(92*backCv.__dpr);
    backCtx=backCv.getContext('2d');
    backCv.addEventListener('click',function(){
      if(backExitT)return;
      if(mode==='month'){
        /* 月度→宏观：返回船横着划回去；切页延迟由 showView 统一处理（期间小货船也开出去） */
        backExitT=performance.now();
        try{store.emit('deco:back')}catch(e){}
      }else{
        try{store.emit('deco:back')}catch(e){}
      }
    });
  }
  /* 悬停在货船/码头上时切换成小船光标 */
  document.addEventListener('pointermove',function(e){
    try{
      if(!decoCv||decoCv.style.display==='none')return;
      var hit=null;
      if(mode==='month')hit=shipHitAt(e.clientX,e.clientY);
      else if(mode==='week')hit=dockHitAt(e.clientX,e.clientY);
      var sc=document.querySelector(mode==='month'?'#viewMonth .mp-canvas .dc-scroll':'#wkCanvasArea .dc-scroll');
      if(sc)sc.style.cursor=hit?CUR_SHIP:'';
    }catch(err){}
  },true);

  /* 月度货船可点击：点船＝进入该船对应的周（与点周云团同义）。
     只在「短按且未拖动」时生效，避免画布平移误触。 */
  var downPt=null;
  document.addEventListener('pointerdown',function(e){
    downPt={x:e.clientX,y:e.clientY,t:Date.now()};
  },true);
  document.addEventListener('click',function(e){
    try{
      if(!decoCv||decoCv.style.display==='none')return;
      if(mode!=='month'&&mode!=='week')return;
      if(!downPt||Date.now()-downPt.t>450)return;
      if(Math.abs(e.clientX-downPt.x)+Math.abs(e.clientY-downPt.y)>6)return;
      if(e.target.closest&&e.target.closest('.dc-node,button,a,input,textarea,select,.mp-weekcloud,.probe-pwin,.pl-goalwin,.gv-ov,.gv-ctx'))return;
      var r=decoCv.getBoundingClientRect();
      var x=e.clientX-r.left,y=e.clientY-r.top;
      if(mode==='month'){
        for(var i=0;i<shipHits.length;i++){
          var h2=shipHits[i];
          if(h2.wk&&x>=h2.x&&x<=h2.x+h2.w&&y>=h2.y&&y<=h2.y+h2.h){
            store.emit('deco:week',{wk:h2.wk});
            e.preventDefault();e.stopPropagation();
            return;
          }
        }
      }else{
        for(var di=0;di<dockHits.length;di++){
          var dh=dockHits[di];
          if(x>=dh.x&&x<=dh.x+dh.w&&y>=dh.y&&y<=dh.y+dh.h){
            store.emit('deco:day',{wd:dh.wd});
            e.preventDefault();e.stopPropagation();
            return;
          }
        }
      }
    }catch(err){}
  },true);
  window.addEventListener('resize',function(){_gridDirty=true;   /* 尺寸缓存失效：重读画布视口 */});
  setInterval(tick,33);
}

export function updateDeco(view){
  var prevMode=mode;
  mode=view;
  dropHover=null;
  /* 从月/周以外的视图进入：返回单人船从左侧划入（月↔周互切时不重播） */
  if((view==='month'||view==='week')&&prevMode!=='month'&&prevMode!=='week'){
    backEnterT=performance.now();
    backExitT=0;
    /* 先清空画布：否则会先闪一帧上次的旧船影，再从左划入 */
    try{
      if(backCtx&&backCv){
        backCtx.setTransform(1,0,0,1,0,0);
        backCtx.clearRect(0,0,backCv.width,backCv.height);
      }
    }catch(e){}
  }
  if(view==='plan'){
    if(!bulkEnterT){bulkHeading=-(Math.random()*30)*Math.PI/180;beginBulkEnter(SEA_T.bulkEnter);}  /* 大货轮：统一 2s 慢速进场（与月度→宏观一致） */
  }
  if(view==='week'){
    weekExitT=0;                                      /* 重新进入：清掉上次离场的下沉量 */
    if(!weekDocksEarly)weekEnterT=performance.now();  /* 码头从下方升起（月度退场时已提前启动则保留） */
    weekDocksEarly=false;
    if(prevMode==='month'){
      /* 月度→周度：单人艇先开出去，到周度再从左侧划入 */
      backExitT=0;
      backEnterT=performance.now();
    }
  }
  if(view==='month'){
    if(prevMode==='week'){
      /* 周度→月度：单人艇在周度已向左开出，到月度再从左侧划入 */
      backExitT=0;
      backEnterT=performance.now();
    }
    shipExitT=0;
    bulkEnterT=0;   /* 清掉宏观页残留的入场标记，避免月度页里停着一艘大货轮 */
    if(monthEntryPreview){
      /* 上一页退场期间已开始入场：延续进度与入场方向，不重置 */
      monthEntryPreview=false;
      drawScene._lastShip=0;
    }else{
    shipEntryRight=(prevMode==='week');   /* 从周度回月度：小船改从右侧滑入 */
    shipEntryTotal=2000;
    shipCountReady=false;
    shipEnterT=performance.now();                     /* 小货船从底部开出 */
    drawScene._lastShip=0;
    /* 动态数量 = 当前查看月份的周数（循环依赖用动态导入避开：monthpage → views → ascii-sea） */
    import('./monthpage.js').then(function(mp){
      try{
        var mk=(mp.getMonth&&mp.getMonth())||today().m;
        lastMonthKey=mk;
        shipWeeks=monthWeeks(mk);
        shipCount=Math.max(1,shipWeeks.length);   /* 一月几周就几艘船（4 周＝4 艘） */
        shipEntryRanks=makeEntryRanks(shipCount);
        shipTiming();
        var tw=today().w;
        shipFullIdx=shipWeeks.indexOf(tw);        /* 本周船：整艘完整展示 */
        if(shipFullIdx<0)shipFullIdx=0;
        shipDepths=[];
        for(var si=0;si<shipCount;si++){
          /* 其余船随机埋深 30%~66% 船长：船头高低错落，每次进入重新随机 */
          shipDepths.push(si===shipFullIdx?0:(0.30+Math.random()*0.36));
        }
        shipCountReady=true;
        shipEnterT=performance.now();   /* 等月度页渲染完再开始入场，避免首帧跳到中段（闪现） */
        shipMotionsKey='';
        drawScene._lastShip=0;                    /* 强制重画缓存 */
      }catch(e){shipCount=4;shipFullIdx=0;shipDepths=[0,0.42,0.58,0.50];shipEntryRanks=makeEntryRanks(shipCount);shipCountReady=true;shipEnterT=performance.now();shipMotionsKey='';}
    }).catch(function(){shipCount=4;shipFullIdx=0;shipDepths=[0,0.42,0.58,0.50];shipEntryRanks=makeEntryRanks(shipCount);shipCountReady=true;shipEnterT=performance.now();shipMotionsKey='';});
    }
  }
}
