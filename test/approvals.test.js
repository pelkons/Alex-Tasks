'use strict';
// TASK MODES (lib/approvals.js): in semi and manual mode the assistant's task writes become cards on the "הצעות" screen; the owner approves,
// edits, merges, rejects (remembered) and restores. Fictional data only.
process.env.MESIMOT_SEMANTIC = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const { createStore } = require('../lib/store');
const { build } = require('../lib/server');
const attachOwner = require('./helpers/owner');

const bearer = { authorization: 'Bearer tok' };
function setup(mode) {
  const db = open(':memory:'); const store = createStore(db);
  const app = attachOwner(build({ db, token: 'tok', loginDelayMs: 0 }), db);
  if (mode) db.prepare("INSERT INTO settings (key,value) VALUES ('task_mode',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(mode);
  const p = store.createProject(store.ownerId(), { name: 'מגדל הדוגמה' });
  const mail = (from, subject, thread = null) => db.prepare("INSERT INTO emails (message_id, from_addr, subject, received_at, body_text, thread_key) VALUES (?,?,?,?,?,?)").run(`<${Math.random()}@x>`, from, subject, new Date().toISOString(), 'גוף', thread).lastInsertRowid;
  const run = (trigger = 'email') => db.prepare('INSERT INTO claude_runs (started_at, trigger) VALUES (?,?)').run(new Date().toISOString(), trigger).lastInsertRowid;
  const finish = () => db.prepare('UPDATE claude_runs SET finished_at=? WHERE finished_at IS NULL').run(new Date().toISOString());
  const tasks = () => db.prepare('SELECT COUNT(*) n FROM tasks').get().n;
  return { db, store, app, p, mail, run, finish, tasks };
}

test('auto mode (the default) works as before: the assistant creates the task', async () => {
  const { app, p, mail, run, tasks } = setup();
  const m = mail('dan@example.com', 'בקשה לתיקון'); run();
  const r = await app.inject({ method: 'POST', url: '/api/apply', headers: bearer, payload: { email: m, new_tasks: [{ title: 'לתקן את הדלת בקומה 3', project: p.id }] } });
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().created.length, 1); assert.equal(tasks(), 1);
});

test('semi mode: a new task, an update and a closure wait as cards; approving creates/applies them as the owner', async () => {
  const { db, store, app, p, mail, run, finish, tasks } = setup('semi');
  const t = store.createTask(store.ownerId(), { title: 'לאשר את חשבון הקבלן', project: p.id }); const before = tasks();
  const m = mail('dan@example.com', 'חשבון מאושר'); run();
  const r = await app.inject({ method: 'POST', url: '/api/apply', headers: bearer, payload: { email: m, decisions: [{ task: t.id, action: 'close', reason: 'החשבון אושר' }], new_tasks: [{ title: 'לשלוח תוכניות חשמל ליועץ', project: p.id, due: '2027-01-10' }] } });
  assert.equal(r.statusCode, 200, r.body); const out = r.json();
  assert.equal(out.created.length, 0); assert.equal(out.proposed.length, 2); assert.equal(out.closed, 0); assert.match(out.proposed_note, /הצעות/);
  assert.equal(tasks(), before, 'nothing created'); assert.equal(store.getTask(t.id).status_closed, 0, 'nothing closed');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM decisions WHERE approval_id IS NOT NULL').get().n, 1, 'the decision is recorded with its card');
  finish();
  const h = await app.ownerH();
  const list = (await app.inject({ method: 'GET', url: '/api/approvals', headers: h })).json();
  assert.equal(list.counts.open, 2); const nw = list.items.find((x) => x.kind === 'new'); const cl = list.items.find((x) => x.kind === 'close');
  assert.equal(nw.fields.title, 'לשלוח תוכניות חשמל ליועץ'); assert.equal(nw.fields.project, 'מגדל הדוגמה'); assert.equal(nw.source.email_id, m);
  // the assistant's token cannot decide
  assert.equal((await app.inject({ method: 'POST', url: `/api/approvals/${nw.id}/approve`, headers: bearer })).statusCode, 403);
  // edit in the card, then approve: the owner's priority is locked
  const ok = await app.inject({ method: 'POST', url: `/api/approvals/${nw.id}/approve`, headers: h, payload: { title: 'לשלוח תוכניות חשמל ליועץ החשמל', priority: 'דחוף' } });
  assert.equal(ok.statusCode, 200, ok.body); const nt = store.getTask(ok.json().result_task_id);
  assert.equal(nt.title, 'לשלוח תוכניות חשמל ליועץ החשמל'); assert.equal(nt.priority, 'דחוף'); assert.equal(nt.source_email_id, m);
  const c2 = await app.inject({ method: 'POST', url: `/api/approvals/${cl.id}/approve`, headers: h });
  assert.equal(c2.statusCode, 200, c2.body); assert.equal(store.getTask(t.id).status_closed, 1);
  const ev = db.prepare("SELECT actor_id FROM events WHERE entity='task' AND entity_id=? AND field='status' ORDER BY id DESC LIMIT 1").get(t.id);
  assert.equal(ev.actor_id, store.ownerId(), 'the closure is the owner\'s act (not in the 16:30 report of Alex\'s closings)');
});

