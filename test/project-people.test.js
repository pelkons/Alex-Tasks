'use strict';
// The people of a project (lib/projectpeople.js) and the answer gates around them: the pinned scope in gate rounds, "which project?" in a pinned chat,
// the role step before attachments, the contact block, "I didn't check", self-talk. All data here is fictional.
const os = require('os'); const path = require('path'); const fs = require('fs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-pp-'));
process.env.MESIMOT_SEMANTIC = '0'; process.env.MESIMOT_LOCK = path.join(tmp, 'runner.lock'); process.env.MESIMOT_RUN_LOG = path.join(tmp, 'runs');
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const { createStore } = require('../lib/store');
const { createKnowledge } = require('../lib/knowledge');
const { createChat } = require('../lib/chat');
const { createGate } = require('../lib/gate');
const { createEntities } = require('../lib/entities');
const { createSearch } = require('../lib/search');
const { createAsk } = require('../lib/ask');
const { createTrace } = require('../lib/trace');
const { createProjectPeople, detectRole, isPeopleQuestion } = require('../lib/projectpeople');
const { selfTalk } = require('../lib/selftalk');

const iso = (d) => new Date(d).toISOString();
function setup() {
  const db = open(':memory:'); const store = createStore(db); const knowledge = createKnowledge(db, store); const chat = createChat(db, store, knowledge);
  const a = store.assistantId(), owner = store.ownerId();
  const proj = store.createProject(owner, { name: 'מגדל הדוגמה', aliases: [] });
  const other = store.createProject(owner, { name: 'שכונת הבדיקה', aliases: [] });
  const mail = (o) => db.prepare(`INSERT INTO emails (message_id, from_addr, to_addr, subject, received_at, body_text, project_id, participants) VALUES (?,?,?,?,?,?,?,?)`)
    .run(o.mid, o.from, o.to || 'dana@exconstruct.example', o.subject, o.at, o.body, o.project ?? proj.id, JSON.stringify(o.parts)).lastInsertRowid;
  const P = (role, name, email) => ({ role, name, email, msg_index: 0 });
  // the structural engineering office writes about the project (its signature names the role), the architect too, and a supplier once
  const e1 = mail({ mid: 'pp1', from: 'Yoav Ron <yoav@ron-eng.example>', subject: 'חישובים סטטיים מגדל הדוגמה', at: '2026-10-01T08:00:00Z', parts: [P('from', 'יואב רון', 'yoav@ron-eng.example'), P('to', 'Dana', 'dana@exconstruct.example'), P('cc', 'Gil Arch', 'gil@gil-arch.example')],
    body: 'מצורפים החישובים.\n\nבברכה,\nיואב רון\nמהנדס קונסטרוקציה\nרון הנדסה בע"מ\nטל׳ 03-5551234\nyoav@ron-eng.example' });
  const e2 = mail({ mid: 'pp2', from: 'Yoav Ron <yoav@ron-eng.example>', subject: 'RE: תוכנית עוגנים', at: '2026-11-02T08:00:00Z', parts: [P('from', 'יואב רון', 'yoav@ron-eng.example'), P('to', 'Dana', 'dana@exconstruct.example')],
    body: 'מאושר.\n\nבברכה,\nיואב רון\nמהנדס קונסטרוקציה\nרון הנדסה בע"מ\nטל׳ 03-5551234\nyoav@ron-eng.example' });
  const e3 = mail({ mid: 'pp3', from: 'Gil Arch <gil@gil-arch.example>', subject: 'חזיתות', at: '2026-11-03T08:00:00Z', parts: [P('from', 'גיל אדר', 'gil@gil-arch.example'), P('to', 'Dana', 'dana@exconstruct.example'), P('cc', 'יואב רון', 'yoav@ron-eng.example')],
    body: 'מצורפות החזיתות.\n\nגיל אדר\nאדריכל\nגיל אדריכלים\n050-7778889' });
  // an unrelated attachment of the project (anchors drawing): never demanded for a question about a lawyer
  const fAnchor = db.prepare("INSERT INTO files (original_name, path, source, created_at, email_id, project_id, text_status) VALUES ('תוכנית עוגנים מגדל הדוגמה.pdf','/x','email',?,?,?,'ok')").run(iso(Date.now()), e2, proj.id).lastInsertRowid;
  db.prepare('INSERT INTO chunks (file_id, idx, text, page) VALUES (?,?,?,?)').run(fAnchor, 0, 'עוגנים זמניים בקיר הדיפון, אורך 18 מ׳, דריכה 40 טון.', 1);
  const searcher = createSearch(db); const trace = createTrace(db);
  const asker = createAsk({ db, store, knowledge, searcher, semantic: null, trace });
  const gate = createGate({ db, store, knowledge, entities: createEntities(db, store) });
  const pp = createProjectPeople({ db, store, knowledge });
  const run = (o = {}) => db.prepare("INSERT INTO claude_runs (started_at, trigger, pinned_ref, pinned_task_id) VALUES (?, 'chat', ?, ?)").run(iso(Date.now() - 2000), o.ref ?? null, o.task ?? null).lastInsertRowid;
  return { db, store, knowledge, chat, a, owner, proj, other, mail, P, e1, e2, e3, fAnchor, searcher, trace, asker, gate, pp, run };
}
const Q = (text) => ({ id: 1, text, created_at: iso(Date.now()) });

