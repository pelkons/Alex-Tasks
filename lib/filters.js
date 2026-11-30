'use strict';
// User-managed mail filters, applied in CODE before any model call (in the daily import and in live mail).
//   action delete : the mail leaves the system (recycle bin, then gone); a re-import meets the same rule again
//   action skip   : "to the archive": the mail stays (mail tab, search) but is never sent to a model, so no tasks
//   action fyi    : facts only (no tasks), cheap model
//   action task   : every such mail ends with a task (the gate checks it, the code creates one if the assistant did not); beats every other rule and the code noise filter
// (the old action "relevant" is now "task")
// Rule kinds: sender (exact address), domain, text (a plain phrase in subject/body), regex (advanced). An optional project scope limits a rule to mail about that project.
const { now } = require('./db');
const { bad, missing } = require('./store');

const ACTIONS = ['delete', 'skip', 'fyi', 'task'];
const ORDER = ['task', 'delete', 'skip', 'fyi']; // the winning action when several rules match
const KINDS = ['sender', 'domain', 'text', 'regex'];
const addrOf = (s) => String(((/<([^>]+)>/.exec(s || '') || [])[1] || s || '')).trim().toLowerCase();
const ACTION_HE = { delete: 'למחוק', skip: 'לארכיון', fyi: 'לידיעה בלבד', task: 'תמיד משימה' };
const actionOf = (a) => (a === 'relevant' ? 'task' : String(a || 'skip').trim());

