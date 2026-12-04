'use strict';
// ROUTINES "שגרות" (lib/routines.js, docs/ROUTINES.md): schedules in Jerusalem time, the mail rule, who may change what, the read-only plan phase and the owner's approval.
process.env.MESIMOT_SEMANTIC = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs');
const os = require('os');
const path = require('path');
process.env.MESIMOT_FILES = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-files-'));
const { open } = require('../lib/db');
const { createStore } = require('../lib/store');
const R = require('../lib/routines');
const { build } = require('../lib/server');

const J = (iso) => { const p = R.local(Date.parse(iso)); return `${p.y}-${String(p.m).padStart(2, '0')}-${String(p.d).padStart(2, '0')} ${String(p.h).padStart(2, '0')}:${String(p.mi).padStart(2, '0')}`; };
const next = (s, after) => J(new Date(R.nextRun(R.normSchedule(s), Date.parse(after))).toISOString());

test('schedules: the 2nd Thursday at 14:00, weekly, monthly day, last weekday, hourly, months; Jerusalem time across DST', () => {
  // December 2026: Thursdays are 3, 10, 17, 24, 31 -> the 2nd is the 10th
  assert.equal(next({ kind: 'monthly', nth: 2, weekday: 4, time: '14:00' }, '2026-12-03T08:00:00Z'), '2026-12-10 14:00');
  assert.equal(next({ kind: 'monthly', nth: 2, weekday: 4, time: '14:00' }, '2026-12-10T12:00:00Z'), '2027-01-14 14:00'); // just after: next month
  assert.equal(next({ kind: 'monthly', nth: -1, weekday: 4, time: '09:00' }, '2026-12-01T00:00:00Z'), '2026-12-31 09:00');
  assert.equal(next({ kind: 'monthly', day: 31, time: '08:00' }, '2027-02-01T00:00:00Z'), '2027-02-28 08:00'); // a short month: its last day
  assert.equal(next({ kind: 'weekly', days: [0, 3], time: '07:30' }, '2026-12-03T08:00:00Z'), '2026-12-06 07:30'); // Thu -> Sunday
  assert.equal(next({ kind: 'daily', time: '18:00' }, '2026-12-03T17:00:00Z'), '2026-12-04 18:00'); // 19:00 in Jerusalem already
  assert.equal(next({ kind: 'hourly', every: 2, from: '08:00', to: '12:00' }, '2026-12-03T07:30:00Z'), '2026-12-03 10:00');
  assert.equal(next({ kind: 'monthly', day: 1, time: '10:00', months: [1, 4, 7, 10] }, '2026-12-03T00:00:00Z'), '2027-01-01 10:00'); // quarterly
  // summer time: 14:00 in Jerusalem is 11:00 UTC in July, 12:00 UTC in December
  assert.equal(new Date(R.nextRun(R.normSchedule({ kind: 'daily', time: '14:00' }), Date.parse('2027-07-01T00:00:00Z'))).toISOString(), '2027-07-01T11:00:00.000Z');
  assert.equal(new Date(R.nextRun(R.normSchedule({ kind: 'daily', time: '14:00' }), Date.parse('2026-12-04T00:00:00Z'))).toISOString(), '2026-12-04T12:00:00.000Z');
  // a time inside the spring jump (02:30 does not exist on 2027-03-26) runs an hour later, never before
  assert.equal(J(new Date(R.zoned(2027, 3, 26, 2, 30)).toISOString()), '2027-03-26 03:30');
  assert.match(R.scheduleHe(R.normSchedule({ kind: 'monthly', nth: 2, weekday: 4, time: '14:00' })), /חמישי השני ב-14:00/);
  for (const bad of [{ kind: 'weekly', time: '10:00' }, { kind: 'daily', time: '25:00' }, { kind: 'monthly', time: '10:00' }, { kind: 'yearly' }, '{oops'])
    assert.throws(() => R.normSchedule(bad), undefined, JSON.stringify(bad));
});

