#!/usr/bin/env node
'use strict';
// Fetch the phone's PDF viewer (Mozilla's pdf.js, prebuilt, Apache-2.0, github.com/mozilla/pdf.js) into viewer/pdfjs/, the folder
// lib/viewer.js serves at /pdfjs/. Not kept in git (about 20 MB): run this once per installation, and again to move to another
// release. The archive is checked against the pinned SHA-256 before anything is unpacked; the big files get .br and .gz copies
// beside them so the server sends them compressed.
//   node scripts/fetch-pdfjs.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const VERSION = '6.5.438';
const SHA256 = 'fcbe9ba21d9911843e3502adc178a7f549a524a4055f887bedc942e5490c6ba1';
const URL = `https://github.com/mozilla/pdf.js/releases/download/v${VERSION}/pdfjs-${VERSION}-dist.zip`;
const ROOT = path.join(__dirname, '..');
const DEST = process.env.MESIMOT_PDFJS_DIR || path.join(ROOT, 'viewer', 'pdfjs');

function walk(dir, out = []) {
  for (const e of fs.readdirSync(dir, { withFileTypes: true })) { const f = path.join(dir, e.name); if (e.isDirectory()) walk(f, out); else out.push(f); }
  return out;
}
function main() {
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'pdfjs-'));
  try {
    const zip = path.join(tmp, 'dist.zip');
    console.log('downloading', URL);
    execFileSync('curl', ['-fsSL', '--retry', '3', '-o', zip, URL], { stdio: 'inherit' });
    const got = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
    if (got !== SHA256) throw new Error(`checksum mismatch: ${got}`);
    const src = path.join(tmp, 'x');
    execFileSync('unzip', ['-q', zip, '-d', src]);
    if (!fs.existsSync(path.join(src, 'web', 'viewer.html'))) throw new Error('web/viewer.html is missing from the archive');
    for (const f of walk(src)) {
      if (!/\.(mjs|js|css|wasm|html)$/.test(f)) continue;
      const buf = fs.readFileSync(f);
      if (buf.length < 4096) continue;
      fs.writeFileSync(f + '.br', zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } }));
      fs.writeFileSync(f + '.gz', zlib.gzipSync(buf, { level: 9 }));
    }
    fs.writeFileSync(path.join(src, 'VERSION'), VERSION + '\n');
    fs.rmSync(DEST, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(DEST), { recursive: true });
    fs.renameSync(src, DEST);
    console.log('pdf.js', VERSION, 'is in', DEST);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
main();
