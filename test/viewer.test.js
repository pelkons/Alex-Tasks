'use strict';
// The PDF viewer (lib/viewer.js): the owner's session mints a short signed link; the link alone opens that one PDF, nothing else.
process.env.MESIMOT_SEMANTIC = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.MESIMOT_FILES = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-files-'));
const VDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-viewer-'));
process.env.MESIMOT_VIEWER_DIR = VDIR;
const JDIR = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-pdfjs-'));
process.env.MESIMOT_PDFJS_DIR = JDIR;
fs.mkdirSync(path.join(JDIR, 'web')); fs.mkdirSync(path.join(JDIR, 'build'));
fs.writeFileSync(path.join(JDIR, 'web', 'viewer.html'), '<!doctype html><title>pdf.js</title>');
fs.writeFileSync(path.join(JDIR, 'web', 'viewer.css'), 'body{}');
fs.writeFileSync(path.join(JDIR, 'build', 'pdf.worker.mjs'), 'export {};');
process.env.MESIMOT_PDF_VIEWER = 'pdfcraft'; // these tests are PdfCraft's; the browser viewer has its own test below
fs.writeFileSync(path.join(VDIR, 'index.html'), '<!doctype html><title>viewer</title>');
fs.writeFileSync(path.join(VDIR, 'app-123.wasm'), Buffer.alloc(10000, 1));
fs.writeFileSync(path.join(VDIR, 'app-123.wasm.br'), Buffer.from('br-bytes'));
const { open } = require('../lib/db');
const auth = require('../lib/auth');
const { build } = require('../lib/server');

const TOKEN = 't-123';
const PDF = Buffer.from('%PDF-1.4\n1 0 obj<<>>endobj\ntrailer<<>>\n%%EOF\n');
async function upload(app, headers, name, buffer, mime) {
  const boundary = '----fx' + Math.random().toString(16).slice(2);
  const parts = [Buffer.from(`--${boundary}\r\nContent-Disposition: form-data; name="file"; filename="${name}"\r\nContent-Type: ${mime}\r\n\r\n`), buffer, Buffer.from(`\r\n--${boundary}--\r\n`)];
  const r = await app.inject({ method: 'POST', url: '/api/files', headers: { ...headers, 'content-type': `multipart/form-data; boundary=${boundary}` }, payload: Buffer.concat(parts) });
  assert.equal(r.statusCode, 201, r.body);
  return r.json()[0];
}

