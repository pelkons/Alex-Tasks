'use strict';
process.env.MESIMOT_SEMANTIC = '0'; process.env.MESIMOT_NO_BG = '1';
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const auth = require('../lib/auth');
const { build } = require('../lib/server');
const { createStore } = require('../lib/store');
const { createKnowledge } = require('../lib/knowledge');
const { createChat } = require('../lib/chat');
const { createApply } = require('../lib/apply');
const { createProtocols } = require('../lib/protocols');
const { createCalendar } = require('../lib/calendar');
const { ingestMessage } = require('../lib/email');
const { evaluate, explain, addressed, ownText } = require('../lib/priorityrules');

const OWNER = 'dana@exconstruct.example';
const LEVELS = ['דחוף', 'רגיל', 'נמוך'];
const baseCtx = (o = {}) => ({ levels: LEVELS, owner: new Set([OWNER]), ownerDomain: 'exconstruct.example', ownerNames: ['דנה', 'Dana', 'Dana Levi'], bosses: new Set(['avi@boss.example']), team: new Set(['ron@exconstruct.example']), people: new Map([[7, { name: 'אמיר', emails: ['amir@vendor.example'] }]]), projects: new Map([[3, 'מגדל הדוגמה']]), ...o });
const mail = (o = {}) => ({ id: 1, from: 'x@vendor.example', to: [OWNER], cc: [], recipients_known: true, subject: 'נושא', body: 'שלום', answered: false, has_attachment: false, ...o });
const rule = (conditions, action, o = {}) => ({ id: o.id ?? null, name: o.name || 'r', enabled: o.enabled !== false, conditions, action });
const ev = (level, m, rules, ctx = baseCtx(), project_id = 3) => evaluate({ level, project_id }, m, rules, ctx);

function setup() {
  const db = open(':memory:'); const store = createStore(db); const knowledge = createKnowledge(db, store); const chat = createChat(db, store, knowledge);
  const apply = createApply(db, store, knowledge, chat, createProtocols(db, store, knowledge), createCalendar(db, store)).apply;
  const pr = store.priorityRules();
  const boss = store.listPeople().find((p) => /הממונה/.test(p.notes || ''));
  store.updatePerson(store.assistantId(), boss.id, { emails: ['avi@boss.example'] });
  return { db, store, apply, pr, a: store.assistantId(), owner: store.ownerId(), boss };
}
const msg = (id, o = {}) => ({ message_id: `<${id}>`, from: 'Sender <x@vendor.example>', to: [OWNER], subject: 'נושא ' + id, text: 'שלום, מצורף עדכון.', timestamp: new Date().toISOString(), labels: ['received'], ...o });
const lvl = (store, id) => store.getTask(id).priority;

