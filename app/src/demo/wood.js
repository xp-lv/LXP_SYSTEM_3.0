/* ================= 木质蒙皮（树干与树枝的网格）==================
   app 自己蒙皮，不再用库里的 createBranchGeometries。库只出骨架：每根枝一串截面
   （origin / orientation / radius / collar / ellipse）。这里把截面变成网格：
   - 平滑：截面折线按 Catmull-Rom 重采样，相邻两个截面之间补 3 圈
   - 圆润：径向段数按粗细定（tree-layout.ringSegments）
   - 封口：枝尾一个微鼓的圆盖，主干底部封死——原来两头开口的管子，在分叉处、枝头都能看穿
   - 节：每根子枝根部一个顺枝方向略长的椭球，把两根管子的接缝包住
   - 树皮：贴图沿枝按弧长铺（v）、四周按周长铺（u），粗枝细枝的纹路大小一致
   - 根部：主干底部平滑外扩，另加几条根趾
   只用 three 的基础类；不碰骨架，也不碰拾取契约（调用方仍是「一根枝一个网格」）。 */
import THREE from '../three.js';
import {ringSegments,rootToes} from '../tree-layout.js';

const SUB=3;            /* 相邻两个截面之间补的圈数 */
const TILE=1.1;         /* 树皮贴图一圈（512px 宽）对应多少原生单位的周长；贴图高是宽的两倍 */
const MOSS=[.70,.86,.60];

const COL=.5;             /* 领口鼓包只取骨架给的一半：全取的话子枝基部比它着生的母枝还粗，像一截套筒 */
const smooth=x=>{x=Math.max(0,Math.min(1,x));return x*x*(3-2*x)};
/* Catmull-Rom（均匀参数）：标量与 Vector3 各一份 */
function crS(p0,p1,p2,p3,u){
  const u2=u*u,u3=u2*u;
  return .5*((2*p1)+(-p0+p2)*u+(2*p0-5*p1+4*p2-p3)*u2+(-p0+3*p1-3*p2+p3)*u3)}
function crV(p0,p1,p2,p3,u,out){
  out.set(crS(p0.x,p1.x,p2.x,p3.x,u),crS(p0.y,p1.y,p2.y,p3.y,u),crS(p0.z,p1.z,p2.z,p3.z,u));
  return out}

/* 把控制折线重采样成一串环：每段 SUB 小步，带上各标量（半径、领口）的重采样值 */
function resample(pts,fields){
  const n=pts.length,out=[];
  const P=i=>pts[Math.max(0,Math.min(n-1,i))];
  const F=(arr,i)=>arr[Math.max(0,Math.min(n-1,i))];
  for(let k=0;k<n-1;k++){
    for(let s=0;s<SUB;s++){
      const u=s/SUB,o={p:crV(P(k-1),P(k),P(k+1),P(k+2),u,new THREE.Vector3()),k:k+u,f:{}};
      for(const name in fields)o.f[name]=crS(F(fields[name],k-1),F(fields[name],k),F(fields[name],k+1),F(fields[name],k+2),u);
      out.push(o);
    }
  }
  const last={p:pts[n-1].clone(),k:n-1,f:{}};
  for(const name in fields)last.f[name]=fields[name][n-1];
  out.push(last);
  return out}

/* 环上的标架：切向由相邻采样点给出，x 轴沿枝平行输运（不扭转），z = t × x（这样三角形的绕序朝外） */
function frames(rs,x0){
  const t=new THREE.Vector3(),q=new THREE.Quaternion(),x=x0.clone();
  for(let i=0;i<rs.length;i++){
    const a=rs[Math.max(0,i-1)].p,b=rs[Math.min(rs.length-1,i+1)].p;
    t.subVectors(b,a).normalize();
    if(i===0){x.addScaledVector(t,-x.dot(t)).normalize()}
    else{
      q.setFromUnitVectors(rs[i-1].t,t);
      x.copy(rs[i-1].x).applyQuaternion(q);
      x.addScaledVector(t,-x.dot(t)).normalize();
    }
    rs[i].t=t.clone();rs[i].x=x.clone();rs[i].z=new THREE.Vector3().crossVectors(t,x);
  }
  return rs}

