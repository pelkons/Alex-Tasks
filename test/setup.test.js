'use strict';
process.env.MESIMOT_SEMANTIC = '0';
const os = require('os'); const path = require('path'); const fs = require('fs');
const TMP = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-setup-'));
process.env.MESIMOT_ENV_FILE = path.join(TMP, 'env');
process.env.MESIMOT_CONFIG = path.join(TMP, 'config', 'mesimot.config.json');
process.env.MESIMOT_AGENT_DIR = path.join(TMP, 'agent');
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const auth = require('../lib/auth');
const { build } = require('../lib/server');
const setupLib = require('../lib/setup');

const TOKEN = 'test-token-123'; const PW = 'correct horse battery';
function make(opts = {}) {
  const db = open(':memory:'); auth.setPassword(db, PW); auth.resetFailures();
  const calls = { restart: 0, spawn: 0 };
  const app = build({ db, token: TOKEN, loginDelayMs: 0, setupRestart: () => { calls.restart++; }, setupSpawn: opts.spawn || (async () => { calls.spawn++; return 0; }), setupAgentRun: opts.agentRun, ...opts.build });
  require('./helpers/owner')(app, db, PW);
  const bearer = { authorization: `Bearer ${TOKEN}`, 'x-mesimot': '1' };
  return { db, app, calls, bearer };
}
const post = (X, h, url, payload) => X.app.inject({ method: 'POST', url, headers: h, payload });
const get = (X, h, url) => X.app.inject({ method: 'GET', url, headers: h });
const rmEnv = () => { fs.rmSync(process.env.MESIMOT_ENV_FILE, { force: true }); };

test('computeSteps: real facts decide, skip only marks what is not done', () => {
  const base = { done: false, skipped: [], profile: { saved: false }, agent: { name: 'claude-code', installed: true, check: null, worked: false }, connector: {}, mail: {}, telegram: {}, push: {}, outbox: {}, styles: {}, projects: {}, backup: {} };
  const by = (f) => Object.fromEntries(setupLib.computeSteps(f).map((s) => [s.id, s.state]));
  let s = by(base);
  assert.equal(s.profile, 'todo'); assert.equal(s.agent, 'todo'); assert.equal(s.mail, 'todo'); assert.equal(s.summary, 'todo');
  s = by({ ...base, profile: { saved: true }, agent: { ...base.agent, check: { agent: 'claude-code', ok: true } }, connector: { devices: 1, contacted: true }, telegram: { bound: true }, projects: { count: 2 }, backup: { keySeen: true } });
  assert.deepEqual([s.profile, s.agent, s.mail, s.telegram, s.projects, s.backup], Array(6).fill('done'));
  assert.equal(by({ ...base, agent: { name: 'x', installed: false } }).agent, 'problem', 'not installed');
  assert.equal(by({ ...base, agent: { ...base.agent, check: { agent: 'claude-code', ok: false } } }).agent, 'problem', 'failed check');
  assert.equal(by({ ...base, agent: { ...base.agent, check: { agent: 'codex', ok: false } } }).agent, 'todo', 'a check of another agent does not count');
  assert.equal(by({ ...base, agent: { ...base.agent, worked: true } }).agent, 'done', 'the runner already worked');
  assert.equal(by({ ...base, mail: { configured: true, polled: false } }).mail, 'problem');
  assert.equal(by({ ...base, mail: { configured: true, polled: true } }).mail, 'done');
  assert.equal(by({ ...base, outbox: { enabled: true, activeDevice: false } }).outbox, 'problem');
  assert.equal(by({ ...base, outbox: { enabled: true, activeDevice: true } }).outbox, 'done');
  assert.equal(by({ ...base, push: { devices: 1 } }).telegram, 'done');
  assert.equal(by({ ...base, backup: { offsiteConfigured: true, offsiteOk: false, keySeen: true } }).backup, 'problem');
  s = by({ ...base, skipped: ['mail', 'agent'], connector: { devices: 1, contacted: true } });
  assert.equal(s.mail, 'done', 'skipped but really done stays done'); assert.equal(s.agent, 'skipped');
  assert.equal(by({ ...base, skipped: ['agent'], agent: { name: 'x', installed: false } }).agent, 'problem', 'a problem is never hidden by a skip');
  assert.equal(by({ ...base, done: true }).summary, 'done');
});

