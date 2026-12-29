/**
 * paper-pdf-text.js · PDF 页文本提取（pdf.js legacy，只读、无磁盘/网络读写）
 * ------------------------------------------------------------
 * extractPdfPagesText(buffer, opts) 返回：
 *   { totalPages, pages: [{ page, text, items: [{ str, rect: [x1,y1,x2,y2] }], warning? }], warnings }
 * 说明：支持 PDF 1.5+ 压缩对象流（/ObjStm）与交叉引用流，rect 为 0..1 左上角原点坐标，
 * page.text 由最终 items 的 str 按序拼接（与 items 1:1 顺序对齐，供重锚顺序对齐使用）。
 */
import path from 'node:path';
import { createRequire } from 'node:module';

const requireFromHere = createRequire(import.meta.url);
let pdfjsPromise = null;

function loadPdfjs() {
  if (!pdfjsPromise) {
    pdfjsPromise = import('pdfjs-dist/legacy/build/pdf.mjs');
  }
  return pdfjsPromise;
}

function pdfResourceUrls() {
  const pdfMjsPath = requireFromHere.resolve('pdfjs-dist/legacy/build/pdf.mjs');
  const buildDir = path.dirname(pdfMjsPath);
  const pkgRoot = path.resolve(buildDir, '..', '..');
  const posix = (s) => s.split(path.sep).join('/');
  return {
    pkgRootPosix: posix(pkgRoot),
    cMapUrl: posix(path.join(pkgRoot, 'cmaps')) + '/',
    standardFontDataUrl: posix(path.join(pkgRoot, 'standard_fonts')) + '/',
  };
}

function makeFail(status, code, message) {
  const e = new Error(message);
  e.status = status;
  e.code = code;
  return e;
}

/* 单行清理并去除本地绝对路径，避免错误消息泄露磁盘路径或 PDF 内部路径。 */
function cleanReasonText(raw, urls, maxLen) {
  let s = raw == null ? '' : String(raw);
  if (urls) {
    for (const p of [urls.cMapUrl, urls.standardFontDataUrl, urls.pkgRootPosix]) {
      if (p) s = s.split(p).join('').split(p.split('/').join('\\')).join('');
    }
  }
  s = s.replace(/file:\/\/[^\s]+/gi, (m) => path.basename(m));
  s = s.replace(/[A-Za-z]:[\\/][^\s]+/g, (m) => path.basename(m));
  s = s.replace(/[\r\n]+/g, ' ').replace(/\s+/g, ' ').trim();
  return s.slice(0, maxLen);
}

function extractionFailMessage(err, urls) {
  const prefix = 'PDF 页文本提取失败：';
  const reason = cleanReasonText(err && err.message != null ? err.message : err, urls, 200 - prefix.length)
    || '解析器未能读取文档结构';
  return (prefix + reason).slice(0, 200);
}

function clamp01(n) {
  const v = Number(n);
  if (!Number.isFinite(v)) return NaN;
  return v < 0 ? 0 : (v > 1 ? 1 : v);
}

function itemRect(it, vp) {
  const t = it.transform;
  const vt = vp.transform;
  if (!Array.isArray(t) || t.length < 6 || !Array.isArray(vt) || vt.length < 6) return null;
  if (!(vp.width > 0) || !(vp.height > 0)) return null;
  const scaleX = Math.hypot(t[0], t[1]) || 1;
  const w = (Number(it.width) || 0) / scaleX;
  const h = (Number(it.height) || scaleX) / scaleX;
  function toVp(px, py) {
    const ux = t[0] * px + t[2] * py + t[4];
    const uy = t[1] * px + t[3] * py + t[5];
    return [ux * vt[0] + uy * vt[2] + vt[4], ux * vt[1] + uy * vt[3] + vt[5]];
  }
  const corners = [toVp(0, -0.25 * h), toVp(w, -0.25 * h), toVp(0, h), toVp(w, h)];
  const xs = corners.map((c) => clamp01(c[0] / vp.width));
  const ys = corners.map((c) => clamp01(c[1] / vp.height));
  const x1 = Math.min(...xs), x2 = Math.max(...xs);
  const y1 = Math.min(...ys), y2 = Math.max(...ys);
  if (![x1, y1, x2, y2].every(Number.isFinite)) return null;
  if (!(x2 > x1 && y2 > y1)) return null;
  return [x1, y1, x2, y2];
}

