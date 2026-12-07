// ZENIX VideoCover — video analysis, cover thumbnail and hidden-cover build.
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import { execFile, spawn } from 'node:child_process';
import { promisify } from 'node:util';
import { Jimp } from 'jimp';
import webpDecode, { init as webpInit } from '@jsquash/webp/decode.js';

const run = promisify(execFile);
export const IS_ANDROID = process.platform === 'android'; // Termux

async function bundled(pkg, fallback) {
  if (!IS_ANDROID) {
    try {
      const p = (await import(pkg)).default.path;
      if (p && fs.existsSync(p)) return p;
    } catch { /* fall through to PATH */ }
  }
  return fallback;
}
export const ffprobePath = () => bundled('ffprobe-static', 'ffprobe');
export const ffmpegPath = () => bundled('@ffmpeg-installer/ffmpeg', 'ffmpeg');

const missing = (tool) => new Error(IS_ANDROID
  ? `${tool} not found. In Termux run: pkg install ffmpeg`
  : `${tool} not found. Run "npm install" again in the app folder.`);

export async function probeVideo(file) {
  const bin = await ffprobePath();
  const { stdout } = await run(bin, ['-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file])
    .catch((e) => { throw e.code === 'ENOENT' ? missing('ffprobe') : new Error('That file is not a readable video.'); });
  const j = JSON.parse(stdout);
  const v = (j.streams || []).find((s) => s.codec_type === 'video' && s.disposition?.attached_pic !== 1);
  const au = (j.streams || []).find((s) => s.codec_type === 'audio');
  if (!v) throw new Error('That file has no video in it.');
  let w = v.width, h = v.height;
  const rot = Math.abs(parseInt(v.tags?.rotate ?? v.side_data_list?.find((d) => d.rotation !== undefined)?.rotation ?? 0, 10));
  if (rot === 90 || rot === 270) [w, h] = [h, w];
  let [n, d] = (v.avg_frame_rate || v.r_frame_rate || '0/1').split('/').map(Number);
  if (!n || !d || n / d > 120) [n, d] = (v.r_frame_rate || '30/1').split('/').map(Number);
  if (!n || !d || n / d > 120) [n, d] = [30, 1];
  const warnings = [];
  if (v.codec_name !== 'h264') warnings.push(`Video is ${v.codec_name}, not H.264.`);
  if (au && au.codec_name !== 'aac') warnings.push(`Audio is ${au.codec_name}, not AAC. It will be converted to AAC.`);
  if (/10le|10be|12le/.test(v.pix_fmt || '')) warnings.push('This looks like an HDR / 10-bit video. Colours may shift slightly when it is prepared.');
  return {
    container: (j.format.format_name || '').split(',')[0],
    videoCodec: v.codec_name,
    audioCodec: au?.codec_name ?? null,
    width: w, height: h,
    fps: +(n / d).toFixed(2),
    fpsRational: `${n}/${d}`,
    seconds: +parseFloat(j.format.duration || v.duration || 0).toFixed(2),
    bytes: parseInt(j.format.size, 10) || (await fsp.stat(file)).size,
    warnings,
  };
}

export function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', (c) => h.update(c)).on('end', () => resolve(h.digest('hex'))).on('error', reject);
  });
}

// ---------- images ----------
let webpReady = false;
async function loadImage(file) {
  const bytes = await fsp.readFile(file);
  const isWebp = bytes.length > 12 && bytes.toString('ascii', 0, 4) === 'RIFF' && bytes.toString('ascii', 8, 12) === 'WEBP';
  if (!isWebp) return Jimp.read(bytes);
  if (!webpReady) {
    const wasmUrl = new URL('./codec/dec/webp_dec.wasm', import.meta.resolve('@jsquash/webp/decode.js'));
    await webpInit(await WebAssembly.compile(await fsp.readFile(wasmUrl)));
    webpReady = true;
  }
  const d = await webpDecode(bytes);
  return Jimp.fromBitmap({ width: d.width, height: d.height, data: Buffer.from(d.data.buffer) });
}

/**
 * Makes sure the saved cover is a real JPEG. JPEGs are kept as they are;
 * PNG and WebP are converted (transparent areas become black).
 */
export async function normalizeCover(src, dest) {
  const img = await loadImage(src).catch(() => { throw new Error('The cover must be a JPG, PNG or WebP image.'); });
  const { width, height } = img.bitmap;
  const head = Buffer.alloc(3);
  const fh = await fsp.open(src, 'r'); await fh.read(head, 0, 3, 0); await fh.close();
  if (head[0] === 0xff && head[1] === 0xd8 && head[2] === 0xff) {
    await fsp.copyFile(src, dest);
  } else {
    const bg = new Jimp({ width, height, color: 0x000000ff });
    bg.composite(img, 0, 0);
    await fsp.writeFile(dest, await bg.getBuffer('image/jpeg', { quality: 92 }));
  }
  return { width, height, bytes: (await fsp.stat(dest)).size };
}

/**
 * The small inline thumbnail WhatsApp shows before the video downloads.
 * Real-phone result (7 Dec 2026): 100 px shows, 320 px is rejected (grey box). So the longest side is 100.
 */
export async function makeInlineThumb(coverFile, vw, vh, maxSide = 100, quality = 80) {
  const k = maxSide / Math.max(vw, vh);
  const w = Math.max(2, Math.round(vw * k)), h = Math.max(2, Math.round(vh * k));
  const img = await loadImage(coverFile);
  img.cover({ w, h });
  const bg = new Jimp({ width: w, height: h, color: 0x000000ff });
  bg.composite(img, 0, 0);
  return bg.getBuffer('image/jpeg', { quality });
}

// ---------- hidden-cover build ----------
const SHORT_SIDE = { original: null, 2160: 2160, 1080: 1080, 720: 720 };

