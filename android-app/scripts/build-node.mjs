// Builds the Node.js project that runs inside the Android app.
// Bundles ../server.mjs (the same engine the PC app uses) into one file, because
// copying thousands of small files out of an APK makes the first start very slow.
import { build } from 'esbuild';
import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

const here = path.dirname(fileURLToPath(import.meta.url));
const root = path.resolve(here, '..', '..');           // repo root (PC app)
const out = path.resolve(here, '..', 'www', 'nodejs');  // Capacitor webDir/nodejs
const nm = (...p) => path.join(root, 'node_modules', ...p);

fs.rmSync(out, { recursive: true, force: true });
fs.mkdirSync(path.join(out, 'wasm'), { recursive: true });

await build({
  entryPoints: [path.join(root, 'server.mjs')],
  outfile: path.join(out, 'server.bundle.mjs'),
  bundle: true, platform: 'node', format: 'esm', target: 'node22', legalComments: 'none',
  // optional native speed-ups and PC-only tools: not used on the phone
  external: ['bufferutil', 'utf-8-validate', 'sharp', 'ffprobe-static', '@ffmpeg-installer/ffmpeg', 'link-preview-js', 'audio-decode', 'better-sqlite3'],
  banner: { js: "import { createRequire as __zvcCreateRequire } from 'node:module';\nimport { fileURLToPath as __zvcFileURLToPath } from 'node:url';\nimport { dirname as __zvcDirname } from 'node:path';\nconst require = __zvcCreateRequire(import.meta.url);\nconst __filename = __zvcFileURLToPath(import.meta.url);\nconst __dirname = __zvcDirname(__filename);" },
  logLevel: 'warning',
});

// files the bundle loads at run time, by path relative to itself
for (const f of ['simd.wasm', 'nosimd.wasm']) fs.copyFileSync(nm('@whiskeysockets', 'baileys-core', 'dist', 'wasm', f), path.join(out, 'wasm', f));
fs.copyFileSync(nm('@jsquash', 'webp', 'codec', 'dec', 'webp_dec.wasm'), path.join(out, 'webp_dec.wasm'));
fs.cpSync(path.join(root, 'public'), path.join(out, 'public'), { recursive: true });
fs.copyFileSync(path.join(here, 'android-entry.cjs'), path.join(out, 'index.js'));

const version = JSON.parse(fs.readFileSync(path.join(root, 'package.json'), 'utf8')).version;
fs.writeFileSync(path.join(out, 'package.json'), JSON.stringify({ name: 'zenix-videocover-engine', version, private: true, main: 'index.js' }, null, 2) + '\n');

const files = fs.readdirSync(out, { recursive: true }).filter((f) => fs.statSync(path.join(out, f)).isFile());
const bytes = files.reduce((n, f) => n + fs.statSync(path.join(out, f)).size, 0);
console.log(`Engine built: ${files.length} files, ${(bytes / 1048576).toFixed(1)} MB -> ${path.relative(process.cwd(), out)}`);
