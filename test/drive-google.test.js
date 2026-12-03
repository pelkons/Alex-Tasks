'use strict';
// THE WORK FOLDER ON GOOGLE DRIVE (lib/drive-google.js) against a fake Google (test/helpers/fake-gdrive.js), never the network: the OAuth flow and token refresh,
// the root folder, the ancestry guard, save with mkdir -p and the name-collision rule, list / mkdir / move / rename, delete only after the owner's yes (to the trash),
// read and search, invalid_grant and disconnect, and the site routes (the owner's session only; the secret and the tokens never come back).
process.env.MESIMOT_SEMANTIC = '0';
const os = require('os'); const path = require('path'); const fs = require('fs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-gdrive-'));
process.env.MESIMOT_FILES = path.join(TMP, 'files');
process.env.MESIMOT_OUTBOX_KEY_FILE = path.join(TMP, 'sign.key');
const test = require('node:test');
const assert = require('node:assert/strict');
const crypto = require('crypto');
const { open } = require('../lib/db');
const { createStore } = require('../lib/store');
const { createKnowledge } = require('../lib/knowledge');
const { createChat } = require('../lib/chat');
const { createConfirm } = require('../lib/confirm');
const D = require('../lib/drive');
const G = require('../lib/drive-google');
const { createFakeGoogle, FOLDER } = require('./helpers/fake-gdrive');

const BASE = 'https://tasks.example.org';
const COOKIE = 'session-cookie-of-the-owner';
const OPTS = { baseUrl: BASE, retryMs: [0, 0], pollMs: 60000, multipartMax: 64, chunkBytes: 40, log: () => {} };
function lib(o = {}) {
  const db = open(':memory:'); const store = createStore(db); const knowledge = createKnowledge(db, store); const chat = createChat(db, store, knowledge);
  const confirm = createConfirm({ db, store, chat, taskdel: null });
  const drive = D.createDrive({ db, store, confirm, siteUrl: () => BASE, waitMs: o.waitMs ?? 3000, pollMs: 10 });
  require('../lib/drive-device').attach(drive, { db, outboxKey: () => 'd'.repeat(64) }); // Alex Link stays registered (and first: the default)
  const fake = createFakeGoogle();
  const g = G.attach(drive, { db, fetchImpl: fake.fetch, ...OPTS, ...(o.g || {}) });
  store.hooks.drive = drive;
  return { db, store, knowledge, chat, confirm, drive, g, fake, owner: { owner: true, run: null } };
}
const setting = (L, k) => L.db.prepare('SELECT value FROM settings WHERE key=?').get(k)?.value ?? null;
async function connect(L) {
  L.g.setClient({ client_id: L.fake.clientId, client_secret: L.fake.secret });
  const { url } = L.g.authStart(COOKIE);
  const state = new URL(url).searchParams.get('state');
  const r = await L.g.authCallback({ code: 'good-code', state }, COOKIE); assert.deepEqual(r, { ok: true });
}
// a connected executor with the root folder "Work" (and a folder outside it)
async function ready(L) {
  await connect(L);
  const root = L.fake.folder('Work'); L.fake.folder('Private'); L.fake.folder('מגדל הים', root.id);
  await L.g.setRoot({ name: 'Work' });
  return root;
}
const project = (L, name) => Number(L.db.prepare('INSERT INTO projects (name_he, aliases, created_at) VALUES (?,?,?)').run(name, '[]', new Date().toISOString()).lastInsertRowid);
const file = async (L, name, content, projectId = null) => (await L.knowledge.saveUpload(L.store.ownerId(), { name, mime: 'text/plain', buffer: Buffer.from(content), quiet: true, ...(projectId ? { project: projectId } : {}) })).id;
const notes = (L) => L.db.prepare("SELECT * FROM chat_messages WHERE author='claude' AND confirm_id IS NULL ORDER BY id").all();
const settle = async (L) => { await new Promise((r) => setImmediate(r)); await L.g.idle(); await new Promise((r) => setImmediate(r)); await L.g.idle(); };

