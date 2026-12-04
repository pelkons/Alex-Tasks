'use strict';
// THE WORK FOLDER (lib/drive.js): path rules, the project mapping, availability, the signed job flow over the Tailscale listener, the owner's line in the chat,
// the deletion confirmation, the write gate and the quick wait of the tools.
process.env.MESIMOT_SEMANTIC = '0';
const os = require('os'); const path = require('path'); const fs = require('fs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-drive-'));
process.env.MESIMOT_FILES = path.join(TMP, 'files');
process.env.MESIMOT_OUTBOX_KEY_FILE = path.join(TMP, 'sign.key');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { open } = require('../lib/db');
const { createStore } = require('../lib/store');
const { createKnowledge } = require('../lib/knowledge');
const { createChat } = require('../lib/chat');
const { createCalendar } = require('../lib/calendar');
const { createImporter } = require('../lib/importer');
const { createIngest, createIngestApp } = require('../lib/ingest');
const { createConnector } = require('../lib/connector');
const { createConfirm } = require('../lib/confirm');
const { canon } = require('../lib/outbox');
const D = require('../lib/drive');

const LEGACY = 'legacy-token-0123456789'; const TS = '100.101.102.103'; const KEY = 'd'.repeat(64);
function lib(o = {}) {
  const db = open(':memory:'); const store = createStore(db); const knowledge = createKnowledge(db, store); const chat = createChat(db, store, knowledge);
  const calendar = createCalendar(db, store); const importer = createImporter({ db, store, knowledge, chat });
  const ingest = createIngest({ db, store, knowledge, importer, calendar, version: 'test' });
  const connector = createConnector({ db, outboxKey: () => KEY, host: () => '100.64.0.9', dir: () => TMP });
  const confirm = createConfirm({ db, store, chat, taskdel: null });
  const drive = D.createDrive({ db, store, confirm, siteUrl: () => 'https://tasks.example', waitMs: o.waitMs ?? 1500, pollMs: 20 });
  const dev = require('../lib/drive-device').attach(drive, { db, outboxKey: () => KEY });
  store.hooks.drive = drive; store.hooks.confirmView = confirm.get;
  const app = createIngestApp({ ingest, connector, driveDevice: dev, token: LEGACY });
  const owner = { owner: true, run: null };
  return { db, store, knowledge, chat, connector, confirm, drive, dev, app, owner };
}
const call = (L, method, url, o = {}) => L.app.inject({ method, url, payload: o.body, headers: { ...(o.token ? { authorization: `Bearer ${o.token}` } : {}) }, remoteAddress: TS });
async function device(L, name = 'PC', version = '1.3.0') {
  const p = (await call(L, 'POST', '/ingest/pair', { body: { code: L.connector.newCode().code, computer_name: name, app_version: version } })).json();
  return { id: p.device_id, token: p.token };
}
const STATE = { configured: true, label: 'OneDrive - Example Ltd', kind: 'onedrive_business', exists: true, writable: true, folders: ['מגדל הים', 'Park-View', 'ארכיון'], truncated: false };
async function ready(L, st = STATE) { const d = await device(L); const r = await call(L, 'POST', '/drive/state', { token: d.token, body: st }); assert.equal(r.statusCode, 200, r.body); return d; }
const project = (L, name, aliases = []) => Number(L.db.prepare('INSERT INTO projects (name_he, aliases, created_at) VALUES (?,?,?)').run(name, JSON.stringify(aliases), new Date().toISOString()).lastInsertRowid);
const file = async (L, name = 'תוכנית קומה.pdf', projectId = null) => (await L.knowledge.saveUpload(L.store.ownerId(), { name, mime: 'text/plain', buffer: Buffer.from('plan text ' + name), quiet: true, ...(projectId ? { project: projectId } : {}) })).id;
const notes = (L) => L.db.prepare("SELECT * FROM chat_messages WHERE author='claude' AND confirm_id IS NULL ORDER BY id").all();
const hmac = (s) => crypto.createHmac('sha256', KEY).update(s).digest('hex');
const sha = (s) => crypto.createHash('sha256').update(s).digest('hex');
// what Alex Link does with one job: claim, (download), report
async function work(L, d, ok = true, result = null, code = null) {
  const items = (await call(L, 'GET', '/drive/jobs', { token: d.token })).json().items;
  for (const it of items) {
    assert.equal((await call(L, 'POST', `/drive/jobs/${it.id}/claim`, { token: d.token })).statusCode, 200);
    const res = result || (it.kind === 'save' ? { path: `${it.args.dir ? it.args.dir + '/' : ''}${it.args.name}`, name: it.args.name, size: it.args.size, sha256: it.args.sha256, web_url: 'https://example-my.sharepoint.com/personal/dana_example_com/Documents/x' } : { path: it.args.path || it.args.to_dir, created: true, recycled: true, entries: [{ name: 'a.pdf', dir: false, size: 3 }], total: 1 });
    const r = await call(L, 'POST', `/drive/jobs/${it.id}/result`, { token: d.token, body: ok ? { ok: true, result: res } : { ok: false, code, error: 'x' } });
    assert.equal(r.statusCode, 200, r.body);
  }
  return items;
}

