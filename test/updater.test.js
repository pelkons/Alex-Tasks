'use strict';
// Updates from GitHub releases: a local bare repository is "origin", nothing touches the network or the real tree.
const test = require('node:test');
const assert = require('node:assert/strict');
const fs = require('fs'); const os = require('os'); const path = require('path'); const crypto = require('crypto');
const { execFileSync } = require('child_process');
const { open } = require('../lib/db');
const auth = require('../lib/auth');
const { build } = require('../lib/server');
const U = require('../lib/updater');
const connector = require('../lib/connector');

const ENV = { ...process.env, GIT_AUTHOR_NAME: 't', GIT_AUTHOR_EMAIL: 't@example.test', GIT_COMMITTER_NAME: 't', GIT_COMMITTER_EMAIL: 't@example.test', GIT_CONFIG_GLOBAL: '/dev/null', GIT_CONFIG_SYSTEM: '/dev/null' };
const git = (cwd, ...a) => execFileSync('git', a, { cwd, env: ENV, encoding: 'utf8' }).trim();
const tmp = (n) => fs.mkdtempSync(path.join(os.tmpdir(), `upd-${n}-`));
const CL = (...secs) => '# Changelog\n\n' + secs.map(([v, en, he]) => `## ${v} - 2026-01-01\n\n### English\n${en.map((x) => '- ' + x).join('\n')}\n\n### עברית\n${he.map((x) => '- ' + x).join('\n')}\n`).join('\n');

// maintainer clone (m) pushes to a bare origin; helper makes release commits
function world() {
  const bare = tmp('bare'); git(bare, 'init', '-q', '--bare', '-b', 'main', '.');
  const m = tmp('m'); git(m, 'init', '-q', '-b', 'main'); git(m, 'remote', 'add', 'origin', bare);
  fs.writeFileSync(path.join(m, 'package.json'), JSON.stringify({ name: 'x', version: '0.1.0' })); fs.writeFileSync(path.join(m, 'CHANGELOG.md'), CL(['0.1.0', ['first'], ['ראשון']]));
  git(m, 'add', '-A'); git(m, 'commit', '-q', '-m', 'one'); git(m, 'push', '-q', 'origin', 'main');
  const release = (ver, files = {}, bullets = [[`n ${ver}`], [`חדש ${ver}`]]) => {
    for (const [f, c] of Object.entries(files)) { fs.mkdirSync(path.dirname(path.join(m, f)), { recursive: true }); fs.writeFileSync(path.join(m, f), c); }
    fs.writeFileSync(path.join(m, 'package.json'), JSON.stringify({ name: 'x', version: ver }));
    const old = fs.readFileSync(path.join(m, 'CHANGELOG.md'), 'utf8').replace('# Changelog\n\n', '');
    fs.writeFileSync(path.join(m, 'CHANGELOG.md'), CL([ver, ...bullets]) + '\n' + old);
    git(m, 'add', '-A'); git(m, 'commit', '-q', '-m', 'Release ' + ver); git(m, 'tag', '-a', 'v' + ver, '-m', ver); git(m, 'push', '-q', 'origin', 'main', 'v' + ver);
  };
  const user = () => { const u = tmp('u'); git(u, 'clone', '-q', bare, '.'); return u; };
  return { bare, m, release, user };
}
function mk(root, o = {}) {
  const db = open(':memory:'); const calls = []; const said = [];
  const exec = o.exec || (async (cmd, args, x) => { if (cmd === 'bash' && args[0] === '-c') return U.defaultExec(cmd, args, x); calls.push([cmd, ...args].join(' ')); return { code: 0, output: '' }; });
  const upd = U.createUpdater({ db, root, exec, notify: async (t) => said.push(t), deployCmd: o.deployCmd || 'true', fetch: o.fetch, connector: o.connector });
  return { db, upd, calls, said };
}

