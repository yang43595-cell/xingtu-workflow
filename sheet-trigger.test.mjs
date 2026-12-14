import assert from 'node:assert/strict';
import { copyFileSync, existsSync, mkdtempSync, rmSync, writeFileSync, readFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  createSheetTrigger,
  runFromAutomation, shouldEscalateReviewToCodex,
} from './sheet-trigger.mjs';
import { createWorkbookWakeup, isActiveBatchWorker, isWorkbookEdit, isXingtuQuietHours, nextXingtuOpenTime, wakeWorkbook } from './feishu-edit-events.mjs';
import { clearRepublishAction, clearRepublishActionAsync, originalSheet, parseSheetTriggers, sharedTaskSlot, triggerResults as R, workbookToken } from './registration.mjs';
import { insufficientCustomerBalanceError, readOrderPayable } from './customer-actions.mjs';
import { customerAccount } from './category.mjs';

test('余额不足只复查余额，逐单放行原勾选且兼容旧建单回执', { timeout: 3000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-balance-recovery-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'sheet-trigger.json');
  const rows = [2, 3, 4].map(row => ({
    row, sequence: row - 1, videoId: String(1000000000 + row), name: `测试成片 ${row}`,
    sheetId: row === 2 ? originalSheet : '2VfYKk', category: row === 2 ? '抛光' : '软膜',
    publicationMode: row === 2 ? '创建星图' : '已有星图',
    taskId: row === 2 ? null : String(7717000000000000000n + BigInt(row)),
    checked: true, result: R.insufficientBalance, status: '', aiGenerated: '否',
  }));
  const identityFor = ({ row, status, result, aiGenerated, checked, ...identity }) => identity;
  writeFileSync(`${path}.consumed`, JSON.stringify(rows.map(row => ({
    identity: identityFor(row), row: row.row, halted: true,
    ...(row.row === 2 ? {} : { balanceWait: { required: 315.5 } }),
  }))));
  writeFileSync(join(directory, 'receipt.json'), JSON.stringify({ inProgress: rows.map(row => ({
    identity: identityFor(row), receipts: row.row === 2 ? { 'form-ready': {} } : { enrolled: {} },
  })) }));
  let clock = Date.parse('2026-12-10T11:00:00Z');
  let balance = 200;
  let probes = 0;
  let afterProbe = () => {};
  const runs = [];
  const trigger = createSheetTrigger({
    path, now: () => clock, readRows: () => rows.map(row => ({ ...row })), authorized: () => true,
    write: (row, value) => { rows.find(item => item.row === row).result = value; },
    readAvailableBalance: async () => { probes++; afterProbe(); return balance; },
    run: async ({ identity, onStage }) => {
      const row = rows.find(item => item.videoId === identity.videoId);
      assert.equal(row.checked, true);
      runs.push(row.row);
      onStage('video-ready');
      row.status = '已投稿';
      balance = 20;
      return { status: '已投稿' };
    },
  });
  assert.deepEqual(trigger.watch(), []);
  assert.deepEqual(await trigger.checkBalanceWaiters(), []);
  assert.deepEqual(await trigger.checkBalanceWaiters(), []);
  assert.equal(probes, 1);
  assert.deepEqual(runs, []);

  clock += 5 * 60_000;
  balance = 315.5;
  const recovered = await trigger.checkBalanceWaiters();
  assert.deepEqual(recovered.map(item => item.row), [3]);
  assert.deepEqual(await trigger.checkBalanceWaiters(), []);
  assert.equal(probes, 2);
  const [request] = trigger.watch();
  await trigger.processRequest(request.id);
  assert.deepEqual(runs, [3]);
  assert.deepEqual(await trigger.checkBalanceWaiters(), []);
  assert.equal(probes, 3);
  assert.equal(rows[2].result, R.insufficientBalance);

  clock += 5 * 60_000;
  balance = 10500;
  assert.deepEqual((await trigger.checkBalanceWaiters()).map(item => item.row), [2]);
  assert.deepEqual(runs, [3]);
  assert.equal(rows[0].checked, true);
  const [legacyRequest] = trigger.watch();
  await trigger.processRequest(legacyRequest.id);
  balance = 315.5;
  afterProbe = () => { rows[2].checked = false; };
  assert.deepEqual(await trigger.checkBalanceWaiters(), []);
  assert.deepEqual(trigger.watch(), []);
  assert.deepEqual(runs, [3, 2]);
});

test('下单只使用已核实的应付合计，并在余额暂停中保留该金额', async t => {
  assert.equal(readOrderPayable('  dialog "下单"\n    text "应付金额"\n    text "¥315.50"\n  text "合计 ¥1,000"'), 315.5);
  assert.equal(readOrderPayable('  dialog "下单"\n    text "达人报价 ¥300"\n  text "合计 ¥1,000"'), null);
  const row = { row: 11, sequence: 10, videoId: '1000000001', name: '下单应付金额测试', sheetId: originalSheet,
    category: '抛光', publicationMode: '已有星图', taskId: '7717000000000000011', status: '', aiGenerated: '否', checked: true };
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-order-payable-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'queue');
  const trigger = createSheetTrigger({
    path, readRows: () => [{ ...row }], authorized: () => true,
    write: (_row, value) => { row.result = value; },
    workflow: { execute: () => ({ next: 'ordered' }) },
    run: async () => { throw insufficientCustomerBalanceError('下单余额不足', 315.5); },
  });
  const [event] = trigger.watch();
  await trigger.processRequest(event.id);
  assert.equal(row.result, R.insufficientBalance);
  assert.deepEqual(JSON.parse(readFileSync(`${path}.consumed`, 'utf8'))[0].balanceWait,
    { accountId: customerAccount.accountId, required: 315.5 });
});

function fixture(context, change = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-trigger-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 11, sequence: 10, videoId: '1000000001', name: '测试任务', publicationMode: '创建星图',
    status: '', aiGenerated: '否', checked: true, ...change };
  const invoked = [];
  const state = { authorized: true, readsUntilCancel: null };
  const trigger = createSheetTrigger({
    path: join(directory, 'trigger.json'),
    authorized: () => state.authorized,
    readRows: () => {
      if (state.readsUntilCancel !== null && --state.readsUntilCancel === 0) row.checked = false;
      return [{ ...row }];
    },
    write: (index, result) => {
      assert.equal(index, row.row);
      row.result = result;
    },
    workflow: { execute: () => {} },
    run: async options => {
      assert.equal(row.checked, true);
      invoked.push(options);
      row.status = '已投稿';
      return { status: '已投稿', platformStatus: '平台审核中' };
    },
  });
  return { row, invoked, state, path: join(directory, 'trigger.json'), ...trigger };
}

for (const publicationMode of ['创建星图', '已有星图']) {
  test(`勾选后按同一条记录跑完${publicationMode}，重复派发不重跑`, async context => {
    const taskId = publicationMode === '已有星图' ? '7710000000000000001' : undefined;
    const { row, watch, processRequest, invoked } = fixture(context, { publicationMode, taskId });
    const [event] = watch();
    assert.equal(event.subject, 'row-11');
    assert.equal(row.result, R.queued);
    assert.equal(watch()[0].id, event.id);
    row.row = 12;
    assert.deepEqual(await processRequest(event.id), { row: 12, status: '已投稿｜平台审核中' });
    assert.equal(row.result, R.submitted);
    await processRequest(event.id);
    assert.equal(invoked.length, 1);
    assert.equal(invoked[0].through, '已投稿');
    assert.deepEqual(invoked[0].identity, {
      sequence: 10, videoId: row.videoId, name: row.name, publicationMode, ...(taskId ? { taskId } : {}),
    });
    assert.deepEqual(invoked[0].allow, ['task-published', 'assigned', 'enrolled', 'ordered', 'video-ready', 'posted']);
    assert.deepEqual(watch(), []);
  });
}

test('列保护缺失或勾选取消时不触发任何业务提交', async context => {
  const { row, state, watch, processRequest, invoked } = fixture(context);
  state.authorized = false;
  assert.throws(() => watch(), /编辑保护/);
  state.authorized = true;
  const [event] = watch();
  state.authorized = false;
  await assert.rejects(processRequest(event.id), /编辑保护/);
  state.authorized = true;
  row.checked = false;
  assert.deepEqual(watch(), []);
  await processRequest(event.id);
  assert.equal(row.result, R.queued);
  assert.deepEqual(invoked, []);
});

test('领取时的回读发现勾选已取消，不触发业务', async context => {
  const { state, watch, processRequest, invoked } = fixture(context);
  const [event] = watch();
  state.readsUntilCancel = 2;
  assert.equal((await processRequest(event.id)).status, '已取消');
  assert.deepEqual(invoked, []);
});

test('浏览器进程仍在时按批次锁区分在办订单和已完结的残留请求', context => {
  const { row, watch, invoked, path } = fixture(context);
  watch();
  const [request] = JSON.parse(readFileSync(path, 'utf8')).requests;
  writeFileSync(path, JSON.stringify({ requests: [{ ...request, pid: process.pid }] }));
  writeFileSync(`${path}.worker`, JSON.stringify({ pid: process.pid }));
  row.status = '已投稿';
  assert.deepEqual(watch(), []);
  assert.equal(row.result, R.queued);

  rmSync(`${path}.worker`);
  assert.deepEqual(watch(), []);
  assert.equal(row.result, R.submitted);
  assert.deepEqual(invoked, []);
  assert.deepEqual(watch(), []);
  assert.equal(existsSync(path), false);
});

test('排队后更换发布分支，旧勾选不会授权不同的订单', async context => {
  const { row, watch, processRequest, invoked } = fixture(context);
  const [event] = watch();
  Object.assign(row, { publicationMode: '已有星图', taskId: '7710000000000000001' });
  assert.deepEqual(watch(), []);
  await processRequest(event.id);
  assert.equal(row.result, R.queued);
  assert.deepEqual(invoked, []);
  row.checked = false;
  assert.deepEqual(watch(), []);
  row.checked = true;
  assert.notEqual(watch()[0].id, event.id);
});

test('已投稿行和声明未填的记录只回显结果', async context => {
  const { row, watch, processRequest, invoked } = fixture(context, { status: '已投稿' });
  const [completed] = watch();
  assert.equal((await processRequest(completed.id)).status, '已有投稿记录');
  assert.equal(row.result, R.submitted);
  row.checked = false;
  assert.deepEqual(watch(), []);
  Object.assign(row, { checked: true, status: '', aiGenerated: '' });
  const [incomplete] = watch();
  assert.match((await processRequest(incomplete.id)).status, /请填写/);
  assert.deepEqual(watch(), []);
  row.checked = false;
  assert.deepEqual(watch(), []);
  assert.equal(row.result, R.ai);
  Object.assign(row, { checked: true, aiGenerated: '否', videoId: '' });
  const [missingVideo] = watch();
  const missingResult = await processRequest(missingVideo.id);
  assert.match(missingResult.status, /红魔方成片 ID/);
  assert.equal(missingResult.review, undefined);
  assert.equal(row.result, R.sourceError);
  assert.deepEqual(invoked, []);
});

test('文件事件只唤醒星图登记表，兼容飞书原始和精简格式', () => {
  const type = 'drive.file.edit_v1';
  const body = { file_token: workbookToken, file_type: 'sheet' };
  assert.equal(isWorkbookEdit({ type, ...body }), true);
  assert.equal(isWorkbookEdit({ header: { event_type: type }, event: body }), true);
  assert.equal(isWorkbookEdit({ type, ...body, file_token: 'another-file' }), false);
  assert.equal(isWorkbookEdit({ type: 'im.message.receive_v1', ...body }), false);
  assert.equal(isWorkbookEdit({ type, ...body, file_type: 'bitable' }), false);
});

test('当飞书连续推送编辑事件时，接单正在运行期间保留下一次检查', async () => {
  const first = Promise.withResolvers();
  const firstFinish = Promise.withResolvers();
  const second = Promise.withResolvers();
  let woken = 0;
  const wakeup = createWorkbookWakeup({ delay: 1, wake: async () => {
    woken++;
    if (woken === 1) {
      first.resolve();
      await firstFinish.promise;
    } else {
      second.resolve();
    }
  } });
  wakeup();
  wakeup();
  await first.promise;
  wakeup();
  wakeup();
  firstFinish.resolve();
  await second.promise;
  assert.equal(woken, 2);
});