test('paths: relative only; drive letters, UNC, leading slash, "..", reserved names and forbidden characters are refused', () => {
  assert.equal(D.normPath('מגדל הים/חוזים/'), 'מגדל הים/חוזים');
  assert.equal(D.normPath('a\\b\\c.pdf'), 'a/b/c.pdf');
  assert.equal(D.normPath(''), '');
  for (const bad of ['C:\\x', 'c:/x', '/abs', '\\\\server\\share', '//server/x', 'a/../b', '..', 'a/./b', 'CON', 'a/nul.txt', 'lpt1', 'a/b?', 'a<b', 'x:y', 'name.', 'a/name /b', 'a/ lead', 'a//b', 'x'.repeat(256)]) assert.throws(() => D.normPath(bad), /נתיב|חסר/, bad);
  assert.throws(() => D.normPath('', { allowRoot: false }), /חסר נתיב/);
  assert.equal(D.safeName('a/b:c?.pdf'), 'a_b_c_.pdf');
  assert.equal(D.safeName('CON.txt'), '_CON.txt');
  assert.equal(D.safeName('  name.  '), 'name');
  assert.equal(D.safeName(''), 'file');
  assert.equal(D.withExt('חוזה חתום', 'scan 12.pdf'), 'חוזה חתום.pdf');
  assert.equal(D.withExt('final.docx', 'scan.pdf'), 'final.docx');
  assert.equal(D.normName('פארק־וויו'), D.normName('פארק וויו'));
  assert.equal(D.normName('Park_View'), 'park view');
  assert.equal(D.normName('מִגְדָּל "הים"'), 'מגדל הים');
  assert.ok(D.verLt('1.2.0', '1.3.0') && !D.verLt('1.3.0', '1.3.0') && !D.verLt('1.10.0', '1.3.0'));
});

test('mapping: exact or normalised name/alias match, one to one; ambiguity stays unmapped; the owner\'s choice wins; a vanished folder clears an auto match', async () => {
  const L = lib();
  const a = project(L, 'מגדל הים'), b = project(L, 'פארק', ['Park View']), c = project(L, 'ארכיון'), c2 = project(L, 'מחסן', ['ארכיון']), e = project(L, 'בית ספר');
  await ready(L);
  const m = (id) => L.db.prepare('SELECT drive_folder f, drive_folder_by b FROM projects WHERE id=?').get(id);
  assert.deepEqual(m(a), { f: 'מגדל הים', b: 'auto' });
  assert.deepEqual(m(b), { f: 'Park-View', b: 'auto' }, 'alias, normalised');
  assert.equal(m(c).f, null, 'two projects claim the same folder: neither gets it');
  assert.equal(m(c2).f, null);
  assert.equal(m(e).f, null);
  L.drive.setMapping(L.store.ownerId(), e, 'ארכיון/בית ספר');
  assert.deepEqual(m(e), { f: 'ארכיון/בית ספר', b: 'owner' });
  assert.throws(() => L.drive.setMapping(L.store.ownerId(), e, '../x'), /נתיב/);
  // a new report without the folder: the auto match is cleared, the owner's stays
  const d = (await call(L, 'GET', '/drive/jobs', { token: (await device(L, 'X')).token })); assert.equal(d.statusCode, 200);
  L.dev.reportState(L.db.prepare("SELECT id FROM connector_devices WHERE role='active'").get().id, { ...STATE, folders: ['Park-View'] });
  assert.equal(m(a).f, null); assert.deepEqual(m(e), { f: 'ארכיון/בית ספר', b: 'owner' });
  L.drive.setMapping(L.store.ownerId(), e, null); assert.equal(m(e).f, null, 'cleared: back to automatic');
  const st = L.drive.status(); assert.equal(st.folder.label, 'OneDrive - Example Ltd'); assert.ok(st.mapping.find((x) => x.project_id === b).found);
  assert.equal(st.mapping.find((x) => x.project_id === a).will_create, 'מגדל הים');
});