test('validateProfile: required fields, emails, time zone, control characters', () => {
  const ok = { name_he: ' ישראל  ישראלי ', name_en: 'Israel Israeli', emails: 'A@Example.com, b@example.org;a@example.com', timezone: 'Asia/Jerusalem', assistant_he: 'אלכס', assistant_en: 'Alex', role: 'PM', company: 'Example Ltd' };
  const v = setupLib.validateProfile(ok);
  assert.equal(v.name_he, 'ישראל ישראלי'); assert.deepEqual(v.emails, ['a@example.com', 'b@example.org']);
  const bad = (o) => assert.throws(() => setupLib.validateProfile({ ...ok, ...o }), (e) => e.status === 400);
  bad({ name_he: '' }); bad({ emails: 'not-an-email' }); bad({ emails: '' }); bad({ timezone: 'Mars/Base' }); bad({ timezone: '../etc' });
  bad({ name_he: 'a\u0000b' }); bad({ name_he: '<b>x</b>' }); bad({ assistant_he: '' }); bad({ role: 'x'.repeat(101) }); bad({ inbox: 'nope' });
  bad({ emails: Array.from({ length: 7 }, (_, i) => `u${i}@example.com`) });
  assert.throws(() => setupLib.validateProfile({}), (e) => e.status === 400);
  assert.deepEqual(setupLib.validateProfile({ inbox: 'A@Example.com' }, { partial: true }), { inbox: 'a@example.com' });
});

test('profile endpoint: owner only, atomic write, backup copy, rendered instructions, runner restart', async () => {
  fs.rmSync(path.join(TMP, 'config'), { recursive: true, force: true }); fs.rmSync(process.env.MESIMOT_AGENT_DIR, { recursive: true, force: true });
  fs.mkdirSync(path.join(TMP, 'config'), { recursive: true });
  fs.writeFileSync(process.env.MESIMOT_CONFIG, JSON.stringify({ site_url: 'https://tasks.example.com', health: { extra_services: ['x.service'] }, bosses: [{ name_he: 'רונית', name_en: 'Ronit' }] }));
  const X = make(); const h = await X.app.ownerH();
  const body = { name_he: 'דנה כהן', name_en: 'Dana Cohen', emails: 'dana@example.com', timezone: 'Europe/London', assistant_he: 'רוני', assistant_en: 'Roni', role: 'מנהלת פרויקט', company: 'Example Ltd' };
  let r = await post(X, X.bearer, '/api/setup/profile', body); assert.equal(r.statusCode, 403, 'the assistant token is refused');
  assert.equal(fs.readFileSync(process.env.MESIMOT_CONFIG, 'utf8').includes('דנה'), false);
  r = await post(X, h, '/api/setup/profile', { ...body, emails: 'bad' }); assert.equal(r.statusCode, 400);
  assert.equal(fs.readFileSync(process.env.MESIMOT_CONFIG, 'utf8').includes('דנה'), false, 'nothing written on a validation error');
  const before = fs.readFileSync(process.env.MESIMOT_CONFIG, 'utf8');
  r = await post(X, h, '/api/setup/profile', body); assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().rendered, true);
  const cfg = JSON.parse(fs.readFileSync(process.env.MESIMOT_CONFIG, 'utf8'));
  assert.equal(cfg.owner.name_he, 'דנה כהן'); assert.deepEqual(cfg.owner.emails, ['dana@example.com']); assert.equal(cfg.owner.work_email, 'dana@example.com');
  assert.equal(cfg.assistant.name_he, 'רוני'); assert.equal(cfg.timezone, 'Europe/London'); assert.equal(cfg.company, 'Example Ltd'); assert.equal(cfg.owner.role, 'מנהלת פרויקט');
  assert.equal(cfg.site_url, 'https://tasks.example.com', 'other keys are kept'); assert.deepEqual(cfg.health.extra_services, ['x.service']); assert.equal(cfg.bosses[0].name_he, 'רונית');
  assert.equal(fs.readFileSync(process.env.MESIMOT_CONFIG + '.bak', 'utf8'), before, 'the previous file is kept as a backup copy');
  assert.deepEqual(fs.readdirSync(path.join(TMP, 'config')).filter((f) => f.includes('.tmp-')), [], 'no temp file is left');
  const doc = fs.readFileSync(path.join(process.env.MESIMOT_AGENT_DIR, 'AGENTS.md'), 'utf8');
  assert.match(doc, /דנה כהן/); assert.match(doc, /רוני/); assert.match(doc, /מנהלת פרויקט/);
  assert.equal(X.calls.restart, 1);
  const st = (await get(X, h, '/api/setup/status')).json();
  assert.equal(st.profile.name_he, 'דנה כהן'); assert.equal(st.steps.find((s) => s.id === 'profile').state, 'done');
  require('../lib/config').reload(path.join(__dirname, 'fixtures', 'config.json')); // back to the fixture for the other tests
});

