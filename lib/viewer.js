'use strict';
// THE PDF VIEWER: PdfCraft's web build (scripts/fetch-pdfcraft.js puts it in viewer/pdfcraft/, outside git), served at /pdfcraft/.
// The page shows it in a SANDBOXED iframe without allow-same-origin: it runs on an opaque origin, so it can never read the site,
// its cookie or the API, whatever a PDF from a mail does to it. It gets its file through ?file= = a short-lived signed link
// (/api/files/:id/raw/<name>?exp=&sig=, HMAC over the id and the expiry with the session secret) that needs no cookie; the
// viewer's own files and that link answer any origin (Access-Control-Allow-Origin: *), since an opaque origin is a foreign one.
const fs = require('fs');
const path = require('path');
const crypto = require('crypto');
const auth = require('./auth');
const { HttpError } = require('./store');
const config = require('./config');

// A SEPARATE ADDRESS (config viewer_url, e.g. https://pdf.example.com): the viewer then gets an origin of its own, so it may keep
// its preferences (localStorage) and still never sees the site: the session cookie is host-only and never goes there, and that
// address answers nothing but the viewer and the signed links (hostGate). Without it (or on another address of the site, the
// mirror) the viewer runs on an opaque origin and starts with its defaults every time.
const viewerUrl = () => String(process.env.MESIMOT_VIEWER_URL ?? config.get().viewer_url ?? '').replace(/\/$/, '');
const trim = (u) => String(u || '').replace(/\/$/, '');
// the site's addresses and the viewer address that goes with each: the main one, and the mirror (viewer_mirror_url, a proxy of
// viewer_url for networks that block the domain); a page on any other address keeps the opaque viewer
const pairs = () => { const c = config.get(); return [[c.public_url, viewerUrl()], [c.mirror_url, process.env.MESIMOT_VIEWER_MIRROR_URL ?? c.viewer_mirror_url]].map(([a, b]) => [trim(a), trim(b)]).filter(([a, b]) => a && b); };
const viewerFor = (origin) => { const o = trim(origin).toLowerCase(); const p = pairs().find(([a]) => a.toLowerCase() === o); return p ? p[1] : ''; };
const hostOf = (u) => { try { return new URL(u).host.toLowerCase(); } catch { return ''; } };
const reqHost = (req) => String(req.headers.host || '').toLowerCase();
const openPath = (url) => url.startsWith('/pdfcraft/') || url.startsWith('/pdfjs/') || /^\/api\/files\/\d+\/raw\//.test(url);
// onRequest, before anything else: on the viewer's address only the viewer is served; on the site, an API call made from another
// address of the same domain (Sec-Fetch-Site: same-site, i.e. the viewer's page) is refused, whatever cookie comes with it
function hostGate(req, reply, url) {
  const vh = hostOf(viewerUrl());
  if (vh && reqHost(req) === vh) { if (!openPath(url)) { reply.code(404).type('text/plain; charset=utf-8').send('not found'); return 'done'; } return 'viewer'; }
  if (url.startsWith('/api/') && !openPath(url) && req.headers['sec-fetch-site'] === 'same-site') { reply.code(403).send({ error: 'forbidden' }); return 'done'; }
  return null;
}