test('OAuth: the client is validated, the consent URL asks for offline drive access with a state bound to the session; the code is exchanged once; secrets never come back', async () => {
  const L = lib();
  assert.equal(L.drive.executor().name, 'device', 'Alex Link stays the default');
  assert.equal(L.g.availability().reason, 'not_configured');
  assert.throws(() => L.g.setClient({ client_id: 'not-a-client' }), /Client ID/);
  assert.throws(() => L.g.setClient({ client_id: L.fake.clientId, client_secret: 'with space' }), /Client Secret/);
  L.g.setClient({ client_id: L.fake.clientId, client_secret: L.fake.secret });
  assert.equal(L.g.availability().reason, 'not_connected');
  const { url } = L.g.authStart(COOKIE); const u = new URL(url);
  assert.equal(u.origin + u.pathname, 'https://accounts.google.com/o/oauth2/v2/auth');
  assert.equal(u.searchParams.get('redirect_uri'), `${BASE}/api/drive/google/callback`);
  assert.equal(u.searchParams.get('scope'), 'https://www.googleapis.com/auth/drive');
  assert.equal(u.searchParams.get('access_type'), 'offline'); assert.equal(u.searchParams.get('prompt'), 'consent'); assert.equal(u.searchParams.get('response_type'), 'code');
  const state = u.searchParams.get('state'); assert.ok(state.length >= 40);
  assert.ok(!setting(L, 'gdrive_oauth').includes(state), 'only a hash of the state is stored');
  assert.deepEqual(await L.g.authCallback({ code: 'good-code', state: 'forged' }, COOKIE), { ok: false, code: 'state' });
  assert.deepEqual(await L.g.authCallback({ code: 'good-code', state }, 'another-session'), { ok: false, code: 'state' }, 'bound to the session that started it');
  assert.deepEqual(await L.g.authCallback({ code: 'good-code', state }, COOKIE), { ok: true });
  assert.equal(L.fake.lastRedirect, `${BASE}/api/drive/google/callback`);
  assert.deepEqual(await L.g.authCallback({ code: 'good-code', state }, COOKIE), { ok: false, code: 'state' }, 'one use');
  const st2 = new URL(L.g.authStart(COOKIE).url).searchParams.get('state');
  assert.deepEqual(await L.g.authCallback({ error: 'access_denied', state: st2 }, COOKIE), { ok: false, code: 'denied' });
  const st3 = new URL(L.g.authStart(COOKIE).url).searchParams.get('state');
  assert.deepEqual(await L.g.authCallback({ code: 'bad-code', state: st3 }, COOKIE), { ok: false, code: 'exchange' });
  const v = L.g.view();
  assert.equal(v.connected, true); assert.equal(v.email, 'owner@mail.example'); assert.equal(v.has_secret, true); assert.equal(v.client_id, L.fake.clientId);
  const json = JSON.stringify(v);
  for (const k of ['gdrive_client_secret', 'gdrive_refresh_token', 'gdrive_access_token']) assert.ok(!json.includes(setting(L, k)), k + ' is never shown');
  assert.equal(L.g.availability().reason, 'no_folder');
  // a token that expired is refreshed by itself; a 401 refreshes once and retries
  L.fake.expireAccess(); L.db.prepare("UPDATE settings SET value='0' WHERE key='gdrive_access_exp'").run();
  const n0 = L.fake.refreshCount; assert.ok((await L.g.rootFolders()).folders);
  assert.equal(L.fake.refreshCount, n0 + 1);
  L.fake.expireAccess(); // the stored token still looks fresh: the API answers 401, the module refreshes and retries
  assert.ok((await L.g.rootFolders()).folders); assert.equal(L.fake.refreshCount, n0 + 2);
});

test('the root folder: picked from My Drive by name or id, chooses Google Drive, its top-level folders drive the project mapping', async () => {
  const L = lib();
  await connect(L);
  const work = L.fake.folder('Work'); L.fake.folder('Private'); L.fake.add({ name: 'note.txt', content: 'x' });
  L.fake.folder('מגדל הים', work.id); L.fake.folder('Park View', work.id); L.fake.folder('Inside', L.fake.byPath(work.id, 'Park View').id);
  const p = project(L, 'מגדל הים');
  assert.deepEqual((await L.g.rootFolders()).folders.map((f) => f.name), ['Private', 'Work'], 'folders only');
  await assert.rejects(() => L.g.setRoot({ name: 'Nope' }), /לא נמצאה/);
  const v = await L.g.setRoot({ name: 'work' });
  assert.equal(v.root.id, work.id); assert.equal(v.root.name, 'Work'); assert.equal(L.drive.executor().name, 'google');
  const st = L.drive.status();
  assert.equal(st.executor, 'google'); assert.equal(st.executor_he, 'Google Drive'); assert.equal(st.available, true); assert.equal(st.can_read, true);
  assert.deepEqual(st.executors.map((x) => x.name), ['device', 'google']);
  assert.deepEqual(st.folder.folders, ['מגדל הים', 'Park View']); assert.equal(st.folder.label, 'Work'); assert.equal(st.folder.kind_he, 'Google Drive');
  assert.deepEqual(L.db.prepare('SELECT drive_folder f, drive_folder_by b FROM projects WHERE id=?').get(p), { f: 'מגדל הים', b: 'auto' });
  assert.equal(L.drive.setExecutor('device').executor, 'device');
  assert.throws(() => L.drive.setExecutor('nope'), /אין כזה/);
  L.drive.setExecutor('google');
  // the root goes to the trash in Drive: "folder missing", nothing is queued
  L.fake.files.get(work.id).trashed = true; await L.g.refreshState();
  assert.equal(L.drive.availability().reason, 'folder_missing');
  assert.equal((await L.drive.mkdir(L.owner, { path: 'x' })).queued, false);
});