test('availability: no computer, Alex Link 1.2.0 (nothing queued, "needs update"), offline (queued), no folder, folder missing', async () => {
  const L = lib(); const f = await file(L);
  assert.equal(L.drive.availability().reason, 'no_device');
  const old = await device(L, 'OLD', '1.2.0');
  let r = await L.drive.save(L.owner, { files: [f] });
  assert.equal(r.queued, false); assert.equal(r.reason, 'needs_update'); assert.match(r.reason_he, /לעדכן את Alex Link/);
  assert.equal(L.db.prepare('SELECT COUNT(*) n FROM drive_jobs').get().n, 0, 'an old Alex Link gets no jobs at all');
  assert.equal((await call(L, 'GET', '/drive/jobs', { token: old.token })).json().items.length, 0);
  L.db.prepare("UPDATE connector_devices SET app_version='1.3.0'").run();
  assert.equal(L.drive.availability().reason, 'no_folder');
  L.dev.reportState(old.id, { ...STATE, exists: false }); assert.equal(L.drive.availability().reason, 'folder_missing');
  L.dev.reportState(old.id, STATE); assert.equal(L.drive.availability().available, true);
  L.db.prepare('UPDATE connector_devices SET last_contact_at=?').run(new Date(Date.now() - 10 * 60000).toISOString());
  r = await L.drive.save(L.owner, { files: [f] });
  assert.equal(r.queued, true); assert.equal(r.reason, 'offline'); assert.equal(r.status, 'pending'); assert.match(r.note, /Queued/);
  const l = await L.drive.list(L.owner, {}); assert.equal(l.cached, true); assert.deepEqual(l.result.entries.map((x) => x.name), STATE.folders);
  assert.equal((await L.drive.list(L.owner, { path: 'מגדל הים' })).queued, false);
});

test('a save job end to end: signed listing, standby and legacy refused, one claim, the file only to the claimer, the result recorded and ONE line to the owner', async () => {
  const L = lib({ waitMs: 50 }); const p = project(L, 'מגדל הים'); const d = await ready(L);
  const fid = await file(L, 'תוכנית קומה.pdf', p);
  const r = await L.drive.save(L.owner, { files: [fid], subfolder: 'תוכניות' });
  assert.equal(r.queued, true); assert.equal(r.jobs[0].target, 'מגדל הים/תוכניות/תוכנית קומה.pdf');
  const items = (await call(L, 'GET', '/drive/jobs', { token: d.token })).json().items;
  assert.equal(items.length, 1); const it = items[0];
  assert.deepEqual(it.args, { dir: 'מגדל הים/תוכניות', name: 'תוכנית קומה.pdf', size: L.db.prepare('SELECT size FROM files WHERE id=?').get(fid).size, sha256: L.db.prepare('SELECT sha256 FROM files WHERE id=?').get(fid).sha256 });
  assert.equal(it.sig, hmac(`mesimot-drive-v1|${it.id}|save|${sha(canon(it.args))}|${it.created_at}|${it.expires_at}||`), 'the signature Alex Link recomputes');
  assert.equal(it.download, `/drive/jobs/${it.id}/file`); assert.equal(it.approval, null);
  // other callers
  assert.equal((await call(L, 'GET', '/drive/jobs', { token: LEGACY })).statusCode, 400, 'the legacy token is not a computer');
  const sb = await device(L, 'SPARE'); assert.deepEqual((await call(L, 'GET', '/drive/jobs', { token: sb.token })).json(), { standby: true, items: [] });
  assert.equal((await call(L, 'POST', `/drive/jobs/${it.id}/claim`, { token: sb.token })).statusCode, 409);
  assert.equal((await call(L, 'GET', `/drive/jobs/${it.id}/file`, { token: d.token })).statusCode, 404, 'no file before the claim');
  assert.equal((await call(L, 'POST', `/drive/jobs/${it.id}/claim`, { token: d.token })).statusCode, 200);
  assert.equal((await call(L, 'POST', `/drive/jobs/${it.id}/claim`, { token: d.token })).statusCode, 409, 'claimed once');
  const dl = await call(L, 'GET', `/drive/jobs/${it.id}/file`, { token: d.token }); assert.equal(dl.statusCode, 200); assert.equal(dl.body, 'plan text תוכנית קומה.pdf');
  assert.equal((await call(L, 'GET', `/drive/jobs/${it.id}/file`, { token: sb.token })).statusCode, 404, 'not to another computer');
  assert.equal((await call(L, 'POST', `/drive/jobs/${it.id}/result`, { token: sb.token, body: { ok: true } })).statusCode, 409, 'the result only from the claimer');
  const url = 'https://example-my.sharepoint.com/personal/dana_example_com/Documents/%D7%9E/x.pdf';
  const res = await call(L, 'POST', `/drive/jobs/${it.id}/result`, { token: d.token, body: { ok: true, result: { path: 'מגדל הים/תוכניות/תוכנית קומה.pdf', name: 'תוכנית קומה.pdf', size: 3, web_url: url } } });
  assert.deepEqual(res.json(), { status: 'done' });
  assert.deepEqual((await call(L, 'POST', `/drive/jobs/${it.id}/result`, { token: d.token, body: { ok: true } })).json(), { status: 'done', duplicate: true });
  const f = L.db.prepare('SELECT drive_path, drive_url FROM files WHERE id=?').get(fid);
  assert.deepEqual(f, { drive_path: 'מגדל הים/תוכניות/תוכנית קומה.pdf', drive_url: url });
  const n = notes(L); assert.equal(n.length, 1, 'one line');
  assert.equal(n[0].text, `נשמר ב-OneDrive: מגדל הים/תוכניות/תוכנית קומה.pdf\n${url}`); assert.equal(n[0].scope, null); assert.equal(n[0].run_id, null);
  assert.equal(L.db.prepare('SELECT drive_folder_by b FROM projects WHERE id=?').get(p).b, 'auto');
});

