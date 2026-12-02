'use strict';
// "נסח מחדש" on a card of the "הצעות" screen: the owner's request is queued, the runner asks the model once and writes the new wording back.
const os = require('os'); const path = require('path'); const fs = require('fs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-reph-'));
process.env.MESIMOT_SEMANTIC = '0'; process.env.MESIMOT_LOCK = path.join(tmp, 'runner.lock'); process.env.MESIMOT_RUN_LOG = path.join(tmp, 'runs');
process.env.MESIMOT_AGENT_DIR = path.join(tmp, 'agent'); fs.mkdirSync(process.env.MESIMOT_AGENT_DIR, { recursive: true });
process.env.MESIMOT_CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.sh');
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const { createStore } = require('../lib/store');
const { createRunner } = require('../lib/runner');

test('rephrase: queued, answered by one model call, written into the card; a bad answer marks it failed', async () => {
  const db = open(':memory:'); const store = createStore(db); const runner = createRunner(db);
  db.prepare("INSERT INTO settings (key,value) VALUES ('task_mode','semi')").run();
  const ap = require('../lib/approvals').createApprovals({ db, store });
  const c = ap.propose('new', { data: { title: 'לבדוק משהו', description: '' } });
  ap.requestRephrase(c.id, 'תכתוב יותר ברור: הזמנת בדיקת בטון לקומה 4');
  process.env.FAKE_CLAUDE_REPLY = '{"title": "להזמין בדיקת בטון לקומה 4", "description": "לתאם עם המעבדה"}';
  const r = await runner.rephraseOnce(); assert.equal(r.error, null);
  const v = ap.view(c.id); assert.equal(v.fields.title, 'להזמין בדיקת בטון לקומה 4'); assert.equal(v.fields.description, 'לתאם עם המעבדה'); assert.equal(v.rephrase.state, 'done');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM claude_runs').get().n, 0, 'no run row (the task gate reads the open run)');
  ap.requestRephrase(c.id, 'עוד');
  process.env.FAKE_CLAUDE_REPLY = 'אני לא יודע';
  await runner.rephraseOnce(); assert.equal(ap.view(c.id).rephrase.state, 'failed'); assert.equal(ap.view(c.id).fields.title, 'להזמין בדיקת בטון לקומה 4');
  assert.equal(await runner.rephraseOnce(), null, 'nothing waiting');
});