test('save: mkdir -p of the project folder, never overwrite (" (2)", case-insensitive), the bytes and the sha256 checked, multipart and resumable uploads, one line', async () => {
  const L = lib(); const root = await ready(L);
  const p = project(L, 'בית הכרם'); // no folder in Drive yet: created with its Hebrew name
  const f1 = await file(L, 'תוכנית.pdf', 'small', p);
  let r = await L.drive.save(L.owner, { files: [f1], subfolder: 'תוכניות/קומה 1' });
  assert.equal(r.status, 'done', JSON.stringify(r)); assert.equal(r.jobs[0].executor, 'google');
  const saved = L.fake.byPath(root.id, 'בית הכרם/תוכניות/קומה 1/תוכנית.pdf');
  assert.ok(saved); assert.equal(saved.content.toString(), 'small'); assert.equal(L.fake.lastUpload.kind, 'multipart');
  assert.equal(r.jobs[0].result.web_url, saved.webViewLink);
  assert.equal(notes(L).at(-1).text, `נשמר ב-Google Drive: בית הכרם/תוכניות/קומה 1/תוכנית.pdf\n${saved.webViewLink}`);
  assert.equal(L.db.prepare('SELECT drive_path FROM files WHERE id=?').get(f1).drive_path, 'בית הכרם/תוכניות/קומה 1/תוכנית.pdf');
  // the same name again, and a name that differs only in case: numbered, nothing overwritten
  L.fake.add({ name: 'PLAN.pdf', parents: [L.fake.byPath(root.id, 'בית הכרם').id], content: 'old' });
  const f2 = await file(L, 'תוכנית.pdf', 'second', p);
  r = await L.drive.save(L.owner, { files: [f2], subfolder: 'תוכניות/קומה 1' });
  assert.equal(r.jobs[0].result.path, 'בית הכרם/תוכניות/קומה 1/תוכנית (2).pdf');
  assert.equal(L.fake.byPath(root.id, 'בית הכרם/תוכניות/קומה 1/תוכנית.pdf').content.toString(), 'small', 'the first is untouched');
  const f3 = await file(L, 'plan.pdf', 'third', p);
  r = await L.drive.save(L.owner, { files: [f3] });
  assert.equal(r.jobs[0].result.path, 'בית הכרם/plan (2).pdf', 'PLAN.pdf exists: case-insensitive, as on the synced PC');
  // a big file: resumable, in chunks, the sha256 checked before the last chunk
  const big = 'x'.repeat(50) + 'y'.repeat(50) + 'z'.repeat(30);
  const f4 = await file(L, 'big.txt', big, p);
  r = await L.drive.save(L.owner, { files: [f4] });
  assert.equal(r.status, 'done'); assert.equal(L.fake.lastUpload.kind, 'resumable'); assert.equal(L.fake.lastUpload.puts, 4);
  assert.equal(L.fake.byPath(root.id, 'בית הכרם/big.txt').content.toString(), big);
  // a file whose bytes no longer match the sha256 the job carries: never completed, the upload is cancelled
  const f5 = await file(L, 'bad.txt', big, p);
  L.db.prepare('UPDATE files SET sha256=? WHERE id=?').run('0'.repeat(64), f5);
  r = await L.drive.save(L.owner, { files: [f5] });
  assert.equal(r.status, 'failed'); assert.equal(r.jobs[0].error_code, 'sha_mismatch');
  assert.equal(L.fake.byPath(root.id, 'בית הכרם/bad.txt'), null); assert.ok([...L.fake.sessions.values()].length === 0, 'the session was cancelled');
  assert.equal(notes(L).at(-1).text, 'לא נשמר ב-Google Drive: bad.txt. הקובץ הגיע פגום, לא נשמר');
  assert.deepEqual(L.db.prepare('SELECT drive_folder f, drive_folder_by b FROM projects WHERE id=?').get(p), { f: 'בית הכרם', b: 'created' }, 'the folder made for the project is remembered');
  assert.ok(L.drive.status().folder.folders.includes('בית הכרם'), 'the folder state was refreshed after the write');
});

