import assert from 'node:assert/strict';
import { lstatSync, mkdirSync, mkdtempSync, readFileSync, realpathSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { deploySheetTrigger } from './deploy-sheet-trigger.mjs';
import { executableCandidates, readMachineSettings } from './config/machine.mjs';
import { nodeVersionOkay } from './ops/doctor.mjs';

function deployment(context) {
  const root = mkdtempSync(join(tmpdir(), 'xingtu-deploy-'));
  context.after(() => rmSync(root, { recursive: true, force: true }));
  const project = join(root, 'project');
  const runtime = join(root, 'runtime');
  const state = join(root, 'state');
  mkdirSync(project);
  writeFileSync(join(project, 'sample.mjs'), 'export default true;\n');
  const deploy = () => deploySheetTrigger({ project, runtime, state, files: ['sample.mjs'] });
  return { root, project, runtime, state, deploy };
}

test('部署同时阻止项目与目标目录的写锁和存活 worker，退出 worker 不误阻止', t => {
  for (const location of ['project', 'state']) {
    const item = deployment(t);
    const directory = location === 'project' ? join(item.project, '.xingtu-local') : item.state;
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'lock'), '');
    assert.throws(item.deploy, /已有星图流程写入回执/);
  }
  for (const location of ['project', 'state']) {
    const item = deployment(t);
    const directory = location === 'project' ? join(item.project, '.xingtu-local') : item.state;
    mkdirSync(directory, { recursive: true });
    writeFileSync(join(directory, 'sheet-trigger.json.worker'), JSON.stringify({ pid: process.pid }));
    assert.throws(item.deploy, /后台正在办理星图任务/);
  }
  const exited = deployment(t);
  mkdirSync(exited.state);
  writeFileSync(join(exited.state, 'sheet-trigger.json.worker'), JSON.stringify({ pid: 99999999 }));
  assert.equal(exited.deploy(), exited.runtime);
});

test('部署识别悬空软链且按 realpath 接受等价运行目录', t => {
  const dangling = deployment(t);
  mkdirSync(dangling.state);
  symlinkSync(join(dangling.root, 'missing'), join(dangling.project, '.xingtu-local'));
  assert.throws(dangling.deploy, error => error.code !== 'EEXIST');

  const aliased = deployment(t);
  mkdirSync(aliased.state);
  mkdirSync(aliased.runtime);
  symlinkSync(aliased.state, join(aliased.project, '.xingtu-local'));
  const alias = join(aliased.root, 'state-alias');
  symlinkSync(aliased.state, alias);
  symlinkSync(alias, join(aliased.runtime, '.xingtu-local'));
  assert.equal(aliased.deploy(), aliased.runtime);
  assert.equal(realpathSync(join(aliased.runtime, '.xingtu-local')), realpathSync(aliased.state));
});

test('新机仅有 machine.json 时迁入目标状态目录并建立项目软链', t => {
  for (const targetContents of [undefined, '{"worker":"local"}']) {
    const item = deployment(t);
    const projectState = join(item.project, '.xingtu-local');
    mkdirSync(projectState);
    writeFileSync(join(projectState, 'machine.json'), '{"worker":"local"}');
    mkdirSync(item.state);
    if (targetContents) writeFileSync(join(item.state, 'machine.json'), targetContents);
    item.deploy();
    assert.equal(lstatSync(projectState).isSymbolicLink(), true);
    assert.equal(readFileSync(join(item.state, 'machine.json'), 'utf8'), '{"worker":"local"}');
  }

  const conflict = deployment(t);
  mkdirSync(join(conflict.project, '.xingtu-local'));
  writeFileSync(join(conflict.project, '.xingtu-local', 'machine.json'), '{}');
  mkdirSync(conflict.state);
  writeFileSync(join(conflict.state, 'machine.json'), '{"worker":"other"}');
  assert.throws(conflict.deploy, /目标回执目录已有数据/);
});

test('机器配置回退状态目录并补齐 Homebrew 可执行文件候选', t => {
  const root = mkdtempSync(join(tmpdir(), 'xingtu-machine-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const missing = join(root, 'missing.json');
  const state = join(root, 'machine.json');
  writeFileSync(state, '{"worker":"fallback"}');
  assert.deepEqual(readMachineSettings(missing, state), { worker: 'fallback' });
  assert.deepEqual(executableCandidates('ffmpeg', '/Users/test'), [
    '/Users/test/.local/bin/ffmpeg', '/opt/homebrew/bin/ffmpeg', '/usr/local/bin/ffmpeg',
  ]);
  assert.deepEqual(executableCandidates('python', '/Users/test'), [
    '/usr/bin/python3', '/Users/test/.local/bin/python3', '/opt/homebrew/bin/python3', '/usr/local/bin/python3',
  ]);
});

test('doctor 要求 Node.js 主版本不低于 24', () => {
  assert.equal(nodeVersionOkay('24.0.0'), true);
  assert.equal(nodeVersionOkay('23.11.1'), false);
  assert.equal(nodeVersionOkay('not-a-version'), false);
});