export async function extractPdfPagesText(buffer, opts = {}) {
  if (!Buffer.isBuffer(buffer) || buffer.length === 0) {
    throw makeFail(400, 'invalid_pdf', 'PDF 内容为空');
  }
  if (buffer.subarray(0, 1024).indexOf('%PDF-') < 0) {
    throw makeFail(422, 'invalid_pdf', 'PDF 损坏：缺少 %PDF- 文件头');
  }
  const tail = buffer.subarray(Math.max(0, buffer.length - 4096)).toString('latin1');
  if (!/%%EOF\b/.test(tail)) {
    throw makeFail(422, 'invalid_pdf', 'PDF 损坏：缺少 %%EOF');
  }

  const o = opts && typeof opts === 'object' ? opts : {};
  let maxCharsPerPage = 20000;
  if (o.maxCharsPerPage != null) {
    const n = Number(o.maxCharsPerPage);
    if (Number.isFinite(n) && n > 0) maxCharsPerPage = Math.max(1, Math.floor(n));
  }
  let wantPages = null;
  if (Array.isArray(o.pages)) {
    const set = new Set();
    for (const v of o.pages) {
      const n = Number(v);
      if (Number.isInteger(n) && n >= 1) set.add(n);
    }
    if (set.size > 0) wantPages = set;
  }

  let task = null;
  let urls = null;
  try {
    urls = pdfResourceUrls();
    const pdfjs = await loadPdfjs();
    task = pdfjs.getDocument({
      data: new Uint8Array(buffer),
      isEvalSupported: false,
      disableFontFace: true,
      verbosity: 0,
      cMapUrl: urls.cMapUrl,
      cMapPacked: true,
      standardFontDataUrl: urls.standardFontDataUrl,
    });
    const doc = await task.promise;
    const totalPages = doc.numPages;
    const warnings = [];
    const pages = [];
    for (let pageNo = 1; pageNo <= totalPages; pageNo++) {
      if (wantPages && !wantPages.has(pageNo)) continue;
      const page = await doc.getPage(pageNo);
      try {
        const tc = await page.getTextContent();
        const vp = page.getViewport({ scale: 1 });
        const items = [];
        const eols = [];
        const srcItems = tc && Array.isArray(tc.items) ? tc.items : [];
        for (const it of srcItems) {
          if (!it || typeof it.str !== 'string' || it.str.trim() === '') continue;
          const rect = itemRect(it, vp);
          if (!rect) continue;
          items.push({ str: it.str, rect });
          eols.push(it.hasEOL === true);
        }
        let text = '';
        for (let i = 0; i < items.length; i++) {
          if (i > 0) text += eols[i - 1] ? '\n' : ' ';
          text += items[i].str;
        }
        text = text.trim();
        if (Array.from(text).length > maxCharsPerPage) {
          text = Array.from(text).slice(0, maxCharsPerPage).join('');
        }
        const entry = { page: pageNo, text, items };
        if (!text) {
          entry.warning = 'no_text';
          warnings.push('no_text:' + pageNo);
        }
        pages.push(entry);
      } finally {
        try { if (typeof page.cleanup === 'function') page.cleanup(); } catch (_) {}
      }
    }
    return { totalPages, pages, warnings };
  } catch (e) {
    const err = new Error(extractionFailMessage(e, urls));
    err.status = 422;
    err.code = 'invalid_pdf';
    throw err;
  } finally {
    if (task) {
      try { await task.destroy(); } catch (_) {}
    }
  }
}