test('list, mkdir -p, move and rename: inside the root, no overwrite, a folder never into itself; duplicate names are reported and the oldest is used', async () => {
  const L = lib(); const root = await ready(L);
  const tower = L.fake.byPath(root.id, 'מגדל הים');
  L.fake.add({ name: 'a.pdf', parents: [tower.id], content: 'A1' });
  L.fake.add({ name: 'a.pdf', parents: [tower.id], content: 'A2' }); // Drive allows it
  L.fake.add({ name: 'b.pdf', parents: [root.id], content: 'B' });
  let r = await L.drive.list(L.owner, { path: 'מגדל הים' });
  assert.equal(r.status, 'done'); assert.deepEqual(r.jobs[0].result.entries.map((e) => e.name), ['a.pdf', 'a.pdf']); assert.deepEqual(r.jobs[0].result.ambiguous, ['a.pdf']);
  assert.equal(notes(L).length, 0, 'the tool returned the listing');
  r = await L.drive.mkdir(L.owner, { path: 'מגדל הים/חוזים/2026' });
  assert.equal(r.jobs[0].result.created, true); assert.ok(L.fake.byPath(root.id, 'מגדל הים/חוזים/2026'));
  r = await L.drive.mkdir(L.owner, { path: 'מגדל הים/חוזים' }); assert.equal(r.jobs[0].result.created, false);
  // move: the oldest a.pdf goes; the destination folder is created; a clash there is numbered
  L.fake.add({ name: 'a.pdf', parents: [L.fake.byPath(root.id, 'מגדל הים/חוזים').id], content: 'there' });
  r = await L.drive.move(L.owner, { from: 'מגדל הים/a.pdf', to_dir: 'מגדל הים/חוזים' });
  assert.equal(r.jobs[0].result.path, 'מגדל הים/חוזים/a (2).pdf'); assert.equal(L.fake.byPath(root.id, 'מגדל הים/חוזים/a (2).pdf').content.toString(), 'A1');
  r = await L.drive.move(L.owner, { from: 'b.pdf', to_dir: 'ארכיון/ישן' });
  assert.equal(r.jobs[0].result.path, 'ארכיון/ישן/b.pdf');
  await assert.rejects(() => L.drive.move(L.owner, { from: 'מגדל הים', to_dir: 'מגדל הים/חוזים/2026' }), /לתוך עצמה/);
  // the same check in the executor, by folder ids (a job queued around the core check)
  const id = L.drive.createJob('move', { from: 'מגדל הים', to_dir: 'מגדל הים/חוזים/2026' }); await settle(L);
  assert.equal(L.drive.getRow(id).error_code, 'bad_path'); assert.ok(L.fake.byPath(root.id, 'מגדל הים/חוזים/2026'));
  // rename: no overwrite, the extension kept, a case-only change is a plain rename
  r = await L.drive.rename(L.owner, { path: 'מגדל הים/a.pdf', name: 'חוזה' });
  assert.equal(r.jobs[0].result.path, 'מגדל הים/חוזה.pdf');
  r = await L.drive.rename(L.owner, { path: 'מגדל הים/חוזים/a (2).pdf', name: 'A.pdf' });
  assert.equal(r.jobs[0].result.path, 'מגדל הים/חוזים/A (2).pdf', 'a.pdf exists there (case-insensitive)');
  r = await L.drive.rename(L.owner, { path: 'מגדל הים/חוזה.pdf', name: 'חוזה.PDF' });
  assert.equal(r.jobs[0].result.path, 'מגדל הים/חוזה.PDF');
  r = await L.drive.rename(L.owner, { path: 'מגדל הים/nothing.pdf', name: 'x' });
  assert.equal(r.status, 'failed'); assert.equal(r.jobs[0].error_code, 'not_found');
  assert.equal(notes(L).at(-1).text, 'לא שונה השם של מגדל הים/nothing.pdf ב-Google Drive. הקובץ או התיקייה לא נמצאו');
  assert.ok(!L.fake.calls.some((c) => c.method === 'DELETE' && c.url.includes('/drive/v3/files')), 'nothing is ever deleted permanently');
});

test('delete: only the owner\'s yes on the card makes the job; it goes to the Google Drive trash; a job without the approval is refused', async () => {
  const L = lib(); const root = await ready(L);
  const x = L.fake.add({ name: 'ישן.pdf', parents: [L.fake.byPath(root.id, 'מגדל הים').id], content: 'old' });
  const ask = L.drive.requestDelete(L.owner, { path: 'מגדל הים/ישן.pdf' });
  assert.equal(L.db.prepare('SELECT COUNT(*) n FROM drive_jobs').get().n, 0, 'nothing before yes');
  assert.equal(L.db.prepare('SELECT text FROM chat_messages WHERE confirm_id=?').get(ask.confirm_id).text, 'האם למחוק מ-Google Drive את "מגדל הים/ישן.pdf"? הפריט יעבור לסל של Google Drive, ואפשר לשחזר אותו משם.');
  const no = L.drive.requestDelete(L.owner, { path: 'מגדל הים/ישן.pdf' }); L.confirm.answer(L.store.ownerId(), no.confirm_id, false);
  assert.equal(L.db.prepare('SELECT COUNT(*) n FROM drive_jobs').get().n, 0);
  L.confirm.answer(L.store.ownerId(), ask.confirm_id, true); await settle(L);
  assert.equal(L.fake.files.get(x.id).trashed, true, 'in the trash'); assert.ok(L.fake.files.has(x.id), 'not removed');
  assert.equal(notes(L).at(-1).text, 'הועבר לסל של Google Drive: מגדל הים/ישן.pdf');
  // a delete job made around the card (a forged row): refused, nothing trashed
  const y = L.fake.add({ name: 'keep.pdf', parents: [root.id], content: 'k' });
  const id = L.drive.createJob('delete', { path: 'keep.pdf' }); await settle(L);
  assert.equal(L.drive.getRow(id).error_code, 'refused'); assert.equal(L.fake.files.get(y.id).trashed, false);
  // an approval of another path does not cover this one
  const id2 = L.drive.createJob('delete', { path: 'keep.pdf' }, { approval: { confirm_id: ask.confirm_id, approved_at: new Date().toISOString() } }); await settle(L);
  assert.equal(L.drive.getRow(id2).error_code, 'refused'); assert.equal(L.fake.files.get(y.id).trashed, false);
});

