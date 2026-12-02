'use strict';
// THE HOME DASHBOARD (lib/dashboard.js, GET /api/dashboard): numbers, projects by load, what happened, today. Fictional data only.
process.env.MESIMOT_SEMANTIC = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const { createStore, todayIL } = require('../lib/store');
const { build } = require('../lib/server');
const attachOwner = require('./helpers/owner');

test('dashboard: numbers, projects by load, feed and today', async () => {
  const db = open(':memory:'); const store = createStore(db);
  const app = attachOwner(build({ db, token: 'tok', loginDelayMs: 0 }), db);
  const me = store.ownerId();
  const a = store.createProject(me, { name: 'מגדל הדוגמה' }); const b = store.createProject(me, { name: 'בית הניסוי' });
  const today = todayIL(); const old = new Date(Date.now() - 9 * 86400000).toISOString();
  const t1 = store.createTask(me, { title: 'לבדוק תוכנית קומה', project: a.id, due: today });
  const t2 = store.createTask(me, { title: 'משימה באיחור', project: a.id, due: '2020-01-01' });
  const t3 = store.createTask(me, { title: 'לחכות לתשובת היועץ', project: b.id });
  const st = (n) => db.prepare('SELECT id FROM statuses WHERE name_he=?').get(n).id;
  db.prepare('UPDATE tasks SET status_id=?, created_at=? WHERE id=?').run(st('ממתין'), old, t3.id);
  const t4 = store.createTask(me, { title: 'משימה שנסגרה', project: b.id });
  store.updateTask(me, t4.id, { status: st('הושלם') });
  db.prepare('INSERT INTO calendar_items (title, start, end, all_day, created_at) VALUES (?,?,?,0,?)').run('ישיבת תיאום', new Date().toISOString(), new Date(Date.now() + 3600000).toISOString(), new Date().toISOString());
  const tomorrow = new Date(Date.parse(today + 'T12:00:00Z') + 86400000).toISOString().slice(0, 10);
  db.prepare('INSERT INTO calendar_items (title, start, end, all_day, created_at) VALUES (?,?,?,0,?)').run('סיור באתר', tomorrow + 'T07:00:00.000Z', tomorrow + 'T08:00:00.000Z', new Date().toISOString());

  const r = await app.inject({ method: 'GET', url: '/api/dashboard', headers: await app.ownerH() });
  assert.equal(r.statusCode, 200, r.body); const d = r.json();
  assert.equal(d.today, today);
  assert.equal(d.numbers.open, 3); assert.equal(d.numbers.overdue, 1); assert.equal(d.numbers.closed_week, 1);
  assert.equal(d.numbers.trend.length, 7); assert.equal(d.numbers.trend[6].day, today);
  assert.deepEqual(d.projects.map((p) => [p.name_he, p.open, p.overdue]), [['מגדל הדוגמה', 2, 1], ['בית הניסוי', 1, 0]], 'by load, the busiest first');
  assert.ok(d.feed.some((f) => f.kind === 'close' && f.task_id === t4.id), 'the closure is in the feed');
  assert.ok(d.feed.some((f) => f.kind === 'create' && f.task_id === t1.id));
  assert.deepEqual(d.today_items.due.map((t) => t.id), [t1.id]);
  assert.equal(d.today_items.meetings.length, 1);
  assert.deepEqual(d.today_items.waiting.map((t) => t.id), [t3.id]); assert.ok(d.today_items.waiting[0].days >= 8);
  assert.equal(d.mode, 'auto'); assert.ok(t2.id);
  // the tiles' lists (each tile switches the home list to one of these)
  assert.equal(d.numbers.waiting, 1);
  assert.deepEqual(d.lists.overdue.map((t) => t.id), [t2.id]); assert.ok(d.lists.overdue[0].days > 300, 'days late');
  assert.deepEqual(d.lists.waiting.map((t) => t.id), [t3.id]); assert.ok(d.lists.waiting[0].days >= 8, 'days waiting');
  assert.deepEqual(d.lists.fresh.map((t) => t.id).sort(), [t1.id, t2.id, t4.id].sort(), 'created today (t3 is back-dated)');
  assert.deepEqual(d.lists.closed.map((t) => t.id), [t4.id]); assert.ok(d.lists.closed[0].closed_at);
  assert.ok(Array.isArray(d.lists.proposals));
  // the trend: open tasks at the end of each day, today last
  const last = d.open_trend[d.open_trend.length - 1];
  assert.ok(d.open_trend.length >= 1 && d.open_trend.length <= 14);
  assert.equal(last.day, today); assert.equal(last.open, 3); assert.equal(last.closed, 1);
  // tomorrow's first meetings (shown when today's are over)
  assert.deepEqual(d.today_items.tomorrow.map((m) => m.title), ['סיור באתר']);
});

test('the SPA serves /tasks (the task list) with the dashboard partial included', async () => {
  const db = open(':memory:');
  const app = attachOwner(build({ db, token: 'tok', loginDelayMs: 0 }), db);
  const r = await app.inject({ method: 'GET', url: '/tasks', headers: await app.ownerH() }); assert.equal(r.statusCode, 200); assert.match(r.body, /data-test="dash"/);
});

test('a project page carries its numbers and events; the owner sets the projects order', async () => {
  const db = open(':memory:'); const store = createStore(db);
  const app = attachOwner(build({ db, token: 'tok', loginDelayMs: 0 }), db); const h = await app.ownerH();
  const me = store.ownerId();
  const a = store.createProject(me, { name: 'מגדל הדוגמה' }); const b = store.createProject(me, { name: 'בית הניסוי' });
  const t = store.createTask(me, { title: 'משימה בפרויקט', project: a.id, due: '2020-01-01' }); store.createTask(me, { title: 'משימה אחרת', project: b.id });
  const pg = (await app.inject({ method: 'GET', url: `/api/projects/${a.id}/page`, headers: h })).json();
  assert.equal(pg.dash.numbers.open, 1); assert.equal(pg.dash.numbers.overdue, 1);
  assert.deepEqual(pg.dash.feed.map((f) => f.task_id), [t.id], 'only this project\'s events');
  assert.equal((await app.inject({ method: 'PUT', url: '/api/projects/order', headers: { authorization: 'Bearer tok' }, payload: { ids: [b.id, a.id] } })).statusCode, 403, 'not the assistant');
  const r = await app.inject({ method: 'PUT', url: '/api/projects/order', headers: h, payload: { ids: [b.id, a.id, 'x'] } });
  assert.equal(r.statusCode, 200, r.body); assert.deepEqual(r.json().ids, [b.id, a.id]);
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/bootstrap', headers: h })).json().project_order, [b.id, a.id]);
});
