'use strict';
// ROUTINE RUNS ARE CHECKED IN CODE (lib/runner.js runRoutine / verifyRun, lib/routines.js): every collected mail needs its line in the report ("#ID done: ..." / "#ID skip: ..."),
// a forgotten mail gets one more pass and then goes back to the inbox once; every saved file and written sheet row is read back; the Sunday summary. Fictional data; the model is the fake CLI.
const os = require('os'); const path = require('path'); const fs = require('fs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-rtchk-'));
process.env.MESIMOT_SEMANTIC = '0'; process.env.MESIMOT_LOCK = path.join(tmp, 'runner.lock'); process.env.MESIMOT_RUN_LOG = path.join(tmp, 'runs');
process.env.MESIMOT_AGENT_DIR = path.join(tmp, 'agent'); fs.mkdirSync(process.env.MESIMOT_AGENT_DIR, { recursive: true });
process.env.MESIMOT_FILES = path.join(tmp, 'files');
process.env.MESIMOT_CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.sh'); process.env.FAKE_CLAUDE_REPLY = '';
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const { createStore } = require('../lib/store');
const R = require('../lib/routines');
const { createRunner } = require('../lib/runner');

test('the report: one line per mail, done or skip, Hebrew words too; lines about other mail are dropped; the rest is the log', () => {
  const r = R.parseReport('תויקו 2 דוחות\n#12 done: נשמר ב-בטיחות/2026\n- #13 skip: לא דוח בטיחות\n[email 99] done: x\nemail 14: בוצע - שורה בטבלה', [12, 13, 14, 15]);
  assert.deepEqual([...r.outcomes.entries()], [[12, { outcome: 'done', detail: 'נשמר ב-בטיחות/2026' }], [13, { outcome: 'skipped', detail: 'לא דוח בטיחות' }], [14, { outcome: 'done', detail: 'שורה בטבלה' }]]);
  assert.deepEqual(r.missing, [15]); assert.equal(r.log, 'תויקו 2 דוחות');
});

function setup() {
  const db = open(':memory:'); const store = createStore(db); const runner = createRunner(db); const rt = runner.routines;
  const r0 = rt.create(store.assistantId(), {});
  rt.update(store.assistantId(), r0.id, { title: 'דוחות בטיחות', instructions: 'לשמור דוחות בטיחות בתיקיית הפרויקט', mail_rule: { words: ['בטיחות'] } });
  rt.setStatus(store.ownerId(), r0.id, 'active', { owner: true });
  db.prepare("UPDATE routines SET mode='auto' WHERE id=?").run(r0.id);
  const mail = (subj) => Number(db.prepare('INSERT INTO emails (message_id, from_addr, subject, received_at, body_text) VALUES (?,?,?,?,?)').run('m' + Math.random(), 'x@y.example', subj, new Date().toISOString(), 'גוף').lastInsertRowid);
  return { db, store, runner, rt, id: r0.id, mail };
}

test('a run that forgets a mail: one more pass, then the run is an error, the owner is told, the mail goes back to the inbox once', async () => {
  const { db, runner, rt, id, mail } = setup();
  const a = mail('דוח בטיחות 1'), b = mail('דוח בטיחות 2');
  assert.equal(rt.scanMail(), 2);
  const item = rt.due(Date.now() + 11 * 60000)[0]; assert.deepEqual(item.emails, [a, b]);
  process.env.FAKE_CLAUDE_REPLY = `טיפלתי בדוח אחד\n#${a} done: נשמר`;
  const rrId = await runner.runRoutine(item);
  const run = rt.runs(id)[0];
  assert.equal(run.id, rrId); assert.equal(run.status, 'error');
  assert.deepEqual(run.outcomes.map((o) => [o.email_id, o.outcome]), [[a, 'done'], [b, 'missing']]);
  assert.match(run.error, /דווח על 1 שבוצעו, אבל לא נשמר קובץ/, 'a claimed "done" with nothing written is not believed');
  assert.match(run.error, /1 מיילים בלי דיווח \(1 יטופלו בריצה הבאה\)/);
  assert.equal(run.summary, 'טיפלתי בדוח אחד');
  assert.equal(db.prepare("SELECT COUNT(*) n FROM claude_runs WHERE trigger='routine'").get().n, 1, 'the second pass is inside the same run');
  assert.match(db.prepare("SELECT text FROM chat_messages WHERE author='claude' ORDER BY id DESC").get().text, /הבדיקה אחרי הריצה מצאה בעיה/);
  // the forgotten mail is back in the inbox (once); the next run accounts for it with a skip
  const again = rt.due(Date.now() + 11 * 60000)[0]; assert.deepEqual(again.emails, [b]);
  process.env.FAKE_CLAUDE_REPLY = `לא נמצא דבר חדש\n#${b} skip: לא דוח בטיחות`;
  await runner.runRoutine(again);
  const ok = rt.runs(id)[0]; assert.equal(ok.status, 'ok', ok.error); assert.deepEqual(ok.outcomes.map((o) => [o.email_id, o.outcome, o.detail]), [[b, 'skipped', 'לא דוח בטיחות']]);
  // forgotten a second time: it stays forgotten (no endless loop), the owner was told
  db.prepare('UPDATE routine_inbox SET routine_run_id=NULL WHERE email_id=?').run(b);
  process.env.FAKE_CLAUDE_REPLY = 'כלום';
  await runner.runRoutine(rt.due(Date.now() + 11 * 60000)[0]);
  assert.equal(rt.due(Date.now() + 11 * 60000).length, 0);
});

