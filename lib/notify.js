'use strict';
// Reminders (code only, no assistant) and notifications: attention items, a short Hebrew digest for the owner,
// quiet hours and Shabbat. What is queued here reaches the owner as an assistant message in the chat (the site shows it, Telegram forwards it);
// the web push of the same reminders is lib/push.js. Nothing is sent by email.
const { now } = require('./db');

const DEFAULTS = { notify_telegram: '1', quiet_start: '22:00', quiet_end: '07:00', shabbat: '1' };
const CFG = require('./config').get();
const siteBase = (db) => require('./config').siteUrl(db);
const fmt = (iso) => (iso ? iso.split('-').reverse().join('/') : '');

function jerusalemParts(d = new Date()) {
  const o = {};
  for (const p of new Intl.DateTimeFormat('en-GB', { timeZone: 'Asia/Jerusalem', weekday: 'short', hour: '2-digit', minute: '2-digit', hourCycle: 'h23', year: 'numeric', month: '2-digit', day: '2-digit' }).formatToParts(d)) o[p.type] = p.value;
  return { dow: ['Sun', 'Mon', 'Tue', 'Wed', 'Thu', 'Fri', 'Sat'].indexOf(o.weekday), minutes: +o.hour * 60 + +o.minute, date: `${o.year}-${o.month}-${o.day}` };
}
const toMin = (hhmm) => { const [h, m] = String(hhmm).split(':').map(Number); return h * 60 + (m || 0); };

