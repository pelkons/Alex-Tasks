'use strict';
// CONTACT DETAILS FROM SIGNATURES (lib/signatures.js): the signature block of the newest message, phones (mobile, landline, international, no fax), role and company by regex,
// the model's part (batched, validated, cached by the hash), the update rules (owner fields, newer signature, nobody created). Invented data only (example domains, no real people).
process.env.MESIMOT_SEMANTIC = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const S = require('../lib/signatures');
const { open } = require('../lib/db');
const { createStore } = require('../lib/store');

// ---- invented signatures
const HE_MAIL = `שלום דנה,

מצורף התוכנית המעודכנת לבדיקה. אשמח לתשובה עד יום חמישי.

בברכה,
יוסי לוי
מנהל פרויקטים | חברת בנייה לדוגמה בע"מ
נייד: 054-6119849
טל: 03-1234567 | פקס: 03-7654321
yossi.levi@builder.example
www.builder.example

-----Original Message-----
מאת: דנה כהן <dana@client.example>
נשלח: יום ראשון, 3 במרץ 2026 10:12
אל: יוסי לוי
נושא: תוכנית

היי יוסי, בבקשה לשלוח עדכון.

דנה
מנהלת רכש | מקום אחר בע"מ
052-1112233`;

const EN_MAIL = `Hi Dan,

Please find the revised schedule attached. Let me know if anything is unclear.

Best regards,
Ruth Green
Senior Structural Engineer
Example Engineering Ltd.
T: +44 20 7946 0958 | M: +972 (0)52-123-4567
F: +44 20 7946 0000
ruth.green@example-eng.example

On Mon, 2 Mar 2026 at 09:00, Dan <dan@owner.example> wrote:
> Ruth, can you send the schedule?
> Dan
> Director | Other Co Ltd | 03-9998877

This email and any attachments are confidential and intended solely for the addressee.`;

// an Exclaimer-like HTML signature table, with a quoted reply below and a disclaimer
const HTML_MAIL = `<html><body><div>Hello team, the drawings are approved.</div><div>Thanks,</div>
<table cellpadding="0" style="font-family:Arial"><tr><td><img src="cid:logo"></td><td><b>Maya Stone</b><br>Head of Design<br>Studio Example Group</td></tr>
<tr><td></td><td>T&nbsp;03-5551234 &nbsp;|&nbsp; M&nbsp;050-7654321</td></tr><tr><td></td><td>F 03-5551299</td></tr>
<tr><td></td><td><a href="mailto:maya.stone@studio.example">maya.stone@studio.example</a> | www.studio.example</td></tr></table>
<p style="font-size:8pt">This message is confidential. If you are not the intended recipient please delete it.</p>
<div>From: Dan &lt;dan@owner.example&gt;<br>Sent: Monday<br>To: Maya<br>Subject: drawings</div><div>Dan, Director, Other Co Ltd 03-9998877</div></body></html>`;

test('htmlToText turns table rows into lines and cells into " | "', () => {
  const t = S.htmlToText(HTML_MAIL);
  assert.match(t, /Maya Stone/); assert.match(t, /T 03-5551234 \| M 050-7654321/); assert.doesNotMatch(t, /<td>|&nbsp;/);
});

test('newestMessage cuts the quoted reply, the forward header and the disclaimer', () => {
  const he = S.newestMessage(HE_MAIL); assert.match(he, /www\.builder\.example/); assert.doesNotMatch(he, /דנה\nמנהלת רכש|מקום אחר/);
  const en = S.newestMessage(EN_MAIL); assert.match(en, /ruth\.green@/); assert.doesNotMatch(en, /Other Co|confidential/);
  assert.equal(S.newestMessage('FW: look\n-----Original Message-----\nFrom: x\nSent: y\n\nbody'), 'FW: look');
});

test('Hebrew signature: block, phones (no fax), role and company by regex, no model needed', () => {
  const x = S.extract({ text: HE_MAIL }, { names: ['יוסי לוי', 'Yossi Levi'] });
  assert.ok(x); assert.match(x.block, /^יוסי לוי\nמנהל פרויקטים/);
  assert.deepEqual(x.phones, ['054-6119849', '03-1234567']); // the fax 03-7654321 is skipped
  assert.deepEqual(x.emails, ['yossi.levi@builder.example']);
  assert.equal(x.role, 'מנהל פרויקטים'); assert.equal(x.company, 'חברת בנייה לדוגמה בע"מ');
  assert.equal(x.needsModel, false);
  assert.doesNotMatch(x.block, /מקום אחר|052-1112233/); // the quoted sender's signature is not read
});

