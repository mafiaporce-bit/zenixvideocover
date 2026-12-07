// ZENIX VideoCover — local app server.
// Runs on your own computer. Nothing is uploaded anywhere except the video you send, to WhatsApp.
// Baileys is UNOFFICIAL: the linked account may be restricted. Use a secondary number.
// One message to one chat per send, always after a confirmation. No bulk sending.

import http from 'node:http';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import crypto from 'node:crypto';
import { fileURLToPath } from 'node:url';
import { spawn, execFile } from 'node:child_process';
import { probeVideo, sha256File, makeInlineThumb, buildCoverVideo, targetSize, normalizeCover, ffmpegPath } from './lib/media.mjs';
import { WhatsApp } from './lib/wa.mjs';

const VERSION = '0.5.1';
const APP = process.env.ZVC_APP === 'android' ? 'android' : 'pc'; // 'android' = running inside the APK
const ROOT = path.dirname(fileURLToPath(import.meta.url));
const DATA = process.env.ZVC_DATA || path.join(ROOT, 'data');
const PROJECTS = path.join(DATA, 'projects');
const TMP = path.join(DATA, 'tmp');
const HISTORY_FILE = path.join(DATA, 'history.json');
const AUTH = process.env.ZVC_AUTH || path.join(ROOT, 'auth_session');
const PORT = Number(process.env.PORT) || 3210;
const LAN = process.argv.includes('--lan');
const MAX_VIDEO = 2 * 1024 ** 3;
const MAX_COVER = 25 * 1024 ** 2;
const WARN_SEND_BYTES = 100 * 1024 ** 2;

await fsp.mkdir(PROJECTS, { recursive: true });
await fsp.rm(TMP, { recursive: true, force: true });
await fsp.mkdir(TMP, { recursive: true });

// ---------- state ----------
const projects = new Map();
let history = [];
let building = null; // project id
let sending = false;

const pdir = (id) => path.join(PROJECTS, id);
const saveProject = (p) => fsp.writeFile(path.join(pdir(p.id), 'project.json'), JSON.stringify(p, null, 2)).catch(() => {});
const saveHistory = () => fsp.writeFile(HISTORY_FILE, JSON.stringify(history.slice(0, 200), null, 2)).catch(() => {});
const buildKey = (p) => [p.cover?.updatedAt ?? 0, p.settings.mode, p.settings.mode === 'universal' ? (p.settings.flash || 'micro') : '', p.settings.quality, p.settings.compress ? 1 : 0].join('|');

for (const id of await fsp.readdir(PROJECTS)) {
  try {
    const p = JSON.parse(await fsp.readFile(path.join(pdir(id), 'project.json'), 'utf8'));
    if (p.build?.status === 'building') p.build = null; // interrupted by a restart
    projects.set(p.id, p);
  } catch { /* skip broken folder */ }
}
try {
  history = JSON.parse(await fsp.readFile(HISTORY_FILE, 'utf8'));
  for (const h of history) if (h.status === 'sending') { h.status = 'error'; h.error = 'The app was closed before this finished sending.'; }
} catch { history = []; }

const wa = new WhatsApp(AUTH);
const RANK = { sending: 0, sent: 1, delivered: 2, read: 3, played: 4 };
const WA_STATUS = { 0: 'error', 1: 'sent', 2: 'sent', 3: 'delivered', 4: 'read', 5: 'played' };
wa.on('msg-status', ({ id, status }) => {
  const h = history.find((x) => x.messageId === id);
  const s = WA_STATUS[status];
  if (!h || !s) return;
  if (s === 'error') { if (h.status === 'sending') { h.status = 'error'; h.error = 'WhatsApp reported an error for this message.'; } }
  else if ((RANK[s] ?? 0) > (RANK[h.status] ?? -1) && h.status !== 'error') h.status = s;
  h.statuses.push({ at: Date.now(), status: s });
  saveHistory();
});
if (wa.hasSession()) wa.start().catch(() => {});

// ---------- security ----------
const PIN = String(crypto.randomInt(100000, 1000000));
const sessions = new Set();
let pinFails = 0, pinLockedUntil = 0;
const lanIPs = () => Object.values(os.networkInterfaces()).flat().filter((i) => i && i.family === 'IPv4' && !i.internal).map((i) => i.address);
const isLoopback = (req) => ['127.0.0.1', '::1', '::ffff:127.0.0.1'].includes(req.socket.remoteAddress);
const cookie = (req, name) => (req.headers.cookie || '').split(';').map((c) => c.trim().split('=')).find(([k]) => k === name)?.[1];
const authed = (req) => isLoopback(req) || (LAN && sessions.has(cookie(req, 'zvc')));
const hostAllowed = (req) => {
  const host = (req.headers.host || '').toLowerCase();
  const ok = new Set([`localhost:${PORT}`, `127.0.0.1:${PORT}`, `[::1]:${PORT}`, ...(LAN ? lanIPs().map((ip) => `${ip}:${PORT}`) : [])]);
  return ok.has(host);
};