test('the mail rule: words, senders, projects, exclusions; sent mail only when asked', () => {
  const rule = R.normRule({ words: ['בטיחות'], from: ['Safety.Example'], exclude: ['פרסומת'] });
  const m = (o) => ({ subject: '', body_text: '', from_addr: 'a@safety.example', direction: 'in', ...o });
  assert.equal(R.mailMatches(rule, m({ subject: 'דוח בטיחות חודשי' })), true);
  assert.equal(R.mailMatches(rule, m({ subject: 'דוח', body_text: 'x' }), ['ביקור בטיחות.pdf']), true, 'an attachment name counts');
  assert.equal(R.mailMatches(rule, m({ subject: 'דוח בטיחות', from_addr: 'b@other.example' })), false, 'every given group must match');
  assert.equal(R.mailMatches(rule, m({ subject: 'דוח בטיחות', from_addr: 'me@x', forwarded_from: 'Safety <s@safety.example>' })), true, 'a forwarded mail counts by its original sender');
  assert.equal(R.mailMatches(rule, m({ subject: 'בטיחות - פרסומת' })), false);
  assert.equal(R.mailMatches(rule, m({ subject: 'בטיחות', direction: 'sent' })), false);
  assert.equal(R.mailMatches({ ...rule, include_sent: true }, m({ subject: 'בטיחות', direction: 'sent' })), true);
  assert.equal(R.mailMatches(R.normRule({ projects: [3] }), m({ project_id: 3 })), true);
  assert.throws(() => R.normRule({ words: ['a'] }), /מילים, שולחים או פרויקטים/);
  assert.equal(R.normRule('none'), null);
});

function setup() {
  const db = open(':memory:'); const store = createStore(db);
  const app = build({ db, token: 'tok', loginDelayMs: 0 }); require('./helpers/owner')(app, db);
  const run = (trigger, finished = false) => Number(db.prepare('INSERT INTO claude_runs (started_at, finished_at, trigger) VALUES (?,?,?)').run(new Date().toISOString(), finished ? new Date().toISOString() : null, trigger).lastInsertRowid);
  const agent = (runId) => ({ authorization: 'Bearer tok', 'x-mesimot-agent': '1', 'x-mesimot-run': String(runId) });
  const cli = { authorization: 'Bearer tok' };
  const call = (method, url, headers, payload) => app.inject({ method, url, headers, payload });
  return { db, store, app, run, agent, cli, call };
}
const SPEC = { title: 'מעקב בטיחות', instructions: 'לשמור דוחות בטיחות בתיקיית הפרויקט ולעדכן את הגיליון.', schedule: { kind: 'monthly', nth: 2, weekday: 4, time: '14:00' }, mail_rule: { words: ['בטיחות'] }, outputs: 'Google Drive' };

test('who may change what: the owner everything; Alex in the routine chat the spec; a routine run only its notes; mode and on/off are the owner\'s', async () => {
  const { app, run, agent, cli, call, db } = setup();
  const owner = await app.ownerH();
  const mail = run('import'); // a background run: not the owner's word
  assert.equal((await call('POST', '/api/routines', agent(mail), {})).statusCode, 403);
  const r = (await call('POST', '/api/routines', owner, {})).json();
  assert.equal(r.status, 'draft'); assert.equal(r.mode, 'first');
  // Alex in the routine's chat writes the spec; the mode and turning it on he may not
  const chatRun = run('chat');
  let x = await call('PATCH', `/api/routines/${r.id}`, agent(chatRun), SPEC);
  assert.equal(x.statusCode, 200, x.body); assert.equal(x.json().ready, true);
  db.prepare('UPDATE claude_runs SET finished_at=? WHERE id=?').run(new Date().toISOString(), chatRun);
  const bg = run('mail');
  assert.equal((await call('PATCH', `/api/routines/${r.id}`, agent(bg), { mode: 'auto' })).statusCode, 400);
  assert.equal((await call('POST', `/api/routines/${r.id}/status`, agent(bg), { status: 'active' })).statusCode, 403);
  assert.equal((await call('POST', `/api/routines/${r.id}/run`, agent(bg), {})).statusCode, 403);
  assert.equal((await call('DELETE', `/api/routines/${r.id}`, agent(bg))).statusCode, 403);
  db.prepare('UPDATE claude_runs SET finished_at=? WHERE id=?').run(new Date().toISOString(), bg);
  // the owner: mode and on
  assert.equal((await call('PATCH', `/api/routines/${r.id}`, owner, { mode: 'ask' })).json().mode, 'ask');
  x = (await call('POST', `/api/routines/${r.id}/status`, owner, { status: 'active' })).json();
  assert.equal(x.status, 'active'); assert.ok(x.next_run_at, 'turned on: the next run is set');
  // a routine run may keep its notes, nothing else
  const rr = run('routine');
  assert.equal((await call('PATCH', `/api/routines/${r.id}`, agent(rr), { state: 'גיליון: abc' })).statusCode, 200);
  assert.equal((await call('PATCH', `/api/routines/${r.id}`, agent(rr), { instructions: 'משהו אחר' })).statusCode, 403);
  db.prepare('UPDATE claude_runs SET finished_at=? WHERE id=?').run(new Date().toISOString(), rr);
  const got = (await call('GET', `/api/routines/${r.id}`, cli)).json();
  assert.equal(got.state, 'גיליון: abc'); assert.equal(got.instructions, SPEC.instructions);
  // a draft without instructions cannot be turned on; delete hides it, restore brings it back
  const d = (await call('POST', '/api/routines', owner, {})).json();
  assert.equal((await call('POST', `/api/routines/${d.id}/status`, owner, { status: 'active' })).statusCode, 400);
  assert.equal((await call('DELETE', `/api/routines/${d.id}`, owner)).statusCode, 200);
  assert.ok(!(await call('GET', '/api/routines', cli)).json().items.some((i) => i.id === d.id));
  assert.equal((await call('POST', `/api/routines/${d.id}/restore`, owner)).statusCode, 200);
  assert.ok((await call('GET', '/api/routines', cli)).json().items.some((i) => i.id === d.id));
});