test('env endpoint: allowlist only, mode 600, no value is ever returned, owner only', async () => {
  rmEnv(); fs.writeFileSync(process.env.MESIMOT_ENV_FILE, '# my secrets\nMESIMOT_TOKEN=keep-me\nMAIL_PROVIDER=agentmail\n', { mode: 0o644 });
  const X = make(); const h = await X.app.ownerH();
  let r = await post(X, X.bearer, '/api/setup/env', { values: { MAIL_PROVIDER: 'imap' } }); assert.equal(r.statusCode, 403, 'the assistant token is refused');
  r = await get(X, X.bearer, '/api/setup/status'); assert.equal(r.statusCode, 403);
  r = await app401(X);
  for (const k of ['MESIMOT_TOKEN', 'PATH', 'MESIMOT_DB', 'NODE_OPTIONS', 'LD_PRELOAD', 'mail_provider']) { r = await post(X, h, '/api/setup/env', { values: { [k]: 'x' } }); assert.equal(r.statusCode, 400, k); }
  for (const bad of [{ MAIL_PROVIDER: 'ftp' }, { MAIL_IMAP_PORT: '99999' }, { MAIL_IMAP_PORT: 'abc' }, { MAIL_ADDRESS: 'nope' }, { TELEGRAM_BOT_TOKEN: 'short' }, { MAIL_IMAP_USER: 'a\nMESIMOT_TOKEN=evil' }, { MAIL_IMAP_PASS: 'a$(rm -rf)' }, { MAIL_IMAP_HOST: 'x y' }]) {
    r = await post(X, h, '/api/setup/env', { values: bad }); assert.equal(r.statusCode, 400, JSON.stringify(bad));
  }
  assert.equal(fs.readFileSync(process.env.MESIMOT_ENV_FILE, 'utf8').includes('evil'), false);
  assert.equal(X.calls.restart, 0, 'no restart when nothing was written');
  const secret = 'S3cretPassw0rdValue'; const tok = '100000001:Fake_example_token_value_xx';
  r = await post(X, h, '/api/setup/env', { values: { MAIL_PROVIDER: 'imap', MAIL_IMAP_USER: 'bridge-user', MAIL_IMAP_PASS: secret, MAIL_IMAP_PORT: '1143', TELEGRAM_BOT_TOKEN: tok, MAIL_ADDRESS: 'alex@example.com' } });
  assert.equal(r.statusCode, 200, r.body); assert.ok(!r.body.includes(secret) && !r.body.includes(tok), 'the response never holds a secret');
  assert.deepEqual(r.json().env.MAIL_IMAP_PASS, { set: true }); assert.deepEqual(r.json().env.TELEGRAM_BOT_TOKEN, { set: true }); assert.equal(r.json().env.MAIL_IMAP_PORT.value, '1143');
  assert.equal(r.json().env.MAIL_SMTP_PASS.set, false);
  const st = await get(X, h, '/api/setup/status'); assert.ok(!st.body.includes(secret) && !st.body.includes(tok) && !st.body.includes('keep-me'), 'the status never holds a secret');
  const file = fs.readFileSync(process.env.MESIMOT_ENV_FILE, 'utf8');
  assert.match(file, /^# my secrets$/m); assert.match(file, /^MESIMOT_TOKEN=keep-me$/m, 'unknown lines are kept'); assert.match(file, /^MAIL_PROVIDER=imap$/m); assert.equal((file.match(/MAIL_PROVIDER/g) || []).length, 1, 'replaced, not duplicated');
  assert.match(file, new RegExp(`^MAIL_IMAP_PASS=${secret}$`, 'm'));
  assert.equal(fs.statSync(process.env.MESIMOT_ENV_FILE).mode & 0o777, 0o600, 'mode 600, also for a file that existed with 644');
  assert.equal(X.calls.restart, 1);
  r = await post(X, h, '/api/setup/env', { values: { MAIL_IMAP_PASS: '' } }); assert.equal(r.statusCode, 200);
  assert.ok(!/MAIL_IMAP_PASS/.test(fs.readFileSync(process.env.MESIMOT_ENV_FILE, 'utf8')), 'an empty value removes the key');
  const live = path.join(os.homedir(), '.config', 'mesimot', 'env'); assert.notEqual(process.env.MESIMOT_ENV_FILE, live);
  rmEnv();
});
async function app401(X) { const r = await X.app.inject({ method: 'POST', url: '/api/setup/env', payload: { values: {} } }); assert.equal(r.statusCode, 401); return r; }

test('a fresh install is not done; an installation with tasks is marked done at start; finish and reopen', async () => {
  const X = make(); const h = await X.app.ownerH();
  let b = (await get(X, h, '/api/bootstrap')).json(); assert.equal(b.setup_done, false);
  assert.equal((await get(X, h, '/api/setup/status')).json().done, false);
  const X2 = make(); X2.db.prepare("INSERT INTO tasks (title, status_id, priority_id, project_id, created_at, updated_at) SELECT 'x', (SELECT id FROM statuses LIMIT 1), (SELECT id FROM priorities LIMIT 1), (SELECT id FROM projects LIMIT 1), datetime('now'), datetime('now')").run();
  assert.equal(X2.app.setup.autoDone(), true); const h2 = await X2.app.ownerH();
  assert.equal((await get(X2, h2, '/api/bootstrap')).json().setup_done, true);
  assert.equal((await post(X2, h2, '/api/setup/done', { done: false })).json().done, false);
  assert.equal((await post(X2, X2.bearer, '/api/setup/done', {})).statusCode, 403);
  assert.equal((await post(X, h, '/api/setup/done', {})).json().done, true);
  assert.equal((await get(X, h, '/api/bootstrap')).json().setup_done, true);
});

test('agent check: the tiny call, a failure is a problem, the assistant token is refused', async () => {
  const seen = [];
  const X = make({ agentRun: async (name, call) => { seen.push([name, call.args[0]]); return seen.length === 1 ? { stdout: 'OK', stderr: '', code: 0, timedOut: false } : { stdout: '', stderr: 'Not logged in', code: 1, timedOut: false }; } });
  const h = await X.app.ownerH();
  assert.equal((await post(X, X.bearer, '/api/setup/agent-check', { agent: 'claude-code' })).statusCode, 403);
  assert.equal((await post(X, h, '/api/setup/agent-check', { agent: 'rm' })).statusCode, 400);
  const fake = path.join(__dirname, 'fixtures', 'fake-claude.sh'); process.env.MESIMOT_CLAUDE_BIN = fake;
  try {
    let r = await post(X, h, '/api/setup/agent-check', { agent: 'claude-code' }); assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().ok, true);
    assert.equal((await get(X, h, '/api/setup/status')).json().steps.find((s) => s.id === 'agent').state, 'done');
    r = await post(X, h, '/api/setup/agent-check', { agent: 'claude-code' }); assert.equal(r.json().ok, false); assert.match(r.json().text, /claude/);
    assert.equal((await get(X, h, '/api/setup/status')).json().steps.find((s) => s.id === 'agent').state, 'problem');
  } finally { delete process.env.MESIMOT_CLAUDE_BIN; }
  assert.equal(seen[0][0], 'claude-code'); assert.equal(seen[0][1], '-p');
});