test('the ancestry guard: an item that is not below the root is never read, trashed or found, even when a listing returns it', async () => {
  const L = lib(); const root = await ready(L);
  const priv = L.fake.byPath(L.fake.MY_ROOT, 'Private');
  const secret = L.fake.add({ name: 'secret.txt', parents: [priv.id], content: 'outside words' });
  L.fake.add({ name: 'inside.txt', parents: [root.id], content: 'inside words' });
  // search: Drive searches the whole account; only what is below the root comes back
  const s = await L.drive.search(L.owner, { q: 'words' });
  assert.deepEqual(s.results.map((x) => x.path), ['inside.txt']); assert.equal(s.outside_skipped, 1);
  // a listing that (wrongly) shows an outside item inside the root: resolving by name finds it, the guard refuses it
  L.fake.leak = [{ parent: root.id, id: secret.id }];
  await assert.rejects(() => L.drive.read(L.owner, { path: 'secret.txt' }), (e) => e.status === 403 && e.extra.code === 'outside_root');
  const ask = L.drive.requestDelete(L.owner, { path: 'secret.txt' }); L.confirm.answer(L.store.ownerId(), ask.confirm_id, true); await settle(L);
  const job = L.drive.jobs({ limit: 1 })[0];
  assert.equal(job.kind, 'delete'); assert.equal(job.error_code, 'outside_root'); assert.equal(L.fake.files.get(secret.id).trashed, false);
  let r = await L.drive.rename(L.owner, { path: 'secret.txt', name: 'x.txt' }); assert.equal(r.jobs[0].error_code, 'outside_root'); assert.equal(secret.name, 'secret.txt');
  r = await L.drive.move(L.owner, { from: 'secret.txt', to_dir: 'מגדל הים' }); assert.equal(r.jobs[0].error_code, 'outside_root'); assert.deepEqual(secret.parents, [priv.id]);
  assert.throws(() => D.normPath('../Private/secret.txt'), /נתיב/, 'and a path can never climb out');
});

test('read: Google Docs and Sheets exported as text, other files through the attachment extraction, paged by offset; search by name or words, inside a project', async () => {
  const L = lib(); const root = await ready(L);
  const tower = L.fake.byPath(root.id, 'מגדל הים');
  L.fake.add({ name: 'סיכום', mimeType: 'application/vnd.google-apps.document', parents: [tower.id], content: '﻿סיכום פגישה: היתר בנייה התקבל' });
  L.fake.add({ name: 'תקציב', mimeType: 'application/vnd.google-apps.spreadsheet', parents: [tower.id], content: 'a,b\n1,2' });
  L.fake.add({ name: 'notes.txt', parents: [tower.id], content: 'line one\n' + 'z'.repeat(3000) });
  L.fake.add({ name: 'table.csv', parents: [root.id], content: 'x,y\n3,4' });
  const p = project(L, 'מגדל הים'); L.drive.automap();
  let r = await L.drive.read(L.owner, { project: p, path: 'סיכום' });
  assert.equal(r.text, 'סיכום פגישה: היתר בנייה התקבל'); assert.equal(L.fake.lastExport, 'text/plain'); assert.equal(r.path, 'מגדל הים/סיכום');
  r = await L.drive.read(L.owner, { path: 'מגדל הים/תקציב' }); assert.equal(r.text, 'a,b\n1,2'); assert.equal(L.fake.lastExport, 'text/csv');
  r = await L.drive.read(L.owner, { path: 'מגדל הים/notes.txt', max_chars: 500 });
  assert.equal(r.text.length, 500); assert.equal(r.truncated, true); assert.equal(r.next_offset, 500); assert.equal(r.total_chars, 3009);
  r = await L.drive.read(L.owner, { path: 'מגדל הים/notes.txt', offset: 3000 }); assert.equal(r.text, 'zzzzzzzzz'); assert.equal(r.truncated, false);
  r = await L.drive.read(L.owner, { path: 'table.csv' }); assert.match(r.text, /x,y/);
  await assert.rejects(() => L.drive.read(L.owner, { path: 'מגדל הים' }), /תיקייה/);
  await assert.rejects(() => L.drive.read(L.owner, { path: 'nothing.pdf' }), (e) => e.status === 404);
  await assert.rejects(() => L.drive.read(L.owner, { path: '' }), /חסר נתיב/);
  let s = await L.drive.search(L.owner, { q: 'היתר' }); assert.deepEqual(s.results.map((x) => x.path), ['מגדל הים/סיכום']);
  s = await L.drive.search(L.owner, { q: 'היתר', names_only: true }); assert.deepEqual(s.results, []);
  s = await L.drive.search(L.owner, { q: 'x,y', project: p }); assert.deepEqual(s.results, [], 'table.csv is outside the project folder');
  s = await L.drive.search(L.owner, { q: 'x,y' }); assert.deepEqual(s.results.map((x) => x.path), ['table.csv']);
  await assert.rejects(() => L.drive.search(L.owner, { q: 'a' }), /שני תווים/);
  // with Alex Link as the executor there is no read: one Hebrew line, no error
  L.drive.setExecutor('device');
  r = await L.drive.read(L.owner, { path: 'x.pdf' }); assert.equal(r.available, false); assert.match(r.reason_he, /רק דרך Google Drive/);
});

