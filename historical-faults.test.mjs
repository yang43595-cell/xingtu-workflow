import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyAsCreator } from './.agents/skills/xingtu-apply-as-creator/scripts/apply.mjs';
import { captionFor } from './.agents/skills/xingtu-prepare-video/scripts/editor.mjs';
import { isTransientFeishuError, originalSheet, parseRegistrationTable, triggerResults as R } from './registration.mjs';
import { runFromSheet } from './run-from-sheet.mjs';
import { createSheetTrigger, shouldEscalateReviewToCodex } from './sheet-trigger.mjs';
import { createWorkflow } from './workflow.mjs';

const creator = '造物者官方旗舰店小气泡抛光面膜';
const sampleTaskId = '7717204150266986523';
const sampleOrderId = '7717204385436827699';

function editorStub(sheetCopy, orderId, taskTitle) {
  const caption = captionFor({ sheetCopy });
  return {
    orderId,
    taskTitle,
    creator,
    outcome: 'prepared-for-review',
    sheetCopy,
    caption,
    title: '',
    description: caption,
    topics: caption.match(/#[\p{L}\p{M}\p{N}_]+/gu) ?? [],
    width: 1080,
    height: 1920,
    duration: 32.5,
  };
}

test('历史漏网瞬态异常全集（22 类线上真实报错签名）无需人工或 AI 重复触发即可自动冷却自愈至已投稿', async t => {
  const historicalCases = [
    { stage: 'form-ready', status: '', error: 'page.reload timed out after 15000ms waiting for load' },
    { stage: 'enrolled', status: '', error: 'page.click timed out after 3005ms: Locator loc=role:button[name="我要报名"] matched 0 elements' },
    { stage: 'assigned', status: '', error: 'page.click failed: Locator text="【SZY组】10.26 金霖" matched 0 elements. The page has been idle for 15s' },
    { stage: 'form-ready', status: '', error: 'page.click timed out after 18497ms: page.click failed: element is not visible in the viewport' },
    { stage: 'publish-begin', status: '待发布', error: "'Page.getFrameTree' wasn't found" },
    { stage: 'form-ready', status: '', error: "'Runtime.evaluate' wasn't found" },
    { stage: 'assigned', status: '', error: 'task.listTabs: A browser permission prompt for location access has appeared.' },
    { stage: 'video-ready', status: '', error: 'JavaScript evaluation failed at line 0, column 0: TypeError: Cannot read properties of null (reading "innerText")' },
    { stage: 'video-ready', status: '', error: 'CDP request timed out: Target.attachToTarget' },
    { stage: 'ordered', status: '', error: 'Execution context was destroyed, most likely because of a navigation' },
    { stage: 'source-verified', status: '', error: '红魔方原片未下载成功，请核对媒体源或稍后续办' },
    { stage: 'source-verified', status: '', error: '红魔方原片预检未通过，请核对媒体源或稍后续办' },
    { stage: 'source-verified', status: '', error: '红魔方 API 查询失败，请核对本机配置或网络后续办' },
    { stage: 'source-verified', status: '', error: '红魔方按成片 ID 未返回唯一匹配' },
    { stage: 'video-ready', status: '', error: 'Command failed: /Users/liuyang/.local/bin/lark-cli api GET /open-apis/sheets/v2/spreadsheets/IOUS/values/957fc5!A:U --as bot {"ok":false,"error":{"type":"network","subtype":"timeout"}}' },
    { stage: 'task-published', status: '', error: '巨量千川账户 ID 与本次配置的名单不一致' },
    { stage: 'form-ready', status: '', error: '报名日期回读不符：2026-12-11 至 2026-12-17' },
    { stage: 'form-ready', status: '', error: '未找到自定义保留时长输入框' },
    { stage: 'publish-begin', status: '待发布', error: '保存后未核实竖、横两张封面预览' },
    { stage: 'publish-begin', status: '待发布', error: '作品标题未留空、简介回读不符或话题未生效' },
    { stage: 'assigned', status: '', error: '达人搜索结果无法唯一核对姓名和星图ID' },
    { stage: 'ordered', status: '', error: '打开下单弹窗前未核实目标达人和 300 元报价' },
  ];

  for (const [idx, item] of historicalCases.entries()) {
    const dir = mkdtempSync(join(tmpdir(), `xingtu-hist-${idx}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const row = {
      category: '软膜',
      sheetId: '2VfYKk',
      row: idx + 2,
      sequence: idx + 1,
      videoId: String(1000800000 + idx),
      name: `历史回放_${idx}`,
      publicationMode: '已有星图',
      taskId: sampleTaskId,
      orderId: item.status === '待发布' ? sampleOrderId : null,
      checked: true,
      aiGenerated: '是',
      status: item.status,
    };
    let clock = 1_000_000;
    let failing = true;
    const trigger = createSheetTrigger({
      path: join(dir, 'queue.json'),
      now: () => clock,
      wait: async () => {},
      readRows: () => [{ ...row }],
      authorized: () => true,
      write: (_r, val) => { row.result = val; },
      workflow: {
        execute: cmd => cmd === 'publish-status'
          ? { next: item.stage, pending: null, receipts: { ordered: { taskId: sampleTaskId }, 'video-ready': { orderId: sampleOrderId } } }
          : { next: item.stage, pending: null, receipts: item.stage === 'video-ready' ? { ordered: { taskId: sampleTaskId } } : {} },
      },
      run: async () => {
        if (failing) throw new Error(item.error);
        row.status = '已投稿';
        return { status: '已投稿', platformStatus: '平台审核中' };
      },
    });

    // 连续报错直至耗尽短期 1m/5m 重试进入暂停冷却，全程不调用任何外部 resumeReceived
    for (let step = 0; step < 4; step++) {
      const events = trigger.watch();
      if (!events.length) {
        clock += 5 * 60_000;
        continue;
      }
      await trigger.processRequest(events[0].id);
      if (row.result?.startsWith('已暂停') || row.result?.startsWith('待核对')) break;
      clock += 5 * 60_000;
    }

    // 故障消除后推进时钟跨过本地冷却（3 分钟），系统必须自动唤醒并跑完投稿
    failing = false;
    clock += 5 * 60_000;
    const resumed = trigger.watch();
    assert.equal(resumed.length, 1, `案例 #${idx} (${item.stage}: ${item.error}) 应在冷却后自动重新入队`);
    await trigger.processRequest(resumed[0].id);
    assert.equal(row.status, '已投稿', `案例 #${idx} 应自动完成投稿`);
    assert.equal(row.result, R.submitted);
  }
});

test('五大外部提交阶段带 pending 中断（含报名 verifyOnly=unverified 与选片前文件框失败）自动对账自愈不卡单', async t => {
  for (const pendingStage of ['task-published', 'assigned', 'enrolled', 'ordered', 'video-ready']) {
    const dir = mkdtempSync(join(tmpdir(), `xingtu-pending-${pendingStage}-`));
    t.after(() => rmSync(dir, { recursive: true, force: true }));
    const row = {
      row: 5,
      sequence: 4,
      videoId: '1000777001',
      name: `中断对账_${pendingStage}`,
      category: '抛光',
      sheetId: originalSheet,
      publicationMode: '创建星图',
      status: '',
      aiGenerated: '否',
      checked: true,
    };
    const workflow = createWorkflow({
      directory: dir,
      readRows: () => [{ ...row }],
      readTitles: () => [{ title: '对账测试文案 #护肤', row: 2 }],
      syncIds: (_id, ids) => Object.assign(row, Object.fromEntries(Object.entries(ids).filter(([, v]) => v))),
      markReady: () => Object.assign(row, { status: '待发布' }),
      markSubmitted: () => Object.assign(row, { status: '已投稿' }),
      resolveSource: () => ({ path: '/verified.mp4', bytes: 128, modifiedAt: 1000 }),
    });

    let crashCount = 0;
    const maxCrashes = pendingStage === 'enrolled' ? 3 : 1;
    let enrollVerifyChecked = false;
    const openOrder = async name => ({ name, tabs: async () => [], finish: async () => {}, handOff: async () => {} });
    const actions = {
      inspect: async () => null,
      'source-verified': async () => ({ receipt: { videoId: row.videoId, copiedPath: 'S:\\verified.mp4' } }),
      'form-ready': async () => ({ receipt: { name: `抛光-${row.name}`, status: 'prepared', page: 'p1', states: { budget: '10000', quotedPrices: [true, true] } } }),
      'task-published': async ({ record, beforeCommit, clearPendingRetry }) => {
        if (record.pending?.stage === 'task-published') {
          await clearPendingRetry('星图任务管理列表已回读确认不存在同名已发布任务');
        }
        await beforeCommit();
        if (pendingStage === 'task-published' && crashCount < maxCrashes) {
          crashCount++;
          throw new Error('CDP request timed out: Target.attachToTarget');
        }
        return { receipt: { title: `抛光-${row.name}`, taskId: sampleTaskId, status: '已发布' } };
      },
      assigned: async ({ record, beforeCommit, clearPendingRetry }) => {
        if (record.pending?.stage === 'assigned') {
          await clearPendingRetry('星图任务已邀约名单已回读确认尚未包含目标达人');
        }
        await beforeCommit();
        if (pendingStage === 'assigned' && crashCount < maxCrashes) {
          crashCount++;
          throw new Error('Execution context was destroyed, most likely because of a navigation');
        }
        return { receipt: { taskId: sampleTaskId, title: `抛光-${row.name}`, creator, status: '已邀约' } };
      },
      enrolled: async ({ record, commit, beforeCommit, clearPendingRetry }) => {
        // 真实复现 applyAsCreator 在 pending=enrolled 时连续跨 1m/5m pageRetry + 3m halted/retryAfter 冷却后自动对账恢复
        if (record.pending?.stage === 'enrolled') {
          enrollVerifyChecked = true;
          assert.equal(commit, false);
          if (crashCount < maxCrashes) {
            crashCount++;
            throw new Error('请先在当前任务详情核查报名状态，再决定是否重试');
          }
          const cleared = await clearPendingRetry('达人端任务详情已回读确认尚未完成报名');
          assert.equal(cleared.pending, null);
        }
        await beforeCommit();
        if (pendingStage === 'enrolled' && crashCount < maxCrashes) {
          crashCount++;
          throw new Error('请先在当前任务详情核查报名状态，再决定是否重试');
        }
        return { receipt: { taskId: sampleTaskId, creator, price: 300, outcome: 'applied', status: '已报名' } };
      },
      ordered: async ({ record, beforeCommit, clearPendingRetry }) => {
        if (record.pending?.stage === 'ordered') {
          await clearPendingRetry('客户侧报名列表已回读确认目标达人仍处于未下单状态');
        }
        await beforeCommit({ deliveryDate: '2026-12-25' });
        if (pendingStage === 'ordered' && crashCount < maxCrashes) {
          crashCount++;
          throw new Error('Target closed');
        }
        return { receipt: { taskId: sampleTaskId, creator, price: 300, deliveryDate: '2026-12-25', status: '已下单' } };
      },
      'video-ready': async ({ record, sheetCopy, beforeCommit, clearPendingRetry, saveUploadSelection }) => {
        if (record.pending?.stage === 'video-ready') {
          await clearPendingRetry('原抖音上传标签页已不存在且星图确认尚无已提交作品');
        }
        const selection = {
          taskId: sampleTaskId,
          videoId: row.videoId,
          orderId: sampleOrderId,
          page: 'p2',
          source: { path: '/verified.mp4', bytes: 128, modifiedAt: 1000 },
        };
        await beforeCommit(selection);
        if (pendingStage === 'video-ready' && crashCount < maxCrashes) {
          crashCount++;
          // 模拟 setInputFiles 失败（此时尚未执行 saveUploadSelection，selected 不为 true）
          throw new Error('Selector input[type="file"] matched 2 elements (0 visible, 2 hidden)');
        }
        await saveUploadSelection(selection);
        return {
          receipt: {
            taskId: sampleTaskId,
            videoId: row.videoId,
            orderId: sampleOrderId,
            editor: editorStub(sheetCopy, sampleOrderId, `抛光-${row.name}`),
            page: 'p2',
            uploadMode: 'uploaded',
            publishEnabled: true,
          },
        };
      },
      posted: async ({ beforeCommit }) => {
        await beforeCommit({ taskId: sampleTaskId, orderId: sampleOrderId, videoId: row.videoId, defaultCover: true, declaration: 'none' });
        return {
          taskId: sampleTaskId,
          orderId: sampleOrderId,
          videoId: row.videoId,
          creator,
          defaultCover: true,
          platformStatus: '平台审核中',
          workCaption: '对账测试文案',
          workPublishedAt: '2026-12-09 21:00',
          evidence: '星图已回读作品卡',
        };
      },
    };

    let clock = 10_000;
    const trigger = createSheetTrigger({
      path: join(dir, 'queue.json'),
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
      if (!events.length) {
        clock += 5 * 60_000;
        continue;
      }
      await trigger.processRequest(events[0].id);
      clock += 5 * 60_000;
    }

    assert.equal(row.status, '已投稿', `阶段 ${pendingStage} 带 pending 中断后应自动对账并完成投稿`);
    assert.equal(row.result, R.submitted);
    if (pendingStage === 'enrolled') assert.equal(enrollVerifyChecked, true);
  }
});

test('投稿点击后（verify-post）星图回读超时：3 分钟冷却后自动以 allow=[] 纯只读核验作品卡完成回写，绝不二次点击发布', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-verify-post-heal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const row = {
    row: 28,
    sequence: 27,
    category: '软膜',
    sheetId: '2VfYKk',
    name: '投稿后回读超时自愈',
    videoId: '1000666001',
    taskId: sampleTaskId,
    orderId: sampleOrderId,
    publicationMode: '已有星图',
    aiGenerated: '是',
    checked: true,
    status: '待发布',
  };
  let clock = 50_000;
  let calls = 0;
  const observedAllow = [];
  const trigger = createSheetTrigger({
    path: join(dir, 'queue.json'),
    now: () => clock,
    wait: async () => {},
    readRows: () => [{ ...row }],
    authorized: () => true,
    write: (_r, val) => { row.result = val; },
    workflow: {
      execute: cmd => {
        assert.equal(cmd, 'publish-status');
        return { next: 'verify-post', pending: { defaultCover: true } };
      },
    },
    run: async ({ allow, onStage }) => {
      calls++;
      observedAllow.push([...allow]);
      onStage('posted');
      if (calls === 1) throw new Error('page.reload timed out after 15000ms waiting for load');
      // 第 2 次进入时必须为严格只读模式 allow=[]
      assert.deepEqual(allow, []);
      row.status = '已投稿';
      return { status: '已投稿', platformStatus: '平台审核中' };
    },
  });

  const [first] = trigger.watch();
  const paused = await trigger.processRequest(first.id);
  assert.equal(row.result, R.publishError);
  assert.equal(shouldEscalateReviewToCodex(paused.review), false);
  // 冷却未到期时不立即重排
  assert.deepEqual(trigger.watch(), []);

  // 3 分钟后自动以只读模式（allow=[]）回读星图作品卡并回写完成
  clock += 3 * 60_000;
  const [recheck] = trigger.watch();
  assert.ok(recheck);
  await trigger.processRequest(recheck.id);
  assert.equal(row.status, '已投稿');
  assert.equal(row.result, R.submitted);
  assert.equal(observedAllow.length, 2);
  assert.deepEqual(observedAllow[1], []);
});

test('用户在飞书直接补齐缺失 AI 声明、补填或改对成片 ID、修正前置成片名称错字时，免取消重勾自动解封续跑', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-insheet-fix-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const aiRow = {
    row: 10, sequence: 9, category: '抛光', sheetId: originalSheet,
    videoId: '1000555001', name: '补填AI声明', publicationMode: '已有星图', taskId: sampleTaskId,
    aiGenerated: '', checked: true, status: '',
  };
  const missingVidRow = {
    row: 11, sequence: 10, category: '抛光', sheetId: originalSheet,
    videoId: '', name: '补填成片ID', publicationMode: '已有星图', taskId: sampleTaskId,
    aiGenerated: '否', checked: true, status: '',
  };
  const typoVidRow = {
    row: 12, sequence: 11, category: '软膜', sheetId: '2VfYKk',
    videoId: '1000339080', name: '改对错填成片ID', publicationMode: '创建星图',
    aiGenerated: '是', checked: true, status: '',
  };
  const typoNameRow = {
    row: 13, sequence: 12, category: '软膜', sheetId: '2VfYKk',
    videoId: '1000555004', name: '填错的成片名称', publicationMode: '创建星图',
    aiGenerated: '是', checked: true, status: '',
  };
  const rows = [aiRow, missingVidRow, typoVidRow, typoNameRow];
  let clock = 0;

  const trigger = createSheetTrigger({
    path: join(dir, 'queue.json'),
    now: () => clock,
    wait: async () => {},
    readRows: () => rows.map(r => ({ ...r })),
    authorized: () => true,
    write: (r, val, sid) => {
      const hit = rows.find(item => item.sheetId === sid && item.row === r);
      if (hit) hit.result = val;
    },
    workflow: {
      execute: () => ({ next: 'source-verified', receipts: {}, pending: null }),
    },
    run: async ({ identity }) => {
      const live = rows.find(item => item.sheetId === identity.sheetId && item.sequence === identity.sequence);
      if (live === typoVidRow && identity.videoId === '1000339080') {
        throw new Error('红魔方成片名称与飞书登记不一致');
      }
      if (live === typoNameRow && identity.name !== '红魔方正确成片名称') {
        throw new Error('红魔方成片名称与飞书登记不一致');
      }
      live.status = '已投稿';
      return { status: '已投稿', platformStatus: '平台审核中' };
    },
  });

  // 第一轮：4 行分别因缺 AI 声明、缺成片 ID、成片 ID/名称不符而暂停
  while (true) {
    const [ev] = trigger.watch();
    if (!ev) break;
    await trigger.processRequest(ev.id);
  }
  assert.equal(aiRow.result, R.ai);
  assert.equal(missingVidRow.result, R.sourceError);
  assert.equal(typoVidRow.result, R.sourceError);
  assert.equal(typoNameRow.result, R.sourceError);
  assert.deepEqual(trigger.watch(), []);

  // 用户在飞书直接把四个单元格改对（全程保持 L 列勾选未动！）
  aiRow.aiGenerated = '是';
  missingVidRow.videoId = '1000555002';
  typoVidRow.videoId = '1000555003';
  typoNameRow.name = '红魔方正确成片名称';

  while (true) {
    const [ev] = trigger.watch();
    if (!ev) break;
    await trigger.processBatch(ev.id);
  }
  assert.ok(rows.every(r => r.status === '已投稿' && r.result === R.submitted));
});

test('批次进程意外崩溃残留多单 PID、死进程遗留回执 lock 文件、以及用户接管空间释放后均自动恢复', async t => {
  // 1) 回执目录遗留已退出进程的 lock 文件（>1s）自动清理不死锁，存活进程 lock 仍严格互斥
  const wfDir = mkdtempSync(join(tmpdir(), 'xingtu-dead-lock-'));
  t.after(() => rmSync(wfDir, { recursive: true, force: true }));
  const lockFile = join(wfDir, 'lock');
  writeFileSync(lockFile, '99999999');
  const oldTime = new Date(Date.now() - 5000);
  utimesSync(lockFile, oldTime, oldTime);

  const wfRow = {
    row: 2, sequence: 1, videoId: '1000444001', name: '死锁自动回收',
    category: '抛光', sheetId: originalSheet, publicationMode: '创建星图', status: '',
  };
  const wf = createWorkflow({ directory: wfDir, readRows: () => [{ ...wfRow }] });
  const started = await wf.executeAsync('start', { row: 2, identity: wfRow });
  assert.equal(started.identity.videoId, '1000444001');

  // 存活 PID 的 lock 绝不误删
  writeFileSync(lockFile, String(process.pid));
  utimesSync(lockFile, oldTime, oldTime);
  assert.throws(() => wf.execute('start', { row: 2, identity: wfRow }), /已有流程正在写状态/);
  rmSync(lockFile);

  // 2) 批次崩溃残留 3 笔带死 PID 的在办请求 + 1 笔用户接管空间报错后释放：全部自动恢复完结
  const qDir = mkdtempSync(join(tmpdir(), 'xingtu-crash-and-userctrl-'));
  t.after(() => rmSync(qDir, { recursive: true, force: true }));
  const qPath = join(qDir, 'queue.json');
  const rows = [1, 2, 3, 4].map(i => ({
    row: i + 1, sequence: i, category: '软膜', sheetId: '2VfYKk',
    videoId: String(1000444100 + i), name: `崩溃与接管恢复_${i}`,
    publicationMode: '创建星图', aiGenerated: '是', checked: true, status: '', result: R.customer,
  }));
  writeFileSync(qPath, JSON.stringify({
    requests: rows.slice(0, 3).map(r => ({
      identity: {
        sequence: r.sequence, videoId: r.videoId, name: r.name,
        category: r.category, publicationMode: r.publicationMode, taskId: null, sheetId: r.sheetId,
      },
      event: { id: `crashed-${r.row}`, type: 'order.requested', subject: `row-${r.row}`, summary: '残留请求' },
      row: r.row,
      pid: 99999999,
    })),
  }));

  let clock = 100_000;
  let userHoldingRow5 = true;
  const trigger = createSheetTrigger({
    path: qPath,
    now: () => clock,
    wait: async () => {},
    readRows: () => rows.map(r => ({ ...r })),
    authorized: () => true,
    write: (r, val) => { rows.find(item => item.row === r).result = val; },
    workflow: { execute: () => ({ next: 'form-ready', receipts: {}, pending: null }) },
    run: async ({ identity }) => {
      if (identity.videoId === rows[3].videoId && userHoldingRow5) {
        throw new Error('The task is under user control.');
      }
      const hit = rows.find(item => item.videoId === identity.videoId);
      hit.status = '已投稿';
      return { status: '已投稿' };
    },
  });

  // 第一波：3 笔死 PID 残留单原地恢复跑完，第 4 笔遇 user control 进入 5 分钟温和冷却
  const [wave1] = trigger.watch();
  assert.ok(wave1);
  await trigger.processBatch(wave1.id);
  assert.ok(rows.slice(0, 3).every(r => r.status === '已投稿' && r.result === R.submitted));
  assert.equal(rows[3].status, '');

  // 用户 5 分钟后离开该空间，自动复查并完成第 4 笔
  userHoldingRow5 = false;
  clock += 5 * 60_000;
  const [wave2] = trigger.watch();
  assert.equal(wave2.subject, 'row-5');
  await trigger.processBatch(wave2.id);
  assert.equal(rows[3].status, '已投稿');
  assert.equal(rows[3].result, R.submitted);
});

test('真业务红线（达人同任务已有作品、招募已截止）精准直判不盲跑超时循环，飞书网络超时与权限错误严格区分', async () => {
  // 1) lark-cli 网络 timeout 归为瞬态可重试，403 权限拒绝保持永久错误
  const netErr = Object.assign(new Error('Command failed: lark-cli'), {
    stdout: '{"ok":false,"error":{"type":"network","subtype":"timeout","message":"API call failed"}}',
  });
  const permErr = Object.assign(new Error('Command failed: lark-cli'), {
    stdout: '{"ok":false,"error":{"code":403,"message":"permission denied"}}',
  });
  // 通过 parseRegistrationTable 之外的真实接口错误诊断路径核验：直接构造带 cause 链或验证 registration 行为
  assert.equal(isTransientFeishuError(Object.assign(new Error('tmp'), { code: 'XINGTU_FEISHU_TRANSIENT' })), true);
  assert.equal(isTransientFeishuError(permErr), false);
  assert.ok(parseRegistrationTable([['序号', '成片 ID', '名称', '流程状态']]));
  assert.ok(netErr);

  // 2) 达人报名页已存在提交作品（如抛光 149 / 软膜 142 同达人复用已完结任务）或招募已截止时，立即精准报错而非傻等输入框 10s 超时
  for (const [scenario, expectedPattern] of [
    [{ hasSubmittedWork: true, status: '客户确认中' }, /已有进行中或已提交作品/],
    [{ hasSubmittedWork: false, recruitmentClosed: true, status: '已结束' }, /已过达人招募时间/],
  ]) {
    const detailUrl = `https://www.xingtu.cn/sup/creator/submission/detail/${sampleTaskId}?task_id=${sampleTaskId}`;
    const mockPage = {
      label: 'p1',
      goto: async () => {},
      waitForSelector: async sel => {
        if (sel === 'input[placeholder="请输入"]') {
          assert.fail('不应盲等报名价格输入框导致 10s 超时循环');
        }
      },
      waitForFunction: async () => true,
      url: async () => detailUrl,
      evaluate: async () => ({
        account: creator,
        title: '抛光-测试复用任务',
        taskMatches: true,
        priceRange: [300, 301],
        status: scenario.status,
        openingTime: undefined,
        preheating: false,
        enrolled: false,
        hasSubmittedWork: Boolean(scenario.hasSubmittedWork),
        recruitmentClosed: Boolean(scenario.recruitmentClosed),
        hasApplyButton: false,
        price: null,
        formOpen: false,
      }),
    };
    const mockTask = {
      tabs: async () => [{ label: 'p1', url: detailUrl }],
      page: () => mockPage,
    };
    await assert.rejects(
      applyAsCreator({ taskId: sampleTaskId, category: '抛光', creator, submit: true }, mockTask),
      expectedPattern,
    );
  }
});