test('engine: every condition on its own', () => {
  const c = baseCtx();
  const hit = (cond, m, extra = {}) => ev(1, mail(m), [rule([cond], 'raise')], c, extra.project ?? 3).level === 0;
  assert.ok(hit({ type: 'sender', kind: 'person', value: 7 }, { from: 'amir@vendor.example' })); assert.ok(!hit({ type: 'sender', kind: 'person', value: 7 }, { from: 'other@vendor.example' }));
  assert.ok(hit({ type: 'sender', kind: 'address', value: 'x@vendor.example' }, {})); assert.ok(!hit({ type: 'sender', kind: 'address', value: 'y@vendor.example' }, {}));
  assert.ok(hit({ type: 'sender', kind: 'domain', value: 'vendor.example' }, { from: 'q@mail.vendor.example' })); assert.ok(!hit({ type: 'sender', kind: 'domain', value: 'vendor.example' }, { from: 'q@notvendor.example' }));
  assert.ok(hit({ type: 'sender', kind: 'bosses' }, { from: 'avi@boss.example' })); assert.ok(!hit({ type: 'sender', kind: 'bosses' }, {}));
  assert.ok(hit({ type: 'sender', kind: 'team' }, { from: 'ron@exconstruct.example' })); assert.ok(!hit({ type: 'sender', kind: 'team' }, {}));
  assert.ok(hit({ type: 'sender', kind: 'external' }, {})); assert.ok(!hit({ type: 'sender', kind: 'external' }, { from: 'ron@exconstruct.example' }), 'the owner\'s own domain is not external');
  // my place in the mail
  assert.ok(hit({ type: 'place', value: 'to' }, { to: [OWNER, 'z@v.example'] })); assert.ok(!hit({ type: 'place', value: 'to' }, { to: ['z@v.example'], cc: [OWNER] }));
  assert.ok(hit({ type: 'place', value: 'cc' }, { to: ['z@v.example'], cc: [OWNER] })); assert.ok(!hit({ type: 'place', value: 'cc' }, { to: [OWNER], cc: [OWNER] }), 'in To and Cc is "in To"');
  assert.ok(hit({ type: 'place', value: 'only' }, { to: [OWNER] })); assert.ok(!hit({ type: 'place', value: 'only' }, { to: [OWNER, 'z@v.example'] })); assert.ok(!hit({ type: 'place', value: 'only' }, { to: [OWNER], cc: ['z@v.example'] }));
  assert.ok(hit({ type: 'place', value: 'none' }, { to: ['list@v.example'] })); assert.ok(!hit({ type: 'place', value: 'none' }, { to: [OWNER] }));
  assert.ok(!hit({ type: 'place', value: 'none' }, { to: [], cc: [], recipients_known: false }), 'unknown recipients are never "not listed"');
  // the mail addresses me
  assert.ok(hit({ type: 'addressed', value: 'name' }, { body: 'היי דנה,\nמצורף העדכון.' })); assert.ok(hit({ type: 'addressed', value: 'name' }, { body: 'Hi Dana, see below' }));
  assert.ok(hit({ type: 'addressed', value: 'name' }, { body: 'שלום לדנה, מצורף' }), 'a Hebrew prefix letter is fine');
  assert.ok(!hit({ type: 'addressed', value: 'name' }, { body: 'שלום, מצורף עדכון.\nבהמשך לישיבה\nנא לעדכן\nדנה מהמשרד אישרה' }), 'a name deep in the text is not a greeting');
  assert.ok(!hit({ type: 'addressed', value: 'name' }, { body: 'שלום רב\nמצורף\n> דנה, מתי?' }), 'quoted text is not his');
  assert.ok(hit({ type: 'addressed', value: 'question' }, { body: 'שלום,\nמצורף. דנה, מתי תוכלי לאשר?' })); assert.ok(hit({ type: 'addressed', value: 'question' }, { body: 'היי דנה,\nמתי תוכלי לאשר את התכנית?' }));
  assert.ok(!hit({ type: 'addressed', value: 'question' }, { body: 'היי דנה, מצורף העדכון.' }), 'a greeting without a question');
  assert.ok(!hit({ type: 'addressed', value: 'question' }, { body: 'שלום, מתי תוכלו לאשר?' }), 'a question that does not name him');
  // words
  assert.ok(hit({ type: 'contains', value: ['דחוף', 'urgent'], field: 'any' }, { subject: 'URGENT: check' })); assert.ok(hit({ type: 'contains', value: ['חשבון'], field: 'body' }, { body: 'חשבון חלקי' }));
  assert.ok(!hit({ type: 'contains', value: ['חשבון'], field: 'subject' }, { subject: 'x', body: 'חשבון חלקי' }));
  // project, thread, attachment
  assert.ok(hit({ type: 'project', value: 3 }, {})); assert.ok(!hit({ type: 'project', value: 3 }, {}, { project: 4 }));
  assert.ok(hit({ type: 'thread', value: 'unanswered' }, {})); assert.ok(!hit({ type: 'thread', value: 'unanswered' }, { answered: true })); assert.ok(hit({ type: 'thread', value: 'answered' }, { answered: true }));
  assert.ok(hit({ type: 'attachment', value: true }, { has_attachment: true })); assert.ok(!hit({ type: 'attachment', value: true }, {})); assert.ok(hit({ type: 'attachment', value: false }, {}));
});