// ---------- http helpers ----------
class HttpError extends Error { constructor(code, message) { super(message); this.code = code; } }
const json = (res, code, obj) => {
  res.writeHead(code, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' });
  res.end(JSON.stringify(obj));
};
const readJson = (req, limit = 256 * 1024) => new Promise((resolve, reject) => {
  let size = 0; const chunks = [];
  req.on('data', (c) => { size += c.length; if (size > limit) { reject(new HttpError(413, 'Request too large.')); req.destroy(); } else chunks.push(c); });
  req.on('end', () => { try { resolve(chunks.length ? JSON.parse(Buffer.concat(chunks).toString('utf8')) : {}); } catch { reject(new HttpError(400, 'Bad request.')); } });
  req.on('error', reject);
});
const receiveFile = (req, dest, limit) => new Promise((resolve, reject) => {
  let size = 0; let failed = false;
  const out = fs.createWriteStream(dest);
  const fail = (e) => { if (failed) return; failed = true; out.destroy(); fsp.rm(dest, { force: true }).finally(() => reject(e)); };
  req.on('data', (c) => { size += c.length; if (size > limit) { fail(new HttpError(413, 'That file is too large.')); req.destroy(); } });
  req.on('error', fail); req.on('aborted', () => fail(new HttpError(400, 'Upload was interrupted.')));
  out.on('error', fail);
  out.on('finish', () => { if (!failed) (size ? resolve(size) : fail(new HttpError(400, 'The file was empty.'))); });
  req.pipe(out);
});
function sendFile(req, res, file, type) {
  let st;
  try { st = fs.statSync(file); } catch { throw new HttpError(404, 'File not found.'); }
  const range = /^bytes=(\d*)-(\d*)$/.exec(req.headers.range || '');
  const head = { 'content-type': type, 'accept-ranges': 'bytes', 'cache-control': 'no-store' };
  if (range && (range[1] || range[2])) {
    let start = range[1] ? parseInt(range[1], 10) : st.size - parseInt(range[2], 10);
    let end = range[1] && range[2] ? parseInt(range[2], 10) : st.size - 1;
    start = Math.max(0, start); end = Math.min(end, st.size - 1);
    if (start > end) { res.writeHead(416, { 'content-range': `bytes */${st.size}` }); return res.end(); }
    res.writeHead(206, { ...head, 'content-range': `bytes ${start}-${end}/${st.size}`, 'content-length': end - start + 1 });
    return fs.createReadStream(file, { start, end }).pipe(res);
  }
  res.writeHead(200, { ...head, 'content-length': st.size });
  fs.createReadStream(file).pipe(res);
}

// ---------- views ----------
function projectView(p) {
  const size = targetSize(p.video, p.settings.quality);
  return {
    id: p.id, name: p.name, createdAt: p.createdAt, updatedAt: p.updatedAt,
    video: p.video, cover: p.cover, settings: p.settings, caption: p.caption || '',
    target: size,
    build: p.build ? { ...p.build, current: p.build.key === buildKey(p) } : null,
  };
}
const stateView = () => ({
  version: VERSION,
  app: APP,
  wa: wa.state,
  busy: { building, sending },
  projects: [...projects.values()].sort((a, b) => b.updatedAt - a.updatedAt).map(projectView),
  history: history.slice(0, 60),
  lan: { enabled: LAN, urls: LAN ? lanIPs().map((ip) => `http://${ip}:${PORT}`) : [] },
  warnSendBytes: WARN_SEND_BYTES,
});
const getProject = (id) => {
  if (!/^[a-f0-9]{12}$/.test(id) || !projects.has(id)) throw new HttpError(404, 'That project no longer exists.');
  return projects.get(id);
};

// ---------- actions ----------
async function createProject(req, url) {
  const id = crypto.randomBytes(6).toString('hex');
  const tmp = path.join(TMP, `${id}.upload`);
  const rawName = decodeURIComponent(url.searchParams.get('name') || 'video.mp4');
  const name = path.basename(rawName).replace(/[^\p{L}\p{N} ._()-]/gu, '').slice(0, 80) || 'video.mp4';
  await receiveFile(req, tmp, MAX_VIDEO);
  let info;
  try { info = await probeVideo(tmp); } catch (e) { await fsp.rm(tmp, { force: true }); throw new HttpError(400, e.message); }
  await fsp.mkdir(pdir(id), { recursive: true });
  await fsp.rename(tmp, path.join(pdir(id), 'original.mp4'));
  const now = Date.now();
  const p = {
    id, name, createdAt: now, updatedAt: now,
    video: { ...info, sha256: await sha256File(path.join(pdir(id), 'original.mp4')) },
    cover: null, settings: { mode: 'lasting', quality: 'original', compress: false }, caption: '', build: null,
  };
  projects.set(id, p); await saveProject(p);
  return projectView(p);
}

async function saveCover(req, p) {
  const tmp = path.join(TMP, `${p.id}.cover`);
  await receiveFile(req, tmp, MAX_COVER);
  let meta;
  try { meta = await normalizeCover(tmp, path.join(pdir(p.id), 'cover.jpg')); }
  catch (e) { throw new HttpError(400, e.message); }
  finally { await fsp.rm(tmp, { force: true }); }
  p.cover = { updatedAt: Date.now(), ...meta };
  p.updatedAt = Date.now(); await saveProject(p);
  return projectView(p);
}

function startBuild(p) {
  if (!p.cover) throw new HttpError(400, 'Add a cover first.');
  if (p.settings.mode === 'untouched') throw new HttpError(400, 'Untouched original needs no preparing.');
  if (building) throw new HttpError(409, 'Another video is being prepared. Wait for it to finish.');
  const key = buildKey(p);
  building = p.id;
  p.build = { status: 'building', percent: 0, key };
  (async () => {
    try {
      const r = await buildCoverVideo({
        video: path.join(pdir(p.id), 'original.mp4'), cover: path.join(pdir(p.id), 'cover.jpg'), info: p.video,
        outFile: path.join(pdir(p.id), 'prepared.mp4'), mode: p.settings.mode, flash: p.settings.flash || 'micro', quality: p.settings.quality, compress: p.settings.compress,
        onProgress: (pct) => { if (p.build?.status === 'building') p.build.percent = pct; },
      });
      p.build = { status: 'ready', key, builtAt: Date.now(), ...r };
    } catch (e) {
      p.build = { status: 'error', key, error: e.message };
    } finally {
      building = null; p.updatedAt = Date.now(); saveProject(p);
    }
  })();
}

function startSend(p, body) {
  if (body.confirm !== true) throw new HttpError(400, 'Confirm the message before sending.');
  if (sending) throw new HttpError(409, 'A message is still being sent. Wait for it to finish.');
  if (wa.state.status !== 'connected') throw new HttpError(409, 'WhatsApp is not connected.');
  if (!p.cover) throw new HttpError(400, 'Add a cover first.');
  const self = body.self === true;
  let to = null;
  if (!self) {
    if (typeof body.to !== 'string' || /[,;\n]/.test(body.to)) throw new HttpError(400, 'Enter one phone number. This app sends to one chat at a time.');
    to = body.to.replace(/[\s+()-]/g, '');
    if (!/^\d{8,15}$/.test(to)) throw new HttpError(400, 'Enter the number with its country code, digits only. Example: 971501234567');
  }
  const lasting = p.settings.mode !== 'untouched'; // a prepared copy is sent
  if (lasting && !(p.build?.status === 'ready' && p.build.key === buildKey(p))) throw new HttpError(409, 'Prepare the video first.');
  const caption = String(body.caption ?? '').slice(0, 1024);
  const file = path.join(pdir(p.id), lasting ? 'prepared.mp4' : 'original.mp4');
  const meta = lasting ? { sha256: p.build.sha256, width: p.build.width, height: p.build.height, bytes: p.build.bytes }
    : { sha256: p.video.sha256, width: p.video.width, height: p.video.height, bytes: p.video.bytes };

  const entry = {
    id: crypto.randomBytes(6).toString('hex'), messageId: null, projectId: p.id, projectName: p.name,
    to: self ? wa.state.me : to, self, caption, mode: p.settings.mode, flash: p.settings.mode === 'universal' ? (p.settings.flash || 'micro') : null, quality: lasting ? p.settings.quality : 'untouched',
    bytes: meta.bytes, at: Date.now(), status: 'sending', error: null, statuses: [], thumb: null, checks: null,
  };
  history.unshift(entry); sending = true; p.caption = caption; saveProject(p);

  (async () => {
    try {
      const thumb = await makeInlineThumb(path.join(pdir(p.id), 'cover.jpg'), meta.width, meta.height);
      entry.thumb = `data:image/jpeg;base64,${thumb.toString('base64')}`;
      const r = await wa.send({ to, self, file, sha256: meta.sha256, thumb, caption, width: meta.width, height: meta.height, seconds: p.video.seconds });
      entry.messageId = r.messageId; entry.checks = r.checks;
      if (entry.status === 'sending') entry.status = 'sent';
    } catch (e) {
      entry.status = 'error'; entry.error = e.message || 'Sending failed.';
    } finally {
      sending = false; saveHistory();
    }
  })();
  return entry;
}

// ---------- diagnostics (for support screenshots) ----------
async function diagnostics() {
  const bin = await ffmpegPath().catch((e) => `error: ${e.message}`);
  const ffmpeg = await new Promise((resolve) => {
    execFile(bin, ['-version'], { timeout: 10000 }, (e, stdout, stderr) => resolve(e ? `FAILED: code=${e.code ?? 'none'} signal=${e.signal ?? 'none'} ${String(stderr || '').trim().slice(-160)}`.slice(0, 300) : String(stdout || stderr).split('\n')[0].slice(0, 120)));
  });
  let writable = 'yes';
  try { const f = path.join(TMP, 'write-test'); await fsp.writeFile(f, 'x'); await fsp.rm(f); } catch (e) { writable = `NO: ${e.message}`; }
  return {
    version: VERSION, app: APP, node: process.version, platform: `${process.platform} ${process.arch}`,
    webAssembly: typeof WebAssembly === 'object' ? 'yes' : 'NO', ffmpegPath: bin, ffmpeg,
    dataFolderWritable: writable, tempFolder: os.tmpdir(),
    whatsapp: wa.state.status, whatsappError: wa.state.error, savedLogin: wa.state.hasSession ? 'yes' : 'no',
    projects: projects.size, memoryMB: Math.round(process.memoryUsage().rss / 1048576), upMinutes: Math.round(process.uptime() / 60),
  };
}

// ---------- router ----------
const INDEX = path.join(ROOT, 'public', 'index.html');

async function handle(req, res) {
  const url = new URL(req.url, 'http://x');
  const route = `${req.method} ${url.pathname}`;
  if (!hostAllowed(req)) throw new HttpError(403, 'Open this app with the address shown in its window.');

  if (route === 'GET /' || route === 'GET /index.html') {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store', 'x-content-type-options': 'nosniff', 'referrer-policy': 'no-referrer' });
    return fs.createReadStream(INDEX).pipe(res);
  }
  if (route === 'GET /boot.png') { // lets the Android launcher see that the engine is up
    const png = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=', 'base64');
    res.writeHead(200, { 'content-type': 'image/png', 'content-length': png.length, 'cache-control': 'no-store' });
    return res.end(png);
  }
  if (!url.pathname.startsWith('/api/')) throw new HttpError(404, 'Not found.');
  // Blocks other websites from driving this app through your browser.
  if (req.method !== 'GET' && req.headers['x-zvc'] !== '1') throw new HttpError(403, 'Blocked.');

  if (route === 'POST /api/pin') {
    if (!LAN) throw new HttpError(403, 'Phone access is off. Start the app with start-lan.bat.');
    if (Date.now() < pinLockedUntil) throw new HttpError(429, 'Too many wrong tries. Wait a minute.');
    const { pin } = await readJson(req);
    if (String(pin) !== PIN) {
      if (++pinFails >= 5) { pinFails = 0; pinLockedUntil = Date.now() + 60_000; }
      throw new HttpError(401, 'Wrong PIN. It is shown in the app window on the computer.');
    }
    pinFails = 0;
    const token = crypto.randomBytes(24).toString('hex'); sessions.add(token);
    res.setHeader('set-cookie', `zvc=${token}; HttpOnly; SameSite=Strict; Path=/; Max-Age=86400`);
    return json(res, 200, { ok: true });
  }
  if (!authed(req)) throw new HttpError(401, 'Enter the PIN shown in the app window on the computer.');

  if (route === 'GET /api/state') return json(res, 200, stateView());
  if (route === 'GET /api/diag') return json(res, 200, await diagnostics());

  if (route === 'POST /api/wa/connect') {
    const { pair } = await readJson(req);
    if (pair !== undefined && pair !== null && !/^\d{8,15}$/.test(String(pair).replace(/[\s+()-]/g, ''))) throw new HttpError(400, 'Enter the number with its country code, digits only.');
    wa.start({ pair: pair ? String(pair) : undefined }).catch(() => {});
    return json(res, 200, { ok: true });
  }
  if (route === 'POST /api/wa/logout') {
    if (sending) throw new HttpError(409, 'A message is still being sent.');
    return json(res, 200, await wa.logout());
  }
  if (route === 'GET /api/check') {
    const num = (url.searchParams.get('num') || '').replace(/[\s+()-]/g, '');
    if (!/^\d{8,15}$/.test(num)) throw new HttpError(400, 'Enter the number with its country code, digits only.');
    try { return json(res, 200, { exists: await wa.checkNumber(num) }); } catch (e) { throw new HttpError(409, e.message); }
  }
  if (route === 'POST /api/history/clear') {
    history = history.filter((h) => h.status === 'sending'); await saveHistory();
    return json(res, 200, { ok: true });
  }
  if (route === 'POST /api/projects') return json(res, 200, await createProject(req, url));

  const m = /^\/api\/projects\/([a-f0-9]{12})(?:\/([a-z]+))?$/.exec(url.pathname);
  if (m) {
    const p = getProject(m[1]); const sub = m[2] || '';
    const key = `${req.method} ${sub}`;
    if (key === 'GET video') return sendFile(req, res, path.join(pdir(p.id), 'original.mp4'), 'video/mp4');
    if (key === 'GET prepared') return sendFile(req, res, path.join(pdir(p.id), 'prepared.mp4'), 'video/mp4');
    if (key === 'GET cover') return sendFile(req, res, path.join(pdir(p.id), 'cover.jpg'), 'image/jpeg');
    if (key === 'PUT cover') return json(res, 200, await saveCover(req, p));
    if (key === 'POST settings') {
      const b = await readJson(req);
      if (b.mode !== undefined) { if (!['lasting', 'universal', 'untouched'].includes(b.mode)) throw new HttpError(400, 'Unknown mode.'); p.settings.mode = b.mode; }
      if (b.quality !== undefined) { if (!['original', '2160', '1080', '720'].includes(String(b.quality))) throw new HttpError(400, 'Unknown quality.'); p.settings.quality = String(b.quality); }
      if (b.flash !== undefined) { if (!['micro', 'frame'].includes(b.flash)) throw new HttpError(400, 'Unknown cover length.'); p.settings.flash = b.flash; }
      if (b.compress !== undefined) p.settings.compress = b.compress === true;
      if (b.caption !== undefined) p.caption = String(b.caption).slice(0, 1024);
      p.updatedAt = Date.now(); await saveProject(p);
      return json(res, 200, projectView(p));
    }
    if (key === 'POST build') { startBuild(p); return json(res, 200, projectView(p)); }
    if (key === 'POST send') return json(res, 200, startSend(p, await readJson(req)));
    if (key === 'DELETE ') {
      if (building === p.id) throw new HttpError(409, 'This video is being prepared. Wait for it to finish.');
      projects.delete(p.id); await fsp.rm(pdir(p.id), { recursive: true, force: true });
      return json(res, 200, { ok: true });
    }
  }
  throw new HttpError(404, 'Not found.');
}

const server = http.createServer((req, res) => {
  handle(req, res).catch((e) => {
    if (res.headersSent) return res.destroy();
    const code = e instanceof HttpError ? e.code : 500;
    if (code === 500) console.error(e);
    json(res, code, { error: e instanceof HttpError ? e.message : 'Something went wrong in the app. Look at its window for details.' });
  });
});
server.requestTimeout = 0; // large uploads
server.on('error', (e) => {
  console.error(e.code === 'EADDRINUSE' ? `\n  ZENIX VideoCover is already running (port ${PORT} is in use). Close the other window first.\n` : e);
  process.exit(1);
});
server.listen(PORT, LAN ? '0.0.0.0' : '127.0.0.1', () => {
  console.log(`\n  ZENIX VideoCover ${VERSION}\n`);
  console.log(`  On this computer:  http://localhost:${PORT}`);
  if (LAN) {
    for (const ip of lanIPs()) console.log(`  On your phone:     http://${ip}:${PORT}   (same Wi-Fi)`);
    console.log(`  Phone PIN:         ${PIN}`);
  } else console.log('  Phone access:      off (use start-lan.bat to open it on your phone)');
  console.log('\n  Baileys is unofficial. The linked WhatsApp account may be restricted. Use a secondary number.');
  console.log('  Keep this window open while you use the app. Close it to stop.\n');
  if (process.argv.includes('--open')) {
    const url = `http://localhost:${PORT}`;
    const [cmd, args] = process.platform === 'win32' ? ['cmd', ['/c', 'start', '', url]] : process.platform === 'darwin' ? ['open', [url]] : ['xdg-open', [url]];
    try { spawn(cmd, args, { detached: true, stdio: 'ignore', windowsHide: true }).on('error', () => {}).unref(); } catch { /* open it by hand */ }
  }
});
