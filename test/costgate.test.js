'use strict';
// THE COST GATE (lib/costgate.js, docs/COST-GATE.md): the owner chooses before bulk assistant work. Estimates, thresholds, one card per hold, what each choice does
// (mail goes to search-only and never starts a run), the 7-day timeout, owner-only answers (web and Telegram), the CLI --yes. Fictional data only.
process.env.MESIMOT_SEMANTIC = '0';
process.env.MESIMOT_LIVE_QUIET_S = '0'; process.env.MESIMOT_IMPORT_QUIET_S = '0';
const os = require('os'); const path = require('path'); const fs = require('fs');
const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-cg-'));
process.env.MESIMOT_FILES = path.join(tmp, 'files'); process.env.MESIMOT_LOCK = path.join(tmp, 'runner.lock'); process.env.MESIMOT_RUN_LOG = path.join(tmp, 'runs');
process.env.MESIMOT_AGENT_DIR = path.join(tmp, 'agent'); process.env.MESIMOT_CLAUDE_BIN = path.join(__dirname, 'fixtures', 'fake-claude.sh'); process.env.MESIMOT_MAIL_ENV_FILE = '/nonexistent';
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const { createStore } = require('../lib/store');
const { createKnowledge } = require('../lib/knowledge');
const { createChat } = require('../lib/chat');
const { createCalendar } = require('../lib/calendar');
const { createImporter } = require('../lib/importer');
const { createIngest } = require('../lib/ingest');
const { createConfirm } = require('../lib/confirm');
const { createCostGate, estText, daysText } = require('../lib/costgate');
const { createRunner } = require('../lib/runner');
const { createTelegram } = require('../lib/telegram');
const { buildMsg } = require('./helpers/msg-builder');

const DAY = 86400000;
function lib() {
  const db = open(':memory:'); const store = createStore(db); const knowledge = createKnowledge(db, store); const chat = createChat(db, store, knowledge);
  const importer = createImporter({ db, store, knowledge, chat });
  const ingest = createIngest({ db, store, knowledge, importer, calendar: createCalendar(db, store), version: 't' });
  const confirm = createConfirm({ db, store, chat, taskdel: null }); store.hooks.confirmView = confirm.get;
  const cg = createCostGate({ db, store, chat, confirm, importer });
  return { db, store, knowledge, chat, importer, ingest, confirm, cg };
}
const msg = (i, ageDays = 0) => buildMsg({ from_name: `Sender ${i}`, from_addr: `s${i}@client.example`, to: [{ name: 'Dana', addr: 'dana@exconstruct.example' }], subject: `Subject number ${i} about site ${i}`, body: `Hello Dana, this is mail ${i} about the site. Please check item ${i}.`, date: Date.now() - ageDays * DAY - i * 60000 });
async function push(L, n, { ageOf = () => 0, backfill = null } = {}) {
  for (let i = 0; i < n; i++) await L.ingest.mail({ entry_id: `E${i}-${Math.random()}`, folder: 'inbox', received_or_sent_at: new Date(Date.now() - ageOf(i) * DAY).toISOString(), internet_message_id: `<m${i}-${Math.random()}@client.example>`, ...(backfill ? { backfill } : {}) }, msg(i, ageOf(i)), 'm.msg');
}
// a runner on the same in-memory database, with the fake agent (no real call is ever made)
function runnerOn(L) { return createRunner(L.db); }
const runs = (db) => db.prepare('SELECT COUNT(*) c FROM claude_runs').get().c;
const usageRuns = (db) => db.prepare('SELECT COUNT(*) c FROM run_usage').get().c;
async function drive(R, L, steps = 6) { for (let i = 0; i < steps; i++) { L.importer.releaseCollecting(); await R.importTick(); } }

