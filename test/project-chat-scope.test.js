'use strict';
process.env.MESIMOT_SEMANTIC = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const auth = require('../lib/auth');
const { build } = require('../lib/server');
const { createStore } = require('../lib/store');

const TOKEN = 'test-token-scope';
const PW = 'correct horse battery';

test('project chat: the assistant\'s search and ask stay inside the pinned project; project=all and the owner\'s own search are not narrowed', async () => {
  const db = open(':memory:');
  auth.setPassword(db, PW); auth.resetFailures();
  const app = build({ db, token: TOKEN, loginDelayMs: 0 }); require('./helpers/owner')(app, db, PW);
  const bearer = { authorization: `Bearer ${TOKEN}` };
  const store = createStore(db); const owner = store.ownerId();
  const a = store.createProject(owner, { name: 'מגדל צפון' }), b = store.createProject(owner, { name: 'מגדל דרום' });
  store.createTask(owner, { title: 'פגישה עם עורך הדין זלמנוביץ בצפון', project: a.id });
  store.createTask(owner, { title: 'מסמכים לעורך הדין זלמנוביץ בדרום', project: b.id });
  const projectsOf = (r) => new Set(JSON.parse(r.body).results.map((x) => x.project_id));

  let r = await app.inject({ method: 'GET', url: '/api/search?q=' + encodeURIComponent('זלמנוביץ'), headers: bearer });
  assert.deepEqual([...projectsOf(r)].sort(), [a.id, b.id].sort(), 'no pinned run: everything');

  db.prepare("INSERT INTO claude_runs (started_at, trigger, pinned_ref) VALUES (?, 'chat', ?)").run(new Date().toISOString(), 'project:' + a.id);
  r = await app.inject({ method: 'GET', url: '/api/search?q=' + encodeURIComponent('זלמנוביץ'), headers: bearer });
  assert.deepEqual([...projectsOf(r)], [a.id], 'pinned to project A: only A');
  assert.match(JSON.parse(r.body).scope_note, /only project/);
  r = await app.inject({ method: 'GET', url: '/api/search?project=all&q=' + encodeURIComponent('זלמנוביץ'), headers: bearer });
  assert.equal(projectsOf(r).size, 2, 'project=all: everywhere');
  r = await app.inject({ method: 'GET', url: '/api/ask?q=' + encodeURIComponent('מי עורך הדין זלמנוביץ'), headers: bearer });
  const ask = JSON.parse(r.body);
  assert.ok(ask.results.length && ask.results.every((x) => x.project_id === a.id || !x.project_id), 'ask: no results from project B');
  assert.match(ask.scope_note, /only project/);

  // the owner's own search on the site is never narrowed by a running chat
  const lr = await app.inject({ method: 'POST', url: '/api/login', payload: { password: PW } });
  const c = lr.cookies.find((x) => x.name === 'mesimot_session');
  r = await app.inject({ method: 'GET', url: '/api/search?q=' + encodeURIComponent('זלמנוביץ'), headers: { cookie: `mesimot_session=${c.value}`, 'x-mesimot': '1' } });
  assert.equal(projectsOf(r).size, 2);
});

test('project chat: a reply that names another project or its tasks is refused (twice), then those sentences are dropped; allowed when the owner named that project', async () => {
  const db = open(':memory:');
  auth.setPassword(db, PW); auth.resetFailures();
  const app = build({ db, token: TOKEN, loginDelayMs: 0 }); require('./helpers/owner')(app, db, PW);
  const bearer = { authorization: `Bearer ${TOKEN}` };
  const store = createStore(db); const owner = store.ownerId();
  const a = store.createProject(owner, { name: 'מגדל צפון' }), b = store.createProject(owner, { name: 'שכונת הדוגמה', aliases: ['הדוגמה'] });
  const ta = store.createTask(owner, { title: 'תוכניות לביצוע', project: a.id }), tb = store.createTask(owner, { title: 'תוכניות בדוגמה', project: b.id });
  const ask = (text) => {
    const run = db.prepare("INSERT INTO claude_runs (started_at, trigger, pinned_ref) VALUES (?, 'chat', ?)").run(new Date().toISOString(), 'project:' + a.id).lastInsertRowid;
    const m = db.prepare("INSERT INTO chat_messages (author, channel, text, file_ids, task_ids, created_at, tg_sent, scope, scope_ref) VALUES ('owner','web',?,'[]','[]',?,1,'entity',?)").run(text, new Date().toISOString(), 'project:' + a.id).lastInsertRowid;
    db.prepare('INSERT INTO run_messages (run_id, msg_id) VALUES (?, ?)').run(run, m);
    return run;
  };
  const send = (text) => app.inject({ method: 'POST', url: '/api/chat', headers: bearer, payload: { text } });
  const reply = `משימה ${ta.id} פתוחה. בהדוגמה יש גם משימה ${tb.id}.`;
  const run = ask('תבדוק את התוכניות לביצוע');
  let r = await send(reply);
  assert.equal(r.statusCode, 400); assert.match(JSON.parse(r.body).error, /הדוגמה/); assert.match(JSON.parse(r.body).error, new RegExp(`משימה ${tb.id}`));
  assert.equal((await send(reply)).statusCode, 400, 'second refusal');
  r = await send(reply);
  assert.equal(r.statusCode, 201, 'third time: posted without the offending sentence');
  assert.equal(JSON.parse(r.body).text, `משימה ${ta.id} פתוחה.`);
  db.prepare('UPDATE claude_runs SET finished_at=? WHERE id=?').run(new Date().toISOString(), run);
  ask('ומה בשכונת הדוגמה?');
  assert.equal((await send(reply)).statusCode, 201, 'the owner named the other project');
});