test('versions compare numerically, 0.10.0 is newer than 0.9.0, prereleases are not tags', () => {
  assert.equal(U.compareVersions('0.10.0', '0.9.0'), 1); assert.equal(U.compareVersions('v1.2.3', '1.2.3'), 0); assert.equal(U.compareVersions('0.9.9', '0.10.0'), -1); assert.equal(U.compareVersions('1.0.0-rc1', '1.0.0'), null);
  assert.equal(U.newestTag(['v0.9.0', 'v0.10.0', 'v1.0.0-rc1', 'v0.2.0', 'junk']), 'v0.10.0'); assert.equal(U.newestTag(['v1.0.0-rc1']), null);
});

test('changelog: the sections between two versions, English and Hebrew, newest first', () => {
  const t = CL(['0.3.0', ['c'], ['ג']], ['0.2.0', ['b1', 'b2'], ['ב1', 'ב2']], ['0.1.0', ['a'], ['א']]);
  const r = U.changelogBetween(t, '0.1.0', '0.3.0');
  assert.deepEqual(r.map((s) => s.version), ['0.3.0', '0.2.0']); assert.deepEqual(r[1].he, ['ב1', 'ב2']); assert.deepEqual(r[1].en, ['b1', 'b2']); assert.equal(r[1].date, '2026-01-01');
  assert.deepEqual(U.changelogBetween(t, '0.3.0', '0.3.0'), []); assert.equal(U.changelogBetween(t, null, '0.2.0').length, 2);
});

test('check: no release yet, then up to date', async () => {
  const w = world(); const u = w.user(); const { upd } = mk(u);
  assert.equal((await upd.check()).state, 'no_release');
  w.release('0.2.0'); // the user's checkout is behind: it first becomes available
  w.m && git(u, 'fetch', '-q', '--tags'); git(u, 'checkout', '-q', 'v0.2.0'); git(u, 'checkout', '-q', '-B', 'main');
  const s = await upd.check(); assert.equal(s.state, 'up_to_date'); assert.equal(s.latest, '0.2.0'); assert.equal(s.current, '0.2.0');
});

test('check: available, with the changelog of every waiting version; apply fast-forwards and deploys', async () => {
  const w = world(); const u = w.user(); w.release('0.2.0'); w.release('0.3.0', { 'deploy/systemd/mesimot-new.timer': '[Timer]\n', 'package-lock.json': '{}' });
  const { upd, calls, said } = mk(u); const s = await upd.check();
  assert.equal(s.state, 'available'); assert.equal(s.latest, '0.3.0'); assert.deepEqual(s.changelog.map((c) => c.version), ['0.3.0', '0.2.0']);
  const r = await upd.apply(); assert.equal(r.ok, true, JSON.stringify(r));
  assert.equal(git(u, 'rev-parse', 'HEAD'), git(w.m, 'rev-parse', 'v0.3.0^{commit}'));
  assert.ok(calls.some((c) => c.startsWith('npm ci')), 'the lock file changed: npm ci');
  assert.ok(calls.some((c) => c.includes('deploy/units.sh --enable mesimot-new.timer')), 'a new timer is enabled: ' + calls.join(' | '));
  assert.equal(said.length, 1); assert.match(said[0], /^עודכנתי לגרסה 0\.3\.0/); assert.match(said[0], /חדש 0\.3\.0/); assert.match(said[0], /חדש 0\.2\.0/);
  assert.match(said[0], /2 גרסאות מאז/, 'a skipped version is announced'); assert.match(said[0], /^גרסה 0\.3\.0/m); assert.match(said[0], /^גרסה 0\.2\.0/m);
  assert.ok(said[0].indexOf('גרסה 0.3.0') < said[0].indexOf('גרסה 0.2.0'), 'newest first');
  const st = upd.state(); assert.equal(st.last.ok, true); assert.equal(st.last.version, '0.3.0'); assert.equal(st.state, 'up_to_date'); assert.equal(st.running, null);
});