test('一条提交结果待核实时，表内另一条仍可领取并完成', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-two-triggers-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const first = { row: 19, sequence: 18, videoId: '1000335238', name: '成片一', publicationMode: '已有星图',
    taskId: '7714951487386189866', status: '', aiGenerated: '否', checked: true };
  const second = { ...first, row: 20, sequence: 19, videoId: '1000335239', name: '成片二', taskId: '7714949994979409939' };
  const rows = [first, second];
  const trigger = createSheetTrigger({
    path: join(directory, 'queue.json'), authorized: () => true, readRows: () => rows.map(row => ({ ...row })),
    write: (number, result) => { rows.find(row => row.row === number).result = result; },
    workflow: { execute: () => {}, activeIdentity: () => first },
    run: async ({ identity }) => {
      if (identity.videoId === first.videoId) return { status: '待核实', next: 'ordered' };
      second.status = '已投稿';
      return { status: second.status };
    },
  });
  const [one] = trigger.watch();
  assert.equal(one.subject, 'row-19');
  const paused = await trigger.processRequest(one.id);
  assert.match(paused.status, /待核实/);
  assert.equal(paused.review.type, 'order.needs-review');
  assert.equal(paused.review.subject, 'row-19-video-1000335238');
  assert.equal((await trigger.processRequest(one.id)).review, undefined);
  const [two] = trigger.watch();
  assert.equal(two.subject, 'row-20');
  await trigger.processRequest(two.id);
  assert.equal(first.result, R.orderError);
  assert.equal(second.result, R.submitted);
});

test('两个品类共享同一任务 ID 也可同时领取，两单结束后统一交接', { timeout: 3000 }, async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-parallel-trigger-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const build = (category, row, sheetId, taskId) => ({ category, row, sheetId, taskId, sequence: row,
    videoId: String(1000000000 + row), name: category, publicationMode: '已有星图', status: '', aiGenerated: '否', checked: true });
  const soft = build('软膜', 19, '2VfYKk', '7700000000000000019');
  const same = { ...build('抛光', 20, originalSheet, soft.taskId), checked: false };
  const polish = { ...build('抛光', 21, originalSheet, '7700000000000000021'), checked: false };
  const rows = [soft, same, polish];
  const entered = new Map(rows.map(row => [row.row, Promise.withResolvers()]));
  const releases = new Map(rows.map(row => [row.row, Promise.withResolvers()]));
  const launches = [];
  let handed = false;
  const trigger = createSheetTrigger({
    path: join(directory, 'queue.json'), readRows: () => rows.map(row => ({ ...row })), authorized: () => true, pollInterval: 5,
    write: (row, result) => { rows.find(item => item.row === row).result = result; },
    run: async ({ identity }) => {
      const row = rows.find(item => item.videoId === identity.videoId);
      launches.push(row.row);
      entered.get(row.row).resolve();
      await releases.get(row.row).promise;
      row.status = '已投稿';
      return { status: row.status };
    },
  });
  const [event] = trigger.watch();
  const batch = trigger.processBatch(event.id, () => { handed = true; });
  await entered.get(soft.row).promise;
  same.checked = true;
  await entered.get(same.row).promise;
  assert.deepEqual(launches, [soft.row, same.row]);
  assert.deepEqual(trigger.watch(), []);
  assert.equal((await trigger.processBatch(event.id)).status, '该请求已处理或已取消');
  releases.get(soft.row).resolve();
  await new Promise(resolve => setImmediate(resolve));
  assert.equal(soft.result, R.submitted);
  assert.equal(handed, false);
  releases.get(same.row).resolve();
  const result = await batch;
  assert.equal(result.status, '已投稿');
  assert.equal(result.companions[0].row, same.row);
  assert.equal(same.result, R.submitted);
  assert.equal(handed, true);
  polish.checked = true;
  const [next] = trigger.watch();
  assert.equal(next.subject, 'row-21');
  releases.get(polish.row).resolve();
  assert.equal((await trigger.processBatch(next.id)).status, '已投稿');
  assert.deepEqual(trigger.watch(), []);
});

for (const companionCategory of ['软膜', '眼膜']) test(`软膜可与${companionCategory}的独立订单并办，并排除冲突`, { timeout: 3000 }, async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-same-category-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const rows = [1, 2, 3, 4, 5].map(n => ({ category: '软膜', sheetId: '2VfYKk', row: n + 1, sequence: n,
    taskId: n < 3 ? '7716629170848006153' : '7716629804841582618', videoId: String(1000000000 + n),
    name: '成片' + n, publicationMode: '已有星图', status: '', aiGenerated: '是', checked: true }));
  if (companionCategory === '眼膜') Object.assign(rows[4], { category: '眼膜', sheetId: '2VfYKl' });
  rows[0].orderId = rows[2].orderId = '7716754295429152806';
  rows[3].name = '软膜-' + rows[0].name;
  const partner = Promise.withResolvers();
  const entered = [];
  const trigger = createSheetTrigger({
    path: join(directory, 'queue.json'), readRows: () => rows, authorized: () => true,
    write: (index, value) => { rows.find(row => row.row === index).result = value; },
    run: async ({ identity }) => {
      const row = rows.find(item => item.videoId === identity.videoId);
      entered.push(row.row);
      if (row === rows[0]) await partner.promise;
      else partner.resolve();
      row.status = '已投稿';
      return { status: row.status };
    },
  });
  const [event] = trigger.watch();
  const result = await trigger.processBatch(event.id);
  assert.deepEqual(entered.toSorted(), [2, 3, 5, 6]);
  assert.equal(result.companions.length, 3);
  assert.ok(result.companions[0].startedAt <= result.finishedAt);
  assert.equal(rows[2].result, undefined);
});

test('固定命令直接领取原始勾选事件，其他事件不能领单', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-direct-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'context.json');
  const { watch, invoked, processRequest } = fixture(context);
  const [event] = watch();
  const request = { ...event, source: 'xingtu-sheet' };
  writeFileSync(path, JSON.stringify({ events: [{ ...request, type: 'order.needs-review' }] }));
  await assert.rejects(runFromAutomation(path, { processRequest }), /没有有效/);
  assert.equal(invoked.length, 0);
  writeFileSync(path, JSON.stringify({ events: [request] }));
  const result = await runFromAutomation(path, { processRequest });
  assert.equal(result.status, '已投稿｜平台审核中');
  assert.equal(result.review, undefined);
  assert.equal(invoked.length, 1);
  writeFileSync(path, JSON.stringify({ events: [request, { ...request, id: 'another-order' }] }));
  const merged = await runFromAutomation(path, { processBatch: ids => ids });
  assert.deepEqual(merged, [request.id, 'another-order']);
});

test('正常勾选走命令，只有异常事件路由 Codex', () => {
  const config = JSON.parse(readFileSync(new URL('./sheet-trigger.rules.json', import.meta.url)));
  const rulesFor = type => config.rules.filter(rule => rule.when.types?.includes(type));
  const [direct] = rulesFor('order.requested');
  assert.equal(rulesFor('order.requested').length, 1);
  assert.equal(config.agents[direct.to].use, 'command');
  assert.ok(config.agents[direct.to].command.includes('run'));
  const [review] = rulesFor('order.needs-review');
  assert.equal(rulesFor('order.needs-review').length, 1);
  assert.equal(config.agents[review.to].use, 'codex');
  assert.equal(config.agents[review.to].model, 'gpt-6.1-terra');
  assert.equal(config.agents[review.to].access, 'read');
  assert.ok(review.emits.types.includes('order.resume-reviewed'));
  const [recovery] = rulesFor('order.resume-reviewed');
  assert.ok(config.agents[recovery.to].command.includes('resume-reviewed'));
});

test('业务脚本无法加载时，独立进程仍向异常核对规则发出原请求', context => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-supervisor-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const supervisor = join(dir, 'supervise-sheet.mjs');
  copyFileSync(new URL('./supervise-sheet.mjs', import.meta.url), supervisor);
  writeFileSync(join(dir, 'sheet-trigger.mjs'), 'export const =');
  const input = join(dir, 'context.json');
  writeFileSync(input, JSON.stringify({ events: [{ source: 'xingtu-sheet', type: 'order.requested', id: 'original', subject: 'row-45' }] }));
  const output = execFileSync(process.execPath, [supervisor, 'run'], {
    env: { ...process.env, AGENT_AUTOLOOP_CONTEXT: input }, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'],
  });
  assert.match(output, /order.needs-review/);
  assert.match(output, /original-runner-review/);
  assert.match(output, /row-45/);
});

test('已下单的窗口超时保留原勾选，跨轮最多延后两次，随后交异常核对', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-upload-retry-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 45, sequence: 44, videoId: '12345', name: '成片', publicationMode: '已有星图',
    taskId: '7716543802500792329', category: '抛光', sheetId: originalSheet, checked: true, aiGenerated: '否', status: '' };
  let clock = 0;
  const trigger = createSheetTrigger({ path: join(directory, 'requests'), now: () => clock,
    readRows: () => [{ ...row }], authorized: () => true, write: (_, result) => { row.result = result; },
    run: async () => { throw new Error('星图没有返回新的抖音投稿窗口'); }, wait: async () => {},
    workflow: { execute: () => ({ next: 'video-ready', receipts: { ordered: { taskId: row.taskId } }, pending: null }) },
  });
  for (const minutes of [1, 5]) {
    const [event] = trigger.watch();
    const result = await trigger.processRequest(event.id);
    assert.match(result.status, /原单上传/);
    assert.deepEqual(trigger.watch(), []);
    clock += minutes * 60_000;
  }
  const [last] = trigger.watch();
  assert.equal((await trigger.processRequest(last.id)).review.type, 'order.needs-review');
  assert.deepEqual(trigger.watch(), []);
});

for (const [category, sheetId] of [['抛光', originalSheet], ['软膜', '2VfYKk'], ['眼膜', '2VfYKl']]) {
  test(`${category}异常续跑绑定原失败回执，重复异常不再交 Codex 重新排队`, async context => {
    const directory = mkdtempSync(join(tmpdir(), 'xingtu-reviewed-retry-'));
    context.after(() => rmSync(directory, { recursive: true, force: true }));
    const row = { row: 45, sequence: 44, videoId: '12345', name: '成片', publicationMode: '已有星图',
      taskId: '7716543802500792329', category, sheetId, checked: true, aiGenerated: '否', status: '' };
    const targets = { row: row.row, sheetId: row.sheetId, videoId: row.videoId };
    const trigger = createSheetTrigger({ path: join(directory, 'requests'),
      readRows: () => [{ ...row }], authorized: () => true, write: (_, result) => { row.result = result; },
      run: async () => { throw new Error('page label not found: p3'); },
      workflow: { execute: () => ({ next: 'video-ready', receipts: { ordered: { taskId: row.taskId } }, pending: null }) },
    });
    const [first] = trigger.watch();
    const result = await trigger.processRequest(first.id);
    const { recovery } = JSON.parse(result.review.detail);
    assert.equal(recovery.reviewId, result.review.id);
    assert.deepEqual(trigger.resumeReceived([{ ...targets, reviewId: 'wrong-review' }]).resumed, []);
    const target = { ...targets, reviewId: recovery.reviewId };
    row.checked = false;
    assert.deepEqual(trigger.resumeReceived([target]).resumed, []);
    row.checked = true;
    assert.deepEqual(trigger.resumeReceived([target]).resumed, [target]);
    assert.deepEqual(trigger.resumeReceived([target]).resumed, []);
    const [resumed] = trigger.watch();
    const retry = await trigger.processRequest(resumed.id);
    assert.equal(JSON.parse(retry.review.detail).recovery, undefined);
    assert.deepEqual(trigger.resumeReceived([target]).resumed, []);
  });
}

test('两个品类在同一行登记相同素材时，勾选、授权和回写各走自己的子表', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-category-sheets-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const fields = { row: 2, sequence: 1, videoId: '1234567', name: '同名素材', publicationMode: '已有星图',
    taskId: '7710000000000000001', aiGenerated: '否', checked: true, status: '' };
  const rows = [{ ...fields, sheetId: '2VfYKk', category: '软膜' }, { ...fields, sheetId: '2VfYKl', category: '眼膜' }];
  const processed = [];
  const trigger = createSheetTrigger({
    path: join(directory, 'queue.json'), readRows: () => rows.map(row => ({ ...row })),
    authorized: sheetId => rows.some(row => row.sheetId === sheetId),
    write: (number, result, sheetId) => { rows.find(row => row.row === number && row.sheetId === sheetId).result = result; },
    workflow: { execute() {} },
    run: async ({ identity }) => {
      processed.push(identity.sheetId);
      const row = rows.find(row => row.sheetId === identity.sheetId);
      row.status = '已投稿';
      return { status: row.status };
    },
  });
  for (const row of rows) {
    const [event] = trigger.watch();
    assert.equal(row.result, R.queued);
    await trigger.processRequest(event.id);
    assert.equal(row.result, R.submitted);
  }
  assert.deepEqual(processed, rows.map(row => row.sheetId));
  assert.deepEqual(trigger.watch(), []);
});


test('已勾选的复用行在任务发布前等待，取得 ID 后无需重新勾选', async context => {
  const { row, watch, processRequest, invoked } = fixture(context, { publicationMode: '', taskId: '' });
  assert.deepEqual(watch(), []);
  assert.equal(row.result, R.waitingId);
  Object.assign(row, { publicationMode: '已有星图', taskId: '7710000000000000001' });
  const [event] = watch();
  await processRequest(event.id);
  assert.equal(invoked.length, 1);
});

