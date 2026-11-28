'use strict';
// The first-run setup wizard (docs/ONBOARDING-PLAN.md, part B). Everything that matters is decided here, in code:
//  - the status of every step comes from REAL checks (computeSteps), never from a button press;
//  - the profile (owner, assistant, time zone) is validated and written to the configuration file atomically, with a backup copy;
//  - the secrets endpoint writes ONLY a fixed list of keys to the env file of THIS installation (mode 600) and never returns a stored value;
//  - the agent check runs the same tiny headless call as deploy/check-agent.sh.
// The wizard only uses the owner's web session (the routes in server.js check it); the assistant's token is refused there.
const fs = require('fs');
const os = require('os');
const path = require('path');
const { HttpError } = require('./store');

const ROOT = path.join(__dirname, '..');
const STEPS = ['profile', 'agent', 'mail', 'telegram', 'outbox', 'styles', 'projects', 'backup', 'summary'];
const OPTIONAL = new Set(['mail', 'telegram', 'outbox', 'styles', 'projects']); // may stay empty without being a problem
const DEFAULT_OWNER = 'הבעלים';
const bad = (m) => new HttpError(400, m);

// ---- the allowed secrets: key -> validator (returns an error text or '')
const isEmail = (v) => /^[^@\s,;<>"']+@[^@\s,;<>"']+\.[^@\s,;<>"']+$/.test(v);
const oneOf = (...l) => (v) => (l.includes(v) ? '' : `הערך חייב להיות אחד מ: ${l.join(', ')}`);
const port = (v) => (/^\d{1,5}$/.test(v) && +v >= 1 && +v <= 65535 ? '' : 'מספר פורט לא תקין');
const host = (v) => (/^[A-Za-z0-9.\-]{1,120}$/.test(v) ? '' : 'שם שרת לא תקין');
const text = (v) => (v.length <= 200 ? '' : 'הערך ארוך מדי');
const ENV_KEYS = {
  MAIL_PROVIDER: oneOf('agentmail', 'imap'),
  AGENTMAIL_API_KEY: (v) => (/^[A-Za-z0-9_\-.]{8,200}$/.test(v) ? '' : 'מפתח לא תקין'),
  MAIL_IMAP_HOST: host, MAIL_IMAP_PORT: port, MAIL_IMAP_USER: text, MAIL_IMAP_PASS: text, MAIL_IMAP_STARTTLS: oneOf('0', '1'),
  MAIL_SMTP_HOST: host, MAIL_SMTP_PORT: port, MAIL_SMTP_USER: text, MAIL_SMTP_PASS: text, MAIL_SMTP_STARTTLS: oneOf('0', '1'),
  MAIL_ADDRESS: (v) => (isEmail(v) ? '' : 'כתובת דוא״ל לא תקינה'), MAIL_OWNER_ADDRESS: (v) => (isEmail(v) ? '' : 'כתובת דוא״ל לא תקינה'),
  MAIL_TLS_INSECURE_LOCAL: oneOf('0', '1'),
  MAIL_IMAP_SCOPE_FOLDERS: text, MAIL_IMAP_SENT_FOLDER: text, MAIL_IMAP_DONE_FOLDER: text,
  TELEGRAM_BOT_TOKEN: (v) => (/^\d{5,15}:[A-Za-z0-9_\-]{20,80}$/.test(v) ? '' : 'הטוקן של הבוט לא תקין. הוא נראה כך: 123456789:AAH...'),
};
// keys whose value the wizard may show back (not secret). Everything else is only reported as "set" or "not set".
const SHOW_BACK = new Set(['MAIL_PROVIDER', 'MAIL_IMAP_HOST', 'MAIL_IMAP_PORT', 'MAIL_SMTP_HOST', 'MAIL_SMTP_PORT', 'MAIL_IMAP_STARTTLS', 'MAIL_SMTP_STARTTLS', 'MAIL_TLS_INSECURE_LOCAL', 'MAIL_ADDRESS', 'MAIL_OWNER_ADDRESS']);