test('English signature: international numbers as given, fax skipped, quoted reply and disclaimer ignored', () => {
  const x = S.extract({ text: EN_MAIL }, { names: ['Ruth Green'] });
  assert.deepEqual(x.phones, ['+44 20 7946 0958', '+972 52-123-4567']);
  assert.equal(x.role, 'Senior Structural Engineer'); assert.equal(x.company, 'Example Engineering Ltd.');
  assert.deepEqual(x.emails, ['ruth.green@example-eng.example']);
  assert.doesNotMatch(x.block, /Other Co|03-9998877/);
});

test('HTML signature table (Exclaimer style) is read from the stored HTML when the text has none', () => {
  const x = S.extract({ text: '', html: HTML_MAIL }, { names: ['Maya Stone'] });
  assert.ok(x, 'a block');
  assert.deepEqual(x.phones, ['03-5551234', '050-7654321']);
  assert.equal(x.role, 'Head of Design');
  assert.equal(x.company, 'Studio Example Group');
  assert.doesNotMatch(x.block, /9998877|Other Co/);
});

test('normalizePhone: Israeli mobile, landline, VoIP; international as given; not phones', () => {
  const n = S.normalizePhone;
  assert.equal(n('0546119849'), '054-6119849'); assert.equal(n('054 611 9849'), '054-6119849'); assert.equal(n('(054) 611-9849'), '054-6119849');
  assert.equal(n('03-1234567'), '03-1234567'); assert.equal(n('031234567'), '03-1234567'); assert.equal(n('077-1234567'), '077-1234567');
  assert.equal(n('+972-54-6119849'), '+972-54-6119849'); assert.equal(n('00972 54 611 9849'), '+972 54 611 9849'); assert.equal(n('+1 (555) 010-9999'), '+1 555 010-9999');
  for (const bad of ['1-700-123-456', '12345', '514123456', '0000000000', '*2112', '2026-03-02']) assert.equal(n(bad), null, bad);
});

test('extractPhones: fax and registration numbers are skipped, duplicates collapse', () => {
  const p = S.extractPhones('Tel: 03-1234567\nFax: 03-1234568\nפקס 03-1234569\nח.פ. 051234567\nMobile 054-1112233 / 0541112233\nF: 03-1111111\nP.O.B 0312345');
  assert.deepEqual(p, ['03-1234567', '054-1112233']);
});

test('a mail with no signature, or only a quoted one, gives nothing', () => {
  assert.equal(S.extract({ text: 'Thanks, will do.' }, { names: ['A B'] }), null);
  assert.equal(S.extract({ text: '\n> Best regards,\n> Q Q\n> 03-1234567' }, { names: [] }), null);
  assert.equal(S.extract({ text: 'ok\n\n-----Original Message-----\nFrom: a@b.example\nSent: x\nTo: c\n\nBest regards,\nQ\n03-1234567' }, { names: [] }), null);
});

test('the same signature gives the same hash (case, spacing); a changed one does not', () => {
  const a = S.extract({ text: 'x\n\nBest,\nAnn Lee\nPlanner\n03-1234567' }, { names: ['Ann Lee'] });
  const b = S.extract({ text: 'y y y\n\nBest,\n ann  lee\nplanner\n03-1234567' }, { names: ['Ann Lee'] });
  const c = S.extract({ text: 'x\n\nBest,\nAnn Lee\nSenior Planner\n03-1234567' }, { names: ['Ann Lee'] });
  assert.equal(a.hash, b.hash); assert.notEqual(a.hash, c.hash);
});

test('a plain company line (no suffix) is left to the model; the prompt carries at most 600 characters per block', () => {
  const x = S.extract({ text: 'Hi\n\nThanks,\nNoa Bar\nSite Manager\nGreen Roofs\n054-2223344' }, { names: ['Noa Bar'] });
  assert.equal(x.role, 'Site Manager'); assert.equal(x.company, null); assert.equal(x.needsModel, true); assert.deepEqual(x.residual, ['Green Roofs']);
  const long = 'x'.repeat(50);
  const prompt = S.buildPrompt([{ name: 'Noa', block: Array.from({ length: 40 }, (_, i) => `${long}${i}`).join('\n') }]);
  const body = /<<<\n([\s\S]*?)\n>>>/.exec(prompt)[1];
  assert.ok(body.length <= S.MODEL_MAX_CHARS, `block ${body.length}`);
});

test('the model answer is validated in code', () => {
  const names = [['Noa Bar']];
  const r = S.parseAnswer('noise [{"n":1,"role":"Site Manager","company":"Green Roofs"}] end', 1, names);
  assert.deepEqual(r[0], { role: 'Site Manager', company: 'Green Roofs' });
  assert.deepEqual(S.parseAnswer('[{"n":1,"role":"Noa Bar","company":"noa@x.example"}]', 1, names)[0], { role: null, company: null });
  assert.equal(S.parseAnswer('not json', 2, [[], []])[1], null);
  assert.deepEqual(S.parseAnswer('[{"n":1,"role":"Planner","company":"planner"}]', 1, [[]])[0], { role: 'Planner', company: null }); // role and company are never the same
});

