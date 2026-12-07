/* ================= 周规划 · 像素码头群 =================
   移植自原型页 dock-pixel.html（原型页已归档删除，见 git 历史）：432×300 低分辨率缓冲逐像素绘制，
   按视口 2×/1× 最近邻贴到海饰画布左下角；7 座码头（下排 4 + 左列 3）近端埋进屏幕边缘。
   礁石拍浪、码头拍岸、今天的小船（周几停几号码头）一并搬入。
   纯装饰：只画在 #decoSea 之上，不参与命中与布局。 */
import {today,parse} from './calendar.js';

var W=432,H=300;                  /* 逻辑画布比定稿页大 20%，像素按视口 2×/1× 放大 */
var CARGO=6;                      /* 与定稿页 ?level=6 一致 */
var DOCKS=[
  /* 下边界左 2/3：4 座（近端贴底边，朝水面延伸；间距比定稿页再拉开） */
  {ox:12, oy:H+17, len:96, wd:26, seed:1, U:{x:0.52,y:-0.84}, V:{x:0.86,y:0.22}},
  {ox:100,oy:H+19, len:72, wd:24, seed:2, U:{x:0.52,y:-0.84}, V:{x:0.86,y:0.22}},
  {ox:190,oy:H+16, len:114,wd:26, seed:3, U:{x:0.52,y:-0.84}, V:{x:0.86,y:0.22}},
  {ox:292,oy:H+18, len:84, wd:25, seed:4, U:{x:0.52,y:-0.84}, V:{x:0.86,y:0.22}},
  /* 左边界下 2/3：3 座（近端贴左边，朝右延伸） */
  {ox:-17, oy:108, len:62, wd:24, seed:5, U:{x:0.94,y:-0.30}, V:{x:0.50,y:0.34}},
  {ox:-14, oy:176, len:86, wd:26, seed:6, U:{x:0.94,y:-0.30}, V:{x:0.50,y:0.34}},
  {ox:-17, oy:244, len:70, wd:24, seed:7, U:{x:0.94,y:-0.30}, V:{x:0.50,y:0.34}}
];
/* 礁石 1 大 2 中 2 小，贴着屏幕左/下边缘，并错开码头 */
var ROCKS=[
  {x:10, y:129,r:8},
  {x:8,  y:197,r:5},
  {x:80, y:286,r:5},
  {x:250,y:288,r:7},
  {x:370,y:286,r:10}
];
export var DAY_ORDER=[4,5,6,0,1,2,3];    /* 周一..周日 → 码头序号（左列上→下，再下排左→右） */
var DAY_NAMES=['一','二','三','四','五','六','日'];

var st=null;

function init(){
  var mk=function(){
    var cv=document.createElement('canvas');cv.width=W;cv.height=H;
    var g=cv.getContext('2d');g.imageSmoothingEnabled=false;
    return {cv:cv,g:g};
  };
  var base=mk(),wave=mk(),dyn=mk();
  st={base:base.cv,bctx:base.g,wave:wave.cv,wctx:wave.g,dyn:dyn.cv,dctx:dyn.g,g:base.g,
      seed:11,parts:[],rings:[],baseAt:0,waveAt:0,dynAt:0,scale:2,now:0};
}
function rnd(){st.seed=(st.seed*16807)%2147483647;return st.seed/2147483647}
function ri(a,b){return a+Math.floor(rnd()*(b-a+1))}
function px(x,y,w,h,c){st.g.fillStyle=c;st.g.fillRect(Math.round(x),Math.round(y),w,h)}
function line(x0,y0,x1,y1,c,w){
  w=w||1;
  x0=Math.round(x0);y0=Math.round(y0);x1=Math.round(x1);y1=Math.round(y1);
  var dx=Math.abs(x1-x0),dy=Math.abs(y1-y0),sx=x0<x1?1:-1,sy=y0<y1?1:-1,err=dx-dy;
  while(true){
    st.g.fillStyle=c;st.g.fillRect(x0,y0,w,w);
    if(x0===x1&&y0===y1)break;
    var e2=2*err;
    if(e2>-dy){err-=dy;x0+=sx}
    if(e2<dx){err+=dx;y0+=sy}
  }
}
function poly(pts,c){
  var g=st.g;
  g.beginPath();g.moveTo(pts[0].x,pts[0].y);
  for(var i=1;i<pts.length;i++)g.lineTo(pts[i].x,pts[i].y);
  g.closePath();g.fillStyle=c;g.fill();
}

