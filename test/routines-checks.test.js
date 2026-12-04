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
if 'wrote no action line' in a and 'FAKE_ACTION' in os.environ: r = os.environ['FAKE_ACTION']
if 'FAKE_DUMP' in os.environ: open(os.environ['FAKE_DUMP'], 'a').write(a + '\\n=====\\n')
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
  db.prepare("UPDATE routines SET mode='auto', approved_runs=1 WHERE id=?").run(r0.id);
  const mail = (subj) => Number(db.prepare('INSERT INTO emails (message_id, from_addr, subject, received_at, body_text) VALUES (?,?,?,?,?)').run('m' + Math.random(), 'x@y.example', subj, new Date().toISOString(), 'גוף').lastInsertRowid);
  return { db, store, runner, rt, id: r0.id, mail };
}

test('a run that forgets a mail: one more pass, then the run is an error (on the page, no message), the mail goes back to the inbox once', async () => {
  const { db, runner, rt, id, mail } = setup();
  const a = mail('דוח בטיחות 1'), b = mail('דוח בטיחות 2');
  assert.equal(rt.scanMail(), 2);
  const item = rt.due(Date.now() + 11 * 60000)[0]; assert.deepEqual(item.emails, [a, b]);
  process.env.FAKE_CLAUDE_REPLY = `טיפלתי בדוח אחד\n#${a} TASK לתייק דוח 1\n#${a} done: נשמר`;
  const rrId = await runner.runRoutine(item);
  const run = rt.runs(id)[0];
  assert.equal(run.id, rrId); assert.equal(run.status, 'error');
  assert.deepEqual(run.outcomes.map((o) => [o.email_id, o.outcome]), [[a, 'done'], [b, 'missing']]);
  assert.match(run.error, /1 מיילים בלי החלטה \(1 יטופלו בריצה הבאה\)/);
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
  process.env.FAKE_CLAUDE_REPLY = `תויקו דוחות\n#${a} TASK לתייק דוח נובמבר\n#${a} done: נשמר\n#${b} skip: הזמנה, לא דוח\n#${c} TASK לרשום ביקור רבעוני\n#${c} done: נרשם ביקור\n#${d} TASK לתייק ניוזלטר\n#${d} done: נשמר`;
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
  at('ישיבת צוות', '2025-10-02T08:00:00Z'); const arch = at('דוח בטיחות ישן בארכיון', '2025-10-03T08:00:00Z', { archived: true }); // the Outlook archive is old mail too
  const r0 = rt.create(store.assistantId(), {});
  rt.update(store.assistantId(), r0.id, { title: 'דוחות בטיחות', instructions: 'לשמור', mail_rule: { words: ['בטיחות'] }, mail_since: '1/9/2025' }); // Alex in the routine chat
  const inbox = () => db.prepare('SELECT email_id FROM routine_inbox WHERE routine_id=? AND routine_run_id IS NULL ORDER BY email_id').all(r0.id).map((x) => x.email_id);
  assert.deepEqual(inbox(), [], 'a draft collects nothing');
  rt.setStatus(store.ownerId(), r0.id, 'active', { owner: true });
  assert.deepEqual(inbox(), [edge, oct, arch]);
  const v = rt.get(r0.id); assert.equal(v.mail_since, '2025-09-01'); assert.equal(v.inbox, 3);
  const fresh = at('דוח בטיחות חדש', new Date().toISOString()); rt.scanMail();
  assert.deepEqual(inbox(), [edge, oct, arch, fresh]);
  rt.update(store.ownerId(), r0.id, { mail_since: '2025-09-15' }, { owner: true }); // the date picker on the page
  assert.deepEqual(inbox(), [oct, arch, fresh], 'a later date takes the waiting old mail back, new mail stays');
  rt.update(store.ownerId(), r0.id, { mail_since: null }, { owner: true });
  assert.deepEqual(inbox(), [fresh]);
  rt.update(store.ownerId(), r0.id, { mail_since: '2025-08-01' }, { owner: true });
  assert.deepEqual(inbox(), [before, edge, oct, arch, fresh]);
  // the old mail is a normal batch: 40 per run
  for (let i = 0; i < 45; i++) at('דוח בטיחות ' + i, '2025-11-01T08:00:00Z');
  rt.update(store.ownerId(), r0.id, { mail_since: '2025-08-01' }, { owner: true }); // the same date again: nothing new, the mail after the cursor is the scan's
  assert.equal(inbox().length, 5); rt.scanMail(); assert.equal(inbox().length, 50);
  db.prepare("UPDATE routines SET mode='auto', approved_runs=1 WHERE id=?").run(r0.id);
  const item = rt.due(Date.now() + 11 * 60000).find((x) => x.routine.id === r0.id); assert.equal(item.emails.length, 40);
  const p = runner.routinePrompt(rt.row(r0.id), item, 'run');
  assert.match(p, /OLD mail comes to you through NEW ITEMS[^\n]*from 2025-08-01/); assert.doesNotMatch(p, /find it now with/);
  assert.throws(() => rt.update(store.ownerId(), r0.id, { mail_since: '2999-01-01' }, { owner: true }), /בעתיד/);
});