test('an unmapped project gets a folder with its Hebrew name; a failure is told in plain Hebrew; a batch gets one line', async () => {
  const L = lib({ waitMs: 50 }); const p = project(L, 'בית "הכרם"'); const d = await ready(L);
  const f1 = await file(L, 'a.pdf', p), f2 = await file(L, 'b.pdf', p);
  const r = await L.drive.save(L.owner, { files: [f1, f2] });
  assert.equal(r.jobs.length, 2); assert.equal(r.jobs[0].args.dir, 'בית _הכרם_');
  assert.deepEqual(L.db.prepare('SELECT drive_folder f, drive_folder_by b FROM projects WHERE id=?').get(p), { f: 'בית _הכרם_', b: 'created' });
  const items = (await call(L, 'GET', '/drive/jobs', { token: d.token })).json().items;
  for (const it of items) await call(L, 'POST', `/drive/jobs/${it.id}/claim`, { token: d.token });
  await call(L, 'POST', `/drive/jobs/${items[0].id}/result`, { token: d.token, body: { ok: true, result: { path: 'בית _הכרם_/a.pdf', name: 'a.pdf' } } });
  assert.equal(notes(L).length, 0, 'the batch is not finished yet');
  await call(L, 'POST', `/drive/jobs/${items[1].id}/result`, { token: d.token, body: { ok: false, code: 'locked', error: 'sharing violation' } });
  const n = notes(L); assert.equal(n.length, 1);
  assert.equal(n[0].text, 'נשמרו ב-OneDrive 1 קבצים בתיקייה בית _הכרם_:\n- a.pdf\nלא נשמרו 1:\n- b.pdf: הקובץ פתוח בתוכנה אחרת');
  // a single failure
  const f3 = await file(L, 'c.pdf'); await L.drive.save(L.owner, { files: [f3], name: 'חוזה' });
  await work(L, d, false, null, 'too_big');
  assert.equal(notes(L).at(-1).text, 'לא נשמר ב-OneDrive: חוזה.pdf. הקובץ גדול מ-200 MB');
  await assert.rejects(() => L.drive.save(L.owner, { files: [f1, f2], name: 'x' }), /רק לקובץ אחד/);
  await assert.rejects(() => L.drive.save(L.owner, { files: [99999] }), /לא נמצא/);
});