test('roles: Hebrew, English and Russian words for a role; "who" questions', () => {
  assert.equal(detectRole('מי הקונסטרוקטור של הפרויקט?').key, 'structural');
  assert.equal(detectRole('מי מהנדס הקונסטרוקציה?').key, 'structural');
  assert.equal(detectRole('who is the structural engineer').key, 'structural');
  assert.equal(detectRole('кто конструктор?').key, 'structural');
  assert.equal(detectRole('מי האדריכל?').key, 'architect');
  assert.equal(detectRole('מי אדריכל הנוף?').key, 'landscape');
  assert.equal(detectRole('מי עו"ד הדיירים?').key, 'lawyer');
  assert.equal(detectRole('מי עו״ד הדיירים?').key, 'lawyer');
  assert.equal(detectRole('מי היועץ המשפטי?').key, 'lawyer');
  assert.equal(detectRole('מי המפקח?').key, 'supervisor');
  assert.equal(detectRole('מי יועץ החשמל?').key, 'electrical');
  assert.equal(detectRole('מי יועץ הבריכות?').label, 'יועץ בריכות');
  assert.equal(detectRole('מה ערך החוזה?'), null);
  assert.ok(isPeopleQuestion('מי שלח את ההצעה?'));
  assert.ok(!isPeopleQuestion('מה ערך החוזה של חדר טרפו?'));
});

test('people step: finds the structural engineering office from the project\'s mail senders and their signatures, with a fact to save', () => {
  const { pp, proj } = setup();
  const r = pp.find({ project: proj.id, q: 'מי הקונסטרוקטור של מגדל הדוגמה?' });
  assert.equal(r.role, 'קונסטרוקטור');
  assert.equal(r.found.length, 1, JSON.stringify(r.found));
  assert.equal(r.found[0].company, 'רון הנדסה בע"מ', 'the company from the signature');
  assert.ok(r.found[0].emails.includes('yoav@ron-eng.example'));
  assert.match(r.found[0].source, /^email:\d+$/);
  assert.equal(r.save_fact.key, 'קונסטרוקטור'); assert.equal(r.save_fact.project, proj.id); assert.equal(r.save_fact.topic, 'people');
  // the owner's own address is not a correspondent; the busiest outside office comes first
  assert.ok(!r.correspondents.some((c) => c.people.some((x) => x.includes('dana@exconstruct.example'))));
  assert.equal(r.correspondents[0].domain, 'ron-eng.example');
  assert.match(r.correspondents[0].signature, /מהנדס קונסטרוקציה/);
  // another role from the same mail
  const ar = pp.find({ project: proj.id, role: 'אדריכל' });
  assert.equal(ar.found[0].who, 'גיל אדר'); assert.match(ar.found[0].evidence, /אדריכל/);
});

