'use strict';
// ROUTINE RUNS ARE CHECKED IN CODE (lib/runner.js runRoutine / verifyRun, lib/routines.js): every collected mail needs its line in the report ("#ID done: ..." / "#ID skip: ..."),
// a forgotten mail gets one more pass and then goes back to the inbox once; every saved file and written sheet row is read back; the Sunday summary. Fictional data; the model is the fake CLI.
const os = require('os'); const path = require('path'); const fs = require('fs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-rtchk-'));
process.env.MESIMOT_SEMANTIC = '0'; process.env.MESIMOT_LOCK = path.join(tmp, 'runner.lock'); process.env.MESIMOT_RUN_LOG = path.join(tmp, 'runs');
process.env.MESIMOT_AGENT_DIR = path.join(tmp, 'agent'); fs.mkdirSync(process.env.MESIMOT_AGENT_DIR, { recursive: true });
process.env.MESIMOT_FILES = path.join(tmp, 'files');
// the fake CLI answers by the kind of pass: the second look (FAKE_SECOND), the forgotten mails (FAKE_MISSING, else the same reply), the run itself (FAKE_CLAUDE_REPLY)
const bin = path.join(tmp, 'fake-claude.sh');
fs.writeFileSync(bin, `#!/usr/bin/env bash
python3 - "$@" <<'PY'
import json, os, sys
a = ' '.join(sys.argv[1:])
r = os.environ.get('FAKE_CLAUDE_REPLY', '')
if 'SECOND OPINION questions' in a and 'FAKE_SECOND' in os.environ: r = os.environ['FAKE_SECOND']
print(json.dumps({"type": "result", "subtype": "success", "is_error": False, "num_turns": 1, "result": r}))
PY
`); fs.chmodSync(bin, 0o755);
process.env.MESIMOT_CLAUDE_BIN = bin; process.env.FAKE_CLAUDE_REPLY = '';
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const { createStore } = require('../lib/store');
const R = require('../lib/routines');
const { createRunner } = require('../lib/runner');
const jev = require('../lib/jev');