test('新任务按品类各分给第一条等候成片，重试跳过已同步任务，之后才预填空行', () => {
  const headers = ['成片名称', '红魔方成片 ID', '发布形式', '星图任务 ID', '抖音订单 ID', '流程状态', '品类', '触发结果'];
  const rows = [headers, [], ['自己发', '1', '创建星图'], ['成片甲', '2'], ['成片乙', '3', '已有星图']];
  const first = '7710000000000000001', second = '7710000000000000002';
  assert.equal(sharedTaskSlot(rows, '软膜', first).row, 4);
  rows[3][3] = first;
  assert.equal(sharedTaskSlot(rows, '软膜', first), null);
  assert.equal(sharedTaskSlot(rows, '软膜', second).row, 5);
  rows[4][3] = second;
  assert.equal(sharedTaskSlot(rows, '软膜', '7710000000000000003').row, 2);
});

test('暂时性浏览器错误在同一已勾选请求内续跑，成功后无模型复核事件', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-retry-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 4, sequence: 3, videoId: '1000336506', name: '软膜成片', category: '软膜', sheetId: '2VfYKk',
    publicationMode: '创建星图', status: '', aiGenerated: '是', checked: true };
  let attempts = 0;
  const trigger = createSheetTrigger({
    path: join(directory, 'trigger.json'), readRows: () => [{ ...row }], authorized: () => true,
    write: (_row, result) => { row.result = result; }, wait: async () => {},
    run: async ({ identity }) => {
      assert.equal(identity.sheetId, row.sheetId);
      if (++attempts === 1) throw new Error('page.waitForFunction timed out');
      row.status = '已投稿';
      return { status: '已投稿', platformStatus: '平台审核中' };
    },
  });
  const [event] = trigger.watch();
  const result = await trigger.processRequest(event.id);
  assert.equal(attempts, 2);
  assert.equal(result.review, undefined);
  assert.equal(row.result, R.submitted);
});

test('预热订单持有原授权，等待期间不挡其他品类，到期从原订单续跑', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-preheat-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const soft = { row: 50, sequence: 49, videoId: '1000336926', name: '软膜成片', category: '软膜', sheetId: '2VfYKk',
    taskId: '7716605497801195529', publicationMode: '创建星图', status: '', aiGenerated: '是', checked: true };
  const polish = { ...soft, row: 38, sequence: 37, videoId: '1000336583', name: '抛光成片', category: '抛光', sheetId: originalSheet,
    publicationMode: '已有星图', checked: false };
  const rows = [soft, polish];
  let now = 0;
  let warming = true;
  let opensAt;
  const invocations = [];
  const trigger = createSheetTrigger({
    path: join(directory, 'trigger.json'), readRows: () => rows.map(x => ({ ...x })), authorized: () => true, now: () => now,
    write: (row, result) => { rows.find(x => x.row === row).result = result; },
    run: async ({ identity }) => {
      invocations.push(identity.videoId);
      if (identity.videoId === soft.videoId && warming) return { status: '预热中', next: 'enrolled', opensAt };
      rows.find(x => x.videoId === identity.videoId).status = '已投稿';
      return { status: '已投稿' };
    },
  });
  const [first] = trigger.watch();
  assert.match((await trigger.processRequest(first.id)).status, /预热中/);
  assert.equal(soft.result, R.preheat);
  assert.deepEqual(trigger.watch(), []);
  now = 5 * 60 * 1000;
  polish.checked = true;
  const [second] = trigger.watch();
  await trigger.processRequest(second.id);
  const [firstCheck] = trigger.watch();
  await trigger.processRequest(firstCheck.id);
  now += 9 * 60_000;
  assert.deepEqual(trigger.watch(), []);
  now += 60_000;
  opensAt = now + 45 * 60_000;
  const [secondCheck] = trigger.watch();
  await trigger.processRequest(secondCheck.id);
  now = opensAt - 1;
  assert.deepEqual(trigger.watch(), []);
  now = opensAt;
  warming = false;
  const [resumed] = trigger.watch();
  assert.notEqual(resumed.id, first.id);
  await trigger.processRequest(resumed.id);
  assert.equal(soft.result, R.submitted);
  assert.deepEqual(invocations, [soft.videoId, polish.videoId, soft.videoId, soft.videoId, soft.videoId]);
});

test('预热转入满页重试后清除跨阶段标记并恢复正常队列优先级', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-wait-transition-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const waiting = { row: 2, sequence: 1, videoId: '1000000001', name: '原单', category: '软膜', sheetId: '2VfYKk',
    taskId: '7710000000000000001', publicationMode: '已有星图', status: '', aiGenerated: '是', checked: true };
  const fresh = { ...waiting, row: 3, sequence: 2, videoId: '1000000002', name: '新单', taskId: '7710000000000000002', checked: false };
  const rows = [waiting, fresh];
  const path = join(directory, 'queue.json');
  let clock = 0, attempt = 0;
  const trigger = createSheetTrigger({ path, now: () => clock, readRows: () => rows.map(row => ({ ...row })),
    authorized: () => true, write: (row, value) => { rows.find(item => item.row === row).result = value; },
    run: async () => {
      if (attempt++ === 0) return { status: '预热中', next: 'enrolled', opensAt: 1 };
      throw new Error('Page budget reached (8/8) in space 星图客户-软膜-测试');
    },
  });
  const [initial] = trigger.watch();
  const queued = JSON.parse(readFileSync(path));
  Object.assign(queued.requests[0], { capacityRetries: 3, capacityUntil: 999, capacitySpace: '旧空间' });
  writeFileSync(path, JSON.stringify(queued));
  await trigger.processRequest(initial.id);
  let request = JSON.parse(readFileSync(path)).requests[0];
  assert.equal(request.preheatChecks, 1);
  assert.equal(request.capacityRetries, undefined);
  assert.equal(request.capacityUntil, undefined);
  assert.equal(request.capacitySpace, undefined);

  clock = request.notBefore;
  const [preheat] = trigger.watch();
  await trigger.processRequest(preheat.id);
  request = JSON.parse(readFileSync(path)).requests[0];
  assert.equal(waiting.result, R.capacity);
  assert.equal(request.preheatChecks, undefined);
  assert.equal(request.capacityRetries, 1);

  fresh.checked = true;
  clock = request.notBefore;
  const [next] = trigger.watch();
  assert.equal(next.subject, 'row-2');
});

test('旧投稿仍有勾选时优先领取新单，已有完成回执不再派发', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-new-before-history-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const old = { row: 2, sequence: 1, videoId: '1000000001', name: '旧单', publicationMode: '创建星图',
    status: '已投稿', aiGenerated: '否', checked: true, result: '完成' };
  const history = { ...old, row: 3, sequence: 2, videoId: '1000000002', result: '' };
  const fresh = { ...old, row: 20, sequence: 19, videoId: '1000000020', status: '', result: '' };
  const resumed = { ...fresh, row: 21, sequence: 20, videoId: '1000000021', name: '恢复单', result: '收到' };
  const rows = [old, history, fresh, resumed];
  const trigger = createSheetTrigger({
    path: join(directory, 'trigger.json'), readRows: () => rows.map(x => ({ ...x })), authorized: () => true,
    write: (row, result) => { rows.find(x => x.row === row).result = result; },
    run: async ({ identity }) => {
      rows.find(row => row.videoId === identity.videoId).status = '已投稿';
      return { status: '已投稿' };
    },
  });
  const [resumedEvent] = trigger.watch();
  assert.equal(resumedEvent.subject, 'row-21');
  await trigger.processRequest(resumedEvent.id);
  const [first] = trigger.watch();
  assert.equal(first.subject, 'row-20');
  await trigger.processRequest(first.id);
  const [second] = trigger.watch();
  assert.equal(second.subject, 'row-3');
  await trigger.processRequest(second.id);
  assert.deepEqual(trigger.watch(), []);
});

test('同优先级下先领取最近未办理的眼膜，保留表内行序', context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-rotation-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'queue.json');
  const rows = ['抛光', '抛光', '眼膜', '眼膜'].map((category, i) => ({
    category, sheetId: category === '眼膜' ? '2VfYKl' : originalSheet, row: i + 2,
    sequence: i, videoId: String(10000000 + i), checked: true, name: '任务' + i,
    publicationMode: '创建星图', status: '',
  }));
  writeFileSync(path + '.consumed', JSON.stringify([{ identity: rows[0], row: rows[0].row }]));
  const trigger = createSheetTrigger({ path, readRows: () => rows, authorized: () => true,
    write: (row, result) => { rows.find(item => item.row === row).result = result; } });
  assert.equal(trigger.watch()[0].subject, 'row-4');
});

test('空间临时满额时按同一行回执延后续办，取消勾选会取消重试', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-capacity-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 2, sequence: 1, category: '眼膜', sheetId: '2VfYKl', name: '眼膜成片', videoId: '1000000001',
    taskId: '7716517895976697907', publicationMode: '已有星图', aiGenerated: '否', checked: true, status: '' };
  let now = 0;
  let calls = 0;
  const trigger = createSheetTrigger({ path: join(directory, 'queue.json'), readRows: () => [{ ...row }],
    now: () => now, authorized: () => true, write: (_, value) => { row.result = value; },
    run: async () => { calls++; throw new Error('Page budget reached (8/8)'); } });
  for (const minutes of [1, 5, 15, 30, 30]) {
    const [event] = trigger.watch();
    const result = await trigger.processRequest(event.id);
    assert.match(result.status, new RegExp('页面暂满，' + minutes + ' 分钟'));
    const review = result.review && JSON.parse(result.review.detail);
    assert.equal(Boolean(review), minutes === 15);
    if (review) assert.equal(review.automaticRetry, true);
    assert.deepEqual(trigger.watch(), []);
    now += minutes * 60000;
  }
  const [retry] = trigger.watch();
  row.checked = false;
  await trigger.processRequest(retry.id);
  assert.equal(calls, 5);
});

test('回执写锁繁忙时保留原授权，跨轮续办耗尽后可恢复同一已领取行', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-lock-retry-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 31, sequence: 30, category: '眼膜', sheetId: '2VfYKl', name: '眼膜成片', videoId: '1000323128',
    taskId: '7716562745017696283', publicationMode: '已有星图', aiGenerated: '是', checked: true, status: '' };
  const target = { sheetId: row.sheetId, row: row.row, videoId: row.videoId };
  let clock = 0;
  let calls = 0;
  const trigger = createSheetTrigger({ path: join(directory, 'requests'), now: () => clock,
    readRows: () => [{ ...row }], authorized: () => true, write: (_, value) => { row.result = value; },
    workflow: { execute: () => ({ next: 'assigned', pending: { stage: 'assigned' } }) },
    run: async ({ identity }) => {
      assert.equal(identity.taskId, row.taskId);
      if (++calls <= 3) throw new Error('已有流程正在写状态');
      row.status = '已投稿';
      return { status: '已投稿' };
    },
  });
  for (const minutes of [1, 5]) {
    const [event] = trigger.watch();
    assert.match((await trigger.processRequest(event.id)).status, /回执写入繁忙/);
    assert.deepEqual(trigger.watch(), []);
    clock += minutes * 60_000;
  }
  const [last] = trigger.watch();
  assert.equal((await trigger.processRequest(last.id)).review.type, 'order.needs-review');
  assert.deepEqual(trigger.watch(), []);
  assert.deepEqual(trigger.resumeReceived([{ ...target, videoId: '1' }]).resumed, []);
  assert.deepEqual(trigger.resumeReceived([target]).resumed, [target]);
  assert.deepEqual(trigger.resumeReceived([target]).resumed, []);
  const [resumed] = trigger.watch();
  await trigger.processRequest(resumed.id);
  assert.equal(row.result, R.submitted);
});

test('在办订单卡住时，另一聊天的原单续办由本批次立即领取', { timeout: 3000 }, async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-resume-in-batch-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const makeRow = (row, videoId) => ({ row, sequence: row - 1, sheetId: originalSheet, category: '抛光',
    videoId, name: `成片 ${row}`, publicationMode: '创建星图', status: '', aiGenerated: '否', checked: true });
  const slow = makeRow(2, '1000000001');
  const paused = makeRow(3, '1000000002');
  const rows = [paused];
  const slowStarted = Promise.withResolvers();
  const finishSlow = Promise.withResolvers();
  const resumed = Promise.withResolvers();
  let first = true;
  const config = { path: join(directory, 'queue'), pollInterval: 5, maxConcurrency: 2,
    readRows: () => rows.map(row => ({ ...row })), authorized: () => true,
    write: (row, result) => {
      rows.find(item => item.row === row).result = result;
      if (row === paused.row && result === R.submitted) resumed.resolve();
    },
    workflow: { execute: () => ({ next: 'ordered' }) },
    run: async ({ identity }) => {
      const row = rows.find(item => item.videoId === identity.videoId);
      if (row === paused && first) {
        first = false;
        return { status: '待人工核对' };
      }
      if (row === slow) {
        slowStarted.resolve();
        await finishSlow.promise;
      }
      row.status = '已投稿';
      return { status: '已投稿' };
    },
  };
  const batch = createSheetTrigger(config);
  assert.ok((await batch.processRequest(batch.watch()[0].id)).review);
  rows.push(slow);
  const batchRun = batch.processBatch(batch.watch()[0].id);
  await slowStarted.promise;
  const target = { sheetId: paused.sheetId, row: paused.row, videoId: paused.videoId };
  const otherChat = createSheetTrigger({ ...config, run: () => assert.fail('应由在办批次接手') });
  assert.deepEqual(otherChat.resumeReceived([target]).accepted, [target]);
  try {
    await resumed.promise;
    assert.equal(slow.status, '');
  } finally {
    finishSlow.resolve();
  }
  await batchRun;
  assert.equal(slow.result, R.submitted);
});