/* —— 礁石：湿痕底 + 水线浪圈 + 苔藓 —— */
function rock(x,y,r){
  var g=st.g;
  /* 水下湿痕 / 倒影 */
  g.fillStyle='rgba(10,14,16,.34)';
  g.beginPath();g.ellipse(x,y+r*0.38,r*1.02,r*0.30,0,0,6.283);g.fill();
  g.fillStyle='rgba(120,150,150,.06)';
  g.beginPath();g.ellipse(x,y+r*0.30,r*1.22,r*0.34,0,0,6.283);g.fill();
  var chunks=[[0,0,1.0],[-0.5,0.1,0.55],[0.52,0.12,0.5],[-0.05,-0.4,0.55]];
  chunks.forEach(function(ch){
    var cx=x+ch[0]*r,cy=y+ch[1]*r,cr=r*ch[2];
    g.fillStyle='#2c2825';g.beginPath();g.arc(cx,cy,cr,0,6.283);g.fill();
    g.fillStyle='#3a332d';g.beginPath();g.arc(cx-cr*0.15,cy-cr*0.2,cr*0.76,0,6.283);g.fill();
  });
  g.fillStyle='#3f5a44';
  var mossN=5+Math.round(r*0.7);
  for(var m=0;m<mossN;m++)g.fillRect(Math.round(x-r*0.5+rnd()*r),Math.round(y-r*0.6+rnd()*r*0.4),ri(1,3),ri(1,2));
  g.fillStyle='#4d6b50';
  for(var m2=0;m2<5;m2++)g.fillRect(Math.round(x-r*0.4+rnd()*r*0.8),Math.round(y-r*0.55+rnd()*r*0.3),1,1);
  /* 水线一圈常驻细浪 */
  var rim=Math.max(8,Math.round(r*2.4));
  for(var k=0;k<rim;k++){
    var a=k/rim*6.283;
    g.fillStyle='rgba(198,220,230,'+(0.10+0.10*Math.sin(a*2+r)).toFixed(2)+')';
    g.fillRect(Math.round(x+Math.cos(a)*r*1.10),Math.round(y+Math.sin(a)*r*0.42+r*0.18),1,1);
  }
  var foamN=10+Math.round(r*2.2);
  for(var f=0;f<foamN;f++){
    var a2=rnd()*6.283,rad=r*(1.0+rnd()*0.35);
    g.fillStyle='rgba(236,242,244,'+(0.40+rnd()*0.5).toFixed(2)+')';
    g.fillRect(Math.round(x+Math.cos(a2)*rad),Math.round(y+Math.sin(a2)*rad*0.55+r*0.10),1,1);
  }
}

