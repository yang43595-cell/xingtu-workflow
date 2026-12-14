import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, statSync, symlinkSync, truncateSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { createWorkflow, isLocallyCreatedTask, readOrderPageState, readPublicationReceipts } from './workflow.mjs';
import { createOrderBrowserSession, runFromSheet } from './run-from-sheet.mjs';
import { videoFramesMatch } from './draft-media.mjs';
import { matchPublishedReplacement, creatorWorkStatus, matchLegacyPendingReview, matchReviewWork, observeCreatorWorks, openUpload, prepareCreatorVideo, publishCreatorVideo, readCreatorOrderSnapshot, waitForPreview } from './creator-post.mjs';
import { auditPublicationReview, auditPublicationReviewBatch, collectDuePublicationReviews, isConfirmedTerminalAudit, runPublicationReviewCycle, withPublicationReviewLock } from './publication-review.mjs';
import { enrollmentOpeningTime } from './.agents/skills/xingtu-apply-as-creator/scripts/apply.mjs';
import { prepareWithInvitationRecovery } from './.agents/skills/xingtu-assign-creator/scripts/assign.mjs';
import { findOrderRow, orderRow } from './customer-actions.mjs';
import { matchingSourceResult, verifyBrowserSource } from './source-browser.mjs';
import { resolveApiSource } from './source-api.mjs';
import { closeCompletedOrderPages, createBrowserSession, creatorOrderSpaceFor, customerConcurrencyLimit, customerOrderSpaceFor, customerSpace, defaultCreatorPublishIntervalMs, openPostingSpace, openDetail, orderPages, submissionUrl, uploadConcurrencyLimit } from './browser.mjs';
import { findSameRegistration, parseRegistrationTable, readVideoTitles } from './registration.mjs';
import { captionFor, prepareVerifiedEditor } from './.agents/skills/xingtu-prepare-video/scripts/editor.mjs';

const creator = '造物者官方旗舰店小气泡抛光面膜';

function editorReceipt(sheetCopy, orderId, taskTitle) {
  const caption = captionFor({ sheetCopy });
  return { orderId, taskTitle, creator, outcome: 'prepared-for-review', sheetCopy, caption, title: '',
    description: caption, topics: caption.match(/#[\p{L}\p{M}\p{N}_]+/gu) ?? [], duration: 12, width: 1080, height: 1920 };
}
const title = '抛光-测试任务';
const taskId = '7715017233923604518';
const orderId = '7715021347050520585';
const videoId = '1000332637';

test('按单临时空间命名沿用已有临时回执，忽略固定锚点空间名', () => {
  assert.equal(customerOrderSpaceFor({
    identity: { category: '软膜', sheetId: '2VfYKk', videoId: '1000338001' },
  }), '星图客户-软膜-2VfYKk-1000338001');
  assert.equal(customerOrderSpaceFor({
    identity: { category: '抛光', videoId: '100' },
    receipts: { 'form-ready': { customerSpace: '星图客户-抛光-旧单' } },
  }), '星图客户-抛光-旧单');
  assert.equal(customerOrderSpaceFor({
    identity: { category: '软膜', sheetId: '2VfYKk', videoId: '100' },
    receipts: { 'form-ready': { customerSpace } },
  }), '星图客户-软膜-2VfYKk-100');
  assert.equal(creatorOrderSpaceFor({
    identity: { category: '眼膜', sheetId: '2VfYKl', videoId: '200' },
  }), '星图达人-眼膜-2VfYKl-200');
  assert.equal(creatorOrderSpaceFor({
    identity: { category: '软膜', sheetId: '2VfYKk', videoId: '300' },
    receipts: { 'video-ready': { postingSpace: '星图投稿-软膜-2VfYKk-300' } },
  }), '星图投稿-软膜-2VfYKk-300');
});

test('标题库读取到 Z 列以覆盖新增品类标题', () => {
  const calls = [];
  const request = (method, endpoint) => {
    calls.push([method, endpoint]);
    if (endpoint.endsWith('/metainfo')) return { sheets: [{ sheetId: 'titles', title: '标题表' }] };
    return { valueRange: { values: [
      ['旧列1', '旧列2', '旧列3', '旧列4', '软膜标题'],
      ['', '', '', '', '软膜标题文案'],
    ] } };
  };
  assert.deepEqual(readVideoTitles('软膜', request), [{ title: '软膜标题文案', sheet: '标题表', row: 2 }]);
  assert.match(calls[1][1], /!A:Z$/);
});

test('already-marked 缺少本地完成回执时不进入投稿准备', async () => {
  let calls = 0;
  const record = { row: 2, identity: { category: '抛光' }, receipts: {},
    status: 'already-marked', tableStatus: '待发布' };
  const result = await runFromSheet({ row: 2, through: '已投稿' }, {
    workflow: { execute(command) { calls++; assert.equal(command, 'start'); return record; } },
    actions: {}, attach: async () => { throw new Error('不应接入空间'); },
  });
  assert.equal(result, record);
  assert.equal(calls, 1);
});

test('独立脚本入口互斥原单，其他订单照常开始', { timeout: 3000 }, async t => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-order-owner-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const firstStarted = Promise.withResolvers();
  const finishFirst = Promise.withResolvers();
  const starts = [];
  const first = { category: '抛光', sheetId: '957fc5', videoId, publicationMode: '创建星图' };
  const second = { ...first, videoId: '1000332638' };
  const run = identity => runFromSheet({ row: 2, identity, through: 'source-verified' }, {
    workflow: { directory, execute(command) {
      assert.equal(command, 'start');
      starts.push(identity.videoId);
      return { row: 2, identity, next: 'source-verified', receipts: {} };
    } },
    attach: async () => assert.fail('无需浏览器操作'),
    actions: { 'source-verified': async () => {
      if (identity === first) {
        firstStarted.resolve();
        await finishFirst.promise;
      }
      return { stop: { status: '已读取' } };
    } },
  });
  const held = run(first);
  try {
    await firstStarted.promise;
    assert.equal((await run({ ...first })).busyOrder, true);
    assert.equal((await run(second)).status, '已读取');
  } finally {
    finishFirst.resolve();
  }
  await held;
  assert.equal((await run({ ...first })).status, '已读取');
  assert.deepEqual(starts, [first.videoId, second.videoId, first.videoId]);
});

test('API 原片回执写锁失败时清理本次未落盘文件', async () => {
  for (const inspect of [undefined, async () => undefined]) {
    const receipt = { videoId, apiFile: { path: '/tmp/mock.mp4' } };
    const removed = [];
    const identity = { category: '抛光', publicationMode: '创建星图', videoId, sheetId: 's', name: '测试' };
    const record = { row: 2, identity, taskTitle: title, receipts: {}, next: 'source-verified' };
    const workflow = { execute(command) {
      if (command === 'start') return record;
      if (command === 'record') throw new Error('已有流程正在写状态');
      throw new Error('不应执行：' + command);
    } };
    await assert.rejects(runFromSheet({ row: 2, identity, through: '待发布' }, {
      workflow, actions: { ...(inspect ? { inspect } : {}),
        'source-verified': async () => ({ receipt }) },
      attach: async () => { throw new Error('不应接入空间'); }, removeSource: value => removed.push(value),
    }), /已有流程正在写状态/);
    assert.deepEqual(removed, [receipt]);
  }
});

test('按单临时空间接力销毁与交接：下单后提前销毁客户空间，投稿与预热销毁全空间，待发布与异常保留现场', async context => {
  const identity = { category: '抛光', sheetId: '957fc5', sequence: 1, videoId, name: '测试任务',
    publicationMode: '创建星图', aiGenerated: '否' };

  const createHarness = ({ through = '已投稿', preheat = false, failAt = null } = {}) => {
    const dir = mkdtempSync(join(tmpdir(), 'xingtu-ephemeral-'));
    context.after(() => rmSync(dir, { recursive: true, force: true }));
    const row = { row: 2, ...identity, status: '' };
    const events = [];
    const openOrder = async (name, parent, { create }) => {
      events.push(`open:${name}:${parent}:${create}`);
      return {
        name,
        tabs: async () => [],
        newPage: async () => ({ label: 'p2', targetId: 'p2', openedBy: 'agent', close: async () => {} }),
        finish: async ({ keep }) => { events.push(`finish:${name}:${keep.length}`); },
        handOff: async () => { events.push(`handOff:${name}`); },
      };
    };
    const workflow = createWorkflow({
      directory: dir,
      readRows: () => [{ ...row }],
      resolveSource: () => ({ path: '/test.mp4', bytes: 20 }),
      readTitles: () => [{ title: '抛光测试文案', row: 2 }],
      syncIds: (_id, ids) => Object.assign(row, Object.fromEntries(Object.entries(ids).filter(([, v]) => v))),
      markReady: () => Object.assign(row, { status: '待发布' }),
      markSubmitted: () => Object.assign(row, { status: '已投稿' }),
    });
    const actions = {
      inspect: async () => null,
      'source-verified': async () => ({ receipt: { videoId, copiedPath: 'S:\\test.mp4' } }),
      'form-ready': async ({ space }) => {
        await space(customerSpace);
        if (failAt === 'form-ready') throw new Error('表单异常模拟');
        return { receipt: { name: title, status: 'prepared', page: 'p2', states: { budget: '10000', quotedPrices: [true, true] } } };
      },
      'task-published': async ({ beforeCommit }) => {
        beforeCommit();
        return { receipt: { title, taskId, status: '已发布' } };
      },
      assigned: async ({ beforeCommit }) => {
        beforeCommit();
        return { receipt: { taskId, creator, status: '已邀约' } };
      },
      enrolled: async ({ space, beforeCommit }) => {
        await space('星图官方号接单');
        if (preheat) return { stop: { status: '预热中', opensAt: 999999 } };
        beforeCommit();
        return { receipt: { taskId, creator, price: 300, status: '已报名' } };
      },
      ordered: async ({ space, beforeCommit }) => {
        await space(customerSpace);
        beforeCommit({ deliveryDate: '2026-12-20' });
        return { receipt: { taskId, creator, price: 300, deliveryDate: '2026-12-20', status: '已下单' } };
      },
      'video-ready': async ({ space, creatorSpaceName, sheetCopy }) => {
        // Customer space must already be destroyed before Douyin video upload starts!
        assert.ok(events.includes(`finish:星图客户-抛光-957fc5-${videoId}:0`));
        await space('星图官方号接单');
        const editor = editorReceipt(sheetCopy, orderId, title);
        return { receipt: { taskId, videoId, orderId, postingSpace: creatorSpaceName, editor, page: 'p2', uploadMode: 'uploaded', publishEnabled: true } };
      },
      posted: async ({ openCreatorForPost, context: postContext, beforeCommit }) => {
        assert.equal(postContext.postingSpace, `星图达人-抛光-957fc5-${videoId}`);
        await openCreatorForPost(postContext);
        beforeCommit({ taskId, videoId, orderId, defaultCover: true, declaration: 'none' });
        return { taskId, videoId, orderId, creator, defaultCover: true, platformStatus: '平台审核中', evidence: '同单审核中' };
      },
    };
    const allow = ['task-published', 'assigned', 'enrolled', 'ordered', 'video-ready', 'posted'];
    return { events, promise: runFromSheet({ row: 2, identity: { ...identity }, through, allow }, { workflow, actions, openOrder }) };
  };

  // 1. 全流程一轮投稿完成：客户空间下单后即销毁，投稿完成后达人空间也销毁
  const full = createHarness({ through: '已投稿' });
  assert.equal((await full.promise).status, '已投稿');
  assert.deepEqual(full.events, [
    `open:星图客户-抛光-957fc5-${videoId}:星图角色接入:true`,
    `open:星图达人-抛光-957fc5-${videoId}:星图官方号接单:true`,
    `finish:星图客户-抛光-957fc5-${videoId}:0`,
    `finish:星图达人-抛光-957fc5-${videoId}:0`,
  ]);

  // 2. 预热等待：客户与达人临时空间均立即销毁，不占后台窗口
  const warming = createHarness({ through: '已投稿', preheat: true });
  assert.equal((await warming.promise).status, '预热中');
  assert.deepEqual(warming.events, [
    `open:星图客户-抛光-957fc5-${videoId}:星图角色接入:true`,
    `open:星图达人-抛光-957fc5-${videoId}:星图官方号接单:true`,
    `finish:星图客户-抛光-957fc5-${videoId}:0`,
    `finish:星图达人-抛光-957fc5-${videoId}:0`,
  ]);

  // 3. 手动停在待发布：客户空间下单后销毁，达人空间 handOff 保留供人工复核编辑器
  const pendingReview = createHarness({ through: '待发布' });
  assert.equal((await pendingReview.promise).status, '待发布');
  assert.deepEqual(pendingReview.events, [
    `open:星图客户-抛光-957fc5-${videoId}:星图角色接入:true`,
    `open:星图达人-抛光-957fc5-${videoId}:星图官方号接单:true`,
    `finish:星图客户-抛光-957fc5-${videoId}:0`,
    `handOff:星图达人-抛光-957fc5-${videoId}`,
  ]);

  // 4. 异常中断：handOff 保留临时空间现场供排查
  const broken = createHarness({ through: '已投稿', failAt: 'form-ready' });
  await assert.rejects(broken.promise, /表单异常模拟/);
  assert.deepEqual(broken.events, [
    `open:星图客户-抛光-957fc5-${videoId}:星图角色接入:true`,
    `handOff:星图客户-抛光-957fc5-${videoId}`,
  ]);
});

test('会话回收已完成订单与空闲巡检的临时空间，跳过在办订单空间', async () => {
  const finished = [];
  const entries = [
    '星图客户-软膜-100', '星图客户-软膜-200', '星图客户-软膜-300',
    '星图达人-软膜-100', '星图达人-软膜-200', '星图投稿-软膜-100', '星图巡检-抛光-900',
  ].map((name, id) => ({ name, id, ownership: 'agent' }));
  const session = createOrderBrowserSession(async () => ({ handOff: async () => {} }), {
    list: async () => entries,
    attach: async name => ({ finish: async options => finished.push([name, options]) }),
  }, () => ({
    completed: [{ taskId: '100', customerSpace: '星图客户-软膜-100', creatorSpace: '星图投稿-软膜-100', ephemeralCreatorSpace: '星图达人-软膜-100' },
      { taskId: '200', customerSpace: '星图客户-软膜-200', ephemeralCreatorSpace: '星图达人-软膜-200' }],
    active: [{ taskId: '200', customerSpace: '星图客户-软膜-200', ephemeralCreatorSpace: '星图达人-软膜-200' }],
    published: [{ taskId: '100', space: '星图客户-软膜-100' },
      { taskId: '200', space: '星图客户-软膜-200' }, { taskId: '300', space: '星图客户-软膜-300' }],
  }));
  await session.handOff();
  assert.deepEqual(finished, [
    ['星图客户-软膜-100', { keep: [] }],
    ['星图达人-软膜-100', { keep: [] }],
    ['星图投稿-软膜-100', { keep: [] }],
    ['星图巡检-抛光-900', { keep: [] }],
  ]);
});

test('API 取片回执可跨项目与后台的目录别名继续使用，拒绝外部文件和错片', t => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-api-source-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const storage = join(directory, 'api-media');
  const runtime = join(directory, 'runtime');
  mkdirSync(storage);
  symlinkSync(storage, runtime);
  const path = join(runtime, `${videoId}-sample.mp4`);
  writeFileSync(path, 'mp4');
  const receipt = { videoId, apiFile: { path, bytes: 3, modifiedAt: statSync(path).mtimeMs } };
  assert.deepEqual(resolveApiSource(receipt, storage), { path, bytes: 3 });
  assert.throws(() => resolveApiSource({ ...receipt, videoId: '1000332638' }, storage), /路径与本单/);
  const outside = join(directory, `${videoId}-outside.mp4`);
  writeFileSync(outside, 'mp4');
  assert.throws(() => resolveApiSource({ videoId, apiFile: { ...receipt.apiFile, path: outside } }, storage), /原片已变化/);
});

test('报名开放时间精确到秒，仅含日期时默认对齐早上10点，无效日期使用退避复查', () => {
  assert.equal(enrollmentOpeningTime(['2026/12/8', '9', '30', '59']), Date.parse('2026-12-08T01:30:59Z'));
  assert.equal(enrollmentOpeningTime(['2026-12-8', '9', '30']), Date.parse('2026-12-08T01:30:00Z'));
  assert.equal(enrollmentOpeningTime(['2026.12.9']), Date.parse('2026-12-09T10:00:00+08:00'));
  assert.equal(enrollmentOpeningTime(['2026-02-30', '9', '30']), undefined);
});

test('旧页自动清理只关闭脚本创建且对应已完成订单的非活动页面', async () => {
  const other = '7716517895976697907';
  const detail = id => `https://www.xingtu.cn/ad/creator/recruitment/detail/${id}`;
  const tabs = [
    { label: 'p2', openedBy: 'agent', url: detail(taskId) },
    { label: 'p3', openedBy: 'unknown', url: detail(taskId) },
    { label: 'p4', openedBy: 'agent', url: detail(other) },
    { label: 'p5', openedBy: 'agent', active: true, url: detail(taskId) },
    { label: 'p6', openedBy: 'agent', url: 'https://www.xingtu.cn/ad/creator/user/task/management' },
  ];
  const closed = [];
  await closeCompletedOrderPages({ tabs: async () => tabs, page: label => ({ close: async () => closed.push(label) }) }, '星图角色接入',
    { completed: [{ taskId, orderId }, { taskId: other, orderId: '123' }], active: [{ taskId: other }] });
  assert.deepEqual(closed, ['p2', 'p6']);
});

test('空间容量回收仅关闭无编辑状态且不属于在办任务的只读详情', async () => {
  const prefix = 'https://www.xingtu.cn/sup/creator/submission/detail/';
  const tabs = [
    { label: 'idle', openedBy: 'agent', url: prefix + '111' },
    { label: 'editing', openedBy: 'agent', url: prefix + '222' },
    { label: 'activeOrder', openedBy: 'agent', url: prefix + '333' },
    { label: 'foreground', openedBy: 'agent', active: true, url: prefix + '444' },
    { label: 'user', openedBy: 'unknown', url: prefix + '555' },
    { label: 'upload', openedBy: 'agent', url: 'https://creator.douyin.com/creator-micro/content/upload?order_id=1' },
  ];
  const closed = [];
  const task = { tabs: async () => tabs, page: label => ({
    evaluate: async () => label === 'idle', close: async () => closed.push(label),
  }) };
  await closeCompletedOrderPages(task, '星图眼膜达人', { completed: [], active: [{ taskId: '333' }] });
  assert.deepEqual(closed, ['idle']);
});

test('空间满时回收暂停任务的展示详情，保留运行中任务与当前页面', async () => {
  const prefix = 'https://www.xingtu.cn/sup/creator/submission/detail/';
  const tabs = Array.from({ length: 8 }, (_, i) => ({ label: `p${i}`, openedBy: 'agent', url: prefix + (100 + i), active: i === 2 }));
  const closed = [];
  await closeCompletedOrderPages({ tabs: async () => tabs, page: label => ({ evaluate: async () => true, close: async () => closed.push(label) }) },
    '星图眼膜达人', { completed: [], active: [
      { taskId: '100', reclaimable: true }, { taskId: '101', reclaimable: false }, { taskId: '102', reclaimable: true },
      ...tabs.slice(3).map(tab => ({ taskId: tab.url.slice(-3) })) ] });
  assert.deepEqual(closed, ['p0']);
});

test('暂停任务可回收，进行中或待确认提交不可回收', context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-pages-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const record = (id, pending) => ({ identity: { category: '抛光', publicationMode: '已有星图', taskId: id, videoId: id, sheetId: 's' }, receipts: {}, pending });
  writeFileSync(join(directory, 'receipt.json'), JSON.stringify({ inProgress: [record('111'), record('222'), record('333', { stage: 'ordered' })] }));
  writeFileSync(join(directory, 'sheet-trigger.json'), JSON.stringify({ requests: [{ pid: process.pid, identity: { videoId: '222', sheetId: 's' } }] }));
  assert.deepEqual(readOrderPageState(directory).active.map(item => item.reclaimable), [true, false, false]);
});

test('阶段完成即关闭本单取材页和客户页，待发布仅保留达人编辑页', async () => {
  const steps = ['source-verified', 'form-ready', 'task-published', 'assigned', 'enrolled', 'ordered', 'video-ready', 'writeback'];
  let stage = 0;
  const identity = { category: '抛光', publicationMode: '创建星图' };
  const record = () => ({ row: 2, taskId, identity, next: steps[stage] });
  const closed = [];
  let serial = 0;
  const attach = async name => {
    const tabs = [{ label: 'user', targetId: 'user', openedBy: 'unknown' }];
    return {
      tabs: async () => tabs,
      newPage: async () => {
        const label = `p${++serial}`;
        const page = { label, targetId: label, openedBy: 'agent', close: async () => {
          tabs.splice(tabs.indexOf(page), 1);
          closed.push(name + label);
        } };
        tabs.push(page);
        return page;
      },
      handOff: async () => {},
    };
  };
  const workflow = { execute(command) {
    if (command === 'video-title') return {};
    if (command === 'record') stage++;
    return record();
  } };
  const actions = {
    'source-verified': async ({ space }) => {
      await (await space('红魔方取材')).newPage();
      return { receipt: {} };
    },
    'form-ready': async ({ space }) => {
      assert.deepEqual(closed, ['红魔方取材p1']);
      const customer = await space('星图角色接入');
      await customer.newPage();
      const form = await customer.newPage();
      return { receipt: { page: form.label } };
    },
    'task-published': async () => {
      assert.deepEqual(closed, ['红魔方取材p1', '星图角色接入p2']);
      return { receipt: {} };
    },
    assigned: async () => ({ receipt: {} }),
    enrolled: async () => ({ receipt: {} }),
    ordered: async () => ({ receipt: {} }),
    'video-ready': async ({ space }) => {
      assert.deepEqual(closed, ['红魔方取材p1', '星图角色接入p2', '星图角色接入p3']);
      await (await space('达人空间')).newPage();
      return { receipt: {} };
    },
  };
  const result = await runFromSheet({ through: '待发布' }, { workflow, actions, attach });
  assert.equal(result.status, '待发布');
  assert.deepEqual(closed, ['红魔方取材p1', '星图角色接入p2', '星图角色接入p3']);
});