// WHICH VIEWER the panel shows: 'browser' = the browser's own PDF viewer in the panel (the file itself, same origin, the owner's cookie);
// 'pdfcraft' = PdfCraft. Since 2026-12-03 the browser's: PdfCraft's web build 0.23.2 selects no text and its search never ends
// (upstream issue storytold/pdfcraft#9105); back to 'pdfcraft' (config pdf_viewer) once a fixed release is fetched.
const engine = () => (String(process.env.MESIMOT_PDF_VIEWER ?? config.get().pdf_viewer ?? 'browser').toLowerCase() === 'pdfcraft' ? 'pdfcraft' : 'browser');
const DIR = () => process.env.MESIMOT_VIEWER_DIR || path.join(__dirname, '..', 'viewer', 'pdfcraft');
// THE PHONE'S VIEWER: Mozilla's pdf.js (scripts/fetch-pdfjs.js puts its prebuilt viewer in viewer/pdfjs/, outside git), served at
// /pdfjs/ the same way as PdfCraft: sandboxed, the signed link, the viewer's own address when there is one. A phone's browser
// mostly cannot show a PDF in a page (Android's Chrome only downloads it), so the phone always gets this one.
const PDFJS_DIR = () => process.env.MESIMOT_PDFJS_DIR || path.join(__dirname, '..', 'viewer', 'pdfjs');
const TTL_MS = 10 * 60 * 1000;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.mjs': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.svg': 'image/svg+xml', '.png': 'image/png', '.gif': 'image/gif', '.ftl': 'text/plain; charset=utf-8', '.bcmap': 'application/octet-stream', '.pfb': 'application/octet-stream', '.ttf': 'font/ttf', '.icc': 'application/octet-stream', '.map': 'application/json', '.wasm': 'application/wasm', '.onnx': 'application/octet-stream', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.json': 'application/json' };
const isPdf = (f) => /^application\/pdf/i.test(f.mime || '') || /\.pdf$/i.test(f.original_name || '');