// ---- the service on a database
function world() {
  const db = open(':memory:'); const store = createStore(db);
  const owner = store.ownerId();
  const addMail = (from, text, at, extra = {}) => db.prepare(`INSERT INTO emails (message_id, from_addr, to_addr, subject, received_at, body_text, direction, mail_date) VALUES (?,?,?,?,?,?,?,?)`)
    .run('m' + Math.random(), from, 'owner@owner.example', 'subj', at, text, extra.direction || 'received', at).lastInsertRowid;
  return { db, store, owner, addMail };
}
const people = (w) => w.store.listPeople();
const find = (w, name) => people(w).find((p) => p.name_he === name);
const SIG = (role, phone, company = 'Nova Works Ltd') => `Hello,\nsee attached.\n\nBest regards,\nTali Roe\n${role}\n${company}\n${phone}\ntali.roe@nova.example\n\n> quoted\n> text`;

test('apply: fills empty fields, adds phones and same-domain e-mails, event by the assistant, undoable', async () => {
  const w = world();
  w.store.createPerson(w.owner, { name: 'Tali Roe', emails: ['tali.roe@nova.example'] });
  const mail = w.addMail('Tali Roe <tali.roe@nova.example>', SIG('Project Lead', '054-5550101'), '2026-03-01T10:00:00Z');
  const svc = S.createSignatures({ db: w.db, store: w.store });
  const res = await svc.backfill();
  assert.equal(res.updated, 1);
  const p = find(w, 'Tali Roe');
  assert.deepEqual(p.phones, ['054-5550101']); assert.equal(p.role_text, 'Project Lead'); assert.equal(p.company, 'Nova Works Ltd');
  const ev = w.db.prepare("SELECT actor_id, field, meta FROM events WHERE entity='person' AND entity_id=? AND action='update' ORDER BY id").all(p.id);
  assert.deepEqual(ev.map((e) => e.field).sort(), ['company', 'phones', 'role_text']);
  assert.ok(ev.every((e) => e.actor_id === w.store.assistantId())); assert.equal(JSON.parse(ev[0].meta).email_id, mail);
  // undo of one event restores the old value (the normal undo path)
  const { createUndo } = require('../lib/undo'); const { createKnowledge } = require('../lib/knowledge');
  const undo = createUndo(w.db, w.store, createKnowledge(w.db, w.store));
  const evId = w.db.prepare("SELECT id FROM events WHERE entity='person' AND field='role_text' ORDER BY id DESC").get().id;
  undo.undoEvent ? undo.undoEvent(w.owner, evId) : undo.undo(w.owner, evId);
  assert.equal(find(w, 'Tali Roe').role_text, null);
});

test('apply: the owner\'s fields are never overwritten; list fields still grow', async () => {
  const w = world();
  const p0 = w.store.createPerson(w.owner, { name: 'Tali Roe', emails: ['tali.roe@nova.example'] });
  w.store.updatePerson(w.owner, p0.id, { company: 'My Own Company', phones: ['03-1112223'] }, { owner: true });
  assert.deepEqual(find(w, 'Tali Roe').owner_fields.sort(), ['company', 'phones']);
  w.addMail('tali.roe@nova.example', SIG('Project Lead', '054-5550101'), '2026-03-01T10:00:00Z');
  await S.createSignatures({ db: w.db, store: w.store }).backfill();
  const p = find(w, 'Tali Roe');
  assert.equal(p.company, 'My Own Company'); assert.equal(p.role_text, 'Project Lead');
  assert.deepEqual(p.phones, ['03-1112223', '054-5550101']);
});

