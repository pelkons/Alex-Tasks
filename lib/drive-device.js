'use strict';
// THE WORK FOLDER THROUGH ALEX LINK: the executor that does drive jobs on the owner's PC (docs/OUTLOOK-INGEST.md "Work folder (drive jobs)").
// lib/drive.js keeps the queue, the project mapping, the tools, the deletion card and the owner's line; this module is only what is special to Alex Link:
//  * the folder state the ACTIVE computer reports (POST /drive/state), kept on its connector_devices row;
//  * when it can work: an active computer with Alex Link 1.3.0 or newer, in contact within 2 minutes, with a folder that exists
//    (offline = the job is queued and waits; an older Alex Link or no folder = nothing is queued);
//  * the HMAC signature of every job with the pairing key ("mesimot-drive-v1"), which Alex Link checks before doing anything;
//  * the Tailscale routes: GET /drive/jobs, claim, the file of a save job, the result (lib/ingest.js).
const crypto = require('crypto');
const { now, alterAdd } = require('./db');
const { missing } = require('./store');
const { canon } = require('./outbox');
const { partError, verLt, MAX_FOLDERS, httpErr } = require('./drive');

const NAME = 'device';
const SIG_PREFIX = 'mesimot-drive-v1';
const MIN_VERSION = '1.3.0';
const ONLINE_MS = 2 * 60000;
const KINDS_OF_FOLDER = ['onedrive_business', 'onedrive_personal', 'google_drive', 'dropbox', 'local'];
const REASON_HE = {
  no_device: 'Alex Link לא מחובר לאתר: אין מחשב פעיל', needs_update: 'צריך לעדכן את Alex Link במחשב לגרסה 1.3.0 ומעלה', offline: 'המחשב לא מחובר כרגע',
  no_folder: 'לא נבחרה תיקיית עבודה ב-Alex Link', folder_missing: 'תיקיית העבודה שנבחרה ב-Alex Link לא נמצאת במחשב',
};
const ERRORS_HE = {
  no_root: 'לא נבחרה תיקיית עבודה ב-Alex Link', root_missing: 'תיקיית העבודה לא נמצאת במחשב', refused: 'Alex Link סירב לבקשה (החתימה או האישור לא תקינים)',
  io_error: 'שגיאת קריאה או כתיבה במחשב', expired: 'המחשב לא אסף את הבקשה תוך 3 ימים', no_answer: 'המחשב לא דיווח על תוצאה',
};
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');

function migrate(db) {
  require('./connector').migrate(db);
  alterAdd(db, 'connector_devices', 'drive_state', 'TEXT'); alterAdd(db, 'connector_devices', 'drive_state_at', 'TEXT');
}

