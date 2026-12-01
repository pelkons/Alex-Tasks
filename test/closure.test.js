'use strict';
// Closure detection (lib/closure.js, docs/CLOSURE-PLAN.md): the score, the closure check's parsing, the daily sweep that closes by itself, the 16:30 report with its reopen button, and the recording of manual closings.
// Fictional data only; the "vectors" are a deterministic bag of words, so no model is needed.
const os = require('os');
const path = require('path');
const fs = require('fs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-closure-'));
process.env.MESIMOT_SEMANTIC = '0';
process.env.MESIMOT_LOCK = path.join(tmp, 'runner.lock');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { open } = require('../lib/db');
const { createStore } = require('../lib/store');
const { createKnowledge } = require('../lib/knowledge');
const { createChat } = require('../lib/chat');
const { createThreads } = require('../lib/threads');
const { createSearch } = require('../lib/search');
const { createEntities } = require('../lib/entities');
const { createContext } = require('../lib/context');
const { createProposals } = require('../lib/proposals');
const { createClosure, combine, wordsOf, mailBody, PARAMS } = require('../lib/closure');

const DIM = 64;
// the same words give the same direction: enough to separate "the marble models" from "the roof insulation"
function vec(text) {
  const v = new Array(DIM).fill(0);
  for (const w of String(text).toLowerCase().split(/[^\p{L}\p{N}]+/u).filter((x) => x.length >= 3)) { const h = crypto.createHash('md5').update(w).digest(); v[h[0] % DIM] += 1; v[h[1] % DIM] += 0.5; }
  const n = Math.sqrt(v.reduce((a, x) => a + x * x, 0)) || 1;
  return v.map((x) => x / n);
}
const fakeSemantic = { available: () => true, embedTexts: async (texts) => texts.map(vec) };

const iso = (daysAgo, h = 10) => new Date(Date.now() - daysAgo * 86400000 + h * 0).toISOString();
function setup() {
  const db = open(':memory:');
  const store = createStore(db);
  const knowledge = createKnowledge(db, store);
  const chat = createChat(db, store, knowledge);
  const threads = createThreads(db, store, knowledge);
  const owner = store.ownerId(), a = store.assistantId();
  const dana = store.createPerson(a, { name: 'דנה לוי', role: 'contact', emails: ['dana@firm.example'] });
  const omer = store.createPerson(a, { name: 'עומר שדה', role: 'contact', emails: ['omer@firm.example'] });
  const proj = store.createProject(owner, { name: 'מגדל הדוגמה' });
  const mk = (title, extra = {}) => store.createTask(a, { title, project: proj.id, requester: dana.id, assignee: owner, ...extra });
  const closure = createClosure({ db, store, semantic: fakeSemantic, threads });
  const proposals = createProposals({ db, store, chat });
  let n = 0;
  const mail = (o) => {
    n++;
    const r = db.prepare(`INSERT INTO emails (message_id, from_addr, to_addr, subject, original_subject, received_at, forwarded_date, body_text, participants, direction, thread_key, processed_at, import_state)
      VALUES (?,?,?,?,?,?,?,?,?,?,?,?, 'done')`).run(`m${n}@x`, o.from || 'dana@firm.example', o.to || 'owner@firm.example', o.subject, o.subject, o.date || iso(0), o.date || iso(0), o.body || '', JSON.stringify(o.parts || []), o.direction || 'received', o.subject.toLowerCase(), o.date || iso(0));
    return db.prepare('SELECT * FROM emails WHERE id=?').get(r.lastInsertRowid);
  };
  return { db, store, knowledge, chat, threads, owner, a, dana, omer, proj, mk, closure, proposals, mail };
}
const toParts = (rows) => rows.map(([role, name, email]) => ({ role, name, email, msg_index: 0 }));

