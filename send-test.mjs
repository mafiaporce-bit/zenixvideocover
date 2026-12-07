// ZENIX VideoCover — Part 1 proof of concept
// Sends ONE WhatsApp video with a separately supplied custom JPEG thumbnail.
// The video file is uploaded byte-for-byte as it is: no re-encode, no cover inserted.
//
// Unofficial: uses Baileys (not a WhatsApp/Meta product). Use a secondary account.
// No bulk sending, no anti-ban tricks. One message per run, after you type SEND.

import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';
import crypto from 'node:crypto';
import readline from 'node:readline/promises';
import { execFile } from 'node:child_process';
import { promisify } from 'node:util';
import { Jimp } from 'jimp';
import webpDecode, { init as webpInit } from '@jsquash/webp/decode.js';
import pino from 'pino';
import qrcode from 'qrcode-terminal';
import makeWASocket, {
  useMultiFileAuthState,
  fetchLatestBaileysVersion,
  DisconnectReason,
  Browsers,
  prepareWAMessageMedia,
  generateWAMessageFromContent,
  jidNormalizedUser,
  getMediaKeys,
  MEDIA_PATH_MAP,
} from 'baileys';

const run = promisify(execFile);
const IS_ANDROID = process.platform === 'android'; // Termux on the phone
const AUTH_DIR = path.resolve('auth_session'); // stays on this computer only
const OUT_DIR = path.resolve('out');
const STATUS_NAMES = { 0: 'ERROR', 1: 'PENDING', 2: 'SENT (server got it)', 3: 'DELIVERED to phone', 4: 'READ', 5: 'PLAYED' };

// ---------- args ----------
function parseArgs(argv) {
  const a = { thumbWidth: 100, quality: 80, caption: '', hqPath: '/mms/thumbnail-video' };
  for (let i = 0; i < argv.length; i++) {
    const k = argv[i], v = argv[i + 1];
    switch (k) {
      case '--video': a.video = v; i++; break;
      case '--cover': a.cover = v; i++; break;
      case '--to': a.to = v; i++; break;
      case '--self': a.self = true; break;
      case '--caption': a.caption = v; i++; break;
      case '--thumb-width': a.thumbWidth = parseInt(v, 10); i++; break;
      case '--quality': a.quality = parseInt(v, 10); i++; break;
      case '--pair': a.pair = v; i++; break;
      case '--hq': a.hq = true; break;
      case '--hq-path': a.hqPath = v; i++; break;
      case '--cover-frame': a.coverFrame = true; break;
      case '--smart-ts': a.smartTs = parseInt(v, 10); i++; break;
      case '--dry-run': a.dryRun = true; break;
      case '--logout': a.logout = true; break;
      case '--help': case '-h': a.help = true; break;
      default: throw new Error(`Unknown option: ${k}`);
    }
  }
  return a;
}

const HELP = `
ZENIX VideoCover — Part 1 test

  node send-test.mjs --video my.mp4 --cover cover.jpg --self
  node send-test.mjs --video my.mp4 --cover cover.jpg --to 9715XXXXXXXX --caption "New offer"

Options
  --video <file>        MP4 (H.264 + AAC) to send, unchanged
  --cover <file>        JPG / PNG / WebP cover image
  --self                send to your own number (safest first test)
  --to <number>         recipient, country code + number, digits only
  --caption <text>      optional caption
  --thumb-width <px>    inline cover width (default 100; 320 showed a grey box on Android)
  --quality <1-100>     JPEG quality (default 80)
  --hq                  EXPERIMENT 1: also upload a sharp high-quality thumbnail
  --hq-path <path>      upload path for --hq (default /mms/thumbnail-video; alt /mms/image)
  --cover-frame         EXPERIMENT 2: hide the cover as frame 0, skipped by an MP4
                        edit list (re-encodes the video, so it is no longer byte-identical)
  --smart-ts <n>        EXPERIMENT: set the message's smartThumbnailTs field
  --pair <yournumber>   use an 8-character pairing code instead of the QR code
  --dry-run             check the video and make the thumbnail, but don't connect
  --logout              unlink this computer and delete the saved session
`;

// ---------- video analysis ----------
// Phone (Termux): uses the ffprobe from `pkg install ffmpeg`.
// Laptop: uses the bundled ffprobe-static, or ffprobe on PATH.
async function ffprobePath() {
  if (!IS_ANDROID) {
    try {
      const p = (await import('ffprobe-static')).default.path;
      if (p && fs.existsSync(p)) return p;
    } catch { /* fall through */ }
  }
  return 'ffprobe';
}