test('engine: AND inside a rule, shifts add up and clamp, the top-most "set" wins, a disabled rule does nothing', () => {
  const c = baseCtx(); const m = mail({ from: 'avi@boss.example', to: [OWNER] });
  const boss = { type: 'sender', kind: 'bosses' }, only = { type: 'place', value: 'only' };
  assert.equal(ev(1, m, [rule([boss, { type: 'place', value: 'cc' }], 'set_high')], c).level, 1, 'one condition false: the rule does not match');
  assert.equal(ev(1, m, [rule([boss, only], 'raise')], c).level, 0);
  assert.equal(ev(1, m, [rule([boss], 'raise'), rule([only], 'raise')], c).level, 0, 'two raises from medium: clamped at the top');
  assert.equal(ev(2, m, [rule([boss], 'raise'), rule([only], 'raise')], c).level, 0, 'two raises from low: up two levels');
  assert.equal(ev(0, m, [rule([boss], 'raise')], c).level, 0);
  assert.equal(ev(0, m, [rule([boss], 'lower'), rule([only], 'lower'), rule([only], 'lower')], c).level, 2, 'lowering is clamped at the bottom');
  assert.equal(ev(1, m, [rule([boss], 'raise'), rule([only], 'lower')], c).level, 1, 'a raise and a lower cancel out');
  // "set" beats every shift, and the TOP-most set wins (order matters)
  const a = ev(1, m, [rule([boss], 'set_low', { id: 1 }), rule([only], 'set_high', { id: 2 }), rule([only], 'raise')], c);
  assert.equal(a.level, 2); assert.equal(a.reason.fixed, 1); assert.equal(a.reason.matched.find((x) => x.rule === 2).effect, 'overridden');
  const b = ev(1, m, [rule([only], 'set_high', { id: 2 }), rule([boss], 'set_low', { id: 1 }), rule([only], 'lower')], c);
  assert.equal(b.level, 0, 'reordering the list changes the winner');
  assert.equal(ev(2, m, [rule([boss], 'set_medium')], c).level, 1);
  assert.equal(ev(1, m, [rule([boss], 'set_high', { enabled: false })], c).level, 1);
  assert.equal(ev(1, mail({ from: 'nobody@vendor.example' }), [rule([boss], 'set_high')], c).reason.matched.length, 0);
  // the reason says what happened
  const r = ev(1, m, [rule([boss], 'raise', { id: 5, name: 'ממונה' })], c).reason;
  assert.deepEqual([r.model.level, r.final.level, r.shift, r.matched[0].rule, r.matched[0].why[0]], [1, 0, -1, 5, 'נשלח מהממונה שלך']);
  assert.match(explain(r, LEVELS).line, /^חשיבות: דחוף, כי: נשלח מהממונה שלך \(כלל 1\)$/);
});

test('helpers: quoted history and forwarded headers are not the sender\'s own words', () => {
  assert.equal(ownText('היי דנה\nמתי?\n\n-----Original Message-----\nFrom: x\nשלום'), 'היי דנה\nמתי?');
  assert.equal(ownText('From: a@b.example\nSent: today\nSubject: x\nשלום רב'), 'שלום רב');
  assert.equal(addressed('name', 'Hello team,\nplease check', ['Dana']), false);
});