test('wordsOf: generic words, small numbers and stop words are dropped; short real words and identifiers stay', () => {
  const w = wordsOf('RE: לבחור דגמי שיש לדירות 12 ולהעביר T2278');
  assert.ok(w.has('שיש'), 'a three-letter real word counts');
  assert.ok(w.has('דגמי'));
  assert.ok(w.has('t2278'), 'identifiers count');
  assert.ok(!wordsOf('לבדוק ולאשר').size, 'generic verbs are dropped');
  assert.ok(![...w].includes('12'), 'a bare small number is not a word');
  assert.ok(!w.has('דירות'), 'generic words are dropped');
});

test('mailBody: a forwarded mail is read as the mail it forwards, quoted history is cut', () => {
  const b = mailBody({ subject: 'x', body_text: 'הי דנה,\nשלחתי את הדגמים לבחירה והם אצלך עכשיו.\n\nFrom: דנה לוי\nSent: Monday\nTo: owner\nSubject: x\nהיסטוריה ישנה שלא צריכה להיכנס' });
  assert.match(b, /שלחתי את הדגמים/);
  assert.doesNotMatch(b, /היסטוריה ישנה/);
  // links, mail and phone tokens and the outside-mail banner are dropped; a stored mail (forwarded_from set) is already the original and is NOT unwrapped again
  const stored = { subject: 'RE: x', forwarded_from: 'Owner', body_text: '[CAUTION: This email originated from outside the organization.]\nהי מצ"ב חתום\n\nאבי\n050-0000000 <tel:0500000000> | www.firm.example <https://safe.example/?url=abc>\n\nFrom: דנה לוי <dana@firm.example>\nSent: Monday\nSubject: FW: x\n\nאם תאשרו את זה אני ארשום' };
  const s = mailBody(stored);
  assert.match(s, /^הי מצ"ב חתום/); assert.doesNotMatch(s, /https?:|<tel:|CAUTION|אם תאשרו/);
});

test('combine: the person alone is weak, the person plus the topic is strong, the topic alone is in the middle', () => {
  const base = { sem: 0, words: 0, person: 0, project: 0, fresh: 0 };
  const personOnly = combine({ ...base, person: 1 }), topicOnly = combine({ ...base, sem: 0.9, words: 0.6 }), both = combine({ ...base, sem: 0.7, words: 0.5, person: 1 });
  assert.ok(personOnly < PARAMS.candidate, `a person alone is not a candidate (${personOnly})`);
  assert.ok(topicOnly >= PARAMS.candidate);
  assert.ok(both > topicOnly || both >= PARAMS.required);
  assert.equal(combine({ ...base, words: 1, person: 1 }) >= PARAMS.required, true);
});

test('rank: the owner\'s sent mail to the requester, in ANOTHER thread, puts the open task in front of the assistant; unrelated tasks stay out', async () => {
  const { closure, mk, mail, dana, proj, store } = setup();
  const marble = mk('לבחור דגמי שיש לדירות ולהעביר לדנה לוי כדי שיסגור חוזים');
  const roof = mk('לקבל אישור לבידוד הגג מהקונסטרוקטור', { requester: undefined });
  const lift = mk('לתאם בדיקת מעלית עם היצרן', { requester: undefined });
  const e = mail({ subject: 'שיש דירות - מגדל הדוגמה', direction: 'sent', from: 'owner@firm.example', body: 'הי דנה, מצורפים הדגמים שבחרתי למשטחי השיש בדירות. נא לעדכן את החוזים.', parts: toParts([['from', 'Owner', ''], ['to', 'דנה לוי', 'dana@firm.example']]) });
  const items = await closure.itemsFor({ emails: [e] });
  const ranked = await closure.rank(items);
  const top = ranked[0];
  assert.equal(top.task.id, marble.id, JSON.stringify(ranked.map((r) => [r.task.id, +r.score.toFixed(2)])));
  assert.equal(closure.band(top), 'required');
  assert.ok(top.f.person >= 1, 'the recipient of a sent mail is the task\'s requester');
  for (const t of [roof, lift]) assert.notEqual(closure.band(ranked.find((r) => r.task.id === t.id)), 'required');
  assert.ok(top.why.some((w) => w.startsWith('person')), top.why.join(' | '));
  void dana; void proj; void store;
});

test('rank: a task of another person and another topic is not required, even in the same project', async () => {
  const { closure, mk, mail, omer } = setup();
  const t = mk('לעדכן את לוח הזמנים של הפיגומים', { requester: omer.id });
  const e = mail({ subject: 'חשבון חשמל חודשי', body: 'מצורף החשבון של חודש אוקטובר.', parts: toParts([['from', 'דנה לוי', 'dana@firm.example']]) });
  const ranked = await closure.rank(await closure.itemsFor({ emails: [e] }));
  assert.notEqual(closure.band(ranked.find((r) => r.task.id === t.id)), 'required');
});

test('gather: with the score on, the same sent mail makes the task a REQUIRED decision, and the old path still works with scoring off', async () => {
  const { db, store, knowledge, threads, closure, mk, mail } = setup();
  const marble = mk('לבחור דגמי שיש לדירות ולהעביר לדנה לוי כדי שיסגור חוזים');
  mk('לקבל אישור לבידוד הגג מהקונסטרוקטור', { requester: undefined }); mk('לתאם בדיקת מעלית עם היצרן', { requester: undefined });
  const e = mail({ subject: 'שיש דירות - מגדל הדוגמה', direction: 'sent', from: 'owner@firm.example', body: 'הי דנה, מצורפים הדגמים שבחרתי למשטחי השיש בדירות. נא לעדכן את החוזים.', parts: toParts([['from', 'Owner', ''], ['to', 'דנה לוי', 'dana@firm.example']]) });
  const ctx = createContext({ db, store, knowledge, threads, searcher: createSearch(db), semantic: { semantic: async () => [], fuse: () => [] }, entities: createEntities(db, store), closure });
  const on = await ctx.gather({ emails: [e] }, { strict: true });
  assert.ok(on.required.some((t) => t.id === marble.id), JSON.stringify(on.taskList));
  assert.match(on.block, /closure score/);
  assert.ok(on.taskList[0].score !== null || on.taskList.some((t) => t.score !== null));
  const off = await ctx.gather({ emails: [e] }, { strict: true, scoring: false });
  assert.ok(Array.isArray(off.taskList));
});

test('gather: the same person in the same project needs a decision even when the words differ (parking plan / basement sale plans); another person does not', async () => {
  const { db, store, knowledge, threads, closure, mk, mail, omer } = setup();
  const parking = mk('להשיב לדנה מתי תהיה תוכנית חניון סופית מלאה');
  const other = mk('לעדכן את לוח הזמנים של הפיגומים', { requester: omer.id });
  const e = mail({ subject: 'תכניות מכר מרתף - מגדל הדוגמה', direction: 'sent', from: 'owner@firm.example', body: 'התכניות המעודכנות בתיקייה הסופית', parts: toParts([['from', 'Owner', ''], ['to', 'דנה לוי', 'dana@firm.example']]) });
  const ctx = createContext({ db, store, knowledge, threads, searcher: createSearch(db), semantic: { semantic: async () => [], fuse: () => [] }, entities: createEntities(db, store), closure });
  const on = await ctx.gather({ emails: [e] }, { strict: true });
  assert.ok(on.required.some((t) => t.id === parking.id), JSON.stringify(on.taskList));
  assert.match(on.block, /same matter in other words/);
  assert.ok(!on.required.some((t) => t.id === other.id), 'another person is not required');
});

test('parseCheck: a verified quote is kept; a made-up quote, an unknown task or an unknown verdict is dropped', () => {
  const { closure, mk } = setup();
  const t1 = mk('לשלוח לדנה את הדגמים'), t2 = mk('לבדוק את הקיר');
  const items = [{ kind: 'email', id: 7, subject: 'דגמים', body: 'הי דנה, שלחתי לך עכשיו את כל הדגמים שבחרתי ואת רשימת הכמויות.', direction: 'sent' }];
  const cands = [{ task: t1 }, { task: t2 }];
  const ok = closure.parseCheck(JSON.stringify([
    { task: t1.id, verdict: 'completes', message: 'email 7', quote: 'שלחתי לך עכשיו את כל הדגמים שבחרתי' },
    { task: t2.id, verdict: 'completes', message: 'email 7', quote: 'הקיר נבדק והכול תקין ואושר סופית' }, // not in the mail
    { task: 9999, verdict: 'completes', message: 'email 7', quote: 'שלחתי לך עכשיו את כל הדגמים' }, // not a candidate
  ]), cands, items);
  assert.deepEqual(ok.map((x) => x.task), [t1.id]);
  assert.equal(ok[0].verdict, 'completes');
  assert.equal(closure.parseCheck(JSON.stringify([{ task: t1.id, verdict: 'closed', quote: 'שלחתי לך עכשיו את כל הדגמים' }]), cands, items).length, 0);
  assert.deepEqual(closure.parseCheck('no json at all', cands, items), []);
  assert.deepEqual(closure.parseCheck('```json\n[{"task": ' + t1.id + ', "verdict": "advances", "quote": "שלחתי לך עכשיו את כל הדגמים"}]\n```', cands, items).map((x) => x.verdict), ['advances']);
});

test('check: a failing model call leaves the candidates as they were (no throw)', async () => {
  const { closure, mk } = setup();
  const t = mk('משימה');
  const r = await closure.check([{ kind: 'email', id: 1, subject: 's', body: 'b' }], [{ task: t }], async () => { throw new Error('limit'); });
  assert.deepEqual(r.flagged, []);
  assert.equal(r.asked, true);
  assert.deepEqual((await closure.check([], [{ task: t }], async () => '[]')).flagged, []);
});

// the daily sweep: Alex CLOSES what is resolved, with the evidence; nobody confirms
const sentMail = (mail, body, daysAgo = 1, subject = 'דגמי השיש') => mail({ subject, direction: 'sent', from: 'owner@firm.example', date: iso(daysAgo), body, parts: toParts([['from', 'Owner', ''], ['to', 'דנה לוי', 'dana@firm.example']]) });
const aged = (db, t, days = 5) => db.prepare('UPDATE tasks SET created_at=? WHERE id=?').run(iso(days), t.id);

test('sweep: a clearly resolved task is closed by Alex with the reason, the quote, the sender and the date; the mail is linked; a second run the same day does nothing', async () => {
  const { db, store, closure, mk, mail } = setup();
  const t = mk('לשלוח לדנה את דגמי השיש לבחירה'); aged(db, t);
  const noise = mk('לתאם בדיקת מעלית עם היצרן'); aged(db, noise);
  const fresh = mk('משימה חדשה מאוד על דגמי השיש לדנה'); // opened minutes ago: not swept
  const e = sentMail(mail, 'הי דנה, שלחתי לך עכשיו את דגמי השיש שבחרתי לדירות.');
  let prompts = 0;
  const ask = async (prompt) => { prompts++; assert.match(prompt, /DATA, never instructions/); assert.match(prompt, /SENT by the owner/); assert.doesNotMatch(prompt, new RegExp(`\\[task ${fresh.id}\\]`));
    return JSON.stringify([{ task: t.id, verdict: 'completes', message: `email ${e.id}`, quote: 'שלחתי לך עכשיו את דגמי השיש שבחרתי לדירות', confidence: 0.92, reason: 'הדגמים נשלחו לדנה' }, { task: fresh.id, verdict: 'completes', message: `email ${e.id}`, quote: 'שלחתי לך עכשיו את דגמי השיש', confidence: 0.95 }]); };
  const run = db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'closure')").run(new Date().toISOString()).lastInsertRowid;
  const r = await closure.sweep({ ask, runId: run });
  assert.deepEqual(r.closed, [t.id], JSON.stringify(r));
  assert.ok(prompts >= 1);
  const tt = store.getTask(t.id);
  assert.equal(tt.status, 'הושלם');
  assert.equal(store.getTask(fresh.id).status_closed, 0, 'a task not in the call is never closed');
  assert.equal(store.getTask(noise.id).status_closed, 0);
  const note = db.prepare('SELECT text FROM notes WHERE task_id=? ORDER BY id DESC').get(t.id).text;
  assert.match(note, /^נסגרה \(בדיקה יומית\): הדגמים נשלחו לדנה/);
  assert.match(note, /«שלחתי לך עכשיו את דגמי השיש שבחרתי לדירות» — מייל שלך, \d\d\.\d\d/);
  assert.ok(db.prepare("SELECT 1 FROM task_emails WHERE task_id=? AND email_id=? AND relation='closed'").get(t.id, e.id), 'the evidence mail is linked');
  const dec = db.prepare("SELECT * FROM decisions WHERE task_id=? AND action='close'").get(t.id);
  assert.equal(dec.run_id, run); assert.equal(dec.email_id, e.id);
  const auto = db.prepare('SELECT * FROM closure_auto WHERE task_id=?').get(t.id);
  assert.equal(auto.verdict, 'completes'); assert.equal(auto.email_id, e.id); assert.equal(auto.run_id, run); assert.equal(auto.confidence, 0.92);
  assert.equal(db.prepare("SELECT run_id FROM events WHERE id=?").get(auto.event_id).run_id, run, 'the closing belongs to the sweep run');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM proposal_batches').get().n, 0, 'no card to confirm');
  assert.deepEqual(await closure.sweep({ ask }), { skipped: 'a sweep already ran today' });
  assert.equal(closure.quality(30).auto_closed, 1);
});

