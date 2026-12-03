'use strict';
// The task view (lib/taskview.js, Settings "תצוגת משימות חדשה"): the list and one task, the solution SUGGESTIONS (stored by the closure sweep and the mail run,
// accepted or dismissed by the owner), the mail sheet through the outbox (owner session, exact hash) and the status after sending, the settings switch.
// Fictional data only.
process.env.MESIMOT_SEMANTIC = '0';
const os = require('os'); const path = require('path'); const fs = require('fs'); const crypto = require('crypto');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-taskview-'));
fs.writeFileSync(path.join(TMP, 'config.json'), JSON.stringify({ owner: { name_he: 'דנה', name_en: 'Dana', emails: ['dana@exconstruct.example'], work_email: 'dana@exconstruct.example' } }));
process.env.MESIMOT_CONFIG = path.join(TMP, 'config.json'); process.env.MESIMOT_FILES = path.join(TMP, 'files'); process.env.MESIMOT_OUTBOX_KEY_FILE = path.join(TMP, 'cfg', 'outbox-sign.key');
process.env.MESIMOT_LOCK = path.join(TMP, 'runner.lock');
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const auth = require('../lib/auth');
const { build } = require('../lib/server');
const { createStore } = require('../lib/store');
const { createKnowledge } = require('../lib/knowledge');
const { createChat } = require('../lib/chat');
const { createOutbox } = require('../lib/outbox');
const { createThreads } = require('../lib/threads');
const { createClosure } = require('../lib/closure');
const { createTaskView, createSuggestions } = require('../lib/taskview');

const iso = (daysAgo) => new Date(Date.now() - daysAgo * 86400000).toISOString();
function lib() {
  const db = open(':memory:'); const store = createStore(db); const chat = createChat(db, store, createKnowledge(db, store));
  const outbox = createOutbox({ db, store }); store.hooks.outboxView = outbox.cardView; store.hooks.outbox = outbox; outbox.setSettings({ enabled: true });
  const a = store.assistantId(), owner = store.ownerId();
  const yael = store.createPerson(a, { name: 'יעל רוזן', role: 'contact', emails: ['yael@client.example'] });
  const ron = store.createPerson(a, { name: 'רון שחר', role: 'pm', emails: ['ron@exconstruct.example'] });
  const proj = store.createProject(owner, { name: 'מגדל הדוגמה' });
  let n = 0;
  const mail = (o) => { n++; return db.prepare(`INSERT INTO emails (message_id, msgid, from_addr, to_addr, subject, original_subject, received_at, mail_date, body_text, direction, thread_key, processed_at)
    VALUES (?,?,?,?,?,?,?,?,?,?,?,?)`).run(`m${n}`, `m${n}@x.example`, o.from || 'Yael Rosen <yael@client.example>', o.to || 'dana@exconstruct.example', o.subject || 'תוכניות קומה 3', o.subject || 'תוכניות קומה 3', o.date || iso(1), o.date || iso(1), o.body || 'שלום', o.direction || 'received', o.thread || 'tk1', iso(0)).lastInsertRowid; };
  const tv = createTaskView({ db, store, outbox });
  return { db, store, chat, outbox, a, owner, yael, ron, proj, mail, tv, sugg: tv.suggestions };
}