test('people step: a contact list attached to the project\'s mail answers the role first (row with the role), and a saved fact stops the suggestion', () => {
  const { db, pp, proj, mail, P, knowledge, a } = setup();
  const e = mail({ mid: 'pp9', from: 'PM <pm@pm-co.example>', subject: 'רשימת יועצים', at: '2026-09-01T08:00:00Z', parts: [P('from', 'PM', 'pm@pm-co.example')], body: 'מצורפת רשימת היועצים.' });
  const f = db.prepare("INSERT INTO files (original_name, path, source, created_at, email_id, text_status) VALUES ('מגדל הדוגמה - רשימת יועצים.xlsx','/x','email',?,?,'ok')").run(iso(Date.now()), e).lastInsertRowid;
  db.prepare('INSERT INTO chunks (file_id, idx, text, page) VALUES (?,?,?,?)').run(f, 0, 'שם,מקצוע,חברה,דואר אלקטרוני,טלפון\nיואב רון,קונסטרוקציה,רון הנדסה,yoav@ron-eng.example,03-5551234\nשירה טל,עו"ד,טל ושות׳,shira@tal-law.example,03-5559876', 1);
  const r = pp.find({ project: proj.id, role: 'עו"ד' });
  assert.equal(r.found[0].who, 'שירה טל'); assert.equal(r.found[0].source, `file:${f}`);
  assert.match(r.contact_list_header, /מקצוע/);
  const s = pp.find({ project: proj.id, q: 'מי הקונסטרוקטור?' });
  assert.equal(s.found[0].source, `file:${f}`); assert.equal(s.found[0].mails, 3);
  knowledge.setFact(a, { project: proj.id, key: 'קונסטרוקטור', value: 'יואב רון, רון הנדסה', source: `file:${f}` });
  const t = pp.find({ project: proj.id, q: 'מי הקונסטרוקטור?' });
  assert.equal(t.save_fact, undefined); assert.equal(t.project_facts[0].key, 'קונסטרוקטור');
});

test('ask runs the people step for a role question in a project and logs it for the gate', async () => {
  const { db, asker, proj, run } = setup();
  const r0 = run();
  const r = await asker.ask({ q: 'מי הקונסטרוקטור?', project: proj.id });
  assert.equal(r.project_people.role, 'קונסטרוקטור');
  assert.ok(r.project_people.found[0].emails.includes('yoav@ron-eng.example'));
  assert.equal(r.project_people._names, undefined, 'internal names stay out of the answer');
  const tr = db.prepare("SELECT extra FROM run_trace WHERE run_id=? AND kind='ask'").get(r0);
  const ex = JSON.parse(tr.extra);
  assert.equal(ex.people.matched, 1); assert.equal(ex.people.fact.key, 'קונסטרוקטור'); assert.ok(ex.people.names.length);
  // not a role question: no people step
  const n = await asker.ask({ q: 'מה ערך החוזה?', project: proj.id });
  assert.equal(n.project_people, undefined);
});

test('gate: "not found" on a role question needs the people step BEFORE attachments, never an unrelated attachment; when the step found it, the reply must use it', async () => {
  const { db, a, chat, gate, trace, proj, fAnchor, pp, run } = setup();
  const r0 = run({ ref: `project:${proj.id}` });
  const q = Q('מי עורך הדין של הפרויקט?');
  chat.sendChat(a, { text: 'לא מצאתי מי עורך הדין.' });
  let v = (await gate.check(r0, { chats: [q] })).filter((x) => x.code === 'notfound');
  assert.equal(v.length, 1);
  assert.match(v[0].question, /mesimot project people/);
  assert.ok(!v[0].question.includes(`קובץ ${fAnchor}`), 'the anchors drawing has nothing to do with a lawyer');
  // the people step ran and found nothing for "lawyer": the attachments demanded are only the ones that match the question (none here)
  const lr = pp.find({ project: proj.id, q: q.text });
  trace.log('people', q.text, { project: proj.id, role: lr.role, matched: lr.found.length, fact: lr.save_fact || null, names: lr._names });
  v = (await gate.check(r0, { chats: [q] })).filter((x) => x.code === 'notfound');
  assert.equal(v.length, 1); assert.ok(!v[0].question.includes(`קובץ ${fAnchor}`), v[0].question); assert.ok(!/project people/.test(v[0].question));
  // a structural question where the step DID find the office, answered "not found": told to answer with it
  const r1 = run({ ref: `project:${proj.id}` });
  db.prepare('UPDATE claude_runs SET finished_at=? WHERE id=?').run(iso(Date.now()), r0);
  const sq = Q('מי הקונסטרוקטור?');
  const sr = pp.find({ project: proj.id, q: sq.text });
  trace.log('people', sq.text, { project: proj.id, role: sr.role, matched: sr.found.length, fact: sr.save_fact, names: sr._names });
  chat.sendChat(a, { text: 'לא מצאתי מי הקונסטרוקטור.' });
  v = (await gate.check(r1, { chats: [sq] })).filter((x) => x.code === 'notfound');
  assert.equal(v.length, 1); assert.equal(v[0].key, 'notfound:people'); assert.match(v[0].question, /ron-eng|רון/);
});

