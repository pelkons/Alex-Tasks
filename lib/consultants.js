'use strict';
// THE CONSULTANTS LIST of a project ("רשימת יועצים", owner's request 2026-12-06): one table per project that the owner and the assistant keep TOGETHER.
// Columns: field (תחום), name, company, phone, email, notes. The owner edits it on the project's page (/projects/:id/consultants); the assistant adds and
// fills rows from the mail (`mesimot consultants add|set`). Rules in code:
//   - a cell the owner wrote is his and FINAL (owner_fields): the assistant's other value for it becomes a SUGGESTION (a small button at the row's end:
//     the owner accepts or rejects it; a rejected value is never suggested again);
//   - the assistant's "add" of someone already in the list (same email, same name, or same field + company) fills that row's empty cells instead of a new row;
//   - the assistant never deletes: only the owner, on the page;
//   - every row with a name is a PERSON: linked to the people list (found by email, then by name, else created as a contact), whose empty details it fills.
const { now } = require('./db');
const { bad, missing } = require('./store');

const COLS = ['role', 'name', 'company', 'phone', 'email', 'notes'];
const HE = { role: 'תחום', name: 'שם', company: 'חברה', phone: 'טלפון', email: 'מייל', notes: 'הערות' };
const clip = (s, n) => String(s ?? '').replace(/\s+/g, ' ').trim().slice(0, n);
const fold = (s) => String(s || '').toLowerCase().replace(/["'״׳`.,\-–()]/g, '').replace(/\s+/g, ' ').trim();
const emailsOf = (s) => (String(s || '').match(/[\w.+-]+@[\w-]+(?:\.[\w-]+)+/g) || []).map((x) => x.toLowerCase());

function createConsultants({ db, store }) {
  const q = (s) => db.prepare(s);
  const row = (id) => { const r = q('SELECT * FROM consultants WHERE id=? AND deleted_at IS NULL').get(+id); if (!r) throw missing('השורה לא נמצאה'); return r; };
  const view = (r) => ({ id: r.id, project_id: r.project_id, ...Object.fromEntries(COLS.map((c) => [c, r[c]])), person_id: r.person_id, owner_fields: JSON.parse(r.owner_fields || '[]'), suggest: JSON.parse(r.suggest || '{}'), source: r.source || null, updated_at: r.updated_at });
  const norm = (b) => { const o = {}; for (const c of COLS) if (b[c] !== undefined) o[c] = c === 'notes' ? String(b[c] ?? '').trim().slice(0, 1000) : clip(b[c], c === 'email' ? 200 : 120); return o; };

  function list(project) {
    const p = store.findProject(project);
    return { project: { id: p.id, name_he: p.name_he }, columns: COLS.map((c) => ({ key: c, label: HE[c] })), rows: q('SELECT * FROM consultants WHERE project_id=? AND deleted_at IS NULL ORDER BY sort, id').all(p.id).map(view) };
  }

  // the person of a row: by an email of the row, then by the exact name (one person only), else a new contact. His empty details are filled from the row.
  function syncPerson(actor, r, { owner }) {
    if (!r.name) return r.person_id || null;
    const mails = emailsOf(r.email);
    const people = q("SELECT * FROM people WHERE role NOT IN ('owner','assistant')").all();
    let p = r.person_id ? people.find((x) => x.id === r.person_id) : null;
    if (p && ![p.name_he, p.name_en].some((n) => fold(n) === fold(r.name)) && !mails.some((m) => JSON.parse(p.emails || '[]').includes(m))) p = null; // the row now names someone else
    if (!p && mails.length) p = people.find((x) => JSON.parse(x.emails || '[]').some((m) => mails.includes(m))) || null;
    if (!p) { const same = people.filter((x) => [x.name_he, x.name_en].some((n) => n && fold(n) === fold(r.name))); if (same.length === 1) p = same[0]; }
    if (!p) return store.createPerson(actor, { name: r.name, role: 'contact', company: r.company, role_text: r.role, phones: r.phone ? [r.phone] : [], emails: mails }).id;
    const b = {};
    if (!p.company && r.company) b.company = r.company;
    if (!p.role_text && r.role) b.role_text = r.role;
    const phones = JSON.parse(p.phones || '[]'); if (r.phone && !phones.some((x) => x.replace(/\D/g, '').endsWith(r.phone.replace(/\D/g, '').slice(-9)))) b.phones = [...phones, r.phone];
    const pm = JSON.parse(p.emails || '[]'); const add = mails.filter((m) => !pm.includes(m)); if (add.length) b.emails = [...pm, ...add];
    if (Object.keys(b).length) store.updatePerson(actor, p.id, b, { owner });
    return p.id;
  }
  const relink = (actor, id, owner) => { const r = q('SELECT * FROM consultants WHERE id=?').get(id); const pid = syncPerson(actor, r, { owner }); if (pid !== r.person_id) q('UPDATE consultants SET person_id=? WHERE id=?').run(pid, id); };
  const event = (actor, id, action, field, ov, nv) => { try { const ev = store.logEvent(actor, 'consultant', id, action, field, ov, nv); q('UPDATE events SET processed_at=? WHERE id=?').run(now(), ev); } catch { /* the log never stops an edit */ } }; // a log only: the code links the people, no run is woken

  // the assistant's add of someone the list already has: that row
  function sameRow(projectId, b) {
    const rows = q('SELECT * FROM consultants WHERE project_id=? AND deleted_at IS NULL').all(projectId);
    const mails = emailsOf(b.email);
    return rows.find((r) => mails.length && emailsOf(r.email).some((m) => mails.includes(m)))
      || rows.find((r) => b.name && r.name && fold(r.name) === fold(b.name))
      || rows.find((r) => !b.name && b.role && b.company && fold(r.role) === fold(b.role) && fold(r.company) === fold(b.company)) || null;
  }

  function add(actor, project, body = {}, { owner = false, source = null } = {}) {
    const p = store.findProject(project); const b = norm(body);
    if (!owner && !COLS.some((c) => b[c])) throw bad('שורה ריקה');
    if (!owner) { const ex = sameRow(p.id, b); if (ex) return { ...update(actor, ex.id, b, { owner: false, fillOnly: true, source }), merged: true }; }
    const t = now(); const sort = (q('SELECT MAX(sort) m FROM consultants WHERE project_id=?').get(p.id).m || 0) + 1;
    const id = Number(q(`INSERT INTO consultants (project_id, ${COLS.join(', ')}, owner_fields, source, sort, created_by, created_at, updated_at) VALUES (?, ${COLS.map(() => '?').join(', ')}, ?, ?, ?, ?, ?, ?)`)
      .run(p.id, ...COLS.map((c) => b[c] || ''), JSON.stringify(owner ? COLS.filter((c) => b[c]) : []), source, sort, actor, t, t).lastInsertRowid);
    event(actor, id, 'create', 'name', null, b.name || b.role || b.company || '');
    relink(actor, id, owner);
    return view(row(id));
  }

  // owner: his cells become his (and final). The assistant: a cell the owner wrote gets a SUGGESTION instead (not one he rejected before);
  // fillOnly (a repeated add of someone the list has): only the empty cells, and suggestions for his cells
  function update(actor, id, body = {}, { owner = false, fillOnly = false, source = null } = {}) {
    const r = row(id); const b = norm(body); const mine = new Set(JSON.parse(r.owner_fields || '[]'));
    const sug = JSON.parse(r.suggest || '{}'); const rej = JSON.parse(r.rejected || '{}');
    const sets = {}; const suggested = [];
    for (const c of COLS) {
      if (b[c] === undefined) continue;
      if (owner) { if (sug[c]) delete sug[c]; } // his own word on the cell answers the suggestion
      if (b[c] === r[c]) continue;
      if (!owner && mine.has(c)) {
        if (b[c] && !(rej[c] || []).includes(fold(b[c])) && (!sug[c] || sug[c].value !== b[c])) { sug[c] = { value: b[c], source: source || null, at: now() }; suggested.push(HE[c]); }
        continue;
      }
      if (fillOnly && r[c]) continue;
      sets[c] = b[c]; if (owner) mine.add(c);
    }
    const cols = Object.keys(sets);
    q(`UPDATE consultants SET ${[...cols.map((c) => c + '=?'), 'owner_fields=?', 'suggest=?', 'updated_at=?', ...(source && !r.source && cols.length ? ['source=?'] : [])].join(', ')} WHERE id=?`)
      .run(...cols.map((c) => sets[c]), JSON.stringify([...mine]), JSON.stringify(sug), cols.length || suggested.length ? now() : r.updated_at, ...(source && !r.source && cols.length ? [source] : []), r.id);
    for (const c of cols) event(actor, r.id, 'update', c, r[c], sets[c]);
    for (const c of suggested) event(actor, r.id, 'suggest', c, null, null);
    if (cols.length) relink(actor, r.id, owner);
    return { ...view(row(r.id)), ...(suggested.length ? { suggested } : {}) };
  }

  // the owner's answer to a suggestion: yes = the value is his now; no = never suggested again
  function answer(actor, id, col, yes) {
    const r = row(id); const sug = JSON.parse(r.suggest || '{}'); const s = sug[col];
    if (!COLS.includes(col) || !s) throw missing('אין הצעה לתא הזה');
    delete sug[col];
    if (yes) { q('UPDATE consultants SET suggest=? WHERE id=?').run(JSON.stringify(sug), r.id); return update(actor, r.id, { [col]: s.value }, { owner: true }); }
    const rej = JSON.parse(r.rejected || '{}'); rej[col] = [...new Set([...(rej[col] || []), fold(s.value)])].slice(-20);
    q('UPDATE consultants SET suggest=?, rejected=?, updated_at=? WHERE id=?').run(JSON.stringify(sug), JSON.stringify(rej), now(), r.id);
    event(actor, r.id, 'reject', col, s.value, null);
    return view(row(r.id));
  }

  function remove(actor, id, { owner = false } = {}) {
    if (!owner) throw bad('את השורות מוחק רק הבעלים, בדף');
    const r = row(id); q('UPDATE consultants SET deleted_at=?, updated_at=? WHERE id=?').run(now(), now(), r.id);
    event(actor, r.id, 'delete', 'name', r.name || r.role, null);
    return { ok: true, id: r.id };
  }

  const count = (projectId) => q('SELECT COUNT(*) n FROM consultants WHERE project_id=? AND deleted_at IS NULL').get(projectId).n;
  const suggestions = () => q("SELECT COUNT(*) n FROM consultants WHERE deleted_at IS NULL AND suggest <> '{}'").get().n;
  return { list, add, update, answer, remove, count, suggestions, COLS, HE };
}

module.exports = { createConsultants, COLS, HE };
