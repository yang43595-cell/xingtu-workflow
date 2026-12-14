import assert from 'node:assert/strict';
import { existsSync, mkdirSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import {
  applyLedgerReuploadUpdate,
  findHistoricalRecord,
  parseCliArgs,
  resolveCaptionChoice,
  reuploadVideo,
} from './.agents/skills/xingtu-reupload-video/scripts/reupload.mjs';
import {
  buildTranscodePlan, parseFfmpegProbe, parseSceneCuts, selectCutSegments,
} from './.agents/skills/xingtu-reupload-video/scripts/transcode.mjs';
import { parseSheetTriggers, sharedTaskSlot } from './registration.mjs';
import { classifyReuploadEligibility } from './.agents/skills/xingtu-reupload-video/scripts/ego-reupload-worker.mjs';

test('重传前核对同一版实时审核和平台重投入口', () => {
  const card = { caption: '本单作品 #面膜', time: '2026-12-11 11:30:30', orderIds: ['1001'], status: '平台审核中' };
  const proof = { caption: '本单作品#面膜', time: card.time, orderId: '1001', itemId: '1200', canSubmit: true };
  assert.equal(classifyReuploadEligibility([card], proof).state, 'pending');
  const rejected = { ...card, status: '平台审核拒绝' };
  assert.equal(classifyReuploadEligibility([rejected], proof).state, 'allowed');
  assert.equal(classifyReuploadEligibility([rejected], { ...proof, canSubmit: false }).state, 'blocked');
  assert.equal(classifyReuploadEligibility([{ ...card, status: '状态未知' }], proof).state, 'unknown');
  assert.equal(classifyReuploadEligibility([{ ...rejected, orderIds: ['2001'] }], proof).state, 'unknown');
  assert.deepEqual(classifyReuploadEligibility([rejected, { ...card, time: '2026-12-11 12:00:00' }], proof),
    { state: 'unknown', newerWork: true });
  assert.equal(classifyReuploadEligibility([], proof).state, 'unknown');
});

test('parseCliArgs 解析成片 ID、品类子表映射与运行模式参数', () => {
  const parsed = parseCliArgs(['1000335949', '--sheet', '抛光', '--row', '33', '--prepare-only']);
  assert.equal(parsed.videoId, '1000335949');
  assert.equal(parsed.sheetId, '957fc5');
  assert.equal(parsed.row, 33);
  assert.equal(parsed.prepareOnly, true);
  assert.equal(parsed.dryRun, false);

  const dry = parseCliArgs(['--video=1000328197', '--dry-run', '--caption=测试文案#护肤']);
  assert.equal(dry.videoId, '1000328197');
  assert.equal(dry.dryRun, true);
  assert.equal(dry.caption, '测试文案#护肤');

  const dedup = parseCliArgs(['1000336563', '--dedup', '--trim-head-frames=12', '--trim-tail-frames', '15']);
  assert.equal(dedup.dedup, true);
  assert.equal(dedup.transcode, true);
  assert.equal(dedup.trimHeadFrames, 12);
  assert.equal(dedup.trimTailFrames, 15);
});

test('parseFfmpegProbe 与 buildTranscodePlan 正确解析 60fps 竖屏流并构建去重裁帧参数', () => {
  const sampleStderr = [
    '  Duration: 00:01:31.63, start: 0.000000, bitrate: 9771 kb/s',
    '  Stream #0:0[0x1](und): Video: h264 (Main), yuv420p, 1440x2560, 8229 kb/s, 60 fps, 60 tbr',
    '  Stream #0:1[0x2](und): Audio: pcm_s16le, 48000 Hz, stereo, s16, 1536 kb/s',
  ].join('\n');
  const probe = parseFfmpegProbe(sampleStderr);
  assert.equal(probe.width, 1440);
  assert.equal(probe.height, 2560);
  assert.equal(probe.fps, 60);
  assert.equal(probe.hasAudio, true);

  const plan = buildTranscodePlan(probe, { trimHeadFrames: 8, trimTailFrames: 10, dedup: true });
  assert.equal(plan.headSec, 0.1333);
  assert.equal(plan.tailSec, 0.1667);
  assert.equal(plan.targetDuration, 91.33);
  assert.ok(plan.args.includes('-map_metadata'));
  assert.ok(plan.args.some(arg => arg.includes('crop=trunc(iw*0.984/2)*2')));

  const cuts = parseSceneCuts([
    '[scdet @ 0x1] lavfi.scd.mafd=18.2 lavfi.scd.score=24.5 lavfi.scd.time=6.200',
    '[scdet @ 0x1] lavfi.scd.mafd=11.0 lavfi.scd.score=19.1 lavfi.scd.time=6.900',
    '[scdet @ 0x1] lavfi.scd.mafd=22.4 lavfi.scd.score=31.0 lavfi.scd.time=15.000',
  ].join('\n'));
  assert.equal(cuts.length, 3);

  const segPlan = buildTranscodePlan(probe, {
    trimHeadFrames: 6,
    trimTailFrames: 6,
    dropCutFrames: 3,
    maxCuts: 4,
    detectedCuts: cuts,
    dedup: true,
  });
  // 6.200 and 6.900 are <3.5s apart so only 6.200 (higher score) and 15.000 are picked -> 3 segments
  assert.equal(segPlan.chosenCuts.length, 2);
  assert.equal(segPlan.segmentCount, 3);
  assert.ok(segPlan.args.includes('-filter_complex'));
});

test('findHistoricalRecord 兼容旧版归档中省略 sheetId 的抛光记录与文案优先级', () => {
  const liveRow = {
    row: 33,
    sequence: 32,
    videoId: '1000335949',
    name: '12.5刘洋 亮的太快-前三',
    category: '抛光',
    sheetId: '957fc5',
    taskId: '7714909699334307903',
    orderId: '7716111478656450570',
    specifiedTitle: '',
  };
  const archived = [{
    identity: { row: 33, sequence: 32, videoId: '1000335949', name: '12.5刘洋 亮的太快-前三', taskId: '7714909699334307903' },
    taskTitle: '12.3软膜xz过审（4）',
    videoTitle: { title: '历史抽取标题 #控油 #温泉酸水光面膜', sheet: '标题表', row: 43 },
    receipts: { 'video-ready': { taskId: '7714909699334307903', orderId: '7716111478656450570' } },
  }];
  const found = findHistoricalRecord({ inProgress: [], completed: [] }, archived, liveRow);
  assert.equal(found?.taskTitle, '12.3软膜xz过审（4）');

  const reused = resolveCaptionChoice({ liveRow, historicalRecord: found });
  assert.equal(reused.title, '历史抽取标题 #控油 #温泉酸水光面膜');

  const specified = resolveCaptionChoice({
    liveRow: { ...liveRow, specifiedTitle: '飞书最新指定文案 #护肤' },
    historicalRecord: found,
  });
  assert.equal(specified.source, 'specified');
  assert.equal(specified.title, '飞书最新指定文案 #护肤');
});

test('reuploadVideo 对被拒绝归档单完成重传投稿后回写飞书、激活热账本与巡检并删除暂存原片', async t => {
  const root = mkdtempSync(join(tmpdir(), 'xingtu-reupload-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));

  const stateDir = join(root, 'state');
  const stagingDir = join(root, 'staging');
  mkdirSync(stateDir, { recursive: true });
  mkdirSync(stagingDir, { recursive: true });

  const archivedLine = JSON.stringify({
    identity: {
      row: 33, sequence: 32, videoId: '1000335949', name: '12.5刘洋 亮的太快-前三',
      category: '抛光', publicationMode: '已有星图', taskId: '7714909699334307903', aiGenerated: '否',
    },
    taskTitle: '12.3软膜xz过审（4）',
    videoTitle: { title: '原单抽取文案 #控油 #温泉酸水光面膜', sheet: '标题表', row: 43 },
    receipts: {
      ordered: { taskId: '7714909699334307903', creator: '造物者官方旗舰店小气泡抛光面膜', price: 300, deliveryDate: '2026-12-20', status: '已下单' },
      'source-verified': { videoId: '1000335949', bytes: 106266598 },
      'video-ready': { taskId: '7714909699334307903', orderId: '7716111478656450570', videoId: '1000335949' },
    },
    publication: {
      receipt: { taskId: '7714909699334307903', orderId: '7716111478656450570', videoId: '1000335949', creator: '造物者官方旗舰店小气泡抛光面膜', platformStatus: '审核中' },
    },
  });
  writeFileSync(join(stateDir, 'receipt.json'), JSON.stringify({ inProgress: [], completed: [] }));
  writeFileSync(join(stateDir, 'receipt-archive.jsonl'), `${archivedLine}\n`);
  writeFileSync(
    join(stateDir, 'publication-review.json'),
    JSON.stringify({ '957fc5:7716111478656450570': { nextAt: 1000, terminal: true, rejected: true } }),
  );

  const stagedFile = join(stagingDir, '1000335949-test1234.mp4');
  writeFileSync(stagedFile, 'fake-mp4-bytes');

  let feishuStatus = '被拒绝（审核未通过，申诉未通过）';
  let triggerStatus = '完成｜审核拒绝，原因见流程状态';
  let capturedPayload = null;
  let currentId = '1000335949';
  let currentName = '12.5刘洋 亮的太快-前三';
  let specifiedTitle = '';
  const attemptIndexes = [];
  let published = 0;

  const liveRows = () => [{
    row: 33,
    sequence: 32,
    videoId: currentId,
    name: currentName,
    category: '抛光',
    publicationMode: '已有星图',
    status: feishuStatus,
    taskId: '7714909699334307903',
    orderId: '7716111478656450570',
    specifiedTitle,
    aiGenerated: '否',
    sheetId: '957fc5',
    checked: true,
    result: triggerStatus,
    resultIndex: 12,
  }];

  const deps = {
    directory: stateDir,
    now: () => 2_000_000,
    readRows: async () => liveRows(),
    inspectEligibility: async () => ({ state: 'allowed' }),
    verifySource: async () => ({
      videoId: currentId,
      redMagicName: '12.5刘洋 亮的太快-前三',
      uniqueId: true,
      apiMedia: { url: 'https://example.com/new.mp4', extension: '.mp4', bytes: 14 },
    }),
    fetchSource: async ({ identity }) => {
      assert.equal(identity.videoId, currentId);
      assert.equal(identity.name, currentName);
      writeFileSync(stagedFile, 'fake-mp4-bytes');
      return { videoId: currentId, redMagicName: currentName, uniqueId: true,
        apiFile: { path: stagedFile, bytes: 14, modifiedAt: 1 } };
    },
    transcodeVideo: async (_, videoId, options) => {
      attemptIndexes.push(options.attemptIndex);
      const output = join(stagingDir, videoId + '-transcoded.mp4');
      writeFileSync(output, 'mock-output');
      const plan = buildTranscodePlan({ duration: 60, fps: 30, width: 720, height: 1280, hasAudio: true, bitrateKbps: 4000 }, options);
      return { path: output, plan, bytes: 11 };
    },
    removeSource: receipt => rmSync(receipt.apiFile.path, { force: true }),
    runBrowser: async payload => {
      capturedPayload = payload;
      published++;
      return {
        outcome: 'published',
        taskId: payload.taskId,
        taskTitle: payload.expectedTaskTitle,
        orderId: payload.initialOrderId,
        videoId: payload.videoId,
        creator: payload.creator,
        declaration: payload.declaration,
        declarationLabel: '无需添加自主声明',
        defaultCover: true,
        coverIssues: [],
        editor: {
          outcome: 'prepared-for-review',
          taskTitle: payload.expectedTaskTitle,
          orderId: payload.initialOrderId,
          creator: payload.creator,
          sheetCopy: payload.sheetCopy,
          caption: payload.sheetCopy,
          title: '',
          description: payload.sheetCopy,
          topics: ['#控油', '#温泉酸水光面膜'],
          duration: 86.27,
          width: 1440,
          height: 2560,
        },
        publishedWork: {
          awemeId: String(7718000000000000000n - BigInt(published)),
          createTime: 1796803500,
          publishedAt: '2026-12-09 16:05:00',
          isStar: true,
          statusValue: 141,
        },
      };
    },
    markSubmitted: async (identity, expected) => {
      assert.equal(expected, feishuStatus);
      feishuStatus = '已投稿';
      return { ...liveRows()[0], status: '已投稿' };
    },
    writeTrigger: async (row, value) => {
      assert.equal(row, 33);
      triggerStatus = value;
    },
  };
  const result = await reuploadVideo({ videoId: currentId }, deps);

  assert.equal(capturedPayload.spaceName, '重传投稿-抛光-957fc5-1000335949');
  assert.equal(result.outcome, 'published');
  assert.equal(result.feishuStatus, '已投稿');
  assert.equal(triggerStatus, '完成｜已投稿');
  assert.equal(result.stagedCleaned, true);
  assert.equal(existsSync(stagedFile), false);

  for (const dedup of [true, false]) {
    const blocked = await reuploadVideo({ videoId: currentId, dedup, reuseCurrentPublication: true }, {
      ...deps,
      inspectEligibility: async ({ proof }) => {
        assert.equal(proof.itemId, '7717999999999999999');
        return { state: 'pending', status: '平台审核中', itemId: proof.itemId };
      },
      verifySource: async () => assert.fail('审核中应在红魔方预检前结束'),
      fetchSource: async () => assert.fail('审核中不下载'),
      runBrowser: async () => assert.fail('审核中不打开抖音上传页'),
    });
    assert.equal(blocked.outcome, 'reupload-blocked');
    assert.equal(blocked.feedback, '重传未完成（当前版本平台审核中，暂不能重传）');
  }

  const superseded = await reuploadVideo({ videoId: currentId, retryAfter: 1, dedup: true }, {
    ...deps, inspectEligibility: async () => assert.fail('已有新版本不得再打开投稿页'),
  });
  assert.equal(superseded.stopRetry, true);
  const newerWork = await reuploadVideo({ videoId: currentId, isRetry: true }, {
    ...deps, inspectEligibility: async () => ({ state: 'unknown', newerWork: true }),
    fetchSource: async () => assert.fail('有更新作品时停止重试'),
  });
  assert.equal(newerWork.stopRetry, true);
  const settled = await reuploadVideo({ videoId: currentId, isRetry: true, dedup: true }, {
    ...deps, inspectEligibility: async () => ({ state: 'allowed', status: '结果公示中' }),
    fetchSource: async () => assert.fail('已公示不得重发'),
  });
  assert.equal(settled.stopRetry, true);

  const duplicate = await reuploadVideo({ videoId: currentId, reuseCurrentPublication: true }, {
    ...deps,
    fetchSource: async () => assert.fail('版本未变且仍在审核时不应再次下载上传'),
  });
  assert.equal(duplicate.outcome, 'already-published');
  assert.equal(duplicate.version, 1);
  assert.equal(published, 1);

  const savedLedger = JSON.parse(readFileSync(join(stateDir, 'receipt.json'), 'utf8'));
  assert.equal(savedLedger.completed.length, 1);
  assert.equal(savedLedger.completed[0].publication.receipt.itemId, '7717999999999999999');
  assert.equal(savedLedger.completed[0].receipts.ordered.deliveryDate, '2026-12-20');

  const savedReview = JSON.parse(readFileSync(join(stateDir, 'publication-review.json'), 'utf8'));
  assert.deepEqual(savedReview['957fc5:7716111478656450570'], {
    nextAt: 2_000_000 + 5 * 60 * 1000,
    terminal: false,
    reuploadItemId: '7717999999999999999',
  });

  currentId = '1000335950';
  currentName = '原订单的修改版';
  specifiedTitle = '飞书最新指定 #护肤';
  feishuStatus = '被拒绝（新版待重传）';
  const order = { taskId: liveRows()[0].taskId, orderId: liveRows()[0].orderId };
  const second = await reuploadVideo({ sheetId: '957fc5', expectedOrder: order, dedup: true }, deps);
  assert.equal(second.version, 2);
  assert.equal(capturedPayload.videoId, currentId);
  assert.equal(capturedPayload.expectedTaskTitle, '12.3软膜xz过审（4）');
  assert.equal(capturedPayload.initialOrderId, order.orderId);
  assert.equal(capturedPayload.sheetCopy, specifiedTitle);
  assert.equal(second.feishuStatus, '已投稿');
  specifiedTitle = '';
  for (const version of [3, 4]) {
    const result = await reuploadVideo({ videoId: currentId, dedup: true }, deps);
    assert.equal(result.version, version);
    assert.equal(capturedPayload.sheetCopy, '飞书最新指定 #护肤');
    assert.equal(result.stagedCleaned, true);
  }
  assert.deepEqual(attemptIndexes, [0, 1, 2]);
  const ledger = JSON.parse(readFileSync(join(stateDir, 'receipt.json'), 'utf8'));
  assert.equal(ledger.completed.length, 1);
  assert.equal(ledger.inProgress.length, 0);
  const [record] = ledger.completed;
  assert.deepEqual([record.identity.videoId, record.identity.name, record.identity.orderId], [currentId, currentName, order.orderId]);
  assert.deepEqual(record.reuploadHistory.map(item => [item.version, item.mode, item.previousVideoId, item.videoId, item.sourceBytes]), [
    [1, 'normal', '1000335949', '1000335949', 14],
    [2, 'dedup', '1000335949', currentId, 14],
    [3, 'dedup', currentId, currentId, 14],
    [4, 'dedup', currentId, currentId, 14],
  ]);
  assert.equal(record.reuploadHistory.at(-1).transcode.attemptIndex, 2);
  assert.equal(record.reuploadHistory.at(-1).awemeId, record.publication.receipt.itemId);

});

test('连续抽帧版本改变实际切点、音画共用裁切区间，短片与高版本可继续处理', () => {
  const probe = { duration: 65, fps: 30, width: 1440, height: 2560, hasAudio: true, bitrateKbps: 6000 };
  const detectedCuts = Array.from({ length: 10 }, (_, i) => ({ time: 4 + 5 * i, score: 40 - i }));
  const plans = [0, 1, 2, 3].map(attemptIndex => buildTranscodePlan(probe, { dedup: true, attemptIndex, detectedCuts }));
  assert.deepEqual(plans.map(plan => [plan.trimHeadFrames, plan.trimTailFrames, plan.dropCutFrames]), [
    [8, 10, 3], [11, 13, 4], [14, 16, 3], [17, 19, 4],
  ]);
  assert.deepEqual(plans.map(plan => plan.chosenCuts[0].time), [4, 9, 14, 19]);
  assert.equal(new Set(plans.map(plan => plan.cropRatio)).size, 4);
  for (const plan of plans) {
    const graph = plan.args[plan.args.indexOf('-filter_complex') + 1];
    const trim = name => [...graph.matchAll(new RegExp('(?<=\\]' + name + '=)start=([\\d.]+):end=([\\d.]+)', 'g'))].map(match => match[0]);
    assert.equal(trim('trim').length, plan.segmentCount);
    assert.deepEqual(trim('trim'), trim('atrim'));
  }
  const short = buildTranscodePlan({ ...probe, duration: 2 }, { dedup: true, attemptIndex: 200 });
  assert.ok(short.targetDuration >= 1.5);
});

test('C 列改为填表人后按子表自动归属品类且跨表同步不再强依赖品类列', () => {
  const header = [
    '序号', '填表时间', '填表人', '红魔方成片 ID', '成片名称', '指定标题',
    '是否含AI生成', '发布形式', '启动星图', '重新发布', '星图任务 ID', '流程状态', '卡审截图', '抖音订单 ID',
  ];
  const rows = parseSheetTriggers(['2VfYKk', '2VfYKm'], [
    { range: '2VfYKk!A1:U10', values: [header, [1, '12/10', '填表人甲', '1000111111', '12.10-填表人甲-测试', '', '否', '已有星图', false, '', '7710001', '', '', '']] },
    { range: '2VfYKm!A1:U10', values: [header, [1, '12/10', '填表人乙', '1000222222', '12.10-填表人乙-测试', '', '是', '已有星图', false, '', '7710002', '', '', '']] },
  ]);
  assert.equal(rows[0].category, '软膜');
  assert.equal(rows[1].category, '泥膜');

  const slot = sharedTaskSlot([
    header,
    [1, '12/10', '填表人甲', '1000111111', '12.10-填表人甲-测试', '', '否', '已有星图', false, '', '', '', '', ''],
  ], '软膜', '7719999');
  assert.equal(slot.row, 2);
  assert.equal(slot.product, -1);
  assert.equal(slot.fillCategory, false);
});

test('重传以本次新作品回执为准，编辑页尚未退出也能确认投稿', async () => {
  const { verifyReuploadSubmission } = await import('./.agents/skills/xingtu-reupload-video/scripts/ego-reupload-worker.mjs');
  const page = { evaluate: async () => null };
  const previous = { item_id: '100', create_time: 1000, desc: '同单 文案' };
  const published = { item_id: '200', create_time: 1001, desc: '同单文案' };
  let reads = 0;
  const result = await verifyReuploadSubmission(page, {
    previousIds: new Set(['100']), startedAt: 1000, caption: '同单 文案',
  }, {
    readWorks: async () => ++reads === 1 ? [previous] : [published, previous],
    wait: async () => {},
    validateWork: async () => reads >= 3,
  });
  assert.equal(result, published);
  assert.equal(reads, 3);
});

test('重传没有新作品时保留平台履约异常，不沿用旧回执', async () => {
  const { verifyReuploadSubmission } = await import('./.agents/skills/xingtu-reupload-video/scripts/ego-reupload-worker.mjs');
  const previous = { item_id: '100', create_time: 1000, desc: '同单文案' };
  const other = { item_id: '200', create_time: 1001, desc: '其他文案' };
  await assert.rejects(verifyReuploadSubmission({ evaluate: async () => '履约状态异常' }, {
    previousIds: new Set(['100']), startedAt: 1000, caption: '同单文案',
  }, { readWorks: async () => [other, previous], wait: async () => {} }), /履约状态异常（未核实本次新作品）/);
});