test('rules: validation, flat input, duplicate, order, enable, trash and restore', () => {
  const { store, pr, a, db } = setup();
  assert.throws(() => pr.add(a, { action: 'raise' }), /לפחות תנאי/); assert.throws(() => pr.add(a, { sender: 'bosses', action: 'boost' }), /פעולה/); assert.throws(() => pr.add(a, { place: 'bcc', action: 'raise' }), /מקום/);
  assert.throws(() => pr.add(a, { conditions: [{ type: 'regex', value: 'x' }], action: 'raise' }), /סוג תנאי/);
  const r1 = pr.add(a, { sender: 'bosses', action: 'set_high' });
  assert.deepEqual(r1.conditions, [{ type: 'sender', kind: 'bosses' }]); assert.ok(r1.name.length > 3, 'a name is made when none is given');
  assert.equal(pr.add(a, { sender: 'bosses', action: 'set_high' }).id, r1.id, 'the same rule twice is one rule');
  const r2 = pr.add(a, { place: 'cc', action: 'lower', name: 'עותק' }); const r3 = pr.add(a, { sender: 'vendor.example', contains: 'דחוף,חשבון', action: 'raise' });
  assert.deepEqual(r3.conditions.map((c) => c.kind || c.type), ['domain', 'contains']); assert.deepEqual(r3.conditions[1].value, ['דחוף', 'חשבון']);
  assert.deepEqual(pr.list().map((r) => r.n), [1, 2, 3]);
  pr.update(a, r3.id, { move: 'up' }); assert.deepEqual(pr.list().map((r) => r.id), [r1.id, r3.id, r2.id]); pr.update(a, r3.id, { position: 1 }); assert.deepEqual(pr.list().map((r) => r.id), [r3.id, r1.id, r2.id]);
  assert.equal(pr.update(a, r2.id, { enabled: false }).enabled, false);
  assert.throws(() => pr.add(a, { sender: 'a@b.example', project: store.defaultProjectId(), action: 'raise' }), /פרויקט אמיתי/);
  assert.equal(db.prepare("SELECT COUNT(*) c FROM events WHERE entity='priority_rule'").get().c >= 6, true, 'every write is an event');
  const del = pr.remove(a, r2.id); assert.ok(del.trashed); assert.deepEqual(pr.list().map((r) => r.id), [r3.id, r1.id]);
  const trash = require('../lib/trash').createTrash({ db, store }); trash.restore(a, del.trash_id);
  assert.equal(pr.list().find((r) => r.id === r2.id).name, 'עותק');
});

test('apply path: a boss in To makes a high task, Cc-only lowers it, the reason is stored; no rule = nothing stored', () => {
  const { db, store, apply, pr, a } = setup();
  const mk = (id, o, pri) => { const e = ingestMessage(db, store, msg(id, o)); return apply(a, { email: e.id, new_tasks: [{ title: 'משימה ' + id, priority: pri || 'רגיל' }] }).created[0]; };
  const t0 = mk('n0', { from: 'Avi <avi@boss.example>' });
  assert.equal(lvl(store, t0), 'רגיל'); assert.equal(db.prepare('SELECT priority_reason r FROM tasks WHERE id=?').get(t0).r, null, 'no active rule: nothing is stored');
  pr.add(a, { name: 'ממונה', sender: 'bosses', action: 'set_high' }); pr.add(a, { name: 'עותק', place: 'cc', action: 'lower' });
  const t1 = mk('n1', { from: 'Avi <avi@boss.example>' });
  assert.equal(lvl(store, t1), 'דחוף'); const d = store.taskDetail(t1);
  assert.match(d.priority_info.line, /^חשיבות: דחוף, כי: נשלח מהממונה שלך \(כלל 1\)$/); assert.equal(d.priority_info.model, 'רגיל'); assert.equal(d.priority_info.items.length, 1);
  assert.equal(db.prepare("SELECT new_value v FROM events WHERE entity='task' AND entity_id=? AND field='priority'").get(t1).v, 'דחוף', 'the change is in the history');
  const t2 = mk('n2', { to: ['z@vendor.example'], cc: [OWNER] });
  assert.equal(lvl(store, t2), 'נמוך'); assert.equal(JSON.parse(db.prepare('SELECT priority_reason r FROM tasks WHERE id=?').get(t2).r).matched[0].why[0], 'אתה רק בעותק (Cc)');
  const t3 = mk('n3', { from: 'Avi <avi@boss.example>', to: ['z@vendor.example'], cc: [OWNER] }, 'נמוך');
  assert.equal(lvl(store, t3), 'דחוף', 'the top-most set rule wins over the shift');
  const t4 = mk('n4', {}); assert.equal(lvl(store, t4), 'רגיל'); assert.equal(db.prepare('SELECT priority_reason r FROM tasks WHERE id=?').get(t4).r, null, 'a mail that matches nothing leaves no reason');
  assert.equal(pr.list().find((r) => r.name === 'ממונה').hits, 2);
  // a task made by the owner (no mail) and a task without a source mail are never touched
  assert.equal(lvl(store, store.createTask(store.ownerId(), { title: 'ידני' }).id), 'רגיל');
});