test('suggestions: one open per task; the same evidence updates it; weaker evidence never replaces stronger; dismissed or accepted evidence never comes back; closed tasks get none', () => {
  const L = lib(); const e1 = L.mail({ body: 'התוכניות אושרו סופית' }); const e2 = L.mail({ body: 'אישרנו את התוכניות', date: iso(0.5) });
  const t = L.store.createTask(L.a, { title: 'לאשר תוכניות קומה 3', project: L.proj.id, requester: L.yael.id, assignee: L.owner });
  const s1 = L.sugg.suggest({ taskId: t.id, verdict: 'completes', itemKind: 'email', itemId: e1, quote: 'התוכניות אושרו סופית', confidence: 0.6, source: 'sweep' });
  assert.ok(s1);
  assert.equal(L.sugg.suggest({ taskId: t.id, verdict: 'completes', itemKind: 'email', itemId: e1, quote: 'התוכניות אושרו סופית', confidence: 0.7, source: 'sweep' }), s1, 'same evidence: the same row');
  assert.equal(L.sugg.openOf(t.id).confidence, 0.7);
  assert.equal(L.sugg.suggest({ taskId: t.id, verdict: 'completes', itemKind: 'email', itemId: e2, quote: 'אישרנו את התוכניות', confidence: null, source: 'check' }), null, 'weaker evidence does not replace');
  const s2 = L.sugg.suggest({ taskId: t.id, verdict: 'completes', itemKind: 'email', itemId: e2, quote: 'אישרנו את התוכניות', confidence: 0.75, source: 'sweep' });
  assert.ok(s2 && s2 !== s1); assert.equal(L.db.prepare('SELECT state FROM task_suggestions WHERE id=?').get(s1).state, 'replaced');
  assert.equal(L.db.prepare("SELECT COUNT(*) n FROM task_suggestions WHERE task_id=? AND state='open'").get(t.id).n, 1);
  assert.equal(L.sugg.suggest({ taskId: t.id, verdict: 'advances', itemKind: 'email', itemId: e1, quote: 'x', confidence: 0.7, source: 'sweep' }), null, 'only completes / obsolete');
  L.tv.dismiss(L.owner, t.id);
  assert.equal(L.sugg.openOf(t.id), null);
  assert.equal(L.sugg.suggest({ taskId: t.id, verdict: 'completes', itemKind: 'email', itemId: e2, quote: 'אישרנו את התוכניות', confidence: 0.79, source: 'sweep' }), null, 'dismissed evidence never returns');
  const fb = L.db.prepare("SELECT * FROM feedback WHERE item_type='closure' AND item_id=?").get(t.id); assert.equal(fb.verdict, 'down'); assert.match(fb.reason_text, /אישרנו את התוכניות/);
  assert.ok(L.sugg.suggest({ taskId: t.id, verdict: 'completes', itemKind: 'email', itemId: e1, quote: 'התוכניות אושרו סופית', confidence: 0.6, source: 'sweep' }), 'other evidence (replaced, never dismissed) may come again');
  const done = L.store.createTask(L.a, { title: 'סגורה', project: L.proj.id, assignee: L.owner, status: 'הושלם' });
  assert.equal(L.sugg.suggest({ taskId: done.id, verdict: 'completes', itemKind: 'email', itemId: e1, quote: 'q', confidence: 0.7, source: 'sweep' }), null);
  assert.equal(L.sugg.staleFor(t.id), 1); assert.equal(L.sugg.openOf(t.id), null);
});

test('accept: completes closes as done, obsolete cancels; the note carries the quote, who and date; the mail is linked; the closing learner sees it as caught', () => {
  const L = lib(); const e = L.mail({ body: 'התוכניות אושרו סופית, תודה' });
  const t = L.store.createTask(L.a, { title: 'לאשר תוכניות קומה 3', project: L.proj.id, requester: L.yael.id, assignee: L.owner });
  L.sugg.suggest({ taskId: t.id, verdict: 'completes', itemKind: 'email', itemId: e, quote: 'התוכניות אושרו סופית', confidence: 0.66, source: 'sweep' });
  const d = L.tv.detail(t.id); assert.equal(d.sugg.quote, 'התוכניות אושרו סופית'); assert.equal(d.sugg.who, 'יעל רוזן'); assert.equal(d.sugg.email_id, e); assert.equal(d.sugg.other_thread, true, 'the task has no source mail');
  const r = L.tv.accept(L.owner, t.id); assert.equal(r.closed, true); assert.equal(r.prev_status, t.status_id);
  assert.equal(L.store.getTask(t.id).status, 'הושלם');
  assert.match(L.db.prepare('SELECT text FROM notes WHERE task_id=? ORDER BY id DESC').get(t.id).text, /^נסגרה לפי ההצעה של אלכס\nראיה: «התוכניות אושרו סופית» — יעל רוזן, \d\d\.\d\d/);
  assert.ok(L.db.prepare("SELECT 1 FROM task_emails WHERE task_id=? AND email_id=? AND relation='closed'").get(t.id, e));
  assert.equal(L.db.prepare('SELECT state FROM task_suggestions WHERE task_id=?').get(t.id).state, 'accepted');
  // the closing learner of lib/closure.js would ask a model why a manual closing was missed: this one was caught
  createClosure({ db: L.db, store: L.store }).noticeClosings();
  assert.equal(L.db.prepare('SELECT state, reason FROM closure_misses WHERE task_id=?').get(t.id).state, 'caught');
  const o = L.store.createTask(L.a, { title: 'לתאם בדיקה', project: L.proj.id, assignee: L.owner });
  L.sugg.suggest({ taskId: o.id, verdict: 'obsolete', itemKind: 'email', itemId: e, quote: 'הבדיקה בוטלה', confidence: 0.6, source: 'sweep' });
  L.tv.accept(L.owner, o.id); assert.equal(L.store.getTask(o.id).status, 'בוטל');
  assert.throws(() => L.tv.accept(L.owner, o.id), /אין הצעה/);
});

