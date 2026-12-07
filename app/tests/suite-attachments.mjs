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
}