test('投稿阶段的本轮重试耗尽后提示核对，原单不再排队', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-post-recheck-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 27, sequence: 26, category: '眼膜', sheetId: '2VfYKl', name: '眼膜成片', videoId: '1000334937',
    taskId: '7716559369479766066', publicationMode: '已有星图', aiGenerated: '是', checked: true, status: '待发布' };
  const trigger = createSheetTrigger({ path: join(directory, 'requests'),
    readRows: () => [{ ...row }], authorized: () => true, write: (_, value) => { row.result = value; }, wait: async () => {},
    workflow: { execute: command => {
      assert.equal(command, 'publish-status');
      return { next: 'verify-post', pending: { defaultCover: true } };
    } },
    run: async ({ onStage }) => {
      onStage('posted');
      throw new Error('page.goto timed out waiting for task detail');
    },
  });
  const [first] = trigger.watch();
  const result = await trigger.processRequest(first.id);
  assert.equal(result.review.type, 'order.needs-review');
  assert.equal(row.result, R.publishError);
  assert.deepEqual(trigger.watch(), []);
});

test('飞书暂时失败保留原勾选跨轮核验，已投稿行只补完成状态', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-feishu-recovery-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'requests');
  const row = { row: 24, sequence: 23, category: '抛光', sheetId: originalSheet, videoId: '1000000001',
    name: '测试成片', publicationMode: '已有星图', taskId: '7710000000000000001', status: '待发布',
    aiGenerated: '否', checked: true };
  let clock = 0, passes = 0, publications = 0, missingM = true;
  const unavailable = () => Object.assign(new Error('模拟飞书暂时不可用'), { code: 'XINGTU_FEISHU_TRANSIENT' });
  const config = {
    path, now: () => clock, readRows: () => [{ ...row }], authorized: () => true,
    write: (_, value) => {
      if (value === R.submitted && missingM) {
        missingM = false;
        throw unavailable();
      }
      row.result = value;
    },
    run: async ({ identity, onStage }) => {
      assert.equal(identity.videoId, row.videoId);
      onStage('posted');
      if (++passes === 1) {
        publications++;
        throw unavailable();
      }
      row.status = '已投稿';
      return { status: '已投稿' };
    },
  };
  const first = createSheetTrigger(config);
  const [event] = first.watch();
  assert.match((await first.processRequest(event.id)).status, /飞书暂时不可用/);
  assert.equal(row.result, R.feishuRetry);
  assert.deepEqual(first.watch(), []);
  clock += 60_000;
  const second = createSheetTrigger(config);
  const [retry] = second.watch();
  assert.notEqual(retry.id, event.id);
  assert.match((await second.processRequest(retry.id)).status, /飞书暂时不可用/);
  assert.notEqual(row.result, R.feishuRetry);
  assert.deepEqual(second.watch(), []);
  assert.equal(row.result, R.submitted);
  assert.equal(publications, 1);
  assert.equal(passes, 2);
  assert.equal(existsSync(path), false);
});

test('派发撞上运行租约后，原队首在下一分钟用新事件再次派发', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-dispatch-retry-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'requests');
  const row = { row: 11, sequence: 10, videoId: '1000000001', name: '成片', publicationMode: '创建星图',
    status: '', aiGenerated: '否', checked: true };
  let clock = 0;
  let submissions = 0;
  const trigger = createSheetTrigger({ path, now: () => clock, readRows: () => [{ ...row }], authorized: () => true,
    write: (_, value) => { row.result = value; },
    run: async () => { submissions++; row.status = '已投稿'; return { status: '已投稿' }; },
  });
  const [first] = trigger.watch();
  writeFileSync(`${path}.worker`, JSON.stringify({ pid: process.pid }));
  assert.equal((await trigger.processBatch(first.id)).status, '星图后台正在办理');
  rmSync(`${path}.worker`);
  clock += 60_000;
  const [renewed] = trigger.watch();
  assert.notEqual(renewed.id, first.id);
  assert.equal(renewed.subject, first.subject);
  await trigger.processBatch(first.id);
  await trigger.processBatch(renewed.id);
  assert.equal(submissions, 1);
  assert.equal(row.result, R.submitted);
});

test('软膜、抛光和眼膜各占四个执行位，每个品类独立补单', { timeout: 4000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-category-pool-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rows = ['软膜', '抛光', '眼膜'].flatMap((category, c) => Array.from({ length: 5 }, (_, i) => ({
    category, sheetId: ['2VfYKk', originalSheet, '2VfYKl'][c], row: i + 2, sequence: i + 1,
    videoId: String(1000000000 + c * 10 + i), name: category + '成片' + i,
    publicationMode: '创建星图', aiGenerated: '是', checked: true, status: '',
  })));
  const entered = rows.map(() => Promise.withResolvers());
  const release = rows.map(() => Promise.withResolvers());
  const active = new Set();
  const trigger = createSheetTrigger({
    path: join(dir, 'queue.json'), readRows: () => rows, authorized: () => true, pollInterval: 5,
    write: (r, value, sheet) => { rows.find(x => x.sheetId === sheet && x.row === r).result = value; },
    run: async ({ identity }) => {
      const i = rows.findIndex(x => x.videoId === identity.videoId);
      active.add(i);
      entered[i].resolve();
      await release[i].promise;
      active.delete(i);
      rows[i].status = '已投稿';
      return { status: '已投稿' };
    },
  });
  const [event] = trigger.watch();
  const batch = trigger.processBatch(event.id);
  try {
    const expected = new Set([0, 1, 2, 3, 5, 6, 7, 8, 10, 11, 12, 13]);
    await Promise.all([...expected].map(i => entered[i].promise));
    assert.deepEqual(active, expected);
    for (const first of [10, 0, 5]) {
      release[first].resolve();
      await entered[first + 4].promise;
      expected.delete(first);
      expected.add(first + 4);
      assert.deepEqual(active, expected);
    }
  } finally {
    release.forEach(x => x.resolve());
  }
  assert.equal((await batch).companions.length, 14);
  assert.ok(rows.every(row => row.result === R.submitted));
});

test('持续页面超时在跨轮重试耗尽后交 Codex 核对', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-page-timeout-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const row = { category: '软膜', sheetId: '2VfYKk', row: 66, sequence: 65,
    videoId: '1000337893', name: '测试成片', publicationMode: '创建星图', checked: true, aiGenerated: '否', status: '' };
  let time = 0, message;
  const trigger = createSheetTrigger({ path: join(dir, 'queue'), authorized: () => true, readRows: () => [row],
    write: (_, value) => { row.result = value; }, wait: async () => {}, now: () => time,
    workflow: { execute: () => ({ next: 'form-ready', pending: null }) },
    run: async ({ identity }) => { assert.equal(identity.videoId, row.videoId); throw new Error(message); } });
  for (const [minutes, error] of [
    [1, 'page.click timed out after 3009ms: dialog intercepts pointer events'],
    [5, 'page.waitForFunction timed out after 15000ms'],
  ]) {
    message = error;
    const [event] = trigger.watch();
    const result = await trigger.processRequest(event.id);
    assert.equal(result.review, undefined);
    assert.match(result.status, new RegExp(minutes + ' 分钟'));
    assert.equal(row.result, R.pageRetry);
    assert.deepEqual(trigger.watch(), []);
    time += minutes * 60000;
  }
  message = 'CDP request timed out: Target.activateTarget';
  const [event] = trigger.watch();
  const { review } = await trigger.processRequest(event.id);
  assert.equal(review.type, 'order.needs-review');
  assert.equal(JSON.parse(review.detail).recovery.action, 'resume');
  assert.deepEqual(trigger.watch(), []);
});

test('释放真实页面只唤醒同空间的满页等待，保留预热和其他空间的等待', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-wake-space-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'queue.json');
  const rows = Array.from({ length: 4 }, (_, i) => ({ row: i+2, sequence: i+1, name: '软膜任务'+i,
    sheetId: '2VfYKk', category: '软膜', videoId: String(1000000000+i), publicationMode: '创建星图',
    checked: true, aiGenerated: '否', status: '', result: i === 3 ? R.preheat : R.capacity }));
  const requests = rows.map((row, i) => ({ row: row.row, identity: { ...row }, event: { id: 'job'+i },
    notBefore: i ? 60000 : 0, capacityUntil: 60000, capacityRetries: 1,
    capacitySpace: i === 2 ? '星图客户-软膜-2VfYKk-1000000002' : '"星图客户-软膜-2VfYKk-1000000001".'  }));
  writeFileSync(path, JSON.stringify({ requests }));
  const trigger = createSheetTrigger({ path, readRows: () => rows, now: () => 100, authorized: () => true,
    write: (row, value) => { rows.find(r => r.row === row).result = value; },
    run: async options => { options.onPagesReleased('星图客户-软膜-2VfYKk-1000000001', 2); rows[0].status = '已投稿'; return { status: '已投稿' }; } });
  await trigger.processRequest('job0');
  assert.deepEqual(JSON.parse(readFileSync(path)).requests.map(x => x.notBefore), [100, 60000, 60000]);
});

test('单品无其他品竞争时直接吃满十二并发一轮到底，待发布旧单共享同池十二上限', { timeout: 4000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-unified-soft-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rows = Array.from({ length: 13 }, (_, i) => ({
    category: '软膜', sheetId: '2VfYKk', row: i + 2, sequence: i + 1, videoId: String(1000000000 + i),
    name: '软膜素材' + i, publicationMode: '创建星图', aiGenerated: '是', checked: true,
    status: i === 3 ? '待发布' : '', taskId: i === 3 ? '104' : '', orderId: i === 3 ? '204' : '',
  }));
  const entered = rows.map(() => Promise.withResolvers());
  const releases = rows.map(() => Promise.withResolvers());
  const active = new Set();
  let peak = 0;
  const trigger = createSheetTrigger({ path: join(dir, 'queue.json'), readRows: () => rows.map(r => ({ ...r })), authorized: () => true,
    pollInterval: 5, write: (row, value) => { rows[row - 2].result = value; },
    run: async options => {
      assert.equal(options.deferReadyPost, undefined);
      assert.equal(options.trialSpace, undefined);
      assert.equal(options.through, '已投稿');
      const idx = options.identity.sequence - 1;
      active.add(idx);
      peak = Math.max(peak, active.size);
      entered[idx].resolve();
      await releases[idx].promise;
      active.delete(idx);
      rows[idx].status = '已投稿';
      return { status: '已投稿' };
    } });
  const [event] = trigger.watch();
  const batch = trigger.processBatch(event.id);
  const firstWaveExpected = [0, 1, 2, 4, 5, 6, 7, 8, 9, 10, 11, 12];
  try {
    // 12 empty-status rows enter wave 1 for a single product; row 3 ('待发布') waits for slot 12
    await Promise.all(firstWaveExpected.map(i => entered[i].promise));
    assert.deepEqual(active, new Set(firstWaveExpected));
    releases[0].resolve();
    await entered[3].promise;
    assert.deepEqual(active, new Set([1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12]));
    assert.equal(peak, 12);
  } finally {
    releases.forEach(r => r.resolve());
  }
  const result = await batch;
  assert.equal(result.companions.length, 12);
  assert.equal(peak, 12);
  assert.ok(rows.every(row => row.status === '已投稿' && row.result === R.submitted));
});

test('独立投稿核实回写后，旧暂停请求自动核销', t => {
  const { watch, row, path } = fixture(t);
  const [event] = watch();
  const queue = JSON.parse(readFileSync(path));
  queue.requests[0].blocked = true;
  writeFileSync(path, JSON.stringify(queue));
  row.status = '已投稿';
  row.result = R.submitted;
  assert.deepEqual(watch(), []);
  assert.equal(existsSync(path), false);
});