test('list and detail: the latest event of each task, the waiting days, the timeline newest first and the mail sheet defaults', () => {
  const L = lib();
  const src = L.mail({ body: 'נא לאשר את התוכניות של קומה 3 עד סוף השבוע', date: iso(5) });
  const t = L.store.createTask(L.a, { title: 'לאשר תוכניות קומה 3', project: L.proj.id, requester: L.yael.id, assignee: L.owner, source_email_id: src });
  L.db.prepare('UPDATE tasks SET source_email_id=? WHERE id=?').run(src, t.id);
  const fresh = L.store.createTask(L.a, { title: 'חדשה', project: L.proj.id, assignee: L.owner });
  L.mail({ body: 'עדיין מחכים לאישור שלכם', date: iso(1) }); // same thread, later
  L.store.updateTask(L.owner, t.id, { status: 'ממתין', assignee: L.ron.id });
  L.db.prepare("UPDATE events SET created_at=? WHERE entity='task' AND entity_id=? AND field='status'").run(iso(3), t.id);
  const list = L.tv.list(); const row = list.tasks.find((x) => x.id === t.id);
  assert.equal(row.last.kind, 'mail'); assert.equal(row.last.who, 'יעל רוזן'); assert.match(row.last.text, /עדיין מחכים/);
  assert.equal(row.wait_days, 3); assert.equal(row.mine, false); assert.equal(row.sugg, null);
  assert.equal(list.tasks.find((x) => x.id === fresh.id).last, null, 'a new task with nothing after it');
  const d = L.tv.detail(t.id);
  assert.match(d.need, /נא לאשר את התוכניות/, 'no description: the source mail gist');
  assert.ok(d.timeline.length >= 2); assert.ok(d.timeline.every((x, i) => i === 0 || String(d.timeline[i - 1].at) >= String(x.at)), 'newest first');
  // the source is apart, with the real date of the mail; the history holds the correspondence and the owner's steps, not Alex's
  assert.equal(d.source.kind, 'email'); assert.equal(d.source.email_id, src); assert.equal(d.source.who, 'יעל רוזן'); assert.equal(d.source.at.slice(0, 10), iso(5).slice(0, 10));
  assert.match(d.source.text, /נא לאשר את התוכניות/);
  assert.ok(!d.timeline.some((x) => x.email_id === src), 'the source mail is not repeated');
  assert.ok(!d.timeline.some((x) => x.who === 'אלכס'), 'no Alex steps');
  assert.ok(d.timeline.some((x) => x.kind === 'status' && x.who === 'אתה'), 'the owner set it waiting');
  const mv = L.tv.mailView(src); assert.equal(mv.who, 'יעל רוזן'); assert.match(mv.body, /נא לאשר/);
  assert.deepEqual(d.mail.to, { person_id: L.ron.id, name: 'רון שחר', email: 'ron@exconstruct.example' }, 'waiting on Ron: the mail goes to him');
  assert.equal(d.mail.subject, 'RE: תוכניות קומה 3');
  L.store.updateTask(L.owner, t.id, { assignee: L.owner, status: 'בטיפול' });
  assert.equal(L.tv.detail(t.id).mail.to.email, 'yael@client.example', 'otherwise the requester');
  // related: a task its text names, and another task of the same requester in the same project (closed ones too)
  const sib = L.store.createTask(L.a, { title: 'תוכניות מכר מרתף', project: L.proj.id, requester: L.yael.id });
  const named = L.store.createTask(L.a, { title: 'משימה אחרת', project: L.proj.id, description: `קשור למשימה ${fresh.id}` });
  const rel = L.tv.detail(named.id).related; assert.ok(rel.some((r) => r.id === fresh.id && r.why === 'named'));
  assert.ok(L.tv.detail(t.id).related.some((r) => r.id === sib.id && r.why === 'person'));
  // the files: of its mails and of the task itself; the inline logo left out, the same file sent again shown once; the mail row carries its count
  const later = L.db.prepare("SELECT id FROM emails WHERE body_text LIKE '%עדיין מחכים%'").get().id;
  const addF = (name, emailId, taskId, sha) => L.db.prepare("INSERT INTO files (original_name, path, size, source, created_at, email_id, task_id, sha256) VALUES (?,?,?,?,?,?,?,?)").run(name, '/x', 2048, emailId ? 'email' : 'web', new Date().toISOString(), emailId, taskId, sha);
  addF('תוכנית קומה 3.pdf', src, null, 'a'); addF('image001.png', src, null, 'b'); addF('תוכנית קומה 3.pdf', later, null, 'a'); addF('כתב כמויות.xlsx', later, null, 'c'); addF('צילום אתר.jpg', null, t.id, 'd');
  const fd = L.tv.detail(t.id);
  assert.deepEqual(fd.files.map((f) => f.name).sort(), ['כתב כמויות.xlsx', 'צילום אתר.jpg', 'תוכנית קומה 3.pdf']);
  assert.equal(fd.timeline.find((x) => x.email_id === later).files, 2, 'the later mail: its own file and the newest copy of the repeated one');
});