function createViewer({ db, knowledge, vault }) {
  const available = () => fs.existsSync(path.join(DIR(), 'index.html'));
  const pdfjsAvailable = () => fs.existsSync(path.join(PDFJS_DIR(), 'web', 'viewer.html'));
  const sig = (id, exp) => crypto.createHmac('sha256', auth.getAuth(db).secret).update(`viewer|${id}|${exp}`).digest('hex');
  // the link the viewer opens: the name is the last path part, which the viewer shows on its tab
  // base: the viewer's own address for the page's address (viewerFor), or '' for the opaque viewer on the site itself
  function link(id, now = Date.now(), base = '', app = 'pdfcraft') {
    const f = knowledge.getFile(id);
    if (!isPdf(f)) throw new HttpError(400, 'לא PDF');
    if (f.discarded) throw new HttpError(404, 'הקובץ נמצא רק ב-Outlook');
    const exp = now + TTL_MS;
    const name = String(f.original_name || `file-${id}.pdf`).replace(/[/\\?#%]/g, '_');
    // the name stays as it is (not %-encoded) inside ?file=: the viewer shows that last path part as it finds it; fetch encodes it on the way
    const file = `/api/files/${id}/raw/${name}?exp=${exp}&sig=${sig(id, exp)}`;
    const page = app === 'pdfjs' ? '/pdfjs/web/viewer.html' : '/pdfcraft/index.html';
    return { url: `${base}${page}?file=${encodeURIComponent(base + file)}`, file: base + file, own: !!base, expires_at: new Date(exp).toISOString() };
  }
  function check(id, exp, s) {
    const e = Number(exp);
    if (!Number.isFinite(e) || e < Date.now() || e > Date.now() + TTL_MS + 60000) return false;
    return typeof s === 'string' && s.length === 64 && auth.eq(sig(id, e), s);
  }
  const cors = (reply) => reply.header('Access-Control-Allow-Origin', '*').header('Cross-Origin-Resource-Policy', 'cross-origin');

  function register(app) {
    // the owner asks for a link (his session only: a link opens the file without a cookie)
    app.get('/api/files/:id/viewer', async (req) => {
      if (!req.viaCookie) throw new HttpError(403, he403);
      if (req.query.phone === '1') return pdfjsAvailable() ? { available: true, ...link(Number(req.params.id), Date.now(), viewerFor(req.query.origin), 'pdfjs') } : { available: false };
      if (engine() === 'browser') {
        const id = Number(req.params.id); const f = knowledge.getFile(id);
        if (!isPdf(f)) throw new HttpError(400, 'לא PDF');
        if (f.discarded) throw new HttpError(404, 'הקובץ נמצא רק ב-Outlook');
        return { available: true, browser: true, url: `/api/files/${id}/download?inline=1` };
      }
      if (!available()) return { available: false };
      // the page says where it is (the mirror's proxy reaches this server under the main host name, so Host cannot tell)
      return { available: true, ...link(Number(req.params.id), Date.now(), viewerFor(req.query.origin)) };
    });
    app.get('/api/files/:id/raw/:name', async (req, reply) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || !check(id, req.query.exp, req.query.sig)) { cors(reply); return reply.code(403).type('text/plain; charset=utf-8').send('expired'); }
      const f = knowledge.getFile(id);
      if (!isPdf(f) || f.discarded || !f.path || !fs.existsSync(f.path)) { cors(reply); return reply.code(404).type('text/plain; charset=utf-8').send('not found'); }
      cors(reply);
      return reply.type('application/pdf').header('Cache-Control', 'private, no-store, no-transform').header('Content-Length', vault.plainSize(f.path)).send(vault.createReadStream(f.path));
    });
    // the viewer's static files: PdfCraft's hashed names are cached for good, its index.html is checked each time; pdf.js's names carry no
    // hash, so all of them are checked each time (Last-Modified, 304); .br/.gz copies when the browser takes them
    const serve = (dirOf, index, hashed) => async (req, reply) => {
      const rel = decodeURIComponent(String(req.params['*'] || index).split('?')[0]) || index;
      const root = dirOf(); const file = path.resolve(root, rel);
      if (!file.startsWith(root + path.sep) || /(^|[/\\])\./.test(rel) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return reply.code(404).type('text/plain; charset=utf-8').send('not found');
      const ext = path.extname(file).toLowerCase();
      cors(reply);
      // framed by the site only: on its own address through frame-ancestors (X-Frame-Options cannot name another origin)
      const anc = pairs().map(([a]) => a).join(' ');
      if (req.viewerHost) { reply.removeHeader('X-Frame-Options'); reply.header('Content-Security-Policy', `frame-ancestors ${anc || "'none'"}`); }
      else reply.header('X-Frame-Options', 'SAMEORIGIN');
      reply.header('Cross-Origin-Opener-Policy', 'same-origin');
      if (!hashed) {
        const lm = new Date(Math.floor(fs.statSync(file).mtimeMs / 1000) * 1000);
        reply.header('Cache-Control', 'no-cache, no-transform').header('Last-Modified', lm.toUTCString());
        const ims = Date.parse(req.headers['if-modified-since'] || '');
        if (Number.isFinite(ims) && ims >= lm.getTime()) return reply.code(304).send();
      } else reply.header('Cache-Control', ext === '.html' || /^models\//.test(rel) ? 'no-cache, no-transform' : 'public, max-age=31536000, immutable, no-transform');
      reply.type(TYPES[ext] || 'application/octet-stream');
      const acc = String(req.headers['accept-encoding'] || '');
      for (const [enc, suf] of [['br', '.br'], ['gzip', '.gz']]) {
        if (acc.includes(enc) && fs.existsSync(file + suf)) { reply.header('Content-Encoding', enc).header('Vary', 'Accept-Encoding').header('Content-Length', fs.statSync(file + suf).size); return reply.send(fs.createReadStream(file + suf)); }
      }
      reply.header('Content-Length', fs.statSync(file).size);
      return reply.send(fs.createReadStream(file));
    };
    app.get('/pdfcraft/*', serve(DIR, 'index.html', true));
    app.get('/pdfjs/*', serve(PDFJS_DIR, 'web/viewer.html', false));
  }
  return { register, available, pdfjsAvailable, link, check };
}
const he403 = 'רק מהדפדפן של הבעלים';
module.exports = { createViewer, openPath, hostGate, isPdf, engine, TTL_MS };
