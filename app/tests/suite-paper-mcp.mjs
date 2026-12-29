/* 切片 6 测试套件（二）：MCP 7 工具 / 命令模板 / 安装器 / 端到端（T-134..T-140、T-149..T-154、T-156）。
   每个 T 编号在本文件恰好一个 ta('T-xxx ...') 块；F-43/F-44/F-45 断言嵌入对应 T 块内。
   所有服务/临时目录都在 T.tmp() / os.tmpdir() / 127.0.0.1 随机端口；子进程只用 process.execPath。 */
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { pathToFileURL } from 'node:url';
import {
  makeTestPdf,
  startIsolatedServer,
  repoFile,
  runNode,
  freeClosedPort,
  sleep,
  waitFor,
  openSse,
} from './helpers-paper-mig.mjs';
import { spawnMcpChild } from './helpers-paper-slice6.mjs';

let mcpModPromise = null;
function loadMcp() {
  if (!mcpModPromise) mcpModPromise = import(pathToFileURL(repoFile('tools/lxp-paper-mcp.mjs')).href);
  return mcpModPromise;
}

function must(cond, msg) {
  if (!cond) throw new Error(msg || '断言失败');
}
function eq(a, b, msg) {
  if (a !== b) throw new Error((msg || '') + ' 期望 ' + JSON.stringify(b) + ' 实得 ' + JSON.stringify(a));
}
function eqj(a, b, msg) {
  const sa = JSON.stringify(a), sb = JSON.stringify(b);
  if (sa !== sb) throw new Error((msg || '') + ' 期望 ' + sb + ' 实得 ' + sa);
}
function sha256(buf) {
  return crypto.createHash('sha256').update(buf).digest('hex');
}

async function req(base, pathname, opts) {
  const o = opts || {};
  const init = { method: o.method || 'GET', headers: Object.assign({}, o.headers || {}) };
  if (o.json !== undefined) {
    init.headers['Content-Type'] = 'application/json';
    init.body = JSON.stringify(o.json);
  }
  if (o.raw !== undefined) {
    if (o.contentType) init.headers['Content-Type'] = o.contentType;
    init.body = o.raw;
  }
  if (o.token) init.headers.Authorization = 'Bearer ' + o.token;
  const r = await fetch(base + pathname, init);
  const text = await r.text();
  let body = null;
  try { body = JSON.parse(text); } catch (_) { body = null; }
  return { status: r.status, headers: r.headers, text: text, body: body };
}

async function createPaper(base, title) {
  const r = await req(base, '/api/paper-library/papers', { method: 'POST', json: { title: title } });
  must(r.status === 201 && r.body && r.body.paper, 'createPaper 失败 HTTP ' + r.status + ' ' + r.text);
  return r.body.paper;
}
async function uploadPdf(base, paperId, pdfBuf) {
  const r = await req(base, '/api/paper-library/papers/' + encodeURIComponent(paperId) + '/pdf', {
    method: 'POST', raw: pdfBuf, contentType: 'application/pdf',
  });
  must(r.status === 201 && r.body && r.body.paper, 'uploadPdf 失败 HTTP ' + r.status + ' ' + r.text);
  return r.body.paper;
}
async function getSafe(base) {
  return req(base, '/api/paper-library/safe');
}
function toolPayload(res, label) {
  must(res && Array.isArray(res.content) && res.content[0] && res.content[0].type === 'text',
    (label || 'tool') + ' 应返回 content[0].type=text');
  return JSON.parse(res.content[0].text);
}