test('the write gate: the assistant writes only inside a run that answers the owner\'s chat; the line goes back to the place he asked (task scope, Telegram with the link)', async () => {
  const L = lib({ waitMs: 50 }); const d = await ready(L); const fid = await file(L);
  // a background run (import) cannot write
  const bg = L.chat.startRun('import', 0);
  assert.throws(() => L.drive.mustWrite(L.drive.caller({ agent: true })), /לבקשה של הבעלים/);
  assert.throws(() => L.drive.mustWrite(L.drive.caller({ runHeader: String(bg) })), /לבקשה של הבעלים/);
  L.chat.finishRun(bg, {});
  assert.throws(() => L.drive.mustWrite(L.drive.caller({ agent: true })), /לבקשה של הבעלים/, 'no open run at all');
  assert.doesNotThrow(() => L.drive.mustWrite(L.drive.caller({ viaCookie: true })));
  assert.doesNotThrow(() => L.drive.mustWrite(L.drive.caller({})), 'the CLI by hand');
  // the owner asks inside a task, from Telegram
  const t = L.store.createTask(L.store.ownerId(), { title: 'משימה לבדיקה' }).id;
  L.db.prepare("INSERT INTO settings (key,value) VALUES ('telegram_chat_id','1')").run();
  const om = L.db.prepare("INSERT INTO chat_messages (author, channel, text, file_ids, task_ids, created_at, scope, task_id) VALUES ('owner','telegram','תשמור את זה בוואן דרייב','[]','[]',?, 'task', ?)").run(new Date().toISOString(), t).lastInsertRowid;
  const run = L.chat.startRun('chat', 1); L.db.prepare('INSERT INTO run_messages (run_id, msg_id) VALUES (?,?)').run(run, om);
  const c = L.drive.caller({ runHeader: String(run), agent: true }); assert.equal(c.chat, true);
  const r = await L.drive.save(c, { files: [fid] }); assert.equal(r.queued, true);
  assert.deepEqual(JSON.parse(L.db.prepare('SELECT origin FROM drive_jobs').get().origin), { run_id: run, task_id: t, scope_ref: null, from_tg: true, msg_id: Number(om) });
  await work(L, d);
  const n = notes(L).at(-1);
  assert.equal(n.scope, 'task'); assert.equal(n.task_id, t); assert.equal(n.in_main, 1); assert.equal(n.tg_sent, 0);
  assert.match(n.text, new RegExp(`📌 https://tasks.example/task/${t}$`));
});

test('deletion: only a confirmation card; the owner\'s yes creates a job that carries the signed approval; no means nothing; a forged approval is never listed', async () => {
  const L = lib({ waitMs: 50 }); const d = await ready(L);
  assert.throws(() => L.confirm.ask(L.store.assistantId(), 'drive_delete', 0, { payload: { path: 'x' } }), /mesimot drive delete/, 'not through the plain confirm API');
  const r = L.drive.requestDelete(L.owner, { path: 'מגדל הים/ישן.pdf' });
  assert.equal(r.asked, true); assert.equal(L.db.prepare('SELECT COUNT(*) n FROM drive_jobs').get().n, 0, 'nothing to do before yes');
  const card = L.db.prepare('SELECT * FROM chat_messages WHERE confirm_id=?').get(r.confirm_id);
  assert.equal(card.text, 'האם למחוק מ-OneDrive את "מגדל הים/ישן.pdf"? הפריט יעבור לסל המיחזור של המחשב, ואפשר לשחזר אותו משם.');
  assert.equal(card.author, 'claude', 'the card is Alex\'s question even when the owner\'s own call asked it: an owner bubble shows no buttons');
  assert.equal(L.confirm.get(r.confirm_id).yes_label, 'כן, למחוק');
  const no = L.drive.requestDelete(L.owner, { path: 'a.pdf' }); L.confirm.answer(L.store.ownerId(), no.confirm_id, false);
  assert.equal(L.db.prepare('SELECT COUNT(*) n FROM drive_jobs').get().n, 0);
  const yes = L.confirm.answer(L.store.ownerId(), r.confirm_id, true); assert.equal(yes.status, 'yes');
  const it = (await call(L, 'GET', '/drive/jobs', { token: d.token })).json().items[0];
  assert.equal(it.kind, 'delete'); assert.deepEqual(it.args, { path: 'מגדל הים/ישן.pdf' }); assert.equal(it.approval.confirm_id, r.confirm_id);
  assert.equal(it.sig, hmac(`mesimot-drive-v1|${it.id}|delete|${sha(canon(it.args))}|${it.created_at}|${it.expires_at}|${r.confirm_id}|${it.approval.approved_at}`));
  // a direct database edit (another path, or an approval added to a job) breaks the signature: the job is not served
  L.db.prepare('UPDATE drive_jobs SET args=? WHERE id=?').run(JSON.stringify({ path: 'מגדל הים' }), it.id);
  assert.equal((await call(L, 'GET', '/drive/jobs', { token: d.token })).json().items.length, 0);
  assert.equal((await call(L, 'POST', `/drive/jobs/${it.id}/claim`, { token: d.token })).statusCode, 409);
  L.db.prepare('UPDATE drive_jobs SET args=? WHERE id=?').run(JSON.stringify({ path: 'מגדל הים/ישן.pdf' }), it.id);
  await work(L, d, true, { path: 'מגדל הים/ישן.pdf', recycled: true });
  assert.equal(notes(L).at(-1).text, 'הועבר לסל המיחזור של המחשב: מגדל הים/ישן.pdf');
  assert.throws(() => L.drive.requestDelete(L.owner, { path: '' }), /חסר נתיב/);
});