test('the PLAN phase is read-only in code: every write of the assistant is refused, reads go through', async () => {
  const { run, agent, call, app } = setup();
  const owner = await app.ownerH();
  const r = (await call('POST', '/api/routines', owner, {})).json();
  const plan = run('routine_plan');
  for (const [m, u, b] of [['POST', '/api/tasks', { title: 'x' }], ['PATCH', `/api/routines/${r.id}`, { state: 'x' }], ['POST', '/api/sheets/append', { path: 'a', rows: [['1']] }], ['POST', '/api/drive/save', { files: [1] }], ['POST', '/api/chat', { text: 'שלום' }]]) {
    const x = await call(m, u, agent(plan), b);
    assert.equal(x.statusCode, 403, `${m} ${u}: ${x.body}`); assert.match(x.body, /READ and DECIDE/);
  }
  assert.equal((await call('GET', `/api/routines/${r.id}`, agent(plan))).statusCode, 200);
  assert.notEqual((await call('POST', '/api/sheets/read', agent(plan), { path: 'a' })).statusCode, 403, 'reading a sheet is allowed');
  assert.notEqual((await call('POST', '/api/drive/search', agent(plan), { q: 'x' })).statusCode, 403);
});

test('runs: schedule, mail and "run now" become due; "first" plans once, the owner\'s yes executes and then it works alone; a no rejects', async () => {
  const { db, store, app, call, cli } = setup();
  const owner = await app.ownerH();
  const rt = R.createRoutines({ db, store });
  const r = (await call('POST', '/api/routines', owner, {})).json();
  await call('PATCH', `/api/routines/${r.id}`, owner, SPEC);
  await call('POST', `/api/routines/${r.id}/status`, owner, { status: 'active' });
  assert.ok(db.prepare('SELECT run_requested_at FROM routines WHERE id=?').get(r.id).run_requested_at, 'turned on: the trial is asked for at once');
  db.prepare('UPDATE routines SET run_requested_at=NULL WHERE id=?').run(r.id); // (the trial itself: routines-checks.test.js) here the mail starts it
  // mail that arrived before the routine was turned on is not collected; new matching mail is, the rest not
  const mail = (subj, extra = '') => Number(db.prepare(`INSERT INTO emails (message_id, from_addr, subject, received_at, body_text${extra ? ', archived' : ''}) VALUES (?,?,?,?,?${extra ? ',1' : ''})`).run('m' + Math.random(), 'x@y.example', subj, new Date().toISOString(), 'גוף').lastInsertRowid);
  const a = mail('דוח בטיחות נובמבר'); mail('חשבונית'); mail('בטיחות ארכיון', 'archived');
  assert.equal(rt.scanMail(), 1);
  const t0 = Date.now();
  assert.equal(rt.due(t0).length, 0, 'the mail waits for quiet');
  let due = rt.due(t0 + 11 * 60000);
  assert.equal(due.length, 1); assert.equal(due[0].trigger, 'mail'); assert.deepEqual(due[0].emails, [a]);
  // mode "first": the first run plans
  assert.equal(rt.phaseFor(due[0].routine, due[0]), 'plan');
  const b = rt.begin(due[0], null); assert.equal(b.phase, 'plan');
  assert.equal(rt.due(t0 + 30 * 60000).length, 0, 'the mail left the inbox; a running routine is not started twice');
  // the plan waits on a confirmation card; the owner's yes (the same endpoint as the chat button) approves it
  const confirm = require('../lib/confirm').createConfirm({ db, store, chat: require('../lib/chat').createChat(db, store) });
  const c = confirm.ask(store.assistantId(), 'routine_plan', b.id, { internal: require('../lib/confirm').INTERNAL, text: 'תוכנית: לשמור 1 קובץ', main: true });
  rt.finish(b.id, { status: 'waiting', plan: '1. לשמור את הדוח', confirmId: c.id });
  assert.equal((await call('GET', '/api/bootstrap', owner)).json().routines_waiting, 1);
  assert.equal((await call('POST', `/api/confirm/${c.id}/answer`, cli, { yes: true })).statusCode, 403, 'only the owner answers');
  const ans = await call('POST', `/api/confirm/${c.id}/answer`, owner, { yes: true });
  assert.equal(ans.statusCode, 200, ans.body);
  due = rt.due();
  assert.equal(due.length, 1); assert.equal(due[0].phase, 'exec'); assert.equal(due[0].approved.plan, '1. לשמור את הדוח');
  const e = rt.begin(due[0], null); assert.equal(e.phase, 'exec');
  rt.finish(e.id, { status: 'ok', summary: 'נשמר דוח אחד' });
  let v = (await call('GET', `/api/routines/${r.id}`, cli)).json();
  assert.equal(v.mode, 'auto', '"first run with me" became automatic after the approved run');
  assert.equal(v.last_summary, 'נשמר דוח אחד');
  assert.deepEqual(v.runs.map((x) => [x.phase, x.status]), [['exec', 'ok'], ['plan', 'done']]);
  // run now: the next run works directly
  await call('POST', `/api/routines/${r.id}/run`, owner, {});
  due = rt.due(); assert.equal(due[0].trigger, 'manual'); assert.equal(rt.phaseFor(due[0].routine, due[0]), 'run');
  rt.finish(rt.begin(due[0], null).id, { status: 'ok', summary: 'לא נמצא דבר חדש' });
  // the schedule: due at its time, then moves on; a run missed by more than a day is skipped
  const at = Date.parse((await call('GET', `/api/routines/${r.id}`, cli)).json().next_run_at);
  due = rt.due(at + 1000); assert.equal(due[0].trigger, 'schedule');
  rt.finish(rt.begin(due[0], null).id, { status: 'ok', summary: 'x' });
  v = (await call('GET', `/api/routines/${r.id}`, cli)).json(); assert.ok(Date.parse(v.next_run_at) > at);
  assert.equal(rt.due(Date.parse(v.next_run_at) + 2 * 86400000).length, 0);
  assert.equal((await call('GET', `/api/routines/${r.id}/runs`, cli)).json()[0].status, 'skipped');
  // mode "ask": every run plans; the owner's no rejects it
  await call('PATCH', `/api/routines/${r.id}`, owner, { mode: 'ask' });
  await call('POST', `/api/routines/${r.id}/run`, owner, {});
  due = rt.due(); const p = rt.begin(due[0], null); assert.equal(p.phase, 'plan');
  const c2 = confirm.ask(store.assistantId(), 'routine_plan', p.id, { internal: require('../lib/confirm').INTERNAL, text: 'תוכנית', main: true });
  rt.finish(p.id, { status: 'waiting', plan: 'x', confirmId: c2.id });
  await call('POST', `/api/confirm/${c2.id}/answer`, owner, { yes: false });
  assert.equal(rt.due().length, 0);
  assert.equal((await call('GET', `/api/routines/${r.id}/runs`, cli)).json()[0].status, 'rejected');
  // a plan card cannot be made from outside
  assert.equal((await call('POST', '/api/confirm', owner, { kind: 'routine_plan', id: p.id })).statusCode, 400);
});