async function ffmpegPath() {
  if (!IS_ANDROID) {
    try {
      const p = (await import('@ffmpeg-installer/ffmpeg')).default.path;
      if (p && fs.existsSync(p)) return p;
    } catch { /* fall through */ }
  }
  return 'ffmpeg';
}

async function probeVideo(file) {
  const bin = await ffprobePath();
  const { stdout } = await run(bin, [
    '-v', 'error', '-print_format', 'json', '-show_format', '-show_streams', file,
  ]).catch((e) => {
    if (e.code === 'ENOENT') throw new Error(IS_ANDROID ? 'ffprobe not found. In Termux run: pkg install ffmpeg' : 'ffprobe not found. Run npm install again, or install FFmpeg.');
    throw new Error(`Could not read the video: ${e.stderr || e.message}`);
  });
  const j = JSON.parse(stdout);
  const v = j.streams.find(s => s.codec_type === 'video');
  const au = j.streams.find(s => s.codec_type === 'audio');
  if (!v) throw new Error('No video stream found in that file.');
  let w = v.width, h = v.height;
  const rot = Math.abs(parseInt(v.tags?.rotate ?? v.side_data_list?.find(d => d.rotation !== undefined)?.rotation ?? 0, 10));
  if (rot === 90 || rot === 270) [w, h] = [h, w]; // phone videos shot upright
  const [n, d] = (v.avg_frame_rate || v.r_frame_rate || '0/1').split('/').map(Number);
  return {
    container: j.format.format_name,
    videoCodec: v.codec_name,
    audioCodec: au?.codec_name ?? 'none',
    width: w, height: h,
    fps: d ? +(n / d).toFixed(2) : 0,
    fpsRational: d && n ? `${n}/${d}` : '30/1',
    seconds: Math.round(parseFloat(j.format.duration || v.duration || 0)),
    bytes: parseInt(j.format.size, 10),
  };
}

function sha256File(file) {
  return new Promise((resolve, reject) => {
    const h = crypto.createHash('sha256');
    fs.createReadStream(file).on('data', c => h.update(c)).on('end', () => resolve(h.digest())).on('error', reject);
  });
}

const mb = b => (b / 1024 / 1024).toFixed(2) + ' MB';
const kb = b => (b / 1024).toFixed(1) + ' KB';
const fmtTime = s => `${Math.floor(s / 60)}:${String(s % 60).padStart(2, '0')}`;

// ---------- thumbnail ----------
// Pure JavaScript (Jimp), so it works on the phone and the laptop alike.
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

// Crops the cover to the video's shape so the chat bubble isn't stretched.
async function makeThumbnail(coverFile, vw, vh, width, quality) {
  const height = Math.max(1, Math.round(width * vh / vw));
  const img = await loadImage(coverFile).catch(() => { throw new Error('Cover must be a JPG, PNG or WebP image.'); });
  img.cover({ w: width, h: height });
  // flatten transparency (PNG/WebP) onto black, like the app's dark theme
  const bg = new Jimp({ width, height, color: 0x000000ff });
  bg.composite(img, 0, 0);
  const buf = await bg.getBuffer('image/jpeg', { quality });
  return { buf, width, height };
}

// ---------- EXPERIMENT 2: hidden cover frame ----------
// Frame 0 = the cover. An MP4 edit list tells players to start 1 frame later,
// so playback should begin on the real video while thumbnail makers may grab frame 0.
async function buildCoverFrameVideo(videoFile, coverFile, info) {
  const bin = await ffmpegPath();
  const [n, d] = info.fpsRational.split('/').map(Number);
  const frame = (d / n).toFixed(6);
  const W = info.width - (info.width % 2), H = info.height - (info.height % 2);
  const step1 = path.join(OUT_DIR, 'cover-frame-step1.mp4');
  const final = path.join(OUT_DIR, 'cover-frame-video.mp4');
  const ff = (args) => run(bin, ['-hide_banner', '-loglevel', 'error', '-y', ...args], { maxBuffer: 64 * 1024 * 1024 })
    .catch((e) => {
      if (e.code === 'ENOENT') throw new Error(IS_ANDROID ? 'ffmpeg not found. In Termux run: pkg install ffmpeg' : 'ffmpeg not found. Run npm install again.');
      throw new Error(`ffmpeg failed: ${e.stderr || e.message}`);
    });
  console.log('  Building hidden-cover video (re-encoding, high quality)…');
  await ff([
    '-loop', '1', '-framerate', info.fpsRational, '-t', frame, '-i', coverFile,
    '-i', videoFile,
    '-filter_complex',
    `[0:v]scale=${W}:${H}:force_original_aspect_ratio=increase,crop=${W}:${H},setsar=1,format=yuv420p,fps=${info.fpsRational}[c];` +
    `[1:v]scale=${W}:${H},setsar=1,format=yuv420p,fps=${info.fpsRational}[v];[c][v]concat=n=2:v=1:a=0[out]`,
    '-map', '[out]', '-c:v', 'libx264', '-preset', 'medium', '-crf', '17', '-profile:v', 'high', '-pix_fmt', 'yuv420p',
    step1,
  ]);
  await ff([
    '-itsoffset', `-${frame}`, '-i', step1, '-i', videoFile,
    '-map', '0:v', '-map', '1:a?', '-c', 'copy', '-use_editlist', '1', '-movflags', '+faststart', final,
  ]);
  await fsp.rm(step1, { force: true });
  const head = (await fsp.readFile(final)).subarray(0, 512 * 1024);
  if (!head.includes(Buffer.from('elst'))) throw new Error('Edit list was not written; cover frame would flash. Not sending.');
  return final;
}