test('source of a task Alex opened from the owner\'s chat message; a signature and a greeting are not the gist', () => {
  const L = lib();
  const run = L.db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'chat')").run(new Date().toISOString()).lastInsertRowid;
  const m = L.db.prepare("INSERT INTO chat_messages (author, channel, text, created_at) VALUES ('owner','telegram','לבדוק את החוזה מול בעלי הקרקע', ?)").run(iso(2)).lastInsertRowid;
  L.db.prepare('INSERT INTO run_messages (run_id, msg_id) VALUES (?,?)').run(run, m);
  const t = L.store.createTask(L.a, { title: 'לבדוק חוזה', project: L.proj.id });
  L.db.prepare("UPDATE events SET run_id=? WHERE entity='task' AND entity_id=? AND action='create'").run(run, t.id);
  const d = L.tv.detail(t.id); assert.equal(d.source.kind, 'chat'); assert.equal(d.source.msg_id, m); assert.match(d.source.text, /בעלי הקרקע/); assert.equal(d.source.channel, 'telegram');
  const e = L.mail({ body: 'רון, דני,\nמתי נקבל את התוכנית הסופית?\nזה דחוף\n\nיעל\nרוזן\nמנהלת מכירות\n050-1234567\nyael@client.example', date: iso(1) });
  const t2 = L.store.createTask(L.a, { title: 'תוכנית סופית', project: L.proj.id, source_email_id: e });
  L.db.prepare('UPDATE tasks SET source_email_id=? WHERE id=?').run(e, t2.id);
  const d2 = L.tv.detail(t2.id); assert.doesNotMatch(d2.source.text, /מנהלת מכירות|050-1234567/); assert.match(d2.source.text, /מתי נקבל/);
  assert.doesNotMatch(L.tv.mailView(e).body, /050-1234567|מנהלת מכירות/);
});