test('gate: the attachment that matches the question is still demanded before "not found" (synonyms count)', async () => {
  const { db, a, chat, gate, proj, run } = setup();
  const f = db.prepare("INSERT INTO files (original_name, path, source, created_at, project_id, text_status) VALUES ('הסכם חדר.pdf','/x','web',?,?,'ok')").run(iso(Date.now()), proj.id).lastInsertRowid;
  db.prepare('INSERT INTO chunks (file_id, idx, text, page) VALUES (?,?,?,?)').run(f, 0, 'התמורה עבור החדר לשנאי אחד: 182,643.30 ש"ח.', 5);
  const r0 = run();
  chat.sendChat(a, { text: 'לא מצאתי את הערך.' });
  const v = (await gate.check(r0, { chats: [Q('מה ערך החוזה של חדר טרפו במגדל הדוגמה?')] })).filter((x) => x.code === 'notfound');
  assert.equal(v.length, 1); assert.match(v[0].question, new RegExp(`קובץ ${f}`)); assert.ok(!/עוגנים/.test(v[0].question), v[0].question);
});

test('gate: a reply that names what the people step found saves the role as a project fact (code, with its source)', async () => {
  const { a, chat, gate, trace, knowledge, proj, pp, run, db } = setup();
  const r0 = run({ ref: `project:${proj.id}` });
  const q = Q('מי הקונסטרוקטור?');
  const r = pp.find({ project: proj.id, q: q.text });
  trace.log('people', q.text, { project: proj.id, role: r.role, matched: r.found.length, fact: r.save_fact, names: r._names });
  chat.sendChat(a, { text: 'הקונסטרוקטור הוא משרד רון הנדסה (ron-eng), יואב רון.' });
  await gate.check(r0, { chats: [q] });
  const f = knowledge.currentFacts(proj.id).find((x) => x.key === 'קונסטרוקטור');
  assert.ok(f, 'fact saved'); assert.equal(f.source_type, 'email'); assert.equal(f.topic, 'people');
  assert.equal(db.prepare("SELECT outcome FROM gate_log WHERE run_id=? AND code='facts'").get(r0).outcome, 'autofixed');
});

test('gate: in a pinned chat a reply asking which project or task is refused, unless the owner named another project', async () => {
  const which = async (text, ownerText, pin) => {
    const x = setup();
    const r0 = x.run(pin === 'task' ? { task: x.store.createTask(x.owner, { title: 'לבדוק חישובים', project: x.proj.id }).id } : pin ? { ref: `project:${x.proj.id}` } : {});
    x.chat.sendChat(x.a, { text });
    return (await x.gate.check(r0, { chats: [Q(ownerText)] })).filter((v) => v.code === 'scope');
  };
  let v = await which('לא ברור לי על איזה פרויקט שאלת. תוכל לפרט?', 'מי הקונסטרוקטור?', 'project');
  assert.equal(v.length, 1); assert.match(v[0].question, /אל תשאלו על איזה פרויקט/);
  assert.equal((await which('לאיזה פרויקט אתה מתכוון?', 'מה עם ההצעה?', 'project')).length, 1);
  // he named another project himself: asking is fine
  assert.equal((await which('על איזה פרויקט מדובר?', 'ומה עם שכונת הבדיקה?', 'project')).length, 0);
  // task pin, Russian
  assert.equal((await which('О каком проекте идёт речь?', 'что с расчётами?', 'task')).length, 1);
  // an unpinned chat may ask; an ordinary answer is never flagged
  assert.equal((await which('על איזה פרויקט מדובר?', 'מה עם החישובים?', null)).length, 0);
  assert.equal((await which('הקונסטרוקטור של הפרויקט הוא רון הנדסה.', 'מי הקונסטרוקטור?', 'project')).length, 0);
});