// ---------- EXPERIMENT 1: high-quality thumbnail ----------
// Encrypted with the video's own media key (HKDF "Video Thumbnail"), uploaded separately.
async function uploadHqThumbnail(sock, mediaKey, jpeg, hqPath) {
  const { cipherKey, iv, macKey } = await getMediaKeys(mediaKey, 'thumbnail-video');
  const aes = crypto.createCipheriv('aes-256-cbc', cipherKey, iv);
  const enc = Buffer.concat([aes.update(jpeg), aes.final()]);
  const mac = crypto.createHmac('sha256', macKey).update(iv).update(enc).digest().subarray(0, 10);
  const body = Buffer.concat([enc, mac]);
  const encSha = crypto.createHash('sha256').update(body).digest();
  const tmp = path.join(OUT_DIR, 'hq-thumb.enc');
  await fsp.writeFile(tmp, body);
  MEDIA_PATH_MAP['thumbnail-video'] = hqPath;
  try {
    const { directPath } = await sock.waUploadToServer(tmp, {
      mediaType: 'thumbnail-video', fileEncSha256B64: encSha.toString('base64'), timeoutMs: 60_000,
    });
    return {
      thumbnailDirectPath: directPath,
      thumbnailSha256: crypto.createHash('sha256').update(jpeg).digest(),
      thumbnailEncSha256: encSha,
    };
  } finally { await fsp.rm(tmp, { force: true }); }
}

// ---------- WhatsApp connection ----------
async function connect({ pair }) {
  const { state, saveCreds } = await useMultiFileAuthState(AUTH_DIR);
  const { version } = await fetchLatestBaileysVersion().catch(() => ({ version: undefined }));
  return new Promise((resolve, reject) => {
    const start = () => {
      const sock = makeWASocket({
        version,
        auth: state,
        browser: Browsers.windows('Chrome'),
        logger: pino({ level: 'silent' }),
        markOnlineOnConnect: false,
        syncFullHistory: false,
      });
      sock.ev.on('creds.update', saveCreds);
      let pairingAsked = false;
      sock.ev.on('connection.update', async (u) => {
        const { connection, lastDisconnect, qr } = u;
        if (qr) {
          if (pair && !sock.authState.creds.registered && !pairingAsked) {
            pairingAsked = true;
            const code = await sock.requestPairingCode(pair.replace(/\D/g, ''));
            console.log(`\nPairing code: ${code}\nOn the phone: WhatsApp > Linked devices > Link a device > Link with phone number instead.\n`);
          } else if (!pair && IS_ANDROID) {
            console.log('\nOn the phone you can\'t scan your own screen. Stop (Ctrl+C) and add:  --pair <secondary number>\n');
          } else if (!pair) {
            console.log('\nScan this with the SECONDARY WhatsApp account:\nWhatsApp > Settings > Linked devices > Link a device\n');
            qrcode.generate(qr, { small: true });
          }
        }
        if (connection === 'open') resolve(sock);
        if (connection === 'close') {
          const code = lastDisconnect?.error?.output?.statusCode;
          if (code === DisconnectReason.restartRequired) { console.log('Linked. Reconnecting…'); return start(); }
          if (code === DisconnectReason.loggedOut) return reject(new Error('This computer was unlinked. Run with --logout, then link again.'));
          reject(new Error(`Connection closed (${code ?? 'unknown'}): ${lastDisconnect?.error?.message ?? ''}`));
        }
      });
    };
    start();
  });
}