test('the closure sweep stores a suggestion for a verdict below the auto-close bar (0.55 up to 0.8) and closes only the sure one', async () => {
  const L = lib(); const DIM = 64;
  const vec = (text) => { const v = new Array(DIM).fill(0); for (const w of String(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((x) => x.length >= 3)) { const h = crypto.createHash('md5').update(w).digest(); v[h[0] % DIM] += 1; v[h[1] % DIM] += 0.5; } const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1; return v.map((x) => x / n); };
  const closure = createClosure({ db: L.db, store: L.store, semantic: { available: () => true, embedTexts: async (texts) => texts.map(vec) }, threads: createThreads(L.db, L.store, createKnowledge(L.db, L.store)) });
  const mk = (title) => { const t = L.store.createTask(L.a, { title, project: L.proj.id, requester: L.yael.id, assignee: L.owner }); L.db.prepare('UPDATE tasks SET created_at=? WHERE id=?').run(iso(5), t.id); return t; };
  const mid = mk('דגמי השיש שבחרתי לדירות מגדל הדוגמה ליעל'); const sure = mk('דגמי השיש שבחרתי לדירות מגדל הדוגמה ליעל'); const low = mk('דגמי השיש לדירות מגדל הדוגמה שבחרתי עכשיו');
  const e = L.mail({ subject: 'דגמי השיש', thread: 'shaish', from: 'dana@exconstruct.example', to: 'Yael Rosen <yael@client.example>', direction: 'sent', body: 'הי יעל, שלחתי לך עכשיו את דגמי השיש שבחרתי לדירות במגדל הדוגמה.' });
  L.db.prepare('UPDATE emails SET participants=?, import_state=? WHERE id=?').run(JSON.stringify([{ role: 'from', name: 'Dana', email: 'dana@exconstruct.example', msg_index: 0 }, { role: 'to', name: 'יעל רוזן', email: 'yael@client.example', msg_index: 0 }]), 'done', e);
  const r = await closure.sweep({ ask: async () => JSON.stringify([
    { task: mid.id, verdict: 'completes', message: `email ${e}`, quote: 'שלחתי לך עכשיו את דגמי השיש', confidence: 0.65, reason: 'נשלח' },
    { task: sure.id, verdict: 'completes', message: `email ${e}`, quote: 'שלחתי לך עכשיו את דגמי השיש שבחרתי לדירות', confidence: 0.9, reason: 'נשלח' },
    { task: low.id, verdict: 'completes', message: `email ${e}`, quote: 'שלחתי לך עכשיו את דגמי השיש', confidence: 0.5 }]) });
  assert.deepEqual(r.closed, [sure.id], JSON.stringify(r));
  assert.deepEqual(r.suggested, [mid.id]);
  const s = L.sugg.openOf(mid.id); assert.equal(s.source, 'sweep'); assert.equal(s.email_id, e); assert.equal(s.confidence, 0.65);
  assert.equal(L.sugg.openOf(low.id), null, 'below 0.55: nothing'); assert.equal(L.sugg.openOf(sure.id), null, 'closed: no suggestion');
  assert.equal(L.store.getTask(mid.id).status_closed, 0, 'a suggestion never closes by itself');
  assert.equal(L.tv.list().tasks.find((x) => x.id === mid.id).sugg.id, s.id);
});

test('a draft Alex writes in a chat pinned to a task belongs to that task', () => {
  const L = lib(); const t = L.store.createTask(L.a, { title: 'לענות ליעל', project: L.proj.id, assignee: L.owner });
  L.db.prepare("INSERT INTO claude_runs (started_at, trigger, pinned_task_id) VALUES (?, 'chat', ?)").run(iso(0), t.id);
  const d = L.outbox.create(L.a, { to: 'Yael Rosen <yael@client.example>', subject: 'תוכניות', body: 'שלום יעל,\nמאושר.\nדנה' });
  assert.equal(L.db.prepare('SELECT task_id FROM outbox WHERE id=?').get(d.id).task_id, t.id);
  assert.equal(L.tv.draftAfter(t.id, iso(1)).id, d.id); assert.equal(L.tv.draftAfter(t.id, new Date(Date.now() + 60000).toISOString()), null);
  const other = L.store.createTask(L.a, { title: 'אחרת', project: L.proj.id, assignee: L.owner });
  assert.equal(L.db.prepare('SELECT task_id FROM outbox WHERE id=?').get(L.outbox.create(L.a, { to: 'yael@client.example', subject: 'x', body: 'שלום', task_id: other.id }).id).task_id, other.id, 'a named task wins');
  const mine = L.outbox.create(L.owner, { to: 'yael@client.example', subject: 'x', body: 'שלום' });
  assert.equal(L.db.prepare('SELECT task_id FROM outbox WHERE id=?').get(mine.id).task_id, null, 'only Alex\'s drafts');
});

// ---- the API: the switch, owner-only routes, the mail through the outbox approval
const TOKEN = 'agent-token-tv'; const PW = 'correct horse battery';
async function api() {
  const db = open(':memory:'); auth.setPassword(db, PW); auth.resetFailures();
  const app = build({ db, token: TOKEN, loginDelayMs: 0 });
  const r = await app.inject({ method: 'POST', url: '/api/login', payload: { password: PW } });
  const cookie = { cookie: `mesimot_session=${r.cookies.find((x) => x.name === 'mesimot_session').value}`, 'x-mesimot': '1' };
  const bearer = { authorization: `Bearer ${TOKEN}` };
  const store = app.store || createStore(db);
  return { db, app, cookie, bearer, store };
}

test('settings: "task_view" is OFF by default, only the owner\'s session switches it, and bootstrap carries it', async () => {
  const { app, cookie, bearer } = await api();
  assert.equal((await app.inject({ method: 'GET', url: '/api/settings', headers: cookie })).json().task_view, false);
  assert.equal((await app.inject({ method: 'GET', url: '/api/bootstrap', headers: cookie })).json().task_view, false);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/settings', headers: bearer, payload: { task_view: true } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'PATCH', url: '/api/settings', headers: cookie, payload: { task_view: true } })).statusCode, 200);
  assert.equal((await app.inject({ method: 'GET', url: '/api/settings', headers: cookie })).json().task_view, true);
  assert.equal((await app.inject({ method: 'GET', url: '/api/bootstrap', headers: bearer })).json().task_view, true);
  await app.inject({ method: 'PATCH', url: '/api/settings', headers: cookie, payload: { task_view: false } });
  assert.equal((await app.inject({ method: 'GET', url: '/api/bootstrap', headers: cookie })).json().task_view, false);
});

test('the mail sheet: a pending outbox item approved by the owner\'s session on its exact hash; after-send only for an approved mail of this task; then waiting or done', async () => {
  const { db, app, cookie, bearer } = await api();
  await app.inject({ method: 'POST', url: '/api/outbox/settings', headers: cookie, payload: { enabled: true } });
  const t = (await app.inject({ method: 'POST', url: '/api/tasks', headers: cookie, payload: { title: 'לענות ליעל על התוכניות' } })).json();
  const other = (await app.inject({ method: 'POST', url: '/api/tasks', headers: cookie, payload: { title: 'אחרת' } })).json();
  const body = { to: [{ name: 'יעל רוזן', email: 'yael@client.example' }], subject: 'RE: תוכניות', body: 'שלום יעל,\nהתוכניות מאושרות.\nדנה' };
  assert.equal((await app.inject({ method: 'POST', url: `/api/taskview/${t.id}/mail`, headers: bearer, payload: body })).statusCode, 403, 'the assistant cannot use the sheet');
  const r = await app.inject({ method: 'POST', url: `/api/taskview/${t.id}/mail`, headers: cookie, payload: body }); assert.equal(r.statusCode, 200, r.body);
  const v = r.json(); assert.equal(v.status, 'pending'); assert.equal(v.body_text, body.body); assert.equal(db.prepare('SELECT task_id FROM outbox WHERE id=?').get(v.id).task_id, t.id);
  assert.equal((await app.inject({ method: 'POST', url: `/api/taskview/${t.id}/after-send`, headers: cookie, payload: { outbox_id: v.id, after: 'wait' } })).statusCode, 400, 'not approved yet');
  // the sheet edits again: the same item, a new hash; the old hash no longer approves
  const v2 = (await app.inject({ method: 'POST', url: `/api/taskview/${t.id}/mail`, headers: cookie, payload: { ...body, outbox_id: v.id, body: body.body + '\nתודה' } })).json();
  assert.equal(v2.id, v.id); assert.notEqual(v2.content_hash, v.content_hash);
  assert.equal((await app.inject({ method: 'POST', url: `/api/outbox/${v.id}/approve`, headers: cookie, payload: { hash: v.content_hash } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: `/api/outbox/${v.id}/approve`, headers: cookie, payload: { hash: v2.content_hash } })).json().status, 'approved');
  assert.equal((await app.inject({ method: 'POST', url: `/api/taskview/${other.id}/after-send`, headers: cookie, payload: { outbox_id: v.id, after: 'close' } })).statusCode, 400, 'another task\'s mail');
  assert.equal((await app.inject({ method: 'POST', url: `/api/taskview/${t.id}/after-send`, headers: bearer, payload: { outbox_id: v.id, after: 'close' } })).statusCode, 403);
  const w = (await app.inject({ method: 'POST', url: `/api/taskview/${t.id}/after-send`, headers: cookie, payload: { outbox_id: v.id, after: 'wait' } })).json();
  assert.equal(db.prepare('SELECT s.name_he n FROM tasks t JOIN statuses s ON s.id=t.status_id WHERE t.id=?').get(t.id).n, 'ממתין'); assert.equal(w.prev_status, t.status_id);
  await app.inject({ method: 'POST', url: `/api/taskview/${t.id}/after-send`, headers: cookie, payload: { outbox_id: v.id, after: 'close' } });
  assert.equal(db.prepare('SELECT s.name_he n FROM tasks t JOIN statuses s ON s.id=t.status_id WHERE t.id=?').get(t.id).n, 'הושלם');
  const d = (await app.inject({ method: 'GET', url: `/api/taskview/${t.id}`, headers: cookie })).json();
  assert.ok(d.timeline.some((x) => x.kind === 'sent' && x.outbox_id === v.id), 'the approved mail is in the timeline');
});

test('the suggestion routes are the owner\'s; reopening a task makes its old suggestion stale', async () => {
  const { db, app, cookie, bearer } = await api();
  const t = (await app.inject({ method: 'POST', url: '/api/tasks', headers: cookie, payload: { title: 'לאשר תוכניות' } })).json();
  const e = db.prepare("INSERT INTO emails (message_id, from_addr, to_addr, subject, received_at, body_text) VALUES ('m1','yael@client.example','dana@exconstruct.example','תוכניות',?,'אושר')").run(iso(1)).lastInsertRowid;
  const store = createStore(db); const sg = createSuggestions({ db, store });
  sg.suggest({ taskId: t.id, verdict: 'completes', itemKind: 'email', itemId: e, quote: 'אושר', confidence: 0.6, source: 'sweep' });
  const lst = (await app.inject({ method: 'GET', url: '/api/taskview', headers: cookie })).json(); assert.ok(lst.tasks.find((x) => x.id === t.id).sugg);
  assert.equal((await app.inject({ method: 'POST', url: `/api/taskview/${t.id}/suggestion/accept`, headers: bearer })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `/api/taskview/${t.id}/suggestion/accept`, headers: cookie })).json().closed, true);
  await app.inject({ method: 'POST', url: `/api/tasks/${t.id}/reopen`, headers: cookie });
  sg.suggest({ taskId: t.id, verdict: 'completes', itemKind: 'email', itemId: e, quote: 'אושר', confidence: 0.7, source: 'sweep' });
  assert.equal(sg.openOf(t.id), null, 'accepted evidence does not come back after a reopen');
  const e2 = db.prepare("INSERT INTO emails (message_id, from_addr, to_addr, subject, received_at, body_text) VALUES ('m2','yael@client.example','dana@exconstruct.example','תוכניות',?,'סגור')").run(iso(0)).lastInsertRowid;
  sg.suggest({ taskId: t.id, verdict: 'completes', itemKind: 'email', itemId: e2, quote: 'סגור', confidence: 0.6, source: 'sweep' });
  assert.equal((await app.inject({ method: 'POST', url: `/api/taskview/${t.id}/suggestion/dismiss`, headers: cookie })).json().dismissed, true);
  assert.equal(sg.openOf(t.id), null);
});