test('invalid_grant: the connection is marked lost with a Hebrew reason, the job fails with one line, nothing new is queued; disconnect forgets the tokens and goes back to Alex Link', async () => {
  const L = lib(); await ready(L);
  const f = await file(L, 'a.txt', 'abc');
  L.fake.revokeAll(); // the owner removed the access in his Google account
  L.db.prepare("UPDATE settings SET value='0' WHERE key='gdrive_access_exp'").run();
  const r = await L.drive.save(L.owner, { files: [f] });
  assert.equal(r.status, 'failed'); assert.equal(r.jobs[0].error_code, 'auth_failed');
  assert.match(notes(L).at(-1).text, /^לא נשמר ב-Google Drive: a\.txt\. החיבור ל-Google Drive פג/);
  const av = L.drive.availability(); assert.equal(av.reason, 'auth_failed'); assert.match(av.reason_he, /צריך לחבר מחדש/);
  const r2 = await L.drive.save(L.owner, { files: [f] }); assert.equal(r2.queued, false); assert.match(r2.note, /לחבר מחדש/);
  assert.equal(L.g.view().connected, false); assert.match(L.g.view().error_he, /לחבר מחדש/);
  // reconnect works again
  await connect(L); assert.equal(L.drive.availability().available, true);
  const rt = setting(L, 'gdrive_refresh_token');
  const v = await L.g.disconnect();
  assert.deepEqual(L.fake.revoked, [rt], 'the refresh token is revoked at Google');
  assert.equal(v.connected, false); assert.equal(v.root, null); assert.equal(v.has_secret, true, 'the client stays for the next connect');
  for (const k of ['gdrive_refresh_token', 'gdrive_access_token', 'gdrive_email', 'gdrive_root_id', 'drive_executor']) assert.equal(setting(L, k), null, k);
  assert.equal(L.drive.executor().name, 'device');
  // a new client id forgets the tokens of the old one
  await connect(L); L.g.setClient({ client_id: 'other-client.apps.googleusercontent.com' }); assert.equal(setting(L, 'gdrive_refresh_token'), null);
});

test('a transient error (503, network) is retried; a queued job made in another process (the runner) is picked up by the worker loop', async () => {
  const L = lib(); const root = await ready(L);
  let n = 0; L.fake.fail = (m, u) => (u.pathname === '/drive/v3/files' && m === 'POST' && n++ < 2 ? new Response('{}', { status: 503 }) : null);
  let r = await L.drive.mkdir(L.owner, { path: 'retry' }); assert.equal(r.status, 'done'); assert.equal(n, 3);
  L.fake.fail = (m, u) => (u.pathname === '/drive/v3/files' && m === 'POST' ? Promise.reject(new Error('ECONNRESET')) : null);
  r = await L.drive.mkdir(L.owner, { path: 'down' }); assert.equal(r.status, 'failed'); assert.equal(r.jobs[0].error_code, 'unavailable');
  assert.equal(notes(L).at(-1).text, 'לא נוצרה התיקייה down ב-Google Drive. Google Drive לא זמין כרגע');
  L.fake.fail = null;
  // the runner registers the executor without a worker: its job waits as pending until the server's loop runs it
  const runnerDrive = D.createDrive({ db: L.db, store: L.store, confirm: L.confirm, siteUrl: () => BASE });
  require('../lib/drive-device').attach(runnerDrive, { db: L.db, outboxKey: () => 'd'.repeat(64) });
  G.attach(runnerDrive, { db: L.db, fetchImpl: () => { throw new Error('the runner must not call Google'); }, ...OPTS, worker: false });
  const id = runnerDrive.createJob('mkdir', { path: 'from-runner' });
  await new Promise((res) => setImmediate(res));
  assert.equal(L.drive.getRow(id).status, 'pending');
  await L.g.tick(); await L.g.idle();
  assert.equal(L.drive.getRow(id).status, 'done'); assert.ok(L.fake.byPath(root.id, 'from-runner'));
});