test('apply: a deploy that fails is reported as rolled back and not retried by the timer', async () => {
  const w = world(); const u = w.user(); w.release('0.2.0'); const before = git(u, 'rev-parse', 'HEAD');
  // the fake deploy fails the way scripts/deploy.sh does: it resets the tree to the previous commit and exits 1
  const { upd, said, db } = mk(u, { deployCmd: 'git reset -q --hard "$1"; exit 1' });
  const r = await upd.apply(); assert.equal(r.ok, false); assert.equal(git(u, 'rev-parse', 'HEAD'), before);
  assert.deepEqual(said, ['העדכון לגרסה 0.2.0 נכשל בבדיקה וחזרתי לגרסה הקודמת']);
  const st = upd.state(); assert.equal(st.last.ok, false); assert.equal(st.last.rolled_back, true); assert.equal(st.failed_tag, 'v0.2.0'); assert.equal(st.state, 'available');
  db.prepare("INSERT INTO settings (key,value) VALUES ('update_policy','auto')").run();
  const run = await upd.run(); assert.match(String(run.skipped), /failed/, 'auto does not loop on a failing version');
  assert.equal(said.length, 1);
});

test('apply: refuses when nothing is available, and a deploy failure that leaves HEAD moved is reset', async () => {
  const w = world(); const u = w.user(); const a = mk(u); assert.equal((await a.upd.apply()).ok, false);
  w.release('0.2.0'); const before = git(u, 'rev-parse', 'HEAD'); const b = mk(u, { deployCmd: 'exit 1' });
  assert.equal((await b.upd.apply()).ok, false); assert.equal(git(u, 'rev-parse', 'HEAD'), before, 'put back by the updater itself');
});

test('development: local commits, or a flag, are never updated; a pushed checkout ahead of the tag is not development', async () => {
  const w = world(); w.release('0.2.0'); const u = w.user();
  fs.writeFileSync(path.join(u, 'local.txt'), 'x'); git(u, 'add', '-A'); git(u, 'commit', '-q', '-m', 'mine');
  const { upd } = mk(u); assert.equal((await upd.check()).state, 'development'); assert.equal((await upd.apply()).ok, false);
  // a clone of main two commits after the release: pushed, so it is a normal installation that waits for the next release
  fs.writeFileSync(path.join(w.m, 'more.txt'), 'x'); git(w.m, 'add', '-A'); git(w.m, 'commit', '-q', '-m', 'more'); git(w.m, 'push', '-q', 'origin', 'main');
  const u2 = w.user(); const b = mk(u2); assert.equal((await b.upd.check()).state, 'up_to_date');
  w.release('0.3.0'); assert.equal((await b.upd.check()).state, 'available', 'main + a later release: fast-forward');
  git(u2, 'config', 'mesimot.development', 'true'); assert.equal((await b.upd.check()).state, 'development', 'the explicit flag wins');
});

test('blocked: a changed tracked file stops the update and is listed; untracked files do not', async () => {
  const w = world(); const u = w.user(); w.release('0.2.0'); fs.writeFileSync(path.join(u, 'untracked.txt'), 'x');
  const { upd } = mk(u); assert.equal((await upd.check()).state, 'available');
  fs.appendFileSync(path.join(u, 'CHANGELOG.md'), 'edit'); const s = await upd.check();
  assert.equal(s.state, 'blocked'); assert.deepEqual(s.dirty_files, ['CHANGELOG.md']); assert.equal((await upd.apply()).ok, false);
});

test('a prerelease tag is ignored', async () => {
  const w = world(); const u = w.user(); w.release('0.2.0'); git(w.m, 'tag', 'v0.3.0-rc1'); git(w.m, 'push', '-q', 'origin', 'v0.3.0-rc1');
  git(u, 'fetch', '-q', '--tags'); git(u, 'merge', '-q', '--ff-only', 'v0.2.0');
  const s = await mk(u).upd.check(); assert.equal(s.state, 'up_to_date'); assert.equal(s.latest, '0.2.0');
});

test('a network error keeps the old verdict and reports the error', async () => {
  const w = world(); const u = w.user(); w.release('0.2.0'); const { upd } = mk(u); assert.equal((await upd.check()).state, 'available');
  git(u, 'remote', 'set-url', 'origin', '/nonexistent/repo.git'); const s = await upd.check(); assert.equal(s.state, 'available'); assert.ok(s.error);
});

