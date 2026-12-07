// Entry point of the engine inside the Android app (started by the Node.js plugin).
// Sets up storage that survives app updates, finds the bundled video tool, then loads the server.
'use strict';
const fs = require('fs');
const path = require('path');
const http = require('http');

let dataDir = null;
try { dataDir = require('bridge').app.datadir(); } catch (e) { /* not inside the app (local test) */ }
if (!dataDir) dataDir = process.env.ZVC_HOME || path.join(__dirname, '..', 'zvc-home');
const home = path.join(dataDir, 'zenix-videocover');
fs.mkdirSync(home, { recursive: true });

process.env.ZVC_APP = 'android';
process.env.ZVC_DATA = path.join(home, 'data');
process.env.ZVC_AUTH = path.join(home, 'auth_session');

// Programs must sit in the app's native-library folder to be allowed to run, named lib*.so.
function nativeDir() {
  try { const m = /(\/\S+)\/libnode\.so/.exec(fs.readFileSync('/proc/self/maps', 'utf8')); return m && m[1]; } catch (e) { return null; }
}
const native = process.env.ZVC_NATIVE_DIR || nativeDir();
if (native && fs.existsSync(path.join(native, 'libffmpeg.so'))) process.env.ZVC_FFMPEG = path.join(native, 'libffmpeg.so');

const logFile = path.join(home, 'engine.log');
try { if (fs.existsSync(logFile) && fs.statSync(logFile).size > 512 * 1024) fs.rmSync(logFile); } catch (e) { /* keep going */ }
const log = (m) => { try { fs.appendFileSync(logFile, `[${new Date().toISOString()}] ${m}\n`); } catch (e) { /* ignore */ } console.log(m); };
process.on('uncaughtException', (e) => log('uncaught: ' + (e && e.stack || e)));
process.on('unhandledRejection', (e) => log('unhandled: ' + (e && e.stack || e)));
log(`engine starting: node ${process.version} ${process.platform}/${process.arch}, native=${native}, ffmpeg=${process.env.ZVC_FFMPEG || 'NOT FOUND'}, tmp=${process.env.TMPDIR}`);

import('./server.bundle.mjs').then(() => log('engine loaded')).catch((err) => {
  // Show the reason on screen instead of an endless "Starting…", so it can be screenshotted.
  const text = String(err && err.stack || err);
  log('engine FAILED: ' + text);
  const esc = (s) => s.replace(/[&<>]/g, (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;' }[c]));
  http.createServer((req, res) => {
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(`<!doctype html><meta name="viewport" content="width=device-width,initial-scale=1"><body style="background:#0b0b0c;color:#f5f2ea;font:15px/1.5 system-ui;padding:20px"><h2 style="color:#f1dba0">ZENIX VideoCover could not start</h2><p>Send a screenshot of this screen.</p><p>node ${process.version} ${process.platform}/${process.arch}<br>ffmpeg: ${esc(String(process.env.ZVC_FFMPEG || 'not found'))}</p><pre style="white-space:pre-wrap;word-break:break-word;font-size:12px;color:#ffd0c7">${esc(text)}</pre></body>`);
  }).listen(3210, '127.0.0.1');
});