// ---- pure: the state of every step from facts. state: done | todo | problem | skipped (the owner's choice, only when nothing real says done)
function computeSteps(f) {
  const s = {};
  const set = (id, ok, { problem = '', todo = '', done = '' } = {}) => { s[id] = { id, state: ok ? 'done' : problem ? 'problem' : 'todo', detail: ok ? done : (problem || todo) }; };
  set('profile', !!f.profile?.saved, { todo: 'עוד לא מילאתם את הפרטים שלכם', done: 'הפרטים נשמרו' });
  const ag = f.agent || {};
  if (!ag.installed) s.agent = { id: 'agent', state: 'problem', detail: 'התוכנה של הסוכן לא מותקנת בשרת' };
  else if (ag.check && ag.check.agent === ag.name && ag.check.ok === false) s.agent = { id: 'agent', state: 'problem', detail: 'הבדיקה האחרונה נכשלה' };
  else if ((ag.check && ag.check.agent === ag.name && ag.check.ok) || ag.worked) s.agent = { id: 'agent', state: 'done', detail: 'מותקן ומחובר' };
  else s.agent = { id: 'agent', state: 'todo', detail: 'מותקן. לחצו על "בדוק" כדי לוודא שהחיבור עובד' };
  const cn = f.connector || {}, ml = f.mail || {};
  if (cn.contacted) s.mail = { id: 'mail', state: 'done', detail: 'Alex Link מחובר' };
  else if (ml.configured && ml.polled) s.mail = { id: 'mail', state: 'done', detail: 'תיבת דואר מחוברת' };
  else if (ml.configured) s.mail = { id: 'mail', state: 'problem', detail: 'התיבה מוגדרת אבל עוד לא נקראה. בדקו את הפרטים' };
  else s.mail = { id: 'mail', state: 'todo', detail: cn.devices ? 'המחשב חובר, ממתין לקשר ראשון' : 'עוד לא חיברתם מקור למיילים' };
  const tg = f.telegram || {}, pu = f.push || {};
  if (tg.bound || pu.devices > 0) s.telegram = { id: 'telegram', state: 'done', detail: [tg.bound ? 'טלגרם מחובר' : '', pu.devices > 0 ? 'התראות במכשיר פעילות' : ''].filter(Boolean).join(' · ') };
  else s.telegram = { id: 'telegram', state: 'todo', detail: tg.configured ? 'הבוט מוגדר, נשאר לחבר אותו' : 'עוד לא הוגדרו טלגרם או התראות' };
  const ob = f.outbox || {};
  if (ob.enabled && ob.activeDevice) s.outbox = { id: 'outbox', state: 'done', detail: 'שליחה מופעלת' };
  else if (ob.enabled && !ob.activeDevice) s.outbox = { id: 'outbox', state: 'problem', detail: 'השליחה מופעלת אבל אין מחשב Alex Link פעיל' };
  else s.outbox = { id: 'outbox', state: 'todo', detail: ob.activeDevice ? 'שליחה כבויה' : 'צריך קודם Alex Link פעיל' };
  const st = f.styles || {};
  s.styles = { id: 'styles', state: st.proposed > 0 || st.active > 0 ? 'done' : 'todo', detail: st.proposed > 0 || st.active > 0 ? `${st.proposed + st.active} סגנונות` : st.sent > 0 ? `יש ${st.sent} מיילים שנשלחו, אפשר לנתח` : 'אין עדיין מיילים שנשלחו בארכיון' };
  const pj = f.projects || {};
  s.projects = { id: 'projects', state: pj.count > 0 || pj.storySent ? 'done' : 'todo', detail: pj.count > 0 ? `${pj.count} פרויקטים` : pj.storySent ? 'נשלח לאלכס' : 'עוד לא סיפרתם לאלכס על העבודה' };
  const bk = f.backup || {};
  if (bk.offsiteConfigured && bk.offsiteOk === false) s.backup = { id: 'backup', state: 'problem', detail: 'הגיבוי החיצוני נכשל' };
  else s.backup = { id: 'backup', state: bk.keySeen ? 'done' : 'todo', detail: bk.keySeen ? 'מפתח ההצפנה הוצג' : 'שמרו את מפתח ההצפנה במקום בטוח' };
  const skipped = new Set(f.skipped || []);
  for (const id of STEPS) if (s[id] && s[id].state !== 'done' && skipped.has(id)) s[id] = { ...s[id], state: s[id].state === 'problem' ? 'problem' : 'skipped' };
  const rest = STEPS.filter((x) => x !== 'summary');
  const open = rest.filter((x) => s[x].state !== 'done' && !(OPTIONAL.has(x) && s[x].state === 'skipped'));
  s.summary = { id: 'summary', state: f.done ? 'done' : 'todo', detail: f.done ? 'ההגדרה הסתיימה' : open.length ? `נשארו ${open.length} שלבים` : 'הכול מוכן' };
  return STEPS.map((id) => s[id]);
}