test('list: the tool waits for the quick answer (no chat line); after its wait the answer goes to the owner as a line', async () => {
  const L = lib({ waitMs: 1500 }); const d = await ready(L);
  const pend = L.drive.list(L.owner, { path: 'מגדל הים' });
  await new Promise((r) => setTimeout(r, 60)); await work(L, d, true, { path: 'מגדל הים', entries: [{ name: 'a.pdf', dir: false, size: 3, modified: '2026-11-30T10:00:00Z' }, { name: 'חוזים', dir: true }], total: 2 });
  const r = await pend;
  assert.equal(r.status, 'done'); assert.deepEqual(r.jobs[0].result.entries.map((e) => e.name), ['a.pdf', 'חוזים']); assert.equal(notes(L).length, 0, 'the tool returned it: no line');
  const L2 = lib({ waitMs: 60 }); const d2 = await ready(L2);
  const r2 = await L2.drive.list(L2.owner, {}); assert.equal(r2.status, 'pending'); assert.match(r2.note, /one chat line/);
  await work(L2, d2, true, { path: '', entries: [{ name: 'מגדל הים', dir: true }], total: 1 });
  assert.equal(notes(L2).at(-1).text, 'התיקייה הראשית ב-OneDrive: 1 פריטים\n- מגדל הים/');
});

test('mkdir, move, rename: server-side path rules, the project folder as a base, and their lines', async () => {
  const L = lib({ waitMs: 50 }); const p = project(L, 'מגדל הים'); const d = await ready(L);
  await L.drive.mkdir(L.owner, { project: p, path: 'חוזים' });
  await L.drive.move(L.owner, { project: p, from: 'a.pdf', to_dir: 'חוזים' });
  await L.drive.rename(L.owner, { path: 'מגדל הים/חוזים/a.pdf', name: 'חוזה חתום' });
  const items = await work(L, d, true, null);
  assert.deepEqual(items.map((i) => [i.kind, i.args]), [['mkdir', { path: 'מגדל הים/חוזים' }], ['move', { from: 'מגדל הים/a.pdf', to_dir: 'מגדל הים/חוזים' }], ['rename', { path: 'מגדל הים/חוזים/a.pdf', name: 'חוזה חתום.pdf' }]]);
  await assert.rejects(() => L.drive.move(L.owner, { from: 'a', to_dir: 'a/b' }), /לתוך עצמה/);
  await assert.rejects(() => L.drive.rename(L.owner, { path: 'a.pdf', name: 'x/y' }), /שם בלבד/);
  await assert.rejects(() => L.drive.mkdir(L.owner, { path: '..' }), /נתיב/);
  assert.equal(notes(L).length, 3);
  assert.equal(notes(L)[0].text, 'נוצרה תיקייה ב-OneDrive: מגדל הים/חוזים');
});

