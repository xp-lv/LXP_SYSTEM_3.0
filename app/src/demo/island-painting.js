import THREE from '../three.js';
import {buildFloatingIslandBody} from './floatingIsland.js';

/* ================= 从画里浮出的岛 · 概念示意 =================
   三层由远到近：
     1. #paint —— 梵高式油画背景，一张二维图层（DOM canvas），跟着拖拽轻轻挪；
     2. #scene —— 真实浮空岛网格，WebGL 透明画布，浮在油画之上；
     3. 海浪实体 —— 一片片独立的二维浪花精灵，摆在岛的前下方不同的深处。
        它们不是一块整板：每片浪按自己的远近跟着相机走，拖动岛时
        近的更近、远的更远，浪与浪之间的距离就跟着变了。
   ============================================================ */

const PAINT_W = 2048;
const PAINT_H = 1024;
const R0 = 880;
const MAX_DPR = 1.5;

const SKY = [
  [0.00, '#050a18'],
  [0.14, '#081430'],
  [0.28, '#0d2050'],
  [0.44, '#123468'],
  [0.58, '#174a72'],
  [0.70, '#16405e'],
  [0.82, '#102c44'],
  [0.92, '#0a1e30'],
  [1.00, '#06121e']
];
const CYAN = [148, 214, 232];
const GOLD = [246, 214, 122];

const clamp = (v, a, b) => Math.max(a, Math.min(b, v));
const clamp8 = v => Math.max(0, Math.min(255, Math.round(v)));

function mulberry32(seed) {
  let a = seed >>> 0;
  return function () {
    a += 0x6D2B79F5;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/* ---------- 油画背景 ---------- */

function makeSkyStrip() {
  const c = document.createElement('canvas');
  c.width = 1;
  c.height = 256;
  const ctx = c.getContext('2d');
  const g = ctx.createLinearGradient(0, 0, 0, 256);
  for (let i = 0; i < SKY.length; i++) g.addColorStop(SKY[i][0], SKY[i][1]);
  ctx.fillStyle = g;
  ctx.fillRect(0, 0, 1, 256);
  return ctx.getImageData(0, 0, 1, 256).data;
}

function strokeAt(strip, yNorm) {
  const i = Math.round(clamp(yNorm, 0, 1) * 255) * 4;
  return [strip[i], strip[i + 1], strip[i + 2]];
}

function fieldAngle(x, y) {
  const nx = x / PAINT_W;
  const ny = y / PAINT_H;
  let a = 0.5 * Math.sin(nx * 6.4 + ny * 3.1) + 0.32 * Math.sin(ny * 10.5 - nx * 2.2);
  a += 0.5 * Math.sin(nx * 19 + ny * 11) + 0.34 * Math.sin(ny * 23 - nx * 15);
  const vortices = [
    [0.50, 0.455, 0.92, 3.4],
    [0.70, 0.29, 1.00, 3.2],
    [0.30, 0.21, -0.78, 3.6],
    [0.52, 0.50, 0.58, 3.0],
    [0.87, 0.62, 0.42, 3.8]
  ];
  for (let i = 0; i < vortices.length; i++) {
    const v = vortices[i];
    const dx = nx - v[0];
    const dy = (ny - v[1]) * 0.62;
    const r = Math.hypot(dx, dy);
    a += v[2] * Math.exp(-r * v[3]) * (Math.atan2(dy, dx) + Math.PI / 2) * 0.9;
  }
  return a;
}

function drawFlowStroke(ctx, x, y, len, width, color) {
  const steps = 7;
  ctx.beginPath();
  ctx.moveTo(x, y);
  let px = x;
  let py = y;
  for (let s = 0; s < steps; s++) {
    const a = fieldAngle(px, py);
    px += Math.cos(a) * (len / steps);
    py += Math.sin(a) * (len / steps) * 0.8;
    ctx.lineTo(px, py);
  }
  ctx.strokeStyle = color;
  ctx.lineWidth = width;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke();
}

function drawStar(ctx, x, y, rad, R) {
  const glow = ctx.createRadialGradient(x, y, 0, x, y, rad * 2.5);
  glow.addColorStop(0, 'rgba(255,246,214,.62)');
  glow.addColorStop(0.4, 'rgba(255,228,158,.18)');
  glow.addColorStop(1, 'rgba(255,222,140,0)');
  ctx.fillStyle = glow;
  ctx.beginPath();
  ctx.arc(x, y, rad * 2.5, 0, Math.PI * 2);
  ctx.fill();

  ctx.fillStyle = 'rgba(255,250,228,.9)';
  ctx.beginPath();
  ctx.arc(x, y, rad * 0.5, 0, Math.PI * 2);
  ctx.fill();

  for (let i = 0; i < 6; i++) {
    const a0 = R() * Math.PI * 2;
    const arc = 0.4 + R() * 0.8;
    const rr = rad * (1.05 + R() * 0.5);
    ctx.beginPath();
    ctx.arc(x, y, rr, a0, a0 + arc);
    ctx.strokeStyle = 'rgba(255,238,180,' + (0.08 + R() * 0.14) + ')';
    ctx.lineWidth = 2 + R() * 3.5;
    ctx.lineCap = 'round';
    ctx.stroke();
  }
}

function drawMoon(ctx, x, y, rad, R) {
  const halo = ctx.createRadialGradient(x, y, 0, x, y, rad * 5.6);
  halo.addColorStop(0, 'rgba(255,242,198,.62)');
  halo.addColorStop(0.22, 'rgba(250,224,150,.34)');
  halo.addColorStop(0.6, 'rgba(238,202,124,.1)');
  halo.addColorStop(1, 'rgba(236,198,120,0)');
  ctx.fillStyle = halo;
  ctx.beginPath();
  ctx.arc(x, y, rad * 5.6, 0, Math.PI * 2);
  ctx.fill();

  const disc = ctx.createRadialGradient(x - rad * 0.3, y - rad * 0.35, rad * 0.1, x, y, rad);
  disc.addColorStop(0, 'rgba(255,252,232,.98)');
  disc.addColorStop(0.65, 'rgba(252,236,176,.98)');
  disc.addColorStop(1, 'rgba(244,214,138,.95)');
  ctx.fillStyle = disc;
  ctx.beginPath();
  ctx.arc(x, y, rad, 0, Math.PI * 2);
  ctx.fill();

  for (let i = 0; i < 14; i++) {
    const a0 = R() * Math.PI * 2;
    const arc = 0.35 + R() * 0.8;
    const rr = rad * (1.18 + Math.pow(R(), 0.7) * 3.1);
    ctx.beginPath();
    ctx.arc(x, y, rr, a0, a0 + arc);
    const warm = R() > 0.3;
    ctx.strokeStyle = warm
      ? 'rgba(252,232,166,' + (0.04 + R() * 0.09) + ')'
      : 'rgba(24,52,92,' + (0.04 + R() * 0.09) + ')';
    ctx.lineWidth = 3 + R() * 6;
    ctx.lineCap = 'round';
    ctx.stroke();
  }
}

/* ---------- 平涂色带：硬边、微抖，像一笔刷过去 ---------- */

function paintBand(ctx, yTop, thickness, amp, color, phase) {
  const steps = 26;
  const span = PAINT_W + 80;
  const top = [];
  for (let i = 0; i <= steps; i++) {
    top.push(yTop + Math.sin(i * 0.82 + phase) * amp + Math.sin(i * 2.3 + phase * 1.7) * amp * 0.45);
  }
  ctx.beginPath();
  ctx.moveTo(-40, top[0]);
  for (let i = 1; i <= steps; i++) {
    ctx.lineTo(-40 + (i / steps) * span, top[i]);
  }
  for (let i = steps; i >= 0; i--) {
    const w = Math.sin(i * 0.82 + phase + 1.9) * amp * 0.8 + Math.sin(i * 2.7 + phase) * amp * 0.4;
    ctx.lineTo(-40 + (i / steps) * span, yTop + thickness + w);
  }
  ctx.closePath();
  ctx.fillStyle = color;
  ctx.fill();
}

/* ---------- 云海：平涂的云团，硬边高光 ---------- */

function paintCloudSea(ctx, R) {
  const bandY = PAINT_H * 0.545;
  paintBand(ctx, bandY, PAINT_H * 0.055, 9, 'rgba(116,160,188,0.42)', 1.1);
  paintBand(ctx, PAINT_H * 0.60, PAINT_H * 0.05, 7, 'rgba(58,104,138,0.34)', 3.4);
  paintBand(ctx, PAINT_H * 0.655, PAINT_H * 0.05, 6, 'rgba(30,68,100,0.34)', 5.2);

  /* 云团：一块块平涂的色块，明暗分开，不做晕染。 */
  for (let i = 0; i < 190; i++) {
    const x = R() * PAINT_W;
    const y = PAINT_H * (0.535 + R() * 0.15);
    const rx = PAINT_W * (0.010 + R() * 0.040);
    const ry = rx * (0.28 + R() * 0.34);
    const lit = R();
    let color;
    if (lit > 0.72) color = 'rgba(212,232,232,' + (0.16 + R() * 0.2) + ')';
    else if (lit > 0.45) color = 'rgba(150,194,206,' + (0.14 + R() * 0.18) + ')';
    else if (lit > 0.2) color = 'rgba(74,124,152,' + (0.14 + R() * 0.18) + ')';
    else color = 'rgba(26,58,88,' + (0.16 + R() * 0.2) + ')';
    ctx.fillStyle = color;
    ctx.beginPath();
    ctx.ellipse(x, y, rx, ry, (R() - 0.5) * 0.12, 0, Math.PI * 2);
    ctx.fill();
  }

  /* 云顶硬边高光 + 云底硬边暗线。 */
  for (let i = 0; i < 240; i++) {
    const x = R() * PAINT_W;
    const y = PAINT_H * (0.53 + R() * 0.13);
    const len = 24 + R() * 88;
    const up = R() > 0.3;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + len * 0.5, y - (up ? 3 + R() * 5 : -(2 + R() * 4)), x + len, y + (R() - 0.5) * 2);
    ctx.strokeStyle = up
      ? 'rgba(226,242,238,' + (0.16 + R() * 0.26) + ')'
      : 'rgba(8,24,42,' + (0.14 + R() * 0.22) + ')';
    ctx.lineWidth = 2 + R() * 4.5;
    ctx.lineCap = 'round';
    ctx.stroke();
  }

  /* 几笔暖色的云边，跟月亮接上。 */
  for (let i = 0; i < 60; i++) {
    const x = PAINT_W * (0.6 + R() * 0.36);
    const y = PAINT_H * (0.55 + R() * 0.1);
    const len = 18 + R() * 52;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + len * 0.5, y - 3, x + len, y + 1);
    ctx.strokeStyle = 'rgba(246,224,164,' + (0.10 + R() * 0.16) + ')';
    ctx.lineWidth = 2 + R() * 3.5;
    ctx.lineCap = 'round';
    ctx.stroke();
  }
}