test('已投稿旧草稿可按同达人保存过的页签识别，保留待续跑编辑页和不同订单', async () => {
  const name = '星图软膜达人';
  const edit = 'https://creator.douyin.com/creator-micro/content/post/video';
  const tabs = [
    { label: 'p83', openedBy: 'agent', url: edit + '?enter_from=draft' },
    { label: 'p84', openedBy: 'agent', url: edit + '?enter_from=draft' },
    { label: 'p85', openedBy: 'agent', url: edit + '?order_id=123' },
    { label: 'p86', openedBy: 'unknown', url: edit + '?enter_from=draft' },
    { label: 'p87', openedBy: 'agent', url: 'https://creator.douyin.com/creator-micro/content/manage' },
  ];
  const closed = [];
  const completed = tabs.map(tab => ({ taskId, orderId, creatorSpace: name, editorPage: tab.label }));
  await closeCompletedOrderPages({ tabs: async () => tabs, page: label => ({ close: async () => closed.push(label) }) },
    name, { completed, active: [{ editorPage: 'p84', creatorSpace: name }] });
  assert.deepEqual(closed, ['p83', 'p87']);
});

test('审核作品按完整文案和时间定位，重复文案或不同订单不写回，被拒后重传优先认领最新作品卡', () => {
  const caption = '同单作品 #护肤';
  const work = { caption, time: '2026-12-08 00:21:58', status: '平台审核拒绝', orderIds: [] };
  const old = { ...work, time: '2026-12-07 23:21:58' };
  assert.equal(matchReviewWork([old, work], { caption, orderId }), null);
  assert.equal(matchReviewWork([old, work], { caption, time: work.time, orderId }), work);
  assert.equal(matchReviewWork([{ ...work, orderIds: ['123'] }], { caption, orderId }), null);
  assert.equal(matchReviewWork([{ ...work, caption: '同单作品 #面膜' }], { caption, orderId }), null);

  // 被拒后网页手动重传：星图保留旧被拒卡并新增同文案新卡时，即使回执仍是旧时间戳也应认领新卡
  const reuploadedApproved = { caption, time: '2026-12-08 18:21:27', status: '结果公示中', orderIds: [] };
  const initialRejected = { caption, time: '2026-12-08 15:03:35', status: '平台审核拒绝', orderIds: [] };
  assert.equal(
    matchReviewWork([reuploadedApproved, initialRejected], { caption, time: initialRejected.time, orderId }),
    reuploadedApproved,
  );
  assert.equal(
    matchReviewWork([reuploadedApproved, initialRejected], { caption, orderId }),
    reuploadedApproved,
  );

  // 单任务单达人唯一订单下，被拒后手动改文案重传也应认领更新的作品卡
  const editedCaptionApproved = { caption: '改后新文案 #护肤', time: '2026-12-08 19:00:00', status: '审核通过', orderIds: [] };
  assert.equal(
    matchReviewWork([editedCaptionApproved, initialRejected], {
      caption, time: initialRejected.time, orderId, singleTaskOrder: true,
    }),
    editedCaptionApproved,
  );
});

test('审核复查等到拿到拒绝原因才更新同单飞书状态，更新后不重复写', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-review-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 37, sheetId: '957fc5', sequence: 36, name: title, category: '抛光', publicationMode: '已有星图',
    videoId, taskId, orderId, status: '已投稿' };
  const record = { identity: { ...row }, publication: { receipt: { videoId, taskId, orderId, creator } } };
  const calls = [];
  let timestamp = 1;
  let reason;
  const options = { path: join(directory, 'review.json'), rows: () => [row], records: () => [record], now: () => timestamp,
    inspect: async () => ({ status: '平台审核拒绝', reason }),
    write: (identity, review) => {
      calls.push(review);
      assert.equal(identity.videoId, videoId);
      row.status = `被拒绝（${review.reason}）`;
      return row;
    } };
  await auditPublicationReview(options);
  assert.equal(row.status, '已投稿');
  timestamp += 6 * 60 * 1000;
  reason = '视频与线上视频重复度过高';
  assert.equal((await auditPublicationReview(options)).tableStatus, `被拒绝（${reason}）`);
  timestamp += 60 * 60 * 1000;
  await auditPublicationReview(options);
  assert.deepEqual(calls, [{ taskId, orderId, reason }]);

  const recovered = await auditPublicationReview({
    ...options,
    target: { row: row.row, sheetId: row.sheetId },
    inspect: async () => ({ status: '视频待发布' }),
    writeReviewed: (_identity, review) => {
      assert.deepEqual(review, { taskId, orderId, status: '已投稿' });
      row.status = review.status;
      return row;
    },
  });
  assert.equal(recovered.tableStatus, '已投稿');

  // 默认巡检路径创建独立 星图巡检-* 临时空间，无论成败都在 finally 彻底销毁
  const spaceEvents = [];
  const openOrder = async (name, parent, { create }) => {
    spaceEvents.push(`open:${name}:${parent}:${create}`);
    return { tabs: async () => [], finish: async ({ keep }) => spaceEvents.push(`finish:${name}:${keep.length}`) };
  };
  const freshRow = { ...row, status: '已投稿' };
  await assert.rejects(auditPublicationReview({
    path: join(directory, 'review-ephemeral.json'),
    rows: () => [freshRow],
    records: () => [record],
    openOrder,
    inspectPages: async () => { throw new Error('巡检模拟超时'); },
  }), /巡检模拟超时/);
  assert.deepEqual(spaceEvents, [
    `open:星图巡检-抛光-${orderId}:星图官方号接单:true`,
    `finish:星图巡检-抛光-${orderId}:0`,
  ]);
});

test('提交后立即读到拒绝原因时，直接完成拒绝回写', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-immediate-rejection-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 37, sheetId: '957fc5', sequence: 36, name: title, category: '抛光', publicationMode: '已有星图',
    videoId, taskId, orderId, status: '待发布', aiGenerated: '否' };
  const ready = { taskId, orderId, videoId, page: 'p2', editor: editorReceipt('同单简介', orderId, title) };
  writeFileSync(join(directory, 'receipt.json'), JSON.stringify({ inProgress: [], completed: [{
    identity: { ...row }, tableStatus: row.status, taskTitle: title, receipts: { 'video-ready': ready },
    publication: { pending: { defaultCover: true } },
  }] }));
  const reason = '视频与线上视频重复度过高';
  const workflow = createWorkflow({ directory, readRows: () => [row],
    markRejected: (_identity, proof, expected) => {
      assert.equal(expected, '待发布');
      assert.deepEqual(proof, { taskId, orderId, reason });
      row.status = `被拒绝（${reason}）`;
      return row;
    } });
  const actions = { posted: async ({ commit }) => {
    assert.equal(commit, false);
    return { taskId, orderId, videoId, creator, defaultCover: true, platformStatus: '平台审核拒绝',
      rejectionReason: reason, evidence: '同一作品卡拒绝回执' };
  } };
  const result = await runFromSheet({ row: row.row, through: '已投稿' }, { workflow, actions });
  assert.equal(result.status, row.status);
  assert.equal(workflow.execute('publish-status', { row: row.row }).next, 'done');
});

test('投稿超时在同一轮重试，只有尚未提交的原单可以点击发布', async context => {
  for (const afterCommit of [false, true]) {
    await context.test(afterCommit ? '点击后只核验' : '点击前重试发布', async t => {
      const directory = mkdtempSync(join(tmpdir(), 'xingtu-post-inline-retry-'));
      t.after(() => rmSync(directory, { recursive: true, force: true }));
      const row = { row: 37, sheetId: '957fc5', sequence: 36, name: title, category: '抛光', publicationMode: '已有星图',
        videoId, taskId, orderId, status: '待发布', aiGenerated: '否', specifiedTitle: '同单简介' };
      const ready = { taskId, orderId, videoId, page: 'p2', editor: editorReceipt(row.specifiedTitle, orderId, title) };
      writeFileSync(join(directory, 'receipt.json'), JSON.stringify({ inProgress: [], completed: [{
        identity: { ...row }, tableStatus: row.status, taskTitle: title, receipts: { 'video-ready': ready },
      }] }));
      const workflow = createWorkflow({ directory, readRows: () => [row], markSubmitted: () => {
        row.status = '已投稿';
        return row;
      } });
      const attempts = [];
      let submissions = 0;
      const actions = { posted: async ({ commit, beforeCommit }) => {
        attempts.push(commit);
        if (attempts.length === 1 && !afterCommit) throw new Error('page.waitForFunction timed out');
        if (commit) {
          await beforeCommit({ taskId, orderId, videoId, defaultCover: true, declaration: 'none' });
          submissions++;
        }
        if (attempts.length === 1) throw new Error('page.goto timed out');
        return { taskId, orderId, videoId, creator, defaultCover: true,
          platformStatus: '平台审核中', evidence: '同一订单作品审核回执' };
      } };
      const result = await runFromSheet({ row: row.row, through: '已投稿', allow: ['posted'],
        canRetryPublication: async () => true }, { workflow, actions });
      assert.deepEqual(attempts, [true, !afterCommit]);
      assert.equal(submissions, 1);
      assert.equal(result.status, '已投稿');
    });
  }
});

test('已取得平台回执后飞书短时失败只重试原单回写', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-feishu-post-retry-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 37, sheetId: '957fc5', sequence: 36, name: title, category: '抛光',
    publicationMode: '已有星图', videoId, taskId, orderId, status: '待发布', aiGenerated: '否', specifiedTitle: '同单简介' };
  writeFileSync(join(directory, 'receipt.json'), JSON.stringify({ inProgress: [], completed: [{
    identity: { ...row }, tableStatus: row.status, taskTitle: title, receipts: {
      'video-ready': { taskId, orderId, videoId, page: 'p2', editor: editorReceipt(row.specifiedTitle, orderId, title) },
    },
  }] }));
  let posts = 0, writes = 0;
  const workflow = createWorkflow({ directory, readRows: () => [row], async markSubmittedAsync() {
    if (++writes === 1) throw Object.assign(new Error('模拟飞书断连'), { code: 'XINGTU_FEISHU_TRANSIENT' });
    row.status = '已投稿';
    return row;
  } });
  const result = await runFromSheet({ row: row.row, identity: { ...row }, through: '已投稿', allow: ['posted'],
    canRetryPublication: async () => true }, {
    workflow,
    actions: { async posted({ commit, beforeCommit }) {
      assert.equal(commit, true);
      ++posts;
      await beforeCommit({ taskId, orderId, videoId, defaultCover: true, declaration: 'none' });
      return { taskId, orderId, videoId, creator, defaultCover: true,
        platformStatus: '平台审核中', evidence: '同一订单作品回执' };
    } },
  });
  assert.equal(result.status, '已投稿');
  assert.equal(posts, 1);
  assert.equal(writes, 2);
});

test('表单校验按原行重试一次，已开始提交的校验异常保持待核实', async t => {
  for (const afterBegin of [false, true]) await t.test(afterBegin ? '提交后不重试' : '填写时重试', async () => {
    const row = { row: 37, sheetId: '957fc5', videoId, category: '抛光', publicationMode: '创建星图' };
    const stage = afterBegin ? 'task-published' : 'form-ready';
    const record = { row: row.row, identity: row, taskTitle: title, next: stage, pending: null,
      receipts: { 'source-verified': {}, ...(afterBegin ? { 'form-ready': {} } : {}) } };
    const calls = [];
    const fail = () => Object.assign(new Error('表单回读不符'), { code: 'XINGTU_FORM_VALIDATION' });
    const workflow = { execute(command) {
      if (command === 'start') return record;
      assert.equal(command, 'begin');
      return { ...record, pending: { stage } };
    } };
    const attach = async () => ({ tabs: async () => [], handOff: async () => {} });
    const run = () => runFromSheet({ row: row.row, identity: row, through: stage, allow: ['task-published'] }, {
      workflow, attach, actions: { [stage]: async ({ record: current, beforeCommit }) => {
        calls.push(current.identity.videoId);
        if (afterBegin) {
          await beforeCommit();
          throw fail();
        }
        if (calls.length === 1) throw fail();
        return { stop: { status: '同单已核对' } };
      } },
    });
    if (afterBegin) await assert.rejects(run(), /表单回读不符/);
    else assert.equal((await run()).status, '同单已核对');
    assert.deepEqual(calls, afterBegin ? [videoId] : [videoId, videoId]);
  });
});

test('从真实达人订单续办，直接准备视频，不再邀约报名下单', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-verified-order-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 3, sequence: 2, videoId, taskId, orderId, category: '抛光', name: '测试任务', status: '待发布',
    specifiedTitle: '作品简介', aiGenerated: '否', publicationMode: '已有星图' };
  const calls = [];
  const workflow = createWorkflow({ directory, readRows: () => [row], syncIds: () => row, markReady: () => row,
    resolveSource: () => ({ path: '/test.mp4', bytes: 100 }) });
  const actions = {
    inspect: async () => {
      calls.push('读达人订单');
      return { taskId, orderId, videoId, title, creator, price: 300, deliveryDate: '2026-12-21', status: '已下单', evidence: '达人订单' };
    },
    'source-verified': async () => {
      calls.push('核对成片');
      return { receipt: { videoId, copiedPath: 'S:\\test.mp4' } };
    },
    'video-ready': async ({ record, sheetCopy }) => {
      calls.push('准备视频');
      assert.equal(record.verifiedOrder.orderId, orderId);
      assert.equal(record.receipts.ordered, undefined);
      return { receipt: { taskId, orderId, videoId, editor: editorReceipt(sheetCopy, orderId, title), uploadMode: 'reused', publishEnabled: true } };
    },
  };
  const result = await runFromSheet({ row: row.row, through: '待发布' }, { workflow, actions });
  assert.equal(result.status, '待发布');
  assert.deepEqual(calls, ['读达人订单', '核对成片', '准备视频']);
});

test('已有任务尚未下单时先核对素材，再进入客户侧流程', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-preflight-source-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 3, sequence: 2, videoId, taskId, category: '抛光', name: '测试任务',
    status: '', aiGenerated: '否', publicationMode: '已有星图' };
  const workflow = createWorkflow({ directory, readRows: () => [row], resolveSource: () => ({ path: '/test.mp4', bytes: 100 }) });
  const calls = [];
  const actions = {
    inspect: async () => { calls.push('核对订单'); return null; },
    'source-verified': async () => {
      calls.push('核对素材');
      return { receipt: { videoId, copiedPath: 'S:\\test.mp4' } };
    },
    assigned: async () => { calls.push('准备邀约'); return { stop: { status: '待确认' } }; },
  };
  const prepared = await runFromSheet({ row: row.row, through: '已投稿' }, { workflow, actions });
  assert.equal(prepared.status, '待确认');
  assert.deepEqual(calls, ['核对订单', '核对素材', '准备邀约']);
});

test('平台已有可绑定到飞书订单的投稿，或本地已有投稿回执时，只回写状态', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-existing-post-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 3, sequence: 2, videoId, taskId, orderId, category: '抛光', name: '测试任务', status: '', publicationMode: '已有星图' };
  let inspections = 0, writebacks = 0;
  const workflow = createWorkflow({ directory, readRows: () => [row], syncIds: () => row, markSubmitted: (_identity, expected) => {
    assert.equal(expected, '');
    writebacks++;
    row.status = '已投稿';
    return row;
  } });
  const post = { taskId, orderId, videoId, creator, platformStatus: '平台审核中', defaultCover: null, evidence: '同订单作品记录' };
  const actions = { inspect: async () => {
    inspections++;
    return { taskId, orderId, videoId, title, creator, price: 300, deliveryDate: '2026-12-21', status: '已下单', evidence: '达人订单', post };
  } };
  const first = await runFromSheet({ row: row.row, through: '已投稿' }, { workflow, actions });
  assert.equal(first.platformStatus, '平台审核中');
  row.status = '';
  const recovered = await runFromSheet({ row: row.row, through: '已投稿' }, { workflow, actions: {} });
  assert.equal(recovered.status, '已投稿');
  assert.equal(row.status, '已投稿');
  assert.deepEqual([inspections, writebacks], [1, 2]);
});

test('上传中断后凭同单选片回执和作品 ID 认领投稿', context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-selected-post-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 3, sequence: 2, videoId, taskId, category: '抛光', name: title, status: '', publicationMode: '已有星图' };
  const attempt = { page: 'p3', selected: true, taskId, orderId, videoId };
  writeFileSync(join(directory, 'receipt.json'), JSON.stringify({ completed: [], inProgress: [
    { identity: row, taskTitle: title, receipts: {}, pending: { stage: 'video-ready', attempt } },
  ] }));
  const workflow = createWorkflow({ directory, readRows: () => [row] });
  const post = { taskId, orderId, videoId, creator, defaultCover: null, platformStatus: '客户确认中', evidence: '已比对作品与原片' };
  const receipt = { taskId, orderId, videoId, title, creator, price: 300, deliveryDate: '2026-12-21',
    status: '已下单', evidence: '达人与任务一致', post };
  const reconcile = () => workflow.execute('reconcile-order', { row: row.row, receipt });
  assert.throws(reconcile, /上传已开始/);
  post.itemId = '7717127957394869567';
  assert.throws(() => workflow.execute('reconcile-order', { row: row.row, receipt: { ...receipt, orderId: '9999' } }), /上传已开始/);
  const recovered = reconcile();
  assert.deepEqual(recovered.verifiedOrder.uploadAttempt, attempt);
  assert.equal(recovered.publication.receipt.itemId, post.itemId);
});

test('达人订单状态使用实站显示的普通标题文字、报价与交付截止日', () => {
  const captured = `
container
  text "${title}"
  text "任务ID：${taskId}"
  text "达人报价"
  text "¥300"
  text "请制作视频，交付截止时间"
  text "2026年12月21日"`;
  assert.deepEqual(readCreatorOrderSnapshot(captured, taskId), { title, price: 300, deliveryDate: '2026-12-21' });
  assert.equal(readCreatorOrderSnapshot(captured.replace('¥300', '¥301'), taskId), null);
});

test('作品列表先出现空壳，等待到已投稿作品出现再解析', async () => {
  const works = [{ caption: '同单作品', status: '平台审核中', orderIds: [] }];
  let reads = 0;
  const raw = [{ caption: '同单作品', statusNodes: ['平台审核中'], cardText: '平台审核中', orderIds: [] }];
  const result = await observeCreatorWorks({ evaluate: async () => ++reads < 3 ? [] : raw }, 100, 2);
  assert.deepEqual(result, works);
  assert.equal(reads, 3);
});

test('大文件等待预览期间，同任务另一单可读取，但客户侧写入仍互斥', async () => {
  const session = createBrowserSession();
  const signals = [];
  const firstEntered = Promise.withResolvers();
  const letFirstFinish = Promise.withResolvers();
  const first = session.withTask(taskId, async () => {
    signals.push('第一单写入');
    firstEntered.resolve();
    await letFirstFinish.promise;
    signals.push('第一单写完');
  });
  await firstEntered.promise;
  const waiter = waitForPreview({ evaluate: async () => signals.includes('第二单写完') }, 1000, 5);
  signals.push('第二单读取');
  const second = session.withTask(taskId, async () => { signals.push('第二单写完'); });
  assert.deepEqual(signals, ['第一单写入', '第二单读取']);
  letFirstFinish.resolve();
  await Promise.all([first, second]);
  assert.equal(await waiter, true);
  assert.deepEqual(signals, ['第一单写入', '第二单读取', '第一单写完', '第二单写完']);
});

test('投稿点击回执为空时仍能找到随后打开并跳转的同单弹窗', async () => {
  const event = Promise.withResolvers();
  let url = 'about:blank';
  const popup = { label: 'p3', url: async () => url };
  const detail = {
    label: 'p2', url: async () => 'https://www.xingtu.cn/',
    snapshot: async () => '立即投稿',
    waitForSelector: async () => {},
    waitForEvent: () => event.promise,
    click: async () => {
      setTimeout(() => event.resolve(popup), 5);
      setTimeout(() => { url = `https://creator.douyin.com/creator-micro/content/upload?order_id=${orderId}`; }, 12);
      return {};
    },
    evaluate: async () => false,
  };
  const owned = [];
  const task = { trackPopup: page => owned.push(page) };
  assert.deepEqual(await openUpload(task, detail, taskId, title, creator, { timeout: 100, interval: 2, expectedOrder: orderId }),
    { page: popup, orderId });
  assert.deepEqual(owned, [popup]);
});

test('漏发 popup 事件时只认本次投稿按钮所在页派生的新窗口', async () => {
  const url = 'https://creator.douyin.com/creator-micro/content/upload?order_id=' + orderId;
  const old = { targetId: 'old', label: 'p1', url };
  const tabs = [old];
  const task = { tabs: async () => tabs, page: label => tabs.find(tab => tab.label === label),
    cdp: async (_method, { targetId }) => ({ targetInfo: { openerId: targetId === 'own' ? 'detail' : 'other' } }) };
  const pages = orderPages(task);
  const recover = await pages.watchUploadPopup({ targetId: 'detail' });
  tabs.push({ targetId: 'unrelated', label: 'p2', url });
  assert.equal(await recover(), undefined);
  tabs.push({ targetId: 'own', label: 'p3', url });
  assert.equal((await recover()).label, 'p3');
  assert.deepEqual((await pages.tabs()).map(tab => tab.label), ['p3']);
});

test('弹窗归属查询遇到标签已关闭，仍可识别同一列表中有效的本单窗口', async () => {
  const url = 'https://creator.douyin.com/creator-micro/content/upload?order_id=' + orderId;
  const tabs = [];
  const task = { tabs: async () => tabs, page: label => tabs.find(tab => tab.label === label),
    cdp: async (_method, { targetId }) => {
      if (targetId === 'gone') throw new Error('No target with given id found');
      return { targetInfo: { openerId: 'detail' } };
    } };
  const recover = await orderPages(task).watchUploadPopup({ targetId: 'detail' });
  tabs.push({ targetId: 'gone', label: 'p2', url }, { targetId: 'own', label: 'p3', url });
  assert.equal((await recover()).label, 'p3');
});

test('投稿按钮在当前页直接打开同订单编辑器时可按订单号续跑', async () => {
  const detail = { label: 'p2', snapshot: async () => '立即投稿', waitForSelector: async () => {},
    click: async () => ({}), waitForEvent: () => new Promise(() => {}),
    url: async () => 'https://creator.douyin.com/creator-micro/content/post/video?order_id=' + orderId };
  const result = await openUpload({}, detail, taskId, title, creator, { expectedOrder: orderId });
  assert.equal(result.page, detail);
  assert.equal(result.orderId, orderId);
});