test('viewer: a signed link opens one PDF without a cookie; bad, expired, other files and token callers are refused', async () => {
  const db = open(':memory:');
  auth.setPassword(db, 'correct horse battery'); auth.resetFailures();
  const app = build({ db, token: TOKEN, loginDelayMs: 0 }); require('./helpers/owner')(app, db, 'correct horse battery');
  const bearer = { authorization: `Bearer ${TOKEN}` };
  const r0 = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'correct horse battery' } });
  const web = { cookie: `mesimot_session=${r0.cookies[0].value}`, 'x-mesimot': '1' };
  const pdf = await upload(app, bearer, 'תוכנית קומה.pdf', PDF, 'application/pdf');
  const txt = await upload(app, bearer, 'notes.txt', Buffer.from('hello'), 'text/plain');

  // only the owner's browser mints; the CLI token and no login get nothing
  assert.equal((await app.inject({ method: 'GET', url: `/api/files/${pdf.id}/viewer`, headers: bearer })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: `/api/files/${pdf.id}/viewer` })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: `/api/files/${txt.id}/viewer`, headers: web })).statusCode, 400);
  const v = (await app.inject({ method: 'GET', url: `/api/files/${pdf.id}/viewer`, headers: web })).json();
  assert.equal(v.available, true);
  assert.ok(v.url.startsWith('/pdfcraft/index.html?file='));
  assert.equal(decodeURIComponent(v.url.split('?file=')[1]), v.file);
  assert.ok(v.file.includes('/raw/תוכנית קומה.pdf?'), 'the name stays readable for the viewer tab');

  // the link works with no cookie at all, from any origin
  const enc = (u) => { const [p, q] = u.split('?'); return p.split('/').map(encodeURIComponent).join('/') + '?' + q; };
  let r = await app.inject({ method: 'GET', url: enc(v.file) });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal(r.headers['content-type'], 'application/pdf');
  assert.equal(r.headers['access-control-allow-origin'], '*');
  assert.match(r.headers['cache-control'], /no-store/);
  assert.equal(r.rawPayload.toString(), PDF.toString());

  // a changed id, signature or expiry is refused; so is an old link
  const q = new URLSearchParams(v.file.split('?')[1]);
  assert.equal((await app.inject({ method: 'GET', url: `/api/files/${txt.id}/raw/x.pdf?exp=${q.get('exp')}&sig=${q.get('sig')}` })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: `/api/files/${pdf.id}/raw/x.pdf?exp=${q.get('exp')}&sig=${'0'.repeat(64)}` })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: `/api/files/${pdf.id}/raw/x.pdf?exp=${+q.get('exp') + 1}&sig=${q.get('sig')}` })).statusCode, 403);
  assert.equal((await app.inject({ method: 'GET', url: `/api/files/${pdf.id}/raw/x.pdf` })).statusCode, 403);
  const realNow = Date.now;
  try { Date.now = () => realNow() + 11 * 60 * 1000; assert.equal((await app.inject({ method: 'GET', url: enc(v.file) })).statusCode, 403); } finally { Date.now = realNow; }
  // a link never opens the rest of the API
  assert.equal((await app.inject({ method: 'GET', url: `/api/files/${pdf.id}/download?exp=${q.get('exp')}&sig=${q.get('sig')}` })).statusCode, 401);

  // the viewer's own files: open, framable by the site only, compressed when the browser takes it, no way out of the folder
  r = await app.inject({ method: 'GET', url: '/pdfcraft/index.html' });
  assert.equal(r.statusCode, 200);
  assert.equal(r.headers['x-frame-options'], 'SAMEORIGIN');
  assert.match(r.headers['cache-control'], /no-cache/);
  r = await app.inject({ method: 'GET', url: '/pdfcraft/app-123.wasm', headers: { 'accept-encoding': 'gzip, br' } });
  assert.equal(r.headers['content-type'], 'application/wasm');
  assert.equal(r.headers['content-encoding'], 'br');
  assert.match(r.headers['cache-control'], /immutable/);
  r = await app.inject({ method: 'GET', url: '/pdfcraft/app-123.wasm' });
  assert.equal(r.headers['content-encoding'], undefined);
  assert.equal(r.rawPayload.length, 10000);
  for (const u of ['/pdfcraft/../package.json', '/pdfcraft/..%2f..%2fpackage.json', '/pdfcraft/%2e%2e/package.json']) {
    const x = await app.inject({ method: 'GET', url: u });
    assert.ok([302, 404].includes(x.statusCode), u + ' ' + x.statusCode);
    assert.ok(!x.body.includes('"name"'), u);
  }
  // other pages keep refusing to be framed
  assert.equal((await app.inject({ method: 'GET', url: '/login' })).headers['x-frame-options'], 'DENY');
  db.close();
});

