'use strict';
// THE TASK VIEW (Settings "תצוגת משימות חדשה", setting key `task_view`): a second, lighter way to work the open tasks. Read fast, close, correct, send a mail.
// This file owns the data of that view and the SOLUTION SUGGESTIONS ("✓ נראה שנפתר"):
//  * list(): every open task with ONE line of its latest event (a mail in its thread or linked to it, the owner's sent mail, a note, a status change),
//    the days it has been waiting, and its open suggestion.
//  * detail(id): the short timeline ("מה קרה"), what is needed ("מה צריך"), the suggestion with its evidence, and the defaults of the mail sheet.
//  * suggestions: the daily closure sweep (lib/closure.js) stores verdicts it was NOT sure enough to act on (confidence below the auto-close bar) and the mail run
//    stores the closure check's quotes on tasks Alex left open. One open suggestion per task; a dismissed one never comes back with the same evidence.
//    Accepting closes the task with the evidence as the note; dismissing is recorded as feedback.
//  * the mail sheet: the owner's draft goes through the OUTBOX like every mail (lib/outbox.js): prepared here as a pending draft, approved by the owner's
//    web session on the existing approve route (the exact content hash), sent by Alex Link. Only then afterSend() applies the chosen status.
const { now } = require('./db');
const { bad, missing } = require('./store');