/* —— 拍浪粒子 —— */
function spawnAt(x,y,n){
  var now=performance.now();
  for(var i=0;i<n;i++){
    st.parts.push({x0:x+(Math.random()-0.5)*7,y0:y,vx:(Math.random()-0.5)*28,vy:-18-Math.random()*28,
      born:now,life:0.35+Math.random()*0.4});
  }
  if(st.parts.length>180)st.parts.splice(0,st.parts.length-180);
}
function spawnSplashes(now){
  ROCKS.forEach(function(r){
    if(!r.next)r.next=now+300+Math.random()*900;
    if(now>r.next){
      r.next=now+700+Math.random()*1500;
      var wy=r.y+r.r*0.16;
      spawnAt(r.x,wy,4+Math.round(r.r*0.5));
      st.rings.push({x:r.x,y:wy,t0:now,scale:0.55+r.r/14});
    }
  });
  DOCKS.forEach(function(d){
    if(!d.nextSplash)d.nextSplash=now+200+Math.random()*700;
    if(now>d.nextSplash){
      d.nextSplash=now+800+Math.random()*1400;
      var u=10+Math.random()*(d.len-20);
      var sx=d.ox+d.U.x*u+d.V.x*(-4);
      var sy=d.oy+d.U.y*u+d.V.y*(-4);
      spawnAt(sx,sy,4);
      st.rings.push({x:sx,y:sy,t0:now,scale:1.0});
    }
  });
}
function drawSplashes(now){
  var g=st.g;
  for(var i=st.rings.length-1;i>=0;i--){
    var r0=st.rings[i],age=(now-r0.t0)/1000;
    if(age>0.9){st.rings.splice(i,1);continue}
    var rad=(4+age*15)*(r0.scale||1),al=(1-age/0.9)*0.7,steps=Math.max(8,Math.round(rad*0.9));
    for(var k=0;k<steps;k++){
      var a=k/steps*6.283;
      g.fillStyle='rgba(236,242,248,'+al.toFixed(2)+')';
      g.fillRect(Math.round(r0.x+Math.cos(a)*rad),Math.round(r0.y+Math.sin(a)*rad*0.38),1,1);
    }
  }
  for(var j=st.parts.length-1;j>=0;j--){
    var p=st.parts[j],t=(now-p.born)/1000;
    if(t>p.life){st.parts.splice(j,1);continue}
    var ppx=p.x0+p.vx*t,ppy=p.y0+p.vy*t+0.5*72*t*t,al2=1-t/p.life;
    g.fillStyle='rgba(236,242,248,'+al2.toFixed(2)+')';
    g.fillRect(Math.round(ppx),Math.round(ppy),1,1);
    if(al2>0.55){
      g.fillStyle='rgba(198,214,228,'+(al2*0.55).toFixed(2)+')';
      g.fillRect(Math.round(ppx)-1,Math.round(ppy),1,1);
    }
  }
}

/* —— 木桩 / 木箱 / 木桶 —— */
function post(p,h){
  var g=st.g,x=Math.round(p.x),y=Math.round(p.y);
  for(var f=0;f<6;f++){
    g.fillStyle='rgba(236,242,244,'+(0.3+rnd()*0.4).toFixed(2)+')';
    g.fillRect(x-4+ri(0,8),y+2+ri(0,2),1,1);
  }
  px(x-1,y-h,3,h+2,'#55402A');
  px(x-1,y-h,1,h+2,'#66503A');
  px(x+1,y-h,1,h+2,'#3A2A18');
  g.fillStyle='#755832';g.beginPath();g.ellipse(x+0.5,y-h,2,1,0,0,6.283);g.fill();
  g.fillStyle='#2A1E10';g.fillRect(x-2,y-h+2,5,1);
  g.fillStyle='#4A3420';g.fillRect(x-2,y-h+3,5,1);
  g.fillStyle='rgba(20,26,28,.5)';g.fillRect(x-2,y,5,1);
}
function crate(x,y,scale){
  var w=7*scale,d=4*scale,h=9*scale;
  poly([{x:x,y:y-h},{x:x+w,y:y-h+d},{x:x,y:y-h+2*d},{x:x-w,y:y-h+d}],'#8A6134');
  poly([{x:x-w,y:y-h+d},{x:x,y:y-h+2*d},{x:x,y:y+2*d},{x:x-w,y:y+d}],'#5E3E1E');
  poly([{x:x,y:y-h+2*d},{x:x+w,y:y-h+d},{x:x+w,y:y+d},{x:x,y:y+2*d}],'#704A28');
  line(x-w,y-h+d,x,y-h+2*d,'#3F2A14');
  line(x,y-h+2*d,x+w,y-h+d,'#3F2A14');
  line(x-w,y-h+d,x-w,y+d,'#3F2A14');
  line(x+w,y-h+d,x+w,y+d,'#3F2A14');
  line(x-w+1,y-h+d+1,x-1,y+2*d-1,'#8A6B40');
  line(x-1,y-h+2*d,x+w-1,y-h+d+1,'#8A6B40');
  line(x-1,y-h+2*d,x-1,y+2*d,'#8A6B40');
  line(x+1,y-h+2*d,x+w-1,y+d+1,'#8A6B40');
}
function barrel(x,y,scale){
  var g=st.g,w=4*scale,h=9*scale;
  g.fillStyle='#5E3E1E';g.fillRect(x-w,y-h,w*2,h);
  g.fillStyle='#704A28';g.fillRect(x-w+1,y-h,w*2-2,h);
  g.fillStyle='#755832';g.beginPath();g.ellipse(x,y-h,w,1.4,0,0,6.283);g.fill();
  g.fillStyle='#4A3420';g.beginPath();g.ellipse(x,y,w,1.4,0,0,6.283);g.fill();
  g.fillStyle='#2A1E10';g.fillRect(x-w,y-h+3,w*2,1);g.fillRect(x-w,y-h+h-3,w*2,1);
  g.fillStyle='#8A6B40';g.fillRect(x-w,y-h+4,w*2,1);g.fillRect(x-w,y-h+h-4,w*2,1);
  g.fillStyle='rgba(220,200,160,.32)';g.fillRect(x-w+1,y-h+2,1,h-4);
}