export async function run(T) {
  const { ta } = T;

  /* ================= T-134 ================= */
  await ta('T-134 MCP stdio 子进程握手、版本协商、7 工具清单与畸形帧存活（含 F-44）', async () => {
    let srv = null, child = null;
    async function nextStdoutFrame(fromIdx) {
      await waitFor(function () { return child.stdoutLines.length > fromIdx; }, 2000);
      return JSON.parse(child.stdoutLines[child.stdoutLines.length - 1]);
    }
    try {
      srv = await startIsolatedServer(T);
      child = spawnMcpChild({ LXP_BASE_URL: srv.base });

      const initNew = await child.request({
        jsonrpc: '2.0', id: 1, method: 'initialize',
        params: { protocolVersion: '2025-03-26', capabilities: {}, clientInfo: { name: 'test', version: '1' } },
      });
      eq(initNew.jsonrpc, '2.0');
      eq(initNew.id, 1);
      eq(initNew.result.protocolVersion, '2025-03-26', '支持的协议版本应回显');
      must(initNew.result.capabilities && typeof initNew.result.capabilities.tools === 'object',
        'initialize 应含 capabilities.tools');
      eq(initNew.result.serverInfo.name, 'lxp-paper-mcp', 'serverInfo.name');
      must(typeof initNew.result.serverInfo.version === 'string' && initNew.result.serverInfo.version.length > 0,
        'serverInfo.version');

      const initOld = await child.request({
        jsonrpc: '2.0', id: 'init-old', method: 'initialize',
        params: { protocolVersion: '1999-01-01' },
      });
      eq(initOld.id, 'init-old', '字符串 id 应回显');
      eq(initOld.result.protocolVersion, '2024-11-05', '不支持协议版本应回退 2024-11-05');

      const linesBeforeNotif = child.stdoutLines.length;
      child.send({ jsonrpc: '2.0', method: 'notifications/initialized' });
      await sleep(100);
      eq(child.stdoutLines.length, linesBeforeNotif, 'notification 不得输出任何响应帧');

      const p0 = await child.request({ jsonrpc: '2.0', id: 0, method: 'ping' });
      eq(p0.id, 0, 'id:0 应原样回显');
      eqj(p0.result, {}, 'ping 应返回 {}');

      const list = await child.request({ jsonrpc: '2.0', id: 2, method: 'tools/list' });
      must(list.result && Array.isArray(list.result.tools), 'tools/list 应返回 tools 数组');
      /* 2026-12-26 切片 8 契约修订（D-68/7-核对）：MCP 工具数 7→9（新增 paper_get_note_rules / paper_validate_note） */
      eq(list.result.tools.length, 9, 'tools/list 应有 9 个工具');
      eqj(list.result.tools.map(t => t.name).sort(), [
        'paper_get_note_rules', 'paper_get_pages_text', 'paper_get_question', 'paper_get_reading_context',
        'paper_list_notes', 'paper_search_tasks', 'paper_update_note', 'paper_validate_note', 'paper_write_note',
      ].sort(), '工具名称集合应精确');
      for (const t of list.result.tools) {
        must(typeof t.description === 'string' && t.description.length > 0, t.name + ' description 非空');
        eq(t.inputSchema.type, 'object', t.name + ' inputSchema.type');
        eq(t.inputSchema.additionalProperties, false, t.name + ' additionalProperties:false');
      }

      /* F-44：畸形帧与未知方法/工具不崩，后续帧存活 */
      let idx = child.stdoutLines.length;
      child.child.stdin.write('this is not json\n');
      let frame = await nextStdoutFrame(idx);
      eq(frame.jsonrpc, '2.0');
      eq(frame.id, null, '解析错误帧 id 应为 null');
      eq(frame.error.code, -32700, '非 JSON 行应回 -32700');
      eq(child.stdoutLines.length, idx + 1, '解析错误应恰好一帧');

      idx = child.stdoutLines.length;
      child.child.stdin.write('[1,2,3]\n');
      frame = await nextStdoutFrame(idx);
      eq(frame.id, null, '数组帧 id 应为 null');
      eq(frame.error.code, -32600, 'JSON 数组应回 -32600');

      const noMethod = await child.request({ jsonrpc: '2.0', id: 7, method: 'no_such_method' });
      eq(noMethod.id, 7);
      eq(noMethod.error.code, -32601, '未知方法应回 -32601');

      const unknownTool = await child.request({
        jsonrpc: '2.0', id: 8, method: 'tools/call',
        params: { name: 'no_such_tool', arguments: {} },
      });
      eq(unknownTool.id, 8);
      must(unknownTool.error && unknownTool.error.code === -32602, '未知工具应回 -32602：' + JSON.stringify(unknownTool));
      must(!unknownTool.result, '未知工具不应返回 result');

      const badArgs = await child.request({
        jsonrpc: '2.0', id: 9, method: 'tools/call',
        params: { name: 'paper_get_pages_text', arguments: { paperId: 'p_bad', pages: 'abc' } },
      });
      eq(badArgs.id, 9);
      eq(badArgs.result.isError, true, 'pages 非数组应工具级 isError:true');
      const badArgsPayload = toolPayload(badArgs.result, 'badArgs');
      eq(badArgsPayload.status, 422, '本地参数错误应带 status 422');

      const pong = await child.request({ jsonrpc: '2.0', id: 'ok1', method: 'ping' });
      eq(pong.id, 'ok1');
      eqj(pong.result, {}, '畸形帧之后 ping 应存活');

      eq(child.stdoutLines.length > 0, true, '应有 stdout 帧');
      for (const line of child.stdoutLines) {
        const parsed = JSON.parse(line);
        eq(parsed.jsonrpc, '2.0', '所有 stdout 非空行应为合法 JSON-RPC 2.0 帧');
      }

      child.child.stdin.end();
      const exit = await child.waitExit(3000);
      must(exit && exit.code === 0, 'stdin EOF 后 3s 内应 exit 0，实得 ' + JSON.stringify(exit));
      child = null;
    } finally {
      if (child) {
        try { child.child.stdin.end(); } catch (_) {}
        try { child.kill(); } catch (_) {}
      }
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-135 ================= */
  await ta('T-135 paper_get_pages_text 按页读取真实测试 PDF、升序/越界/截断', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, 'PagesText Paper 135');
      /* 2026-12-28 切片 11 DC11-1 契约修订（0A D-75）：只把夹具超长单行分行使字形落在 MediaBox 内；T-135 所有断言逐字不动 */
      const chunk45 = (s) => { const out = []; for (let i = 0; i < s.length; i += 45) out.push(s.slice(i, i + 45)); return out; };
      const pdfBuf = makeTestPdf([
        chunk45('UniqueAlpha ' + 'a'.repeat(600)).concat(['alpha second line']),
        chunk45('UniqueBeta ' + 'b'.repeat(600)),
        'UniqueGamma 135',
      ], { marker: 'pages135' });
      const withPdf = await uploadPdf(srv.base, paper.id, pdfBuf);
      must(withPdf.pdf && withPdf.pdf.pages === 3, '测试 PDF 应解析为 3 页，实得 ' + JSON.stringify(withPdf.pdf));
      const base = '/api/paper-library/papers/' + encodeURIComponent(withPdf.id) + '/pages-text';

      /* 升序 + 去重 + 标记 */
      let r = await req(srv.base, base + '?pages=2,1');
      must(r.status === 200 && r.body, 'pages=2,1 应 200，实得 ' + r.status + ' ' + r.text);
      eq(r.body.paperId, withPdf.id, 'paperId');
      eq(r.body.pdfId, withPdf.pdf.id, 'pdfId');
      eq(r.body.totalPages, 3, 'totalPages');
      eqj(r.body.pages.map(p => p.page), [1, 2], 'pages 应升序 [1,2]');
      must(r.body.pages[0].text.includes('UniqueAlpha'), '第 1 页文本应含 UniqueAlpha');
      must(r.body.pages[1].text.includes('UniqueBeta'), '第 2 页文本应含 UniqueBeta');
      eq(r.body.pages[0].truncated, false, '默认不截断');
      eqj(r.body.warnings, [], '无越界页时 warnings 为空');

      r = await req(srv.base, base + '?pages=2,1,2,1');
      must(r.status === 200, '重复页码应 200');
      eqj(r.body.pages.map(p => p.page), [1, 2], '重复页码应去重');

      /* 部分越界：保留在范围内页并在 warnings 提及越界页 */
      r = await req(srv.base, base + '?pages=1,99');
      must(r.status === 200 && r.body, '部分越界应 200，实得 ' + r.status + ' ' + r.text);
      eqj(r.body.pages.map(p => p.page), [1], '部分越界只返回第 1 页');
      must(r.body.warnings.some(w => String(w).includes('99')), 'warnings 应提及 99：' + JSON.stringify(r.body.warnings));

      /* 全部越界 422 */
      r = await req(srv.base, base + '?pages=99');
      must(r.status === 422 && r.body && r.body.error === 'pages_out_of_range',
        '全越界应 422 pages_out_of_range，实得 ' + r.status + ' ' + r.text);

      /* maxChars 截断（按码点，≤500 且 truncated:true） */
      r = await req(srv.base, base + '?pages=1,2&maxChars=500');
      must(r.status === 200 && r.body, 'maxChars=500 应 200，实得 ' + r.status + ' ' + r.text);
      for (const p of r.body.pages) {
        must([...p.text].length <= 500, '第 ' + p.page + ' 页文本应 ≤500 码点，实得 ' + [...p.text].length);
        eq(p.truncated, true, '长页 maxChars=500 应 truncated:true');
      }
      must(r.body.pages[0].text.startsWith('UniqueAlpha '), '截断应保留前 500 码点前缀');

      /* 参数非法 */
      for (const q of ['', '?pages=', '?pages=abc', '?pages=0', '?pages=10001', '?pages=1.5',
        '?pages=1,2,3,4,5,6,7,8,9,10,11']) {
        r = await req(srv.base, base + q);
        must(r.status === 422 && r.body && r.body.error === 'invalid_pages',
          'pages 非法（' + q + '）应 422 invalid_pages，实得 ' + r.status + ' ' + r.text);
      }
      for (const q of ['?pages=1&maxChars=499', '?pages=1&maxChars=48001', '?pages=1&maxChars=abc']) {
        r = await req(srv.base, base + q);
        must(r.status === 422 && r.body && r.body.error === 'invalid_max_chars',
          'maxChars 非法（' + q + '）应 422 invalid_max_chars，实得 ' + r.status + ' ' + r.text);
      }

      /* 无 PDF 404；论文不存在 404；非法 id 422 */
      const noPdf = await createPaper(srv.base, 'PagesText No PDF 135');
      r = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(noPdf.id) + '/pages-text?pages=1');
      must(r.status === 404 && r.body && r.body.error === 'pdf_not_found',
        '无 PDF 论文应 404 pdf_not_found，实得 ' + r.status + ' ' + r.text);
      r = await req(srv.base, '/api/paper-library/papers/p_00000000-0000-0000-0000-000000000000/pages-text?pages=1');
      must(r.status === 404 && r.body && r.body.error === 'paper_not_found',
        '不存在论文应 404 paper_not_found，实得 ' + r.status + ' ' + r.text);
      r = await req(srv.base, '/api/paper-library/papers/not-a-paper/pages-text?pages=1');
      must(r.status === 422 && r.body && r.body.error === 'invalid_paper_id',
        '非法 paperId 应 422 invalid_paper_id，实得 ' + r.status + ' ' + r.text);

      /* GET /context/current?includePages=1 附当前页文本 */
      const snap = {
        paperId: withPdf.id, pdfId: withPdf.pdf.id,
        anchor: { page: 2, quote: 'UniqueBeta' }, quote: 'UniqueBeta',
        selectedText: 'UniqueBeta', contextBefore: '', contextAfter: '',
        currentPage: 2, truncated: false,
      };
      r = await req(srv.base, '/api/paper-library/context/selection', { method: 'POST', json: snap });
      must(r.status === 200, 'selection 应 200，实得 ' + r.status + ' ' + r.text);
      r = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(withPdf.id) + '&includePages=1');
      must(r.status === 200 && r.body.found === true, 'current includePages=1 应 200 found:true');
      must(typeof r.body.pageText === 'string' && r.body.pageText.includes('UniqueBeta'),
        'includePages=1 应附第 2 页文本，实得 ' + JSON.stringify(r.body.pageText));
      /* 页码上报后 includePages 跟随 currentPage */
      r = await req(srv.base, '/api/paper-library/context/page', { method: 'POST', json: { paperId: withPdf.id, currentPage: 3 } });
      must(r.status === 200, 'page 应 200');
      r = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(withPdf.id) + '&includePages=1');
      must(typeof r.body.pageText === 'string' && r.body.pageText.includes('UniqueGamma'), 'includePages 应跟随 currentPage=3');
      /* 无 PDF 论文的仅页码游标：不附 pageText */
      r = await req(srv.base, '/api/paper-library/context/page', { method: 'POST', json: { paperId: noPdf.id, currentPage: 1 } });
      must(r.status === 200, '无 PDF 论文 page 游标应 200，实得 ' + r.status + ' ' + r.text);
      r = await req(srv.base, '/api/paper-library/context/current?paperId=' + encodeURIComponent(noPdf.id) + '&includePages=1');
      must(r.status === 200 && r.body.found === true && r.body.selection === null, '无 PDF 论文游标 found:true selection:null');
      must(!('pageText' in r.body), '无 PDF 论文不得附 pageText');

      /* MCP callTool：同一 HTTP 路由的工具面 */
      const { callTool } = await loadMcp();
      const t1 = await callTool('paper_get_pages_text', { paperId: withPdf.id, pages: [2, 1] }, { baseUrl: srv.base });
      eq(t1.isError, false, 'MCP pages [2,1] 应成功：' + t1.content[0].text);
      const p1 = toolPayload(t1, 'pages');
      eq(p1.paperId, withPdf.id, 'MCP paperId');
      eq(p1.totalPages, 3, 'MCP totalPages');
      eqj(p1.pages.map(x => x.page), [1, 2], 'MCP pages 应升序 [1,2]');
      must(p1.pages[0].text.includes('UniqueAlpha') && p1.pages[1].text.includes('UniqueBeta'), 'MCP 页文本含标记');
      eqj(t1.structuredContent, p1, 'structuredContent 应与 text 一致');
      const t2 = await callTool('paper_get_pages_text', { paperId: withPdf.id, pages: [99] }, { baseUrl: srv.base });
      eq(t2.isError, true, 'MCP 全越界应 isError:true');
      const t3 = await callTool('paper_get_pages_text', { paperId: withPdf.id, pages: [1, 99] }, { baseUrl: srv.base });
      eq(t3.isError, false, 'MCP 部分越界应成功');
      const p3 = toolPayload(t3, 'pages partial');
      eqj(p3.pages.map(x => x.page), [1], 'MCP 部分越界只留 1');
      must(p3.warnings.some(w => String(w).includes('99')), 'MCP warnings 应含 99');
      const t4 = await callTool('paper_get_pages_text', { paperId: withPdf.id, pages: [1, 2], maxChars: 500 }, { baseUrl: srv.base });
      eq(t4.isError, false, 'MCP maxChars=500 应成功');
      const p4 = toolPayload(t4, 'pages maxChars');
      for (const pg of p4.pages) {
        must([...pg.text].length <= 500, 'MCP maxChars 截断 ≤500 码点');
        eq(pg.truncated, true, 'MCP maxChars=500 truncated:true');
      }
      const t5 = await callTool('paper_get_pages_text', { paperId: withPdf.id, pages: 'abc' }, { baseUrl: srv.base });
      eq(t5.isError, true, 'MCP pages:"abc" 应本地校验 isError:true');
      eq(toolPayload(t5, 'pages bad').status, 422, '本地参数错误 status 422');
      const t6 = await callTool('paper_get_pages_text', { paperId: noPdf.id, pages: [1] }, { baseUrl: srv.base });
      eq(t6.isError, true, 'MCP 无 PDF 论文应 isError:true');
      const p6 = toolPayload(t6, 'pages no pdf');
      eq(p6.status, 404, 'MCP 无 PDF 应 404');
      must(String(p6.hint).includes('404'), 'MCP 无 PDF hint 应含 404 提示');

      const safe = await req(srv.base, '/api/paper-library/safe');
      must(safe.status === 200 && safe.body.safe === false, '/safe 应为 false');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-136 ================= */
  await ta('T-136 paper_write_note 直接写库、字段落盘与 actor=zcode 审计', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, 'Write Note Paper 136');
      const withPdf = await uploadPdf(srv.base, paper.id, makeTestPdf(19, { marker: 'pn136' }));
      must(withPdf.pdf && withPdf.pdf.pages === 19, '应得到 19 页 PDF');
      const { callTool } = await loadMcp();
      const res = await callTool('paper_write_note', {
        paperId: withPdf.id,
        /* 2026-12-26 切片 8 契约修订（D-68/F-85）：MCP save 增加笔记规范硬预检，正文改用合规样例 */
        body: '# T-136 测试笔记\n\n> **摘要**：这是 T-136 的测试笔记摘要，说明高斯基展开与耦合张量的关系。\n\n## 原文依据\n- 主锚点：第 3 页，「关键原文片段」。\n\n## 推导与说明\n这是测试正文 MARKER_136',
        anchor: { page: 3, rects: [[0.1, 0.2, 0.3, 0.3]], quote: '关键原文片段' },
        tags: ['ai', 'ntk'],
        contextTaskId: 5236699005190145,
      }, { baseUrl: srv.base });
      eq(res.isError, false, 'paper_write_note 应成功：' + res.content[0].text);
      const payload = toolPayload(res, 'write');
      eq(payload.mode, 'save', 'mode 应为 save');
      must(typeof payload.noteId === 'string' && payload.noteId.startsWith('pn_'), 'noteId 应以 pn_ 开头');
      eq(payload.paperId, withPdf.id, 'payload.paperId');
      eq(payload.pdfId, withPdf.pdf.id, 'payload.pdfId');
      eq(payload.type, 'anchored', 'payload.type');
      must(typeof payload.updatedAt === 'string' && payload.updatedAt.length > 0, 'payload.updatedAt');
      must(typeof payload.contentHash === 'string' && payload.contentHash.length > 0, 'payload.contentHash');
      const noteId = payload.noteId;

      const g = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(noteId));
      must(g.status === 200 && g.body && g.body.note, 'GET note 应 200');
      const n = g.body.note;
      eq(n.type, 'anchored', 'note.type');
      eq(n.anchor.quote, '关键原文片段', 'anchor.quote');
      eq(n.anchor.page, 3, 'anchor.page');
      eqj(n.anchor.rects, [[0.1, 0.2, 0.3, 0.3]], 'anchor.rects');
      eqj(n.tags, ['ai', 'ntk'], 'tags 应两项');
      eq(n.contextTaskId, 5236699005190145, 'contextTaskId');
      eq(n.pdfId, withPdf.pdf.id, 'pdfId 应等于论文 PDF');
      must(String(n.body).includes('MARKER_136'), '正文应含 MARKER_136');

      const mdPath = path.join(srv.root, 'papers', withPdf.id, 'notes', noteId + '.md');
      must(fs.existsSync(mdPath), '笔记 .md 应落盘：' + mdPath);
      must(fs.readFileSync(mdPath, 'utf8').includes('MARKER_136'), '.md 应含 MARKER_136');

      const auditDir = path.join(srv.root, '_audit');
      must(fs.existsSync(auditDir), '_audit 目录应存在');
      const auditFiles = fs.readdirSync(auditDir).filter(f => f.endsWith('.jsonl'));
      let hit = null;
      for (const af of auditFiles) {
        const lines = fs.readFileSync(path.join(auditDir, af), 'utf8').split('\n').filter(Boolean);
        for (const line of lines) {
          try {
            const rec = JSON.parse(line);
            if (rec.action === 'create' && rec.note === noteId) hit = rec;
          } catch (_) {}
        }
      }
      must(!!hit, '_audit 应含 action=create 且 note=' + noteId + ' 的记录');
      eq(hit.actor, 'zcode', '审计 actor 应为 zcode');
      const safe = await getSafe(srv.base);
      must(safe.status === 200 && safe.body.safe === false, '/safe 应为 false');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-137 ================= */
  await ta('T-137 paper_write_note 拒绝非法输入/不存在论文/断网不崩（含 F-43a）', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, 'Bad Write Paper 137');
      const withPdf = await uploadPdf(srv.base, paper.id,
        makeTestPdf(['p1 137', 'p2 137', 'p3 137'], { marker: 'w137' }));
      const { callTool, handleRpcMessage } = await loadMcp();
      const notesDir = path.join(srv.root, 'papers', withPdf.id, 'notes');
      const countNotes = function () {
        return fs.existsSync(notesDir) ? fs.readdirSync(notesDir).filter(f => f.endsWith('.md')).length : 0;
      };
      const baseCount = countNotes();

      /* 2026-12-26 切片 8 契约修订（D-68/F-85）：MCP save 先做规范预检，本用例注入服务端/网络失败前正文须合规 */
      const okBody137 = function (mark) {
        return '# T-137 测试笔记 ' + mark + '\n\n> **摘要**：这是 T-137 写入失败路径测试用的合规摘要文本。\n\n## 原文依据\n- 主锚点：第 1 页，「q137」。\n\n## 推导与说明\n测试正文 ' + mark;
      };
      const cases = [
        { label: '缺 anchor', args: { paperId: withPdf.id, body: 'body 137 no anchor' }, status: 422 },
        { label: 'rects 越界', args: { paperId: withPdf.id, body: okBody137('rects'), anchor: { page: 1, rects: [[0.5, 0.1, 0.2, 0.2]], quote: 'q137' } }, status: 422 },
        { label: 'page 超页', args: { paperId: withPdf.id, body: okBody137('page'), anchor: { page: 99, quote: 'q137' } }, status: 422 },
        { label: 'quote 超长', args: { paperId: withPdf.id, body: okBody137('long quote'), anchor: { page: 1, quote: 'Q'.repeat(1200) } }, status: 422 },
        { label: '论文不存在', args: { paperId: 'p_00000000-0000-0000-0000-000000000000', body: okBody137('no paper'), anchor: { page: 1, quote: 'q137' } }, status: 404 },
      ];
      for (const c of cases) {
        const res = await callTool('paper_write_note', c.args, { baseUrl: srv.base });
        eq(res.isError, true, c.label + ' 应 isError:true');
        const p = toolPayload(res, c.label);
        eq(p.status, c.status, c.label + ' status');
        must(typeof p.error === 'string' && p.error.length > 0, c.label + ' 应带 error 原因');
        must(typeof p.hint === 'string' && p.hint.length > 0, c.label + ' 应带 hint');
        eq(countNotes(), baseCount, c.label + ' 失败后 notes 文件数不变');
      }

      /* 不可达端口：短超时内 isError 且 hint 提示确认服务已启动 */
      const closedPort = await freeClosedPort();
      const badBase = 'http://127.0.0.1:' + closedPort;
      const resNet = await callTool('paper_write_note', {
        paperId: withPdf.id, body: okBody137('net'), anchor: { page: 1, quote: 'q137' },
      }, { baseUrl: badBase, timeoutMs: 1500 });
      eq(resNet.isError, true, '不可达端口应 isError:true');
      const pNet = toolPayload(resNet, 'net');
      must(String(pNet.hint).includes('请确认 LXP 服务已在 8081 启动'),
        '连接失败 hint 应提示确认服务启动：' + pNet.hint);

      /* ⑥ 之后 ping / 读正常 */
      const pingRes = await handleRpcMessage({ jsonrpc: '2.0', id: 'p137', method: 'ping' }, { baseUrl: srv.base });
      eq(pingRes.id, 'p137');
      eqj(pingRes.result, {}, '后续 ping 应正常');
      const listRes = await callTool('paper_list_notes', { paperId: withPdf.id }, { baseUrl: srv.base });
      eq(listRes.isError, false, '失败后读工具应仍正常');

      /* F-43a：POST 超时/断网零重试（调用计数恰 1） */
      let postCalls = 0;
      const mockAbort = async function () {
        postCalls++;
        const e = new Error('aborted');
        e.name = 'AbortError';
        throw e;
      };
      const resAbort = await callTool('paper_write_note', {
        paperId: withPdf.id, body: okBody137('abort'), anchor: { page: 1, quote: 'q137' },
      }, { baseUrl: srv.base, fetchImpl: mockAbort, timeoutMs: 500 });
      eq(postCalls, 1, 'POST 遇 AbortError 不得重试（调用数恰 1）');
      eq(resAbort.isError, true, 'POST 失败应 isError:true');
      const pAbort = toolPayload(resAbort, 'abort');
      must(String(pAbort.hint).includes('先 paper_list_notes'), '超时 hint 应提示先 paper_list_notes 查重：' + pAbort.hint);

      let hangCalls = 0;
      const mockHang = function () { hangCalls++; return new Promise(function () {}); };
      const t0 = Date.now();
      const resHang = await callTool('paper_write_note', {
        paperId: withPdf.id, body: okBody137('hang'), anchor: { page: 1, quote: 'q137' },
      }, { baseUrl: srv.base, fetchImpl: mockHang, timeoutMs: 120 });
      must(Date.now() - t0 < 2000, '超时应速返，实耗 ' + (Date.now() - t0));
      eq(hangCalls, 1, '挂起超时也只应调用 1 次 POST（零自动重发）');
      eq(resHang.isError, true, '超时应 isError:true');
      const pHang = toolPayload(resHang, 'hang');
      must(String(pHang.hint).includes('先 paper_list_notes'), '挂起超时 hint 应提示先查重');
      eq(countNotes(), baseCount, '所有失败后 notes 文件数仍不变');

      /* GET 瞬时网络错重试最多 1 次（总计 2 次尝试） */
      let getAttempts = 0;
      const mockFlaky = async function (url, init) {
        getAttempts++;
        if (getAttempts === 1) throw new TypeError('fetch failed');
        return fetch(url, init);
      };
      const resFlaky = await callTool('paper_list_notes', { paperId: withPdf.id }, { baseUrl: srv.base, fetchImpl: mockFlaky });
      eq(resFlaky.isError, false, 'GET 瞬时错重试一次后应成功');
      eq(getAttempts, 2, 'GET 瞬时错应恰好重试 1 次（总尝试 2）');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-138 ================= */
  await ta('T-138 paper_update_note 强制 base、409 冲突与缺 base 拒绝（含 F-43b）', async () => {
    let srv = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, 'Update Note Paper 138');
      const withPdf = await uploadPdf(srv.base, paper.id,
        makeTestPdf(['p1 138', 'p2 138', 'p3 138', 'p4 138', 'p5 138'], { marker: 'u138' }));
      const { callTool } = await loadMcp();
      /* 2026-12-26 切片 8 契约修订（D-68/F-85）：MCP 写/改硬预检，正文改用合规样例 */
      const body138Init = '# T-138 初始笔记\n\n> **摘要**：这是 T-138 的初始笔记摘要，用于测试更新与冲突行为。\n\n## 原文依据\n- 主锚点：第 1 页，「q138」。\n\n## 推导与说明\n初始正文 138';
      const body138First = '# T-138 第一次更新\n\n> **摘要**：这是 T-138 的第一次更新摘要，用于测试正文更新成功。\n\n## 原文依据\n- 主锚点：第 1 页，「q138」。\n\n## 推导与说明\n第一次修改 MARKER_138';
      const body138Second = '# T-138 第二次更新\n\n> **摘要**：这是 T-138 的第二次更新摘要，用于测试只带 base 更新。\n\n## 原文依据\n- 主锚点：第 1 页，「q138」。\n\n## 推导与说明\n只带 baseUpdatedAt 第二次修改 138';
      const body138Other = '# T-138 其他更新\n\n> **摘要**：这是 T-138 的其它更新摘要，用于测试冲突不写入。\n\n## 原文依据\n- 主锚点：第 1 页，「q138」。\n\n## 推导与说明\n本段不应覆盖 MARKER_138_BAD，旧 updatedAt 应 409';

      const created = await callTool('paper_write_note', {
        paperId: withPdf.id, body: body138Init,
        anchor: { page: 1, rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'q138' },
      }, { baseUrl: srv.base });
      eq(created.isError, false, '创建笔记应成功');
      const createdP = toolPayload(created, 'create');
      const noteId = createdP.noteId;
      const baseUpdatedAt = createdP.updatedAt;
      const baseHash = createdP.contentHash;
      must(typeof baseUpdatedAt === 'string' && baseUpdatedAt.length > 0, '应有 updatedAt');
      must(typeof baseHash === 'string' && baseHash.length > 0, '应有 contentHash');

      const upd1 = await callTool('paper_update_note', {
        noteId, baseUpdatedAt, baseContentHash: baseHash, body: body138First,
      }, { baseUrl: srv.base });
      eq(upd1.isError, false, '带正确 base 的更新应成功：' + upd1.content[0].text);
      const upd1P = toolPayload(upd1, 'update1');
      eq(upd1P.noteId, noteId, '返回 noteId');
      eq(upd1P.paperId, withPdf.id, '返回 paperId');
      must(String(upd1P.updatedAt) > String(baseUpdatedAt), 'updatedAt 应严格前进');
      must(upd1P.contentHash !== baseHash, 'contentHash 应变化');
      let g = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(noteId));
      eq(g.body.note.body, body138First, 'GET 正文应为新文本');

      /* 旧 base 再更新 → 409 */
      const upd2 = await callTool('paper_update_note', {
        noteId, baseUpdatedAt, baseContentHash: baseHash, body: body138Other,
      }, { baseUrl: srv.base });
      eq(upd2.isError, true, '旧 base 更新应 isError:true');
      const upd2Text = upd2.content[0].text;
      must(upd2Text.includes('409'), '409 错误文本应含 409');
      must(upd2Text.includes('content_hash_mismatch') || upd2Text.includes('updated_at_mismatch'),
        '409 应含冲突 code');
      const upd2P = JSON.parse(upd2Text);
      eq(upd2P.status, 409, '409 status');
      g = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(noteId));
      eq(g.body.note.body, body138First, '409 后正文应保持第一次修改');
      eq(g.body.note.contentHash, upd1P.contentHash, '409 后 contentHash 不变');

      /* 不传 baseUpdatedAt → 本地校验拒绝，0 次 HTTP/PATCH */
      let patchCalls = 0, anyCalls = 0;
      const countingFetch = async function (url, init) {
        anyCalls++;
        const m = (init && init.method) || 'GET';
        if (m === 'PATCH') patchCalls++;
        return fetch(url, init);
      };
      const upd3 = await callTool('paper_update_note', { noteId, body: '缺 base' }, { baseUrl: srv.base, fetchImpl: countingFetch });
      eq(upd3.isError, true, '缺 baseUpdatedAt 应本地拒绝');
      const upd3P = toolPayload(upd3, 'missing base');
      eq(upd3P.status, 422, '本地校验失败 status 422');
      eq(patchCalls, 0, '缺 baseUpdatedAt 不得发 PATCH');
      eq(anyCalls, 0, '本地校验失败不得发任何 HTTP');
      g = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(noteId));
      eq(g.body.note.updatedAt, upd1P.updatedAt, '本地拒绝后 updatedAt 不变');

      /* 只传 baseUpdatedAt（不传 hash）→ 先 GET 取 hash 再 PATCH 一次成功 */
      let getCalls = 0, patchCalls2 = 0;
      const countingFetch2 = async function (url, init) {
        const m = (init && init.method) || 'GET';
        if (m === 'GET') getCalls++;
        if (m === 'PATCH') patchCalls2++;
        return fetch(url, init);
      };
      const upd4 = await callTool('paper_update_note', {
        noteId, baseUpdatedAt: upd1P.updatedAt, body: body138Second,
      }, { baseUrl: srv.base, fetchImpl: countingFetch2 });
      eq(upd4.isError, false, '未传 baseContentHash 时应先 GET 再 PATCH 成功：' + upd4.content[0].text);
      eq(getCalls, 1, '未传 hash 时应恰好 GET 一次');
      eq(patchCalls2, 1, '应恰好 PATCH 一次');
      const upd4P = toolPayload(upd4, 'update without hash');
      must(String(upd4P.updatedAt) > String(upd1P.updatedAt), '二次更新 updatedAt 严格前进');
      g = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(noteId));
      eq(g.body.note.body, body138Second, '二次更新正文应落盘');

      /* F-43b：422 锚点超页 + 409 均 isError:true 含 status/code，原 contentHash 不变 */
      const hashBeforeF = g.body.note.contentHash;
      const badWrite = await callTool('paper_write_note', {
        paperId: withPdf.id, body: body138Init, anchor: { page: 99, quote: 'q138' },
      }, { baseUrl: srv.base });
      eq(badWrite.isError, true, '422 锚点超页应 isError:true');
      const badWriteP = toolPayload(badWrite, 'bad anchor');
      eq(badWriteP.status, 422, '422 status');
      must(typeof badWriteP.code === 'string' && badWriteP.code.length > 0, '422 应带 code');
      const conflict = await callTool('paper_update_note', {
        noteId, baseUpdatedAt: upd1P.updatedAt, baseContentHash: hashBeforeF, body: body138Other,
      }, { baseUrl: srv.base });
      eq(conflict.isError, true, '旧 updatedAt 应 409 isError:true');
      const conflictP = toolPayload(conflict, 'conflict');
      eq(conflictP.status, 409, '409 status');
      eq(conflictP.code, 'updated_at_mismatch', 'updatedAt 不匹配应报 updated_at_mismatch');
      must(conflictP.serverVersion && conflictP.serverVersion.updatedAt, '409 应透传 serverVersion');
      g = await req(srv.base, '/api/paper-library/notes/' + encodeURIComponent(noteId));
      eq(g.body.note.contentHash, hashBeforeF, 'F-43b 失败后原 contentHash 不变');
      const safe = await getSafe(srv.base);
      must(safe.status === 200 && safe.body.safe === false, '/safe 应为 false');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-139 ================= */
  await ta('T-139 paper_list_notes 摘要/base 与 paper_search_tasks 数字 id', async () => {
    let srv = null;
    try {
      const dataDir139 = T.tmp('mcp-data-139');
      const doc = {
        schema: 3,
        savedAt: Date.now(),
        active: { treeId: 1001 },
        domains: [{ id: 1, name: '测试领域', color: 0 }],
        trees: [{
          id: 1001, title: '测试目标树', hours: 2, lvl: 'top',
          children: [
            { id: 5236699005190145, title: 'A1-W1 阅读 NTK 论文', leaf: true, hours: 2, lvl: 'top', children: [] },
            { id: 5236699005190146, title: 'A1-W2 整理摘要', leaf: true, hours: 2, lvl: 'top', children: [] },
          ],
        }],
      };
      fs.writeFileSync(path.join(dataDir139, 'data.json'), JSON.stringify(doc), 'utf8');
      srv = await startIsolatedServer(T, { dataDir: dataDir139 });
      const paper = await createPaper(srv.base, 'List Notes Paper 139');
      const withPdf = await uploadPdf(srv.base, paper.id,
        makeTestPdf(['p1 139', 'p2 139', 'p3 139'], { marker: 'l139' }));

      const bigBody = 'BIGBODY139 ' + 'x'.repeat(60000);
      async function mkNote(page, quote, body) {
        const r = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(withPdf.id) + '/notes', {
          method: 'POST',
          json: { type: 'anchored', anchor: { page: page, rects: [[0.1, 0.1, 0.5, 0.2]], quote: quote }, body: body },
        });
        must(r.status === 201 && r.body && r.body.note, '建笔记 139 失败 ' + r.status + ' ' + r.text);
        return r.body.note;
      }
      const n1 = await mkNote(1, 'quote139 one', 'note body one 139');
      const n2 = await mkNote(2, 'quote139 two', 'note body two 139');
      const n3 = await mkNote(3, 'quote139 three', bigBody);
      const { callTool } = await loadMcp();

      const list = await callTool('paper_list_notes', { paperId: withPdf.id }, { baseUrl: srv.base });
      eq(list.isError, false, 'paper_list_notes 应成功：' + list.content[0].text);
      const lp = toolPayload(list, 'list');
      eq(lp.paperId, withPdf.id, 'payload.paperId');
      eq(lp.count, 3, '应有 3 条笔记');
      eq(lp.notes.length, 3, 'notes 长度 3');
      for (const item of lp.notes) {
        must(typeof item.noteId === 'string' && item.noteId.startsWith('pn_'), 'noteId 字段');
        eq(item.type, 'anchored', 'type 字段');
        must(Number.isInteger(item.page), 'page 字段');
        must(typeof item.quote === 'string' && item.quote.length > 0, 'quote 字段');
        must(typeof item.quotePreview === 'string' && item.quotePreview.length > 0, 'quotePreview 字段');
        must(Array.isArray(item.tags) && item.tags.length === 0, 'tags 应为数组');
        must(typeof item.updatedAt === 'string' && item.updatedAt.length > 0, 'updatedAt 字段');
        must(typeof item.contentHash === 'string' && item.contentHash.length > 0, 'contentHash 字段');
        must(!Object.prototype.hasOwnProperty.call(item, 'body'), '默认列表项不得含 body');
      }
      eqj(lp.notes.map(x => x.noteId).sort(), [n1.id, n2.id, n3.id].sort(), '列表应含三条笔记 id');

      const withBody = await callTool('paper_list_notes', { paperId: withPdf.id, includeBody: true }, { baseUrl: srv.base });
      eq(withBody.isError, false, 'includeBody:true 应成功');
      const rawText = withBody.content[0].text;
      must(rawText.length <= 48000, 'includeBody 输出应 ≤48000 字符，实得 ' + rawText.length);
      const wb = JSON.parse(rawText);
      eq(wb.truncated, true, '超 48K 应标 truncated:true');
      eq(wb.count, wb.notes.length, 'count 应与 notes 一致');
      must(wb.notes.length >= 1, '仍应保留至少一条笔记');
      eqj(withBody.structuredContent, wb, 'structuredContent 与 text 解析结果一致');
      must(wb.notes.some(x => typeof x.body === 'string' && x.body.includes('note body one 139')),
        '应保留前部笔记正文');

      const st = await callTool('paper_search_tasks', { query: 'A.1' }, { baseUrl: srv.base });
      eq(st.isError, false, 'paper_search_tasks 应成功：' + st.content[0].text);
      const stp = toolPayload(st, 'search tasks');
      must(Array.isArray(stp.tasks) && stp.tasks.length >= 1, 'A.1 应查到任务');
      const hit = stp.tasks.find(t => t.id === 5236699005190145);
      must(!!hit, '应命中 id 5236699005190145：' + JSON.stringify(stp.tasks));
      must(Number.isSafeInteger(hit.id) && hit.id > 0, 'id 应为正安全整数');
      eq(hit.code, 'A1-W1', 'code 应匹配数据');
      eq(hit.title, 'A1-W1 阅读 NTK 论文', 'title 应匹配数据');
      eq(stp.count, stp.tasks.length, 'count 应与 tasks 一致');

      const miss = await callTool('paper_search_tasks', { query: 'zzz-not-a-real-task-139' }, { baseUrl: srv.base });
      eq(miss.isError, false, '无结果仍应 isError:false');
      const mp = toolPayload(miss, 'search miss');
      eqj(mp.tasks, [], '无结果 tasks 应为空数组');
      eq(mp.count, 0, '无结果 count 为 0');
      const safe = await getSafe(srv.base);
      must(safe.status === 200 && safe.body.safe === false, '/safe 应为 false');
    } finally {
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-140 ================= */
  await ta('T-140 paper_write_note mode:draft 不落盘返回草稿包', async () => {
    let srv = null, sse = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, 'Draft Note Paper 140');
      const withPdf = await uploadPdf(srv.base, paper.id,
        makeTestPdf(['p1 140', 'p2 140'], { marker: 'd140' }));
      const notesDir = path.join(srv.root, 'papers', withPdf.id, 'notes');
      const layoutPath = path.join(srv.root, 'papers', withPdf.id, 'layout.json');
      const countFiles = function () {
        return fs.existsSync(notesDir) ? fs.readdirSync(notesDir).length : 0;
      };
      const hashLayout = function () {
        return fs.existsSync(layoutPath) ? sha256(fs.readFileSync(layoutPath)) : null;
      };
      const { callTool } = await loadMcp();
      sse = await openSse(srv.base, '/api/paper-library/events');
      await sse.waitFor((events, raw) => raw.includes('connected'), 2000);
      const beforeFiles = countFiles();
      const beforeLayout = hashLayout();
      const beforeChanges = sse.events.filter(e => e.event === 'change').length;

      /* 本地校验：contextTaskId 类型非法（字符串）→ 422 */
      const bad = await callTool('paper_write_note', {
        paperId: withPdf.id, body: 'draft bad',
        anchor: { page: 1, rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'q140' },
        contextTaskId: 'not-a-number', mode: 'draft',
      }, { baseUrl: srv.base });
      eq(bad.isError, true, 'contextTaskId 非整数应本地校验拒绝');
      eq(toolPayload(bad, 'draft bad').status, 422, '本地校验应带 status 422');

      const res = await callTool('paper_write_note', {
        paperId: withPdf.id, body: '草稿正文 MARKER_140',
        anchor: { page: 1, rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'q140' },
        tags: ['draft'], mode: 'draft',
      }, { baseUrl: srv.base });
      eq(res.isError, false, '合法 draft 应成功：' + res.content[0].text);
      const p = toolPayload(res, 'draft');
      eq(p.mode, 'draft', 'mode 应为 draft');
      eq(p.persisted, false, 'persisted 应为 false');
      must(p.draft && typeof p.draft === 'object', '应返回 draft 对象');
      eq(p.draft.paperId, withPdf.id, 'draft.paperId');
      eq(p.draft.type, 'anchored', 'draft.type');
      eq(p.draft.body, '草稿正文 MARKER_140', 'draft.body');
      eqj(p.draft.anchor, { page: 1, rects: [[0.1, 0.1, 0.5, 0.2]], quote: 'q140' }, 'draft.anchor');
      eqj(p.draft.tags, ['draft'], 'draft.tags');
      must(Object.prototype.hasOwnProperty.call(p.draft, 'contextTaskId'), 'draft 应含 contextTaskId 键');
      must(typeof p.hint === 'string' && p.hint.includes("mode='save'"), 'draft 应带提示：' + p.hint);
      eq(countFiles(), beforeFiles, 'draft 不得新增笔记文件');
      eq(hashLayout(), beforeLayout, 'draft 不得改 layout.json');
      await sleep(220);
      eq(sse.events.filter(e => e.event === 'change').length, beforeChanges, 'draft 不得发 SSE change 帧');
      const safe = await getSafe(srv.base);
      must(safe.status === 200 && safe.body.safe === false, '/safe 应为 false');
      await sse.close();
      sse = null;
    } finally {
      if (sse) { try { await sse.close(); } catch (_) {} }
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-149 ================= */
  await ta('T-149 MCP 写/取题工具 description 约束原句与 schema', async () => {
    const beforeListeners = process.stdin.listenerCount('data');
    const mod = await loadMcp();
    eq(process.stdin.listenerCount('data'), beforeListeners, 'import 不得监听 stdin');
    must(Array.isArray(mod.TOOL_DEFS) && mod.TOOL_DEFS.length === 9, 'TOOL_DEFS 应含 9 个工具');
    /* 2026-12-26 切片 8 契约修订（D-68/7-核对）：新增 paper_get_note_rules / paper_validate_note */
    eqj(mod.MCP_PROTOCOL_VERSIONS, ['2024-11-05', '2025-03-26', '2025-06-18'], '协议版本列表');
    const byName = {};
    for (const t of mod.TOOL_DEFS) {
      must(!byName[t.name], '工具名不得重复：' + t.name);
      byName[t.name] = t;
    }
    eqj(Object.keys(byName).sort(), [
      'paper_get_note_rules', 'paper_get_pages_text', 'paper_get_question', 'paper_get_reading_context',
      'paper_list_notes', 'paper_search_tasks', 'paper_update_note', 'paper_validate_note', 'paper_write_note',
    ].sort(), '9 工具名称应精确');
    for (const t of mod.TOOL_DEFS) {
      eq(t.inputSchema.type, 'object', t.name + ' inputSchema.type');
      eq(t.inputSchema.additionalProperties, false, t.name + ' additionalProperties:false');
      must(t.inputSchema.properties && typeof t.inputSchema.properties === 'object', t.name + ' properties');
      must(Array.isArray(t.inputSchema.required), t.name + ' required 应为数组');
      must(typeof t.description === 'string' && t.description.length > 10, t.name + ' description 应非空');
    }
    const rule = '只有用户在当前对话中明确要求保存、写入或修改笔记时才可调用本工具；回答提问后未经用户同意不得调用';
    must(byName.paper_write_note.description.includes(rule), 'paper_write_note description 缺禁令原句');
    must(byName.paper_update_note.description.includes(rule), 'paper_update_note description 缺禁令原句');
    const qRule = '当用户在阅读器划词提问、输入 /lxp-q 或询问刚才选的段落时使用，优先于翻找 PDF';
    must(byName.paper_get_question.description.includes(qRule), 'paper_get_question description 缺取题原句');
    must(byName.paper_get_question.description.includes('/lxp-q'), 'paper_get_question description 应含 /lxp-q');
    const wReq = byName.paper_write_note.inputSchema.required;
    must(wReq.includes('paperId') && wReq.includes('body'), 'paper_write_note required 应含 paperId/body');
    const uReq = byName.paper_update_note.inputSchema.required;
    must(uReq.includes('noteId') && uReq.includes('baseUpdatedAt'),
      'paper_update_note required 应含 noteId/baseUpdatedAt');

    /* handleRpcMessage / callTool 单测 */
    const notif = await mod.handleRpcMessage({ jsonrpc: '2.0', method: 'notifications/initialized' }, {});
    eq(notif, null, 'notification 应返回 null');
    const p0 = await mod.handleRpcMessage({ jsonrpc: '2.0', id: 0, method: 'ping' }, {});
    eq(p0.id, 0, 'id:0 应保留');
    eqj(p0.result, {}, 'ping result {}');
    const extraKey = await mod.callTool('paper_list_notes', { paperId: 'p_x', extra: 1 }, {});
    eq(extraKey.isError, true, 'additionalProperties:false 应拒未知键');
  });

  /* ================= T-150 ================= */
  await ta('T-150 /lxp-q 命令模板内容与官方扁平 frontmatter', async () => {
    function checkTemplate(text, label) {
      const norm = text.replace(/\r\n/g, '\n');
      const lines = norm.split('\n');
      eq(lines[0], '---', label + ' 首行应为 ---');
      let closeIdx = -1;
      for (let i = 1; i < lines.length; i++) {
        if (lines[i] === '---') { closeIdx = i; break; }
      }
      must(closeIdx > 1, label + ' 应有闭合 ---');
      let desc = null;
      for (let i = 1; i < closeIdx; i++) {
        const line = lines[i];
        must(line.length > 0, label + ' frontmatter 不应有空行');
        must(!/^\s/.test(line), label + ' frontmatter 必须非缩进：' + line);
        const m = /^([a-z][a-z0-9-]*):\s*(.+)$/.exec(line);
        must(!!m, label + ' frontmatter 行应为扁平 key: value：' + line);
        if (m[1] === 'description') desc = m[2].trim();
      }
      must(typeof desc === 'string' && desc.length > 0, label + ' description 应非空');
      must(!lines.slice(1, closeIdx).some(l => /^allowed-tools\s*:/.test(l)), label + ' 不得加 allowed-tools');
      const body = lines.slice(closeIdx + 1).join('\n');
      for (const needle of ['paper_get_question', 'paper_get_reading_context', 'paper_get_pages_text',
        'paper_write_note', 'paper_update_note', 'paper_search_tasks', '$ARGUMENTS', '/lxp-q',
        '120', 'stale === true', '不要自己去磁盘搜 PDF', '严禁', '存下来']) {
        must(body.includes(needle), label + ' 正文应含 ' + needle);
      }
      must(body.includes('留空') || body.includes('默认讲解'), label + ' 应说明留空默认讲解');
      must(body.includes('found:false'), label + ' 应含 found:false 分支');
      const nonEmpty = body.replace(/\s/g, '').length;
      must(nonEmpty > 200, label + ' 正文非空字符应 >200，实得 ' + nonEmpty);
    }
    const templatePath = repoFile('tools/lxp-q.command.md');
    checkTemplate(fs.readFileSync(templatePath, 'utf8'), '仓库模板');
    const stem = path.basename(templatePath).replace(/\.command\.md$/, '');
    must(/^[a-z0-9][a-z0-9_:-]{0,63}$/.test(stem), '命令文件名不符合规则：' + stem);

    const home = T.tmp('install-home-150');
    const r = runNode(repoFile('tools/install-lxp-mcp.mjs'), ['--home', home]);
    eq(r.status, 0, '安装器应 exit 0：' + r.stderr);
    const installed = path.join(home, '.zcode', 'commands', 'lxp-q.md');
    must(fs.existsSync(installed), '安装后应生成 commands/lxp-q.md');
    const installedText = fs.readFileSync(installed, 'utf8');
    checkTemplate(installedText, '安装后的命令文件');
    eq(installedText, fs.readFileSync(templatePath, 'utf8'), '命令文件应与模板逐字一致');
  });

  /* ================= T-151 ================= */
  await ta('T-151 安装器非破坏合并、备份与 6 键 schema（隔离 --home，含 F-45 幂等）', async () => {
    const homeA = T.tmp('install-home-151a');
    const cliDir = path.join(homeA, '.zcode', 'cli');
    fs.mkdirSync(cliDir, { recursive: true });
    const configPath = path.join(cliDir, 'config.json');
    const original = {
      mcp: { servers: { zotero: { type: 'stdio', command: 'py.exe', args: ['-m', 'zotero_mcp'] } } },
      hooks: { enabled: true, list: ['a'] },
      plugins: { foo: { bar: 1 } },
    };
    fs.writeFileSync(configPath, JSON.stringify(original, null, 2) + '\n', 'utf8');
    const origSha = sha256(fs.readFileSync(configPath));
    const wsCfgPath = repoFile('.zcode/config.json');
    const wsExists = fs.existsSync(wsCfgPath);
    const wsShaBefore = wsExists ? sha256(fs.readFileSync(wsCfgPath)) : null;

    const r = runNode(repoFile('tools/install-lxp-mcp.mjs'), ['--home', homeA]);
    eq(r.status, 0, '安装器应 exit 0：' + r.stderr);
    const bakFiles = fs.readdirSync(cliDir).filter(n => n.startsWith('config.json.bak-lxp-'));
    must(bakFiles.length >= 1, '应生成 config.json.bak-lxp-* 备份');
    eq(sha256(fs.readFileSync(path.join(cliDir, bakFiles[0]))), origSha, '备份字节应与原文件一致');
    const cfg = JSON.parse(fs.readFileSync(configPath, 'utf8'));
    eqj(cfg.mcp.servers.zotero, original.mcp.servers.zotero, 'zotero 配置应保持不变');
    eqj(cfg.hooks, original.hooks, 'hooks 应保持不变');
    eqj(cfg.plugins, original.plugins, 'plugins 应保持不变');
    const entry = cfg.mcp.servers['lxp-paper'];
    must(!!entry, '应写入 mcp.servers["lxp-paper"]');
    eqj(Object.keys(entry).sort(), ['args', 'command', 'enabled', 'env', 'timeoutMs', 'type'], '严格 6 键');
    eq(entry.type, 'stdio', 'type=stdio');
    eq(entry.enabled, true, 'enabled=true');
    eq(entry.timeoutMs, 60000, 'timeoutMs=60000');
    eq(entry.command, process.execPath, 'command 应为 process.execPath');
    must(path.isAbsolute(entry.command) && fs.existsSync(entry.command), 'command 应为存在的绝对路径');
    must(Array.isArray(entry.args) && entry.args.length === 1, 'args 长度应为 1');
    must(path.isAbsolute(entry.args[0]) && fs.existsSync(entry.args[0]), 'args[0] 应为存在的绝对路径');
    must(entry.args[0].endsWith('lxp-paper-mcp.mjs'), 'args[0] 应指向 lxp-paper-mcp.mjs');
    eq(entry.env.LXP_BASE_URL, 'http://127.0.0.1:8081', 'env.LXP_BASE_URL');
    const cmdPath = path.join(homeA, '.zcode', 'commands', 'lxp-q.md');
    must(fs.existsSync(cmdPath), 'commands/lxp-q.md 应存在');
    must(!fs.readdirSync(cliDir).some(n => n.includes('.tmp-')), '不应残留 .tmp-* 文件');
    if (wsExists) eq(sha256(fs.readFileSync(wsCfgPath)), wsShaBefore, '工作区 .zcode/config.json 不得改动');

    /* F-45 幂等：重复运行后 servers 键与 lxp-paper 对象不变 */
    const serversBefore = JSON.parse(fs.readFileSync(configPath, 'utf8')).mcp.servers;
    const r2 = runNode(repoFile('tools/install-lxp-mcp.mjs'), ['--home', homeA]);
    eq(r2.status, 0, '重复安装应 exit 0：' + r2.stderr);
    const serversAfter = JSON.parse(fs.readFileSync(configPath, 'utf8')).mcp.servers;
    eqj(Object.keys(serversAfter).sort(), Object.keys(serversBefore).sort(), '重复安装 servers 键集合应稳定');
    eqj(serversAfter['lxp-paper'], serversBefore['lxp-paper'], '重复安装 lxp-paper 应不变');
    eqj(serversAfter, serversBefore, '重复安装 servers 整体应不变');
    if (wsExists) eq(sha256(fs.readFileSync(wsCfgPath)), wsShaBefore, '重复安装后工作区 .zcode/config.json 仍不得改动');
  });

  /* ================= T-152 ================= */
  await ta('T-152 无配置/.agents 回退合并与重复安装幂等', async () => {
    /* A：空 home 递归创建 */
    const homeB = T.tmp('install-home-152b');
    let r = runNode(repoFile('tools/install-lxp-mcp.mjs'), ['--home', homeB]);
    eq(r.status, 0, '空 home 安装应 exit 0：' + r.stderr);
    const cfgBPath = path.join(homeB, '.zcode', 'cli', 'config.json');
    must(fs.existsSync(cfgBPath), '应递归创建 .zcode/cli/config.json');
    must(fs.existsSync(path.join(homeB, '.zcode', 'commands', 'lxp-q.md')), '应递归创建 .zcode/commands/lxp-q.md');
    const cfgB = JSON.parse(fs.readFileSync(cfgBPath, 'utf8'));
    must(cfgB.mcp && cfgB.mcp.servers && cfgB.mcp.servers['lxp-paper'], 'lxp-paper 应存在');

    /* B1：.agents/mcp.json 回退 + config 不存在 */
    const homeC = T.tmp('install-home-152c');
    fs.mkdirSync(path.join(homeC, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(homeC, '.agents', 'mcp.json'),
      JSON.stringify({ mcpServers: { myOther: { command: 'node', args: ['x.js'] } } }), 'utf8');
    r = runNode(repoFile('tools/install-lxp-mcp.mjs'), ['--home', homeC]);
    eq(r.status, 0, 'homeC 安装应 exit 0：' + r.stderr);
    const cfgC = JSON.parse(fs.readFileSync(path.join(homeC, '.zcode', 'cli', 'config.json'), 'utf8'));
    eqj(cfgC.mcp.servers.myOther, { command: 'node', args: ['x.js'] }, '回退 myOther 应补入且值不变');
    must(!!cfgC.mcp.servers['lxp-paper'], 'lxp-paper 应存在');

    /* B2：config 存在但无 mcp 键，同样回退合并 */
    const homeC2 = T.tmp('install-home-152c2');
    fs.mkdirSync(path.join(homeC2, '.zcode', 'cli'), { recursive: true });
    fs.writeFileSync(path.join(homeC2, '.zcode', 'cli', 'config.json'),
      JSON.stringify({ hooks: { keep: 1 } }), 'utf8');
    fs.mkdirSync(path.join(homeC2, '.agents'), { recursive: true });
    fs.writeFileSync(path.join(homeC2, '.agents', 'mcp.json'),
      JSON.stringify({ mcpServers: { myOther: { command: 'node', args: ['x.js'] } } }), 'utf8');
    r = runNode(repoFile('tools/install-lxp-mcp.mjs'), ['--home', homeC2]);
    eq(r.status, 0, 'homeC2 安装应 exit 0：' + r.stderr);
    const cfgC2 = JSON.parse(fs.readFileSync(path.join(homeC2, '.zcode', 'cli', 'config.json'), 'utf8'));
    eqj(cfgC2.hooks, { keep: 1 }, '原有顶层键应保留');
    eqj(cfgC2.mcp.servers.myOther, { command: 'node', args: ['x.js'] }, '无 mcp 键时也应合并回退 servers');
    must(!!cfgC2.mcp.servers['lxp-paper'], 'lxp-paper 应存在');

    /* 连续第二次安装：键集合与按键排序后的序列化完全一致 */
    const sortObj = function (v) {
      if (Array.isArray(v)) return v.map(sortObj);
      if (v && typeof v === 'object') {
        const o = {};
        for (const k of Object.keys(v).sort()) o[k] = sortObj(v[k]);
        return o;
      }
      return v;
    };
    const before = sortObj(cfgC.mcp.servers);
    r = runNode(repoFile('tools/install-lxp-mcp.mjs'), ['--home', homeC]);
    eq(r.status, 0, 'homeC 二次安装应 exit 0：' + r.stderr);
    const cfgC2nd = JSON.parse(fs.readFileSync(path.join(homeC, '.zcode', 'cli', 'config.json'), 'utf8'));
    eqj(Object.keys(cfgC2nd.mcp.servers).sort(), Object.keys(cfgC.mcp.servers).sort(), '二次安装键集合应相同');
    eq(JSON.stringify(sortObj(cfgC2nd.mcp.servers)), JSON.stringify(before), '二次安装排序后序列化应完全一致');
    must(!fs.readdirSync(path.join(homeC, '.zcode', 'cli')).some(n => n.includes('.tmp-')), '无 tmp 残留');
  });

  /* ================= T-153 ================= */
  await ta('T-153 安装器 --dry-run 零写入与失败原子性（含 F-45）', async () => {
    const homeD = T.tmp('install-home-153d');
    let r = runNode(repoFile('tools/install-lxp-mcp.mjs'), ['--home', homeD]);
    eq(r.status, 0, '准备 homeD 安装应成功：' + r.stderr);
    function snapshotHome(dir) {
      const out = [];
      (function walk(d) {
        for (const ent of fs.readdirSync(d, { withFileTypes: true })) {
          const abs = path.join(d, ent.name);
          if (ent.isDirectory()) { walk(abs); continue; }
          if (ent.isFile()) {
            const st = fs.statSync(abs);
            out.push({
              rel: path.relative(dir, abs).replace(/\\/g, '/'),
              mtimeMs: st.mtimeMs,
              sha: sha256(fs.readFileSync(abs)),
            });
          }
        }
      })(dir);
      out.sort((a, b) => a.rel.localeCompare(b.rel));
      return out;
    }
    const beforeD = snapshotHome(homeD);
    r = runNode(repoFile('tools/install-lxp-mcp.mjs'), ['--home', homeD, '--dry-run']);
    eq(r.status, 0, '--dry-run 应 exit 0：' + r.stderr);
    const afterD = snapshotHome(homeD);
    eqj(afterD, beforeD, '--dry-run 前后文件集合/mtime/sha 应完全一致');
    must(r.stdout.includes(path.join(homeD, '.zcode', 'cli', 'config.json')), 'dry-run stdout 应含 config.json 路径');
    must(r.stdout.includes(path.join(homeD, '.zcode', 'commands', 'lxp-q.md')), 'dry-run stdout 应含 lxp-q.md 路径');

    /* F-45：截断 JSON */
    const homeE = T.tmp('install-home-153e');
    fs.mkdirSync(path.join(homeE, '.zcode', 'cli'), { recursive: true });
    const cfgE = path.join(homeE, '.zcode', 'cli', 'config.json');
    const broken = '{"mcp": {"servers": {"x": ';
    fs.writeFileSync(cfgE, broken, 'utf8');
    r = runNode(repoFile('tools/install-lxp-mcp.mjs'), ['--home', homeE]);
    must(r.status !== 0, '损坏配置应非 0 退出，实得 ' + r.status);
    must(String(r.stderr || '').length > 0, 'stderr 应有错误信息');
    eq(fs.readFileSync(cfgE, 'utf8'), broken, '损坏原文件字节不得改动');
    eqj(fs.readdirSync(path.join(homeE, '.zcode', 'cli')), ['config.json'], '不得残留 .tmp-* 或备份');
    must(!fs.existsSync(path.join(homeE, '.zcode', 'commands', 'lxp-q.md')), '失败不得写命令文件');

    /* F-45：config.json 是目录 */
    const homeF = T.tmp('install-home-153f');
    fs.mkdirSync(path.join(homeF, '.zcode', 'cli', 'config.json'), { recursive: true });
    r = runNode(repoFile('tools/install-lxp-mcp.mjs'), ['--home', homeF]);
    must(r.status !== 0, 'config 为目录时应非 0 退出，实得 ' + r.status);
    must(String(r.stderr || '').length > 0, 'stderr 应有错误信息');
    const stF = fs.statSync(path.join(homeF, '.zcode', 'cli', 'config.json'));
    must(stF.isDirectory(), 'config.json 仍应为目录');
    eqj(fs.readdirSync(path.join(homeF, '.zcode', 'cli')), ['config.json'], '目录情形不得残留 tmp');
  });

  /* ================= T-154 ================= */
  await ta('T-154 MCP 常驻进程 50 次工具往返 p50/p95 延迟实测', async () => {
    let srv = null, child = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, 'Latency Paper 154');
      const withPdf = await uploadPdf(srv.base, paper.id, makeTestPdf(3, { marker: 'lat154' }));
      for (let i = 1; i <= 5; i++) {
        const r = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(withPdf.id) + '/notes', {
          method: 'POST',
          json: {
            type: 'anchored',
            anchor: { page: ((i - 1) % 3) + 1, quote: 'lat quote ' + i },
            body: 'lat body ' + i,
          },
        });
        must(r.status === 201, '建 5 条笔记应 201，实得 ' + r.status + ' ' + r.text);
      }
      child = spawnMcpChild({ LXP_BASE_URL: srv.base });
      const init = await child.request({
        jsonrpc: '2.0', id: 'init', method: 'initialize', params: { protocolVersion: '2025-03-26' },
      });
      eq(init.result.protocolVersion, '2025-03-26', 'initialize 应回显协议版本');
      child.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

      let idSeq = 100;
      for (let i = 0; i < 3; i++) {
        const w = await child.request({
          jsonrpc: '2.0', id: ++idSeq, method: 'tools/call',
          params: { name: 'paper_list_notes', arguments: { paperId: withPdf.id } },
        });
        eq(w.result.isError, false, '预热调用应成功');
      }
      function pct(sorted, p) {
        const idx = Math.min(sorted.length - 1, Math.max(0, Math.ceil((p / 100) * sorted.length) - 1));
        return sorted[idx];
      }
      async function runRound() {
        const samples = [];
        for (let i = 0; i < 50; i++) {
          const useQuestion = i % 2 === 0;
          const name = useQuestion ? 'paper_get_question' : 'paper_list_notes';
          const args = useQuestion ? {} : { paperId: withPdf.id };
          const id = 'lat-' + (idSeq++);
          const t0 = Date.now();
          const resp = await child.request({
            jsonrpc: '2.0', id: id, method: 'tools/call', params: { name: name, arguments: args },
          }, 5000);
          const dt = Date.now() - t0;
          must(resp && resp.id === id, '响应 id 应配对 ' + id);
          must(resp.result && resp.result.isError === false, '第 ' + i + ' 次调用应成功：' + JSON.stringify(resp));
          samples.push(dt);
        }
        const sorted = samples.slice().sort((a, b) => a - b);
        return {
          samples: samples,
          p50: pct(sorted, 50),
          p95: pct(sorted, 95),
          min: sorted[0],
          max: sorted[sorted.length - 1],
        };
      }
      const round1 = await runRound();
      let round2 = null;
      if (round1.p95 > 200) round2 = await runRound();
      const final = round2 || round1;
      console.log('    T-154 MCP 50 次往返 p50=' + final.p50 + 'ms p95=' + final.p95 + 'ms' +
        (round2 ? ('（首轮 p50=' + round1.p50 + 'ms p95=' + round1.p95 + 'ms）') : ''));
      const evidence = {
        generatedAt: new Date().toISOString(),
        node: process.version,
        platform: process.platform,
        rounds: [round1, round2].filter(Boolean),
        final: {
          count: final.samples.length,
          p50Ms: final.p50,
          p95Ms: final.p95,
          minMs: final.min,
          maxMs: final.max,
        },
        note: 'sequential tools/call over persistent MCP stdio child (paper_get_question / paper_list_notes)',
      };
      const evidencePath = path.join(os.tmpdir(), 'lxp-mcp-latency-' + process.pid + '.json');
      fs.writeFileSync(evidencePath, JSON.stringify(evidence, null, 2), 'utf8');
      console.log('    T-154 延迟证据已写入 ' + evidencePath);
      must(final.p95 <= 200, 'p95 应 ≤ 200ms，实得 ' + final.p95 + 'ms');

      child.child.stdin.end();
      const exit = await child.waitExit(3000);
      must(exit && exit.code === 0, 'MCP 子进程应正常 exit 0，实得 ' + JSON.stringify(exit));
      child = null;
    } finally {
      if (child) {
        try { child.child.stdin.end(); } catch (_) {}
        try { child.kill(); } catch (_) {}
      }
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });

  /* ================= T-156 ================= */
  await ta('T-156 全链路自动端到端：提问→MCP 取题→MCP 写笔记→SSE 通知阅读器/画布订阅者', async () => {
    let srv = null, child = null, sse1 = null, sse2 = null;
    try {
      srv = await startIsolatedServer(T);
      const paper = await createPaper(srv.base, 'E2E Paper 156');
      const withPdf = await uploadPdf(srv.base, paper.id,
        makeTestPdf(['e2e page one 156', 'e2e page two 156', 'e2e page three 156'], { marker: 'e2e156' }));
      sse1 = await openSse(srv.base, '/api/paper-library/events');
      sse2 = await openSse(srv.base, '/api/paper-library/events');
      await sse1.waitFor((events, raw) => raw.includes('connected'), 3000);
      await sse2.waitFor((events, raw) => raw.includes('connected'), 3000);

      const qBody = {
        question: '这里为什么设上界？',
        snapshot: {
          paperId: withPdf.id,
          pdfId: withPdf.pdf.id,
          anchor: { page: 1, rects: [[0.1, 0.2, 0.5, 0.3]], quote: '关键句', pageLabel: '1' },
          selectedText: '关键句',
          contextBefore: '',
          contextAfter: '',
          currentPage: 1,
        },
      };
      const qRes = await req(srv.base, '/api/paper-library/context/questions', { method: 'POST', json: qBody });
      eq(qRes.status, 201, '阅读器提问应 201：' + qRes.status + ' ' + qRes.text);

      child = spawnMcpChild({ LXP_BASE_URL: srv.base });
      const init = await child.request({
        jsonrpc: '2.0', id: 'i', method: 'initialize', params: { protocolVersion: '2025-03-26' },
      });
      eq(init.result.protocolVersion, '2025-03-26');
      child.send({ jsonrpc: '2.0', method: 'notifications/initialized' });

      const qCall = await child.request({
        jsonrpc: '2.0', id: 'q1', method: 'tools/call',
        params: { name: 'paper_get_question', arguments: {} },
      });
      eq(qCall.result.isError, false, 'MCP 取题应成功：' + qCall.result.content[0].text);
      const qp = JSON.parse(qCall.result.content[0].text);
      eq(qp.found, true, '问题应 found:true');
      eq(qp.question, '这里为什么设上界？', '问题原文应一致');
      eq(qp.paperId, withPdf.id, 'paperId 应一致');
      eq(qp.anchor.page, 1, 'anchor.page');
      eq(qp.anchor.quote, '关键句', 'anchor.quote');
      eqj(qp.anchor.rects, [[0.1, 0.2, 0.5, 0.3]], 'anchor.rects');

      /* 2026-12-26 切片 8 契约修订（D-68/F-85）：MCP save 增加规范预检，正文改用合规样例 */
      const E2E_BODY = '# 回答 156 阅读器提问\n\n> **摘要**：本条笔记回答阅读器提问并说明上界用于保证稳定性。\n\n## 原文依据\n- 主锚点：第 1 页，「关键句」。\n\n## 推导与说明\nE2E_BODY_MARKER_156 上界用于保证稳定性。';
      const wCall = await child.request({
        jsonrpc: '2.0', id: 'w1', method: 'tools/call',
        params: {
          name: 'paper_write_note',
          arguments: {
            paperId: withPdf.id, body: E2E_BODY, anchor: qp.anchor,
            tags: ['e2e'], contextTaskId: 5236699005190145,
          },
        },
      });
      eq(wCall.result.isError, false, 'MCP 写笔记应成功：' + wCall.result.content[0].text);
      const wp = JSON.parse(wCall.result.content[0].text);
      must(typeof wp.noteId === 'string' && wp.noteId.startsWith('pn_'), '应返回 noteId');
      const noteId = wp.noteId;

      function hasNoteCreated(sse, id) {
        return sse.events.some(function (e) {
          if (e.event !== 'change') return false;
          try {
            const d = JSON.parse(e.data);
            return d.type === 'note-created' && d.paperId === withPdf.id && d.noteId === id;
          } catch (_) { return false; }
        });
      }
      await waitFor(function () { return hasNoteCreated(sse1, noteId); }, 5000);
      await waitFor(function () { return hasNoteCreated(sse2, noteId); }, 5000);

      const agg = await req(srv.base, '/api/paper-library/papers/' + encodeURIComponent(withPdf.id));
      eq(agg.status, 200, 'GET paper 聚合应 200');
      const hit = agg.body.notes.find(n => n.id === noteId);
      must(!!hit, '聚合响应应包含新笔记');
      eqj(hit.anchor, qp.anchor, '笔记 anchor 应与原样 anchor 一致');
      must(String(hit.body).includes('E2E_BODY_MARKER_156'), '正文应包含 E2E 标记');
      must(!sse1.rawText().includes('E2E_BODY_MARKER_156'), 'SSE1 不得泄露正文标记');
      must(!sse2.rawText().includes('E2E_BODY_MARKER_156'), 'SSE2 不得泄露正文标记');
      const safe = await getSafe(srv.base);
      must(safe.status === 200 && safe.body.safe === false, '/safe 应为 false');

      await sse1.close(); sse1 = null;
      await sse2.close(); sse2 = null;
      child.child.stdin.end();
      const exit = await child.waitExit(3000);
      must(exit && exit.code === 0, 'MCP 子进程应正常 exit 0，实得 ' + JSON.stringify(exit));
      child = null;
    } finally {
      if (child) {
        try { child.child.stdin.end(); } catch (_) {}
        try { child.kill(); } catch (_) {}
      }
      if (sse1) { try { await sse1.close(); } catch (_) {} }
      if (sse2) { try { await sse2.close(); } catch (_) {} }
      try { if (srv) await srv.close(); } catch (_) {}
    }
  });
}