test('the owner\'s own chat request is never held; the CLI task add is held outside the chat', async () => {
  const { app, p, run, finish, tasks } = setup('semi');
  run('chat');
  let r = await app.inject({ method: 'POST', url: '/api/tasks', headers: bearer, payload: { title: 'להזמין מנוף', project: p.id } });
  assert.equal(r.statusCode, 201); assert.equal(tasks(), 1); finish();
  run('email');
  r = await app.inject({ method: 'POST', url: '/api/tasks', headers: bearer, payload: { title: 'לבדוק את הפיגומים', project: p.id, desc: 'בצד המערבי' } });
  assert.equal(r.statusCode, 202); assert.equal(r.json().pending_approval, true); assert.equal(tasks(), 1);
  const h = await app.ownerH();
  r = await app.inject({ method: 'POST', url: '/api/tasks', headers: h, payload: { title: 'משימה של הבעלים', project: p.id } });
  assert.equal(r.statusCode, 201, 'the owner is never held'); assert.equal(tasks(), 2);
});

test('duplicates fold into one card; a rejection is remembered for the same sender; restore forgets it', async () => {
  const { db, app, p, mail, run, finish } = setup('semi');
  const m1 = mail('ofer@example.com', 'ניקיון האתר', 'th1'); run();
  await app.inject({ method: 'POST', url: '/api/apply', headers: bearer, payload: { email: m1, new_tasks: [{ title: 'לתאם ניקיון של האתר', project: p.id }] } }); finish();
  const m2 = mail('ofer@example.com', 'RE: ניקיון האתר', 'th1'); run();
  await app.inject({ method: 'POST', url: '/api/apply', headers: bearer, payload: { email: m2, new_tasks: [{ title: 'לתאם ניקיון של האתר ביום חמישי', project: p.id }] } }); finish();
  const h = await app.ownerH();
  let list = (await app.inject({ method: 'GET', url: '/api/approvals', headers: h })).json();
  assert.equal(list.items.length, 1, 'one card for the same request'); assert.equal(list.items[0].mails, 2); assert.match(list.items[0].fields.title, /חמישי/);
  const rj = await app.inject({ method: 'POST', url: `/api/approvals/${list.items[0].id}/reject`, headers: h }); assert.equal(rj.json().status, 'rejected');
  const m3 = mail('ofer@example.com', 'ניקיון האתר שוב', 'th9'); run();
  await app.inject({ method: 'POST', url: '/api/apply', headers: bearer, payload: { email: m3, new_tasks: [{ title: 'לתאם ניקיון האתר', project: p.id }] } }); finish();
  list = (await app.inject({ method: 'GET', url: '/api/approvals', headers: h })).json(); assert.equal(list.items.length, 0, 'filed as rejected at once');
  const rej = (await app.inject({ method: 'GET', url: '/api/approvals?status=rejected', headers: h })).json().items; assert.equal(rej.length, 2); assert.ok(rej.some((x) => /שנדחתה/.test(x.result || '')));
  const m4 = mail('other@example.com', 'ניקיון', 'th7'); run();
  await app.inject({ method: 'POST', url: '/api/apply', headers: bearer, payload: { email: m4, new_tasks: [{ title: 'לתאם ניקיון האתר', project: p.id }] } }); finish();
  assert.equal((await app.inject({ method: 'GET', url: '/api/approvals', headers: h })).json().items.length, 1, 'another sender is not blocked');
  const rs = await app.inject({ method: 'POST', url: `/api/approvals/${rej.find((x) => !x.result).id}/restore`, headers: h }); assert.equal(rs.json().status, 'open');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM approval_blocks WHERE kind='new'").get().n, 0, 'the rule is forgotten');
});

