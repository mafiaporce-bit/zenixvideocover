// Compare a video you saved from the recipient phone with the original.
// Usage: node hash.mjs original.mp4 received.mp4
import fs from 'node:fs';
import crypto from 'node:crypto';
const files = process.argv.slice(2);
if (!files.length) { console.log('Usage: node hash.mjs original.mp4 [received.mp4]'); process.exit(1); }
const hash = f => new Promise((res, rej) => { const h = crypto.createHash('sha256');
  fs.createReadStream(f).on('data', c => h.update(c)).on('end', () => res(h.digest('hex'))).on('error', rej); });
const hs = [];
for (const f of files) { const h = await hash(f); hs.push(h); console.log(`${h}  ${f}  (${(fs.statSync(f).size/1048576).toFixed(2)} MB)`); }
if (hs.length === 2) console.log(hs[0] === hs[1] ? '\nIDENTICAL — footage and audio unchanged byte for byte.' : '\nDIFFERENT — WhatsApp (or the phone) re-compressed or changed the file.');