test('原任务已有待核对作品时撤下上传请求并保留原勾选', async t => {
  const { watch, row, path, processRequest, resumeReceived, invoked } = fixture(t);
  const [event] = watch();
  row.result = '已暂停｜原任务已有作品，待核对同单归属（品牌广告审核未通过）';
  await processRequest(event.id);
  assert.equal(existsSync(path), false);
  assert.deepEqual(watch(), []);
  const target = { row: row.row, sheetId: row.sheetId, videoId: row.videoId };
  assert.deepEqual(resumeReceived([target], { rebind: true }).skipped, [target]);
  assert.equal(row.checked, true);
  assert.deepEqual(invoked, []);
});

test('指定实单提前重试满页等待复用原事件，保留唯一请求', t => {
  const { watch, row, path, resumeReceived } = fixture(t);
  watch();
  const q = JSON.parse(readFileSync(path));
  const item = q.requests[0];
  item.notBefore = Date.now() + 60000;
  Object.assign(item, { capacityRetries: 1, capacityUntil: item.notBefore });
  writeFileSync(path, JSON.stringify(q));
  writeFileSync(path + '.consumed', JSON.stringify([{ row: row.row, identity: item.identity }]));
  row.result = R.capacity;
  const target = { row: row.row, sheetId: row.sheetId, videoId: row.videoId };
  assert.equal(resumeReceived([target], { retryCapacity: true }).resumed.length, 1);
  const restored = JSON.parse(readFileSync(path)).requests;
  assert.equal(restored.length, 1);
  assert.equal(restored[0].event.id, item.event.id);
  assert.ok(restored[0].notBefore <= Date.now());
});

test('预热等待在夜间或零点开放时间自动对齐早上 10:00，并支持提前唤醒预热请求', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-preheat-10am-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'queue.json');
  let clock = Date.parse('2026-12-08T23:55:00+08:00');
  const t1000NextDay = Date.parse('2026-12-09T10:00:00+08:00');
  const t0000AfterNext = Date.parse('2026-12-10T00:00:00+08:00');
  const t1000AfterNext = Date.parse('2026-12-10T10:00:00+08:00');
  let opensAt;
  const row = {
    category: '软膜', sheetId: '2VfYKk', row: 102, sequence: 101, videoId: '1000338281',
    name: '软膜预热单', publicationMode: '创建星图', aiGenerated: '是', checked: true, status: '',
  };
  const trigger = createSheetTrigger({
    path,
    quietHours: true,
    now: () => clock,
    readRows: () => [{ ...row }],
    authorized: () => true,
    write: (_, val) => { row.result = val; },
    run: async () => ({ status: '预热中', next: 'enrolled', opensAt }),
  });

  // 23:55 退避 20 分钟本会落入 00:15 零点时段，自动对齐到次日 10:00
  const [first] = trigger.watch();
  const q0 = JSON.parse(readFileSync(path));
  q0.requests[0].preheatChecks = 2;
  writeFileSync(path, JSON.stringify(q0));
  writeFileSync(path + '.consumed', JSON.stringify([{ row: row.row, identity: q0.requests[0].identity }]));
  await trigger.processRequest(first.id);
  assert.equal(JSON.parse(readFileSync(path)).requests[0].notBefore, t1000NextDay);

  // 即便 opensAt 返回次日零点 00:00，也对齐到次日早上 10:00，并可通过 retryPreheat 立即唤醒
  clock = t1000NextDay;
  opensAt = t0000AfterNext;
  const [second] = trigger.watch();
  await trigger.processRequest(second.id);
  assert.equal(JSON.parse(readFileSync(path)).requests[0].notBefore, t1000AfterNext);

  const target = { sheetId: row.sheetId, row: row.row, videoId: row.videoId };
  assert.equal(trigger.resumeReceived([target], { retryPreheat: true }).resumed.length, 1);
  const awakened = JSON.parse(readFileSync(path)).requests[0];
  assert.equal(awakened.notBefore, clock);
  assert.equal(awakened.preheatChecks, undefined);
});

test('飞书编辑推送触发短暂 watch 持锁查表期间，processBatch 等待锁释放后无缝接管不丢单', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-watch-lock-handoff-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'queue.json');
  const row = {
    category: '软膜', sheetId: '2VfYKk', row: 106, sequence: 105, videoId: '1000338327',
    name: '软膜接管测试', publicationMode: '创建星图', aiGenerated: '是', checked: true, status: '',
  };
  const trigger = createSheetTrigger({
    path,
    pollInterval: 10,
    readRows: () => [{ ...row }],
    authorized: () => true,
    write: (_, val) => { row.result = val; },
    run: async () => { row.status = '已投稿'; return { status: '已投稿' }; },
  });
  const [event] = trigger.watch();
  // 模拟飞书推送触发的短暂 watch 进程正持有锁
  writeFileSync(`${path}.worker`, JSON.stringify({ pid: process.pid, role: 'watch' }));
  setTimeout(() => { try { rmSync(`${path}.worker`, { force: true }); } catch {} }, 40);
  const result = await trigger.processBatch(event.id);
  assert.equal(result.row, 106);
  assert.equal(row.status, '已投稿');
  assert.equal(row.result, R.submitted);
});

test('同一单的中间进度合并写入，完成后不回写迟到进度', { timeout: 2500 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-display-batch-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { category: '软膜', sheetId: '2VfYKk', row: 2, sequence: 1, videoId: '1000000001',
    name: '软膜进度测试', publicationMode: '创建星图', aiGenerated: '否', checked: true, status: '' };
  const seen = [];
  const progress = Promise.withResolvers();
  const trigger = createSheetTrigger({ path: join(directory, 'queue.json'), readRows: () => [{ ...row }],
    authorized: () => true, pollInterval: 5, write: (_, result) => {
      seen.push(result);
      row.result = result;
      if (result === R.upload) progress.resolve();
    }, run: async options => {
      options.onStage('source-verified');
      options.onStage('video-ready');
      await progress.promise;
      options.onStage('posted');
      row.status = '已投稿';
      return { status: '已投稿' };
    } });
  const [event] = trigger.watch();
  await trigger.processBatch(event.id);
  assert.ok(seen.includes(R.upload));
  assert.ok(!seen.includes(R.source));
  assert.equal(seen.at(-1), R.submitted);
});

test('三品类首波十二单批量准入仅做一轮保护校验与两轮整表读取', { timeout: 5000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-twelve-orders-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const categories = [
    { category: '软膜', sheetId: '2VfYKk' },
    { category: '抛光', sheetId: originalSheet },
    { category: '眼膜', sheetId: '2VfYKl' },
  ];
  const rows = categories.flatMap(({ category, sheetId }, c) =>
    Array.from({ length: 4 }, (_, i) => ({
      category, sheetId, row: i + 2, sequence: i + 1,
      videoId: String(1000000000 + c * 10 + i), name: `${category}成片${i}`,
      publicationMode: '创建星图', aiGenerated: '是', checked: true, status: '',
    })));
  const entered = new Set();
  let reads = 0;
  let checks = 0;
  const allStarted = Promise.withResolvers();
  const trigger = createSheetTrigger({
    path: join(dir, 'queue.json'),
    readRows: () => { reads++; return rows.map(row => ({ ...row })); },
    authorized: () => { checks++; return true; },
    pollInterval: 5,
    write: (r, value, sheetId) => { rows.find(item => item.sheetId === sheetId && item.row === r).result = value; },
    run: async ({ identity }) => {
      entered.add(`${identity.sheetId}:${identity.videoId}`);
      if (entered.size === 12) {
        assert.equal(checks, 3);
        assert.equal(reads, 2);
        allStarted.resolve();
      }
      await allStarted.promise;
      rows.find(row => row.videoId === identity.videoId).status = '已投稿';
      return { status: '已投稿' };
    },
  });
  const [event] = trigger.watch();
  reads = 0;
  checks = 0;
  const result = await trigger.processBatch(event.id);
  assert.equal(result.companions.length, 11);
  assert.equal(entered.size, 12);
});

test('多条到期预热订单在同一轮批量准入，且优先让位给新勾选普通单', { timeout: 4000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-batch-preheat-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'queue.json');
  const rows = [
    ...Array.from({ length: 3 }, (_, i) => ({
      category: '软膜', sheetId: '2VfYKk', row: i + 2, sequence: i + 1, videoId: String(1000000100 + i),
      name: '预热单' + i, publicationMode: '创建星图', aiGenerated: '是', checked: true, status: '', result: R.preheat,
    })),
    {
      category: '软膜', sheetId: '2VfYKk', row: 10, sequence: 9, videoId: '1000000199',
      name: '新普通单', publicationMode: '创建星图', aiGenerated: '是', checked: true, status: '', result: '',
    },
  ];
  const requests = rows.slice(0, 3).map((row, i) => ({
    row: row.row, identity: { ...row }, event: { id: 'preheat-' + i, type: 'order.requested', subject: `row-${row.row}` },
    preheatChecks: 2, notBefore: 0,
  }));
  writeFileSync(path, JSON.stringify({ requests }));
  writeFileSync(path + '.consumed', JSON.stringify(rows.slice(0, 3).map(row => ({ identity: row, row: row.row }))));

  const startedOrder = [];
  const allFourEntered = Promise.withResolvers();
  const trigger = createSheetTrigger({
    path,
    readRows: async () => rows.map(row => ({ ...row })),
    authorized: async () => true,
    write: async (r, value) => { rows.find(item => item.row === r).result = value; },
    pollInterval: 5,
    run: async ({ identity }) => {
      startedOrder.push(identity.videoId);
      if (startedOrder.length === 4) allFourEntered.resolve();
      await allFourEntered.promise;
      rows.find(item => item.videoId === identity.videoId).status = '已投稿';
      return { status: '已投稿' };
    },
  });
  const batchResult = await trigger.processBatch('preheat-0');
  assert.equal(batchResult.companions.length, 3);
  assert.equal(startedOrder.length, 4);
  // Request event ('preheat-0') + new normal click ('1000000199') reserve before remaining preheat candidates ('1000000101', '1000000102')
  assert.deepEqual(startedOrder, ['1000000100', '1000000199', '1000000101', '1000000102']);
});

test('北京时间 00:00–10:00 夜间休眠时段停止轮询与发单，10:00 到点自动恢复', async t => {
  const t0000 = Date.parse('2026-12-09T00:00:00+08:00');
  const t0330 = Date.parse('2026-12-09T03:30:00+08:00');
  const t0959 = Date.parse('2026-12-09T09:59:59+08:00');
  const t1000 = Date.parse('2026-12-09T10:00:00+08:00');
  const t2359 = Date.parse('2026-12-09T23:59:59+08:00');
  assert.equal(isXingtuQuietHours(t0000), true);
  assert.equal(isXingtuQuietHours(t0330), true);
  assert.equal(isXingtuQuietHours(t0959), true);
  assert.equal(isXingtuQuietHours(t1000), false);
  assert.equal(isXingtuQuietHours(t2359), false);
  assert.equal(nextXingtuOpenTime(t0330), t1000);
  assert.deepEqual(await wakeWorkbook('夜间测试', { now: () => t0330 }), { skipped: '夜间休眠时段（00:00–10:00）' });

  const dir = mkdtempSync(join(tmpdir(), 'xingtu-quiet-hours-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'queue.json');
  let clock = t2359;
  let reads = 0;
  let runs = 0;
  const row = {
    category: '抛光', sheetId: originalSheet, row: 2, sequence: 1, videoId: '1000999001',
    name: '夜间测试单', publicationMode: '创建星图', aiGenerated: '是', checked: true, status: '',
  };
  const trigger = createSheetTrigger({
    path,
    quietHours: true,
    now: () => clock,
    readRows: () => { reads++; return [{ ...row }]; },
    authorized: () => true,
    write: (_, val) => { row.result = val; },
    run: async () => { runs++; row.status = '已投稿'; return { status: '已投稿' }; },
  });

  // 23:59 入队，随后跨入 00:00 夜间休眠：watch 不查表，processRequest 自动推迟至 10:00
  const [event] = trigger.watch();
  clock = t0000;
  const beforeReads = reads;
  assert.deepEqual(trigger.watch(), []);
  assert.equal(reads, beforeReads);
  const deferred = await trigger.processRequest(event.id);
  assert.match(deferred.status, /10:00/);
  assert.equal(runs, 0);
  assert.equal(JSON.parse(readFileSync(path, 'utf8')).requests[0].notBefore, t1000);

  // 10:00 到点后自动恢复派发并完成投稿
  clock = t1000;
  const [morning] = trigger.watch();
  await trigger.processRequest(morning.id);
  assert.equal(runs, 1);
  assert.equal(row.result, R.submitted);
});

test('轮询自动回炉恢复遗留收到与未锁定暂停行，跳过招募已截止和已硬停行', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-auto-requeue-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'queue.json');
  const rows = [
    { category: '眼膜', sheetId: '2VfYKl', row: 2, sequence: 1, videoId: '1000100001', name: '遗留收到单',
      publicationMode: '已有星图', taskId: '7710000000000000001', aiGenerated: '是', checked: true, status: '待发布', result: R.received },
    { category: '抛光', sheetId: originalSheet, row: 3, sequence: 2, videoId: '1000100002', name: '上传暂停单',
      publicationMode: '已有星图', taskId: '7710000000000000002', aiGenerated: '是', checked: true, status: '', result: R.uploadError },
    { category: '软膜', sheetId: '2VfYKk', row: 4, sequence: 3, videoId: '1000100003', name: '招募截止单',
      publicationMode: '创建星图', aiGenerated: '是', checked: true, status: '', result: R.expired },
    { category: '软膜', sheetId: '2VfYKk', row: 5, sequence: 4, videoId: '1000100004', name: '硬停单',
      publicationMode: '创建星图', aiGenerated: '是', checked: true, status: '', result: R.customerError },
  ];
  writeFileSync(path + '.consumed', JSON.stringify(rows.map((r, idx) => ({
    row: r.row,
    identity: {
      sequence: r.sequence, videoId: r.videoId, name: r.name, category: r.category,
      publicationMode: r.publicationMode, taskId: r.taskId, sheetId: r.sheetId,
    },
    ...(idx === 3 ? { halted: true } : {}),
  }))));
  const finished = [];
  const trigger = createSheetTrigger({
    path,
    readRows: () => rows.map(r => ({ ...r })),
    authorized: () => true,
    write: (r, val, sid) => { rows.find(item => item.sheetId === sid && item.row === r).result = val; },
    run: async ({ identity }) => {
      finished.push(identity.videoId);
      rows.find(item => item.videoId === identity.videoId).status = '已投稿';
      return { status: '已投稿' };
    },
  });
  const [first] = trigger.watch();
  await trigger.processBatch(first.id);
  assert.deepEqual(finished.sort(), ['1000100001', '1000100002']);
  assert.deepEqual(trigger.watch(), []);
});