test('gate: "I didn\'t check" in a reply is sent back to be checked; "I opened nothing" about a task is not', async () => {
  const unchecked = async (text) => { const x = setup(); const r0 = x.run(); x.chat.sendChat(x.a, { text }); return (await x.gate.check(r0, { chats: [Q('יש הצעת מחיר?')] })).filter((v) => v.code === 'unchecked'); };
  const v = await unchecked('יש הצעה במייל 12, לא פתחתי אותה לעומק.');
  assert.equal(v.length, 1); assert.match(v[0].question, /לא פתחתי אותה/);
  assert.equal((await unchecked('לא בדקתי אם יש גרסה חדשה.')).length, 1);
  assert.equal((await unchecked('Предложение есть, но я не проверял его.')).length, 1);
  assert.equal((await unchecked('ההצעה של המשרד היא 40,000 ש"ח. רוצה שאפתח משימה? עוד לא ענית, ולא פתחתי כלום.')).length, 0);
  assert.equal((await unchecked('ההצעה היא 40,000 ש"ח (קובץ 3, עמוד 2).')).length, 0);
});

test('gate: "the mail has not come in / came late" is sent back with the mail that really came in and when', async () => {
  const claim = async (text, q = 'קיבלת את המייל ששלחתי לדנה?') => {
    const x = setup();
    x.mail({ mid: 'm-wall', from: 'owner@example.com', to: 'dana@neighbour.example', subject: 'פירוק הקיר בגבול המגרש', at: iso(Date.now() - 25 * 60000), body: 'נשמח לתשובתכם להצעה לפרק את הקיר.', parts: [] });
    const r0 = x.run(); x.chat.sendChat(x.a, { text });
    return (await x.gate.check(r0, { chats: [Q(q)] })).filter((v) => v.code === 'mail_absent');
  };
  const v = await claim('המייל עצמו שנשלח לדנה עדיין לא נכנס למערכת, אז אין לי נמענים.');
  assert.equal(v.length, 1); assert.match(v[0].question, /פירוק הקיר בגבול המגרש/); assert.match(v[0].question, /נכנס למערכת \d\d/);
  assert.equal((await claim('המייל נכנס עכשיו, כנראה הגיע באיחור מהסנכרון.')).length, 1);
  assert.equal((await claim('המייל נכנס למערכת ב-18:42 (מייל 5). קישרתי אותו למשימה.')).length, 0, 'a checked answer passes');
  assert.equal((await claim('התשובה של דנה עדיין לא הגיעה. אזכיר לך מחר.', 'דנה ענתה?')).length, 0, 'waiting for a reply is not a claim about the system');
});

test('gate rounds of a pinned run carry the pinned block and the scope rule', () => {
  const { db, owner, store, proj, run } = setup();
  const runner = require('../lib/runner').createRunner(db);
  const v = [{ code: 'notfound', task_id: null, question: 'ענית שלא מצאת', key: 'notfound:ladder' }];
  const r0 = run({ ref: `project:${proj.id}` });
  const p = runner.gatePrompt(v, 1, { chats: [Q('מי הקונסטרוקטור?')] }, r0);
  assert.match(p, new RegExp(`PINNED PROJECT \\(project:${proj.id}\\)`)); assert.match(p, /Never ask him which project or task he means/); assert.match(p, /מגדל הדוגמה/);
  assert.match(p, new RegExp(`mesimot project people ${proj.id}`));
  const t = store.createTask(owner, { title: 'לבדוק חישובים', project: proj.id });
  const r1 = run({ task: t.id });
  assert.match(runner.gatePrompt(v, 2, { chats: [] }, r1), new RegExp(`PINNED TASK #${t.id}`));
  const r2 = run();
  assert.ok(!/== SCOPE:/.test(runner.gatePrompt(v, 1, { chats: [] }, r2)), 'an unpinned run has no scope block');
});