/* ---------- 二维浪花：扁平油彩的一片浪 ---------- */

const SEA_BANDS = [
  'rgba(198,226,216,1)',
  'rgba(134,188,188,1)',
  'rgba(78,140,154,1)',
  'rgba(40,90,116,1)',
  'rgba(21,54,78,1)',
  'rgba(10,28,46,1)'
];
const SEA_OFFS = [0, 0.055, 0.13, 0.25, 0.44, 0.72];

function makeWaveCanvas(variant, seed) {
  const W = 512;
  const H = 300;
  const S = 1.5;
  const c = document.createElement('canvas');
  c.width = Math.round(W * S);
  c.height = Math.round(H * S);
  const ctx = c.getContext('2d');
  ctx.scale(S, S);
  const R = mulberry32(seed);

  const tall = variant >= 4;
  const peak = tall ? 0.46 + (variant - 4) * 0.05 : 0.54 + variant * 0.03;
  const spread = tall ? 0.30 : 0.21 + variant * 0.02;
  const amp = tall ? 0.54 : 0.42 + (variant % 3) * 0.03;

  const n = 28;
  const crest = [];
  for (let i = 0; i <= n; i++) {
    const t = i / n;
    const hump = Math.exp(-Math.pow((t - peak) / spread, 2));
    const shoulder = Math.exp(-Math.pow((t - (peak + 0.3)) / (spread * 0.8), 2));
    let y = H * (0.78 - hump * amp - shoulder * amp * 0.3);
    y += Math.sin(t * Math.PI * 3 + variant * 1.4) * H * 0.004;
    y += Math.sin(t * Math.PI * 10 + variant * 2.6) * H * 0.003;
    y += (R() - 0.5) * H * 0.004;
    crest.push(y);
  }

  const X0 = -90;
  const X1 = W + 90;

  function crestY(t) {
    const f = clamp(t, 0, 1) * n;
    const i = Math.min(n - 1, Math.floor(f));
    const k = f - i;
    return crest[i] + (crest[i + 1] - crest[i]) * k;
  }

  /* 浪形整体下移，得到跟着浪走的色带边界（路径不自闭）。 */
  function traceCrest(off) {
    const o = off || 0;
    ctx.moveTo(X0, crest[0] + o);
    for (let i = 1; i < crest.length - 1; i++) {
      const xc = (i + 0.5) / n * W;
      const yc = (crest[i] + crest[i + 1]) * 0.5 + o;
      ctx.quadraticCurveTo(i / n * W, crest[i] + o, xc, yc);
    }
    ctx.lineTo(X1, crest[crest.length - 1] + o);
  }

  function bodyPath(off) {
    ctx.beginPath();
    traceCrest(off);
    ctx.lineTo(X1, H + 90);
    ctx.lineTo(X0, H + 90);
    ctx.closePath();
  }

  /* 一层层平涂，越往下越暗，色带边界跟着浪形起伏。 */
  for (let b = 0; b < SEA_BANDS.length; b++) {
    bodyPath(H * SEA_OFFS[b]);
    ctx.fillStyle = SEA_BANDS[b];
    ctx.fill();
  }

  ctx.save();
  bodyPath(0);
  ctx.clip();

  /* 浪面上的弧形笔触：成排的碎浪，全是硬边的实色。 */
  for (let i = 0; i < 230; i++) {
    const t = R();
    const off = H * (0.05 + Math.pow(R(), 0.85) * 0.92);
    const y = crestY(t) + off;
    const len = 16 + R() * 74;
    const x = t * W - len * 0.5;
    const lift = 2 + R() * 5;
    ctx.beginPath();
    ctx.moveTo(x, y);
    ctx.quadraticCurveTo(x + len * 0.5, y - lift, x + len, y + (R() - 0.5) * 2);
    const deep = clamp(off / H, 0, 1);
    const roll = R();
    if (roll > 0.66) {
      ctx.strokeStyle = 'rgba(228,246,236,' + (0.10 + R() * 0.24) + ')';
    } else if (roll < 0.2) {
      ctx.strokeStyle = 'rgba(4,14,26,' + (0.14 + R() * 0.22) + ')';
    } else if (deep < 0.42) {
      ctx.strokeStyle = 'rgba(166,214,208,' + (0.08 + R() * 0.16) + ')';
    } else {
      ctx.strokeStyle = 'rgba(22,60,86,' + (0.12 + R() * 0.18) + ')';
    }
    ctx.lineWidth = 2.5 + R() * 6;
    ctx.lineCap = 'round';
    ctx.stroke();
  }

  /* 浪脊下压一层薄暗，让亮脊跳出来，但整体仍是平涂。 */
  bodyPath(H * 0.09);
  ctx.fillStyle = 'rgba(8,26,44,0.12)';
  ctx.fill();
  ctx.restore();

  /* 浪脊：先墨线，再奶油色高光，都是硬边。 */
  ctx.beginPath();
  traceCrest(2.6);
  ctx.strokeStyle = 'rgba(7,20,36,.9)';
  ctx.lineWidth = 4;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke();

  ctx.beginPath();
  traceCrest(-1.4);
  ctx.strokeStyle = 'rgba(240,246,232,.92)';
  ctx.lineWidth = 2.4;
  ctx.lineCap = 'round';
  ctx.lineJoin = 'round';
  ctx.stroke();

  /* 浪花：一块块硬边的白，像厚涂上去的颜料。 */
  for (let i = 0; i < 80; i++) {
    const t = clamp(peak + (R() - 0.5) * 0.5, 0.03, 0.97);
    const hump = Math.exp(-Math.pow((t - peak) / (spread * 1.05), 2));
    const x = t * W + (R() - 0.5) * 22;
    const y = crestY(t) - 1 + (R() - 0.3) * 6;
    const r = (1.6 + R() * 4.6) * (0.55 + hump * 0.9);
    if (R() > 0.45) {
      ctx.beginPath();
      ctx.arc(x, y, r, 0, Math.PI * 2);
      ctx.fillStyle = 'rgba(244,250,240,' + (0.55 + R() * 0.45) + ')';
      ctx.fill();
    } else {
      const s0 = R() * 6.28;
      ctx.beginPath();
      ctx.arc(x, y, r * 1.6, s0, s0 + 1.4);
      ctx.strokeStyle = 'rgba(240,248,238,' + (0.5 + R() * 0.5) + ')';
      ctx.lineWidth = 2 + R() * 3;
      ctx.lineCap = 'round';
      ctx.stroke();
    }
  }

  /* 两端和底部只做很短的收边，其余保持硬边。 */
  ctx.globalCompositeOperation = 'destination-in';
  const ends = ctx.createLinearGradient(0, 0, W, 0);
  ends.addColorStop(0, 'rgba(0,0,0,0)');
  ends.addColorStop(0.05, 'rgba(0,0,0,1)');
  ends.addColorStop(0.95, 'rgba(0,0,0,1)');
  ends.addColorStop(1, 'rgba(0,0,0,0)');
  ctx.fillStyle = ends;
  ctx.fillRect(0, 0, W, H);

  const sink = ctx.createLinearGradient(0, H * 0.95, 0, H);
  sink.addColorStop(0, 'rgba(0,0,0,0)');
  sink.addColorStop(1, 'rgba(0,0,0,0.9)');
  ctx.fillStyle = sink;
  ctx.fillRect(0, 0, W, H);
  ctx.globalCompositeOperation = 'source-over';

  return c;
}

