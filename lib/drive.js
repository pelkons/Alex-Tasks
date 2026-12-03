'use strict';
// THE WORK FOLDER (drive jobs, docs/OUTLOOK-INGEST.md "Work folder", docs/GOOGLE-DRIVE.md). The owner has ONE work folder; inside it each project has its folder.
//  * Every action is a JOB in drive_jobs: save (a file of the site goes into a project folder), list, mkdir, move, rename, delete. An EXECUTOR does the jobs:
//    this module never assumes which one. Alex Link on the owner's PC (lib/drive-device.js: signed jobs over the Tailscale listener; the cloud client on the PC
//    syncs the folder) or Google Drive through its API from this server (lib/drive-google.js). Each registers itself:
//    drive.register({ name, availability, state, onCreate?, kick?, trash_he, errors?, read?, search? }); the setting drive_executor picks the one for new jobs.
//  * read and search (the text of a document, a search below the work folder) are read-only and direct, not jobs: only an executor that has them (Google Drive).
//  * Write jobs are made only for the owner: his web session, or the assistant inside a run that answers his chat message. Deletion is never direct: the owner
//    gets a confirmation card, and only his "yes" creates the delete job (it carries the approval, and Alex Link moves the item to the Windows Recycle Bin).
//  * When a job ends, the owner gets ONE short Hebrew line in the place he asked (main chat, task or project chat); a batch of files gets one line together.
const crypto = require('crypto');
const { now, alterAdd } = require('./db');
const { bad, missing, HttpError } = require('./store');

const KINDS = ['save', 'list', 'mkdir', 'move', 'rename', 'delete'];
const FINAL = ['done', 'failed', 'cancelled'];
const TTL_MS = 3 * 86400000; // a job nobody collected fails after 3 days
const CLAIM_TIMEOUT_MS = 2 * 3600000; // a claimed job without a result fails after 2 hours
const MAX_SAVE = 200 * 1024 * 1024;
const MAX_FOLDERS = 500;
const LIST_LIMIT = 300;
const WAIT_MS = 25000;
const CHAT_TRIGGERS = ['chat', 'task_chat', 'entity_chat', 'routine']; // 'routine': a standing job the owner set up and turned on (lib/routines.js); its plan phase ('routine_plan') may not write
const httpErr = (status, msg) => new HttpError(status, msg);