test('the owner\'s hand wins: his change locks the level, the assistant cannot change it, "back to rules" unlocks', () => {
  const { db, store, apply, pr, a, owner } = setup();
  pr.add(a, { name: 'ממונה', sender: 'bosses', action: 'set_high' });
  const e = ingestMessage(db, store, msg('l1', { from: 'avi@boss.example' }));
  const id = apply(a, { email: e.id, new_tasks: [{ title: 'נעילה' }] }).created[0]; assert.equal(lvl(store, id), 'דחוף');
  store.updateTask(owner, id, { priority: 'נמוך' });
  const t = store.getTask(id); assert.equal(t.priority, 'נמוך'); assert.equal(t.priority_locked, 1);
  assert.equal(store.taskDetail(id).priority_info.locked, true); assert.match(store.taskDetail(id).priority_info.line, /נקבעה על ידך/);
  assert.throws(() => store.updateTask(a, id, { priority: 'דחוף' }), /נעולה/);
  // a decision in apply cannot change it either, and says so
  apply(a, { decisions: [{ task: id, action: 'update', reason: 'x', changes: { priority: 'דחוף', title: 'כותרת חדשה' } }] });
  assert.equal(lvl(store, id), 'נמוך'); assert.equal(store.getTask(id).title, 'כותרת חדשה', 'the other changes still apply');
  assert.match(store.taskDetail(id).notes[0].text, /הדחיפות לא שונתה/);
  // the rules never touch it: a later mail, the re-evaluation
  const e2 = ingestMessage(db, store, msg('l2', { from: 'avi@boss.example' })); store.linkTaskEmail(a, id, e2.id, 'updated');
  assert.equal(lvl(store, id), 'נמוך'); assert.equal(pr.reevalPreview().changes.length, 0);
  // in a chat run the assistant works on the owner's word: his change is a lock too
  const t2 = apply(a, { email: e.id, new_tasks: [{ title: 'שנייה' }] }).created[0];
  db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'chat')").run(new Date().toISOString());
  store.updateTask(a, t2, { priority: 'נמוך' }); assert.equal(store.getTask(t2).priority_locked, 1); assert.equal(JSON.parse(store.getTask(t2).priority_reason).locked.by, 'chat');
  db.prepare('UPDATE claude_runs SET finished_at=?').run(new Date().toISOString());
  store.updateTask(a, store.createTask(a, { title: 'ללא נעילה' }).id, { priority: 'נמוך' }); // an unlocked task: the assistant may (outside the chat) and it does not lock
  // back to the rules: the rules decide again from the model's own level
  const u = pr.unlock(owner, id); assert.equal(u.priority_locked, 0); assert.equal(u.priority, 'דחוף'); assert.equal(store.taskDetail(id).priority_info.locked, false);
  assert.throws(() => pr.unlock(owner, id), /לא נעולה/);
});

test('a later mail in the thread of an open task may only RISE', () => {
  const { db, store, apply, pr, a } = setup();
  pr.add(a, { name: 'ממונה', sender: 'bosses', action: 'set_high' }); pr.add(a, { name: 'עותק', place: 'cc', action: 'lower' });
  const e = ingestMessage(db, store, msg('t1', { to: ['z@vendor.example'], cc: [OWNER] }));
  const id = apply(a, { email: e.id, new_tasks: [{ title: 'שרשור' }] }).created[0]; assert.equal(lvl(store, id), 'נמוך');
  const later = ingestMessage(db, store, msg('t2', { from: 'avi@boss.example' })); store.linkTaskEmail(a, id, later.id, 'updated');
  assert.equal(lvl(store, id), 'דחוף', 'a boss mail raises it'); assert.equal(JSON.parse(store.getTask(id).priority_reason).source, 'thread');
  const cc = ingestMessage(db, store, msg('t3', { to: ['z@vendor.example'], cc: [OWNER] })); store.linkTaskEmail(a, id, cc.id, 'updated');
  assert.equal(lvl(store, id), 'דחוף', 'a Cc mail never lowers it on its own');
  const neutral = ingestMessage(db, store, msg('t4')); store.linkTaskEmail(a, id, neutral.id, 'info'); assert.equal(lvl(store, id), 'דחוף');
  // a closed task is left alone
  const e5 = ingestMessage(db, store, msg('t5', { to: ['z@vendor.example'], cc: [OWNER] })); const id2 = apply(a, { email: e5.id, new_tasks: [{ title: 'סגורה' }] }).created[0];
  store.updateTask(a, id2, { status: 'הושלם' }); store.linkTaskEmail(a, id2, ingestMessage(db, store, msg('t6', { from: 'avi@boss.example' })).id, 'updated'); assert.equal(lvl(store, id2), 'נמוך');
});