test('the check after the run: saved files must exist, written rows must read back; failures and mismatches are problems', async () => {
  const { db, runner } = setup();
  const run = Number(db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'routine')").run(new Date().toISOString()).lastInsertRowid);
  const job = (name, status, res) => db.prepare("INSERT INTO drive_jobs (kind, args, status, created_at, expires_at, origin, result, error) VALUES ('save',?,?,?,?,?,?,?)")
    .run(JSON.stringify({ dir: 'בטיחות', name }), status, new Date().toISOString(), new Date().toISOString(), JSON.stringify({ run_id: run }), res ? JSON.stringify(res) : null, status === 'failed' ? 'אין הרשאה' : null);
  job('a.pdf', 'done', { path: 'בטיחות/a.pdf' }); job('b.pdf', 'done', { path: 'בטיחות/b.pdf' }); job('c.pdf', 'failed', null);
  const w = (rows, range) => db.prepare("INSERT INTO sheet_writes (run_id, kind, sheet_id, sheet_name, range, rows, at) VALUES (?,'append','S1','ביקורים',?,?,?)").run(run, range, JSON.stringify(rows), new Date().toISOString());
  w([['מגדל הדוגמה', '2026-12-01', 'ביקור חודשי']], "'גיליון1'!A2:C2"); w([['מגדל אחר', '2026-12-02', 'רבעוני']], "'גיליון1'!A3:C3");
  const sheet = { "'גיליון1'!A2:C2": [['מגדל הדוגמה', '01/12/2026', 'ביקור חודשי']], "'גיליון1'!A3:C3": [['מגדל אחר', '02/12/2026']] };
  const drive = { exists: async (p) => ({ exists: p === 'בטיחות/a.pdf' }), rangeNow: async (id, range) => ({ rows: sheet[range] || [] }) };
  const v = await runner.verifyRun(run, { waitMs: 0, drive });
  assert.equal(v.saves, 3); assert.equal(v.sheet_writes, 2); assert.equal(v.checked, 4);
  assert.deepEqual(v.problems, ['בטיחות/b.pdf: הקובץ לא נמצא בתיקייה', 'c.pdf: השמירה נכשלה (אין הרשאה)', "ביקורים 'גיליון1'!A3:C3: השורה לא נמצאה כפי שנכתבה"],
    'a date Google shows in its own format still counts; a missing cell does not');
  // the work folder without the check (Alex Link): the job's own "done" is the evidence
  const v2 = await runner.verifyRun(run, { waitMs: 0, drive: { exists: async () => ({ available: false }), rangeNow: async () => ({ available: false }) } });
  assert.deepEqual(v2.problems, ['c.pdf: השמירה נכשלה (אין הרשאה)']);
});

test('the Sunday summary: once, from 08:00, only routines that ran; mail, done, skipped with reasons, forgotten, errors', async () => {
  const { db, runner, rt, id, mail } = setup();
  const a = mail('דוח בטיחות'), b = mail('בטיחות פרסומת'); rt.scanMail();
  const it = rt.due(Date.now() + 11 * 60000)[0]; const { id: rr } = rt.begin(it, null);
  rt.setOutcomes(rr, new Map([[a, { outcome: 'done', detail: 'נשמר' }], [b, { outcome: 'skipped', detail: 'פרסומת' }]])); rt.finish(rr, { status: 'ok', summary: 'x' });
  const st = rt.weekStats(new Date(Date.now() - 86400000).toISOString());
  assert.deepEqual(st.map((x) => [x.id, x.mails, x.done, x.skipped, x.missing, x.errors, x.reasons]), [[id, 2, 1, 1, 0, 0, [['פרסומת', 1]]]]);
  // 2026-12-06 is a Sunday (Israel UTC+2): not before 08:00, then once
  const at = (d, hm) => new Date(`2026-12-${d}T${hm}:00+02:00`);
  db.prepare('UPDATE routine_runs SET started_at=?').run('2026-12-05T10:00:00.000Z'); db.prepare('UPDATE routine_inbox SET created_at=?').run('2026-12-05T10:00:00.000Z');
  assert.equal(runner.routinesWeekly({ at: at('06', '07:30') }), null);
  assert.equal(runner.routinesWeekly({ at: at('05', '09:00') }), null, 'Saturday');
  const sent = runner.routinesWeekly({ at: at('06', '08:05') }); assert.equal(sent.length, 1);
  assert.match(db.prepare("SELECT text FROM chat_messages WHERE author='claude' ORDER BY id DESC").get().text, /^שגרות, 7 הימים האחרונים:\n• דוחות בטיחות: 2 מיילים · 1 בוצעו · 1 דולגו\n   דולגו: פרסומת \(1\)\n📌 .*\/routines$/);
  assert.equal(runner.routinesWeekly({ at: at('06', '09:00') }), null, 'once a Sunday');
});