test('邀约超时先回读，提交前可重试一次，提交后仅回读', async () => {
  for (const submittedBeforeTimeout of [false, true]) {
    for (const found of [false, true]) {
      let calls = 0, commits = 0, reloads = 0;
      const out = await prepareWithInvitationRecovery({ reload: async () => { reloads++; } },
        { submit: true, verifyOnly: false, beforeCommit: async () => { commits++; } }, async (_page, options) => {
          calls++;
          if (calls === 1) {
            if (submittedBeforeTimeout) await options.beforeCommit();
            throw new Error('page.waitForFunction timed out');
          }
          if (options.verifyOnly) {
            assert.equal(options.submit, false);
            return found ? { status: '已邀约' } : { status: '待核实', outcome: 'unverified' };
          }
          await options.beforeCommit();
          return { status: '已邀约' };
        });
      assert.equal(reloads, 1);
      assert.equal(calls, !submittedBeforeTimeout && !found ? 3 : 2);
      assert.equal(commits, submittedBeforeTimeout || !found ? 1 : 0);
      assert.equal(out.status, submittedBeforeTimeout && !found ? '待核实' : '已邀约');
    }
  }
});

test('大文件预览超时后续跑同页，已选择原片只上传一次', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-upload-resume-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'video.mp4');
  writeFileSync(file, 'test');
  const bytes = 431298836;
  truncateSync(file, bytes);
  const source = { path: file, bytes };
  const orderUrl = suffix => `https://creator.douyin.com/creator-micro/content/${suffix}?order_id=${orderId}`;
  let url = orderUrl('upload');
  let selection;
  let began = 0, saved = 0, uploaded = 0, resumed = false;
  let slotHeld = false, claims = 0;
  const editor = editorReceipt('文案', orderId, title);
  const page = {
    label: 'p7',
    url: async () => url,
    snapshot: async () => `星图任务\n${creator}\n任务：${title}`,
    waitForSelector: async () => {},
    waitForFunction: async () => {},
    setInputFiles: async (_selector, paths) => {
      assert.equal(began, 1);
      assert.ok(slotHeld);
      assert.deepEqual(paths, [file]);
      uploaded++;
    },
  };
  const task = {
    tabs: async () => [{ label: page.label, url, openedBy: 'agent' }],
    newPage: async () => assert.fail('已知订单应复用同单上传页'),
    page: () => page,
  };
  const record = { taskId, taskTitle: title, identity: { category: '抛光', orderId },
    receipts: { 'source-verified': { videoId, sDrivePath: 'S:\\video.mp4' } } };
  const options = {
    commit: true,
    acquireUploadSlot: async () => {
      claims++;
      slotHeld = true;
      return () => { slotHeld = false; };
    },
    beforeCommit: async receipt => { began++; selection = receipt; },
    saveUploadSelection: async receipt => { saved++; assert.deepEqual(receipt, selection); },
  };
  const dependencies = { resolveSource: () => source, prepareEditor: async () => editor,
    awaitUpload: async () => { assert.ok(slotHeld); return true; },
    awaitPreview: async (_page, timeout) => {
      assert.equal(slotHeld, false);
      assert.equal(timeout, 300000);
      if (resumed) url = orderUrl('post/video');
      return resumed;
    } };
  const timedOut = await prepareCreatorVideo(task, record, options, dependencies);
  assert.equal(timedOut.status, '待核实');
  assert.equal(slotHeld, false);
  assert.deepEqual(selection.source, { ...source, modifiedAt: statSync(file).mtimeMs });
  resumed = true;
  record.pending = { stage: 'video-ready', attempt: { ...selection, selected: true } };
  const prepared = await prepareCreatorVideo(task, record, { ...options, commit: false }, dependencies);
  assert.equal(prepared.publishEnabled, true);
  assert.equal(prepared.uploadMode, 'uploaded');
  assert.deepEqual([began, uploaded, saved, claims], [1, 1, 1, 1]);
});

test('抖音明确报上传失败时，在原订单页用原文件重传一次', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-upload-failure-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'video.mp4');
  writeFileSync(file, 'video');
  const orderUrl = suffix => `https://creator.douyin.com/creator-micro/content/${suffix}?order_id=${orderId}`;
  let url = orderUrl('upload');
  const selections = [];
  const files = [];
  const evidence = [];
  const page = {
    label: 'p7', url: async () => url,
    snapshot: async () => `星图任务\n${creator}\n任务：${title}`,
    waitForSelector: async () => {}, waitForFunction: async () => {},
    evaluate: async (probe, argument) => runInNewContext(`(${probe})(argument)`, {
      argument,
      document: {
        body: { innerText: files.length === 1 ? '上传失败，重新上传' : '上传成功' },
        querySelector: () => null,
      },
    }),
    setInputFiles: async (_selector, paths) => { files.push(paths); },
  };
  const task = { tabs: async () => [{ label: page.label, url, openedBy: 'agent' }], page: () => page };
  const record = { taskId, taskTitle: title, identity: { category: '抛光', orderId },
    receipts: { 'source-verified': { videoId, sDrivePath: file } } };
  const result = await prepareCreatorVideo(task, record, {
    commit: true, beforeCommit: async selection => { selections.push(selection); },
    saveUploadSelection: async selection => assert.deepEqual(selection, selections.at(-1)),
    clearPendingRetry: async detail => { evidence.push(detail); },
  }, {
    resolveSource: () => ({ path: file, bytes: 5 }),
    prepareEditor: async () => editorReceipt('文案', orderId, title),
    awaitPreview: async () => { url = orderUrl('post/video'); return true; },
  });
  assert.equal(result.publishEnabled, true);
  assert.deepEqual(files, [[file], [file]]);
  assert.deepEqual(selections, [selections[0], selections[0]]);
  assert.match(evidence[0], /上传失败，重新上传/);
  assert.equal(evidence.length, 1);
});

test('只有订单号相同、页面任务不是本单时回到星图核对，不在旧页选择文件', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-unbound-upload-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const file = join(directory, 'clip.mp4');
  writeFileSync(file, 'test');
  const url = 'https://creator.douyin.com/creator-micro/content/upload?order_id=' + orderId;
  const tab = { label: 'p11', url, openedBy: 'agent' };
  const page = { label: tab.label, url: async () => url, snapshot: async () => '星图任务\n'+creator+'\n任务：其他成片' };
  const task = { tabs: async () => [tab], page: () => page, newPage: () => { throw Error('回到原星图任务'); } };
  await assert.rejects(prepareCreatorVideo(task, { taskId, taskTitle: title, identity: { category: '抛光', orderId },
    receipts: { 'source-verified': { videoId } } }, { commit: true }, { resolveSource: () => ({ path: file, bytes: 4 }) }),
    /回到原星图任务/);
});

test('成片核对只接入独立红魔方空间，始终为本单新开页面', async () => {
  const events = [];
  const identity = { row: 2, name: title, videoId, category: '软膜', publicationMode: '创建星图' };
  const workflow = { execute: () => ({ row: 2, identity, next: 'source-verified' }) };
  const page = { targetId: 'source-order', goto(url) { events.push(new URL(url).pathname); throw new Error('模拟结束'); } };
  const attach = async name => {
    events.push(name);
    return {
      tabs: async () => [{ targetId: 'another-order', url: 'https://rsspro.xmpaohong.com/rss/hmf/videoList' }],
      newPage: async () => page,
      handOff: async () => events.push('交接'),
    };
  };
  await assert.rejects(runFromSheet({ identity, through: 'source-verified', sourceMode: 'browser' }, { workflow, attach }), /模拟结束/);
  assert.deepEqual(events, ['红魔方取材', '/rss/hmf/videoList', '交接']);
});

test('共享空间里只关闭本单新建或按回执恢复的脚本页面', async () => {
  const pages = new Map();
  const closed = [];
  function add(label, url = 'about:blank', openedBy = 'agent') {
    const page = { label, targetId: label, url, openedBy,
      async goto(value) { this.url = value; },
      async close() { closed.push(label); pages.delete(label); } };
    pages.set(label, page);
    return page;
  }
  const task = {
    tabs: async () => [...pages.values()],
    newPage: async () => add(`p${pages.size + 1}`),
    page: label => pages.get(label),
  };
  const saved = add('saved', 'https://example.test/saved');
  const user = add('user', 'https://example.test/list', 'unknown');
  const soft = orderPages(task);
  const polish = orderPages(task);
  const softPage = await openDetail(soft, new URL('https://example.test/soft'), () => true);
  const polishPage = await openDetail(polish, new URL('https://example.test/polish'), () => true);
  const softPopup = soft.trackPopup(add('soft-popup'));
  const polishPopup = polish.trackPopup(add('polish-popup'));
  await soft.recoverTabs(tab => [saved.label, user.label].includes(tab.label));
  await soft.closeOwned([saved.label, softPage.label, softPopup.label]);
  assert.deepEqual(closed, []);
  await soft.closeOwned();
  assert.deepEqual(closed, [saved.label, softPage.label, softPopup.label]);
  assert.deepEqual(await polish.tabs(), [polishPage, polishPopup]);
  assert.equal(user.url, 'https://example.test/list');
  assert.equal(pages.has(saved.label), false);
});

test('两单各自打开独立的客户临时空间，第一单交还后不影响第二单继续操作', async () => {
  const handoffs = [];
  const opened = [];
  let pageCount = 0;
  const ready = Promise.withResolvers();
  const resume = Promise.withResolvers();
  const session = createBrowserSession();
  const openOrder = async (name, parent) => {
    assert.equal(parent, customerSpace);
    opened.push(name);
    return {
      name,
      tabs: async () => [],
      newPage: async () => ({ targetId: String(++pageCount) }),
      handOff: async () => { handoffs.push(name); },
    };
  };
  function run(category, id) {
    const identity = { category, videoId: id, publicationMode: '创建星图',
      account: { creator, creatorId: '1', space: '达人锚点' } };
    const workflow = { execute: command => ({ row: 2, identity, next: command === 'start' ? 'form-ready' : 'task-published' }) };
    const actions = { 'form-ready': async ({ space }) => {
      const pages = await space('星图角色接入');
      await pages.newPage();
      if (category === '抛光') {
        ready.resolve();
        await resume.promise;
        assert.deepEqual(handoffs, ['星图客户-软膜-101']);
        await pages.newPage();
      } else {
        await ready.promise;
      }
      return { receipt: {} };
    } };
    return runFromSheet({ through: 'form-ready' }, { workflow, actions, session, openOrder });
  }
  const soft = run('软膜', '101');
  const polish = run('抛光', '102');
  await soft;
  assert.deepEqual(handoffs, ['星图客户-软膜-101']);
  resume.resolve();
  await polish;
  await session.handOff();
  assert.deepEqual([opened.length, pageCount, handoffs.length], [2, 3, 2]);
});

test('同一登记行在最终回执前保留原状态，中断后续跑并回写待发布', context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-workflow-test-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 3, sequence: 2, videoId, name: '测试任务', status: '' };
  let writeBackCalled = 0;
  let publicationWriteBackCalled = 0;
  const synced = [];
  let failFirstSync = true;
  const config = {
    directory,
    readRows: () => [row],
    resolveSource: () => ({ path: '/test.mp4', bytes: 20 }),
    readTitles: () => [
      { title: '作品标题一', sheet: 'Sheet2', row: 2 },
      { title: '作品标题二', sheet: 'Sheet2', row: 3 },
    ],
    syncIds: (identity, ids) => {
      assert.equal(identity.videoId, videoId);
      if (failFirstSync) {
        assert.equal(existsSync(join(directory, 'lock')), false);
        assert.equal(existsSync(join(directory, 'share-ids.lock')), true);
        failFirstSync = false;
        throw new Error('test failed sync');
      }
      synced.push(ids);
      return Object.assign(row, ids);
    },
    markReady: identity => {
      assert.equal(identity.videoId, videoId);
      writeBackCalled++;
      row.status = '待发布';
      // 模拟飞书已接收写入，但本机没收到回执。
      if (writeBackCalled === 1) throw new Error('response lost');
      return row;
    },
    markSubmitted: identity => {
      assert.equal(identity.videoId, videoId);
      publicationWriteBackCalled++;
      row.status = '已投稿';
      return row;
    },
  };
  let workflow = createWorkflow(config);
  assert.equal(workflow.execute('start').row, 3);
  assert.throws(() => workflow.execute('writeback'), /source-verified/);

  const record = (stage, receipt) => workflow.execute('record', { stage, receipt });
  record('source-verified', { videoId, copiedPath: 'S:\\test.mp4' });
  record('form-ready', { name: title, status: 'prepared', states: { budget: '10000', quotedPrices: [true, true] } });
  assert.equal(row.status, '');

  workflow.execute('begin', { stage: 'task-published' });
  workflow = createWorkflow(config);
  assert.equal(workflow.execute('status').pending.stage, 'task-published');
  assert.throws(() => workflow.execute('begin', { stage: 'task-published' }), /避免重复提交/);
  assert.throws(() => record('task-published', { title: '其他任务', taskId, status: '已发布' }), /同名/);
  assert.throws(() => record('task-published', { title, taskId, status: '已发布' }), /平台回执已保存/);
  assert.equal(workflow.execute('status').next, 'assigned');
  assert.equal(workflow.execute('sync-ids', { row: 3 }).taskId, taskId);
  assert.deepEqual(synced[0], { taskId, orderId: undefined });
  assert.throws(() => record('assigned', { taskId: '888', creator, status: '已邀约' }), /对应任务/);
  record('assigned', { taskId, creator, status: '已邀约' });
  record('enrolled', { taskId, creator, price: 300, status: '已报名' });
  record('ordered', { taskId, creator, price: 300, deliveryDate: '2026-12-17', status: '已下单' });

  const chosenTitle = workflow.execute('video-title', { row: 3 });
  assert.equal(chosenTitle.registrationRow, 3);
  workflow = createWorkflow(config);
  assert.deepEqual(workflow.execute('video-title', { row: 3 }), chosenTitle);
  const editor = editorReceipt(chosenTitle.title, orderId, title);
  const video = { taskId, videoId, orderId, editor, uploadMode: 'uploaded', publishEnabled: true };
  const verifiedSource = workflow.execute('status').receipts['source-verified'];
  const selection = { taskId, videoId, orderId, page: 'p7',
    source: { path: verifiedSource.path, bytes: verifiedSource.bytes, modifiedAt: 123 } };
  workflow.execute('begin', { stage: 'video-ready', receipt: selection });
  assert.throws(() => workflow.execute('upload-selected', { stage: 'video-ready', receipt: { ...selection, page: 'p8' } }), /同次上传/);
  workflow.execute('upload-selected', { stage: 'video-ready', receipt: selection });
  workflow = createWorkflow(config);
  assert.deepEqual(workflow.execute('status').pending.attempt, {
    ...selection, selected: true,
  });
  assert.throws(() => record('video-ready', { ...video, publishEnabled: false }), /编辑器回执/);
  assert.throws(() => record('video-ready', { ...video, editor: { ...editor, title: chosenTitle.title } }), /空白标题/);
  assert.throws(() => record('video-ready', { ...video, editor: { ...editor, topics: [] } }), /已确认话题/);
  assert.equal(row.status, '');
  assert.equal(writeBackCalled, 0);
  record('video-ready', video);
  assert.deepEqual(synced.at(-1), { taskId, orderId });

  row.row = 4;
  assert.throws(() => workflow.execute('writeback'), /response lost/);
  workflow = createWorkflow(config);
  assert.equal(workflow.execute('status').row, 4);
  const completed = workflow.execute('writeback');
  assert.equal(completed.row, 4);
  assert.equal(completed.status, '待发布');
  assert.equal(workflow.execute('sync-ids', { row: 4 }).orderId, orderId);
  assert.equal(workflow.execute('start').status, 'no-pending-row');

  const publish = (command, receipt) => workflow.execute(command, { row: row.row, receipt });
  const proof = { taskId, orderId, videoId, defaultCover: true, declaration: 'ai' };
  assert.throws(() => publish('publish-editor', { ...editor, topics: [] }), /已确认话题/);
  assert.deepEqual(publish('publish-editor', editor).editor, editor);
  assert.throws(() => publish('publish-writeback'), /先保存/);
  assert.throws(() => publish('publish-begin', { ...proof, defaultCover: false }), /默认封面/);
  row.specifiedTitle = '发布前补写的简介 #护肤';
  assert.throws(() => publish('publish-begin', proof), /指定标题.*已修改/);
  const selected = publish('publish-prepare');
  assert.deepEqual(selected.videoTitle, { title: row.specifiedTitle, source: 'specified', row: 4 });
  assert.throws(() => publish('publish-begin', proof), /作品简介/);
  const newEditor = editorReceipt(row.specifiedTitle, orderId, title);
  assert.deepEqual(publish('publish-editor', newEditor).editor, newEditor);
  assert.throws(() => publish('publish-begin', proof), /填写“是”或“否”/);
  row.aiGenerated = '是';
  assert.throws(() => publish('publish-begin', { ...proof, declaration: 'none' }), /已修改/);
  assert.equal(publish('publish-begin', proof).next, 'verify-post');
  row.specifiedTitle = '提交后修改了登记表';
  assert.deepEqual(publish('publish-prepare').videoTitle, selected.videoTitle);
  assert.throws(() => publish('publish-editor', editor), /已尝试投稿/);
  workflow = createWorkflow(config);
  assert.throws(() => publish('publish-begin', proof), /投稿已尝试/);
  const receipt = { ...proof, creator, platformStatus: '平台审核中', evidence: '同订单显示审核中' };
  assert.throws(() => publish('publish-record', { ...receipt, orderId: '000' }), /同一订单/);
  assert.throws(() => publish('publish-record', { ...receipt, platformStatus: '视频已上传' }), /投稿或审核/);
  assert.equal(publish('publish-record', receipt).next, 'publish-writeback');
  assert.equal(row.status, '待发布');
  assert.equal(publish('publish-writeback').tableStatus, '已投稿');
  assert.equal(publish('publish-writeback').next, 'done');
  assert.equal(publicationWriteBackCalled, 1);
  assert.throws(() => publish('publish-begin', proof), /已有投稿回执/);

  Object.assign(row, { row: 5, sequence: 3, videoId: '2000000000', name: '另一条测试任务', status: '', specifiedTitle: '' });
  workflow.execute('start', { row: 5 });
  const fallback = workflow.execute('video-title', { row: 5 });
  assert.equal(fallback.sheet, 'Sheet2');
  row.specifiedTitle = '先填写指定文案';
  assert.equal(workflow.execute('video-title', { row: 5 }).title, row.specifiedTitle);
  row.specifiedTitle = '  ';
  const cleared = workflow.execute('video-title', { row: 5 });
  assert.equal(cleared.sheet, 'Sheet2');
  assert.deepEqual(workflow.execute('video-title', { row: 5 }), cleared);
  const mounted = { videoId: row.videoId, sDrivePath: 'S:\\另一条测试任务.mp4',
    redMagicName: row.name, evidence: '红魔方列表与 S 盘同名同 ID' };
  assert.throws(() => record('source-verified', { ...mounted, redMagicName: '错误成片' }), /红魔方同名同 ID/);
  assert.equal(record('source-verified', mounted).receipts['source-verified'].path, '/test.mp4');
});

test('自动流程支持停在指派确认前，下单中断后只回读并能续跑至投稿', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-runner-test-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 3, sequence: 2, videoId, name: '测试任务', status: '' };
  const writes = [];
  const clicks = [];
  const workflow = createWorkflow({
    directory,
    readRows: () => [row],
    resolveSource: () => ({ path: '/test.mp4', bytes: 20 }),
    readTitles: () => [{ title: '测试作品标题', row: 2 }],
    syncIds: (_identity, ids) => Object.assign(row, Object.fromEntries(Object.entries(ids).filter(([, value]) => value))),
    markReady() { writes.push('待发布'); return Object.assign(row, { status: '待发布' }); },
    markSubmitted() { writes.push('已投稿'); return Object.assign(row, { status: '已投稿' }); },
  });
  const order = { taskId, creator, status: '已下单', price: 300, deliveryDate: '2026-12-17' };
  const actions = {
    'source-verified': async () => ({ receipt: { videoId, copiedPath: 'S:\\test.mp4' } }),
    'form-ready': async () => ({ receipt: { name: title, status: 'prepared', states: { budget: '10000', quotedPrices: [true, true] } } }),
    'task-published': async ({ beforeCommit, commit }) => {
      assert.equal(commit, true);
      beforeCommit();
      assert.equal(workflow.execute('status').pending.stage, 'task-published');
      clicks.push('发布任务');
      return { receipt: { taskId, title, status: '已发布' } };
    },
    assigned: async ({ beforeCommit, commit }) => {
      if (!commit) return { stop: { status: '待确定', creator } };
      beforeCommit();
      clicks.push('确定邀约');
      return { receipt: { taskId, creator, status: '已邀约' } };
    },
    enrolled: async ({ beforeCommit }) => {
      beforeCommit();
      clicks.push('立即报名');
      return { receipt: { taskId, creator, price: 300, status: '已报名' } };
    },
    ordered: async ({ record, beforeCommit, commit }) => {
      if (record.pending) {
        assert.equal(commit, false);
        assert.equal(record.pending.attempt.deliveryDate, order.deliveryDate);
        return { receipt: order };
      }
      beforeCommit({ deliveryDate: order.deliveryDate });
      clicks.push('立即下单');
      throw new Error('下单回执连接中断');
    },
    'video-ready': async ({ beforeCommit, sheetCopy }) => {
      beforeCommit({ orderId, page: 'p5' });
      assert.deepEqual(workflow.execute('status').pending.attempt, { orderId, page: 'p5' });
      clicks.push('上传');
      const editor = editorReceipt(sheetCopy, orderId, title);
      return { receipt: { taskId, videoId, orderId, editor, page: 'p5', uploadMode: 'uploaded', publishEnabled: true } };
    },
    posted: async ({ context: post, commit, beforeCommit }) => {
      assert.equal(post.editorPage, 'p5');
      if (!post.declaration) return { status: '待填写是否含AI生成', defaultCover: true };
      assert.equal(commit, true);
      assert.equal(post.declaration, 'none');
      row.row = 4;
      beforeCommit({ taskId, videoId, orderId, defaultCover: true, declaration: post.declaration });
      clicks.push('发布作品');
      return { taskId, videoId, orderId, creator, defaultCover: true, platformStatus: '平台审核中', evidence: '同单作品进入审核' };
    },
  };
  const deps = { workflow, actions };
  const select = await runFromSheet({ row: 3, through: 'assigned', allow: ['task-published'] }, deps);
  assert.equal(select.status, '待确定');
  assert.deepEqual(clicks, ['发布任务']);
  assert.deepEqual(writes, []);

  const authorized = { row: 3, through: '待发布', allow: ['assigned', 'enrolled', 'ordered', 'video-ready'] };
  await assert.rejects(runFromSheet(authorized, deps), /下单回执连接中断/);
  assert.deepEqual(writes, []);
  const ready = await runFromSheet(authorized, deps);
  assert.equal(ready.status, '待发布');
  assert.equal(ready.orderId, orderId);
  assert.equal(clicks.filter(label => label === '立即下单').length, 1);
  assert.deepEqual(writes, ['待发布']);

  const send = { row: 3, through: '已投稿', allow: ['posted'] };
  const declaration = await runFromSheet({ ...send, declaration: 'ai' }, deps);
  assert.equal(declaration.status, '待填写是否含AI生成');
  assert.ok(!clicks.includes('发布作品'));
  row.aiGenerated = '否';
  const finished = await runFromSheet(send, deps);
  assert.equal(finished.status, '已投稿');
  assert.equal(finished.row, 4);
  assert.equal(finished.platformStatus, '平台审核中');
  assert.equal((await runFromSheet({ ...send, row: 4 }, deps)).platformStatus, '平台审核中');
  assert.equal(clicks.filter(label => label === '发布作品').length, 1);
  assert.deepEqual(writes, ['待发布', '已投稿']);
});

