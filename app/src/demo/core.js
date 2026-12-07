import THREE from '../three.js';
import {mulberry32} from '../utils.js';
export {mulberry32};   /* P4 去重：demo/core 与 utils 的双实现合一 */

/* ================= demo 美术核心 =================
   确定性随机 + Simplex 噪声 + Canvas 程序化辉光贴图。纯函数集合，无副作用。
   （旧渲染管线 goal.js / 旧岛体 valley.js 用的树皮、水面、水帘、云贴图生成器
   已随那两条管线一并删除：现行树走 ez-tree 的真实树皮照片贴图，岛体走顶点色。） */

var SEED=20260930;
var F2=0.5*(Math.sqrt(3)-1),G2=(3-Math.sqrt(3))/6;
var GRAD=[[1,1],[-1,1],[1,-1],[-1,-1],[1,0],[-1,0],[0,1],[0,-1]];
function makePerm(seed){var r=mulberry32(seed),p=new Uint8Array(512),b=[],i,j,t;
  for(i=0;i<256;i++)b.push(i);
  for(i=255;i>0;i--){j=Math.floor(r()*(i+1));t=b[i];b[i]=b[j];b[j]=t}
  for(i=0;i<512;i++)p[i]=b[i&255];return p}
var PERM=makePerm(SEED);
export function snoise(x,y){var s=(x+y)*F2,i=Math.floor(x+s),j=Math.floor(y+s),t=(i+j)*G2;
  var x0=x-(i-t),y0=y-(j-t),i1=x0>y0?1:0,j1=x0>y0?0:1;
  var x1=x0-i1+G2,y1=y0-j1+G2,x2=x0-1+2*G2,y2=y0-1+2*G2;
  var ii=i&255,jj=j&255,n=0,g,t0;
  t0=0.5-x0*x0-y0*y0;if(t0>0){t0*=t0;g=GRAD[PERM[ii+PERM[jj]]%8];n+=t0*t0*(g[0]*x0+g[1]*y0)}
  t0=0.5-x1*x1-y1*y1;if(t0>0){t0*=t0;g=GRAD[PERM[ii+i1+PERM[jj+j1]]%8];n+=t0*t0*(g[0]*x1+g[1]*y1)}
  t0=0.5-x2*x2-y2*y2;if(t0>0){t0*=t0;g=GRAD[PERM[ii+1+PERM[jj+1]]%8];n+=t0*t0*(g[0]*x2+g[1]*y2)}
  return 70*n}
export function fbm(x,y,oct){var v=0,a=.5,f=1,m=0,i;for(i=0;i<oct;i++){v+=a*snoise(x*f,y*f);m+=a;a*=.5;f*=2.03}return v/m}
export function clamp(v,a,b){return v<a?a:v>b?b:v}
export function lerp(a,b,t){return a+(b-a)*t}
export function C(h){return new THREE.Color(h)}

/* 辉光点贴图 */
export function makeGlowTex(){
  var cv=document.createElement('canvas');cv.width=cv.height=64;
  var g=cv.getContext('2d');
  var rg=g.createRadialGradient(32,32,1,32,32,32);
  rg.addColorStop(0,'rgba(255,255,255,1)');rg.addColorStop(.3,'rgba(255,255,255,.5)');
  rg.addColorStop(1,'rgba(255,255,255,0)');
  g.fillStyle=rg;g.fillRect(0,0,64,64);
  return new THREE.CanvasTexture(cv)}