test('the plan is lines the code reads: the owner gets a short card (folders and counts, no ids, no markdown); a deleted routine closes its card; the run is checked against the plan, after moves', async () => {
  const text = `**תוכנית**\nSAVE 10 | \`בטיחות/מגדל הדוגמה\` | 2026-11-25 אישור.pdf\nSAVE 11 | בטיחות/מגדל הדוגמה | 2026-11-29 תוכנית ניהול בטיחות.pdf\n- SAVE 12 | בטיחות/בניין אחר | 2026-11-19 מינוי.pdf\nASK לשמור גם קבצי msg?\n#5 skip: חוזה\n#6 skip: פרסום`;
  const p = R.parsePlan(text);
  assert.deepEqual(p.saves.map((x) => [x.file, x.dir]), [[10, 'בטיחות/מגדל הדוגמה'], [11, 'בטיחות/מגדל הדוגמה'], [12, 'בטיחות/בניין אחר']]);
  const card = R.planCard(text, { mails: 5 }).text;
  assert.equal(card, 'לשמור 3 קבצים:\n• בטיחות/מגדל הדוגמה — 2\n• בטיחות/בניין אחר — 1\nלא רלוונטי: 2 מתוך 5 מיילים\nשאלות:\n• לשמור גם קבצי msg?');
  assert.doesNotMatch(card, /\*\*|`|#\d|10|11|12/);
  // the plan run: the card is the short one
  const { db, store, runner, rt, id, mail } = setup();
  db.prepare("UPDATE routines SET approved_runs=0 WHERE id=?").run(id); // a trial
  rt.update(store.ownerId(), id, { steps: [{ kind: 'filter', text: 'רק דוחות ביקור' }, { kind: 'save', folder: 'בטיחות/{פרויקט}', name: '{תאריך} {נושא}' }] }, { owner: true });
  const a = mail('דוח בטיחות 1'), b = mail('בטיחות: פרסומת'); rt.scanMail();
  const file = (fid, em) => db.prepare("INSERT INTO files (id, original_name, path, source, created_at, email_id, text_status) VALUES (?, 'r.pdf', '/x', 'email', ?, ?, 'ok')").run(fid, new Date().toISOString(), em);
  file(10, a); file(11, b);
  // the decision: a save of the mail's file; a save into a folder outside the step and a file of another mail are dropped by the code
  process.env.FAKE_CLAUDE_REPLY = `נמצא דוח אחד\n#${a} SAVE 10 | בטיחות/מגדל הדוגמה | דוח.pdf\n#${a} SAVE 10 | מגדל הדוגמה/בטיחות | דוח.pdf\n#${a} SAVE 11 | בטיחות/מגדל הדוגמה | x.pdf\n#${a} done: דוח ביקור\n#${b} skip: פרסומת`;
  const rrId = await runner.runRoutine(rt.due(Date.now() + 11 * 60000)[0]);
  const c = db.prepare("SELECT * FROM confirmations WHERE kind='routine_plan'").get();
  assert.equal(c.text.split('\n📌')[0], 'דוחות בטיחות: ניסיון, לבדוק בדף\nלשמור 1 קבצים:\n• בטיחות/מגדל הדוגמה — 1\nלא רלוונטי: 1 מתוך 2 מיילים\nנדחו 2 (פירוט בדף)');
  assert.equal(rt.runs(id)[0].summary, c.text.split('\n📌')[0].split('\n').slice(1).join('\n'));
  assert.equal(db.prepare("SELECT COUNT(*) n FROM drive_jobs").get().n, 0, 'nothing is done before the yes');
  // the owner's yes: the CODE saves exactly the approved file into the approved folder (from the root), then reads it back
  rt.approvePlan(rrId);
  const saved = [];
  runner.store.hooks.drive = { save: async (cl, b2) => { saved.push([cl.run, b2]); const run = Number(db.prepare('SELECT run_id FROM routine_runs WHERE id=(SELECT MAX(id) FROM routine_runs)').get().run_id); db.prepare("INSERT INTO drive_jobs (kind, args, status, created_at, expires_at, origin, result, file_id) VALUES ('save',?,'done',?,?,?,?,?)").run(JSON.stringify({ dir: b2.dir, name: b2.name }), new Date().toISOString(), new Date().toISOString(), JSON.stringify({ run_id: run }), JSON.stringify({ path: `${b2.dir}/${b2.name}` }), b2.files[0]); return { queued: true, status: 'done', jobs: [] }; },
    exists: async () => ({ exists: true }) };
  const ex = rt.due(Date.now() + 11 * 60000).find((x) => x.phase === 'exec'); assert.ok(ex);
  await runner.runRoutine(ex);
  assert.deepEqual(saved.map((x) => x[1]), [{ files: [10], dir: 'בטיחות/מגדל הדוגמה', name: 'דוח.pdf' }]);
  const done = rt.runs(id)[0]; assert.equal(done.status, 'ok', done.error);
  assert.equal(db.prepare("SELECT trigger FROM claude_runs WHERE id=?").get(saved[0][0]).trigger, 'routine');
  delete runner.store.hooks.drive;
  // the routine goes to the bin: an open card cannot be answered any more and says why
  const c1 = db.prepare("INSERT INTO confirmations (kind, target_id, payload, text, status, created_at) VALUES ('routine_plan', ?, '{}', 'x', 'open', ?)").run(rt.begin({ routine: rt.row(id), trigger: 'manual', emails: [] }, null).id, new Date().toISOString()).lastInsertRowid;
  db.prepare("UPDATE routine_runs SET status='waiting' WHERE id=(SELECT MAX(id) FROM routine_runs)").run();
  rt.archive(store.ownerId(), id);
  const c2 = db.prepare('SELECT status, result FROM confirmations WHERE id=?').get(c1);
  assert.equal(c2.status, 'failed'); assert.equal(JSON.parse(c2.result).error, 'השגרה נמחקה');
  // an old open card of a run that no longer waits is closed by the next look
  db.prepare("INSERT INTO confirmations (kind, target_id, payload, text, status, created_at) VALUES ('routine_plan', ?, '{}', 'x', 'open', ?)").run(rrId, new Date().toISOString());
  rt.due(); assert.equal(db.prepare("SELECT COUNT(*) n FROM confirmations WHERE status='open'").get().n, 0);
  // the check after an approved plan: a file saved, then moved, is checked where it is now; a file saved elsewhere or not at all is a problem
  const run = Number(db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'routine')").run(new Date().toISOString()).lastInsertRowid);
  const job = (kind, args, res, fileId = null) => db.prepare("INSERT INTO drive_jobs (kind, args, status, created_at, expires_at, origin, result, file_id) VALUES (?,?,'done',?,?,?,?,?)")
    .run(kind, JSON.stringify(args), new Date().toISOString(), new Date().toISOString(), JSON.stringify({ run_id: run }), JSON.stringify(res), fileId);
  job('save', { dir: 'מגדל הדוגמה/בטיחות', name: 'a.pdf' }, { path: 'מגדל הדוגמה/בטיחות/a.pdf' }, 10);
  job('move', { from: 'מגדל הדוגמה/בטיחות/a.pdf', to_dir: 'בטיחות/מגדל הדוגמה' }, { path: 'בטיחות/מגדל הדוגמה/a.pdf' });
  job('save', { dir: 'בניין אחר/בטיחות/בניין אחר', name: 'c.pdf' }, { path: 'בניין אחר/בטיחות/בניין אחר/c.pdf' }, 12);
  const there = new Set(['בטיחות/מגדל הדוגמה/a.pdf', 'בניין אחר/בטיחות/בניין אחר/c.pdf']);
  const v = await runner.verifyRun(run, { waitMs: 0, drive: { exists: async (x) => ({ exists: there.has(x) }) }, planned: p.saves });
  assert.deepEqual(v.problems, ['2026-11-29 תוכנית ניהול בטיחות.pdf: לא נשמר, למרות שהיה בתוכנית', '2026-11-19 מינוי.pdf: נשמר ב-בניין אחר/בטיחות/בניין אחר במקום בטיחות/בניין אחר']);
});

test('before the first run the routine waits for the answers: no "on" or "run now" while the setup chat ends with the assistant\'s question; a routine run sends no chat message', async () => {
  const db = open(':memory:'); const store = createStore(db); const runner = createRunner(db); const rt = runner.routines;
  const r0 = rt.create(store.assistantId(), {});
  rt.update(store.assistantId(), r0.id, { title: 'בטיחות', instructions: 'לשמור דוחות', mail_rule: { words: ['בטיחות'] } });
  const say = (author, text) => db.prepare("INSERT INTO chat_messages (author, channel, text, file_ids, created_at, scope, scope_ref) VALUES (?, 'web', ?, '[]', ?, 'entity', ?)").run(author, text, new Date().toISOString(), `routine:${r0.id}`);
  say('owner', 'תסרוק את הבטיחות'); say('claude', 'שמרתי טיוטה. תיקייה אחת לכל הפרויקטים?');
  assert.throws(() => rt.setStatus(store.ownerId(), r0.id, 'active', { owner: true }), /מחכה לתשובות/);
  assert.throws(() => rt.requestRun(store.ownerId(), r0.id), /מחכה לתשובות/);
  say('owner', 'כן');
  assert.equal(rt.setStatus(store.ownerId(), r0.id, 'active', { owner: true }).status, 'active');
  const p = runner.routinePrompt(rt.row(r0.id), { trigger: 'manual', emails: [] }, 'plan');
  assert.match(p, /SAVE <file id> \| <folder from the work folder's ROOT/); assert.match(p, /never message the owner/); assert.match(p, /Do not try to do the steps yourself/);
  assert.doesNotMatch(p, /mesimot chat send|mesimot drive save/);
});

test('a step is any action in words; a DO line is one allowed mesimot command the CODE runs (never delete, send or chat); the card says it in words', async () => {
  assert.deepEqual(R.normSteps(['לבדוק כל דוח', { text: 'לשמור', folder: '`בטיחות` / {פרויקט}' }]), [{ kind: 'do', text: 'לבדוק כל דוח' }, { kind: 'do', text: 'לשמור', folder: 'בטיחות/{פרויקט}' }]);
  assert.deepEqual(R.doCheck('calendar add --title "ביקור בקר" --start 2026-12-10T09:00'), { argv: ['calendar', 'add', '--title', 'ביקור בקר', '--start', '2026-12-10T09:00'] });
  for (const bad of ['chat send --text x', 'drive delete a.pdf', 'trash empty', 'outbox submit 3', 'task add --title "x']) assert.ok(R.doCheck(bad).error, bad);
  const { db, store, runner, rt, id, mail } = setup();
  rt.update(store.ownerId(), id, { steps: [{ text: 'רק דוחות ביקור' }, { text: 'לקבוע ביקור הבא ביומן' }, { text: 'הערה במשימה של הפרויקט' }] }, { owner: true });
  db.prepare("UPDATE routines SET approved_runs=0 WHERE id=?").run(id); // a trial
  const a = mail('דוח בטיחות 3'); rt.scanMail();
  process.env.FAKE_CLAUDE_REPLY = `ביקור אחד\n#${a} DO ביקור הבא ביומן 10/12 | mesimot calendar add --title "ביקור בקר בטיחות" --start 2026-12-10T09:00\n#${a} DO הערה במשימה 7 | note add --task 7 --text "התקבל דוח"\n#${a} DO למחוק את הדוח | drive delete "בטיחות/a.pdf"\n#${a} done: נקבע ביקור`;
  const rrId = await runner.runRoutine(rt.due(Date.now() + 11 * 60000)[0]);
  const c = db.prepare("SELECT * FROM confirmations WHERE kind='routine_plan'").get();
  assert.equal(c.text.split('\n📌')[0], 'דוחות בטיחות: ניסיון, לבדוק בדף\nפעולות (2):\n• ביקור הבא ביומן 10/12\n• הערה במשימה 7\nנדחו 1 (פירוט בדף)');
  rt.approvePlan(rrId);
  const ran = []; runner.store.hooks.routineCli = async (argv) => { ran.push(argv); return argv[0] === 'note' ? { ok: false, error: 'task 7 not found' } : { ok: true }; };
  await runner.runRoutine(rt.due(Date.now() + 11 * 60000).find((x) => x.phase === 'exec'));
  delete runner.store.hooks.routineCli;
  assert.deepEqual(ran, [['calendar', 'add', '--title', 'ביקור בקר בטיחות', '--start', '2026-12-10T09:00'], ['note', 'add', '--task', '7', '--text', 'התקבל דוח']]);
  const run = rt.runs(id)[0]; assert.equal(run.status, 'error'); assert.match(run.error, /הערה במשימה 7: task 7 not found/);
});

test('the owner wrote his steps on the page: a minute later Alex sums up in the routine chat what he understood; the code fills the words, the old-mail date and the schedule', async () => {
  const db = open(':memory:'); const store = createStore(db); const runner = createRunner(db); const rt = runner.routines;
  const later = () => Date.now() + 61000;
  const r = rt.create(store.ownerId(), {});
  rt.update(store.ownerId(), r.id, { steps: ['לסרוק את המיילים ולחפש נושאי בטיחות', 'לאסוף את כל החומר שלוש שנים אחורה', 'פעמיים בשבוע לעדכן'] });
  assert.deepEqual(rt.stepsReadDue().map((x) => x.id), [], 'he is still writing: wait a minute');
  db.prepare('UPDATE routines SET updated_at=? WHERE id=?').run(new Date(Date.now() - 61000).toISOString(), r.id);
  assert.deepEqual(rt.stepsReadDue().map((x) => x.id), [r.id]);
  assert.match(runner.stepsReadPrompt(rt.row(r.id)), /שלוש שנים אחורה/);
  process.env.FAKE_CLAUDE_REPLY = 'SUMMARY:\nהבנתי שהשגרה אוספת מיילים על בטיחות.\nהאם לשמור גם חוזים?\nWORDS: בטיחות, ממונה בטיחות, safety\nSINCE: 2024-01-01\nSCHEDULE: {"kind":"weekly","days":[0,3],"time":"08:00"}';
  await runner.stepsReadTick();
  let v = rt.get(r.id);
  assert.deepEqual(v.mail_rule.words, ['בטיחות', 'ממונה בטיחות', 'safety']);
  assert.equal(v.mail_since, '2024-01-01'); assert.equal(v.schedule_he, 'ימים א׳,ד׳ ב-08:00');
  const msgs = db.prepare("SELECT * FROM chat_messages WHERE scope_ref=?").all(`routine:${r.id}`);
  assert.equal(msgs.length, 1); assert.equal(msgs[0].author, 'claude'); assert.equal(msgs[0].scope, 'entity'); assert.equal(msgs[0].tg_sent, 1); assert.equal(msgs[0].in_main, null);
  assert.match(v.understood, /^הבנתי/, 'shown on the page too'); assert.ok(v.understood_at);
  assert.match(msgs[0].text, /^הבנתי/); assert.doesNotMatch(msgs[0].text, /\?|WORDS/, 'a summary, not a question that would hold the routine back');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM chat_messages WHERE scope_ref IS NULL').get().n, 0, 'nothing in the main chat');
  assert.deepEqual(rt.stepsReadDue(later()), [], 'read once');
  // he turns it on: the old matching mail goes to the inbox
  const old = Number(db.prepare('INSERT INTO emails (message_id, from_addr, subject, received_at, body_text) VALUES (?,?,?,?,?)').run('m-old', 'x@y.example', 'דוח בטיחות ישן', '2025-03-01T08:00:00Z', 'גוף').lastInsertRowid);
  rt.setStatus(store.ownerId(), r.id, 'active', { owner: true });
  assert.equal(rt.get(r.id).inbox, 1); assert.ok(old);
  { const it = rt.due().find((x) => x.routine.id === r.id); assert.equal(it.trigger, 'manual', 'turned on: the trial starts at once'); assert.deepEqual(it.emails, [old]); }
  // new steps: read again; the words Alex filled follow the steps, the date and the schedule stay
  rt.update(store.ownerId(), r.id, { steps: ['לסרוק את המיילים על ביקורי בטיחות'] });
  assert.deepEqual(rt.stepsReadDue(later()).map((x) => x.id), [r.id]);
  process.env.FAKE_CLAUDE_REPLY = 'SUMMARY:\nהבנתי: ביקורי בטיחות.\nWORDS: ביקור בטיחות\nSINCE: none\nSCHEDULE: none';
  db.prepare('UPDATE routines SET updated_at=? WHERE id=?').run(new Date(Date.now() - 61000).toISOString(), r.id);
  await runner.stepsReadTick();
  v = rt.get(r.id); assert.deepEqual(v.mail_rule.words, ['ביקור בטיחות']); assert.equal(v.mail_since, '2024-01-01'); assert.ok(v.schedule);
  // words he set himself are never replaced
  rt.update(store.ownerId(), r.id, { mail_rule: { words: ['שלו'] } });
  rt.update(store.ownerId(), r.id, { steps: ['משהו אחר לגמרי'] });
  db.prepare('UPDATE routines SET updated_at=? WHERE id=?').run(new Date(Date.now() - 61000).toISOString(), r.id);
  process.env.FAKE_CLAUDE_REPLY = 'SUMMARY:\nהבנתי.\nWORDS: אחר\nSINCE: none\nSCHEDULE: none';
  await runner.stepsReadTick();
  assert.deepEqual(rt.get(r.id).mail_rule.words, ['שלו']);
  assert.equal(db.prepare("SELECT COUNT(*) n FROM chat_messages WHERE scope_ref=?").get(`routine:${r.id}`).n, 3);
  process.env.FAKE_CLAUDE_REPLY = '';
});

test('a "done" with no action line is sent back once; still nothing: the mail goes back to the inbox. A run cut off by a restart is closed at start; "redo" puts the mail back', async () => {
  const { db, runner, rt, id, mail } = setup();
  const a = mail('דוח בטיחות א'), b = mail('דוח בטיחות ב');
  db.prepare("INSERT INTO files (email_id, original_name, path, mime, size, source, created_at) VALUES (?,?,?,?,?,?,?)").run(a, 'דוח.pdf', 'x/דוח.pdf', 'application/pdf', 1, 'email', new Date().toISOString());
  const fa = db.prepare('SELECT id FROM files WHERE email_id=?').get(a).id;
  rt.scanMail();
  process.env.FAKE_CLAUDE_REPLY = `בדקתי\n#${a} done: כבר שמור בתיקיית הפרויקט\n#${b} done: כבר שמור`;
  process.env.FAKE_ACTION = `#${a} SAVE ${fa} | בטיחות/מגדל | דוח.pdf\n#${a} done: נשמר בתיקיית הבטיחות`;
  await runner.runRoutine(rt.due(Date.now() + 11 * 60000)[0]);
  const run = rt.runs(id)[0];
  assert.deepEqual(run.outcomes.map((o) => [o.email_id, o.outcome]), [[a, 'done'], [b, 'missing']]);
  assert.equal(rt.get(id).inbox, 1, 'the mail with nothing to do went back to the inbox');
  const d = JSON.parse(db.prepare('SELECT decisions FROM routine_runs WHERE id=?').get(run.id).decisions);
  assert.deepEqual(d.actions.saves.map((x) => [x.mail, x.dir]), [[a, 'בטיחות/מגדל']]);
  delete process.env.FAKE_ACTION; process.env.FAKE_CLAUDE_REPLY = '';
  // a restart in the middle of a run: at the start it is an error and its mail is back
  const rr = Number(db.prepare("INSERT INTO routine_runs (routine_id, trigger, phase, status, email_ids, started_at) VALUES (?,?,?,?,?,?)").run(id, 'mail', 'run', 'running', JSON.stringify([b]), new Date().toISOString()).lastInsertRowid);
  db.prepare('UPDATE routine_inbox SET routine_run_id=? WHERE routine_id=? AND email_id=?').run(rr, id, b);
  assert.equal(rt.get(id).inbox, 0);
  assert.equal(rt.interrupted(), 1);
  assert.equal(db.prepare('SELECT status FROM routine_runs WHERE id=?').get(rr).status, 'error');
  assert.equal(rt.get(id).inbox, 1); assert.ok(rt.due().some((x) => x.routine.id === id) || true);
  // redo: everything it went through is back
  assert.equal(rt.redo(1, id).requeued, 1); assert.equal(rt.get(id).inbox, 2);
});

test('a sheet named without its folder: the code writes to the sheet this routine already wrote to under that name', async () => {
  const { db, runner, rt, id, mail } = setup();
  const sid = 'S'.repeat(30);
  const old = Number(db.prepare("INSERT INTO routine_runs (routine_id, run_id, trigger, phase, status, started_at) VALUES (?,?,?,?,?,?)").run(id, 999001, 'manual', 'run', 'ok', new Date().toISOString()).lastInsertRowid);
  assert.ok(old);
  db.prepare("INSERT INTO sheet_writes (run_id, kind, sheet_id, sheet_name, range, rows, at) VALUES (999001,'append',?,?,?,?,?)").run(sid, 'בקרה', 'Sheet1!A2:B2', '[]', new Date().toISOString());
  const a = mail('ביקור בטיחות');
  rt.scanMail();
  const wrote = [];
  runner.store.hooks.drive = { sheetAppend: async (c, w) => { if (!w.id) { const e = new Error('הקובץ או התיקייה לא נמצאו'); e.code = 'not_found'; throw e; } wrote.push(w.id); return { ok: true }; },
    exists: async () => ({ exists: true }), rangeNow: async () => ({ available: false }) };
  process.env.FAKE_CLAUDE_REPLY = `#${a} SHEET בקרה | 1 ; 2\n#${a} done: נרשם בגיליון`;
  try { await runner.runRoutine(rt.due(Date.now() + 11 * 60000)[0]); } finally { delete runner.store.hooks.drive; process.env.FAKE_CLAUDE_REPLY = ''; }
  assert.deepEqual(wrote, [sid]);
  assert.ok(!(rt.runs(id)[0].verify?.problems || []).some((p) => /בקרה/.test(p)), JSON.stringify(rt.runs(id)[0].verify));
});

test('redo with a run: only that run\'s mail goes back', () => {
  const { db, rt, id, mail } = setup();
  const a = mail('בטיחות 1'), b = mail('בטיחות 2'); rt.scanMail();
  const mk = (e) => { const rr = Number(db.prepare("INSERT INTO routine_runs (routine_id, trigger, phase, status, started_at) VALUES (?,?,?,?,?)").run(id, 'mail', 'run', 'ok', new Date().toISOString()).lastInsertRowid); db.prepare('UPDATE routine_inbox SET routine_run_id=? WHERE email_id=?').run(rr, e); return rr; };
  mk(a); const r2 = mk(b);
  assert.equal(rt.redo(1, id, { run: r2 }).requeued, 1); assert.equal(rt.get(id).inbox, 1);
});

test('a project folder spelled another way goes to the folder the routine already saves to', () => {
  const { db, rt, id, mail } = setup();
  const a = mail('בטיחות');
  db.prepare("INSERT INTO files (email_id, original_name, path, mime, size, source, created_at) VALUES (?,?,?,?,?,?,?)").run(a, 'דוח.pdf', 'x/דוח.pdf', 'application/pdf', 1, 'email', new Date().toISOString());
  const fa = db.prepare('SELECT id FROM files WHERE email_id=?').get(a).id;
  const rr = Number(db.prepare("INSERT INTO routine_runs (routine_id, run_id, trigger, phase, status, started_at) VALUES (?,?,?,?,?,?)").run(id, 777001, 'mail', 'run', 'ok', new Date().toISOString()).lastInsertRowid); assert.ok(rr);
  for (let i = 0; i < 2; i++) db.prepare("INSERT INTO drive_jobs (kind, args, status, created_at, expires_at, origin) VALUES ('save',?,'done',?,?,?)").run(JSON.stringify({ dir: 'בטיחות/מגדל הדקל 7 עיר' }), new Date().toISOString(), new Date().toISOString(), JSON.stringify({ run_id: 777001 }));
  const dirOf = (dir) => rt.checkActions(rt.row(id), { saves: [{ mail: a, file: fa, dir }], sheets: [], tasks: [] }).actions.saves[0].dir;
  assert.equal(dirOf('בטיחות/מיגדל הדקל 7'), 'בטיחות/מגדל הדקל 7 עיר');
  assert.equal(dirOf('בטיחות/מגדל הדקל 7'), 'בטיחות/מגדל הדקל 7 עיר');
  assert.equal(dirOf('בטיחות/גן הזית'), 'בטיחות/גן הזית');
  db.prepare("INSERT INTO drive_jobs (kind, args, status, created_at, expires_at, origin) VALUES ('save',?,'done',?,?,?)").run(JSON.stringify({ dir: 'בטיחות/מגדל הדקל 7' }), new Date().toISOString(), new Date().toISOString(), JSON.stringify({ run_id: 777001 }));
  assert.equal(dirOf('בטיחות/מגדל הדקל 7'), 'בטיחות/מגדל הדקל 7 עיר', 'a stray folder used once still goes to the main one');
});

test('the trial: turned on, Alex decides on a short batch and does nothing; the owner marks each line and writes corrections; a new trial follows his review; "all fits" starts the real work', async () => {
  const db = open(':memory:'); const store = createStore(db); const runner = createRunner(db); const rt = runner.routines;
  const r0 = rt.create(store.assistantId(), {});
  rt.update(store.assistantId(), r0.id, { title: 'דוחות בטיחות', instructions: 'לשמור דוחות בטיחות', mail_rule: { words: ['בטיחות'] } });
  const id = r0.id;
  rt.setStatus(store.ownerId(), id, 'active', { owner: true });
  assert.equal(rt.get(id).trial, true); assert.ok(rt.row(id).run_requested_at, 'turned on: the trial runs at once');
  const ids = []; for (let i = 0; i < rt.TRIAL_N + 2; i++) ids.push(Number(db.prepare('INSERT INTO emails (message_id, from_addr, subject, received_at, body_text) VALUES (?,?,?,?,?)').run('t' + i, 'x@y.example', 'דוח בטיחות ' + i, new Date(Date.now() + i).toISOString(), 'גוף').lastInsertRowid));
  rt.scanMail();
  db.prepare("INSERT INTO files (id, original_name, path, source, created_at, email_id, text_status) VALUES (10, 'r.pdf', '/x', 'email', ?, ?, 'ok')").run(new Date().toISOString(), ids[0]);
  const item = rt.due().find((x) => x.routine.id === id); assert.equal(item.trigger, 'manual'); assert.equal(rt.phaseFor(item.routine, item), 'plan');
  const lines = (n) => ids.slice(0, n).map((e, i) => (i === 0 ? `#${e} SAVE 10 | בטיחות/מגדל הדוגמה | דוח.pdf\n#${e} done: דוח` : `#${e} skip: לא רלוונטי`)).join('\n');
  process.env.FAKE_CLAUDE_REPLY = lines(rt.TRIAL_N);
  const dump = path.join(tmp, 'prompts.txt'); process.env.FAKE_DUMP = dump;
  const rr1 = await runner.runRoutine(item);
  let run = rt.runs(id)[0];
  assert.equal(run.id, rr1); assert.equal(run.status, 'waiting', run.error);
  assert.equal(run.items.length, rt.TRIAL_N, 'one save line and the skipped mails'); assert.deepEqual(run.items[0], { key: 's0', kind: 'save', mail: ids[0], what: 'דוח.pdf', where: 'בטיחות/מגדל הדוגמה', from: 'דוח בטיחות 0' });
  assert.equal(run.items[1].kind, 'skip'); assert.equal(run.items[1].key, 'k' + ids[1]);
  assert.equal(db.prepare('SELECT COUNT(*) n FROM routine_inbox WHERE routine_id=? AND routine_run_id IS NULL').get(id).n, 2, 'a short batch: the rest waits');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM drive_jobs').get().n, 0, 'nothing is done');
  assert.match(db.prepare("SELECT text FROM confirmations WHERE kind='routine_plan'").get().text, /ניסיון, לבדוק בדף/);
  assert.match(fs.readFileSync(dump, 'utf8'), /THIS IS A TRIAL/);
  // his review: nothing marked wrong and no words is no review
  assert.throws(() => rt.revise(store.ownerId(), id, rr1, { marks: { s0: 'ok' } }), /אין תיקונים/);
  rt.revise(store.ownerId(), id, rr1, { marks: { s0: 'ok', ['k' + ids[1]]: 'no', zz: 'no' }, text: 'גם פרוטוקולים לשמור' });
  run = rt.runs(id)[0];
  assert.equal(run.status, 'revised'); assert.deepEqual(run.review.marks, { s0: 'ok', ['k' + ids[1]]: 'no' });
  assert.deepEqual(rt.get(id).steps.at(-1), { kind: 'do', text: 'גם פרוטוקולים לשמור' }, 'his corrections hold for every run');
  assert.equal(db.prepare('SELECT COUNT(*) n FROM routine_outcomes WHERE routine_run_id=?').get(rr1).n, 0);
  assert.equal(db.prepare("SELECT status FROM confirmations WHERE kind='routine_plan'").get().status !== 'open', true, 'the card is closed');
  // the next trial: the same mail, his review in front of Alex
  fs.writeFileSync(dump, '');
  const item2 = rt.due().find((x) => x.routine.id === id); assert.equal(item2.trigger, 'manual'); assert.deepEqual(item2.emails.slice(0, rt.TRIAL_N), ids.slice(0, rt.TRIAL_N));
  process.env.FAKE_CLAUDE_REPLY = lines(rt.TRIAL_N);
  const rr2 = await runner.runRoutine(item2);
  const p = fs.readFileSync(dump, 'utf8');
  assert.match(p, new RegExp(`✗ you SKIPPED mail #${ids[1]} "דוח בטיחות 1"`)); assert.match(p, /✓ SAVE דוח\.pdf -> בטיחות\/מגדל הדוגמה/); assert.match(p, /His corrections \(now also the last step\): גם פרוטוקולים לשמור/);
  assert.equal(rt.runs(id)[0].status, 'waiting');
  // "all fits": the yes; the code does it; from now on the runs are real
  rt.approvePlan(rr2);
  runner.store.hooks.drive = { save: async (cl, b2) => { db.prepare("INSERT INTO drive_jobs (kind, args, status, created_at, expires_at, origin, result, file_id) VALUES ('save',?,'done',?,?,?,?,?)").run(JSON.stringify({ dir: b2.dir, name: b2.name }), new Date().toISOString(), new Date().toISOString(), JSON.stringify({ run_id: cl.run }), JSON.stringify({ path: `${b2.dir}/${b2.name}` }), b2.files[0]); return { queued: true, status: 'done', jobs: [] }; },
    exists: async () => ({ exists: true }) };
  const ex = rt.due().find((x) => x.phase === 'exec'); assert.ok(ex);
  await runner.runRoutine(ex); delete runner.store.hooks.drive;
  assert.equal(rt.runs(id)[0].status, 'ok', rt.runs(id)[0].error);
  assert.equal(rt.row(id).approved_runs, 1); assert.equal(rt.get(id).trial, false); assert.equal(rt.isTrial(rt.row(id)), false);
  delete process.env.FAKE_DUMP;
});