// ---- paths: always relative to the work folder, '/' as the separator. An executor enforces them again (Alex Link: src/alexconn/drive.py).
const RESERVED = /^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$/i;
const BAD_CHARS = /[<>:"|?*\u0000-\u001f]/;
function partError(p) {
  if (!p) return 'רכיב ריק בנתיב';
  if (p === '.' || p === '..') return 'אסור . או .. בנתיב';
  if (BAD_CHARS.test(p)) return `תו אסור בשם "${p}" (אסור < > : " | ? *)`;
  if (/^\s|\s$|\.$/.test(p)) return `שם לא יכול להתחיל ברווח או להסתיים ברווח או בנקודה: "${p}"`;
  if (RESERVED.test(p)) return `השם "${p}" שמור ב-Windows`;
  if (p.length > 255) return 'שם ארוך מדי';
  return null;
}
// '' = the root. Throws 400 on an absolute path, a drive letter, a UNC path, "..", reserved names and forbidden characters.
function normPath(v, { allowRoot = true } = {}) {
  const s = String(v ?? '').trim().replace(/\\/g, '/');
  if (/^[a-zA-Z]:/.test(s) || s.startsWith('/')) throw bad(`נתיב לא תקין: ${s}. הנתיב יחסי לתיקיית העבודה, בלי אות כונן ובלי / בהתחלה`);
  const parts = s.split('/');
  if (parts[parts.length - 1] === '') parts.pop();
  if (!parts.length) { if (!allowRoot) throw bad('חסר נתיב'); return ''; }
  for (const p of parts) { const e = partError(p); if (e) throw bad(`נתיב לא תקין: ${e}`); }
  const out = parts.join('/');
  if (out.length > 400) throw bad('הנתיב ארוך מדי');
  return out;
}
const joinPath = (...xs) => normPath(xs.filter((x) => x !== null && x !== undefined && x !== '').join('/'));
const extOf = (s) => { const m = /(\.[^.\s/\\]{1,10})$/.exec(String(s || '')); return m ? m[1] : ''; };
// a name made safe for Windows (the original names of mail attachments are anything)
function safeName(n, fallback = 'file') {
  let s = String(n ?? '').normalize('NFC').replace(/[\\/]/g, '_').replace(/[<>:"|?*\u0000-\u001f]/g, '_').replace(/\s+/g, ' ').trim().replace(/[. ]+$/, '');
  if (!s || s === '.' || s === '..') s = fallback;
  if (RESERVED.test(s)) s = '_' + s;
  if (s.length > 200) { const ext = extOf(s); s = s.slice(0, 200 - ext.length).trim() + ext; }
  return s;
}
// a requested new name keeps the original extension when it has none of its own
const withExt = (name, orig) => { const s = safeName(name); return !extOf(s) && extOf(orig) ? s + extOf(orig) : s; };
// folder names compared for the project mapping: exact after this normalisation, never fuzzy
function normName(s) {
  return String(s || '').normalize('NFC').replace(/־/g, ' ').replace(/[֑-ׇ]/g, '').replace(/["'`׳״‘’“”]/g, '')
    .replace(/[-_.–—]+/g, ' ').replace(/\s+/g, ' ').trim().toLowerCase();
}
const verLt = (a, b) => { const x = String(a || '0').split('.').map((n) => parseInt(n, 10) || 0), y = String(b).split('.').map((n) => parseInt(n, 10) || 0); for (let i = 0; i < 3; i++) { if ((x[i] || 0) !== (y[i] || 0)) return (x[i] || 0) < (y[i] || 0); } return false; };

const KIND_NAME = { onedrive_business: 'OneDrive', onedrive_personal: 'OneDrive', google_drive: 'Google Drive', dropbox: 'Dropbox' };
const inWhere = (kind) => (KIND_NAME[kind] ? `ב-${KIND_NAME[kind]}` : 'בתיקיית העבודה');
const fromWhere = (kind) => (KIND_NAME[kind] ? `מ-${KIND_NAME[kind]}` : 'מתיקיית העבודה');
// the generic texts of the result codes; an executor may word its own (executor.errors), e.g. Alex Link's "refused"
const ERR_HE = {
  not_found: 'הקובץ או התיקייה לא נמצאו', bad_path: 'הנתיב לא תקין', outside_root: 'הנתיב מחוץ לתיקיית העבודה', no_root: 'לא נבחרה תיקיית עבודה',
  root_missing: 'תיקיית העבודה לא נמצאת', too_big: 'הקובץ גדול מ-200 MB', sha_mismatch: 'הקובץ הגיע פגום, לא נשמר', refused: 'הבקשה נדחתה (החתימה או האישור לא תקינים)',
  io_error: 'שגיאת קריאה או כתיבה', locked: 'הקובץ פתוח בתוכנה אחרת', recycle_failed: 'ההעברה לסל המיחזור נכשלה', download_failed: 'הורדת הקובץ מהאתר נכשלה',
  expired: 'הבקשה לא בוצעה תוך 3 ימים', no_answer: 'לא התקבלה תוצאה', cancelled: 'הבקשה בוטלה', no_access: 'אין הרשאה לתיקייה', quota: 'אין מספיק מקום',
};
const REASON_HE = { no_executor: 'תיקיית העבודה לא מחוברת', no_read: 'קריאת מסמכים מתיקיית העבודה אפשרית רק דרך Google Drive', no_search: 'חיפוש בתיקיית העבודה אפשרי רק דרך Google Drive', no_sheetCreate: 'גיליונות אפשריים רק דרך Google Drive', no_sheetRead: 'גיליונות אפשריים רק דרך Google Drive', no_sheetAppend: 'גיליונות אפשריים רק דרך Google Drive', no_sheetUpdate: 'גיליונות אפשריים רק דרך Google Drive' }; // an executor gives its own reasons (reason_he) with availability()

function migrate(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS drive_jobs (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, args TEXT NOT NULL DEFAULT '{}', status TEXT NOT NULL DEFAULT 'pending', executor TEXT NOT NULL DEFAULT 'device',
    result TEXT, error TEXT, error_code TEXT, device_id INTEGER, created_at TEXT NOT NULL, expires_at TEXT NOT NULL, claimed_at TEXT, done_at TEXT, origin TEXT NOT NULL DEFAULT '{}',
    requested_by INTEGER, approved_at TEXT, confirm_id INTEGER, sig TEXT NOT NULL DEFAULT '', file_id INTEGER, project_id INTEGER, batch TEXT, waiting_until TEXT, noted INTEGER NOT NULL DEFAULT 0);
    CREATE INDEX IF NOT EXISTS drive_jobs_status ON drive_jobs(status);`);
  alterAdd(db, 'drive_jobs', 'executor', "TEXT NOT NULL DEFAULT 'device'"); // device_id / sig: used by the executor that needs them (Alex Link)
  alterAdd(db, 'projects', 'drive_folder', 'TEXT'); alterAdd(db, 'projects', 'drive_folder_by', 'TEXT'); // by: auto | owner | created
  alterAdd(db, 'files', 'drive_path', 'TEXT'); alterAdd(db, 'files', 'drive_url', 'TEXT'); alterAdd(db, 'files', 'drive_saved_at', 'TEXT');
  // every sheet write of a run (append / update), so the code can check afterwards that the rows are really there (routines: lib/runner.js verifyRun)
  db.exec('CREATE TABLE IF NOT EXISTS sheet_writes (id INTEGER PRIMARY KEY, run_id INTEGER, kind TEXT NOT NULL, sheet_id TEXT, sheet_name TEXT, range TEXT, rows TEXT NOT NULL, at TEXT NOT NULL); CREATE INDEX IF NOT EXISTS idx_sheet_writes_run ON sheet_writes(run_id);');
}

function createDrive({ db, store, confirm = null, siteUrl = null, waitMs = WAIT_MS, pollMs = 250 }) {
  migrate(db);
  const q = (s) => db.prepare(s);
  const getRow = (id) => { const r = q('SELECT * FROM drive_jobs WHERE id=?').get(id); if (!r) throw missing('הבקשה לא נמצאה'); return r; };
  const site = () => { try { return siteUrl ? siteUrl() : require('./config').siteUrl(db); } catch { return ''; } };

  // ---- the executor: who does the jobs. Several may be registered; the setting drive_executor picks one (default: the first registered).
  // executor = { name, title_he, availability() -> {available, queueable, reason, reason_he, ...}, state() -> {configured, label, kind, exists, writable,
  //   folders, truncated, reported_at} | null, onCreate(row)? -> {sig}?, kick(id)?, trash_he ('לסל המיחזור של המחשב'), errors? {code: Hebrew} }
  const executors = new Map();
  function register(ex) { if (!ex || !ex.name || typeof ex.availability !== 'function' || typeof ex.state !== 'function') throw new Error('drive executor: name, availability() and state() are required'); executors.set(ex.name, ex); return ex; }
  function executor() {
    let want = null; try { want = q("SELECT value FROM settings WHERE key='drive_executor'").get()?.value || null; } catch { /* no settings table in a bare test db */ }
    return (want && executors.get(want)) || executors.values().next().value || null;
  }
  const executorList = () => [...executors.values()].map((x) => ({ name: x.name, title_he: x.title_he || x.name }));
  // the owner's choice in Settings (his web session only: the route checks it)
  function setExecutor(name) {
    if (!executors.has(String(name || ''))) throw bad('אין כזה ביצוע לתיקיית העבודה');
    q("INSERT INTO settings (key,value) VALUES ('drive_executor',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(String(name));
    const st = folderState(); if (st && st.configured && st.exists) { try { automap(st); } catch { /* the mapping follows on its next report */ } }
    return status();
  }
  function availability() {
    const ex = executor();
    if (!ex) return { available: false, queueable: false, reason: 'no_executor', reason_he: REASON_HE.no_executor, executor: null };
    const av = ex.availability() || {};
    return { ...av, available: !!av.available, queueable: !!(av.available || av.queueable), reason: av.reason || null, reason_he: av.reason_he || null, executor: ex.name };
  }
  const folderState = () => { const ex = executor(); try { return ex ? ex.state() : null; } catch { return null; } };
  const kindNow = () => folderState()?.kind || null;
  const trashHe = () => executor()?.trash_he || 'לסל';
  const errHe = (code, exName) => (executors.get(exName)?.errors || {})[code] || ERR_HE[code];

  // ---- project <-> folder: exact or normalised name/alias match, one to one; the owner's own choice is never changed
  function automap(st = folderState()) {
    if (!st || !st.configured) return { changed: 0 };
    const byNorm = new Map(); for (const f of st.folders) { const k = normName(f); if (!byNorm.has(k)) byNorm.set(k, []); byNorm.get(k).push(f); }
    const projects = q('SELECT id, name_he, aliases, drive_folder, drive_folder_by FROM projects WHERE is_default=0').all();
    const fixed = new Set(projects.filter((p) => p.drive_folder && p.drive_folder_by && p.drive_folder_by !== 'auto').map((p) => normName(p.drive_folder)));
    const want = new Map(); // project id -> folder
    const claims = new Map(); // folder -> count of projects
    for (const p of projects) {
      if (p.drive_folder_by && p.drive_folder_by !== 'auto') continue;
      let names = [p.name_he]; try { names = names.concat(JSON.parse(p.aliases || '[]')); } catch { /* bad aliases */ }
      const hits = new Set(); for (const n of names) for (const f of byNorm.get(normName(n)) || []) hits.add(f);
      if (hits.size !== 1) continue;
      const f = [...hits][0]; if (fixed.has(normName(f))) continue;
      want.set(p.id, f); claims.set(f, (claims.get(f) || 0) + 1);
    }
    let changed = 0;
    for (const p of projects) {
      if (p.drive_folder_by && p.drive_folder_by !== 'auto') continue;
      const f = want.get(p.id); const ok = f && claims.get(f) === 1 ? f : null;
      if (ok && ok !== p.drive_folder) { q("UPDATE projects SET drive_folder=?, drive_folder_by='auto' WHERE id=?").run(ok, p.id); changed++; }
      else if (!ok && p.drive_folder && !st.truncated) { q('UPDATE projects SET drive_folder=NULL, drive_folder_by=NULL WHERE id=?').run(p.id); changed++; }
    }
    return { changed };
  }
  // the owner's choice on the site (null / '' = back to the automatic match)
  function setMapping(actor, projectRef, folder) {
    const p = store.findProject(projectRef);
    if (p.is_default) throw bad('לפרויקט "לא משויך" אין תיקייה');
    const v = folder === null || folder === undefined || String(folder).trim() === '' ? null : normPath(folder, { allowRoot: false });
    const old = p.drive_folder || null;
    if (v) q("UPDATE projects SET drive_folder=?, drive_folder_by='owner' WHERE id=?").run(v, p.id);
    else { q('UPDATE projects SET drive_folder=NULL, drive_folder_by=NULL WHERE id=?').run(p.id); automap(); }
    try { store.logEvent(actor, 'project', p.id, 'update', 'drive_folder', old, v); } catch { /* the log is best effort */ }
    return mappingOf(p.id);
  }
  function mappingOf(id) {
    const p = q('SELECT id, name_he, drive_folder, drive_folder_by FROM projects WHERE id=?').get(id);
    const st = folderState();
    const found = !!(p.drive_folder && st && st.folders.some((f) => normName(f) === normName(p.drive_folder.split('/')[0])));
    return { project_id: p.id, project: p.name_he, folder: p.drive_folder || null, by: p.drive_folder_by || null, found, will_create: !p.drive_folder ? safeName(p.name_he) : null };
  }
  // the folder a project's files go to; an unmapped project gets a folder with its Hebrew name (remembered, by='created')
  function projectFolder(p, { create = true } = {}) {
    if (!p || p.is_default) return '';
    if (p.drive_folder) return normPath(p.drive_folder);
    const f = safeName(p.name_he, `project-${p.id}`);
    if (create) q("UPDATE projects SET drive_folder=?, drive_folder_by='created' WHERE id=? AND drive_folder IS NULL").run(f, p.id);
    return f;
  }

  // ---- who asks, and where the answer goes
  // A write needs the owner: his web session, his own CLI by hand, or the assistant inside a run that answers his chat message.
  function caller({ viaCookie = false, runHeader = null, agent = false } = {}) {
    if (viaCookie) return { owner: true, run: null };
    const hdr = parseInt(runHeader, 10) || 0;
    if (!hdr && !agent) return { owner: true, hand: true, run: null };
    const r = hdr ? q('SELECT id, trigger, finished_at FROM claude_runs WHERE id=?').get(hdr) : q('SELECT id, trigger, finished_at FROM claude_runs WHERE finished_at IS NULL ORDER BY id DESC LIMIT 1').get();
    return { owner: false, run: r && !r.finished_at ? r.id : null, chat: !!(r && !r.finished_at && CHAT_TRIGGERS.includes(r.trigger)) };
  }
  const mustWrite = (c) => { if (!c.owner && !c.chat) throw httpErr(403, 'פעולות בתיקיית העבודה רק לבקשה של הבעלים בצ׳אט'); };
  function originOf(c) {
    if (!c || !c.run) return { web: !!(c && c.owner) };
    const run = q('SELECT id, trigger, pinned_task_id, pinned_ref FROM claude_runs WHERE id=?').get(c.run) || {};
    const msg = q("SELECT c.id, c.scope, c.task_id, c.scope_ref, c.channel FROM run_messages rm JOIN chat_messages c ON c.id=rm.msg_id WHERE rm.run_id=? AND c.author='owner' ORDER BY c.id DESC LIMIT 1").get(c.run) || {};
    const task = run.pinned_task_id || (msg.scope === 'task' ? msg.task_id : null) || null;
    const ref = task ? null : (run.pinned_ref || (msg.scope === 'entity' ? msg.scope_ref : null) || null);
    return { run_id: c.run, task_id: task, scope_ref: ref, from_tg: msg.channel === 'telegram', msg_id: msg.id || null, ...(run.trigger === 'routine' ? { routine: true } : {}) };
  }

  // ---- jobs
  function createJob(kind, args, { origin = {}, actor = null, approval = null, fileId = null, projectId = null, batch = null, waiting = false } = {}) {
    if (!KINDS.includes(kind)) throw bad(`סוג פעולה לא מוכר: ${kind}`);
    const ex = executor(); if (!ex) throw bad(REASON_HE.no_executor);
    const t = now(); const exp = new Date(Date.now() + TTL_MS).toISOString();
    const row = { kind, args: JSON.stringify(args), created_at: t, expires_at: exp, confirm_id: approval ? approval.confirm_id : null, approved_at: approval ? approval.approved_at : null };
    const id = Number(q(`INSERT INTO drive_jobs (kind, args, status, executor, created_at, expires_at, origin, requested_by, approved_at, confirm_id, file_id, project_id, batch, waiting_until) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?)`)
      .run(kind, row.args, 'pending', ex.name, t, exp, JSON.stringify(origin || {}), actor, row.approved_at, row.confirm_id, fileId, projectId, batch, waiting ? new Date(Date.now() + waitMs + 5000).toISOString() : null).lastInsertRowid);
    const extra = ex.onCreate ? ex.onCreate({ ...row, id }) : null; // e.g. Alex Link's signature
    if (extra && extra.sig) q('UPDATE drive_jobs SET sig=? WHERE id=?').run(String(extra.sig), id);
    if (ex.kick) setImmediate(() => { try { ex.kick(id); } catch (e) { console.warn('drive kick:', e.message); } }); // a server-side executor starts at once
    return id;
  }
  // old jobs: pending past their expiry and claimed without an answer fail, with the owner's line
  function expire(at = Date.now()) {
    let n = 0;
    for (const r of q("SELECT * FROM drive_jobs WHERE status IN ('pending','claimed')").all()) {
      const code = r.status === 'pending' && Date.parse(r.expires_at) < at ? 'expired' : r.status === 'claimed' && at - Date.parse(r.claimed_at) > CLAIM_TIMEOUT_MS ? 'no_answer' : null;
      if (!code) continue;
      const res = q(`UPDATE drive_jobs SET status='failed', error_code=?, error=?, done_at=? WHERE id=? AND status=?`).run(code, errHe(code, r.executor), now(), r.id, r.status);
      if (res.changes) { n++; finished(r.id); }
    }
    return n;
  }
  // ---- for the executors: the pending jobs, claiming one, and its end (the result is checked and cleaned here, the same for every executor)
  const pendingJobs = (exName, limit = 20) => { expire(); return q("SELECT * FROM drive_jobs WHERE status='pending' AND executor=? ORDER BY id LIMIT ?").all(exName, limit); };
  function claimJob(id, deviceId = null) {
    const r = getRow(id);
    if (r.status !== 'pending') throw httpErr(409, `הבקשה במצב "${r.status}"`);
    const res = q("UPDATE drive_jobs SET status='claimed', device_id=?, claimed_at=? WHERE id=? AND status='pending'").run(deviceId, now(), id);
    if (!res.changes) throw httpErr(409, 'הבקשה כבר נתבעה');
    return getRow(id);
  }
  const clip = (v, n) => (v === null || v === undefined ? null : String(v).slice(0, n));
  function cleanResult(kind, x) {
    const r = x && typeof x === 'object' ? x : {};
    const url = typeof r.web_url === 'string' && /^https:\/\/[^\s]+$/.test(r.web_url) ? r.web_url.slice(0, 2000) : null;
    if (kind === 'list') {
      const entries = (Array.isArray(r.entries) ? r.entries : []).slice(0, LIST_LIMIT).map((e) => ({ name: clip(e && e.name, 255), dir: !!(e && e.dir), size: e && Number.isFinite(+e.size) ? +e.size : null, modified: clip(e && e.modified, 40) }));
      const ambiguous = (Array.isArray(r.ambiguous) ? r.ambiguous : []).slice(0, 50).map((x) => clip(x, 255)).filter(Boolean); // names that more than one item has (Google Drive allows it)
      return { path: clip(r.path, 400) || '', entries, truncated: !!r.truncated || (Array.isArray(r.entries) && r.entries.length > LIST_LIMIT), total: Number.isFinite(+r.total) ? +r.total : entries.length, ...(ambiguous.length ? { ambiguous } : {}) };
    }
    return { path: clip(r.path, 400), ...(r.from ? { from: clip(r.from, 400) } : {}), ...(r.name ? { name: clip(r.name, 255) } : {}), ...(r.size !== undefined ? { size: +r.size || 0 } : {}),
      ...(r.sha256 ? { sha256: clip(r.sha256, 64) } : {}), ...(kind === 'save' ? { web_url: url } : {}), ...(r.created !== undefined ? { created: !!r.created } : {}), ...(kind === 'delete' ? { recycled: !!r.recycled } : {}) };
  }
  // the end of a claimed job: {ok: true, result} or {ok: false, code, error}
  function complete(id, b = {}) {
    const r = getRow(id);
    if (r.status === 'done' && b.ok === true) return { status: 'done', duplicate: true };
    if (r.status !== 'claimed') throw httpErr(409, `הבקשה במצב "${r.status}"`);
    if (b.ok === true) {
      const res = cleanResult(r.kind, b.result);
      q("UPDATE drive_jobs SET status='done', result=?, error=NULL, error_code=NULL, done_at=? WHERE id=? AND status='claimed'").run(JSON.stringify(res), now(), id);
      if (r.kind === 'save' && r.file_id && res.path) q('UPDATE files SET drive_path=?, drive_url=?, drive_saved_at=? WHERE id=?').run(res.path, res.web_url || null, now(), r.file_id);
    } else {
      const code = /^[a-z_]{2,30}$/.test(String(b.code || '')) ? String(b.code) : 'io_error';
      q("UPDATE drive_jobs SET status='failed', error=?, error_code=?, done_at=? WHERE id=? AND status='claimed'").run(String(b.error || errHe(code, r.executor) || 'שגיאה').slice(0, 500), code, now(), id);
    }
    finished(id);
    return { status: getRow(id).status };
  }
  // the bytes of a save job (the file of the site)
  function fileOf(r) {
    const f = q('SELECT path, original_name, mime FROM files WHERE id=?').get(r.file_id);
    if (!f) throw missing('הקובץ לא נמצא');
    return { path: f.path, name: f.original_name, mime: f.mime || 'application/octet-stream' };
  }
  function cancel(c, id) {
    mustWrite(c);
    const r = getRow(id);
    if (r.status !== 'pending') throw bad(`אפשר לבטל רק בקשה שעוד ממתינה (המצב: ${r.status})`);
    const res = q("UPDATE drive_jobs SET status='cancelled', error_code='cancelled', error=?, done_at=?, noted=1 WHERE id=? AND status='pending'").run(errHe('cancelled', r.executor), now(), id);
    if (!res.changes) throw bad('הבקשה כבר נתבעה');
    return view(getRow(id));
  }

  // ---- the owner's line in the chat
  const display = (p) => (p ? p : 'התיקייה הראשית');
  function noteText(jobs) {
    const where = inWhere(kindNow());
    const done = jobs.filter((j) => j.status === 'done'), failed = jobs.filter((j) => j.status === 'failed');
    const argsOf = (j) => JSON.parse(j.args); const resOf = (j) => (j.result ? JSON.parse(j.result) : {});
    const why = (j) => errHe(j.error_code, j.executor) || j.error || 'שגיאה';
    const k = jobs[0].kind;
    if (k === 'save') {
      if (jobs.length === 1) {
        const j = jobs[0], a = argsOf(j), r = resOf(j);
        return j.status === 'done' ? `נשמר ${where}: ${r.path || joinPath(a.dir, a.name)}${r.web_url ? `\n${r.web_url}` : ''}` : `לא נשמר ${where}: ${a.name}. ${why(j)}`;
      }
      const L = [];
      if (done.length) { const dirs = [...new Set(done.map((j) => { const p = resOf(j).path || ''; return p.includes('/') ? p.slice(0, p.lastIndexOf('/')) : ''; }))]; L.push(`נשמרו ${where} ${done.length} קבצים${dirs.length === 1 ? ` בתיקייה ${display(dirs[0])}` : ''}:`, ...done.map((j) => `- ${resOf(j).name || argsOf(j).name}`)); }
      if (failed.length) L.push(`לא נשמרו ${failed.length}:`, ...failed.map((j) => `- ${argsOf(j).name}: ${why(j)}`));
      return L.join('\n');
    }
    const j = jobs[0], a = argsOf(j), r = resOf(j);
    if (j.status === 'failed') {
      const what = { list: `לא הצלחתי להציג את ${display(a.path)} ${where}`, mkdir: `לא נוצרה התיקייה ${a.path} ${where}`, move: `לא הועבר ${a.from} ${where}`, rename: `לא שונה השם של ${a.path} ${where}`, delete: `לא נמחק ${a.path} ${where}` }[k];
      return `${what}. ${why(j)}`;
    }
    if (k === 'list') { const names = (r.entries || []).slice(0, 30).map((e) => `- ${e.name}${e.dir ? '/' : ''}`); return [`${display(r.path)} ${where}: ${r.total ?? names.length} פריטים`, ...names, ...((r.entries || []).length > 30 || r.truncated ? ['…'] : [])].join('\n'); }
    if (k === 'mkdir') return r.created === false ? `התיקייה כבר קיימת ${where}: ${r.path || a.path}` : `נוצרה תיקייה ${where}: ${r.path || a.path}`;
    if (k === 'move') return `הועבר ${where}: ${a.from} ← ${r.path || a.to_dir}`;
    if (k === 'rename') return `השם שונה ${where}: ${r.path || a.name}`;
    if (k === 'delete') return `הועבר ${executors.get(j.executor)?.trash_he || trashHe()}: ${r.path || a.path}`;
    return 'הפעולה הסתיימה';
  }
  function postNote(origin, text) {
    let task = origin.task_id || null, ref = origin.scope_ref || null;
    if (task && !q('SELECT 1 FROM tasks WHERE id=?').get(task)) task = null;
    if (ref) { try { const [t, id] = ref.split(':'); const tb = { project: 'projects', person: 'people', protocol: 'protocols', email: 'emails' }[t]; if (tb && !q(`SELECT 1 FROM ${tb} WHERE id=?`).get(+id)) ref = null; } catch { ref = null; } }
    const scoped = !!(task || ref);
    const tgBound = !!q("SELECT 1 FROM settings WHERE key='telegram_chat_id'").get();
    const toTg = tgBound && (!scoped || origin.from_tg);
    const path = task ? `/task/${task}` : ref ? refPathOf(ref) : '';
    const out = scoped && origin.from_tg ? `${text}\n📌 ${site()}${path}` : text;
    return Number(q(`INSERT INTO chat_messages (author, channel, text, file_ids, task_ids, created_at, tg_sent, kind, task_id, scope, scope_ref, in_main) VALUES ('claude','web',?,'[]',?,?,?,NULL,?,?,?,?)`)
      .run(out, JSON.stringify(task ? [task] : []), now(), toTg ? 0 : 1, task, task ? 'task' : ref ? 'entity' : null, task ? null : ref, scoped && origin.from_tg ? 1 : null).lastInsertRowid);
  }
  const refPathOf = (ref) => { const [t, id] = ref.split(':'); return t === 'project' ? `/projects/${id}` : t === 'protocol' ? `/protocols/${id}` : t === 'email' ? `/email/${id}` : t === 'person' ? '/people' : '/calendar'; };
  // a job reached its end: one line for the owner (a batch: when all its jobs ended). A list the tool is still waiting for gets no line (the tool returns it).
  function finished(id) {
    const r = getRow(id);
    if (!FINAL.includes(r.status) || r.noted) return null;
    if (r.kind === 'list' && r.waiting_until && Date.parse(r.waiting_until) > Date.now()) { q('UPDATE drive_jobs SET noted=1 WHERE id=?').run(id); return null; }
    let jobs = [r];
    if (r.batch) { jobs = q('SELECT * FROM drive_jobs WHERE batch=? ORDER BY id').all(r.batch); if (jobs.some((j) => !FINAL.includes(j.status))) return null; }
    const ids = jobs.filter((j) => !j.noted).map((j) => j.id);
    if (!ids.length) return null;
    const res = q(`UPDATE drive_jobs SET noted=1 WHERE id IN (${ids.map(() => '?').join(',')}) AND noted=0`).run(...ids);
    if (res.changes !== ids.length) return null; // another call wrote the line
    const live = jobs.filter((j) => j.status !== 'cancelled');
    if (!live.length) return null;
    let origin = {}; try { origin = JSON.parse(r.origin || '{}'); } catch { /* main chat */ }
    if (origin.routine) return null; // a routine's run: no chat line (the owner's rule); its files are checked and shown on the routine's page
    try { return postNote(origin, noteText(live)); } catch (e) { console.warn('drive note:', e.message); return null; }
  }

  // ---- waiting for a quick answer (the tool waits up to ~25 s while the computer is online)
  const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
  async function waitFor(ids, ms = waitMs) {
    const end = Date.now() + ms;
    for (;;) {
      const rows = ids.map((i) => getRow(i));
      if (rows.every((x) => FINAL.includes(x.status))) return rows;
      if (Date.now() >= end) {
        for (const i of ids) q("UPDATE drive_jobs SET waiting_until=NULL WHERE id=? AND status IN ('pending','claimed')").run(i); // from now on, its end is told to the owner
        return ids.map((i) => getRow(i)); // a job that ended between the last look and the reset is returned here (its line was skipped)
      }
      await sleep(pollMs);
    }
  }

  // ---- the requests (site routes and the assistant's tools)
  const NOT_QUEUED = (av) => ({ queued: false, available: false, reason: av.reason, reason_he: av.reason_he, note: `Nothing was queued. Tell the owner in one short line: ${av.reason_he}.` });
  const queueable = (av) => av.available || av.queueable;
  const toldNote = 'The owner ALREADY got one chat line with this result. Do not repeat it; at most one short line of your own.';
  async function respond(ids, av, { wait = true } = {}) {
    const rows = wait && av.available ? await waitFor(ids) : ids.map((i) => getRow(i));
    const allDone = rows.every((x) => FINAL.includes(x.status));
    return { queued: true, available: av.available, reason: av.reason, reason_he: av.reason_he, jobs: rows.map(view), status: allDone ? (rows.every((x) => x.status === 'done') ? 'done' : 'failed') : 'pending', ...(allDone ? { told_owner: rows[0].kind !== 'list', note: rows[0].kind === 'list' ? 'The listing is in jobs[0].result.' : toldNote } : { note: av.available ? 'Sent; no answer yet. The owner will get one chat line with the result when it is done.' : `Queued: ${av.reason_he}. It runs when the work folder is reachable again; the owner will get one chat line with the result.` }) };
  }
  async function save(c, b = {}) {
    mustWrite(c);
    const idsIn = Array.isArray(b.files) ? b.files : String(b.files ?? b.file ?? '').split(',').map((x) => x.trim()).filter(Boolean);
    const fileIds = [...new Set(idsIn.map((x) => +x).filter((x) => Number.isInteger(x) && x > 0))];
    if (!fileIds.length) throw bad('חסר מזהה קובץ (files)');
    if (fileIds.length > 50) throw bad('אפשר לשמור עד 50 קבצים בבת אחת');
    if (b.name && fileIds.length > 1) throw bad('שם חדש אפשר לתת רק לקובץ אחד');
    const av = availability(); if (!queueable(av)) return NOT_QUEUED(av);
    const rootDir = b.dir !== undefined && b.dir !== null && b.dir !== '' ? normPath(b.dir) : null; // a folder from the work folder's ROOT (not inside a project's folder)
    if (rootDir !== null && (b.project || b.subfolder)) throw bad('dir היא תיקייה מהשורש: בלי project ו-subfolder');
    const project = b.project !== undefined && b.project !== null && b.project !== '' ? store.findProject(b.project) : null;
    const sub = b.subfolder ? normPath(b.subfolder) : '';
    const plan = [];
    for (const id of fileIds) {
      const f = q('SELECT id, original_name, path, size, sha256, project_id, discarded FROM files WHERE id=?').get(id);
      if (!f) throw bad(`קובץ ${id} לא נמצא`);
      if (f.discarded) throw bad(`הקובץ ${f.original_name} נמצא רק ב-Outlook, אין כאן את הקובץ עצמו`);
      if ((f.size || 0) > MAX_SAVE) throw bad(`הקובץ ${f.original_name} גדול מ-200 MB`);
      let h = f.sha256; if (!h) { try { h = await require('./vault').sha256(f.path); q('UPDATE files SET sha256=? WHERE id=?').run(h, f.id); } catch { throw bad(`אי אפשר לקרוא את הקובץ ${f.original_name}`); } }
      const p = project || (f.project_id ? q('SELECT * FROM projects WHERE id=?').get(f.project_id) : null);
      const dir = rootDir !== null ? rootDir : joinPath(projectFolder(p), sub);
      const name = b.name ? withExt(b.name, f.original_name) : safeName(f.original_name, `file-${f.id}${extOf(f.original_name)}`);
      const e = partError(name); if (e) throw bad(e);
      plan.push({ f, p, args: { dir, name, size: f.size || 0, sha256: h } });
    }
    const origin = originOf(c); const batch = plan.length > 1 ? crypto.randomBytes(6).toString('hex') : null;
    const actor = c.owner ? store.ownerId() : store.assistantId();
    const ids = plan.map((x) => createJob('save', x.args, { origin, actor, fileId: x.f.id, projectId: x.p && !x.p.is_default ? x.p.id : null, batch }));
    return respond(ids, av);
  }
  function scoped(b) { const p = b.project !== undefined && b.project !== null && b.project !== '' ? store.findProject(b.project) : null; return p ? projectFolder(p, { create: false }) : ''; }
  async function list(c, b = {}) {
    const raw = b.path === '/' || b.path === '.' ? '' : b.path;
    const p = b.project !== undefined && b.project !== null && b.project !== '' ? store.findProject(b.project) : null;
    if (p && !p.drive_folder && !raw) return { queued: false, project: p.name_he, folder: null, note: `This project has no folder in the work folder yet; the first save creates "${safeName(p.name_he)}".` };
    const path = joinPath(p ? projectFolder(p, { create: false }) : '', raw ? normPath(raw) : '');
    const av = availability();
    if (!av.available) {
      const st = folderState();
      if (!path && st && st.configured) return { queued: false, cached: true, reason: av.reason, reason_he: av.reason_he, state_at: st.reported_at || null, result: { path: '', entries: (st.folders || []).map((name) => ({ name, dir: true })), truncated: !!st.truncated }, note: `The work folder cannot answer now (${av.reason_he}); these are the top-level folders last seen.` };
      return NOT_QUEUED(av);
    }
    const id = createJob('list', { path, limit: Math.min(Math.max(+b.limit || LIST_LIMIT, 1), LIST_LIMIT) }, { origin: originOf(c), actor: c.owner ? store.ownerId() : store.assistantId(), projectId: p ? p.id : null, waiting: true });
    return respond([id], av);
  }
  async function mkdir(c, b = {}) {
    mustWrite(c);
    const p = b.project !== undefined && b.project !== null && b.project !== '' ? store.findProject(b.project) : null;
    const path = joinPath(p ? projectFolder(p) : '', normPath(b.path, { allowRoot: !!p }));
    if (!path) throw bad('חסר נתיב');
    const av = availability(); if (!queueable(av)) return NOT_QUEUED(av);
    return respond([createJob('mkdir', { path }, { origin: originOf(c), actor: c.owner ? store.ownerId() : store.assistantId() })], av);
  }
  async function move(c, b = {}) {
    mustWrite(c);
    const base = scoped(b);
    const from = joinPath(base, normPath(b.from, { allowRoot: false })); const toDir = joinPath(base, normPath(b.to_dir ?? b.to));
    if (toDir === from || toDir.startsWith(from + '/')) throw bad('אי אפשר להעביר תיקייה לתוך עצמה');
    const av = availability(); if (!queueable(av)) return NOT_QUEUED(av);
    return respond([createJob('move', { from, to_dir: toDir }, { origin: originOf(c), actor: c.owner ? store.ownerId() : store.assistantId() })], av);
  }
  async function rename(c, b = {}) {
    mustWrite(c);
    const path = joinPath(scoped(b), normPath(b.path, { allowRoot: false }));
    const name = withExt(String(b.name || ''), path.split('/').pop());
    if (!String(b.name || '').trim()) throw bad('חסר שם חדש');
    if (/[\\/]/.test(String(b.name))) throw bad('שם חדש הוא שם בלבד, בלי תיקייה (להעברה: drive move)');
    const e = partError(name); if (e) throw bad(e);
    const av = availability(); if (!queueable(av)) return NOT_QUEUED(av);
    return respond([createJob('rename', { path, name }, { origin: originOf(c), actor: c.owner ? store.ownerId() : store.assistantId() })], av);
  }
  // deletion: ONLY a confirmation card here; the job is made by approvedDelete when the owner presses yes
  function requestDelete(c, b = {}) {
    mustWrite(c);
    if (!confirm) throw bad('אישור מחיקה אינו זמין');
    const path = joinPath(scoped(b), normPath(b.path, { allowRoot: false }));
    const av = availability(); if (!queueable(av)) return NOT_QUEUED(av);
    const actor = c.owner ? store.ownerId() : store.assistantId();
    const r = confirm.ask(actor, 'drive_delete', 0, { internal: require('./confirm').INTERNAL, payload: { path, origin: originOf(c) }, where: fromWhere(kindNow()), trash: trashHe() });
    return { asked: true, confirm_id: r.id, path, available: av.available, reason_he: av.reason_he, note: 'A confirmation card was posted to the owner. Nothing is deleted until he presses yes; then it goes to the trash, where it can be restored. Do not ask again in words.' };
  }
  function approvedDelete(conf) {
    const pl = JSON.parse(conf.payload || '{}');
    const path = normPath(pl.path, { allowRoot: false });
    const id = createJob('delete', { path }, { origin: pl.origin || {}, actor: store.ownerId(), approval: { confirm_id: conf.id, approved_at: now() } });
    return { job_id: id, path };
  }

  // ---- read-only and direct (no job, no line to the owner): the text of one document and a search below the work folder. Any run of the assistant may use them.
  const READ_CODES = { not_found: 404, outside_root: 403, no_access: 403, too_big: 413, auth_failed: 409, unavailable: 503, quota: 507 };
  async function direct(fn, b) {
    const ex = executor(); const av = availability();
    if (!ex || typeof ex[fn] !== 'function') return { available: false, reason: 'no_' + fn, reason_he: REASON_HE['no_' + fn], note: `Not possible with this work folder. Tell the owner in one short line: ${REASON_HE['no_' + fn]}.` };
    if (!av.available) return { available: false, reason: av.reason, reason_he: av.reason_he, note: `The work folder cannot answer now. Tell the owner in one short line: ${av.reason_he}.` };
    try { return await ex[fn](b); } catch (e) {
      if (e instanceof HttpError) throw e;
      const code = /^[a-z_]{2,30}$/.test(String(e.code || '')) ? e.code : 'io_error';
      const err = httpErr(READ_CODES[code] || 400, e.message || errHe(code, ex.name) || 'שגיאה'); err.extra = { code }; throw err;
    }
  }
  async function read(c, b = {}) {
    const raw = b.path === '/' || b.path === '.' ? '' : b.path;
    const p = b.project !== undefined && b.project !== null && b.project !== '' ? store.findProject(b.project) : null;
    const path = joinPath(p ? projectFolder(p, { create: false }) : '', normPath(raw, { allowRoot: false }));
    return direct('read', { path, offset: Math.max(0, +b.offset || 0), max_chars: +b.max_chars || undefined });
  }
  async function search(c, b = {}) {
    const s = String(b.q ?? b.query ?? '').trim(); if (s.length < 2) throw bad('חיפוש של שני תווים לפחות');
    if (s.length > 200) throw bad('החיפוש ארוך מדי');
    const p = b.project !== undefined && b.project !== null && b.project !== '' ? store.findProject(b.project) : null;
    if (p && !p.drive_folder) return { available: true, results: [], project: p.name_he, folder: null, note: 'This project has no folder in the work folder yet.' };
    const base = joinPath(p ? projectFolder(p, { create: false }) : '', b.path ? normPath(b.path) : '');
    return direct('search', { q: s, path: base, limit: Math.max(1, Math.min(+b.limit || 20, 50)), names_only: b.names_only === true || b.names_only === '1' || b.names_only === 'true' });
  }

  // ---- GOOGLE SHEETS (lib/drive-google.js): direct like read, below the work folder; creating and writing only for the owner (his chat, or a routine he turned on)
  const sheetArgs = (b) => {
    const p = b.project !== undefined && b.project !== null && b.project !== '' ? store.findProject(b.project) : null;
    const rel = b.path === '/' || b.path === '.' ? '' : b.path;
    return { ...(b.id ? { id: String(b.id) } : {}), ...(rel ? { path: joinPath(p ? projectFolder(p, { create: false }) : '', normPath(rel, { allowRoot: false })) } : {}) };
  };
  async function sheetCreate(c, b = {}) {
    mustWrite(c);
    const p = b.project !== undefined && b.project !== null && b.project !== '' ? store.findProject(b.project) : null;
    const dir = joinPath(p ? projectFolder(p) : '', b.dir ? normPath(b.dir) : '');
    const e = partError(String(b.name || '').trim()); if (e) throw bad(e);
    return direct('sheetCreate', { dir, name: String(b.name).trim(), headers: b.headers ?? null });
  }
  async function sheetRead(c, b = {}) { let w = true; try { mustWrite(c); } catch { w = false; } return direct('sheetRead', { ...sheetArgs(b), range: b.range || '', max_rows: +b.max_rows || undefined, heal: w }); } // a caller that may write also turns an old Hebrew sheet right to left
  const rowsOf = (b) => (typeof b.rows === 'string' ? (() => { try { return JSON.parse(b.rows); } catch { throw bad('rows: מערך JSON של שורות'); } })() : b.rows);
  const logWrite = (c, kind, rows, r) => {
    if (!c.run || !r || r.available === false) return r;
    try { q('INSERT INTO sheet_writes (run_id, kind, sheet_id, sheet_name, range, rows, at) VALUES (?,?,?,?,?,?,?)').run(c.run, kind, r.id || null, r.name || null, r.range || null, JSON.stringify(rows).slice(0, 20000), now()); } catch (e) { console.warn('sheet write not logged:', e.message); }
    return r;
  };
  async function sheetAppend(c, b = {}) { mustWrite(c); const rows = rowsOf(b); return logWrite(c, 'append', rows, await direct('sheetAppend', { ...sheetArgs(b), rows, tab: b.tab || '' })); }
  async function sheetUpdate(c, b = {}) { mustWrite(c); if (!b.range) throw bad('חסר טווח (range)'); const rows = rowsOf(b); return logWrite(c, 'update', rows, await direct('sheetUpdate', { ...sheetArgs(b), range: b.range, rows })); }
  // the code's own checks after a run (no caller: never a write): does a saved file exist, what a range holds now
  async function exists(relPath) { return direct('exists', { path: normPath(relPath, { allowRoot: false }) }); }
  async function rangeNow(sheetId, range) { return direct('sheetRead', { id: sheetId, range, max_rows: 500 }); }

  // ---- views
  function view(r) {
    const args = JSON.parse(r.args || '{}'); const res = r.result ? JSON.parse(r.result) : null;
    const target = r.kind === 'save' ? joinPathSafe(args.dir, args.name) : r.kind === 'move' ? args.from : args.path;
    return { id: r.id, kind: r.kind, status: r.status, executor: r.executor, target: target || '', args, result: res, error: r.error || null, error_code: r.error_code || null, error_he: r.error_code ? errHe(r.error_code, r.executor) || r.error : null,
      file_id: r.file_id || null, project_id: r.project_id || null, batch: r.batch || null, created_at: r.created_at, claimed_at: r.claimed_at, done_at: r.done_at, expires_at: r.expires_at, approved: !!r.approved_at };
  }
  const joinPathSafe = (...xs) => xs.filter(Boolean).join('/');
  const getJob = (id) => { expire(); return view(getRow(id)); };
  const jobs = ({ limit = 20, status } = {}) => { expire(); return q(`SELECT * FROM drive_jobs ${status ? 'WHERE status=?' : ''} ORDER BY id DESC LIMIT ?`).all(...(status ? [status] : []), Math.min(+limit || 20, 200)).map(view); };
  function status() {
    expire();
    const st = folderState(); const av = availability(); const ex = executor();
    const projects = q("SELECT id, name_he, drive_folder, drive_folder_by FROM projects WHERE is_default=0 AND status<>'סגור' ORDER BY name_he").all();
    const has = (f) => !!(f && st && st.folders.some((x) => normName(x) === normName(f.split('/')[0])));
    return {
      ...av, executor_he: ex ? ex.title_he || ex.name : null, executors: executorList(), can_read: !!(ex && typeof ex.read === 'function'),
      folder: st ? { configured: st.configured, label: st.label, kind: st.kind, kind_he: KIND_NAME[st.kind] || 'תיקייה במחשב', exists: st.exists, writable: st.writable, folders: st.folders || [], truncated: !!st.truncated, reported_at: st.reported_at || null } : null,
      mapping: projects.map((p) => ({ project_id: p.id, project: p.name_he, folder: p.drive_folder || null, by: p.drive_folder_by || null, found: has(p.drive_folder), will_create: p.drive_folder ? null : safeName(p.name_he) })),
      jobs: jobs({ limit: 20 }),
    };
  }
  const projectInfo = (id) => { const p = q('SELECT id, name_he, drive_folder, drive_folder_by FROM projects WHERE id=?').get(id); if (!p) return null; const st = folderState(); return { folder: p.drive_folder || null, by: p.drive_folder_by || null, will_create: p.drive_folder ? null : safeName(p.name_he), label: st && st.configured ? st.label : null, kind_he: st ? KIND_NAME[st.kind] || 'תיקייה במחשב' : null }; };

  return { register, executor, executorList, setExecutor, read, search, sheetCreate, sheetRead, sheetAppend, sheetUpdate, exists, rangeNow, folderState, automap, setMapping, mappingOf, projectFolder, availability, caller, mustWrite, originOf, createJob, expire, pendingJobs, claimJob, complete, fileOf, getRow, cancel,
    save, list, mkdir, move, rename, requestDelete, approvedDelete, waitFor, finished, view, getJob, jobs, status, projectInfo, noteText };
}

module.exports = { createDrive, migrate, normPath, safeName, normName, partError, withExt, verLt, KINDS, MAX_SAVE, MAX_FOLDERS, TTL_MS, ERR_HE, REASON_HE, KIND_NAME, inWhere, httpErr };