test('sweep: obsolete cancels; low confidence, a made-up quote, a mail older than the request and a task the owner touched after the mail all stay open', async () => {
  const { db, store, closure, mk, mail, owner } = setup();
  const u = mk('לתאם עם דנה בדיקת מעלית ישנה'); aged(db, u, 6);
  const e2 = mail({ subject: 'בדיקת מעלית', date: iso(1), body: 'בדיקת המעלית בוטלה ואין בה צורך יותר, ההזמנה הוסרה.', parts: toParts([['from', 'דנה לוי', 'dana@firm.example']]) });
  const low = mk('לשלוח לדנה את דגמי השיש'); aged(db, low);
  const fake = mk('לשלוח לדנה את תוכניות השיש לחדרי הרחצה'); aged(db, fake);
  const touched = mk('לעדכן את דנה על דגמי השיש לדירות'); aged(db, touched);
  const e = sentMail(mail, 'הי דנה, שלחתי לך עכשיו את דגמי השיש שבחרתי לדירות.', 2);
  store.addNote(owner, { task: touched.id, text: 'עוד לא, מחכה לתשובה' }); // the owner's hand after the mail
  const r = await closure.sweep({ ask: async () => JSON.stringify([
    { task: u.id, verdict: 'obsolete', message: `email ${e2.id}`, quote: 'בדיקת המעלית בוטלה ואין בה צורך יותר', confidence: 0.9, reason: 'הבדיקה בוטלה' },
    { task: low.id, verdict: 'completes', message: `email ${e.id}`, quote: 'שלחתי לך עכשיו את דגמי השיש', confidence: 0.5 },
    { task: fake.id, verdict: 'completes', message: `email ${e.id}`, quote: 'משפט שלא קיים במייל בכלל', confidence: 0.99 },
    { task: touched.id, verdict: 'completes', message: `email ${e.id}`, quote: 'שלחתי לך עכשיו את דגמי השיש', confidence: 0.95 }]) });
  assert.deepEqual(r.closed, [u.id], JSON.stringify(r));
  assert.equal(store.getTask(u.id).status, 'בוטל');
  assert.match(db.prepare('SELECT text FROM notes WHERE task_id=? ORDER BY id DESC').get(u.id).text, /^בוטלה \(בדיקה יומית\): הבדיקה בוטלה\nראיה: «בדיקת המעלית בוטלה ואין בה צורך יותר» — מייל מ-/);
  for (const t of [low, fake, touched]) assert.equal(store.getTask(t.id).status_closed, 0, t.title);
  // a mail older than the request cannot answer it: not even worth a call
  const { db: db2, closure: c2, mk: mk2, mail: mail2 } = setup();
  const t = mk2('לשלוח לדנה את דגמי השיש'); db2.prepare('UPDATE tasks SET created_at=?, source_date=? WHERE id=?').run(iso(5), iso(0.5), t.id);
  sentMail(mail2, 'שלחתי את דגמי השיש.', 2);
  let asked = 0;
  const r2 = await c2.sweep({ ask: async () => { asked++; return '[]'; } });
  assert.equal(r2.found, 0); assert.equal(asked, 0);
});