/* ---------- 海浪实体：贴在屏幕下缘的一片片浪 ---------- */

const waves = [];
const WAVE_LAYERS = [
  {n: 6, w0: 0.36, w1: 0.52, c0: 0.665, c1: 0.73, depth: 2.2, op: 0.62, aspect: 0.40},
  {n: 7, w0: 0.24, w1: 0.37, c0: 0.755, c1: 0.84, depth: 1.6, op: 0.82, aspect: 0.48},
  {n: 9, w0: 0.14, w1: 0.24, c0: 0.84, c1: 0.93, depth: 1.0, op: 0.94, aspect: 0.56},
  {n: 7, w0: 0.08, w1: 0.16, c0: 0.90, c1: 0.99, depth: 0.5, op: 1.0, aspect: 0.64}
];

function buildWaveBand() {
  const host = document.getElementById('waves');
  if (!host || waves.length) return;

  const urls = [];
  for (let i = 0; i < 6; i++) {
    urls.push(makeWaveCanvas(i, 8800 + i * 137).toDataURL('image/png'));
  }

  const R = mulberry32(7311);

  for (let li = 0; li < WAVE_LAYERS.length; li++) {
    const L = WAVE_LAYERS[li];
    for (let i = 0; i < L.n; i++) {
      const w = L.w0 + (L.w1 - L.w0) * R();
      const u = -0.15 + (i + 0.1 + R() * 0.8) / L.n * 1.3;
      const crest = L.c0 + (L.c1 - L.c0) * R();
      const depth = L.depth * (0.88 + R() * 0.24);

      const el = document.createElement('div');
      el.className = 'wave';
      el.style.left = (u * 100).toFixed(2) + '%';
      el.style.backgroundImage = 'url(' + urls[(li * 2 + i * 3) % urls.length] + ')';
      el.style.opacity = (L.op * (0.94 + R() * 0.06)).toFixed(2);
      el.style.zIndex = String(10 + Math.round(depth * 6));
      host.appendChild(el);

      waves.push({
        el: el,
        w: w,
        crest: crest,
        aspect: L.aspect,
        depth: depth,
        rot: (R() - 0.5) * 3,
        phase: R() * Math.PI * 2,
        speed: 0.3 + R() * 0.4
      });
    }
  }
  sizeWaves();
}

function sizeWaves() {
  const W = Math.max(1, window.innerWidth);
  const H = Math.max(1, window.innerHeight);
  for (let i = 0; i < waves.length; i++) {
    const wv = waves[i];
    const h = wv.w * W * wv.aspect / H;
    const top = Math.min(1.06 - h, wv.crest - h * 0.33);
    wv.el.style.width = (wv.w * 100).toFixed(2) + '%';
    wv.el.style.height = (h * 100).toFixed(2) + '%';
    wv.el.style.top = (top * 100).toFixed(2) + '%';
  }
}

function updateWaves(t) {
  const k = window.innerWidth / 1600;
  const drift = Math.sin(view.az) * 10;
  const squash = Math.max(0.94, Math.min(1.05, 1 + (view.pol - 1) * 0.16));
  for (let i = 0; i < waves.length; i++) {
    const wv = waves[i];
    const d = wv.depth;
    const swell = reduced ? 0 : Math.sin(t * 0.12 + wv.phase) * 7 * d;
    const dx = -pan.x * 0.34 * k * d + drift * d + swell;
    const dy = Math.min(window.innerHeight * 0.07, Math.max(0, pan.y * 0.34 * k * d));
    const sc = Math.max(1, 1 + Math.max(-0.25, Math.min(0.45, (1 - view.zoom) * 0.45)) * d);
    const bob = (Math.sin(t * wv.speed + wv.phase) * 0.5 + 0.5) * 3.4 * d;
    const roll = reduced ? 0 : Math.sin(t * 0.19 + wv.phase * 1.7) * 0.5;
    wv.el.style.transform =
      'translate3d(' + dx.toFixed(1) + 'px,' + (dy + bob).toFixed(1) + 'px,0) rotate(' +
      (wv.rot + roll).toFixed(2) + 'deg) scale(' + sc.toFixed(3) + ',' +
      (sc * squash).toFixed(3) + ')';
  }
}

