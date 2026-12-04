'use strict';
// ROUTINES ("שגרות"): standing jobs the owner gives the assistant (docs/ROUTINES.md). Each one is set up in a conversation on its own page (scope 'routine:ID'),
// where the assistant asks until the job is clear and writes the spec (title, instructions, schedule, mail rule, outputs). The OWNER chooses how it works and turns it on:
//   auto  - every run does the work;
//   first - the first run only plans and waits for his "yes"; after that it works on its own (the mode becomes auto);
//   ask   - every run only plans and waits for his "yes".
// What starts a run: a schedule (daily / weekly / the 2nd Thursday of the month / a day of the month / every N hours, Asia/Jerusalem), new mail that matches the
// routine's rule (collected in routine_inbox, run once the mail has been quiet a few minutes), or his "run now".
// A PLAN run is read-only in code: the server refuses every write of the assistant while a run with trigger 'routine_plan' is open (lib/server.js).
const { now, alterAdd } = require('./db');
const { bad, missing } = require('./store');

const TZ = 'Asia/Jerusalem';
const DAY = 86400000;
const MODES = ['auto', 'first', 'ask'];
const MODE_HE = { auto: 'אוטומטי', first: 'אישור ראשון', ask: 'אישור תמיד' };
const STATUS_HE = { draft: 'טיוטה', active: 'פעילה', paused: 'מושהית' };
const DAYS_HE = ['א׳', 'ב׳', 'ג׳', 'ד׳', 'ה׳', 'ו׳', 'ש׳'];
const DAYS_LONG = ['ראשון', 'שני', 'שלישי', 'רביעי', 'חמישי', 'שישי', 'שבת'];
const NTH_HE = { 1: 'הראשון', 2: 'השני', 3: 'השלישי', 4: 'הרביעי', 5: 'החמישי', '-1': 'האחרון' };
const MAIL_QUIET_MS = 10 * 60000; // matched NEW mail waits until nothing new came for 10 minutes (old mail from mail_since starts at once)...
const MAIL_MAX_WAIT_MS = 60 * 60000; // ...but never longer than an hour
const LATE_MS = 24 * 3600000; // a scheduled run missed by more than a day (the server was down) is skipped, not run late
const STATE_MAX = 8000;
const TRIAL_N = 15; // a TRIAL (the first run of a routine): this many mails, nothing done until the owner reviewed each line

function ensureTables(db) {
  db.exec(`CREATE TABLE IF NOT EXISTS routines (id INTEGER PRIMARY KEY, title TEXT NOT NULL DEFAULT '', status TEXT NOT NULL DEFAULT 'draft', mode TEXT NOT NULL DEFAULT 'first',
      instructions TEXT NOT NULL DEFAULT '', schedule TEXT, mail_rule TEXT, outputs TEXT NOT NULL DEFAULT '', state TEXT NOT NULL DEFAULT '', approved_runs INTEGER NOT NULL DEFAULT 0,
      next_run_at TEXT, last_run_at TEXT, last_status TEXT, last_summary TEXT, mail_cursor INTEGER, run_requested_at TEXT, created_at TEXT NOT NULL, updated_at TEXT NOT NULL, activated_at TEXT);
    CREATE TABLE IF NOT EXISTS routine_runs (id INTEGER PRIMARY KEY, routine_id INTEGER NOT NULL, run_id INTEGER, trigger TEXT NOT NULL, phase TEXT NOT NULL, status TEXT NOT NULL,
      email_ids TEXT NOT NULL DEFAULT '[]', plan TEXT, summary TEXT, error TEXT, confirm_id INTEGER, parent_id INTEGER, started_at TEXT NOT NULL, finished_at TEXT, decided_at TEXT);
    CREATE INDEX IF NOT EXISTS idx_routine_runs ON routine_runs(routine_id, id);
    CREATE TABLE IF NOT EXISTS routine_inbox (routine_id INTEGER NOT NULL, email_id INTEGER NOT NULL, created_at TEXT NOT NULL, routine_run_id INTEGER, PRIMARY KEY (routine_id, email_id));
    CREATE TABLE IF NOT EXISTS routine_outcomes (routine_run_id INTEGER NOT NULL, email_id INTEGER NOT NULL, outcome TEXT NOT NULL, detail TEXT NOT NULL DEFAULT '', at TEXT NOT NULL, PRIMARY KEY (routine_run_id, email_id));`);
  alterAdd(db, 'routine_inbox', 'tries', 'INTEGER NOT NULL DEFAULT 0'); // a mail the run did not account for goes back to the inbox once
  alterAdd(db, 'routine_runs', 'verify', 'TEXT'); // what the code checked after the run: {checked, problems: []}
  // THE SECOND OPINION (Jev): its probability that the mail belongs to the routine, its verdict on the assistant's decision (agree / unsure / against / none),
  // the assistant's second look when Jev was not sure or against (kept / changed, with his why), and a dispute for the owner (open -> alex / jev) when both stay apart
  // OLD MAIL: the owner's "include the mail from <date>"; on activation the matching mail from that date up to the cursor goes to the inbox too (mail_start: the cursor
  // at the first activation, so the old part is known when the date changes)
  alterAdd(db, 'routines', 'mail_since', 'TEXT'); alterAdd(db, 'routines', 'mail_start', 'INTEGER');
  alterAdd(db, 'routines', 'rule_from_steps', 'TEXT'); // the steps (a hash) the assistant last read and summed up (stepsReadDue)
  alterAdd(db, 'routines', 'understood', 'TEXT'); alterAdd(db, 'routines', 'understood_at', 'TEXT'); // what the assistant understood from the steps: shown on the page
  try { // a summary written before the page showed it: take it from the routine's chat
    const last = (col) => `(SELECT ${col} FROM chat_messages c WHERE c.scope='entity' AND c.scope_ref='routine:' || routines.id AND c.author='claude' AND c.run_id IS NULL AND c.text LIKE 'הבנתי%' ORDER BY c.id DESC LIMIT 1)`;
    db.exec(`UPDATE routines SET understood=${last('text')}, understood_at=${last('created_at')} WHERE understood IS NULL AND rule_from_steps IS NOT NULL`);
  } catch { /* no chat table yet */ }
  alterAdd(db, 'routines', 'rule_auto', 'TEXT'); // the mail rule the assistant filled from the steps: replaced when the steps change, unless the owner changed it
  db.exec("UPDATE routines SET rule_auto=mail_rule, rule_from_steps=NULL WHERE rule_from_steps IS NOT NULL AND rule_auto IS NULL AND mail_rule IS NOT NULL"); // filled before the summary existed: read once more, with the summary
  alterAdd(db, 'routines', 'steps', 'TEXT'); // the owner's chain: [{kind: filter|save|sheet|task, text, folder, name, sheet, columns}] (normSteps)
  alterAdd(db, 'routine_runs', 'review', 'TEXT'); // the owner's review of a TRIAL: {marks: {item key: 'ok'|'no'}, text}
  db.exec("UPDATE routines SET approved_runs=1 WHERE approved_runs=0 AND id IN (SELECT routine_id FROM routine_runs WHERE status IN ('ok','done') AND phase IN ('run','exec'))"); // routines that already worked need no trial
  alterAdd(db, 'routine_runs', 'decisions', 'TEXT'); // the assistant's decisions the code executes: {actions: [...], outcomes: [[email id, {...}], ...], notes}
  for (const [c, d] of [['jev', 'REAL'], ['jev_verdict', 'TEXT'], ['rethink', 'TEXT'], ['why', 'TEXT'], ['first', 'TEXT'], ['dispute', 'TEXT'], ['ruled_at', 'TEXT']]) alterAdd(db, 'routine_outcomes', c, d);
}