test('expiry: a job nobody collected fails after 3 days, a claimed job without an answer after 2 hours, each with the owner\'s line; cancel only while pending', async () => {
  const L = lib({ waitMs: 10 }); const d = await ready(L); const f = await file(L, 'x.pdf');
  await L.drive.save(L.owner, { files: [f] });
  L.drive.expire(Date.now() + 4 * 86400000);
  assert.equal(L.db.prepare('SELECT status, error_code FROM drive_jobs').get().error_code, 'expired');
  assert.equal(notes(L).at(-1).text, 'לא נשמר ב-OneDrive: x.pdf. המחשב לא אסף את הבקשה תוך 3 ימים');
  await L.drive.mkdir(L.owner, { path: 'חדש' });
  const it = (await call(L, 'GET', '/drive/jobs', { token: d.token })).json().items[0];
  await call(L, 'POST', `/drive/jobs/${it.id}/claim`, { token: d.token });
  assert.throws(() => L.drive.cancel(L.owner, it.id), /רק בקשה שעוד ממתינה/);
  L.drive.expire(Date.now() + 3 * 3600000);
  assert.equal(L.db.prepare('SELECT error_code FROM drive_jobs WHERE id=?').get(it.id).error_code, 'no_answer');
  await L.drive.mkdir(L.owner, { path: 'עוד' }); const id = L.db.prepare('SELECT MAX(id) m FROM drive_jobs').get().m;
  const n0 = notes(L).length; assert.equal(L.drive.cancel(L.owner, id).status, 'cancelled'); assert.equal(notes(L).length, n0, 'a cancel by the owner needs no line');
  assert.equal((await call(L, 'GET', '/drive/jobs', { token: d.token })).json().items.length, 0);
});

test('the site routes: status for anyone, the mapping only from the owner\'s session, writes refused to an agent without a chat run; the project page shows the folder', async () => {
  const CFG = path.join(TMP, 'config.json'); fs.writeFileSync(CFG, JSON.stringify({ owner: { name_he: 'דנה', name_en: 'Dana', emails: ['dana@exconstruct.example'] } })); process.env.MESIMOT_CONFIG = CFG;
  const { build } = require('../lib/server'); const attachOwner = require('./helpers/owner');
  const db = open(':memory:'); const app = attachOwner(build({ db, token: 'tok-drive', loginDelayMs: 0 }), db); const bearer = { authorization: 'Bearer tok-drive' };
  const H = await app.ownerH();
  const st = await app.inject({ method: 'GET', url: '/api/drive', headers: bearer }); assert.equal(st.statusCode, 200); assert.equal(st.json().reason, 'no_device');
  const pid = (await app.inject({ method: 'POST', url: '/api/projects', headers: H, payload: { name: 'מגדל הים' } })).json().id;
  assert.equal((await app.inject({ method: 'POST', url: '/api/drive/mapping', headers: bearer, payload: { project: pid, folder: 'X' } })).statusCode, 403);
  const m = await app.inject({ method: 'POST', url: '/api/drive/mapping', headers: H, payload: { project: pid, folder: 'פרויקטים/מגדל' } }); assert.equal(m.statusCode, 200, m.body); assert.equal(m.json().by, 'owner');
  const agent = { ...bearer, 'x-mesimot-via': 'mcp' };
  assert.equal((await app.inject({ method: 'POST', url: '/api/drive/mkdir', headers: agent, payload: { path: 'a' } })).statusCode, 403);
  assert.equal((await app.inject({ method: 'POST', url: '/api/drive/delete', headers: agent, payload: { path: 'a' } })).statusCode, 403);
  const hand = await app.inject({ method: 'POST', url: '/api/drive/mkdir', headers: bearer, payload: { path: 'a' } }); assert.equal(hand.statusCode, 200); assert.equal(hand.json().reason, 'no_device');
  const pg = (await app.inject({ method: 'GET', url: `/api/projects/${pid}/page`, headers: H })).json(); assert.equal(pg.drive.folder, 'פרויקטים/מגדל');
  assert.equal((await app.inject({ method: 'GET', url: '/api/drive/jobs', headers: bearer })).statusCode, 200);
  await app.close();
});

