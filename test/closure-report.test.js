'use strict';
// The daily closure report in the runner (16:30 Jerusalem time, Sunday to Thursday, the sweep first), the hint the assistant reads when the owner reopens its closing,
// and the reopen endpoint of the site. Fictional data only; the model is the fake CLI.
const os = require('os'); const path = require('path'); const fs = require('fs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-clrep-'));
process.env.MESIMOT_SEMANTIC = '0'; process.env.MESIMOT_LOCK = path.join(tmp, 'runner.lock'); process.env.MESIMOT_RUN_LOG = path.join(tmp, 'runs');
process.env.MESIMOT_AGENT_DIR = path.join(tmp, 'agent'); fs.mkdirSync(process.env.MESIMOT_AGENT_DIR, { recursive: true });
process.env.MESIMOT_CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.sh'); process.env.FAKE_CLAUDE_REPLY = '[]';
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const { createStore } = require('../lib/store');
const { createRunner } = require('../lib/runner');
const { build } = require('../lib/server');

// 2026-12-06 is a Sunday, 2026-12-04 a Friday; Israel is UTC+2 in December
const at = (day, hhmm) => new Date(`2026-12-${day}T${hhmm}:00+02:00`);

test('the daily report: not on Friday, not before 16:15; the sweep at 16:15, the card at 16:30, once a day; nothing closed means no card', async () => {
  const db = open(':memory:'); const store = createStore(db); const a = store.assistantId();
  const runner = createRunner(db);
  db.prepare("INSERT INTO settings (key,value) VALUES ('closure_report_at','2026-01-01T00:00:00.000Z')").run();
  const p = store.createProject(store.ownerId(), { name: 'מגדל הדוגמה' });
  const t = store.createTask(a, { title: 'לאשר את חשבון הקבלן', project: p.id });
  const run = db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'email')").run(new Date().toISOString()).lastInsertRowid;
  store.updateTask(a, t.id, { status: 'הושלם' }); db.prepare('UPDATE events SET run_id=? WHERE entity=? AND entity_id=? AND actor_id=?').run(run, 'task', t.id, a);
  db.prepare("INSERT INTO decisions (run_id, task_id, action, reason, created_at) VALUES (?,?,'close','החשבון אושר במייל',?)").run(run, t.id, new Date().toISOString());
  const morning = '2026-12-06T08:00:00.000Z'; // the closing happened that morning, whatever the real time of the test run (after 16:31 it would be "later than the report")
  db.prepare('UPDATE decisions SET created_at=?').run(morning); db.prepare("UPDATE events SET created_at=? WHERE entity='task'").run(morning); db.prepare('UPDATE claude_runs SET started_at=?').run(morning);
  const cards = () => db.prepare("SELECT COUNT(*) n FROM proposal_batches WHERE kind='closed'").get().n;
  assert.equal((await runner.closureDailyOnce({ at: at('04', '16:30') })).skipped, 'not the time', 'Friday waits for Sunday');
  assert.equal((await runner.closureDailyOnce({ at: at('06', '16:00') })).skipped, 'not the time');
  const s = await runner.closureDailyOnce({ at: at('06', '16:16') });
  assert.match(s.skipped, /report at 16:30/); assert.ok(s.sweep && !s.sweep.error, JSON.stringify(s));
  assert.ok(db.prepare("SELECT 1 FROM closure_sweeps WHERE day='2026-12-06'").get(), 'the sweep ran (and claimed the day)');
  assert.equal(cards(), 0);
  const r = await runner.closureDailyOnce({ at: at('06', '16:31') });
  assert.equal(r.sent, 1, JSON.stringify(r)); assert.equal(r.sweep, null, 'the sweep already ran today');
  assert.equal(cards(), 1);
  assert.match(db.prepare('SELECT text FROM chat_messages WHERE proposal_batch=?').get(r.batch).text, new RegExp(`^סגרתי משימה אחת\\n#${t.id} לאשר את חשבון הקבלן — החשבון אושר במייל\\n.*/task/${t.id}$`));
  assert.equal((await runner.closureDailyOnce({ at: at('06', '16:45') })).skipped, 'already sent');
  // Monday: the sweep row exists for Monday, nothing new was closed: no card
  db.prepare("INSERT INTO closure_sweeps (day, found, created_at) VALUES ('2026-12-07', 0, ?)").run(new Date().toISOString());
  const m = await runner.closureDailyOnce({ at: at('07', '16:30') });
  assert.equal(m.sent, 0); assert.equal(cards(), 1);
  // quiet hours set over the afternoon: nothing
  db.prepare("INSERT INTO settings (key,value) VALUES ('quiet_start','16:00') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
  db.prepare("INSERT INTO settings (key,value) VALUES ('quiet_end','17:00') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
  assert.equal((await runner.closureDailyOnce({ at: at('08', '16:30') })).skipped, 'not the time');
});

test('the owner reopening a task the assistant closed is read by the assistant as a correction; reopening his own closing is not', () => {
  const db = open(':memory:'); const store = createStore(db); const a = store.assistantId(), owner = store.ownerId();
  const runner = createRunner(db);
  const p = store.createProject(owner, { name: 'מגדל הדוגמה' });
  const t1 = store.createTask(a, { title: 'לשלוח את דגמי השיש', project: p.id }), t2 = store.createTask(a, { title: 'משימה שהבעלים סגר', project: p.id });
  store.updateTask(a, t1.id, { status: 'הושלם' }); store.updateTask(owner, t1.id, { status: 'בטיפול' });
  store.updateTask(owner, t2.id, { status: 'הושלם' }); store.updateTask(owner, t2.id, { status: 'בטיפול' });
  const evs = db.prepare("SELECT e.*, p.name_he actor FROM events e LEFT JOIN people p ON p.id=e.actor_id WHERE e.entity='task' AND e.field='status' AND e.actor_id=? AND e.new_value='בטיפול' ORDER BY e.id").all(owner);
  const prompt = runner.buildPrompt('pulse', evs, []);
  const lines = prompt.split('\n').filter((l) => /בטיפול/.test(l));
  assert.ok(lines.some((l) => l.includes(`${t1.id}`) && /THE OWNER REOPENED A TASK YOU CLOSED/.test(l)), lines.join('\n'));
  assert.ok(!lines.some((l) => l.includes(`#${t2.id}`) && /REOPENED A TASK YOU CLOSED/.test(l)));
  assert.equal((prompt.match(/REOPENED A TASK YOU CLOSED/g) || []).length, 1);
});

test('POST /api/tasks/:id/reopen: the owner reopens in one tap (an assistant closing is undone); only the owner\'s session may', async () => {
  const db = open(':memory:'); const app = require('./helpers/owner')(build({ db, token: 't', loginDelayMs: 0 }), db);
  const store = createStore(db); const a = store.assistantId();
  const p = store.createProject(store.ownerId(), { name: 'מגדל הדוגמה' });
  const t = store.createTask(a, { title: 'לאשר את חשבון הקבלן', project: p.id });
  store.updateTask(a, t.id, { status: 'הושלם' });
  const viaToken = await app.inject({ method: 'POST', url: `/api/tasks/${t.id}/reopen`, headers: { authorization: 'Bearer t' } });
  assert.equal(viaToken.statusCode, 403, viaToken.body);
  const r = await app.inject({ method: 'POST', url: `/api/tasks/${t.id}/reopen`, headers: await app.ownerH() });
  assert.equal(r.statusCode, 200, r.body);
  const j = r.json(); assert.equal(j.reopened, true); assert.equal(j.by_alex, true); assert.equal(j.how, 'undo'); assert.equal(j.status, 'חדש');
  assert.ok(db.prepare("SELECT 1 FROM events WHERE entity='undo' AND json_extract(meta,'$.entity_id')=?").get(t.id));
  const again = (await app.inject({ method: 'POST', url: `/api/tasks/${t.id}/reopen`, headers: await app.ownerH() })).json();
  assert.equal(again.already_open, true);
});

test('mail intake stopped (Outlook closed on the connector computer): a chat run is told, so a missing mail is explained, not denied', () => {
  const db = open(':memory:'); createStore(db); const runner = createRunner(db);
  db.prepare("INSERT INTO emails (message_id, from_addr, subject, received_at, body_text) VALUES ('m1','x@example.test','נושא','2026-12-05T19:29:00Z','גוף')").run();
  db.prepare("INSERT INTO connector_devices (name, token_sha, created_at, hb_at, hb_outlook_ok, role) VALUES ('PC1','x',?,?,1,'active')").run(new Date().toISOString(), new Date().toISOString());
  assert.doesNotMatch(runner.buildPrompt('chat', [], []), /MAIL INTAKE IS STOPPED/, 'Outlook open: no note');
  db.prepare('UPDATE connector_devices SET hb_outlook_ok=0').run();
  const p = runner.buildPrompt('chat', [], []);
  assert.match(p, /MAIL INTAKE IS STOPPED: Outlook is closed on the computer "PC1"\. The newest mail in the system came in at 05\/12\/2026 21:29/);
  assert.doesNotMatch(runner.buildPrompt('import', [], []), /MAIL INTAKE IS STOPPED/);
});
