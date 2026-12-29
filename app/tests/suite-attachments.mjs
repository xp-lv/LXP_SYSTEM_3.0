/* 附件库存储层（app/attachments-store.js）——每个用例一个一次性临时数据目录。
   run(T) 由 run.mjs 调用；T.ta(name, async fn) 登记异步用例，T.eq 断言。 */
import fs from 'node:fs';
import path from 'node:path';
import * as store from '../attachments-store.js';

const DOC = { schema: 3, savedAt: 1, domains: [{ id: 1, name: 'd', color: '#fff' }], active: { domainId: 1, treeId: 1 },
  trees: [{ id: 1, title: 'goal', children: [{ id: 11, title: 'task', leaf: true, hours: 1 }] }], island: { treeSlots: [] }, temps: [] };
const GOOD = { schema: 1, version: 7, updatedAt: 1,
  tasks: { '11': { papers: [{ id: 'p1', kind: 'paper', zoteroKey: 'AAAAAAAA', title: 'my only paper' }], files: [], links: [] } } };

function mkDataDir(T) {
  const dir = T.tmp('attach');
  fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(DOC));
  return dir;
}
/* 故障/恢复路径会往控制台打一行原因；用例输出里不需要看到它 */
async function quiet(fn) {
  const origErr = console.error, origLog = console.log;
  console.error = () => {}; console.log = () => {};
  try { return await fn(); } finally { console.error = origErr; console.log = origLog; }
}
async function rejects503(fn) {
  let e = null;
  try { await fn(); } catch (x) { e = x; }
  if (!e || e.status !== 503) throw new Error('应拒绝并返回 503，实得 ' + (e ? e.status + ' ' + e.message : '未抛错'));
  return e;
}