/* 一根枝的环：重采样截面 → 标架 → 半径（主干底部平滑外扩）、明暗、青苔色 */
function branchRings(br,isTrunk){
  const secs=br.sections;
  const rad=secs.map(s=>s.radius);
  if(isTrunk)rad[0]=rad[0]/2.25;      /* 去掉骨架只在第 0 圈加的那一下展宽，换成下面平滑的外扩 */
  const rs=resample(secs.map(s=>s.origin),{r:rad,collar:secs.map(s=>s.collar||0)});
  const e0=secs[0].orientation;
  frames(rs,new THREE.Vector3(1,0,0).applyEuler(e0));
  let L=0,s=0;
  for(let i=1;i<rs.length;i++)L+=rs[i].p.distanceTo(rs[i-1].p);
  for(let i=0;i<rs.length;i++){
    if(i>0)s+=rs[i].p.distanceTo(rs[i-1].p);
    const t=L>0?s/L:0,g=rs[i];
    g.c=g.p;g.collar=g.f.collar;g.sy=1;g.tint=null;
    if(isTrunk){
      g.r=g.f.r*(1+.75*Math.pow(1-Math.min(1,t/.22),2));   /* 根部外扩：底部约 1.75 倍，往上 22% 内收平 */
      g.ao=.86+.14*smooth(t/.3);
      const m=1-smooth(t/.12);                            /* 最底下一小段带青苔绿 */
      g.tint=[1-(1-MOSS[0])*m,1-(1-MOSS[1])*m,1-(1-MOSS[2])*m];
    }else{
      g.r=g.f.r;
      g.ao=.80+.20*smooth(t/.25);                         /* 枝根略暗，越往外越亮 */
    }
    g.ell=br.ellipse?{amp:br.ellipse.amp,phase:br.ellipse.phase}:null;
  }
  return rs}