const MAIL_DATE = 'COALESCE(e.forwarded_date, e.mail_date, e.received_at)';
const SUGGEST_MIN = 0.55; // a sweep verdict from here up to the auto-close bar becomes a suggestion
const clip = (s, n) => { const t = String(s || '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n - 1).trimEnd() + '…' : t; };

function ensureTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS task_suggestions (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, verdict TEXT NOT NULL, item_kind TEXT NOT NULL, item_id INTEGER NOT NULL,
      email_id INTEGER, quote TEXT NOT NULL, reason TEXT, confidence REAL, source TEXT NOT NULL, state TEXT NOT NULL DEFAULT 'open', created_at TEXT NOT NULL, decided_at TEXT, decided_by INTEGER);
    CREATE INDEX IF NOT EXISTS idx_task_sugg_task ON task_suggestions(task_id, state);
    CREATE TABLE IF NOT EXISTS closure_misses (id INTEGER PRIMARY KEY, task_id INTEGER NOT NULL, event_id INTEGER UNIQUE, closed_at TEXT NOT NULL, closed_by INTEGER, via TEXT, state TEXT NOT NULL DEFAULT 'pending',
      email_id INTEGER, reason TEXT, quote TEXT, score REAL, project_id INTEGER, person_id INTEGER, created_at TEXT NOT NULL, judged_at TEXT);`); // the same table as lib/closure.js (an accepted suggestion is recorded there as caught)
}

// ---- suggestions: storage only (no model calls here). Used by the sweep, the mail run and the API.
function createSuggestions({ db, store }) {
  ensureTables(db);
  const q = (s) => db.prepare(s);
  const openOf = (taskId) => q("SELECT * FROM task_suggestions WHERE task_id=? AND state='open' ORDER BY id DESC LIMIT 1").get(taskId) || null;
  // returns the id of the open suggestion, or null when nothing was stored (closed task, dismissed evidence, a stronger one is already open)
  function suggest({ taskId, verdict, itemKind, itemId, quote, reason = null, confidence = null, source }) {
    if (!['completes', 'obsolete'].includes(verdict)) return null;
    if (!['email', 'chat', 'file'].includes(itemKind) || !(+itemId > 0) || !String(quote || '').trim()) return null;
    let t; try { t = store.getTask(+taskId); } catch { return null; }
    if (t.status_closed) return null;
    if (q("SELECT 1 FROM task_suggestions WHERE task_id=? AND item_kind=? AND item_id=? AND state IN ('dismissed','accepted')").get(t.id, itemKind, +itemId)) return null; // never again on the same evidence
    const conf = confidence === null || confidence === undefined ? null : Math.max(0, Math.min(1, +confidence || 0));
    const cur = openOf(t.id);
    if (cur && cur.item_kind === itemKind && cur.item_id === +itemId) {
      if ((conf ?? 0) > (cur.confidence ?? 0)) q('UPDATE task_suggestions SET confidence=?, quote=?, reason=COALESCE(?, reason), verdict=? WHERE id=?').run(conf, clip(quote, 240), reason ? clip(reason, 120) : null, verdict, cur.id);
      return cur.id;
    }
    if (cur && (cur.confidence ?? 0) > (conf ?? 0)) return null; // the stronger evidence stays
    return db.transaction(() => {
      if (cur) q("UPDATE task_suggestions SET state='replaced', decided_at=? WHERE id=?").run(now(), cur.id);
      return q('INSERT INTO task_suggestions (task_id, verdict, item_kind, item_id, email_id, quote, reason, confidence, source, state, created_at) VALUES (?,?,?,?,?,?,?,?,?,?,?)')
        .run(t.id, verdict, itemKind, +itemId, itemKind === 'email' ? +itemId : null, clip(quote, 240), reason ? clip(reason, 120) : null, conf, String(source || 'sweep'), 'open', now()).lastInsertRowid;
    })();
  }
  // the owner reopened a task: what was suggested before no longer stands
  const staleFor = (taskId) => q("UPDATE task_suggestions SET state='stale', decided_at=? WHERE task_id=? AND state='open'").run(now(), taskId).changes;
  return { suggest, openOf, staleFor, SUGGEST_MIN };
}

function createTaskView({ db, store, outbox = null, feedback = null }) {
  const q = (s) => db.prepare(s);
  const sugg = createSuggestions({ db, store });
  const statusId = (name) => q('SELECT id FROM statuses WHERE name_he=?').get(name)?.id;
  const ownerEmails = () => new Set(store.listPeople().filter((p) => p.role === 'owner').flatMap((p) => p.emails.map((x) => String(x).toLowerCase())));
  const addrOf = (s) => { const m = /<([^>]+)>/.exec(String(s || '')); return String(m ? m[1] : s || '').trim().toLowerCase(); };
  const nameOf = (s) => { const m = /^(.*?)\s*<[^>]+>\s*$/.exec(String(s || '')); return (m ? m[1] : '').replace(/["']/g, '').trim(); };
  // who wrote a mail: "אתה" for the owner, else the person's Hebrew name, else the display name in the header
  function whoMaps() {
    const byMail = new Map(); for (const p of store.listPeople()) for (const e of p.emails) byMail.set(String(e).toLowerCase(), p);
    return { byMail, mine: ownerEmails() };
  }
  function mailWho(e, maps) {
    if (e.direction === 'sent') return { who: 'אתה', mine: true };
    const raw = e.forwarded_from || e.from_addr; const a = addrOf(raw);
    if (maps.mine.has(a)) return { who: 'אתה', mine: true };
    const p = maps.byMail.get(a);
    return { who: p ? p.name_he : (nameOf(raw) || a.split('@')[0] || '?'), mine: false, person_id: p ? p.id : null, email: a || null };
  }
  function gist(e) {
    try {
      const { parseForwarded } = require('./forward');
      const p = parseForwarded(e.body_text || '', e.subject || '');
      const line = String(p.forwarded ? p.body : e.body_text || '').split('\n').map((x) => x.trim()).find((x) => x.length > 8 && !/^(\[|cid:|https?:|>)/i.test(x)) || '';
      return clip(line || e.original_subject || e.subject || '', 140);
    } catch { return clip(e.original_subject || e.subject || '', 140); }
  }
  // the mails of a task: its source, the linked ones and the later ones of the source's thread (newest first, each once)
  function mailsOf(t, limit = 40) {
    const out = new Map();
    const src = t.source_email_id ? q(`SELECT e.*, ${MAIL_DATE} AS d FROM emails e WHERE e.id=?`).get(t.source_email_id) : null;
    if (src) out.set(src.id, { ...src, src: true });
    for (const e of q(`SELECT e.*, ${MAIL_DATE} AS d FROM task_emails te JOIN emails e ON e.id=te.email_id WHERE te.task_id=? ORDER BY d DESC LIMIT ?`).all(t.id, limit)) if (!out.has(e.id)) out.set(e.id, e);
    if (src && src.thread_key) for (const e of q(`SELECT e.*, ${MAIL_DATE} AS d FROM emails e WHERE e.thread_key=? AND e.id<>? AND ${MAIL_DATE} > ? AND COALESCE(e.import_state,'') NOT IN ('noise','dup') ORDER BY d DESC LIMIT ?`).all(src.thread_key, src.id, String(src.d || ''), limit)) if (!out.has(e.id)) out.set(e.id, e);
    return [...out.values()].sort((a, b) => String(b.d || '').localeCompare(String(a.d || '')));
  }
  const sentOf = (taskId) => q("SELECT id, subject, body_text, to_json, status, COALESCE(sent_at, approved_at) AS d FROM outbox WHERE task_id=? AND status IN ('approved','sending','sent') ORDER BY id DESC LIMIT 20").all(taskId);
  const notesOf = (taskId, limit = 30) => q('SELECT n.id, n.text, n.created_at, n.author_id, p.name_he AS author, p.role FROM notes n LEFT JOIN people p ON p.id=n.author_id WHERE n.task_id=? ORDER BY n.id DESC LIMIT ?').all(taskId, limit);
  const statusEvents = (taskId, limit = 20) => q("SELECT e.id, e.old_value, e.new_value, e.created_at, e.actor_id, p.name_he AS actor, p.role FROM events e LEFT JOIN people p ON p.id=e.actor_id WHERE e.entity='task' AND e.entity_id=? AND e.field='status' AND e.action='update' AND e.undone_at IS NULL ORDER BY e.id DESC LIMIT ?").all(taskId, limit);
  const whoOfActor = (role, name) => (role === 'owner' ? 'אתה' : role === 'assistant' ? 'אלכס' : name || '');
  const toNames = (json) => { try { return JSON.parse(json || '[]').map((a) => a.name || a.email).filter(Boolean).join(', '); } catch { return ''; } };
  const daysSince = (iso) => (iso ? Math.max(0, Math.floor((Date.now() - Date.parse(iso)) / 86400000)) : null);

  // the evidence of a suggestion, as the screen shows it
  function evidence(s, t) {
    if (!s) return null;
    const out = { id: s.id, verdict: s.verdict, quote: s.quote, reason: s.reason, confidence: s.confidence, source: s.source, kind: s.item_kind, email_id: s.email_id, who: '', at: null, other_thread: false };
    if (s.item_kind === 'email') {
      const e = q(`SELECT e.*, ${MAIL_DATE} AS d FROM emails e WHERE e.id=?`).get(s.item_id);
      if (e) {
        const w = mailWho(e, whoMaps()); out.who = w.who; out.at = e.d;
        const srcKey = t.source_email_id ? q('SELECT thread_key FROM emails WHERE id=?').get(t.source_email_id)?.thread_key : null;
        out.other_thread = !srcKey || e.thread_key !== srcKey;
      }
    } else if (s.item_kind === 'chat') {
      const m = q('SELECT created_at FROM chat_messages WHERE id=?').get(s.item_id); out.who = 'אתה'; out.at = m ? m.created_at : null;
    } else if (s.item_kind === 'file') {
      const f = q('SELECT * FROM files WHERE id=?').get(s.item_id); out.who = f ? f.original_name : ''; out.at = f ? f.created_at : null; if (f && f.email_id) out.email_id = f.email_id;
    }
    return out;
  }

  // ---- the list: every open task, one line of its latest event
  function lastEvent(t, maps) {
    const c = [];
    const mail = mailsOf(t, 3).find((e) => !e.src);
    if (mail) { const w = mailWho(mail, maps); c.push({ kind: w.mine ? 'sent' : 'mail', who: w.who, at: mail.d, text: gist(mail), email_id: mail.id }); }
    const ob = sentOf(t.id)[0];
    if (ob && ob.d) c.push({ kind: 'sent', who: 'אתה', at: ob.d, text: clip(ob.subject, 80) });
    const n = notesOf(t.id, 1)[0];
    if (n) c.push({ kind: 'note', who: whoOfActor(n.role, n.author), at: n.created_at, text: clip(n.text, 90) });
    const st = statusEvents(t.id, 1)[0];
    if (st) c.push({ kind: 'status', who: whoOfActor(st.role, st.actor), at: st.created_at, text: st.new_value });
    c.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    return c[0] || null;
  }
  function waitingSince(t) {
    if (t.status !== 'ממתין') return null;
    const ev = q("SELECT created_at FROM events WHERE entity='task' AND entity_id=? AND field='status' AND new_value=? AND undone_at IS NULL ORDER BY id DESC LIMIT 1").get(t.id, t.status);
    return ev ? ev.created_at : (t.updated_at || t.created_at);
  }
  function list() {
    const maps = whoMaps(); const owner = store.ownerId();
    const open = new Map(q("SELECT * FROM task_suggestions WHERE state='open'").all().map((s) => [s.task_id, s]));
    const tasks = store.listTasks({ open: '1' }).map((t) => {
      const s = open.get(t.id) || null; const ws = waitingSince(t);
      return { ...t, priority_reason: undefined, last: lastEvent(t, maps), wait_days: ws ? daysSince(ws) : null, mine: !t.assignee_id || t.assignee_id === owner,
        sugg: s ? { id: s.id, verdict: s.verdict, confidence: s.confidence } : null };
    });
    return { owner_id: owner, tasks };
  }

  // ---- one task: the timeline, the need, the suggestion, the mail defaults
  function detail(id) {
    const t = store.getTask(id); const maps = whoMaps();
    const items = [];
    const mails = mailsOf(t, 40);
    for (const e of mails) { const w = mailWho(e, maps); items.push({ key: 'e' + e.id, kind: w.mine ? 'sent' : 'mail', who: w.who, at: e.d, text: gist(e), email_id: e.id, src: !!e.src }); }
    for (const o of sentOf(t.id)) items.push({ key: 'o' + o.id, kind: 'sent', who: 'אתה', at: o.d, text: clip((toNames(o.to_json) ? 'ל' + toNames(o.to_json) + ': ' : '') + (o.body_text || o.subject), 140), outbox_id: o.id, status: o.status });
    for (const n of notesOf(t.id)) items.push({ key: 'n' + n.id, kind: 'note', who: whoOfActor(n.role, n.author), at: n.created_at, text: clip(n.text, 220) });
    for (const s of statusEvents(t.id)) items.push({ key: 's' + s.id, kind: 'status', who: whoOfActor(s.role, s.actor), at: s.created_at, text: `${s.old_value || ''} ← ${s.new_value}` });
    if (!mails.some((e) => e.src)) items.push({ key: 'c' + t.id, kind: 'created', who: t.created_by_name ? whoOfActor(t.created_by === store.ownerId() ? 'owner' : t.created_by === store.assistantId() ? 'assistant' : '', t.created_by_name) : '', at: t.created_at, text: 'נוצרה' });
    items.sort((a, b) => String(b.at || '').localeCompare(String(a.at || '')));
    const src = mails.find((e) => e.src) || null;
    const need = String(t.description || '').trim() || (src ? gist(src) : '') || t.title;
    // the mail sheet: to the person the task waits for (assignee who is not the owner) or the one who asked; a reply to the newest mail from someone else
    const owner = store.ownerId(); const people = store.listPeople();
    const pick = (pid) => { const p = pid && people.find((x) => x.id === pid); return p && p.emails && p.emails[0] && p.role !== 'assistant' && p.role !== 'owner' ? { person_id: p.id, name: p.name_he, email: String(p.emails[0]).toLowerCase() } : null; };
    let to = (t.status === 'ממתין' || (t.assignee_id && t.assignee_id !== owner)) ? pick(t.assignee_id !== owner ? t.assignee_id : null) : null;
    to = to || pick(t.requester_id);
    const lastIn = mails.find((e) => !mailWho(e, maps).mine) || null;
    if (!to && lastIn) { const w = mailWho(lastIn, maps); if (w.email) to = { person_id: w.person_id || null, name: w.who, email: w.email }; }
    const replyTo = lastIn || src;
    const baseSubj = replyTo ? String(replyTo.original_subject || replyTo.subject || '').replace(/^\s*((re|fw|fwd|השב|הועבר)\s*:\s*)+/i, '').trim() : '';
    const draft = q("SELECT * FROM outbox WHERE task_id=? AND status IN ('draft','pending') ORDER BY id DESC LIMIT 1").get(t.id) || null;
    return {
      id: t.id, need: clip(need, 400), timeline: items.slice(0, 60), sugg: evidence(sugg.openOf(t.id), t), wait_days: daysSince(waitingSince(t)),
      mail: { to, subject: baseSubj ? 'RE: ' + baseSubj : t.title, reply_to_email_id: replyTo ? replyTo.id : null, draft: draft ? draftView(draft) : null },
    };
  }
  function draftView(r) {
    const js = (v) => { try { return JSON.parse(v || '[]'); } catch { return []; } };
    return { id: r.id, status: r.status, to: js(r.to_json), cc: js(r.cc_json), attachments: js(r.attachments_json).map((x) => ({ name: x.name })), subject: r.subject, body: r.body_text, by_owner: r.created_by === store.ownerId(), created_at: r.created_at };
  }
  // the newest draft of the task that Alex wrote after `after` (the sheet asked him at that time)
  function draftAfter(taskId, after) {
    const r = q("SELECT * FROM outbox WHERE task_id=? AND status IN ('draft','pending') AND created_at >= ? ORDER BY id DESC LIMIT 1").get(taskId, String(after || ''));
    return r ? draftView(r) : null;
  }

  // ---- the suggestion's two buttons
  function accept(actor, taskId) {
    const t = store.getTask(taskId); const s = sugg.openOf(t.id); if (!s) throw missing('אין הצעה פתוחה למשימה');
    if (t.status_closed) { q("UPDATE task_suggestions SET state='stale', decided_at=? WHERE id=?").run(now(), s.id); return { closed: false, already_closed: true }; }
    const ev = evidence(s, t);
    const cancelled = s.verdict === 'obsolete';
    const target = statusId(cancelled ? 'בוטל' : 'הושלם') || q('SELECT id FROM statuses WHERE is_done=1 ORDER BY sort LIMIT 1').get().id;
    const fmt = (iso) => { try { return new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit' }).format(new Date(iso)); } catch { return ''; } };
    const line = `«${s.quote}»${ev.who ? ' — ' + ev.who : ''}${ev.at ? ', ' + fmt(ev.at) : ''}`;
    return db.transaction(() => {
      const before = q('SELECT COALESCE(MAX(id),0) m FROM events').get().m;
      store.updateTask(actor, t.id, { status: target });
      store.addNote(actor, { task: t.id, text: `${cancelled ? 'בוטלה' : 'נסגרה'} לפי ההצעה של אלכס\nראיה: ${line}` });
      if (s.email_id) { try { store.linkTaskEmail(actor, t.id, s.email_id, 'closed'); } catch { /* the mail may be gone */ } }
      q("UPDATE task_suggestions SET state='accepted', decided_at=?, decided_by=? WHERE id=?").run(now(), actor, s.id);
      // the closing learner (lib/closure.js) must not ask a model why this closing was missed: it was caught, as a suggestion
      const stEv = q("SELECT id, created_at FROM events WHERE id > ? AND entity='task' AND entity_id=? AND field='status' ORDER BY id DESC LIMIT 1").get(before, t.id);
      if (stEv) { try { q("INSERT OR IGNORE INTO closure_misses (task_id, event_id, closed_at, closed_by, via, state, email_id, reason, quote, project_id, person_id, created_at, judged_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)").run(t.id, stEv.id, stEv.created_at, actor, 'owner', 'caught', s.email_id, 'suggested', s.quote, t.project_id, t.requester_id || t.assignee_id || null, now(), now()); } catch { /* the table is created by lib/closure.js */ } }
      return { closed: true, task_id: t.id, prev_status: t.status_id, status: target, verdict: s.verdict };
    })();
  }
  function dismiss(actor, taskId) {
    const t = store.getTask(taskId); const s = sugg.openOf(t.id); if (!s) throw missing('אין הצעה פתוחה למשימה');
    q("UPDATE task_suggestions SET state='dismissed', decided_at=?, decided_by=? WHERE id=?").run(now(), actor, s.id);
    try { (feedback || require('./feedback').createFeedback({ db, store })).record(actor, { item_type: 'closure', item_id: t.id, verdict: 'down', reason_text: `לא נפתרה: «${clip(s.quote, 200)}»` }); } catch (e) { console.warn('suggestion feedback:', e.message); }
    return { dismissed: true, task_id: t.id };
  }

  // ---- the mail sheet. prepare(): the exact mail as a PENDING outbox draft of this task (Alex's draft updated, or a new one). The owner's web session then
  // approves its content hash on POST /api/outbox/:id/approve, like every card. afterSend(): only for an approved (or sent) mail of this task.
  function prepare(actor, taskId, b = {}) {
    if (!outbox) throw bad('שליחת מיילים אינה זמינה');
    const t = store.getTask(taskId);
    const to = Array.isArray(b.to) ? b.to : b.to ? [b.to] : [];
    if (!to.length) throw bad('חסר נמען');
    const body = String(b.body ?? '').replace(/\r\n/g, '\n');
    const fields = { to, subject: String(b.subject || '').trim(), body };
    const cur = b.outbox_id ? q('SELECT * FROM outbox WHERE id=?').get(+b.outbox_id) : null;
    if (cur && cur.task_id === t.id && ['draft', 'pending'].includes(cur.status)) {
      let v = outbox.update(actor, cur.id, fields);
      if (v.status === 'draft') v = outbox.submit(actor, cur.id);
      return v;
    }
    const reply = b.reply_to_email_id ? +b.reply_to_email_id : null;
    return outbox.create(actor, { kind: reply ? 'reply' : 'new', ...(reply ? { reply_to_email_id: reply } : {}), ...fields, task_id: t.id });
  }
  function afterSend(actor, taskId, b = {}) {
    const t = store.getTask(taskId);
    const r = q('SELECT id, task_id, status FROM outbox WHERE id=?').get(+b.outbox_id || 0);
    if (!r || r.task_id !== t.id) throw bad('המייל לא שייך למשימה');
    if (!['approved', 'sending', 'sent'].includes(r.status)) throw bad('המייל עוד לא אושר לשליחה');
    const after = b.after === 'close' ? 'close' : 'wait';
    const target = after === 'close' ? (statusId('הושלם') || q('SELECT id FROM statuses WHERE is_done=1 ORDER BY sort LIMIT 1').get().id) : statusId('ממתין');
    if (!target) throw bad('הסטטוס לא נמצא');
    if (t.status_closed && after === 'wait') return { status: t.status_id, prev_status: t.status_id, unchanged: true };
    if (t.status_id !== target) store.updateTask(actor, t.id, { status: target });
    return { status: target, prev_status: t.status_id, after };
  }

  return { list, detail, draftAfter, accept, dismiss, prepare, afterSend, suggestions: sugg };
}

module.exports = { createTaskView, createSuggestions, ensureTables, SUGGEST_MIN };
