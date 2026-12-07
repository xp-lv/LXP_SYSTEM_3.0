/* ================= 云幕（世界 ⇄ 海面三页的转场）=================
   一层铺满屏幕的云。相位 p 从 0 走到 2 是一次完整的穿越：
     0 → 1  云从屏幕下方涌上来，慢慢盖住画面（veilIn）；
     1 → 2  换页之后云继续往上飘出屏幕，底下的页面渐变浮现（veilOut）。
   方向始终向上——像镜头往下沉、穿过一层云再从云底出来，散云时不会倒着退回去。
   云朵的画法与 3D 场景里的云同一套：一团团柔和的白色圆瓣，底部带蓝灰阴影。
   本模块只管这一层云，不认识任何页面。
   布局与相位是纯函数（makePuffs / puffState / washOf），可在 node 里单测；
   画布、贴图、动画帧只在浏览器里按需创建。 */

const clamp=(v,a,b)=>Math.max(a,Math.min(b,v));
const smooth=k=>{k=clamp(k,0,1);return k*k*(3-2*k)};
function rng(seed){let a=seed>>>0;return function(){a=a+0x6D2B79F5|0;let t=Math.imul(a^a>>>15,1|a);t=t+Math.imul(t^t>>>7,61|t)^t;return((t^t>>>14)>>>0)/4294967296}}
export const VEIL_SEED=20261124;

/* 一层云：按屏幕大小排成 5 排，每排若干朵，交错着铺。远处的云排在数组前面（先画）。
 *   x      水平位置（屏宽的比例）
 *   band   在云层里的次序 0…1：0 在最上，最先盖到屏幕、也最先散去
 *   size   相对"一个屏高"的大小
 *   depth  远近：近处的云走得快一点（视差）
 *   alpha  不透明度 */
export function makePuffs(w,h,seed){
  const r=rng(seed==null?VEIL_SEED:seed),pw=h*.95;          /* 一朵云约一个屏高那么宽 */
  const cols=Math.max(3,Math.ceil(w/(pw*.42))+1),rows=5,puffs=[];
  for(let pass=0;pass<2;pass++)for(let row=pass;row<rows;row+=2){
    const near=row%2===1;
    for(let c=0;c<cols;c++){
      const u=r(),z=r();
      puffs.push({x:(c+.5)/cols*1.3-.15+(u-.5)*.6/cols,     /* 比屏幕铺得宽，两边不露缝 */
        band:(row+.5)/rows,size:(.8+z*.45)*(near?.82:1),depth:near?1.3:1,alpha:near?.96:.8,near:near});
    }
  }
  return puffs;
}

/* 相位 p（0→2）下这朵云在屏幕上的位置与大小（画布像素）。
   p=1 时云心从 −0.25 屏高铺到 1.25 屏高，整层正好盖满屏幕。 */
export function puffState(q,p,w,h){
  const travel=h*1.6*q.depth;                              /* 走完整个相位经过的竖直距离 */
  const ww=h*.95*q.size*(1+.12*(q.depth-1)*4);
  return {x:q.x*w+w*.04*q.depth*(p-1),y:q.band*h*1.5-h*.25-(p-1)*travel,w:ww,h:ww*.55,a:q.alpha};
}

/* 整屏的一层白色薄雾：盖满的那一瞬补足云朵之间的缝，散开时先退干净 */
export function washOf(p){return .7*(p<1?smooth((p-.72)/.28):1-smooth((p-1)/.35))}

/* ---------- 以下只在浏览器里跑 ---------- */
var el=null,ctx=null,tex=null,puffs=null,phase=0,twin=null,raf=0,timer=null;