test('已有星图按原任务 ID 直接派单，再沿用星图实际名称续跑', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-existing-task-test-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const headers = ['序号', '成片 ID', '名称', '指定标题', '是否含AI生成', '发布形式', '星图任务 ID', '抖音订单 ID', '流程状态'];
  const richCaption = [{ text: '指定素材文案 ', type: 'text' }, { text: '#护肤', type: 'url' }];
  const sheet = parseRegistrationTable([headers,
    [1, videoId, '成片名称', richCaption, '是', '已有星图', taskId, '', ''],
    [2, videoId, '成片名称', '', '否', '已有星图', '1234567', '12345678', '已投稿'],
  ]);
  const [row] = sheet.rows;
  assert.deepEqual([sheet.taskColumn, sheet.orderColumn, sheet.statusColumn], ['G', 'H', 'I']);
  assert.equal(row.aiGenerated, '是');
  assert.equal(row.status, '');
  const legacy = parseRegistrationTable([['序号', '成片 ID', '名称', '流程状态', '星图任务 ID', '抖音订单 ID'],
    [1, videoId, '之前的任务', '已投稿', taskId, orderId]]);
  assert.equal(legacy.rows[0].aiGenerated, '否');
  assert.equal(legacy.statusColumn, 'D');
  assert.equal(legacy.rows[0].publicationMode, '创建星图');
  assert.equal(legacy.rows[0].status, '已投稿');

  const platformTitle = '原任务标题';
  const calls = [];
  const workflow = createWorkflow({
    directory,
    readRows: () => sheet.rows,
    resolveSource: () => ({ path: '/test.mp4', bytes: 20 }),
    readTitles: () => assert.fail('有指定标题的行无需读取 Sheet2'),
    syncIds(identity, ids) {
      assert.equal(identity.publicationMode, '已有星图');
      assert.deepEqual(ids, { taskId, orderId });
      return Object.assign(row, ids);
    },
    markReady: () => Object.assign(row, { status: '待发布' }),
  });
  row.taskId = Number(taskId);
  assert.throws(() => workflow.execute('status'), /完整的文本任务 ID/);
  row.taskId = taskId;
  assert.equal(workflow.execute('status').next, 'assigned');
  const actions = {
    async assigned({ record, commit, beforeCommit }) {
      calls.push('assigned');
      assert.equal(record.taskId, taskId);
      assert.equal(record.taskTitle, undefined);
      if (!commit) return { stop: { title: platformTitle, status: '待确定', creator } };
      beforeCommit();
      return { receipt: { taskId, title: platformTitle, creator, status: '已邀约' } };
    },
    async 'source-verified'({ record }) {
      calls.push('source-verified');
      assert.equal(record.identity.name, '成片名称');
      return { receipt: { videoId, copiedPath: 'S:\\test.mp4' } };
    },
    async enrolled({ record }) {
      calls.push('enrolled');
      assert.equal(record.taskTitle, platformTitle);
      return { receipt: { taskId, creator, price: 300, status: '已报名' } };
    },
    async ordered({ record }) {
      calls.push('ordered');
      assert.equal(record.taskId, taskId);
      return { receipt: { taskId, creator, price: 300, deliveryDate: '2026-12-17', status: '已下单' } };
    },
    async 'video-ready'({ record, sheetCopy, caption }) {
      calls.push('video-ready');
      assert.equal(sheetCopy, '指定素材文案 #护肤');
      assert.equal(caption, undefined);
      const editor = editorReceipt(sheetCopy, orderId, record.taskTitle);
      return { receipt: { taskId, videoId, orderId, editor, uploadMode: 'uploaded', publishEnabled: true } };
    },
  };
  const dependencies = { workflow, actions };
  const throughAssignment = { row: 2, through: 'assigned' };
  const selected = await runFromSheet(throughAssignment, dependencies);
  assert.equal(selected.status, '待确定');
  assert.equal(selected.title, platformTitle);
  assert.deepEqual(calls, ['assigned']);
  row.taskId = '123456';
  await assert.rejects(runFromSheet({ ...throughAssignment, allow: ['assigned'] }, dependencies), /已有星图任务 ID 已变化/);
  row.taskId = taskId;
  const assigned = await runFromSheet({ ...throughAssignment, allow: ['assigned'] }, dependencies);
  assert.equal(assigned.receipt.title, platformTitle);
  assert.equal(assigned.next, 'source-verified');
  const ordered = await runFromSheet({ row: 2, through: 'ordered', allow: ['enrolled', 'ordered'] }, dependencies);
  assert.equal(ordered.next, 'video-ready');
  const refreshed = { videoId, copiedPath: 'S:\\new-test.mp4' };
  assert.throws(() => workflow.execute('refresh-source', { row: 2, receipt: { ...refreshed, videoId: '999' } }), /成片 ID/);
  const updated = workflow.execute('refresh-source', { row: 2, receipt: refreshed });
  assert.equal(updated.receipts['source-verified'].copiedPath, refreshed.copiedPath);
  assert.equal(updated.receipts.ordered.status, '已下单');
  const ready = await runFromSheet({ row: 2, through: '待发布', allow: ['video-ready'],
    caption: '独立准备时的简介' }, dependencies);
  assert.deepEqual(calls, ['assigned', 'assigned', 'source-verified', 'enrolled', 'ordered', 'video-ready']);
  assert.equal(ready.taskId, taskId);
  assert.equal(ready.orderId, orderId);
  assert.equal(ready.status, '待发布');
  assert.equal(workflow.execute('publish-status', { row: 2 }).taskTitle, platformTitle);
});

test('草稿视频复用要求两帧匹配、画面具有差异', () => {
  const first = Buffer.from(Array.from({ length: 3072 }, (_, index) => index % 256));
  const next = Buffer.from(first).reverse();
  assert.equal(videoFramesMatch([first, next], [first, next]), true);
  assert.equal(videoFramesMatch([first, next], [next, first]), false);
  assert.equal(videoFramesMatch([first, first], [first, first]), false);
});

test('准备提交后切换登记行，旧页面的提交不能挂到新行', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-row-guard-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 4, sequence: 3, videoId, name: '测试任务', status: '' };
  const workflow = createWorkflow({ directory, readRows: () => [row], resolveSource: () => ({ path: '/test.mp4', bytes: 20 }) });
  workflow.execute('start', { row: 4 });
  workflow.execute('record', { stage: 'source-verified', receipt: { videoId, copiedPath: 'S:\\test.mp4' } });
  workflow.execute('record', { stage: 'form-ready', receipt: { name: title, status: 'prepared', states: { budget: '10000', quotedPrices: [true, true] } } });

  assert.throws(() => workflow.execute('begin', { stage: 'task-published', row: 3 }), /登记行|飞书行/);
  assert.throws(() => workflow.execute('begin', { stage: 'task-published', row: 4, identity: { ...row, videoId: '2000000000' } }), /登记行|飞书行/);
  assert.equal(workflow.execute('status').pending, null);
  const { identity } = workflow.execute('status');
  row.row = 5;
  const current = workflow.execute('begin', { stage: 'task-published', row: 4, identity });
  assert.equal(current.row, 5);
  assert.equal(current.pending.stage, 'task-published');
});

test('投稿回执按简介识别空标题作品，旁边作品状态不能回写本单', async () => {
  const sheetCopy = '测试作品简介 #护肤';
  const url = submissionUrl(taskId).href;
  const evidence = { taskId, taskTitle: title, orderId, videoId, videoTitle: { title: sheetCopy }, editor: editorReceipt(sheetCopy, orderId, title),
    pending: { defaultCover: true }, next: 'verify-post' };
  const another = ['    container', '      text "另一条历史作品"', '      text "2026-12-03 14:10:17"', '      text "平台审核中"'];
  const target = ['    container', '      text "测试作品简介#护肤"', '      text "2026-12-03 14:10:12"'];
  const run = async (lines, afterRefresh) => {
    let reloads = 0;
    const fakeDocument = {
      body: { innerText: [title, `任务ID：${taskId}`, ...lines.flatMap(line => line.match(/text "(.+)"/)?.[1] ?? [])].join('\n') },
      querySelector: selector => selector === '.user-name' ? { innerText: creator } : null,
    };
    const original = globalThis.document;
    const evaluate = (callback, args) => {
      globalThis.document = fakeDocument;
      try { return callback(args); } finally { globalThis.document = original; }
    };
    const page = { url: async () => url, evaluate, reload: async () => { reloads++; }, waitForTimeout: async () => {},
      snapshot: async () => ['root', ...(reloads > 1 && afterRefresh ? afterRefresh : lines)].join('\n'),
      waitForFunction: async (callback, args) => assert.ok(evaluate(callback, args)) };
    const task = { tabs: async () => [{ label: 'p2', url }], page: () => page };
    return publishCreatorVideo(task, evidence, { commit: true, beforeCommit: () => assert.fail('待回执阶段不能重复提交') });
  };
  const wrong = await run([...target, ...another]);
  assert.equal(wrong.platformStatus, undefined);
  assert.equal(wrong.status, '待核实');
  const right = await run([...target, ...another], [...target, '      text "审核中（仅你可见）"', '      text "平台审核中"', ...another]);
  assert.equal(right.platformStatus, '平台审核中');
  assert.equal(right.orderId, orderId);
});

test('投稿编辑器清空旧标题，逐个确认 Sheet2 话题并阻止纯文本话题通过', async () => {
  const sheetCopy = '一段超出原作品标题栏限制的 Sheet2 文案，原文放进简介。#清洁#护肤';
  const context = { taskTitle: title, orderId, sheetCopy };
  const makePage = (applyTopic, rejectsDescriptionFill = false) => {
    let description = sheetCopy;
    let titleValue = sheetCopy.slice(0, 30);
    const selections = [];
    const topicNodes = [];
    const page = {
      url: async () => `https://creator.douyin.com/creator-micro/content/post/video?order_id=${orderId}`,
      snapshot: async () => `星图任务\n${creator}\ntext "任务：${title}"`,
      evaluate: async (callback, args) => {
        if (args.topic) {
          if (args.select) {
            selections.push(args.topic);
            if (applyTopic) topicNodes.push({ innerText: args.topic });
            description += '\u00a0';
          }
          return true;
        }
        const savedDocument = globalThis.document;
        const nodes = {
          video: { duration: 12, videoWidth: 1080, videoHeight: 1920 },
          [args.titleSelector]: { value: titleValue },
          [args.descriptionSelector]: { innerText: description, querySelectorAll: () => topicNodes },
        };
        globalThis.document = { querySelector: selector => nodes[selector] };
        try { return callback(args); } finally { globalThis.document = savedDocument; }
      },
      fill: async (selector, value) => {
        if (selector.startsWith('input')) titleValue = value;
        else if (rejectsDescriptionFill) throw new Error('page.fill did not accept the text');
        else description = value;
      },
      click: async () => {},
      press: async (_selector, key) => {
        if (key === 'Backspace') description = '';
      },
      keyboard: {
        type: async text => { description += text; },
        insertText: async text => { description += text; },
      },
      waitForFunction: async (callback, args) => { assert.ok(await page.evaluate(callback, args)); },
    };
    return { page, selections };
  };
  const successful = makePage(true);
  const prepared = await prepareVerifiedEditor(successful.page, context);
  assert.equal(prepared.title, '');
  assert.equal(prepared.description.trim(), sheetCopy.replace('#清洁#护肤', '#清洁 #护肤'));
  assert.deepEqual(prepared.topics, ['#清洁', '#护肤']);
  assert.deepEqual(successful.selections, prepared.topics);
  await prepareVerifiedEditor(successful.page, context);
  assert.equal(successful.selections.length, 2);

  const keyboardFallback = makePage(true, true);
  const recovered = await prepareVerifiedEditor(keyboardFallback.page, context);
  assert.equal(recovered.description, prepared.description);
  assert.deepEqual(recovered.topics, prepared.topics);

  const overLimit = makePage(true);
  const expectedCaption = '正文 #清洁 #护肤 #油皮 #面膜 #保湿，结尾';
  const longCaption = '正文 #清洁 #护肤 #油皮 #面膜 #保湿#多余，结尾 #超额';
  const capped = await prepareVerifiedEditor(overLimit.page, { ...context, sheetCopy: longCaption });
  assert.equal(capped.caption, expectedCaption);
  assert.deepEqual(overLimit.selections, ['#清洁', '#护肤', '#油皮', '#面膜', '#保湿']);
  assert.equal(captionFor({ caption: longCaption }), expectedCaption);

  const failed = makePage(false);
  await assert.rejects(prepareVerifiedEditor(failed.page, context), /话题 #清洁 尚未生效/);
  assert.deepEqual(failed.selections, ['#清洁']);
});

test('新增品类列后按表头取值，续跑绑定品类，新三类不会补抛光话题', () => {
  const headers = ['序号', '品类', '成片 ID', '名称', '指定标题', '是否含AI生成', '发布形式', '星图任务 ID', '抖音订单 ID', '流程状态', '启动星图', '触发结果'];
  for (const category of ['抛光', '软膜', '眼膜', '泥膜']) {
    const sheet = parseRegistrationTable([headers, [1, category, videoId, '成片', '', '是', '已有星图', taskId]]);
    const [row] = sheet.rows;
    assert.deepEqual([sheet.taskColumn, sheet.orderColumn, sheet.statusColumn], ['H', 'I', 'J']);
    assert.deepEqual([row.category, row.videoId, row.name, row.taskId], [category, videoId, '成片', taskId]);
    assert.throws(() => findSameRegistration([{ ...row, category: '' }], row), /品类/);
    if (category !== '抛光') {
      assert.equal(captionFor({ category, sheetCopy: '纯文案' }), '纯文案');
      assert.throws(() => findSameRegistration([{ ...row, category: '抛光' }], row), /品类/);
    }
  }
});

test('千川单行输入框逐条填入账户，保留平台自动添加的下一行', async () => {
  const { fillQianchuanAccounts, verifyQianchuanAccounts } = await import('./task-form.mjs');
  let entered = ['1825001157254211'];
  const page = {
    waitForSelector: async () => {},
    evaluate: async () => ({ count: entered.length, ids: [...entered], multilineValue: undefined }),
    fill: async (_selector, id) => {
      assert.match(id, /^\d{16}$/);
      entered.push(id);
    },
    press: async () => assert.fail('单行输入已经自动计数，按 Enter 会多计行'),
    click: async (_selector, { label }) => {
      assert.equal(label, '清空模板千川账户');
      entered = [];
    },
  };
  await assert.rejects(verifyQianchuanAccounts(page), /名单不一致/);
  await fillQianchuanAccounts(page);
  assert.deepEqual(new Set(entered), new Set([
    '1771908417273869', '1840316908971072', '1825001157254211',
    '1771908347695112', '1771908448774280', '1782147151966218',
  '1840316938748992',
  '1819411137948739',
  ]));
  const saved = entered.slice();
  await fillQianchuanAccounts(page);
  assert.deepEqual(entered, saved);
  entered.push('1234567890000000');
  await fillQianchuanAccounts(page);
  assert.equal(entered.length, 8);
  await verifyQianchuanAccounts(page);
});

test('两行独立续办，旧版中断记录仍可核对且不会挡住另一行', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-two-rows-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const first = { row: 19, sequence: 18, videoId, name: '旧记录', category: '抛光',
    publicationMode: '已有星图', taskId, status: '' };
  const second = { ...first, row: 20, sequence: 19, videoId: '1000335239', name: '另一条',
    taskId: '7714949994979409939' };
  writeFileSync(join(directory, 'receipt.json'), JSON.stringify({
    active: { identity: first, receipts: {}, pending: { stage: 'assigned' } }, completed: [],
  }));
  const workflow = createWorkflow({ directory, readRows: () => [first, second] });
  assert.equal(workflow.execute('status', { row: 20 }).row, 20);
  const result = await runFromSheet({ row: 20, through: 'assigned', allow: ['assigned'] }, {
    workflow,
    actions: { assigned({ record, commit, beforeCommit }) {
      assert.equal(record.taskId, second.taskId);
      assert.equal(commit, true);
      beforeCommit();
      return { receipt: { taskId: second.taskId, title: '平台任务名', creator, status: '已邀约' } };
    } },
  });
  assert.equal(result.next, 'source-verified');
  assert.equal(workflow.execute('status', { row: 19 }).pending.stage, 'assigned');
  assert.equal(workflow.execute('status', { row: 20 }).taskId, second.taskId);
  assert.throws(() => workflow.execute('record', { stage: 'assigned' }), /请指定飞书行号/);
});

test('下单仅匹配同名同 ID 的行，旁边已下单不能当目标回执', context => {
  const element = (innerText, extra = {}) => ({ innerText, getClientRects: () => [{}], ...extra });
  const classList = ['price_column_3'];
  classList.contains = value => classList.includes(value);
  const header = element('报名价格', { classList });
  const makeRow = (id, action, price) => {
    const button = element(action, { setAttribute: (_, markedId) => { button.markedId = markedId; } });
    return element(`${creator}\n星图ID：${id}`, {
      button,
      cells: [element(price, { classList })],
      querySelectorAll: () => [button],
      closest: selector => selector === 'table' ? { querySelectorAll: () => [header] } : null,
    });
  };
  const target = { name: creator, id: '7714238583402987562' };
  const person = makeRow(target.id, '下单', '¥300');
  const unrelated = makeRow('7714238583402987563', '已下单', '¥301');
  const rows = [unrelated, person];
  const previous = globalThis.document;
  context.after(() => { globalThis.document = previous; });
  globalThis.document = { querySelectorAll: selector => selector === 'tbody tr' ? rows : [] };
  assert.deepEqual(orderRow({ ...target, mark: true }), { ordered: false, canOrder: true });
  assert.equal(person.button.markedId, target.id);
  assert.equal(unrelated.button.markedId, undefined);
  assert.equal(orderRow({ ...target, requireOrdered: true }), null);
  person.button.innerText = '已下单';
  assert.deepEqual(orderRow({ ...target, requireOrdered: true }), { ordered: true });
  rows.push(makeRow(target.id, '下单', '¥300'));
  assert.equal(orderRow(target), null);
});

test('下单查找清空旧筛选，列表重绘后重新核对并只标记目标行', async () => {
  const target = { name: creator, id: '7714238583402987562' };
  let searches = 0, marks = 0, reloads = 0;
  const page = {
    reload: async () => { reloads++; },
    waitForSelector: async () => {},
    fill: async (_, value) => assert.equal(value, ''),
    press: async (_, key) => { assert.equal(key, 'Enter'); searches++; },
    waitForFunction: async () => {},
    waitForTimeout: async () => {},
    evaluate: async (fn, arg) => {
      if (fn !== orderRow) return false;
      assert.equal(arg.name, target.name);
      assert.equal(arg.id, target.id);
      if (searches === 1) return null; // matching row disappeared during redraw
      if (arg.mark) marks++;
      return { ordered: false, canOrder: true };
    },
  };
  assert.deepEqual(await findOrderRow(page, target, { mark: true }), { ordered: false, canOrder: true });
  assert.equal(searches, 2);
  assert.equal(reloads, 1);
  assert.equal(marks, 1);
});

test('红魔方回跳清空搜索后，只沿用跳转前已核实的同名同 ID 证据', async context => {
  const previous = globalThis.document;
  context.after(() => { globalThis.document = previous; });
  const name = '红魔方回跳样例';
  const label = { innerText: name, getClientRects: () => [{}], children: [],
    matches: () => false, querySelectorAll: () => [] };
  const item = { innerText: `${name}\n成片ID：${videoId}`, matches: () => false, querySelectorAll: () => [] };
  label.parentElement = item;
  const input = { value: videoId };
  globalThis.document = { querySelector: () => input, querySelectorAll: () => [label] };
  const url = 'https://rsspro.xmpaohong.com/rss/hmf/videoList';
  const page = {
    label: 'source', url: async () => url,
    waitForSelector: async selector => { if (selector.includes('复制到剪映')) throw new Error('回跳'); },
    fill: async (_, value) => { input.value = value; },
    press: async () => {},
    click: async () => { input.value = ''; },
    evaluate: async (fn, args) => { assert.equal(fn, matchingSourceResult); return fn(args); },
  };
  const task = { tabs: async () => [{ label: page.label, url }], page: async () => page };
  const options = { sDrivePath: 'S:\\错误文件.mp4' };
  await assert.rejects(verifyBrowserSource(task, { identity: { name, videoId } }, options), /S 盘文件名/);
  item.innerText = `${name}\n成片ID：${videoId}1`;
  await assert.rejects(verifyBrowserSource(task, { identity: { name, videoId } }, options), /未核实唯一同名同 ID/);
});

