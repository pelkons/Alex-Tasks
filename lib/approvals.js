'use strict';
// TASK MODES and the owner's APPROVAL screen "הצעות" (docs/TASK-MODES.md).
//   auto   - the assistant creates, updates and closes tasks itself (as before);
//   semi   - every new task, update and closure the assistant decides on (outside the owner's own chat requests) waits here as a card;
//   manual - the assistant still reads and decides everything, but only CLOSURES are shown; new tasks and updates are kept HIDDEN, so that
//            switching back is instant: the owner picks which of the hidden ones surface (since a date, the last week, the last 24 hours, none).
// The gate is code, not an instruction: lib/apply.js, the task API and the closure sweep call divert() and never write the task when it says so.
// Rejecting a new-task card teaches: a later proposal from the same sender that looks like a rejected one is filed as rejected at once (restorable).
const { now } = require('./db');
const { bad, missing } = require('./store');

const MODES = ['auto', 'semi', 'manual'];
const MODE_HE = { auto: 'אוטומטי', semi: 'חצי אוטומטי', manual: 'ידני' };
const NEW_FIELDS = ['title', 'description', 'project', 'assignee', 'requester', 'due_date', 'due_source', 'priority', 'status', 'parent_task_id', 'source_date', 'unassigned_reason'];

function ensureTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS approvals (id INTEGER PRIMARY KEY, kind TEXT NOT NULL, task_id INTEGER, email_id INTEGER, run_id INTEGER, data TEXT NOT NULL DEFAULT '{}', reason TEXT,
      sender TEXT, thread TEXT, emails TEXT NOT NULL DEFAULT '[]', status TEXT NOT NULL, mode TEXT, merge_into INTEGER, result_task_id INTEGER, result TEXT, edited INTEGER NOT NULL DEFAULT 0,
      rephrase_req TEXT, rephrase_state TEXT, rephrase_at TEXT, created_at TEXT NOT NULL, updated_at TEXT, decided_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, kind);
    CREATE INDEX IF NOT EXISTS idx_approvals_email ON approvals(email_id);
    CREATE TABLE IF NOT EXISTS approval_blocks (id INTEGER PRIMARY KEY, sender TEXT, thread TEXT, words TEXT NOT NULL DEFAULT '[]', task_id INTEGER, email_id INTEGER, approval_id INTEGER, kind TEXT NOT NULL, created_at TEXT NOT NULL);
    CREATE INDEX IF NOT EXISTS idx_approval_blocks_sender ON approval_blocks(sender);`);
}

const addrOf = (raw) => { const s = String(raw || ''); const m = /<([^>]+)>/.exec(s); return (m ? m[1] : s).trim().toLowerCase() || null; };
const jaccard = (a, b) => { if (!a.size || !b.size) return 0; let n = 0; for (const w of a) if (b.has(w)) n++; return n / (a.size + b.size - n); };
const parse = (s, d) => { try { return JSON.parse(s); } catch { return d; } };

function createApprovals({ db, store }) {
  ensureTables(db);
  const q = (sql) => db.prepare(sql);
  const { wordsOf } = require('./closure');
  const words = (t) => wordsOf(t);
  const setting = (k) => q('SELECT value FROM settings WHERE key=?').get(k)?.value ?? null;
  const setSetting = (k, v) => q('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));

  const mode = () => (MODES.includes(setting('task_mode')) ? setting('task_mode') : 'auto');
  const runNow = () => { try { return q('SELECT id, trigger FROM claude_runs WHERE finished_at IS NULL ORDER BY id DESC LIMIT 1').get() || null; } catch { return null; } };
  // the owner's own request in the chat ("make a task for...") is his decision: it is never held
  const ownerAsked = () => runNow()?.trigger === 'chat';
  // does this write by `actor` wait for the owner? kind: new | update | close
  function holds(actor, kind) {
    if (actor !== store.assistantId() || ownerAsked()) return false;
    const m = mode(); if (m === 'auto') return false;
    return kind === 'close' || m === 'semi' || m === 'manual';
  }
  const statusFor = (kind) => (mode() === 'manual' && kind !== 'close' ? 'hidden' : 'open');

  function mailOf(emailId) {
    if (!emailId) return null;
    return q('SELECT id, from_addr, forwarded_from, thread_key, subject, original_subject, mail_date, forwarded_date, received_at, direction FROM emails WHERE id=?').get(+emailId) || null;
  }
  const row = (id) => q('SELECT * FROM approvals WHERE id=?').get(id);

  // ---- create (the gate's other half)
  function propose(kind, { task = null, email = null, data = {}, reason = null } = {}) {
    if (!['new', 'update', 'close'].includes(kind)) throw bad('סוג הצעה לא מוכר');
    const e = mailOf(email); const sender = e ? addrOf(e.forwarded_from || e.from_addr) : null; const thread = e?.thread_key || null;
    const run = runNow(); const t = now();
    if (kind === 'new') {
      const w = words(`${data.title || ''}`);
      // the same request again (a later mail of the thread, the next run): one card, the newest wording, every mail on it
      const same = q("SELECT * FROM approvals WHERE kind='new' AND status IN ('open','hidden') AND COALESCE(run_id,-1)<>? ORDER BY id DESC LIMIT 200").all(run?.id ?? -2)
        .find((a) => { const d = parse(a.data, {}); const s = jaccard(w, words(d.title || '')); return s >= 0.6 || (thread && a.thread === thread && s >= 0.34); });
      if (same) {
        const mails = [...new Set([...parse(same.emails, []), same.email_id, email].filter(Boolean).map(Number))];
        const d = same.edited ? parse(same.data, {}) : { ...parse(same.data, {}), ...data };
        q('UPDATE approvals SET data=?, emails=?, reason=COALESCE(?,reason), updated_at=? WHERE id=?').run(JSON.stringify(d), JSON.stringify(mails), reason, t, same.id);
        return { ...row(same.id), deduped: true };
      }
      // the owner rejected one like it from the same sender: filed as rejected at once (he sees it under "נדחו" and can restore it)
      const blk = sender ? q("SELECT * FROM approval_blocks WHERE kind='new' AND sender=?").all(sender).find((b) => (thread && b.thread === thread) || jaccard(w, new Set(parse(b.words, []))) >= 0.5) : null;
      const st = blk ? 'rejected' : statusFor('new');
      const id = q('INSERT INTO approvals (kind, task_id, email_id, run_id, data, reason, sender, thread, emails, status, mode, result, created_at, updated_at, decided_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?,?,?)')
        .run('new', null, e?.id ?? null, run?.id ?? null, JSON.stringify(data), reason, sender, thread, '[]', st, mode(), blk ? `דומה להצעה שנדחתה (#${blk.approval_id})` : null, t, t, blk ? t : null).lastInsertRowid;
      return row(id);
    }
    const tk = store.getTask(+task);
    if (kind === 'close') {
      if (tk.status_closed) return null;
      if (q("SELECT 1 FROM approval_blocks WHERE kind='close' AND task_id=? AND COALESCE(email_id,0)=COALESCE(?,0)").get(tk.id, e?.id ?? null)) return null; // he said "still open" to this very evidence
    }
    // one open card per task and kind: the newer decision replaces the older one (an update merges its changes)
    const prev = q("SELECT * FROM approvals WHERE kind=? AND task_id=? AND status IN ('open','hidden') ORDER BY id DESC LIMIT 1").get(kind, tk.id);
    if (prev) {
      const pd = parse(prev.data, {});
      const d = kind === 'update' ? { ...pd, ...data, input: { ...(pd.input || {}), ...(data.input || {}) }, note: [pd.note, data.note].filter(Boolean).join('\n') } : { ...pd, ...data };
      const mails = [...new Set([...parse(prev.emails, []), prev.email_id, e?.id].filter(Boolean).map(Number))];
      q('UPDATE approvals SET data=?, reason=COALESCE(?,reason), emails=?, status=?, updated_at=? WHERE id=?').run(JSON.stringify(d), reason, JSON.stringify(mails), prev.status === 'hidden' ? statusFor(kind) : prev.status, t, prev.id);
      return row(prev.id);
    }
    const id = q('INSERT INTO approvals (kind, task_id, email_id, run_id, data, reason, sender, thread, emails, status, mode, created_at, updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,?,?)')
      .run(kind, tk.id, e?.id ?? null, run?.id ?? null, JSON.stringify(data), reason, sender, thread, '[]', statusFor(kind), mode(), t, t).lastInsertRowid;
    return row(id);
  }
  // the gate used by every write path of the assistant: returns the card when the write must wait, null when it may go ahead
  function divert(actor, kind, args) { return holds(actor, kind) ? (propose(kind, args) || { skipped: true }) : null; }

  // ---- read
  const personName = (v) => { if (v === undefined || v === null || v === '') return null; try { return store.findPerson(v).name_he; } catch { return String(v); } };
  const projectOf = (v) => { try { return v ? store.findProject(v) : store.findProject(store.defaultProjectId()); } catch { return null; } };
  const dmy = (iso) => { try { return new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', year: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso)).replace(',', ''); } catch { return ''; } };
  function similar(d, limit = 3) {
    const w = words(`${d.title || ''} ${d.description || ''}`); if (!w.size) return [];
    const pid = projectOf(d.project)?.id;
    return q('SELECT t.id, t.title, t.description, t.project_id, p.name_he project FROM tasks t JOIN statuses s ON s.id=t.status_id JOIN projects p ON p.id=t.project_id WHERE s.is_closed=0').all()
      .map((t) => ({ id: t.id, title: t.title, project: t.project, score: jaccard(w, words(`${t.title} ${t.description || ''}`)) + (pid && t.project_id === pid ? 0.08 : 0) }))
      .filter((t) => t.score >= 0.18).sort((a, b) => b.score - a.score).slice(0, limit).map(({ id, title, project }) => ({ id, title, project }));
  }
  function changeLines(input) {
    const out = [];
    for (const [k, v] of Object.entries(input || {})) {
      const label = { status: 'סטטוס', priority: 'חשיבות', due: 'תאריך יעד', due_date: 'תאריך יעד', assignee: 'אחראי', requester: 'מבקש', project: 'פרויקט', title: 'כותרת', description: 'תיאור' }[k];
      if (!label || k === 'due_source') continue;
      let val = v;
      if (k === 'status' && /^\d+$/.test(String(v))) val = q('SELECT name_he FROM statuses WHERE id=?').get(+v)?.name_he || v;
      if (k === 'priority' && /^\d+$/.test(String(v))) val = q('SELECT name_he FROM priorities WHERE id=?').get(+v)?.name_he || v;
      if (k === 'assignee' || k === 'requester') val = personName(v) || 'ללא';
      if (k === 'project') val = projectOf(v)?.name_he || v;
      out.push({ field: k, label, value: val === null || val === '' ? 'ללא' : String(val) });
    }
    return out;
  }
  // the update / closure note a card adds to its task: the owner's edited text, else the assistant's reason and note
  const updateText = (a, d) => (d.text != null ? String(d.text) : `${a.reason || ''}${d.note ? '\n' + d.note : ''}`.trim());
  function view(a) {
    const d = parse(a.data, {});
    const e = mailOf(a.email_id);
    const out = { id: a.id, kind: a.kind, status: a.status, reason: a.reason, created_at: a.created_at, decided_at: a.decided_at, result: a.result, result_task_id: a.result_task_id, merge_into: a.merge_into,
      rephrase: a.rephrase_state ? { state: a.rephrase_state, req: a.rephrase_req } : null, mails: [...new Set([a.email_id, ...parse(a.emails, [])].filter(Boolean))].length };
    if (e) out.source = { email_id: e.id, sender: personName(addrOf(e.forwarded_from || e.from_addr)) || addrOf(e.forwarded_from || e.from_addr), subject: e.original_subject || e.subject || '', date: e.forwarded_date || e.mail_date || e.received_at, when: dmy(e.forwarded_date || e.mail_date || e.received_at) };
    if (a.kind === 'new') {
      const p = projectOf(d.project);
      out.fields = { title: d.title || '', description: d.description || '', project_id: p?.id ?? null, project: p?.name_he || '', assignee: d.assignee ?? null, assignee_name: personName(d.assignee), requester: d.requester ?? null, requester_name: personName(d.requester), due_date: d.due_date || null, priority: d.priority || null };
      if (out.fields.assignee === null && d.assignee === undefined) { out.fields.assignee = store.ownerId(); out.fields.assignee_name = personName(store.ownerId()); }
      if (['open', 'hidden', 'rejected'].includes(a.status)) out.similar = similar(d);
    } else {
      let t = null; try { t = store.getTask(a.task_id); } catch { /* deleted */ }
      out.task = t ? { id: t.id, title: t.title, project: t.project, project_id: t.project_id, status: t.status, closed: !!t.status_closed } : { id: a.task_id, title: '(נמחקה)', gone: true };
      if (a.kind === 'update') { out.changes = changeLines(d.input); out.note = d.note || ''; out.action = d.action || 'update'; }
      if (a.kind !== 'new') out.text = updateText(a, d); // what is added to the task's history on approval (the owner may edit it)
      if (a.kind === 'close') { out.verdict = d.verdict || 'done'; out.quote = d.quote || null; }
    }
    return out;
  }
  function list({ status = 'open', limit = 300 } = {}) {
    const st = status === 'rejected' ? ['rejected'] : status === 'done' ? ['approved', 'merged'] : status === 'hidden' ? ['hidden'] : ['open'];
    const order = status === 'open' ? 'ORDER BY id DESC' : 'ORDER BY COALESCE(decided_at, created_at) DESC';
    return q(`SELECT * FROM approvals WHERE status IN (${st.map(() => '?').join(',')}) ${order} LIMIT ?`).all(...st, limit).map(view);
  }
  const counts = () => { const c = Object.fromEntries(q('SELECT status, COUNT(*) n FROM approvals GROUP BY status').all().map((r) => [r.status, r.n])); return { open: c.open || 0, hidden: c.hidden || 0, rejected: c.rejected || 0, done: (c.approved || 0) + (c.merged || 0), mode: mode(), mode_he: MODE_HE[mode()] }; };
  const get = (id) => { const a = row(id); if (!a) throw missing('ההצעה לא נמצאה'); return a; };

  // ---- the owner edits a new-task card (project, people, title, due, importance, description)
  function edit(id, b = {}) {
    const a = get(id);
    if (!['open', 'hidden', 'rejected'].includes(a.status)) throw bad('ההצעה כבר הוכרעה');
    const d = parse(a.data, {});
    if (a.kind !== 'new') { // an update or a closure: only the text that goes into the task
      if (b.text === undefined) throw bad('בהצעת עדכון אפשר לערוך רק את הטקסט');
      d.text = String(b.text).slice(0, 4000);
      q('UPDATE approvals SET data=?, edited=1, updated_at=? WHERE id=?').run(JSON.stringify(d), now(), id);
      return view(row(id));
    }
    for (const k of ['title', 'description', 'project', 'assignee', 'requester', 'due_date', 'priority']) if (b[k] !== undefined) d[k] = b[k] === '' ? null : b[k];
    if (b.due !== undefined) d.due_date = b.due || null;
    if ((b.due !== undefined || b.due_date !== undefined) && d.due_date) d.due_source = 'manual'; // the owner set it
    if (b.priority !== undefined) d.priority_by_owner = true;
    if (!String(d.title || '').trim()) throw bad('יש להזין כותרת');
    q('UPDATE approvals SET data=?, edited=1, updated_at=? WHERE id=?').run(JSON.stringify(d), now(), id);
    return view(row(id));
  }

  // ---- approve: the owner's act; the writes go through the normal store functions (logged, undoable)
  const statusId = (name) => q('SELECT id FROM statuses WHERE name_he=?').get(name)?.id;
  const mailsOf = (a) => [...new Set([a.email_id, ...parse(a.emails, [])].filter(Boolean).map(Number))];
  function approve(id, b = {}) {
    if (Object.keys(b).some((k) => ['title', 'description', 'project', 'assignee', 'requester', 'due', 'due_date', 'priority', 'text'].includes(k))) edit(id, b);
    const a = get(id);
    if (!['open', 'hidden'].includes(a.status)) throw bad('ההצעה כבר הוכרעה');
    const d = parse(a.data, {}); const owner = store.ownerId(), asst = store.assistantId(); const t = now();
    const done = (status, result, taskId = null, mergeInto = null) => { q('UPDATE approvals SET status=?, result=?, result_task_id=?, merge_into=?, decided_at=? WHERE id=?').run(status, result, taskId, mergeInto, t, id); return view(row(id)); };
    return db.transaction(() => {
      if (a.kind === 'new') {
        const into = b.merge_into ?? null;
        if (into) { // merge into an existing task: its mails and the wording go there, no new task
          const keep = store.getTask(+into);
          for (const m of mailsOf(a)) { try { store.linkTaskEmail(owner, keep.id, m, 'updated'); } catch { /* already linked */ } }
          store.addNote(owner, { task: keep.id, text: `צורף: ${d.title}${d.description ? '\n' + d.description : ''}` });
          return done('merged', `צורפה למשימה #${keep.id}`, keep.id, keep.id);
        }
        const input = {}; for (const k of NEW_FIELDS) if (d[k] !== undefined && d[k] !== null) input[k] = d[k];
        if (d.assignee === null) input.assignee = null;
        const [first, ...rest] = mailsOf(a);
        const task = store.createTask(asst, { ...input, email: first });
        for (const m of rest) { try { store.linkTaskEmail(asst, task.id, m, 'updated'); } catch { /* ok */ } }
        if (d.priority_by_owner && d.priority) store.updateTask(owner, task.id, { priority: d.priority }); // the owner's level wins and is locked
        return done('approved', `נוצרה משימה #${task.id}`, task.id);
      }
      const tk = store.getTask(a.task_id);
      if (a.kind === 'close') {
        if (tk.status_closed) return done('approved', 'כבר סגורה', tk.id);
        const cancelled = d.verdict === 'obsolete';
        store.updateTask(owner, tk.id, { status: d.status || statusId(cancelled ? 'בוטל' : 'הושלם') });
        { const txt = updateText(a, d); if (txt) store.addNote(owner, { task: tk.id, text: `${cancelled ? 'בוטלה' : 'נסגרה'}: ${txt}` }); }
        for (const m of mailsOf(a)) { try { store.linkTaskEmail(owner, tk.id, m, 'closed'); } catch { /* ok */ } }
        if (d.closure_auto) { try { q('INSERT INTO closure_auto (task_id, run_id, event_id, verdict, email_id, quote, reason, confidence, closed_at) VALUES (?,?,?,?,?,?,?,?,?)').run(tk.id, a.run_id, null, d.verdict || 'done', a.email_id, d.quote || null, a.reason, d.confidence ?? null, t); } catch { /* the learning table is optional */ } }
        return done('approved', cancelled ? 'בוטלה' : 'נסגרה', tk.id);
      }
      // update
      const input = { ...(d.input || {}) };
      if (input.priority !== undefined && tk.priority_locked) delete input.priority;
      if (Object.keys(input).length) store.updateTask(owner, tk.id, input);
      const text = updateText(a, d);
      if (text) store.addNote(owner, { task: tk.id, text: `${d.action === 'advance' ? 'התקדמה' : 'עודכנה'}: ${text}` });
      for (const m of mailsOf(a)) { try { store.linkTaskEmail(owner, tk.id, m, 'updated'); } catch { /* ok */ } }
      return done('approved', 'עודכנה', tk.id);
    })();
  }

  // ---- "בוצע": the owner says the work is already done: the card is approved (the task made / updated, its mails linked) and the task closed at once
  function markDone(id, b = {}) {
    if (get(id).kind === 'close') return approve(id, b);
    return db.transaction(() => {
      const v = approve(id, b); const tid = v.result_task_id; if (!tid) return v;
      const tk = store.getTask(tid);
      if (!tk.status_closed) { store.updateTask(store.ownerId(), tid, { status: statusId('הושלם') }); store.addNote(store.ownerId(), { task: tid, text: 'בוצע (מסך הצעות)' }); }
      q('UPDATE approvals SET result=? WHERE id=?').run(v.status === 'merged' ? `צורפה ונסגרה #${tid}` : `נסגרה כבוצעה #${tid}`, id);
      return view(row(id));
    })();
  }

  // ---- reject: remembered (a similar proposal from the same sender is filed as rejected; a closure is not proposed again on the same evidence)
  function reject(id) {
    const a = get(id); if (!['open', 'hidden'].includes(a.status)) throw bad('ההצעה כבר הוכרעה');
    const d = parse(a.data, {}); const t = now();
    db.transaction(() => {
      q("UPDATE approvals SET status='rejected', result=NULL, decided_at=? WHERE id=?").run(t, id);
      if (a.kind === 'new' && (a.sender || a.thread)) q('INSERT INTO approval_blocks (sender, thread, words, approval_id, kind, created_at) VALUES (?,?,?,?,?,?)').run(a.sender, a.thread, JSON.stringify([...words(d.title || '')]), id, 'new', t);
      if (a.kind === 'close') q('INSERT INTO approval_blocks (task_id, email_id, approval_id, kind, created_at) VALUES (?,?,?,?,?)').run(a.task_id, a.email_id, id, 'close', t);
    })();
    if (a.kind === 'new' && a.email_id) { try { require('./feedback').createFeedback({ db, store }).record(store.ownerId(), { item_type: 'email', item_id: a.email_id, verdict: 'down', reason: 'לא משימה' }); } catch { /* optional */ } }
    return view(row(id));
  }
  // restore a rejected card: back to the open list, and the rule it taught is forgotten
  function restore(id) {
    const a = get(id); if (a.status !== 'rejected') throw bad('רק הצעה שנדחתה ניתנת לשחזור');
    db.transaction(() => {
      q("UPDATE approvals SET status='open', result=NULL, decided_at=NULL, updated_at=? WHERE id=?").run(now(), id);
      q('DELETE FROM approval_blocks WHERE approval_id=?').run(id);
      const blockedBy = /#(\d+)/.exec(a.result || ''); if (blockedBy) q('DELETE FROM approval_blocks WHERE approval_id=?').run(+blockedBy[1]);
    })();
    return view(row(id));
  }

  // ---- the mode switch (Settings). Leaving manual: the owner picks which hidden cards surface; the rest stay filed as "expired"
  function setMode(next, { surface = 'new', since = null } = {}) {
    if (!MODES.includes(next)) throw bad('מצב לא מוכר');
    const prev = mode(); let surfaced = 0, expired = 0;
    db.transaction(() => {
      setSetting('task_mode', next); setSetting('task_mode_at', now());
      if (prev === 'manual' && next !== 'manual') {
        const cut = surface === 'all' ? '0000' : surface === 'since' ? String(since || '').slice(0, 10) : surface === 'week' ? new Date(Date.now() - 7 * 86400000).toISOString() : surface === 'day' ? new Date(Date.now() - 86400000).toISOString() : null;
        if (surface === 'since' && !/^\d{4}-\d{2}-\d{2}$/.test(cut)) throw bad('יש לבחור תאריך');
        for (const a of q("SELECT * FROM approvals WHERE status='hidden'").all()) {
          let live = cut !== null && String(a.created_at) >= cut;
          if (live && a.task_id) { try { live = !store.getTask(a.task_id).status_closed; } catch { live = false; } }
          q('UPDATE approvals SET status=?, updated_at=? WHERE id=?').run(live ? 'open' : 'expired', now(), a.id); live ? surfaced++ : expired++;
        }
      }
    })();
    return { mode: next, mode_he: MODE_HE[next], surfaced, expired, hidden: counts().hidden };
  }

  // ---- "make a task" from a mail: the form starts from what the assistant already decided about it (also in manual mode, where it was kept hidden)
  function forEmail(emailId) {
    const e = mailOf(emailId); if (!e) throw missing('המייל לא נמצא');
    const a = q("SELECT * FROM approvals WHERE kind='new' AND (email_id=? OR EXISTS (SELECT 1 FROM json_each(approvals.emails) j WHERE j.value=?)) ORDER BY CASE status WHEN 'open' THEN 0 WHEN 'hidden' THEN 1 ELSE 2 END, id DESC LIMIT 1").get(e.id, e.id);
    if (a && ['open', 'hidden', 'rejected'].includes(a.status)) return { approval_id: a.id, ...view(a) };
    const proj = q('SELECT project_id FROM emails WHERE id=?').get(e.id)?.project_id || null;
    const sender = addrOf(e.forwarded_from || e.from_addr); let requester = null; try { requester = sender ? store.findPerson(sender).id : null; } catch { /* unknown sender */ }
    const subj = String(e.original_subject || e.subject || '').replace(/^\s*((re|fw|fwd|השב|העבר)\s*:\s*)+/gi, '').trim();
    const fields = { title: subj, description: '', project: proj, requester, assignee: store.ownerId(), due_date: null, priority: null };
    return { approval_id: null, kind: 'new', fields: { ...fields, project_id: proj, project: projectOf(proj)?.name_he || '', requester_name: personName(requester), assignee_name: personName(store.ownerId()) }, similar: similar(fields), source: { email_id: e.id, subject: subj } };
  }
  // the owner's form from a mail (or from scratch): a task now, and a card the assistant made for that mail is closed as approved
  function createFromForm(b = {}) {
    const owner = store.ownerId();
    const input = {}; for (const k of ['title', 'description', 'project', 'assignee', 'requester', 'priority']) if (b[k] !== undefined && b[k] !== '') input[k] = b[k];
    if (b.due || b.due_date) input.due_date = b.due || b.due_date;
    if (b.assignee === null) input.assignee = null;
    if (b.email) input.email = +b.email;
    return db.transaction(() => {
      if (b.merge_into) {
        const keep = store.getTask(+b.merge_into);
        if (b.email) { try { store.linkTaskEmail(owner, keep.id, +b.email, 'updated'); } catch { /* ok */ } }
        store.addNote(owner, { task: keep.id, text: `צורף: ${input.title || ''}${input.description ? '\n' + input.description : ''}` });
        if (b.approval_id) q("UPDATE approvals SET status='merged', result=?, merge_into=?, result_task_id=?, decided_at=? WHERE id=? AND status IN ('open','hidden','rejected')").run(`צורפה למשימה #${keep.id}`, keep.id, keep.id, now(), +b.approval_id);
        return { merged: keep.id, task: keep };
      }
      const task = store.createTask(owner, input);
      const aid = b.approval_id ? +b.approval_id : (b.email ? q("SELECT id FROM approvals WHERE kind='new' AND email_id=? AND status IN ('open','hidden') ORDER BY id DESC LIMIT 1").get(+b.email)?.id : null);
      if (aid) q("UPDATE approvals SET status='approved', result=?, result_task_id=?, decided_at=? WHERE id=? AND status IN ('open','hidden','rejected')").run(`נוצרה משימה #${task.id}`, task.id, now(), aid);
      return { task };
    })();
  }

  // ---- "rephrase" (a field with a mic in the card): the request is queued here, the runner asks the model and writes the new wording back
  function requestRephrase(id, text) {
    const a = get(id); if (a.kind !== 'new') throw bad('אפשר לנסח מחדש רק הצעה למשימה חדשה');
    const req = String(text || '').trim(); if (!req) throw bad('מה לשנות בניסוח?');
    q("UPDATE approvals SET rephrase_req=?, rephrase_state='wait', rephrase_at=? WHERE id=?").run(req.slice(0, 1000), now(), id);
    return view(row(id));
  }
  const nextRephrase = () => q("SELECT * FROM approvals WHERE rephrase_state='wait' ORDER BY rephrase_at LIMIT 1").get() || null;
  function rephrasePrompt(a) {
    const d = parse(a.data, {}); const e = a.email_id ? q('SELECT subject, body_text FROM emails WHERE id=?').get(a.email_id) : null;
    const body = e ? require('./textclean').clean(e.body_text || '', { max: 2500 }) : '';
    return `You rewrite ONE task card of a Hebrew task system for a construction project manager. Write in Hebrew.\nCurrent title: ${d.title || ''}\nCurrent description: ${d.description || ''}\n${e ? `Source mail subject: ${e.subject || ''}\nSource mail text:\n${body}\n` : ''}\nThe owner's request (may be in Russian or Hebrew): ${a.rephrase_req}\n\nAnswer with ONLY a JSON object: {"title": "...", "description": "..."}. Title: a short action (max 90 chars), no ID numbers. Description: 1-3 short lines, only facts from the mail or the request. No invented dates.`;
  }
  function finishRephrase(id, text, error = null) {
    const a = row(id); if (!a) return null;
    if (error) { q("UPDATE approvals SET rephrase_state='failed' WHERE id=?").run(id); return null; }
    const m = /\{[\s\S]*\}/.exec(String(text || '')); const j = m ? parse(m[0], null) : null;
    if (!j || !String(j.title || '').trim()) { q("UPDATE approvals SET rephrase_state='failed' WHERE id=?").run(id); return null; }
    const d = parse(a.data, {}); d.title = String(j.title).trim().slice(0, 300); if (j.description !== undefined) d.description = String(j.description || '').trim();
    q("UPDATE approvals SET data=?, edited=1, rephrase_state='done', updated_at=? WHERE id=?").run(JSON.stringify(d), now(), id);
    return view(row(id));
  }

  return { MODES, MODE_HE, mode, setMode, holds, ownerAsked, propose, divert, list, counts, view: (id) => view(get(id)), edit, approve, markDone, reject, restore, forEmail, createFromForm, requestRephrase, nextRephrase, rephrasePrompt, finishRephrase, similar };
}

module.exports = { createApprovals, ensureTables, MODES, MODE_HE };