/* ---------- 油画笔触：漩涡、厚涂高光、月光小径 ---------- */

function drawVortex(ctx, cx, cy, rad, dir, R) {
  const rings = 9;
  for (let i = 0; i < rings; i++) {
    const r = rad * (0.16 + i * 0.115);
    const squash = 0.56 + R() * 0.10;
    const dabs = 5 + Math.floor(R() * 4);
    const base = R() * Math.PI * 2;
    const lit = R();
    for (let k = 0; k < dabs; k++) {
      const a0 = base + dir * (k / dabs) * Math.PI * 1.6;
      const span = 0.22 + R() * 0.42;
      const rr = r * (0.93 + R() * 0.14);
      ctx.beginPath();
      ctx.ellipse(cx, cy, rr, rr * squash, 0, a0, a0 + dir * span, dir < 0);
      ctx.strokeStyle = lit > 0.5
        ? 'rgba(196,236,238,' + (0.06 + R() * 0.10) + ')'
        : 'rgba(14,38,78,' + (0.07 + R() * 0.11) + ')';
      ctx.lineWidth = 4 + R() * rad * 0.055;
      ctx.lineCap = 'round';
      ctx.stroke();
    }
  }
  ctx.beginPath();
  ctx.ellipse(cx, cy, rad * 0.13, rad * 0.075, 0, 0, Math.PI * 2);
  ctx.fillStyle = 'rgba(228,244,236,' + (0.05 + R() * 0.06) + ')';
  ctx.fill();
}

function addCanvasGrain(ctx, alpha) {
  const tile = document.createElement('canvas');
  tile.width = 128;
  tile.height = 128;
  const tctx = tile.getContext('2d');
  const img = tctx.createImageData(128, 128);
  const d = img.data;
  const RG = mulberry32(9137);
  for (let i = 0; i < d.length; i += 4) {
    const v = 128 + (RG() - 0.5) * 96;
    d[i] = v;
    d[i + 1] = v;
    d[i + 2] = v;
    d[i + 3] = 255;
  }
  tctx.putImageData(img, 0, 0);
  const pat = ctx.createPattern(tile, 'repeat');
  if (!pat) return;
  ctx.save();
  ctx.globalAlpha = alpha;
  ctx.globalCompositeOperation = 'overlay';
  ctx.fillStyle = pat;
  ctx.fillRect(0, 0, PAINT_W, PAINT_H);
  ctx.restore();
}

function paintBackdrop() {
  const c = paintCanvas;
  if (!c) return;
  c.width = PAINT_W;
  c.height = PAINT_H;
  const ctx = c.getContext('2d');
  const R = mulberry32(20261124);
  const strip = makeSkyStrip();

  const base = ctx.createLinearGradient(0, 0, 0, PAINT_H);
  for (let i = 0; i < SKY.length; i++) base.addColorStop(SKY[i][0], SKY[i][1]);
  ctx.fillStyle = base;
  ctx.fillRect(0, 0, PAINT_W, PAINT_H);

  /* 天空不是柔和渐层，而是一道道平涂刷上去的色带。 */
  const bandCount = 9;
  for (let b = 0; b < bandCount; b++) {
    const y0 = PAINT_H * (b / bandCount) * 0.78;
    const y1 = PAINT_H * ((b + 1) / bandCount) * 0.78;
    const rgb = strokeAt(strip, (y0 + y1) * 0.5 / PAINT_H);
    const k = 0.9 + (b % 3) * 0.12;
    const th = b === bandCount - 1 ? PAINT_H - y0 : y1 - y0 + PAINT_H * 0.012;
    paintBand(ctx, y0, th, 10 + (b % 2) * 6,
      'rgba(' + clamp8(rgb[0] * k) + ',' + clamp8(rgb[1] * k) + ',' + clamp8(rgb[2] * k) + ',0.55)',
      b * 1.7 + 0.6);
  }

  /* 两条提亮的平涂色带，给天空分出一段亮部。 */
  paintBand(ctx, PAINT_H * 0.30, PAINT_H * 0.05, 12, 'rgba(96,156,192,0.20)', 2.3);
  paintBand(ctx, PAINT_H * 0.46, PAINT_H * 0.035, 9, 'rgba(126,188,206,0.18)', 4.1);

  for (let i = 0; i < 240; i++) {
    const x = R() * PAINT_W;
    const y = PAINT_H * (0.02 + R() * 0.76);
    const rgb = strokeAt(strip, y / PAINT_H);
    const k = 0.88 + R() * 0.2;
    drawFlowStroke(ctx, x, y, 220 + R() * 340, 44 + R() * 86,
      'rgba(' + clamp8(rgb[0] * k) + ',' + clamp8(rgb[1] * k) + ',' + clamp8(rgb[2] * k) + ',' + (0.05 + R() * 0.07) + ')');
  }

  for (let i = 0; i < 5200; i++) {
    const x = R() * PAINT_W;
    const y = PAINT_H * (0.02 + Math.pow(R(), 0.9) * 0.76);
    const len = 55 + R() * 130;
    const width = 7 + R() * 13;
    const t = clamp(y / PAINT_H + (R() - 0.5) * 0.03, 0, 1);
    const rgb = strokeAt(strip, t);
    const k = 0.72 + R() * 0.56;
    let color;
    if (R() < 0.11) {
      color = 'rgba(' + CYAN[0] + ',' + CYAN[1] + ',' + CYAN[2] + ',' + (0.11 + R() * 0.18) + ')';
    } else if (R() < 0.05) {
      color = 'rgba(' + GOLD[0] + ',' + GOLD[1] + ',' + GOLD[2] + ',' + (0.09 + R() * 0.14) + ')';
    } else {
      color = 'rgba(' + clamp8(rgb[0] * k) + ',' + clamp8(rgb[1] * k) + ',' + clamp8(rgb[2] * k) + ',' + (0.13 + R() * 0.2) + ')';
    }
    drawFlowStroke(ctx, x, y, len, width, color);
  }

  const swirls = [
    [0.50, 0.455, 0.150, 1],
    [0.70, 0.290, 0.100, 1],
    [0.30, 0.210, 0.115, -1],
    [0.87, 0.620, 0.075, 1],
    [0.52, 0.500, 0.055, 1]
  ];
  for (let i = 0; i < swirls.length; i++) {
    drawVortex(ctx, swirls[i][0] * PAINT_W, swirls[i][1] * PAINT_H,
      swirls[i][2] * PAINT_W, swirls[i][3], R);
  }

  for (let i = 0; i < 1500; i++) {
    const x = R() * PAINT_W;
    const y = PAINT_H * (0.02 + R() * 0.76);
    drawFlowStroke(ctx, x, y, 80 + R() * 160, 4 + R() * 9,
      'rgba(6,18,46,' + (0.06 + R() * 0.1) + ')');
  }

  /* 厚涂的亮筋：实色的浅笔，压在笔触边上，不做发光。 */
  for (let i = 0; i < 1400; i++) {
    const x = R() * PAINT_W;
    const y = PAINT_H * (0.02 + Math.pow(R(), 0.85) * 0.66);
    const a = fieldAngle(x, y);
    const ox = Math.cos(a + Math.PI / 2) * 1.4;
    const oy = Math.sin(a + Math.PI / 2) * 1.1;
    const len = 24 + R() * 64;
    ctx.beginPath();
    ctx.moveTo(x + ox, y + oy);
    ctx.lineTo(x + ox + Math.cos(a) * len, y + oy + Math.sin(a) * len * 0.8);
    ctx.strokeStyle = 'rgba(246,240,214,' + (0.03 + R() * 0.09) + ')';
    ctx.lineWidth = 1 + R() * 3;
    ctx.lineCap = 'round';
    ctx.stroke();
  }

  paintCloudSea(ctx, R);

  const stars = [
    [0.17, 0.25, 24], [0.33, 0.15, 17], [0.47, 0.34, 11],
    [0.61, 0.12, 14], [0.66, 0.43, 9], [0.90, 0.36, 13],
    [0.12, 0.44, 10], [0.39, 0.48, 8]
  ];
  for (let i = 0; i < stars.length; i++) {
    drawStar(ctx, stars[i][0] * PAINT_W, stars[i][1] * PAINT_H, stars[i][2], R);
  }
  drawMoon(ctx, 0.79 * PAINT_W, 0.16 * PAINT_H, 46, R);

  /* 月光落下来的小径：一条条平涂的暖色短笔，不叠加发光。 */
  for (let i = 0; i < 260; i++) {
    const t = Math.pow(R(), 1.2);
    const y = PAINT_H * (0.205 + t * 0.40);
    const spread = 0.02 + t * 0.09;
    const x = PAINT_W * (0.79 + (R() - 0.5) * spread);
    const len = 10 + R() * (24 + t * 64);
    ctx.beginPath();
    ctx.moveTo(x - len * 0.5, y + (R() - 0.5) * 3);
    ctx.quadraticCurveTo(x, y - 2 - R() * 3, x + len * 0.5, y + (R() - 0.5) * 3);
    ctx.strokeStyle = 'rgba(248,226,158,' + (0.06 + R() * (0.10 + t * 0.08)) + ')';
    ctx.lineWidth = 1.8 + R() * 4.4;
    ctx.lineCap = 'round';
    ctx.stroke();
  }

  addCanvasGrain(ctx, 0.22);
}


