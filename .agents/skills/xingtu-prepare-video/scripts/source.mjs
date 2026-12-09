import { execFileSync } from 'node:child_process';
import { closeSync, openSync, readdirSync, readSync, realpathSync, statSync } from 'node:fs';
import { isAbsolute, relative, resolve, sep } from 'node:path';
import { pathToFileURL } from 'node:url';
import { escapeRegex } from '../../../../config/brand.mjs';
import { categories } from '../../../../category.mjs';
import { readSheetTriggers, registrationName, videoIdFrom } from '../../../../registration.mjs';

const sDriveSource = 'http://192.168.110.60:9992/webdav2/liuyang/';

function mountedSDrive() {
  const mounts = execFileSync('/sbin/mount', ['-t', 'webdav'], { encoding: 'utf8', timeout: 8000 });
  const entries = mounts.split('\n').filter(line => line.startsWith(`${sDriveSource} on `));
  const mountPoint = entries.length === 1 && entries[0].slice(sDriveSource.length + 4).split(' (webdav,')[0];
  if (!mountPoint || !isAbsolute(mountPoint)) throw new Error('没有找到当前 Mac 上对应公司的 S 盘挂载');
  return realpathSync(mountPoint);
}

export function matchesVideoName(videoId, expectedName, sDrivePath) {
  const name = sDrivePath?.trim().split(/[\\/]/).at(-1);
  const item = name?.match(/^成片\s*(\d+)\s+(.+)\.(?:mp4|mov)$/i);
  return item?.[1] === videoId && registrationName(item[2]) === registrationName(expectedName);
}

export function findRecentMountedVideo(videoId, name) {
  const root = mountedSDrive();
  const shanghai = new Intl.DateTimeFormat('sv-SE', { timeZone: 'Asia/Shanghai' });
  const current = Date.now();
  const results = [];
  for (const daysAgo of [0, 1, 2]) {
    const parts = shanghai.format(current - daysAgo * 86400000).split('-');
    let entries;
    try {
      entries = readdirSync(resolve(root, ...parts));
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
      continue;
    }
    for (const candidate of entries) {
      if (matchesVideoName(videoId, name, candidate)) results.push(`S:\\${[...parts, candidate].join('\\')}`);
    }
  }
  if (results.length !== 1) throw new Error('S 盘最近三日目录中未找到唯一同名同 ID 的成片');
  return results[0];
}

export function lookupVideo(taskTitle) {
  if (!taskTitle || !registrationName(taskTitle)) {
    throw new Error('请提供完整的星图任务名称');
  }

  const prefixMatch = categories.length
    ? taskTitle.trim().match(new RegExp(`^(${categories.map(escapeRegex).join('|')})[-‐‑–—]`))
    : null;
  const category = prefixMatch?.[1];
  const matches = readSheetTriggers().filter(row => (!category || row.category === category) && registrationName(row.name) === registrationName(taskTitle));
  if (matches.length !== 1) {
    throw new Error('飞书登记表中未找到唯一同名记录');
  }
  return { videoId: videoIdFrom(matches[0].videoId), name: matches[0].name };
}

export function resolveVideo(videoId, copiedPath) {
  if (typeof videoId !== 'string' || !/^\d+$/.test(videoId)) {
    throw new Error('请提供飞书登记表中的成片 ID');
  }
  const rawPath = copiedPath?.trim().match(/^S:[\\/](.+)$/i)?.[1];
  const segments = rawPath?.split(/[\\/]/);
  if (!segments || segments.some(segment => !segment || segment === '.' || segment === '..' || /[:\x00-\x1f]/.test(segment))) {
    throw new Error('红魔方返回值不是有效的 S 盘文件路径');
  }
  const name = segments.at(-1);
  if (!new RegExp(`^成片\\s*${videoId}(?!\\d).*\\.(?:mp4|mov)$`, 'i').test(name)) {
    throw new Error('S 盘成片文件名与登记的成片 ID 不一致');
  }

  const root = mountedSDrive();
  const file = realpathSync(resolve(root, ...segments));
  const inside = relative(root, file);
  if (!inside || inside === '..' || inside.startsWith(`..${sep}`) || isAbsolute(inside)) {
    throw new Error('成片文件超出 S 盘挂载范围');
  }
  const info = statSync(file);
  if (!info.isFile() || !info.size) {
    throw new Error('S 盘上的目标成片不是可读取的非空文件');
  }
  const handle = openSync(file, 'r');
  try {
    if (readSync(handle, Buffer.alloc(16)) === 0) {
      throw new Error('无法从 S 盘成片读取数据');
    }
  } finally {
    closeSync(handle);
  }
  return { videoId, path: file, bytes: info.size };
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const [, , command, ...args] = process.argv;
  if (command === 'lookup' && args.length === 1) {
    console.log(JSON.stringify(lookupVideo(args[0])));
  } else if (command === 'resolve' && args.length === 2) {
    console.log(JSON.stringify(resolveVideo(...args)));
  } else {
    console.error('用法：node source.mjs lookup "任务全名" 或 node source.mjs resolve "成片ID" "复制到剪映返回路径"');
    process.exitCode = 1;
  }
}