test('a forwarded copy without the original recipient headers has unknown recipients (its to_addr is the mailbox it was forwarded to)', () => {
  const { db, pr } = setup(); const ctx = pr.buildCtx();
  const row = (o) => ({ id: 1, participants: '[]', from_addr: 'fwd@x.example', forwarded_from: 'fwd@x.example', to_addr: OWNER, ...o });
  assert.equal(pr.mailFacts(row({}), ctx).recipients_known, true, 'an old direct mail: to_addr is read');
  assert.deepEqual(pr.mailFacts(row({ to_addr: 'a@x.example, cc: ' + OWNER }), ctx).cc, [OWNER]);
  assert.equal(pr.mailFacts(row({ forwarded_from: 'Orig <orig@vendor.example>' }), ctx).recipients_known, false, 'forwarded: unknown, so "not listed" never matches');
  assert.equal(pr.mailFacts(row({ forwarded_from: 'Orig <orig@vendor.example>', participants: JSON.stringify([{ role: 'from', email: 'orig@vendor.example', msg_index: 0 }, { role: 'cc', email: OWNER, msg_index: 0 }]) }), ctx).recipients_known, true);
  void db;
});

test('thread and attachment facts are read from the database', () => {
  const { db, store, apply, pr, a } = setup();
  pr.add(a, { name: 'ענית', thread: 'answered', action: 'lower' }); pr.add(a, { name: 'קובץ', attachment: true, action: 'raise' });
  const e = ingestMessage(db, store, msg('f1', { subject: 'שאלה על התכנית', attachments: [{ filename: 'plan.pdf', content_type: 'application/pdf', size: 10 }] }));
  const t1 = apply(a, { email: e.id, new_tasks: [{ title: 'עם קובץ' }] }).created[0]; assert.equal(lvl(store, t1), 'דחוף');
  const e2 = ingestMessage(db, store, msg('f2', { subject: 'שאלה על התכנית' }));
  db.prepare("UPDATE emails SET direction='received', mail_date='2026-11-20T10:00:00Z' WHERE id IN (?,?)").run(e.id, e2.id);
  const sent = ingestMessage(db, store, msg('f3', { from: OWNER, to: ['x@vendor.example'], subject: 'RE: שאלה על התכנית' }));
  db.prepare("UPDATE emails SET direction='sent', mail_date='2026-11-21T10:00:00Z' WHERE id=?").run(sent.id);
  assert.equal(db.prepare('SELECT thread_key k FROM emails WHERE id=?').get(e2.id).k, db.prepare('SELECT thread_key k FROM emails WHERE id=?').get(sent.id).k, 'same thread');
  const t2 = apply(a, { email: e2.id, new_tasks: [{ title: 'נענתה' }] }).created[0]; assert.equal(lvl(store, t2), 'נמוך', 'the owner already answered in this thread');
});