test('merge into an existing task: no new task, the mail and the wording go there; similar tasks are suggested', async () => {
  const { db, store, app, p, mail, run, finish, tasks } = setup('semi');
  const keep = store.createTask(store.ownerId(), { title: 'לקבל הצעת מחיר לפיגומים', project: p.id });
  const m = mail('ron@example.com', 'פיגומים'); run();
  await app.inject({ method: 'POST', url: '/api/apply', headers: bearer, payload: { email: m, new_tasks: [{ title: 'הצעת מחיר לפיגומים מהספק', project: p.id }] } }); finish();
  const h = await app.ownerH(); const it = (await app.inject({ method: 'GET', url: '/api/approvals', headers: h })).json().items[0];
  assert.deepEqual(it.similar.map((s) => s.id), [keep.id]);
  const n = tasks(); const r = await app.inject({ method: 'POST', url: `/api/approvals/${it.id}/approve`, headers: h, payload: { merge_into: keep.id } });
  assert.equal(r.json().status, 'merged'); assert.equal(tasks(), n);
  assert.ok(db.prepare('SELECT 1 FROM task_emails WHERE task_id=? AND email_id=?').get(keep.id, m), 'the mail is linked');
});

test('manual mode: new tasks are hidden, closures are shown; leaving manual surfaces what the owner picks', async () => {
  const { db, store, app, p, mail, run, finish } = setup('manual');
  const t = store.createTask(store.ownerId(), { title: 'לחתום על החוזה', project: p.id });
  const m = mail('dan@example.com', 'נחתם'); run();
  await app.inject({ method: 'POST', url: '/api/apply', headers: bearer, payload: { email: m, decisions: [{ task: t.id, action: 'close', reason: 'נחתם' }], new_tasks: [{ title: 'לשלוח עותק חתום לרואה החשבון', project: p.id }] } }); finish();
  db.prepare("UPDATE approvals SET created_at='2020-01-01T00:00:00.000Z' WHERE kind='new'").run();
  const m2 = mail('dan@example.com', 'בקשה'); run();
  await app.inject({ method: 'POST', url: '/api/apply', headers: bearer, payload: { email: m2, new_tasks: [{ title: 'להזמין בדיקת בטון', project: p.id }] } }); finish();
  const h = await app.ownerH();
  let c = (await app.inject({ method: 'GET', url: '/api/approvals/counts', headers: h })).json();
  assert.equal(c.open, 1, 'only the closure'); assert.equal(c.hidden, 2);
  // the mail form starts from the hidden decision
  const f = (await app.inject({ method: 'GET', url: `/api/emails/${m2}/task-form`, headers: h })).json(); assert.equal(f.fields.title, 'להזמין בדיקת בטון'); assert.ok(f.approval_id);
  const r = await app.inject({ method: 'PATCH', url: '/api/settings', headers: h, payload: { task_mode: 'semi', surface: 'week' } }); assert.equal(r.statusCode, 200, r.body);
  c = (await app.inject({ method: 'GET', url: '/api/approvals/counts', headers: h })).json();
  assert.equal(c.mode, 'semi'); assert.equal(c.open, 2, 'the closure + the one from this week'); assert.equal(c.hidden, 0);
});

test('the closure sweep holds its closing as a card outside auto mode', () => {
  const { db, store, p, mail } = setup('semi');
  const t = store.createTask(store.ownerId(), { title: 'לאשר את לוח הזמנים', project: p.id });
  const m = mail('dan@example.com', 'לוח זמנים מאושר');
  const closure = require('../lib/closure').createClosure({ db, store });
  const done = closure.closeOne({ task: { id: t.id }, verdict: 'done', quote: 'מאושר', reason: 'אושר', confidence: 0.95, item: { kind: 'email', id: m, date: new Date().toISOString() } });
  assert.equal(done, false); assert.equal(store.getTask(t.id).status_closed, 0);
  const a = db.prepare("SELECT * FROM approvals WHERE kind='close'").get(); assert.equal(a.task_id, t.id); assert.equal(a.status, 'open'); assert.match(a.reason, /מאושר/);
});