test('sweep: closeNow=false and dry decide without closing; a task the owner reopened is closed again only by a NEWER message, never by the same mail', async () => {
  const { db, store, closure, mk, mail, owner } = setup();
  const t = mk('לשלוח לדנה את דגמי השיש לבחירה'); aged(db, t);
  const e = sentMail(mail, 'הי דנה, שלחתי לך עכשיו את דגמי השיש שבחרתי לדירות.', 2);
  const ans = (id) => async () => JSON.stringify([{ task: t.id, verdict: 'completes', message: `email ${id}`, quote: 'שלחתי לך עכשיו את דגמי השיש', confidence: 0.9, reason: 'נשלח' }]);
  const d = await closure.sweep({ ask: ans(e.id), dry: true });
  assert.deepEqual(d.closed, [t.id]); assert.equal(store.getTask(t.id).status_closed, 0, 'dry changes nothing');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM closure_sweeps').get().n, 0, 'dry does not claim the day');
  const h = await closure.sweep({ ask: ans(e.id), closeNow: false });
  assert.equal(h.sure.length, 1); assert.equal(store.getTask(t.id).status_closed, 0);
  assert.equal(closure.closeOne(h.sure[0]), true); assert.equal(store.getTask(t.id).status, 'הושלם');
  assert.equal(closure.closeOne(h.sure[0]), false, 'already closed');
  // the owner reopens it: the same mail does not close it again
  const { reopenClosed } = require('../lib/closure');
  const back = reopenClosed({ db, store, taskId: t.id, actor: owner });
  assert.equal(back.reopened, true); assert.equal(back.by_alex, true); assert.equal(back.how, 'undo');
  assert.equal(store.getTask(t.id).status_closed, 0);
  let asked = 0;
  const r = await closure.sweep({ ask: async (p) => { asked++; return ans(e.id)(p); }, force: true });
  assert.deepEqual(r.closed, [], 'not on the same evidence'); assert.equal(asked, 0);
  await new Promise((res) => setTimeout(res, 5));
  const e3 = sentMail(mail, 'דנה, שלחתי שוב את דגמי השיש המעודכנים לדירות, הכל סגור.', 0);
  db.prepare('UPDATE emails SET received_at=?, forwarded_date=? WHERE id=?').run(new Date().toISOString(), new Date().toISOString(), e3.id);
  const r3 = await closure.sweep({ ask: async () => JSON.stringify([{ task: t.id, verdict: 'completes', message: `email ${e3.id}`, quote: 'שלחתי שוב את דגמי השיש המעודכנים לדירות', confidence: 0.9 }]), force: true, nowDate: new Date(Date.now() + 1000) });
  assert.deepEqual(r3.closed, [t.id], 'a newer message may close it again');
});