test('self-talk: a chat message describing the run itself is refused; an edited earlier reply counts as the run\'s answer', async () => {
  assert.ok(selfTalk('לא מצאתי. שלחתי לך את התשובה בצ\'אט של הפרויקט.'));
  assert.ok(selfTalk('התשובה בצ׳אט נשלחה עם בלוק "פרטי קשר" אוטומטי שמציג אדם אחר.'));
  assert.ok(selfTalk('סיימתי, run-summary נשלח.'));
  assert.equal(selfTalk('ההצעה נשלחה בצ\'אט הקבוצתי של הקבלן ביום שני, 40,000 ש"ח.'), null);
  assert.equal(selfTalk('הקונסטרוקטור הוא רון הנדסה.'), null);
  const { db, a, owner, chat, gate, proj, run } = setup();
  const m = chat.sendChat(owner, { text: 'מי הקונסטרוקטור?', entity_scope: `project:${proj.id}` });
  const r0 = run({ ref: `project:${proj.id}` });
  db.prepare('INSERT INTO run_messages (run_id, msg_id) VALUES (?,?)').run(r0, m.id);
  assert.throws(() => chat.sendChat(a, { text: 'שלחתי לך את התשובה בצ\'אט של הפרויקט.' }, { agent: true }), /describes your own work/);
  const ok = chat.sendChat(a, { text: 'הקונסטרוקטור הוא יואב רון, רון הנדסה.' }, { agent: true });
  db.prepare('UPDATE claude_runs SET finished_at=? WHERE id=?').run(iso(Date.now()), r0);
  // the owner edits his message; the next run REPLACES the earlier reply (old created_at, new edited_at): the entity chat check sees an answer
  db.prepare("UPDATE chat_messages SET created_at=? WHERE id=?").run(iso(Date.now() - 60000), ok.id);
  const r1 = run({ ref: `project:${proj.id}` });
  db.prepare('INSERT INTO run_messages (run_id, msg_id) VALUES (?,?)').run(r1, m.id);
  const ed = chat.sendChat(a, { text: 'הקונסטרוקטור הוא יואב רון, רון הנדסה בע"מ.' }, { agent: true });
  assert.equal(ed.id, ok.id, 'the earlier reply was edited, not a second message');
  assert.equal((await gate.check(r1, { chats: [Q('מי הקונסטרוקטור?')] })).filter((x) => x.code === 'entity_chat').length, 0);
});

test('API and CLI: GET /api/projects/:id/people answers and logs the people step for the gate', async () => {
  const auth = require('../lib/auth'); const { build } = require('../lib/server');
  const db = open(':memory:'); auth.setPassword(db, 'correct horse battery'); auth.resetFailures();
  const app = build({ db, token: 'tok-pp', loginDelayMs: 0 });
  const store = createStore(db); const owner = store.ownerId();
  const p = store.createProject(owner, { name: 'מגדל הדוגמה' });
  db.prepare("INSERT INTO emails (message_id, from_addr, subject, received_at, body_text, project_id, participants) VALUES ('x1','Yoav <yoav@ron-eng.example>','חישובים',?,?,?,?)")
    .run('2026-11-01T08:00:00Z', 'מצורף.\n\nיואב רון\nמהנדס קונסטרוקציה\nרון הנדסה בע"מ\n03-5551234', p.id, JSON.stringify([{ role: 'from', name: 'יואב רון', email: 'yoav@ron-eng.example', msg_index: 0 }]));
  const r0 = db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'chat')").run(iso(Date.now())).lastInsertRowid;
  const r = await app.inject({ method: 'GET', url: `/api/projects/${p.id}/people?role=${encodeURIComponent('קונסטרוקטור')}`, headers: { authorization: 'Bearer tok-pp' } });
  assert.equal(r.statusCode, 200, r.body);
  const b = JSON.parse(r.body);
  assert.equal(b.found[0].company, 'רון הנדסה בע"מ'); assert.equal(b._names, undefined);
  const tr = db.prepare("SELECT extra FROM run_trace WHERE run_id=? AND kind='people'").get(r0);
  assert.equal(JSON.parse(tr.extra).matched, 1);
  assert.match(fs.readFileSync(path.join(__dirname, '..', 'bin', 'mesimot'), 'utf8'), /sub === 'people'/);
  await app.close();
});