test('viewer on its own address: only the viewer and signed links there, framed by the site, no session; same-site API calls refused', async () => {
  process.env.MESIMOT_VIEWER_URL = 'https://pdf.example.test';
  process.env.MESIMOT_PUBLIC_URL = 'https://tasks.example.test';
  process.env.MESIMOT_VIEWER_MIRROR_URL = 'https://pdf-mirror.example.test';
  require('../lib/config').reload();
  require('../lib/config').get().mirror_url = 'https://tasks-mirror.example.test';
  try {
    const db = open(':memory:');
    auth.setPassword(db, 'correct horse battery'); auth.resetFailures();
    const app = build({ db, token: TOKEN, loginDelayMs: 0 }); require('./helpers/owner')(app, db, 'correct horse battery');
    const r0 = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'correct horse battery' } });
    const cookie = `mesimot_session=${r0.cookies[0].value}`;
    const web = { cookie, 'x-mesimot': '1', host: 'tasks.example.test' };
    const pdf = await upload(app, { authorization: `Bearer ${TOKEN}` }, 'plan.pdf', PDF, 'application/pdf');
    const ask = (origin) => app.inject({ method: 'GET', url: `/api/files/${pdf.id}/viewer?origin=${encodeURIComponent(origin)}`, headers: web }).then((r) => r.json());
    const v = await ask('https://tasks.example.test');
    assert.equal(v.own, true);
    assert.ok(v.url.startsWith('https://pdf.example.test/pdfcraft/index.html?file=https%3A%2F%2Fpdf.example.test%2Fapi%2Ffiles%2F'), v.url);
    // from the mirror: the viewer's mirror (the mirror's proxy reaches the server under the main host name)
    const m = await ask('https://tasks-mirror.example.test');
    assert.ok(m.url.startsWith('https://pdf-mirror.example.test/pdfcraft/index.html?file=https%3A%2F%2Fpdf-mirror.example.test%2F'), m.url);
    // from any other address the viewer stays on the opaque origin
    const local = await ask('http://127.0.0.1:8110');
    assert.equal(local.own, false);
    assert.ok(local.url.startsWith('/pdfcraft/'));

    const vh = { host: 'pdf.example.test' };
    const path0 = v.file.replace('https://pdf.example.test', '');
    const enc = (u) => { const [p, q] = u.split('?'); return p.split('/').map(encodeURIComponent).join('/') + '?' + q; };
    assert.equal((await app.inject({ method: 'GET', url: enc(path0), headers: vh })).statusCode, 200);
    const page = await app.inject({ method: 'GET', url: '/pdfcraft/index.html', headers: vh });
    assert.equal(page.statusCode, 200);
    assert.equal(page.headers['x-frame-options'], undefined);
    assert.equal(page.headers['content-security-policy'], 'frame-ancestors https://tasks.example.test https://tasks-mirror.example.test');
    // nothing else on the viewer's address, even with the owner's cookie
    for (const u of ['/', '/login', '/api/tasks', `/api/files/${pdf.id}/viewer`, `/api/files/${pdf.id}/download`, '/assets/app.js']) {
      const r = await app.inject({ method: 'GET', url: u, headers: { ...vh, cookie } });
      assert.equal(r.statusCode, 404, u);
    }
    // on the site, an API call from another address of the domain is refused even with the cookie
    assert.equal((await app.inject({ method: 'GET', url: '/api/tasks', headers: { ...web, 'sec-fetch-site': 'same-site' } })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: '/api/tasks', headers: { ...web, 'sec-fetch-site': 'same-origin' } })).statusCode, 200);
    db.close();
  } finally {
    delete process.env.MESIMOT_VIEWER_URL; delete process.env.MESIMOT_PUBLIC_URL; delete process.env.MESIMOT_VIEWER_MIRROR_URL;
    require('../lib/config').reload();
  }
});

test('viewer: the browser engine shows the file itself in the panel, framed by the site only', async () => {
  process.env.MESIMOT_PDF_VIEWER = 'browser';
  try {
    const db = open(':memory:');
    auth.setPassword(db, 'correct horse battery'); auth.resetFailures();
    const app = build({ db, token: TOKEN, loginDelayMs: 0 }); require('./helpers/owner')(app, db, 'correct horse battery');
    const bearer = { authorization: `Bearer ${TOKEN}` };
    const r0 = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'correct horse battery' } });
    const web = { cookie: `mesimot_session=${r0.cookies[0].value}`, 'x-mesimot': '1' };
    const pdf = await upload(app, bearer, 'plan.pdf', PDF, 'application/pdf');
    const txt = await upload(app, bearer, 'notes.txt', Buffer.from('hello'), 'text/plain');
    assert.equal((await app.inject({ method: 'GET', url: `/api/files/${pdf.id}/viewer`, headers: bearer })).statusCode, 403);
    assert.equal((await app.inject({ method: 'GET', url: `/api/files/${txt.id}/viewer`, headers: web })).statusCode, 400);
    const v = (await app.inject({ method: 'GET', url: `/api/files/${pdf.id}/viewer`, headers: web })).json();
    assert.deepEqual(v, { available: true, browser: true, url: `/api/files/${pdf.id}/download?inline=1` });
    let r = await app.inject({ method: 'GET', url: v.url, headers: { cookie: web.cookie } });
    assert.equal(r.statusCode, 200);
    assert.equal(r.headers['x-frame-options'], 'SAMEORIGIN');
    assert.match(r.headers['content-disposition'], /^inline/);
    assert.equal(r.rawPayload.toString(), PDF.toString());
    // a download, or a file that is not a PDF, stays unframeable
    r = await app.inject({ method: 'GET', url: `/api/files/${pdf.id}/download`, headers: { cookie: web.cookie } });
    assert.equal(r.headers['x-frame-options'], 'DENY');
    r = await app.inject({ method: 'GET', url: `/api/files/${txt.id}/download?inline=1`, headers: { cookie: web.cookie } });
    assert.equal(r.headers['x-frame-options'], 'DENY');
    // no login, no file
    assert.equal((await app.inject({ method: 'GET', url: v.url })).statusCode, 401);
  } finally { process.env.MESIMOT_PDF_VIEWER = 'pdfcraft'; }
});

