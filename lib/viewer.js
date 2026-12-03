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

const DIR = () => process.env.MESIMOT_VIEWER_DIR || path.join(__dirname, '..', 'viewer', 'pdfcraft');
const TTL_MS = 10 * 60 * 1000;
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.wasm': 'application/wasm', '.onnx': 'application/octet-stream', '.txt': 'text/plain; charset=utf-8', '.md': 'text/plain; charset=utf-8', '.json': 'application/json' };
const isPdf = (f) => /^application\/pdf/i.test(f.mime || '') || /\.pdf$/i.test(f.original_name || '');

function createViewer({ db, knowledge, vault }) {
  const available = () => fs.existsSync(path.join(DIR(), 'index.html'));
  const sig = (id, exp) => crypto.createHmac('sha256', auth.getAuth(db).secret).update(`viewer|${id}|${exp}`).digest('hex');
  // the link the viewer opens: the name is the last path part, which the viewer shows on its tab
  function link(id, now = Date.now()) {
    const f = knowledge.getFile(id);
    if (!isPdf(f)) throw new HttpError(400, 'לא PDF');
    if (f.discarded) throw new HttpError(404, 'הקובץ נמצא רק ב-Outlook');
    const exp = now + TTL_MS;
    const name = String(f.original_name || `file-${id}.pdf`).replace(/[/\\?#%]/g, '_');
    // the name stays as it is (not %-encoded) inside ?file=: the viewer shows that last path part as it finds it; fetch encodes it on the way
    const file = `/api/files/${id}/raw/${name}?exp=${exp}&sig=${sig(id, exp)}`;
    return { url: `/pdfcraft/index.html?file=${encodeURIComponent(file)}`, file, expires_at: new Date(exp).toISOString() };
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
      if (!available()) return { available: false };
      return { available: true, ...link(Number(req.params.id)) };
    });
    app.get('/api/files/:id/raw/:name', async (req, reply) => {
      const id = Number(req.params.id);
      if (!Number.isInteger(id) || !check(id, req.query.exp, req.query.sig)) { cors(reply); return reply.code(403).type('text/plain; charset=utf-8').send('expired'); }
      const f = knowledge.getFile(id);
      if (!isPdf(f) || f.discarded || !f.path || !fs.existsSync(f.path)) { cors(reply); return reply.code(404).type('text/plain; charset=utf-8').send('not found'); }
      cors(reply);
      return reply.type('application/pdf').header('Cache-Control', 'private, no-store, no-transform').header('Content-Length', vault.plainSize(f.path)).send(vault.createReadStream(f.path));
    });
    // the viewer's static files: hashed names are cached for good, index.html is checked each time; .br/.gz copies when the browser takes them
    app.get('/pdfcraft/*', async (req, reply) => {
      const rel = decodeURIComponent(String(req.params['*'] || 'index.html').split('?')[0]) || 'index.html';
      const root = DIR(); const file = path.resolve(root, rel);
      if (!file.startsWith(root + path.sep) || /(^|[/\\])\./.test(rel) || !fs.existsSync(file) || !fs.statSync(file).isFile()) return reply.code(404).type('text/plain; charset=utf-8').send('not found');
      const ext = path.extname(file).toLowerCase();
      cors(reply);
      reply.header('X-Frame-Options', 'SAMEORIGIN').header('Cross-Origin-Opener-Policy', 'same-origin');
      reply.header('Cache-Control', ext === '.html' || /^models\//.test(rel) ? 'no-cache, no-transform' : 'public, max-age=31536000, immutable, no-transform');
      reply.type(TYPES[ext] || 'application/octet-stream');
      const acc = String(req.headers['accept-encoding'] || '');
      for (const [enc, suf] of [['br', '.br'], ['gzip', '.gz']]) {
        if (acc.includes(enc) && fs.existsSync(file + suf)) { reply.header('Content-Encoding', enc).header('Vary', 'Accept-Encoding').header('Content-Length', fs.statSync(file + suf).size); return reply.send(fs.createReadStream(file + suf)); }
      }
      reply.header('Content-Length', fs.statSync(file).size);
      return reply.send(fs.createReadStream(file));
    });
  }
  return { register, available, link, check };
}
const he403 = 'רק מהדפדפן של הבעלים';
const openPath = (url) => url.startsWith('/pdfcraft/') || /^\/api\/files\/\d+\/raw\//.test(url);
module.exports = { createViewer, openPath, isPdf, TTL_MS };