// ---------- main ----------
async function main() {
  const args = parseArgs(process.argv.slice(2));
  if (args.help) return console.log(HELP);

  if (args.logout) {
    if (fs.existsSync(path.join(AUTH_DIR, 'creds.json'))) {
      try { const sock = await connect({}); await sock.logout(); } catch { /* still delete below */ }
    }
    await fsp.rm(AUTH_DIR, { recursive: true, force: true });
    console.log('Unlinked and deleted the saved session (auth_session folder). Check Linked devices on the phone too.');
    process.exit(0);
  }

  if (!args.video || !args.cover) { console.log(HELP); throw new Error('Need --video and --cover.'); }
  if (!args.dryRun && !args.self && !args.to) throw new Error('Choose a recipient: --self or --to <number>.');
  for (const f of [args.video, args.cover]) if (!fs.existsSync(f)) throw new Error(`File not found: ${f}`);

  await fsp.mkdir(OUT_DIR, { recursive: true });

  // 1. Video check
  const info = await probeVideo(args.video);
  console.log('\n── Video ─────────────────────────────');
  console.log(`  ${info.width}×${info.height}  ${info.fps} fps  ${fmtTime(info.seconds)}  ${mb(info.bytes)}`);
  console.log(`  video: ${info.videoCodec}   audio: ${info.audioCodec}   container: ${info.container}`);
  if (info.videoCodec !== 'h264') console.log('  ⚠ Not H.264. Some phones may not play it. Part 1 sends it unchanged anyway.');
  if (!['aac', 'none'].includes(info.audioCodec)) console.log('  ⚠ Audio is not AAC.');
  if (info.bytes > 100 * 1024 * 1024) console.log('  ⚠ Over 100 MB. WhatsApp may refuse large videos; try a shorter clip for the test.');
  const originalHash = await sha256File(args.video);
  console.log(`  SHA-256: ${originalHash.toString('hex')}`);

  // 2. Thumbnail
  const thumb = await makeThumbnail(args.cover, info.width, info.height, args.thumbWidth, args.quality);
  const thumbPath = path.join(OUT_DIR, 'thumb-sent.jpg');
  await fsp.writeFile(thumbPath, thumb.buf);
  console.log('\n── Cover thumbnail ───────────────────');
  console.log(`  ${thumb.width}×${thumb.height} JPEG, ${kb(thumb.buf.length)}  →  saved to ${thumbPath}`);
  if (thumb.buf.length > 64 * 1024) console.log('  ⚠ Over 64 KB. WhatsApp may drop large inline thumbnails; lower --thumb-width or --quality if it fails.');

  let hqJpeg = null;
  if (args.hq) {
    const hq = await makeThumbnail(args.cover, info.width, info.height, Math.min(720, info.width), 85);
    hqJpeg = hq.buf;
    await fsp.writeFile(path.join(OUT_DIR, 'thumb-hq.jpg'), hqJpeg);
    console.log(`  HQ thumbnail: ${hq.width}×${hq.height}, ${kb(hqJpeg.length)}  →  out/thumb-hq.jpg   [EXPERIMENT 1]`);
  }

  let sendFile = args.video;
  if (args.coverFrame) {
    console.log('\n── Hidden cover frame [EXPERIMENT 2] ─');
    console.log('  ⚠ The video is re-encoded (CRF 17, high quality). It will NOT be byte-identical to the original.');
    sendFile = await buildCoverFrameVideo(args.video, args.cover, info);
    const st = await fsp.stat(sendFile);
    console.log(`  Built ${sendFile} (${mb(st.size)}), edit list present ✓`);
    console.log('  Tip: open it in a video player. It should start on the real video, not the cover.');
  }
  const sendHash = sendFile === args.video ? originalHash : await sha256File(sendFile);

  if (args.dryRun) { console.log('\nDry run done. Nothing was sent and WhatsApp was not contacted.'); return; }

  // 3. Connect
  console.log('\n── WhatsApp ──────────────────────────');
  console.log('  Baileys is UNOFFICIAL. The linked account may be restricted. Use a secondary number.');
  const sock = await connect({ pair: args.pair });
  const me = jidNormalizedUser(sock.user.id);
  console.log(`  Connected as ${me.split('@')[0]}`);

  let jid;
  if (args.self) jid = me;
  else {
    const num = args.to.replace(/\D/g, '');
    const [res] = await sock.onWhatsApp(num);
    if (!res?.exists) throw new Error(`${num} is not on WhatsApp.`);
    jid = res.jid;
  }

  // 4. Confirm
  console.log('\n── Ready to send ─────────────────────');
  console.log(`  To:       ${jid.split('@')[0]}${args.self ? ' (yourself)' : ''}`);
  console.log(`  Video:    ${path.basename(sendFile)} ${sendFile === args.video ? `(unchanged, ${mb(info.bytes)})` : '(hidden-cover version, re-encoded)'}`);
  const modes = ['inline thumbnail', args.hq && 'HQ thumbnail', args.coverFrame && 'hidden cover frame', Number.isFinite(args.smartTs) && `smartThumbnailTs=${args.smartTs}`].filter(Boolean);
  console.log(`  Tests:    ${modes.join(' + ')}`);
  console.log(`  Cover:    ${path.basename(args.cover)} → ${thumb.width}×${thumb.height}`);
  console.log(`  Caption:  ${args.caption || '(none)'}`);
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout });
  const answer = (await rl.question('\nType SEND to send this one message: ')).trim();
  rl.close();
  if (answer !== 'SEND') { console.log('Cancelled. Nothing sent.'); process.exit(0); }

  // 5. Upload video + attach our own thumbnail (Baileys skips auto-thumbnail when jpegThumbnail is given)
  console.log('  Uploading video…');
  const media = await prepareWAMessageMedia(
    {
      video: { url: path.resolve(sendFile) },
      jpegThumbnail: thumb.buf.toString('base64'),
      caption: args.caption || undefined,
      mimetype: 'video/mp4',
      width: info.width,
      height: info.height,
      seconds: info.seconds,
    },
    { upload: sock.waUploadToServer, mediaUploadTimeoutMs: 10 * 60 * 1000 },
  );
  if (hqJpeg) {
    console.log('  Uploading HQ thumbnail…');
    try {
      Object.assign(media.videoMessage, await uploadHqThumbnail(sock, Buffer.from(media.videoMessage.mediaKey), hqJpeg, args.hqPath));
      console.log('  HQ thumbnail uploaded ✓');
    } catch (e) {
      throw new Error(`HQ thumbnail upload refused (${e.message}). Nothing sent. Try adding:  --hq-path /mms/image`);
    }
  }
  if (Number.isFinite(args.smartTs)) media.videoMessage.smartThumbnailTs = args.smartTs;
  const msg = generateWAMessageFromContent(jid, media, { userJid: sock.user.id });
  const vm = msg.message.videoMessage;

  // 6. Self-checks on the exact message that will be sent
  const sentThumb = Buffer.from(vm.jpegThumbnail);
  const thumbOk = sentThumb.equals(thumb.buf);
  const videoOk = Buffer.from(vm.fileSha256).equals(sendHash);
  console.log(`  Thumbnail in message = your cover: ${thumbOk ? 'YES' : 'NO'}`);
  console.log(`  Video in message = ${sendFile === args.video ? 'original file' : 'hidden-cover file'} (SHA-256): ${videoOk ? 'YES' : 'NO'}`);
  if (hqJpeg) console.log(`  HQ thumbnail attached: ${vm.thumbnailDirectPath ? 'YES' : 'NO'}`);

  await sock.relayMessage(jid, msg.message, { messageId: msg.key.id });
  console.log(`  Sent. Message ID ${msg.key.id}`);

  const log = {
    time: new Date().toISOString(), to: jid, messageId: msg.key.id,
    video: { file: path.basename(args.video), ...info, sha256: originalHash.toString('hex') },
    thumbnail: { width: thumb.width, height: thumb.height, bytes: thumb.buf.length, quality: args.quality },
    tests: modes, sentFile: path.basename(sendFile), sentSha256: sendHash.toString('hex'), hqPath: args.hq ? args.hqPath : undefined,
    checks: { thumbnailMatches: thumbOk, videoMatchesSentFile: videoOk, originalUnchanged: sendFile === args.video }, statuses: [],
  };

  // 7. Watch delivery status for 60 s
  console.log('\n  Waiting 60 s for delivery status (an API result is NOT proof — check the phone)…');
  sock.ev.on('messages.update', (ups) => {
    for (const u of ups) if (u.key.id === msg.key.id && u.update.status !== undefined) {
      const s = STATUS_NAMES[u.update.status] ?? u.update.status;
      log.statuses.push({ at: new Date().toISOString(), status: s });
      console.log(`  • ${s}`);
    }
  });
  await new Promise(r => setTimeout(r, 60_000));

  const logPath = path.join(OUT_DIR, `send-${Date.now()}.json`);
  await fsp.writeFile(logPath, JSON.stringify(log, null, 2));
  console.log(`\n  Log saved: ${logPath}`);
  console.log('  Now do the checks in TEST-CHECKLIST.md on the recipient phone.');
  sock.end(undefined);
  process.exit(0);
}

main().catch((e) => { console.error(`\n✖ ${e.message}`); process.exit(1); });
