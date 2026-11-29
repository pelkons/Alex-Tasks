'use strict';
// Updates from GitHub releases (docs/ONBOARDING-PLAN.md, part A). A release is an annotated tag vX.Y.Z on main plus a section in CHANGELOG.md.
// check: fetch the tags, find the newest, decide the state. apply: fast-forward to the tag, install what changed, deploy through scripts/deploy.sh (which backs up,
// restarts, runs the health gate and rolls back). Everything runs locally as the service user. Git is real (tests use a local bare repository as origin);
// every other command (npm, pip, units, deploy) goes through `exec`, which tests replace.
const fs = require('fs');
const os = require('os');
const path = require('path');
const crypto = require('crypto');
const { execFile, spawn } = require('child_process');

const TAG_RE = /^v(\d+)\.(\d+)\.(\d+)$/; // prereleases (v1.0.0-rc1) never match
const POLICIES = ['auto', 'notify', 'off'];
const STATE_KEY = 'update_state';
const POLICY_KEY = 'update_policy';

// ---- versions: numeric, per part (0.10.0 is newer than 0.9.0)
function parseVersion(v) { const m = /^v?(\d+)\.(\d+)\.(\d+)$/.exec(String(v || '').trim()); return m ? [+m[1], +m[2], +m[3]] : null; }
function compareVersions(a, b) {
  const x = parseVersion(a), y = parseVersion(b); if (!x || !y) return null;
  for (let i = 0; i < 3; i++) if (x[i] !== y[i]) return x[i] < y[i] ? -1 : 1;
  return 0;
}
const newestTag = (tags) => (tags || []).filter((t) => TAG_RE.test(t)).sort((a, b) => compareVersions(b, a))[0] || null;