test('policy: off does nothing, notify tells once per version, auto applies', async () => {
  const w = world(); const u = w.user(); w.release('0.2.0'); const { upd, said, db } = mk(u);
  assert.equal(upd.policy(), 'auto'); upd.setPolicy('off'); assert.equal((await upd.run()).skipped, true); assert.equal(upd.state().state, 'unknown', 'off does not even check');
  assert.throws(() => upd.setPolicy('sometimes'));
  upd.setPolicy('notify'); await upd.run(); await upd.run(); assert.equal(said.length, 1); assert.match(said[0], /0\.2\.0/); assert.equal(git(u, 'tag', '--list').includes('v0.2.0'), true);
  assert.notEqual(git(u, 'rev-parse', 'HEAD'), git(w.m, 'rev-parse', 'HEAD'), 'notify never updates');
  w.release('0.3.0'); await upd.run(); assert.equal(said.length, 2);
  upd.setPolicy('auto'); const r = await upd.run(); assert.equal(r.applied.ok, true); assert.equal(git(u, 'rev-parse', 'HEAD'), git(w.m, 'rev-parse', 'HEAD'));
  assert.ok(db);
});

// ---- Alex Link assets
function keys() { const { publicKey, privateKey } = crypto.generateKeyPairSync('ed25519'); const hex = Buffer.from(publicKey.export({ format: 'jwk' }).x, 'base64url').toString('hex'); return { hex, sign: (v, sha) => crypto.sign(null, Buffer.from(`alexlink-update-v1|${v}|${sha}`), privateKey).toString('base64') }; }
function assetWorld(over = {}) {
  const k = keys(); const w = world(); const u = w.user(); git(u, 'remote', 'set-url', 'origin', 'https://github.com/example/repo.git');
  fs.mkdirSync(path.join(u, 'connector/windows/src/alexconn'), { recursive: true });
  fs.writeFileSync(path.join(u, 'connector/windows/src/alexconn/version.py'), `﻿VERSION = "2.0.0"\nUPDATE_PUBLIC_KEY = "${over.pub || k.hex}"\n`);
  const exe = Buffer.from('fake installer bytes'); const sha = crypto.createHash('sha256').update(exe).digest('hex');
  const json = { version: '2.0.0', sha256: over.sha || sha, size: exe.length, signature: over.sig || k.sign('2.0.0', sha) };
  const seen = []; const fetch = async (url) => { seen.push(url); const hit = (b) => ({ ok: true, status: 200, json: async () => json, arrayBuffer: async () => b });
    if (over.none) return { ok: false, status: 404 };
    if (url.endsWith('/alexlink-latest.json')) return hit(); if (url.endsWith('/AlexLink-Setup-2.0.0.exe')) return { ok: true, status: 200, arrayBuffer: async () => (over.exe || exe) }; return { ok: false, status: 404 }; };
  const dir = tmp('conn'); process.env.MESIMOT_CONNECTOR_DIR = dir; return { u, fetch, seen, dir, k };
}
const conn = (pubCheck) => ({ ...connector }); // the real module: verifyUpdateSig and publish

