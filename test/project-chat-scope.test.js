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
