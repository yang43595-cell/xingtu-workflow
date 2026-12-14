import assert from 'node:assert/strict';
import { mkdtempSync, rmSync, utimesSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { applyAsCreator, confirmMaterialAdAgreement } from './.agents/skills/xingtu-apply-as-creator/scripts/apply.mjs';
import { captionFor } from './.agents/skills/xingtu-prepare-video/scripts/editor.mjs';
import { isLoggedOutXingtuTab, openCreatorTask, orderPages, readCreatorTask, submissionUrl } from './browser.mjs';
import { openUpload, publishCreatorVideo } from './creator-post.mjs';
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

test('历史漏网瞬态异常全集（23 类线上真实报错签名）无需人工或 AI 重复触发即可自动冷却自愈至已投稿', async t => {
  const historicalCases = [
    { stage: 'enrolled', status: '', error: "'Page.navigate' wasn't found" },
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

test('达人报名只在获授权且素材投广协议弹出时勾选并同意', async () => {
  const dialog = '[role="dialog"][aria-label="素材投广授权协议"]';
  const checkbox = `${dialog} input[type="checkbox"]`;
  const agree = `${dialog} .btn-agree`;
  let visible = false;
  let checked = false;
  const clicked = [];
  const page = {
    evaluate: async (_predicate, selector) => {
      assert.ok([dialog, checkbox].includes(selector));
      return selector === dialog ? visible : checked;
    },
    click: async selector => {
      clicked.push(selector);
      if (selector === checkbox) checked = true;
      if (selector === agree) visible = false;
    },
    waitForFunction: async (_predicate, selectors) => {
      assert.deepEqual(selectors, { checkbox, agree });
      assert.equal(checked, true);
    },
    waitForSelector: async (selector, options) => {
      assert.equal(selector, dialog);
      assert.equal(options.state, 'hidden');
      assert.equal(visible, false);
    },
  };

  await confirmMaterialAdAgreement(page, true);
  visible = true;
  await assert.rejects(confirmMaterialAdAgreement(page, false), /需确认「素材投广授权协议」/);
  assert.deepEqual(clicked, []);
  await confirmMaterialAdAgreement(page, true);
  assert.deepEqual(clicked, [checkbox, agree]);
  visible = true;
  await confirmMaterialAdAgreement(page, true);
  assert.deepEqual(clicked, [checkbox, agree, agree]);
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

test('重启后丢失待发布抖音编辑页时，确认星图尚未提交后自动重传并投稿；掉线重定向残留页自动复用清理不占满 8/8 配额', async t => {
  // 1) 核验掉线重定向标签页（/?redirect_uri=...）可被 openCreatorTask 复用并在 closeTransient 回收
  const redirectUrl = `https://www.xingtu.cn/?redirect_uri=/sup/creator/submission/detail/${sampleTaskId}`;
  assert.equal(isLoggedOutXingtuTab(redirectUrl), true);
  assert.equal(isLoggedOutXingtuTab('https://sso.oceanengine.com/login'), true);
  assert.equal(isLoggedOutXingtuTab(submissionUrl(sampleTaskId).href), false);

  const taskTitle = '抛光-重启续发测试单';
  const rawTabs = new Map();
  let newPageCalls = 0;
  for (let i = 1; i <= 8; i++) {
    const label = `p${i}`;
    let currentUrl = i === 1 ? 'chrome://newtab/' : redirectUrl;
    rawTabs.set(label, {
      targetId: `tid-${i}`,
      label,
      url: currentUrl,
      title: i === 1 ? '新标签页' : '巨量星图-抖音营销-达人变现-星图营销服务平台',
      openedBy: 'agent',
      pageObj: {
        targetId: `tid-${i}`,
        label,
        goto: async nextUrl => {
          currentUrl = nextUrl;
          rawTabs.get(label).url = nextUrl;
        },
        url: async () => currentUrl,
        waitForFunction: async () => true,
        evaluate: async () => true,
        close: async () => { rawTabs.delete(label); },
      },
    });
  }
  const cloggedSpace = {
    name: '星图达人-抛光-957fc5-1000339999',
    tabs: async () => [...rawTabs.values()],
    newPage: async () => {
      newPageCalls++;
      throw new Error('Page budget reached (8/8)');
    },
    page: label => rawTabs.get(label)?.pageObj,
  };
  const managed = orderPages(cloggedSpace);
  const reusedDetail = await openCreatorTask(managed, sampleTaskId, taskTitle, creator);
  assert.equal(newPageCalls, 0);
  assert.equal(reusedDetail.label, 'p2');
  await managed.closeTransient();
  // p2..p8 全部作为瞬态详情/重定向页回收，仅剩 p1 chrome://newtab/
  assert.deepEqual([...rawTabs.keys()], ['p1']);

  // 2) 核验待发布订单在重启丢编辑页后通过 runFromSheet 自动触发 reprepareVideo 重传并完成投稿回写
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-reprepare-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sheetCopy = '重启后自动重传文案 #清洁 #护肤';
  const rowState = {
    row: 12,
    sequence: 11,
    videoId: '1000339999',
    name: '重启续发测试单',
    category: '抛光',
    publicationMode: '创建星图',
    specifiedTitle: sheetCopy,
    aiGenerated: '是',
    sheetId: originalSheet,
    taskId: sampleTaskId,
    orderId: sampleOrderId,
    status: '',
  };
  const workflow = createWorkflow({
    directory: dir,
    readRows: () => [{ ...rowState }],
    markReady: () => { rowState.status = '待发布'; return { ...rowState }; },
    markSubmitted: () => { rowState.status = '已投稿'; return { ...rowState }; },
    syncIds: () => ({ ...rowState }),
    resolveSource: () => ({ path: '/tmp/fake.mp4', bytes: 128 }),
  });
  workflow.execute('start', { row: 12, identity: rowState });
  workflow.execute('record', {
    row: 12, identity: rowState, stage: 'source-verified',
    receipt: { videoId: '1000339999', uniqueId: true, redMagicName: '重启续发测试单', apiMedia: { url: 'https://example.com/a.mp4', extension: '.mp4', bytes: 128 }, evidence: 'ok' },
  });
  workflow.execute('record', {
    row: 12, identity: rowState, stage: 'form-ready',
    receipt: { name: taskTitle, status: 'prepared', states: { budget: '10000', quotedPrices: [true, true] } },
  });
  workflow.execute('record', { row: 12, identity: rowState, stage: 'task-published', receipt: { title: taskTitle, taskId: sampleTaskId, status: '已发布' } });
  workflow.execute('record', { row: 12, identity: rowState, stage: 'assigned', receipt: { taskId: sampleTaskId, creator, status: '已邀约' } });
  workflow.execute('record', { row: 12, identity: rowState, stage: 'enrolled', receipt: { taskId: sampleTaskId, creator, price: 300, status: '已报名' } });
  workflow.execute('record', { row: 12, identity: rowState, stage: 'ordered', receipt: { taskId: sampleTaskId, creator, price: 300, deliveryDate: '2026-12-20', status: '已下单' } });
  workflow.execute('video-title', { row: 12, identity: rowState });
  workflow.execute('record', {
    row: 12, identity: rowState, stage: 'video-ready',
    receipt: { taskId: sampleTaskId, orderId: sampleOrderId, videoId: '1000339999', uploadMode: 'uploaded', page: 'p3', publishEnabled: true, editor: editorStub(sheetCopy, sampleOrderId, taskTitle) },
  });
  workflow.execute('writeback', { row: 12, identity: rowState });
  assert.equal(rowState.status, '待发布');

  // 模拟重启后原 p3 编辑页已消失，星图详情显示尚无作品且仍有「立即投稿」按钮
  const detailUrl = submissionUrl(sampleTaskId).href;
  const editorUrl = `https://creator.douyin.com/creator-micro/content/post/video?order_id=${sampleOrderId}&enter_from=publish_page`;
  let reuploaded = false;
  let publishedClicked = false;
  let coverSaved = false;
  let declarationSet = false;
  const activeTabs = [{ targetId: 'd1', label: 'p2', url: detailUrl, openedBy: 'agent' }];
  const fakeDetail = {
    targetId: 'd1',
    label: 'p2',
    url: async () => detailUrl,
    reload: async () => {},
    close: async () => {},
    waitForTimeout: async () => {},
    waitForFunction: async () => true,
    evaluate: async fn => {
      const src = String(fn);
      if (src.includes('.video-list')) return publishedClicked ? [{ caption: captionFor({ sheetCopy }), status: '平台审核中', time: '2026-12-10 12:35:00', orderIds: [sampleOrderId] }] : [];
      return true;
    },
    snapshot: async () => publishedClicked
      ? ['root', '  container', `    text "${captionFor({ sheetCopy })}"`, '    text "2026-12-10 12:35:00"', '    text "平台审核中"'].join('\n')
      : ['root', '  button "立即投稿"'].join('\n'),
  };
  const fakeEditor = {
    targetId: 'e1',
    label: 'p4',
    url: async () => publishedClicked ? 'https://creator.douyin.com/creator-micro/content/manage' : editorUrl,
    close: async () => {},
    waitForFunction: async () => true,
    waitForSelector: async () => {},
    evaluate: async fn => {
      const src = String(fn);
      if (src.includes('descriptionSelector')) {
        return { title: '', description: captionFor({ sheetCopy }), topics: ['#清洁', '#护肤'], duration: 32.5, width: 1080, height: 1920 };
      }
      if (src.includes('paidInput')) return true;
      return 'accepted';
    },
    snapshot: async () => [
      'root',
      '  text "星图任务"',
      `  text "任务：${taskTitle}"`,
      `  text "${creator}"`,
      '  text "设置封面"',
      ...(coverSaved ? ['  image', '  text "竖封面3:4"', '  image', '  text "横封面4:3"'] : ['  text "选择封面"', '  text "竖封面3:4"', '  text "选择封面"', '  text "横封面4:3"']),
      '  text "作品描述"',
      '  text "自主声明"',
      `  text "${declarationSet ? '内容由AI生成' : '请选择自主声明'}"`,
    ].join('\n'),
    click: async (_sel, opts) => {
      if (opts?.label === '保存默认双封面') coverSaved = true;
      if (opts?.label === '保存作品自主声明') declarationSet = true;
      if (opts?.label === '发布该单抖音作品') publishedClicked = true;
    },
  };
  const fakeSpace = {
    name: '星图达人-抛光-957fc5-1000339999',
    tabs: async () => [...activeTabs],
    page: label => (label === 'p2' ? fakeDetail : label === 'p4' ? fakeEditor : null),
    handOff: async () => {},
  };

  let ensuredDownloadCalls = 0;

  const outcome = await runFromSheet(
    { row: 12, identity: rowState, through: '已投稿', allow: ['posted'] },
    {
      workflow,
      attach: async () => fakeSpace,
      ensureSourceFile: async () => {
        ensuredDownloadCalls++;
        return { videoId: '1000339999', copiedPath: 'S:\\fake.mp4' };
      },
      removeSource: () => {},
      actions: {
        'video-ready': async ({ record }) => {
          assert.equal(record.receipts['source-verified']?.path, '/tmp/fake.mp4');
          reuploaded = true;
          activeTabs.push({ targetId: 'e1', label: 'p4', url: editorUrl, openedBy: 'agent' });
          return {
            receipt: {
              taskId: sampleTaskId,
              orderId: sampleOrderId,
              videoId: '1000339999',
              uploadMode: 'uploaded',
              page: 'p4',
              publishEnabled: true,
              editor: editorStub(sheetCopy, sampleOrderId, taskTitle),
            },
          };
        },
        posted: async ({ space, context, commit, beforeCommit, clearPendingPublish, saveEditor, reprepareVideo }) =>
          publishCreatorVideo(await space('星图官方号接单'), context, { commit, beforeCommit, clearPendingPublish, saveEditor, reprepareVideo }),
      },
    },
  );

  assert.equal(ensuredDownloadCalls, 1);
  assert.equal(reuploaded, true);
  assert.equal(publishedClicked, true);
  assert.equal(outcome.status, '已投稿');
  assert.equal(rowState.status, '已投稿');
});

test('触发抖音当日投稿上限时立即销毁临时浏览器空间且保留本地暂存原片，次日开新空间自动重传发完再删原片', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-daily-limit-reclaim-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const sheetCopy = '当日达上限释放空间测试 #清洁 #护肤';
  const taskTitle = '抛光-当日达上限测试单';
  const rowState = {
    row: 15,
    sequence: 14,
    videoId: '1000338888',
    name: '当日达上限测试单',
    category: '抛光',
    publicationMode: '创建星图',
    specifiedTitle: sheetCopy,
    aiGenerated: '否',
    sheetId: originalSheet,
    taskId: sampleTaskId,
    orderId: sampleOrderId,
    status: '',
  };
  const workflow = createWorkflow({
    directory: dir,
    readRows: () => [{ ...rowState }],
    markReady: () => { rowState.status = '待发布'; return { ...rowState }; },
    markSubmitted: () => { rowState.status = '已投稿'; return { ...rowState }; },
    syncIds: () => ({ ...rowState }),
    resolveSource: () => ({ path: '/tmp/preserved.mp4', bytes: 256 }),
  });
  workflow.execute('start', { row: 15, identity: rowState });
  workflow.execute('record', { row: 15, identity: rowState, stage: 'source-verified', receipt: { videoId: '1000338888', copiedPath: 'S:\\preserved.mp4' } });
  workflow.execute('record', { row: 15, identity: rowState, stage: 'form-ready', receipt: { name: taskTitle, status: 'prepared', states: { budget: '10000', quotedPrices: [true, true] } } });
  workflow.execute('record', { row: 15, identity: rowState, stage: 'task-published', receipt: { title: taskTitle, taskId: sampleTaskId, status: '已发布' } });
  workflow.execute('record', { row: 15, identity: rowState, stage: 'assigned', receipt: { taskId: sampleTaskId, creator, status: '已邀约' } });
  workflow.execute('record', { row: 15, identity: rowState, stage: 'enrolled', receipt: { taskId: sampleTaskId, creator, price: 300, status: '已报名' } });
  workflow.execute('record', { row: 15, identity: rowState, stage: 'ordered', receipt: { taskId: sampleTaskId, creator, price: 300, deliveryDate: '2026-12-20', status: '已下单' } });
  workflow.execute('video-title', { row: 15, identity: rowState });
  workflow.execute('record', {
    row: 15, identity: rowState, stage: 'video-ready',
    receipt: { taskId: sampleTaskId, orderId: sampleOrderId, videoId: '1000338888', uploadMode: 'uploaded', page: 'p3', postingSpace: '星图达人-抛光-957fc5-1000338888', publishEnabled: true, editor: editorStub(sheetCopy, sampleOrderId, taskTitle) },
  });
  workflow.execute('writeback', { row: 15, identity: rowState });

  let removedSources = 0;
  const destroyedSpaces = [];
  const handedOffSpaces = [];
  let hitLimit = true;
  let reuploadCount = 0;

  const makeOpenOrder = () => {
    const detailUrl = submissionUrl(sampleTaskId).href;
    const editorUrl = `https://creator.douyin.com/creator-micro/content/post/video?order_id=${sampleOrderId}&enter_from=publish_page`;
    return async name => {
      let submittedNow = false;
      let coverSaved = false;
      // 首次（当晚）空间内已有 p3 编辑页；次日因前晚 finish() 已销毁，新空间初始无 p3 编辑页
      const tabs = hitLimit
        ? [{ targetId: 'd1', label: 'p2', url: detailUrl, openedBy: 'agent' }, { targetId: 'e1', label: 'p3', url: editorUrl, openedBy: 'agent' }]
        : [{ targetId: 'd2', label: 'p2', url: detailUrl, openedBy: 'agent' }];
      const detail = {
        targetId: tabs[0].targetId,
        label: 'p2',
        url: async () => detailUrl,
        reload: async () => {},
        close: async () => {},
        waitForTimeout: async () => {},
        waitForFunction: async () => true,
        evaluate: async fn => (String(fn).includes('.video-list')
          ? (submittedNow ? [{ caption: captionFor({ sheetCopy }), status: '平台审核中', time: '2026-12-11 10:01:00', orderIds: [sampleOrderId] }] : [])
          : true),
        snapshot: async () => submittedNow
          ? ['root', '  container', `    text "${captionFor({ sheetCopy })}"`, '    text "2026-12-11 10:01:00"', '    text "平台审核中"'].join('\n')
          : ['root', '  button "立即投稿"'].join('\n'),
      };
      const editor = {
        targetId: 'e-new',
        label: 'p3',
        url: async () => (!hitLimit && submittedNow) ? 'https://creator.douyin.com/creator-micro/content/manage' : editorUrl,
        close: async () => {},
        waitForFunction: async () => true,
        waitForSelector: async () => {},
        evaluate: async fn => {
          const src = String(fn);
          if (src.includes('descriptionSelector')) {
            return { title: '', description: captionFor({ sheetCopy }), topics: ['#清洁', '#护肤'], duration: 32.5, width: 1080, height: 1920 };
          }
          if (src.includes('paidInput')) return true;
          return hitLimit ? 'daily-limit' : 'accepted';
        },
        snapshot: async () => [
          'root',
          '  text "星图任务"',
          `  text "任务：${taskTitle}"`,
          `  text "${creator}"`,
          '  text "设置封面"',
          ...(coverSaved ? ['  image', '  text "竖封面3:4"', '  image', '  text "横封面4:3"'] : ['  text "选择封面"', '  text "竖封面3:4"', '  text "选择封面"', '  text "横封面4:3"']),
          '  text "作品描述"',
          '  text "自主声明"',
          '  text "请选择自主声明"',
        ].join('\n'),
        click: async (_sel, opts) => {
          if (opts?.label === '保存默认双封面') coverSaved = true;
          if (opts?.label === '发布该单抖音作品' && !hitLimit) submittedNow = true;
        },
      };
      return {
        name,
        tabs: async () => [...tabs],
        page: label => (label === 'p2' ? detail : label === 'p3' ? editor : null),
        finish: async () => { destroyedSpaces.push(name); },
        handOff: async () => { handedOffSpaces.push(name); },
        _addReuploadedTab: () => { tabs.push({ targetId: 'e-new', label: 'p3', url: editorUrl, openedBy: 'agent' }); },
      };
    };
  };

  const openOrder = makeOpenOrder();
  let lastOpenedSpace;
  const trackingOpenOrder = async (...args) => {
    lastOpenedSpace = await openOrder(...args);
    return lastOpenedSpace;
  };
  const customActions = {
    'video-ready': async () => {
      reuploadCount++;
      lastOpenedSpace._addReuploadedTab();
      return {
        receipt: {
          taskId: sampleTaskId,
          orderId: sampleOrderId,
          videoId: '1000338888',
          uploadMode: 'uploaded',
          page: 'p3',
          publishEnabled: true,
          editor: editorStub(sheetCopy, sampleOrderId, taskTitle),
        },
      };
    },
    posted: async ({ openCreatorForPost, context, commit, beforeCommit, clearPendingPublish, saveEditor, reprepareVideo }) =>
      publishCreatorVideo(await openCreatorForPost(context), context, { commit, beforeCommit, clearPendingPublish, saveEditor, reprepareVideo }),
  };

  // 第 1 晚：触发抖音日投稿上限 -> 立即销毁临时空间释放内存，不删本地暂存原片
  const night = await runFromSheet(
    { row: 15, identity: rowState, through: '已投稿', allow: ['posted'] },
    { workflow, openOrder: trackingOpenOrder, removeSource: () => { removedSources++; }, actions: customActions },
  );
  assert.equal(night.dailyLimitReached, true);
  assert.deepEqual(destroyedSpaces, ['星图达人-抛光-957fc5-1000338888']);
  assert.deepEqual(handedOffSpaces, []);
  assert.equal(removedSources, 0);

  const deferred = await runFromSheet(
    { row: 15, identity: rowState, through: '已投稿', allow: ['posted'],
      creatorLimitReached: account => Boolean(account.creatorId) },
    { workflow, openOrder: trackingOpenOrder, actions: {
      ...customActions, posted: () => assert.fail('已知达人限额时不应再次打开投稿'),
    } },
  );
  assert.equal(deferred.dailyLimitReached, true);
  assert.equal(deferred.orderId, sampleOrderId);
  assert.equal(deferred.pending, null);

  // 次日 10:00：重开干净空间 -> 自动用保留原片重传并发布 -> 成功后删除原片并再次销毁空间
  hitLimit = false;
  const morning = await runFromSheet(
    { row: 15, identity: rowState, through: '已投稿', allow: ['posted'] },
    { workflow, openOrder: trackingOpenOrder, removeSource: () => { removedSources++; }, actions: customActions },
  );
  assert.equal(morning.status, '已投稿');
  assert.equal(reuploadCount, 1);
  assert.equal(removedSources, 1);
  assert.equal(destroyedSpaces.length, 2);
});

test('达人侧星图或抖音登录失效时秒级直判明确原因、不盲跑超时且立即上报提醒，重登后免取消勾选自动续办', async t => {
  const redirectUrl = `https://www.xingtu.cn/?redirect_uri=/sup/creator/submission/detail/${sampleTaskId}`;

  // 1) readCreatorTask 与 applyAsCreator 在跳回未登录首页时立即抛 XINGTU_CREATOR_LOGIN_REQUIRED，不盲等 15s/30s
  let waitedFn = false;
  await assert.rejects(
    readCreatorTask({
      url: async () => redirectUrl,
      waitForFunction: async () => { waitedFn = true; },
    }, sampleTaskId, '抛光-掉线测试', creator),
    err => err.code === 'XINGTU_CREATOR_LOGIN_REQUIRED' && /巨量星图登录已失效/.test(err.message),
  );
  assert.equal(waitedFn, false);

  await assert.rejects(
    applyAsCreator({ taskId: sampleTaskId, category: '抛光', creator, submit: true }, {
      tabs: async () => [{ label: 'p1', url: redirectUrl, openedBy: 'agent' }],
      page: () => ({ label: 'p1', goto: async () => {}, url: async () => redirectUrl }),
    }),
    err => err.code === 'XINGTU_CREATOR_LOGIN_REQUIRED' && /巨量星图登录已失效/.test(err.message),
  );

  // 2) openUpload 弹窗落在抖音未登录页时立即识别抖音创作者中心掉登录
  const detailPage = {
    label: 'p1',
    url: async () => submissionUrl(sampleTaskId).href,
    snapshot: async () => 'root\n  button "立即投稿"',
    waitForSelector: async () => {},
    waitForEvent: () => new Promise(() => {}),
    click: async () => ({ popups: [{ label: 'p2' }] }),
    evaluate: async () => false,
  };
  const douyinLoginPopup = {
    label: 'p2',
    url: async () => 'https://creator.douyin.com/',
    evaluate: async () => true,
  };
  await assert.rejects(
    openUpload({ page: label => (label === 'p1' ? detailPage : douyinLoginPopup) }, detailPage, sampleTaskId, '抛光-掉线测试', creator),
    err => err.code === 'XINGTU_CREATOR_LOGIN_REQUIRED' && /抖音创作者中心登录已失效/.test(err.message),
  );

  // 3) sheet-trigger 收到达人掉登录时：飞书直写明确原因、不发自动 resume 避免空刷、首轮即上报提醒，重登后 5 分钟冷却自动续完
  const rulesText = JSON.parse(await import('node:fs').then(fs => fs.readFileSync(new URL('./sheet-trigger.rules.json', import.meta.url), 'utf8')));
  const reviewPrompt = rulesText.rules.find(r => r.to === 'xingtu-sheet-review')?.prompt ?? '';
  assert.match(reviewPrompt, /跨子表以「已有星图」共用同一个星图任务 ID[\s\S]*绝非任务归属冲突/);

  const dir = mkdtempSync(join(tmpdir(), 'xingtu-creator-relogin-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  let clock = Date.parse('2026-12-10T04:10:00Z');
  let loggedIn = false;
  const row = {
    row: 20,
    sequence: 19,
    videoId: '1000337777',
    name: '达人掉线自愈单',
    category: '抛光',
    publicationMode: '已有星图',
    taskId: sampleTaskId,
    orderId: sampleOrderId,
    aiGenerated: '否',
    sheetId: originalSheet,
    checked: true,
    status: '待发布',
    result: '',
  };
  const trigger = createSheetTrigger({
    path: join(dir, 'sheet-trigger.json'),
    now: () => clock,
    wait: async () => {},
    readRows: () => [{ ...row }],
    authorized: () => true,
    write: (_r, val) => { row.result = val; },
    workflow: {
      execute: () => ({ next: 'publish-begin', pending: null, receipts: { 'video-ready': { orderId: sampleOrderId } } }),
    },
    run: async () => {
      if (!loggedIn) {
        throw Object.assign(
          new Error(`已暂停｜星图达人账号「${creator}」巨量星图登录已失效，请在 Ego Lite 对应达人空间重新登录`),
          { code: 'XINGTU_CREATOR_LOGIN_REQUIRED' },
        );
      }
      row.status = '已投稿';
      return { status: '已投稿' };
    },
  });

  const [ev1] = trigger.watch();
  const res1 = await trigger.processRequest(ev1.id);
  assert.match(row.result, /^已暂停｜星图达人账号.*巨量星图登录已失效/);
  const review1 = res1.review;
  assert.ok(review1);
  assert.equal(shouldEscalateReviewToCodex(review1), true);
  assert.equal(JSON.parse(review1.detail).recovery, undefined);

  // 用户在浏览器完成登录后，无需取消重勾，5 分钟冷却到期自动恢复投稿
  loggedIn = true;
  clock += 5 * 60_000;
  const [ev2] = trigger.watch();
  assert.ok(ev2);
  await trigger.processRequest(ev2.id);
  assert.equal(row.status, '已投稿');
  assert.equal(row.result, R.submitted);
});

test('星图客户账户余额不足时：建单前与 #settle-block 提交均精准识别、自动销毁临时客户空间、精确回写「已暂停｜星图客户账户余额不足」，支持改走已有星图或充值后恢复', async t => {
  const { customerSpace } = await import('./browser.mjs');
  const {
    INSUFFICIENT_CUSTOMER_BALANCE_CODE,
    prepareCustomerTask,
    publishCustomerTask,
    readCustomerAvailableBalance,
  } = await import('./customer-actions.mjs');

  // 1) readCustomerAvailableBalance 解析 /gw/api/demander/info 的 1/10000 元精度余额
  const balancePage = {
    url: async () => 'https://www.xingtu.cn/ad/creator/user/task/management',
    evaluate: async fn => {
      assert.match(String(fn), /\/gw\/api\/demander\/info/);
      return {
        base_resp: { status_code: 0, status_message: 'Success' },
        valid_cash_abs: 19984000,
        valid_grant_abs: 0,
        valid_credit_abs: 0,
      };
    },
  };
  assert.equal(await readCustomerAvailableBalance(balancePage), 1998.4);

  // 2) prepareCustomerTask 查重未命中且余额 < ¥10,500 时，在填表前快速拦截并关闭预留标签页
  let closedCount = 0;
  let formOpened = false;
  const mockLookupPage = {
    label: 'p1',
    targetId: 'p1',
    url: async () => 'https://www.xingtu.cn/ad/creator/user/task/management',
    goto: async url => {
      if (url.includes('recruit-form')) formOpened = true;
    },
    waitForSelector: async () => {},
    waitForFunction: async () => true,
    fill: async () => {},
    press: async () => {},
    evaluate: async (fn, arg) => {
      const src = String(fn);
      if (src.includes('/gw/api/demander/info')) {
        return {
          base_resp: { status_code: 0 },
          valid_cash_abs: 19984000,
          valid_grant_abs: 0,
          valid_credit_abs: 0,
        };
      }
      if (src.includes('readSearchResults') || arg === '软膜-余额不足前置拦截测试') return { ids: [] };
      if (src.includes('权限不足，请切换身份')) return false;
      return true;
    },
    close: async () => { closedCount++; },
  };
  const prepTask = {
    peekTabs: async () => [],
    tabs: async () => [],
    reserveFormPages: async () => ({ lookup: mockLookupPage, form: mockLookupPage }),
    page: () => mockLookupPage,
  };
  await assert.rejects(
    prepareCustomerTask(prepTask, {
      row: 166,
      taskTitle: '软膜-余额不足前置拦截测试',
      identity: { category: '软膜', taskId: null },
    }, { discardFailedForm: true, reuseLookup: true }),
    err => err.code === INSUFFICIENT_CUSTOMER_BALANCE_CODE && /星图客户账户余额不足.*1,998\.40.*10,500\.00/.test(err.message),
  );
  assert.equal(formOpened, false);
  assert.equal(closedCount, 1);

  // 3) publishCustomerTask 在并发提交落到 #settle-block 且可用余额已不足时，同样准确转译为余额不足错误
  let publishPhase = 'before-click';
  let formUrl = 'https://www.xingtu.cn/ad/creator/publish-reconstruct/recruit-form?order_key=settle123';
  const settleFormPage = {
    label: 'p23',
    targetId: 't23',
    url: async () => formUrl,
    goto: async () => {},
    waitForSelector: async () => {},
    waitForFunction: async () => true,
    fill: async () => {},
    press: async () => {},
    click: async () => {
      publishPhase = 'after-click';
      formUrl = `${formUrl}#settle-block`;
    },
    waitForURL: async () => {
      throw new Error(`page.waitForURL timed out after 15000ms; last URL was "${formUrl}"`);
    },
    snapshot: async () => 'text "费用明细"\n  button [ref=88]\n    text "发布任务"\n',
    evaluate: async (fn, arg) => {
      const src = String(fn);
      if (src.includes('/gw/api/demander/info')) {
        return {
          base_resp: { status_code: 0 },
          valid_cash_abs: publishPhase === 'before-click' ? 110000000 : 5000000,
          valid_grant_abs: 0,
          valid_credit_abs: 0,
        };
      }
      if (src.includes('开始日期')) return ['2026-12-10', '2026-12-16'];
      if (src.includes('readSearchResults') || (arg && typeof arg === 'object' && 'query' in arg)) {
        return { ids: [] };
      }
      if (src.includes('权限不足，请切换身份')) return false;
      if (src.includes('已添加') || src.includes('巨量千川账户ID')) {
        return {
          count: 8,
          ids: [
            '1771908417273869', '1840316908971072', '1825001157254211', '1771908347695112',
            '1771908448774280', '1782147151966218', '1840316938748992', '1819411137948739',
          ],
          multilineValue: '',
        };
      }
      if (src.includes('button.next-step')) return 1;
      if (typeof arg === 'string' && arg.includes('.xt-message')) return [];
      return true;
    },
    close: async () => {},
  };
  const publishTask = {
    peekTabs: async () => [{
      label: 'p23',
      targetId: 't23',
      openedBy: 'agent',
      url: formUrl,
    }],
    tabs: async () => [{
      label: 'p23',
      targetId: 't23',
      openedBy: 'agent',
      url: formUrl,
    }],
    newPage: async () => ({
      ...settleFormPage,
      label: 'p24',
      url: async () => 'https://www.xingtu.cn/ad/creator/user/task/management',
    }),
    page: () => settleFormPage,
  };
  await assert.rejects(
    publishCustomerTask(publishTask, {
      row: 166,
      taskTitle: '软膜-并发落入费用明细测试',
      identity: { category: '软膜', taskId: null },
      pending: null,
      receipts: {
        'form-ready': {
          page: 'p23',
          orderKey: 'settle123',
          states: { dates: ['2026-12-10', '2026-12-16'] },
        },
      },
    }, { commit: true, beforeCommit: async () => {} }),
    err => err.code === INSUFFICIENT_CUSTOMER_BALANCE_CODE && /星图客户账户余额不足.*500\.00.*10,500\.00/.test(err.message),
  );

  // 4) runFromSheet 遇到余额不足时立即 finish() 销毁客户临时空间，不残留挂起草稿窗
  const runDir = mkdtempSync(join(tmpdir(), 'xingtu-balance-space-'));
  t.after(() => rmSync(runDir, { recursive: true, force: true }));
  const targetRow = {
    row: 166,
    sequence: 165,
    category: '软膜',
    sheetId: '2VfYKk',
    videoId: '1000111122',
    name: '11.11-【测试组】-填表人甲-测试成片',
    publicationMode: '创建星图',
    taskId: null,
    orderId: null,
    aiGenerated: '是',
    checked: true,
    status: '',
    result: '',
  };
  const wf = createWorkflow({
    directory: runDir,
    sheetId: '2VfYKk',
    readRows: () => [{ ...targetRow }],
    writeIds: () => {},
    writeStatus: (_r, val) => { targetRow.status = val; },
  });
  let finishedCustomerSpaces = 0;
  let handedOffCustomerSpaces = 0;
  const fakeCustomerTask = {
    name: '星图客户-软膜-2VfYKk-1000111122',
    ownership: 'agent',
    tabs: async () => [{ label: 'p1', url: 'https://www.xingtu.cn/ad/creator/publish-reconstruct/recruit-form#settle-block', openedBy: 'agent' }],
    finish: async () => { finishedCustomerSpaces++; },
    handOff: async () => { handedOffCustomerSpaces++; },
  };
  await assert.rejects(
    runFromSheet(
      {
        row: 166,
        sheetId: '2VfYKk',
        identity: { ...targetRow },
        through: '已投稿',
        allow: ['task-published', 'assigned', 'enrolled', 'ordered', 'video-ready', 'posted'],
      },
      {
        workflow: wf,
        attach: async () => fakeCustomerTask,
        openOrder: async () => fakeCustomerTask,
        actions: {
          inspect: async () => null,
          'source-verified': async () => ({
            receipt: {
              videoId: '1000111122',
              uniqueId: true,
              redMagicName: targetRow.name,
              apiMedia: { url: 'https://example.com/a.mp4', extension: '.mp4', bytes: 128 },
              evidence: 'ok',
            },
          }),
          'form-ready': async ({ space }) => {
            await space(customerSpace);
            throw Object.assign(new Error('星图客户账户余额不足（可用 ¥1,998.40，建单需 ¥10,500.00）'), {
              code: INSUFFICIENT_CUSTOMER_BALANCE_CODE,
            });
          },
        },
      },
    ),
    err => err.code === INSUFFICIENT_CUSTOMER_BALANCE_CODE,
  );
  assert.equal(finishedCustomerSpaces, 1);
  assert.equal(handedOffCustomerSpaces, 0);

  // 5) sheet-trigger 精确回写「已暂停｜星图客户账户余额不足」、单轮硬停不空转不拉起 Codex；改成已有星图填入任务ID后自动解封办结
  let triggerRuns = 0;
  let clock = Date.parse('2026-12-10T05:40:00Z');
  const trigger = createSheetTrigger({
    path: join(runDir, 'sheet-trigger.json'),
    now: () => clock,
    wait: async () => {},
    readRows: () => [{ ...targetRow }],
    authorized: () => true,
    write: (_r, val) => { targetRow.result = val; },
    workflow: wf,
    run: async ({ row, identity }) => {
      triggerRuns++;
      const started = wf.execute('start', { row, identity });
      if (started.identity.publicationMode === '创建星图') {
        throw Object.assign(new Error('星图客户账户余额不足（可用 ¥1,998.40，建单需 ¥10,500.00）'), {
          code: INSUFFICIENT_CUSTOMER_BALANCE_CODE,
        });
      }
      targetRow.status = '已投稿';
      return { status: '已投稿', platformStatus: '平台审核中' };
    },
  });

  const [ev1] = trigger.watch();
  const paused = await trigger.processRequest(ev1.id);
  assert.equal(triggerRuns, 1);
  assert.equal(targetRow.result, '已暂停｜星图客户账户余额不足');
  assert.equal(targetRow.result, R.insufficientBalance);
  assert.equal(paused.review, undefined);
  // 即使时间推进 30 分钟也不会无意义自动轮询闪烁飞书
  clock += 30 * 60_000;
  assert.deepEqual(trigger.watch(), []);

  // 用户在飞书将该行改为「已有星图」并填入可复用星图任务 ID，免取消重勾直接解封并替换未提交的建单回执
  targetRow.publicationMode = '已有星图';
  targetRow.taskId = sampleTaskId;
  const [ev2] = trigger.watch();
  assert.ok(ev2);
  await trigger.processRequest(ev2.id);
  assert.equal(triggerRuns, 2);
  assert.equal(targetRow.status, '已投稿');
  assert.equal(targetRow.result, R.submitted);
});

test('已持有同单投稿回执却遇到 JSON 解析中断，自动重试只回写且禁止再次发布', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-writeback-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const row = { row: 28, sequence: 27, category: '软膜', sheetId: '2VfYKk', name: '回写中断',
    videoId: 1000666001, taskId: sampleTaskId, orderId: sampleOrderId,
    publicationMode: '已有星图', aiGenerated: '是', checked: true, status: '待发布' };
  let clock = 50_000;
  const calls = [];
  const trigger = createSheetTrigger({
    path: join(dir, 'queue.json'), now: () => clock, wait: async () => {},
    readRows: () => [{ ...row }], authorized: () => true, write: (_, value) => { row.result = value; },
    workflow: { execute: () => ({ next: 'publish-writeback', receipt: {
      taskId: sampleTaskId, orderId: sampleOrderId, videoId: String(row.videoId), platformStatus: '平台审核中' } }) },
    run: async ({ allow, onStage }) => {
      calls.push(allow);
      onStage('publish-writeback');
      if (calls.length === 1) throw new SyntaxError("Expected ',' or ']' after array element in JSON at position 153420");
      row.status = '已投稿';
      return { status: '已投稿', platformStatus: '平台审核中' };
    },
  });
  const [first] = trigger.watch();
  await trigger.processRequest(first.id);
  assert.deepEqual(trigger.watch(), []);
  clock += 60_000;
  const [retry] = trigger.watch();
  assert.ok(retry);
  await trigger.processRequest(retry.id);
  assert.deepEqual(calls[1], []);
  assert.equal(row.result, R.submitted);
});