/* —— 单座码头：近端(ox,oy)、长度、宽度、装载密度 —— */
var DECK_COLORS=['#4A3420','#45301D','#4E3824','#47321E','#4C3722','#44301C','#503A25'];
function dp(d,u,v){
  return {x:d.ox+d.U.x*u+d.V.x*v,y:d.oy+d.U.y*u+d.V.y*v};
}
/* 端头小结构：T 头 / 绳圈 / 灯，让 7 座码头轮廓不完全一样 */
function dockHead(d,deckC){
  var g=st.g,wd=d.wd,len=d.len;
  var kind=d.seed%3;
  if(kind===1){
    var h0=dp(d,len-8,-5),h1=dp(d,len+5,-5),h2=dp(d,len+5,wd+5),h3=dp(d,len-8,wd+5);
    poly([{x:h3.x,y:h3.y},{x:h2.x,y:h2.y},{x:h2.x,y:h2.y+4},{x:h3.x,y:h3.y+4}],'#2C1D0E');
    poly([h0,h1,h2,h3],deckC);
    line(h0.x,h0.y,h1.x,h1.y,'#8A6B40');
    line(h3.x,h3.y,h2.x,h2.y,'#755832');
    line(h0.x,h0.y,h3.x,h3.y,'rgba(0,0,0,.18)');
    post(dp(d,len-2,-3),7);
    post(dp(d,len-2,wd+3),7);
  }else if(kind===0){
    var lp=dp(d,len-3,wd/2);
    g.fillStyle='rgba(232,178,90,.10)';
    g.beginPath();g.arc(lp.x,lp.y-13,6,0,6.283);g.fill();
    px(lp.x-0.5,lp.y-10,2,10,'#3A2A18');
    px(lp.x-1.5,lp.y-13,3,3,'#C99A52');
    px(lp.x-0.5,lp.y-12,1,1,'#FFF0C8');
  }else{
    var cp=dp(d,len-9,wd/2);
    for(var cr=2;cr<=4;cr+=2){
      for(var k=0;k<10;k++){
        var a=k/10*6.283;
        g.fillStyle=cr>2?'#8A6B40':'#5E3E1E';
        g.fillRect(Math.round(cp.x+Math.cos(a)*cr),Math.round(cp.y+Math.sin(a)*cr*0.55),1,1);
      }
    }
    post(dp(d,len-2,wd/2),6);
  }
}
function dock(d,level){
  var ox=d.ox,oy=d.oy,len=d.len,wd=d.wd;
  var U=d.U,V=d.V;
  function P(u,v){return {x:ox+U.x*u+V.x*v,y:oy+U.y*u+V.y*v}}
  var A=P(0,0),B=P(len,0),C=P(len,wd),D=P(0,wd);
  var deckC=DECK_COLORS[(d.seed-1)%DECK_COLORS.length]||'#4A3420';
  poly([{x:A.x,y:A.y+6},{x:B.x,y:B.y+6},{x:C.x,y:C.y+6},{x:D.x,y:D.y+6}],'rgba(16,22,24,.32)');
  poly([{x:A.x,y:A.y},{x:D.x,y:D.y},{x:D.x,y:D.y+5},{x:A.x,y:A.y+5}],'#33220F');
  poly([{x:D.x,y:D.y},{x:C.x,y:C.y},{x:C.x,y:C.y+5},{x:D.x,y:D.y+5}],'#281B0D');
  poly([A,B,C,D],deckC);
  /* 板缝：半透明叠色，让每座码头的深色底各自透出来 */
  for(var v=2.5;v<wd;v+=4){
    var p1=P(0,v),p2=P(len,v);
    line(p1.x,p1.y,p2.x,p2.y,(Math.floor(v/4)%2)?'rgba(0,0,0,.12)':'rgba(210,170,110,.045)');
  }
  for(var u=14;u<len;u+=20){
    var q1=P(u,0),q2=P(u,wd);
    line(q1.x,q1.y,q2.x,q2.y,'rgba(40,26,14,.45)');
  }
  /* 顶面受光 / 临水侧压暗 */
  line(P(4,1.2).x,P(4,1.2).y,P(len-4,1.2).x,P(len-4,1.2).y,'rgba(190,160,120,.16)');
  line(P(4,wd-1.1).x,P(4,wd-1.1).y,P(len-4,wd-1.1).x,P(len-4,wd-1.1).y,'rgba(0,0,0,.16)');
  /* 木纹：随机长短细线 */
  var grains=2+(d.seed%3);
  for(var gr=0;gr<grains;gr++){
    var gv=3+rnd()*(wd-6),gu=rnd()*len*0.55,gl=len*(0.18+rnd()*0.3);
    var g1=P(gu,gv),g2=P(Math.min(len-2,gu+gl),gv);
    line(g1.x,g1.y,g2.x,g2.y,'rgba(22,14,8,.18)');
  }
  /* 铁钉：两侧每隔一段一颗 */
  for(var nu=10;nu<len-5;nu+=18){
    var n1=P(nu,2),n2=P(nu,wd-2);
    st.g.fillStyle='#241A10';st.g.fillRect(Math.round(n1.x),Math.round(n1.y),1,1);
    st.g.fillStyle='#241A10';st.g.fillRect(Math.round(n2.x),Math.round(n2.y),1,1);
    st.g.fillStyle='rgba(150,130,95,.35)';
    st.g.fillRect(Math.round(n1.x),Math.round(n1.y)-1,1,1);
    st.g.fillRect(Math.round(n2.x),Math.round(n2.y)-1,1,1);
  }
  line(A.x,A.y,B.x,B.y,'#8A6B40',1);
  line(D.x,D.y,C.x,C.y,'#755832',1);
  for(var pu=10;pu<len;pu+=24){
    post(P(pu,-2),9);
    post(P(pu,wd+2),9);
  }
  post(P(2,-2),13);
  /* 水线附近的水渍与青苔 */
  for(var i=0;i<8;i++){
    var uu=ri(6,len-6),vv=ri(2,wd-2),pp=P(uu,vv);
    st.g.fillStyle='rgba(30,20,10,'+(0.16+rnd()*0.18).toFixed(2)+')';
    st.g.fillRect(Math.round(pp.x),Math.round(pp.y),ri(2,5),1);
  }
  var mossN=2+(d.seed%4);
  for(var mo=0;mo<mossN;mo++){
    var mu=rnd()*len,mp=P(mu,wd-1-rnd()*2);
    st.g.fillStyle='rgba(75,105,80,.55)';
    st.g.fillRect(Math.round(mp.x),Math.round(mp.y),ri(1,2),1);
  }
  dockHead(d,deckC);
  var maxN=Math.max(1,Math.floor(len/16));
  var n=level<=0?0:Math.max(1,Math.min(maxN,Math.ceil(level/10*maxN)));
  var items=[];
  for(var i2=0;i2<n;i2++){
    var fu=n>1?0.22+0.58*(i2/(n-1)):0.46;
    var fv=(i2%2===0)?0.30:0.66;
    items.push({t:(i2%2===0)?'c':'b',u:len*fu,v:wd*fv,stack:(i2===0&&level>=9)?1:0});
  }
  items.forEach(function(it){
    var p=P(it.u,it.v);
    var baseY=p.y-(it.stack?8:0);
    if(it.t==='c')crate(p.x,baseY,1.12);
    else barrel(p.x,baseY,1.05);
  });
}
/* 海浪：两道不同速度的浪沿码头边缘行进，外端持续涌出扩散环 */
function rippleDock(d,now){
  var g=st.g,len=d.len,wd=d.wd;
  var rn=Math.max(14,Math.round(len/3.5));
  for(var i=0;i<rn;i++){
    var u=(i+0.5)/rn*len;
    var w1=Math.sin(u*0.22-now/280+d.seed*1.3);
    var w2=Math.sin(u*0.11-now/520+d.seed*2.7);
    var a=0.04+0.16*Math.max(0,w1)+0.06*Math.max(0,w2);
    if(a<0.07)continue;
    var q1=dp(d,u,wd+1.4),q2=dp(d,u,-1.4);
    g.fillStyle='rgba(196,220,232,'+a.toFixed(2)+')';
    g.fillRect(Math.round(q1.x),Math.round(q1.y),1,1);
    if(w1>0.55)g.fillRect(Math.round(q1.x),Math.round(q1.y)-1,1,1);
    if(w1>0.15){
      g.fillStyle='rgba(196,220,232,'+(a*0.55).toFixed(2)+')';
      g.fillRect(Math.round(q2.x),Math.round(q2.y),1,1);
    }
  }
  /* 外端持续扩散的浪圈（每座码头相位不同） */
  var t=((now/2400+d.seed*0.13)%1);
  var rad=3+t*13,al=(1-t)*0.35;
  var ep=dp(d,len+2,wd*0.5);
  var steps=Math.max(8,Math.round(rad*1.2));
  for(var k=0;k<steps;k++){
    var ang=k/steps*6.283;
    g.fillStyle='rgba(200,222,234,'+al.toFixed(2)+')';
    g.fillRect(Math.round(ep.x+Math.cos(ang)*rad),Math.round(ep.y+Math.sin(ang)*rad*0.42),1,1);
  }
}