/* ---------- 页面装配 ---------- */

function showFallback(msg) {
  const el = document.getElementById('fallback');
  if (!el) return;
  el.hidden = false;
  el.textContent = msg;
}

const canvas = document.getElementById('scene');
const paintCanvas = document.getElementById('paint');
const loader = document.getElementById('loader');

if (!THREE) {
  showFallback('three.js 没有加载成功，请从本仓库的本地服务打开这个页面（/app/src/demo/island-painting.html）。');
  throw new Error('THREE is not available');
}

let renderer;
try {
  renderer = new THREE.WebGLRenderer({
    canvas: canvas,
    antialias: true,
    alpha: true,
    powerPreference: 'high-performance'
  });
} catch (err) {
  showFallback('这台设备没能创建 WebGL 上下文，这个示意需要支持 WebGL 的浏览器。');
  throw err;
}
renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_DPR));
renderer.outputEncoding = THREE.sRGBEncoding;
renderer.toneMapping = THREE.ACESFilmicToneMapping;
renderer.toneMappingExposure = 1.12;
renderer.shadowMap.enabled = true;
renderer.shadowMap.type = THREE.PCFSoftShadowMap;
renderer.setClearColor(0x000000, 0);

const scene = new THREE.Scene();
const camera = new THREE.PerspectiveCamera(48, 1, 20, 30000);

paintBackdrop();

const amb = new THREE.AmbientLight(0x8ea6cc, 0.55);
const hemi = new THREE.HemisphereLight(0x93b6e0, 0x22301e, 0.5);
const moon = new THREE.DirectionalLight(0xffe9c4, 1.55);
moon.position.set(1500, 1900, 900);
moon.castShadow = true;
moon.shadow.mapSize.set(2048, 2048);
moon.shadow.camera.left = -1700;
moon.shadow.camera.right = 1700;
moon.shadow.camera.top = 1700;
moon.shadow.camera.bottom = -1700;
moon.shadow.camera.near = 200;
moon.shadow.camera.far = 6000;
moon.shadow.bias = -0.0004;
moon.shadow.normalBias = 0.8;
const rim = new THREE.DirectionalLight(0x7fb6d8, 0.55);
rim.position.set(-1300, 460, -1200);
const fill = new THREE.PointLight(0x9dc0ff, 0.55, 5000);
fill.position.set(-900, 300, 900);
scene.add(amb);
scene.add(hemi);
scene.add(moon);
scene.add(rim);
scene.add(fill);

(function buildEnvMap() {
  const pmrem = new THREE.PMREMGenerator(renderer);
  const es = new THREE.Scene();
  es.add(new THREE.Mesh(
    new THREE.SphereGeometry(60, 16, 12),
    new THREE.MeshBasicMaterial({color: 0x0a1630, side: THREE.BackSide})
  ));
  function panel(color, x, y, z, rx, ry, size, mul) {
    const m = new THREE.Mesh(
      new THREE.PlaneGeometry(size, size),
      new THREE.MeshBasicMaterial({color: new THREE.Color(color).multiplyScalar(mul)})
    );
    m.position.set(x, y, z);
    m.rotation.set(rx, ry, 0);
    es.add(m);
  }
  panel(0xa9c8ff, 0, 42, 0, Math.PI / 2, 0, 30, 1.1);
  panel(0xffe2a8, 40, 12, 16, 0, -Math.PI / 2, 18, 0.9);
  panel(0x2f5f6a, 40, -6, -10, 0, -Math.PI / 2, 16, 0.7);
  scene.environment = pmrem.fromScene(es, 0.04).texture;
  pmrem.dispose();
})();

let body = null;
try {
  body = buildFloatingIslandBody({
    R0: R0,
    includeMini: true,
    includeClouds: true,
    includeBirds: true
  });
  scene.add(body.inner);
  body.applyEnv(new THREE.Color(0x9db8d8), 0.44);
} catch (err) {
  showFallback('岛屿网格没能构建成功：' + ((err && err.message) || err));
}

/* ---------- 画意后处理：把实体岛压回同一张油画 ----------
   岛先渲染到离屏画布，再过一遍笔触滤镜：
   · 沿共用流场的油彩笔触把三维细节拖成色块；
   · 靠近轮廓时笔触改为沿轮廓走向；
   · 按轮廓与景深压出墨蓝勾线；
   · 暗部推向天蓝、亮部推向月色，并叠鬃毛丝与画布颗粒；
   · 岛外一圈顺轮廓散开的青色 / 金色油彩光环。
   笔触大小、勾线强度、光晕强度集中在这里调整。            */

const OIL = {
  strokeBase: 12,
  halo: 1.0,
  ink: 1.0
};

const POST = {
  enabled: true,
  ready: false,
  target: null,
  depth: null,
  scene: null,
  camera: null,
  material: null,
  depthType: THREE.UnsignedShortType
};

const dbSize = new THREE.Vector2();