test('多品类共享十二槽位公平分流，其他品办完后空位即时借给单品跑满十二并发', { timeout: 4000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-dynamic-lend-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rows = [
    ...Array.from({ length: 2 }, (_, i) => ({
      category: '抛光', sheetId: originalSheet, row: i + 2, sequence: i + 1,
      videoId: String(1000200000 + i), name: '抛光单' + i,
      publicationMode: '创建星图', aiGenerated: '是', checked: true, status: '',
    })),
    ...Array.from({ length: 13 }, (_, i) => ({
      category: '软膜', sheetId: '2VfYKk', row: i + 2, sequence: i + 1,
      videoId: String(1000300000 + i), name: '软膜单' + i,
      publicationMode: '创建星图', aiGenerated: '是', checked: true, status: '',
    })),
  ];
  const entered = rows.map(() => Promise.withResolvers());
  const releases = rows.map(() => Promise.withResolvers());
  const active = new Set();
  const trigger = createSheetTrigger({
    path: join(dir, 'queue.json'),
    readRows: () => rows.map(r => ({ ...r })),
    authorized: () => true,
    pollInterval: 5,
    write: (r, val, sid) => { rows.find(item => item.sheetId === sid && item.row === r).result = val; },
    run: async ({ identity }) => {
      const idx = rows.findIndex(item => item.videoId === identity.videoId);
      active.add(idx);
      entered[idx].resolve();
      await releases[idx].promise;
      active.delete(idx);
      rows[idx].status = '已投稿';
      return { status: '已投稿' };
    },
  });
  const [event] = trigger.watch();
  const batch = trigger.processBatch(event.id);
  try {
    // Wave 1: 抛光仅 2 单全部准入（0,1），软膜自动分得剩余 10 个槽位（2..11），共 12 并发
    const wave1 = [0, 1, 2, 3, 4, 5, 6, 7, 8, 9, 10, 11];
    await Promise.all(wave1.map(i => entered[i].promise));
    assert.deepEqual(active, new Set(wave1));
    // 抛光 2 单完成后，释放出的 2 个槽位立即全部借给软膜（12,13），软膜单品达到 12 并发
    releases[0].resolve();
    releases[1].resolve();
    await Promise.all([entered[12].promise, entered[13].promise]);
    assert.deepEqual(active, new Set([2, 3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13]));
    releases[2].resolve();
    await entered[14].promise;
    assert.deepEqual(active, new Set([3, 4, 5, 6, 7, 8, 9, 10, 11, 12, 13, 14]));
  } finally {
    releases.forEach(r => r.resolve());
  }
  const out = await batch;
  assert.equal(out.companions.length, 14);
  assert.ok(rows.every(r => r.result === R.submitted));
});

test('飞书行身份暂时不匹配时暂停，原身份唯一恢复后续跑原请求', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-row-identity-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'queue.json');
  const identity = { sheetId: '2VfYKk', category: '软膜', sequence: 237,
    videoId: '1000340840', name: '原成片', publicationMode: '创建星图' };
  const row = { ...identity, row: 238, name: '暂时不匹配', checked: true, aiGenerated: '是', result: R.queued };
  const event = { id: 'original-request', type: 'order.requested', subject: 'row-238' };
  writeFileSync(path, JSON.stringify({ requests: [{ identity, row: row.row, event }] }));
  writeFileSync(path + '.consumed', JSON.stringify([{ identity, row: row.row }]));
  const trigger = createSheetTrigger({ path, readRows: () => [row], authorized: () => true });
  assert.deepEqual(trigger.watch(), []);
  assert.equal(JSON.parse(readFileSync(path)).requests[0].blocked, true);
  assert.deepEqual(trigger.watch(), []);
  row.name = identity.name;
  const [resumed] = trigger.watch();
  assert.equal(resumed.subject, event.subject);
  assert.notEqual(resumed.id, event.id);
  const [queued] = JSON.parse(readFileSync(path)).requests;
  assert.deepEqual(queued.identity, identity);
  assert.equal(queued.blocked, undefined);
});

test('已选片的编辑页卡点与超时暂停在冷却到期后无需外部 Codex 事件即可自动续跑，真资料冲突仍保持暂停', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-self-heal-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const editorRow = {
    category: '软膜', sheetId: '2VfYKk', row: 125, sequence: 124,
    videoId: '1000338574', name: '软膜话题测试', publicationMode: '创建星图',
    checked: true, aiGenerated: '是', status: '',
  };
  const mismatchRow = {
    category: '抛光', sheetId: originalSheet, row: 131, sequence: 130,
    videoId: '1000293249', name: '名称冲突测试', publicationMode: '已有星图', taskId: '7717204150266986523',
    checked: true, aiGenerated: '是', status: '',
  };
  const missingModeRow = {
    category: '抛光', sheetId: originalSheet, row: 148, sequence: 147,
    videoId: '1000338600', name: '后补发布形式', publicationMode: '', taskId: '7716966117365366822',
    checked: true, aiGenerated: '是', status: '',
  };
  const rows = [editorRow, mismatchRow, missingModeRow];
  let clock = 0;
  let editorPass = 0;
  const trigger = createSheetTrigger({
    path: join(dir, 'queue.json'),
    now: () => clock,
    wait: async () => {},
    readRows: () => rows.map(r => ({ ...r })),
    authorized: () => true,
    write: (row, val, sid) => { rows.find(item => item.sheetId === sid && item.row === row).result = val; },
    workflow: {
      execute: (_cmd, { identity }) => {
        if (identity.videoId === editorRow.videoId) {
          return {
            next: 'video-ready',
            receipts: { ordered: { taskId: '7717204512557858866' } },
            pending: { stage: 'video-ready', attempt: { selected: true, orderId: '7717205199382937651', page: 'p3' } },
          };
        }
        return { next: 'source-verified', receipts: {}, pending: null };
      },
    },
    run: async ({ identity }) => {
      if (identity.videoId === mismatchRow.videoId) {
        throw new Error('红魔方成片名称与飞书登记不一致');
      }
      if (identity.videoId === missingModeRow.videoId) {
        if (!identity.publicationMode) throw new Error('请为飞书第 148 行选择发布形式');
        missingModeRow.status = '已投稿';
        return { status: '已投稿' };
      }
      editorPass++;
      if (editorPass <= 6) {
        throw new Error('未找到唯一话题候选 #造物者软膜，请在编辑器确认后续跑');
      }
      editorRow.status = '已投稿';
      return { status: '已投稿' };
    },
  });

  // 第 1 轮（含轮内重试）+ 1m + 5m 自动重试后进入暂停冷却，同时附带 verifiedSheet 与 recovery
  for (const waitMinutes of [1, 5]) {
    const [ev] = trigger.watch();
    await trigger.processBatch(ev.id);
    clock += waitMinutes * 60_000;
  }
  const [third] = trigger.watch();
  const paused = await trigger.processRequest(third.id);
  const detail = JSON.parse(paused.review.detail);
  assert.equal(detail.recovery.action, 'resume');
  assert.equal(detail.verifiedSheet.checked, true);
  assert.equal(detail.automaticRetry, true);
  // 冷却未到期时不会立即重排
  assert.deepEqual(trigger.watch(), []);

  // 即使后台 Codex 未回传恢复事件，15 分钟冷却到期后自动回炉办完；真名称冲突单仍保持硬停
  clock += 15 * 60_000;
  const [healed] = trigger.watch();
  await trigger.processBatch(healed.id);
  assert.equal(editorRow.status, '已投稿');
  assert.equal(mismatchRow.status, '');
  assert.deepEqual(trigger.watch(), []);

  // 先勾选后补齐「发布形式」的行，补齐后无需取消重勾即可自动接单完成
  missingModeRow.publicationMode = '已有星图';
  const [modeReady] = trigger.watch();
  assert.equal(modeReady.subject, 'row-148');
  await trigger.processRequest(modeReady.id);
  assert.equal(missingModeRow.status, '已投稿');
});

test('后台批次锁存活期间跳过飞书编辑推送自激唤醒', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-wake-guard-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const workerPath = join(dir, 'sheet-trigger.json.worker');
  writeFileSync(workerPath, JSON.stringify({ pid: process.pid, role: 'batch' }));
  assert.equal(isActiveBatchWorker(workerPath), true);
  const skipped = await wakeWorkbook('飞书推送登记表编辑', {
    enforceQuietHours: false,
    workerPath,
  });
  assert.match(skipped.skipped, /批次正在运行/);

  // watch 角色或已退出 PID 不阻塞编辑唤醒判定
  writeFileSync(workerPath, JSON.stringify({ pid: process.pid, role: 'watch' }));
  assert.equal(isActiveBatchWorker(workerPath), false);
  writeFileSync(workerPath, JSON.stringify({ pid: 99999999, role: 'batch' }));
  assert.equal(isActiveBatchWorker(workerPath), false);

});

test('首轮确定性可恢复超时走三分钟本地冷却自愈免调 Codex，重复冷却失败与真异常升级 Codex', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-fast-cooldown-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const timeoutRow = {
    category: '软膜', sheetId: '2VfYKk', row: 88, sequence: 87,
    videoId: '1000338888', name: '三分钟自愈测试', publicationMode: '创建星图',
    checked: true, aiGenerated: '是', status: '',
  };
  const conflictRow = {
    category: '抛光', sheetId: originalSheet, row: 89, sequence: 88,
    videoId: '1000338889', name: '真异常立即升级', publicationMode: '已有星图', taskId: '7717204150266986523',
    checked: true, aiGenerated: '是', status: '',
  };
  let clock = 0;
  let shouldFailTimeoutRow = true;
  const trigger = createSheetTrigger({
    path: join(dir, 'queue.json'),
    now: () => clock,
    wait: async () => {},
    readRows: () => [{ ...timeoutRow }, { ...conflictRow }],
    authorized: () => true,
    write: (row, val, sid) => {
      const target = [timeoutRow, conflictRow].find(item => item.sheetId === sid && item.row === row);
      if (target) target.result = val;
    },
    workflow: {
      execute: (_cmd, { identity }) => identity.videoId === timeoutRow.videoId
        ? { next: 'form-ready', receipts: { 'source-verified': {} }, pending: null }
        : { next: 'source-verified', receipts: {}, pending: null },
    },
    run: async ({ identity }) => {
      if (identity.videoId === conflictRow.videoId) {
        throw new Error('红魔方成片名称与飞书登记不一致');
      }
      if (shouldFailTimeoutRow) {
        throw new Error('page.waitForFunction timed out after 15000ms on page p2');
      }
      timeoutRow.status = '已投稿';
      return { status: '已投稿' };
    },
  });

  // 跑完 1m + 5m 退避后进入第 1 次暂停冷却（3 分钟）
  for (const mins of [1, 5]) {
    const [ev] = trigger.watch();
    await trigger.processRequest(ev.id);
    clock += mins * 60_000;
  }
  const [third] = trigger.watch();
  const firstPaused = await trigger.processRequest(third.id);
  // 首轮确定性恢复不升级给 Codex CLI（省去 2 分钟大模型空转）
  assert.equal(shouldEscalateReviewToCodex(firstPaused.review), false);

  // 真资料冲突立即升级给 Codex CLI 报告人工
  const [conflictEv] = trigger.watch();
  const conflictPaused = await trigger.processRequest(conflictEv.id);
  assert.equal(shouldEscalateReviewToCodex(conflictPaused.review), true);

  // 3 分钟冷却到期后自动出队；若再次耗尽进入第 2 次冷却，则升级 Codex CLI
  clock += 3 * 60_000;
  const [autoResumed] = trigger.watch();
  assert.equal(autoResumed.subject, 'row-88');
  for (const mins of [1, 5]) {
    const [ev] = trigger.watch();
    await trigger.processRequest(ev.id);
    clock += mins * 60_000;
  }
  const [secondExhausted] = trigger.watch();
  const secondPaused = await trigger.processRequest(secondExhausted.id);
  assert.equal(shouldEscalateReviewToCodex(secondPaused.review), true);

  // 第 2 次冷却（15 分钟）到期后页面恢复正常，仍能自愈办完
  shouldFailTimeoutRow = false;
  clock += 15 * 60_000;
  const [healed] = trigger.watch();
  await trigger.processRequest(healed.id);
  assert.equal(timeoutRow.status, '已投稿');
});