test('Alex Link asset: a good signed installer is published (key from version.py)', async () => {
  const a = assetWorld(); const { upd } = mk(a.u, { fetch: a.fetch, connector: conn() });
  const r = await upd.alexLinkAssets('v0.2.0'); assert.deepEqual(r, { ok: true, status: 'published', version: '2.0.0' });
  assert.ok(a.seen[0].startsWith('https://github.com/example/repo/releases/download/v0.2.0/'));
  const j = JSON.parse(fs.readFileSync(path.join(a.dir, 'latest.json'), 'utf8')); assert.equal(j.version, '2.0.0'); assert.ok(fs.existsSync(path.join(a.dir, 'AlexLink-Setup-2.0.0.exe')));
  assert.equal((await upd.alexLinkAssets('v0.2.0')).status, 'already');
});
test('Alex Link asset: a bad signature, a wrong key, a wrong sha256 and a changed file are refused and nothing is published', async () => {
  const other = keys();
  for (const over of [{ sig: Buffer.alloc(64).toString('base64') }, { pub: other.hex }, { sha: 'a'.repeat(64) }, { exe: Buffer.from('tampered') }]) {
    const a = assetWorld(over); const { upd } = mk(a.u, { fetch: a.fetch, connector: conn() }); const r = await upd.alexLinkAssets('v0.2.0');
    assert.equal(r.ok, false, JSON.stringify(over)); assert.equal(r.status, 'refused'); assert.equal(fs.existsSync(path.join(a.dir, 'latest.json')), false);
  }
});
test('Alex Link asset: no asset in the release means nothing happens', async () => {
  const a = assetWorld({ none: true }); const { upd } = mk(a.u, { fetch: a.fetch, connector: conn() }); assert.deepEqual(await upd.alexLinkAssets('v0.2.0'), { ok: true, status: 'none' }); assert.equal(fs.existsSync(path.join(a.dir, 'latest.json')), false);
});
test('connector.publish accepts an explicit public key and still refuses an unsigned file', () => {
  const k = keys(); const d = tmp('pub'); const f = path.join(d, 'AlexLink-Setup-3.0.0.exe'); fs.writeFileSync(f, 'abc');
  assert.throws(() => connector.publish(f, path.join(d, 'out'), { pubHex: k.hex }));
  const sha = crypto.createHash('sha256').update('abc').digest('hex'); fs.writeFileSync(f + '.sig', k.sign('3.0.0', sha));
  assert.equal(connector.publish(f, path.join(d, 'out'), { pubHex: k.hex }).version, '3.0.0'); assert.throws(() => connector.publish(f, path.join(d, 'out2')));
});

// ---- CLI and API
test('mesimot update check on a throw-away clone (no network, no tags: "no release")', () => {
  const w = world(); const u = w.user(); const dbf = path.join(tmp('db'), 't.db');
  const env = { ...ENV, MESIMOT_UPDATE_ROOT: u, MESIMOT_DB: dbf, MESIMOT_DB_KEY_FILE: path.join(path.dirname(dbf), 'k.key'), MESIMOT_CONFIG: path.join(__dirname, 'fixtures', 'config.json') };
  const out = JSON.parse(execFileSync(process.execPath, [path.join(__dirname, '..', 'bin', 'mesimot'), 'update', 'check'], { env, encoding: 'utf8' }));
  assert.equal(out.state, 'no_release'); assert.equal(out.policy, 'auto'); assert.equal(out.current, '0.1.0');
});

test('API: the owner session only; policy; apply is refused unless an update is available', async () => {
  const db = open(':memory:'); auth.setPassword(db, 'correct horse battery'); auth.resetFailures();
  let launched = null; let st = { state: 'up_to_date', latest: '0.1.0', latest_tag: 'v0.1.0', current: '0.1.0' }; let pol = 'auto';
  const fake = { state: () => st, policy: () => pol, setPolicy: (p) => { if (!U.POLICIES.includes(p)) throw new (require('../lib/store').HttpError)(400, 'bad'); pol = p; return p; }, isRunning: () => false, check: async () => st };
  const app = build({ db, token: 'tok', loginDelayMs: 0, updater: fake, launchUpdate: (t) => { launched = t; } }); require('./helpers/owner')(app, db, 'correct horse battery');
  const bearer = { authorization: 'Bearer tok' };
  assert.equal((await app.inject({ method: 'GET', url: '/api/update/status' })).statusCode, 401);
  assert.equal((await app.inject({ method: 'GET', url: '/api/update/status', headers: bearer })).statusCode, 403, 'the assistant token is refused');
  assert.equal((await app.inject({ method: 'POST', url: '/api/update/apply', headers: bearer })).statusCode, 403);
  const l = await app.inject({ method: 'POST', url: '/api/login', payload: { password: 'correct horse battery' } }); const c = l.cookies.find((x) => x.name === 'mesimot_session');
  const h = { cookie: `mesimot_session=${c.value}`, 'x-mesimot': '1' };
  const g = await app.inject({ method: 'GET', url: '/api/update/status', headers: h }); assert.equal(g.statusCode, 200); assert.equal(g.json().policy, 'auto'); assert.equal(g.json().state, 'up_to_date');
  assert.equal((await app.inject({ method: 'POST', url: '/api/update/policy', headers: h, payload: { policy: 'notify' } })).json().policy, 'notify');
  assert.equal((await app.inject({ method: 'POST', url: '/api/update/policy', headers: h, payload: { policy: 'x' } })).statusCode, 400);
  assert.equal((await app.inject({ method: 'POST', url: '/api/update/apply', headers: h })).statusCode, 409); assert.equal(launched, null);
  st = { state: 'available', latest: '0.2.0', latest_tag: 'v0.2.0', current: '0.1.0' };
  const a = await app.inject({ method: 'POST', url: '/api/update/apply', headers: h }); assert.equal(a.statusCode, 202); assert.equal(launched, 'v0.2.0');
});