export async function run(T) {
  const { ta, eq } = T;

  await ta('附件库基线：读出清单、挂链接、版本号递增', async () => {
    const dir = mkDataDir(T);
    fs.writeFileSync(path.join(dir, 'attachments.json'), JSON.stringify(GOOD));
    const cfg = store.configure({ dataDir: dir, secret: 'x' });
    eq(cfg.loadError, null);
    eq(store.version(), 7);
    await store.addLink('11', { url: 'https://example.com', title: 'new link' });
    eq(store.version(), 8);
    eq(store.summary().tasks['11'], { papers: 1, files: 0, links: 1 });
  });

  await ta('#6 附件清单损坏：读取 503、写入 503、原文件原样保留、原始字节另存一份', async () => quiet(async () => {
    const dir = mkDataDir(T);
    const corrupt = JSON.stringify(GOOD).slice(0, 40);          /* 写到一半的文件 */
    fs.writeFileSync(path.join(dir, 'attachments.json'), corrupt);
    const cfg = store.configure({ dataDir: dir, secret: 'x' });
    if (!cfg.loadError) throw new Error('未报告 loadError');
    await rejects503(async () => store.summary());
    await rejects503(() => store.addLink('11', { url: 'https://example.com' }));
    await rejects503(() => store.addPaper('11', { zoteroKey: 'K', title: 't' }));
    await rejects503(() => store.uploadFile('11', 'a.txt', '', Buffer.from('x'), 'text/plain', 't'));
    eq(fs.readFileSync(path.join(dir, 'attachments.json'), 'utf8'), corrupt);   /* 此前：被空清单覆盖 */
    const saved = fs.readdirSync(path.join(dir, 'backup')).filter(f => /^attachments-CORRUPT-/.test(f));
    eq(saved.length, 1);
    eq(fs.readFileSync(path.join(dir, 'backup', saved[0]), 'utf8'), corrupt);
    eq(fs.existsSync(path.join(dir, 'files')), true);
    eq(fs.readdirSync(path.join(dir, 'files')).length, 0);       /* 被拒的上传不留下文件 */
  }));

  await ta('#6 附件清单修复后：不需要重启，下一次写入自动恢复服务', async () => quiet(async () => {
    const dir = mkDataDir(T);
    fs.writeFileSync(path.join(dir, 'attachments.json'), '{not json');
    store.configure({ dataDir: dir, secret: 'x' });
    fs.writeFileSync(path.join(dir, 'attachments.json'), JSON.stringify(GOOD));    /* 运维从备份恢复 */
    await store.addLink('11', { url: 'https://example.com' });
    eq(store.version(), 8);
    eq(store.publicConfig().loadError, null);
    eq(store.summary().tasks['11'].papers, 1);                  /* 原有论文记录回来了 */
  }));

  await ta('#6 结构不符的清单（如被更新版本升级过 schema）同样进入故障态', async () => quiet(async () => {
    const dir = mkDataDir(T);
    const newer = JSON.stringify({ schema: 2, version: 1, tasks: { '11': { papers: [{ id: 'p' }] } } });
    fs.writeFileSync(path.join(dir, 'attachments.json'), newer);
    const cfg = store.configure({ dataDir: dir, secret: 'x' });
    if (!cfg.loadError) throw new Error('schema 不符应报告 loadError');
    await rejects503(() => store.addLink('11', { url: 'https://example.com' }));
    eq(fs.readFileSync(path.join(dir, 'attachments.json'), 'utf8'), newer);
  }));

  await ta('附件库：data.json 损坏时任务查询报 503，而不是"没有这个任务"', async () => {
    const dir = mkDataDir(T);
    fs.writeFileSync(path.join(dir, 'attachments.json'), JSON.stringify(GOOD));
    fs.writeFileSync(path.join(dir, 'data.json'), '{broken');
    store.configure({ dataDir: dir, secret: 'x' });
    await rejects503(() => store.listTasks('', 10));
    await rejects503(() => store.addLink('11', { url: 'https://example.com' }));
  });

  await ta('附件库：滚动清理不动故障现场文件', async () => {
    const dir = mkDataDir(T);
    fs.writeFileSync(path.join(dir, 'attachments.json'), JSON.stringify(GOOD));
    store.configure({ dataDir: dir, secret: 'x' });
    const bak = path.join(dir, 'backup');
    fs.writeFileSync(path.join(bak, 'attachments-CORRUPT-deadbeef1234.json'), '{}');
    for (let i = 0; i < 25; i++) await store.addLink('11', { url: 'https://example.com/' + i });
    const names = fs.readdirSync(bak);
    eq(names.filter(f => /^attachments-CORRUPT-/.test(f)).length, 1);
    eq(names.filter(f => /^attachments-\d{4}-/.test(f)).length, 20);
  });

  await ta('笔记：固定路径 notes/<taskId>.md，创建幂等、自动登记、不覆盖正文', async () => {
    const dir = mkDataDir(T);
    const deliv = T.tmp('deliv');
    fs.writeFileSync(path.join(dir, 'attachments.json'), JSON.stringify(GOOD));
    store.configure({ dataDir: dir, secret: 'x', deliverablesRoot: deliv });
    const first = await store.createNote('11');
    eq(first.created, true);
    eq(first.relPath, 'notes/11.md');
    const file = path.join(deliv, 'notes', '11.md');
    eq(fs.existsSync(file), true);
    const tpl = fs.readFileSync(file, 'utf8');
    if (!tpl.includes('# task') || !tpl.includes('A.1') || !tpl.includes('任务 id：11'))
      throw new Error('模板缺标题/编号/id：' + tpl);
    const rec = store.taskAttachments('11').files.find(f => f.isNote);
    if (!rec) throw new Error('笔记未登记为 link 附件');
    eq(rec.path, 'notes/11.md');
    eq(rec.storage, 'link');
    /* 已有正文时重复创建不覆盖 */
    fs.writeFileSync(file, '# 已写内容\n');
    const again = await store.createNote('11');
    eq(again.created, false);
    eq(fs.readFileSync(file, 'utf8'), '# 已写内容\n');
    eq(store.readNote('11').text, '# 已写内容\n');
    eq(store.readNote('11').absPath, file);
    eq(store.taskAttachments('11').files.filter(f => f.isNote).length, 1);
  });

  await ta('笔记：未配置 DELIVERABLES_ROOT 时拒绝创建且不落文件；无笔记读取 404', async () => {
    const dir = mkDataDir(T);
    fs.writeFileSync(path.join(dir, 'attachments.json'), JSON.stringify(GOOD));
    store.configure({ dataDir: dir, secret: 'x' });
    let e = null;
    try { await store.createNote('11'); } catch (x) { e = x; }
    if (!e || e.status !== 400) throw new Error('创建应返回 400，实得 ' + (e ? e.status + ' ' + e.message : '未抛错'));
    e = null;
    try { store.readNote('11'); } catch (x) { e = x; }
    if (!e || e.status !== 404) throw new Error('无笔记应返回 404，实得 ' + (e ? e.status + ' ' + e.message : '未抛错'));
  });

  await ta('笔记：拒绝越界/非安全任务 id（schema 2 字符串 id 不能越出 notes/）', async () => {
    const dir = T.tmp('attach-note-id');
    const deliv = T.tmp('deliv-note-id');
    const evilDoc = {
      schema: 2, savedAt: 1, domains: [{ id: 1, name: 'd' }], active: { domainId: 1, treeId: 1 },
      trees: [{ id: 1, title: 'goal', children: [
        { id: '../../escaped-by-taskid', title: 'Escaped', leaf: true },
        { id: '../sibling-note', title: 'Sibling', leaf: true },
        { id: 'a/b', title: 'Slash', leaf: true },
        { id: '11', title: 'Legit', leaf: true },
      ] }],
      island: { treeSlots: [] }, temps: [],
    };
    fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(evilDoc));
    fs.writeFileSync(path.join(dir, 'attachments.json'), JSON.stringify({ schema: 1, version: 1, updatedAt: 1, tasks: {} }));
    store.configure({ dataDir: dir, secret: 'x', deliverablesRoot: deliv });
    for (const badId of ['../../escaped-by-taskid', '../sibling-note', 'a/b']) {
      let e = null;
      try { await store.createNote(badId); } catch (x) { e = x; }
      if (!e || e.status !== 400) throw new Error('非法任务 id 应 400：' + badId + ' → ' + (e && e.status));
      let re = null;
      try { store.readNote(badId); } catch (x) { re = x; }
      if (!re || re.status !== 400) throw new Error('读取非法任务 id 应 400：' + badId + ' → ' + (re && re.status));
    }
    if (fs.existsSync(path.join(deliv, '..', 'escaped-by-taskid.md'))) throw new Error('越界文件已落盘');
    if (fs.existsSync(path.join(deliv, 'sibling-note.md'))) throw new Error('notes/ 之外文件已落盘');
    if (fs.existsSync(path.join(deliv, 'notes', 'a.md'))) throw new Error('路径分隔符注入文件已落盘');
    const ok = await store.createNote('11');
    eq(ok.relPath, 'notes/11.md');
  });

  await ta('笔记：schema2 非数字字符串 task id 一律拒绝；notes/<id>.md 限制在 notes 目录（含符号链接）', async () => {
    const dir = T.tmp('attach-note-numeric-id');
    const deliv = T.tmp('deliv-note-numeric-id');
    const weirdDoc = {
      schema: 2, savedAt: 1, domains: [{ id: 1, name: 'd' }], active: { domainId: 1, treeId: 1 },
      trees: [{ id: 1, title: 'goal', children: [
        { id: 'evil', title: 'Evil string', leaf: true },
        { id: '1e3', title: 'Exponent', leaf: true },
        { id: '011', title: 'Leading zero', leaf: true },
        { id: 'CON', title: 'Device name', leaf: true },
        { id: '11', title: 'Legit', leaf: true },
      ] }],
      island: { treeSlots: [] }, temps: [],
    };
    fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(weirdDoc));
    fs.writeFileSync(path.join(dir, 'attachments.json'), JSON.stringify({ schema: 1, version: 1, updatedAt: 1, tasks: {} }));
    store.configure({ dataDir: dir, secret: 'x', deliverablesRoot: deliv });
    for (const badId of ['evil', '1e3', '011', 'CON', '-1', '0', '1.5', '', ' ', 'F:\\secret\\note']) {
      let e = null;
      try { await store.createNote(badId); } catch (x) { e = x; }
      if (!e || e.status !== 400) throw new Error('非数字任务 id 创建应 400：' + JSON.stringify(badId) + ' → ' + (e && e.status));
      let re = null;
      try { store.readNote(badId); } catch (x) { re = x; }
      if (!re || (re.status !== 400 && re.status !== 404))
        throw new Error('非数字任务 id 读取应 400/404：' + JSON.stringify(badId) + ' → ' + (re && re.status));
    }
    const notesDir = path.join(deliv, 'notes');
    if (fs.existsSync(notesDir) && fs.readdirSync(notesDir).length)
      throw new Error('非法任务 id 不应落盘任何文件');
    /* noteRelPath 只接受正安全整数或数字字符串 */
    for (const bad of ['../x', 'a/b', 0, -5, 1.5, NaN, {}, [], '9007199254740993']) {
      let e = null;
      try { store.noteRelPath(bad); } catch (x) { e = x; }
      if (!e || e.status !== 400) throw new Error('noteRelPath 应拒绝 ' + JSON.stringify(bad));
    }
    eq(store.noteRelPath(11), 'notes/11.md');
    eq(store.noteRelPath('11'), 'notes/11.md');
    const ok = await store.createNote('11');
    eq(ok.relPath, 'notes/11.md');
    /* notes/ 下的符号链接指向根内其他文件：读取不能越过 notes 目录 */
    const secret = path.join(deliv, 'secret.md');
    fs.writeFileSync(secret, '# TOP SECRET\n');
    const linkPath = path.join(notesDir, '11.md');
    fs.rmSync(linkPath, { force: true });
    let linked = false;
    try { fs.symlinkSync(secret, linkPath, 'file'); linked = true; } catch (_) { /* Windows 无权限时跳过符号链接子断言 */ }
    if (linked) {
      let re = null;
      try { store.readNote('11'); } catch (x) { re = x; }
      if (!re || re.status !== 404) throw new Error('符号链接越出 notes 目录应被拒绝，实得 ' + (re ? re.status + ' ' + re.message : '成功'));
      if (/TOP SECRET/.test(JSON.stringify(re && re.message))) throw new Error('符号链接错误泄露内容');
      let ce = null;
      try { await store.createNote('11'); } catch (x) { ce = x; }
      if (!ce || ce.status !== 409) throw new Error('已有符号链接不应被当作有效笔记文件：' + (ce && ce.status));
    }
  });

  await ta('附件库：data.json / attachments.json 底层读取错误消息脱敏（503 不带路径）', async () => {
    const dir = T.tmp('attach-err-redact');
    fs.writeFileSync(path.join(dir, 'data.json'), JSON.stringify(DOC));
    fs.writeFileSync(path.join(dir, 'attachments.json'), JSON.stringify(GOOD));
    const origRead = fs.readFileSync;
    const origErr = console.error;
    let err1 = null;
    try {
      console.error = function () {};
      store.configure({ dataDir: dir, secret: 'x' });
      fs.readFileSync = function (file) {
        if (String(file) === path.join(dir, 'data.json')) {
          const e = new Error("EACCES: permission denied, open 'F:\\\\secret\\\\app\\\\data\\\\.data.json'");
          e.code = 'EACCES';
          throw e;
        }
        return origRead.apply(fs, arguments);
      };
      try { store.listTasks('', 10); } catch (x) { err1 = x; }
    } finally { fs.readFileSync = origRead; console.error = origErr; }
    if (!err1 || err1.status !== 503) throw new Error('data.json 读取失败应 503');
    if (/secret|F:\\\\|\.data\.json/.test(err1.message)) throw new Error('data.json 错误泄露路径：' + err1.message);
    let cfg = null, err2 = null;
    try {
      console.error = function () {};
      fs.readFileSync = function (file) {
        if (String(file) === path.join(dir, 'attachments.json')) {
          const e = new Error("EACCES: permission denied, read 'F:\\\\secret\\\\attachments.json'");
          e.code = 'EACCES';
          throw e;
        }
        return origRead.apply(fs, arguments);
      };
      cfg = store.configure({ dataDir: dir, secret: 'x' });
      try { store.summary(); } catch (x) { err2 = x; }
    } finally { fs.readFileSync = origRead; console.error = origErr; }
    if (!cfg || !cfg.loadError) throw new Error('清单不可读应报告 loadError');
    if (/secret|F:\\\\|attachments\.json/.test(cfg.loadError)) throw new Error('loadError 泄露路径：' + cfg.loadError);
    if (!err2 || err2.status !== 503) throw new Error('清单不可读 summary 应 503');
    if (/secret|F:\\\\|attachments\.json/.test(err2.message)) throw new Error('summary 错误泄露路径：' + err2.message);
    store.configure({ dataDir: dir, secret: 'x' });
  });
}
