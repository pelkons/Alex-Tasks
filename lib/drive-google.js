'use strict';
// THE WORK FOLDER ON GOOGLE DRIVE: a server-side executor of the drive jobs (docs/GOOGLE-DRIVE.md). lib/drive.js keeps the queue, the project mapping, the tools,
// the deletion card and the owner's line; this module does the jobs itself through the Google Drive REST API v3 (plain fetch, no SDK):
//  * OAuth 2.0 web flow with the owner's OWN OAuth client (client id + secret from his Google Cloud project), scope drive, offline access. The client secret and the
//    tokens live only in the encrypted database (settings, SQLCipher); they are never returned by an API, logged or written to a file.
//  * The scope is the whole Drive, so the CODE keeps every action inside ONE folder the owner picked (the root): paths are resolved from the root by names, and every
//    file id that is read, moved, renamed or trashed is checked again by walking its parents up to the root. Anything else is refused (outside_root).
//  * Same rules as Alex Link (connector/windows/src/alexconn/drive.py): relative paths, '/' separators, mkdir -p for a save, never overwrite (" (2)", " (3)" before the
//    extension; names compared case-insensitively, as the synced copy on Windows would), delete only after the owner's yes, and it goes to the Google Drive trash.
//  * Drive allows two items with the same name in a folder: a path takes the OLDEST (created first, then the id); a listing marks such names as ambiguous.
//  * Read-only extras for the assistant: read (Google Docs / Sheets / Slides exported as text, other files through the attachment extraction of lib/docs.js) and search
//    (name or full text, filtered to the root by ancestry).
//  * The jobs run in the server process: kick() at creation and a small loop for queued ones (a job made in the runner, e.g. a deletion approved in Telegram).
const crypto = require('crypto');
const path = require('path');
const fs = require('fs');
const { now } = require('./db');
const { partError, MAX_SAVE, MAX_FOLDERS } = require('./drive');

const NAME = 'google';
const SCOPE = 'https://www.googleapis.com/auth/drive';
const AUTH_URL = 'https://accounts.google.com/o/oauth2/v2/auth';
const TOKEN_URL = 'https://oauth2.googleapis.com/token';
const REVOKE_URL = 'https://oauth2.googleapis.com/revoke';
const API = 'https://www.googleapis.com/drive/v3';
const UPLOAD = 'https://www.googleapis.com/upload/drive/v3';
const CALLBACK = '/api/drive/google/callback';
const FOLDER = 'application/vnd.google-apps.folder';
const SHORTCUT = 'application/vnd.google-apps.shortcut';
const SHEETS = 'https://sheets.googleapis.com/v4/spreadsheets';
const SHEET = 'application/vnd.google-apps.spreadsheet';
const EXPORTS = { 'application/vnd.google-apps.document': 'text/plain', 'application/vnd.google-apps.spreadsheet': 'text/csv', 'application/vnd.google-apps.presentation': 'text/plain' };
const FIELDS = 'id,name,mimeType,size,modifiedTime,createdTime,webViewLink,parents,trashed';
const LIST_LIMIT = 300;
const READ_MAX = 30 * 1024 * 1024; // a file read for its text (export of a Google document: Google's own limit is 10 MB)
const TEXT_DEFAULT = 20000;
const TEXT_MAX = 100000;
const STATE_EVERY_MS = 10 * 60000;
const OAUTH_TTL_MS = 15 * 60000;
const K = {
  client_id: 'gdrive_client_id', secret: 'gdrive_client_secret', refresh: 'gdrive_refresh_token', access: 'gdrive_access_token', access_exp: 'gdrive_access_exp',
  email: 'gdrive_email', root_id: 'gdrive_root_id', root_name: 'gdrive_root_name', status: 'gdrive_status', error: 'gdrive_error', state: 'gdrive_state', oauth: 'gdrive_oauth',
};
const REASON_HE = {
  not_configured: 'Google Drive לא מוגדר', not_connected: 'Google Drive לא מחובר', auth_failed: 'החיבור ל-Google Drive פג. צריך לחבר מחדש בהגדרות',
  no_folder: 'לא נבחרה תיקייה ב-Google Drive', folder_missing: 'התיקייה שנבחרה לא נמצאת ב-Google Drive',
};
const ERRORS_HE = {
  no_root: 'לא נבחרה תיקייה ב-Google Drive', root_missing: 'התיקייה לא נמצאת ב-Google Drive', refused: 'הבקשה נדחתה (אין אישור מחיקה)', recycle_failed: 'ההעברה לסל של Google Drive נכשלה',
  io_error: 'שגיאה ב-Google Drive', quota: 'אין מספיק מקום ב-Google Drive', no_access: 'אין הרשאה ב-Google Drive', auth_failed: REASON_HE.auth_failed, unavailable: 'Google Drive לא זמין כרגע',
  expired: 'הבקשה לא בוצעה תוך 3 ימים', no_answer: 'לא התקבלה תוצאה מ-Google Drive', is_folder: 'זו תיקייה, לא קובץ', shortcut: 'זה קיצור דרך: לא נפתח', unsupported: 'אי אפשר לקרוא טקסט מסוג הקובץ הזה',
  not_sheet: 'זה לא גיליון של Google Sheets', exists: 'כבר יש קובץ בשם הזה בתיקייה', bad_range: 'טווח תאים לא תקין (למשל A1:D20 או גיליון1!A:F)',
  sheets_disabled: 'צריך להפעיל פעם אחת את Google Sheets API בפרויקט של Google Cloud (אותו פרויקט של החיבור ל-Drive)',
};
const OAUTH_HE = { denied: 'החיבור בוטל', state: 'הקישור פג או לא תקין. נסו שוב', exchange: 'Google דחה את הקוד. בדקו את Client ID ו-Client Secret', not_configured: REASON_HE.not_configured };

class GErr extends Error { constructor(code, message, status = null) { super(message || ERRORS_HE[code] || code); this.code = code; this.status = status; } }
const fold = (s) => String(s || '').normalize('NFC').toLowerCase();
const sha = (s) => crypto.createHash('sha256').update(String(s)).digest('hex');
const qstr = (s) => `'${String(s).replace(/\\/g, '\\\\').replace(/'/g, "\\'")}'`;
const EXT = /(\.[^.\s/\\]{1,10})$/;
// 'a.pdf', 2 -> 'a (2).pdf'; a folder never has an extension (Alex Link's numbered())
function numbered(name, n, isDir = false) { const m = isDir ? null : EXT.exec(name); return m && m.index > 0 ? `${name.slice(0, m.index)} (${n})${m[1]}` : `${name} (${n})`; }
function freeName(name, taken, isDir = false) {
  const used = new Set([...taken].map(fold));
  for (let n = 1; n < 1000; n++) { const c = n === 1 ? name : numbered(name, n, isDir); if (c.length > 255) break; if (!used.has(fold(c))) return c; }
  throw new GErr('io_error', 'no free name');
}
const oldest = (a, b) => String(a.createdTime || '').localeCompare(String(b.createdTime || '')) || String(a.id).localeCompare(String(b.id));
const joinRel = (...xs) => xs.filter(Boolean).join('/');