// THE RUN'S REPORT (code over rules): the final answer ends with one line per collected mail, "#ID done: what and where" or "#ID skip: why".
// The code reads those lines; a mail with no line is "missing" (the runner asks once more, then tells the owner).
const REPORT_LINE = /^\s*[-*•]?\s*\[?\s*(?:#|email\s*#?|מייל\s*#?)\s*(\d+)\s*\]?\s*[:\-–]?\s*(done|skip|skipped|keep|בוצע|דולג)\s*[:\-–]?\s*(.*)$/i;
// the same lines; after the second opinion also "#ID keep: why I am sure" (outcome 'keep')
function parseReport(text, emailIds = []) {
  const want = new Set(emailIds.map(Number)); const got = new Map(); const rest = [];
  for (const line of String(text || '').split('\n')) {
    const m = REPORT_LINE.exec(line);
    if (m && want.has(+m[1])) { got.set(+m[1], { outcome: /^(done|בוצע)$/i.test(m[2]) ? 'done' : /^keep$/i.test(m[2]) ? 'keep' : 'skipped', detail: clip(m[3].trim(), 300) }); continue; }
    if (m) continue; // a line about a mail that is not in this run: dropped
    if (PLAN_LINE.test(line)) continue; // an action line (SAVE / SHEET / TASK / ASK / NOTES) is a decision, not the log
    rest.push(line);
  }
  return { outcomes: got, missing: [...want].filter((id) => !got.has(id)), log: rest.join('\n').trim() };
}

// A ROUTINE'S PLAN is lines the code reads (the assistant writes them, the code builds the owner's short card and checks the run against them):
//   SAVE <file id> | <folder from the work folder's root> | <file name>      SHEET <sheet> | <values>      TASK <title>      ASK <question>      #<email id> skip: <why>
const PLAN_LINE = /^\s*[-*•]?\s*(?:#(\d+)\s+)?(SAVE|SHEET|TASK|DO|ASK|NOTES)\b\s*:?\s*(.*)$/i;
const cleanPath = (x) => String(x || '').replace(/[`*]/g, '').split('/').map((p) => p.trim()).filter(Boolean).join('/');
function parsePlan(text) {
  const out = { saves: [], sheets: [], tasks: [], dos: [], asks: [], notes: null, skips: 0, done: 0, other: [] };
  for (const line of String(text || '').split('\n')) {
    const m = PLAN_LINE.exec(line); const mail = m && m[1] ? +m[1] : null; const k = m && m[2].toUpperCase(); const body = m ? m[3] : ''; const parts = m ? body.split('|').map((x) => x.trim()) : [];
    if (k === 'SAVE') { const file = parseInt(String(parts[0]).replace(/\D+/g, ''), 10); if (file) out.saves.push({ mail, file, dir: cleanPath(parts[1]), name: String(parts[2] || '').replace(/[`*]/g, '').trim() }); continue; }
    if (k === 'SHEET') { const at = /^(.*?)\s*@\s*(\S+)\s*$/.exec(parts[0] || ''); out.sheets.push({ mail, sheet: (at ? at[1] : parts[0] || '').trim(), range: at ? at[2] : null, values: parts.slice(1).join(' | ').split(';').map((v) => v.trim()) }); continue; }
    if (k === 'TASK') { out.tasks.push({ mail, title: (parts[0] || '').trim(), project: parts[1] || null }); continue; }
    if (k === 'DO') { const at = body.indexOf(' | '); const what = (at >= 0 ? body.slice(0, at) : '').trim(); const cmd = (at >= 0 ? body.slice(at + 3) : body).replace(/^`+|`+$/g, '').replace(/^(?:mesimot\s+)/, '').trim(); if (cmd) out.dos.push({ mail, what, cmd }); continue; }
    if (k === 'ASK') { out.asks.push(body.trim()); continue; }
    if (k === 'NOTES') { out.notes = body.trim(); continue; }
    const r = REPORT_LINE.exec(line); if (r) { if (/^(done|בוצע)$/i.test(r[2])) out.done++; else out.skips++; continue; }
    if (line.trim()) out.other.push(line.replace(/\*\*|`/g, '').trim());
  }
  return out;
}
// THE STEPS: the owner's chain (he builds it on the page or tells Alex in the routine's chat). A step is ANY action of his work in his own words (text); it is not
// bound to a service. When a step files to the work folder or writes a sheet, Alex may add the folder / the sheet and its columns: then the code checks the
// decisions against them. (kind is kept for old routines: filter | save | sheet | task | do.)
const STEP_KINDS = ['do', 'filter', 'save', 'sheet', 'task'];
const STEP_HE = { do: 'שלב', filter: 'סינון', save: 'שמירה', sheet: 'גיליון', task: 'משימה' };
function normSteps(raw) {
  if (raw === null || raw === '' || raw === undefined) return [];
  let a = raw; if (typeof a === 'string') { try { a = JSON.parse(a); } catch { throw bad('steps: מערך JSON של שלבים'); } }
  if (!Array.isArray(a)) throw bad('steps: מערך של שלבים');
  if (a.length > 12) throw bad('עד 12 שלבים');
  const s = (v, n) => String(v ?? '').trim().slice(0, n);
  return a.map((x, i) => {
    if (typeof x === 'string') x = { text: x };
    if (!x || (x.kind && !STEP_KINDS.includes(x.kind))) throw bad(`שלב ${i + 1}: סוג לא מוכר`);
    const st = { kind: x.kind || 'do', text: s(x.text, 600) };
    if (x.folder) { st.folder = cleanPath(x.folder); if (x.name) st.name = s(x.name, 200); }
    if (x.sheet) { st.sheet = s(x.sheet, 300); st.columns = (Array.isArray(x.columns) ? x.columns : String(x.columns || '').split(',')).map((c) => s(c, 60)).filter(Boolean).slice(0, 30); }
    if (!st.text && !st.folder && !st.sheet) throw bad(`שלב ${i + 1}: חסר תיאור`);
    return st;
  });
}
// ANY OTHER ACTION a step needs is one mesimot command the assistant writes (DO line) and the CODE runs, from this list only: never delete, never send, never
// message the owner (an outbox draft waits for his button, as always).
const DO_ALLOWED = { task: ['add', 'update'], note: ['add'], draft: ['add'], calendar: ['add', 'update'], file: ['classify'], fact: ['set'], drive: ['save', 'mkdir', 'move', 'rename'],
  sheet: ['create', 'append', 'update'], person: ['add', 'update'], project: ['status', 'profile'], outbox: ['draft'] };
// a command line in words (no shell): "a b" and 'a b' are one word
function splitArgs(cmd) {
  const out = []; let cur = null; let q = null;
  for (const ch of String(cmd)) {
    if (q) { if (ch === q) q = null; else cur += ch; continue; }
    if (ch === '"' || ch === "'") { q = ch; if (cur === null) cur = ''; continue; }
    if (/\s/.test(ch)) { if (cur !== null) { out.push(cur); cur = null; } continue; }
    cur = (cur || '') + ch;
  }
  if (q) return null; if (cur !== null) out.push(cur);
  return out;
}
function doCheck(cmd) {
  const argv = splitArgs(cmd); if (!argv || !argv.length) return { error: 'פקודה לא תקינה' };
  const [g, sub] = argv; if (!DO_ALLOWED[g] || !DO_ALLOWED[g].includes(sub)) return { error: `פעולה לא מותרת לשגרה: ${g || ''} ${sub || ''}`.trim() };
  return { argv };
}
// a folder template ("בטיחות/{פרויקט}"): a {…} part is any one folder name
const folderRe = (tpl) => new RegExp('^' + cleanPath(tpl).split('/').map((p) => (/^\{.*\}$/.test(p) ? '[^/]+' : p.replace(/\{[^}]*\}/g, '\u0000').replace(/[.*+?^${}()|[\]\\]/g, '\\$&').replace(/\u0000/g, '[^/]*'))).join('/') + '$');

// the owner's card: counts and folders, no ids, no markdown (the details are on the routine's page)
function planCard(text, { mails = 0 } = {}) {
  const p = parsePlan(text); const L = [];
  if (p.saves.length) {
    const by = new Map(); for (const x of p.saves) by.set(x.dir || '/', (by.get(x.dir || '/') || 0) + 1);
    L.push(`לשמור ${p.saves.length} קבצים:`, ...[...by].map(([d, n]) => `• ${d} — ${n}`));
  }
  if (p.sheets.length) L.push(`לכתוב ${p.sheets.length} שורות בגיליון${[...new Set(p.sheets.map((x) => x.sheet).filter(Boolean))].length === 1 ? ' ' + p.sheets[0].sheet : ''}`);
  if (p.tasks.length) L.push(`לפתוח ${p.tasks.length} משימות:`, ...p.tasks.slice(0, 5).map((t) => `• ${clip(t.title, 80)}`));
  if (p.dos.length) L.push(`פעולות (${p.dos.length}):`, ...p.dos.slice(0, 6).map((d) => `• ${clip(d.what || d.cmd, 100)}`), ...(p.dos.length > 6 ? [`• ועוד ${p.dos.length - 6}`] : []));
  if (p.skips && mails) L.push(`לא רלוונטי: ${p.skips} מתוך ${mails} מיילים`);
  if (p.asks.length) L.push('שאלות:', ...p.asks.slice(0, 5).map((t) => `• ${clip(t, 160)}`));
  if (!p.saves.length && !p.sheets.length && !p.tasks.length && !p.dos.length) L.push(clip(p.other.join('\n'), 600) || '(אין פעולות)');
  return { text: L.join('\n'), plan: p };
}

// ---- time in Jerusalem
const FMT = new Intl.DateTimeFormat('en-GB', { timeZone: TZ, year: 'numeric', month: '2-digit', day: '2-digit', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' });
function local(ms) { const p = Object.fromEntries(FMT.formatToParts(new Date(ms)).map((x) => [x.type, x.value])); return { y: +p.year, m: +p.month, d: +p.day, h: +p.hour, mi: +p.minute }; }
// the UTC instant of a Jerusalem wall-clock time (a time that does not exist in the spring jump lands an hour later; the repeated autumn hour takes the first)
function zoned(y, m, d, h, mi) {
  const want = Date.UTC(y, m - 1, d, h, mi);
  const off = (ms) => { const p = local(ms); return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) - Math.floor(ms / 60000) * 60000; };
  const cands = [...new Set([want - off(want - 12 * 3600000), want - off(want + 12 * 3600000)])];
  const ok = cands.filter((t) => { const p = local(t); return Date.UTC(p.y, p.m - 1, p.d, p.h, p.mi) === want; });
  return ok.length ? Math.min(...ok) : Math.max(...cands);
}
const hhmm = (s) => { const m = /^(\d{1,2}):(\d{2})$/.exec(String(s || '').trim()); if (!m || +m[1] > 23 || +m[2] > 59) return null; return { h: +m[1], mi: +m[2], text: `${m[1].padStart(2, '0')}:${m[2]}` }; };
const daysIn = (y, m) => new Date(Date.UTC(y, m, 0)).getUTCDate();

// ---- the schedule: {kind:'daily'|'weekly'|'monthly'|'hourly', time:'HH:MM', days:[0..6] (0 = Sunday), nth:1..5|-1 with weekday:0..6, or day:1..31, months:[1..12], every:N hours, from/to}
function normSchedule(raw) {
  if (raw === null || raw === undefined || raw === '' || raw === 'none') return null;
  let s = raw; if (typeof s === 'string') { try { s = JSON.parse(s); } catch { throw bad('לוח הזמנים אינו JSON תקין'); } }
  if (!s || typeof s !== 'object') throw bad('לוח זמנים לא תקין');
  const kind = String(s.kind || '').toLowerCase();
  const ints = (a, lo, hi, what) => { const arr = (Array.isArray(a) ? a : [a]).map((x) => +x); if (!arr.length || arr.some((x) => !Number.isInteger(x) || x < lo || x > hi)) throw bad(`${what} לא תקין`); return [...new Set(arr)].sort((x, y) => x - y); };
  const out = { kind };
  if (s.months !== undefined && s.months !== null) out.months = ints(s.months, 1, 12, 'חודשים');
  if (s.days !== undefined && s.days !== null && !(Array.isArray(s.days) && !s.days.length)) out.days = ints(s.days, 0, 6, 'ימים');
  if (kind === 'hourly') {
    const every = +s.every || 1; if (!Number.isInteger(every) || every < 1 || every > 12) throw bad('כל כמה שעות: 1 עד 12');
    const from = hhmm(s.from || '00:00'), to = hhmm(s.to || '23:59'); if (!from || !to) throw bad('שעות לא תקינות');
    Object.assign(out, { every, from: from.text, to: to.text });
    return out;
  }
  const t = hhmm(s.time); if (!t) throw bad('חסרה שעה (time, למשל 14:00)'); out.time = t.text;
  if (kind === 'daily') return out;
  if (kind === 'weekly') { if (!out.days) throw bad('חסרים ימי השבוע (days)'); return out; }
  if (kind === 'monthly') {
    delete out.days;
    if (s.nth !== undefined && s.nth !== null) {
      const nth = +s.nth; if (![1, 2, 3, 4, 5, -1].includes(nth)) throw bad('nth: 1 עד 5, או -1 לאחרון');
      const wd = +s.weekday; if (!Number.isInteger(wd) || wd < 0 || wd > 6) throw bad('חסר יום בשבוע (weekday 0-6, 0 = ראשון)');
      Object.assign(out, { nth, weekday: wd });
    } else {
      const day = +s.day; if (!Number.isInteger(day) || day < 1 || day > 31) throw bad('חסר יום בחודש (day) או nth+weekday');
      out.day = day;
    }
    return out;
  }
  throw bad('סוג לוח זמנים: daily, weekly, monthly או hourly');
}
function dayMatches(s, y, m, d) {
  if (s.months && !s.months.includes(m)) return false;
  const wd = new Date(Date.UTC(y, m - 1, d)).getUTCDay();
  if (s.days && !s.days.includes(wd)) return false;
  if (s.kind === 'monthly') {
    if (s.nth !== undefined) { if (wd !== s.weekday) return false; return s.nth === -1 ? d + 7 > daysIn(y, m) : Math.ceil(d / 7) === s.nth; }
    return d === Math.min(s.day, daysIn(y, m)); // the 31st in a short month: its last day
  }
  return true;
}
function timesOf(s) {
  if (s.kind !== 'hourly') { const t = hhmm(s.time); return [[t.h, t.mi]]; }
  const a = hhmm(s.from), b = hhmm(s.to); const out = [];
  for (let x = a.h * 60 + a.mi; x <= b.h * 60 + b.mi; x += s.every * 60) out.push([Math.floor(x / 60), x % 60]);
  return out;
}
// the first run strictly after `after` (ms); null when none within ~14 months
function nextRun(schedule, after = Date.now()) {
  const s = schedule ? normSchedule(schedule) : null; if (!s) return null;
  const p = local(after); const base = Date.UTC(p.y, p.m - 1, p.d);
  for (let k = 0; k < 430; k++) {
    const dt = new Date(base + k * DAY); const y = dt.getUTCFullYear(), m = dt.getUTCMonth() + 1, d = dt.getUTCDate();
    if (!dayMatches(s, y, m, d)) continue;
    for (const [h, mi] of timesOf(s)) { const t = zoned(y, m, d, h, mi); if (t > after) return t; }
  }
  return null;
}
function scheduleHe(schedule) {
  let s; try { s = normSchedule(schedule); } catch { return 'לוח זמנים לא תקין'; }
  if (!s) return '';
  const months = s.months ? ` (חודשים ${s.months.join(',')})` : '';
  const days = s.days ? (s.days.length === 1 ? `ימי ${DAYS_LONG[s.days[0]]}` : `ימים ${s.days.map((d) => DAYS_HE[d]).join(',')}`) : '';
  if (s.kind === 'hourly') return `כל ${s.every === 1 ? 'שעה' : s.every + ' שעות'} ${s.from}–${s.to}${days ? ', ' + days : ''}${months}`;
  if (s.kind === 'daily') return `${days || 'כל יום'} ב-${s.time}${months}`;
  if (s.kind === 'weekly') return `${days} ב-${s.time}${months}`;
  if (s.nth !== undefined) return `${s.months ? 'ביום' : 'כל חודש, ביום'} ${DAYS_LONG[s.weekday]} ${NTH_HE[s.nth]} ב-${s.time}${months}`;
  return `${s.months ? 'ב-' : 'כל חודש ב-'}${s.day} לחודש ב-${s.time}${months}`;
}

// ---- the mail rule: {words:[...], from:[addresses or domains], projects:[ids], exclude:[...], include_sent:bool}; the groups that are given must all match
function normRule(raw) {
  if (raw === null || raw === undefined || raw === '' || raw === 'none') return null;
  let r = raw; if (typeof r === 'string') { try { r = JSON.parse(r); } catch { throw bad('כלל הדואר אינו JSON תקין'); } }
  if (!r || typeof r !== 'object') throw bad('כלל דואר לא תקין');
  const words = (a) => (Array.isArray(a) ? a : a ? [a] : []).map((x) => String(x).trim()).filter((x) => x.length >= 2).slice(0, 60);
  const out = { words: words(r.words), from: words(r.from).map((x) => x.toLowerCase()), projects: (Array.isArray(r.projects) ? r.projects : r.projects ? [r.projects] : []).map((x) => +x).filter((x) => Number.isInteger(x) && x > 0), exclude: words(r.exclude), include_sent: !!r.include_sent };
  if (!out.words.length && !out.from.length && !out.projects.length) throw bad('כלל דואר צריך מילים, שולחים או פרויקטים');
  return out;
}
// ---- old mail: "from 1 September" -> '2026-09-01' (YYYY-MM-DD or DD/MM/YYYY; none = no old mail; never a future day)
function normSince(raw) {
  const v = String(raw ?? '').trim(); if (!v || v === 'none' || v === 'null') return null;
  let m = /^(\d{4})-(\d{1,2})-(\d{1,2})$/.exec(v); let y, mo, d;
  if (m) [y, mo, d] = [+m[1], +m[2], +m[3]]; else if ((m = /^(\d{1,2})[./-](\d{1,2})[./-](\d{4})$/.exec(v))) [y, mo, d] = [+m[3], +m[2], +m[1]]; else throw bad('תאריך: YYYY-MM-DD');
  if (y < 2000 || mo < 1 || mo > 12 || d < 1 || d > daysIn(y, mo)) throw bad('תאריך לא תקין');
  const out = `${y}-${String(mo).padStart(2, '0')}-${String(d).padStart(2, '0')}`;
  const t = local(Date.now()); if (out > `${t.y}-${String(t.m).padStart(2, '0')}-${String(t.d).padStart(2, '0')}`) throw bad('התאריך בעתיד');
  return out;
}
// the UTC instant where that Jerusalem day starts (mail dates are UTC ISO)
const sinceIso = (day) => { const [y, m, d] = day.split('-').map(Number); return iso(zoned(y, m, d, 0, 0)); };
const fold = (s) => String(s || '').normalize('NFC').toLowerCase();
function mailMatches(rule, e, attNames = []) {
  if (!rule) return false;
  if (e.direction === 'sent' && !rule.include_sent) return false;
  const hay = fold([e.subject, e.original_subject, String(e.body_text || '').slice(0, 30000), ...attNames].join('\n'));
  if (rule.exclude.some((w) => hay.includes(fold(w)))) return false;
  if (rule.words.length && !rule.words.some((w) => hay.includes(fold(w)))) return false;
  if (rule.from.length) { const f = fold(`${e.forwarded_from || ''} ${e.from_addr || ''}`); if (!rule.from.some((x) => f.includes(x))) return false; }
  if (rule.projects.length && !rule.projects.includes(e.project_id)) return false;
  return true;
}
function ruleHe(rule, projectName = (id) => '#' + id) {
  if (!rule) return '';
  const parts = [];
  if (rule.words.length) parts.push(`מילים: ${rule.words.join(', ')}`);
  if (rule.from.length) parts.push(`שולחים: ${rule.from.join(', ')}`);
  if (rule.projects.length) parts.push(`פרויקטים: ${rule.projects.map(projectName).join(', ')}`);
  if (rule.exclude.length) parts.push(`בלי: ${rule.exclude.join(', ')}`);
  if (rule.include_sent) parts.push('כולל דואר יוצא');
  return parts.join(' · ');
}

const parse = (s, d) => { try { return s ? JSON.parse(s) : d; } catch { return d; } };
// what the routine does is written: Alex's instructions from the setup chat, or the owner's own steps on the page (either is enough)
const hasSpec = (r) => !!(String(r.instructions || '').trim() || parse(r.steps, []).length);
// when it starts by itself: a schedule or a mail rule ("run now" needs neither)
const hasWhen = (r) => !!(parse(r.schedule, null) || parse(r.mail_rule, null));
const clip = (s, n) => { const t = String(s ?? ''); return t.length > n ? t.slice(0, n - 1) + '…' : t; };
const iso = (ms) => (ms === null || ms === undefined ? null : new Date(ms).toISOString());

function createRoutines({ db, store, log = () => {} }) {
  ensureTables(db);
  const q = (sql) => db.prepare(sql);
  const row = (id) => { const r = q('SELECT * FROM routines WHERE id=? AND status<>\'archived\'').get(+id); if (!r) throw missing('השגרה לא נמצאה'); return r; };
  const projName = (id) => q('SELECT name_he n FROM projects WHERE id=?').get(id)?.n || '#' + id;
  // a change is an event (the activity screen) that needs no reaction from the assistant
  const event = (actor, id, action, field = null, oldV = null, newV = null) => { try { const ev = store.logEvent(actor, 'routine', id, action, field, oldV, newV); q('UPDATE events SET processed_at=? WHERE id=? AND processed_at IS NULL').run(now(), ev); } catch (e) { log('routine event not logged:', e.message); } };

  function view(r, { full = true } = {}) {
    const sched = parse(r.schedule, null), rule = parse(r.mail_rule, null);
    const open = q("SELECT id, status, phase, trigger, confirm_id, started_at FROM routine_runs WHERE routine_id=? AND status IN ('running','waiting','approved') ORDER BY id DESC LIMIT 1").get(r.id) || null;
    const out = {
      id: r.id, title: r.title || 'שגרה חדשה', name: r.title || '', status: r.status, status_he: STATUS_HE[r.status] || r.status, mode: r.mode, mode_he: MODE_HE[r.mode] || r.mode,
      schedule: sched, schedule_he: sched ? scheduleHe(sched) : '', mail_rule: rule, mail_he: rule ? ruleHe(rule, projName) : '', outputs: r.outputs || '',
      next_run_at: r.next_run_at, last_run_at: r.last_run_at, last_status: r.last_status, last_summary: r.last_summary, created_at: r.created_at, updated_at: r.updated_at,
      inbox: q('SELECT COUNT(*) n FROM routine_inbox WHERE routine_id=? AND routine_run_id IS NULL').get(r.id).n, open, mail_since: r.mail_since || null,
      ready: hasSpec(r), when_set: hasWhen(r), understood: r.understood || '', understood_at: r.understood_at || null,
      asked: openQuestions(r),
      steps: parse(r.steps, []), trial: !r.approved_runs,
    };
    const disputes = disputesOf(r.id); out.disputes_n = disputes.length;
    if (full) Object.assign(out, { instructions: r.instructions || '', state: r.state || '', runs: runs(r.id, 15), disputes, report: { 7: report(r.id, 7), 30: report(r.id, 30) } });
    return out;
  }
  // the lines of a waiting plan, one per thing the code would do (and one per mail it would skip): what the owner marks fits / does not
  function trialItems(x) {
    const d = parse(x.decisions, null); if (!d || !d.actions) return [];
    const subj = (id) => { if (!id) return ''; const e = q('SELECT COALESCE(original_subject, subject) s FROM emails WHERE id=?').get(id); return clip((e && e.s) || '', 120); };
    const out = []; const A = d.actions;
    (A.saves || []).forEach((a, i) => { const f = q('SELECT original_name FROM files WHERE id=?').get(a.file); out.push({ key: 's' + i, kind: 'save', mail: a.mail || null, what: a.name || (f && f.original_name) || `קובץ ${a.file}`, where: a.dir, from: subj(a.mail) }); });
    (A.sheets || []).forEach((a, i) => out.push({ key: 'h' + i, kind: 'sheet', mail: a.mail || null, what: (a.values || []).filter(Boolean).join(' · '), where: String(a.target || a.sheet || '').split('/').pop(), from: subj(a.mail) || 'יומן' }));
    (A.tasks || []).forEach((a, i) => out.push({ key: 't' + i, kind: 'task', mail: a.mail || null, what: a.title, where: '', from: subj(a.mail) }));
    (A.dos || []).forEach((a, i) => out.push({ key: 'd' + i, kind: 'do', mail: a.mail || null, what: a.what || a.cmd, where: '', from: subj(a.mail) }));
    for (const [id, o] of d.outcomes || []) if (o && o.outcome !== 'done') out.push({ key: 'k' + id, kind: 'skip', mail: +id, what: subj(+id), where: '', from: clip(o.detail || '', 160) });
    return out;
  }
  // the owner's review of a waiting TRIAL on the page: lines he marked "does not fit" and his corrections. The corrections become a step (they hold for every run),
  // the trial's mail goes back to the inbox and a new trial runs at once with his review in front of the assistant. Nothing was done, so nothing is undone.
  function revise(actor, routineId, rrId, { marks = {}, text = '' } = {}) {
    const r = row(routineId); const rr = q('SELECT * FROM routine_runs WHERE id=? AND routine_id=?').get(+rrId, r.id);
    if (!rr) throw missing('הריצה לא נמצאה'); if (rr.status !== 'waiting') throw bad('הניסיון כבר לא ממתין');
    const keys = new Set(trialItems(rr).map((x) => x.key));
    const m = Object.fromEntries(Object.entries(marks || {}).filter(([k, v]) => keys.has(k) && ['ok', 'no'].includes(v)));
    const t = clip(String(text || '').trim(), 2000);
    if (!t && !Object.values(m).includes('no')) throw bad('אין תיקונים: לאשר את הניסיון');
    db.transaction(() => {
      q("UPDATE routine_runs SET status='revised', review=?, decided_at=? WHERE id=?").run(JSON.stringify({ marks: m, text: t, items: trialItems(rr) }), now(), rr.id);
      q('DELETE FROM routine_outcomes WHERE routine_run_id=?').run(rr.id); // the trial's decisions are not results: the next trial decides again
      q('UPDATE routine_inbox SET routine_run_id=NULL, tries=0 WHERE routine_id=? AND routine_run_id=?').run(r.id, rr.id);
      q('UPDATE routines SET run_requested_at=? WHERE id=?').run(now(), r.id);
    })();
    closeCards('נשלח לתיקון בדף השגרה', r.id);
    if (t) update(actor, r.id, { steps: [...parse(r.steps, []), { kind: 'do', text: t }] }, { owner: true });
    event(actor, r.id, 'run', 'revise', null, String(rr.id));
    return get(r.id);
  }
  // the owner's last review of a trial (for the next trial's prompt), or null
  const lastReview = (routineId) => { const x = q("SELECT review FROM routine_runs WHERE routine_id=? AND status='revised' AND id > COALESCE((SELECT MAX(id) FROM routine_runs WHERE routine_id=? AND phase='exec'), 0) ORDER BY id DESC LIMIT 1").get(routineId, routineId); return x ? parse(x.review, null) : null; };
  function runs(id, limit = 30) {
    return q('SELECT * FROM routine_runs WHERE routine_id=? ORDER BY id DESC LIMIT ?').all(+id, Math.max(1, Math.min(+limit || 30, 200))).map((x) => ({
      id: x.id, run_id: x.run_id, trigger: x.trigger, phase: x.phase, status: x.status, emails: parse(x.email_ids, []), plan: x.plan, summary: x.summary, error: x.error,
      confirm_id: x.confirm_id, started_at: x.started_at, finished_at: x.finished_at, verify: parse(x.verify, null), outcomes: outcomesOf(x.id),
      ...(x.status === 'waiting' ? { items: trialItems(x) } : {}), review: parse(x.review, null),
    }));
  }
  const ocView = (o) => ({ run: o.routine_run_id, email_id: o.email_id, outcome: o.outcome, detail: o.detail, subject: clip(o.subject || '', 120), jev: o.jev, jev_verdict: o.jev_verdict || null,
    rethink: o.rethink || null, why: o.why || '', first: o.first || null, dispute: o.dispute || null, ruled_at: o.ruled_at || null });
  const OC = 'SELECT o.*, COALESCE(e.original_subject, e.subject) subject FROM routine_outcomes o LEFT JOIN emails e ON e.id=o.email_id';
  const outcomesOf = (rrId) => q(`${OC} WHERE o.routine_run_id=? ORDER BY o.email_id`).all(rrId).map(ocView);
  const disputesOf = (id) => q(`${OC} JOIN routine_runs rr ON rr.id=o.routine_run_id WHERE rr.routine_id=? AND o.dispute='open' ORDER BY o.routine_run_id DESC, o.email_id`).all(+id).map(ocView);
  // the owner's word on a dispute: "alex" keeps the assistant's decision; "jev" reverses it: the mail goes back to the routine with the ruling, and a run starts soon
  function rule(actor, rrId, emailId, who, routineId = null) {
    if (!['alex', 'jev'].includes(who)) throw bad('מי צודק: alex או jev');
    const o = q('SELECT o.*, rr.routine_id FROM routine_outcomes o JOIN routine_runs rr ON rr.id=o.routine_run_id WHERE o.routine_run_id=? AND o.email_id=?').get(+rrId, +emailId);
    if (!o || (routineId && o.routine_id !== routineId)) throw missing('המייל לא נמצא בריצה');
    if (o.dispute !== 'open') throw bad('כבר הוכרע');
    const r = row(o.routine_id);
    db.transaction(() => {
      q('UPDATE routine_outcomes SET dispute=?, ruled_at=? WHERE routine_run_id=? AND email_id=?').run(who, now(), o.routine_run_id, o.email_id);
      if (who === 'jev') {
        q('INSERT INTO routine_inbox (routine_id, email_id, created_at, routine_run_id, tries) VALUES (?,?,?,NULL,1) ON CONFLICT(routine_id, email_id) DO UPDATE SET routine_run_id=NULL').run(r.id, o.email_id, now());
        q('UPDATE routines SET run_requested_at=? WHERE id=?').run(now(), r.id);
      }
    })();
    event(actor, r.id, 'update', 'ruling', null, `${o.email_id}:${who}`);
    return get(r.id);
  }
  // the owner's rulings on this routine: what belongs and what does not (the assistant reads them as precedents; a reversed mail carries its ruling)
  function rulingsOf(id, limit = 12) {
    return q(`${OC} JOIN routine_runs rr ON rr.id=o.routine_run_id WHERE rr.routine_id=? AND o.dispute IN ('alex','jev') ORDER BY o.ruled_at DESC LIMIT ?`).all(+id, limit)
      .map((o) => ({ email_id: o.email_id, subject: clip(o.subject || '', 120), belongs: o.dispute === 'alex' ? o.outcome === 'done' : o.outcome !== 'done', who: o.dispute, ruled_at: o.ruled_at }));
  }
  // the per-mail result of a run; a missing mail goes back to the inbox once (the next run picks it up), then it stays missing and the owner was told
  function setOutcomes(rrId, outcomes, missingIds = []) {
    const rr = q('SELECT routine_id FROM routine_runs WHERE id=?').get(rrId); if (!rr) return { requeued: [] };
    const requeued = [];
    db.transaction(() => {
      const put = q('INSERT OR REPLACE INTO routine_outcomes (routine_run_id, email_id, outcome, detail, at, jev, jev_verdict, rethink, why, first, dispute) VALUES (?,?,?,?,?,?,?,?,?,?,?)');
      for (const [id, o] of outcomes) put.run(rrId, id, o.outcome, o.detail || '', now(), o.jev ?? null, o.jev_verdict || null, o.rethink || null, o.why || null, o.first || null, o.dispute || null);
      for (const id of missingIds) {
        put.run(rrId, id, 'missing', '', now(), null, null, null, null, null, null);
        if (q('UPDATE routine_inbox SET routine_run_id=NULL, tries=tries+1 WHERE routine_id=? AND email_id=? AND tries < 1').run(rr.routine_id, id).changes) requeued.push(id);
      }
    })();
    return { requeued };
  }
  const setVerify = (rrId, v) => q('UPDATE routine_runs SET verify=? WHERE id=?').run(JSON.stringify(v), rrId);
  // THE REPORT on the routine's page (no message is sent: the owner looks when he wants): the last N days of mail, results, failed runs and the second opinion
  function report(id, days = 7) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const rr = q("SELECT status, COUNT(*) n FROM routine_runs WHERE routine_id=? AND started_at>=? GROUP BY status").all(+id, since);
    const oc = q("SELECT o.* FROM routine_outcomes o JOIN routine_runs rr ON rr.id=o.routine_run_id WHERE rr.routine_id=? AND rr.started_at>=? AND rr.status<>'rejected'").all(+id, since);
    const n = (f) => oc.filter(f).length;
    const reasons = {}; for (const o of oc.filter((x) => x.outcome === 'skipped')) { const k = clip(o.detail || '-', 60); reasons[k] = (reasons[k] || 0) + 1; }
    return {
      days, runs: rr.reduce((a, x) => a + x.n, 0), errors: rr.filter((x) => x.status === 'error').reduce((a, x) => a + x.n, 0),
      mails: q('SELECT COUNT(*) n FROM routine_inbox WHERE routine_id=? AND created_at>=?').get(+id, since).n,
      done: n((o) => o.outcome === 'done'), skipped: n((o) => o.outcome === 'skipped'), missing: n((o) => o.outcome === 'missing'),
      reasons: Object.entries(reasons).sort((a, b) => b[1] - a[1]).slice(0, 3),
      jev: { checked: n((o) => o.jev_verdict && o.jev_verdict !== 'none'), agree: n((o) => o.jev_verdict === 'agree'), doubts: n((o) => ['unsure', 'against'].includes(o.jev_verdict)),
        changed: n((o) => o.rethink === 'changed'), kept: n((o) => o.rethink === 'kept'), open: n((o) => o.dispute === 'open'), alex: n((o) => o.dispute === 'alex'), jev: n((o) => o.dispute === 'jev'), none: n((o) => o.jev_verdict === 'none') },
    };
  }
  const list = () => q("SELECT * FROM routines WHERE status<>'archived' ORDER BY CASE status WHEN 'active' THEN 0 WHEN 'paused' THEN 1 ELSE 2 END, id DESC").all().map((r) => view(r, { full: false }));
  const get = (id) => view(row(id));

  function create(actor, b = {}) {
    const t = now();
    const id = Number(q('INSERT INTO routines (title, mode, created_at, updated_at) VALUES (?,?,?,?)').run(String(b.title || '').trim().slice(0, 120), 'first', t, t).lastInsertRowid);
    event(actor, id, 'create', 'title', null, b.title || '');
    return get(id);
  }

  // who may change what: the owner everything; the assistant the spec and its notes (the mode and on / off only when the owner asked in the chat: `owner` true)
  function update(actor, id, b = {}, { owner = false } = {}) {
    const r = row(id); const set = {}; const t = now();
    const str = (k, max) => { if (b[k] === undefined) return; const v = String(b[k] ?? '').trim(); if (v.length > max) throw bad(`ארוך מדי (${k})`); set[k] = v; };
    str('title', 120); str('instructions', 20000); str('outputs', 2000);
    if (b.title !== undefined && !set.title) throw bad('חסר שם');
    if (b.schedule !== undefined) { const s = normSchedule(b.schedule); set.schedule = s ? JSON.stringify(s) : null; }
    if (b.mail_rule !== undefined || b.mail !== undefined) { const m = normRule(b.mail_rule !== undefined ? b.mail_rule : b.mail); set.mail_rule = m ? JSON.stringify(m) : null; }
    if (b.state !== undefined) { const v = String(b.state ?? ''); if (v.length > STATE_MAX) throw bad(`ההערות ארוכות מדי (עד ${STATE_MAX} תווים)`); set.state = v; }
    if (b.mail_since !== undefined) set.mail_since = normSince(b.mail_since);
    if (b.steps !== undefined) { const st = normSteps(b.steps); set.steps = st.length ? JSON.stringify(st) : null; }
    if (b.mode !== undefined) { if (!owner) throw bad('את מצב העבודה בוחר הבעלים'); if (!MODES.includes(b.mode)) throw bad('מצב: auto, first או ask'); set.mode = b.mode; }
    if (!Object.keys(set).length && b.status === undefined) throw bad('אין מה לשנות');
    db.transaction(() => {
      for (const [k, v] of Object.entries(set)) {
        q(`UPDATE routines SET ${k}=?, updated_at=? WHERE id=?`).run(v, t, r.id);
        if (k !== 'state') event(actor, r.id, 'update', k, clip(r[k], 300), clip(v, 300));
      }
      if (set.schedule !== undefined && r.status === 'active') q('UPDATE routines SET next_run_at=? WHERE id=?').run(iso(nextRun(set.schedule ? JSON.parse(set.schedule) : null)), r.id);
      if ((set.mail_since !== undefined || set.mail_rule !== undefined) && r.status === 'active') backfill(r.id);
    })();
    if (b.status !== undefined) setStatus(actor, r.id, b.status, { owner });
    return get(r.id);
  }
  // before its first run, the routine waits for the answers: the setup chat's last word is the assistant's question
  function openQuestions(r) {
    if (r.last_run_at) return false;
    try { const m = q("SELECT author, text FROM chat_messages WHERE scope='entity' AND scope_ref=? AND deleted_at IS NULL AND confirm_id IS NULL ORDER BY id DESC LIMIT 1").get(`routine:${r.id}`); return !!(m && m.author === 'claude' && /[?？]/.test(m.text || '')); } catch { return false; }
  }
  const ASKED = 'אלכס מחכה לתשובות שלך בצ׳אט של השגרה';
  function setStatus(actor, id, status, { owner = false } = {}) {
    if (!owner) throw bad('הפעלה והשהיה רק לפי בקשת הבעלים');
    const r = row(id); const t = now();
    if (!['active', 'paused'].includes(status)) throw bad('סטטוס: active או paused');
    if (status === r.status) return get(id);
    if (status === 'active') {
      if (!hasSpec(r)) throw bad('קודם צריך שלבים: מה השגרה עושה');
      if (!hasWhen(r)) throw bad('קודם לקבוע מתי השגרה רצה');
      if (openQuestions(r)) throw bad(ASKED);
      const cursor = r.mail_cursor ?? q('SELECT COALESCE(MAX(id),0) m FROM emails').get().m; // new mail from now on; older mail only from mail_since (backfill)
      db.transaction(() => {
        q('UPDATE routines SET status=?, next_run_at=?, mail_cursor=?, mail_start=COALESCE(mail_start, ?), activated_at=COALESCE(activated_at, ?), updated_at=? WHERE id=?').run('active', iso(nextRun(parse(r.schedule, null))), cursor, cursor, t, t, r.id);
        backfill(r.id);
        if (!r.approved_runs) q('UPDATE routines SET run_requested_at=? WHERE id=?').run(t, r.id); // the trial starts right away
      })();
    } else q('UPDATE routines SET status=?, updated_at=? WHERE id=?').run('paused', t, r.id);
    event(actor, r.id, 'update', 'status', r.status, status);
    return get(id);
  }
  function requestRun(actor, id) {
    const r = row(id);
    if (!hasSpec(r)) throw bad('קודם צריך שלבים: מה השגרה עושה');
    if (openQuestions(r)) throw bad(ASKED);
    if (q("SELECT 1 FROM routine_runs WHERE routine_id=? AND status IN ('running','approved')").get(r.id)) throw bad('השגרה כבר רצה');
    q('UPDATE routines SET run_requested_at=? WHERE id=?').run(now(), r.id);
    event(actor, r.id, 'run', null, null, 'manual');
    return get(id);
  }
  // THE OWNER'S STEPS, READ BY THE ASSISTANT: when he wrote or changed them on the page (and a minute passed with no edits), the assistant reads them, writes in the
  // routine's own chat what he understood, and the code fills from that the mail words, the old-mail date and (when none is set) the schedule. Words the owner
  // set or changed himself are never replaced; the ones the assistant filled follow the steps. The owner corrects him in the same chat.
  const stepsKey = (r) => require('crypto').createHash('sha1').update(String(r.steps || '')).digest('hex').slice(0, 16);
  function stepsReadDue(at = Date.now()) {
    return q("SELECT * FROM routines WHERE status IN ('draft','active','paused') AND steps IS NOT NULL").all()
      .filter((r) => r.rule_from_steps !== stepsKey(r) && at - Date.parse(r.updated_at) >= 60000);
  }
  function setStepsRead(id, { summary = '', words = [], since = null, schedule = null } = {}, key = null) {
    const r = row(id); const k = key || stepsKey(r);
    q('UPDATE routines SET rule_from_steps=? WHERE id=?').run(k, r.id);
    if (k !== stepsKey(r)) return get(id); // he changed the steps meanwhile: read again
    const b = {};
    const w = [...new Set(words.map((x) => String(x).trim()).filter((x) => x.length >= 2))].slice(0, 30);
    if (!r.mail_rule || r.mail_rule === r.rule_auto) b.mail_rule = w.length ? { words: w } : null;
    if (since && !r.mail_since) { try { b.mail_since = normSince(since); } catch { /* a bad or future date: no old mail */ } }
    if (schedule && !r.schedule) { try { if (normSchedule(schedule)) b.schedule = schedule; } catch { /* not a schedule */ } }
    if (b.mail_rule === null && !r.mail_rule) delete b.mail_rule;
    if (Object.keys(b).length) update(store.assistantId(), r.id, b);
    if (b.mail_rule !== undefined) q('UPDATE routines SET rule_auto=mail_rule WHERE id=?').run(r.id);
    // what he understood, in the routine's chat (never the main chat, never Telegram); a question mark would hold the routine back (openQuestions): it is a summary
    const text = String(summary || '').replace(/[?？]/g, '.').trim().slice(0, 3000);
    if (text) q('UPDATE routines SET understood=?, understood_at=? WHERE id=?').run(text, now(), r.id);
    if (text) q("INSERT INTO chat_messages (author, channel, text, file_ids, task_ids, created_at, tg_sent, scope, scope_ref) VALUES ('claude','web',?,'[]','[]',?,1,'entity',?)").run(text, now(), `routine:${r.id}`);
    return get(id);
  }
  // A RUN CUT OFF BY A RESTART (a deploy, a crash): it would stay "running" and hold the routine forever. At the runner's start it becomes an error and its mail
  // goes back to the inbox (not counted as a try: the run never answered).
  function interrupted() {
    const rows = q("SELECT id, routine_id FROM routine_runs WHERE status='running'").all();
    for (const rr of rows) db.transaction(() => {
      q("UPDATE routine_runs SET status='error', error=?, finished_at=? WHERE id=?").run('הופסקה: השרת הופעל מחדש באמצע הריצה. המיילים חזרו לתור', now(), rr.id);
      q('UPDATE routine_inbox SET routine_run_id=NULL WHERE routine_id=? AND routine_run_id=?').run(rr.routine_id, rr.id);
      q("UPDATE routines SET last_status='error', last_summary=? WHERE id=?").run('הופסקה: השרת הופעל מחדש', rr.routine_id);
    })();
    return rows.length;
  }
  // DO IT AGAIN: the owner's (or, on his word, Alex's) "run the mail again": every mail the routine already went through goes back to its inbox
  function redo(actor, id, { run = null } = {}) {
    const r = row(id);
    if (q("SELECT 1 FROM routine_runs WHERE routine_id=? AND status IN ('running','approved')").get(r.id)) throw bad('השגרה כבר רצה');
    const n = run ? q('UPDATE routine_inbox SET routine_run_id=NULL, tries=0 WHERE routine_id=? AND routine_run_id=?').run(r.id, run).changes
      : q('UPDATE routine_inbox SET routine_run_id=NULL, tries=0 WHERE routine_id=? AND routine_run_id IS NOT NULL').run(r.id).changes;
    const added = run ? 0 : backfill(r.id); // and the old mail the rule matches now
    event(actor, r.id, 'run', 'redo', null, String(n + added));
    return { ...get(r.id), requeued: n, added };
  }
  // to the recycle bin (lib/trash.js keeps the row; the runs and the conversation stay for the record)
  function archive(actor, id) {
    const r = row(id);
    q("UPDATE routines SET status='archived', updated_at=? WHERE id=?").run(now(), r.id);
    q("UPDATE routine_runs SET status='rejected', finished_at=COALESCE(finished_at, ?) WHERE routine_id=? AND status IN ('waiting','approved')").run(now(), r.id);
    closeCards('השגרה נמחקה', r.id);
    event(actor, r.id, 'delete', 'title', r.title, null);
    return { id: r.id, archived: true };
  }
  function restore(actor, id) {
    const r = q("SELECT * FROM routines WHERE id=? AND status='archived'").get(+id); if (!r) throw missing('השגרה לא נמצאה');
    q("UPDATE routines SET status='paused', updated_at=? WHERE id=?").run(now(), r.id);
    event(actor, r.id, 'restore', 'title', null, r.title);
    return get(r.id);
  }

  // OLD MAIL into the inbox (code, not the assistant's search): every mail up to the activation cursor dated from mail_since on that matches the rule, so it gets the
  // same per-mail report, second opinion and checks as new mail (40 per run). The Outlook ARCHIVE (emails.archived) is old mail too: it is taken (the owner's "three years back"). A later date (or none) takes the old mail that is still waiting back out.
  function backfill(id) {
    const r = row(id); const start = r.mail_start ?? r.mail_cursor; if (start == null) return 0;
    const DATE = 'COALESCE(e.forwarded_date, e.received_at)'; const from = r.mail_since ? sinceIso(r.mail_since) : null;
    const drop = from ? `AND ${DATE} < ?` : '';
    q(`DELETE FROM routine_inbox WHERE routine_id=? AND routine_run_id IS NULL AND email_id IN (SELECT e.id FROM emails e WHERE e.id <= ? ${drop})`).run(...[r.id, start, ...(from ? [from] : [])]);
    const rule = parse(r.mail_rule, null); if (!rule || !r.mail_since) return 0;
    let added = 0; const t = now();
    for (const e of q(`SELECT e.id, e.subject, e.original_subject, e.body_text, e.from_addr, e.forwarded_from, e.project_id, e.direction, e.archived, e.dup_of FROM emails e WHERE e.id <= ? AND ${DATE} >= ? AND e.dup_of IS NULL ORDER BY e.id`).all(start, from)) {
      const att = q('SELECT original_name FROM files WHERE email_id=?').all(e.id).map((f) => f.original_name || '');
      if (mailMatches(rule, e, att)) added += q('INSERT OR IGNORE INTO routine_inbox (routine_id, email_id, created_at) VALUES (?,?,?)').run(r.id, e.id, t).changes;
    }
    return added;
  }

  // ---- the runner's side
  // new mail since each active routine's cursor that matches its rule goes to its inbox
  function scanMail() {
    let added = 0;
    for (const r of q("SELECT id, mail_rule, mail_cursor FROM routines WHERE status='active' AND mail_rule IS NOT NULL").all()) {
      const rule = parse(r.mail_rule, null); if (!rule) continue;
      const mails = q('SELECT id, subject, original_subject, body_text, from_addr, forwarded_from, project_id, direction, archived, dup_of FROM emails WHERE id > ? ORDER BY id LIMIT 500').all(r.mail_cursor || 0);
      if (!mails.length) continue;
      db.transaction(() => {
        for (const e of mails) {
          if (e.archived || e.dup_of) continue;
          const att = q('SELECT original_name FROM files WHERE email_id=?').all(e.id).map((f) => f.original_name || '');
          if (mailMatches(rule, e, att)) added += q('INSERT OR IGNORE INTO routine_inbox (routine_id, email_id, created_at) VALUES (?,?,?)').run(r.id, e.id, now()).changes;
        }
        q('UPDATE routines SET mail_cursor=? WHERE id=?').run(mails[mails.length - 1].id, r.id);
      })();
    }
    return added;
  }
  // a plan card whose run no longer waits (the routine was deleted, the run was closed) cannot be answered: it shows why instead of its buttons
  function closeCards(why = 'התוכנית כבר לא בתוקף', routineId = null) {
    return q(`UPDATE confirmations SET status='failed', decided_at=?, result=? WHERE kind='routine_plan' AND status='open' AND target_id NOT IN (SELECT id FROM routine_runs WHERE status='waiting')${routineId ? ' AND target_id IN (SELECT id FROM routine_runs WHERE routine_id=?)' : ''}`).run(now(), JSON.stringify({ error: why }), ...(routineId ? [routineId] : [])).changes;
  }
  // what should run now, most urgent first: an approved plan, "run now", a schedule, collected mail
  function due(at = Date.now()) {
    const out = [];
    closeCards();
    // a plan the owner answered: yes -> execute, no -> rejected
    for (const w of q("SELECT rr.*, c.status AS cstatus FROM routine_runs rr LEFT JOIN confirmations c ON c.id=rr.confirm_id WHERE rr.status='waiting'").all()) {
      if (w.cstatus === 'no') q("UPDATE routine_runs SET status='rejected', decided_at=? WHERE id=?").run(now(), w.id);
    }
    for (const a of q("SELECT * FROM routine_runs WHERE status='approved' ORDER BY id").all()) {
      const r = q("SELECT * FROM routines WHERE id=? AND status IN ('active','paused','draft')").get(a.routine_id);
      if (r) out.push({ routine: r, trigger: a.trigger, phase: 'exec', approved: a, emails: parse(a.email_ids, []) });
    }
    const busy = (id) => !!q("SELECT 1 FROM routine_runs WHERE routine_id=? AND status IN ('running','waiting','approved')").get(id);
    for (const r of q("SELECT * FROM routines WHERE status IN ('active','paused','draft') AND run_requested_at IS NOT NULL").all()) {
      if (busy(r.id)) { q('UPDATE routines SET run_requested_at=NULL WHERE id=?').run(r.id); continue; }
      out.push({ routine: r, trigger: 'manual', emails: inboxOf(r.id) });
    }
    for (const r of q("SELECT * FROM routines WHERE status='active' AND next_run_at IS NOT NULL AND next_run_at <= ?").all(iso(at))) {
      if (out.some((x) => x.routine.id === r.id)) continue;
      const late = at - Date.parse(r.next_run_at) > LATE_MS;
      const waiting = busy(r.id);
      if (late || waiting) { // missed while the server was down, or the last plan still waits for the owner: this one is skipped
        q('UPDATE routines SET next_run_at=? WHERE id=?').run(iso(nextRun(parse(r.schedule, null), at)), r.id);
        record(r.id, { trigger: 'schedule', phase: 'run', status: 'skipped', summary: late ? 'דולגה: השרת לא פעל בזמן' : 'דולגה: הריצה הקודמת עוד מחכה לאישור' });
        continue;
      }
      out.push({ routine: r, trigger: 'schedule', emails: inboxOf(r.id) });
    }
    for (const r of q("SELECT * FROM routines WHERE status='active' AND mail_rule IS NOT NULL").all()) {
      if (out.some((x) => x.routine.id === r.id) || busy(r.id)) continue;
      const box = q('SELECT MIN(created_at) first, MAX(created_at) last, COUNT(*) n, SUM(CASE WHEN email_id <= ? THEN 1 ELSE 0 END) old FROM routine_inbox WHERE routine_id=? AND routine_run_id IS NULL').get(r.mail_start ?? -1, r.id);
      if (!box.n) continue;
      if (box.old || at - Date.parse(box.last) >= MAIL_QUIET_MS || at - Date.parse(box.first) >= MAIL_MAX_WAIT_MS) out.push({ routine: r, trigger: 'mail', emails: inboxOf(r.id) });
    }
    return out;
  }
  const inboxOf = (id) => q('SELECT email_id FROM routine_inbox WHERE routine_id=? AND routine_run_id IS NULL ORDER BY email_id LIMIT 40').all(id).map((x) => x.email_id);
  function record(routineId, { trigger, phase, status, summary = null, emails = [], runId = null, parentId = null }) {
    return Number(q('INSERT INTO routine_runs (routine_id, run_id, trigger, phase, status, email_ids, summary, parent_id, started_at, finished_at) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(routineId, runId, trigger, phase, status, JSON.stringify(emails), summary, parentId, now(), status === 'running' ? null : now()).lastInsertRowid);
  }
  // which phase a run of this routine is: plan (waits for the owner) or the work itself
  const phaseFor = (r, item) => (item.phase === 'exec' ? 'exec' : r.mode === 'ask' || !r.approved_runs ? 'plan' : 'run');
  // the first run of every routine is a TRIAL: a short batch, the owner marks each line (fits / does not) and writes corrections; nothing is done before his OK
  const isTrial = (r) => !r.approved_runs;
  // a run starts: the schedule moves on, "run now" is consumed, the mail it covers leaves the inbox
  function begin(item, runId) {
    const r = item.routine; const phase = phaseFor(r, item);
    let id;
    db.transaction(() => {
      if (item.trigger === 'schedule') q('UPDATE routines SET next_run_at=? WHERE id=?').run(iso(nextRun(parse(r.schedule, null), Math.max(Date.now(), Date.parse(r.next_run_at) || 0))), r.id); // never the same slot again
      if (item.trigger === 'manual') q('UPDATE routines SET run_requested_at=NULL WHERE id=?').run(r.id);
      if (item.approved) { q("UPDATE routine_runs SET status='done', decided_at=COALESCE(decided_at, ?) WHERE id=?").run(now(), item.approved.id); }
      id = record(r.id, { trigger: item.trigger, phase, status: 'running', emails: item.emails, runId, parentId: item.approved ? item.approved.id : null });
      for (const e of item.emails) q('UPDATE routine_inbox SET routine_run_id=? WHERE routine_id=? AND email_id=? AND routine_run_id IS NULL').run(id, r.id, e);
      q('UPDATE routines SET last_run_at=? WHERE id=?').run(now(), r.id);
    })();
    return { id, phase };
  }
  function finish(rrId, { status, summary = null, plan = null, error = null, confirmId = null, decisions = null }) {
    const rr = q('SELECT * FROM routine_runs WHERE id=?').get(rrId); if (!rr) return;
    q('UPDATE routine_runs SET status=?, summary=?, plan=?, error=?, confirm_id=?, finished_at=?, decisions=COALESCE(?, decisions) WHERE id=?').run(status, summary, plan, error, confirmId, now(), decisions ? JSON.stringify(decisions) : null, rrId);
    q('UPDATE routines SET last_status=?, last_summary=?, updated_at=? WHERE id=?').run(status, clip(summary || error || '', 400), now(), rr.routine_id);
    // "first run with me": after the first approved run worked, the routine works on its own
    if (rr.phase === 'exec' && status === 'ok') {
      const r = q('SELECT mode, approved_runs FROM routines WHERE id=?').get(rr.routine_id);
      q('UPDATE routines SET approved_runs=approved_runs+1 WHERE id=?').run(rr.routine_id);
      if (r && r.mode === 'first') { q("UPDATE routines SET mode='auto' WHERE id=?").run(rr.routine_id); event(store.assistantId(), rr.routine_id, 'update', 'mode', 'first', 'auto'); }
    }
  }
  // the owner's "yes" to a plan (from the confirmation card): the runner executes it next
  function approvePlan(rrId) {
    const rr = q('SELECT * FROM routine_runs WHERE id=?').get(+rrId); if (!rr) throw missing('הריצה לא נמצאה');
    if (rr.status !== 'waiting') throw bad('התוכנית כבר לא ממתינה');
    q("UPDATE routine_runs SET status='approved', decided_at=? WHERE id=?").run(now(), rr.id);
    return { approved: true, routine_id: rr.routine_id };
  }
  // THE CODE CHECKS THE DECISIONS before it carries them out: a file is the mail's own, its folder fits the save step, the sheet is the step's sheet;
  // a file already in that folder is not saved again. What does not pass is dropped, with its reason.
  const sameSheet = (a, b) => { const n = (x) => String(x || '').trim().replace(/\.(xlsx|gsheet)$/i, ''); const A = n(a), B = n(b); return !!A && !!B && (A === B || A.split('/').pop() === B.split('/').pop()); };
  // a folder spelled another way ("זיכרון יעקב 7" for "זכרון יעקב 7 תל אביב"): the folder this routine already saves to (the most used one)
  const foldDir = (x) => String(x || '').replace(/[יו"'״׳]/g, '').replace(/\s+/g, ' ').replace(/\s*\/\s*/g, '/').trim();
  function knownDir(routineId, dir) {
    let used = [];
    try { used = q("SELECT json_extract(j.args,'$.dir') dir, COUNT(*) n FROM drive_jobs j JOIN routine_runs rr ON json_extract(j.origin,'$.run_id')=rr.run_id WHERE rr.routine_id=? AND j.kind='save' AND j.status='done' GROUP BY 1 ORDER BY n DESC").all(routineId); } catch { return dir; }
    const f = foldDir(dir); const hit = used.find((u) => u.dir && (foldDir(u.dir) === f || foldDir(u.dir).startsWith(f + ' ')));
    return hit ? hit.dir : dir;
  }
  function checkActions(r, p) {
    const steps = parse(r.steps, []); const problems = [];
    const saveSteps = steps.filter((x) => x.folder); const fits = saveSteps.map((x) => folderRe(x.folder));
    const sheetSteps = steps.filter((x) => x.sheet);
    const ok = { saves: [], sheets: [], tasks: [] };
    for (const a of p.saves) {
      const f = q('SELECT id, email_id, original_name, drive_path FROM files WHERE id=?').get(a.file);
      const nm = a.name || (f && f.original_name) || `קובץ ${a.file}`;
      if (!f) { problems.push(`${nm}: הקובץ לא נמצא`); continue; }
      if (a.mail && f.email_id && f.email_id !== a.mail) { problems.push(`${nm}: הקובץ לא שייך למייל`); continue; }
      if (!a.dir) { problems.push(`${nm}: חסרה תיקייה`); continue; }
      a.dir = knownDir(r.id, a.dir);
      if (fits.length && !fits.some((re) => re.test(a.dir))) { problems.push(`${nm}: התיקייה ${a.dir} לא מתאימה ל-${saveSteps.map((x) => x.folder).join(' / ')}`); continue; }
      if (f.drive_path && f.drive_path.startsWith(a.dir + '/')) continue; // already there
      if (ok.saves.some((x) => x.file === a.file)) continue;
      ok.saves.push(a);
    }
    for (const a of p.sheets) {
      const st = sheetSteps.find((x) => sameSheet(x.sheet, a.sheet));
      if (sheetSteps.length && !st) { problems.push(`גיליון ${a.sheet || '?'}: לא הגיליון של השגרה`); continue; }
      if (!a.values.some((v) => v)) { problems.push(`גיליון ${a.sheet}: שורה ריקה`); continue; }
      ok.sheets.push({ ...a, target: st ? st.sheet : a.sheet });
    }
    for (const t of p.tasks) if (t.title) ok.tasks.push(t);
    ok.dos = [];
    for (const d of p.dos || []) { const c = doCheck(d.cmd); if (c.error) { problems.push(`${d.what || d.cmd}: ${c.error}`); continue; } ok.dos.push({ ...d, argv: c.argv }); }
    return { actions: ok, problems };
  }
  const planOf = (rrId) => q('SELECT rr.*, r.title FROM routine_runs rr JOIN routines r ON r.id=rr.routine_id WHERE rr.id=?').get(+rrId) || null;

  return { list, get, row, create, update, setStatus, requestRun, stepsReadDue, setStepsRead, stepsKey, interrupted, redo, archive, restore, runs, scanMail, due, begin, finish, approvePlan, planOf, phaseFor, isTrial, revise, lastReview, trialItems, TRIAL_N, checkActions, view, setOutcomes, setVerify, outcomesOf, report, rule, rulingsOf, disputesOf };
}

module.exports = { createRoutines, ensureTables, parseReport, parsePlan, planCard, normSteps, folderRe, STEP_KINDS, STEP_HE, DO_ALLOWED, splitArgs, doCheck, normSince, normSchedule, nextRun, scheduleHe, normRule, mailMatches, ruleHe, zoned, local, MODES, MODE_HE };