// ---- profile validation (pure)
function validateProfile(b, { partial = false } = {}) {
  b = b || {};
  const out = {};
  const str = (k, max, { req = false, label = k } = {}) => {
    if (b[k] === undefined) { if (req && !partial) throw bad(`חסר: ${label}`); return; }
    const v = String(b[k] ?? '').replace(/\s+/g, ' ').trim();
    // eslint-disable-next-line no-control-regex
    if (/[\u0000-\u001f\u007f<>]/.test(v)) throw bad(`תווים לא תקינים ב: ${label}`);
    if (req && !v) throw bad(`חסר: ${label}`);
    if (v.length > max) throw bad(`${label} ארוך מדי (עד ${max} תווים)`);
    out[k] = v;
  };
  str('name_he', 80, { req: true, label: 'השם בעברית' });
  str('name_en', 80, { label: 'השם באנגלית' });
  str('role', 100, { label: 'התפקיד' });
  str('company', 100, { label: 'החברה' });
  str('assistant_he', 40, { req: true, label: 'שם העוזר בעברית' });
  str('assistant_en', 40, { label: 'שם העוזר באנגלית' });
  if (b.emails !== undefined) {
    const list = [...new Set((Array.isArray(b.emails) ? b.emails : String(b.emails).split(/[\s,;]+/)).map((x) => String(x).trim().toLowerCase()).filter(Boolean))];
    if (list.length > 6) throw bad('אפשר עד 6 כתובות דוא״ל');
    for (const e of list) if (!isEmail(e)) throw bad(`כתובת דוא״ל לא תקינה: ${e}`);
    if (!list.length && !partial) throw bad('חסרה כתובת דוא״ל אחת לפחות');
    out.emails = list;
  } else if (!partial) throw bad('חסרה כתובת דוא״ל אחת לפחות');
  if (b.timezone !== undefined) {
    const tz = String(b.timezone).trim();
    try { new Intl.DateTimeFormat('en', { timeZone: tz }); } catch { throw bad('אזור זמן לא מוכר. למשל: Asia/Jerusalem'); }
    if (!/^[A-Za-z_]+(\/[A-Za-z_\-+0-9]+){0,2}$|^UTC$/.test(tz)) throw bad('אזור זמן לא מוכר. למשל: Asia/Jerusalem');
    out.timezone = tz;
  }
  if (b.inbox !== undefined) { const v = String(b.inbox).trim().toLowerCase(); if (v && !isEmail(v)) throw bad('כתובת התיבה של העוזר אינה תקינה'); out.inbox = v; }
  return out;
}

// ---- the env file: KEY=value lines, comments and unknown lines kept, written atomically with mode 600
function writeEnvKeys(file, changes) {
  let lines = [];
  try { lines = fs.readFileSync(file, 'utf8').split('\n'); if (lines[lines.length - 1] === '') lines.pop(); } catch { /* new file */ }
  const left = { ...changes };
  const out = [];
  for (const line of lines) {
    const m = /^\s*(?:export\s+)?([A-Z][A-Z0-9_]*)\s*=/.exec(line);
    if (m && m[1] in left) {
      const v = left[m[1]]; delete left[m[1]];
      if (v !== '') out.push(`${m[1]}=${v}`); // an empty value removes the key
    } else out.push(line);
  }
  for (const [k, v] of Object.entries(left)) if (v !== '') out.push(`${k}=${v}`);
  fs.mkdirSync(path.dirname(file), { recursive: true });
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, out.join('\n') + '\n', { mode: 0o600 });
  fs.chmodSync(tmp, 0o600);
  fs.renameSync(tmp, file);
}