/* —— 今天的小船：一次只停一座码头，周几就停第几号 —— */
function boat(d,daySel,bob){
  var g=st.g;
  var u=d.len*0.55,v=-14;
  var bx=d.ox+d.U.x*u+d.V.x*v;
  var by=d.oy+d.U.y*u+d.V.y*v+bob;
  var ux=d.U.x,uy=d.U.y,vx=d.V.x,vy=d.V.y;
  function B(a,b){return {x:bx+ux*a+vx*b,y:by+uy*a+vy*b}}
  var bow=B(13,0),s1=B(8,-5),s2=B(-8,-4.6),s3=B(-11,0),s4=B(-8,4.6),s5=B(8,5);
  poly([bow,s1,s2,s3,s4,s5],'#8A6134');
  poly([B(10,0),B(6,-3.2),B(-7,-2.8),B(-8,0),B(-7,2.8),B(6,3.2)],'#241A10');
  line(s1.x,s1.y,bow.x,bow.y,'#8A6B40');
  line(bow.x,bow.y,s5.x,s5.y,'#8A6B40');
  line(s2.x,s2.y,s1.x,s1.y,'#755832');
  line(s5.x,s5.y,s4.x,s4.y,'#755832');
  line(s4.x,s4.y,s3.x,s3.y,'#3F2A14');
  line(s3.x,s3.y,s2.x,s2.y,'#3F2A14');
  line(B(1,-2.8).x,B(1,-2.8).y,B(1,2.8).x,B(1,2.8).y,'#755832');
  line(B(-3,-5).x,B(-3,-5).y,B(8,5.5).x,B(8,5.5).y,'#8A6B40');
  var moorX=d.ox+d.U.x*u,moorY=d.oy+d.U.y*u;
  line(bow.x,bow.y,moorX,moorY,'rgba(220,200,160,.6)');
  for(var i=0;i<14;i++){
    g.fillStyle='rgba(236,242,244,'+(0.35+rnd()*0.45).toFixed(2)+')';
    var fx=bx+Math.cos(rnd()*6.283)*ri(9,17);
    var fy=by+Math.sin(rnd()*6.283)*ri(3,8);
    g.fillRect(Math.round(fx),Math.round(fy),1,1);
  }
  g.font='600 7px Consolas,monospace';
  g.textAlign='center';
  g.fillStyle='rgba(236,242,248,.9)';
  g.fillText('周'+DAY_NAMES[daySel],Math.max(14,Math.min(W-14,bx)),by-17);
}

