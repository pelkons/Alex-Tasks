'use strict';
// The assistant has no mailbox of its own: old config and env keys are ignored, and every alert still reaches the owner without email.
process.env.MESIMOT_SEMANTIC = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
const { open } = require('../lib/db');
const { createStore } = require('../lib/store');
const { createChat } = require('../lib/chat');
const { createNotify } = require('../lib/notify');
const { createWatchdog } = require('../lib/watchdog');

test('an old config file with inbox, digest_to and allowlist still loads; those keys are ignored', () => {
  const f = path.join(fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-cfg-')), 'c.json');
  fs.writeFileSync(f, JSON.stringify({ inbox: 'assistant@old.example', digest_to: 'o@example.com', allowlist: ['o@example.com'], owner: { name_he: 'ד', name_en: 'D', emails: ['o@example.com'] } }));
  const c = require('../lib/config').load(f);
  assert.equal(c.owner.work_email, 'o@example.com');
  for (const k of ['inbox', 'digest_to', 'allowlist']) assert.equal(k in c, false, k);
});

test('queued notifications reach the owner as a chat message, held back in quiet hours', async () => {
  const db = open(':memory:'); const store = createStore(db); const chat = createChat(db, store, null);
  const notify = createNotify(db, store, { post: async (text) => { chat.sendChat(store.assistantId(), { text }, { main: true }); } });
  notify.enqueue({ title: 'אזהרת מערכת', body: 'הדיסק מלא', urgency: 'urgent' });
  assert.equal(await notify.flush(new Date('2026-11-25T23:30:00+02:00')), 0, 'quiet hours');
  assert.equal(await notify.flush(new Date('2026-11-26T09:00:00+02:00')), 1);
  const m = db.prepare("SELECT text, author FROM chat_messages ORDER BY id DESC LIMIT 1").get();
  assert.equal(m.author, 'claude'); assert.match(m.text, /הדיסק מלא/);
  assert.equal(db.prepare('SELECT COUNT(*) c FROM notifications WHERE sent_at IS NULL').get().c, 0);
});

test('a watchdog alert that Telegram cannot carry goes to the owner chat on the site', async () => {
  const db = open(':memory:'); const store = createStore(db);
  const wd = createWatchdog(db, store, { systemctl: () => ({ code: 0, stdout: 'active' }), fetch: async () => ({ status: 200 }), localUrl: 'http://x', publicUrl: '', token: 'T', push: null, sendTelegram: async () => { throw new Error('down'); } });
  await wd.tell('⚠️ בדיקה');
  assert.match(db.prepare("SELECT text FROM chat_messages ORDER BY id DESC LIMIT 1").get().text, /בדיקה/);
});

test('rows of the retired mailbox checks are removed from the health card and the watchdog state', async () => {
  const db = open(':memory:'); const store = createStore(db);
  for (const id of ['mail:login', 'mail:poll', 'svc:proton-bridge']) db.prepare("INSERT INTO health (check_id, label, status, message, at, since, critical) VALUES (?, 'x', 'red', 'old', ?, ?, 0)").run(id, new Date().toISOString(), new Date().toISOString());
  db.prepare("INSERT INTO watchdog_state (service, failing_since, restarts, detail) VALUES ('proton-bridge', ?, 1, 'x')").run(new Date().toISOString());
  const h = require('../lib/health').createHealth(db, store, { localUrl: 'http://x', password: 'pw', apiToken: 't', chrome: 'x', fetch: async () => ({ ok: true, status: 200, json: async () => ({}) }), tell: async () => {}, smoke: async () => ({ ok: true, problems: [], facts: {} }), systemctl: () => ({ code: 0, stdout: 'active' }) });
  await h.run();
  assert.equal(db.prepare("SELECT COUNT(*) c FROM health WHERE check_id LIKE 'mail:%' OR check_id='svc:proton-bridge'").get().c, 0);
  const wd = createWatchdog(db, store, { systemctl: () => ({ code: 0, stdout: 'active' }), fetch: async () => ({ status: 200 }), localUrl: 'http://x', publicUrl: '', token: '', push: null });
  await wd.run();
  assert.equal(db.prepare("SELECT COUNT(*) c FROM watchdog_state WHERE service='proton-bridge'").get().c, 0);
});