// drive: the core (lib/drive.js createDrive). Registers itself and returns the executor. worker: false in a process that must not do the jobs (the runner).
function attach(drive, { db, fetchImpl = (...a) => fetch(...a), baseUrl = null, worker = true, pollMs = 5000, retryMs = [700, 2500, 6000], multipartMax = 5 * 1024 * 1024, chunkBytes = 8 * 1024 * 1024, log = (...a) => console.warn('drive-google:', ...a) } = {}) {
  const q = (s) => db.prepare(s);
  const get = (k) => { try { return q('SELECT value FROM settings WHERE key=?').get(k)?.value ?? null; } catch { return null; } };
  const set = (k, v) => q('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
  const del = (...ks) => { for (const k of ks) q('DELETE FROM settings WHERE key=?').run(k); };
  const site = () => (baseUrl ? (typeof baseUrl === 'function' ? baseUrl() : baseUrl) : require('./config').get().site_url).replace(/\/$/, '');
  const redirectUri = () => site() + CALLBACK;
  const configured = () => !!(get(K.client_id) && get(K.secret));
  const rootId = () => get(K.root_id);
  const selected = () => drive.executor()?.name === NAME;

  // ---- availability and the folder state (the state is cached in settings, so the runner process reads the same)
  function availability() {
    const out = (reason) => ({ available: !reason, queueable: !reason, reason: reason || null, reason_he: reason ? (reason === 'auth_failed' ? get(K.error) || REASON_HE.auth_failed : REASON_HE[reason]) : null,
      google: { email: get(K.email), root: get(K.root_name) } });
    if (!configured()) return out('not_configured');
    if (!get(K.refresh)) return out('not_connected');
    if (get(K.status) === 'auth_failed') return out('auth_failed');
    if (!rootId()) return out('no_folder');
    const st = readState(); if (st && st.exists === false) return out('folder_missing');
    return out(null);
  }
  const EMPTY = { configured: false, label: '', kind: 'google_drive', exists: false, writable: false, folders: [], truncated: false, reported_at: null };
  function readState() { try { const s = JSON.parse(get(K.state) || 'null'); return s && s.root_id === rootId() ? s : null; } catch { return null; } }
  function state() {
    if (!rootId() || !get(K.refresh)) return { ...EMPTY };
    const s = readState();
    return s ? { configured: true, label: s.label, kind: 'google_drive', exists: s.exists, writable: s.writable, folders: s.folders || [], truncated: !!s.truncated, reported_at: s.reported_at }
      : { configured: true, label: get(K.root_name) || '', kind: 'google_drive', exists: true, writable: null, folders: [], truncated: true, reported_at: null }; // not read yet: nothing is unmapped on it
  }

  // ---- tokens
  function markFailed(text) { set(K.status, 'auth_failed'); set(K.error, text || REASON_HE.auth_failed); del(K.access, K.access_exp); }
  async function tokenCall(form) {
    let r;
    try { r = await fetchImpl(TOKEN_URL, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' }, body: new URLSearchParams(form).toString() }); } catch (e) { throw new GErr('unavailable', ERRORS_HE.unavailable); }
    let j = {}; try { j = await r.json(); } catch { /* not JSON */ }
    return { ok: r.ok, status: r.status, j };
  }
  let inflight = null;
  async function accessToken(force = false) {
    const tok = get(K.access); const exp = +get(K.access_exp) || 0;
    if (!force && tok && exp - 60000 > Date.now()) return tok;
    if (inflight) return inflight;
    inflight = (async () => {
      const rt = get(K.refresh); if (!rt || !configured()) throw new GErr('auth_failed', REASON_HE.not_connected);
      if (get(K.status) === 'auth_failed') throw new GErr('auth_failed', get(K.error) || REASON_HE.auth_failed);
      const r = await tokenCall({ grant_type: 'refresh_token', refresh_token: rt, client_id: get(K.client_id), client_secret: get(K.secret) });
      if (!r.ok) {
        const code = String(r.j.error || '');
        if (['invalid_grant', 'invalid_client', 'unauthorized_client'].includes(code) || r.status === 401) {
          markFailed(code === 'invalid_grant' ? 'Google ביטל את ההרשאה או שהיא פגה. צריך לחבר מחדש בהגדרות' : 'Google דחה את פרטי ה-OAuth. צריך לבדוק את Client ID ו-Client Secret ולחבר מחדש');
          throw new GErr('auth_failed', get(K.error));
        }
        throw new GErr('unavailable');
      }
      set(K.access, r.j.access_token); set(K.access_exp, Date.now() + (Math.max(60, +r.j.expires_in || 3600) * 1000));
      if (r.j.refresh_token) set(K.refresh, r.j.refresh_token);
      return r.j.access_token;
    })();
    try { return await inflight; } finally { inflight = null; }
  }

  // ---- the API: authorised, retried on 429 / 5xx / network, 401 refreshes once; errors become job codes
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function errorOf(r) {
    let j = {}; try { j = await r.json(); } catch { /* not JSON */ }
    const reason = (j.error && Array.isArray(j.error.errors) && j.error.errors[0] && j.error.errors[0].reason) || '';
    const msg = String((j.error && j.error.message) || r.statusText || r.status).slice(0, 200);
    if (r.status === 404) return new GErr('not_found', undefined, 404);
    if (r.status === 403 && /accessNotConfigured|SERVICE_DISABLED|has not been used in project/.test(JSON.stringify(j))) { const link = /https:\/\/console\.developers\.google\.com\/apis\/api\/sheets\.googleapis\.com\/overview\?project=\d+/.exec(JSON.stringify(j)); return new GErr('sheets_disabled', ERRORS_HE.sheets_disabled + (link ? ': ' + link[0] : ''), 403); }
    if (r.status === 403 && /storageQuotaExceeded|quotaExceeded/.test(reason)) return new GErr('quota', undefined, 403);
    if (r.status === 403 && /rateLimit/i.test(reason)) return Object.assign(new GErr('unavailable'), { retry: true });
    if (r.status === 403) return new GErr('no_access', undefined, 403);
    if (r.status === 429 || r.status >= 500) return Object.assign(new GErr('unavailable'), { retry: true });
    return new GErr('io_error', `${ERRORS_HE.io_error}: ${msg}`, r.status);
  }
  async function call(method, url, { query = null, json = undefined, body = undefined, headers = {}, raw = false, okStatus = null } = {}) {
    const u = new URL(url); if (query) for (const [k, v] of Object.entries(query)) if (v !== undefined && v !== null) u.searchParams.set(k, String(v));
    let refreshed = false;
    for (let attempt = 0; ; attempt++) {
      const tok = await accessToken();
      const h = { Authorization: `Bearer ${tok}`, ...headers };
      let payload = body;
      if (json !== undefined) { h['Content-Type'] = 'application/json; charset=UTF-8'; payload = JSON.stringify(json); }
      let r;
      try { r = await fetchImpl(u.toString(), { method, headers: h, body: payload }); } catch (e) {
        if (attempt < retryMs.length) { await sleep(retryMs[attempt]); continue; }
        throw new GErr('unavailable');
      }
      if (r.status === 401 && !refreshed) { refreshed = true; await accessToken(true); attempt--; continue; }
      if (r.status === 401) { markFailed(); throw new GErr('auth_failed'); }
      if (r.ok || (okStatus && okStatus.includes(r.status))) return raw ? r : (r.status === 204 ? {} : r.json());
      const e = await errorOf(r);
      if (e.retry && attempt < retryMs.length) { await sleep(retryMs[attempt]); continue; }
      throw e;
    }
  }
  const meta = (id) => call('GET', `${API}/files/${encodeURIComponent(id)}`, { query: { fields: FIELDS + ',capabilities(canAddChildren,canTrash,canRename,canMoveItemWithinDrive)', supportsAllDrives: 'true' } });
  async function listQ(qs, { fields = FIELDS, max = 5000, orderBy = null, pageSize = 1000 } = {}) {
    const out = []; let token = null;
    do {
      const r = await call('GET', `${API}/files`, { query: { q: qs, fields: `nextPageToken,files(${fields})`, pageSize, pageToken: token, orderBy, spaces: 'drive', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true' } });
      for (const f of r.files || []) { out.push(f); if (out.length >= max) return { files: out, more: true }; }
      token = r.nextPageToken || null;
    } while (token);
    return { files: out, more: false };
  }
  const children = (parent, extra = '') => listQ(`${qstr(parent)} in parents and trashed = false${extra}`);

  // ---- paths, inside one job (a small cache of the folders seen)
  function ctxOf(root = rootId()) {
    if (!root) throw new GErr('no_root');
    const info = new Map(); // id -> {name, parents, mimeType}
    // the item named `name` in folder `parent` (exact name first, then case-insensitive; the oldest of several); foldersOnly for the parts of a path
    async function child(parent, name, { foldersOnly = false } = {}) {
      const all = (await children(parent, ` and name = ${qstr(name)}${foldersOnly ? ` and mimeType = '${FOLDER}'` : ''}`)).files;
      let hits = all.filter((f) => f.name === name && (!foldersOnly || f.mimeType === FOLDER));
      if (!hits.length) hits = all.filter((f) => fold(f.name) === fold(name) && (!foldersOnly || f.mimeType === FOLDER));
      hits.sort(oldest);
      for (const f of hits) info.set(f.id, { name: f.name, parents: f.parents || [parent], mimeType: f.mimeType });
      return hits.length ? { item: hits[0], count: hits.length } : null;
    }
    async function resolve(rel) {
      if (!rel) return { id: root, item: { id: root, name: '', mimeType: FOLDER }, parent: null, root: true };
      const parts = rel.split('/'); let cur = root; let found = null;
      for (let i = 0; i < parts.length; i++) {
        const last = i === parts.length - 1;
        found = await child(cur, parts[i], { foldersOnly: !last });
        if (!found) throw new GErr('not_found');
        if (!last && found.item.mimeType !== FOLDER) throw new GErr('not_found');
        if (!last) cur = found.item.id;
      }
      return { id: found.item.id, item: found.item, parent: cur, dup: found.count };
    }
    // mkdir -p: each part found (a folder) or created; a FILE with the name of a part is an error, as on the PC
    async function ensureDir(rel) {
      let cur = root, created = false;
      for (const part of rel ? rel.split('/') : []) {
        const f = await child(cur, part, { foldersOnly: true });
        if (f) { cur = f.item.id; created = false; continue; }
        const file = await child(cur, part);
        if (file) throw new GErr('bad_path', `"${part}" הוא קובץ ולא תיקייה`);
        const r = await call('POST', `${API}/files`, { query: { fields: 'id,name,parents', supportsAllDrives: 'true' }, json: { name: part, mimeType: FOLDER, parents: [cur] } });
        info.set(r.id, { name: part, parents: [cur], mimeType: FOLDER }); cur = r.id; created = true;
      }
      return { id: cur, created };
    }
    // the path of an item below the root, by walking its parents; null when the walk never reaches the root
    async function pathOf(id) {
      const names = []; let cur = id;
      for (let depth = 0; depth < 64; depth++) {
        if (cur === root) return names.reverse().join('/');
        let m = info.get(cur);
        if (!m) { try { const r = await meta(cur); m = { name: r.name, parents: r.parents || [], mimeType: r.mimeType }; } catch (e) { if (e.code === 'not_found' || e.code === 'no_access') return null; throw e; } info.set(cur, m); }
        if (!m.parents || !m.parents.length) return null;
        names.push(m.name); cur = m.parents[0];
      }
      return null;
    }
    // THE GUARD: every id that is touched must lie below the root
    async function inside(id) { if (id === root) return ''; const p = await pathOf(id); if (p === null) throw new GErr('outside_root'); return p; }
    const names = async (parent) => (await children(parent)).files.map((f) => f.name);
    return { root, info, child, resolve, ensureDir, pathOf, inside, names };
  }
  const isUnder = async (ctx, id, ancestor) => { let cur = id; for (let d = 0; d < 64; d++) { if (cur === ancestor) return true; if (cur === ctx.root) return false; let m = ctx.info.get(cur); if (!m) { const r = await meta(cur); m = { name: r.name, parents: r.parents || [] }; ctx.info.set(cur, m); } if (!m.parents || !m.parents.length) return false; cur = m.parents[0]; } return false; };

  // ---- the jobs
  async function upload(ctx, dirId, name, f, size, wantSha) {
    const vault = require('./vault');
    const metaBody = { name, parents: [dirId] };
    const h = crypto.createHash('sha256');
    const fields = 'id,name,webViewLink,size,parents';
    if (size <= multipartMax) {
      const bufs = []; let n = 0;
      for await (const c of vault.createReadStream(f.path)) { n += c.length; if (n > size) throw new GErr('sha_mismatch'); h.update(c); bufs.push(c); }
      if (n !== size || h.digest('hex') !== wantSha) throw new GErr('sha_mismatch');
      const b = 'mesimot' + crypto.randomBytes(12).toString('hex');
      const body = Buffer.concat([Buffer.from(`--${b}\r\nContent-Type: application/json; charset=UTF-8\r\n\r\n${JSON.stringify(metaBody)}\r\n--${b}\r\nContent-Type: ${f.mime}\r\n\r\n`), ...bufs, Buffer.from(`\r\n--${b}--`)]);
      return call('POST', `${UPLOAD}/files`, { query: { uploadType: 'multipart', fields, supportsAllDrives: 'true' }, headers: { 'Content-Type': `multipart/related; boundary=${b}` }, body });
    }
    // resumable, in chunks (the bytes never sit in memory as a whole); the sha256 is checked before the LAST chunk, so a corrupt file is never completed
    const start = await call('POST', `${UPLOAD}/files`, { query: { uploadType: 'resumable', fields, supportsAllDrives: 'true' }, json: metaBody, headers: { 'X-Upload-Content-Type': f.mime, 'X-Upload-Content-Length': String(size) }, raw: true });
    const session = start.headers.get('location'); if (!session || !/^https:\/\//.test(session)) throw new GErr('io_error', 'Google Drive לא החזיר כתובת העלאה');
    const cancel = async () => { try { await fetchImpl(session, { method: 'DELETE' }); } catch { /* best effort */ } };
    let sent = 0, buf = Buffer.alloc(0), n = 0, done = null;
    const put = async (chunk, last) => {
      const end = sent + chunk.length - 1;
      for (let attempt = 0; ; attempt++) {
        let r; try { r = await fetchImpl(session, { method: 'PUT', headers: { 'Content-Length': String(chunk.length), 'Content-Range': `bytes ${sent}-${end}/${size}` }, body: chunk }); } catch { r = null; }
        if (r && (r.status === 200 || r.status === 201)) { sent += chunk.length; return r.json(); }
        if (r && r.status === 308 && !last) { sent += chunk.length; return null; }
        if ((!r || r.status >= 500 || r.status === 429) && attempt < retryMs.length) { await sleep(retryMs[attempt]); continue; }
        await cancel(); throw r ? await errorOf(r) : new GErr('unavailable');
      }
    };
    try {
      for await (const c of vault.createReadStream(f.path)) {
        n += c.length; if (n > size) throw new GErr('sha_mismatch'); h.update(c); buf = Buffer.concat([buf, c]);
        while (buf.length >= chunkBytes && sent + buf.length < size) { await put(buf.subarray(0, chunkBytes), false); buf = buf.subarray(chunkBytes); }
      }
      if (n !== size || h.digest('hex') !== wantSha) throw new GErr('sha_mismatch');
      while (buf.length > chunkBytes) { await put(buf.subarray(0, chunkBytes), false); buf = buf.subarray(chunkBytes); }
      done = await put(buf, true);
    } catch (e) { if (!done) await cancel(); throw e; }
    return done;
  }
  const kinds = {
    async save(row, a, ctx) {
      const size = +a.size; if (!Number.isFinite(size) || size < 0) throw new GErr('refused', 'no size');
      if (size > MAX_SAVE) throw new GErr('too_big');
      if (!/^[0-9a-f]{64}$/.test(String(a.sha256 || ''))) throw new GErr('refused', 'no sha256');
      const e = partError(a.name); if (e) throw new GErr('bad_path', e);
      const f = drive.fileOf(row);
      const dir = await ctx.ensureDir(a.dir || '');
      const name = freeName(a.name, await ctx.names(dir.id));
      const up = await upload(ctx, dir.id, name, f, size, a.sha256);
      return { result: { path: joinRel(a.dir, up.name || name), name: up.name || name, size, sha256: a.sha256, web_url: up.webViewLink || null }, top: dir.created };
    },
    async list(row, a, ctx) {
      const limit = Math.max(1, Math.min(+a.limit || LIST_LIMIT, LIST_LIMIT));
      const t = await ctx.resolve(a.path || '');
      if (t.item.mimeType !== FOLDER) throw new GErr('not_found', 'אין תיקייה כזו');
      if (!t.root) await ctx.inside(t.id);
      const { files, more } = await children(t.id);
      const count = new Map(); for (const x of files) count.set(fold(x.name), (count.get(fold(x.name)) || 0) + 1);
      const entries = files.map((x) => ({ name: x.name, dir: x.mimeType === FOLDER, size: x.mimeType === FOLDER || x.size === undefined ? null : +x.size, modified: x.modifiedTime || null }))
        .sort((x, y) => (x.dir === y.dir ? x.name.localeCompare(y.name, 'he', { sensitivity: 'base' }) : x.dir ? -1 : 1));
      const ambiguous = [...new Set(files.filter((x) => count.get(fold(x.name)) > 1).map((x) => x.name))].slice(0, 50);
      return { result: { path: a.path || '', entries: entries.slice(0, limit), total: entries.length, truncated: more || entries.length > limit, ambiguous } };
    },
    async mkdir(row, a, ctx) { const p = a.path; if (!p) throw new GErr('bad_path'); const r = await ctx.ensureDir(p); return { result: { path: p, created: r.created }, top: !p.includes('/') }; },
    async move(row, a, ctx) {
      const src = await ctx.resolve(a.from); await ctx.inside(src.id);
      const isDir = src.item.mimeType === FOLDER;
      const to = a.to_dir || '';
      let dst = null; try { dst = await ctx.resolve(to); } catch (e) { if (e.code !== 'not_found') throw e; }
      if (dst && dst.item.mimeType !== FOLDER) throw new GErr('bad_path', 'היעד הוא קובץ ולא תיקייה');
      if (isDir && dst && (dst.id === src.id || await isUnder(ctx, dst.id, src.id))) throw new GErr('bad_path', 'אי אפשר להעביר תיקייה לתוך עצמה');
      if (dst && dst.id === src.parent) return { result: { from: a.from, path: a.from } }; // already there
      const d = dst ? { id: dst.id } : await ctx.ensureDir(to);
      await ctx.inside(d.id);
      const final = freeName(src.item.name, await ctx.names(d.id), isDir);
      await call('PATCH', `${API}/files/${encodeURIComponent(src.id)}`, { query: { addParents: d.id, removeParents: src.parent, fields: 'id,name,parents', supportsAllDrives: 'true' }, json: final !== src.item.name ? { name: final } : {} });
      return { result: { from: a.from, path: joinRel(to, final) }, top: !a.from.includes('/') || !to };
    },
    async rename(row, a, ctx) {
      const e = partError(a.name); if (e) throw new GErr('bad_path', e);
      const src = await ctx.resolve(a.path); await ctx.inside(src.id);
      const parentRel = a.path.includes('/') ? a.path.slice(0, a.path.lastIndexOf('/')) : '';
      const old = src.item.name;
      if (a.name === old) return { result: { from: a.path, path: a.path } };
      const final = fold(a.name) === fold(old) ? a.name : freeName(a.name, (await children(src.parent)).files.filter((x) => x.id !== src.id).map((x) => x.name), src.item.mimeType === FOLDER);
      await call('PATCH', `${API}/files/${encodeURIComponent(src.id)}`, { query: { fields: 'id,name', supportsAllDrives: 'true' }, json: { name: final } });
      return { result: { from: a.path, path: joinRel(parentRel, final) }, top: !parentRel };
    },
    async delete(row, a, ctx) {
      // only a job made by the owner's "yes" on the confirmation card (lib/confirm.js, kind drive_delete, the same path)
      const c = row.confirm_id ? q('SELECT kind, status, payload FROM confirmations WHERE id=?').get(row.confirm_id) : null;
      let pl = {}; try { pl = JSON.parse((c && c.payload) || '{}'); } catch { /* none */ }
      if (!row.approved_at || !c || c.kind !== 'drive_delete' || c.status !== 'yes' || pl.path !== a.path) throw new GErr('refused');
      const src = await ctx.resolve(a.path); await ctx.inside(src.id);
      try { await call('PATCH', `${API}/files/${encodeURIComponent(src.id)}`, { query: { fields: 'id,trashed', supportsAllDrives: 'true' }, json: { trashed: true } }); } catch (e) { if (['no_access', 'io_error'].includes(e.code)) throw new GErr('recycle_failed'); throw e; }
      return { result: { path: a.path, recycled: true }, top: !a.path.includes('/') };
    },
  };

  // ---- the worker: one job at a time, in creation order
  let chain = Promise.resolve(); const queued = new Set();
  function enqueue(id) {
    if (queued.has(id)) return chain; queued.add(id);
    chain = chain.then(() => runJob(id)).catch((e) => log('job', id, e.message)).finally(() => queued.delete(id));
    return chain;
  }
  async function runJob(id) {
    let row; try { row = drive.getRow(id); } catch { return; }
    if (row.executor !== NAME || row.status !== 'pending') return;
    try { row = drive.claimJob(id); } catch { return; } // another process or call took it
    let out;
    try {
      const av = availability(); if (!av.available) throw new GErr(av.reason === 'no_folder' ? 'no_root' : av.reason === 'folder_missing' ? 'root_missing' : 'auth_failed', av.reason_he);
      const r = await kinds[row.kind](row, JSON.parse(row.args || '{}'), ctxOf());
      out = { ok: true, result: r.result }; if (r.top) setImmediate(() => refreshState().catch(() => {}));
    } catch (e) {
      const code = e instanceof GErr ? e.code : 'io_error';
      if (code === 'not_found' && !(await rootAlive())) out = { ok: false, code: 'root_missing', error: ERRORS_HE.root_missing };
      else out = { ok: false, code, error: String((e instanceof GErr ? e.message : `${ERRORS_HE.io_error}: ${e.message}`) || '').slice(0, 300) };
      if (!(e instanceof GErr)) log('job', id, e.message);
    }
    try { drive.complete(id, out); } catch (e) { log('complete', id, e.message); }
  }
  async function rootAlive() { try { const r = await meta(rootId()); return !r.trashed; } catch (e) { return e.code !== 'not_found'; } }
  async function tick() {
    try {
      if (configured() && get(K.refresh) && get(K.status) !== 'auth_failed' && rootId()) {
        const st = readState(); if (!st || !st.reported_at || Date.now() - Date.parse(st.reported_at) > STATE_EVERY_MS) await refreshState().catch((e) => log('state', e.message));
      }
      if (q("SELECT 1 FROM drive_jobs WHERE executor=? AND status='pending' LIMIT 1").get(NAME)) for (const r of drive.pendingJobs(NAME, 20)) enqueue(r.id);
    } catch (e) { if (db.open) log('tick', e.message); }
  }
  let timer = null, first = null;
  if (worker) { timer = setInterval(() => { if (db.open) tick(); }, pollMs); timer.unref(); first = setTimeout(() => { if (db.open) tick(); }, Math.min(2000, pollMs)); first.unref(); }
  const stop = () => { if (timer) clearInterval(timer); if (first) clearTimeout(first); timer = first = null; };

  // ---- the folder state: the root's name, whether it exists and the names of its top-level folders (the project mapping follows them)
  async function refreshState() {
    const id = rootId(); if (!id || !get(K.refresh)) return state();
    let st;
    try {
      const m = await meta(id);
      if (m.mimeType !== FOLDER || m.trashed) st = { exists: false, writable: false, folders: [], truncated: false, label: m.name || get(K.root_name) || '' };
      else {
        const { files, more } = await listQ(`${qstr(id)} in parents and trashed = false and mimeType = '${FOLDER}'`, { fields: 'id,name,createdTime', max: MAX_FOLDERS + 1 });
        const folders = [...new Set(files.map((f) => f.name).filter((n) => n && !partError(n)))].sort((a, b) => a.localeCompare(b, 'he', { sensitivity: 'base' }));
        st = { exists: true, writable: m.capabilities ? m.capabilities.canAddChildren !== false : true, folders: folders.slice(0, MAX_FOLDERS), truncated: more || folders.length > MAX_FOLDERS, label: m.name };
        if (m.name && m.name !== get(K.root_name)) set(K.root_name, m.name);
      }
    } catch (e) { if (e.code !== 'not_found') throw e; st = { exists: false, writable: false, folders: [], truncated: false, label: get(K.root_name) || '' }; }
    set(K.state, JSON.stringify({ ...st, root_id: id, reported_at: now() }));
    const out = state();
    if (selected() && out.configured && out.exists) { try { drive.automap(out); } catch (e) { log('automap', e.message); } }
    return out;
  }

  // ---- the owner's settings (his web session only; the routes check it)
  function view() {
    const av = availability();
    return { configured: configured(), client_id: get(K.client_id) || '', has_secret: !!get(K.secret), connected: !!get(K.refresh) && get(K.status) !== 'auth_failed', email: get(K.email) || null,
      status: get(K.refresh) ? (get(K.status) || 'connected') : 'not_connected', error_he: get(K.status) === 'auth_failed' ? get(K.error) || REASON_HE.auth_failed : null,
      root: rootId() ? { id: rootId(), name: get(K.root_name) || '' } : null, redirect_uri: redirectUri(), selected: selected(), available: av.available, reason_he: av.reason_he, state: state() };
  }
  function setClient(b = {}) {
    const id = b.client_id === undefined ? null : String(b.client_id).trim();
    const secret = b.client_secret === undefined || b.client_secret === null || String(b.client_secret).trim() === '' ? null : String(b.client_secret).trim();
    if (id !== null && !/^[\w.-]{6,200}\.apps\.googleusercontent\.com$/.test(id)) throw new GErr('bad_input', 'Client ID לא תקין (מסתיים ב-.apps.googleusercontent.com)');
    if (secret !== null && !/^[\x21-\x7e]{6,200}$/.test(secret)) throw new GErr('bad_input', 'Client Secret לא תקין');
    if (id !== null && id !== get(K.client_id)) { if (get(K.client_id)) forget(); set(K.client_id, id); } // the tokens belong to the old client
    if (secret !== null) set(K.secret, secret);
    return view();
  }
  // the start of the OAuth flow: a random state, bound to the owner's session (only its hash is stored), one use, 15 minutes
  function authStart(sessionCookie) {
    if (!configured()) throw new GErr('not_configured', REASON_HE.not_configured);
    if (!sessionCookie) throw new GErr('state', OAUTH_HE.state);
    const st = crypto.randomBytes(32).toString('base64url');
    set(K.oauth, JSON.stringify({ h: sha(st), s: sha(sessionCookie), exp: Date.now() + OAUTH_TTL_MS }));
    const u = new URL(AUTH_URL);
    for (const [k, v] of Object.entries({ client_id: get(K.client_id), redirect_uri: redirectUri(), response_type: 'code', scope: SCOPE, access_type: 'offline', prompt: 'consent', include_granted_scopes: 'true', state: st })) u.searchParams.set(k, v);
    return { url: u.toString() };
  }
  // GET /api/drive/google/callback: {ok} or {ok: false, code}; never throws (the route redirects back to Settings)
  async function authCallback(query = {}, sessionCookie) {
    let saved = null; try { saved = JSON.parse(get(K.oauth) || 'null'); } catch { /* none */ }
    const stOk = saved && query.state && sessionCookie && saved.exp > Date.now() && crypto.timingSafeEqual(Buffer.from(sha(query.state)), Buffer.from(saved.h)) && crypto.timingSafeEqual(Buffer.from(sha(sessionCookie)), Buffer.from(saved.s));
    if (!stOk) return { ok: false, code: 'state' };
    del(K.oauth); // one use
    if (query.error) return { ok: false, code: 'denied' };
    if (!query.code || !configured()) return { ok: false, code: 'exchange' };
    let r; try { r = await tokenCall({ grant_type: 'authorization_code', code: String(query.code), client_id: get(K.client_id), client_secret: get(K.secret), redirect_uri: redirectUri() }); } catch { return { ok: false, code: 'exchange' }; }
    if (!r.ok || !r.j.access_token) return { ok: false, code: 'exchange' };
    if (r.j.scope && !String(r.j.scope).split(' ').includes(SCOPE)) return { ok: false, code: 'scope' };
    const prevEmail = get(K.email);
    if (r.j.refresh_token) set(K.refresh, r.j.refresh_token);
    if (!get(K.refresh)) return { ok: false, code: 'exchange' };
    set(K.access, r.j.access_token); set(K.access_exp, Date.now() + (Math.max(60, +r.j.expires_in || 3600) * 1000)); set(K.status, 'connected'); del(K.error);
    try {
      const about = await call('GET', `${API}/about`, { query: { fields: 'user(emailAddress,displayName)' } });
      const email = (about.user && about.user.emailAddress) || '';
      if (email) set(K.email, email);
      if (prevEmail && email && prevEmail !== email) del(K.root_id, K.root_name, K.state); // another account: its folder is not this one
    } catch (e) { log('about', e.message); }
    if (rootId()) { try { await refreshState(); } catch (e) { log('state', e.message); } }
    return { ok: true };
  }
  // the folders at the top of his My Drive, for the picker
  async function rootFolders() {
    const { files, more } = await listQ(`'root' in parents and trashed = false and mimeType = '${FOLDER}'`, { fields: 'id,name,createdTime', max: 500, orderBy: 'name' });
    return { folders: files.sort(oldest).sort((a, b) => a.name.localeCompare(b.name, 'he', { sensitivity: 'base' })).map((f) => ({ id: f.id, name: f.name })), truncated: more };
  }
  async function setRoot(b = {}) {
    let id = b.id ? String(b.id).trim() : null;
    if (!id && b.name) {
      const name = String(b.name).trim(); const all = (await rootFolders()).folders;
      const hit = all.filter((f) => f.name === name)[0] || all.filter((f) => fold(f.name) === fold(name))[0];
      if (!hit) throw new GErr('not_found', `לא נמצאה תיקייה בשם "${name}" ב-My Drive`);
      id = hit.id;
    }
    if (!id || !/^[\w-]{5,200}$/.test(id)) throw new GErr('bad_input', 'חסרה תיקייה');
    const m = await meta(id);
    if (m.mimeType !== FOLDER || m.trashed) throw new GErr('bad_input', 'זו לא תיקייה');
    set(K.root_id, m.id || id); set(K.root_name, m.name || ''); del(K.state);
    if (b.select !== false) set('drive_executor', NAME); // choosing the folder chooses Google Drive for the work folder
    await refreshState();
    return view();
  }
  function forget() { del(K.refresh, K.access, K.access_exp, K.email, K.status, K.error, K.root_id, K.root_name, K.state, K.oauth); if (get('drive_executor') === NAME) del('drive_executor'); }
  async function disconnect() {
    const rt = get(K.refresh);
    if (rt) { try { await fetchImpl(`${REVOKE_URL}?token=${encodeURIComponent(rt)}`, { method: 'POST', headers: { 'Content-Type': 'application/x-www-form-urlencoded' } }); } catch { /* best effort: the token is forgotten here anyway */ } }
    forget();
    return view();
  }

  // ---- read-only: the text of a document, and a search below the root
  async function read({ path: rel, offset = 0, max_chars = TEXT_DEFAULT } = {}) {
    const ctx = ctxOf(); const t = await ctx.resolve(rel); await ctx.inside(t.id);
    const it = t.item; const mime = it.mimeType;
    if (mime === FOLDER) throw new GErr('is_folder');
    if (mime === SHORTCUT) throw new GErr('shortcut');
    let text = '', status = 'ok', note = null;
    if (EXPORTS[mime]) {
      const r = await call('GET', `${API}/files/${encodeURIComponent(t.id)}/export`, { query: { mimeType: EXPORTS[mime] }, raw: true });
      text = Buffer.from(await r.arrayBuffer()).toString('utf8').replace(/^﻿/, '');
      if (mime.endsWith('spreadsheet')) note = 'גיליון ראשון בלבד';
    } else if (/^application\/vnd\.google-apps\./.test(mime)) throw new GErr('unsupported');
    else {
      if ((+it.size || 0) > READ_MAX) throw new GErr('too_big', `הקובץ גדול מ-${READ_MAX / 1048576} MB לקריאה`);
      const r = await call('GET', `${API}/files/${encodeURIComponent(t.id)}`, { query: { alt: 'media', supportsAllDrives: 'true' }, raw: true });
      const buf = Buffer.from(await r.arrayBuffer());
      if (buf.length > READ_MAX) throw new GErr('too_big');
      const vault = require('./vault'); const dir = vault.tmpDir('gd-');
      try {
        const safe = (it.name || 'file').replace(/[^\w.\-א-ת]+/g, '_').slice(-120) || 'file';
        const file = path.join(dir, safe); fs.writeFileSync(file, buf, { mode: 0o600 });
        const x = await require('./docs').extract(file, it.name, mime);
        if (x.email) { const e = x.email; text = [e.subject && `Subject: ${e.subject}`, e.from && `From: ${e.from}`, (e.to || []).length && `To: ${e.to.join(', ')}`, e.date && `Date: ${e.date}`, '', e.body || ''].filter((v) => v !== false && v !== undefined && v !== null).join('\n'); }
        else text = (x.pages || []).map((p, i, a) => (a.length > 1 ? `--- ${i + 1} ---\n${p}` : p)).join('\n\n');
        status = x.text_status || 'ok'; note = x.note || null;
        if (status === 'unsupported') throw new GErr('unsupported');
      } finally { fs.rmSync(dir, { recursive: true, force: true }); }
    }
    const max = Math.max(500, Math.min(+max_chars || TEXT_DEFAULT, TEXT_MAX)); const off = Math.max(0, +offset || 0);
    const part = text.slice(off, off + max);
    return { path: rel, name: it.name, mime, size: it.size !== undefined ? +it.size : null, modified: it.modifiedTime || null, web_url: it.webViewLink || null, ambiguous: t.dup > 1 ? t.dup : undefined,
      text_status: status, note, total_chars: text.length, offset: off, text: part, truncated: off + part.length < text.length, next_offset: off + part.length < text.length ? off + part.length : null };
  }
  async function search({ q: query, path: base = '', limit = 20, names_only = false } = {}) {
    const s = String(query || '').trim(); if (s.length < 2) throw new GErr('bad_input', 'חיפוש של שני תווים לפחות');
    const ctx = ctxOf(); const top = base ? await ctx.resolve(base) : { id: ctx.root, root: true, item: { mimeType: FOLDER } };
    if (top.item.mimeType !== FOLDER) throw new GErr('not_found', 'אין תיקייה כזו');
    if (!top.root) await ctx.inside(top.id);
    const want = Math.max(1, Math.min(+limit || 20, 50));
    const cond = names_only ? `name contains ${qstr(s)}` : `(name contains ${qstr(s)} or fullText contains ${qstr(s)})`;
    const out = []; let token = null, pages = 0, skipped = 0;
    do {
      const r = await call('GET', `${API}/files`, { query: { q: `trashed = false and ${cond}`, fields: `nextPageToken,files(${FIELDS})`, pageSize: 100, pageToken: token, spaces: 'drive', supportsAllDrives: 'true', includeItemsFromAllDrives: 'true' } });
      for (const f of r.files || []) {
        if (out.length >= want) break;
        if (f.id === ctx.root) continue;
        if (!ctx.info.has(f.id)) ctx.info.set(f.id, { name: f.name, parents: f.parents || [], mimeType: f.mimeType });
        const p = await ctx.pathOf(f.id); // THE GUARD: only items below the root (and below the project folder when one is given)
        if (p === null || (base && !(p === base || p.startsWith(base + '/')))) { skipped++; continue; }
        out.push({ path: p, name: f.name, dir: f.mimeType === FOLDER, mime: f.mimeType, size: f.size !== undefined ? +f.size : null, modified: f.modifiedTime || null, web_url: f.webViewLink || null });
      }
      token = r.nextPageToken || null; pages++;
    } while (token && out.length < want && pages < 5);
    return { q: s, base: base || '', results: out, more: !!token && out.length >= want, ...(skipped ? { outside_skipped: skipped } : {}) };
  }

  // ---- GOOGLE SHEETS (the routines' tables, lib/routines.js): create a sheet in a folder below the root, read it, append rows, update a range.
  // Only sheets below the root (the same guard as every other job); the cells are written as the owner would type them (USER_ENTERED: dates and numbers stay dates and numbers).
  async function sheetOf({ id = null, path: rel = '' } = {}) {
    const ctx = ctxOf(); let it;
    if (id) { it = await meta(String(id)); if (it.trashed) throw new GErr('not_found'); }
    else { if (!rel) throw new GErr('bad_input', 'חסר גיליון (path או id)'); it = (await ctx.resolve(rel)).item; }
    if (it.mimeType !== SHEET) throw new GErr('not_sheet');
    const p = await ctx.inside(it.id);
    return { id: it.id, name: it.name, path: p, web_url: it.webViewLink || `https://docs.google.com/spreadsheets/d/${it.id}/edit` };
  }
  const RANGE = /^(?:(?:'[^']{1,100}'|[^!'\s][^!]{0,99})!)?(?:[A-Za-z]{1,3}\d{0,7})(?::[A-Za-z]{1,3}\d{0,7})?$|^(?:'[^']{1,100}'|[^!'\s][^!]{0,99})$/;
  const rangeOk = (r) => { const s = String(r || '').trim(); if (!s || s.length > 140 || !RANGE.test(s)) throw new GErr('bad_range'); return s; };
  const cells = (rows) => {
    if (!Array.isArray(rows) || !rows.length) throw new GErr('bad_input', 'חסרות שורות (מערך של מערכים)');
    if (rows.length > 500) throw new GErr('bad_input', 'עד 500 שורות בפעם אחת');
    return rows.map((r) => (Array.isArray(r) ? r : [r]).slice(0, 60).map((v) => (v === null || v === undefined ? '' : typeof v === 'number' || typeof v === 'boolean' ? v : String(v).slice(0, 5000))));
  };
  const tabsInfo = async (id) => ((await call('GET', `${SHEETS}/${encodeURIComponent(id)}`, { query: { fields: 'sheets.properties(sheetId,title,rightToLeft,gridProperties(rowCount,columnCount,frozenRowCount))' } })).sheets || []).map((x) => x.properties);
  const tabsOf = async (id) => (await tabsInfo(id)).map((x) => x.title);
  // A HEBREW SHEET READS RIGHT TO LEFT: Google makes every new sheet left to right. A sheet with a Hebrew name, headers or cells gets its tabs right to left, the
  // Israeli locale (dates as 31/12/2026) and Jerusalem time; at creation also a bold, frozen header row. Done at creation, and healed when a Hebrew sheet is written
  // or read by a caller that may write (an older sheet).
  const hebrew = (...v) => v.some((x) => /[\u0590-\u05FF]/.test(typeof x === 'string' ? x : JSON.stringify(x ?? '')));
  async function rtl(id, { tabs = null, header = false } = {}) {
    const all = tabs || await tabsInfo(id);
    const req = all.filter((t) => !t.rightToLeft).map((t) => ({ updateSheetProperties: { properties: { sheetId: t.sheetId, rightToLeft: true }, fields: 'rightToLeft' } }));
    if (!req.length && !header) return false;
    req.unshift({ updateSpreadsheetProperties: { properties: { locale: 'iw_IL', timeZone: 'Asia/Jerusalem' }, fields: 'locale,timeZone' } });
    if (header && all[0]) {
      const sid = all[0].sheetId;
      req.push({ updateSheetProperties: { properties: { sheetId: sid, gridProperties: { frozenRowCount: 1 } }, fields: 'gridProperties.frozenRowCount' } });
      req.push({ repeatCell: { range: { sheetId: sid, startRowIndex: 0, endRowIndex: 1 }, cell: { userEnteredFormat: { textFormat: { bold: true }, backgroundColor: { red: 0.93, green: 0.94, blue: 0.96 } } }, fields: 'userEnteredFormat(textFormat.bold,backgroundColor)' } });
    }
    await call('POST', `${SHEETS}/${encodeURIComponent(id)}:batchUpdate`, { json: { requests: req } });
    return true;
  }
  const heal = async (id, ...v) => { if (!hebrew(...v)) return; try { const t = await tabsInfo(id); if (t.some((x) => !x.rightToLeft)) await rtl(id, { tabs: t }); } catch { /* the direction is a nicety: never fail the write for it */ } };
  async function sheetCreate({ dir = '', name, headers = null } = {}) {
    const n = String(name || '').trim(); if (!n) throw new GErr('bad_input', 'חסר שם לגיליון');
    const ctx = ctxOf(); const d = await ctx.ensureDir(dir || '');
    const same = await ctx.child(d.id, n);
    if (same) { const s = await sheetOf({ id: same.item.id }); return { ...s, created: false, exists: true, note: 'A file with this name already exists in that folder: it was NOT created again. Use it (if it is a sheet) or choose another name.' }; }
    const r = await call('POST', `${API}/files`, { query: { fields: FIELDS, supportsAllDrives: 'true' }, json: { name: n, mimeType: SHEET, parents: [d.id] } });
    const head = Array.isArray(headers) ? headers : headers ? String(headers).split(',').map((x) => x.trim()) : [];
    if (head.length) await call('PUT', `${SHEETS}/${encodeURIComponent(r.id)}/values/${encodeURIComponent('A1')}`, { query: { valueInputOption: 'USER_ENTERED' }, json: { values: cells([head]) } });
    if (hebrew(n, head)) { try { await rtl(r.id, { header: head.length > 0 }); } catch { /* the direction is a nicety */ } }
    return { id: r.id, name: n, path: joinRel(dir, n), web_url: r.webViewLink || `https://docs.google.com/spreadsheets/d/${r.id}/edit`, created: true, headers: head };
  }
  // the code's check after a routine saved a file: is it there (not in the trash)
  async function exists({ path: rel } = {}) {
    try { const r = await ctxOf().resolve(rel); return { exists: !r.root && !r.item.trashed, id: r.item.id }; }
    catch (e) { if (e.code === 'not_found') return { exists: false }; throw e; }
  }
  async function sheetRead({ id, path: rel, range = '', max_rows = 500, heal: mayHeal = false } = {}) {
    const s = await sheetOf({ id, path: rel }); const tabs = await tabsOf(s.id);
    const rg = range ? rangeOk(range) : `'${String(tabs[0] || 'Sheet1').replace(/'/g, "''")}'`;
    const r = await call('GET', `${SHEETS}/${encodeURIComponent(s.id)}/values/${encodeURIComponent(rg)}`, { query: { valueRenderOption: 'FORMATTED_VALUE' } });
    const rows = r.values || []; const max = Math.max(1, Math.min(+max_rows || 500, 5000));
    if (mayHeal) await heal(s.id, s.name, rows.slice(0, 20));
    return { ...s, tabs, range: r.range || rg, rows: rows.slice(0, max), total_rows: rows.length, truncated: rows.length > max, note: 'Row 1 of the range is row ' + (/!?[A-Z]+(\d+)/.exec(String(r.range || ''))?.[1] || '1') + ' of the sheet: count from it for update ranges.' };
  }
  async function sheetAppend({ id, path: rel, rows, tab = '' } = {}) {
    const s = await sheetOf({ id, path: rel }); const vals = cells(rows);
    const t = tab ? String(tab) : (await tabsOf(s.id))[0] || 'Sheet1';
    const r = await call('POST', `${SHEETS}/${encodeURIComponent(s.id)}/values/${encodeURIComponent(`'${t.replace(/'/g, "''")}'!A1`)}:append`, { query: { valueInputOption: 'USER_ENTERED', insertDataOption: 'INSERT_ROWS' }, json: { values: vals } });
    await heal(s.id, s.name, vals);
    return { ...s, appended: vals.length, range: r.updates?.updatedRange || null };
  }
  async function sheetUpdate({ id, path: rel, range, rows } = {}) {
    const s = await sheetOf({ id, path: rel }); const vals = cells(rows); const rg = rangeOk(range);
    const r = await call('PUT', `${SHEETS}/${encodeURIComponent(s.id)}/values/${encodeURIComponent(rg)}`, { query: { valueInputOption: 'USER_ENTERED' }, json: { values: vals } });
    await heal(s.id, s.name, vals);
    return { ...s, updated_cells: r.updatedCells || 0, range: r.updatedRange || rg };
  }

  const ex = {
    name: NAME, title_he: 'Google Drive', trash_he: 'לסל של Google Drive', errors: ERRORS_HE,
    availability, state, kick: worker ? (id) => { enqueue(id); } : undefined,
    read, search, exists, sheetCreate, sheetRead, sheetAppend, sheetUpdate, refreshState, tick, enqueue, runJob, stop, idle: () => chain,
    view, setClient, authStart, authCallback, rootFolders, setRoot, disconnect, redirectUri, OAUTH_HE,
  };
  drive.register(ex);
  return ex;
}

module.exports = { attach, NAME, SCOPE, CALLBACK, REASON_HE, ERRORS_HE, OAUTH_HE, GErr, numbered, freeName, qstr, K };