test('the run prompt: the instructions, the notes, the phase; the plan phase says nothing may change', () => {
  const { createRunner } = require('../lib/runner');
  const db = open(':memory:'); const store = createStore(db); const runner = createRunner(db);
  const rt = runner.routines;
  const r0 = rt.create(store.assistantId(), {});
  rt.update(store.assistantId(), r0.id, { ...SPEC, state: 'גיליון: בטיחות/ביקורים' });
  const r = rt.row(r0.id);
  const mail = Number(db.prepare("INSERT INTO emails (message_id, from_addr, subject, received_at, body_text) VALUES ('p1','s@x.example','דוח בטיחות','2026-12-01T08:00:00Z','x')").run().lastInsertRowid);
  const plan = runner.routinePrompt(r, { routine: r, trigger: 'mail', emails: [mail] }, 'plan');
  assert.match(plan, /PHASE: DECIDE \(the owner approves/); assert.match(plan, /לשמור דוחות בטיחות/); assert.match(plan, /גיליון: בטיחות\/ביקורים/); assert.match(plan, new RegExp(`\\[email ${mail}\\]`));
  assert.match(plan, /FIRST working run/);
  rt.update(store.ownerId(), r0.id, { steps: [{ text: 'לשמור כל דוח', folder: 'בטיחות/{פרויקט}' }, { text: 'לרשום ביקור', sheet: 'בטיחות/ביקורים', columns: 'פרויקט,תאריך' }, 'לקבוע את הביקור הבא ביומן'] }, { owner: true });
  const p2 = runner.routinePrompt(rt.row(r0.id), { routine: r, trigger: 'mail', emails: [mail] }, 'run');
  assert.match(p2, /1\. לשמור כל דוח \[files go to: "בטיחות\/\{פרויקט\}"\]\n  2\. לרשום ביקור \[sheet: "בטיחות\/ביקורים", columns: פרויקט ; תאריך\]\n  3\. לקבוע את הביקור הבא ביומן/); assert.match(p2, /#<email id> DO /);
});

test('a dispute is settled by the owner only (his page); a routine run cannot rule on its own dispute; the badge counts open disputes', async () => {
  const { db, store, app, run, agent, call } = setup();
  const owner = await app.ownerH();
  const rt = R.createRoutines({ db, store });
  const r = (await call('POST', '/api/routines', owner, {})).json();
  await call('PATCH', `/api/routines/${r.id}`, owner, SPEC);
  const m = Number(db.prepare("INSERT INTO emails (message_id, from_addr, subject, received_at, body_text) VALUES ('d1','x@y.example','בטיחות: כנס','2026-12-01T08:00:00Z','x')").run().lastInsertRowid);
  await call('POST', `/api/routines/${r.id}/run`, owner, {});
  const { id: rr } = rt.begin(rt.due()[0], null);
  rt.setOutcomes(rr, new Map([[m, { outcome: 'skipped', detail: 'כנס', jev: 0.92, jev_verdict: 'against', rethink: 'kept', why: 'הזמנה', dispute: 'open' }]]));
  rt.finish(rr, { status: 'ok', summary: 'x' });
  assert.equal((await call('GET', '/api/bootstrap', owner)).json().routines_waiting, 1);
  assert.equal((await call('POST', `/api/routines/${r.id}/rule`, agent(run('routine')), { run: rr, email: m, who: 'alex' })).statusCode, 403);
  assert.equal((await call('POST', `/api/routines/${r.id + 1}/rule`, owner, { run: rr, email: m, who: 'alex' })).statusCode, 404, 'the run must be of this routine');
  const ok = await call('POST', `/api/routines/${r.id}/rule`, owner, { run: rr, email: m, who: 'alex' });
  assert.equal(ok.statusCode, 200, ok.body); assert.deepEqual(ok.json().disputes, []);
  assert.equal((await call('GET', '/api/bootstrap', owner)).json().routines_waiting, 0);
  assert.deepEqual(rt.rulingsOf(r.id).map((x) => [x.email_id, x.belongs, x.who]), [[m, false, 'alex']]);
});

test('a routine the owner built himself on the page: his steps are enough to run it; turning it on needs only a "when"', async () => {
  const { app, call } = setup();
  const owner = await app.ownerH();
  const r = (await call('POST', '/api/routines', owner, {})).json();
  assert.equal(r.ready, false); assert.equal(r.when_set, false);
  // nothing written yet: neither on nor run now
  assert.match((await call('POST', `/api/routines/${r.id}/status`, owner, { status: 'active' })).json().error, /שלבים/);
  assert.match((await call('POST', `/api/routines/${r.id}/run`, owner, {})).json().error, /שלבים/);
  // his steps, no name, no instructions: ready to run now, not yet to turn on
  let v = (await call('PATCH', `/api/routines/${r.id}`, owner, { steps: ['לסרוק את המיילים על בטיחות', 'פעמיים בשבוע לעדכן את הגיליון'] })).json();
  assert.equal(v.ready, true); assert.equal(v.when_set, false);
  assert.match((await call('POST', `/api/routines/${r.id}/status`, owner, { status: 'active' })).json().error, /מתי/);
  assert.equal((await call('POST', `/api/routines/${r.id}/run`, owner, {})).statusCode, 200);
  // the "when" from the page: two days a week, mail with words, old mail from a date
  v = (await call('PATCH', `/api/routines/${r.id}`, owner, { schedule: { kind: 'weekly', days: [0, 3], time: '07:30' }, mail_rule: { words: ['בטיחות'] }, mail_since: '2024-01-01' })).json();
  assert.equal(v.when_set, true);
  v = (await call('POST', `/api/routines/${r.id}/status`, owner, { status: 'active' })).json();
  assert.equal(v.status, 'active'); assert.ok(v.next_run_at);
});