test('the report: one line per mail, done or skip, Hebrew words too; lines about other mail are dropped; the rest is the log', () => {
  assert.equal(R.parseReport('#5 keep: יש בו דוח ביקור', [5]).outcomes.get(5).outcome, 'keep');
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

test('a run that forgets a mail: one more pass, then the run is an error (on the page, no message), the mail goes back to the inbox once', async () => {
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
  assert.equal(db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE author='claude'").get().n, 0, 'no message: the problem is on the routine page');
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

test('the second opinion: Jev agrees -> nothing; unsure or against -> the assistant looks again and keeps or changes; still apart and Jev was sure -> the owner decides on the page', async () => {
  const { db, store, runner, rt, id, mail } = setup();
  const a = mail('דוח בקר בטיחות נובמבר'), b = mail('בטיחות: הזמנה לכנס'), c = mail('ביקור בטיחות רבעוני'), d = mail('בטיחות בעבודה - ניוזלטר');
  rt.scanMail();
  // Jev: a belongs (agrees with done), b surely belongs (against Alex's skip), c unsure about done, d surely does not belong (against done)
  const P = { 'דוח בקר בטיחות נובמבר': 0.95, 'בטיחות: הזמנה לכנס': 0.9, 'ביקור בטיחות רבעוני': 0.5, 'בטיחות בעבודה - ניוזלטר': 0.05 };
  const asked = [];
  jev.setFake(async (state, q) => { const subj = /Subject: (.*)/.exec(state)[1]; asked.push(subj); assert.match(q.belongs.instructions, /דוחות בטיחות/); return { belongs: { type: 'noul', noul: P[subj] } }; });
  // the run writes a sheet row, so "done" is visible
  process.env.FAKE_CLAUDE_REPLY = `תויקו דוחות\n#${a} done: נשמר\n#${b} skip: הזמנה, לא דוח\n#${c} done: נרשם ביקור\n#${d} done: נשמר`;
  // the second look: c he keeps with a reason (Jev was only unsure: accepted), d he changes to skip, b he keeps (Jev was sure: a dispute)
  process.env.FAKE_SECOND = `#${c} keep: כתוב במפורש ביקור רבעוני של בקר הבטיחות\n#${d} skip: זה ניוזלטר, ביטלתי את השורה\n#${b} keep: זו הזמנה לכנס, לא דוח ביקור`;
  const item = rt.due(Date.now() + 11 * 60000)[0];
  const rrId = await runner.runRoutine(item);
  assert.deepEqual(asked.sort(), Object.keys(P).sort(), 'Jev read every decided mail');
  const run = rt.runs(id)[0]; assert.equal(run.id, rrId);
  const o = Object.fromEntries(run.outcomes.map((x) => [x.email_id, x]));
  assert.deepEqual([o[a].jev_verdict, o[a].rethink, o[a].dispute], ['agree', null, null]);
  assert.deepEqual([o[b].jev_verdict, o[b].outcome, o[b].rethink, o[b].dispute, o[b].why], ['against', 'skipped', 'kept', 'open', 'זו הזמנה לכנס, לא דוח ביקור']);
  assert.deepEqual([o[c].jev_verdict, o[c].outcome, o[c].rethink, o[c].dispute], ['unsure', 'done', 'kept', null]);
  assert.deepEqual([o[d].jev_verdict, o[d].first, o[d].outcome, o[d].rethink, o[d].dispute], ['against', 'done', 'skipped', 'changed', null]);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE author='claude'").get().n, 0, 'nothing is sent to the owner: it is all on the page');
  // the page: one dispute, the report counts the second opinion
  let v = rt.get(id);
  assert.deepEqual(v.disputes.map((x) => x.email_id), [b]); assert.equal(rt.list()[0].disputes_n, 1);
  assert.deepEqual(v.report[7].jev, { checked: 4, agree: 1, doubts: 3, changed: 1, kept: 2, open: 1, alex: 0, jev: 0, none: 0 });
  // the owner: Jev is right -> the mail goes back with the ruling, a run is requested; the next prompt carries it, and it is a precedent
  assert.throws(() => rt.rule(store.ownerId(), rrId, b, 'nobody'), /מי צודק/);
  v = rt.rule(store.ownerId(), rrId, b, 'jev');
  assert.deepEqual(v.disputes, []); assert.equal(v.report[7].jev.jev, 1);
  assert.throws(() => rt.rule(store.ownerId(), rrId, b, 'alex'), /כבר הוכרע/);
  const next = rt.due()[0]; assert.equal(next.trigger, 'manual'); assert.deepEqual(next.emails, [b]);
  const prompt = runner.routinePrompt(rt.row(id), next, 'run');
  assert.match(prompt, new RegExp(`\\[email ${b}\\].*THE OWNER RULED: this mail BELONGS`));
  assert.match(prompt, /THE OWNER'S RULINGS[\s\S]*"בטיחות: הזמנה לכנס": belongs/);
  // Jev not reachable: no second opinion, the run goes on
  jev.setFake(null); delete process.env.FAKE_SECOND;
});

test('the report on the page: the last 7 / 30 days of mail, results, reasons and failed runs; no message is sent', async () => {
  const { db, rt, id, mail } = setup();
  const a = mail('דוח בטיחות'), b = mail('בטיחות פרסומת'); rt.scanMail();
  const it = rt.due(Date.now() + 11 * 60000)[0]; const { id: rr } = rt.begin(it, null);
  rt.setOutcomes(rr, new Map([[a, { outcome: 'done', detail: 'נשמר' }], [b, { outcome: 'skipped', detail: 'פרסומת' }]])); rt.finish(rr, { status: 'ok', summary: 'x' });
  const r7 = rt.report(id, 7);
  assert.deepEqual([r7.runs, r7.mails, r7.done, r7.skipped, r7.missing, r7.errors, r7.reasons], [1, 2, 1, 1, 0, 0, [['פרסומת', 1]]]);
  db.prepare('UPDATE routine_runs SET started_at=?').run(new Date(Date.now() - 10 * 86400000).toISOString()); db.prepare('UPDATE routine_inbox SET created_at=?').run(new Date(Date.now() - 10 * 86400000).toISOString());
  assert.equal(rt.report(id, 7).runs, 0); assert.equal(rt.report(id, 30).done, 1);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM chat_messages").get().n, 0);
});

test('old mail from a date: on activation the matching mail from that Jerusalem day goes to the inbox (40 per run); a later date or none takes the waiting old mail back', async () => {
  assert.equal(R.normSince('2025-09-01'), '2025-09-01'); assert.equal(R.normSince('1/9/2025'), '2025-09-01'); assert.equal(R.normSince(''), null); assert.equal(R.normSince('none'), null);
  assert.throws(() => R.normSince('2999-01-01'), /בעתיד/); assert.throws(() => R.normSince('2025-02-30'), /לא תקין/); assert.throws(() => R.normSince('ספטמבר'), /YYYY-MM-DD/);
  const db = open(':memory:'); const store = createStore(db); const runner = createRunner(db); const rt = runner.routines;
  const at = (subj, iso, more = {}) => Number(db.prepare('INSERT INTO emails (message_id, from_addr, subject, received_at, body_text, archived) VALUES (?,?,?,?,?,?)').run('o' + Math.random(), 'x@y.example', subj, iso, 'גוף', more.archived ? 1 : 0).lastInsertRowid);
  const before = at('דוח בטיחות אוגוסט', '2025-08-31T20:30:00Z'); // 23:30 on 31/8 in Jerusalem
  const edge = at('דוח בטיחות ספטמבר', '2025-08-31T22:30:00Z'); // 01:30 on 1/9 in Jerusalem
  const oct = at('דוח בטיחות אוקטובר', '2025-10-01T08:00:00Z');
  at('ישיבת צוות', '2025-10-02T08:00:00Z'); at('דוח בטיחות ישן בארכיון', '2025-10-03T08:00:00Z', { archived: true });
  const r0 = rt.create(store.assistantId(), {});
  rt.update(store.assistantId(), r0.id, { title: 'דוחות בטיחות', instructions: 'לשמור', mail_rule: { words: ['בטיחות'] }, mail_since: '1/9/2025' }); // Alex in the routine chat
  const inbox = () => db.prepare('SELECT email_id FROM routine_inbox WHERE routine_id=? AND routine_run_id IS NULL ORDER BY email_id').all(r0.id).map((x) => x.email_id);
  assert.deepEqual(inbox(), [], 'a draft collects nothing');
  rt.setStatus(store.ownerId(), r0.id, 'active', { owner: true });
  assert.deepEqual(inbox(), [edge, oct]);
  const v = rt.get(r0.id); assert.equal(v.mail_since, '2025-09-01'); assert.equal(v.inbox, 2);
  const fresh = at('דוח בטיחות חדש', new Date().toISOString()); rt.scanMail();
  assert.deepEqual(inbox(), [edge, oct, fresh]);
  rt.update(store.ownerId(), r0.id, { mail_since: '2025-09-15' }, { owner: true }); // the date picker on the page
  assert.deepEqual(inbox(), [oct, fresh], 'a later date takes the waiting old mail back, new mail stays');
  rt.update(store.ownerId(), r0.id, { mail_since: null }, { owner: true });
  assert.deepEqual(inbox(), [fresh]);
  rt.update(store.ownerId(), r0.id, { mail_since: '2025-08-01' }, { owner: true });
  assert.deepEqual(inbox(), [before, edge, oct, fresh]);
  // the old mail is a normal batch: 40 per run
  for (let i = 0; i < 45; i++) at('דוח בטיחות ' + i, '2025-11-01T08:00:00Z');
  rt.update(store.ownerId(), r0.id, { mail_since: '2025-08-01' }, { owner: true }); // the same date again: nothing new, the mail after the cursor is the scan's
  assert.equal(inbox().length, 4); rt.scanMail(); assert.equal(inbox().length, 49);
  db.prepare("UPDATE routines SET mode='auto' WHERE id=?").run(r0.id);
  const item = rt.due(Date.now() + 11 * 60000).find((x) => x.routine.id === r0.id); assert.equal(item.emails.length, 40);
  const p = runner.routinePrompt(rt.row(r0.id), item, 'run');
  assert.match(p, /OLD mail comes to you through NEW ITEMS[^\n]*from 2025-08-01/); assert.doesNotMatch(p, /find it now with/);
  assert.throws(() => rt.update(store.ownerId(), r0.id, { mail_since: '2999-01-01' }, { owner: true }), /בעתיד/);
});