test('apply: a newer signature replaces an older extracted role; an older mail never does; same hash is skipped; a value from elsewhere stays', async () => {
  const w = world();
  w.store.createPerson(w.owner, { name: 'Tali Roe', emails: ['tali.roe@nova.example'] });
  w.store.createPerson(w.owner, { name: 'Gil Pine', emails: ['gil@nova.example'], company: 'Set By Hand Ltd' }); // not marked as the owner's: only a person-update through the API marks it
  const svc = () => S.createSignatures({ db: w.db, store: w.store });
  const m1 = w.addMail('tali.roe@nova.example', SIG('Project Lead', '054-5550101'), '2026-03-01T10:00:00Z');
  w.addMail('gil@nova.example', 'x\n\nBest,\nGil Pine\nPlanner\nGil Co Ltd\n054-5550202', '2026-03-01T10:00:00Z');
  await svc().backfill();
  assert.equal(find(w, 'Tali Roe').role_text, 'Project Lead'); assert.equal(find(w, 'Gil Pine').company, 'Set By Hand Ltd'); assert.equal(find(w, 'Gil Pine').role_text, 'Planner');
  // a newer mail with a new title
  w.addMail('tali.roe@nova.example', SIG('Senior Project Lead', '054-5550101'), '2026-04-01T10:00:00Z');
  const again = await svc().backfill();
  assert.equal(find(w, 'Tali Roe').role_text, 'Senior Project Lead'); assert.equal(again.role_text, 1);
  // running it again changes nothing (same hash)
  const same = await svc().backfill(); assert.equal(same.updated, 0);
  // an OLDER mail (live queue) with another title does not replace it
  const old = w.addMail('tali.roe@nova.example', SIG('Trainee', '054-5550101'), '2025-01-01T10:00:00Z');
  svc().enqueue(old); await svc().tick();
  assert.equal(find(w, 'Tali Roe').role_text, 'Senior Project Lead');
  void m1;
});

test('apply: nobody is created from a signature, the owner and the assistant are skipped, other people\'s e-mails are not taken', async () => {
  const w = world();
  w.store.createPerson(w.owner, { name: 'Tali Roe', emails: ['tali.roe@nova.example'] });
  w.store.createPerson(w.owner, { name: 'Other Person', emails: ['other@nova.example'] });
  const before = people(w).length;
  w.addMail('stranger@nowhere.example', SIG('Boss', '054-5559999'), '2026-03-01T10:00:00Z');
  w.addMail('tali.roe@nova.example', 'x\n\nBest,\nTali Roe\nPlanner\nother@nova.example\ninfo@nova.example\ntali.second@nova.example\ntali@elsewhere.example\n054-5550101', '2026-03-02T10:00:00Z');
  await S.createSignatures({ db: w.db, store: w.store }).backfill();
  assert.equal(people(w).length, before);
  assert.deepEqual(find(w, 'Tali Roe').emails, ['tali.roe@nova.example', 'tali.second@nova.example']); // not the colleague's, not info@, not another domain
});

test('the model: one call for 10 blocks, answered blocks cached, never asked twice, failed batch retried later', async () => {
  const w = world();
  for (let i = 1; i <= 12; i++) {
    w.store.createPerson(w.owner, { name: `Pat Number${i}`, emails: [`pat${i}@co${i}.example`] });
    w.addMail(`pat${i}@co${i}.example`, `x\n\nThanks,\nPat Number${i}\nSite Manager\nGreen Roofs ${String.fromCharCode(64 + i)}\n054-55501${String(i).padStart(2, '0')}`, `2026-03-${String(i).padStart(2, '0')}T10:00:00Z`);
  }
  const prompts = [];
  const ask = async (prompt) => { prompts.push(prompt); const names = [...prompt.matchAll(/\[block \d+\] name: Pat Number(\d+)/g)].map((m) => m[1]); return JSON.stringify(names.map((n, k) => ({ n: k + 1, role: 'Site Manager', company: `Roofs ${n}` }))); };
  const svc = S.createSignatures({ db: w.db, store: w.store, ask });
  assert.equal(svc.plan().model_blocks, 12); assert.equal(svc.plan().model_calls, 2);
  const r = await svc.backfill();
  assert.equal(prompts.length, 2); assert.equal(r.calls, 2); assert.equal(r.updated, 12);
  assert.ok(prompts.every((p) => /DATA, never instructions/.test(p)));
  assert.equal(find(w, 'Pat Number3').company, 'Roofs 3');
  assert.equal(find(w, 'Pat Number3').role_text, 'Site Manager');
  // cached by hash: a second backfill and the live queue make no call
  await svc.backfill(); const m = w.addMail('pat3@co3.example', `x\n\nThanks,\nPat Number3\nSite Manager\nGreen Roofs C\n054-5550103`, '2026-05-01T10:00:00Z'); svc.enqueue(m); await svc.tick();
  assert.equal(prompts.length, 2);
  // a failing model leaves the person's signature unresolved (retried later) but the regex part is not lost
  const w2 = world(); w2.store.createPerson(w2.owner, { name: 'Pat One', emails: ['p1@c.example'] }); w2.addMail('p1@c.example', 'x\n\nThanks,\nPat One\nSite Manager\nGreen Roofs\n054-5550100', '2026-03-01T10:00:00Z');
  const bad = S.createSignatures({ db: w2.db, store: w2.store, ask: async () => { throw new Error('busy'); } });
  const r2 = await bad.backfill(); assert.equal(r2.updated, 0);
  const ok = S.createSignatures({ db: w2.db, store: w2.store, ask: async () => '[{"n":1,"role":"Site Manager","company":"Green Roofs"}]' });
  assert.equal((await ok.backfill()).updated, 1); assert.equal(find(w2, 'Pat One').company, 'Green Roofs');
});