function canvas(){
  if(el===null)el=typeof document!=='undefined'?document.getElementById('cloudVeil'):false;
  return el||null;
}
function context(cv){
  const d=Math.min((typeof window!=='undefined'&&window.devicePixelRatio)||1,2);
  const w=Math.max(1,Math.round(cv.clientWidth*d)),h=Math.max(1,Math.round(cv.clientHeight*d));
  if(cv.width!==w||cv.height!==h){cv.width=w;cv.height=h;ctx=null;puffs=null}
  return ctx||(ctx=cv.getContext('2d'));
}
/* 云朵贴图：一团团柔和的白色圆瓣摊成扁椭圆，再只给云染上"上白、下灰蓝"的明暗 */
function texture(){
  if(tex)return tex;
  const S=256,c=document.createElement('canvas');c.width=S;c.height=S;
  const g=c.getContext('2d'),r=rng(7);
  for(let i=0;i<44;i++){
    const a=r()*Math.PI*2,d=Math.pow(r(),.65);
    const x=S/2+Math.cos(a)*d*S*.36,y=S*.5+Math.sin(a)*d*S*.17,rad=S*(.07+r()*.07);
    const gr=g.createRadialGradient(x,y,0,x,y,rad);
    gr.addColorStop(0,'rgba(255,255,255,1)');gr.addColorStop(.6,'rgba(255,255,255,.95)');gr.addColorStop(1,'rgba(255,255,255,0)');
    g.fillStyle=gr;g.beginPath();g.arc(x,y,rad,0,Math.PI*2);g.fill();
  }
  g.globalCompositeOperation='source-atop';
  const sh=g.createLinearGradient(0,S*.3,0,S*.72);
  sh.addColorStop(0,'rgba(255,255,255,0)');sh.addColorStop(.5,'rgba(150,175,200,.26)');sh.addColorStop(1,'rgba(96,124,152,.48)');
  g.fillStyle=sh;g.fillRect(0,0,S,S);
  g.globalCompositeOperation='source-over';
  tex=c;return tex;
}

/** 把相位 p 的云画到画布上；p 不在 (0,2) 里就是干净的画面。返回画布是否可用。 */
export function paintVeil(p){
  const cv=canvas();if(!cv)return false;
  const g=context(cv),w=cv.width,h=cv.height;
  g.clearRect(0,0,w,h);
  if(!(p>0&&p<2))return true;
  if(!puffs)puffs=makePuffs(w,h,VEIL_SEED);
  const t=texture();
  for(let i=0;i<puffs.length;i++){                         /* 远处的云排在前面：先画远、后画近 */
    const s=puffState(puffs[i],p,w,h),side=s.w/.9;         /* 贴图里云占九成宽，画布再放大一成 */
    if(s.y+s.h/2<0||s.y-s.h/2>h)continue;
    g.globalAlpha=s.a;g.drawImage(t,s.x-side/2,s.y-side/2,side,side);
  }
  const wa=washOf(p);
  if(wa>0){g.globalAlpha=1;g.fillStyle='rgba(243,246,249,'+wa.toFixed(3)+')';g.fillRect(0,0,w,h)}
  g.globalAlpha=1;
  return true;
}

const easeVeil=k=>k*k*(3-2*k);
function tick(now){
  raf=0;
  if(!twin)return;
  const k=Math.min(1,(now-twin.t0)/twin.dur);
  paintVeil(twin.from+(twin.to-twin.from)*twin.ease(k));
  if(k<1&&typeof requestAnimationFrame==='function')raf=requestAnimationFrame(tick);
}
function finish(done){
  const w=twin;twin=null;
  if(raf&&typeof cancelAnimationFrame==='function')cancelAnimationFrame(raf);
  raf=0;clearTimeout(timer);
  if(w){phase=w.to;paintVeil(phase);if(w.to>=2)phase=0}
  if(done)done();
}
function go(to,ms,done){
  const from=phase,d=Math.max(0,ms||0),t0=performance.now();
  twin={from:from,to:to,t0:t0,dur:d,ease:easeVeil};
  if(d===0){finish(done);return}
  paintVeil(from);
  if(!raf&&typeof requestAnimationFrame==='function')raf=requestAnimationFrame(tick);
  /* 动画帧被挂起时（后台标签页）也要走到终点：换页是靠这个回调往下走的 */
  timer=setTimeout(function(){if(twin&&twin.t0===t0)finish(done)},d+40);
}

/** 云幕是否正在盖着或在途 */
export function veilHeld(){return phase>0||!!twin}

/** 云从下方涌上来盖住屏幕（ms 毫秒）；完全盖住后调用 done——至多一次 */
export function veilIn(ms,done){
  if(!canvas()){if(done)done();return}
  if(phase>=1&&!twin){if(done)done();return}                /* 已经盖着 */
  go(1,ms,done);
}

/** 叫云散开时它该往哪走（纯函数）：已经盖满（或正在散）就继续往上飘出屏幕（2）；
 *  盖到一半就被打断，则退回去、往下沉出屏幕（0）——取消之后不该再全白一下。 to = 在途动画的终点，没有在途动画传 null。 */
export function veilOutTarget(phase,to){return (!to&&phase>=1)||to===2?2:0}

/** 云散开，露出底下的页面（ms 是从完全盖住到散尽的时间；没盖满的按已经走过的路程折算） */
export function veilOut(ms){
  if(!(phase>0)&&!twin)return;
  const to=veilOutTarget(phase,twin&&twin.to);
  go(to,ms*Math.max(.15,to===2?2-phase:phase),null);
}