/* 把一串环蒙成管子：网格 + 两端可选的盖。返回 BufferGeometry（法线按几何重算，接缝处对齐） */
function tube(rs,seg,uMax,vPerUnit,capStart,capEnd){
  const pos=[],uv=[],col=[],ind=[];
  const N=seg+1;let arc=0;
  for(let i=0;i<rs.length;i++){
    const g=rs[i];
    if(i>0)arc+=g.c.distanceTo(rs[i-1].c);
    const v=arc*vPerUnit,a=g.ao==null?1:g.ao,tt=g.tint||[1,1,1];
    for(let j=0;j<=seg;j++){
      const th=Math.PI*2*j/seg,cs=Math.cos(th),sn=Math.sin(th);
      let r=g.r*(1+(g.collar||0)*COL);
      if(g.ell)r*=1+g.ell.amp*Math.cos(2*th+g.ell.phase);
      pos.push(g.c.x+g.x.x*cs*r+g.z.x*sn*r*(g.sy||1),
               g.c.y+g.x.y*cs*r+g.z.y*sn*r*(g.sy||1),
               g.c.z+g.x.z*cs*r+g.z.z*sn*r*(g.sy||1));
      uv.push(uMax*j/seg,v);
      col.push(a*tt[0],a*tt[1],a*tt[2]);
    }
  }
  for(let i=0;i<rs.length-1;i++)for(let j=0;j<seg;j++){
    const v1=i*N+j,v2=v1+1,v3=v1+N,v4=v3+1;
    ind.push(v1,v2,v3,v2,v4,v3);
  }
  /* 盖：另起一圈顶点（不与管壁共用——盖要用自己的贴图坐标）。盖面按圆盘铺贴图，
     贴图跨度与管壁同一个纹路大小；中心顺着枝的方向微鼓，是个圆头而不是切口 */
  const cap=(g,atEnd)=>{
    const R=g.r*(1+(g.collar||0)*COL),bump=R*.35*(atEnd?1:-1);
    const uc=uMax*.5,vc=(atEnd?arc*vPerUnit:0)+(atEnd?1:-1)*R/(2*TILE)*1.15;
    const a=g.ao==null?1:g.ao,tt=g.tint||[1,1,1];
    pos.push(g.c.x+g.t.x*bump,g.c.y+g.t.y*bump,g.c.z+g.t.z*bump);
    uv.push(uc,vc);col.push(a*tt[0],a*tt[1],a*tt[2]);
    const c=pos.length/3-1,ring0=pos.length/3;
    for(let j=0;j<=seg;j++){
      const th=Math.PI*2*j/seg,cs=Math.cos(th),sn=Math.sin(th);
      let rr=R;
      if(g.ell)rr*=1+g.ell.amp*Math.cos(2*th+g.ell.phase);
      pos.push(g.c.x+g.x.x*cs*rr+g.z.x*sn*rr*(g.sy||1),
               g.c.y+g.x.y*cs*rr+g.z.y*sn*rr*(g.sy||1),
               g.c.z+g.x.z*cs*rr+g.z.z*sn*rr*(g.sy||1));
      uv.push(uc+cs*R/TILE,vc+sn*R/(2*TILE));
      col.push(a*tt[0],a*tt[1],a*tt[2]);
    }
    for(let j=0;j<seg;j++){
      if(atEnd)ind.push(c,ring0+j,ring0+j+1);
      else ind.push(c,ring0+j+1,ring0+j);
    }};
  if(capStart)cap(rs[0],false);
  if(capEnd)cap(rs[rs.length-1],true);
  return toGeometry(pos,uv,col,ind,N,rs.length);
}
function toGeometry(pos,uv,col,ind,N,nRings){
  const g=new THREE.BufferGeometry();
  g.setAttribute('position',new THREE.Float32BufferAttribute(pos,3));
  g.setAttribute('uv',new THREE.Float32BufferAttribute(uv,2));
  g.setAttribute('color',new THREE.Float32BufferAttribute(col,3));
  g.setIndex(ind);
  g.computeVertexNormals();
  /* 接缝：每环最后一个顶点是第一个的复制品（为了 UV 连续），法线直接抄第一个的 */
  const n=g.attributes.normal;
  for(let i=0;i<nRings;i++){n.setXYZ(i*N+N-1,n.getX(i*N),n.getY(i*N),n.getZ(i*N))}
  n.needsUpdate=true;
  g.computeBoundingSphere();
  return g}

/* 分叉的「节」：子枝根部一个小椭球，只比子枝基部的领口大一点点——刚好把两根管子相交处的接缝盖住。
   做大了（第一版 1.10 倍、顺枝 1.55 倍）会从枝干表面鼓出来一圈，球面钻回管壁的地方是一道硬边 */
function knuckle(g){
  const R=g.r*(1+(g.collar||0)*COL)*1.04;
  const geo=new THREE.SphereGeometry(1,12,8);
  const q=new THREE.Quaternion().setFromUnitVectors(new THREE.Vector3(0,1,0),g.t);
  const m=new THREE.Matrix4().compose(
    g.c.clone(),q,new THREE.Vector3(R,R*1.25,R));
  geo.applyMatrix4(m);
  const n=geo.attributes.position.count,a=g.ao==null?1:g.ao,cols=new Float32Array(n*3);
  for(let i=0;i<n;i++){cols[i*3]=cols[i*3+1]=cols[i*3+2]=a}
  geo.setAttribute('color',new THREE.BufferAttribute(cols,3));
  return geo}

/* 根趾：贴着主干底部的外扩处生出、短短地向外向下没入土里的几道棱——是"根部外扩"的延伸，
   不是撑着树的腿（第一版做得又粗又长，像三条高跷，已收敛）。截面上下压扁 */