test('the site routes: the owner\'s session only for the Google settings; the callback is bound to his session and returns to Settings; read and search for the assistant in any run', async () => {
  const { build } = require('../lib/server'); const attachOwner = require('./helpers/owner');
  const fake = createFakeGoogle();
  const db = open(':memory:'); const app = attachOwner(build({ db, token: 'tok-gd', loginDelayMs: 0, googleFetch: fake.fetch, googleDrive: { retryMs: [0], pollMs: 60000, log: () => {} } }), db);
  const bearer = { authorization: 'Bearer tok-gd' }; const H = await app.ownerH();
  for (const [m, u] of [['GET', '/api/drive/google'], ['POST', '/api/drive/google/client'], ['POST', '/api/drive/google/connect'], ['GET', '/api/drive/google/folders'], ['POST', '/api/drive/google/root'], ['POST', '/api/drive/google/disconnect'], ['POST', '/api/drive/executor'], ['GET', '/api/drive/google/callback?code=x&state=y']]) {
    assert.equal((await app.inject({ method: m, url: u, headers: bearer, payload: m === 'POST' ? {} : undefined })).statusCode, 403, `${m} ${u}: not for the token`);
  }
  assert.equal((await app.inject({ method: 'GET', url: '/api/drive/google/callback?code=x&state=y' })).statusCode, 401, 'not signed in');
  let r = await app.inject({ method: 'POST', url: '/api/drive/google/client', headers: H, payload: { client_id: fake.clientId, client_secret: fake.secret } });
  assert.equal(r.statusCode, 200, r.body); assert.ok(!r.body.includes(fake.secret), 'the secret is write-only'); assert.equal(r.json().redirect_uri, 'https://tasks.example.org/api/drive/google/callback');
  assert.match(r.headers['cache-control'], /no-store/);
  r = await app.inject({ method: 'POST', url: '/api/drive/google/client', headers: H, payload: { client_id: 'bad' } }); assert.equal(r.statusCode, 400); assert.match(r.json().error, /Client ID/);
  const url = (await app.inject({ method: 'POST', url: '/api/drive/google/connect', headers: H, payload: {} })).json().url;
  const state = new URL(url).searchParams.get('state');
  const H2 = await app.ownerH(); // another session of the owner (another browser) cannot finish this flow
  r = await app.inject({ method: 'GET', url: `/api/drive/google/callback?code=good-code&state=${state}`, headers: { cookie: H2.cookie } });
  assert.equal(r.statusCode, 302); assert.equal(r.headers.location, '/settings?c=drive&g=state');
  const url2 = (await app.inject({ method: 'POST', url: '/api/drive/google/connect', headers: H, payload: {} })).json().url;
  r = await app.inject({ method: 'GET', url: `/api/drive/google/callback?code=good-code&state=${new URL(url2).searchParams.get('state')}`, headers: { cookie: H.cookie } });
  assert.equal(r.statusCode, 302); assert.equal(r.headers.location, '/settings?c=drive&g=ok');
  let g = (await app.inject({ method: 'GET', url: '/api/drive/google', headers: H })).json();
  assert.equal(g.connected, true); assert.equal(g.email, 'owner@mail.example');
  for (const k of ['gdrive_refresh_token', 'gdrive_access_token', 'gdrive_client_secret']) assert.ok(!JSON.stringify(g).includes(db.prepare('SELECT value FROM settings WHERE key=?').get(k).value));
  const work = fake.folder('Work'); fake.add({ name: 'doc.txt', parents: [work.id], content: 'hello from drive' });
  assert.deepEqual((await app.inject({ method: 'GET', url: '/api/drive/google/folders', headers: H })).json().folders.map((x) => x.name), ['Work']);
  r = await app.inject({ method: 'POST', url: '/api/drive/google/root', headers: H, payload: { id: work.id } }); assert.equal(r.statusCode, 200, r.body);
  const st = (await app.inject({ method: 'GET', url: '/api/drive', headers: bearer })).json(); assert.equal(st.executor, 'google'); assert.equal(st.available, true);
  // the assistant in a background run (no chat run): read and search yes, writes no
  const agent = { ...bearer, 'x-mesimot-via': 'mcp' };
  r = await app.inject({ method: 'POST', url: '/api/drive/read', headers: agent, payload: { path: 'doc.txt' } }); assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().text, 'hello from drive');
  r = await app.inject({ method: 'POST', url: '/api/drive/search', headers: agent, payload: { q: 'hello' } }); assert.deepEqual(r.json().results.map((x) => x.path), ['doc.txt']);
  r = await app.inject({ method: 'POST', url: '/api/drive/read', headers: agent, payload: { path: 'none.txt' } }); assert.equal(r.statusCode, 404); assert.equal(r.json().code, 'not_found');
  assert.equal((await app.inject({ method: 'POST', url: '/api/drive/mkdir', headers: agent, payload: { path: 'x' } })).statusCode, 403);
  r = await app.inject({ method: 'POST', url: '/api/drive/executor', headers: H, payload: { executor: 'device' } }); assert.equal(r.json().executor, 'device');
  r = await app.inject({ method: 'POST', url: '/api/drive/google/disconnect', headers: H, payload: {} }); assert.equal(r.json().connected, false);
  g = (await app.inject({ method: 'GET', url: '/api/drive/google', headers: H })).json(); assert.equal(g.status, 'not_connected');
  await app.close();
});

