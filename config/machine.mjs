import { accessSync, constants, existsSync, readFileSync } from 'node:fs';
import { homedir } from 'node:os';
import { delimiter, dirname, join, posix, resolve } from 'node:path';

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

const toolCommandNames = {
  feishu: 'lark-cli',
  browser: 'ego-browser',
  scheduler: 'agent-autoloop',
  ffmpeg: 'ffmpeg',
  python: 'python3',
};

const winToolCommandNames = {
  ...toolCommandNames,
  python: 'python',
};

function windowsCandidatesFor(name, homeDirectory, env = process.env) {
  const command = winToolCommandNames[name];
  const appData = env?.APPDATA || join(homeDirectory, 'AppData', 'Roaming');
  const localAppData = env?.LOCALAPPDATA || join(homeDirectory, 'AppData', 'Local');
  const list = [];

  if (name === 'feishu') {
    list.push(
      join(homeDirectory, '.local', 'bin', 'lark-cli.exe'),
      join(appData, 'npm', 'node_modules', '@larksuite', 'cli', 'scripts', 'run.js'),
      join(appData, 'npm', 'lark-cli.cmd'),
      join(homeDirectory, '.local', 'bin', 'lark-cli.cmd'),
    );
  } else if (name === 'browser') {
    list.push(
      join(localAppData, 'Programs', 'ego lite', 'resources', 'bin', 'ego-browser.exe'),
      join(localAppData, 'Programs', 'ego-lite', 'resources', 'bin', 'ego-browser.exe'),
      join(localAppData, 'ego-lite', 'bin', 'ego-browser.exe'),
      join(homeDirectory, '.local', 'bin', 'ego-browser.exe'),
      join(appData, 'npm', 'ego-browser.cmd'),
    );
  } else if (name === 'scheduler') {
    list.push(
      join(homeDirectory, '.local', 'bin', 'agent-autoloop.exe'),
      join(homeDirectory, '.local', 'bin', 'agent-autoloop.cmd'),
      join(appData, 'npm', 'agent-autoloop.cmd'),
    );
  } else if (name === 'ffmpeg') {
    list.push(
      join(homeDirectory, '.local', 'bin', 'ffmpeg.exe'),
      join(localAppData, 'Microsoft', 'WinGet', 'Links', 'ffmpeg.exe'),
      'C:\\ffmpeg\\bin\\ffmpeg.exe',
    );
  } else if (name === 'python') {
    for (const ver of ['Python313', 'Python312', 'Python311', 'Python310']) {
      list.push(join(localAppData, 'Programs', 'Python', ver, 'python.exe'));
    }
    list.push(join(homeDirectory, '.local', 'bin', 'python.exe'));
  }

  const pathDirs = String(env?.PATH ?? '').split(delimiter).map(item => item.trim()).filter(Boolean);
  for (const dir of pathDirs) {
    if (/WindowsApps/i.test(dir) && name === 'python') continue;
    for (const ext of ['.exe', '.cmd', '.bat']) {
      list.push(join(dir, `${command}${ext}`));
    }
  }
  return list;
}

export function executableCandidates(
  name,
  homeDirectory = home,
  platform = String(homeDirectory).startsWith('/') ? 'darwin' : process.platform,
  env = process.env,
) {
  const command = toolCommandNames[name];
  if (!command) throw new Error(`未知本机工具：${name}`);
  if (platform === 'win32') return windowsCandidatesFor(name, homeDirectory, env);
  const candidates = [
    posix.join(homeDirectory, '.local', 'bin', command),
    `/opt/homebrew/bin/${command}`,
    `/usr/local/bin/${command}`,
  ];
  return name === 'python' ? ['/usr/bin/python3', ...candidates] : candidates;
}

export function executable(name) {
  const configured = settings.tools?.[name];
  if (configured) return configured;
  const checkFlag = process.platform === 'win32' ? constants.F_OK : constants.X_OK;
  for (const candidate of executableCandidates(name)) {
    try {
      accessSync(candidate, checkFlag);
      return candidate;
    } catch (error) {
      if (!['ENOENT', 'EACCES', 'ENOTDIR'].includes(error.code)) throw error;
    }
  }
  return (process.platform === 'win32' ? winToolCommandNames : toolCommandNames)[name];
}

export function resolveCommandInvocation(command, args = [], {
  platform = process.platform,
  execPath = process.execPath,
} = {}) {
  const cmdStr = String(command ?? '');
  if (/\.(?:mjs|cjs|js)$/i.test(cmdStr)) {
    return { file: execPath, args: [cmdStr, ...args], shell: false };
  }
  if (platform === 'win32' && /\.(?:cmd|bat)$/i.test(cmdStr)) {
    try {
      const content = readFileSync(cmdStr, 'utf8');
      const baseDir = dirname(cmdStr);
      const match = content.match(/"%(?:~dp0|dp0%)[\\/]?([^"\r\n]+\.(?:mjs|cjs|js|exe))"/i);
      if (match?.[1]) {
        const normalizedRel = match[1].replace(/[\\/]+/g, '/');
        const target = resolve(baseDir, normalizedRel);
        if (existsSync(target)) {
          if (/\.exe$/i.test(target)) return { file: target, args, shell: false };
          return { file: execPath, args: [target, ...args], shell: false };
        }
      }
    } catch {}
    return { file: cmdStr, args, shell: true };
  }
  return { file: cmdStr, args, shell: false };
}
