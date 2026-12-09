import { activeStateDirectory } from './config/brand.mjs';
import { categories } from './category.mjs';
import { executable, uploadDirectory } from './config/machine.mjs';
import { execFile } from 'node:child_process';
import { existsSync, lstatSync, realpathSync, unlinkSync } from 'node:fs';
import { basename, dirname, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { promisify } from 'node:util';
import { isTriggerSheet, originalSheet, videoIdFrom } from './registration.mjs';

const exec = promisify(execFile);
const downloader = fileURLToPath(new URL('./source-api.py', import.meta.url));
const directory = uploadDirectory;
const previousDirectory = join(activeStateDirectory, 'api-media');
const pythonEnv = () => ({
  ...process.env,
  PYTHONUTF8: '1',
  PYTHONIOENCODING: 'utf-8',
  XINGTU_CATEGORY_PREFIXES: categories.join(','),
});

export function resolveApiSource(receipt, storageDirectory) {
  const videoId = videoIdFrom(receipt.videoId);
  const { path, bytes, modifiedAt } = receipt.apiFile;
  if (typeof path !== 'string' ||
      !new RegExp(`^${videoId}-[a-z0-9_]+\\.(?:mp4|mov)$`).test(basename(path))) {
    throw new Error('红魔方 API 原片路径与本单成片 ID 不符');
  }
  const file = lstatSync(path);
  const parent = realpathSync(dirname(path));
  const roots = storageDirectory ? [storageDirectory] : [directory, previousDirectory];
  if (!file.isFile() || !roots.some(root => existsSync(root) && realpathSync(root) === parent) ||
      dirname(realpathSync(path)) !== parent ||
      bytes <= 0 || file.size !== bytes || file.mtimeMs !== modifiedAt) {
    throw new Error('红魔方 API 原片已变化，请核对同单取片回执');
  }
  return { path, bytes };
}

function formatApiError(error, fallback) {
  const message = error.stderr?.trim();
  return new Error(message && /^红魔方|^无法确认红魔方/.test(message) && !message.includes('\n')
    ? message : fallback);
}

export async function resolveApiVideoByName(name, maxPages = 15) {
  if (typeof name !== 'string' || !name.trim()) return null;
  try {
    const { stdout } = await exec(executable('python'), [
      '-B', downloader, '--resolve-by-name', name.trim(), String(maxPages),
    ], { timeout: 30_000, maxBuffer: 64 * 1024, env: pythonEnv() });
    const parsed = JSON.parse(stdout);
    return /^\d+$/.test(parsed?.videoId ?? '') ? parsed : null;
  } catch {
    return null;
  }
}

export async function verifyApiSource(record) {
  const { name, sheetId } = record.identity;
  const videoId = videoIdFrom(record.identity.videoId);
  const allowNameCorrection = isTriggerSheet(sheetId ?? originalSheet) && !record.hasDuplicateSheetVideoId;
  let result;
  try {
    const { stdout } = await exec(executable('python'), [
      '-B', downloader, '--verify-only', videoId, name ?? '', allowNameCorrection ? '1' : '0',
    ], { timeout: 45_000, maxBuffer: 64 * 1024, env: pythonEnv() });
    result = JSON.parse(stdout);
  } catch (error) {
    throw formatApiError(error, '红魔方 API 原片预检未完成，请核对后台运行环境后续办');
  }
  if (result.videoId !== videoId) throw new Error('红魔方 API 返回的成片 ID 与本单不符');
  const { redMagicName, url, extension, bytes } = result;
  return {
    videoId,
    redMagicName,
    uniqueId: true,
    apiMedia: { url, extension, bytes },
    evidence: '红魔方 OpenAPI 唯一成片 ID 与未压缩原片预检',
  };
}

export async function fetchApiSource(record, { signal } = {}) {
  const { name, sheetId } = record.identity;
  const videoId = videoIdFrom(record.identity.videoId);
  const allowNameCorrection = isTriggerSheet(sheetId ?? originalSheet) && !record.hasDuplicateSheetVideoId;
  let result;
  try {
    const { stdout } = await exec(executable('python'), ['-B', downloader, videoId, name ?? '',
      allowNameCorrection ? '1' : '0', directory], { timeout: 8 * 60_000, maxBuffer: 64 * 1024, signal, env: pythonEnv() });
    result = JSON.parse(stdout);
  } catch (error) {
    if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error;
    throw formatApiError(error, '红魔方 API 取片未完成，请核对后台运行环境后续办');
  }
  if (result.videoId !== videoId) throw new Error('红魔方 API 返回的成片 ID 与本单不符');
  const { path, bytes, redMagicName } = result;
  const receipt = { videoId, redMagicName, uniqueId: true,
    apiFile: { path, bytes, modifiedAt: lstatSync(path).mtimeMs },
    evidence: '红魔方 OpenAPI 唯一成片 ID 与完整视频原片' };
  resolveApiSource(receipt);
  return receipt;
}

export async function ensureApiSourceFile(receipt, record, { signal } = {}) {
  if (receipt?.apiFile) {
    try {
      resolveApiSource(receipt);
      return receipt;
    } catch {
      // Re-download cleanly if the local staging file was purged.
    }
  }
  const videoId = videoIdFrom(receipt?.videoId ?? record.identity.videoId);
  if (receipt?.apiMedia?.url && ['.mp4', '.mov'].includes(receipt.apiMedia.extension)) {
    try {
      const { stdout } = await exec(executable('python'), [
        '-B', downloader, '--download-url', videoId,
        receipt.apiMedia.url, receipt.apiMedia.extension, String(receipt.apiMedia.bytes), directory,
      ], { timeout: 8 * 60_000, maxBuffer: 64 * 1024, signal, env: pythonEnv() });
      const downloaded = JSON.parse(stdout);
      if (downloaded.videoId === videoId) {
        const upgraded = {
          ...receipt,
          apiFile: { path: downloaded.path, bytes: downloaded.bytes, modifiedAt: lstatSync(downloaded.path).mtimeMs },
          evidence: '红魔方 OpenAPI 唯一成片 ID 与完整视频原片',
        };
        resolveApiSource(upgraded);
        return upgraded;
      }
    } catch (error) {
      if (signal?.aborted || error?.name === 'AbortError' || error?.code === 'ABORT_ERR') throw error;
      // Fall back to full metadata+download resolution if the prechecked URL expired.
    }
  }
  return fetchApiSource(record, { signal });
}

export function removeApiSource(receipt) {
  if (!receipt?.apiFile) return;
  try {
    unlinkSync(resolveApiSource(receipt).path);
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
  }
}