const postUniforms = {
  tDiffuse: {value: null},
  tDepth: {value: null},
  uRes: {value: new THREE.Vector2(1, 1)},
  uNear: {value: 20},
  uFar: {value: 30000},
  uStroke: {value: OIL.strokeBase},
  uHalo: {value: OIL.halo},
  uInk: {value: OIL.ink}
};

const POST_VERT = [
  'varying vec2 vUv;',
  'void main() {',
  '  vUv = uv;',
  '  gl_Position = vec4(position.xy, 0.0, 1.0);',
  '}'
].join('\n');

const POST_FRAG = [
  'uniform sampler2D tDiffuse;',
  'uniform sampler2D tDepth;',
  'uniform vec2 uRes;',
  'uniform float uNear;',
  'uniform float uFar;',
  'uniform float uStroke;',
  'uniform float uHalo;',
  'uniform float uInk;',
  'varying vec2 vUv;',
  '',
  'float hash21(vec2 p) {',
  '  p = fract(p * vec2(123.34, 456.21));',
  '  p += dot(p, p + 45.32);',
  '  return fract(p.x * p.y);',
  '}',
  '',
  'float fieldAngle(vec2 p) {',
  '  float nx = p.x;',
  '  float ny = p.y;',
  '  float a = 0.5 * sin(nx * 6.4 + ny * 3.1) + 0.32 * sin(ny * 10.5 - nx * 2.2);',
  '  a += 0.5 * sin(nx * 19.0 + ny * 11.0) + 0.34 * sin(ny * 23.0 - nx * 15.0);',
  '  vec2 d = p - vec2(0.5, 0.46);',
  '  d.y *= 1.55;',
  '  float r = length(d);',
  '  a += 1.05 * exp(-r * 3.6) * (atan(d.y, d.x) + 1.5707963) * 0.72;',
  '  return a;',
  '}',
  '',
  'float linearDepth(vec2 uv) {',
  '  float d = texture2D(tDepth, uv).x;',
  '  float z = d * 2.0 - 1.0;',
  '  return (2.0 * uNear * uFar) / (uFar + uNear - z * (uFar - uNear));',
  '}',
  '',
  'vec3 lin2srgb(vec3 c) {',
  '  vec3 v = max(c, vec3(0.0));',
  '  vec3 lo = v * 12.92;',
  '  vec3 hi = 1.055 * pow(v, vec3(0.4166667)) - 0.055;',
  '  return mix(hi, lo, step(v, vec3(0.0031308)));',
  '}',
  '',
  'void main() {',
  '  vec2 px = 1.0 / uRes;',
  '  float unit = uRes.y / 1000.0;',
  '  vec4 base = texture2D(tDiffuse, vUv);',
  '  float a = base.a;',
  '  vec2 p = vec2(vUv.x, 1.0 - vUv.y);',
  '  float ang = fieldAngle(p);',
  '  vec2 dir = vec2(cos(ang), -sin(ang));',
  '  vec2 perp = vec2(-dir.y, dir.x);',
  '  float strokePx = uStroke * unit;',
  '  vec3 col;',
  '  float outA;',
  '',
  '  if (a > 0.02) {',
  '    float cov = 0.25 * (',
  '      texture2D(tDiffuse, vUv + vec2(-0.8, -0.8) * px).a +',
  '      texture2D(tDiffuse, vUv + vec2(0.8, -0.8) * px).a +',
  '      texture2D(tDiffuse, vUv + vec2(-0.8, 0.8) * px).a +',
  '      texture2D(tDiffuse, vUv + vec2(0.8, 0.8) * px).a);',
  '    cov = clamp(cov, 0.0, 1.0);',
  '    float aL = texture2D(tDiffuse, vUv - vec2(2.4, 0.0) * px).a;',
  '    float aR = texture2D(tDiffuse, vUv + vec2(2.4, 0.0) * px).a;',
  '    float aU = texture2D(tDiffuse, vUv - vec2(0.0, 2.4) * px).a;',
  '    float aD = texture2D(tDiffuse, vUv + vec2(0.0, 2.4) * px).a;',
  '    float g = abs(aL - aR) + abs(aU - aD);',
  '    vec2 gA = vec2(aR - aL, aD - aU);',
  '    float gLen = length(gA);',
  '    if (gLen > 0.001) {',
  '      vec2 tang = gA / gLen;',
  '      float edgeK = smoothstep(0.28, 0.95, gLen) * smoothstep(0.02, 0.4, a);',
  '      dir = normalize(mix(dir, tang, edgeK * 0.72));',
  '      perp = vec2(-dir.y, dir.x);',
  '    }',
  '',
  '    vec3 sum = vec3(0.0);',
  '    float wsum = 0.0;',
  '    for (int i = 0; i < 7; i++) {',
  '      float t = (float(i) / 6.0 - 0.5) * 2.0;',
  '      float j = mod(float(i), 2.0) * 2.0 - 1.0;',
  '      vec2 off = (dir * t + perp * (j * 0.22)) * strokePx;',
  '      vec4 s = texture2D(tDiffuse, vUv + off * px);',
  '      float w = exp(-t * t * 1.6) * s.a;',
  '      sum += s.rgb * w;',
  '      wsum += w;',
  '    }',
  '    col = wsum > 0.001 ? sum / wsum : base.rgb;',
  '    col = lin2srgb(col);',
  '',
  '    float bCoord = dot(p, perp) * 520.0 + dot(p, dir) * 9.0;',
  '    float bristle = hash21(vec2(floor(bCoord), floor(dot(p, dir) * 64.0)));',
  '    col *= 0.965 + bristle * 0.07;',
  '    col *= 0.97 + hash21(vUv * uRes / 3.0) * 0.06;',
  '',
  '    float lum = dot(col, vec3(0.299, 0.587, 0.114));',
  '    float sha = 1.0 - smoothstep(0.04, 0.55, lum);',
  '    float hi = smoothstep(0.42, 0.95, lum);',
  '    col = mix(col, col * 0.78 + vec3(0.09, 0.20, 0.36) * 0.42, sha * 0.5);',
  '    col = mix(col, col * 1.02 + vec3(1.0, 0.94, 0.78) * 0.10, hi * 0.5);',
  '    col = (col - 0.46) * 1.05 + 0.47;',
  '',
  '    float sil = smoothstep(0.22, 0.9, g) * 0.62;',
  '    float dC = linearDepth(vUv);',
  '    float dX = linearDepth(vUv + vec2(3.0, 0.0) * px);',
  '    float dY = linearDepth(vUv + vec2(0.0, 3.0) * px);',
  '    float grad = (abs(dC - dX) + abs(dC - dY)) / max(dC, 1.0);',
  '    float crease = smoothstep(0.018, 0.075, grad) * 0.5;',
  '    float ink = clamp(max(sil, crease), 0.0, 0.82) * smoothstep(0.02, 0.35, a) * uInk;',
  '    ink *= 0.72 + 0.28 * hash21(floor(vec2(dot(p, dir) * 90.0, dot(p, perp) * 90.0)));',
  '    col = mix(col, vec3(0.02, 0.05, 0.11) + col * 0.22, clamp(ink, 0.0, 1.0));',
  '    col += (hash21(floor(vUv * uRes)) - 0.5) / 255.0;',
  '    outA = cov;',
  '  } else {',
  '    float halo = 0.0;',
  '    for (int i = 0; i < 6; i++) {',
  '      float hA = float(i) * 1.0471976;',
  '      vec2 dv = vec2(cos(hA), sin(hA));',
  '      float r1 = texture2D(tDiffuse, vUv + dv * (7.0 * unit) * px).a;',
  '      float r2 = texture2D(tDiffuse, vUv + dv * (22.0 * unit) * px).a * 0.62;',
  '      halo = max(halo, max(r1, r2));',
  '    }',
  '    if (halo < 0.01) {',
  '      gl_FragColor = vec4(0.0);',
  '      return;',
  '    }',
  '    float sp = dot(p, dir) * 52.0;',
  '    float sq = dot(p, perp) * 190.0;',
  '    float dab = smoothstep(0.3, 0.92, hash21(vec2(floor(sp), floor(sq))));',
  '    float pick = hash21(floor(p * vec2(11.0, 7.0)));',
  '    vec3 hcol = mix(vec3(0.40, 0.80, 0.95), vec3(0.98, 0.84, 0.50), step(0.7, pick));',
  '    float haloA = clamp(halo * (0.05 + 0.34 * dab) * uHalo, 0.0, 0.5);',
  '    col = hcol * (0.65 + 0.35 * dab);',
  '    outA = haloA;',
  '  }',
  '',
  '  gl_FragColor = vec4(col * outA, outA);',
  '}'
].join('\n');