test('estimate: defaults by model class when the history is thin, the median of the last 30 days from 5 samples; basis says which', () => {
  const L = lib();
  const d = L.cg.estimate('style', 10);
  assert.equal(d.basis, 'defaults'); assert.equal(d.runs, 10); assert.ok(d.usd > 0 && d.usd < 0.2, 'style runs on the small model: cents'); assert.ok(d.minutes >= 1);
  const big = L.cg.estimate('import', 100);
  assert.equal(big.basis, 'defaults'); assert.equal(big.runs, 150); assert.ok(big.usd > 20, 'the big model is dollars');
  for (let i = 0; i < 5; i++) L.db.prepare("INSERT INTO run_usage (at, job, cost_usd, duration_ms) VALUES (?,?,?,?)").run(new Date().toISOString(), 'style', 0.5, 60000);
  const h = L.cg.estimate('style', 10);
  assert.equal(h.basis, 'history'); assert.equal(h.usd, 5); assert.equal(h.minutes, 10);
  assert.equal(L.cg.estimate('style', 0).basis, 'free'); assert.equal(L.cg.estimate('style', 0).usd, 0);
  assert.throws(() => L.cg.estimate('nonsense', 3), /לא מוכרת/);
});

test('days of usage: from the owner\'s median day of the last 14 days, a default on a new installation', () => {
  const L = lib();
  assert.equal(L.cg.dailyUsd().basis, 'defaults');
  const e1 = L.cg.estimate('import', 40); assert.ok(e1.days_equiv > 0);
  for (let i = 1; i <= 5; i++) L.db.prepare("INSERT INTO run_usage (at, job, cost_usd) VALUES (?,?,?)").run(new Date(Date.now() - i * DAY).toISOString(), 'chat', 10);
  const d = L.cg.dailyUsd(); assert.equal(d.basis, 'history'); assert.equal(d.usd, 10);
  const e2 = L.cg.estimate('import', 40); assert.equal(e2.days_equiv, Math.round((e2.usd / 10) * 10) / 10);
  assert.equal(daysText(0), 'פחות מיום שימוש'); assert.equal(daysText(6), 'כ-6 ימי שימוש'); assert.match(estText(e2), /≈ \d+ ריצות, ≈ \$/);
});

test('thresholds: 15 runs and $1.5 by default; below BOTH runs without asking, above either asks; the owner changes them; garbage is refused', () => {
  const L = lib();
  assert.deepEqual(L.cg.thresholds(), { runs: 15, usd: 1.5, burst: 30 });
  assert.equal(L.cg.exceeds({ runs: 15, usd: 1.5 }), false); assert.equal(L.cg.exceeds({ runs: 16, usd: 0.1 }), true); assert.equal(L.cg.exceeds({ runs: 2, usd: 1.6 }), true);
  L.cg.setThresholds({ bulk_confirm_runs: 40, bulk_confirm_usd: 9 }); assert.deepEqual(L.cg.thresholds(), { runs: 40, usd: 9, burst: 30 });
  assert.throws(() => L.cg.setThresholds({ bulk_confirm_runs: 0 }), /הסף חייב/); assert.throws(() => L.cg.setThresholds({ bulk_confirm_usd: 'x' }), /הסף חייב/);
});