test('十二并发满槽运行期间暂停无槽位空轮询，任一槽位释放后即时补单', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-no-full-slot-poll-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rows = Array.from({ length: 3 }, (_, i) => ({
    category: '软膜', sheetId: '2VfYKk', row: i + 2, sequence: i + 1,
    videoId: String(1000999000 + i), name: `满槽防空轮询${i}`,
    publicationMode: '创建星图', aiGenerated: '是', checked: true, status: '',
  }));
  let reads = 0;
  const entered = rows.map(() => Promise.withResolvers());
  const releases = rows.map(() => Promise.withResolvers());
  const trigger = createSheetTrigger({
    path: join(dir, 'queue.json'),
    maxConcurrency: 2,
    pollInterval: 10,
    readRows: () => { reads++; return rows.map(r => ({ ...r })); },
    authorized: () => true,
    write: (row, val) => { rows.find(r => r.row === row).result = val; },
    run: async ({ identity }) => {
      const idx = rows.findIndex(r => r.videoId === identity.videoId);
      entered[idx].resolve();
      await releases[idx].promise;
      rows[idx].status = '已投稿';
      return { status: '已投稿' };
    },
  });
  const [ev] = trigger.watch();
  const batchPromise = trigger.processBatch(ev.id);
  await Promise.all([entered[0].promise, entered[1].promise]);
  const readsAtFullCapacity = reads;
  await new Promise(resolve => setTimeout(resolve, 60));
  // 满槽且无待刷新的过程进度时，即使经过 6 个 pollInterval 也不发起无意义的飞书全表读取
  assert.equal(reads, readsAtFullCapacity);
  releases[0].resolve();
  await entered[2].promise;
  releases[1].resolve();
  releases[2].resolve();
  await batchPromise;
  assert.ok(rows.every(r => r.result === R.submitted));
});

test('品类限流约束已运行与本轮预留的订单，其他品类仍可领取', { timeout: 3000 }, async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-category-slots-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const rows = ['泥膜', '泥膜', '软膜'].map((category, index) => ({
    category, sheetId: category === '泥膜' ? '2VfYKm' : '2VfYKk',
    row: index + 2, sequence: index + 1, videoId: String(1000999100 + index),
    name: `成片 ${index + 1}`, publicationMode: '创建星图', aiGenerated: '否', checked: true, status: '',
  }));
  const running = new Set();
  const entered = rows.map(() => Promise.withResolvers());
  const releases = rows.map(() => Promise.withResolvers());
  const trigger = createSheetTrigger({
    path: join(dir, 'queue.json'),
    categoryConcurrency: category => category === '泥膜' ? 1 : undefined,
    pollInterval: 5,
    readRows: () => rows.map(row => ({ ...row })),
    authorized: () => true,
    write: (row, result) => { rows.find(item => item.row === row).result = result; },
    run: async ({ identity }) => {
      const index = rows.findIndex(row => row.videoId === identity.videoId);
      running.add(index);
      entered[index].resolve();
      await releases[index].promise;
      rows[index].status = '已投稿';
      return { status: '已投稿' };
    },
  });
  const [event] = trigger.watch();
  const batch = trigger.processBatch(event.id);
  try {
    await Promise.all([entered[0].promise, entered[2].promise]);
    await new Promise(resolve => setTimeout(resolve, 30));
    assert.deepEqual([...running].sort(), [0, 2]);
    releases[0].resolve();
    await entered[1].promise;
  } finally {
    releases.forEach(release => release.resolve());
    await batch;
  }
  assert.ok(rows.every(row => row.result === R.submitted));
});

test('红魔方查无成片ID与同表已投重复成片直接在飞书触发结果列写明具体错误原因，且跨表同步跳过历史已占用任务ID', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-explicit-sheet-errors-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const postedRow = {
    category: '软膜', sheetId: '2VfYKk', row: 87, sequence: 86,
    videoId: '1000337845', name: '261208 李淳晶【LH组】砸场子',
    publicationMode: '创建星图', aiGenerated: '是', checked: true, status: '结果公示中', result: R.submitted,
  };
  const duplicateRow = {
    category: '软膜', sheetId: '2VfYKk', row: 142, sequence: 141,
    videoId: '1000337845', name: '261208 李淳晶【LH组】砸场子',
    publicationMode: '创建星图', aiGenerated: '是', checked: true, status: '',
  };
  const missingIdRow = {
    category: '软膜', sheetId: '2VfYKk', row: 161, sequence: 160,
    videoId: '1000339080', name: '12.9-【XZ组】-之琦-补药讨厌老婆促',
    publicationMode: '创建星图', aiGenerated: '是', checked: true, status: '',
  };
  const rows = [postedRow, duplicateRow, missingIdRow];
  const trigger = createSheetTrigger({
    path: join(dir, 'queue.json'),
    readRows: () => rows.map(r => ({ ...r })),
    authorized: () => true,
    write: (rowNum, val) => { rows.find(r => r.row === rowNum).result = val; },
    run: async ({ identity }) => {
      if (identity.videoId === '1000339080') {
        throw new Error('红魔方按成片 ID 未返回唯一匹配：查无成片ID 1000339080');
      }
      throw new Error('duplicate row should not invoke browser run');
    },
  });

  const [ev1] = trigger.watch();
  await trigger.processRequest(ev1.id);
  const [ev2] = trigger.watch();
  await trigger.processRequest(ev2.id);

  assert.equal(duplicateRow.result, '已暂停｜成片ID 1000337845 与本表第87行重复（结果公示中）');
  assert.equal(missingIdRow.result, '已暂停｜红魔方查无成片ID 1000339080，请核对成片ID');

  // sharedTaskSlot 遇到历史已占用任务 ID 时直接拒绝重复同步
  const table = [
    ['品类', '红魔方成片 ID', '成片名称', '发布形式', '星图任务 ID', '抖音订单 ID', '流程状态', '触发结果'],
    ['抛光', '1000313756', '待配任务视频', '已有星图', '', '', '', R.waitingId],
  ];
  assert.equal(sharedTaskSlot(table, '抛光', '7716965487200747530', new Set(['7716965487200747530'])), null);
  assert.equal(sharedTaskSlot(table, '抛光', '7717280149774925851', new Set(['7716965487200747530']))?.row, 2);
});

test('合并后单列「流程状态」（移除独立触发结果列并预留卡审截图列）全生命周期无损投射、次日额度唤醒与跨表分单兼容', async () => {
  const { formatUnifiedLifecycleCell, parseRegistrationTable, projectUnifiedLifecycleCell } = await import('./registration.mjs');

  const unifiedHeader = [
    '序号', '填表时间', '品类', '红魔方成片 ID', '成片名称', '指定标题',
    '是否含AI生成', '发布形式', '启动星图', '星图任务 ID', '抖音订单 ID', '流程状态', '卡审截图',
  ];

  // 1. 各阶段单元格投射验证
  assert.deepEqual(projectUnifiedLifecycleCell(''), { status: '', result: '' });
  assert.deepEqual(projectUnifiedLifecycleCell(R.enroll), { status: '', result: R.enroll });
  assert.deepEqual(projectUnifiedLifecycleCell('已暂停｜红魔方查无成片ID 1000339080，请核对成片ID'), {
    status: '',
    result: '已暂停｜红魔方查无成片ID 1000339080，请核对成片ID',
  });
  assert.deepEqual(projectUnifiedLifecycleCell('待发布'), { status: '待发布', result: R.publish });
  assert.deepEqual(projectUnifiedLifecycleCell(`待发布｜${R.dailyLimit}`), { status: '待发布', result: R.dailyLimit });
  assert.deepEqual(projectUnifiedLifecycleCell(`待发布｜${R.queued}`), { status: '待发布', result: R.queued });
  assert.deepEqual(projectUnifiedLifecycleCell('客户确认中'), { status: '客户确认中', result: R.submitted });
  assert.deepEqual(projectUnifiedLifecycleCell('被拒绝（审核未通过）'), { status: '被拒绝（审核未通过）', result: R.rejected });
  assert.deepEqual(projectUnifiedLifecycleCell('被拒绝｜客服未通过（资质不符）'), { status: '被拒绝｜客服未通过（资质不符）', result: R.rejected });

  // 2. 格式化回写保护：待发布前缀不丢失，终态审核进展不被「完成｜已投稿」覆盖
  assert.equal(formatUnifiedLifecycleCell('', R.queued), R.queued);
  assert.equal(formatUnifiedLifecycleCell('待发布', R.dailyLimit), `待发布｜${R.dailyLimit}`);
  assert.equal(formatUnifiedLifecycleCell('待发布', R.queued), `待发布｜${R.queued}`);
  assert.equal(formatUnifiedLifecycleCell('客户确认中', R.submitted), '客户确认中');
  assert.equal(formatUnifiedLifecycleCell('被拒绝（审核未通过）', R.rejected), '被拒绝（审核未通过）');

  // 3. parseRegistrationTable 与 sharedTaskSlot 在无「触发结果」列的新表头下正常解析和分配槽位
  const tableValues = [
    unifiedHeader,
    [1, '12.9', '抛光', '1000293249', '1020 朱嘉怡 毛孔吸尘器', '', '是', '已有星图', 1, '7717204150266986523', '7717311855601156106', `待发布｜${R.dailyLimit}`, ''],
    [2, '12.9', '抛光', '1000339999', '待分配任务成片', '', '是', '已有星图', 1, '', '', R.waitingId, ''],
  ];
  const parsed = parseRegistrationTable(tableValues);
  assert.equal(parsed.rows[0].status, '待发布');
  assert.equal(parsed.rows[0].unifiedResult, R.dailyLimit);
  assert.equal(parsed.rows[1].status, '');
  assert.equal(parsed.rows[1].unifiedResult, R.waitingId);
  assert.equal(sharedTaskSlot(tableValues, '抛光', '7717999999999999999')?.row, 3);
});

test('重新发布按表头解析、清理空白，并按动态列号复位且兼容旧表', async () => {
  const header = ['序号', '红魔方成片 ID', '成片名称', '流程状态', '启动星图', '重新发布'];
  const rows = [
    [1, '1234', '测试片', '已投稿｜重传已完成（第 2 版）', false, ' 重传新版 '],
    [2, '5678', '旧片', '待发布', true, null],
    [null, null, null, '', false, [{ text: ' 抽帧转码重传 ' }]],
  ];
  const parse = (sheetId, values) => parseSheetTriggers([sheetId], [{ range: sheetId + '!A:U', values }]);
  const parsed = parse(originalSheet, [header, ...rows]);
  assert.deepEqual(parsed.map(row => [row.republishAction, row.republishIndex]), [
    ['重传新版', 5], ['', 5], ['抽帧转码重传', 5],
  ]);
  assert.equal(parsed[0].status, '已投稿');
  assert.equal(parsed[0].result, R.submitted);
  const writes = [];
  clearRepublishAction(2, originalSheet, (...args) => writes.push(args));
  await clearRepublishActionAsync(4, originalSheet, async (...args) => writes.push(args));
  assert.deepEqual(writes.map(([method, endpoint, body]) => [method, endpoint.endsWith('/values'), body.valueRange]), [
    ['PUT', true, { range: originalSheet + '!F2:F2', values: [['']] }],
    ['PUT', true, { range: originalSheet + '!F4:F4', values: [['']] }],
  ]);
  const [legacy] = parse(originalSheet, [[...header.slice(0, 5), '触发结果'], [...rows[0].slice(0, 5), R.submitted]]);
  assert.equal(legacy.republishAction, '');
  assert.equal(legacy.republishIndex, -1);
  assert.equal(legacy.resultIndex, 5);
});