function makePostMaterial() {
  return new THREE.ShaderMaterial({
    uniforms: postUniforms,
    vertexShader: POST_VERT,
    fragmentShader: POST_FRAG,
    depthTest: false,
    depthWrite: false,
    blending: THREE.NoBlending
  });
}

function validatePostProgram() {
  const gl = renderer.getContext();
  const vs = gl.createShader(gl.VERTEX_SHADER);
  const fs = gl.createShader(gl.FRAGMENT_SHADER);
  let ok = false;
  try {
    gl.shaderSource(vs,
      'precision highp float;\nprecision highp int;\n' +
      'attribute vec3 position;\nattribute vec2 uv;\n' + POST_VERT);
    gl.compileShader(vs);
    gl.shaderSource(fs, 'precision highp float;\nprecision highp int;\n' + POST_FRAG);
    gl.compileShader(fs);
    const vsOk = gl.getShaderParameter(vs, gl.COMPILE_STATUS);
    const fsOk = gl.getShaderParameter(fs, gl.COMPILE_STATUS);
    if (vsOk && fsOk) {
      const prog = gl.createProgram();
      gl.attachShader(prog, vs);
      gl.attachShader(prog, fs);
      gl.linkProgram(prog);
      ok = gl.getProgramParameter(prog, gl.LINK_STATUS);
      if (!ok) console.warn('画意后处理着色器链接失败，已回退为直接渲染：', gl.getProgramInfoLog(prog));
      gl.deleteProgram(prog);
    } else {
      console.warn('画意后处理着色器编译失败，已回退为直接渲染：',
        gl.getShaderInfoLog(vsOk ? fs : vs));
    }
  } catch (err) {
    ok = false;
  } finally {
    gl.deleteShader(vs);
    gl.deleteShader(fs);
  }
  return ok;
}

function newPostTarget(w, h, colorType) {
  const depth = new THREE.DepthTexture(w, h, POST.depthType);
  depth.minFilter = THREE.NearestFilter;
  depth.magFilter = THREE.NearestFilter;

  const target = new THREE.WebGLRenderTarget(w, h, {
    minFilter: THREE.LinearFilter,
    magFilter: THREE.LinearFilter,
    format: THREE.RGBAFormat,
    type: colorType,
    depthBuffer: true,
    stencilBuffer: false,
    depthTexture: depth
  });
  target.texture.generateMipmaps = false;
  target.texture.encoding = THREE.LinearEncoding;
  return target;
}

function sizePost() {
  if (!POST.ready) return;
  renderer.getDrawingBufferSize(dbSize);
  const w = Math.max(1, Math.floor(dbSize.x));
  const h = Math.max(1, Math.floor(dbSize.y));
  postUniforms.uRes.value.set(w, h);
  if (POST.target && POST.target.width === w && POST.target.height === h) return;

  const isWebGL2 = !!(renderer.capabilities && renderer.capabilities.isWebGL2);
  const hasHalf = !!(renderer.extensions && renderer.extensions.has &&
    renderer.extensions.has('EXT_color_buffer_float'));
  const wantHalf = isWebGL2 && hasHalf;

  let target = newPostTarget(w, h,
    wantHalf ? THREE.HalfFloatType : THREE.UnsignedByteType);

  if (wantHalf) {
    const gl = renderer.getContext();
    renderer.setRenderTarget(target);
    const status = gl.checkFramebufferStatus(gl.FRAMEBUFFER);
    renderer.setRenderTarget(null);
    if (status !== gl.FRAMEBUFFER_COMPLETE) {
      target.dispose();
      target = newPostTarget(w, h, THREE.UnsignedByteType);
    }
  }

  if (POST.target) POST.target.dispose();
  POST.target = target;
  POST.depth = target.depthTexture;
  postUniforms.tDiffuse.value = target.texture;
  postUniforms.tDepth.value = target.depthTexture;
  postUniforms.uNear.value = camera.near;
  postUniforms.uFar.value = camera.far;
}

function initPost() {
  try {
    const isWebGL2 = !!(renderer.capabilities && renderer.capabilities.isWebGL2);
    let hasDepth = isWebGL2;
    if (!hasDepth && renderer.extensions) {
      const ext = renderer.extensions;
      hasDepth = !!((ext.has && ext.has('WEBGL_depth_texture')) ||
        (ext.get && ext.get('WEBGL_depth_texture')));
    }
    if (!hasDepth) return false;
    if (!validatePostProgram()) return false;

    POST.depthType = isWebGL2 ? THREE.UnsignedIntType : THREE.UnsignedShortType;

    const mat = makePostMaterial();
    const quad = new THREE.Mesh(new THREE.PlaneGeometry(2, 2), mat);
    quad.frustumCulled = false;
    const ps = new THREE.Scene();
    ps.add(quad);
    const pc = new THREE.OrthographicCamera(-1, 1, 1, -1, 0, 1);

    POST.material = mat;
    POST.scene = ps;
    POST.camera = pc;
    POST.ready = true;
    sizePost();
    return true;
  } catch (err) {
    POST.ready = false;
    return false;
  }
}

function drawFrame() {
  if (POST.enabled && POST.ready) {
    postUniforms.uStroke.value = OIL.strokeBase / clamp(view.zoom, 0.72, 1.65);
    renderer.setRenderTarget(POST.target);
    renderer.render(scene, camera);
    renderer.setRenderTarget(null);
    renderer.render(POST.scene, POST.camera);
  } else {
    renderer.setRenderTarget(null);
    renderer.render(scene, camera);
  }
}

/* 拖动画的时候，油画层跟着挪一点点，才不会像贴在岛后面的壁纸。 */

/* ---------- 相机与交互 ---------- */

const HOME_TARGET = new THREE.Vector3(170, 140, 110);
const target = HOME_TARGET.clone();
const pan = {x: 0, y: 0};
const PAN_X = 520;
const PAN_Y = 300;
const HOME = {az: 0.06, pol: 1.0, zoom: 1};
const view = {az: HOME.az, pol: HOME.pol, zoom: 1, baseRad: 3000};

const motionQuery = window.matchMedia('(prefers-reduced-motion: reduce)');
let reduced = motionQuery.matches;
if (motionQuery.addEventListener) {
  motionQuery.addEventListener('change', function (e) { reduced = e.matches; });
}