test('Google Sheets: created in a project folder with headers, never twice; rows added and cells changed as typed; read back; only sheets below the root; a disabled API says how to enable it', async () => {
  const L = lib(); await ready(L);
  const p = project(L, 'מגדל הים');
  let r = await L.drive.sheetCreate(L.owner, { project: p, dir: 'בטיחות', name: 'ביקורי בטיחות', headers: 'תאריך, סוג, סטטוס' });
  assert.equal(r.created, true); assert.equal(r.path, 'מגדל הים/בטיחות/ביקורי בטיחות'); assert.deepEqual(r.headers, ['תאריך', 'סוג', 'סטטוס']);
  { const x = L.fake.files.get(r.id); assert.equal(x.tab.rightToLeft, true, 'a Hebrew sheet reads right to left'); assert.equal(x.locale, 'iw_IL');
    assert.ok(x.batch.some((q) => q.repeatCell && q.repeatCell.cell.userEnteredFormat.textFormat.bold), 'a bold header row'); }
  const again = await L.drive.sheetCreate(L.owner, { project: p, dir: 'בטיחות', name: 'ביקורי בטיחות' });
  assert.equal(again.exists, true); assert.equal(again.id, r.id, 'the same name is the same sheet, not a second one');
  r = await L.drive.sheetAppend(L.owner, { project: p, path: 'בטיחות/ביקורי בטיחות', rows: [['2026-11-12', 'חודשי', 'בוצע'], ['2026-12-10', 'חודשי', 'מתוכנן']] });
  assert.equal(r.appended, 2);
  r = await L.drive.sheetUpdate(L.owner, { id: again.id, range: 'C3', rows: '[["בוצע"]]' }); assert.equal(r.updated_cells, 1);
  r = await L.drive.sheetRead(L.owner, { path: 'מגדל הים/בטיחות/ביקורי בטיחות' });
  assert.deepEqual(r.rows, [['תאריך', 'סוג', 'סטטוס'], ['2026-11-12', 'חודשי', 'בוצע'], ['2026-12-10', 'חודשי', 'בוצע']]); assert.deepEqual(r.tabs, ['Sheet1']);
  // the assistant outside the owner's chat or his routine: read yes, write no
  const bg = { owner: false, run: 5, chat: false };
  assert.equal((await L.drive.sheetRead(bg, { id: again.id })).rows.length, 3);
  await assert.rejects(() => L.drive.sheetAppend(bg, { id: again.id, rows: [['x']] }), (e) => e.status === 403);
  await assert.rejects(() => L.drive.sheetCreate(bg, { name: 'x' }), (e) => e.status === 403);
  // an older Hebrew sheet made left to right: the owner's or a routine's read or write turns it; a background read does not write
  const old = L.fake.add({ name: 'ישן', mimeType: 'application/vnd.google-apps.spreadsheet', parents: [L.fake.byName('Work').id] });
  old.grid = [['תאריך', 'פרויקט']];
  await L.drive.sheetRead(bg, { id: old.id }); assert.equal(old.tab.rightToLeft, false);
  await L.drive.sheetRead(L.owner, { id: old.id }); assert.equal(old.tab.rightToLeft, true);
  const en = L.fake.add({ name: 'Costs', mimeType: 'application/vnd.google-apps.spreadsheet', parents: [L.fake.byName('Work').id] });
  await L.drive.sheetAppend(L.owner, { id: en.id, rows: [['a', 1]] }); assert.equal(en.tab.rightToLeft, false, 'an English sheet stays as it is');
  // not a sheet, outside the root, a bad range, no rows
  L.fake.add({ name: 'notes.txt', parents: [L.fake.byName('Work').id], content: 'x' });
  await assert.rejects(() => L.drive.sheetRead(L.owner, { path: 'notes.txt' }), (e) => e.extra && e.extra.code === 'not_sheet');
  const out = L.fake.add({ name: 'private', mimeType: 'application/vnd.google-apps.spreadsheet', parents: [L.fake.byName('Private').id] });
  await assert.rejects(() => L.drive.sheetRead(L.owner, { id: out.id }), (e) => e.status === 403 && e.extra.code === 'outside_root');
  await assert.rejects(() => L.drive.sheetUpdate(L.owner, { id: again.id, range: 'a!b!c', rows: [['x']] }), (e) => e.extra && e.extra.code === 'bad_range');
  await assert.rejects(() => L.drive.sheetAppend(L.owner, { id: again.id, rows: [] }), /חסרות שורות/);
  // a routine run's write is logged with its range, and the code's check reads it back; a saved path exists or not
  const rtRun = { owner: false, run: 77, chat: true };
  await L.drive.sheetAppend(rtRun, { id: again.id, rows: [['2027-01-14', 'רבעוני', 'מתוכנן']] });
  const w = L.db.prepare('SELECT * FROM sheet_writes WHERE run_id=77').get();
  assert.equal(w.sheet_id, again.id); assert.match(w.range, /!A4:[A-Z]+4$/); assert.deepEqual(JSON.parse(w.rows), [['2027-01-14', 'רבעוני', 'מתוכנן']]);
  assert.deepEqual((await L.drive.rangeNow(w.sheet_id, w.range)).rows, [['2027-01-14', 'רבעוני', 'מתוכנן']]);
  assert.equal(L.db.prepare('SELECT COUNT(*) n FROM sheet_writes').get().n, 1, 'only runs are logged, not the owner');
  assert.equal((await L.drive.exists('מגדל הים/בטיחות/ביקורי בטיחות')).exists, true);
  assert.equal((await L.drive.exists('מגדל הים/בטיחות/אין כזה.pdf')).exists, false);
  L.fake.sheetsOff = true;
  await assert.rejects(() => L.drive.sheetRead(L.owner, { id: again.id }), (e) => e.extra && e.extra.code === 'sheets_disabled' && /Google Sheets API[\s\S]*console\.developers\.google\.com\/apis\/api\/sheets\.googleapis\.com/.test(e.message));
});

test('helpers: numbered names like Alex Link, Drive query strings escaped', () => {
  assert.equal(G.numbered('a.pdf', 2), 'a (2).pdf'); assert.equal(G.numbered('archive.tar.gz', 3), 'archive.tar (3).gz'); assert.equal(G.numbered('folder.v2', 2, true), 'folder.v2 (2)'); assert.equal(G.numbered('.env', 2), '.env (2)');
  assert.equal(G.freeName('a.pdf', ['A.PDF', 'a (2).pdf']), 'a (3).pdf');
  assert.equal(G.qstr("it's a \\ test"), "'it\\'s a \\\\ test'");
  assert.equal(require('./helpers/fake-gdrive').compile(`'x' in parents and trashed = false and (name contains 'a' or fullText contains 'b')`)({ parents: ['x'], trashed: false, name: 'A', content: null }), true);
  assert.ok(crypto && FOLDER);
});
