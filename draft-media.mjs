import { executable } from './config/machine.mjs';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';

const ffmpeg = executable('ffmpeg');
const runFfmpeg = promisify(execFile);
const frameSize = 32;

export function videoFramesMatch(originalFrames, previewFrames) {
  if (originalFrames.length !== 2 || previewFrames.length !== 2) return false;
  const pairs = originalFrames.map((frame, index) => [frame, previewFrames[index]]);
  for (const [expected, actual] of pairs) {
    if (expected.length !== frameSize ** 2 * 3 || actual.length !== expected.length) return false;
    const mean = expected.reduce((sum, value) => sum + value, 0) / expected.length;
    const contrast = expected.reduce((sum, value) => sum + Math.abs(value - mean), 0) / expected.length;
    const difference = expected.reduce((sum, value, index) => sum + Math.abs(value - actual[index]), 0) / expected.length;
    if (contrast < 12 || difference > 7) return false;
  }
  const motion = originalFrames[0].reduce((sum, value, index) => sum + Math.abs(value - originalFrames[1][index]), 0) / originalFrames[0].length;
  return motion >= 12;
}

export async function draftMatchesSource(page, originalPath, editor) {
  let probeStderr;
  try {
    ({ stderr: probeStderr } = await runFfmpeg(ffmpeg, ['-hide_banner', '-i', originalPath, '-t', '0', '-f', 'null', '-'], {
      encoding: 'utf8', timeout: 12000, maxBuffer: 1024 * 1024,
    }));
  } catch {
    return false;
  }
  const duration = probeStderr?.match(/Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/)?.slice(1).map(Number);
  const size = probeStderr?.match(/Stream .*Video: [^\n]*?\b(\d{2,5})x(\d{2,5})\b/)?.slice(1).map(Number);
  if (!duration || !size || editor.width !== size[0] || editor.height !== size[1]) return false;
  const seconds = duration[0] * 3600 + duration[1] * 60 + duration[2];
  if (Math.abs(seconds - editor.duration) > 0.25 || seconds < 2) return false;
  const times = [0.18, 0.57].map(fraction => Number((seconds * fraction).toFixed(2)));

  let originalFrames;
  try {
    originalFrames = await Promise.all(times.map(async time => {
      const { stdout } = await runFfmpeg(ffmpeg, ['-v', 'error', '-ss', String(time), '-i', originalPath,
        '-frames:v', '1', '-vf', `scale=${frameSize}:${frameSize}`, '-pix_fmt', 'rgb24', '-f', 'rawvideo', '-'], {
        encoding: 'buffer', timeout: 12000, maxBuffer: 1024 * 1024,
      });
      return stdout;
    }));
  } catch {
    return false;
  }

  const previewFrames = await page.evaluate(async ({ frameSize, times }) => {
    const video = document.querySelector('video');
    if (!video || !video.videoWidth) return [];
    const canvas = document.createElement('canvas');
    canvas.width = canvas.height = frameSize;
    const ctx = canvas.getContext('2d', { willReadFrequently: true });
    const previousTime = video.currentTime;
    const frames = [];
    video.pause();
    try {
      for (const time of times) {
        if (Math.abs(time - video.currentTime) > 0.01) {
          await new Promise((resolve, reject) => {
            const onSeek = () => {
              clearTimeout(timeout);
              resolve();
            };
            const timeout = setTimeout(() => {
              video.removeEventListener('seeked', onSeek);
              reject(new Error('视频预览定位超时'));
            }, 3500);
            video.addEventListener('seeked', onSeek, { once: true });
            video.currentTime = time;
          });
        }
        ctx.drawImage(video, 0, 0, frameSize, frameSize);
        const pixels = ctx.getImageData(0, 0, frameSize, frameSize).data;
        frames.push(Array.from(pixels).filter((_, index) => index % 4 !== 3));
      }
      return frames;
    } catch {
      return [];
    } finally {
      video.currentTime = previousTime;
    }
  }, { frameSize, times });
  return videoFramesMatch(originalFrames, previewFrames);
}
