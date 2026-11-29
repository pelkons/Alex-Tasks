'use strict';
process.env.MESIMOT_SEMANTIC = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const { createStore, parseRemindAt } = require('../lib/store');
const { createReminders, tomorrowMorning } = require('../lib/reminders');

function lib() { const db = open(':memory:'); const store = createStore(db); return { db, store, rem: createReminders({ db, store }), owner: store.ownerId(), a: store.assistantId() }; }

test('reminder time: Israel local time (also the web form), ISO; must be ahead, up to a year; "none" clears', () => {
  const at = Date.parse('2026-11-29T10:00:00Z');
  assert.equal(parseRemindAt('30/11/2026 08:00', at), '2026-11-30T06:00:00.000Z');
  assert.equal(parseRemindAt('2026-11-30 08:00', at), '2026-11-30T06:00:00.000Z');
  assert.equal(parseRemindAt('2026-11-30T06:00:00Z', at), '2026-11-30T06:00:00.000Z');
  assert.equal(parseRemindAt('none', at), null); assert.equal(parseRemindAt(null, at), null);
  assert.throws(() => parseRemindAt('30/11/2026', at), /תאריך ושעה/);
  assert.throws(() => parseRemindAt('28/11/2026 08:00', at), /כבר עבר/);
  assert.throws(() => parseRemindAt('30/11/2028 08:00', at), /עד שנה/);
  assert.equal(tomorrowMorning(at), '2026-11-30 08:00');
});

test('setting a reminder is stored on the task, logged, and starts no assistant run', () => {
  const L = lib(); const t = L.store.createTask(L.owner, { title: 'לבדוק את השיש' });
  const when = new Date(Date.now() + 3600000).toISOString();
  const r = L.store.updateTask(L.owner, t.id, { remind_at: when });
  assert.equal(r.remind_at, when);
  const ev = L.db.prepare("SELECT * FROM events WHERE entity='task' AND entity_id=? AND field='remind_at'").get(t.id);
  assert.ok(ev, 'logged'); assert.ok(ev.processed_at, 'no assistant run for a reminder');
  assert.equal(L.store.updateTask(L.owner, t.id, { remind: 'none' }).remind_at, null, 'cleared');
});

test('when the time comes: ONE message about the task (kind reminder, linked to it), the reminder is cleared; a closed task is cleared silently', () => {
  const L = lib();
  const t = L.store.createTask(L.owner, { title: 'לשלוח תוכניות' });
  const c = L.store.createTask(L.owner, { title: 'כבר נסגרה' });
  const soon = new Date(Date.now() + 60000).toISOString();
  L.store.updateTask(L.owner, t.id, { remind_at: soon }); L.store.updateTask(L.owner, c.id, { remind_at: soon });
  L.store.updateTask(L.owner, c.id, { status: 'הושלם' });
  assert.deepEqual(L.rem.tick(), { sent: 0, cleared: 0 }, 'not yet');
  const later = Date.now() + 120000;
  assert.deepEqual(L.rem.tick(later), { sent: 1, cleared: 1 });
  const m = L.db.prepare("SELECT * FROM chat_messages WHERE kind='reminder'").all();
  assert.equal(m.length, 1); assert.equal(m[0].text, `⏰ תזכורת: #${t.id} לשלוח תוכניות`); assert.deepEqual(JSON.parse(m[0].task_ids), [t.id]); assert.equal(m[0].tg_sent, 0, 'goes to Telegram');
  assert.equal(L.store.getTask(t.id).remind_at, null); assert.equal(L.store.getTask(c.id).remind_at, null);
  assert.deepEqual(L.rem.tick(later), { sent: 0, cleared: 0 }, 'never twice');
});