test('semi mode: a mail about an existing task becomes an UPDATE proposal; the owner edits the text and approves', async () => {
  const { db, store, app, p, mail, run } = setup('semi');
  const t = store.createTask(store.ownerId(), { title: 'לקבל אישור יועץ הקונסטרוקציה', project: p.id });
  const m = mail('dan@example.com', 'תשובת היועץ'); run();
  const r = await app.inject({ method: 'POST', url: '/api/apply', headers: bearer, payload: { email: m, decisions: [{ task: t.id, action: 'advance', reason: 'היועץ ענה', note: 'היועץ אישר את הפרט, נשאר לחתום' }] } });
  assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().proposed.length, 1);
  const notesBefore = db.prepare('SELECT COUNT(*) n FROM notes WHERE task_id=?').get(t.id).n;
  const h = await app.ownerH();
  const card = (await app.inject({ method: 'GET', url: '/api/approvals?status=open', headers: h })).json().items.find((x) => x.task && x.task.id === t.id);
  assert.equal(card.kind, 'update'); assert.equal(card.action, 'advance'); assert.match(card.text, /היועץ אישר את הפרט/); assert.equal(card.source.email_id, m);
  const e = await app.inject({ method: 'PATCH', url: `/api/approvals/${card.id}`, headers: h, payload: { text: 'היועץ אישר. לחתום עד יום ה׳' } });
  assert.equal(e.statusCode, 200, e.body); assert.equal(e.json().text, 'היועץ אישר. לחתום עד יום ה׳');
  const a = await app.inject({ method: 'POST', url: `/api/approvals/${card.id}/approve`, headers: h, payload: {} });
  assert.equal(a.statusCode, 200, a.body);
  const notes = db.prepare('SELECT text FROM notes WHERE task_id=? ORDER BY id').all(t.id).map((n) => n.text);
  assert.equal(notes.length, notesBefore + 1); assert.match(notes.at(-1), /לחתום עד יום ה׳/);
  assert.ok(db.prepare('SELECT 1 FROM task_emails WHERE task_id=? AND email_id=?').get(t.id, m), 'the mail is linked to the task');
});

test('semi mode: the assistant\'s note outside a chat run waits as an update card; in a chat run it is written at once', async () => {
  const { db, store, app, p, run, finish } = setup('semi');
  const t = store.createTask(store.ownerId(), { title: 'לתאם ביקור באתר', project: p.id });
  run('email');
  const r = await app.inject({ method: 'POST', url: '/api/notes', headers: bearer, payload: { task: t.id, text: 'המפקח ביקש לדחות לשבוע הבא' } });
  assert.equal(r.statusCode, 202, r.body); assert.equal(r.json().pending_approval, true);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM notes WHERE task_id=?').get(t.id).n, 0);
  finish(); run('chat');
  const c = await app.inject({ method: 'POST', url: `/api/tasks/${t.id}/notes`, headers: bearer, payload: { text: 'הבעלים ביקש לרשום' } });
  assert.equal(c.statusCode, 201, c.body);
});

test('"בוצע" on a card: the new task is made and closed at once, an update is applied and its task closed; the assistant cannot', async () => {
  const { store, app, p, mail, run, finish } = setup('semi');
  const t = store.createTask(store.ownerId(), { title: 'לתאם ביקור יועץ', project: p.id });
  const m = mail('dan@example.com', 'עדכון'); run();
  const r = await app.inject({ method: 'POST', url: '/api/apply', headers: bearer, payload: { email: m, new_tasks: [{ title: 'לשלוח פרוטוקול ליועצים', project: p.id }], decisions: [{ task: t.id, action: 'update', reason: 'הביקור נקבע', due_date: '2026-12-20' }] } });
  assert.equal(r.statusCode, 200, r.body); finish();
  const h = await app.ownerH();
  const items = (await app.inject({ method: 'GET', url: '/api/approvals', headers: h })).json().items;
  const nw = items.find((x) => x.kind === 'new'); assert.ok(nw, JSON.stringify(items));
  assert.equal((await app.inject({ method: 'POST', url: `/api/approvals/${nw.id}/done`, headers: bearer })).statusCode, 403);
  const d = await app.inject({ method: 'POST', url: `/api/approvals/${nw.id}/done`, headers: h, payload: {} });
  assert.equal(d.statusCode, 200, d.body); assert.equal(d.json().status, 'approved'); assert.match(d.json().result, /נסגרה כבוצעה/);
  const nt = store.getTask(d.json().result_task_id); assert.equal(nt.title, 'לשלוח פרוטוקול ליועצים'); assert.equal(nt.status_closed, 1); assert.equal(nt.source_email_id, m);
  const up = items.find((x) => x.kind === 'update');
  assert.ok(up, 'an update card'); { const u = await app.inject({ method: 'POST', url: `/api/approvals/${up.id}/done`, headers: h, payload: {} }); assert.equal(u.statusCode, 200, u.body); assert.equal(store.getTask(t.id).status_closed, 1); }
  assert.equal((await app.inject({ method: 'POST', url: `/api/approvals/${nw.id}/done`, headers: h, payload: {} })).statusCode, 400, 'decided already');
});
