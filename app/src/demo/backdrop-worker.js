/* ================= 二维油画背景：后台线程（2026-11-25）==================
   画一张 2048 宽的油画要几百毫秒，放在主线程上会卡住镜头和界面。这个模块 Worker 只做两件事：
   收到 { id, period, W, H }，照计划把画画到一张 OffscreenCanvas 上，再转成 ImageBitmap 交回主线程（零拷贝）；
   收到 { kind: 'cloud', jobId, seed, W, H }，画一团二维云团（2026-11-27，demo/clouds-paint.js），一样交回 ImageBitmap。
   注意：已经有 2D 上下文的 OffscreenCanvas 不能直接转移（浏览器会报错），所以要先 transferToImageBitmap()。
   只能用同源的 .js（页面的安全策略禁 blob: 和 eval），只能 import 不碰 window / document / three 的模块。 */
import { PAINT_SEED, planPainting } from './backdrop-model.js';
import { paintBackdrop } from './backdrop-paint.js';
import { planInk, paintInk } from './backdrop-ink.js';
import { planCloud } from './clouds-model.js';
import { paintCloud } from './clouds-paint.js';

self.onmessage = function (e) {
  const d = e.data || {};
  try {
    if (d.kind === 'cloud') {
      const canvas = new OffscreenCanvas(d.W, d.H);
      const t0 = performance.now();
      paintCloud(canvas, planCloud(d.seed, d.W, d.H, d.flat));
      const bitmap = canvas.transferToImageBitmap();
      self.postMessage({ jobId: d.jobId, W: d.W, H: d.H, ms: Math.round(performance.now() - t0), bitmap }, [bitmap]);
      return;
    }
    const st = d.style === 'ink' ? 'ink' : 'oil';
    const canvas = new OffscreenCanvas(d.W, d.H);
    const t0 = performance.now();
    const makeCanvas = (w, h) => new OffscreenCanvas(w, h);
    if (st === 'ink') paintInk(canvas, planInk(d.period, PAINT_SEED, d.W, d.H), makeCanvas);
    else paintBackdrop(canvas, planPainting(d.period, PAINT_SEED, d.W, d.H), makeCanvas);
    const bitmap = canvas.transferToImageBitmap();
    self.postMessage({ id: d.id, period: d.period, style: st, W: d.W, H: d.H, ms: Math.round(performance.now() - t0), bitmap }, [bitmap]);
  } catch (err) {
    self.postMessage({ id: d.id, jobId: d.jobId, period: d.period, style: d.style, error: String((err && err.message) || err) });
  }
};