test('pluggable executor: a server-side executor (as a direct cloud API would be) does the jobs; nothing assumes Alex Link; the device routes never serve its jobs', async () => {
  const L = lib({ waitMs: 1500 }); const d = await ready(L);
  const done = [];
  const cloud = L.drive.register({
    name: 'cloud_test', title_he: 'ענן לבדיקה', trash_he: 'לאשפה בענן',
    availability: () => ({ available: true }),
    state: () => ({ configured: true, label: 'האחסון שלי', kind: 'google_drive', exists: true, writable: true, folders: ['מגדל הים'], truncated: false, reported_at: '2026-11-30T10:00:00.000Z' }),
    kick: (id) => { const r = L.drive.claimJob(id); const a = JSON.parse(r.args); done.push(r.kind); L.drive.complete(id, { ok: true, result: r.kind === 'save' ? { path: `${a.dir}/${a.name}`, name: a.name, size: a.size, web_url: 'https://drive.example/f/1' } : { path: a.path, recycled: true } }); },
  });
  assert.equal(L.drive.executor().name, 'device', 'the first registered is the default');
  L.db.prepare("INSERT INTO settings (key,value) VALUES ('drive_executor','cloud_test')").run();
  assert.equal(L.drive.executor(), cloud);
  const st = L.drive.status(); assert.equal(st.executor, 'cloud_test'); assert.equal(st.executor_he, 'ענן לבדיקה'); assert.equal(st.folder.kind_he, 'Google Drive'); assert.equal(st.available, true);
  const p = project(L, 'מגדל הים'); L.drive.automap(); const fid = await file(L, 'חוזה.pdf', p);
  const r = await L.drive.save(L.owner, { files: [fid] });
  assert.equal(r.status, 'done'); assert.equal(r.jobs[0].executor, 'cloud_test');
  assert.equal(notes(L).at(-1).text, 'נשמר ב-Google Drive: מגדל הים/חוזה.pdf\nhttps://drive.example/f/1');
  assert.equal(L.db.prepare('SELECT drive_url FROM files WHERE id=?').get(fid).drive_url, 'https://drive.example/f/1');
  assert.equal(L.db.prepare('SELECT sig FROM drive_jobs').get().sig, '', 'no device signature on a cloud job');
  // Alex Link never sees or claims a job of another executor
  assert.equal((await call(L, 'GET', '/drive/jobs', { token: d.token })).json().items.length, 0);
  const del = L.drive.requestDelete(L.owner, { path: 'מגדל הים/חוזה.pdf' });
  assert.equal(L.db.prepare('SELECT text FROM chat_messages WHERE confirm_id=?').get(del.confirm_id).text, 'האם למחוק מ-Google Drive את "מגדל הים/חוזה.pdf"? הפריט יעבור לאשפה בענן, ואפשר לשחזר אותו משם.');
  L.confirm.answer(L.store.ownerId(), del.confirm_id, true);
  await new Promise((res) => setTimeout(res, 30));
  assert.deepEqual(done, ['save', 'delete']);
  assert.equal(notes(L).at(-1).text, 'הועבר לאשפה בענן: מגדל הים/חוזה.pdf');
  const id = L.drive.createJob('mkdir', { path: 'x' }); await new Promise((res) => setTimeout(res, 30));
  assert.equal((await call(L, 'POST', `/drive/jobs/${id}/claim`, { token: d.token })).statusCode, 409);
});

test('a routine\'s run: --dir saves from the work folder\'s root (not inside the project\'s folder), and the owner gets no chat line', async () => {
  const L = lib({ waitMs: 50 }); const d = await ready(L); const fid = await file(L);
  const run = L.chat.startRun('routine', 0); L.db.prepare("UPDATE claude_runs SET pinned_ref='routine:1' WHERE id=?").run(run);
  const c = L.drive.caller({ runHeader: String(run), agent: true });
  await assert.rejects(() => L.drive.save(c, { files: [fid], dir: 'בטיחות/מגדל', subfolder: 'x' }), /מהשורש/);
  const before = notes(L).length;
  const r = await L.drive.save(c, { files: [fid], dir: 'בטיחות/מגדל', name: 'דוח' });
  assert.equal(r.queued, true); assert.equal(JSON.parse(L.db.prepare('SELECT args FROM drive_jobs ORDER BY id DESC').get().args).dir, 'בטיחות/מגדל');
  assert.equal(JSON.parse(L.db.prepare('SELECT origin FROM drive_jobs ORDER BY id DESC').get().origin).routine, true);
  await work(L, d);
  assert.equal(L.db.prepare("SELECT status FROM drive_jobs ORDER BY id DESC").get().status, 'done');
  assert.equal(notes(L).length, before, 'no chat line from a routine');
});
