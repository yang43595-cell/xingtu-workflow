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