test('登记表兼容红魔方成片 ID 和成片名称表头', () => {
  const values = [
    ['序号', '品类', '红魔方成片 ID', '成片名称', '指定标题', '是否含AI生成', '发布形式', '星图任务 ID', '抖音订单 ID', '流程状态'],
    [20, '抛光', '1000335287 ', '测试成片', '', '否', '已有星图', taskId, null, ''],
  ];
  const [row] = parseRegistrationTable(values).rows;
  assert.equal(row.videoId, '1000335287');
  assert.equal(row.name, '测试成片');
  assert.equal(row.taskId, taskId);
});

test('客户固定列分表按对应行核对达人、报价和操作；缺行或价格错误时不下单', context => {
  const visible = { getClientRects: () => [{}] };
  const classList = Object.assign(['el-table_1_column_7'], { contains(value) { return this.includes(value); } });
  const header = { ...visible, innerText: '报名价格', classList };
  const fixedTable = { querySelectorAll: selector => selector === 'th' ? [header] : bodies };
  const row = (innerText, cells = [], buttons = []) => ({
    ...visible, innerText, cells, closest: () => fixedTable, querySelectorAll: () => buttons,
  });
  const price = value => ({ ...visible, innerText: value, classList });
  const button = innerText => ({ ...visible, innerText, setAttribute(key, value) { this[key] = value; } });
  const target = { name: creator, id: '7714238583402987562' };
  const buy = button('下单'), other = button('已下单'), quote = price('¥300');
  const sections = [
    [row('', [price('¥301')]), row('', [quote])],
    [row(creator + '\n星图ID：7714238583402987563'), row(creator + '\n星图ID：' + target.id)],
    [row('', [], [other]), row('', [], [buy])],
  ];
  const bodies = sections.map(rows => {
    const body = { closest: () => fixedTable, querySelectorAll: () => rows };
    for (const item of rows) item.parentElement = body;
    return body;
  });
  const previous = globalThis.document;
  context.after(() => { globalThis.document = previous; });
  globalThis.document = { querySelectorAll: selector => selector === 'tbody tr' ? sections.flat() : [] };
  assert.deepEqual(orderRow({ ...target, mark: true }), { ordered: false, canOrder: true });
  assert.equal(buy['data-xingtu-order-target'], target.id);
  assert.equal(other['data-xingtu-order-target'], undefined);
  assert.equal(orderRow({ ...target, requireOrdered: true }), null);
  quote.innerText = '¥301';
  assert.equal(orderRow(target), null);
  quote.innerText = '¥300';
  buy.innerText = '已下单';
  assert.deepEqual(orderRow({ ...target, requireOrdered: true }), { ordered: true });
  sections[2].shift();
  assert.equal(orderRow(target), null);
});

test('整单在初查中断时回收本单详情及导航失败的空白页，保留草稿和并行页', async () => {
  const detail = submissionUrl(taskId).href;
  const urls = [detail, 'about:blank', 'https://creator.douyin.com/creator-micro/content/post/video?order_id=1', detail];
  const tabs = [{ label: 'other', openedBy: 'agent', targetId: 'other', url: detail }];
  const closed = [];
  const attach = async () => ({
    tabs: async () => tabs,
    newPage: async () => {
      const label = 'p' + tabs.length;
      const page = { label, targetId: label, url: urls.shift(), openedBy: 'agent',
        evaluate: async () => label !== 'p4', close: async () => closed.push(label) };
      tabs.push(page);
      return page;
    },
    handOff: async () => {},
  });
  const identity = { category: '眼膜', publicationMode: '已有星图', taskId };
  const workflow = { execute: () => ({ row: 2, taskId, identity, next: 'assigned', receipts: {} }) };
  const actions = { inspect: async ({ space }) => {
    const pages = await space('星图眼膜达人');
    for (let i = 0; i < 4; i++) await pages.newPage();
    throw new Error('详情导航中断');
  } };
  await assert.rejects(runFromSheet({ row: 2, through: '已投稿' }, { attach, workflow, actions }), /详情导航中断/);
  assert.deepEqual(closed.sort(), ['p1', 'p2']);
});

test('客户侧三并发、视频上传推流六并发信号量与同达人发布互斥保底三秒错峰', async () => {
  assert.equal(customerConcurrencyLimit, 3);
  assert.equal(uploadConcurrencyLimit, 6);
  assert.equal(defaultCreatorPublishIntervalMs, 3000);
  let clock = 10_000;
  const waited = [];
  const session = createBrowserSession(undefined, undefined, {
    now: () => clock,
    wait: async ms => { waited.push(ms); clock += ms; },
  });
  for (const [acquire, limit] of [
    [session.acquireCustomerSlot, 3],
    [session.acquireUploadSlot, 6],
  ]) {
    const held = await Promise.all(Array.from({ length: limit }, () => acquire()));
    let nextEntered = false;
    const next = acquire().then(release => {
      nextEntered = true;
      return release;
    });
    await new Promise(resolve => setImmediate(resolve));
    assert.equal(nextEntered, false);
    held.pop()();
    (await next)();
    held.forEach(release => release());
  }

  const order = [];
  const firstEntered = Promise.withResolvers();
  const allowFirst = Promise.withResolvers();
  const p1 = session.withCreatorPublish('达人A', async () => {
    order.push('A1-start');
    firstEntered.resolve();
    await allowFirst.promise;
    clock += 1200;
    order.push('A1-end');
  });
  await firstEntered.promise;
  const p2 = session.withCreatorPublish('达人A', async () => {
    order.push(`A2@${clock}`);
  });
  const p3 = session.withCreatorPublish('达人B', async () => {
    order.push(`B1@${clock}`);
  });
  await p3;
  assert.deepEqual(order, ['A1-start', 'B1@10000']);
  allowFirst.resolve();
  await Promise.all([p1, p2]);
  assert.deepEqual(waited, [1800]);
  assert.deepEqual(order, ['A1-start', 'B1@10000', 'A1-end', 'A2@13000']);
});

test('两单争剩余两页时仅一单拿到整对，只有一页时释放占位', async () => {
  const live = new Set();
  let remaining = 2, serial = 0;
  const task = { async newPage() {
    if (remaining === 0) throw Error('Page budget reached');
    remaining--;
    const targetId = String(++serial);
    live.add(targetId);
    return { targetId, async close() { if (live.delete(targetId)) remaining++; } };
  } };
  const a = orderPages(task), b = orderPages(task);
  const [first, second] = await Promise.allSettled([a.reserveFormPages(), b.reserveFormPages()]);
  assert.equal(first.status, 'fulfilled');
  assert.equal(second.status, 'rejected');
  assert.equal(live.size, 2);
  await first.value.form.close();
  await assert.rejects(b.reserveFormPages(), /Page budget/);
  assert.deepEqual([...live], [first.value.lookup.targetId]);
  assert.equal(remaining, 1);
  await first.value.lookup.close();
});

test('旧表单标签重新编号后恢复唯一原单，同名草稿保留核对', async () => {
  const { recoverPreparedForm } = await import('./customer-actions.mjs');
  const dates = ['2026-12-08', '2026-12-14'];
  const tab = (label, key, openedBy = 'agent') => ({ label, targetId: key, openedBy,
    url: 'https://www.xingtu.cn/ad/creator/recruit-form?order_key=' + key });
  const tabs = [tab('p70', 'original'), tab('p56', 'different'), tab('p1', 'personal', 'user')];
  const contents = new Map([['p70', dates], ['p1', dates]]);
  const task = { async peekTabs(filter) { return tabs.filter(filter); },
    async recoverTabs(filter) { return tabs.filter(filter); },
    page(label) { return { evaluate: async () => contents.get(label) }; } };
  const receipt = { page: 'p56', states: { dates } };
  assert.equal((await recoverPreparedForm(task, receipt, '原单')).label, 'p70');
  contents.set('p56', dates);
  await assert.rejects(recoverPreparedForm(task, receipt, '原单'), /多张同名/);
  assert.equal((await recoverPreparedForm(task, { ...receipt, orderKey: 'original' }, '原单')).label, 'p70');
  contents.set('p70', ['2026-12-09', dates[1]]);
  await assert.rejects(recoverPreparedForm(task, { ...receipt, orderKey: 'original' }, '原单'), /日期/);
});

test('跨批次按任务回执收回发布成功页，其他空间或待核实的成功页仍保留', async () => {
  const closed = [];
  const tabs = ['123', '124', '125'].map(id => ({ label: id, openedBy: 'agent', active: true,
    url: 'https://www.xingtu.cn/ad/creator/publish-reconstruct/success?task_id=' + id }));
  await closeCompletedOrderPages({ tabs: async () => tabs, page: id => ({ close: async () => closed.push(id) }) },
    '星图客户-软膜-123', { completed: [], active: [], published: [
      { taskId: '123', space: '星图客户-软膜-123' }, { taskId: '125', space: '星图角色接入' }] });
  assert.deepEqual(closed, ['123']);
});

test('无填表回执时识别已有脚本草稿，同名冲突在开页前返回', async () => {
  const { findUnrecordedDraft } = await import('./customer-actions.mjs');
  const tabs = [];
  const task = { peekTabs: async predicate => tabs.filter(predicate),
    page: () => ({ evaluate: async () => true }) };
  const tab = (label, openedBy) => ({ label, openedBy, url: 'https://www.xingtu.cn/ad/recruit-form?order_key=' + label });
  tabs.push(tab('user', 'user'), tab('orig', 'agent'));
  assert.equal((await findUnrecordedDraft(task, '原单')).label, 'orig');
  tabs.push(tab('dup', 'agent'));
  await assert.rejects(findUnrecordedDraft(task, '原单'), /多张同名/);
});

test('已发布草稿仅在原空间、稳定草稿号和控件内容都相符时回收', async () => {
  const { draftFingerprint } = await import('./browser.mjs');
  const published = [];
  const closed = [];
  const rows = ['same', 'edited', 'pending', 'other-space', 'manual'];
  const task = { tabs: async () => rows.map(label => ({ label, openedBy: label === 'manual' ? 'user' : 'agent',
    url: 'https://www.xingtu.cn/ad/recruit-form?order_key=' + label })),
    page: label => ({ evaluate: async () => [label === 'edited' ? 'changed' : 'original'],
      close: async () => closed.push(label) }) };
  const fingerprint = await draftFingerprint(task.page('same'));
  for (const key of rows.filter(key => key !== 'pending')) {
    published.push({ orderKey: key, fingerprint, taskId: '100', space: key === 'other-space' ? '星图角色接入' : '星图客户-软膜-100' });
  }
  await closeCompletedOrderPages(task, '星图客户-软膜-100', { published, completed: [], active: [] });
  assert.deepEqual(closed, ['same']);
});

test('达人空间回收无文件的空上传入口，保护同单待办、用户页和上传中页面', async () => {
  const closed = [];
  const tabs = ['111','222','333','444'].map(id=>({ label:id, openedBy:id==='444'?'user':'agent',
    url:'https://creator.douyin.com/creator-micro/content/upload?order_id='+id }));
  const task = { tabs: async()=>tabs, page: id=>({ evaluate:async()=>id!=='333', url:async()=>tabs.find(t=>t.label===id).url,
    close:async()=>closed.push(id) }) };
  await closeCompletedOrderPages(task,'星图官方号接单',{completed:[],active:[{orderId:'222',creatorSpace:'星图官方号接单'}]});
  assert.deepEqual(closed,['111']);
});

test('自动开单遇满页立即退回，不检查其他订单草稿', async () => {
  let inspected = false;
  const pages = orderPages({ newPage: async () => { throw Error('Page budget reached'); } });
  await assert.rejects(pages.reserveFormPages(() => { inspected = true; }), /Page budget/);
  assert.equal(inspected, false);
});

test('回收旧稿只占一个核验页，检查失败释放本次占位', async () => {
  let active = 0;
  const pages = orderPages({ newPage: async () => {
    assert.equal(active++, 0);
    return { targetId: 'check', close: async () => { active--; } };
  } });
  const draft = { label: 'original' };
  const reservation = await pages.reserveFormPages(() => draft);
  assert.equal(reservation.prior, draft);
  await reservation.lookup.close();
  await assert.rejects(pages.reserveFormPages(() => { throw Error('多张同名'); }), /多张同名/);
  assert.equal(active, 0);
});

test('同任务的派单与下单共用互斥区间', { timeout: 2500 }, async () => {
  const session = createBrowserSession();
  let writers = 0, peakWriters = 0;
  const run = (row, stage) => {
    const identity = { row, category: '抛光', taskId, publicationMode: '已有星图' };
    const workflow = { execute: () => ({ row, identity, taskId, receipts: {}, next: stage }) };
    const actions = { [stage]: async () => {
      peakWriters = Math.max(peakWriters, ++writers);
      await new Promise(resolve => setImmediate(resolve));
      writers--;
      return { stop: { status: '待确认' } };
    } };
    return runFromSheet({ row, through: '待发布' }, { session, workflow, actions });
  };
  await Promise.all([run(2, 'assigned'), run(3, 'ordered')]);
  assert.equal(peakWriters, 1);
});

test('独立投稿空间使用原达人配置，锚点窗口关闭时可从持久化 Profile 回退，续单只接入原空间', async () => {
  const entries = [{ name: '软膜达人', profileId: 'Profile 4' }];
  const api = {
    list: async () => entries,
    open: async (...args) => args,
    resume: async id => id,
    profiles: async () => ({ profiles: [{ id: 'Profile 2', name: '洋 刘' }, { id: 'Profile 4', name: '星图软膜' }] }),
  };
  const open = create => openPostingSpace('星图投稿-软膜-123-456', '软膜达人', { create }, api);
  assert.deepEqual(await open(true), ['星图投稿-软膜-123-456', { profileId: 'Profile 4' }]);
  // 锚点空间窗口未打开时，自动通过持久化 Profile 名称定位登录态
  assert.deepEqual(await openPostingSpace('星图客户-软膜-123-456', '星图角色接入', { create: true }, api),
    ['星图客户-软膜-123-456', { profileId: 'Profile 2' }]);
  await assert.rejects(open(false), /不存在/);
  const child = { name: '星图投稿-软膜-123-456', profileId: 'Profile 4', ownership: 'agentDelegatedToUser', id: 7 };
  entries.push(child);
  assert.equal(await open(false), 7);
  child.profileId = 'Profile 3';
  await assert.rejects(open(true), /不符/);
  child.profileId = 'Profile 4';
  child.ownership = 'user';
  await assert.rejects(open(false), /用户控制/);
});

test('千川多行文本框一次批量填入剩余账户，无需逐行循环 IPC', async () => {
  const { fillQianchuanAccounts } = await import('./task-form.mjs');
  let entered = ['1825001157254211'];
  let fills = 0;
  let multilineValue = '1825001157254211';
  const page = {
    waitForSelector: async () => {},
    evaluate: async () => ({ count: entered.length, ids: [...entered], multilineValue }),
    fill: async (_selector, text) => {
      fills++;
      multilineValue = text;
    },
    press: async (_selector, key) => {
      assert.equal(key, 'Enter');
      entered = [...new Set(multilineValue.split(/\s+/).filter(Boolean))];
      multilineValue = '';
    },
    click: async () => { assert.fail('已有合法子集不应清空重填'); },
  };
  await fillQianchuanAccounts(page);
  assert.equal(fills, 1);
  assert.equal(entered.length, 8);
});

test('同轮新建表单直通发布与派单传递 fresh 标记，跨轮续跑自动恢复完整查重', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-fresh-pass-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const row = { row: 2, sequence: 1, videoId, name: '测试任务', category: '抛光', publicationMode: '创建星图', status: '' };
  const workflow = createWorkflow({ directory, readRows: () => [{ ...row }], syncIds: () => ({ ...row, taskId }),
    resolveSource: () => ({ path: '/verified.mp4', bytes: 64 }) });
  const observed = [];
  const actions = {
    'source-verified': async () => ({ receipt: { videoId, copiedPath: 'S:\\verified.mp4' } }),
    'form-ready': async () => ({ receipt: { name: title, status: 'prepared', page: 'p2', states: { budget: '10000', quotedPrices: [true, true] } } }),
    'task-published': async ({ freshForm, commit, beforeCommit }) => {
      observed.push({ stage: 'task-published', freshForm });
      if (!commit) return { stop: { status: '待确认', stage: 'task-published' } };
      beforeCommit();
      return { receipt: { title, taskId, status: '已发布' } };
    },
    assigned: async ({ freshTask, beforeCommit }) => {
      observed.push({ stage: 'assigned', freshTask });
      beforeCommit();
      return { receipt: { taskId, title, creator, status: '已邀约' } };
    },
  };
  await runFromSheet({ row: 2, through: 'assigned', allow: [] }, { workflow, actions, attach: async () => ({ tabs: async () => [], handOff: async () => {} }) });
  assert.deepEqual(observed, [{ stage: 'task-published', freshForm: true }]);
  observed.length = 0;
  await runFromSheet({ row: 2, through: 'assigned', allow: ['task-published', 'assigned'] },
    { workflow, actions, attach: async () => ({ tabs: async () => [], handOff: async () => {} }) });
  assert.deepEqual(observed, [
    { stage: 'task-published', freshForm: false },
    { stage: 'assigned', freshTask: false },
  ]);

  const dir2 = mkdtempSync(join(tmpdir(), 'xingtu-fresh-chain-'));
  context.after(() => rmSync(dir2, { recursive: true, force: true }));
  const wf2 = createWorkflow({ directory: dir2, readRows: () => [{ ...row }], syncIds: () => ({ ...row, taskId }),
    resolveSource: () => ({ path: '/verified.mp4', bytes: 64 }) });
  observed.length = 0;
  await runFromSheet({ row: 2, through: 'assigned', allow: ['task-published', 'assigned'] },
    { workflow: wf2, actions, attach: async () => ({ tabs: async () => [], handOff: async () => {} }) });
  assert.deepEqual(observed, [
    { stage: 'task-published', freshForm: true },
    { stage: 'assigned', freshTask: true },
  ]);
});

test('空间清理并行核验多个空上传标签并按原顺序关闭', async () => {
  const closed = [];
  const tabs = ['111', '222', '333'].map(id => ({
    label: id, openedBy: 'agent', url: 'https://creator.douyin.com/creator-micro/content/upload?order_id=' + id,
  }));
  const task = {
    tabs: async () => tabs,
    page: id => ({
      evaluate: async () => true,
      url: async () => tabs.find(t => t.label === id).url,
      close: async () => closed.push(id),
    }),
  };
  const started = performance.now();
  await closeCompletedOrderPages(task, '星图官方号接单', { completed: [], active: [] });
  const elapsed = performance.now() - started;
  assert.deepEqual(closed, ['111', '222', '333']);
  assert.ok(elapsed < 1100, `Expected parallel 500ms inspection (<1100ms), got ${elapsed}ms`);
});

test('异步工作流并发写回执与飞书状态不阻塞事件循环，锁竞争平滑排队不报错', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-async-workflow-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const rows = [1, 2].map(i => ({
    row: i + 1, sequence: i, videoId: String(1000339000 + i), name: `异步成片${i}`,
    category: '抛光', sheetId: '957fc5', publicationMode: '已有星图',
    taskId: String(7715000000000000000n + BigInt(i)), status: '', aiGenerated: '否',
  }));
  let ticksDuringIo = 0;
  const ticker = setInterval(() => { ticksDuringIo++; }, 5);
  try {
    const workflow = createWorkflow({
      directory,
      readRowsAsync: async () => {
        await new Promise(r => setTimeout(r, 20));
        return rows.map(r => ({ ...r }));
      },
      readTitlesAsync: async () => [{ title: '异步标题一', row: 2 }, { title: '异步标题二', row: 3 }],
      syncIdsAsync: async (id, ids) => {
        await new Promise(r => setTimeout(r, 15));
        const hit = rows.find(r => r.videoId === id.videoId);
        return Object.assign(hit, Object.fromEntries(Object.entries(ids).filter(([, v]) => v)));
      },
      markReadyAsync: async id => {
        await new Promise(r => setTimeout(r, 15));
        const hit = rows.find(r => r.videoId === id.videoId);
        hit.status = '待发布';
        return { ...hit };
      },
      markSubmittedAsync: async id => {
        await new Promise(r => setTimeout(r, 15));
        const hit = rows.find(r => r.videoId === id.videoId);
        hit.status = '已投稿';
        return { ...hit };
      },
      resolveSource: () => ({ path: '/async.mp4', bytes: 64 }),
    });
    assert.equal(workflow.isAsync, true);

    await Promise.all(rows.map(async (r, index) => {
      const oid = String(7716000000000000000n + BigInt(index + 1));
      await workflow.executeAsync('start', { identity: r });
      await workflow.executeAsync('record', { identity: r, stage: 'assigned', receipt: { taskId: r.taskId, title: `抛光-异步成片${index + 1}`, creator, status: '已邀约' } });
      await workflow.executeAsync('record', { identity: r, stage: 'source-verified', receipt: { videoId: r.videoId, copiedPath: 'S:\\async.mp4' } });
      await workflow.executeAsync('record', { identity: r, stage: 'enrolled', receipt: { taskId: r.taskId, creator, price: 300, status: '已报名' } });
      await workflow.executeAsync('record', { identity: r, stage: 'ordered', receipt: { taskId: r.taskId, creator, price: 300, deliveryDate: '2026-12-25', status: '已下单' } });
      const chosen = await workflow.executeAsync('video-title', { identity: r });
      const ed = editorReceipt(chosen.title, oid, `抛光-异步成片${index + 1}`);
      await workflow.executeAsync('record', { identity: r, stage: 'video-ready', receipt: { taskId: r.taskId, videoId: r.videoId, orderId: oid, editor: ed, page: 'p2', uploadMode: 'uploaded', publishEnabled: true } });
      await workflow.executeAsync('writeback', { identity: r });
      await workflow.executeAsync('publish-begin', { row: r.row, identity: r, receipt: { taskId: r.taskId, orderId: oid, videoId: r.videoId, defaultCover: true, declaration: 'none' } });
      await workflow.executeAsync('publish-record', { row: r.row, identity: r, receipt: { taskId: r.taskId, orderId: oid, videoId: r.videoId, creator, defaultCover: true, platformStatus: '审核通过', evidence: '通过' } });
      await workflow.executeAsync('publish-writeback', { row: r.row, identity: r });
    }));
  } finally {
    clearInterval(ticker);
  }
  assert.ok(ticksDuringIo >= 5, `事件循环在飞书异步 I/O 期间应持续响应，实际 tick=${ticksDuringIo}`);
  assert.ok(rows.every(r => r.status === '已投稿'));
});