test('re-evaluation: the preview counts up and down, the apply writes them, locked and closed tasks are skipped', () => {
  const { db, store, apply, pr, a, owner } = setup();
  const mk = (id, o) => apply(a, { email: ingestMessage(db, store, msg(id, o)).id, new_tasks: [{ title: 'משימה ' + id }] }).created[0];
  const up = mk('r1', { from: 'avi@boss.example' }), down = mk('r2', { to: ['z@vendor.example'], cc: [OWNER] }), same = mk('r3', {}), locked = mk('r4', { from: 'avi@boss.example' }), closed = mk('r5', { from: 'avi@boss.example' });
  store.updateTask(owner, locked, { priority: 'נמוך' }); store.updateTask(a, closed, { status: 'הושלם' });
  assert.equal(pr.reevalPreview().changes.length, 0, 'no rule yet');
  pr.add(a, { name: 'ממונה', sender: 'bosses', action: 'set_high' }); pr.add(a, { name: 'עותק', place: 'cc', action: 'lower' });
  const p = pr.reevalPreview();
  assert.deepEqual([p.up, p.down, p.changes.length], [1, 1, 2]); assert.deepEqual(p.changes.map((c) => [c.id, c.dir, c.from, c.to]).sort((x, y) => x[0] - y[0]), [[up, 'up', 'רגיל', 'דחוף'], [down, 'down', 'רגיל', 'נמוך']]);
  assert.ok(p.changes[0].why); assert.equal(lvl(store, up), 'רגיל', 'a preview changes nothing');
  assert.deepEqual(pr.reevalApply(owner, [up]), { changed: 1, up: 1, down: 0, ids: [up] }); assert.equal(lvl(store, up), 'דחוף'); assert.equal(lvl(store, down), 'רגיל');
  assert.equal(pr.reevalApply(owner).changed, 1); assert.equal(lvl(store, down), 'נמוך'); assert.equal(lvl(store, same), 'רגיל'); assert.equal(lvl(store, locked), 'נמוך'); assert.equal(lvl(store, closed), 'רגיל');
  // deleting the rule sends the task back to the model's own level
  pr.remove(a, pr.list().find((r) => r.name === 'עותק').id); const back = pr.reevalPreview(); assert.deepEqual(back.changes.map((c) => [c.id, c.to]), [[down, 'רגיל']]);
});

test('preview of a rule that is not saved: matches among the open tasks and the mails of the last 30 days', () => {
  const { db, store, apply, pr, a } = setup();
  const mk = (id, o) => apply(a, { email: ingestMessage(db, store, msg(id, o)).id, new_tasks: [{ title: 'משימה ' + id }] }).created[0];
  mk('v1', { from: 'avi@boss.example' }); mk('v2', {}); ingestMessage(db, store, msg('v3', { from: 'avi@boss.example' }));
  const old = ingestMessage(db, store, msg('v4', { from: 'avi@boss.example' })); db.prepare("UPDATE emails SET mail_date=?, received_at=?, forwarded_date=? WHERE id=?").run('2026-01-01T10:00:00Z', '2026-01-01T10:00:00Z', '2026-01-01T10:00:00Z', old.id);
  const p = pr.previewRule({ sender: 'bosses', action: 'raise' });
  assert.deepEqual([p.open_tasks.total, p.open_tasks.matches, p.mails.total, p.mails.matches], [2, 1, 3, 2]);
  assert.equal(pr.list().length, 0, 'nothing is saved');
  assert.throws(() => pr.previewRule({ action: 'raise' }), /תנאי/);
});

test('tasks are listed by due date first and, inside the same date, the more important first; the importance filter works', () => {
  const { store, owner } = setup();
  const mk = (title, pri, due) => store.createTask(owner, { title, priority: pri, due });
  mk('low', 'נמוך', '2026-12-01'); mk('high', 'דחוף', '2026-12-01'); mk('mid', 'רגיל', '2026-12-01'); mk('early', 'נמוך', '2026-11-30');
  assert.deepEqual(store.listTasks({ open: '1' }).map((t) => t.title), ['early', 'high', 'mid', 'low']);
  assert.deepEqual(store.listTasks({ open: '1', priority: 'דחוף' }).map((t) => t.title), ['high']);
  assert.deepEqual(store.listTasks({ open: '1', priority: 'דחוף,נמוך' }).map((t) => t.title), ['early', 'high', 'low']);
  assert.equal(store.listTasks({ open: '1' }).every((t) => !('priority_reason' in t) && t.priority_locked === 0), true);
});