function configFile() { return process.env.MESIMOT_CONFIG || path.join(ROOT, 'config', 'mesimot.config.json'); }
function writeConfigAtomic(file, obj) {
  fs.mkdirSync(path.dirname(file), { recursive: true });
  if (fs.existsSync(file)) fs.copyFileSync(file, `${file}.bak`); // one backup copy of the previous version
  const tmp = `${file}.tmp-${process.pid}-${Date.now()}`;
  fs.writeFileSync(tmp, JSON.stringify(obj, null, 2) + '\n');
  fs.renameSync(tmp, file);
}

const AGENT_CALLS = {
  'claude-code': { bin: () => process.env.MESIMOT_CLAUDE_BIN || 'claude', args: ['-p', 'Reply with the single word OK', '--model', 'haiku', '--max-turns', '1'] },
  codex: { bin: () => process.env.MESIMOT_CODEX_BIN || 'codex', args: ['exec', '--skip-git-repo-check', '--sandbox', 'read-only', 'Reply with the single word OK'] },
  gemini: { bin: () => process.env.MESIMOT_GEMINI_BIN || 'gemini', args: ['-p', 'Reply with the single word OK'] },
};
// what to type in a terminal when a CLI is missing or not logged in (copied from the adapters' setup texts)
const AGENT_HELP = {
  'claude-code': { install: 'npm i -g @anthropic-ai/claude-code', login: 'claude', link: 'https://docs.claude.com/en/docs/claude-code/setup' },
  codex: { install: 'npm i -g @openai/codex', login: 'codex login', link: 'https://github.com/openai/codex' },
  gemini: { install: 'npm i -g @google/gemini-cli', login: 'gemini', link: 'https://github.com/google-gemini/gemini-cli' },
};