test('红魔方先做轻量预检：预热单零下载不占盘，正常单在客户下单期间并行下载原片', async context => {
  const makeEnv = ({ preheat }) => {
    const directory = mkdtempSync(join(tmpdir(), 'xingtu-parallel-media-'));
    context.after(() => rmSync(directory, { recursive: true, force: true }));
    const row = { row: 2, sequence: 1, videoId, name: '测试任务', category: '抛光', sheetId: '957fc5',
      publicationMode: '创建星图', status: '', aiGenerated: '否' };
    const workflow = createWorkflow({
      directory,
      readRows: () => [{ ...row }],
      readTitles: () => [{ title: '并行下载文案', row: 2 }],
      syncIds: (_id, ids) => Object.assign(row, Object.fromEntries(Object.entries(ids).filter(([, v]) => v))),
      markReady: () => Object.assign(row, { status: '待发布' }),
      resolveSource: () => ({ path: '/parallel.mp4', bytes: 1024 }),
    });
    const timeline = [];
    const downloadStarted = Promise.withResolvers();
    const orderEntered = Promise.withResolvers();
    const ensureSourceFile = async () => {
      timeline.push('download-start');
      downloadStarted.resolve();
      await orderEntered.promise;
      timeline.push('download-finish');
      return { videoId, copiedPath: 'S:\\parallel.mp4' };
    };
    const actions = {
      inspect: async () => null,
      'source-verified': async ({ precheckOnly }) => {
        assert.equal(precheckOnly, true);
        timeline.push('precheck');
        return { receipt: {
          videoId, redMagicName: '测试任务', uniqueId: true,
          apiMedia: { url: 'https://cdn.example.test/raw.mp4', extension: '.mp4', bytes: 1024 },
          evidence: '预检通过',
        } };
      },
      'form-ready': async () => ({ receipt: { name: title, status: 'prepared', page: 'p2', states: { budget: '10000', quotedPrices: [true, true] } } }),
      'task-published': async ({ beforeCommit }) => { beforeCommit(); return { receipt: { title, taskId, status: '已发布' } }; },
      assigned: async ({ beforeCommit }) => { beforeCommit(); return { receipt: { taskId, creator, status: '已邀约' } }; },
      enrolled: async ({ beforeCommit }) => {
        if (preheat) return { stop: { status: '预热中', opensAt: 999999 } };
        beforeCommit();
        return { receipt: { taskId, creator, price: 300, status: '已报名' } };
      },
      ordered: async ({ beforeCommit }) => {
        await downloadStarted.promise;
        timeline.push('ordered-during-download');
        orderEntered.resolve();
        beforeCommit({ deliveryDate: '2026-12-22' });
        return { receipt: { taskId, creator, price: 300, deliveryDate: '2026-12-22', status: '已下单' } };
      },
      'video-ready': async ({ record, sheetCopy }) => {
        assert.equal(record.receipts['source-verified'].path, '/parallel.mp4');
        timeline.push('video-ready');
        return { receipt: { taskId, videoId, orderId, editor: editorReceipt(sheetCopy, orderId, title), page: 'p2', uploadMode: 'uploaded', publishEnabled: true } };
      },
    };
    const openOrder = async name => ({ name, tabs: async () => [], finish: async () => {}, handOff: async () => {} });
    return { timeline, run: () => runFromSheet({
      row: 2, through: '待发布', allow: ['task-published', 'assigned', 'enrolled', 'ordered', 'video-ready'],
    }, { workflow, actions, openOrder, ensureSourceFile }) };
  };

  // 1. 预热单：只做 0.3s 预检，不启动原片下载
  const warming = makeEnv({ preheat: true });
  assert.equal((await warming.run()).status, '预热中');
  assert.deepEqual(warming.timeline, ['precheck']);

  // 2. 正常单：报名成功后后台并行下载，与客户下单重叠执行，进入 video-ready 前已完成落盘升级
  const normal = makeEnv({ preheat: false });
  assert.equal((await normal.run()).status, '待发布');
  assert.deepEqual(normal.timeline, ['precheck', 'download-start', 'ordered-during-download', 'download-finish', 'video-ready']);
});

test('抖音点击发布确认后立即释放达人发布互斥锁，不把星图刷新回读留在锁内', async () => {
  const sheetCopy = '测试发布锁缩窗 #护肤';
  const detailUrl = submissionUrl(taskId).href;
  let editorUrl = `https://creator.douyin.com/creator-micro/content/post/video?order_id=${orderId}`;
  const events = [];
  let inMutex = false;

  let detailReloaded = false;
  const detail = {
    label: 'p2',
    url: async () => detailUrl,
    reload: async () => {
      detailReloaded = true;
      events.push(`detail-reload:inMutex=${inMutex}`);
    },
    waitForTimeout: async () => {},
    waitForFunction: async () => true,
    evaluate: () => true,
    snapshot: async () => detailReloaded ? [
      'root',
      '  container',
      '    text "测试发布锁缩窗 #护肤"',
      '    text "2026-12-09 03:00:00"',
      '    text "平台审核中"',
    ].join('\n') : 'root',
  };
  const editor = editorReceipt(sheetCopy, orderId, title);
  let cover = 'vertical';
  let preview = false;
  let coverPreviewsPending = 0;
  const editorPage = {
    label: 'p3',
    url: async () => editorUrl,
    snapshot: async () => [
      '星图任务', creator, `text "任务：${title}"`,
      'text "设置封面"', 'image', ...(coverPreviewsPending-- > 0 ? ['text "选择封面"'] : []),
      'text "竖封面3:4"', 'image', 'text "横封面4:3"', 'text "作品描述"',
      'text "自主声明"', 'text "无需添加自主声明"',
      'text "预览视频"',
      ...(cover === 'vertical' ? ['text "竖封面预览（3:4）"', 'button [ref=44, loc=role:button[name="设置横封面"]]'] :
        cover === 'horizontal' ? ['text "横封面预览（4:3）"', 'button [ref=45, loc=role:button[name="完成"]]'] : []),
    ].join('\n'),
    evaluate: async fn => {
      if (fn.name === 'editorState') {
        return { title: '', description: editor.caption, topics: editor.topics,
          duration: preview ? 12 : 0, width: preview ? 1080 : 0, height: preview ? 1920 : 0 };
      }
      return true;
    },
    waitForFunction: async () => true,
    waitForSelector: async () => {},
    click: async (_sel, { label } = {}) => {
      if (label === '发布该单抖音作品') {
        events.push(`click-publish:inMutex=${inMutex}`);
        editorUrl = 'https://creator.douyin.com/creator-micro/content/manage';
      } else if (label === '采用默认竖封面') {
        assert.equal(cover, 'vertical');
        cover = 'horizontal';
      } else if (label === '保存默认双封面') {
        assert.equal(cover, 'horizontal');
        cover = 'saved';
        coverPreviewsPending = 1;
      } else if (label === '打开本单视频预览') {
        assert.equal(cover, 'saved');
        preview = true;
      } else {
        assert.fail(`不应重开已存在的封面弹窗：${label}`);
      }
    },
  };
  const task = {
    tabs: async () => [{ label: 'p2', url: detailUrl, openedBy: 'agent' }, { label: 'p3', url: editorUrl, openedBy: 'agent' }],
    recoverTabs: async pred => [{ label: 'p2', url: detailUrl, openedBy: 'agent' }, { label: 'p3', url: editorUrl, openedBy: 'agent' }].filter(pred),
    page: label => (label === 'p2' ? detail : editorPage),
  };
  const result = await publishCreatorVideo(task, {
    taskId, taskTitle: title, orderId, videoId, editorPage: 'p3', editor,
    videoTitle: { title: sheetCopy }, declaration: 'none', creator, category: '抛光', reuseDefaultCover: true,
  }, {
    commit: true,
    beforeCommit: async () => { events.push(`before-commit:inMutex=${inMutex}`); },
    saveEditor: async () => {},
    withPublish: async run => {
      inMutex = true;
      events.push('mutex-enter');
      try { return await run(); } finally {
        inMutex = false;
        events.push('mutex-exit');
      }
    },
  });
  assert.equal(result.platformStatus, '平台审核中');
  assert.deepEqual(events, [
    'mutex-enter',
    'before-commit:inMutex=true',
    'click-publish:inMutex=true',
    'mutex-exit',
    'detail-reload:inMutex=false',
  ]);
});

test('作品描述位于封面前时复用已加载的两张封面卡片并继续发布', async () => {
  const sheetCopy = '封面字段顺序变化测试 #护肤';
  const detailUrl = submissionUrl(taskId).href;
  const orderUrl = `https://creator.douyin.com/creator-micro/content/post/video?order_id=${orderId}`;
  const editor = editorReceipt(sheetCopy, orderId, title);
  const previews = [
    ['竖封面3:4', 788, 1051, ''],
    ['横封面4:3', 788, 590, '封面不佳'],
  ].map(([ratio, naturalWidth, naturalHeight, warning]) => ({
    innerText: `${ratio}\n${warning}\n编辑封面`,
    getClientRects: () => [{}],
    querySelector: selector => selector.includes('cover-tip') ? { textContent: ratio } : {
      naturalWidth, naturalHeight, currentSrc: 'https://creator.douyin.com/cover.jpg', getClientRects: () => [{}],
    },
  }));
  let published = false;
  const detail = {
    label: 'p2',
    url: async () => detailUrl,
    reload: async () => {},
    waitForFunction: async () => true,
    evaluate: async () => true,
    snapshot: async () => published ? [
      `text "${editor.caption}"`, 'text "2026-12-10 16:24:00"', 'text "平台审核中"',
    ].join('\n') : 'root',
  };
  const upload = {
    label: 'p3',
    url: async () => published ? 'https://creator.douyin.com/creator-micro/content/manage' : orderUrl,
    snapshot: async () => [
      '星图任务', creator, `text "任务：${title}"`, 'text "作品描述"', 'text "设置封面"',
      'image', 'text "竖封面3:4"', 'image', 'text "封面不佳"', 'text "横封面4:3"',
      'text "自主声明"', 'text "无需添加自主声明"',
    ].join('\n'),
    evaluate: async fn => {
      if (fn.name === 'editorState') {
        return { title: '', description: editor.caption, topics: editor.topics,
          duration: editor.duration, width: editor.width, height: editor.height };
      }
      if (fn.name !== 'readCoverCards') return true;
      const originalDocument = globalThis.document;
      try {
        globalThis.document = { querySelectorAll: () => previews };
        return fn();
      } finally {
        if (originalDocument === undefined) delete globalThis.document;
        else globalThis.document = originalDocument;
      }
    },
    waitForFunction: async () => true,
    click: async (_selector, { label }) => {
      assert.equal(label, '发布该单抖音作品');
      published = true;
    },
  };
  const tabs = [{ label: 'p2', url: detailUrl }, { label: 'p3', url: orderUrl }];
  const result = await publishCreatorVideo({
    tabs: async () => tabs, recoverTabs: async matches => tabs.filter(matches),
    page: label => label === 'p2' ? detail : upload,
  }, {
    taskId, taskTitle: title, orderId, videoId, editorPage: 'p3', editor, creator, category: '抛光',
    videoTitle: { title: sheetCopy }, declaration: 'none',
  }, { commit: true, beforeCommit: async () => {}, saveEditor: async () => {} });
  assert.equal(result.platformStatus, '平台审核中');
  assert.deepEqual(result.issues, ['平台提示封面不佳']);
});

test('本机刚创建并分发的全新「已有星图」任务跳过达人端 6 秒初查，外部任务仍保留初查', async context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-skip-fresh-inspect-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const createdRow = { row: 2, sequence: 1, videoId: '1000111001', name: '主建单', category: '抛光',
    sheetId: '957fc5', publicationMode: '创建星图', status: '', aiGenerated: '否' };
  const sharedRow = { row: 3, sequence: 2, videoId: '1000111002', name: '复用单', category: '抛光',
    sheetId: '957fc5', publicationMode: '已有星图', taskId, status: '', aiGenerated: '否' };
  const externalRow = { ...sharedRow, row: 4, sequence: 3, videoId: '1000111003', taskId: '7799999999999999999' };
  const rows = [createdRow, sharedRow, externalRow];
  const workflow = createWorkflow({
    directory,
    readRows: () => rows.map(r => ({ ...r })),
    syncIds: () => createdRow,
    resolveSource: () => ({ path: '/test.mp4', bytes: 32 }),
  });
  // 记录本机新建星图任务 taskId
  workflow.execute('start', { row: 2 });
  workflow.execute('record', { row: 2, stage: 'source-verified', receipt: { videoId: createdRow.videoId, copiedPath: 'S:\\a.mp4' } });
  workflow.execute('record', { row: 2, stage: 'form-ready', receipt: { name: '抛光-主建单', status: 'prepared', states: { budget: '10000', quotedPrices: [true, true] } } });
  workflow.execute('begin', { row: 2, stage: 'task-published' });
  workflow.execute('record', { row: 2, stage: 'task-published', receipt: { title: '抛光-主建单', taskId, status: '已发布' } });
  assert.equal(isLocallyCreatedTask(taskId, directory), true);

  const inspected = [];
  const actions = {
    inspect: async ({ record }) => { inspected.push(record.identity.videoId); return null; },
    'source-verified': async ({ record }) => ({ receipt: { videoId: record.identity.videoId, copiedPath: 'S:\\b.mp4' } }),
    assigned: async () => ({ stop: { status: '待确认' } }),
  };
  const openOrder = async name => ({ name, tabs: async () => [], finish: async () => {}, handOff: async () => {} });
  await runFromSheet({ row: 3, through: '已投稿' }, { workflow, actions, openOrder });
  assert.deepEqual(inspected, []);
  await runFromSheet({ row: 4, through: '已投稿' }, { workflow, actions, openOrder });
  assert.deepEqual(inspected, [externalRow.videoId]);
});

test('已终态历史订单自动归档至 receipt-archive.jsonl，保留热账本轻量与近期标题去重记忆', context => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-archive-ledger-'));
  context.after(() => rmSync(directory, { recursive: true, force: true }));
  const rows = Array.from({ length: 4 }, (_, i) => ({
    row: i + 2, sequence: i + 1, videoId: String(1000888001 + i), name: `归档任务${i}`,
    category: '抛光', sheetId: '957fc5', publicationMode: '创建星图', status: '', aiGenerated: '否',
  }));
  const pool = [1, 2, 3, 4].map(n => ({ title: `标题文案${n}`, sheet: 'Sheet2', row: n + 1 }));
  const workflow = createWorkflow({
    directory,
    hotTerminalLimit: 2,
    readRows: () => rows,
    readTitles: () => pool,
    syncIds: (id, ids) => Object.assign(rows.find(r => r.videoId === id.videoId), ids),
    markReady: id => Object.assign(rows.find(r => r.videoId === id.videoId), { status: '待发布' }),
    markSubmitted: id => Object.assign(rows.find(r => r.videoId === id.videoId), { status: '已投稿' }),
    resolveSource: () => ({ path: '/arc.mp4', bytes: 32 }),
  });

  for (let i = 0; i < 4; i++) {
    const r = rows[i];
    const tid = String(7718000000000000001n + BigInt(i));
    const oid = String(7719000000000000001n + BigInt(i));
    const tName = `抛光-${r.name}`;
    workflow.execute('start', { row: r.row });
    workflow.execute('record', { row: r.row, stage: 'source-verified', receipt: { videoId: r.videoId, copiedPath: 'S:\\arc.mp4' } });
    workflow.execute('record', { row: r.row, stage: 'form-ready', receipt: { name: tName, status: 'prepared', states: { budget: '10000', quotedPrices: [true, true] } } });
    workflow.execute('begin', { row: r.row, stage: 'task-published' });
    workflow.execute('record', { row: r.row, stage: 'task-published', receipt: { title: tName, taskId: tid, status: '已发布' } });
    workflow.execute('record', { row: r.row, stage: 'assigned', receipt: { taskId: tid, creator, status: '已邀约' } });
    workflow.execute('record', { row: r.row, stage: 'enrolled', receipt: { taskId: tid, creator, price: 300, status: '已报名' } });
    workflow.execute('record', { row: r.row, stage: 'ordered', receipt: { taskId: tid, creator, price: 300, deliveryDate: '2026-12-25', status: '已下单' } });
    const chosen = workflow.execute('video-title', { row: r.row });
    const ed = editorReceipt(chosen.title, oid, tName);
    workflow.execute('record', { row: r.row, stage: 'video-ready', receipt: { taskId: tid, videoId: r.videoId, orderId: oid, editor: ed, page: 'p2', uploadMode: 'uploaded', publishEnabled: true } });
    workflow.execute('writeback', { row: r.row });
    workflow.execute('publish-begin', { row: r.row, receipt: { taskId: tid, orderId: oid, videoId: r.videoId, defaultCover: true, declaration: 'none' } });
    // 第 2 单设为仍在审核中（非终态），其余 3 单为已完成（真正终态）
    const platformStatus = i === 1 ? '平台审核中' : '已完成';
    workflow.execute('publish-record', { row: r.row, receipt: { taskId: tid, orderId: oid, videoId: r.videoId, creator, defaultCover: true, platformStatus, evidence: '验证' } });
    workflow.execute('publish-writeback', { row: r.row });
  }

  const hot = JSON.parse(readFileSync(join(directory, 'receipt.json'), 'utf8'));
  const archivedLines = readFileSync(join(directory, 'receipt-archive.jsonl'), 'utf8').trim().split('\n').map(line => JSON.parse(line));
  // 3 单终态超出 hotTerminalLimit=2 -> 最早 1 单终态归档，热库保留 1 单审核中 + 最新 2 单终态 = 3 单
  assert.equal(archivedLines.length, 1);
  assert.equal(archivedLines[0].identity.videoId, rows[0].videoId);
  assert.equal(hot.completed.length, 3);
  assert.equal(hot.recentTitles.length, 1);
  assert.equal(isLocallyCreatedTask('7718000000000000001', directory), true);
  // 4 单抽取的标题互不重复（归档单标题仍在 recentTitles 去重记忆内）
  const usedTitles = new Set([archivedLines[0].videoTitle.title, ...hot.completed.map(c => c.videoTitle.title)]);
  assert.equal(usedTitles.size, 4);
  assert.equal(readPublicationReceipts(directory).length, 4);
});

test('旧抖音上传标签页关闭后，核实星图尚无已提交作品即自动清理 pending 并重新打开上传窗口自愈', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-self-heal-upload-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'heal.mp4');
  writeFileSync(file, 'mp4data');
  const source = { path: file, bytes: 7 };
  const detailUrl = submissionUrl(taskId).href;
  let popupUrl = `https://creator.douyin.com/creator-micro/content/upload?order_id=${orderId}`;
  const clearedReasons = [];
  let uploadedCount = 0;
  const editor = editorReceipt('自愈上传文案', orderId, title);

  const popup = {
    label: 'p9',
    targetId: 'p9',
    url: async () => popupUrl,
    snapshot: async () => `星图任务\n${creator}\n任务：${title}`,
    waitForFunction: async () => true,
    waitForSelector: async () => {},
    setInputFiles: async (_sel, files) => {
      assert.deepEqual(files, [file]);
      uploadedCount++;
      popupUrl = `https://creator.douyin.com/creator-micro/content/post/video?order_id=${orderId}`;
    },
  };
  const detail = {
    label: 'p2',
    targetId: 'p2',
    goto: async () => {},
    url: async () => detailUrl,
    snapshot: async () => '立即投稿',
    waitForSelector: async () => {},
    waitForFunction: async () => true,
    waitForEvent: () => Promise.resolve(popup),
    click: async () => ({ popups: [{ label: 'p9' }] }),
    evaluate: async fn => {
      // readCreatorTask returns true; readCreatorWorks returns [] (no submitted works!)
      const src = String(fn);
      if (src.includes('.video-list')) return [];
      return true;
    },
  };
  const task = {
    tabs: async () => [], // 旧标签 p573 已不存在！
    newPage: async () => detail,
    page: label => (label === 'p9' ? popup : detail),
    trackPopup: () => {},
    closeOwned: async () => {},
  };
  const record = {
    taskId,
    taskTitle: title,
    identity: { category: '抛光', orderId },
    receipts: { 'source-verified': { videoId, sDrivePath: 'S:\\heal.mp4' } },
    pending: {
      stage: 'video-ready',
      attempt: { orderId, page: 'p573', taskId, videoId, source: { ...source, modifiedAt: statSync(file).mtimeMs }, selected: true },
    },
  };
  const healed = await prepareCreatorVideo(task, record, {
    commit: false,
    clearPendingRetry: async reason => { clearedReasons.push(reason); },
    beforeCommit: async () => {},
    saveUploadSelection: async () => {},
  }, {
    resolveSource: () => source,
    prepareEditor: async () => editor,
    awaitUpload: async () => true,
    awaitPreview: async () => true,
  });
  assert.equal(clearedReasons.length, 1);
  assert.equal(uploadedCount, 1);
  assert.equal(healed.publishEnabled, true);
  assert.equal(healed.page, 'p9');
});

test('同达人多单并发时，全新首传单跳过账号级「继续编辑」横幅直接选片，防止串入兄弟订单草稿', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-concurrent-draft-guard-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const file = join(dir, 'fresh.mp4');
  writeFileSync(file, 'fresh-video-bytes');
  const source = { path: file, bytes: statSync(file).size };
  let url = `https://creator.douyin.com/creator-micro/content/upload?order_id=${orderId}`;
  let clickedDraft = 0;
  let uploaded = 0;
  let held = false;
  const editor = editorReceipt('同号并发文案', orderId, title);
  const page = {
    label: 'p12',
    url: async () => url,
    snapshot: async () => `text "你还有上次未发布的视频，是否继续编辑？"\ntext "继续编辑"\n星图任务\n${creator}\n任务：${title}`,
    waitForSelector: async () => {},
    waitForFunction: async () => true,
    evaluate: async fn => {
      assert.ok(held);
      const document = { body: { innerText: '视频上传成功' }, querySelector: () => null };
      return Function('document', 'return (' + fn + ')()')(document);
    },
    click: async selector => {
      if (String(selector).includes('继续编辑')) clickedDraft++;
    },
    setInputFiles: async (_sel, paths) => {
      assert.ok(held);
      assert.deepEqual(paths, [file]);
      uploaded++;
      url = `https://creator.douyin.com/creator-micro/content/post/video?order_id=${orderId}`;
    },
  };
  const task = {
    tabs: async () => [{ label: 'p12', url, openedBy: 'agent' }],
    page: () => page,
  };
  const record = {
    taskId,
    taskTitle: title,
    identity: { category: '抛光', orderId },
    receipts: { 'source-verified': { videoId, sDrivePath: 'S:\\fresh.mp4' } },
  };
  const out = await prepareCreatorVideo(task, record, {
    commit: true,
    acquireUploadSlot: async () => { held = true; return () => { held = false; }; },
    beforeCommit: async () => {},
    saveUploadSelection: async () => {},
  }, {
    resolveSource: () => source,
    prepareEditor: async () => editor,
    awaitPreview: async () => { assert.equal(held, false); return true; },
  });
  assert.equal(clickedDraft, 0);
  assert.equal(uploaded, 1);
  assert.equal(out.uploadMode, 'uploaded');
  assert.equal(out.publishEnabled, true);
});