test('story goes to the chat as an owner message with the setup marker; projects are created by the owner', async () => {
  const X = make(); const h = await X.app.ownerH();
  assert.equal((await post(X, h, '/api/setup/story', { text: 'קצר' })).statusCode, 400);
  assert.equal((await post(X, X.bearer, '/api/setup/story', { text: 'אני מנהל פרויקט ברחוב הדקל, הבוס הוא רונית' })).statusCode, 403);
  const r = await post(X, h, '/api/setup/story', { text: 'אני מנהל פרויקט ברחוב הדקל, הבוס הוא רונית' }); assert.equal(r.statusCode, 200, r.body);
  const m = X.db.prepare("SELECT author, text FROM chat_messages ORDER BY id DESC LIMIT 1").get();
  assert.equal(m.author, 'owner'); assert.match(m.text, /^\[אשף ההגדרה הראשונית\]/); assert.match(m.text, /רחוב הדקל/);
  const st = (await get(X, h, '/api/setup/status')).json(); assert.equal(st.story_sent, true); assert.equal(st.steps.find((s) => s.id === 'projects').state, 'done');
  assert.equal((await post(X, h, '/api/projects', { name: 'פרויקט א' })).statusCode, 201);
});

test('style analysis: needs sent mail, one run at a time, state is reported', async () => {
  let release; const gate = new Promise((r) => { release = r; });
  const X = make({ spawn: async () => { await gate; return 0; } }); const h = await X.app.ownerH();
  assert.equal((await post(X, X.bearer, '/api/setup/style-analysis', {})).statusCode, 403);
  let r = await post(X, h, '/api/setup/style-analysis', {}); assert.equal(r.statusCode, 400, 'no sent mail yet'); assert.match(r.json().error, /מיילים/);
  X.db.prepare("INSERT INTO emails (message_id, from_addr, to_addr, subject, received_at, body_text, direction) VALUES ('<s1@example.test>','Owner <o@example.test>','x@example.test','hi','2026-01-01T10:00:00Z','שלום, תודה','sent')").run();
  r = await post(X, h, '/api/setup/style-analysis', {}); assert.equal(r.statusCode, 200, r.body); assert.equal(r.json().running, true);
  assert.equal((await post(X, h, '/api/setup/style-analysis', {})).statusCode, 400, 'already running');
  assert.equal((await get(X, h, '/api/setup/status')).json().analysis.running, true);
  release(); await new Promise((r2) => setTimeout(r2, 20));
  const a = (await get(X, h, '/api/setup/status')).json().analysis; assert.equal(a.running, false); assert.equal(a.ok, true);
});

