'use strict';
// REPORTS TO THE DEVELOPER: the owner taps "לקלוד" in the ⋯ menu of a chat message to pass a bug or an idea to the developer
// (Claude Code, who maintains the system). The message, its context (the few messages before it, the task or page) and the
// owner's optional note are kept here; the developer reads the open ones and marks them handled. Alex does not act on them.
const { now } = require('./db');
const { HttpError } = require('./store');

function createDevReports(db) {
  const q = (s) => db.prepare(s);
  db.exec(`CREATE TABLE IF NOT EXISTS dev_reports (
    id INTEGER PRIMARY KEY, message_id INTEGER, note TEXT NOT NULL DEFAULT '', page TEXT, snapshot TEXT NOT NULL DEFAULT '{}',
    created_at TEXT NOT NULL, done_at TEXT, done_note TEXT)`);
  const clip = (s, n) => String(s ?? '').slice(0, n);

  function add({ message_id, note, page }) {
    const id = +message_id || null;
    const m = id ? q('SELECT id, author, text, created_at, task_id, kind FROM chat_messages WHERE id=?').get(id) : null;
    if (id && !m) throw new HttpError(404, 'ההודעה לא נמצאה');
    if (!m && !String(note || '').trim()) throw new HttpError(400, 'יש לכתוב מה לתקן');
    const before = m ? q('SELECT id, author, text, created_at FROM chat_messages WHERE id < ? AND (task_id IS ? ) ORDER BY id DESC LIMIT 4').all(m.id, m.task_id ?? null).reverse() : [];
    const snapshot = { message: m && { ...m, text: clip(m.text, 6000) }, before: before.map((x) => ({ ...x, text: clip(x.text, 1500) })) };
    const r = q('INSERT INTO dev_reports (message_id, note, page, snapshot, created_at) VALUES (?,?,?,?,?)').run(id, clip(note, 4000).trim(), clip(page, 300) || null, JSON.stringify(snapshot), now());
    return { id: Number(r.lastInsertRowid) };
  }
  function list({ open = true } = {}) {
    return q(`SELECT * FROM dev_reports ${open ? 'WHERE done_at IS NULL' : ''} ORDER BY id`).all().map((r) => ({ ...r, snapshot: JSON.parse(r.snapshot || '{}') }));
  }
  function done(id, note) {
    const c = q('UPDATE dev_reports SET done_at=?, done_note=? WHERE id=? AND done_at IS NULL').run(now(), clip(note, 1000) || null, +id).changes;
    return { id: +id, done: !!c };
  }
  return { add, list, done };
}

module.exports = { createDevReports };