/** Output size for a quality choice. Never upscales. */
export function targetSize(info, quality) {
  const target = SHORT_SIDE[quality] ?? null;
  const short = Math.min(info.width, info.height);
  const k = target && target < short ? target / short : 1;
  const even = (x) => Math.max(2, Math.round((x * k) / 2) * 2);
  return { width: even(info.width), height: even(info.height), scaled: k !== 1 };
}

function ffmpegRun(bin, args, { onTime } = {}) {
  return new Promise((resolve, reject) => {
    const p = spawn(bin, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { windowsHide: true });
    let err = '';
    p.stderr.on('data', (d) => { err = (err + d).slice(-4000); });
    p.stdout.on('data', (d) => {
      const m = /out_time=(\d+):(\d+):(\d+\.?\d*)/.exec(String(d));
      if (m && onTime) onTime(+m[1] * 3600 + +m[2] * 60 + +m[3]);
    });
    p.on('error', (e) => reject(e.code === 'ENOENT' ? missing('ffmpeg') : e));
    p.on('close', (code) => (code === 0 ? resolve() : reject(new Error(`Video processing failed: ${err.trim().split('\n').pop() || 'unknown error'}`))));
  });
}

async function meanDiff(fileA, fileB) {
  const [a, b] = await Promise.all([Jimp.read(fileA), Jimp.read(fileB)]);
  a.resize({ w: 48, h: 48 }); b.resize({ w: 48, h: 48 });
  const da = a.bitmap.data, db = b.bitmap.data;
  let sum = 0, n = 0;
  for (let i = 0; i < da.length; i += 4) { sum += Math.abs(da[i] - db[i]) + Math.abs(da[i + 1] - db[i + 1]) + Math.abs(da[i + 2] - db[i + 2]); n += 3; }
  return sum / n;
}

/**
 * Builds a copy of the video whose frame 0 is the cover, with an MP4 edit list
 * that makes players start one frame later. Android WhatsApp builds its
 * thumbnail from frame 0; playback starts on the real footage.
 * The original file is never modified.
 */
export async function buildCoverVideo({ video, cover, info, outFile, quality = 'original', compress = false, onProgress }) {
  const bin = await ffmpegPath();
  const { width: W, height: H, scaled } = targetSize(info, quality);
  const [n, d] = info.fpsRational.split('/').map(Number);
  const frame = (d / n).toFixed(6);
  const dir = path.dirname(outFile);
  const step1 = path.join(dir, 'build-step1.mp4');
  const crf = compress ? 23 : 17;
  const reAudio = compress || (info.audioCodec && info.audioCodec !== 'aac');

  await ffmpegRun(bin, [
    '-loop', '1', '-framerate', info.fpsRational, '-t', '1', '-i', cover,
    '-i', video,
    '-filter_complex',
    `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,format=yuv420p,fps=${info.fpsRational},trim=end_frame=1,setpts=PTS-STARTPTS[c];` +
    `[1:v]scale=${W}:${H}:flags=lanczos,setsar=1,format=yuv420p,fps=${info.fpsRational}[v];[c][v]concat=n=2:v=1:a=0[out]`,
    '-map', '[out]', '-c:v', 'libx264', '-preset', 'medium', '-crf', String(crf), '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    '-progress', 'pipe:1', '-nostats', step1,
  ], { onTime: (t) => onProgress?.(Math.min(95, Math.round((t / Math.max(info.seconds, 0.1)) * 95))) });

  await ffmpegRun(bin, [
    '-itsoffset', `-${frame}`, '-i', step1, '-i', video,
    '-map', '0:v', '-map', '1:a?', '-c:v', 'copy',
    ...(reAudio ? ['-c:a', 'aac', '-b:a', '128k'] : ['-c:a', 'copy']),
    '-use_editlist', '1', '-movflags', '+faststart', outFile,
  ]);
  await fsp.rm(step1, { force: true });
  onProgress?.(97);

  // Self-check on the finished file.
  const head = Buffer.alloc(1024 * 1024);
  const fh = await fsp.open(outFile, 'r');
  const { bytesRead } = await fh.read(head, 0, head.length, 0);
  await fh.close();
  const hasEditList = head.subarray(0, bytesRead).includes(Buffer.from('elst'));

  const png = (name) => path.join(dir, `check-${name}.png`);
  const grab = (src, out, pre = []) => ffmpegRun(bin, [...pre, '-i', src, '-frames:v', '1', out]);
  await grab(outFile, png('played'));
  await grab(outFile, png('hidden'), ['-ignore_editlist', '1']);
  await grab(video, png('orig'));
  const playedVsOriginal = await meanDiff(png('played'), png('orig'));
  const hiddenVsCover = await meanDiff(png('hidden'), cover);
  await Promise.all(['played', 'hidden', 'orig'].map((x) => fsp.rm(png(x), { force: true })));

  const checks = {
    editList: hasEditList,
    startsOnFootage: playedVsOriginal < 14,
    coverIsFrame0: hiddenVsCover < 14,
    playedVsOriginal: +playedVsOriginal.toFixed(2),
    hiddenVsCover: +hiddenVsCover.toFixed(2),
  };
  if (!checks.editList || !checks.startsOnFootage) {
    await fsp.rm(outFile, { force: true });
    throw new Error('The prepared video failed its check (the cover would show during playback), so it was discarded. Try "Original" quality, or another video.');
  }
  const st = await fsp.stat(outFile);
  onProgress?.(100);
  return {
    file: path.basename(outFile), bytes: st.size, sha256: await sha256File(outFile),
    width: W, height: H, scaled, crf, audio: !info.audioCodec ? 'none' : reAudio ? 'converted to AAC' : 'copied unchanged', checks,
  };
}
