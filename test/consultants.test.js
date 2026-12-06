'use strict';
// THE CONSULTANTS LIST "רשימת יועצים" (lib/consultants.js): one table per project that the owner and the assistant keep together. Fictional names only.
process.env.MESIMOT_SEMANTIC = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path');
process.env.MESIMOT_FILES = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-files-'));
const { open } = require('../lib/db');
const { createStore } = require('../lib/store');
const { build } = require('../lib/server');

function setup() {
  const db = open(':memory:'); const store = createStore(db);
  const app = build({ db, token: 'tok', loginDelayMs: 0 }); require('./helpers/owner')(app, db);
  const run = (trigger) => Number(db.prepare('INSERT INTO claude_runs (started_at, trigger) VALUES (?,?)').run(new Date().toISOString(), trigger).lastInsertRowid);
  const agent = (runId) => ({ authorization: 'Bearer tok', 'x-mesimot-agent': '1', 'x-mesimot-run': String(runId) });
  const call = (method, url, headers, payload) => app.inject({ method, url, headers, payload });
  const p = store.createProject(store.ownerId(), { name: 'מגדל הדוגמה' });
  return { db, store, app, run, agent, call, p };
}

test('the owner and the assistant keep the list together: his cells are final (the assistant suggests, he answers), a known one fills its row, only he deletes; every name is a person', async () => {
  const { db, app, run, agent, call, p } = setup();
  const owner = await app.ownerH();
  const url = `/api/projects/${p.id}/consultants`;
  assert.deepEqual((await call('GET', url, owner)).json().rows, []);
  // the assistant from the mail: a new row, and a new contact with the details
  const mail = run('import');
  let x = await call('POST', url, agent(mail), { role: 'קונסטרוקטור', name: 'דן דוגמה', company: 'דוגמה הנדסה', phone: '050-1234567', email: 'Dan@Example.test', source: 'email:7' });
  assert.equal(x.statusCode, 201, x.body); const r1 = x.json();
  assert.ok(r1.person_id); assert.deepEqual(r1.owner_fields, []); assert.equal(r1.source, 'email:7');
  const person = db.prepare('SELECT * FROM people WHERE id=?').get(r1.person_id);
  assert.equal(person.name_he, 'דן דוגמה'); assert.equal(person.company, 'דוגמה הנדסה'); assert.equal(person.role_text, 'קונסטרוקטור');
  assert.deepEqual(JSON.parse(person.emails), ['dan@example.test']); assert.equal(JSON.parse(person.phones).length, 1);
  // the same one again (by email): no new row, only the empty cells are filled
  x = await call('POST', url, agent(mail), { role: 'מהנדס', name: 'דן', email: 'dan@example.test', notes: 'גם פיקוח' });
  assert.equal(x.json().merged, true); assert.equal(x.json().id, r1.id); assert.equal(x.json().role, 'קונסטרוקטור', 'a filled cell is not replaced by a repeated add'); assert.equal(x.json().notes, 'גם פיקוח');
  // the owner corrects the phone on the page: the cell is his now; the person's card gets the number
  x = await call('PATCH', `/api/consultants/${r1.id}`, owner, { phone: '052-7654321' });
  assert.equal(x.statusCode, 200, x.body); assert.deepEqual(x.json().owner_fields, ['phone']);
  assert.ok(JSON.parse(db.prepare('SELECT phones FROM people WHERE id=?').get(r1.person_id).phones).some((ph) => ph.replace(/\D/g, '').endsWith('527654321')));
  // the assistant may not overwrite his cell: its value becomes a suggestion; other cells it may change
  x = await call('PATCH', `/api/consultants/${r1.id}`, agent(mail), { phone: '050-1234567', company: 'דוגמה הנדסה בע"מ', source: 'email:9' });
  assert.equal(x.json().phone, '052-7654321'); assert.deepEqual(x.json().suggested, ['טלפון']); assert.equal(x.json().company, 'דוגמה הנדסה בע"מ');
  assert.equal(x.json().suggest.phone.value, '050-1234567'); assert.equal(x.json().suggest.phone.source, 'email:9');
  // only the owner on the page answers; no: never suggested again
  assert.equal((await call('POST', `/api/consultants/${r1.id}/answer`, agent(run('chat')), { col: 'phone', yes: false })).statusCode, 403);
  x = await call('POST', `/api/consultants/${r1.id}/answer`, owner, { col: 'phone', yes: false });
  assert.equal(x.statusCode, 200, x.body); assert.deepEqual(x.json().suggest, {}); assert.equal(x.json().phone, '052-7654321');
  x = await call('PATCH', `/api/consultants/${r1.id}`, agent(mail), { phone: '050-1234567' });
  assert.deepEqual(x.json().suggest, {}, 'a rejected value is not suggested again');
  // another one, accepted: the value is his now (still his cell)
  x = await call('PATCH', `/api/consultants/${r1.id}`, agent(mail), { phone: '054-1111111' });
  assert.equal(x.json().suggest.phone.value, '054-1111111');
  x = await call('POST', `/api/consultants/${r1.id}/answer`, owner, { col: 'phone', yes: true });
  assert.equal(x.json().phone, '054-1111111'); assert.deepEqual(x.json().owner_fields, ['phone']); assert.deepEqual(x.json().suggest, {});
  assert.equal((await call('POST', `/api/consultants/${r1.id}/answer`, owner, { col: 'phone', yes: true })).statusCode, 404, 'nothing left to answer');
  // his own edit of the cell answers a pending suggestion
  await call('PATCH', `/api/consultants/${r1.id}`, agent(mail), { phone: '053-2222222' });
  x = await call('PATCH', `/api/consultants/${r1.id}`, owner, { phone: '054-1111111' });
  assert.deepEqual(x.json().suggest, {});
  // the owner adds a row of his own, with an existing person: linked, not duplicated
  x = await call('POST', url, owner, { role: 'אדריכל', name: 'דן דוגמה' });
  assert.equal(x.statusCode, 201); assert.equal(x.json().person_id, r1.person_id, 'the same name is the same person');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM people WHERE name_he='דן דוגמה'").get().n, 1);
  // rows the assistant adds in a chat run ("fill the list") are the assistant's, not his
  x = await call('POST', url, agent(run('chat')), { role: 'מודד', name: 'גל מדידות' });
  assert.equal(x.statusCode, 201); assert.deepEqual(x.json().owner_fields, []);
  // an empty row is the owner's start of a row on the page; the assistant's is refused
  assert.equal((await call('POST', url, owner, {})).statusCode, 201);
  assert.equal((await call('POST', url, agent(mail), {})).statusCode, 400);
  // delete: never the assistant (not even in the chat); only the owner on the page
  assert.equal((await call('DELETE', `/api/consultants/${r1.id}`, agent(mail))).statusCode, 400);
  assert.equal((await call('DELETE', `/api/consultants/${r1.id}`, agent(run('chat')))).statusCode, 400);
  assert.equal((await call('DELETE', `/api/consultants/${r1.id}`, owner)).statusCode, 200);
  const rows = (await call('GET', url, owner)).json().rows;
  assert.deepEqual(rows.map((r) => r.role), ['אדריכל', 'מודד', '']);
  assert.equal((await call('GET', `/api/projects/${p.id}/page`, owner)).json().consultants_count, 3);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM events WHERE entity='consultant' AND processed_at IS NULL").get().n, 0, 'a log only: no run is woken');
  // "who is the architect?": the list answers first
  const who = (await call('GET', `/api/projects/${p.id}/people?role=${encodeURIComponent('אדריכל')}`, owner)).json();
  assert.equal(who.found[0].who, 'דן דוגמה'); assert.match(who.found[0].source, /^consultants:\d+$/);
});