function clampView() {
  view.az = clamp(view.az, -0.72, 0.95);
  view.pol = clamp(view.pol, 0.7, 1.26);
}

function clampPan() {
  pan.x = clamp(pan.x, -PAN_X, PAN_X);
  pan.y = clamp(pan.y, -PAN_Y, PAN_Y);
}

let dragging = false;
let dragMode = 'orbit';
let lastX = 0;
let lastY = 0;

canvas.addEventListener('pointerdown', function (e) {
  dragging = true;
  dragMode = (e.button === 2 || e.button === 1 || e.shiftKey || e.altKey) ? 'pan' : 'orbit';
  lastX = e.clientX;
  lastY = e.clientY;
  canvas.focus();
  try { canvas.setPointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
});

canvas.addEventListener('pointermove', function (e) {
  if (!dragging) return;
  const dx = e.clientX - lastX;
  const dy = e.clientY - lastY;
  lastX = e.clientX;
  lastY = e.clientY;
  if (dragMode === 'pan') {
    pan.x -= dx * 2.0;
    pan.y += dy * 2.0;
    clampPan();
  } else {
    view.az -= dx * 0.0026;
    view.pol -= dy * 0.0019;
    clampView();
  }
});

function endDrag(e) {
  dragging = false;
  try { canvas.releasePointerCapture(e.pointerId); } catch (err) { /* 忽略 */ }
}
canvas.addEventListener('pointerup', endDrag);
canvas.addEventListener('pointercancel', endDrag);

canvas.addEventListener('wheel', function (e) {
  e.preventDefault();
  view.zoom = clamp(view.zoom * Math.exp(e.deltaY * 0.0009), 0.72, 1.65);
}, {passive: false});

canvas.addEventListener('contextmenu', function (e) { e.preventDefault(); });

canvas.addEventListener('keydown', function (e) {
  let used = true;
  const k = e.key;
  if (k === 'ArrowLeft') view.az -= 0.05;
  else if (k === 'ArrowRight') view.az += 0.05;
  else if (k === 'ArrowUp') view.pol -= 0.04;
  else if (k === 'ArrowDown') view.pol += 0.04;
  else if (k === '+' || k === '=') view.zoom = clamp(view.zoom * 0.92, 0.72, 1.65);
  else if (k === '-' || k === '_') view.zoom = clamp(view.zoom / 0.92, 0.72, 1.65);
  else if (k === 'a' || k === 'A') { pan.x -= 26; clampPan(); }
  else if (k === 'd' || k === 'D') { pan.x += 26; clampPan(); }
  else if (k === 'w' || k === 'W') { pan.y += 18; clampPan(); }
  else if (k === 's' || k === 'S') { pan.y -= 18; clampPan(); }
  else if (k === 'r' || k === 'R') {
    view.az = HOME.az;
    view.pol = HOME.pol;
    view.zoom = 1;
    pan.x = 0;
    pan.y = 0;
  } else if (k === 'p' || k === 'P') {
    if (POST.ready) POST.enabled = !POST.enabled;
  } else {
    used = false;
  }
  if (used) {
    e.preventDefault();
    clampView();
  }
});

canvas.addEventListener('webglcontextlost', function (e) {
  e.preventDefault();
  stop();
  showFallback('GPU 上下文丢失了，刷新页面即可恢复。');
});

/* ---------- 循环 ---------- */

let raf = 0;
let running = false;
let last = 0;
let elapsed = 0;

function updateCamera(t) {
  target.set(HOME_TARGET.x + pan.x, HOME_TARGET.y + pan.y, HOME_TARGET.z);
  if (paintCanvas) {
    const k = (window.innerWidth / 1600) * 0.1;
    const zs = 1.16 + (1 - view.zoom) * 0.14;
    paintCanvas.style.transform =
      'translate3d(' + (-pan.x * k).toFixed(2) + 'px,' + (pan.y * k).toFixed(2) + 'px,0) scale(' + zs.toFixed(3) + ')';
  }
  const driftAz = reduced ? 0 : Math.sin(t * 0.052) * 0.055;
  const driftPol = reduced ? 0 : Math.sin(t * 0.041 + 1.2) * 0.012;
  const az = view.az + driftAz;
  const pol = view.pol + driftPol;
  const r = view.baseRad * view.zoom;
  const sinP = Math.sin(pol);
  camera.position.set(
    target.x + r * sinP * Math.sin(az),
    target.y + r * Math.cos(pol),
    target.z + r * sinP * Math.cos(az)
  );
  camera.lookAt(target);
}

/* 云团是场景里的三维 sprite，跟着相机一起转，才有立体的前后层次。 */
function stepClouds(t) {
  if (!body || !body.clouds) return;
  const list = body.clouds;
  for (let i = 0; i < list.length; i++) {
    const c = list[i];
    const ud = c.userData;
    if (!ud || ud.baseY === undefined) continue;
    const ph = ud.phase || 0;
    const baseX = ud.baseX === undefined ? c.position.x : ud.baseX;
    const y0 = ud.y0 === undefined ? ud.baseY : ud.y0;
    const bob = ud.bob || 0.35;
    if (ud.baseScaleX === undefined) {
      ud.baseScaleX = c.scale.x;
      ud.baseScaleY = c.scale.y;
    }
    const sway = reduced ? 0 : 2.2;
    c.position.x = baseX + Math.sin(t * 0.053 + ph) * sway;
    c.position.y = y0 + Math.sin(t * 0.17 + ph) * bob;
    const p = 0.97 + Math.sin(t * 0.11 + ph * 1.7) * 0.03;
    c.scale.x = ud.baseScaleX * p;
    c.scale.y = ud.baseScaleY * p;
  }
}

function frame(now) {
  if (!running) return;
  if (!last) last = now;
  const dt = Math.min(0.05, (now - last) / 1000);
  last = now;
  elapsed += dt;
  updateCamera(elapsed);
  if (body && body.step) body.step(elapsed);
  stepClouds(elapsed);
  updateWaves(elapsed);
  drawFrame();
  raf = requestAnimationFrame(frame);
}

function start() {
  if (running) return;
  running = true;
  last = performance.now();
  raf = requestAnimationFrame(frame);
}

function stop() {
  running = false;
  cancelAnimationFrame(raf);
}

document.addEventListener('visibilitychange', function () {
  if (document.hidden) stop();
  else start();
});

/* ---------- 尺寸 ---------- */

function layout() {
  const w = Math.max(1, window.innerWidth);
  const h = Math.max(1, window.innerHeight);
  renderer.setPixelRatio(Math.min(window.devicePixelRatio || 1, MAX_DPR));
  renderer.setSize(w, h, false);
  camera.aspect = w / h;
  camera.updateProjectionMatrix();
  const aspect = w / h;
  view.baseRad = Math.min(5200, 3000 * Math.max(1, Math.sqrt(1.55 / Math.max(0.42, aspect))));
  if (waves.length) sizeWaves();
  sizePost();
}

window.addEventListener('resize', layout);

layout();
updateCamera(0);
buildWaveBand();
updateWaves(0);
stepClouds(0);
initPost();
drawFrame();

if (loader) {
  loader.classList.add('done');
  window.setTimeout(function () {
    if (loader.parentNode) loader.parentNode.removeChild(loader);
  }, 1200);
}

start();
