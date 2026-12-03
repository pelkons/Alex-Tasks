#!/usr/bin/env node
'use strict';
// Fetch the PDF viewer (PdfCraft's web build, MIT OR Apache-2.0, github.com/storytold/pdfcraft) into viewer/pdfcraft/,
// the folder lib/viewer.js serves at /pdfcraft/. Not kept in git (about 130 MB): run this once per installation, and again
// to move to another release. The archive is checked against the pinned SHA-256 before anything is unpacked; the big
// files get .br and .gz copies beside them so the server sends them compressed.
//   node scripts/fetch-pdfcraft.js
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const zlib = require('zlib');
const { execFileSync } = require('child_process');

const VERSION = '0.23.2';
const SHA256 = 'b5e754838b000e4ad1633cfe9f73b268a3a1dc905ffcfbfdbadd530c9358dedb';
const URL = `https://github.com/storytold/pdfcraft/releases/download/v${VERSION}/pdfcraft-web-${VERSION}.zip`;
const ROOT = path.join(__dirname, '..');
const DEST = process.env.MESIMOT_VIEWER_DIR || path.join(ROOT, 'viewer', 'pdfcraft');

function main() {
  const tmp = fs.mkdtempSync(path.join(require('os').tmpdir(), 'pdfcraft-'));
  try {
    const zip = path.join(tmp, 'web.zip');
    console.log('downloading', URL);
    execFileSync('curl', ['-fsSL', '--retry', '3', '-o', zip, URL], { stdio: 'inherit' });
    const got = crypto.createHash('sha256').update(fs.readFileSync(zip)).digest('hex');
    if (got !== SHA256) throw new Error(`checksum mismatch: ${got}`);
    const out = path.join(tmp, 'x');
    execFileSync('unzip', ['-q', zip, '-d', out]);
    const src = path.join(out, `pdfcraft-web-${VERSION}`);
    if (!fs.existsSync(path.join(src, 'index.html'))) throw new Error('index.html is missing from the archive');
    for (const f of fs.readdirSync(src)) {
      if (/\.(wasm|js)$/.test(f)) {
        const buf = fs.readFileSync(path.join(src, f));
        if (buf.length < 4096) continue;
        process.stdout.write(`compressing ${f} … `);
        fs.writeFileSync(path.join(src, f + '.br'), zlib.brotliCompressSync(buf, { params: { [zlib.constants.BROTLI_PARAM_QUALITY]: 9, [zlib.constants.BROTLI_PARAM_SIZE_HINT]: buf.length } }));
        fs.writeFileSync(path.join(src, f + '.gz'), zlib.gzipSync(buf, { level: 9 }));
        console.log('done');
      }
    }
    fs.writeFileSync(path.join(src, 'VERSION'), VERSION + '\n');
    fs.rmSync(DEST, { recursive: true, force: true });
    fs.mkdirSync(path.dirname(DEST), { recursive: true });
    fs.renameSync(src, DEST);
    console.log('PdfCraft', VERSION, 'is in', DEST);
  } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
}
main();