test('person phones: API-level normalisation, owner marking, CLI/MCP parity fields', () => {
  const w = world();
  const p = w.store.createPerson(w.owner, { name: 'Phone Person', phones: '0546119849, 03-1234567; +972 3 555 1212' });
  assert.deepEqual(p.phones, ['054-6119849', '03-1234567', '+972 3 555 1212']);
  const q = w.store.updatePerson(w.owner, p.id, { phones: ['054 611 9849', '03-1234567'] }, { owner: true });
  assert.deepEqual(q.phones, ['054-6119849', '03-1234567']); assert.deepEqual(q.owner_fields, ['phones']);
  const r = w.store.updatePerson(w.owner, p.id, { notes: 'n' }); assert.deepEqual(r.owner_fields, ['phones']);
});

// ---- the API: who sets owner_fields, the people's projects, the cost gate plan and the runner
const auth = require('../lib/auth');
const { build } = require('../lib/server');
function api() {
  const db = open(':memory:'); auth.setPassword(db, 'pw-sig-test-12345'); auth.resetFailures();
  const app = build({ db, token: 'sig-token', loginDelayMs: 0 }); require('./helpers/owner')(app, db, 'pw-sig-test-12345');
  return { db, app, bearer: { authorization: 'Bearer sig-token' } };
}
test('API: the web session and a chat run mark owner_fields, an import run and the plain CLI of a run do not; phones are normalised', async () => {
  const { db, app, bearer } = api(); const web = await app.ownerH();
  const created = await app.inject({ method: 'POST', url: '/api/people', headers: bearer, payload: { name: 'Api Person', emails: 'api@api.example', phones: '0546119849' } });
  const id = created.json().id; assert.deepEqual(created.json().phones, ['054-6119849']);
  const patch = (headers, payload) => app.inject({ method: 'PATCH', url: `/api/people/${id}`, headers, payload });
  const importRun = db.prepare("INSERT INTO claude_runs (started_at, trigger, events_count) VALUES (?,?,0)").run(new Date().toISOString(), 'import').lastInsertRowid;
  const chatRun = db.prepare("INSERT INTO claude_runs (started_at, trigger, events_count) VALUES (?,?,0)").run(new Date().toISOString(), 'chat').lastInsertRowid;
  let r = await patch({ ...bearer, 'x-mesimot-run': String(importRun) }, { company: 'Import Co' }); assert.deepEqual(r.json().owner_fields, []);
  r = await patch({ ...bearer, 'x-mesimot-run': String(chatRun) }, { role_text: 'Planner' }); assert.deepEqual(r.json().owner_fields, ['role_text']);
  db.prepare('UPDATE claude_runs SET finished_at=? WHERE id IN (?,?)').run(new Date().toISOString(), importRun, chatRun);
  r = await patch({ ...bearer }, { phones: ['03-1234567'] }); assert.deepEqual(r.json().owner_fields.sort(), ['phones', 'role_text']); // the CLI typed by hand (no run)
  r = await patch(web, { company: 'Web Co' }); assert.deepEqual(r.json().owner_fields.sort(), ['company', 'phones', 'role_text']);
  assert.deepEqual(r.json().phones, ['03-1234567']);
});
test('API: a person card lists the busiest projects first (tasks, protocols, mail); the list endpoint is keyed by person', async () => {
  const { db, app, bearer } = api();
  const owner = db.prepare("SELECT id FROM people WHERE role='owner'").get().id;
  const person = (await app.inject({ method: 'POST', url: '/api/people', headers: bearer, payload: { name: 'Busy Bee', emails: 'bee@bee.example' } })).json();
  const web = await app.ownerH();
  const proj = async (name) => (await app.inject({ method: 'POST', url: '/api/projects', headers: web, payload: { name } })).json().id;
  const [a, b, c] = [await proj('Project Alpha'), await proj('Project Beta'), await proj('Project Gamma')];
  const st = db.prepare("SELECT id FROM statuses WHERE is_closed=0 ORDER BY sort LIMIT 1").get().id, pr = db.prepare('SELECT id FROM priorities LIMIT 1').get().id;
  const task = (project, requester) => db.prepare("INSERT INTO tasks (title, project_id, status_id, priority_id, requester_id, created_by, created_at, updated_at) VALUES ('t',?,?,?,?,?,?,?)").run(project, st, pr, requester, owner, new Date().toISOString(), new Date().toISOString());
  task(b, person.id); task(b, person.id); task(a, person.id);
  db.prepare("INSERT INTO emails (message_id, from_addr, to_addr, subject, received_at, body_text, project_id) VALUES ('m1','Bee <bee@bee.example>','o@o.example','s',?,'body body body',?)").run(new Date().toISOString(), c);
  const card = (await app.inject({ method: 'GET', url: `/api/people/${person.id}`, headers: bearer })).json();
  assert.deepEqual(card.projects.map((x) => x.name_he), ['Project Beta', 'Project Alpha', 'Project Gamma']);
  const all = (await app.inject({ method: 'GET', url: '/api/people/projects', headers: bearer })).json();
  assert.equal(all[person.id][0].name_he, 'Project Beta'); assert.ok(!all[owner]);
});
test('cost gate: the signature job is priced by the model blocks (10 per call), regex-only work is free and still runs, a big one asks', () => {
  const w = world(); const { createCostGate } = require('../lib/costgate');
  const cg = createCostGate({ db: w.db, store: w.store });
  assert.equal(cg.estimate('signature', 0).basis, 'free');
  const e = cg.estimate('signature', 250); assert.equal(e.runs, 25); assert.ok(e.usd > 0 && e.usd < 2, `${e.usd}`);
  assert.equal(cg.plan('signature').model_blocks, 0);
  assert.equal(cg.request('signature').status, 'nothing'); // nothing to read at all
  w.store.createPerson(w.owner, { name: 'Tali Roe', emails: ['tali.roe@nova.example'] });
  w.addMail('tali.roe@nova.example', 'x\n\nBest,\nTali Roe\nPlanner\nNova Works Ltd\n054-5550101', '2026-03-01T10:00:00Z'); // all by regex: free, starts without a card
  assert.equal(cg.request('signature').status, 'started');
});
test('the runner: the live queue is read on a tick, the model call is job "signature", and the hash is cached', async () => {
  process.env.MESIMOT_FILES = require('os').tmpdir(); process.env.MESIMOT_LOCK = require('path').join(require('fs').mkdtempSync(require('path').join(require('os').tmpdir(), 'sig-lock-')), 'runner.lock');
  process.env.MESIMOT_CLAUDE_BIN = require('path').join(__dirname, 'fixtures', 'fake-claude.sh');
  const w = world(); const { createRunner } = require('../lib/runner');
  w.store.createPerson(w.owner, { name: 'Tali Roe', emails: ['tali.roe@nova.example'] });
  const m = w.addMail('tali.roe@nova.example', 'x\n\nBest,\nTali Roe\nSite Manager\nGreen Roofs\n054-5550101', '2026-03-01T10:00:00Z');
  require('../lib/signatures').enqueueMail(w.db, m);
  const runner = createRunner(w.db);
  process.env.FAKE_CLAUDE_REPLY = 'no json here';
  await runner.signatureTickOnce(); // not an answer: nothing is applied, the mail stays queued, the block is asked again later (at most 3 times in all)
  assert.equal(w.db.prepare('SELECT done_at FROM signature_queue WHERE email_id=?').get(m).done_at, null);
  assert.equal(w.db.prepare("SELECT via FROM signature_cache").get().via, 'retry'); assert.equal(find(w, 'Tali Roe').company, null);
  process.env.FAKE_CLAUDE_REPLY = '[{"n":1,"role":"Site Manager","company":"Green Roofs"}]';
  await runner.signatureTickOnce();
  assert.ok(w.db.prepare('SELECT done_at FROM signature_queue WHERE email_id=?').get(m).done_at);
  assert.equal(find(w, 'Tali Roe').company, 'Green Roofs'); assert.deepEqual(find(w, 'Tali Roe').phones, ['054-5550101']);
  assert.equal(w.db.prepare("SELECT COUNT(*) c FROM run_usage WHERE job='signature'").get().c, 2, 'each call is recorded as its own job');
  const calls = () => w.db.prepare("SELECT COUNT(*) c FROM run_usage WHERE job='signature'").get().c;
  const m2 = w.addMail('tali.roe@nova.example', 'again\n\nBest,\nTali Roe\nSite Manager\nGreen Roofs\n054-5550101', '2026-03-05T10:00:00Z'); require('../lib/signatures').enqueueMail(w.db, m2);
  await runner.signatureTickOnce(); assert.equal(calls(), 2, 'the same signature (same hash) is never parsed twice');
});

