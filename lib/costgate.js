'use strict';
// THE COST GATE (docs/COST-GATE.md): before bulk work spends the owner's subscription limits, the OWNER chooses: everything, only a recent part, or "from now on"
// (nothing old; zero cost). The rule is enforced in code: the functions that start bulk work refuse to run above the threshold without a recorded choice.
//
//   estimate(job, units)     -> { runs, usd, minutes, days_equiv, basis }   (basis: 'history' | 'defaults' | 'free')
//   exceeds(est)             -> true when the work is above the threshold (runs OR dollars); below both it runs without asking
//   ask({kind, ...})         -> ONE owner choice card (the existing confirmation card, lib/confirm.js; Telegram sends it with one button per option)
//   decide(holdId, key, who) -> OWNER ONLY (the assistant's token and any other actor are refused); records the choice and starts exactly that amount of work
//   tick()                   -> the 7-day timeout (the cheapest option) and the work of decided holds (the runner calls it every few seconds)
//
// A hold is a row of `bulk_holds`. The work of a decided hold is a handler registered per kind (`register`): the ones that only touch the database (a held import, a mail
// backlog) run right where the owner answered, the ones that call the assistant (style analysis, backfills) run in the runner process, which claims the hold first.
const { now } = require('./db');
const { HttpError, bad } = require('./store');

const DAY = 86400000;
const EXPIRE_DAYS = 7;
const DEFAULT_THRESHOLDS = { runs: 15, usd: 1.5, burst: 30 };
const DEFAULT_DAILY_USD = 4; // the owner's usual day when there is not enough history (a new installation)
// what one run costs when the history has fewer than 5 samples: by model class (measured on a real installation: sonnet about $0.2 and 15 s of work per run, haiku about half a cent)
const PER_RUN = { haiku: { usd: 0.006, min: 0.12 }, sonnet: { usd: 0.23, min: 0.3 }, opus: { usd: 1.1, min: 0.6 }, other: { usd: 0.25, min: 0.3 } };
// the jobs the gate knows. `jobs`: the run_usage jobs that make the cost of one unit; `runs`: assistant runs per unit when there is no history; `model_job`: whose model decides the defaults
const JOBS = {
  import: { he: 'ייבוא מיילים', unit: 'שרשורים', jobs: ['import', 'import_lite', 'import_fyi', 'gate', 'triage', 'closure'], model_job: 'import', runs: 1.5, fromImports: true },
  batch: { he: 'מיילים שהועברו', unit: 'מיילים', jobs: ['batch', 'gate', 'closure'], model_job: 'batch', runs: 0.4 },
  style: { he: 'ניתוח סגנון כתיבה', unit: 'יעדים', jobs: ['style'], model_job: 'style', runs: 1 },
  profile: { he: 'דרכון פרויקטים', unit: 'פרויקטים', jobs: ['profile'], model_job: 'profile', runs: 1.2 },
  facts: { he: 'חילוץ עובדות ממיילים', unit: 'מיילים', jobs: ['facts'], model_job: 'facts', runs: 0.1 },
  files: { he: 'קריאת קבצים', unit: 'קבצים', jobs: ['facts'], model_job: 'facts', runs: 2 },
  reingest: { he: 'תיקון מיילים משובשים', unit: 'מיילים', jobs: ['facts'], model_job: 'facts', runs: 1 },
  // one cheap call reads 10 signature blocks (lib/signatures.js). Before it has history of its own it is priced like the other cheap calls (triage, audit, style), never below them.
  signature: { he: 'תפקיד וחברה מחתימות מייל', unit: 'חתימות', jobs: ['signature'], model_job: 'signature', runs: 0.1, fallbackJobs: ['triage', 'audit', 'style', 'import_fyi'] },
};
const FREE = { runs: 0, usd: 0, minutes: 0, days_equiv: 0, basis: 'free' };
const median = (a) => { if (!a.length) return 0; const s = [...a].sort((x, y) => x - y); const m = s.length >> 1; return s.length % 2 ? s[m] : (s[m - 1] + s[m]) / 2; };
const mean = (a) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
const r2 = (n) => Math.round(n * 100) / 100;