/* —— 水面微光：给黑色海面一点“港口水域”的质感（径向淡出，不留方框边） —— */
function waterTexture(){
  var g=st.g;
  for(var i=0;i<26;i++){
    g.fillStyle=i%3?'rgba(126,144,148,.10)':'rgba(112,130,134,.08)';
    g.fillRect(ri(0,W-20),ri(0,H-1),ri(8,30),1);
  }
  for(var j=0;j<46;j++){
    g.fillStyle='rgba(205,216,216,'+(0.10+rnd()*0.14).toFixed(2)+')';
    g.fillRect(ri(0,W-8),ri(0,H-1),ri(2,5),1);
  }
  for(var k=0;k<40;k++){
    g.fillStyle='rgba(232,238,240,'+(0.08+rnd()*0.12).toFixed(2)+')';
    g.fillRect(ri(0,W-2),ri(0,H-2),1,1);
  }
  /* 淡出到四周，避免低分辨率缓冲在画面上留下矩形边界 */
  var grd=g.createRadialGradient(W*0.38,H*0.72,20,W*0.38,H*0.72,W*0.72);
  grd.addColorStop(0,'rgba(0,0,0,1)');
  grd.addColorStop(.55,'rgba(0,0,0,.55)');
  grd.addColorStop(1,'rgba(0,0,0,0)');
  g.globalCompositeOperation='destination-in';
  g.fillStyle=grd;g.fillRect(0,0,W,H);
  g.globalCompositeOperation='source-over';
}