function rootToe(toe,base){
  const R0=base.r,dir=new THREE.Vector3().addScaledVector(base.x,Math.cos(toe.az)).addScaledVector(base.z,Math.sin(toe.az)).normalize();
  const up=base.t,k=R0*toe.r;
  const pts=[
    base.c.clone().addScaledVector(dir,R0*.45).addScaledVector(up,R0*.75),
    base.c.clone().addScaledVector(dir,R0*.85).addScaledVector(up,R0*.30),
    base.c.clone().addScaledVector(dir,R0*1.25*toe.len).addScaledVector(up,-R0*.15),
    base.c.clone().addScaledVector(dir,R0*1.7*toe.len).addScaledVector(up,-R0*.55)];
  const rs=resample(pts,{r:[k*1.25,k*.95,k*.55,k*.18]});
  const side=new THREE.Vector3().crossVectors(up,dir).normalize(),t=new THREE.Vector3();
  let L=0,s=0;
  for(let i=1;i<rs.length;i++)L+=rs[i].p.distanceTo(rs[i-1].p);
  for(let i=0;i<rs.length;i++){
    if(i>0)s+=rs[i].p.distanceTo(rs[i-1].p);
    const a=rs[Math.max(0,i-1)].p,b=rs[Math.min(rs.length-1,i+1)].p;
    t.subVectors(b,a).normalize();
    const x=side.clone().addScaledVector(t,-side.dot(t)).normalize();
    rs[i].c=rs[i].p;rs[i].t=t.clone();rs[i].x=x;rs[i].z=new THREE.Vector3().crossVectors(t,x);
    rs[i].r=rs[i].f.r;rs[i].collar=0;rs[i].sy=.55;rs[i].ell=null;
    rs[i].ao=.7+.3*smooth(s/L);rs[i].tint=null;
  }
  return tube(rs,Math.max(6,Math.round(ringSegments(R0*toe.r)*.6)),Math.min(1,Math.PI*2*R0*toe.r/TILE),1/(2*TILE),false,true)}

/* 合并几个几何（属性相同）：给远景树合成一个网格，索引用 32 位 */
export function mergeGeos(list){
  const pos=[],nor=[],uv=[],col=[],ind=[];let off=0;
  for(const g of list){
    const p=g.attributes.position,n=g.attributes.normal,u=g.attributes.uv,c=g.attributes.color;
    for(let i=0;i<p.count;i++){
      pos.push(p.getX(i),p.getY(i),p.getZ(i));nor.push(n.getX(i),n.getY(i),n.getZ(i));
      uv.push(u.getX(i),u.getY(i));col.push(c.getX(i),c.getY(i),c.getZ(i));
    }
    const ix=g.index;for(let i=0;i<ix.count;i++)ind.push(off+ix.getX(i));
    off+=p.count;
  }
  const g=new THREE.BufferGeometry();
  g.setAttribute('position',new THREE.Float32BufferAttribute(pos,3));
  g.setAttribute('normal',new THREE.Float32BufferAttribute(nor,3));
  g.setAttribute('uv',new THREE.Float32BufferAttribute(uv,2));
  g.setAttribute('color',new THREE.Float32BufferAttribute(col,3));
  g.setIndex(new THREE.BufferAttribute(new Uint32Array(ind),1));
  g.computeBoundingSphere();
  return g}

/**
 * @param branches 骨架的枝（tree.skeleton.branches，第 0 根是主干）
 * @param {{seed?:number,merged?:boolean}} opts   merged：另给一个全树合并的几何（远景树）
 * @returns {{parts:[{taskId,geometry}],merged:BufferGeometry|null}}
 */
export function buildWood(branches,opts){
  const seed=(opts&&opts.seed)||1,parts=[];
  for(let bi=0;bi<branches.length;bi++){
    const br=branches[bi],isTrunk=bi===0;
    const rs=branchRings(br,isTrunk);
    const baseR=br.sections[0].radius/(isTrunk?2.25:1);
    const seg=ringSegments(baseR);
    const geos=[tube(rs,seg,Math.min(1,Math.PI*2*baseR/TILE),1/(2*TILE),isTrunk,true)];
    if(!isTrunk)geos.push(knuckle(rs[0]));
    if(isTrunk)for(const toe of rootToes(seed))geos.push(rootToe(toe,rs[0]));
    parts.push({taskId:br.taskId,geometry:mergeGeos(geos)});
  }
  return {parts,merged:opts&&opts.merged?mergeGeos(parts.map(p=>p.geometry)):null}}