test('telegram test message: needs a token and a bound chat', async () => {
  const sent = [];
  const X = make({ build: { telegramFetch: async (url, o) => { sent.push([url, JSON.parse(o.body)]); return { ok: true, json: async () => ({ ok: true, result: {} }) }; } } }); const h = await X.app.ownerH();
  assert.equal((await post(X, h, '/api/setup/telegram-test', {})).statusCode, 400);
  process.env.TELEGRAM_BOT_TOKEN = '100000001:Fake_example_token_value_xx';
  try {
    assert.equal((await post(X, h, '/api/setup/telegram-test', {})).statusCode, 400, 'not bound');
    X.db.prepare("INSERT INTO settings (key,value) VALUES ('telegram_chat_id','4242')").run();
    assert.equal((await post(X, X.bearer, '/api/setup/telegram-test', {})).statusCode, 403);
    const r = await post(X, h, '/api/setup/telegram-test', {}); assert.equal(r.statusCode, 200, r.body);
    assert.equal(sent.length, 1); assert.match(sent[0][0], /sendMessage/); assert.equal(String(sent[0][1].chat_id), '4242');
  } finally { delete process.env.TELEGRAM_BOT_TOKEN; }
});

test('skip is stored per step and the pages are served', async () => {
  const X = make(); const h = await X.app.ownerH();
  assert.equal((await post(X, h, '/api/setup/skip', { step: 'nope' })).statusCode, 400);
  assert.deepEqual((await post(X, h, '/api/setup/skip', { step: 'mail' })).json().skipped, ['mail']);
  assert.equal((await get(X, h, '/api/setup/status')).json().steps.find((s) => s.id === 'mail').state, 'skipped');
  const page = await get(X, h, '/setup'); assert.equal(page.statusCode, 200); assert.match(page.body, /data-test="wizard"/); assert.ok(!/<!--#include/.test(page.body), 'every partial is included');
  const anon = await X.app.inject({ method: 'GET', url: '/setup' }); assert.equal(anon.statusCode, 302);
  const set = await get(X, h, '/settings'); assert.match(set.body, /data-test="push-set"/); assert.match(set.body, /אשף הגדרה ראשונית/);
});
