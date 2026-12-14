import { execFile } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { lstatSync, unlinkSync } from 'node:fs';
import { dirname, join } from 'node:path';
import { promisify } from 'node:util';
import { executable } from '../../../../config/machine.mjs';

const execFileAsync = promisify(execFile);

function check(condition, message) {
  if (!condition) throw new Error(message);
}

export function parseFfmpegProbe(stderrText) {
  const text = String(stderrText ?? '');
  const durMatch = text.match(/Duration:\s*(\d+):(\d+):(\d+(?:\.\d+)?)/);
  check(durMatch, '无法从 ffmpeg 输出解析视频时长');
  const duration = Number(durMatch[1]) * 3600 + Number(durMatch[2]) * 60 + Number(durMatch[3]);

  const videoLine = text.split('\n').find(line => /Stream #\d+:\d+.*Video:/.test(line)) ?? '';
  const sizeMatch = videoLine.match(/\b(\d{2,5})x(\d{2,5})\b/);
  check(sizeMatch, '无法从 ffmpeg 输出解析视频分辨率');
  const width = Number(sizeMatch[1]);
  const height = Number(sizeMatch[2]);

  const fpsMatch = videoLine.match(/\b(\d+(?:\.\d+)?)\s*fps\b/) ?? videoLine.match(/\b(\d+(?:\.\d+)?)\s*tbr\b/);
  const fps = fpsMatch ? Number(fpsMatch[1]) : 30;
  const bitrateMatch = text.match(/Duration:[^\n]*bitrate:\s*(\d+)\s*kb\/s/);
  const bitrateKbps = bitrateMatch ? Number(bitrateMatch[1]) : 8500;
  const hasAudio = /Stream #\d+:\d+.*Audio:/.test(text);

  check(Number.isFinite(duration) && duration > 1, `视频时长异常（${duration}s）`);
  check(width > 0 && height > 0, `视频尺寸异常（${width}x${height}）`);
  check(Number.isFinite(fps) && fps > 0 && fps <= 240, `视频帧率异常（${fps}）`);

  return { duration, width, height, fps, bitrateKbps, hasAudio };
}

export async function probeMediaWithFfmpeg(filePath, ffmpegBin = executable('ffmpeg')) {
  let stderr = '';
  try {
    const out = await execFileAsync(ffmpegBin, ['-hide_banner', '-i', filePath], {
      encoding: 'utf8',
      timeout: 15_000,
      maxBuffer: 2 * 1024 * 1024,
    });
    stderr = `${out.stdout ?? ''}\n${out.stderr ?? ''}`;
  } catch (error) {
    stderr = `${error.stdout ?? ''}\n${error.stderr ?? ''}`;
  }
  return parseFfmpegProbe(stderr);
}

export function parseSceneCuts(stderrText) {
  const cuts = [];
  for (const line of String(stderrText ?? '').split('\n')) {
    if (!line.includes('lavfi.scd.time')) continue;
    const scoreMatch = line.match(/lavfi\.scd\.score[=:]\s*(\d+(?:\.\d+)?)/);
    const timeMatch = line.match(/lavfi\.scd\.time[=:]\s*(\d+(?:\.\d+)?)/);
    if (!timeMatch) continue;
    const time = Number(timeMatch[1]);
    const score = scoreMatch ? Number(scoreMatch[1]) : 15;
    if (Number.isFinite(time) && time > 0 && Number.isFinite(score)) {
      cuts.push({ time, score });
    }
  }
  return cuts;
}

export async function detectSceneCuts(filePath, {
  threshold = 13,
  ffmpegBin = executable('ffmpeg'),
} = {}) {
  const out = await execFileAsync(
    ffmpegBin,
    [
      '-hide_banner', '-nostats',
      '-i', filePath,
      '-vf', `scale=160:-2,scdet=threshold=${threshold}`,
      '-an', '-f', 'null', '-',
    ],
    { encoding: 'utf8', timeout: 120_000, maxBuffer: 8 * 1024 * 1024 },
  );
  return parseSceneCuts(`${out.stdout ?? ''}\n${out.stderr ?? ''}`);
}

export function selectCutSegments(probe, detectedCuts = [], {
  headSec = 0,
  tailSec = 0,
  dropCutFrames = 0,
  maxCuts = 6,
  minGapSec = 3.5,
  minScore = 13,
  attemptIndex = 0,
} = {}) {
  const endBound = Number((probe.duration - tailSec).toFixed(4));
  check(endBound - headSec >= 1.5, `裁切后剩余时长不足（原长 ${probe.duration}s）`);

  if (!dropCutFrames || dropCutFrames <= 0 || !detectedCuts.length || maxCuts <= 0) {
    return {
      chosenCuts: [],
      cutDropSec: 0,
      segments: [{ start: headSec, end: endBound }],
      targetDuration: Number((endBound - headSec).toFixed(4)),
    };
  }

  const cutDropSec = Number((dropCutFrames / probe.fps).toFixed(4));
  const minCutTime = headSec + Math.max(1.8, cutDropSec * 4);
  const maxCutTime = endBound - 1.8;

  const eligible = detectedCuts
    .filter(item => item.time >= minCutTime && item.time <= maxCutTime && item.score >= minScore)
    .sort((a, b) => b.score - a.score);

  const picked = [];
  const offset = eligible.length ? attemptIndex % eligible.length : 0;
  for (const candidate of [...eligible.slice(offset), ...eligible.slice(0, offset)]) {
    if (picked.length >= maxCuts) break;
    if (picked.every(existing => Math.abs(existing.time - candidate.time) >= minGapSec)) {
      picked.push(candidate);
    }
  }
  picked.sort((a, b) => a.time - b.time);

  if (!picked.length) {
    return {
      chosenCuts: [],
      cutDropSec: 0,
      segments: [{ start: headSec, end: endBound }],
      targetDuration: Number((endBound - headSec).toFixed(4)),
    };
  }

  const segments = [];
  let cursor = headSec;
  const appliedCuts = [];
  for (const cut of picked) {
    const segEnd = Number((cut.time - cutDropSec).toFixed(4));
    const nextStart = Number(cut.time.toFixed(4));
    if (segEnd - cursor < 0.8 || endBound - nextStart < 0.8) continue;
    segments.push({ start: cursor, end: segEnd });
    appliedCuts.push({ time: nextStart, score: Number(cut.score.toFixed(2)), droppedFrames: dropCutFrames });
    cursor = nextStart;
  }
  segments.push({ start: cursor, end: endBound });

  const targetDuration = Number(
    segments.reduce((acc, seg) => acc + (seg.end - seg.start), 0).toFixed(4),
  );
  check(targetDuration >= 1.5, `抽切镜帧后剩余时长异常（${targetDuration}s）`);

  return {
    chosenCuts: appliedCuts,
    cutDropSec,
    segments,
    targetDuration,
  };
}

export function buildTranscodePlan(probe, {
  dedup = false,
  attemptIndex = 0,
  trimHeadFrames,
  trimTailFrames,
  dropCutFrames = dedup ? 3 + attemptIndex % 2 : 0,
  maxCuts = 6,
  detectedCuts = [],
  encoder = 'h264_videotoolbox',
} = {}) {
  check(Number.isSafeInteger(attemptIndex) && attemptIndex >= 0, '重传尝试序号须为非负整数');
  // Bound the default cuts so repeated attempts also work on short clips.
  const availableFrames = Math.max(0, Math.floor((probe.duration - 1.51) * probe.fps));
  const headOffset = attemptIndex % 17;
  const tailOffset = (attemptIndex % 17 + Math.floor(attemptIndex / 17)) % 17;
  const defaultHead = Math.min(8 + 3 * headOffset, Math.floor(availableFrames / 2));
  trimHeadFrames ??= dedup ? defaultHead : 0;
  trimTailFrames ??= dedup ? Math.min(10 + 3 * tailOffset, Math.max(0, availableFrames - trimHeadFrames)) : 0;
  const cropRatio = dedup ? Number((0.984 - (attemptIndex % 7) * 0.002).toFixed(3)) : null;

  check(Number.isInteger(trimHeadFrames) && trimHeadFrames >= 0 && trimHeadFrames <= 600, '开头裁切帧数须在 0~600 之间');
  check(Number.isInteger(trimTailFrames) && trimTailFrames >= 0 && trimTailFrames <= 600, '结尾裁切帧数须在 0~600 之间');
  check(Number.isInteger(dropCutFrames) && dropCutFrames >= 0 && dropCutFrames <= 30, '每个切镜点抽帧数须在 0~30 之间');

  const headSec = trimHeadFrames > 0 ? Number((trimHeadFrames / probe.fps).toFixed(4)) : 0;
  const tailSec = trimTailFrames > 0 ? Number((trimTailFrames / probe.fps).toFixed(4)) : 0;
  const { chosenCuts, cutDropSec, segments, targetDuration } = selectCutSegments(probe, detectedCuts, {
    headSec,
    tailSec,
    dropCutFrames,
    maxCuts,
    attemptIndex,
  });

  const outWidth = probe.width % 2 === 0 ? probe.width : probe.width - 1;
  const outHeight = probe.height % 2 === 0 ? probe.height : probe.height - 1;

  const videoFilters = [];
  if (dedup) {
    videoFilters.push(
      `crop=trunc(iw*${cropRatio}/2)*2:trunc(ih*${cropRatio}/2)*2`,
      `scale=${outWidth}:${outHeight}:flags=lanczos`,
      `setsar=1`,
      `eq=brightness=0.006:contrast=1.012:saturation=1.015`,
    );
  } else if (outWidth !== probe.width || outHeight !== probe.height) {
    videoFilters.push(`scale=${outWidth}:${outHeight}`, `setsar=1`);
  }

  const targetBitrateKbps = Math.min(14_000, Math.max(4_500, Math.round(probe.bitrateKbps * 0.94)));
  const args = ['-hide_banner', '-y'];

  if (segments.length > 1) {
    args.push('-i', '__INPUT__');
    const graphParts = [];
    const concatInputs = [];
    segments.forEach((seg, idx) => {
      graphParts.push(`[0:v:0]trim=start=${seg.start}:end=${seg.end},setpts=PTS-STARTPTS[v${idx}]`);
      concatInputs.push(`[v${idx}]`);
      if (probe.hasAudio) {
        graphParts.push(`[0:a:0]atrim=start=${seg.start}:end=${seg.end},asetpts=PTS-STARTPTS[a${idx}]`);
        concatInputs.push(`[a${idx}]`);
      }
    });
    if (probe.hasAudio) {
      graphParts.push(`${concatInputs.join('')}concat=n=${segments.length}:v=1:a=1[vc][ac]`);
    } else {
      graphParts.push(`${concatInputs.join('')}concat=n=${segments.length}:v=1:a=0[vc]`);
    }

    let videoOutLabel = '[vc]';
    if (videoFilters.length) {
      graphParts.push(`[vc]${videoFilters.join(',')}[vout]`);
      videoOutLabel = '[vout]';
    }
    let audioOutLabel = '[ac]';
    if (probe.hasAudio && dedup) {
      graphParts.push(`[ac]volume=1.01[aout]`);
      audioOutLabel = '[aout]';
    }

    args.push('-filter_complex', graphParts.join(';'));
    args.push('-map', videoOutLabel);
    if (probe.hasAudio) args.push('-map', audioOutLabel);
  } else {
    if (headSec > 0) args.push('-ss', String(headSec));
    args.push('-i', '__INPUT__');
    if (headSec > 0 || tailSec > 0) args.push('-t', String(targetDuration));
    args.push('-map', '0:v:0');
    if (probe.hasAudio) args.push('-map', '0:a:0');
    if (videoFilters.length) args.push('-vf', videoFilters.join(','));
    if (probe.hasAudio && dedup) args.push('-af', 'volume=1.01');
  }

  args.push('-map_metadata', '-1', '-map_chapters', '-1');

  if (encoder === 'h264_videotoolbox') {
    args.push(
      '-c:v', 'h264_videotoolbox',
      '-b:v', `${targetBitrateKbps}k`,
      '-profile:v', 'high',
      '-g', String(Math.max(30, Math.round(probe.fps * 1.5))),
    );
  } else {
    args.push(
      '-c:v', 'libx264',
      '-preset', 'veryfast',
      '-crf', '19',
      '-profile:v', 'high',
      '-g', String(Math.max(30, Math.round(probe.fps * 1.5))),
    );
  }

  args.push(
    '-pix_fmt', 'yuv420p',
    '-color_primaries', 'bt709',
    '-color_trc', 'bt709',
    '-colorspace', 'bt709',
  );

  if (probe.hasAudio) {
    args.push('-c:a', 'aac', '-b:a', '192k', '-ar', '48000');
  }

  args.push('-movflags', '+faststart', '__OUTPUT__');

  return {
    headSec,
    tailSec,
    cutDropSec,
    chosenCuts,
    segmentCount: segments.length,
    targetDuration,
    outWidth,
    outHeight,
    targetBitrateKbps,
    encoder,
    dedup,
    attemptIndex,
    cropRatio,
    trimHeadFrames,
    trimTailFrames,
    dropCutFrames,
    args,
  };
}

export async function transcodeStagedVideo(inputPath, videoId, options = {}, {
  ffmpegBin = executable('ffmpeg'),
} = {}) {
  const dropCutFrames = options.dropCutFrames ?? (options.dedup ? 3 : 0);
  const beforeProbe = await probeMediaWithFfmpeg(inputPath, ffmpegBin);
  const detectedCuts = dropCutFrames > 0
    ? await detectSceneCuts(inputPath, { ffmpegBin })
    : [];

  const suffix = randomBytes(4).toString('hex');
  const outputPath = join(dirname(inputPath), `${videoId}-tc${suffix}.mp4`);

  let usedPlan;
  try {
    for (const encoder of ['h264_videotoolbox', 'libx264']) {
      const plan = buildTranscodePlan(beforeProbe, { ...options, detectedCuts, encoder });
      const cliArgs = plan.args.map(token =>
        token === '__INPUT__' ? inputPath : token === '__OUTPUT__' ? outputPath : token,
      );
      try {
        await execFileAsync(ffmpegBin, cliArgs, {
          encoding: 'utf8',
          timeout: 8 * 60_000,
          maxBuffer: 4 * 1024 * 1024,
        });
        usedPlan = plan;
        break;
      } catch (error) {
        try { unlinkSync(outputPath); } catch {}
        if (encoder === 'libx264') {
          throw new Error(`FFmpeg 视频转码失败：${error.stderr || error.message}`, { cause: error });
        }
      }
    }

    const stat = lstatSync(outputPath);
    check(stat.isFile() && stat.size > 1024, '转码输出文件无效或为空');
    const afterProbe = await probeMediaWithFfmpeg(outputPath, ffmpegBin);
    check(
      afterProbe.width === usedPlan.outWidth && afterProbe.height === usedPlan.outHeight,
      `转码后分辨率不符（预期 ${usedPlan.outWidth}x${usedPlan.outHeight}，实际 ${afterProbe.width}x${afterProbe.height}）`,
    );
    check(
      Math.abs(afterProbe.duration - usedPlan.targetDuration) <= 0.45,
      `转码后时长偏差过大（预期 ${usedPlan.targetDuration}s，实际 ${afterProbe.duration}s）`,
    );

    return {
      path: outputPath,
      bytes: stat.size,
      modifiedAt: stat.mtimeMs,
      before: beforeProbe,
      after: afterProbe,
      plan: {
        encoder: usedPlan.encoder,
        dedup: usedPlan.dedup,
        trimHeadFrames: usedPlan.trimHeadFrames,
        trimTailFrames: usedPlan.trimTailFrames,
        dropCutFrames: usedPlan.dropCutFrames,
        detectedCutCount: detectedCuts.length,
        appliedCuts: usedPlan.chosenCuts,
        segmentCount: usedPlan.segmentCount,
        headTrimmedSec: usedPlan.headSec,
        tailTrimmedSec: usedPlan.tailSec,
        targetBitrateKbps: usedPlan.targetBitrateKbps,
      },
    };
  } catch (error) {
    try { unlinkSync(outputPath); } catch {}
    throw error;
  }
}