test('批量审核巡检修复历史过渡态误停、支持无本地回执表格行兜底并按同任务合并开页', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-batch-audit-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const reviewPath = join(dir, 'publication-review.json');

  // 1) 旧版只存了 { terminal: true } 或过渡态 "待客户审核/审核通过" 的记录不视为真正终态；被拒单在 7 天窗口内保持低频复查，超期才封存
  assert.equal(isConfirmedTerminalAudit({ nextAt: 100, terminal: true }), false);
  assert.equal(isConfirmedTerminalAudit({ nextAt: 100, terminal: true, status: '待客户审核' }), false);
  assert.equal(isConfirmedTerminalAudit({ nextAt: 100, terminal: true, status: '审核通过' }), false);
  assert.equal(isConfirmedTerminalAudit({ nextAt: 100, terminal: true, status: '结果公示中' }), false);
  assert.equal(isConfirmedTerminalAudit({ nextAt: 100, terminal: true, rejected: true, rejectedAt: 1000 }, 2000), false);
  assert.equal(
    isConfirmedTerminalAudit({ nextAt: 100, terminal: true, rejected: true, rejectedAt: 1000 }, 1000 + 8 * 24 * 60 * 60 * 1000),
    true,
  );

  const sharedTask = '7718800000000000001';
  const rows = [
    { row: 10, sequence: 9, sheetId: '957fc5', category: '抛光', name: '被误停后置拒审单', videoId: '1000900001',
      publicationMode: '已有星图', taskId: sharedTask, orderId: '7729900000000000001', status: '已投稿', specifiedTitle: '文案一 #护肤' },
    { row: 11, sequence: 10, sheetId: '957fc5', category: '抛光', name: '同任务无本地回执历史单', videoId: '1000900002',
      publicationMode: '已有星图', taskId: sharedTask, orderId: '7729900000000000002', status: '已投稿', specifiedTitle: '' },
    { row: 12, sequence: 11, sheetId: '957fc5', category: '抛光', name: '已结算终态单', videoId: '1000900003',
      publicationMode: '已有星图', taskId: '7718800000000000002', orderId: '7729900000000000003', status: '已投稿', specifiedTitle: '文案三 #护肤' },
  ];
  // 模拟旧版把 row 10 误标为 terminal: true（无 status 字段）
  writeFileSync(reviewPath, JSON.stringify({
    '957fc5:7729900000000000001': { nextAt: 0, terminal: true },
  }));
  const records = [
    {
      identity: { ...rows[0] },
      taskTitle: '抛光-被误停后置拒审单',
      publication: { receipt: { taskId: sharedTask, orderId: rows[0].orderId, videoId: rows[0].videoId, creator, workCaption: captionFor({ sheetCopy: rows[0].specifiedTitle }) } },
    },
    {
      identity: { ...rows[2] },
      taskTitle: '抛光-已结算终态单',
      publication: { receipt: { taskId: rows[2].taskId, orderId: rows[2].orderId, videoId: rows[2].videoId, creator, workCaption: captionFor({ sheetCopy: rows[2].specifiedTitle }) } },
    },
  ];

  const spaceCalls = [];
  const taskVisits = [];
  const writes = [];
  const summary = await auditPublicationReviewBatch({
    path: reviewPath,
    rows: () => rows,
    records: () => records,
    now: () => 1000,
    openOrder: async (name, parent) => {
      spaceCalls.push(`${name}:${parent}`);
      return {
        newPage: async () => ({ label: 'p1' }),
        finish: async ({ keep }) => spaceCalls.push(`finish:${name}:${keep.length}`),
      };
    },
    inspectTask: async (_page, { taskId: tid, entries }) => {
      taskVisits.push(`${tid}:${entries.length}`);
      const map = new Map();
      for (const e of entries) {
        if (e.row.row === 10) map.set(e.key, { status: '平台审核拒绝', time: '2026-12-09 09:00', reason: '复审未通过' });
        else if (e.row.row === 11) map.set(e.key, { status: '客户已拒绝', time: '2026-12-09 09:05', reason: '客户已拒绝' });
        else map.set(e.key, { status: '已结算', time: '2026-12-09 08:00', reason: null });
      }
      return map;
    },
    write: (identity, { reason }) => {
      const target = rows.find(r => r.videoId === identity.videoId);
      target.status = `被拒绝（${reason}）`;
      writes.push(`${target.row}:${target.status}`);
      return target;
    },
  });

  // 同一品类只开 1 个批量巡检空间，同 taskId 的 2 单合并为 1 次页面访问
  assert.deepEqual(spaceCalls, ['星图批量巡检-抛光:星图官方号接单', 'finish:星图批量巡检-抛光:0']);
  assert.deepEqual(taskVisits.sort(), [`${sharedTask}:2`, '7718800000000000002:1'].sort());
  assert.equal(summary.checked, 3);
  assert.equal(summary.rejected, 2);
  assert.equal(summary.settled, 1);
  assert.deepEqual(writes.sort(), ['10:被拒绝（复审未通过）', '11:被拒绝（客户已拒绝）'].sort());

  // 冷却期内（60 分钟内）被拒单与已结算单均不拉起巡检空间
  const duringCooldown = await auditPublicationReviewBatch({
    path: reviewPath,
    rows: () => rows,
    records: () => records,
    now: () => 1000 + 30 * 60 * 1000,
    openOrder: async () => assert.fail('冷却期内的被拒单与已结算单不应拉起巡检空间'),
  });
  assert.equal(duringCooldown.checked, 0);

  // 60 分钟冷却期后：网页手动重传通过的被拒单（row 10 -> 结果公示中）自动抓取并恢复回写，未重传被拒单（row 11）不重复写飞书，已结算单（row 12）不再复查
  const visitedTasksOnRecheck = [];
  const recoveredWrites = [];
  const afterManualReupload = await auditPublicationReviewBatch({
    path: reviewPath,
    rows: () => rows,
    records: () => records,
    now: () => 1000 + 61 * 60 * 1000,
    openOrder: async () => ({
      newPage: async () => ({ label: 'p2' }),
      finish: async () => {},
    }),
    inspectTask: async (_page, { taskId: tid, entries }) => {
      visitedTasksOnRecheck.push(`${tid}:${entries.length}`);
      const map = new Map();
      for (const e of entries) {
        if (e.row.row === 10) map.set(e.key, { status: '结果公示中', time: '2026-12-09 12:00', reason: null });
        else if (e.row.row === 11) map.set(e.key, { status: '客户已拒绝', time: '2026-12-09 09:05', reason: null });
      }
      return map;
    },
    write: () => assert.fail('未变化的被拒单不应重复回写拒绝状态'),
    writeReviewed: (identity, { status: nextStatus }, expected) => {
      assert.equal(expected, '被拒绝（复审未通过）');
      const target = rows.find(r => r.videoId === identity.videoId);
      target.status = nextStatus;
      recoveredWrites.push(`${target.row}:${nextStatus}`);
      return target;
    },
  });
  assert.deepEqual(visitedTasksOnRecheck, [`${sharedTask}:2`]);
  assert.equal(afterManualReupload.checked, 2);
  assert.deepEqual(recoveredWrites, ['10:结果公示中']);

  // row 10 进入已结束终态，且超过 7 天复查窗口后，长期未重传的 row 11 也彻底封存不再拉起空间
  rows[0].status = '已结束';
  const savedAfterRecovery = JSON.parse(readFileSync(reviewPath, 'utf8'));
  savedAfterRecovery['957fc5:7729900000000000001'] = { status: '已结束', terminal: true, nextAt: 0 };
  writeFileSync(reviewPath, JSON.stringify(savedAfterRecovery));

  const afterWindowExpired = await auditPublicationReviewBatch({
    path: reviewPath,
    rows: () => rows,
    records: () => records,
    now: () => 1000 + 8 * 24 * 60 * 60 * 1000,
    openOrder: async () => assert.fail('超过 7 天复查窗口的被拒单与已结束终态单不应再拉起巡检空间'),
  });
  assert.equal(afterWindowExpired.checked, 0);
});

test('逐阶段回写平台实际状态，历史已结束缓存漏写时重新核对', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-audit-writeback-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  const path = join(directory, 'review.json');
  const row = { row: 37, sequence: 36, sheetId: '957fc5', category: '抛光', name: title,
    publicationMode: '已有星图', videoId, taskId, orderId, status: '已投稿', result: '完成｜已投稿' };
  const record = { identity: { ...row }, taskTitle: title, publication: { receipt: { videoId, taskId, orderId, creator } } };
  const key = row.sheetId + ':' + orderId;
  const statuses = ['审核通过', '客户确认中', '结果公示中', '已结束'];
  let now = 1_000_000;
  let observed;
  let writes = 0;
  const config = { path, rows: () => [{ ...row }], records: () => [record], now: () => now,
    openOrder: async () => ({ newPage: async () => ({}), finish: async () => {} }),
    inspectTask: async () => new Map([[key, { status: observed }]]),
    write: () => assert.fail('状态回写不应进入拒绝回写'),
    writeReviewed(identity, proof, expected) {
      assert.equal(identity.videoId, videoId);
      assert.deepEqual(proof, { taskId, orderId, status: observed });
      assert.equal(expected, row.status);
      writes++;
      row.status = proof.status;
      return { ...row };
    },
  };
  for (const status of statuses) {
    observed = status;
    if (status === '已结束') writeFileSync(path, JSON.stringify({ [key]: { status, terminal: true, nextAt: 0 } }));
    const result = await auditPublicationReviewBatch(config);
    assert.equal(result.rejected, 0);
    assert.equal(result.updates[0].tableStatus, status);
    assert.equal(row.result, '完成｜已投稿');
    now += 31 * 60_000;
  }
  assert.equal(writes, 4);
  assert.equal((await auditPublicationReviewBatch(config)).checked, 0);
});

test('客户详情超时自动刷新恢复，抖音编辑页等待异步星图任务卡片并在话题弹窗偶发漏出时重填自愈', async () => {
  const { readCustomerTask } = await import('./browser.mjs');
  const { verifyEditorContext } = await import('./.agents/skills/xingtu-prepare-video/scripts/editor.mjs');

  let reloaded = 0;
  let customerWaitCalls = 0;
  const customerPage = {
    url: async () => `https://www.xingtu.cn/ad/creator/recruitment/detail/${taskId}`,
    reload: async () => { reloaded++; },
    waitForFunction: async () => {
      if (++customerWaitCalls === 1) throw new Error('page.waitForFunction timed out after 15000ms');
    },
    snapshot: async () => `  heading\n  text "${title}"\n  container\n  container\n  text "任务ID"\n  container\n  text "${taskId}"`,
  };
  const customer = await readCustomerTask(customerPage, title, taskId);
  assert.equal(reloaded, 1);
  assert.equal(customer.taskId, taskId);

  let editorSnapshots = 0;
  const delayedEditorPage = {
    url: async () => `https://creator.douyin.com/creator-micro/content/post/video?order_id=${orderId}`,
    snapshot: async () => (++editorSnapshots < 3 ? '加载中' : `星图任务\n${creator}\ntext "任务：${title}"`),
  };
  await verifyEditorContext(delayedEditorPage, { taskTitle: title, orderId, creator }, { timeout: 1000, interval: 10 });
  assert.equal(editorSnapshots, 3);

  const sheetCopy = '测试软膜文案 #造物者软膜 #面膜';
  let description = '';
  let titleValue = '';
  let suggestMissOnce = true;
  const topicNodes = [];
  const topicPage = {
    url: async () => `https://creator.douyin.com/creator-micro/content/post/video?order_id=${orderId}`,
    snapshot: async () => `星图任务\n${creator}\ntext "任务：${title}"`,
    focus: async () => {},
    fill: async (sel, val) => {
      if (sel.startsWith('input')) titleValue = val;
      else {
        description = val;
        if (!val) topicNodes.length = 0;
      }
    },
    press: async () => {},
    keyboard: {
      type: async text => { description += text; },
      insertText: async text => { description += text; },
    },
    evaluate: async (cb, args) => {
      if (args.topic) {
        if (args.select) {
          topicNodes.push({ innerText: args.topic });
          description += ' ';
        }
        return true;
      }
      const savedDocument = globalThis.document;
      const nodes = {
        video: { duration: 15, videoWidth: 1080, videoHeight: 1920 },
        [args.titleSelector]: { value: titleValue },
        [args.descriptionSelector]: { innerText: description, querySelectorAll: () => topicNodes },
      };
      globalThis.document = { querySelector: selector => nodes[selector] };
      try { return cb(args); } finally { globalThis.document = savedDocument; }
    },
    waitForFunction: async (cb, args) => {
      if (args?.topic && suggestMissOnce) {
        suggestMissOnce = false;
        throw new Error('page.waitForFunction timed out after 8000ms');
      }
      assert.ok(await topicPage.evaluate(cb, args));
    },
  };
  const prepared = await prepareVerifiedEditor(topicPage, { taskTitle: title, orderId, creator, category: '软膜', sheetCopy });
  assert.deepEqual(prepared.topics, ['#造物者软膜', '#面膜']);
});

test('广告招募绑定洋刘客户空间，遇到达人身份错位自动回首页切客户登录，遇验证码立即停止不触碰', async () => {
  const { ensureCustomerSession, openOrderSpace } = await import('./browser.mjs');
  const entries = [
    { name: '星图广告主', profileId: 'Profile 2' },
    { name: '星图软膜达人', profileId: 'Profile 4' },
  ];
  const api = {
    list: async () => entries,
    open: async (...args) => args,
    resume: async id => id,
  };
  assert.deepEqual(
    await openOrderSpace('星图客户-软膜-2VfYKk-1000338507', '星图角色接入', { create: true }, api),
    ['星图客户-软膜-2VfYKk-1000338507', { profileId: 'Profile 2' }],
  );
  assert.deepEqual(
    await openOrderSpace('星图达人-软膜-2VfYKk-1000338507', '星图软膜达人', { create: true }, api),
    ['星图达人-软膜-2VfYKk-1000338507', { profileId: 'Profile 4' }],
  );

  // 1) 无验证码时：检测到「权限不足，请切换身份」自动回首页点「客户」并用已保存邮箱登录切回目标页
  let currentUrl = 'https://www.xingtu.cn/ad/creator/user/task/management';
  let loggedInAsCustomer = false;
  let captchaPresent = false;
  const clicks = [];
  const makeMockPage = () => ({
    url: async () => currentUrl,
    goto: async url => { currentUrl = url; },
    waitForSelector: async () => {},
    click: async sel => {
      clicks.push(sel);
      if (sel === 'loc=role:link[name="客户"]') currentUrl = 'https://sso.oceanengine.com/xingtu/login?role=1';
      if (sel === 'button.account-center-action-button' && !captchaPresent) {
        loggedInAsCustomer = true;
        currentUrl = 'https://www.xingtu.cn/ad/creator/index';
      }
    },
    evaluate: async cb => {
      const savedLoc = globalThis.location;
      const savedDoc = globalThis.document;
      const parsed = new URL(currentUrl);
      globalThis.location = { href: currentUrl, hostname: parsed.hostname, origin: parsed.origin, pathname: parsed.pathname };
      globalThis.document = {
        body: { innerText: loggedInAsCustomer ? '沃虎星图-厦门植之物商贸有限公司\n任务ID：123' : '权限不足，请切换身份等 10 个错误' },
        querySelectorAll: sel => sel === 'iframe' && captchaPresent
          ? [{ src: 'https://rmc.bytedance.com/verifycenter/captcha/v2', getBoundingClientRect: () => ({ width: 380 }) }]
          : [],
        querySelector: sel => {
          if (sel === 'input[name="email"]') return { value: '569843549@qq.com' };
          if (sel === 'input[name="password"]') return { value: 'savedpassword' };
          if (sel === '.account-center-agreement-check.checked') return null;
          return null;
        },
      };
      try { return cb(); } finally {
        globalThis.location = savedLoc;
        globalThis.document = savedDoc;
      }
    },
  });

  const recovered = await ensureCustomerSession(
    makeMockPage(),
    'https://www.xingtu.cn/ad/creator/user/task/management',
    { wait: async () => {} },
  );
  assert.equal(recovered, true);
  assert.equal(currentUrl, 'https://www.xingtu.cn/ad/creator/user/task/management');
  assert.ok(clicks.includes('loc=role:link[name="客户"]'));
  assert.ok(clicks.includes('button.account-center-action-button'));

  // 2) 出现验证码 iframe 时：立即抛错停止，绝不操作验证码
  currentUrl = 'https://www.xingtu.cn/ad/creator/user/task/management';
  loggedInAsCustomer = false;
  captchaPresent = true;
  await assert.rejects(
    ensureCustomerSession(makeMockPage(), 'https://www.xingtu.cn/ad/creator/user/task/management', { wait: async () => {} }),
    err => err.code === 'XINGTU_CUSTOMER_LOGIN_REQUIRED',
  );
});

test('前置失败立即中止未完原片下载不干等，已下载完原片自动持久化至回执供续跑零下载复用', async context => {
  // 1) 下载进行中前置报错：立即触发 AbortSignal，不干等长下载也不误调 removeSource
  const dir1 = mkdtempSync(join(tmpdir(), 'xingtu-abort-dl-'));
  context.after(() => rmSync(dir1, { recursive: true, force: true }));
  const row1 = { row: 2, sequence: 1, videoId, name: '中止下载测试', category: '抛光', sheetId: '957fc5',
    publicationMode: '已有星图', taskId, status: '', aiGenerated: '否' };
  const wf1 = createWorkflow({
    directory: dir1,
    readRows: () => [{ ...row1 }],
    syncIds: (_id, ids) => Object.assign(row1, ids),
    resolveSource: () => ({ path: '/never.mp4', bytes: 1024 }),
  });
  let aborted = false;
  let removed = 0;
  const dlStarted = Promise.withResolvers();
  const ensure1 = (_receipt, _rec, { signal } = {}) => new Promise((_resolve, reject) => {
    dlStarted.resolve();
    signal?.addEventListener('abort', () => {
      aborted = true;
      reject(Object.assign(new Error('The operation was aborted'), { name: 'AbortError' }));
    }, { once: true });
  });
  const openOrder = async name => ({ name, tabs: async () => [], finish: async () => {}, handOff: async () => {} });
  await assert.rejects(runFromSheet({
    row: 2, through: '已投稿', allow: ['assigned', 'enrolled', 'ordered', 'video-ready', 'posted'],
  }, {
    workflow: wf1,
    openOrder,
    ensureSourceFile: ensure1,
    removeSource: () => { removed++; },
    actions: {
      inspect: async () => null,
      'source-verified': async () => ({ receipt: {
        videoId, redMagicName: '中止下载测试', uniqueId: true,
        apiMedia: { url: 'https://cdn.example.test/raw.mp4', extension: '.mp4', bytes: 1024 },
        evidence: '预检通过',
      } }),
      assigned: async ({ beforeCommit }) => { beforeCommit(); return { receipt: { taskId, title, creator, status: '已邀约' } }; },
      enrolled: async ({ beforeCommit }) => { beforeCommit(); return { receipt: { taskId, creator, price: 300, status: '已报名' } }; },
      ordered: async () => {
        await dlStarted.promise;
        throw new Error('page.waitForFunction timed out after 15000ms');
      },
    },
  }), /timed out/);
  assert.equal(aborted, true);
  assert.equal(removed, 0);

  // 2) 下载已在后台完成但 ordered 未提交即超时：原片自动写入 refresh-source，下一轮续跑零下载直接进入投稿准备
  const dir2 = mkdtempSync(join(tmpdir(), 'xingtu-persist-dl-'));
  context.after(() => rmSync(dir2, { recursive: true, force: true }));
  const row2 = { row: 2, sequence: 1, videoId, name: '复用下载测试', category: '抛光', sheetId: '957fc5',
    publicationMode: '已有星图', taskId, status: '', aiGenerated: '否' };
  const wf2 = createWorkflow({
    directory: dir2,
    readRows: () => [{ ...row2 }],
    readTitles: () => [{ title: '复用原片文案', row: 2 }],
    syncIds: (_id, ids) => Object.assign(row2, Object.fromEntries(Object.entries(ids).filter(([, v]) => v))),
    markReady: () => Object.assign(row2, { status: '待发布' }),
    resolveSource: () => ({ path: '/cached-local.mp4', bytes: 18 }),
  });
  let downloadCalls = 0;
  let removedCached = 0;
  const ensure2 = async () => {
    downloadCalls++;
    return { videoId, copiedPath: 'S:\\cached.mp4' };
  };
  let shouldFailOrder = true;
  const actions2 = {
    inspect: async () => null,
    'source-verified': async () => ({ receipt: {
      videoId, redMagicName: '复用下载测试', uniqueId: true,
      apiMedia: { url: 'https://cdn.example.test/raw.mp4', extension: '.mp4', bytes: 18 },
      evidence: '预检通过',
    } }),
    assigned: async ({ beforeCommit }) => { beforeCommit(); return { receipt: { taskId, title, creator, status: '已邀约' } }; },
    enrolled: async ({ beforeCommit }) => { beforeCommit(); return { receipt: { taskId, creator, price: 300, status: '已报名' } }; },
    ordered: async ({ beforeCommit }) => {
      await new Promise(resolve => setTimeout(resolve, 15));
      if (shouldFailOrder) throw new Error('page.waitForFunction timed out after 15000ms');
      beforeCommit({ deliveryDate: '2026-12-22' });
      return { receipt: { taskId, creator, price: 300, deliveryDate: '2026-12-22', status: '已下单' } };
    },
    'video-ready': async ({ record, sheetCopy }) => {
      assert.equal(record.receipts['source-verified'].path, '/cached-local.mp4');
      return { receipt: { taskId, videoId, orderId, editor: editorReceipt(sheetCopy, orderId, title), page: 'p2', uploadMode: 'uploaded', publishEnabled: true } };
    },
  };
  await assert.rejects(runFromSheet({
    row: 2, through: '待发布', allow: ['assigned', 'enrolled', 'ordered', 'video-ready'],
  }, {
    workflow: wf2, openOrder, ensureSourceFile: ensure2,
    removeSource: () => { removedCached++; },
    actions: actions2,
  }), /timed out/);
  assert.equal(downloadCalls, 1);
  assert.equal(removedCached, 0);

  shouldFailOrder = false;
  const resumed = await runFromSheet({
    row: 2, through: '待发布', allow: ['assigned', 'enrolled', 'ordered', 'video-ready'],
  }, {
    workflow: wf2, openOrder, ensureSourceFile: ensure2,
    removeSource: () => { removedCached++; },
    actions: actions2,
  });
  assert.equal(resumed.status, '待发布');
  assert.equal(downloadCalls, 1);
});