/**
 * 画到海饰画布左下角（ctx 已按 dpr 缩放，viewH 为 CSS 高度）。
 * 分三层：底景 6fps（水面/礁石/码头/货）、浪纹 12fps、动态 20fps（小船/拍浪）；
 * 每帧只做三次整图贴回，页面隐藏时暂停。
 */
/* 码头点击热区（海饰画布坐标）：每座码头的 bbox + 对应星期（0=周一） */
export function weekDockHitAreas(ctx,viewH,baseH){
  var vw=ctx.canvas.clientWidth||W*2;
  var hRef=baseH||viewH;
  var sc=(vw>=W*2&&hRef>=H*2)?2:1;
  var oy=viewH-H*sc;
  var out=[];
  DOCKS.forEach(function(d,i){
    var U=d.U,V=d.V;
    function P(u,v){return {x:d.ox+U.x*u+V.x*v,y:d.oy+U.y*u+V.y*v}}
    var lp=[P(0,0),P(d.len,0),P(d.len,d.wd),P(0,d.wd)];
    var pts=lp.map(function(p){return {x:p.x*sc,y:oy+p.y*sc}});
    var minX=1e9,maxX=-1e9,minY=1e9,maxY=-1e9;
    pts.forEach(function(p){
      if(p.x<minX)minX=p.x; if(p.x>maxX)maxX=p.x;
      if(p.y<minY)minY=p.y; if(p.y>maxY)maxY=p.y;
    });
    /* pts=码头甲板四角；ox/oy+ux/uy+vx/vy 为命中测试的局部基（u,v∈[0,1] 即甲板内） */
    out.push({i:i,wd:DAY_ORDER.indexOf(i),pts:pts,
      ox:pts[0].x,oy:pts[0].y,
      ux:pts[1].x-pts[0].x,uy:pts[1].y-pts[0].y,
      vx:pts[3].x-pts[0].x,vy:pts[3].y-pts[0].y,
      x:minX,y:minY,w:maxX-minX,h:maxY-minY});
  });
  return out;
}

