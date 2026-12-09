import { accessSync, constants, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { join } from 'node:path';

const home = homedir();
const file = new URL('../.xingtu-local/machine.json', import.meta.url);
export const runtimeDirectory = join(home, '.local', 'share', 'xingtu-sheet-runtime');
export const stateDirectory = join(home, '.local', 'state', 'xingtu-sheet');

export function readMachineSettings(projectFile = file, stateFile = join(stateDirectory, 'machine.json')) {
  for (const candidate of [projectFile, stateFile]) {
    try {
      return JSON.parse(readFileSync(candidate, 'utf8'));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  return {};
}

const settings = readMachineSettings();
export const uploadDirectory = settings.uploadDirectory ?? join(home, 'Desktop', '星图上传暂存');
export const worker = settings.worker;

export function executableCandidates(name, homeDirectory = home) {
  const names = { feishu: 'lark-cli', browser: 'ego-browser', scheduler: 'agent-autoloop', ffmpeg: 'ffmpeg', python: 'python3' };
  const command = names[name];
  if (!command) throw new Error(`未知本机工具：${name}`);
  const candidates = [join(homeDirectory, '.local', 'bin', command), `/opt/homebrew/bin/${command}`, `/usr/local/bin/${command}`];
  return name === 'python' ? ['/usr/bin/python3', ...candidates] : candidates;
}

export function executable(name) {
  const configured = settings.tools?.[name];
  if (configured) return configured;
  for (const candidate of executableCandidates(name)) {
    try {
      accessSync(candidate, constants.X_OK);
      return candidate;
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code)) throw error;
    }
  }
  return { feishu: 'lark-cli', browser: 'ego-browser', scheduler: 'agent-autoloop', ffmpeg: 'ffmpeg', python: 'python3' }[name];
}