// post(text): puts a message into the owner's chat (the runner passes it; the site process only queues)
function createNotify(db, store, { post } = {}) {
  const q = (sql) => db.prepare(sql);
  const get = (k) => q('SELECT value FROM settings WHERE key=?').get(k)?.value ?? DEFAULTS[k];
  const set = (k, v) => q('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));

  function settings() {
    return { notify_telegram: get('notify_telegram') === '1', quiet_start: get('quiet_start'), quiet_end: get('quiet_end'), shabbat: get('shabbat') === '1' };
  }
  function saveSettings(b) {
    const bool = (v) => (v ? '1' : '0');
    if (b.notify_telegram !== undefined) set('notify_telegram', bool(b.notify_telegram));
    if (b.shabbat !== undefined) set('shabbat', bool(b.shabbat));
    for (const k of ['quiet_start', 'quiet_end']) if (b[k] !== undefined) { if (!/^\d{1,2}:\d{2}$/.test(b[k])) throw new Error('bad time'); set(k, b[k]); }
    return settings();
  }

  // quiet hours (22:00-07:00) and Shabbat (Friday 16:00 to Saturday 20:00), Asia/Jerusalem
  function isQuiet(d = new Date()) {
    const { dow, minutes } = jerusalemParts(d);
    const qs = toMin(get('quiet_start')), qe = toMin(get('quiet_end'));
    if (qs > qe ? (minutes >= qs || minutes < qe) : (minutes >= qs && minutes < qe)) return true;
    if (get('shabbat') === '1') {
      if (dow === 5 && minutes >= 16 * 60) return true;
      if (dow === 6 && minutes < 20 * 60) return true;
    }
    return false;
  }

  function enqueue({ title, body = '', link = null, urgency = 'digest', dedupe = null }) {
    if (dedupe && q("SELECT 1 FROM notifications WHERE dedupe_key=? AND created_at > ?").get(dedupe, new Date(Date.now() - 20 * 3600000).toISOString())) return null;
    return q('INSERT INTO notifications (title, body, link, urgency, dedupe_key, created_at) VALUES (?,?,?,?,?,?)').run(title, body, link, urgency, dedupe, now()).lastInsertRowid;
  }

  const hooks = {}; // hooks.daily: the web push summary of the daily reminders (lib/push.js), set by the runner
  const bossIds = () => store.listPeople().filter((p) => /הממונה/.test(p.notes || '')).map((p) => p.id);

  // The attention list must stay short enough for the owner to read: task reminders are not kept there,
  // and an open question or suggestion of the assistant expires after ATTN_DAYS days without an answer (silently: no event, so the
  // assistant is not told "the owner dismissed it").
  const ATTN_DAYS = 3;
  function tidyAttention(at = Date.now()) {
    const a = q("UPDATE attention SET status='dismissed' WHERE status='open' AND kind='reminder' AND task_id IS NOT NULL").run().changes;
    const b = q("UPDATE attention SET status='dismissed' WHERE status='open' AND kind='question' AND text LIKE 'דורש בדיקה (%'").run().changes;
    const c = q("UPDATE attention SET status='dismissed' WHERE status='open' AND kind IN ('question','suggestion') AND created_at < ?").run(new Date(at - ATTN_DAYS * 86400000).toISOString()).changes;
    return { reminders: a, checks: b, expired: c };
  }

  // code-only daily job: a digest of what is urgent (overdue, due soon, stale)
  function runDaily(today = jerusalemParts().date) {
    const tomorrow = new Date(Date.parse(today + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10);
    const open = store.listTasks({ open: '1' });
    const stale = new Date(Date.now() - 3 * 86400000).toISOString();
    // due / overdue / stale tasks are NOT attention items any more: the task list, the overdue block and the morning digest show them.
    // They used to be added every morning and never removed (hundreds of items). Clear what is left, and expire old open items.
    const make = () => false;
    tidyAttention();
    const lists = { overdue: [], stale: [], soon: [], urgentToday: [] };
    for (const t of open) {
      if (t.due_date && t.due_date < today) { lists.overdue.push(t); make('overdue', t, `באיחור: ${t.title} (יעד ${fmt(t.due_date)})`); }
      else if (t.due_date && (t.due_date === today || t.due_date === tomorrow)) { lists.soon.push(t); make('soon', t, `${t.due_date === today ? 'היום' : 'מחר'} יעד: ${t.title}`); }
      if (t.status === 'בטיפול' && t.updated_at < stale) { lists.stale.push(t); make('stale', t, `ללא התקדמות 3 ימים: ${t.title}`); }
      if (t.priority === 'דחוף' && t.due_date === today) lists.urgentToday.push(t);
    }
    // reminders of tasks that were closed meanwhile are no longer needed
    q("UPDATE attention SET status='dismissed' WHERE status='open' AND kind='reminder' AND task_id IN (SELECT t.id FROM tasks t JOIN statuses s ON s.id=t.status_id WHERE s.is_closed=1)").run();
    if (hooks.daily) { try { hooks.daily({ overdue: lists.overdue, soon: lists.soon, today }); } catch { /* a push must never break the reminders */ } }
    const urgent = [...new Map([...lists.overdue, ...lists.urgentToday].map((t) => [t.id, t])).values()];
    if (urgent.length || lists.soon.length || lists.stale.length) {
      const line = (t) => `• ${t.title}${t.requester ? ' · מאת ' + t.requester : ''}${t.due_date ? ' · עד ' + fmt(t.due_date) : ''}\n  ${siteBase(db)}/task/${t.id}`;
      const parts = [];
      if (lists.overdue.length) parts.push(`באיחור (${lists.overdue.length}):\n` + lists.overdue.slice(0, 8).map(line).join('\n'));
      const soon = lists.soon.filter((t) => !lists.overdue.includes(t));
      if (soon.length) parts.push(`יעד היום או מחר (${soon.length}):\n` + soon.slice(0, 8).map(line).join('\n'));
      if (lists.stale.length) parts.push(`בטיפול בלי התקדמות 3 ימים (${lists.stale.length}):\n` + lists.stale.slice(0, 5).map(line).join('\n'));
      enqueue({ title: 'סיכום בוקר: משימות שדורשות תשומת לב', body: parts.join('\n\n'), link: siteBase(db) + '/', urgency: 'digest', dedupe: `digest:${today}` });
    }
    return { overdue: lists.overdue.length, stale: lists.stale.length, soon: lists.soon.length };
  }

  // there is no attention list on the site (the owner's choice): every question or suggestion of the assistant
  // reaches him as a chat message (held back during quiet hours)
  function onAttention(row) {
    if (row.kind === 'reminder') return;
    const t = row.task_id ? store.getTask(row.task_id) : null;
    const boss = t && t.requester_id && bossIds().includes(t.requester_id);
    const title = boss ? `שאלה של אלכס לגבי בקשה של ${t.requester}` : row.kind === 'question' ? 'שאלה של אלכס' : 'הצעה של אלכס';
    const body = t ? `${row.text}\n\n${t.title}\n${siteBase(db)}/task/${t.id}` : row.text;
    enqueue({ title, body, link: t ? `${siteBase(db)}/task/${t.id}` : siteBase(db) + '/', urgency: 'urgent', dedupe: `q:${row.id}` });
  }

  // post what is waiting to the chat, unless it is quiet time; digests wait for the next morning, urgent items for the end of the quiet time
  async function flush(d = new Date()) {
    if (!post || isQuiet(d)) return 0;
    const rows = q('SELECT * FROM notifications WHERE sent_at IS NULL ORDER BY id').all();
    if (!rows.length) return 0;
    const lastDigest = q("SELECT created_at FROM notifications WHERE urgency='digest' AND sent_at IS NOT NULL ORDER BY id DESC LIMIT 1").get();
    const today = jerusalemParts(d).date;
    const digests = rows.filter((r) => r.urgency === 'digest' && !(lastDigest && jerusalemParts(new Date(lastDigest.created_at)).date === today));
    const urgents = rows.filter((r) => r.urgency === 'urgent');
    const send = [...digests, ...urgents];
    if (!send.length) { q('UPDATE notifications SET sent_at=? WHERE sent_at IS NULL AND urgency=\'digest\'').run(now()); return 0; }
    const subject = urgents.length && !digests.length ? urgents[0].title : (digests[0] ? digests[0].title : urgents[0].title);
    const text = send.map((r) => (send.length > 1 ? `${r.title}\n\n` : '') + r.body).join('\n\n———\n\n') + `\n\nלפתיחת המערכת: ${siteBase(db)}`;
    await post(`${subject}\n\n${text}`);
    q(`UPDATE notifications SET sent_at=? WHERE id IN (${rows.map(() => '?').join(',')})`).run(now(), ...rows.map((r) => r.id));
    return send.length;
  }

  return { settings, saveSettings, isQuiet, enqueue, runDaily, tidyAttention, onAttention, flush, bossIds, hooks };
}

module.exports = { createNotify, DEFAULTS, jerusalemParts };
