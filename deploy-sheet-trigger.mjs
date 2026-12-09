import { copyFileSync, lstatSync, mkdirSync, readFileSync, readdirSync, realpathSync, renameSync, rmdirSync, symlinkSync, unlinkSync, writeFileSync } from 'node:fs';
import { brandStateDirectory, defaultBrandId, extractBrandFromArgs, runtimeDirectoryForBrand, sanitizeBrandId } from './config/brand.mjs';
import { runtimeDirectory, stateDirectory } from './config/machine.mjs';
import { runtimeFiles } from './ops/files.mjs';
import { dirname, join, resolve } from 'node:path';
import { fileURLToPath } from 'node:url';

function entry(path) {
  return lstatSync(path, { throwIfNoEntry: false });
}

function processAlive(pid) {
  try {
    process.kill(pid, 0);
    return true;
  } catch (error) {
    if (error.code === 'ESRCH') return false;
    if (error.code === 'EPERM') return true;
    throw error;
  }
}

function assertIdle(directory) {
  if (entry(join(directory, 'lock'))) throw new Error('已有星图流程写入回执，请在完成后部署');
  const worker = join(directory, 'sheet-trigger.json.worker');
  if (!entry(worker)) return;
  const { pid } = JSON.parse(readFileSync(worker, 'utf8'));
  if (Number.isInteger(pid) && pid > 0 && processAlive(pid)) {
    throw new Error('后台正在办理星图任务，请在完成后部署');
  }
}

const sameLocation = (a, b) => realpathSync(a) === realpathSync(b);
const dirSymlinkType = process.platform === 'win32' ? 'junction' : 'dir';

function linkProjectState(projectState, state, stateExisted) {
  const projectEntry = entry(projectState);
  if (!projectEntry) {
    symlinkSync(state, projectState, dirSymlinkType);
    return;
  }
  if (projectEntry.isSymbolicLink()) {
    if (!sameLocation(projectState, state)) throw new Error('项目回执目录指向其他位置');
    return;
  }
  if (!projectEntry.isDirectory()) throw new Error('项目回执目录不是可迁移的目录');
  const stateEntry = entry(state);
  if (!stateExisted) {
    rmdirSync(state);
    renameSync(projectState, state);
    try {
      symlinkSync(state, projectState, dirSymlinkType);
    } catch (error) {
      renameSync(state, projectState);
      throw error;
    }
    return;
  }
  if (!stateEntry.isDirectory()) throw new Error('目标回执目录已有数据，请先核对现有回执');
  const files = readdirSync(projectState);
  if (files.length !== 1 || files[0] !== 'machine.json') {
    throw new Error('目标回执目录已有数据，请先核对现有回执');
  }
  const sourceMachine = join(projectState, 'machine.json');
  const targetMachine = join(state, 'machine.json');
  const targetExists = Boolean(entry(targetMachine));
  const contents = readFileSync(sourceMachine);
  if (targetExists && !contents.equals(readFileSync(targetMachine))) {
    throw new Error('目标回执目录已有数据，请先核对现有回执');
  }
  if (!targetExists) writeFileSync(targetMachine, contents, { mode: 0o600 });
  unlinkSync(sourceMachine);
  rmdirSync(projectState);
  try {
    symlinkSync(state, projectState, dirSymlinkType);
  } catch (error) {
    mkdirSync(projectState, { mode: 0o700 });
    writeFileSync(sourceMachine, contents, { mode: 0o600 });
    if (!targetExists) unlinkSync(targetMachine);
    throw error;
  }
}

export function deploySheetTrigger({
  project = fileURLToPath(new URL('./', import.meta.url)), runtime = runtimeDirectory,
  state = stateDirectory, files = runtimeFiles, brandId = defaultBrandId,
} = {}) {
  const cleanBrand = sanitizeBrandId(brandId);
  const isDefault = cleanBrand === defaultBrandId;
  const targetRuntime = isDefault ? runtime : runtimeDirectoryForBrand(runtime, cleanBrand);
  const targetState = isDefault ? state : brandStateDirectory(state, cleanBrand);
  const projectState = join(project, '.xingtu-local');
  const runtimeState = join(targetRuntime, '.xingtu-local');

  if (isDefault) assertIdle(projectState);
  else assertIdle(runtimeState);
  assertIdle(targetState);

  const stateEntry = entry(targetState);
  if (stateEntry && !stateEntry.isDirectory()) throw new Error('目标回执目录已有数据，请先核对现有回执');
  mkdirSync(targetState, { recursive: true, mode: 0o700 });
  if (isDefault) {
    linkProjectState(projectState, targetState, Boolean(stateEntry));
  } else if (!entry(projectState)) {
    const rootExisted = Boolean(entry(state));
    mkdirSync(state, { recursive: true, mode: 0o700 });
    linkProjectState(projectState, state, rootExisted);
  }

  mkdirSync(targetRuntime, { recursive: true, mode: 0o700 });
  const runtimeEntry = entry(runtimeState);
  if (runtimeEntry) {
    if (!runtimeEntry.isSymbolicLink() || !sameLocation(runtimeState, targetState)) {
      throw new Error('后台运行目录已有另一份回执');
    }
  } else {
    symlinkSync(targetState, runtimeState, dirSymlinkType);
  }

  if (!isDefault) {
    writeFileSync(join(targetRuntime, '.xingtu-brand'), `${cleanBrand}\n`, { mode: 0o600 });
  }

  for (const file of files) {
    const target = join(targetRuntime, file);
    mkdirSync(dirname(target), { recursive: true, mode: 0o700 });
    const staging = `${target}.${process.pid}.tmp`;
    copyFileSync(join(project, file), staging);
    renameSync(staging, target);
  }
  return targetRuntime;
}

if (process.argv[1] === fileURLToPath(import.meta.url)) {
  const project = fileURLToPath(new URL('./', import.meta.url));
  const { brandId, argv } = extractBrandFromArgs(process.argv.slice(2));
  const targetBrand = brandId ?? defaultBrandId;
  const installRoot = argv[0] ? resolve(argv[0]) : undefined;
  const runtime = installRoot ? join(installRoot, 'runtime') : runtimeDirectory;
  const state = installRoot ? join(installRoot, 'state') : stateDirectory;
  console.log(`星图触发运行文件已同步：${deploySheetTrigger({ project, runtime, state, brandId: targetBrand })}`);
}
