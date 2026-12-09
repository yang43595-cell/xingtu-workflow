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

  const liveRows = () => [{
    row: 33,
    sequence: 32,
    videoId: '1000335949',
    name: '12.5刘洋 亮的太快-前三',
    category: '抛光',
    publicationMode: '已有星图',
    status: feishuStatus,
    taskId: '7714909699334307903',
    orderId: '7716111478656450570',
    specifiedTitle: '',
    aiGenerated: '否',
    sheetId: '957fc5',
    checked: true,
    result: triggerStatus,
    resultIndex: 12,
  }];

  const result = await reuploadVideo({ videoId: '1000335949' }, {
    directory: stateDir,
    now: () => 2_000_000,
    readRows: async () => liveRows(),
    verifySource: async () => ({
      videoId: '1000335949',
      redMagicName: '12.5刘洋 亮的太快-前三',
      uniqueId: true,
      apiMedia: { url: 'https://example.com/new.mp4', extension: '.mp4', bytes: 14 },
    }),
    fetchSource: async () => ({
      videoId: '1000335949',
      redMagicName: '12.5刘洋 亮的太快-前三',
      uniqueId: true,
      apiFile: { path: stagedFile, bytes: 14, modifiedAt: 1 },
    }),
    removeSource: receipt => rmSync(receipt.apiFile.path, { force: true }),
    runBrowser: async payload => {
      capturedPayload = payload;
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
          awemeId: '7717999999999999999',
          createTime: 1796803500,
          publishedAt: '2026-12-09 16:05:00',
          isStar: true,
          statusValue: 141,
        },
      };
    },
    markSubmitted: async (identity, expected) => {
      assert.equal(expected, '被拒绝（审核未通过，申诉未通过）');
      feishuStatus = '已投稿';
      return { ...liveRows()[0], status: '已投稿' };
    },
    writeTrigger: async (row, value) => {
      assert.equal(row, 33);
      triggerStatus = value;
    },
  });

  assert.equal(capturedPayload.spaceName, '重传投稿-抛光-957fc5-1000335949');
  assert.equal(result.outcome, 'published');
  assert.equal(result.feishuStatus, '已投稿');
  assert.equal(triggerStatus, '完成｜已投稿');
  assert.equal(result.stagedCleaned, true);
  assert.equal(existsSync(stagedFile), false);

  const savedLedger = JSON.parse(readFileSync(join(stateDir, 'receipt.json'), 'utf8'));
  assert.equal(savedLedger.completed.length, 1);
  assert.equal(savedLedger.completed[0].publication.receipt.itemId, '7717999999999999999');
  assert.equal(savedLedger.completed[0].receipts.ordered.deliveryDate, '2026-12-20');

  const savedReview = JSON.parse(readFileSync(join(stateDir, 'publication-review.json'), 'utf8'));
  assert.deepEqual(savedReview['957fc5:7716111478656450570'], {
    nextAt: 2_000_000 + 5 * 60 * 1000,
    terminal: false,
  });
});