export function weekDocksViewport(){
  var s=st?st.scale:2;
  return {w:W*s,h:H*s};
}
export function drawWeekPixelDocks(ctx,viewH,now,baseH,levels){
  if(document.hidden)return;
  if(!st)init();
  /* 小屏自动落到 1×，避免码头群盖满画布（入场时用真实画布高做判断） */
  var vw=ctx.canvas.clientWidth||W*2;
  var hRef=baseH||viewH;
  var sc=(vw>=W*2&&hRef>=H*2)?2:1;
  st.scale=sc;
  var lvKey=levels?levels.join(','):'';

  /* 底景层：水面微光 + 礁石 + 7 座码头（6fps 足够；货量变化时立即重画） */
  if(now-st.baseAt>=160||st.lvKey!==lvKey){
    st.baseAt=now;
    st.lvKey=lvKey;
    st.g=st.bctx;
    st.seed=11;
    st.bctx.clearRect(0,0,W,H);
    waterTexture();
    ROCKS.forEach(function(r){rock(r.x,r.y,r.r)});
    var active=Math.max(1,Math.ceil(CARGO/10*DOCKS.length));
    DOCKS.slice().sort(function(a,b){return a.oy-b.oy}).forEach(function(d){
      var i=DOCKS.indexOf(d);
      var lv=levels?Math.max(0,Math.min(10,levels[i]||0)):(i<active?CARGO:0);
      dock(d,lv);
    });
  }

  /* 浪纹层：沿码头边缘行进的两道浪 + 外端扩散环（12fps） */
  if(now-st.waveAt>=80){
    st.waveAt=now;
    st.g=st.wctx;
    st.wctx.clearRect(0,0,W,H);
    DOCKS.forEach(function(d){rippleDock(d,now)});
  }

  /* 动态层：今天的小船 + 拍浪粒子（20fps） */
  if(now-st.dynAt>=50){
    st.dynAt=now;
    st.g=st.dctx;
    st.seed=11;
    st.now=now;
    st.dctx.clearRect(0,0,W,H);
    var daySel=(parse(today().d).getDay()+6)%7;
    boat(DOCKS[DAY_ORDER[daySel]],daySel,Math.sin(now/520)*0.9);
    spawnSplashes(now);
    drawSplashes(now);
  }

  /* 海饰画布每帧都会被 drawScene 清空——三层底图必须每帧重贴 */
  var oy=viewH-H*sc;
  var prev=ctx.imageSmoothingEnabled;
  ctx.imageSmoothingEnabled=false;
  ctx.drawImage(st.base,0,oy,W*sc,H*sc);
  ctx.drawImage(st.wave,0,oy,W*sc,H*sc);
  ctx.drawImage(st.dyn,0,oy,W*sc,H*sc);
  ctx.imageSmoothingEnabled=prev;
}