function createFilters({ db, store }) {
  const q = (sql) => db.prepare(sql);
  const row = (id) => { const r = q('SELECT * FROM mail_filters WHERE id=?').get(id); if (!r) throw missing('הכלל לא נמצא'); return r; };
  const list = () => q('SELECT f.*, p.name_he AS project FROM mail_filters f LEFT JOIN projects p ON p.id=f.project_id ORDER BY f.id').all().map((r) => ({ ...r, enabled: !!r.enabled, action_he: ACTION_HE[r.action] }));

  function norm(b) {
    const kind = String(b.kind || '').trim(); if (!KINDS.includes(kind)) throw bad('סוג כלל לא תקין');
    const action = actionOf(b.action); if (!ACTIONS.includes(action)) throw bad('פעולה לא תקינה: delete, skip, fyi או task');
    let pattern = String(b.pattern ?? '').trim(); if (!pattern) throw bad('יש להזין תבנית');
    if (kind === 'sender' || kind === 'domain') pattern = pattern.toLowerCase().replace(/^@/, '');
    if (kind === 'regex') { try { new RegExp(pattern, 'i'); } catch { throw bad('הביטוי הרגולרי אינו תקין'); } }
    const field = ['subject', 'body', 'any'].includes(b.field) ? b.field : 'any';
    const project = b.project ?? b.project_id; const pid = project ? store.findProject(project).id : null;
    return { kind, action, pattern, field, project_id: pid, note: String(b.note ?? '').slice(0, 200) };
  }
  function add(actor, b) {
    const r = norm(b);
    const dup = q('SELECT id FROM mail_filters WHERE kind=? AND pattern=? AND action=? AND COALESCE(project_id,0)=?').get(r.kind, r.pattern, r.action, r.project_id ?? 0);
    if (dup) return list().find((x) => x.id === dup.id);
    const id = q('INSERT INTO mail_filters (kind, pattern, field, project_id, action, note, enabled, created_at) VALUES (?,?,?,?,?,?,1,?)').run(r.kind, r.pattern, r.field, r.project_id, r.action, r.note, now()).lastInsertRowid;
    store.logEvent(actor, 'filter', id, 'create', 'pattern', null, `${r.kind}:${r.pattern} -> ${r.action}`);
    return list().find((x) => x.id === id);
  }
  function update(actor, id, b) {
    const cur = row(id);
    if (b.enabled !== undefined) { q('UPDATE mail_filters SET enabled=? WHERE id=?').run(b.enabled ? 1 : 0, id); store.logEvent(actor, 'filter', id, 'update', 'enabled', cur.enabled, b.enabled ? 1 : 0); }
    if (b.action !== undefined) { const a = actionOf(b.action); if (!ACTIONS.includes(a)) throw bad('פעולה לא תקינה'); q('UPDATE mail_filters SET action=? WHERE id=?').run(a, id); store.logEvent(actor, 'filter', id, 'update', 'action', cur.action, a); }
    return list().find((x) => x.id === id);
  }
  function remove(actor, id) { row(id); return require('./trash').createTrash({ db, store }).trashFilter(actor, id); } // to the recycle bin (restorable)

  // ---- matching
  const projectsIn = (text) => { const h = String(text || '').toLowerCase(); return store.listProjects().filter((p) => !p.is_default && [p.name_he, ...p.aliases].some((n) => n && [...String(n)].length >= 3 && h.includes(String(n).toLowerCase()))).map((p) => p.id); };
  function features(e) {
    const from = addrOf(e.forwarded_from || e.from_addr);
    const subject = String(e.original_subject || e.subject || ''); const body = String(e.body_text || '').slice(0, 8000);
    return { from, domain: from.split('@')[1] || '', subject, body, projects: e.project_id ? [e.project_id] : projectsIn(`${subject} ${body.slice(0, 3000)}`) };
  }
  function ruleMatches(r, f) {
    if (r.project_id && !f.projects.includes(r.project_id)) return false;
    const p = r.pattern;
    switch (r.kind) {
      case 'sender': return f.from === p;
      case 'domain': return f.domain === p || f.domain.endsWith('.' + p);
      case 'text': { const lp = p.toLowerCase(); return (r.field !== 'body' && f.subject.toLowerCase().includes(lp)) || (r.field !== 'subject' && f.body.toLowerCase().includes(lp)); }
      case 'regex': { const re = new RegExp(p, 'i'); return (r.field !== 'body' && re.test(f.subject)) || (r.field !== 'subject' && re.test(f.body)); }
      default: return false;
    }
  }
  // the winning rule for an email: "task" beats everything (a person the owner always wants), then delete, skip, fyi
  function match(e, rules = null) {
    const f = features(e); const hits = (rules || list().filter((r) => r.enabled)).filter((r) => ruleMatches(r, f));
    for (const a of ORDER) { const r = hits.find((x) => x.action === a); if (r) return { rule: r, action: a }; }
    return null;
  }
  // how many mails of the last N days a rule (not yet saved) would catch
  function preview(b, days = 30) {
    const r = { ...norm(b), enabled: true };
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const rows = q(`SELECT id, from_addr, forwarded_from, subject, original_subject, body_text, project_id, COALESCE(mail_date, forwarded_date, received_at) d FROM emails WHERE archived = 0 AND COALESCE(import_state,'') NOT IN ('container','outer') AND COALESCE(mail_date, forwarded_date, received_at) >= ? ORDER BY d DESC`).all(since);
    const hit = rows.filter((e) => ruleMatches(r, features(e)));
    return { days, total: rows.length, matches: hit.length, examples: hit.slice(0, 5).map((e) => ({ id: e.id, from: addrOf(e.forwarded_from || e.from_addr), subject: String(e.original_subject || e.subject || '').slice(0, 80) })) };
  }
  const trash = () => require('./trash').createTrash({ db, store });
  const delMail = (id, rule) => trash().trashEmail(store.assistantId(), id, { reason: 'filter', summary: `כלל סינון: ${rule.pattern}` });
  // stamp an email with its filter result; skip mails are finished here (stored, searchable, never sent to a model); delete mails go to the recycle bin
  function apply(emailId) {
    const e = q('SELECT * FROM emails WHERE id=?').get(emailId); if (!e) return null;
    const m = match(e); if (!m) return null;
    q('UPDATE mail_filters SET hits=hits+1 WHERE id=?').run(m.rule.id);
    if (m.action === 'delete') { delMail(emailId, m.rule); return { ...m, deleted: true }; }
    q('UPDATE emails SET filter_action=?, filter_rule=? WHERE id=?').run(m.action, m.rule.id, emailId);
    if (m.action === 'task') q('UPDATE emails SET noise_reason=NULL WHERE id=?').run(emailId);
    if (m.action === 'skip') {
      q("UPDATE emails SET import_state=CASE WHEN import_state IS NULL OR import_state IN ('parsed','staged') THEN 'noise' ELSE import_state END, triage='noise', noise_reason=?, processed_at=COALESCE(processed_at, ?) WHERE id=?").run(`כלל שלך: ${m.rule.kind} ${m.rule.pattern}`, now(), emailId);
      q("UPDATE events SET processed_at=? WHERE entity='email' AND entity_id=? AND processed_at IS NULL").run(now(), emailId);
    }
    return m;
  }
  // ---- EARLIER MAIL: a rule acts on mail that arrives after it; "also earlier mails" (the checkbox when adding, the ↺ button) applies it to the mail already stored:
  //   delete: the mails and the tasks made only from them go to the recycle bin
  //   skip / fyi: the mails are stamped; the OPEN tasks made only from them go to the archive (cancelled, with a note)
  //   task: the mails that have no task are queued for the assistant again (the gate makes sure each ends with a task; the cost gate holds a big batch)
  // "made only from them": every mail linked to the task matches the rule, and the owner did not create the task himself
  function earlierScan(id) {
    const r = { ...row(id), enabled: true };
    const winners = list().filter((x) => x.enabled && x.id !== r.id && ORDER.indexOf(x.action) < ORDER.indexOf(r.action)); // a stronger rule keeps its mail
    const rows = q(`SELECT id, from_addr, forwarded_from, subject, original_subject, body_text, project_id, filter_rule FROM emails WHERE archived = 0 AND COALESCE(import_state,'') NOT IN ('container','outer')`).all();
    const mails = rows.filter((e) => { const f = features(e); return ruleMatches(r, f) && !winners.some((x) => ruleMatches(x, f)); });
    const ids = new Set(mails.map((e) => e.id));
    let tasks = [];
    if (r.action !== 'task' && ids.size) {
      const owner = store.ownerId();
      const cand = q(`SELECT t.id, t.title, t.created_by, s.is_closed,
          (SELECT json_group_array(x.email_id) FROM (SELECT email_id FROM task_emails WHERE task_id=t.id UNION SELECT t.source_email_id WHERE t.source_email_id IS NOT NULL) x) AS mails
        FROM tasks t JOIN statuses s ON s.id=t.status_id
        WHERE (t.source_email_id IS NOT NULL OR EXISTS (SELECT 1 FROM task_emails te WHERE te.task_id=t.id)) ORDER BY t.id`).all();
      tasks = cand.filter((t) => { const m = JSON.parse(t.mails || '[]').filter(Boolean); return t.created_by !== owner && m.length && m.every((x) => ids.has(x)) && (r.action === 'delete' || !t.is_closed); })
        .map((t) => ({ id: t.id, title: t.title }));
    }
    const untasked = r.action === 'task' ? mails.filter((e) => !q('SELECT 1 FROM task_emails WHERE email_id=? UNION SELECT 1 FROM tasks WHERE source_email_id=?').get(e.id, e.id)) : [];
    return { rule: r, mails, tasks, untasked };
  }
  function earlierPreview(id) {
    const { rule, mails, tasks, untasked } = earlierScan(id);
    return { id: rule.id, action: rule.action, mails: mails.length, tasks: tasks.map((t) => ({ id: t.id, title: t.title })), to_queue: untasked.length };
  }
  function applyEarlier(actor, id) {
    const { rule, mails, tasks, untasked } = earlierScan(id);
    const cancelled = q('SELECT name_he FROM statuses WHERE is_closed=1 AND is_done=0 ORDER BY sort LIMIT 1').get() || q('SELECT name_he FROM statuses WHERE is_closed=1 ORDER BY sort LIMIT 1').get();
    const out = { id: rule.id, action: rule.action, mails: mails.length, archived: 0, deleted: 0, queued: 0 };
    db.transaction(() => {
      if (rule.action === 'delete') {
        for (const t of tasks) { trash().trashTask(actor, t.id); out.deleted++; }
        for (const e of mails) delMail(e.id, rule);
        q('UPDATE mail_filters SET hits=hits+?, earlier_at=? WHERE id=?').run(mails.length, now(), rule.id);
      } else {
        stampEarlier(rule, mails);
        for (const t of tasks) {
          store.updateTask(actor, t.id, { status: cancelled.name_he });
          store.addNote(actor, { task: t.id, text: `הועברה לארכיון: כלל סינון "${rule.pattern}"` });
          out.archived++;
        }
        for (const e of untasked) { // back to the assistant as new mail; the "task" stamp makes it end with a task
          q("UPDATE emails SET import_state=CASE WHEN import_state IN ('noise','review') THEN NULL ELSE import_state END, triage=NULL, noise_reason=NULL, processed_at=NULL WHERE id=?").run(e.id);
          store.logEvent(actor, 'email', e.id, 'received', 'subject', null, String(e.original_subject || e.subject || '').slice(0, 200));
          out.queued++;
        }
      }
      store.logEvent(actor, 'filter', rule.id, 'update', 'earlier', null, JSON.stringify(out));
    })();
    return out;
  }
  function stampEarlier(rule, mails) {
    let stamped = 0;
    for (const e of mails) {
      if (e.filter_rule === rule.id) continue;
      q('UPDATE emails SET filter_action=?, filter_rule=? WHERE id=?').run(rule.action, rule.id, e.id); stamped++;
      if (rule.action === 'skip') {
        q("UPDATE emails SET import_state=CASE WHEN import_state IS NULL OR import_state IN ('parsed','staged') THEN 'noise' ELSE import_state END, triage='noise', noise_reason=?, processed_at=COALESCE(processed_at, ?) WHERE id=?").run(`כלל שלך: ${rule.kind} ${rule.pattern}`, now(), e.id);
        q("UPDATE events SET processed_at=? WHERE entity='email' AND entity_id=? AND processed_at IS NULL").run(now(), e.id);
      }
    }
    if (stamped) q('UPDATE mail_filters SET hits=hits+?, earlier_at=? WHERE id=?').run(stamped, now(), rule.id); else q('UPDATE mail_filters SET earlier_at=? WHERE id=?').run(now(), rule.id);
  }
  return { list, add, update, remove, match, preview, apply, features, earlierPreview, applyEarlier, ACTIONS, KINDS };
}
module.exports = { createFilters, ACTIONS, KINDS, ACTION_HE };