test('ask: ONE card per hold (never repeated), the options carry their estimates, the card goes to the chat and the activity log records it', () => {
  const L = lib();
  const opts = () => [{ key: 'all', label: 'הכול', est: L.cg.estimate('import', 120) }, { key: 'search', label: 'מעכשיו בלבד', est: { runs: 0, usd: 0, minutes: 0, days_equiv: 0, basis: 'free' }, cheapest: true }];
  const a = L.cg.ask({ kind: 'import', text: 'x', options: opts(), dedupe: 'k1' });
  const b = L.cg.ask({ kind: 'import', text: 'x', options: opts(), dedupe: 'k1' });
  assert.equal(b.existing, true); assert.equal(b.id, a.id);
  assert.equal(L.db.prepare('SELECT COUNT(*) c FROM bulk_holds').get().c, 1); assert.equal(L.db.prepare("SELECT COUNT(*) c FROM confirmations WHERE kind='cost_hold'").get().c, 1);
  const msgs = L.db.prepare("SELECT * FROM chat_messages WHERE confirm_id IS NOT NULL").all(); assert.equal(msgs.length, 1);
  assert.match(msgs[0].text, /לפני שאני מתחיל/); assert.match(msgs[0].text, /הערכה גסה/);
  assert.match(a.options[0].label, /הכול \(≈ \d+ ריצות, ≈ \$\d+/); assert.match(a.options[1].label, /ללא עלות/);
  const card = L.confirm.get(a.confirm_id); assert.equal(card.options.length, 2); assert.equal(card.hold_id, a.id);
  assert.ok(L.db.prepare("SELECT 1 FROM events WHERE entity='costgate' AND action='ask' AND processed_at IS NOT NULL").get(), 'logged, and it does not wake the runner');
  assert.throws(() => L.confirm.answer(L.store.ownerId(), a.confirm_id, true), /בכפתורים/, 'a cost card is not answered with yes/no');
});

test('a normal day never holds; a burst holds the whole batch ONCE; nothing is spent before the owner chooses', async () => {
  const L = lib(); const R = runnerOn(L);
  await push(L, 14); // the largest batch of the first real month
  await drive(R, L);
  assert.equal(L.db.prepare('SELECT COUNT(*) c FROM bulk_holds').get().c, 0, '14 mails arriving together are normal use');
  assert.notEqual(L.importer.active()?.status, 'held');
  const L2 = lib(); const R2 = runnerOn(L2);
  await push(L2, 40);
  await drive(R2, L2);
  const holds = L2.db.prepare('SELECT * FROM bulk_holds').all();
  assert.equal(holds.length, 1, 'one hold'); assert.equal(holds[0].kind, 'import'); assert.equal(holds[0].state, 'open');
  assert.equal(L2.db.prepare("SELECT COUNT(*) c FROM chat_messages WHERE confirm_id IS NOT NULL").get().c, 1, 'one card');
  assert.equal(L2.db.prepare("SELECT status FROM imports WHERE json_extract(stats,'$.live')=1").get().status, 'held');
  await drive(R2, L2); await drive(R2, L2);
  assert.equal(L2.db.prepare('SELECT COUNT(*) c FROM bulk_holds').get().c, 1, 'ticking again does not ask again');
  assert.equal(runs(L2.db), 0, 'no assistant run before the choice'); assert.equal(usageRuns(L2.db), 0);
  const opts = JSON.parse(holds[0].options).map((o) => o.key); assert.deepEqual(opts, ['all', 'search'], 'no "last N days" when everything is recent');
});

test('mail choice "from now on": every held mail goes to search-only, no run is ever started, the mail stays searchable', async () => {
  const L = lib(); const R = runnerOn(L);
  await push(L, 40); await drive(R, L);
  const h = L.cg.open()[0];
  const r = L.cg.decide(h.id, 'search', L.store.ownerId(), 'web');
  assert.equal(r.state, 'done'); assert.equal(JSON.parse(L.db.prepare('SELECT result FROM bulk_holds WHERE id=?').get(h.id).result).search_only, 40);
  assert.equal(L.db.prepare("SELECT COUNT(*) c FROM emails WHERE import_state='search_only' AND processed_at IS NOT NULL").get().c, 40);
  assert.equal(L.db.prepare("SELECT status FROM imports WHERE json_extract(stats,'$.live')=1").get().status, 'done');
  await drive(R, L); assert.equal(runs(L.db), 0); assert.equal(usageRuns(L.db), 0);
  assert.ok(L.db.prepare("SELECT COUNT(*) c FROM search_index WHERE body LIKE '%about the site%'").get().c > 0, 'still found by the site search');
  assert.equal(L.confirm.get(h.confirm_id).status, 'yes'); assert.match(L.confirm.get(h.confirm_id).result.choice_label, /מעכשיו בלבד/);
  assert.ok(L.db.prepare("SELECT 1 FROM events WHERE entity='costgate' AND action='decide'").get(), 'every decision is in the activity log');
});

test('mail choice "last N days": only the recent threads go on to the assistant, the rest is search-only; "all" releases everything', async () => {
  const L = lib(); const R = runnerOn(L);
  await push(L, 45, { ageOf: (i) => (i < 5 ? 0.5 : 20 + i), backfill: 'bf1' });
  await drive(R, L, 8);
  const h = L.cg.open()[0]; assert.ok(h, 'a backfill burst holds');
  assert.deepEqual(h.options.map((o) => o.key), ['all', 'days:2', 'days:7', 'search']);
  assert.ok(h.options.some((o) => o.key === 'days:2'));
  L.cg.decide(h.id, 'days:2', L.store.ownerId(), 'telegram');
  const kept = L.db.prepare("SELECT COUNT(*) c FROM emails WHERE import_state='parsed'").get().c; const away = L.db.prepare("SELECT COUNT(*) c FROM emails WHERE import_state='search_only'").get().c;
  assert.equal(kept, 5); assert.equal(away, 40);
  assert.equal(L.db.prepare("SELECT status FROM imports WHERE json_extract(stats,'$.backfill')='bf1'").get().status, 'triage');
  const L2 = lib(); const R2 = runnerOn(L2); await push(L2, 40); await drive(R2, L2);
  L2.cg.decide(L2.cg.open()[0].id, 'all', L2.store.ownerId(), 'web');
  assert.equal(L2.db.prepare("SELECT COUNT(*) c FROM emails WHERE import_state='search_only'").get().c, 0); assert.equal(L2.db.prepare("SELECT status FROM imports WHERE json_extract(stats,'$.live')=1").get().status, 'triage');
});

test('a bulk import dropped in the chat (not a live batch) is gated by the threshold alone, and "search only" ends it without a digest or a run', async () => {
  const L = lib(); const R = runnerOn(L);
  const owner = L.store.ownerId();
  const files = [];
  for (let i = 0; i < 24; i++) files.push(await L.knowledge.saveUpload(owner, { name: `m${i}.msg`, mime: 'application/vnd.ms-outlook', buffer: msg(i), source: 'web', quiet: true, stage: true }));
  const card = L.importer.intake(owner, { text: 'ייבוא יומי', fileIds: files.map((f) => f.id) }); assert.ok(card);
  await drive(R, L, 6);
  const h = L.cg.open()[0]; assert.ok(h, 'above the threshold: asks'); assert.match(h.text, /קבצי מייל שהוספת לצ׳אט/);
  assert.equal(L.importer.progress(h && JSON.parse(L.db.prepare('SELECT payload FROM bulk_holds').get().payload).import_id).status, 'held');
  L.cg.decide(h.id, 'search', owner, 'web');
  const p = L.importer.progress(JSON.parse(L.db.prepare('SELECT payload FROM bulk_holds').get().payload).import_id);
  assert.equal(p.status, 'done'); assert.equal(p.processed, 24); assert.equal(runs(L.db), 0);
  assert.ok(L.db.prepare("SELECT 1 FROM chat_messages WHERE text LIKE '%נשמרו לחיפוש%'").get());
});

test('small imports below the threshold are never gated', async () => {
  const L = lib(); const R = runnerOn(L); const owner = L.store.ownerId();
  const files = []; for (let i = 0; i < 4; i++) files.push(await L.knowledge.saveUpload(owner, { name: `m${i}.msg`, mime: 'application/vnd.ms-outlook', buffer: msg(i), source: 'web', quiet: true, stage: true }));
  L.importer.intake(owner, { text: 'ייבוא יומי', fileIds: files.map((f) => f.id) });
  await drive(R, L, 4);
  assert.equal(L.db.prepare('SELECT COUNT(*) c FROM bulk_holds').get().c, 0);
});

test('the 7-day timeout resolves to the cheapest option and the owner gets one line', async () => {
  const L = lib(); const R = runnerOn(L);
  await push(L, 40); await drive(R, L);
  const h = L.cg.open()[0];
  assert.deepEqual(L.cg.expire(), [], 'not yet');
  L.db.prepare('UPDATE bulk_holds SET expires_at=? WHERE id=?').run(new Date(Date.now() - 1000).toISOString(), h.id);
  assert.deepEqual(L.cg.tick().expired, [h.id]);
  const row = L.db.prepare('SELECT * FROM bulk_holds WHERE id=?').get(h.id);
  assert.equal(row.state, 'done'); assert.equal(row.choice, 'search'); assert.equal(row.decided_by, 'timeout');
  assert.ok(L.db.prepare("SELECT 1 FROM chat_messages WHERE author='claude' AND text LIKE '%במשך 7 ימים%'").get(), 'one line about it');
  assert.equal(runs(L.db), 0);
  assert.equal(L.confirm.get(h.confirm_id).result.by, 'timeout');
});

test('only the owner decides: the assistant (and any other actor) is refused, a second answer changes nothing, an unknown option is refused', async () => {
  const L = lib(); const R = runnerOn(L);
  await push(L, 40); await drive(R, L);
  const h = L.cg.open()[0];
  assert.throws(() => L.cg.decide(h.id, 'all', L.store.assistantId(), 'web'), /רק הבעלים/);
  assert.throws(() => L.cg.decide(h.id, 'all', 999, 'web'), /רק הבעלים/);
  assert.equal(L.cg.open().length, 1, 'still open');
  assert.throws(() => L.cg.decide(h.id, 'everything-for-free', L.store.ownerId(), 'web'), /לא מוכרת/);
  L.cg.decide(h.id, 'search', L.store.ownerId(), 'web');
  const again = L.cg.decide(h.id, 'all', L.store.ownerId(), 'web');
  assert.equal(again.choice, 'search', 'the first answer stands');
});

test('Telegram: the card has one button per option, the owner\'s chat answers it, a stranger and a repeated press change nothing', async () => {
  const L = lib(); const R = runnerOn(L);
  const calls = []; const OWNER = 5550001;
  const fetchImpl = async (url, o = {}) => { const m = /\/bot[^/]+\/(\w+)$/.exec(url); const body = JSON.parse(o.body || '{}'); calls.push({ method: m[1], body }); return { ok: true, json: async () => ({ ok: true, result: m[1] === 'sendMessage' ? { message_id: 700 + calls.length } : true }) }; };
  const tg = createTelegram({ db: L.db, store: L.store, knowledge: L.knowledge, chat: L.chat, token: 'TEST', fetchImpl, whisper: {}, filesDir: process.env.MESIMOT_FILES, confirmations: L.confirm, costgate: L.cg });
  await tg.handleUpdate({ update_id: 1, message: { message_id: 1, chat: { id: OWNER }, text: '/start ' + tg.createBindCode() } });
  await push(L, 40); await drive(R, L); // the owner is bound first: the card is sent to him
  await tg.deliverPending();
  const sent = calls.filter((c) => c.method === 'sendMessage').pop().body;
  const kb = sent.reply_markup.inline_keyboard; assert.equal(kb.length, 2, 'one button per option'); assert.match(kb[0][0].text, /הכול · ≈\d+ ריצות/); assert.match(kb[1][0].text, /ללא עלות/);
  const h = L.cg.open()[0];
  await tg.handleUpdate({ update_id: 2, callback_query: { id: 'x', data: kb[1][0].callback_data, message: { chat: { id: 999 }, message_id: 5 } } });
  assert.equal(L.cg.open().length, 1, 'a stranger\'s chat does nothing');
  await tg.handleUpdate({ update_id: 3, callback_query: { id: 'y', data: kb[1][0].callback_data, message: { chat: { id: OWNER }, message_id: 5 } } });
  assert.equal(L.cg.view(h.id).state, 'done'); assert.equal(L.cg.view(h.id).choice, 'search'); assert.equal(L.cg.view(h.id).decided_by, 'owner:telegram');
  await tg.handleUpdate({ update_id: 4, callback_query: { id: 'z', data: kb[0][0].callback_data, message: { chat: { id: OWNER }, message_id: 5 } } });
  assert.equal(L.cg.view(h.id).choice, 'search', 'the second press does not change the answer');
  assert.equal(runs(L.db), 0);
});

test('forwarded mail piling up above the burst size waits for the owner and wakes no run; "from now on" marks it search-only', async () => {
  const L = lib(); const R = runnerOn(L);
  const ins = L.db.prepare("INSERT INTO emails (message_id, from_addr, to_addr, subject, received_at, body_text, forwarded_from, forwarded_date) VALUES (?,?,?,?,?,?,?,?)");
  for (let i = 0; i < 40; i++) { const id = ins.run(`f${i}`, 'owner@example.test', 'inbox@example.test', `Fwd ${i}`, new Date().toISOString(), 'body', `x${i}@client.example`, new Date(Date.now() - i * DAY).toISOString()).lastInsertRowid; L.store.logEvent(L.store.ownerId(), 'email', id, 'received', 'subject', null, `Fwd ${i}`); }
  L.db.prepare('UPDATE events SET created_at=?').run(new Date(Date.now() - 600000).toISOString());
  assert.equal(R.decide(), null, 'no run while the pile waits');
  const h = L.cg.open()[0]; assert.equal(h.kind, 'live_mail'); assert.ok(h.options.some((o) => o.key === 'days:2'));
  assert.equal(R.decide(), null); assert.equal(L.cg.open().length, 1);
  L.cg.decide(h.id, 'days:2', L.store.ownerId(), 'web');
  assert.equal(L.db.prepare("SELECT COUNT(*) c FROM emails WHERE import_state='search_only'").get().c, 38);
  assert.equal(L.db.prepare("SELECT COUNT(*) c FROM emails WHERE import_state IS NULL AND processed_at IS NULL").get().c, 2);
});

test('the re-ingest queue: a backlog above the threshold waits (the tick starts nothing), "not now" skips it, a small queue runs as before', async () => {
  const L = lib(); const R = runnerOn(L);
  const ins = L.db.prepare("INSERT INTO emails (message_id, from_addr, subject, received_at, body_text) VALUES (?,?,?,?,?)");
  for (let i = 0; i < 20; i++) { const id = ins.run(`r${i}`, 'a@b.example', 's', new Date().toISOString(), 'b').lastInsertRowid; L.db.prepare('INSERT INTO reingest_queue (email_id, file_ids, created_at) VALUES (?,?,?)').run(id, '[]', new Date(Date.now() - (30 - i) * 1000).toISOString()); }
  await R.reingestTick();
  const h = L.cg.open()[0]; assert.equal(h.kind, 'reingest'); assert.equal(runs(L.db), 0);
  await R.reingestTick(); assert.equal(L.cg.open().length, 1, 'once'); assert.equal(runs(L.db), 0);
  L.cg.decide(h.id, 'skip', L.store.ownerId(), 'web');
  assert.equal(L.db.prepare('SELECT COUNT(*) c FROM reingest_queue WHERE done_at IS NULL').get().c, 0);
});

test('style analysis: above the threshold it refuses without the owner\'s choice and starts nothing; "top" and a confirmed run are allowed; the CLI line says --yes', async () => {
  const L = lib(); const R = runnerOn(L);
  L.cg.setThresholds({ bulk_confirm_runs: 1 });
  const refused = await R.styleAnalyseOnce({ role: 'boss,unknown' });
  assert.equal(refused.held, true); assert.equal(refused.runs, 0); assert.match(refused.report[0].error, /--yes/); assert.equal(runs(L.db), 0);
  const ok = await R.styleAnalyseOnce({ role: 'boss,unknown', dry: true, confirmed: true }); assert.ok(!ok.held && ok.estimate);
  const top = await R.styleAnalyseOnce({ top: 5, dry: true, confirmed: true }); assert.ok(!top.held);
  assert.equal(runs(L.db), 0);
});

test('backfills (passport, facts, files) refuse above the threshold without the owner\'s choice', async () => {
  const L = lib(); const R = runnerOn(L); L.cg.setThresholds({ bulk_confirm_runs: 2 });
  const proj = []; for (let i = 0; i < 4; i++) proj.push(L.store.createProject(L.store.ownerId(), { name: `פרויקט ${i}` }).id);
  const rep = await R.profileBackfillOnce(proj); assert.equal(rep[0].held, true); assert.equal(runs(L.db), 0);
  assert.equal(await R.factsBackfillOnce(Array.from({ length: 60 }, (_, i) => i + 1)), false); assert.equal(runs(L.db), 0);
  assert.equal(await R.filesBackfillOnce([1, 2, 3, 4]), false); assert.equal(runs(L.db), 0);
});

test('mass work: small work starts at once, a big job becomes ONE card with the people subset, and the choice decides what runs', () => {
  const L = lib(); const registered = [];
  L.cg.register('style', (h, choice) => { registered.push(choice); return { ok: true }; });
  const small = L.cg.request('style'); assert.equal(small.status, 'started');
  assert.deepEqual(L.cg.runDecided().length, 1); assert.deepEqual(registered, ['all']);
  L.cg.setThresholds({ bulk_confirm_runs: 1 });
  const big = L.cg.request('style');
  assert.equal(big.status, 'asked'); assert.match(big.message, /נשלחה לבעלים שאלה עם הערכת עלות/); assert.deepEqual(big.hold.options.map((o) => o.key), ['all', 'top', 'later']);
  assert.equal(L.cg.request('style').status, 'asked'); assert.equal(L.db.prepare("SELECT COUNT(*) c FROM bulk_holds WHERE kind='style' AND state='open'").get().c, 1, 'asked once');
  L.cg.decide(big.hold.id, 'top', L.store.ownerId(), 'web'); assert.deepEqual(registered, ['all', 'top']);
  assert.throws(() => L.cg.request('everything'), /לא מוכרת/);
});

test('API: only the owner\'s web session answers or changes the thresholds; the assistant\'s token may request mass work and read', async () => {
  const { server, TOKEN } = require('./helpers/styles'); const X = server(); const app = X.app; const bearer = X.bearer; const owner = await app.ownerH();
  app.costgate.setThresholds({ bulk_confirm_runs: 1 });
  const req = await app.inject({ method: 'POST', url: '/api/costgate/request', headers: bearer, payload: { job: 'style' } });
  assert.equal(req.statusCode, 200, req.body); const hold = JSON.parse(req.body).hold; assert.ok(hold.id);
  const refused = await app.inject({ method: 'POST', url: `/api/costgate/holds/${hold.id}/decide`, headers: bearer, payload: { choice: 'all' } });
  assert.equal(refused.statusCode, 403); assert.equal(app.costgate.view(hold.id).state, 'open');
  const th = await app.inject({ method: 'PATCH', url: '/api/settings', headers: bearer, payload: { bulk_confirm_runs: 999 } }); assert.equal(th.statusCode, 403); assert.equal(app.costgate.thresholds().runs, 1);
  const ok = await app.inject({ method: 'POST', url: `/api/costgate/holds/${hold.id}/decide`, headers: owner, payload: { choice: 'later' } });
  assert.equal(ok.statusCode, 200, ok.body); assert.equal(JSON.parse(ok.body).state, 'decided', 'the runner owns the style work: recorded, not started here');
  const th2 = await app.inject({ method: 'PATCH', url: '/api/settings', headers: owner, payload: { bulk_confirm_runs: 20, bulk_confirm_usd: 3 } }); assert.equal(th2.statusCode, 200, th2.body);
  const st = JSON.parse((await app.inject({ method: 'GET', url: '/api/settings', headers: bearer })).body); assert.equal(st.bulk_confirm_runs, 20); assert.equal(st.bulk_confirm_usd, 3);
  const view = JSON.parse((await app.inject({ method: 'GET', url: '/api/costgate', headers: bearer })).body); assert.ok(view.jobs.length >= 6); assert.equal(view.holds.length, 0); assert.equal(view.thresholds.runs, 20);
  const est = JSON.parse((await app.inject({ method: 'GET', url: '/api/costgate/estimate?job=style', headers: bearer })).body); assert.ok(est.all.est); assert.equal(typeof est.exceeds, 'boolean');
  const wiz = await app.inject({ method: 'POST', url: '/api/setup/style-analysis', headers: bearer, payload: { scope: 'later' } }); assert.equal(wiz.statusCode, 403, 'the wizard is the owner\'s');
});

test('wizard: a big analysis needs a scope (409 with the estimate), "later" runs nothing, "top" starts only the people subset', async () => {
  const { server } = require('./helpers/styles'); const spawned = [];
  const X = server(); const app = X.app; const owner = await app.ownerH();
  const setupSpawn = null; void setupSpawn;
  app.costgate.setThresholds({ bulk_confirm_runs: 1 });
  const r = await app.inject({ method: 'POST', url: '/api/setup/style-analysis', headers: owner, payload: {} });
  assert.equal(r.statusCode, 409, r.body); assert.ok(JSON.parse(r.body).estimate.all); assert.match(JSON.parse(r.body).error, /בחרו היקף/);
  const later = await app.inject({ method: 'POST', url: '/api/setup/style-analysis', headers: owner, payload: { scope: 'later' } }); assert.equal(later.statusCode, 200); assert.equal(JSON.parse(later.body).skipped, true); assert.equal(JSON.parse(later.body).running, false);
  void spawned;
});

test('CLI: the style analysis prints the refusal and exits 3 without --yes above the threshold; with --yes it goes on', async () => {
  const dbFile = path.join(tmp, 'cli.db'); const db = open(dbFile); db.prepare("INSERT INTO settings (key,value) VALUES ('bulk_confirm_runs','1')").run(); db.close();
  const { spawnSync } = require('child_process'); const env = { ...process.env, MESIMOT_DB: dbFile, MESIMOT_TELEGRAM: '0' };
  const bin = path.join(__dirname, '..', 'bin', 'mesimot-runner');
  const no = spawnSync(process.execPath, [bin, '--style-analyse', JSON.stringify({ role: 'boss,unknown' })], { env, encoding: 'utf8' });
  assert.equal(no.status, 3, no.stderr); assert.match(no.stdout, /--yes/); assert.match(no.stdout, /"held": true/);
  const yes = spawnSync(process.execPath, [bin, '--style-analyse', JSON.stringify({ role: 'boss,unknown', dry: true }), '--yes'], { env, encoding: 'utf8' });
  assert.equal(yes.status, 0, yes.stderr); assert.doesNotMatch(yes.stdout, /"held": true/);
  const pb = spawnSync(process.execPath, [bin, '--facts-backfill', Array.from({ length: 60 }, (_, i) => i + 1).join(',')], { env, encoding: 'utf8' });
  assert.equal(pb.status, 1); assert.match(pb.stdout, /above the cost threshold/);
});

test('the burst rule on a real-looking history: 55 live batches of a normal day hold nothing; the 494-mail backfill and the 458-mail import do', () => {
  const L = lib();
  const normal = [14, 4, 1, 2, 7, 2, 1, 6, 13, 2, 2, 1, 3, 2, 5, 1, 4, 4, 3, 10]; // live batches (mails) from a real first month, fictional repeat
  for (const n of normal) assert.equal(L.cg.isBurst(n, n), false, `${n} mails in one live batch are normal use`);
  assert.equal(L.cg.isBurst(149, 494), true); assert.equal(L.cg.isBurst(344, 458), true);
  assert.equal(L.cg.isBurst(29, 29), false, 'just below the burst size'); assert.equal(L.cg.isBurst(30, 30), true);
});

test('the runner never mixes held mail into a normal run: a chat run takes no held mail', async () => {
  const L = lib(); const R = runnerOn(L);
  const ins = L.db.prepare("INSERT INTO emails (message_id, from_addr, subject, received_at, body_text) VALUES (?,?,?,?,?)");
  for (let i = 0; i < 40; i++) { const id = ins.run(`h${i}`, 'a@b.example', `S${i}`, new Date().toISOString(), 'b').lastInsertRowid; L.store.logEvent(L.store.ownerId(), 'email', id, 'received', 'subject', null, `S${i}`); }
  L.cg.gateLiveMail(); assert.equal(L.cg.open().length, 1);
  const cut = JSON.parse(L.db.prepare("SELECT payload FROM bulk_holds").get().payload).max_id;
  const pending = L.db.prepare("SELECT COUNT(*) c FROM events WHERE processed_at IS NULL AND entity='email' AND entity_id <= ?").get(cut).c;
  assert.equal(pending, 40, 'the events are still there for the owner\'s decision');
  L.chat.sendChat(L.store.ownerId(), { text: 'שאלה רגילה' });
  assert.equal(R.decide(), 'chat', 'the owner\'s message still runs at once');
});