// ---- CHANGELOG.md: "## 0.2.0 - 2026-12-01", then "### English" and "### עברית" parts of "- bullet" lines, newest first
function parseChangelog(text) {
  const out = []; const parts = String(text || '').split(/^## +/m).slice(1);
  for (const p of parts) {
    const head = /^v?(\d+\.\d+\.\d+)(?:\s*[-–]\s*(\S+))?/.exec(p); if (!head) continue;
    const sec = { version: head[1], date: head[2] || null, en: [], he: [] }; let cur = null;
    for (const line of p.split('\n').slice(1)) {
      const h = /^### +(.*?)\s*$/.exec(line);
      if (h) { cur = /english/i.test(h[1]) ? 'en' : /[֐-׿]/.test(h[1]) ? 'he' : null; continue; }
      const b = /^\s*[-*]\s+(.*\S)\s*$/.exec(line); if (b && cur) sec[cur].push(b[1]);
    }
    out.push(sec);
  }
  return out;
}
// the Hebrew changes as message text. An installation that skipped versions gets every one of them, each under its own heading, newest first.
// A chat message holds at most 20000 characters: a very long list is cut at a line end with a short note.
function changesText(sections) {
  if (!sections || !sections.length) return '';
  if (sections.length === 1) return sections[0].he.map((b) => `• ${b}`).join('\n');
  const all = sections.map((s) => `גרסה ${s.version}${s.date ? ` (${s.date})` : ''}:\n` + s.he.map((b) => `• ${b}`).join('\n')).join('\n\n');
  return all.length <= 18000 ? all : all.slice(0, all.lastIndexOf('\n', 18000)) + '\n…ועוד שינויים בגרסאות קודמות יותר.';
}
// the sections after `from` (exclusive) up to `to` (inclusive), newest first
function changelogBetween(text, from, to) {
  return parseChangelog(text).filter((s) => (!from || compareVersions(s.version, from) > 0) && (!to || compareVersions(s.version, to) <= 0)).sort((a, b) => compareVersions(b.version, a.version));
}

// ---- the Alex Link public key from the app's own source (the same key the Windows app checks with)
function alexLinkPublicKey(root) {
  try { const m = /^UPDATE_PUBLIC_KEY\s*=\s*"([0-9a-fA-F]{64})"/m.exec(fs.readFileSync(path.join(root, 'connector', 'windows', 'src', 'alexconn', 'version.py'), 'utf8').replace(/^﻿/, '')); return m ? m[1].toLowerCase() : null; } catch { return null; }
}
function repoSlug(url) { const m = /github\.com[:/]+([^/\s]+)\/([^/\s]+?)(?:\.git)?\/?$/.exec(String(url || '').trim()); return m ? `${m[1]}/${m[2]}` : null; }

function defaultExec(cmd, args, o = {}) {
  return new Promise((resolve) => {
    const p = spawn(cmd, args, { cwd: o.cwd, env: { ...process.env, ...(o.env || {}) }, stdio: ['ignore', 'pipe', 'pipe'] }); let buf = '';
    const add = (d) => { buf += d; if (buf.length > 200000) buf = buf.slice(-100000); };
    p.stdout.on('data', add); p.stderr.on('data', add);
    p.on('error', (e) => resolve({ code: 127, output: String(e.message) }));
    p.on('close', (code) => resolve({ code: code ?? 1, output: buf }));
  });
}

function createUpdater({ db, root, exec = defaultExec, fetch: doFetch = (...a) => fetch(...a), notify = null, now = () => new Date().toISOString(), log = () => {}, connector = require('./connector'), deployCmd = process.env.MESIMOT_DEPLOY_CMD || 'scripts/deploy.sh' }) {
  const q = (s) => db.prepare(s);
  const getSet = (k) => q('SELECT value FROM settings WHERE key=?').get(k)?.value ?? null;
  const setSet = (k, v) => q('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
  const git = (args, o = {}) => new Promise((resolve) => execFile('git', args, { cwd: root, timeout: o.timeout || 60000, maxBuffer: 20e6, env: { ...process.env, GIT_TERMINAL_PROMPT: '0' } }, (err, stdout, stderr) => resolve({ code: err ? (typeof err.code === 'number' ? err.code : 1) : 0, out: String(stdout || '').trim(), err: String(stderr || '').trim() })));
  const pkgVersion = (txt) => { try { return JSON.parse(txt).version || null; } catch { return null; } };

  const policy = () => { const p = getSet(POLICY_KEY); return POLICIES.includes(p) ? p : 'auto'; };
  function setPolicy(p) { if (!POLICIES.includes(p)) throw new (require('./store').HttpError)(400, 'מדיניות עדכון לא חוקית'); setSet(POLICY_KEY, p); return p; }
  function state() { try { return JSON.parse(getSet(STATE_KEY) || 'null') || { state: 'unknown' }; } catch { return { state: 'unknown' }; } }
  const save = (patch) => { const s = { ...state(), ...patch }; setSet(STATE_KEY, JSON.stringify(s)); return s; };
  const isRunning = () => { const r = state().running; return !!(r && Date.now() - Date.parse(r.since) < 30 * 60000); };

  // ---- check
  async function check({ fetchTags = true } = {}) {
    const base = { checked_at: now(), error: null, changelog: [], dirty_files: [], latest: null, latest_tag: null };
    try {
      const cur = pkgVersion(fs.readFileSync(path.join(root, 'package.json'), 'utf8'));
      base.current = cur;
      if ((await git(['rev-parse', '--git-dir'])).code !== 0) throw new Error('this folder is not a git checkout');
      if (fetchTags) {
        const f = await git(['fetch', '--tags', 'origin'], { timeout: 120000 }); // never --prune-tags: it would delete a release tag the maintainer created and has not pushed yet
        if (f.code !== 0) { // the network can be down: keep the old verdict about versions, only report the error
          const old = state(); return save({ ...old, checked_at: base.checked_at, error: (f.err || f.out || 'git fetch failed').slice(0, 300), current: cur, state: old.state && old.state !== 'unknown' ? old.state : 'error' });
        }
      }
      const tag = newestTag((await git(['tag', '--list', 'v*'])).out.split('\n').filter(Boolean));
      const dirty = (await git(['status', '--porcelain', '--untracked-files=no'])).out.split('\n').filter(Boolean).map((l) => l.replace(/^\s*\S+\s+/, ''));
      base.dirty_files = dirty;
      // local commits: commits of HEAD that no remote branch has (the maintainer's own checkout). A clone of main between two releases has none, and is updated normally.
      const remotes = (await git(['for-each-ref', '--format=%(refname)', 'refs/remotes/origin'])).out.split('\n').filter((r) => r && !r.endsWith('/HEAD'));
      const local = remotes.length ? +((await git(['rev-list', '--count', 'HEAD', ...remotes.map((r) => '^' + r)])).out || 0) : 0;
      const devFlag = (await git(['config', '--get', 'mesimot.development'])).out === 'true';
      base.local_commits = local;
      if (devFlag || local > 0) return save({ ...base, state: 'development', latest: tag ? tag.slice(1) : null, latest_tag: tag, running: state().running });
      if (!tag) return save({ ...base, state: 'no_release', running: state().running });
      base.latest = tag.slice(1); base.latest_tag = tag;
      const ahead = compareVersions(tag, cur);
      const isAnc = (await git(['merge-base', '--is-ancestor', 'HEAD', tag])).code === 0;
      if (ahead > 0 && isAnc) {
        const cl = (await git(['show', `${tag}:CHANGELOG.md`])).out;
        base.changelog = changelogBetween(cl, cur, base.latest);
        return save({ ...base, state: dirty.length ? 'blocked' : 'available', running: state().running });
      }
      if (ahead > 0) return save({ ...base, state: 'development', running: state().running }); // a newer tag that is not a fast-forward of HEAD: never touched
      return save({ ...base, state: 'up_to_date', running: state().running });
    } catch (e) { return save({ ...base, state: state().state || 'error', error: String(e.message).slice(0, 300) }); }
  }

  // ---- Alex Link installer from the GitHub Release of the new tag (signature checked here, never publish an unsigned file)
  async function alexLinkAssets(tag, { cwd = root } = {}) {
    const res = { ok: true, status: 'none' };
    try {
      const slug = repoSlug((await git(['remote', 'get-url', 'origin'])).out); if (!slug) return res;
      const baseUrl = `https://github.com/${slug}/releases/download/${tag}/`;
      const jr = await doFetch(baseUrl + 'alexlink-latest.json', { redirect: 'follow' });
      if (!jr || jr.status === 404 || jr.status === 403) return res; // no asset: nothing happens
      if (!jr.ok) return { ok: false, status: 'error', error: `HTTP ${jr.status}` };
      const j = await jr.json(); const ver = String(j.version || ''), sum = String(j.sha256 || '').toLowerCase(), sig = String(j.signature || '').trim();
      if (!/^\d+(\.\d+){1,3}$/.test(ver) || !/^[0-9a-f]{64}$/.test(sum) || !sig) return { ok: false, status: 'refused', error: 'alexlink-latest.json is incomplete' };
      const pub = alexLinkPublicKey(cwd) || undefined;
      if (!connector.verifyUpdateSig(ver, sum, sig, pub)) return { ok: false, status: 'refused', error: 'the signature does not match' };
      try { if (connector.publishedVersion && connector.publishedVersion() === ver) return { ok: true, status: 'already', version: ver }; } catch { /* ignore */ }
      const name = `AlexLink-Setup-${ver}.exe`; const er = await doFetch(baseUrl + name, { redirect: 'follow' });
      if (!er || !er.ok) return { ok: false, status: 'error', error: `installer HTTP ${er && er.status}` };
      const buf = Buffer.from(await er.arrayBuffer());
      if (buf.length > 300e6) return { ok: false, status: 'refused', error: 'the installer is too large' };
      if (crypto.createHash('sha256').update(buf).digest('hex') !== sum) return { ok: false, status: 'refused', error: 'the sha256 does not match' };
      if (j.size && +j.size !== buf.length) return { ok: false, status: 'refused', error: 'the size does not match' };
      const tmp = fs.mkdtempSync(path.join(os.tmpdir(), 'alexlink-')); try {
        const f = path.join(tmp, name); fs.writeFileSync(f, buf); fs.writeFileSync(f + '.sig', sig + '\n');
        connector.publish(f, undefined, { pubHex: pub });
      } finally { fs.rmSync(tmp, { recursive: true, force: true }); }
      return { ok: true, status: 'published', version: ver };
    } catch (e) { return { ok: false, status: 'error', error: String(e.message).slice(0, 200) }; }
  }

  // ---- a NEW installation (or one without an installer yet) gets the Alex Link installer of its own release at once, not only after its first update:
  // the release of the installed version first, then the newest release. Signature and sha256 are checked by alexLinkAssets; nothing unsigned is ever published.
  async function ensureAlexLink() {
    let cur = null; try { cur = pkgVersion(fs.readFileSync(path.join(root, 'package.json'), 'utf8')); } catch { /* none */ }
    const st = state(); const tags = [...new Set([cur ? `v${cur}` : null, st.latest_tag || (st.latest ? `v${st.latest}` : null)].filter(Boolean))];
    let last = { ok: true, status: 'none' };
    for (const t of tags) { last = await alexLinkAssets(t); if (last.status === 'published' || last.status === 'already') break; }
    try { save({ alexlink: { ...last, checked_at: new Date().toISOString() } }); } catch { /* keep going */ }
    return last;
  }

  // ---- apply
  const tailOf = (s, n = 1500) => String(s || '').slice(-n);
  async function apply({ tag = null } = {}) {
    if (isRunning()) return { ok: false, error: 'an update is already running' };
    const st = await check();
    if (st.state !== 'available') return { ok: false, error: `no update to apply (state: ${st.state})`, state: st.state };
    const target = tag || st.latest_tag;
    if (!TAG_RE.test(target)) return { ok: false, error: 'bad tag' };
    if ((await git(['rev-parse', '-q', '--verify', `refs/tags/${target}`])).code !== 0) return { ok: false, error: `unknown tag ${target}` };
    if (!(compareVersions(target, st.current) > 0) || (await git(['merge-base', '--is-ancestor', 'HEAD', target])).code !== 0) return { ok: false, error: `${target} is not a fast-forward of this installation` };
    const version = target.slice(1); const prev = (await git(['rev-parse', 'HEAD'])).out; const prevVersion = st.current;
    const logLines = []; const L = (s) => { logLines.push(s); log(s); };
    save({ running: { since: now(), tag: target } });
    const finish = async (ok, extra = {}) => {
      const last = { version, ok, rolled_back: !ok, at: now(), log_tail: tailOf(logLines.join('\n')), ...extra };
      const cl = changelogBetween(fs.existsSync(path.join(root, 'CHANGELOG.md')) ? fs.readFileSync(path.join(root, 'CHANGELOG.md'), 'utf8') : (await git(['show', `${target}:CHANGELOG.md`])).out, prevVersion, version);
      save({ last, running: null, ...(ok ? { failed_tag: null } : { failed_tag: target }) });
      const bullets = changesText(cl); const many = cl.length > 1 ? ` (${cl.length} גרסאות מאז ${prevVersion}, כל השינויים)` : '';
      if (notify) { try { await notify(ok ? `עודכנתי לגרסה ${version}${many}${bullets ? '\n\n' + bullets : ''}` : `העדכון לגרסה ${version} נכשל בבדיקה וחזרתי לגרסה הקודמת`); } catch (e) { L('notify failed: ' + e.message); } }
      await check({ fetchTags: false });
      return { ok, ...last };
    };
    const rollback = async (why) => {
      L(`rolling back: ${why}`);
      if ((await git(['rev-parse', 'HEAD'])).out !== prev) await git(['reset', '--hard', prev]);
      if (changed.includes('package-lock.json')) L('npm ci (previous tree): ' + (await exec('npm', ['ci', '--no-audit', '--no-fund'], { cwd: root })).code);
      if (changed.some((f) => f.startsWith('deploy/systemd/')) && fs.existsSync(path.join(root, 'deploy', 'units.sh'))) await exec('bash', ['deploy/units.sh'], { cwd: root });
    };
    let changed = [];
    try {
      const m = await git(['merge', '--ff-only', target]);
      if (m.code !== 0) { L(m.err || m.out); return await finish(false, { error: 'git merge failed' }); }
      L(`merged ${target}`);
      changed = (await git(['diff', '--name-only', prev, 'HEAD'])).out.split('\n').filter(Boolean);
      const step = async (name, cmd, args, o = {}) => { const r = await exec(cmd, args, { cwd: root, ...o }); L(`${name}: exit ${r.code}${r.code ? '\n' + tailOf(r.output, 600) : ''}`); return r.code === 0; };
      if (changed.includes('package-lock.json') && !(await step('npm ci', 'npm', ['ci', '--no-audit', '--no-fund']))) { await rollback('npm ci failed'); return await finish(false, { error: 'npm ci failed' }); }
      const reqs = changed.filter((f) => /^requirements[^/]*\.txt$/.test(f));
      if (reqs.length && fs.existsSync(path.join(root, 'venv', 'bin', 'pip'))) for (const r of reqs) if (!(await step('pip ' + r, path.join(root, 'venv', 'bin', 'pip'), ['install', '--quiet', '-r', r]))) { await rollback('pip failed'); return await finish(false, { error: 'pip failed' }); }
      if (changed.some((f) => f.startsWith('deploy/systemd/'))) {
        const added = (await git(['diff', '--name-only', '--diff-filter=A', prev, 'HEAD', '--', 'deploy/systemd'])).out.split('\n').filter((f) => f.endsWith('.timer')).map((f) => path.basename(f));
        if (!(await step('units', 'bash', ['deploy/units.sh', ...(added.length ? ['--enable', ...added] : [])]))) { await rollback('units failed'); return await finish(false, { error: 'units failed' }); }
      }
      if (fs.existsSync(path.join(root, 'bin', 'mesimot'))) await step('render-agent', process.execPath, ['bin/mesimot', 'render-agent']);
      const d = await exec('bash', ['-c', `${deployCmd} "$1"`, 'deploy', prev], { cwd: root });
      L(`deploy: exit ${d.code}\n${tailOf(d.output, 1200)}`);
      if (d.code !== 0) { await rollback('the health gate failed'); return await finish(false, { error: 'deploy failed' }); }
    } catch (e) { L('error: ' + e.message); await rollback(e.message); return await finish(false, { error: e.message }); }
    const out = await finish(true);
    const al = await alexLinkAssets(target); save({ last: { ...state().last, alexlink: al } }); L('alexlink: ' + al.status);
    return { ...out, alexlink: al };
  }

  // the timer: check, then apply by policy. One message per new version under `notify`.
  async function run() {
    const p = policy(); if (p === 'off') return { policy: p, skipped: true };
    const st = await check();
    try { await ensureAlexLink(); } catch { /* the installer is a convenience: never block the update check */ }
    if (st.state !== 'available') return { policy: p, state: st.state };
    if (p === 'auto') {
      if (st.failed_tag === st.latest_tag) return { policy: p, state: st.state, skipped: 'the last attempt at this version failed' };
      return { policy: p, applied: await apply() };
    }
    if (st.notified_version !== st.latest && notify) {
      const bullets = changesText(st.changelog); const many = (st.changelog || []).length > 1 ? ` (${st.changelog.length} גרסאות חדשות מאז ${st.current})` : '';
      await notify(`יצאה גרסה חדשה ${st.latest}${many}. אפשר לעדכן בהגדרות, בקטגוריית "עדכונים".${bullets ? '\n\n' + bullets : ''}`); save({ notified_version: st.latest });
    }
    return { policy: p, state: st.state, notified: true };
  }

  return { check, apply, run, state, policy, setPolicy, isRunning, alexLinkAssets, ensureAlexLink, changelogBetween };
}

module.exports = { defaultExec, createUpdater, parseVersion, compareVersions, newestTag, parseChangelog, changelogBetween, changesText, alexLinkPublicKey, repoSlug, POLICIES, TAG_RE };