function createSetup({ db, store, chat = null, restart = null, spawnAnalysis = null, costgate = null, runAgent = null, agents = require('./agents'), now = () => new Date().toISOString() } = {}) {
  const q = (s) => db.prepare(s);
  const get = (k) => q('SELECT value FROM settings WHERE key=?').get(k)?.value ?? null;
  const put = (k, v) => q('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, v);
  const json = (k, d) => { try { return JSON.parse(get(k)) ?? d; } catch { return d; } };
  const envFile = () => process.env.MESIMOT_ENV_FILE || path.join(os.homedir(), '.config', 'mesimot', 'env');
  const readEnv = () => require('./envfile').readEnvFile(envFile());
  const cfg = () => require('./config').get();
  const isDone = () => get('setup_done') === '1';

  // an installation that already has tasks never sees the wizard unless the owner opens it
  function autoDone() {
    if (isDone()) return false;
    // MESIMOT_SETUP_DONE=1: development and test instances (scripts/testenv.sh) skip the wizard unless WIZARD=1 is given
    if (q('SELECT 1 FROM tasks LIMIT 1').get() || process.env.MESIMOT_SETUP_DONE === '1') { put('setup_done', '1'); return true; }
    return false;
  }

  // the restart of the runner (it holds the mail and Telegram settings and the instructions); never in tests or without systemd
  const doRestart = () => {
    try { if (restart) return restart(); } catch { /* best effort */ }
    if (restart) return;
    if (process.env.MESIMOT_NO_SYSTEMD === '1' || process.env.NODE_TEST_CONTEXT) return;
    try { require('child_process').spawn('systemctl', ['--user', 'restart', 'mesimot-runner.service'], { stdio: 'ignore', detached: true }).unref(); } catch { /* no systemd */ }
  };

  function envStatus() {
    const have = readEnv();
    const out = {};
    for (const k of Object.keys(ENV_KEYS)) out[k] = have[k] || process.env[k] ? (SHOW_BACK.has(k) ? { set: true, value: have[k] || process.env[k] } : { set: true }) : { set: false };
    return out;
  }
  function setEnv(values) {
    if (!values || typeof values !== 'object' || Array.isArray(values)) throw bad('בקשה לא תקינה');
    const changes = {};
    for (const [k, raw] of Object.entries(values)) {
      if (!(k in ENV_KEYS)) throw bad(`המפתח ${k} אינו ברשימת ההגדרות המותרות`);
      const v = String(raw ?? '').trim();
      if (/[\r\n\0'"`$\\]/.test(v)) throw bad(`תווים לא תקינים בערך של ${k}`);
      if (v !== '') { const err = ENV_KEYS[k](v); if (err) throw bad(`${k}: ${err}`); }
      changes[k] = v;
    }
    if (!Object.keys(changes).length) throw bad('לא נשלחו ערכים');
    writeEnvKeys(envFile(), changes);
    for (const k of Object.keys(changes)) if (k in process.env) delete process.env[k]; // the file is the source now (a stale process value must not win)
    doRestart();
    return { ok: true, saved: Object.keys(changes), env: envStatus() };
  }

  function getProfile() {
    const c = cfg();
    return { name_he: c.owner.name_he === DEFAULT_OWNER && !c.owner.emails.length ? '' : c.owner.name_he, name_en: c.owner.name_en === 'Owner' && !c.owner.emails.length ? '' : c.owner.name_en, emails: c.owner.emails, role: c.owner.role || '', company: c.company || '', timezone: c.timezone, assistant_he: c.assistant.name_he, assistant_en: c.assistant.name_en, inbox: c.inbox || '' };
  }
  function saveProfile(b) {
    const v = validateProfile(b, { partial: b && b._partial === true });
    const file = configFile();
    let raw = {};
    try { raw = JSON.parse(fs.readFileSync(file, 'utf8')); } catch (e) { if (e.code !== 'ENOENT') throw new HttpError(500, 'קובץ ההגדרות פגום. תקנו אותו ידנית לפני שמירה'); }
    raw.owner = { ...(raw.owner || {}) }; raw.assistant = { ...(raw.assistant || {}) };
    if (v.name_he !== undefined) raw.owner.name_he = v.name_he;
    if (v.name_en !== undefined) raw.owner.name_en = v.name_en || raw.owner.name_en || v.name_he;
    if (v.emails !== undefined) { raw.owner.emails = v.emails; raw.owner.work_email = v.emails[0] || ''; }
    if (v.role !== undefined) raw.owner.role = v.role;
    if (v.company !== undefined) raw.company = v.company;
    if (v.assistant_he !== undefined) raw.assistant.name_he = v.assistant_he;
    if (v.assistant_en !== undefined) raw.assistant.name_en = v.assistant_en || raw.assistant.name_en || v.assistant_he;
    if (v.timezone !== undefined) raw.timezone = v.timezone;
    if (v.inbox !== undefined) raw.inbox = v.inbox;
    writeConfigAtomic(file, raw);
    const fresh = require('./config').reload();
    let rendered = false;
    try {
      const dir = process.env.MESIMOT_AGENT_DIR || path.join(ROOT, 'agent');
      const mcp = require('./mcp/mode');
      require('./agentdoc').install(dir, { adapter: agents.configured(db).name, mode: mcp.docMode(mcp.getSwitch(db).value), cfg: fresh });
      rendered = true;
    } catch (e) { /* the runner renders again on its next start */ }
    doRestart();
    return { ok: true, rendered, profile: getProfile() };
  }

  // ---- the agent: installed? logged in? one tiny call (the same as deploy/check-agent.sh), 60 s
  async function checkAgent(name) {
    if (!agents.NAMES.includes(name)) throw bad('סוכן לא מוכר. האפשרויות: ' + agents.NAMES.join(', '));
    const call = AGENT_CALLS[name];
    const a = agents.createAgent(name);
    let rec;
    if (!a.available()) rec = { agent: name, ok: false, installed: false, at: now(), text: `התוכנה ${call.bin()} לא מותקנת בשרת. התקינו אותה לפי ההוראות למטה ולחצו "בדוק שוב"` };
    else {
      const run = runAgent || (async () => { const { capture, agentEnv } = require('./agents/util'); return capture(call.bin(), call.args, { cwd: os.tmpdir(), env: agentEnv(), timeoutMs: 60000 }); });
      const r = await run(name, call);
      const out = `${r.stdout || ''}\n${r.stderr || ''}`.trim();
      const ok = !r.timedOut && r.code === 0 && /\bok\b/i.test(r.stdout || '');
      rec = { agent: name, ok, installed: true, at: now(), text: ok ? 'הסוכן מותקן ומחובר. הכול תקין' : r.timedOut ? 'הבדיקה לא הסתיימה תוך 60 שניות. נסו להריץ את הפקודה במסוף ולהתחבר' : `הבדיקה לא הצליחה. ייתכן שצריך להתחבר: הריצו במסוף את הפקודה "${AGENT_HELP[name].login}" והתחברו, ואז לחצו "בדוק שוב".\n${out.split('\n').slice(-4).join('\n').slice(0, 400)}` };
    }
    put('setup_agent_check', JSON.stringify(rec));
    return rec;
  }

  // ---- writing-style analysis: the owner-only background run behind `mesimot style analyse`, started from the web
  let analysis = json('setup_analysis', null);
  if (analysis && analysis.running) { analysis = { ...analysis, running: false, ok: false, error: 'השרת הופעל מחדש באמצע הניתוח' }; put('setup_analysis', JSON.stringify(analysis)); }
  const sentCount = () => q("SELECT COUNT(*) n FROM emails WHERE direction='sent' AND dup_of IS NULL").get().n;
  function analysisStatus() {
    const styles = q("SELECT status, key FROM writing_styles WHERE key LIKE 'p-%'").all();
    return { sent: sentCount(), running: !!(analysis && analysis.running), started_at: analysis?.started_at || null, finished_at: analysis?.finished_at || null, ok: analysis ? analysis.ok ?? null : null, error: analysis?.error || null, proposals: styles.filter((x) => x.status === 'proposed').length, progress: (() => { try { return Object.keys(JSON.parse(get('style_analysis') || '{}')).length; } catch { return 0; } })() };
  }
  // the cost gate: above the threshold the owner picks the scope (the button he presses shows its estimate); "later" runs nothing
  function startAnalysis(scope = null) {
    if (analysis && analysis.running) throw bad('הניתוח כבר רץ');
    if (!sentCount()) throw bad('אין עדיין מיילים שנשלחו בארכיון. חזרו לכאן אחרי ש-Alex Link סיים לסנכרן');
    if (scope === 'later') return { ...analysisStatus(), skipped: true };
    let args = { all: true, confirmed: true };
    if (costgate) {
      const p = costgate.plan('style');
      if (!['top', 'all'].includes(scope) && costgate.exceeds(p.all.est)) { const e = new HttpError(409, `הניתוח גדול: ${costgate.estText(p.all.est)}. בחרו היקף: אנשים מרכזיים בלבד, כולם, או לא עכשיו`); e.extra = { estimate: { all: p.all, top: p.top } }; throw e; }
      if (scope === 'top') args = { top: 5, confirmed: true };
    }
    analysis = { running: true, started_at: now(), finished_at: null, ok: null, error: null };
    put('setup_analysis', JSON.stringify(analysis));
    const done = (ok, error = null) => { analysis = { ...analysis, running: false, finished_at: now(), ok, error }; try { put('setup_analysis', JSON.stringify(analysis)); } catch { /* db closed */ } };
    try {
      const spawn = spawnAnalysis || (() => {
        const p = require('child_process').spawn(process.execPath, [path.join(ROOT, 'bin', 'mesimot-runner'), '--style-analyse', JSON.stringify(args)], { stdio: 'ignore', env: { ...process.env } });
        return new Promise((resolve) => { p.on('exit', (code) => resolve(code)); p.on('error', () => resolve(-1)); });
      });
      Promise.resolve(spawn()).then((code) => done(code === 0, code === 0 ? null : 'הניתוח נכשל. אפשר לנסות שוב מאוחר יותר'), () => done(false, 'הניתוח נכשל'));
    } catch (e) { done(false, 'הניתוח לא התחיל'); }
    return analysisStatus();
  }

  // ---- projects and people: the story goes to Alex as an ordinary chat message (proposals go through the usual validated path)
  function sendStory(actor, textIn) {
    const t = String(textIn ?? '').trim();
    if (t.length < 10) throw bad('כתבו קצת יותר: פרויקטים, אנשים חשובים, מי הבוס');
    if (t.length > 8000) throw bad('הטקסט ארוך מדי (עד 8000 תווים)');
    if (!chat) throw new HttpError(500, 'הצ׳אט לא זמין');
    const msg = chat.sendChat(actor, { text: `[אשף ההגדרה הראשונית] ספרתי על העבודה שלי. הציעו לי פרויקטים ואנשים דרך המסלול הרגיל (הצעות שאני מאשר בצ׳אט), אל תיצרו אותם ישירות.\n\n${t}` });
    put('setup_story', '1');
    return { ok: true, message: msg };
  }

  function facts() {
    const c = cfg();
    const desc = agents.describe(db);
    const cur = desc.options.find((o) => o.name === desc.name) || {};
    const check = json('setup_agent_check', null);
    const devices = q('SELECT id, role, last_contact_at FROM connector_devices WHERE revoked_at IS NULL').all();
    const env = { ...process.env, ...readEnv() };
    const prov = env.MAIL_PROVIDER || 'agentmail';
    const mailConfigured = prov === 'imap' ? !!(env.MAIL_IMAP_USER && env.MAIL_IMAP_PASS) : !!(env.AGENTMAIL_API_KEY && c.inbox);
    const hb = q("SELECT at, detail FROM heartbeat WHERE key='mail_poll'").get();
    let ob = { enabled: false }; try { ob = store.hooks.outbox ? store.hooks.outbox.settings() : ob; } catch { /* none */ }
    let push = 0; try { push = q("SELECT COUNT(*) n FROM sqlite_master WHERE name='push_subscriptions'").get().n ? q('SELECT COUNT(*) n FROM push_subscriptions WHERE disabled_at IS NULL').get().n : 0; } catch { /* none */ }
    const stl = q("SELECT status FROM writing_styles WHERE key LIKE 'p-%'").all();
    let offsite = null; try { offsite = require('./offsite').readStatus(db); } catch { /* none */ }
    return {
      done: isDone(), skipped: json('setup_skipped', []),
      profile: { saved: !!(c.owner.emails.length && c.owner.name_he && c.owner.name_he !== DEFAULT_OWNER) },
      agent: { name: desc.name, installed: !!cur.ready, check, worked: !!q('SELECT 1 FROM claude_runs WHERE finished_at IS NOT NULL AND error IS NULL LIMIT 1').get() },
      connector: { devices: devices.length, contacted: devices.some((d) => d.last_contact_at) },
      mail: { configured: mailConfigured, polled: !!(hb && hb.detail !== 'disabled' && Date.now() - Date.parse(hb.at) < 30 * 60000) },
      telegram: { configured: !!(env.TELEGRAM_BOT_TOKEN), bound: !!get('telegram_chat_id') },
      push: { devices: push },
      outbox: { enabled: !!ob.enabled, activeDevice: devices.some((d) => d.role === 'active' && d.last_contact_at) },
      styles: { sent: sentCount(), proposed: stl.filter((x) => x.status === 'proposed').length, active: stl.filter((x) => x.status === 'active').length },
      projects: { count: q('SELECT COUNT(*) n FROM projects WHERE is_default=0').get().n, storySent: get('setup_story') === '1' },
      backup: { keySeen: !!q("SELECT 1 FROM events WHERE entity='security' AND action='key_view' LIMIT 1").get(), offsiteConfigured: !!offsite, offsiteOk: offsite ? offsite.last_ok ?? null : null },
    };
  }
  function status() {
    const f = facts();
    const desc = agents.describe(db);
    return {
      done: f.done, skipped: f.skipped, story_sent: f.projects.storySent, steps: computeSteps(f), profile: getProfile(), env: envStatus(),
      agent: { name: desc.name, mcp: desc.mcp?.value, options: desc.options.map((o) => ({ name: o.name, label: o.label, ready: o.ready, help: AGENT_HELP[o.name] })), check: f.agent.check },
      analysis: analysisStatus(), tz_default: Intl.DateTimeFormat().resolvedOptions().timeZone,
    };
  }
  function skip(id, on = true) {
    if (!STEPS.includes(id)) throw bad('שלב לא מוכר');
    const l = new Set(json('setup_skipped', [])); if (on) l.add(id); else l.delete(id);
    put('setup_skipped', JSON.stringify([...l]));
    return { ok: true, skipped: [...l] };
  }
  function finish(done = true) { put('setup_done', done ? '1' : '0'); return { ok: true, done }; }

  return { STEPS, status, facts, computeSteps, envStatus, setEnv, getProfile, saveProfile, checkAgent, startAnalysis, analysisStatus, sendStory, skip, finish, autoDone, isDone };
}

module.exports = { createSetup, computeSteps, validateProfile, writeEnvKeys, writeConfigAtomic, ENV_KEYS, STEPS, AGENT_HELP };