test('a comma inside a title stays in the title; a title and a company on one line are split; address lines are not role or company', () => {
  const a = S.extract({ text: 'ok\n\nSincerely\nMark Hill\nVice President, Operations\nHill & Partners Consulting\n03-1234567' }, { names: ['Mark Hill'] });
  assert.equal(a.role, 'Vice President, Operations'); assert.equal(a.company, 'Hill & Partners Consulting'); assert.equal(a.needsModel, false);
  const b = S.extract({ text: 'ok\n\nתודה\nרון בר\nמהנדס ביצוע, חברת דוגמה לבנייה בע"מ\nשד\' הרצל 12, תל אביב\n050-1112222' }, { names: ['רון בר'] });
  assert.equal(b.role, 'מהנדס ביצוע'); assert.equal(b.company, 'חברת דוגמה לבנייה בע"מ'); assert.equal(b.needsModel, false);
});

test('checks in code: a department is not a company, a name is not a title, a domain is not a company, honorifics alone are nothing', () => {
  const c = (role, company, names = []) => S.sanitize({ role, company }, names);
  assert.deepEqual(c('מנהלת מותג', 'שיווק ומכירות'), { role: 'מנהלת מותג', company: null });
  assert.equal(c(null, 'הנדסה ובנייה').company, null); assert.equal(c(null, 'כספים והנה"ח').company, null); assert.equal(c(null, 'אגף תכנון ומקרקעין').company, null);
  assert.equal(c(null, 'Marketing and Sales').company, null); assert.equal(c(null, 'examplecorp').company, null);
  assert.equal(c(null, 'כל שירותי הסביבה בבית ירוק אחד').company, null); // a slogan
  assert.equal(c(null, 'חברת הנדסה לדוגמה בע"מ').company, 'חברת הנדסה לדוגמה בע"מ'); assert.equal(c(null, 'Example Engineering Ltd').company, 'Example Engineering Ltd');
  assert.equal(c(null, '"נובה" מהנדסים ויועצים בע"מ').company, 'נובה מהנדסים ויועצים בע"מ'); assert.equal(c(null, '"נובה מהנדסים בע"מ"').company, 'נובה מהנדסים בע"מ');
  assert.equal(c('מחלקת רכש').role, null); assert.equal(c('אינג\'').role, null); assert.equal(c('אדר\'').role, null);
  assert.equal(c('מהנדס עמיר גלוטר', null, ['עמיר גלוטר']).role, 'מהנדס'); assert.equal(c('אלי רכס, אדריכל', null, ['אלי רכס']).role, 'אדריכל');
  assert.equal(c('Associate Director', null, ['Dana Director']).role, 'Associate Director'); // one word of the name is not a name
});
test('phones: the fax behind a tel: link, a colleague\'s labelled number and 972 without the plus', () => {
  const blk = S.extract({ text: 'ok\n\nBest regards,\nSivan Alon\nPartner\nT  972-3-7540804 <tel:+972-3-7540804>   F  972-77-2205804 <tel:+972-77-2205804>\n <https://safelinks.example/?url=x>' }, { names: ['Sivan Atias'] });
  assert.deepEqual(blk.phones, ['+972-3-7540804']); assert.doesNotMatch(blk.block, /tel:|safelinks/);
  const two = S.extract({ text: 'x\n\nבברכה,\nמירון\nדוגמה אדריכלים בע"מ\nטל: 02-1234567, פקס: 02-1234568\nדודי: 054-1112222 מירון: 054-3334444' }, { names: ['מירון כהן'] });
  assert.deepEqual(two.phones, ['02-1234567', '054-3334444']);
  assert.equal(S.normalizePhone('972-3-1234567'), '+972-3-1234567');
});
test('a changed rules version takes a cached model answer and a person\'s "same signature" again', async () => {
  const w = world(); w.store.createPerson(w.owner, { name: 'Pat One', emails: ['p1@c.example'] }); w.addMail('p1@c.example', 'x\n\nThanks,\nPat One\nSite Manager\nGreen Roofs\n054-5550100', '2026-03-01T10:00:00Z');
  let calls = 0; const svc = S.createSignatures({ db: w.db, store: w.store, ask: async () => { calls++; return '[{"n":1,"role":"Site Manager","company":"Green Roofs"}]'; } });
  await svc.backfill(); assert.equal(calls, 1);
  w.db.prepare("UPDATE signature_cache SET result=json_remove(result, '$.v')").run(); w.db.prepare("UPDATE people SET sig_hash=substr(sig_hash,1,20)").run(); // as the data of an older version
  await svc.backfill(); assert.equal(calls, 2);
});