test('用户接管空间报错时收尾零浏览器指令触碰，避免触发 Ego 硬停拖垮整批', async context => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-user-control-isolation-'));
  context.after(() => rmSync(dir, { recursive: true, force: true }));
  const row = { row: 2, sequence: 1, videoId, name: '接管隔离测试', category: '抛光', sheetId: '957fc5',
    publicationMode: '创建星图', status: '', aiGenerated: '否' };
  const workflow = createWorkflow({
    directory: dir,
    readRows: () => [{ ...row }],
    resolveSource: () => ({ path: '/ok.mp4', bytes: 64 }),
  });
  let postErrorCalls = 0;
  let crashed = false;
  const openOrder = async name => ({
    name,
    tabs: async () => { if (crashed) postErrorCalls++; return []; },
    finish: async () => { if (crashed) postErrorCalls++; },
    handOff: async () => { if (crashed) postErrorCalls++; },
  });
  await assert.rejects(runFromSheet({
    row: 2, through: '已投稿', allow: ['task-published', 'assigned', 'enrolled', 'ordered', 'video-ready', 'posted'],
  }, {
    workflow,
    openOrder,
    actions: {
      inspect: async () => null,
      'source-verified': async () => ({ receipt: { videoId, copiedPath: 'S:\\ok.mp4' } }),
      'form-ready': async ({ space }) => {
        await space('星图角色接入');
        crashed = true;
        throw new Error('Control of this task space is with the user, either through task.handOff() or a takeover in the browser');
      },
    },
  }), /Control of this task space is with the user/);
  assert.equal(postErrorCalls, 0);
});

test('prepareCustomerTask 在独立订单空间同标签查重后直接复用列表页搜模板，跳过二次整页 goto 重载', async () => {
  const { prepareCustomerTask } = await import('./customer-actions.mjs');
  const gotos = [];
  let currentUrl = 'about:blank';
  let searchValue = '';
  const mockPage = {
    label: 'p1',
    targetId: 'p1',
    url: async () => currentUrl,
    goto: async url => {
      gotos.push(url);
      currentUrl = url;
    },
    waitForSelector: async () => {},
    waitForFunction: async () => true,
    waitForURL: async () => {
      currentUrl = 'https://www.xingtu.cn/ad/creator/publish-reconstruct/recruit-form?order_key=reuse123';
    },
    fill: async (_sel, val) => { searchValue = val; },
    press: async () => {},
    click: async () => {},
    mouse: { click: async () => {} },
    snapshot: async () => [
      'text "任务名称（自己看）"',
      'textbox [ref=11]',
      'text "达人侧任务名称（达人看）"',
      'textbox [ref=12]',
      'text "期望作品保留时长"',
      'checkbox [ref=21]',
      'checkbox [ref=22]',
      'container [ref=23]',
      'text "自定义"',
      'text "示例视频"',
    ].join('\n'),
    evaluate: async (fn, arg) => {
      const src = String(fn);
      if (src.includes('readSearchResults') || arg === '抛光-同页复用查重测试') {
        return { ids: [] };
      }
      if (src.includes('权限不足，请切换身份')) return false;
      if (src.includes('再来一单')) return true;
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
      if (src.includes('taskNameCount')) {
        return {
          taskNameCount: 2,
          budget: '10000',
          quotedPrices: [true, true],
          ip: '不关联IP',
          notes: ['1', '1', '11'],
          taskRequirements: 2,
          productIntroduction: true,
          switches: ['true', 'true'],
        };
      }
      if (src.includes('combined')) return [];
      if (src.includes('textarea')) return [];
      if (src.includes('请选择IP活动')) return true;
      if (src.includes('xt-switch--checked')) return false;
      if (src.includes('开始日期')) {
        const today = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' }).format();
        const end = new Date(new Date(`${today}T00:00:00Z`).getTime() + 6 * 86400000).toISOString().slice(0, 10);
        return [today, end];
      }
      if (src.includes('is-checked')) return arg === '用于原视频投放' ? false : true;
      if (src.includes('180天')) return true;
      if (src.includes('draftFingerprint') || src.includes('visibleText')) return { controls: [], visibleText: '10,500.00' };
      if (arg === 'input[placeholder="请输入本次预算金额，仅支持输入整数"]') return '10000';
      return true;
    },
    close: async () => {},
  };
  const task = {
    peekTabs: async () => [],
    tabs: async () => [],
    reserveFormPages: async (_findPrior, { reuseLookup }) => {
      assert.equal(reuseLookup, true);
      return { lookup: mockPage, form: mockPage };
    },
    page: () => mockPage,
  };
  const receipt = await prepareCustomerTask(task, {
    row: 12,
    taskTitle: '抛光-同页复用查重测试',
    identity: { category: '抛光', taskId: null },
  }, { discardFailedForm: true, reuseLookup: true });
  assert.equal(receipt.status, 'prepared');
  // 整个查重 + 搜模板建单过程只对 /ad/creator/user/task/management 执行 1 次 goto
  assert.deepEqual(gotos, ['https://www.xingtu.cn/ad/creator/user/task/management']);
  assert.ok(searchValue.length > 0);
});

test('待发布回执原无序号时，填表人后补序号仍可唯一关联原单完成回执', () => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-null-seq-'));
  try {
    const baseIdentity = {
      sheetId: '957fc5', row: 154, sequence: null, category: '抛光',
      videoId: '1000337958', name: '12.9-测试后补序号', specifiedTitle: '指定文案',
      aiGenerated: '否', publicationMode: '已有星图', taskId, orderId, status: '待发布',
    };
    const completedRecord = {
      identity: { ...baseIdentity },
      taskTitle: title,
      videoTitle: { title: '指定文案', source: 'specified', row: 154 },
      receipts: {
        'video-ready': {
          taskId, orderId, videoId: '1000337958', page: 'p1',
          uploadMode: 'uploaded', publishEnabled: true,
          editor: editorReceipt('指定文案', orderId, title),
        },
      },
      row: 154,
      tableStatus: '待发布',
    };
    const shadowInProgress = {
      identity: { ...baseIdentity, sequence: 153 },
      receipts: {},
    };
    writeFileSync(join(dir, 'receipt.json'), JSON.stringify({
      inProgress: [shadowInProgress],
      completed: [completedRecord],
    }));
    const liveRow = { ...baseIdentity, sequence: 153 };
    const wf = createWorkflow({
      directory: dir,
      sheetId: '957fc5',
      readRows: () => [liveRow],
    });
    assert.equal(findSameRegistration([liveRow], baseIdentity).sequence, 153);
    const started = wf.execute('start', { row: 154, identity: liveRow });
    assert.equal(started.status, 'already-marked');
    assert.equal(started.completed?.identity?.sequence, 153);
    const pub = wf.execute('publish-prepare', { row: 154, identity: liveRow });
    assert.equal(pub.orderId, orderId);
    assert.equal(pub.next, 'publish-begin');
    const saved = JSON.parse(readFileSync(join(dir, 'receipt.json'), 'utf8'));
    assert.equal(saved.inProgress.length, 0);
    assert.equal(saved.completed[0].identity.sequence, 153);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('customerDeliveryRowState 按整行达人名精确匹配，避免软膜前缀误中抛光达人号', async () => {
  const { customerDeliveryRowState } = await import('./customer-actions.mjs');
  let polishClicked = 0;
  let maskClicked = 0;
  const rect = () => [{ width: 40, height: 20 }];
  const fakeDoc = {
    querySelectorAll(sel) {
      if (sel !== '.el-table') return [];
      return [{
        getClientRects: rect,
        querySelectorAll(inner) {
          if (inner === '.el-table__fixed tbody tr') {
            return [
              { innerText: '造物者官方旗舰店小气泡抛光面膜' },
              { innerText: '造物者官方旗舰店' },
            ];
          }
          if (inner === '.el-table__body-wrapper tbody tr') {
            return [
              { innerText: '待您确认视频 查看详情 ￥300' },
              { innerText: '已完成发布 查看详情 ￥300' },
            ];
          }
          if (inner === '.el-table__fixed-right tbody tr') {
            return [
              {
                innerText: '要求修改 确认视频',
                querySelectorAll: () => [{
                  innerText: '确认视频',
                  getClientRects: rect,
                  click: () => { polishClicked++; },
                }],
              },
              {
                innerText: '视频投广 投诉达人',
                querySelectorAll: () => [{
                  innerText: '确认视频',
                  getClientRects: rect,
                  click: () => { maskClicked++; },
                }],
              },
            ];
          }
          return [];
        },
      }];
    },
  };
  const runDom = arg => runInNewContext(`(${customerDeliveryRowState.toString()})(arg)`, { document: fakeDoc, arg });
  const maskRes = runDom({ creator: '造物者官方旗舰店', clickConfirm: true });
  assert.equal(maskRes.state, 'already-confirmed');
  assert.equal(polishClicked, 0);
  assert.equal(maskClicked, 0);

  const polishRes = runDom({ creator: '造物者官方旗舰店小气泡抛光面膜', clickConfirm: true });
  assert.equal(polishRes.state, 'pending-confirm');
  assert.equal(polishRes.clicked, true);
  assert.equal(polishClicked, 1);
});

test('auditPublicationReviewBatch 对客户确认中订单自动在客户空间确认视频并回读回写结果公示中', async () => {
  const dir = mkdtempSync(join(tmpdir(), 'xingtu-auto-confirm-'));
  try {
    const auditFile = join(dir, 'publication-review.json');
    const sharedTask = '7717204189681254451';
    const polishOrder = '7717243760781901851';
    const maskOrder = '7717206072213228838';
    const maskCreator = '造物者官方旗舰店';
    const rows = [
      {
        sheetId: '957fc5', row: 134, sequence: 133, category: '抛光',
        publicationMode: '已有星图', videoId: '1000337814', name: '抛光片',
        taskId: sharedTask, orderId: polishOrder, status: '客户确认中', result: '完成｜已投稿',
      },
      {
        sheetId: '2VfYKk', row: 133, sequence: 132, category: '软膜',
        publicationMode: '创建星图', videoId: '1000338616', name: '软膜片',
        taskId: sharedTask, orderId: maskOrder, status: '已投稿', result: '完成｜已投稿',
      },
    ];
    // 即使先前巡检刚写过 30 分钟冷却，尚未自动确认的「客户确认中」行也应立即进入本轮确认
    writeFileSync(auditFile, JSON.stringify({
      [`957fc5:${polishOrder}`]: { status: '客户确认中', nextAt: 9_999_999, terminal: false },
    }));
    const confirmedOnCustomer = new Set();
    const openedSpaces = [];
    const result = await auditPublicationReviewBatch({
      path: auditFile,
      rows: () => rows.map(r => ({ ...r })),
      records: () => [],
      now: () => 1_000_000,
      confirmSettleMs: 0,
      openOrder: async (name, parent) => {
        openedSpaces.push([name, parent]);
        return { newPage: async () => ({}), finish: async () => {} };
      },
      inspectTask: async (_page, { creator: currentCreator, entries }) => {
        const map = new Map();
        for (const entry of entries) {
          const isConfirmed = confirmedOnCustomer.has(currentCreator);
          map.set(entry.key, { status: isConfirmed ? '结果公示中' : '客户确认中', time: '2026-12-09 18:14:49' });
        }
        return map;
      },
      confirmCustomer: async (_page, { taskId: tid, creators }) => {
        assert.equal(tid, sharedTask);
        assert.deepEqual(new Set(creators), new Set([creator, maskCreator]));
        const out = new Map();
        for (const c of creators) {
          confirmedOnCustomer.add(c);
          out.set(c, { status: 'confirmed' });
        }
        return out;
      },
      write: () => assert.fail('不应触发拒绝回写'),
      writeReviewed: async (identity, proof) => {
        const target = rows.find(r => r.sheetId === identity.sheetId && r.orderId === proof.orderId);
        target.status = proof.status;
        return { ...target };
      },
    });
    assert.equal(result.checked, 2);
    assert.equal(result.confirmed, 2);
    assert.equal(rows[0].status, '结果公示中');
    assert.equal(rows[1].status, '结果公示中');
    assert.ok(openedSpaces.some(([name, parent]) => name === '星图批量确认-客户' && parent === customerSpace));
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('客户确认要求内容和千川预审通过，品牌广告审核不作为门槛', async () => {
  const { readCustomerDeliveryAudits } = await import('./customer-actions.mjs');
  const passed = [
    '内容审核', '安全初审', '审核通过',
    '内容审核', '内容审核已通过，可以发布作品至抖音',
    '风险剧目版权审核', '审核通过',
    '商业审核', '巨量千川预审', '预审通过',
    '巨量千川品牌广告审核', '广告预审通过，客户可推送至巨量千川广告平台进行投放',
    '视频确认结果',
  ].join('\n');
  assert.equal(readCustomerDeliveryAudits(passed).state, 'passed');
  assert.equal(readCustomerDeliveryAudits(passed.replace('广告预审通过，客户可推送至巨量千川广告平台进行投放', '审核中')).state, 'passed');
  assert.equal(readCustomerDeliveryAudits(passed.replace(/巨量千川品牌广告审核\n[^\n]+\n/, '')).state, 'passed');
  assert.equal(readCustomerDeliveryAudits(passed.replace('广告预审通过，客户可推送至巨量千川广告平台进行投放', '广告审核未通过')).state, 'passed');
  assert.equal(readCustomerDeliveryAudits(passed.replace('巨量千川预审\n预审通过', '巨量千川预审\n预审未通过')).state, 'rejected');
  assert.equal(readCustomerDeliveryAudits(passed.replace('巨量千川预审\n预审通过', '巨量千川预审\n审核中')).state, 'pending');
  assert.equal(readCustomerDeliveryAudits(passed.replace('内容审核已通过，可以发布作品至抖音', '申诉审核未通过，请修改您的视频')).state, 'rejected');
});

test('品牌审核红标不覆盖待客户确认或已公示，也不覆盖平台卡审拒绝', () => {
  assert.equal(creatorWorkStatus(['审核未通过', '客户确认中']), '客户确认中');
  assert.equal(creatorWorkStatus(['审核未通过'], '审核未通过 审核失败原因\n客户确认中'), '客户确认中');
  assert.equal(creatorWorkStatus(['审核未通过', '结果公示中']), '结果公示中');
  assert.equal(creatorWorkStatus(['审核未通过', '平台审核拒绝']), '平台审核拒绝');
  assert.equal(creatorWorkStatus(['审核未通过']), '审核未通过');
});

test('独立巡检与下单锁并行，重复巡检只启动一个', async t => {
  const directory = mkdtempSync(join(tmpdir(), 'xingtu-audit-lock-'));
  t.after(() => rmSync(directory, { recursive: true, force: true }));
  writeFileSync(join(directory, 'sheet-trigger.json.worker'), JSON.stringify({ pid: process.pid, role: 'batch' }));
  assert.equal(await withPublicationReviewLock(async () => {
    assert.ok((await withPublicationReviewLock(() => assert.fail('重复巡检'), directory)).skipped);
    return 'ran';
  }, directory), 'ran');
  assert.equal(await withPublicationReviewLock(() => 'ran again', directory), 'ran again');
});

test('定时巡检跳过公示和已有卡审结果，只恢复有新版回执的拒绝单', () => {
  const rows = ['已投稿', '结果公示中', '被拒绝（同一版本）', '被拒绝（旧版本）', '已结束']
    .map((status, index) => ({
      sheetId: '957fc5', row: index + 2, sequence: index + 1, category: '抛光',
      videoId: String(1000330000 + index), name: `片${index}`, publicationMode: '已有星图',
      orderId: String(1100 + index), taskId: String(1200 + index), status,
    }));
  const reuploaded = rows[3];
  const itemId = '1300';
  const receipt = {
    videoId: reuploaded.videoId, creator, taskId: reuploaded.taskId, orderId: reuploaded.orderId,
    itemId, workPublishedAt: '2026-12-11 10:00:00',
  };
  const records = [{
    identity: reuploaded, publication: { receipt },
    reuploadHistory: [{ awemeId: itemId, publishedAt: receipt.workPublishedAt }],
  }];
  const checks = {
    '957fc5:1100': { nextAt: 9_999_999 },
    '957fc5:1103': { reuploadItemId: itemId },
  };
  const pending = collectDuePublicationReviews(records, rows, checks, 1_000, { cycle: true });
  assert.deepEqual(pending.map(entry => entry.row.row).sort(), [2, 5]);
  assert.equal(pending.find(entry => entry.row.row === 5).alreadyRejected, false);
  assert.deepEqual(collectDuePublicationReviews(records, rows, {
    ...checks, '957fc5:1103': { rejected: true, workTime: receipt.workPublishedAt },
  }, 1_000, { cycle: true }).map(entry => entry.row.row), [2]);
});

test('旧回执只能把未绑定的单卡交给客户侧核对作品 ID', () => {
  const card = { caption: '作品', time: '2026-12-10 10:00:00', status: '客户确认中', orderIds: [] };
  const receipt = { itemId: '7716000', orderId: '7716001' };
  assert.equal(matchLegacyPendingReview([card], receipt, true)?.verifyCustomerItem, true);
  assert.equal(matchLegacyPendingReview([card], { orderId: receipt.orderId }, true), null);
  assert.equal(matchLegacyPendingReview([card], receipt, false), null);
  assert.equal(matchLegacyPendingReview([card, card], receipt, true), null);
  assert.equal(matchLegacyPendingReview([{ ...card, orderIds: ['other'] }], receipt, true), null);
  assert.equal(matchLegacyPendingReview([{ ...card, status: '平台审核拒绝' }], receipt, true), null);
});

test('定时巡检以六单为一批扫完同一轮，失败批次最后重试', async () => {
  const keys = Array.from({ length: 14 }, (_, index) => String(index));
  const batches = [];
  const result = await runPublicationReviewCycle({
    listKeys: () => keys,
    runBatch: batch => {
      batches.push(batch);
      if (batches.length === 1) throw new Error('browser timeout');
      return { checked: batch.length };
    },
  });
  assert.deepEqual(batches.map(batch => batch.length), [6, 6, 2, 6]);
  assert.deepEqual(batches.slice(0, 3).flat(), keys);
  assert.equal(result.checked, 14);
  assert.equal(result.remaining, 0);
});

test('readCommercialPreAudit 与 auditPublicationReviewBatch 拦截千川预审未通过订单并回写被拒绝原因', async () => {
  const { readCommercialPreAudit } = await import('./customer-actions.mjs');
  const rejectedParsed = readCommercialPreAudit(
    '商业审核\n巨量千川预审\n审核未通过，您无法用于投放\n您好，化妆品或美容工具不得夸大宣传产品或产品成分的功效。(广告字幕存在毛孔粗大绝对效果承诺)\n巨量千川品牌广告审核\n广告审核未通过'
  );
  assert.equal(rejectedParsed.state, 'rejected');
  assert.match(rejectedParsed.reason, /^千川预审未通过：化妆品或美容工具不得夸大宣传/);

  const passedParsed = readCommercialPreAudit(
    '商业审核\n巨量千川预审\n预审通过，您可推送至巨量千川广告平台进行投放\n视频确认结果\n允许发布'
  );
  assert.equal(passedParsed.state, 'passed');

  const dir = mkdtempSync(join(tmpdir(), 'xingtu-commercial-gate-'));
  try {
    const auditFile = join(dir, 'publication-review.json');
    const rows = [{
      sheetId: '957fc5', row: 55, sequence: 54, category: '抛光',
      publicationMode: '已有星图', videoId: '1000326349', name: '毛孔测试片',
      taskId: '7716554093724155913', orderId: '7716633735680016435',
      status: '客户确认中', result: '完成｜已投稿',
    }];
    const result = await auditPublicationReviewBatch({
      path: auditFile,
      rows: () => rows.map(r => ({ ...r })),
      records: () => [],
      now: () => 2_000_000,
      confirmSettleMs: 0,
      openOrder: async () => ({ newPage: async () => ({}), finish: async () => {} }),
      inspectTask: async (_page, { entries }) => new Map(entries.map(e => [e.key, { status: '客户确认中', time: '2026-12-09 16:46:01' }])),
      confirmCustomer: async () => new Map([[creator, { status: 'commercial-rejected', reason: rejectedParsed.reason }]]),
      write: async (_identity, proof) => {
        rows[0].status = `被拒绝（${proof.reason}）`;
        return { ...rows[0] };
      },
      writeReviewed: () => assert.fail('千川预审未通过不应写成结果公示中'),
    });
    assert.equal(result.confirmed, 0);
    assert.equal(result.rejected, 1);
    assert.match(rows[0].status, /^被拒绝（千川预审未通过：/);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('同文案旧版拒审新版公示仅认领可信原单，冲突或版本不明留待核对', () => {
  const editor = { orderId, caption: '同单作品 #软膜' };
  const old = { caption: editor.caption, time: '2026-12-12 08:54:13', status: '平台审核拒绝' };
  const current = { caption: '同单作品  #软膜', time: '2026-12-12 13:52:43', status: '结果公示中' };
  assert.equal(matchPublishedReplacement([old, current], editor, orderId).time, current.time);
  for (const change of [{ orderIds: ['other'] }, { time: old.time }, { status: '平台审核中' }, { caption: '另一作品' }]) {
    assert.equal(matchPublishedReplacement([old, { ...current, ...change }], editor, orderId), null);
  }
  assert.equal(matchPublishedReplacement([old, current], editor, 'other'), null);
  assert.equal(matchPublishedReplacement([{ ...old, status: '已发布' }, current], editor, orderId), null);
});
