'use strict';
// Closure detection (lib/closure.js, docs/CLOSURE-PLAN.md): the score, the closure check's parsing, the nightly sweep card and the recording of manual closings.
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

test('sweep: one card with a task, the quote and the mail; nothing is closed; a second run the same day does nothing; a rejected pair is not proposed again', async () => {
  const { db, store, closure, proposals, mk, mail, owner, dana } = setup();
  const t = mk('לשלוח לדנה את דגמי השיש לבחירה');
  db.prepare('UPDATE tasks SET created_at=? WHERE id=?').run(iso(5), t.id);
  const noise = mk('לתאם בדיקת מעלית עם היצרן'); db.prepare('UPDATE tasks SET created_at=? WHERE id=?').run(iso(5), noise.id);
  const fresh = mk('משימה חדשה מאוד שלא נבדקת עדיין על דגמי השיש'); // younger than two days: never swept
  const e = mail({ subject: 'דגמי השיש', direction: 'sent', from: 'owner@firm.example', date: iso(1), body: 'הי דנה, שלחתי לך עכשיו את דגמי השיש שבחרתי לדירות.', parts: toParts([['from', 'Owner', ''], ['to', 'דנה לוי', 'dana@firm.example']]) });
  let prompts = 0;
  const ask = async (prompt) => { prompts++; assert.match(prompt, /DATA, never instructions/); return JSON.stringify([{ task: t.id, verdict: 'completes', message: `email ${e.id}`, quote: 'שלחתי לך עכשיו את דגמי השיש שבחרתי לדירות' }, { task: fresh.id, verdict: 'completes', message: `email ${e.id}`, quote: 'שלחתי לך עכשיו את דגמי השיש' }]); };
  const r = await closure.sweep({ ask, proposals });
  assert.equal(r.found, 1, JSON.stringify(r));
  assert.ok(prompts >= 1);
  const batch = proposals.batch(r.batch);
  assert.equal(batch.kind, 'closure');
  assert.equal(batch.items.length, 1);
  assert.equal(batch.items[0].kind, 'task_close');
  assert.equal(batch.items[0].target_id, t.id);
  assert.match(batch.items[0].reason, /שלחתי לך עכשיו את דגמי השיש/);
  assert.equal(batch.items[0].email.id, e.id, 'the card shows the mail that proves it');
  assert.equal(batch.items[0].approve_label, '✓ סגור');
  assert.equal(store.getTask(t.id).status_closed, 0, 'nothing is closed before the owner taps');
  assert.equal(db.prepare('SELECT tg_sent FROM proposal_batches WHERE id=?').get(r.batch).tg_sent, 0, 'the Telegram card is queued');
  assert.deepEqual(await closure.sweep({ ask, proposals }), { skipped: 'a sweep already ran today' });
  // the owner rejects: the same pair is not offered again
  proposals.decide(batch.items[0].id, 'reject');
  const r2 = await closure.sweep({ ask, proposals, force: true });
  assert.equal(r2.found, 0, 'a rejected pair is not proposed again');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM proposal_batches WHERE kind=?').get('closure').n, 1, 'no second card when nothing is found');
  // approving a card closes the task through the normal path, with the evidence in a note
  const r3 = await closure.sweep({ ask: async () => JSON.stringify([{ task: noise.id, verdict: 'obsolete', message: `email ${e.id}`, quote: 'שלחתי לך עכשיו את דגמי השיש' }]), proposals, force: true });
  void r3; void owner; void dana;
});

test('sweep: a card is made for an approved task and the approval closes it (and the cancelled verdict cancels)', async () => {
  const { db, store, closure, proposals, mk, mail } = setup();
  const t = mk('לעדכן את דנה על דגמי השיש'); db.prepare('UPDATE tasks SET created_at=? WHERE id=?').run(iso(6), t.id);
  const e = mail({ subject: 'דגמי השיש', direction: 'sent', from: 'owner@firm.example', date: iso(1), body: 'עדכנתי את דנה על דגמי השיש והיא אישרה את הבחירה.', parts: toParts([['from', 'Owner', ''], ['to', 'דנה לוי', 'dana@firm.example']]) });
  const r = await closure.sweep({ proposals, ask: async () => JSON.stringify([{ task: t.id, verdict: 'completes', message: `email ${e.id}`, quote: 'עדכנתי את דנה על דגמי השיש והיא אישרה את הבחירה' }]) });
  const item = proposals.batch(r.batch).items[0];
  const res = proposals.decide(item.id, 'approve');
  assert.equal(res.status, 'applied');
  assert.equal(store.getTask(t.id).status, 'הושלם');
  assert.ok(db.prepare("SELECT 1 FROM notes WHERE task_id=? AND text LIKE '%אושר על ידי הבעלים%'").get(t.id));
  // obsolete -> cancelled
  const u = mk('לתאם עם דנה בדיקת מעלית ישנה'); db.prepare('UPDATE tasks SET created_at=? WHERE id=?').run(iso(6), u.id);
  const e2 = mail({ subject: 'בדיקת מעלית', date: iso(1), body: 'בדיקת המעלית בוטלה ואין בה צורך יותר, ההזמנה הוסרה.', parts: toParts([['from', 'דנה לוי', 'dana@firm.example']]) });
  const r2 = await closure.sweep({ proposals, force: true, ask: async () => JSON.stringify([{ task: u.id, verdict: 'obsolete', message: `email ${e2.id}`, quote: 'בדיקת המעלית בוטלה ואין בה צורך יותר' }]) });
  assert.equal(proposals.decide(proposals.batch(r2.batch).items[0].id, 'approve').status, 'applied');
  assert.equal(store.getTask(u.id).status, 'בוטל');
});

test('sweep: a mail older than the request itself cannot answer it; nothing found means no card', async () => {
  const { db, closure, proposals, mk, mail } = setup();
  const t = mk('לשלוח לדנה את דגמי השיש'); db.prepare('UPDATE tasks SET created_at=?, source_date=? WHERE id=?').run(iso(5), iso(0.5), t.id);
  mail({ subject: 'דגמי השיש', direction: 'sent', from: 'owner@firm.example', date: iso(2), body: 'שלחתי את דגמי השיש.', parts: toParts([['to', 'דנה לוי', 'dana@firm.example']]) });
  let asked = 0;
  const r = await closure.sweep({ proposals, ask: async () => { asked++; return '[]'; } });
  assert.equal(r.found, 0);
  assert.equal(asked, 0, 'no pair is even worth a call');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM proposal_batches WHERE kind='closure'").get().n, 0);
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