test('health: one update line, yellow only when the last update failed', async () => {
  const { createHealth } = require('../lib/health'); const db = open(':memory:'); const h = createHealth(db, null, {});
  const put = (o) => db.prepare("INSERT INTO settings (key,value) VALUES ('update_state',?) ON CONFLICT(key) DO UPDATE SET value=excluded.value").run(JSON.stringify(o));
  const line = async () => (await h.updates())[0];
  assert.deepEqual(await h.updates(), []);
  put({ state: 'development', current: '0.1.0' }); assert.equal((await line()).status, 'ok'); assert.match((await line()).message, /גרסת פיתוח/);
  put({ state: 'available', latest: '0.2.0', last: { ok: false, version: '0.2.0' } }); assert.equal((await line()).status, 'warn');
});

test('a fresh installation gets the Alex Link installer of its own release (not only after an update); nothing when the release has none', async () => {
  const a = assetWorld(); const { upd } = mk(a.u, { fetch: a.fetch, connector: conn() });
  const cur = JSON.parse(fs.readFileSync(path.join(a.u, 'package.json'), 'utf8')).version;
  const r = await upd.ensureAlexLink();
  assert.equal(r.status, 'published'); assert.ok(a.seen[0].includes(`/releases/download/v${cur}/`), 'the release of the installed version first');
  assert.ok(fs.existsSync(path.join(a.dir, 'AlexLink-Setup-2.0.0.exe')));
  assert.equal(upd.state().alexlink.status, 'published', 'recorded for the daily check');
  const b = assetWorld({ none: true }); const u2 = mk(b.u, { fetch: b.fetch, connector: conn() }).upd;
  assert.equal((await u2.ensureAlexLink()).status, 'none');
});

test('the update notice: one version is a plain list; a huge list is cut at a line end; Telegram splits a long text instead of cutting it', () => {
  assert.equal(U.changesText([{ version: '1.0.0', he: ['א', 'ב'] }]), '• א\n• ב');
  const many = Array.from({ length: 60 }, (_, i) => ({ version: `1.${60 - i}.0`, date: '2027-01-01', he: Array.from({ length: 10 }, () => 'שינוי '.repeat(10)) }));
  const t = U.changesText(many); assert.ok(t.length < 18200, String(t.length)); assert.match(t, /ועוד שינויים/);
  const { splitForTelegram } = require('../lib/telegram');
  const long = Array.from({ length: 300 }, (_, i) => `• שורה ${i} ` + 'x'.repeat(30)).join('\n');
  const parts = splitForTelegram(long); assert.ok(parts.length >= 3); assert.ok(parts.every((p) => p.length <= 4000));
  assert.equal(parts.join('\n'), long, 'nothing is lost'); assert.deepEqual(splitForTelegram('קצר'), ['קצר']);
});
