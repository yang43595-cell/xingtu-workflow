import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { correctedEyeIdentity, createWorkflow } from './workflow.mjs';

function setup(t, failOnce = false) {
  const directory = mkdtempSync(join(tmpdir(), 'eye-source-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 8, sequence: 7, sheetId: '2VfYKl', category: '眼膜', videoId: '1000333391',
    name: '原名称', account: { creator: '眼膜测试达人', creatorId: '1234567890', space: '眼膜测试空间' },
    publicationMode: '已有星图', taskId: '7716540710589808650', status: '' };
  let calls = 0;
  const workflow = createWorkflow({ directory, sheetId: row.sheetId, readRows: () => [{ ...row }],
    resolveSource: () => ({ path: '/verified.mp4', bytes: 123 }), correctName: (identity, name) => {
      assert.equal(identity.taskId, row.taskId); calls++; row.name = name;
      if (failOnce && calls === 1) throw new Error('write response lost');
      return row;
    } });
  const old = workflow.execute('start', { row: 8 }).identity;
  const receipt = { videoId: row.videoId, redMagicName: '实际名称', uniqueId: true,
    copiedPath: 'S:\\2026\\12\\08\\成片1000333391 实际名称.mp4', evidence: '详情 ID 与 S 盘原片' };
  return { workflow, row, old, receipt, directory, calls: () => calls };
}

test('眼膜唯一 ID 原片校正保留原单身份及素材回执', t => {
  const x = setup(t);
  const result = x.workflow.execute('record', { row: 8, stage: 'source-verified', receipt: x.receipt });
  assert.equal(x.row.name, '实际名称');
  assert.equal(result.identity.taskId, x.old.taskId);
  assert.equal(result.receipts['source-verified'].bytes, 123);
  assert.equal(correctedEyeIdentity(x.old, x.directory).identity.name, '实际名称');
  assert.equal(x.workflow.execute('status', { row: 8 }).next, 'assigned');
});

test('飞书写入后响应中断可按原身份恢复且不创建新单', t => {
  const x = setup(t, true);
  assert.throws(() => x.workflow.execute('record', { row: 8, stage: 'source-verified', receipt: x.receipt }), /response lost/);
  assert.equal(correctedEyeIdentity(x.old, x.directory).pending, true);
  const recovered = x.workflow.execute('recover-name', { identity: x.old });
  assert.equal(recovered.name, '实际名称');
  assert.equal(x.workflow.execute('status', { row: 8 }).identity.taskId, x.old.taskId);
  assert.equal(x.calls(), 2);
  assert.throws(() => x.workflow.execute('recover-name', { identity: x.old }), /没有唯一待恢复/);
});

test('缺唯一 ID 证据或原片名称不符时不校正', t => {
  const x = setup(t);
  assert.throws(() => x.workflow.execute('record', { row: 8, stage: 'source-verified', receipt: { ...x.receipt, uniqueId: false } }), /红魔方同名同 ID/);
  assert.throws(() => x.workflow.execute('record', { row: 8, stage: 'source-verified', receipt: { ...x.receipt, copiedPath: 'S:\\成片1000333391 其他.mp4' } }), /红魔方同名同 ID/);
  assert.equal(x.calls(), 0);
});

test('已核实的显式 S 盘路径也可校正名称', t => {
  const x = setup(t);
  const { copiedPath, ...receipt } = x.receipt;
  const result = x.workflow.execute('record', { row: 8, stage: 'source-verified',
    receipt: { ...receipt, sDrivePath: copiedPath } });
  assert.equal(result.identity.name, '实际名称');
  assert.equal(result.receipts['source-verified'].sDrivePath, copiedPath);
});

test('抛光等全投放表漏填（留空）或少填成片名称时，以红魔方唯一 ID 为准自动回填飞书并跑完全流程（含冷却续跑与换新任务 ID）', async t => {
  const { parseRegistrationTable, originalSheet, triggerResults: R } = await import('./registration.mjs');
  const { createSheetTrigger } = await import('./sheet-trigger.mjs');
  const { runFromSheet } = await import('./run-from-sheet.mjs');
  const { captionFor } = await import('./.agents/skills/xingtu-prepare-video/scripts/editor.mjs');

  // 1. 漏填成片名称（空白）但填了有效数字成片 ID 时，parseRegistrationTable 正常解析出空名行
  const parsed = parseRegistrationTable([
    ['序号', '红魔方成片 ID', '成片名称', '流程状态', '发布形式', '星图任务 ID', '抖音订单 ID', '指定标题', '是否含AI生成'],
    [130, '1000293249', '', '', '创建星图', '', '', '', '是'],
    [131, '', '', '', '已有星图', '7717204150266986523', '', '', '是'],
  ]);
  assert.equal(parsed.rows.length, 1);
  assert.equal(parsed.rows[0].videoId, '1000293249');
  assert.equal(parsed.rows[0].name, '');

  // 2. 漏填名称（""）和少填名称（"1020 朱嘉怡 毛孔吸尘"）在触发链路自动回填红魔方标准名称并跨冷却续跑至已投稿
  for (const initialName of ['', '1020 朱嘉怡 毛孔吸尘']) {
    const directory = mkdtempSync(join(tmpdir(), 'polish-id-name-sync-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const creator = '造物者官方旗舰店小气泡抛光面膜';
    const fullName = '1020 朱嘉怡 毛孔吸尘器';
    const taskId = '7717204150266986523';
    const orderId = '7717204385436827699';
    const row = {
      row: 131, sequence: 130, sheetId: originalSheet, category: '抛光',
      videoId: '1000293249', name: initialName,
      publicationMode: '创建星图', taskId: null, orderId: null,
      aiGenerated: '是', status: '', checked: true,
    };
    const workflow = createWorkflow({
      directory,
      readRows: () => [{ ...row }],
      readTitles: () => [{ title: '毛孔吸尘测试文案 #护肤', row: 2 }],
      correctName: (_identity, syncedName) => {
        row.name = syncedName;
        return { ...row };
      },
      syncIds: (_id, ids) => Object.assign(row, Object.fromEntries(Object.entries(ids).filter(([, v]) => v))),
      markReady: () => Object.assign(row, { status: '待发布' }),
      markSubmitted: () => Object.assign(row, { status: '已投稿' }),
      resolveSource: () => ({ path: '/verified-1000293249.mp4', bytes: 1024, modifiedAt: 1000 }),
    });

    let failedEnrollOnce = false;
    const openOrder = async name => ({ name, tabs: async () => [], finish: async () => {}, handOff: async () => {} });
    const actions = {
      inspect: async () => null,
      'source-verified': async () => ({
        receipt: {
          videoId: row.videoId,
          redMagicName: fullName,
          uniqueId: true,
          copiedPath: `S:\\2026\\12\\09\\成片1000293249 ${fullName}.mp4`,
          evidence: '红魔方唯一成片 ID 与原片核验',
        },
      }),
      'form-ready': async ({ record }) => {
        // 核实新建任务的标题已同步升级为红魔方完整名称，而非空名或漏字名
        assert.equal(record.taskTitle, `抛光-${fullName}`);
        return { receipt: { name: `抛光-${fullName}`, status: 'prepared', page: 'p1', states: { budget: '10000', quotedPrices: [true, true] } } };
      },
      'task-published': async ({ beforeCommit }) => {
        await beforeCommit();
        return { receipt: { title: `抛光-${fullName}`, taskId, status: '已发布' } };
      },
      assigned: async ({ beforeCommit }) => {
        await beforeCommit();
        return { receipt: { taskId, title: `抛光-${fullName}`, creator, status: '已邀约' } };
      },
      enrolled: async ({ beforeCommit }) => {
        // 模拟名称同步之后在后续阶段遇到跨进程超时冷却，检验 consumed 快照与 restoreRequests 不会因改名报身份不符
        if (!failedEnrollOnce) {
          failedEnrollOnce = true;
          throw new Error('CDP request timed out: Target.attachToTarget');
        }
        await beforeCommit();
        return { receipt: { taskId, creator, price: 300, outcome: 'applied', status: '已报名' } };
      },
      ordered: async ({ beforeCommit }) => {
        await beforeCommit({ deliveryDate: '2026-12-25' });
        return { receipt: { taskId, creator, price: 300, deliveryDate: '2026-12-25', status: '已下单' } };
      },
      'video-ready': async ({ sheetCopy, beforeCommit, saveUploadSelection }) => {
        const caption = captionFor({ sheetCopy });
        const sel = { taskId, videoId: row.videoId, orderId, page: 'p2' };
        await beforeCommit(sel);
        return {
          receipt: {
            taskId, videoId: row.videoId, orderId, page: 'p2', uploadMode: 'uploaded', publishEnabled: true,
            editor: {
              orderId, taskTitle: `抛光-${fullName}`, creator, outcome: 'prepared-for-review',
              sheetCopy, caption, title: '', description: caption, topics: ['#护肤'],
              duration: 15, width: 1080, height: 1920,
            },
          },
        };
      },
      posted: async ({ beforeCommit }) => {
        await beforeCommit({ taskId, orderId, videoId: row.videoId, defaultCover: true, declaration: 'ai' });
        return {
          taskId, orderId, videoId: row.videoId, creator, defaultCover: true,
          platformStatus: '平台审核中', workCaption: '毛孔吸尘测试文案', workPublishedAt: '2026-12-09 22:30', evidence: 'ok',
        };
      },
    };
    let clock = 10_000;
    const trigger = createSheetTrigger({
      path: join(directory, 'queue.json'),
      now: () => clock,
      wait: async () => {},
      readRows: () => [{ ...row }],
      authorized: () => true,
      write: (_r, val) => { row.result = val; },
      workflow,
      run: options => runFromSheet(options, { workflow, actions, openOrder }),
    });

    for (let pass = 0; pass < 6 && row.status !== '已投稿'; pass++) {
      const events = trigger.watch();
      if (!events.length) { clock += 5 * 60_000; continue; }
      await trigger.processRequest(events[0].id);
      clock += 5 * 60_000;
    }

    assert.equal(row.name, fullName);
    assert.equal(row.status, '已投稿');
    assert.equal(row.result, R.submitted);
  }
});
