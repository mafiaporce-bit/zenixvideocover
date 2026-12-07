// CI check: runs the SAME engine bundle that ships in the APK, with the Android video tool
// running under an ARM emulator (qemu). Imports a tiny video and prepares it in every mode.
// Writes smoke.txt. It reports problems but never stops the build, so an APK is still produced.
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');
const tool = process.argv[2];
const lines = []; const say = (m) => { console.log(m); lines.push(m); };
const B = 'http://127.0.0.1:3210';
const H = { 'x-zvc': '1' };
const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
let engine; let pass = false;

try {
  const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'zvc-smoke-'));
  const wrapper = path.join(tmp, 'ffmpeg-under-qemu.sh');
  fs.writeFileSync(wrapper, `#!/bin/sh\nexec "${process.env.ZVC_QEMU || 'qemu-aarch64-static'}" "${tool}" "$@"\n`, { mode: 0o755 });
  engine = spawn(process.execPath, [path.join(here, '..', 'www', 'nodejs', 'index.js')], { env: { ...process.env, ZVC_HOME: tmp, ZVC_FFMPEG: wrapper }, stdio: 'ignore' });

  let diag;
  for (let i = 0; i < 40 && !diag; i++) { await sleep(500); diag = await fetch(`${B}/api/diag`).then((r) => r.json()).catch(() => null); }
  if (!diag) throw new Error('engine did not start');
  say(`engine: ${diag.version} app=${diag.app} node=${diag.node}`);
  say(`tool: ${diag.ffmpeg}`);
  if (/^FAILED/.test(diag.ffmpeg)) throw new Error('the video tool does not run');

  const up = await fetch(`${B}/api/projects?name=sample.mp4`, { method: 'POST', headers: H, body: fs.readFileSync(path.join(here, 'ci', 'sample.mp4')) }).then((r) => r.json());
  if (up.error) throw new Error(`import: ${up.error}`);
  say(`import: ${up.video.width}x${up.video.height} ${up.video.fpsRational} fps ${up.video.seconds}s ${up.video.videoCodec}/${up.video.audioCodec}`);
  const cov = await fetch(`${B}/api/projects/${up.id}/cover`, { method: 'PUT', headers: H, body: fs.readFileSync(path.join(here, 'ci', 'cover.jpg')) }).then((r) => r.json());
  if (cov.error) throw new Error(`cover: ${cov.error}`);

  let ok = 0;
  for (const s of [{ mode: 'universal', flash: 'micro' }, { mode: 'universal', flash: 'frame' }, { mode: 'lasting' }]) {
    const post = (p, body) => fetch(`${B}/api/projects/${up.id}/${p}`, { method: 'POST', headers: { ...H, 'content-type': 'application/json' }, body: JSON.stringify(body) }).then((r) => r.json());
    await post('settings', s); await post('build', {});
    let b;
    for (let i = 0; i < 600; i++) { await sleep(1000); b = (await fetch(`${B}/api/state`).then((r) => r.json())).projects[0].build; if (b && b.status !== 'building') break; }
    const good = b && b.status === 'ready';
    if (good) ok++;
    say(`prepare ${s.mode}${s.flash ? '/' + s.flash : ''}: ${good ? 'OK ' + b.bytes + ' bytes ' + JSON.stringify(b.checks) : 'FAILED ' + (b && b.error)}`);
  }
  pass = ok === 3;
} catch (e) {
  say(`error: ${e.message}`);
} finally {
  try { engine && engine.kill(); } catch { /* ignore */ }
}
say(`smoke: ${pass ? 'PASS' : 'FAIL'}`);
fs.writeFileSync(path.join(root, 'smoke.txt'), lines.join('\n') + '\n');
process.exit(0);