test('重新发布批量接单先复位，缺 ID 拦截，同达人串行并允许再次点击', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-republish-click-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'sheet-trigger.json');
  const rows = [2, 3, 4, 5].map(row => ({
    row, sheetId: row === 5 ? '2VfYKk' : originalSheet, category: row === 5 ? '软膜' : '抛光',
    videoId: String(1000 + row), taskId: '12345', orderId: row === 4 ? 'missing' : String(2000 + row),
    republishAction: row % 2 ? '抽帧转码重传' : '重传新版', status: '已投稿', checked: false,
  }));
  let active = new Set();
  let clock = 0;
  const releasedAt = new Map();
  const calls = [];
  const notices = [];
  const reset = [];
  let releaseUpload;
  const upload = new Promise(resolve => { releaseUpload = resolve; });
  const trigger = createSheetTrigger({
    path, now: () => clock, pollInterval: 5, wait: async delayMs => { clock += delayMs; },
    readRows: () => rows.map(row => ({ ...row })),
    clearRepublish: (row, sheetId) => {
      reset.push([row, sheetId]);
      rows.find(item => item.row === row).republishAction = '';
    },
    republishFeedback: (row, message) => notices.push([row.row, message]),
    run: () => assert.fail('重传不应进入首单流程'),
    reupload: async ({ expectedOrder: { row, category }, dedup }) => {
      assert.equal(rows.find(item => item.row === row).republishAction, '');
      assert.equal(active.has(category), false);
      if (releasedAt.has(category)) assert.ok(clock - releasedAt.get(category) >= 3000);
      active.add(category);
      calls.push([row, dedup]);
      if (row === 2 && calls.filter(([item]) => item === row).length === 1) await upload;
      active.delete(category);
      releasedAt.set(category, clock);
      return { version: calls.filter(([item]) => item === row).length, row };
    },
  });
  const events = trigger.watch();
  assert.equal(events.length, 3);
  assert.equal(reset.length, 4);
  assert.equal(calls.length, 0);
  assert.deepEqual(notices, [[4, '重传未完成（缺少有效的抖音订单 ID）']]);
  const finished = trigger.processBatch(events.map(event => event.id));
  try {
    for (let i = 0; i < 100 && !calls.length; i++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.ok(calls.some(([row]) => row === 2));
    rows[0].republishAction = '抽帧转码重传';
    for (let i = 0; i < 100 && rows[0].republishAction; i++) await new Promise(resolve => setTimeout(resolve, 2));
    assert.equal(rows[0].republishAction, '');
  } finally {
    releaseUpload();
  }
  await finished;
  assert.deepEqual(calls.filter(([row]) => row !== 5), [[2, false], [3, true], [2, true]]);
  assert.ok(calls.some(([row, dedup]) => row === 5 && dedup));
  assert.ok(notices.some(([row, message]) => row === 2 && message === '重传已完成（第 2 版）'));
  assert.deepEqual(trigger.watch(), []);
});

test('重传封面失败保留原请求供 Codex 核对，只允许按原方式续办一次', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-republish-review-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = {
    row: 79, sheetId: originalSheet, category: '抛光', videoId: '1234',
    name: '成片', taskId: '5678', orderId: '9012', status: '被拒绝（测试）',
    republishAction: '抽帧转码重传', checked: false,
  };
  let attempts = 0;
  let now = 0;
  const trigger = createSheetTrigger({
    path: join(directory, 'sheet-trigger.json'),
    now: () => now,
    readRows: () => [{ ...row }],
    clearRepublish: () => { row.republishAction = ''; },
    republishFeedback: () => {},
    wait: async () => {},
    run: () => assert.fail('已投稿的原单不能进入首单流程'),
    reupload: async ({ dedup, expectedOrder }) => {
      attempts++;
      assert.equal(dedup, true);
      assert.equal(expectedOrder.orderId, row.orderId);
      throw new Error('浏览器重传执行失败：Error: 保存后未核实竖、横两张封面预览');
    },
  });
  const [first] = trigger.watch();
  const failure = await trigger.processBatch(first.id);
  const detail = JSON.parse(failure.review.detail);
  assert.equal(detail.recovery.action, 'republish-precommit');
  assert.equal(shouldEscalateReviewToCodex(failure.review), true);
  assert.deepEqual(trigger.watch(), []);
  now += 5 * 60_000;
  assert.deepEqual(trigger.watch(), [failure.review]);
  const target = { sheetId: row.sheetId, row: row.row, videoId: row.videoId, reviewId: detail.recovery.reviewId };
  assert.equal(trigger.resumeReceived([{ ...target, videoId: '1235' }]).resumed.length, 0);
  assert.equal(trigger.resumeReceived([target]).resumed.length, 1);
  assert.equal(trigger.resumeReceived([target]).resumed.length, 0);
  const [retry] = trigger.watch();
  const repeated = await trigger.processBatch(retry.id);
  assert.equal(attempts, 2);
  assert.equal(JSON.parse(repeated.review.detail).recovery, undefined);
  assert.deepEqual(trigger.watch(), []);
});

test('跨表共享按实际网格行数读取新增空行，缺失元数据时停止', async () => {
  const { shareRanges } = await import('./registration.mjs');
  const targets = [['957fc5', '抛光']];
  const sheets = [{ sheet_id: '957fc5', grid_properties: { row_count: 2342 } }];
  assert.deepEqual(shareRanges(targets, { sheets }), ['957fc5!A1:U2342']);
  assert.throws(() => shareRanges(targets, { sheets: [] }), /行数无法确认/);
  const header = ['发布形式', '星图任务 ID', '抖音订单 ID', '流程状态', '成片名称', '红魔方成片 ID'];
  const rows = [header, ...Array.from({ length: 291 }, (_, i) => ['已有星图', String(i)])];
  assert.throws(() => sharedTaskSlot(rows, '抛光', 'new'), /没有可同步/);
  rows.push(Array(header.length).fill(null));
  assert.equal(sharedTaskSlot(rows, '抛光', 'new').row, 293);
});

test('同表空序号同名同片不同任务仅隔离冲突行，查表与批内补单均继续', async t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-conflict-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'sheet-trigger.json');
  const rows = [258, 282, 283, 284, 285].map(row => ({
    row, sheetId: originalSheet, category: '抛光', sequence: null, checked: true, status: '',
    videoId: String(1000000000 + (row === 282 ? 258 : row)), name: '成片', aiGenerated: '否',
    publicationMode: '已有星图', taskId: String(7717000000000000000n + BigInt(row)),
  }));
  const entered = [];
  const trigger = createSheetTrigger({
    path, readRows: () => structuredClone(rows), authorized: () => true,
    write: (n, result) => { rows.find(r => r.row === n).result = result; },
    run: async ({ identity }) => {
      const row = rows.find(r => r.taskId === identity.taskId);
      entered.push(row.row);
      row.status = '已投稿';
      return { status: row.status };
    },
  });
  const [event] = trigger.watch();
  assert.equal(event.subject, 'row-283');
  writeFileSync(join(dir, 'receipt.json'), JSON.stringify({ inProgress: [{
    identity: { ...rows[3], row: 280, taskId: '7717000000000000001' },
    receipts: { ordered: { taskId: '7717000000000000001' } },
  }] }));
  await trigger.processBatch(event.id);
  assert.deepEqual(entered.toSorted(), [283, 285]);
  assert.match(rows[3].result, /同成片在其他任务有下单记录/);
  assert.deepEqual(rows.slice(0, 2).map(r => r.result), [undefined, undefined]);
  assert.deepEqual(trigger.watch(), []);
  rows[1].sequence = 282;
  assert.equal(trigger.watch()[0].subject, 'row-258');
});

test('泥膜校名回执恢复报错时保留原请求并继续派发软膜余额恢复单', t => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-recover-name-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  const path = join(dir, 'sheet-trigger.json');
  const rows = ['泥膜', '软膜'].map((category, i) => ({
    category, sheetId: i ? '2VfYKk' : '2VfYKm', row: 188 + i, sequence: 187 + i,
    name: '原名', videoId: String(1000342075 + i), publicationMode: '创建星图',
    checked: true, status: '', result: i ? R.insufficientBalance : R.source, aiGenerated: '否',
  }));
  const requests = rows.map((identity, i) => ({
    identity, row: identity.row, event: { id: String(i), subject: 'row-' + identity.row },
    ...(i ? { balanceRecovery: true } : { pid: 123 }),
  }));
  writeFileSync(path, JSON.stringify({ requests }));
  writeFileSync(join(dir, 'receipt.json'), JSON.stringify({ inProgress: [{
    identity: rows[0], nameCorrectionPending: { from: '原名', name: '新名', videoId: rows[0].videoId },
  }] }));
  const trigger = createSheetTrigger({ path, readRows: () => structuredClone(rows), authorized: () => true,
    workflow: { execute() { throw new Error('名称被其他人修改'); } },
    write: () => assert.fail('不能写入未核实的记录') });
  assert.equal(trigger.watch()[0].subject, 'row-189');
  const saved = JSON.parse(readFileSync(path)).requests;
  const mud = saved.find(item => item.row === 188);
  assert.equal(mud.identityBlocked, true);
  assert.equal(mud.identity.name, '原名');
  assert.equal(saved.find(item => item.row === 189).balanceRecovery, true);
});

test('重传失败持久化后按原方式重试，新点击替换等待项，发布结果未知不重投', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-republish-retry-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 79, sheetId: originalSheet, category: '抛光', videoId: '1234',
    name: '成片', taskId: '5678', orderId: '9012', status: '被拒绝（测试）',
    republishAction: '抽帧转码重传', checked: false };
  let clock = 1000;
  const modes = [];
  const make = () => createSheetTrigger({
    path: join(directory, 'sheet-trigger.json'), now: () => clock, readRows: () => [{ ...row }],
    clearRepublish: () => { row.republishAction = ''; }, republishFeedback: () => {}, wait: async () => {},
    run: () => assert.fail('不能走首单'),
    reupload: async ({ dedup }) => {
      modes.push(dedup);
      if (modes.length === 1) return { outcome: 'reupload-blocked', eligibility: { state: 'pending', status: '客户确认中' } };
      if (modes.length === 2) throw Object.assign(new Error('上传超时'), { safeBeforePublish: true });
      if (modes.length === 3) throw new Error('点击「发布」后未核实到本次新作品');
      if (modes.length === 4) return { outcome: 'reupload-blocked', eligibility: { state: 'unknown' } };
      return { outcome: 'reupload-blocked', eligibility: { state: 'blocked', status: '结果公示中' }, feedback: '已发布' };
    },
  });
  async function runNext() {
    const trigger = make();
    const events = trigger.watch();
    assert.equal(events.length, 1);
    return trigger.processBatch(events[0].id);
  }
  assert.match((await runNext()).status, /3分钟后自动复核/);
  clock += 179999;
  assert.deepEqual(make().watch(), []);
  clock++;
  assert.match((await runNext()).status, /15分钟后自动复核/);
  row.republishAction = '重传新版';
  await runNext();
  clock += 3600000;
  assert.deepEqual(make().watch(), []);
  row.republishAction = '重传新版';
  await runNext();
  row.name = '新素材';
  clock += 180000;
  assert.match((await runNext()).status, /资料已变化/);
  row.republishAction = '重传新版';
  await runNext();
  clock += 3600000;
  assert.deepEqual(make().watch(), []);
  assert.deepEqual(modes, [true, true, false, false, false]);
});

test('原单持续无重投入口时只定时复核六次，期间可办理别的重传', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-republish-limit-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const rows = [2, 3].map(row => ({ row, sheetId: originalSheet, category: '抛光',
    videoId: String(1000 + row), name: '成片', taskId: String(2000 + row), orderId: String(3000 + row),
    status: '被拒绝（测试）', republishAction: row === 2 ? '重传新版' : '', checked: false }));
  let clock = 1000;
  const calls = [];
  const trigger = createSheetTrigger({
    path: join(directory, 'sheet-trigger.json'), now: () => clock, readRows: () => structuredClone(rows),
    clearRepublish: n => { rows[n - 2].republishAction = ''; }, republishFeedback: () => {}, wait: async () => {},
    run: () => assert.fail('不能走首单'),
    reupload: async ({ expectedOrder, isRetry }) => {
      calls.push([expectedOrder.row, isRetry]);
      return expectedOrder.row === 3 ? { version: 2 } :
        { outcome: 'reupload-blocked', eligibility: { state: 'blocked', status: '平台审核拒绝' } };
    },
  });
  const processNext = async () => {
    const events = trigger.watch();
    assert.equal(events.length, 1);
    return trigger.processBatch(events[0].id);
  };
  let result = await processNext();
  rows[1].republishAction = '重传新版';
  assert.match((await processNext()).status, /重传已完成/);
  for (const minutes of [3, 15, 60, 180, 360, 720]) {
    assert.match(result.status, /自动复核/);
    clock += minutes * 60000 - 1;
    assert.deepEqual(trigger.watch(), []);
    clock++;
    result = await processNext();
  }
  assert.match(result.status, /自动复核已达上限/);
  clock += 86400000;
  assert.deepEqual(trigger.watch(), []);
  assert.deepEqual(calls, [[2, false], [3, false], ...Array(6).fill([2, true])]);
});