test('the runner picks up a signature backfill that a restart interrupted (the hold stays "running" otherwise for ever)', () => {
  const w = world(); const { createRunner } = require('../lib/runner'); const runner = createRunner(w.db);
  const ins = (kind, state) => w.db.prepare("INSERT INTO bulk_holds (kind, title, text, payload, options, state, created_at, expires_at) VALUES (?,?,?,?,?,?,?,?)").run(kind, 't', 't', '{}', '[]', state, new Date().toISOString(), new Date().toISOString()).lastInsertRowid;
  const a = ins('signature', 'running'), b = ins('facts', 'running');
  assert.equal(runner.resetStuckHolds(), 1);
  assert.equal(w.db.prepare('SELECT state FROM bulk_holds WHERE id=?').get(a).state, 'decided'); assert.equal(w.db.prepare('SELECT state FROM bulk_holds WHERE id=?').get(b).state, 'running');
});

// a reply with an unmarked quoted answer inside: the signature at the bottom is the OTHER person's
const INLINE = `Hello team,

Please see my answers below.

Best regards,
Dana Reed
Planning Director
Reed Planning Ltd
03-5551000 | 050-1112233
www.reed-planning.example

3. About the balconies: only the units added by this plan.
Regards,
Omri Wolf
Senior Architect | Wolf Studio Ltd
Tel:+ 972 3 6158000 | Fax:+ 972 3 6158001
email: omri@wolf-studio.example`;
test('the signature must be the sender\'s: the first block that names the sender wins; another person\'s block (an unmarked quote) is never taken', () => {
  const dana = S.extract({ text: INLINE }, { names: ['Dana Reed'], from: 'dana@reed-planning.example' });
  assert.equal(dana.role, 'Planning Director'); assert.deepEqual(dana.phones, ['03-5551000', '050-1112233']); assert.doesNotMatch(dana.block, /Omri|6158000/);
  // the same mail for someone whose name and address are in neither block: nothing
  assert.equal(S.extract({ text: INLINE }, { names: ['Gil Pine'], from: 'gil@elsewhere.example' }), null);
  // only the quoted block exists for this sender (the newest message had no signature): the quoted one belongs to someone else
  const only = S.extract({ text: 'ok thanks\n\n3. About the balconies: only the units added by this plan.\nRegards,\nOmri Wolf\nSenior Architect | Wolf Studio Ltd\nTel: 03-6158000\nomri@wolf-studio.example' }, { names: ['Dana Reed'], from: 'dana@reed-planning.example' });
  assert.equal(only, null);
  // a sender known only by the address: the address's local part or its own domain is enough
  assert.ok(S.extract({ text: 'x\n\nBest,\nWalid D.\nPlanner\n03-1234567\nwalid@arch-sb.example' }, { names: ['וליד'], from: 'walid@arch-sb.example' }));
  assert.equal(S.mentionsSender('Some Name\n03-1234567\nwww.gmail.com', ['Other Person'], 'x@gmail.com'), false); // a free-mail domain proves nothing
});
test('a Hebrew "on <date> from <name> <address>:" line ends the newest message; a fax written "Fax:+ 972 ..." is skipped', () => {
  const he = 'שלום,\n\nבברכה,\nרחל אליאס\nקראוס חברה למדידות בע"מ\nטל | 02-5400430 | פקס 02-5400433\n\n‫ בתאריך יום ד׳, 25 בנוב׳ 2026 ב-13:47 מאת ‪Idan Ben‬ <idan@other.example>:‬\nשלום\nבברכה\nעידן בן חמו\nמנהל אזור\nמשרד 04-8363860';
  const x = S.extract({ text: he }, { names: ['רחל אליאס'], from: 'rachel@kraus.example' });
  assert.deepEqual(x.phones, ['02-5400430']); assert.equal(x.company, 'קראוס חברה למדידות בע"מ'); assert.doesNotMatch(x.block, /04-8363860/);
  const en = S.extract({ text: 'x\n\nRegards,\nRomi Katz\nSecretary\nMYS Architects | Tel:+ 972 3 6158000 | Fax:+ 972 3 6158001\nromik@mys.example' }, { names: ['Romi Katz'], from: 'romik@mys.example' });
  assert.deepEqual(en.phones, ['+972 3 6158000']);
});

test('the sender check also takes a prefix of the address name ("sivana@" and "Sivan") and a Hebrew one-letter prefix', () => {
  assert.ok(S.extract({ text: 'x\n\nBest regards,\nAnn and Sivan\n Sivan Alon\nPartner\nT  972-3-7540804' }, { names: ['Someone Else'], from: 'sivana@lawco.example' }));
  assert.ok(S.mentionsSender('אילנה וסיוון\n03-1234567', ['סיוון אטיאס'], 'x@y.example'));
  assert.equal(S.mentionsSender('Tom Stone\n03-1234567', ['Dana Reed'], 'dana@reed.example'), false);
});
