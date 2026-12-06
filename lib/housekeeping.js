'use strict';
// Daily housekeeping (code only): recycle-bin expiry, disk checks, log rotation, database maintenance.
// Files are never deleted automatically: they are the archive.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { now } = require('./db');

const ROOT = path.join(__dirname, '..');
const DAY = 86400000;
const sha256File = (p) => crypto.createHash('sha256').update(require('./vault').readFile(p)).digest('hex'); // of the content (stored files are encrypted)

function dirSize(dir) {
  let total = 0;
  const walk = (d) => {
    let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
    for (const e of ents) { const p = path.join(d, e.name); try { if (e.isDirectory()) walk(p); else if (e.isFile()) total += fs.statSync(p).size; } catch { /* vanished */ } }
  };
  walk(dir);
  return total;
}

function createHousekeeping(db, store, { notify = null, dirs = {}, log = () => {} }) {
  const q = (sql) => db.prepare(sql);
  const get = (k, d) => q('SELECT value FROM settings WHERE key=?').get(k)?.value ?? d;
  const set = (k, v) => q('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
  const D = {
    data: dirs.data || path.join(ROOT, 'data'), files: dirs.files || process.env.MESIMOT_FILES || path.join(ROOT, 'files'), backups: dirs.backups || path.join(ROOT, 'backups'),
    models: dirs.models || path.join(ROOT, 'models'), runs: dirs.runs || process.env.MESIMOT_RUN_LOG || path.join(ROOT, 'data', 'runs'), agentTmp: dirs.agentTmp || path.join(process.env.MESIMOT_AGENT_DIR || path.join(ROOT, 'agent'), 'tmp'),
    uploads: dirs.uploads || process.env.MESIMOT_UPLOADS || path.join(ROOT, 'data', 'uploads'), botapi: dirs.botapi || process.env.TELEGRAM_LOCAL_DIR || path.join(ROOT, 'data', 'botapi'),
    voice: dirs.voice || path.join(dirs.files || process.env.MESIMOT_FILES || path.join(ROOT, 'files'), 'voice'),
  };
  const record = (action, detail) => { q('INSERT INTO housekeeping_log (at, action, detail) VALUES (?,?,?)').run(now(), action, detail); log(`housekeeping ${action}: ${detail}`); };

  function warn(text, urgent = false) {
    if (!q("SELECT 1 FROM attention WHERE status='open' AND text=?").get(text)) {
      q("INSERT INTO attention (kind, text, created_at) VALUES ('reminder',?,?)").run(text, now());
      if (urgent && notify) notify.enqueue({ title: 'אזהרת מערכת', body: text, urgency: 'urgent', dedupe: `warn:${text.slice(0, 40)}` });
    }
  }

  // ---- 2. disk
  const gb = (n) => (n / 1073741824).toFixed(1);
  function diskStatus() {
    const s = fs.statfsSync('/');
    const total = s.blocks * s.bsize, free = s.bavail * s.bsize;
    return { total, free, free_pct: free / total * 100 };
  }
  function checkDisk() {
    const d = diskStatus();
    if (d.free_pct < 15 || d.free < 15 * 1073741824) {
      warn(`מעט מקום פנוי בשרת: נותרו ${gb(d.free)} ג״ב (${d.free_pct.toFixed(0)}%). יש לפנות מקום או להרחיב את הדיסק.`, true);
      record('disk-warning', `${gb(d.free)} GB free (${d.free_pct.toFixed(0)}%)`);
    }
    return d;
  }
  function storage() {
    const sizes = { data: dirSize(D.data), files: dirSize(D.files), backups: dirSize(D.backups), models: dirSize(D.models) };
    const disk = diskStatus();
    return { ...sizes, disk_total: disk.total, disk_free: disk.free, disk_free_pct: Math.round(disk.free_pct) };
  }

  // ---- 3. rotation
  function removeOlder(dir, days, pred = () => true) {
    let n = 0, bytes = 0;
    let ents; try { ents = fs.readdirSync(dir, { withFileTypes: true }); } catch { return { n, bytes }; }
    for (const e of ents) {
      const p = path.join(dir, e.name);
      try { const st = fs.statSync(p); if (e.isFile() && Date.now() - st.mtimeMs > days * DAY && pred(e.name)) { fs.unlinkSync(p); n++; bytes += st.size; } } catch { /* ignore */ }
    }
    return { n, bytes };
  }
  function removeOlderRecursive(dir, days) {
    let n = 0;
    const walk = (d) => {
      let ents; try { ents = fs.readdirSync(d, { withFileTypes: true }); } catch { return; }
      for (const e of ents) {
        const p = path.join(d, e.name);
        if (e.isDirectory()) walk(p);
        else { try { if (Date.now() - fs.statSync(p).mtimeMs > days * DAY) { fs.unlinkSync(p); n++; } } catch { /* ignore */ } }
      }
    };
    walk(dir);
    return n;
  }
  function rotate({ dryRun = false } = {}) {
    const out = {};
    if (dryRun) return out;
    out.runLogs = removeOlder(D.runs, 30); // prompts and tool calls; the claude_runs rows stay
    out.agentTmp = removeOlder(D.agentTmp, 1);
    // leftovers of the browser checks and of test runs in the system temp folder (our own names only, a day old)
    out.sysTmp = 0;
    try { const T = os.tmpdir(); for (const d of fs.readdirSync(T)) { if (!/^(mesimot-|upd-)/.test(d)) continue; const p = path.join(T, d); try { const st = fs.lstatSync(p); if (st.uid === process.getuid() && Date.now() - st.mtimeMs > DAY) { fs.rmSync(p, { recursive: true, force: true }); out.sysTmp++; } } catch { /* in use or gone */ } } } catch { /* no tmp */ }
    out.voice = removeOlderRecursive(D.voice, 90); // transcripts stay in the database
    out.halfUploads = 0; // chunked uploads nobody continued
    try { for (const d of fs.readdirSync(D.uploads)) { const p = path.join(D.uploads, d); if (Date.now() - fs.statSync(p).mtimeMs > 3 * DAY) { fs.rmSync(p, { recursive: true, force: true }); out.halfUploads++; } } } catch { /* none */ }
    // files the local Bot API server downloaded for us (already copied into the archive); its own state files stay
    out.botapi = 0;
    try { for (const tokenDir of fs.readdirSync(D.botapi)) for (const sub of ['documents', 'photos', 'videos', 'voice', 'video_notes', 'audios', 'animations', 'stickers', 'temp']) { const d = path.join(D.botapi, tokenDir, sub); if (fs.existsSync(d) && fs.statSync(d).isDirectory()) out.botapi += removeOlderRecursive(d, 3); } } catch { /* no local server */ }
    for (const k of Object.keys(out)) record('rotate', `${k}: ${JSON.stringify(out[k])}`);
    return out;
  }
  function backfillHashes() {
    let n = 0;
    for (const f of q('SELECT id, path FROM files WHERE sha256 IS NULL AND path <> \'\'').all()) {
      try { if (fs.existsSync(f.path)) { q('UPDATE files SET sha256=? WHERE id=?').run(sha256File(f.path), f.id); n++; } } catch { /* ignore */ }
    }
    return n;
  }
  function maintainDb({ dryRun = false } = {}) {
    if (dryRun) return {};
    db.pragma('optimize');
    const last = +get('last_vacuum', 0);
    let vacuumed = false;
    if (Date.now() - last > 6.5 * DAY) { db.exec('VACUUM'); set('last_vacuum', Date.now()); vacuumed = true; }
    record('db', `optimize${vacuumed ? ', vacuum' : ''}`);
    return { vacuumed };
  }

  // ---- 4. archive growth, reported weekly (files are never deleted)
  function weeklyFilesReport({ dryRun = false } = {}) {
    const size = dirSize(D.files);
    const prev = JSON.parse(get('files_size_history', '[]'));
    const last = prev[prev.length - 1];
    if (last && Date.now() - last.t < 6.5 * DAY) return null;
    const growth = last ? size - last.size : null;
    if (!dryRun) {
      set('files_size_history', JSON.stringify([...prev, { t: Date.now(), size }].slice(-60)));
      warn(`ארכיון הקבצים: ${gb(size)} ג״ב${growth !== null ? ` (${growth >= 0 ? '+' : '−'}${gb(Math.abs(growth))} ג״ב מאז הבדיקה הקודמת)` : ''}. הקבצים אינם נמחקים אוטומטית.`);
      record('files-report', `${gb(size)} GB`);
    }
    return { size, growth };
  }

  // journald: keep our own (user) journal to 30 days; warn when the whole journal is large (system cap needs root).
  function journal() {
    const { spawnSync } = require('child_process');
    const out = { user_bytes: null, total_bytes: null };
    try {
      spawnSync('journalctl', ['--user', '--vacuum-time=30d'], { timeout: 30000 });
      const parse = (args) => { const r = spawnSync('journalctl', args, { encoding: 'utf8', timeout: 15000 }); const m = /take up ([\d.]+)([KMGT])/.exec(r.stdout || ''); return m ? Math.round(parseFloat(m[1]) * { K: 1024, M: 1048576, G: 1073741824, T: 1099511627776 }[m[2]]) : null; };
      out.user_bytes = parse(['--user', '--disk-usage']); out.total_bytes = parse(['--disk-usage']);
      if (out.total_bytes && out.total_bytes > 2 * 1073741824) {
        warn(`יומן המערכת (journald) תופס ${gb(out.total_bytes)} ג״ב ואין לו הגבלה. מומלץ להגדיר SystemMaxUse (דורש הרשאת מנהל).`, false);
      }
    } catch (e) { out.error = e.message; }
    record('journal', JSON.stringify(out));
    return out;
  }
  async function run({ dryRun = false } = {}) {
    const result = { dryRun };
    // the recycle bin: items older than the setting trash_days are deleted for good (one event per batch)
    try { result.trash = require('./trash').createTrash({ db, store }).expire({ dryRun }); if (result.trash.purged) record('trash', `${result.trash.purged} items purged (older than ${result.trash.days} days)`); } catch (e) { result.trash = { error: e.message }; record('trash', `failed: ${e.message}`); }
    if (!dryRun) { result.tmp = require('./vault').sweepTmp(); result.hashes = backfillHashes(); result.disk = checkDisk(); result.rotate = rotate(); result.journal = journal(); result.db = maintainDb(); result.files = weeklyFilesReport(); }
    else { result.disk = diskStatus(); }
    return result;
  }

  return { run, checkDisk, storage, rotate, journal, maintainDb, weeklyFilesReport, backfillHashes, dirSize };
}

module.exports = { createHousekeeping, dirSize };