// ---- the words (Hebrew, short)
function daysText(d) {
  const n = Math.round(d);
  if (n <= 0) return 'פחות מיום שימוש';
  if (n === 1) return 'כיום שימוש';
  if (n === 2) return 'כיומיים של שימוש';
  return `כ-${n} ימי שימוש`;
}
const usdText = (u) => (u < 0.1 ? '$' + (Math.round(u * 100) / 100).toFixed(2) : u < 10 ? '$' + u.toFixed(1) : '$' + Math.round(u));
function estText(e) {
  if (!e || e.basis === 'free' || (!e.runs && !e.usd)) return 'ללא עלות';
  return `≈ ${e.runs} ריצות, ≈ ${usdText(e.usd)}, ${daysText(e.days_equiv)}`;
}
const shortText = (e) => (!e || e.basis === 'free' || (!e.runs && !e.usd) ? 'ללא עלות' : `≈${e.runs} ריצות · ${usdText(e.usd)}`);

function createCostGate({ db, store, chat = null, confirm = null, importer = null, log = () => {} }) {
  const q = (s) => db.prepare(s);
  const getSet = (k) => q('SELECT value FROM settings WHERE key=?').get(k)?.value ?? null;
  const setSet = (k, v) => q('INSERT INTO settings (key,value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value').run(k, String(v));
  const handlers = new Map();

  // ---- thresholds (Settings): work below BOTH runs without asking
  function thresholds() {
    const num = (k, d) => { const v = +getSet(k); return Number.isFinite(v) && v > 0 ? v : d; };
    return { runs: num('bulk_confirm_runs', DEFAULT_THRESHOLDS.runs), usd: num('bulk_confirm_usd', DEFAULT_THRESHOLDS.usd), burst: num('bulk_burst_mails', DEFAULT_THRESHOLDS.burst) };
  }
  function setThresholds(b) {
    for (const [key, label] of [['bulk_confirm_runs', 'מספר ההרצות'], ['bulk_confirm_usd', 'העלות'], ['bulk_burst_mails', 'גודל הקבוצה']]) {
      if (b[key] === undefined) continue;
      const v = +b[key];
      if (!Number.isFinite(v) || v < 1 || v > 100000) throw bad(`${label}: הסף חייב להיות מספר חיובי`);
      setSet(key, v);
    }
    return thresholds();
  }
  const exceeds = (est) => !!est && (est.runs > thresholds().runs || est.usd > thresholds().usd);

  // ---- estimates
  function modelClass(modelJob) {
    try {
      const adapter = require('./agents').configured(db).name;
      const m = require('./agents/models').resolve({ adapter, job: modelJob, db, config: require('./config').get(), env: {} });
      const s = String(m.model || '').toLowerCase();
      if (/haiku/.test(s)) return 'haiku'; if (/opus/.test(s)) return 'opus'; if (/sonnet/.test(s)) return 'sonnet';
      return adapter === 'claude-code' ? 'sonnet' : 'other';
    } catch { return 'sonnet'; }
  }
  // the owner's usual day: the median of the days he used the assistant in the last 14 days (days with no use are not "usual")
  function dailyUsd() {
    const from = new Date(Date.now() - 14 * DAY).toISOString();
    const per = new Map();
    for (const r of q('SELECT substr(at,1,10) d, cost_usd c FROM run_usage WHERE at >= ? AND cost_usd IS NOT NULL').all(from)) per.set(r.d, (per.get(r.d) || 0) + r.c);
    const days = [...per.values()].filter((x) => x > 0.05);
    return days.length >= 3 ? { usd: Math.max(0.5, median(days)), basis: 'history' } : { usd: DEFAULT_DAILY_USD, basis: 'defaults' };
  }
  // what one run of a job costs: the median of the last 30 days (at least 5 samples), else the defaults of its model class
  function perRun(job) {
    const spec = JOBS[job]; if (!spec) throw bad(`עבודה לא מוכרת: ${job}`);
    const from = new Date(Date.now() - 30 * DAY).toISOString();
    const rowsOf = (jobs) => q(`SELECT cost_usd c, duration_ms d FROM run_usage WHERE at >= ? AND job IN (${jobs.map(() => '?').join(',')}) AND cost_usd IS NOT NULL AND error IS NULL`).all(from, ...jobs);
    let rows = rowsOf(spec.jobs);
    if (rows.length < 5 && spec.fallbackJobs) rows = rowsOf(spec.fallbackJobs); // a new job: what the runs of the same model class really cost
    const cls = modelClass(spec.model_job); const def = PER_RUN[cls] || PER_RUN.sonnet;
    let usd = def.usd, min = def.min, basis = 'defaults', samples = rows.length;
    if (rows.length >= 5) {
      const agg = spec.jobs.length === 1 ? median : mean; // a family of jobs (import + its gate + triage) is a mix: its mean is the honest number
      usd = agg(rows.map((r) => r.c)); const dur = rows.map((r) => r.d || 0).filter(Boolean); if (dur.length) min = agg(dur) / 60000; basis = 'history';
    }
    let perUnit = spec.runs;
    if (spec.fromImports) { // runs per thread from the finished imports of the last 30 days (their runs are tagged with the import)
      const imps = q("SELECT id, stats FROM imports WHERE created_at >= ? AND status='done'").all(from).map((i) => ({ id: i.id, t: +(JSON.parse(i.stats || '{}').threads || 0) })).filter((i) => i.t > 0);
      const threads = imps.reduce((a, i) => a + i.t, 0);
      if (imps.length >= 5 && threads >= 20) { const n = q(`SELECT COUNT(*) n FROM run_usage WHERE import_id IN (${imps.map((i) => i.id).join(',')})`).get().n; if (n) perUnit = n / threads; }
    }
    return { job, he: spec.he, unit: spec.unit, usd: usd, minutes: min, per_unit_runs: perUnit, basis, samples, model_class: cls };
  }
  function estimate(job, units) {
    const n = Math.max(0, +units || 0);
    if (!n) return { ...FREE, units: 0, job };
    const p = perRun(job); const runs = Math.max(1, Math.ceil(n * p.per_unit_runs));
    const usd = runs * p.usd; const d = dailyUsd();
    return { job, units: n, runs, usd: r2(usd), minutes: Math.max(1, Math.round(runs * p.minutes)), days_equiv: Math.round((usd / d.usd) * 10) / 10, basis: p.basis };
  }
  const jobTable = () => Object.keys(JOBS).map((j) => perRun(j)).map((p) => ({ job: p.job, label: p.he, unit: p.unit, per_run_usd: r2(p.usd), per_run_minutes: Math.round(p.minutes * 10) / 10, runs_per_unit: Math.round(p.per_unit_runs * 100) / 100, basis: p.basis, samples: p.samples }));

  // ---- holds
  const parse = (s, d) => { try { return JSON.parse(s); } catch { return d; } };
  const get = (id) => { const h = q('SELECT * FROM bulk_holds WHERE id=?').get(id); if (!h) throw new HttpError(404, 'השאלה לא נמצאה'); return h; };
  const viewOf = (h) => {
    const opts = parse(h.options, []);
    return { id: h.id, kind: h.kind, title: h.title, text: h.text, state: h.state, choice: h.choice, choice_label: (opts.find((o) => o.key === h.choice) || {}).name || (opts.find((o) => o.key === h.choice) || {}).label || null, decided_by: h.decided_by,
      created_at: h.created_at, decided_at: h.decided_at, expires_at: h.expires_at, confirm_id: h.confirm_id, basis: h.basis, options: opts.map((o) => ({ key: o.key, label: o.label, name: o.name || o.label, est_text: o.est_text || '', short: o.short, est: o.est, cheapest: !!o.cheapest, recommended: !!o.recommended })) };
  };
  const view = (id) => viewOf(get(id));
  const open = () => q("SELECT * FROM bulk_holds WHERE state='open' ORDER BY id").all().map(viewOf);
  const recent = (n = 10) => q("SELECT * FROM bulk_holds WHERE state<>'open' ORDER BY id DESC LIMIT ?").all(n).map(viewOf);
  const openOf = (dedupe) => (dedupe ? q("SELECT * FROM bulk_holds WHERE state='open' AND dedupe=?").get(dedupe) : null);
  const logEvt = (actor, id, action, field, oldV, newV, meta) => { try { const eid = store.logEvent(actor, 'costgate', id, action, field, oldV, newV, meta); q('UPDATE events SET processed_at=COALESCE(processed_at, ?) WHERE id=?').run(now(), eid); } catch { /* the log is best effort */ } };

  // options: [{ key, label, est, cheapest?, recommended? }]. `cheapest` marks what the 7-day timeout chooses (the free one).
  function ask({ kind, title = 'לפני שאני מתחיל: זה ייקח הרבה עבודה', text, options, payload = {}, dedupe = null, expireDays = EXPIRE_DAYS }) {
    if (!options || !options.length) throw bad('חסרות אפשרויות');
    const existing = openOf(dedupe); if (existing) return { ...viewOf(existing), existing: true }; // one card per hold, never repeated
    const opts = options.map((o) => ({ key: o.key, name: o.label, est_text: estText(o.est), label: `${o.label} (${estText(o.est)})`, short: `${o.short || o.label} · ${shortText(o.est)}`, est: o.est, cheapest: !!o.cheapest, recommended: !!o.recommended }));
    if (!opts.some((o) => o.cheapest)) { const free = opts.find((o) => !o.est || o.est.basis === 'free') || opts[opts.length - 1]; free.cheapest = true; }
    const worst = options.find((o) => o.est && o.est.basis !== 'free') || options[0];
    const note = worst && worst.est && worst.est.basis === 'history' ? 'ההערכה לפי השימוש שלך ב-30 הימים האחרונים.' : 'הערכה גסה: עוד אין מספיק היסטוריה של שימוש.';
    const body = `${title}\n${text}\n\n${note}`;
    const id = q('INSERT INTO bulk_holds (kind, title, text, payload, options, state, created_at, expires_at, dedupe, basis) VALUES (?,?,?,?,?,?,?,?,?,?)')
      .run(kind, title, text, JSON.stringify(payload), JSON.stringify(opts), 'open', now(), new Date(Date.now() + expireDays * DAY).toISOString(), dedupe, worst?.est?.basis || 'defaults').lastInsertRowid;
    let cardId = null;
    if (confirm) { try { cardId = confirm.ask(store.assistantId(), 'cost_hold', id, { internal: require('./confirm').INTERNAL, main: true, text: body, payload: { hold: id } }).id; q('UPDATE bulk_holds SET confirm_id=? WHERE id=?').run(cardId, id); } catch (e) { log('costgate: no card:', e.message); } }
    logEvt(store.assistantId(), id, 'ask', 'kind', null, kind, { dedupe });
    log(`costgate: hold ${id} (${kind}) asked, ${opts.length} options`);
    return viewOf(get(id));
  }

  // the owner's answer. `who`: 'web' | 'telegram' (the caller checked the channel); only the owner's actor is accepted, the assistant's token never is
  function decide(holdId, key, actor, who = 'web') {
    if (actor !== store.ownerId()) throw new HttpError(403, 'רק הבעלים יכול לבחור');
    return resolve(holdId, key, `owner:${who}`, actor);
  }
  function resolve(holdId, key, by, actor = null) {
    const h = get(holdId);
    if (h.state !== 'open') return viewOf(h); // already answered: the same answer twice changes nothing
    const opt = parse(h.options, []).find((o) => o.key === key); if (!opt) throw bad('אפשרות לא מוכרת');
    const upd = q("UPDATE bulk_holds SET state='decided', choice=?, decided_by=?, decided_at=? WHERE id=? AND state='open'").run(key, by, now(), holdId);
    if (!upd.changes) return viewOf(get(holdId));
    if (h.confirm_id) q("UPDATE confirmations SET status='yes', decided_at=?, result=? WHERE id=? AND status='open'").run(now(), JSON.stringify({ hold: holdId, choice: key, choice_label: opt.name || opt.label, by }), h.confirm_id);
    logEvt(store.assistantId(), holdId, 'decide', 'choice', h.kind, key, { by, kind: h.kind, decided_by: by }); // the system records the owner's choice (it shows in the activity screen)
    log(`costgate: hold ${holdId} (${h.kind}) -> ${key} by ${by}`);
    runDecided();
    return viewOf(get(holdId));
  }

  // ---- doing what was chosen: a handler per kind, claimed atomically (the runner and the server may both look)
  function register(kind, fn) { handlers.set(kind, fn); }
  function runDecided() {
    const done = [];
    for (const h of q("SELECT * FROM bulk_holds WHERE state='decided' ORDER BY id").all()) {
      const fn = handlers.get(h.kind); if (!fn) continue; // another process owns this kind (the runner)
      if (!q("UPDATE bulk_holds SET state='running' WHERE id=? AND state='decided'").run(h.id).changes) continue;
      let result = null, err = null;
      const fin = (r, e) => { q('UPDATE bulk_holds SET state=?, executed_at=?, result=? WHERE id=?').run(e ? 'failed' : 'done', now(), JSON.stringify(e ? { error: e } : (r ?? {})), h.id); log(`costgate: hold ${h.id} ${e ? 'failed: ' + e : 'done'}`); };
      try { result = fn(viewOf(h), h.choice, parse(h.payload, {})); } catch (e) { err = String(e.message || e); }
      if (result && typeof result.then === 'function') { result.then((r) => fin(r, null), (e) => fin(null, String(e.message || e))); done.push(h.id); continue; } // an asynchronous handler finishes later
      fin(result, err); done.push(h.id);
    }
    return done;
  }
  // the timeout: 7 days without an answer is the cheapest option, and the owner hears one line about it
  function expire() {
    const out = [];
    for (const h of q("SELECT * FROM bulk_holds WHERE state='open' AND expires_at <= ?").all(now())) {
      const opts = parse(h.options, []); const cheap = opts.find((o) => o.cheapest) || opts[opts.length - 1];
      resolve(h.id, cheap.key, 'timeout');
      if (chat) { try { chat.sendChat(store.assistantId(), { text: `לא ענית על השאלה "${h.title}" במשך ${EXPIRE_DAYS} ימים, אז בחרתי באפשרות הזולה: ${cheap.name || String(cheap.label).replace(/\s*\(.*$/, '')}. אם תרצה את השאר, אפשר לבקש שוב.` }, { main: true }); } catch { /* no chat */ } }
      out.push(h.id);
    }
    return out;
  }
  function tick() { const e = expire(); const d = runDecided(); return { expired: e, started: d }; }

  // ---- a "cleared" watermark for backlogs that have no row of their own (forwarded mail, the re-ingest queue): everything up to it is released
  const cleared = (kind) => +(getSet('costgate_cleared:' + kind) || 0);
  const clearUpTo = (kind, v) => setSet('costgate_cleared:' + kind, v);

  // the guard of the functions that start bulk work: ok when below the threshold or when the caller holds the owner's choice (`confirmed`)
  function guard(job, units, { confirmed = false } = {}) {
    const est = estimate(job, units);
    return { ok: confirmed === true || !exceeds(est), est, over: exceeds(est) };
  }
  // the CLI line that explains a refusal
  const cliText = (est) => `זה ${estText(est)}${est.basis === 'defaults' ? ' (הערכה גסה)' : ''}. הוסיפו --yes כדי להמשיך.`;

  // ---- the mail burst rule (a live batch). A normal day arrives in small batches (the largest in the first real month was 14 mails); a batch of `burst` mails or more that is also above
  // the threshold is a burst: an old mail_since, a re-pairing, hundreds of mails moved into the Inbox.
  function isBurst(threads, mails) { const t = thresholds(); return mails >= t.burst && exceeds(estimate('import', threads)); }

  // ---- a held import: the card of a parsed import whose work is above the threshold
  function gateImport(importId) {
    if (!importer) return { held: false };
    const imp = importer.getImport(importId); if (!imp) return { held: false };
    const st = parse(imp.stats, {}); const prof = importer.holdProfile(importId);
    if (!prof.threads) return { held: false };
    const all = estimate('import', prof.threads);
    const burst = st.live ? isBurst(prof.threads, prof.mails) : exceeds(all);
    if (!burst) return { held: false };
    const options = [{ key: 'all', label: 'הכול', short: 'הכול', est: all }];
    for (const d of [2, 7]) { const n = prof.within[d]; if (n > 0 && n < prof.threads) options.push({ key: `days:${d}`, label: `רק ${d === 2 ? 'היומיים' : '7 הימים'} האחרונים`, short: d === 2 ? 'יומיים אחרונים' : '7 ימים אחרונים', est: estimate('import', n), recommended: d === 7 }); }
    options.push({ key: 'search', label: 'מעכשיו בלבד: רק לחיפוש (בלי אלכס)', short: 'מעכשיו בלבד', est: FREE, cheapest: true });
    const src = st.live ? (st.backfill ? 'מיילים ישנים מ-Outlook' : 'מיילים שהגיעו בבת אחת מ-Outlook') : st.source === 'mail' ? 'מיילים שצורפו להודעה' : 'קבצי מייל שהוספת לצ׳אט';
    const text = `${src}: ${prof.mails} מיילים ב-${prof.threads} שרשורים (אחרי הסרת כפילויות ורעש). "מעכשיו בלבד" שומר את כולם לחיפוש באתר, בלי הרצות של אלכס.`;
    const h = ask({ kind: 'import', text, options, payload: { import_id: importId }, dedupe: `import:${importId}` });
    return { held: true, hold: h };
  }

  // ---- built-in handlers: the work that only touches the database
  register('import', (h, choice, payload) => { if (!importer) throw new Error('no importer'); return importer.applyHold(payload.import_id, choice); });
  register('live_mail', (h, choice, payload) => { // forwarded single mails waiting for the assistant
    const ids = q("SELECT id FROM emails WHERE processed_at IS NULL AND import_state IS NULL AND archived=0 AND id<=? ORDER BY id").all(payload.max_id).map((r) => r.id);
    const keep = new Set(choice === 'all' ? ids : /^days:/.test(choice) ? q(`SELECT id FROM emails WHERE id IN (${ids.join(',') || 0}) AND COALESCE(forwarded_date, received_at) >= ?`).all(new Date(Date.now() - +choice.slice(5) * DAY).toISOString()).map((r) => r.id) : []);
    let moved = 0;
    for (const id of ids) if (!keep.has(id)) { q("UPDATE emails SET import_state='search_only', processed_at=? WHERE id=?").run(now(), id); q("UPDATE events SET processed_at=? WHERE entity='email' AND entity_id=? AND processed_at IS NULL").run(now(), id); moved++; }
    clearUpTo('live_mail', payload.max_id);
    return { kept: keep.size, search_only: moved };
  });
  register('reingest', (h, choice, payload) => {
    const rows = q('SELECT email_id FROM reingest_queue WHERE done_at IS NULL AND created_at <= ? ORDER BY created_at DESC').all(payload.upto).map((r) => r.email_id);
    const keep = choice === 'all' ? rows : /^recent:/.test(choice) ? rows.slice(0, +choice.slice(7)) : [];
    const skip = rows.filter((x) => !keep.includes(x));
    for (const id of skip) q('UPDATE reingest_queue SET done_at=? WHERE email_id=?').run(now(), id);
    clearUpTo('reingest', payload.upto);
    return { kept: keep.length, skipped: skip.length };
  });

  // ---- backlog gates (called from the runner's ticks)
  // forwarded single mails: the assistant takes 5 per run; a pile above the threshold waits for the owner
  function gateLiveMail() {
    const base = cleared('live_mail');
    const rows = q("SELECT id, COALESCE(forwarded_date, received_at) d FROM emails WHERE processed_at IS NULL AND import_state IS NULL AND archived=0 AND dup_of IS NULL AND id>?").all(base);
    if (rows.length < thresholds().burst) return { held: false };
    const all = estimate('batch', rows.length);
    if (!exceeds(all)) return { held: false };
    const within = (d) => rows.filter((r) => Date.parse(r.d) >= Date.now() - d * DAY).length;
    const options = [{ key: 'all', label: 'הכול', short: 'הכול', est: all }];
    for (const d of [2, 7]) { const n = within(d); if (n > 0 && n < rows.length) options.push({ key: `days:${d}`, label: `רק ${d === 2 ? 'היומיים' : '7 הימים'} האחרונים`, short: d === 2 ? 'יומיים אחרונים' : '7 ימים אחרונים', est: estimate('batch', n) }); }
    options.push({ key: 'search', label: 'מעכשיו בלבד: רק לחיפוש (בלי אלכס)', short: 'מעכשיו בלבד', est: FREE, cheapest: true });
    const h = ask({ kind: 'live_mail', text: `${rows.length} מיילים הגיעו אליי בבת אחת ומחכים לעיבוד. "מעכשיו בלבד" שומר אותם לחיפוש באתר.`, options, payload: { max_id: Math.max(...rows.map((r) => r.id)) }, dedupe: 'live_mail' });
    return { held: true, hold: h };
  }
  const liveMailBlocked = () => !!openOf('live_mail');
  // the re-ingest queue (3 mails per tick, for ever): a backlog above the threshold waits for the owner
  function gateReingest() {
    const base = getSet('costgate_cleared:reingest') || '';
    const rows = q('SELECT email_id, created_at FROM reingest_queue WHERE done_at IS NULL ORDER BY created_at').all().filter((r) => !base || r.created_at > base);
    if (!rows.length) return { held: false };
    const all = estimate('reingest', rows.length);
    if (!exceeds(all)) return { held: false };
    const n = Math.min(20, rows.length - 1);
    const options = [{ key: 'all', label: 'הכול', short: 'הכול', est: all }];
    if (n > 0) options.push({ key: `recent:${n}`, label: `רק ${n} המיילים האחרונים`, short: `${n} אחרונים`, est: estimate('reingest', n) });
    options.push({ key: 'skip', label: 'לא עכשיו: בלי תיקון נוסף', short: 'לא עכשיו', est: FREE, cheapest: true });
    const h = ask({ kind: 'reingest', text: `${rows.length} מיילים נשלחו שוב כי הטקסט שלהם היה משובש. אפשר לחלץ מהם עובדות מחדש, אבל זה ייקח הרבה הרצות.`, options, payload: { upto: rows[rows.length - 1].created_at }, dedupe: 'reingest' });
    return { held: true, hold: h };
  }
  const reingestBlocked = () => !!openOf('reingest');

  // ---- mass work from the chat or any other caller: the plan of a job (how many units, which options) and the request that goes through the gate
  const WORK = new Set(['style', 'profile', 'facts', 'files', 'signature']);
  function plan(job, params = {}) {
    if (!WORK.has(job)) throw bad(`עבודה לא מוכרת: ${job}. האפשרויות: ${[...WORK].join(', ')}`);
    if (job === 'style') {
      const styles = require('./writingstyle').createStyles({ db, store });
      const A = require('./styleanalysis').createStyleAnalysis({ db, store, styles });
      const sentN = A.sent().length, groups = styles.groups(), top = A.topRecipients(5), people = A.defaultTargets();
      const allT = Math.min(40, people.length + groups.length + 3), topT = Math.min(40, top.length + groups.length);
      return { job, sent: sentN, people: people.length, groups: groups.length, all: { units: allT, est: estimate('style', allT) }, top: { units: topT, est: estimate('style', topT) },
        text: `ניתוח סגנון הכתיבה קורא ${sentN} מיילים ששלחת, ל-${people.length} אנשים ו-${groups.length} קבוצות.` };
    }
    if (job === 'signature') { // units are the signature blocks the model must read (the regex part is free); 10 blocks per call
      const P = require('./signatures').createSignatures({ db, store }).plan();
      return { job, work: P.with_signature, people: P.people, with_signature: P.with_signature, model_blocks: P.model_blocks, all: { units: P.model_blocks, est: estimate('signature', P.model_blocks) },
        text: `חילוץ טלפונים, תפקיד וחברה מחתימות המייל של אנשי הקשר: ${P.with_signature} אנשים עם חתימה (מתוך ${P.people} שקיבלנו מהם מייל); תפקיד וחברה נקראים בביטוי רגיל כשאפשר, ו-${P.model_blocks} חתימות מחכות לקריאה במודל זול (${P.model_calls} קריאות).` };
    }
    if (job === 'profile') {
      const ids = (params.projects && params.projects.length ? params.projects : store.listProjects().filter((p) => !p.is_default && p.status === 'פעיל').map((p) => p.id)).map(Number);
      const act = new Map(q('SELECT project_id p, MAX(updated_at) u FROM tasks WHERE project_id IS NOT NULL GROUP BY project_id').all().map((r) => [r.p, r.u || '']));
      const sorted = [...ids].sort((a, b) => String(act.get(b) || '').localeCompare(String(act.get(a) || '')));
      const n = Math.min(5, Math.max(0, sorted.length - 1));
      return { job, ids: sorted, recent: sorted.slice(0, n), all: { units: sorted.length, est: estimate('profile', sorted.length) }, recent_n: n, recent_est: estimate('profile', n), text: `מילוי הדרכון והסטטוס של ${sorted.length} פרויקטים פעילים: הרצה אחת (עד 60 צעדים) לכל פרויקט.` };
    }
    const days = Math.min(3650, Math.max(1, +params.days || 30));
    const from = new Date(Date.now() - days * DAY).toISOString(), from7 = new Date(Date.now() - 7 * DAY).toISOString();
    if (job === 'facts') {
      const ids = q('SELECT id FROM emails WHERE archived=0 AND dup_of IS NULL AND COALESCE(import_state,\'\') NOT IN (\'container\',\'outer\',\'noise\',\'search_only\') AND COALESCE(forwarded_date, received_at) >= ? ORDER BY id DESC LIMIT 5000').all(from).map((r) => r.id);
      const n7 = q('SELECT COUNT(*) n FROM emails WHERE id IN (' + (ids.join(',') || 0) + ') AND COALESCE(forwarded_date, received_at) >= ?').get(from7).n;
      return { job, days, ids, all: { units: ids.length, est: estimate('facts', ids.length) }, recent_n: n7, recent_est: estimate('facts', n7), text: `חילוץ עובדות לכרטיס הפרויקט מ-${ids.length} מיילים של ${days} הימים האחרונים (קבוצות של 10 מיילים בכל הרצה).` };
    }
    const ids = q('SELECT f.id FROM files f LEFT JOIN emails e ON e.id=f.email_id WHERE f.archived=0 AND COALESCE(f.facts_checked,0)=0 AND COALESCE(f.discarded,0)=0 AND f.created_at >= ? ORDER BY f.id DESC LIMIT 5000').all(from).map((r) => r.id);
    const n7 = q('SELECT COUNT(*) n FROM files WHERE id IN (' + (ids.join(',') || 0) + ') AND created_at >= ?').get(from7).n;
    return { job, days, ids, all: { units: ids.length, est: estimate('files', ids.length) }, recent_n: n7, recent_est: estimate('files', n7), text: `קריאת ${ids.length} קבצים שעוד לא נקראו (${days} הימים האחרונים), עם סיכום ועובדות לכל קובץ.` };
  }
  function planOptions(p) {
    if (p.job === 'style') return [{ key: 'all', label: 'כולם', short: 'כולם', est: p.all.est }, { key: 'top', label: 'אנשים מרכזיים בלבד (5 הנמענים הנפוצים והקבוצות)', short: 'מרכזיים בלבד', est: p.top.est, recommended: true }, { key: 'later', label: 'לא עכשיו: אלמד רק מהתיקונים שלך מעכשיו', short: 'לא עכשיו', est: FREE, cheapest: true }];
    const noun = p.job === 'profile' ? 'הפרויקטים' : p.job === 'files' ? 'הקבצים' : 'המיילים';
    const opts = [{ key: 'all', label: 'הכול', short: 'הכול', est: p.all.est }];
    if (p.job === 'profile' ? p.recent_n > 0 : p.recent_n > 0 && p.recent_n < p.all.units) opts.push({ key: 'recent', label: p.job === 'profile' ? `רק ${p.recent_n} הפרויקטים הפעילים ביותר` : `רק מ-7 הימים האחרונים (${p.recent_n} ${noun})`, short: p.job === 'profile' ? `${p.recent_n} פעילים` : '7 ימים אחרונים', est: p.recent_est, recommended: true });
    opts.push({ key: 'later', label: 'לא עכשיו', short: 'לא עכשיו', est: FREE, cheapest: true });
    return opts;
  }
  // the entry for mass work (the assistant's `bulk_request`, the web, the CLI): small work starts at once, anything above the threshold becomes ONE card
  function request(job, params = {}) {
    const p = plan(job, params);
    if (!p.all.units && !p.work) return { status: 'nothing', message: 'אין מה לעבד' };
    const dedupe = `work:${job}`;
    const running = q("SELECT id FROM bulk_holds WHERE kind=? AND state IN ('decided','running') ORDER BY id DESC LIMIT 1").get(job);
    if (running) return { status: 'running', hold_id: running.id, message: 'העבודה הזו כבר בעיצומה.' };
    if (openOf(dedupe)) return { status: 'asked', hold: viewOf(openOf(dedupe)), message: 'כבר נשלחה לבעלים שאלה עם הערכת עלות על העבודה הזו; היא תתחיל אחרי שיבחר.' };
    if (job === 'signature' && !p.all.units) p.all.est = { ...FREE, job }; // regex only: free, no card
    const payload = { job, params: { days: params.days, projects: params.projects }, ids: p.ids || null, recent_ids: p.recent || null };
    if (!exceeds(p.all.est)) { // small: no card, the work starts (the runner picks it up), logged like every decision
      const options = planOptions(p);
      const id = q("INSERT INTO bulk_holds (kind, title, text, payload, options, state, choice, decided_by, created_at, decided_at, expires_at, dedupe, basis) VALUES (?,?,?,?,?,'decided','all','auto:small',?,?,?,NULL,?)")
        .run(job, JOBS[job].he, p.text, JSON.stringify(payload), JSON.stringify(options.map((o) => ({ key: o.key, label: o.label, est: o.est }))), now(), now(), now(), p.all.est.basis).lastInsertRowid;
      logEvt(store.assistantId(), id, 'auto', 'choice', job, 'all', { small: true });
      return { status: 'started', hold_id: id, estimate: p.all.est, message: `העבודה קטנה (${estText(p.all.est)}), אז היא מתחילה בלי לשאול.` };
    }
    const h = ask({ kind: job, text: p.text, options: planOptions(p), payload, dedupe });
    return { status: 'asked', hold: h, message: 'נשלחה לבעלים שאלה עם הערכת עלות; העבודה תתחיל אחרי שיבחר.' };
  }

  // what Settings shows
  function settingsView() {
    const d = dailyUsd();
    return { thresholds: thresholds(), holds: open(), recent: recent(5), jobs: jobTable(), daily_usd: r2(d.usd), daily_basis: d.basis, expire_days: EXPIRE_DAYS };
  }
  return { thresholds, setThresholds, exceeds, estimate, perRun, dailyUsd, jobTable, ask, decide, resolve, register, runDecided, expire, tick, open, recent, view, get, openOf, guard, cliText, isBurst, gateImport,
    gateLiveMail, liveMailBlocked, gateReingest, reingestBlocked, cleared, clearUpTo, plan, planOptions, request, settingsView, estText, WORK };
}
module.exports = { createCostGate, estText, shortText, daysText, usdText, JOBS, DEFAULT_THRESHOLDS, EXPIRE_DAYS, FREE };