// ---------------- the API: who may do what, and the audit
const TOKEN = 'prio-token'; const PW = 'prio pass phrase';
function api() {
  const db = open(':memory:'); auth.setPassword(db, PW); auth.resetFailures();
  const app = build({ db, token: TOKEN, loginDelayMs: 0 }); require('./helpers/owner')(app, db, PW);
  const bearer = { authorization: `Bearer ${TOKEN}` };
  return { db, app, bearer, owner: () => app.ownerH() };
}
test('API: reads and writes need a login or the token; the re-evaluation and the unlock are the owner\'s alone; every write is audited', async () => {
  const { db, app, bearer, owner } = api(); const own = await owner();
  assert.equal((await app.inject({ method: 'GET', url: '/api/priority-rules' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'POST', url: '/api/priority-rules', payload: { place: 'cc', action: 'lower' } })).statusCode, 401);
  const made = await app.inject({ method: 'POST', url: '/api/priority-rules', headers: bearer, payload: { sender: 'bosses', action: 'set_high', name: 'ממונה' } });
  assert.equal(made.statusCode, 201); const rule = made.json(); assert.ok(rule.preview.open_tasks && rule.preview.mails);
  const asOwner = await app.inject({ method: 'POST', url: '/api/priority-rules', headers: own, payload: { place: 'cc', action: 'lower' } }); assert.equal(asOwner.statusCode, 201);
  assert.equal((await app.inject({ method: 'PATCH', url: `/api/priority-rules/${rule.id}`, headers: bearer, payload: { enabled: false } })).json().enabled, false);
  assert.equal((await app.inject({ method: 'POST', url: '/api/priority-rules', headers: bearer, payload: { sender: 'bosses', action: 'nope' } })).statusCode, 400);
  const lst = (await app.inject({ method: 'GET', url: '/api/priority-rules', headers: bearer })).json(); assert.equal(lst.rules.length, 2); assert.equal(lst.starters.length, 4); assert.deepEqual(lst.levels, ['דחוף', 'רגיל', 'נמוך']);
  assert.equal((await app.inject({ method: 'POST', url: '/api/priority-rules/reevaluate/preview', headers: bearer })).statusCode, 200);
  assert.equal((await app.inject({ method: 'POST', url: '/api/priority-rules/reevaluate', headers: bearer, payload: {} })).statusCode, 403, 'the assistant cannot apply a re-evaluation');
  assert.equal((await app.inject({ method: 'POST', url: '/api/priority-rules/reevaluate', headers: own, payload: {} })).statusCode, 200);
  const store = createStore(db); const t = store.createTask(store.ownerId(), { title: 'x' });
  assert.equal((await app.inject({ method: 'POST', url: `/api/tasks/${t.id}/priority/unlock`, headers: bearer })).statusCode, 403);
  const del = await app.inject({ method: 'DELETE', url: `/api/priority-rules/${asOwner.json().id}`, headers: bearer }); assert.equal(del.statusCode, 200); assert.equal(del.json().trashed, true);
  const ev = db.prepare("SELECT actor_id, action FROM events WHERE entity='priority_rule'").all(); const a = store.assistantId(), o = store.ownerId();
  assert.ok(ev.some((x) => x.actor_id === a && x.action === 'create') && ev.some((x) => x.actor_id === o && x.action === 'create') && ev.some((x) => x.action === 'delete') && ev.some((x) => x.action === 'reeval'), 'creates by both, delete and re-evaluation are in the event log');
  // the web changes a priority: the card says it is locked, and the owner gets it back with the unlock
  const p = await app.inject({ method: 'PATCH', url: `/api/tasks/${t.id}`, headers: own, payload: { priority: 'דחוף' } }); assert.equal(p.json().priority_locked, 1);
  const d = (await app.inject({ method: 'GET', url: `/api/tasks/${t.id}`, headers: own })).json(); assert.equal(d.priority_info.locked, true); assert.equal(d.priority_reason, undefined);
  assert.equal((await app.inject({ method: 'POST', url: `/api/tasks/${t.id}/priority/unlock`, headers: own })).json().priority_locked, 0);
  // the lock is an event like any other and can be undone from the activity screen
  await app.inject({ method: 'PATCH', url: `/api/tasks/${t.id}`, headers: own, payload: { priority: 'נמוך' } });
  const lockEv = db.prepare("SELECT id FROM events WHERE entity='task' AND entity_id=? AND field='priority_locked' AND new_value='1' AND undone_at IS NULL ORDER BY id DESC").get(t.id);
  assert.equal((await app.inject({ method: 'POST', url: `/api/events/${lockEv.id}/undo`, headers: own })).statusCode, 200);
  assert.equal(createStore(db).getTask(t.id).priority_locked, 0);
});