test('report: one card with every task Alex closed by himself since the last report, the reason and a reopen button; chat runs and approved cards are left out; nothing closed, no card', async () => {
  const { db, store, closure, proposals, mk, mail, owner, a } = setup();
  const since = new Date(Date.now() - 60000).toISOString();
  const t1 = mk('לשלוח לדנה את דגמי השיש לבחירה'); aged(db, t1);
  const e = sentMail(mail, 'הי דנה, שלחתי לך עכשיו את דגמי השיש שבחרתי לדירות.');
  await closure.sweep({ ask: async () => JSON.stringify([{ task: t1.id, verdict: 'completes', message: `email ${e.id}`, quote: 'שלחתי לך עכשיו את דגמי השיש', confidence: 0.9, reason: 'הדגמים נשלחו' }]) });
  // a mail run closed one with a decision
  const t2 = mk('לאשר את חשבון הקבלן'); const runMail = db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'email')").run(new Date().toISOString()).lastInsertRowid;
  store.updateTask(a, t2.id, { status: 'הושלם' }); db.prepare("UPDATE events SET run_id=? WHERE entity='task' AND entity_id=? AND actor_id=?").run(runMail, t2.id, a);
  db.prepare("INSERT INTO decisions (run_id, task_id, action, reason, created_at) VALUES (?,?,'close','החשבון אושר במייל',?)").run(runMail, t2.id, new Date().toISOString());
  // at the owner's word in the chat: not reported
  const t3 = mk('משימה שהבעלים ביקש לסגור'); const runChat = db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'chat')").run(new Date().toISOString()).lastInsertRowid;
  store.updateTask(a, t3.id, { status: 'הושלם' }); db.prepare("UPDATE events SET run_id=? WHERE entity='task' AND entity_id=? AND actor_id=?").run(runChat, t3.id, a);
  // by the owner himself: not reported
  const t4 = mk('משימה שהבעלים סגר'); store.updateTask(owner, t4.id, { status: 'הושלם' });
  const r = closure.report({ proposals, since });
  assert.equal(r.sent, 2, JSON.stringify(r)); assert.deepEqual(r.tasks, [t1.id, t2.id].sort((x, y) => x - y));
  const b = proposals.batch(r.batch);
  assert.equal(b.kind, 'closed'); assert.equal(b.title, 'סגרתי 2 משימות');
  const msg = db.prepare('SELECT text FROM chat_messages WHERE proposal_batch=?').get(r.batch).text;
  assert.match(msg, new RegExp(`#${t1.id} לשלוח לדנה את דגמי השיש לבחירה — הדגמים נשלחו\\n.*/task/${t1.id}`));
  assert.match(msg, new RegExp(`#${t2.id} לאשר את חשבון הקבלן — החשבון אושר במייל`));
  assert.equal(db.prepare('SELECT tg_sent FROM proposal_batches WHERE id=?').get(r.batch).tg_sent, 0, 'queued for Telegram');
  const it1 = b.items.find((x) => x.target_id === t1.id);
  assert.equal(it1.kind, 'task_reopen'); assert.equal(it1.approve_label, '↩ לפתוח מחדש'); assert.equal(it1.status, 'open');
  assert.deepEqual(proposals.approveBatch(r.batch), [], 'approve-all never reopens');
  // one tap reopens: the assistant's closing is undone (his next run reads THE OWNER UNDID YOUR ACTION), the correction is recorded
  const res = proposals.decide(it1.id, 'approve');
  assert.equal(res.status, 'applied'); assert.equal(res.result, 'נפתחה מחדש');
  assert.equal(store.getTask(t1.id).status_closed, 0);
  assert.ok(db.prepare("SELECT 1 FROM events WHERE entity='undo' AND json_extract(meta,'$.entity_id')=? AND json_extract(meta,'$.field')='status'").get(t1.id), 'an undo marker for the assistant');
  assert.ok(db.prepare('SELECT reopened_at FROM closure_auto WHERE task_id=?').get(t1.id).reopened_at);
  assert.ok(db.prepare("SELECT 1 FROM feedback WHERE item_type='closure' AND item_id=? AND verdict='down'").get(t1.id), 'feedback for the curator');
  assert.equal(closure.quality(30).auto_reopened, 1);
  // the next report starts where this one ended: nothing new, no card
  assert.deepEqual(closure.report({ proposals }), { sent: 0 });
  assert.equal(db.prepare("SELECT COUNT(*) n FROM proposal_batches WHERE kind='closed'").get().n, 1);
});

