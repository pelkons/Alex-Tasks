'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { open } = require('../lib/db');
const { build } = require('../lib/server');
const auth = require('../lib/auth');

test('a chat message goes to the developer from the ⋯ menu: owner writes from the site, the token reads and closes', async () => {
  const db = open(':memory:');
  auth.setPassword(db, 'correct horse battery'); auth.resetFailures();
  const app = build({ db, token: 't', loginDelayMs: 0 });
  const r0 = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'correct horse battery' } });
  const web = { cookie: `mesimot_session=${r0.cookies[0].value}`, 'x-mesimot': '1' };
  const bearer = { authorization: 'Bearer t' };
  const ins = (a, t) => db.prepare("INSERT INTO chat_messages (author, channel, text, file_ids, task_ids, created_at, tg_sent) VALUES (?, 'web', ?, '[]', '[]', ?, 1)").run(a, t, new Date().toISOString()).lastInsertRowid;
  ins('owner', 'מה עם החוזה?'); const m = ins('claude', 'תשובה שגויה');
  let r = await app.inject({ method: 'POST', url: '/api/dev-reports', headers: web, payload: { message_id: m, note: 'הוא לא מצא את המייל', page: '/task/3' } });
  assert.equal(r.statusCode, 200, r.body);
  assert.equal((await app.inject({ method: 'POST', url: '/api/dev-reports', headers: bearer, payload: { message_id: m } })).statusCode, 403, 'the assistant token cannot file reports');
  const list = (await app.inject({ method: 'GET', url: '/api/dev-reports', headers: bearer })).json();
  assert.equal(list.length, 1); assert.equal(list[0].note, 'הוא לא מצא את המייל'); assert.equal(list[0].snapshot.message.text, 'תשובה שגויה');
  assert.equal(list[0].snapshot.before[0].text, 'מה עם החוזה?');
  assert.equal((await app.inject({ method: 'POST', url: `/api/dev-reports/${list[0].id}/done`, headers: web, payload: {} })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: `/api/dev-reports/${list[0].id}/done`, headers: bearer, payload: { note: 'תוקן' } })).json().done, true);
  assert.equal((await app.inject({ method: 'GET', url: '/api/dev-reports', headers: bearer })).json().length, 0);
  assert.equal((await app.inject({ method: 'POST', url: '/api/dev-reports', headers: web, payload: { message_id: 99999 } })).statusCode, 404);
});