// drive: the core (lib/drive.js createDrive). Registers itself and returns the executor (its routes are used by lib/ingest.js).
function attach(drive, { db, outboxKey }) {
  migrate(db);
  const q = (s) => db.prepare(s);
  const key = () => (typeof outboxKey === 'function' ? outboxKey() : outboxKey);
  const sigString = (r) => `${SIG_PREFIX}|${r.id}|${r.kind}|${sha(canon(JSON.parse(r.args)))}|${r.created_at}|${r.expires_at}|${r.confirm_id || ''}|${r.approved_at || ''}`;
  const sign = (r) => crypto.createHmac('sha256', key()).update(sigString(r)).digest('hex');
  const intact = (r) => { try { const s = sign(r); return !!r.sig && r.sig.length === s.length && crypto.timingSafeEqual(Buffer.from(r.sig), Buffer.from(s)); } catch { return false; } };

  const activeDevice = () => q("SELECT * FROM connector_devices WHERE role='active' AND revoked_at IS NULL ORDER BY id LIMIT 1").get() || null;
  const stateOf = (d) => { if (!d || !d.drive_state) return null; try { return { ...JSON.parse(d.drive_state), reported_at: d.drive_state_at || null }; } catch { return null; } };
  const online = (d) => !!(d && d.last_contact_at && Date.now() - Date.parse(d.last_contact_at) < ONLINE_MS);
  function availability() {
    const d = activeDevice();
    const out = (reason) => ({ available: !reason, queueable: !reason || reason === 'offline', reason: reason || null, reason_he: reason ? REASON_HE[reason] : null, min_version: MIN_VERSION,
      device: d ? { id: d.id, name: d.name, app_version: d.app_version, last_contact_at: d.last_contact_at, online: online(d) } : null });
    if (!d) return out('no_device');
    if (verLt(d.app_version, MIN_VERSION)) return out('needs_update');
    if (!online(d)) return out('offline');
    const s = stateOf(d);
    if (!s || !s.configured) return out('no_folder');
    if (!s.exists) return out('folder_missing');
    return out(null);
  }

  // POST /drive/state: label, kind, existence and the top-level folder names; the project mapping follows the ACTIVE computer's report
  function reportState(deviceId, b = {}) {
    if (!deviceId) throw httpErr(400, 'נדרש אסימון של מחשב');
    const folders = (Array.isArray(b.folders) ? b.folders : []).map((x) => String(x).slice(0, 255)).filter((x) => x && !partError(x)).slice(0, MAX_FOLDERS);
    const st = { configured: !!b.configured, label: String(b.label || '').slice(0, 200), kind: KINDS_OF_FOLDER.includes(b.kind) ? b.kind : 'local', exists: !!b.exists,
      writable: b.writable === undefined ? null : !!b.writable, folders, truncated: !!b.truncated || (Array.isArray(b.folders) && b.folders.length > MAX_FOLDERS) };
    q('UPDATE connector_devices SET drive_state=?, drive_state_at=? WHERE id=?').run(JSON.stringify(st), now(), deviceId);
    const dev = q('SELECT role FROM connector_devices WHERE id=?').get(deviceId);
    const mapped = dev && dev.role === 'active' && st.configured && st.exists ? drive.automap(st) : null;
    return { ok: true, mapped };
  }

  const isStandby = (deviceId) => q('SELECT role FROM connector_devices WHERE id=?').get(deviceId)?.role !== 'active';
  function payloadFor(r) {
    return { id: r.id, kind: r.kind, args: JSON.parse(r.args), created_at: r.created_at, expires_at: r.expires_at, approval: r.approved_at ? { confirm_id: r.confirm_id, approved_at: r.approved_at } : null,
      sig: r.sig, sig_format: `HMAC-SHA256 hex over "${SIG_PREFIX}|<id>|<kind>|<sha256 of canonical args>|<created_at>|<expires_at>|<confirm_id or empty>|<approved_at or empty>"`,
      ...(r.kind === 'save' ? { download: `/drive/jobs/${r.id}/file` } : {}) };
  }
  // GET /drive/jobs: what the ACTIVE computer should do now (signed; a job whose row no longer matches its signature is never served)
  function pendingFor(deviceId) {
    if (!deviceId) throw httpErr(400, 'נדרש אסימון של מחשב');
    if (isStandby(deviceId)) return { standby: true, items: [] };
    return { items: drive.pendingJobs(NAME, 20).filter(intact).map(payloadFor) };
  }
  function claim(deviceId, id) {
    if (!deviceId) throw httpErr(400, 'נדרש אסימון של מחשב');
    if (isStandby(deviceId)) throw httpErr(409, 'standby');
    drive.expire(); const r = drive.getRow(id);
    if (r.executor !== NAME) throw httpErr(409, 'הבקשה אינה של Alex Link');
    if (r.status !== 'pending') throw httpErr(409, `הבקשה במצב "${r.status}"`);
    if (!intact(r)) throw httpErr(409, 'החתימה של הבקשה אינה תואמת');
    return payloadFor(drive.claimJob(id, deviceId));
  }
  // POST /drive/jobs/:id/result: only from the computer that claimed it
  function result(deviceId, id, b = {}) {
    const r = drive.getRow(id);
    if (!deviceId || r.device_id !== deviceId) throw httpErr(409, 'הבקשה לא נתבעה על ידי המחשב הזה');
    return drive.complete(id, b);
  }
  function fileFor(deviceId, id) {
    const r = drive.getRow(id);
    if (r.kind !== 'save' || r.status !== 'claimed' || !deviceId || r.device_id !== deviceId) throw missing('אין קובץ זמין');
    return drive.fileOf(r);
  }

  const ex = {
    name: NAME, title_he: 'Alex Link במחשב', trash_he: 'לסל המיחזור של המחשב', errors: ERRORS_HE,
    availability, state: () => stateOf(activeDevice()), onCreate: (row) => ({ sig: sign(row) }),
    reportState, pendingFor, claim, result, fileFor, sign, sigString, intact, payloadFor,
  };
  drive.register(ex);
  return ex;
}

module.exports = { attach, migrate, SIG_PREFIX, MIN_VERSION, REASON_HE };