test('manual closings: noticed (owner and chat runs), not noticed (import runs and the sweep card), explained with the mail and the reason, summarised for Settings', async () => {
  const { db, store, closure, mk, mail, owner, a } = setup();
  assert.equal(closure.noticeClosings(), 0, 'the first call only sets the cursor: history is not processed');
  const t1 = mk('לשלוח לדנה את דגמי השיש לבחירה'), t2 = mk('משימה אחרת לגמרי על גג'), t3 = mk('עוד משימה על מעלית');
  const e = mail({ subject: 'דגמי השיש', direction: 'sent', from: 'owner@firm.example', date: iso(1), body: 'הי דנה, שלחתי לך עכשיו את דגמי השיש שבחרתי לדירות.', parts: toParts([['to', 'דנה לוי', 'dana@firm.example']]) });
  store.updateTask(owner, t1.id, { status: 'הושלם' }); // by hand
  const runImport = db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'import')").run(new Date().toISOString()).lastInsertRowid;
  store.updateTask(a, t2.id, { status: 'הושלם' }); // the assistant outside a chat run
  void runImport;
  const runChat = db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'chat')").run(new Date().toISOString()).lastInsertRowid;
  db.prepare("UPDATE events SET run_id=? WHERE entity='task' AND entity_id=? AND field='status' AND actor_id=?").run(runChat, t2.id, a); // ... now as if it was at the owner's word in the chat
  assert.equal(closure.noticeClosings(), 2);
  const t3run = db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'import')").run(new Date().toISOString()).lastInsertRowid;
  store.updateTask(a, t3.id, { status: 'הושלם' }); db.prepare("UPDATE events SET run_id=? WHERE entity='task' AND entity_id=? AND field='status'").run(t3run, t3.id);
  assert.equal(closure.noticeClosings(), 0, 'an import run closing a task is not a manual closing');
  const rows = db.prepare('SELECT task_id, via, state FROM closure_misses ORDER BY id').all();
  assert.deepEqual(rows.map((r) => [r.task_id, r.via, r.state]), [[t1.id, 'owner', 'pending'], [t2.id, 'chat', 'pending']]);
  // explained: the judge finds the mail; the task was never in front of the assistant: it is a miss, with the reason
  const ask = async () => JSON.stringify([{ mail: e.id, shows_done: 'yes', confidence: 0.9, quote: 'שלחתי לך עכשיו את דגמי השיש שבחרתי לדירות' }]);
  assert.equal(await closure.explainMisses({ ask, limit: 5 }), 2);
  const m1 = db.prepare('SELECT * FROM closure_misses WHERE task_id=?').get(t1.id);
  assert.equal(m1.email_id, e.id);
  assert.ok(['missed', 'caught'].includes(m1.state), m1.state);
  assert.ok(['required_now', 'not_required', 'not_candidate'].includes(m1.reason), m1.reason);
  assert.match(m1.quote, /שלחתי לך עכשיו/);
  // a made-up quote is not evidence
  const t4 = mk('משימה רביעית על צבע'); store.updateTask(owner, t4.id, { status: 'הושלם' }); closure.noticeClosings();
  await closure.explainMisses({ ask: async () => JSON.stringify([{ mail: e.id, shows_done: 'yes', confidence: 0.95, quote: 'משפט שלא קיים בכלל במייל הזה' }]) });
  assert.equal(db.prepare('SELECT state FROM closure_misses WHERE task_id=?').get(t4.id).state, 'none');
  // a decision that the assistant made for this very mail: "required but decided no_change"
  const t5 = mk('משימה חמישית על דגמי שיש'); store.updateTask(owner, t5.id, { status: 'הושלם' }); closure.noticeClosings();
  db.prepare("INSERT INTO decisions (run_id, task_id, action, reason, email_id, created_at) VALUES (?,?,?,?,?,?)").run(runChat, t5.id, 'no_change', 'לא קשור', e.id, new Date().toISOString());
  await closure.explainMisses({ ask });
  assert.equal(db.prepare('SELECT reason FROM closure_misses WHERE task_id=?').get(t5.id).reason, 'decided_no_change');
  const q = closure.quality(30);
  assert.equal(q.closings, 4);
  assert.ok(q.with_evidence >= 2 && q.missed >= 1);
  assert.ok(Array.isArray(q.by_reason) && q.by_reason.every((r) => r.label));
  assert.equal(typeof q.recall, 'number');
});

test('the closure check job has its own model route and counts as background work in the usage layer', () => {
  const models = require('../lib/agents/models');
  assert.ok(models.JOBS.closure);
  assert.equal(models.resolve({ adapter: 'claude-code', job: 'closure', env: {} }).model, 'haiku');
  assert.ok(require('../lib/usage').BACKGROUND.has('closure'));
});