test('viewer: a phone gets pdf.js in the panel through the signed link; its files are revalidated, not cached for good', async () => {
  const db = open(':memory:');
  auth.setPassword(db, 'correct horse battery'); auth.resetFailures();
  const app = build({ db, token: TOKEN, loginDelayMs: 0 }); require('./helpers/owner')(app, db, 'correct horse battery');
  const bearer = { authorization: `Bearer ${TOKEN}` };
  const r0 = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'correct horse battery' } });
  const web = { cookie: `mesimot_session=${r0.cookies[0].value}`, 'x-mesimot': '1' };
  const pdf = await upload(app, bearer, 'plan.pdf', PDF, 'application/pdf');
  for (const eng of ['browser', 'pdfcraft']) { // whichever the desktop uses
    process.env.MESIMOT_PDF_VIEWER = eng;
    const v = (await app.inject({ method: 'GET', url: `/api/files/${pdf.id}/viewer?phone=1`, headers: web })).json();
    assert.equal(v.available, true);
    assert.ok(v.url.startsWith('/pdfjs/web/viewer.html?file='), v.url);
    assert.equal(decodeURIComponent(v.url.split('?file=')[1]), v.file);
    const enc = (u) => { const [p, q] = u.split('?'); return p.split('/').map(encodeURIComponent).join('/') + '?' + q; };
    assert.equal((await app.inject({ method: 'GET', url: enc(v.file) })).statusCode, 200);
  }
  process.env.MESIMOT_PDF_VIEWER = 'pdfcraft';
  assert.equal((await app.inject({ method: 'GET', url: `/api/files/${pdf.id}/viewer?phone=1`, headers: bearer })).statusCode, 403);
  // the viewer's files: no login needed, the right types, framed by the site only, checked each time
  let r = await app.inject({ method: 'GET', url: '/pdfjs/web/viewer.html' });
  assert.equal(r.statusCode, 200);
  assert.match(r.headers['content-type'], /text\/html/);
  assert.equal(r.headers['x-frame-options'], 'SAMEORIGIN');
  assert.match(r.headers['cache-control'], /no-cache/);
  assert.ok(r.headers['last-modified']);
  assert.equal((await app.inject({ method: 'GET', url: '/pdfjs/web/viewer.html', headers: { 'if-modified-since': r.headers['last-modified'] } })).statusCode, 304);
  assert.match((await app.inject({ method: 'GET', url: '/pdfjs/web/viewer.css' })).headers['content-type'], /text\/css/);
  assert.match((await app.inject({ method: 'GET', url: '/pdfjs/build/pdf.worker.mjs' })).headers['content-type'], /text\/javascript/);
  assert.equal((await app.inject({ method: 'GET', url: '/pdfjs/..%2F..%2Fpackage.json' })).statusCode, 404);
  assert.equal((await app.inject({ method: 'GET', url: '/pdfjs/web/missing.js' })).statusCode, 404);
});
