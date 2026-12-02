'use strict';
// The VALIDATION GATE: correctness is enforced by code, not trusted to the agent's rules. After every assistant run the runner calls
// check(); each violation becomes a specific Hebrew question that quotes the source text, the assistant answers through `mesimot apply`
// (at most 2 rounds). What is still open after that is accepted, but becomes an attention item and a "דורש בדיקה" badge on the task.
// Every violation and its outcome is logged in gate_log (shown on the activity screen, counted per invariant).
const { now } = require('./db');
const { wordRe } = require('./entities');
const { keywords } = require('./context');
const { isPeopleQuestion, roleByName, matchesRole, detectRole } = require('./projectpeople');

const CODES = {
  project: 'שיוך לפרויקט', project_direct: 'פרויקט חדש רק באישור הבעלים', requester: 'מאת (שולח)', dates: 'תאריכים', people: 'אנשים שנזכרו', language: 'שפה', duplicate: 'כפילות',
  email_report: 'דיווח בצ׳אט על מייל', always_task: 'תמיד משימה (כלל סינון)', notfound: 'חיפוש מלא לפני "לא מצאתי"', attachments: 'קבצים מצורפים', facts: 'כרטיס הפרויקט', protocol: 'פרוטוקול', task_chat: 'שיחה על משימה', message: 'הודעה', summary: 'תקציר פרויקט', memory: 'זיכרון', profile: 'דרכון וסטטוס פרויקט', style: 'סגנון כתיבה',
  scope: 'שיחה ממוקדת: בלי "על איזה פרויקט?"', unchecked: '"לא בדקתי" במקום לבדוק', mail_absent: '"המייל לא נכנס" בלי לבדוק', entity_chat: 'שיחה על פרויקט/איש קשר',
};
const NOTFOUND_RE = /(לא\s+מצאתי|אין\s+לי\s+(?:את|מידע|נתון|גישה|מסמך|ערך|שום)|לא\s+מופיע|אין\s+בידי|לא\s+נמצא\s+(?:אצלי|במערכת)|איני\s+יודע|אני\s+לא\s+יודע|אין\s+לי\s+את\s+החוזה|רק\s+את\s+המיילים)/;
const NEXT_STEP_RE = /(כדאי\s+לשאול|אפשר\s+לשאול|לשאול\s+את|תוכלו?\s+(?:להעלות|לשלוח)|העלו|העלה|שלחו|שלח\s+לי|אשמח\s+(?:אם|לקבל)|אפתח\s+משימ|לפתוח\s+משימ|משימת\s+מעקב|מי\s+ש(?:יכול|מחזיק)|נא\s+(?:לשלוח|להעלות)|לבקש\s+מ)/;
// words that say an email or a protocol carries a PASSPORT value (buildings, floors, units, track, contractor, architect) or the state of a PROCESS (design, permit, construction, marketing)
const PROFILE_SIGNAL = /(\d+\s*(?:קומות|יח["״]ד|יחידות דיור|דירות|בניינים|מבנים|מגדלים))|קבלן\s+(?:ראשי|ביצוע)|משרד\s+אדריכלים|תמ["״]א\s*38|פינוי[\s-]?בינוי|היתר|ועד(?:ה|ת)\s+(?:מקומית|המשנה|תכנון)|רישוי|טופס\s*4|תעודת\s+גמר|אכלוס|שלד|יציקת|קומה\s+\d+|שיווק|מכירות|נמכרו|הגרלה|דירת\s+מחיר|סט\s+(?:היתר|מכר|ביצוע)|הגשה\s+לוועדה|תכנון\s+מפורט|מכרז\s+קבלן/;
// "which project / task do you mean?" in a chat that is pinned to one (Hebrew and Russian)
const WHICH_RE = [
  /(?:^|[\s(,.:;])(?:על\s+|ל|ב|מ)?איז(?:ה|ו|הו)\s+(?:פרוי?יקט|משימה)(?:\s+(?:אתה|את)\s+(?:מתכוו|שואל|מדבר)|\s+(?:התכוונת|שאלת|מדובר|הכוונה|מתכוון|מתכוונת)|\s*\?)/u,
  /לא\s+(?:ברור|ידוע)\s+(?:לי\s+)?(?:על\s+|ל|ב|מ)?איז(?:ה|ו)\s+(?:פרוי?יקט|משימה)/u,
  /(?:ציין|ציינו|תציין|תכתוב|כתוב|תגיד)\s+(?:לי\s+)?(?:את\s+)?(?:שם\s+)?(?:ה)?(?:פרוי?יקט|משימה)\s+(?:שאתה|שעליו|שעליה|שאליו|שאליה)/u,
  /(?:о\s+)?как(?:ом|ой|ую|ая|ой\s+именно)\s+(?:проект|задач)\w*[^.!\n]{0,25}(?:имеешь|речь|спрашиваешь|идёт|идет|\?)/iu,
  /уточни(?:те)?[^.!\n]{0,20}(?:проект|задач)/iu,
];
// "I did not check / open / read it": an answer that admits it skipped something it could have checked ("לא פתחתי כלום" about a task is not that)
const UNCHECKED_RE = /(?:^|[^\p{L}])(?:ו|ש)?(?:לא|טרם)\s+(?:בדקתי|קראתי|חיפשתי|עברתי\s+על|נכנסתי\s+ל|הספקתי\s+(?:לבדוק|לפתוח|לקרוא|לעבור)|פתחתי(?!\s+(?:כלום|שום\s+משימה|משימ|את\s+המשימה|אף\s+משימה)))|(?:^|[^\p{L}])не\s+(?:проверял|открывал|смотрел|искал|читал|успел\s+проверить)а?(?![\p{L}])/iu;
// a claim that a mail is not in the system yet, or came in late / just now (checked against the record: see "mail_absent")
const MAIL_ABSENT_RE = /(?:לא|טרם)\s+(?:נכנס|נכנסה|נקלט|נקלטה|סונכרן|סונכרנה|הגיע\s+למערכת|הגיעה\s+למערכת)(?![\p{L}])|(?:אינו|איננו|אינה|עוד\s+לא|עדיין\s+לא|לא)\s+(?:במערכת|אצלי)(?![\p{L}])|נכנס(?:ה)?\s+(?:רק\s+)?(?:עכשיו|כעת)|(?:הגיע|הגיעה|נכנס|נכנסה)\s+(?:כנראה\s+)?באיחור|באיחור\s+(?:מה|ב)?סנכרון|сейчас\s+пришло|ещё\s+не\s+(?:пришло|в\s+системе)/u;
const MAIL_WORD_RE = /מייל|מכתב|דוא["״]?ל|הודעת\s+דואר|письм|email/iu;
const CYR = /[Ѐ-ӿ]/;
const HEB = /[א-ת]/;
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };
const quoteAt = (text, idx, len = 110) => clip(String(text).slice(Math.max(0, idx - 40), idx + len), len + 40);
const STOP_NAMES = new Set(['אני', 'אתה', 'הוא', 'היא', 'אנחנו', 'תבדוק', 'תבדקי', 'צריך', 'צריכה', 'יש', 'אין', 'כל', 'מי', 'מה', 'זה', 'זו', 'גם', 'אם', 'כי', 'לא', 'את', 'של', 'על', 'עם', 'אלכס', 'היום', 'מחר', 'אתמול', 'נא', 'בבקשה', 'תודה', 'שלום', 'היי']);
const LATIN_NOISE = /^(best|kind|warm|with|thanks|thank|regards|sincerely|dear|hi|hello|sent|from|to|cc|subject|date|please|brgds)\b/i;
const VERBS = '(?:ביקש|ביקשה|ביקשו|מבקש|מבקשת|מבקשים|אמר|אמרה|שאל|שאלה|רוצה|רוצים|הציע|הציעה|כתב|כתבה|דרש|דרשה|ממתין|ממתינה)';
const PROJ_PATTERN = /(?:^|[\s,;(])(?:מ|ב|ל|ה)?פרויקט\s+([\p{L}\p{N}"'׳״.\-]+(?:\s+[\p{L}\p{N}"'׳״.\-]+)?)/gu;
const ID_PATTERNS = [/\b\d{3}\.\d{3,4}\b/g, /מגרש(?:ים)?\s*\d+(?:\s*(?:ו-?|,|ו)\s*\d+)*/gu];

// addresses of the owner's own organisation and of the assistant's mailbox are not outside senders (domains come from the configuration)
const internalAddr = (email) => { const c = require('./config').get(); const dom = (a) => String(a || '').toLowerCase().split('@')[1] || ''; const doms = new Set([...c.owner.emails, c.owner.work_email, ...(c.internal_domains || []).map((d) => '@' + d)].map(dom).filter(Boolean)); return doms.has(dom(email)); };

function createGate({ db, store, knowledge, entities = null, searcher = null, semantic = null, projectAsk = null }) {
  const q = (sql) => db.prepare(sql);
  const stop = (n) => STOP_NAMES.has(n) || store.listPeople().some((p) => (p.role === 'owner' || p.role === 'assistant') && String(p.name_he).split(/\s+/)[0] === n);
  const isDefault = (t) => !!t.project_default;
  const log = (runId, code, taskId, detail, round, outcome) => q('INSERT INTO gate_log (run_id, at, code, task_id, detail, round, outcome) VALUES (?,?,?,?,?,?,?)').run(runId, now(), code, taskId ?? null, String(detail).slice(0, 600), round, outcome);

  // the replies of a run: written in it, or an earlier reply to the same owner message that it replaced (an edit keeps the old created_at)
  const runReplies = (run, extra = '', args = []) => q(`SELECT text FROM chat_messages WHERE author='claude' AND deleted_at IS NULL AND (created_at >= ? OR edited_at >= ?)${extra}`).all(run.started_at, run.started_at, ...args).map((r) => r.text).join('\n');
  // the project a chat run is pinned to: the project's own chat, a protocol of it, or a task of it
  function pinnedProjectOf(run) {
    const m = /^(project|protocol):(\d+)$/.exec(String(run.pinned_ref || ''));
    let pid = null;
    if (m && m[1] === 'project') pid = +m[2];
    else if (m) pid = q('SELECT project_id FROM protocols WHERE id=?').get(+m[2])?.project_id ?? null;
    else if (run.pinned_task_id) pid = q('SELECT project_id FROM tasks WHERE id=?').get(run.pinned_task_id)?.project_id ?? null;
    if (!pid) return null;
    const p = q('SELECT id, is_default FROM projects WHERE id=?').get(pid);
    return p && !p.is_default ? p.id : null;
  }
  // the attachments a "not found" must have looked at: those of the emails `ask` found and of the project, but only the ones that match the QUESTION
  // (its words, their synonyms, the role words): never "open every file of the project"
  function relevantFiles(question, emailIds, projectIds, asks) {
    const cands = [...(emailIds.length ? q(`SELECT id, original_name, email_id, summary FROM files WHERE email_id IN (${emailIds.map(Number).join(',')})`).all() : []),
      ...(projectIds.length ? q(`SELECT id, original_name, email_id, summary FROM files WHERE project_id IN (${projectIds.map(Number).join(',')}) AND COALESCE(discarded,0)=0 ORDER BY id DESC LIMIT 300`).all() : [])]
      .filter((f, i, a) => a.findIndex((x) => x.id === f.id) === i);
    if (!cands.length) return [];
    const strip = (w) => String(w).replace(/^(?:ה|ב|ל|מ|ו|ש|כ|וה|לה|מה|שה|בה|וב|ול|ומ)(?=.{3,})/u, '');
    const clean = (w) => String(w).replace(/[?!.,:;()"׳״']/g, '').toLowerCase();
    const projWords = new Set(store.listProjects().filter((p) => projectIds.includes(p.id)).flatMap((p) => [p.name_he, ...(p.aliases || [])]).flatMap((n) => String(n || '').split(/\s+/)).flatMap((w) => [clean(w), strip(clean(w))]));
    let expanded = [];
    try { expanded = require('./ask').createAsk({ db, store, knowledge, searcher: null, semantic: null, trace: null }).expand(question).map((x) => x.q); } catch { expanded = []; }
    const role = detectRole(question);
    // the question's own words lose their prefix ("במגדל" -> "מגדל"); synonym and role words are dictionary forms and stay as they are ("הסכם", "שנאי")
    const own = keywords(question, 12).map((w) => clean(w));
    const terms = [...new Set([...own.map(strip), ...expanded.flatMap((x) => x.split(/\s+/)).map(clean).filter((w) => !own.includes(w)), ...asks.flatMap((a) => a.extra?.phrasings || []).flatMap((x) => String(x).split(/\s+/)).map(clean).filter((w) => !own.includes(w)), ...(role ? role.terms.filter((t) => !/["'׳״]/.test(t)).map(clean) : [])]
      .filter((w) => [...w].length >= 3 && !projWords.has(w) && !projWords.has(strip(w)) && !STOP_NAMES.has(w)))].slice(0, 16);
    if (!terms.length) return [];
    const ids = cands.map((f) => f.id).join(',');
    const hits = new Map(); // file id -> score
    for (const t of terms) {
      const like = `%${t}%`;
      const byName = cands.filter((f) => `${f.original_name} ${f.summary || ''}`.toLowerCase().includes(t)).map((f) => f.id);
      const byText = q(`SELECT DISTINCT file_id FROM chunks WHERE file_id IN (${ids}) AND text LIKE ?`).all(like).map((r) => r.file_id);
      const all = new Set([...byName, ...byText]);
      if (cands.length >= 6 && all.size > cands.length / 2) continue; // a word every file has says nothing about this question
      for (const id of byName) hits.set(id, (hits.get(id) || 0) + 2);
      for (const id of byText) hits.set(id, (hits.get(id) || 0) + 1);
    }
    return cands.filter((f) => hits.get(f.id) > 0).map((f) => ({ ...f, score: hits.get(f.id), n: q('SELECT COUNT(*) n FROM chunks WHERE file_id=?').get(f.id).n }))
      .filter((f) => f.n > 0).sort((a, b) => b.score - a.score).slice(0, 4);
  }

  // ---------- cheap code matchers
  function projectCandidates(text) {
    const t = String(text || '');
    const projects = store.listProjects().filter((p) => !p.is_default);
    const out = new Map(); // id -> why
    for (const p of projects) {
      const hit = [p.name_he, ...p.aliases].find((n) => n && [...String(n)].length >= 3 && wordRe(n).test(t));
      if (hit) out.set(p.id, { project: p, why: `השם או הכינוי "${hit}" מופיע במקור` });
    }
    for (const re of ID_PATTERNS) for (const m of t.matchAll(re)) {
      for (const p of projects) {
        const hay = `${p.name_he} ${p.aliases.join(' ')} ${knowledge.currentFacts(p.id).map((f) => `${f.key} ${f.value}`).join(' ')}`;
        const num = m[0].match(/\d+(?:\.\d+)?/g) || [];
        if (num.some((n) => hay.includes(n)) && !out.has(p.id)) out.set(p.id, { project: p, why: `המזהה "${m[0]}" מופיע בפרויקט` });
      }
    }
    const named = []; let skipped = 0; // names that wait for the owner's answer or that he rejected are not asked about again
    for (const m of t.matchAll(PROJ_PATTERN)) {
      const x = m[1].replace(/[,.;:]+$/, '').trim();
      const words = x.split(/\s+/);
      const hit = projects.find((p) => [p.name_he, ...p.aliases].some((n) => n && (String(n).toLowerCase() === x.toLowerCase() || String(n).toLowerCase() === words[0].toLowerCase())));
      if (hit) { if (!out.has(hit.id)) out.set(hit.id, { project: hit, why: `נכתב "פרויקט ${words[0]}"` }); }
      else if (!stop(words[0])) { if (projectAsk && projectAsk.lookup(words[0])) skipped++; else named.push({ name: words[0], quote: quoteAt(t, m.index) }); }
    }
    return { existing: [...out.values()], named, skipped };
  }
  const peopleIndex = () => store.listPeople().filter((p) => p.role !== 'owner' && p.role !== 'assistant');
  function namesIn(text) {
    const t = String(text || '');
    const found = [];
    for (const p of peopleIndex()) {
      const first = String(p.name_he).trim().split(/\s+/)[0];
      const forms = [p.name_he, first, p.name_en].filter((x) => x && [...String(x)].length >= 3);
      let idx = -1;
      for (const f of forms) { const m = wordRe(f).exec(t); if (m) { idx = m.index; break; } }
      if (idx >= 0) found.push({ person: p, quote: quoteAt(t, idx) });
    }
    return found;
  }
  // "<name> מפרויקט/מחברת ..." and the clause before a verb of asking: names nobody has created yet
  function unknownNames(text, { verbs = true } = {}) {
    const t = String(text || '');
    const known = store.listPeople();
    const isKnown = (n) => known.some((p) => [p.name_he, String(p.name_he).split(/\s+/)[0], p.name_en].filter(Boolean).some((x) => x.toLowerCase() === n.toLowerCase()));
    const out = new Map();
    for (const m of t.matchAll(/(?<![\p{L}])([\p{L}'"׳]{2,}(?:\s[\p{L}'"׳]{2,})?)\s+מ(?:פרויקט|חברת|משרד|הרשות|עיריית)\s+/gu)) {
      const parts = m[1].split(/\s+/);
      const name = parts.length === 2 && isKnown(parts[1]) ? parts[1] : parts[0];
      if (!stop(name) && HEB.test(name) && !isKnown(name)) out.set(name, quoteAt(t, m.index));
    }
    if (verbs) for (const m of t.matchAll(new RegExp(`(?:^|[.!?\\n]\\s*)([\\p{L}'"׳]{2,})\\s+(?:מ\\S+\\s+\\S+[,\\s]+)?(?:[^.\\n]{0,60}?)${VERBS}`, 'gu'))) {
      const name = m[1];
      if (!stop(name) && HEB.test(name) && !isKnown(name) && !/^(ה|ש|ו)/.test(name) && !out.has(name)) out.set(name, quoteAt(t, m.index));
    }
    for (const m of t.matchAll(/^\s*([A-Z][a-z]+ [A-Z][a-z]+)\s*$/gm)) if (!LATIN_NOISE.test(m[1]) && !isKnown(m[1])) out.set(m[1], quoteAt(t, m.index));
    return [...out.entries()].map(([name, quote]) => ({ name, quote }));
  }
  // who is asking in a chat message: "גלעד ביקש ...", "אבי מ... ביקש ..."
  function namedRequester(text) {
    const t = String(text || '');
    const m = new RegExp(`^\\s*([\\p{L}'"׳]{2,}(?:\\s[\\p{L}'"׳]{2,})?)\\s+[^.\\n]{0,70}?${VERBS}`, 'u').exec(t) || new RegExp(`(?<![\\p{L}])([\\p{L}'"׳]{2,})\\s+(?:מ\\S+\\s+\\S+[,\\s]+)?${VERBS}`, 'u').exec(t);
    if (!m) return null;
    const first = m[1].split(/\s+/)[0];
    if (stop(first)) return null;
    const hit = store.listPeople().filter((p) => p.role !== 'owner' && p.role !== 'assistant').find((p) => [p.name_he, String(p.name_he).split(/\s+/)[0], p.name_en].filter(Boolean).some((x) => x.toLowerCase() === first.toLowerCase() || x.toLowerCase() === m[1].toLowerCase()));
    return { name: first, person: hit || null, quote: quoteAt(t, m.index) };
  }
  const senderOf = (e) => {
    const raw = String(e.forwarded_from || e.from_addr || '');
    const m = /^(.*?)\s*<([^>]+)>\s*$/.exec(raw);
    return { name: (m ? m[1] : '').replace(/["']/g, '').trim(), email: (m ? m[2] : raw).trim().toLowerCase(), raw };
  };
  const jaccard = (a, b) => { const A = new Set(keywords(a, 12)), B = new Set(keywords(b, 12)); if (!A.size || !B.size) return 0; let i = 0; for (const x of A) if (B.has(x)) i++; return i / (A.size + B.size - i); };

  // ---------- checks
  // source: { emails: [row], chats: [{id,text,created_at}], files: [row] }
  async function check(runId, source = {}, { round = 0 } = {}) {
    const emails = source.emails || [], chats = source.chats || [], files = source.files || [];
    const run = q('SELECT * FROM claude_runs WHERE id=?').get(runId);
    const assistant = store.assistantId();
    const evs = q("SELECT entity_id, action FROM events WHERE run_id=? AND entity='task' AND actor_id=? AND action IN ('create','update','decision')").all(runId, assistant);
    const created = new Set(evs.filter((e) => e.action === 'create').map((e) => e.entity_id));
    const touched = [...new Set(evs.map((e) => e.entity_id))];
    const V = [];
    const add = (code, taskId, question, key) => V.push({ code, task_id: taskId ?? null, question, key: key || `${code}:${taskId ?? '-'}` });
    const srcText = [...emails.map((e) => `${e.original_subject || e.subject || ''}\n${String(e.body_text || '').slice(0, 5000)}`), ...chats.map((c) => c.text), ...files.map((f) => `${f.original_name}`)].join('\n\n');
    const chatText = chats.map((c) => c.text).join('\n');
    const sourceOf = (t) => {
      const em = emails.find((e) => e.id === t.source_email_id) || (emails.length === 1 ? emails[0] : null);
      return em ? { kind: 'email', email: em, text: `${em.original_subject || em.subject || ''}\n${String(em.body_text || '').slice(0, 5000)}` } : chats.length ? { kind: 'chat', text: chatText, chats } : { kind: 'none', text: '' };
    };
    const task = (id) => { try { return store.getTask(id); } catch { return null; } };

    // a person created in this run with only a first name and no email is a PARTIAL person: set by code, not left to the agent
    for (const e of q("SELECT entity_id FROM events WHERE run_id=? AND entity='person' AND action='create' AND actor_id=?").all(runId, assistant)) {
      const p = q('SELECT * FROM people WHERE id=?').get(e.entity_id);
      if (p && p.role === 'contact' && p.status === 'full' && String(p.name_he).trim().split(/\s+/).length < 2 && JSON.parse(p.emails || '[]').length === 0) {
        q("UPDATE people SET status='partial' WHERE id=?").run(p.id);
        log(runId, 'people', null, `"${p.name_he}" נוצר עם שם פרטי בלבד, בלי דוא״ל: סומן כחלקי בקוד`, round, 'autofixed');
      }
    }
    // a NEW PROJECT is never created by the assistant: one written around the API is turned back into a question to the owner by code, and the run is told
    if (projectAsk && run) {
      for (const p of q('SELECT id, name_he FROM projects WHERE created_by=? AND is_default=0 AND created_at>=?').all(assistant, run.started_at || run.created_at || '')) {
        let r = null; try { r = projectAsk.revertDirect(p.id); } catch { /* keep going */ }
        if (r) { log(runId, 'project_direct', null, `הפרויקט "${p.name_he}" נוצר ישירות על ידי העוזר: הוחזר להצעה לבעלים (${r.status})`, round, 'autofixed'); add('project_direct', null, `הפרויקט "${p.name_he}" נוצר על ידי העוזר, ואסור: פרויקט חדש נוצר רק באישור הבעלים. הקוד ביטל אותו והעביר את הפריטים ללא פרויקט (${r.status === 'pending_approval' ? 'נשלחה שאלה לבעלים' : r.status}). להבא: mesimot project propose "<שם>" --aliases <כינויים> --from email:<id> ואל תשייכו לפרויקט עד לתשובה.`, `project_direct:${p.id}`); }
      }
      try { projectAsk.sweepAll(); } catch { /* optional */ }
    }
    for (const id of touched) {
      const t = task(id);
      if (!t || t.status_closed) continue;
      const isNew = created.has(id);
      const src = sourceOf(t);
      const text = src.text || `${t.title}\n${t.description || ''}`;
      const qt = (s) => `"${clip(s, 170)}"`;

      // 1. project
      if (isDefault(t)) {
        const hasReason = !!t.unassigned_reason; // no project and the reason written: the assistant decided
        if (!hasReason && !(projectAsk && projectAsk.pendingFor('task', id))) {
          const c = projectCandidates(`${t.title}\n${t.description || ''}\n${text}`);
          const bits = [];
          if (c.existing.length) bits.push(`פרויקטים קיימים שמתאימים: ${c.existing.slice(0, 4).map((x) => `${x.project.id} "${x.project.name_he}" (${x.why})`).join('; ')}`);
          if (c.named.length) bits.push(`נזכר פרויקט שעוד לא קיים: ${c.named.slice(0, 2).map((n) => `"${n.name}" (במקור: ${qt(n.quote)})`).join('; ')} - אסור ליצור אותו בעצמכם: הציעו אותו לבעלים (mesimot project propose "<שם>" --aliases <כינויים> --from email:<id>) והשאירו את המשימה ללא פרויקט עד לתשובתו`);
          if (!(c.skipped && !c.existing.length && !c.named.length)) // only a pending / rejected name: the task stays unassigned, no question
            add('project', id, `המשימה ${id} "${clip(t.title, 80)}" נוצרה בלי פרויקט (לא משויך).${src.kind !== 'none' ? ` במקור נכתב: ${qt(text)}.` : ''} לאיזה פרויקט היא שייכת? ${bits.join('. ')}${bits.length ? '.' : ''} אם באמת אין פרויקט, ציינו unassigned_reason וצרו שאלה לבעלים (mesimot attention add --kind question --task ${id}).`);
        }
      }
      // 5. language (created or updated)
      const lang = `${t.title} ${t.description || ''}`;
      const latin = (lang.match(/[A-Za-z]{3,}/g) || []).length;
      if (CYR.test(lang)) add('language', id, `בכותרת או בתיאור של המשימה ${id} יש כתב קירילי: "${clip(lang, 120)}". כל מה שנכתב באתר צריך להיות בעברית. נסחו מחדש בעברית.`);
      else if (!HEB.test(t.title) && /[A-Za-z]{3,}/.test(t.title)) add('language', id, `כותרת המשימה ${id} אינה בעברית: "${t.title}". נסחו אותה בעברית (לטינית רק בשמות, קודים ודגמים).`);
      else if (latin >= 5 && latin > (lang.match(/[א-ת]{2,}/g) || []).length) add('language', id, `התיאור של המשימה ${id} כמעט כולו בלועזית. נסחו אותו בעברית.`);
      if (!isNew) continue;

      // 3. dates: source_date and due_source are filled by code; a missing due date needs the assistant's judgement
      if (!t.source_date) {
        const when = src.kind === 'email' ? (src.email.forwarded_date || src.email.mail_date || src.email.received_at) : (src.kind === 'chat' ? src.chats[0].created_at : t.created_at);
        q('UPDATE tasks SET source_date=? WHERE id=?').run(when, id); log(runId, 'dates', id, `source_date הושלם בקוד: ${when}`, round, 'autofixed');
      }
      // no due date is fine: a due date only when the source names one or the owner set it (the owner's rule: never invented)

      // 2. requester
      if (!t.requester_id) add('requester', id, `למשימה ${id} "${clip(t.title, 80)}" לא הוגדר "מאת". ${src.kind === 'email' ? `השולח המקורי של המייל: ${senderOf(src.email).raw}.` : `במקור נכתב: ${qt(text)}.`} מי ביקש? (אם זה איש חדש, צרו אותו; אם הבעלים עצמו - הבעלים).`);
      else if (src.kind === 'email') {
        const s = senderOf(src.email);
        const exp = store.listPeople().find((p) => p.emails.includes(s.email));
        if (exp && exp.id !== t.requester_id && exp.role !== 'owner') add('requester', id, `המשימה ${id} נוצרה ממייל שנשלח במקור על ידי ${exp.name_he} (${s.email}), אבל "מאת" הוא ${t.requester}. תקנו את "מאת" לשולח המקורי, או הסבירו מדוע לא.`);
        else if (!exp && s.email && !internalAddr(s.email) && !q('SELECT 1 FROM people WHERE id=? AND (emails LIKE ? OR name_he=?)').get(t.requester_id, `%${s.email}%`, s.name || '\u0000')) {
          // the sender is unknown and the requester is someone else: ask
          add('requester', id, `השולח המקורי של המייל הוא ${s.raw}, ולא ${t.requester}. אם זה איש חדש, צרו אותו כאיש קשר ושייכו אליו את המשימה; אם "מאת" נכון, הסבירו.`);
        }
      } else if (src.kind === 'chat') {
        const nr = namedRequester(chatText);
        if (nr && nr.person && nr.person.id !== t.requester_id) add('requester', id, `בהודעה נכתב: ${qt(nr.quote)}. "מאת" במשימה ${id} הוא ${t.requester}, אבל מי שביקש הוא ${nr.person.name_he}. תקנו.`);
        else if (nr && !nr.person && t.requester_id === store.ownerId()) add('requester', id, `בהודעה נכתב: ${qt(nr.quote)}. "${nr.name}" אינו ברשימת האנשים, ו"מאת" במשימה ${id} הוא הבעלים. צרו את "${nr.name}" כאיש חלקי (mesimot person add --name ${nr.name} --status partial) והגדירו אותו כ"מאת".`);
      }

      // 6. duplicates of OPEN tasks
      for (const o of store.listTasks({ open: '1' }).filter((x) => x.id !== id)) {
        const sim = jaccard(t.title, o.title);
        if (sim < 0.6) continue;
        const decided = q("SELECT 1 FROM decisions WHERE run_id=? AND task_id=?").get(runId, o.id) || q("SELECT 1 FROM entity_decisions WHERE entity_type='dup' AND entity_id=? AND identity=?").get(id, `of:${o.id}`);
        if (!decided) add('duplicate', id, `המשימה החדשה ${id} "${clip(t.title, 80)}" דומה מאוד (${Math.round(sim * 100)}%) למשימה הפתוחה ${o.id} "${clip(o.title, 80)}" (${o.status}). החליטו במפורש: למזג (לסגור את אחת ולרשום סיבה), לקשר, או לציין שהן שונות (dup_checks: [{"task": ${id}, "of": ${o.id}, "verdict": "different", "reason": "..."}] או decisions על ${o.id}).`, `duplicate:${id}:${o.id}`);
      }
    }

    // 4. people named in the source: linked (requester/assignee/mention/participant) or dismissed, unknown ones created as partial
    // (import runs: people are created from the mail headers and linked by code; naming every person in a mail is not asked, it only cost re-prompts)
    if (srcText.trim() && (created.size || touched.length) && !(run && run.trigger === 'import')) {
      const linkedIds = new Set();
      for (const id of touched) { const t = task(id); if (t) { if (t.requester_id) linkedIds.add(t.requester_id); if (t.assignee_id) linkedIds.add(t.assignee_id); } }
      for (const e of emails) { for (const x of JSON.parse(e.participants || '[]')) { const pe = q('SELECT id FROM people WHERE emails LIKE ?').get(`%${String(x.email || '').toLowerCase()}%`); if (pe && x.email) linkedIds.add(pe.id); } }
      const mentioned = (pid) => q("SELECT 1 FROM mentions WHERE entity_type='person' AND entity_id=? AND ((source_type='chat' AND source_id IN (" + (chats.map((c) => c.id).join(',') || '0') + ")) OR (source_type='email' AND source_id IN (" + (emails.map((e) => e.id).join(',') || '0') + ")) OR (source_type='task' AND source_id IN (" + (touched.join(',') || '0') + ')))').get(pid);
      const dismissed = (name) => q("SELECT 1 FROM entity_decisions WHERE entity_type='name' AND entity_id=? AND identity=?").get(runId, String(name).toLowerCase());
      let n = 0;
      for (const f of namesIn(srcText)) {
        if (linkedIds.has(f.person.id) || mentioned(f.person.id) || dismissed(f.person.name_he) || dismissed(String(f.person.name_he).split(/\s+/)[0])) continue;
        if (++n > 3) break;
        add('people', null, `במקור נזכר ${f.person.name_he} (${[f.person.role_text, f.person.company].filter(Boolean).join(', ') || 'איש קשר'}): "${f.quote}". הוא לא קושר לאף משימה. קשרו אותו (מאת / אחראי / mentions) או אשרו שאינו רלוונטי (dismiss_names: [{"name": "${f.person.name_he}", "reason": "..."}]).`, `people:${f.person.id}`);
      }
      for (const u of unknownNames(chatText || srcText, { verbs: !!chatText }).slice(0, 3)) {
        if (dismissed(u.name) || store.listPeople().some((p) => String(p.name_he).split(/\s+/)[0] === u.name)) continue;
        add('people', null, `במקור נכתב: "${u.quote}". "${u.name}" לא קיים ברשימת האנשים. צרו אותו כאיש חלקי עם מה שידוע (mesimot person add --name ${u.name} --status partial --role-text "..."), קשרו אותו, או אשרו שאינו רלוונטי (dismiss_names).`, `people:new:${u.name}`);
      }
    }

    // 7. email source: chat report, attachments looked at, project facts attempted
    if (emails.length && run && !['reconcile', 'curator', 'pulse'].includes(run.trigger)) {
      const reported = run.trigger === 'import' || q("SELECT 1 FROM chat_messages WHERE author='claude' AND created_at >= ?").get(run.started_at); // imports report through the morning digest, not per thread
      if (!reported) add('email_report', null, `בעקבות המייל ${emails.map((e) => e.id).join(', ')} לא נשלח דיווח בצ׳אט. דווחו בקצרה: מה למדתם, מה נסגר או עודכן, מה נפתח (chat_message ב-apply).`);
      // every non-signature attachment ends with a summary, a project link and facts checked (facts_checked is set by `apply` files[] / facts with source file:ID)
      for (const e of emails) for (const f of q('SELECT id, original_name, project_id, summary, facts_checked, text_status, (SELECT COUNT(*) FROM chunks WHERE file_id=files.id) AS n FROM files WHERE email_id=? AND id <> COALESCE((SELECT file_id FROM emails WHERE id=?), 0)').all(e.id, e.id)) { // the exported mail file itself is the email, not an attachment
        const lacks = [];
        if (!f.summary) lacks.push('תקציר (2 עד 4 שורות)');
        if (!f.project_id || store.listProjects().find((p) => p.id === f.project_id)?.is_default) lacks.push('שיוך לפרויקט');
        if (!f.facts_checked) lacks.push('בדיקת נתונים לכרטיס הפרויקט (facts עם source "file:' + f.id + '" או facts_checked: true)');
        if (lacks.length) add('attachments', null, `הקובץ המצורף "${f.original_name}" (file ${f.id}, ${f.n} חלקי טקסט) של המייל ${e.id} חסר: ${lacks.join(', ')}. קראו אותו (mesimot show file ${f.id}; בקובץ גדול קראו לפי קטעים עם show chunk)${knowledge.textPoor(f.id) ? ' הטקסט שחולץ ממנו דל (תמונה, שרטוט או סריקה): פתחו את הקובץ עצמו עם כלי Read על view_path שמופיע ב-show file ותארו מה רואים.' : ''} ושלחו ב-apply: "files": [{"id": ${f.id}, "project": ..., "summary": "...", "facts_checked": true}] ו-"facts" עם הערכים החוזיים, התאריכים, מספרי המגרש/התוכנית והצדדים (עם source "file:${f.id}" וכן הסעיף או העמוד).`, `attachments:${f.id}`);
      }
      // the PASSPORT and the LATEST STATUS PER PROCESS: a mail that speaks about them needs an explicit update (or an explicit "nothing new")
      if (!run.profile_checked) {
        const em = emails.map((e) => ({ e, t: `${e.original_subject || e.subject || ''}\n${String(e.body_text || '').slice(0, 6000)}` })).find((x) => PROFILE_SIGNAL.test(x.t));
        if (em) { const m = PROFILE_SIGNAL.exec(em.t); add('profile', null, `במייל ${em.e.id} כתוב: "${quoteAt(em.t, m.index)}". זה נוגע לדרכון הפרויקט (בניינים, קומות, דירות חדשות/קיימות, מסלול, קבלן, אדריכל) או למצב של תהליך (תכנון, רישוי/עירייה, ביצוע, שיווק). עדכנו ב-apply: "profile": [{"project": ..., "<שדה>": ..., "as_of": "<תאריך המייל המקורי>", "source": "email:${em.e.id}"}] ו/או "statuses": [{"project": ..., "process": "design|permit|construction|marketing", "text": "<שורה אחת: איפה התהליך עומד>", "as_of": "<תאריך המייל>", "source": "email:${em.e.id}"}]. אם אין במייל שינוי לדרכון או לסטטוס: "profile_checked": true. ערך ישן מהקיים לא מחליף אותו (הקוד שומר אותו כהיסטוריה).`, 'profile:email'); }
      }
      if (!run.facts_checked) add('facts', null, `לא נבדקו נתונים לכרטיס הפרויקט מהמייל ${emails.map((e) => e.id).join(', ')}. הוציאו ממנו נתונים מתוארכים (facts: [...] ב-apply) או ציינו במפורש שאין (facts: [] ו-facts_checked: true).`);
    }

    // 8. protocols created in this run
    for (const e of q("SELECT entity_id FROM events WHERE run_id=? AND entity='protocol' AND action='create'").all(runId)) {
      const bad = q("SELECT id, text FROM protocol_items WHERE protocol_id=? AND kind='action' AND COALESCE(owner_name,'')='' AND owner_person_id IS NULL").all(e.entity_id);
      if (run && !run.profile_checked) add('profile', null, `פרוטוקול ${e.entity_id} נוצר. פרוטוקול הוא המקור הטוב ביותר למצב הפרויקט: עדכנו את הסטטוס האחרון של כל תהליך שנדון בו ("statuses": [{"project": ..., "process": "design|permit|construction|marketing", "text": "...", "as_of": "<תאריך הפגישה>", "source": "protocol:${e.entity_id}"}]) ונתוני דרכון אם נאמרו ("profile"), או "profile_checked": true אם לא עלה בו דבר כזה.`, `profile:protocol:${e.entity_id}`);
      if (bad.length) add('protocol', null, `בפרוטוקול ${e.entity_id} יש ${bad.length} סעיפי פעולה בלי אחראי: ${bad.slice(0, 3).map((b) => `"${clip(b.text, 60)}"`).join(', ')}. ציינו אחראי לכל סעיף, או סמנו owner "לא ידוע" במפורש.`, `protocol:${e.entity_id}`);
    }
    // 9. DON'T GIVE UP: a chat reply that says "not found / I don't have" is accepted only after the full search ladder (read from run_trace, not from the
    // agent's word): ask with expansions, the project card, for a question about a ROLE ("who is the structural engineer") the people of the project
    // (contact lists, correspondents, signatures), the attachments that match the question, the chat history, 3+ distinct phrasings.
    // If everything was tried and it is still not found, the reply must offer the next best step (who to ask, what to upload, a follow-up task).
    const tr = run ? q('SELECT kind, arg, extra FROM run_trace WHERE run_id=?').all(runId).map((r) => { let extra = null; try { extra = r.extra ? JSON.parse(r.extra) : null; } catch { extra = null; } return { ...r, extra }; }) : [];
    const asks = tr.filter((r) => r.kind === 'ask');
    // the people step: `project people` itself, or `ask` that ran it for a role question
    const peopleSteps = [...tr.filter((r) => r.kind === 'people').map((r) => r.extra || {}), ...asks.map((a) => a.extra?.people).filter(Boolean)];
    const pinnedPid = run ? pinnedProjectOf(run) : null;
    if (run && run.trigger === 'chat' && chats.length) {
      const replies = runReplies(run);
      const roleQ = isPeopleQuestion(chatText);
      if (NOTFOUND_RE.test(replies)) {
        const projects = new Set(asks.map((a) => a.extra?.project).filter(Boolean));
        for (const c of projectCandidates(chatText).existing) projects.add(c.project.id);
        if (pinnedPid) projects.add(pinnedPid);
        const emailIds = new Set(asks.flatMap((a) => a.extra?.emails || []));
        const seen = new Set([...asks.flatMap((a) => a.extra?.files || []), ...tr.filter((r) => r.kind === 'open_file').map((r) => +r.arg), ...tr.filter((r) => r.kind === 'open_chunk').map((r) => q('SELECT file_id FROM chunks WHERE id=?').get(+r.arg)?.file_id).filter(Boolean), ...peopleSteps.flatMap((p) => p.files || [])]);
        const phr = new Set([...asks.flatMap((a) => a.extra?.phrasings || []), ...tr.filter((r) => r.kind === 'search').map((r) => r.arg)].map((x) => String(x).trim().toLowerCase()));
        const found = peopleSteps.find((p) => p.matched > 0);
        const missing = [];
        if (!asks.length) missing.push('הריצו `mesimot ask "<השאלה>"` (הוא מרחיב את השאלה במילים נרדפות, כמו טרפו/שנאי ו-ערך/תמורה, ומחפש במיילים, בקבצים ובכרטיס הפרויקט)');
        if (projects.size && !asks.some((a) => a.extra?.project) && !tr.some((r) => r.kind === 'fact_list' || r.kind === 'project_show')) missing.push('קראו את כרטיס הפרויקט (`mesimot project show <פרויקט>` או `mesimot fact list --project ...`)');
        // a question about a role: the people of the project come BEFORE any attachment
        const needPeople = roleQ && projects.size && !peopleSteps.length;
        if (needPeople) missing.push(`השאלה היא על תפקיד / איש קשר בפרויקט: הריצו קודם \`mesimot project people ${[...projects][0]} --q "<השאלה>"\` (רשימות אנשי הקשר והיועצים של הפרויקט, מי כותב במיילים שלו, החתימות והנתונים). אל תפתחו קבצים מצורפים אחרים לפני כן`);
        if (!needPeople) {
          const unseen = relevantFiles(chatText, [...emailIds], [...projects], asks).filter((f) => !seen.has(f.id));
          if (unseen.length) missing.push(`לא נפתחו קבצים מצורפים שמתאימים לשאלה: ${unseen.map((f) => `${f.email_id ? `למייל ${f.email_id} ` : ''}מצורף קובץ ${f.id} "${clip(f.original_name, 50)}" (${f.n} חלקים)`).join('; ')}. חפשו בהם (\`mesimot ask\`, \`mesimot show file ID\`) לפני שאתם עונים`);
        }
        if (!tr.some((r) => r.kind === 'chat_list')) missing.push('עברו על היסטוריית הצ׳אט (`mesimot chat list`): ייתכן שהתשובה כבר נאמרה');
        if (phr.size < 3 && !(roleQ && peopleSteps.length)) missing.push(`נוסו רק ${phr.size} ניסוחי חיפוש שונים. נסו לפחות 3 (מילים נרדפות, שם הפרויקט, מספרי מגרש/תוכנית)`);
        if (found) add('notfound', null, `ענית שלא מצאת, אבל שלב אנשי הפרויקט מצא ${found.role ? `את ה${found.role}` : 'תשובה'}: ${(found.names || []).slice(0, 3).join(', ') || '(ראו את תוצאת project people)'}${found.fact ? ` (מקור ${found.fact.source})` : ''}. ענו לפי זה, עם השם, החברה ופרטי הקשר${found.fact ? `, ושמרו נתון: "facts": [${JSON.stringify(found.fact)}]` : ''}.`, 'notfound:people');
        else if (missing.length) add('notfound', null, `ענית שלא מצאת / שאין לך את המידע, אבל סולם החיפוש לא הושלם (לפי יומן הריצה):\n- ${missing.join('\n- ')}\nבצעו את הצעדים החסרים. אם נמצא: ענו, ציינו קובץ ועמוד, ושמרו נתון בכרטיס הפרויקט (facts עם source file:ID). רק אם עדיין אין: כתבו זאת ביושר.`, 'notfound:ladder');
        else if (!NEXT_STEP_RE.test(replies)) add('notfound', null, 'כל שלבי החיפוש בוצעו והמידע לא נמצא. תשובה כזו חייבת לכלול את הצעד הבא הטוב ביותר: את מי לשאול, איזה מסמך להעלות, או הצעה לפתוח משימת מעקב. הוסיפו אותו להודעה.', 'notfound:next');
      } else if (replies.trim()) {
        // FOUND A ROLE: the answer names what the people step found, and the project card does not have it yet: the code saves it (role -> person / company, with its source)
        for (const p of peopleSteps) {
          const f = p.fact;
          if (!f || !f.project || !f.key || !require('./projectpeople').replyNames(replies, p.names)) continue;
          const role = roleByName(f.key);
          if (knowledge.currentFacts(f.project).some((x) => matchesRole(x.key, role))) continue;
          try { knowledge.setFact(assistant, { project: f.project, key: f.key, value: f.value, as_of: f.as_of, source: f.source, topic: f.topic || 'people' }); log(runId, 'facts', null, `נשמר בכרטיס הפרויקט ${f.project}: ${f.key} = ${clip(f.value, 120)} (${f.source})`, round, 'autofixed'); } catch { /* the answer stands */ }
        }
      }
      // "I didn't check / didn't open it in depth": what can be checked is checked before answering (the re-prompt is the next gate round)
      const un = UNCHECKED_RE.exec(replies);
      if (un) add('unchecked', null, `בתשובה כתוב "${quoteAt(replies, un.index, 70)}". מה שאפשר לבדוק נבדק לפני שעונים: פתחו את המייל, הקובץ או הכרטיס (\`mesimot show ...\`, \`mesimot ask\`, \`mesimot project people\`), בדקו, ושלחו תשובה מלאה במקום זו, בלי לכתוב שלא בדקתם.`, 'unchecked');
      // "THE MAIL HAS NOT COME IN / CAME LATE": said only after looking at what really came in. The agent once answered "not in the system yet"
      // about a mail that had been there for 25 minutes (its search missed it), then "it just came in, a sync delay". The code shows the mail
      // of the last hours with the time each one came in, so the claim is checked against the record and not guessed.
      const allReplies = runReplies(run);
      const ma = MAIL_ABSENT_RE.exec(allReplies);
      if (ma && MAIL_WORD_RE.test(allReplies + '\n' + chatText)) {
        const hm = (iso) => new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', day: '2-digit', month: '2-digit', hour: '2-digit', minute: '2-digit', hour12: false }).format(new Date(iso));
        const recent = q(`SELECT id, direction, from_addr, to_addr, COALESCE(original_subject, subject) s, mail_date, received_at FROM emails
            WHERE received_at >= ? AND dup_of IS NULL ORDER BY received_at DESC LIMIT 20`).all(new Date(Date.now() - 12 * 3600000).toISOString());
        const list = recent.map((e) => `[email ${e.id}] ${e.direction === 'sent' ? `נשלח אל ${clip(e.to_addr || '', 40)}` : `מאת ${clip(e.from_addr || '', 40)}`} "${clip(e.s || '', 70)}": נשלח ${hm(e.mail_date || e.received_at)}, נכנס למערכת ${hm(e.received_at)}`).join('\n') || '(אין)';
        add('mail_absent', null, `בתשובה כתוב "${quoteAt(allReplies, ma.index, 70)}". לפני שכותבים שמייל לא נכנס או הגיע באיחור, בודקים ברשומות. אלה המיילים שנכנסו ב-12 השעות האחרונות, עם שעת הכניסה:\n${list}\nאם המייל ביניהם: פתחו אותו (\`mesimot show email ID\`), ענו לפיו, וכתבו מתי נכנס לפי הרשימה (אל תכתבו "הגיע עכשיו" או "באיחור" אם נכנס לפני השאלה). אם הוא באמת לא ביניהם: כתבו "לא מצאתי אותו במערכת" ובלי לנחש סיבה.`, 'mail_absent');
      }
      // A PINNED CHAT KNOWS ITS PROJECT / TASK: a reply that asks the owner which project or task he means is refused, unless he himself named another project
      if (run.pinned_task_id || pinnedPid) {
        const w = WHICH_RE.find((re) => re.test(replies));
        const otherNamed = projectCandidates(chatText).existing.some((c) => c.project.id !== pinnedPid);
        if (w && !otherNamed) {
          const m = w.exec(replies);
          const where = run.pinned_task_id ? `במשימה ${run.pinned_task_id}` : `בפרויקט ${pinnedPid}`;
          add('scope', run.pinned_task_id || null, `השאלה נשאלה בשיחה ${where}, וכל מה שנשאל שם הוא עליו. בתשובה נשאל "${quoteAt(replies, m.index, 70)}": אל תשאלו על איזה פרויקט או משימה מדובר. ענו על השאלה בהקשר הזה (ask ו-search כבר מוגבלים אליו).`, 'scope:which');
        }
      }
    }
    // 10. TASK-SCOPED CHAT: a message written in a task card gets a reply in that task's thread; the changes go to THAT task (another task only when the reply says so);
    // a reply that claims a change must be backed by an action; "send to everyone" is not enabled: drafts and an honest answer instead.
    if (run && run.trigger === 'chat' && run.pinned_task_id) {
      const tid = run.pinned_task_id, T = task(tid);
      const owners = q("SELECT text FROM chat_messages WHERE author='owner' AND scope='task' AND task_id=? AND created_at >= ?").all(tid, run.started_at).map((r) => r.text).join('\n');
      const replies = runReplies(run, " AND scope='task' AND task_id=?", [tid]);
      if (!replies.trim()) add('task_chat', tid, `בכרטיס המשימה ${tid}${T ? ` "${clip(T.title, 60)}"` : ''} נכתבה הודעה אליך ולא נשלחה תשובה בשיחה של המשימה. ענו (mesimot chat send --text "...": התשובה נכנסת אוטומטית לשיחה של המשימה): ציינו בדיוק מה שונה, או ענו על השאלה.`, 'task_chat:reply');
      else {
        const evs2 = q("SELECT entity_id, action, field FROM events WHERE run_id=? AND entity='task' AND actor_id=?").all(runId, assistant);
        const others = [...new Set(evs2.filter((e) => e.entity_id !== tid).map((e) => e.entity_id))];
        const unnamed = others.filter((id) => !new RegExp(`(^|\\D)${id}(\\D|$)`).test(replies) && !(task(id) && replies.includes(clip(task(id).title, 25).replace('…', ''))));
        if (unnamed.length) add('task_chat', tid, `בשיחה על משימה ${tid} שונו גם משימות אחרות (${unnamed.join(', ')}) ובתשובה לא נאמר זאת. שינוי במשימה אחרת מותר רק כשהבעלים ביקש, והתשובה חייבת לציין אותה במפורש (מספר וכותרת). אם לא התכוונתם, בטלו את השינוי.`, 'task_chat:others');
        const claims = /(עדכנתי|שיניתי|הזזתי|דחיתי|הקדמתי|הוספתי|סגרתי|שייכתי|שיבצתי|פיצלתי|רשמתי|העברתי|מחקתי|הסרתי)/.test(replies);
        const did = evs2.some((e) => e.entity_id === tid) || q("SELECT 1 FROM events WHERE run_id=? AND actor_id=? AND entity IN ('note','draft','task','outbox')").get(runId, assistant);
        if (claims && !did) add('task_chat', tid, `בתשובה כתוב ששיניתם משהו במשימה ${tid}, אבל לא נרשמה שום פעולה על המשימה בהרצה הזו. בצעו את השינוי בפועל (mesimot apply / task update / note add), או תקנו את התשובה.`, 'task_chat:claim');
        if (/(שלח|תשלח|שלחי|תזכיר|תעדכן|תכתוב)[^\n]{0,40}(לכולם|לכל מי|לנמענים|לאנשים|למי שמוזכר|לצד השני)/.test(owners)) {
          const drafted = q('SELECT 1 FROM drafts WHERE task_id=? AND created_at >= ?').get(tid, run.started_at);
          if (!drafted || !/(עדיין לא|טרם|לא מופעל|לא זמין|אינו מופעל)/.test(replies)) add('task_chat', tid, 'הבעלים ביקש לשלוח משהו לאנשים אחרים. המערכת לא שולחת דוא״ל לאף אחד חוץ מהבעלים (עדיין לא מופעל). ענו זאת במפורש, והכינו טיוטה לכל נמען (mesimot draft add --task ' + tid + ' --text "אל: שם <כתובת>\\n...") עם שמות וכתובות מהמשתתפים במיילים של המשימה, כדי שהבעלים יעתיק.', 'task_chat:outward');
        }
      }
    }
    // 11. ENTITY-SCOPED CHAT (project / person / protocol / calendar day): a reply in that thread, and a claimed change is backed by a logged action
    if (run && run.trigger === 'chat' && run.pinned_ref && !run.pinned_task_id) {
      const ref = run.pinned_ref;
      const replies = runReplies(run, " AND scope='entity' AND scope_ref=?", [ref]);
      if (!replies.trim()) add('entity_chat', null, `בשיחה של ${ref} נכתבה הודעה אליך ולא נשלחה תשובה בשיחה הזו. ענו (mesimot chat send --text "...": התשובה נכנסת אוטומטית לשיחה): ציינו בדיוק מה שונה (ישן -> חדש), או ענו על השאלה.`, 'entity_chat:reply');
      else {
        const claims = /(עדכנתי|שיניתי|הזזתי|דחיתי|הקדמתי|הוספתי|שייכתי|העברתי|מיזגתי|מחקתי|הסרתי|שיניתי את השם|צבעתי|רשמתי|תיקנתי)/.test(replies);
        const did = q("SELECT 1 FROM events WHERE run_id=? AND actor_id=? AND entity<>'chat'").get(runId, assistant);
        if (claims && !did) add('entity_chat', null, `בתשובה כתוב ששיניתם משהו ב-${ref}, אבל לא נרשמה שום פעולה בהרצה הזו. בצעו את השינוי בפועל (mesimot apply / CLI) או תקנו את התשובה. מחיקה לצמיתות נעשית רק דרך mesimot confirm ... ואישור הבעלים.`, 'entity_chat:claim');
      }
    }
    // 12. WRITING STYLE: a mail draft refused by the style gate (lib/writingstyle.js) must be written again in this run; the refusal itself told what to fix
    if (run) {
      const ref = q("SELECT at, detail FROM gate_log WHERE run_id=? AND code='style' AND detail LIKE 'refused:%' ORDER BY id DESC LIMIT 1").get(runId);
      if (ref) {
        const redone = q("SELECT 1 FROM events WHERE run_id=? AND actor_id=? AND created_at >= ? AND ((entity='outbox' AND action IN ('create','update')) OR (entity='task' AND action='draft'))").get(runId, assistant, ref.at);
        if (!redone) add('style', null, `טיוטת המייל נדחתה בבדיקת הסגנון ולא נכתבה מחדש: ${clip(ref.detail, 300)}. הריצו \`mesimot style for --to "<הנמענים>"\`, כתבו מחדש בסגנון (פתיחה, אורך, בלי נוסחאות רשמיות ובלי חתימה אם כך כתוב) ושמרו שוב (outbox draft / draft add). אם הבעלים ביקש במפורש נוסח ארוך: --long.`, 'style:redo');
      }
    }
    // 13. ALWAYS A TASK: a mail the owner's filter marks "task" must end linked to a task (created from it, or an open task it updates); after the last round the code creates one
    for (const e of emails) {
      if (e.filter_action !== 'task') continue;
      if (q('SELECT 1 FROM task_emails WHERE email_id=? UNION SELECT 1 FROM tasks WHERE source_email_id=?').get(e.id, e.id)) continue;
      const sub = clip(e.original_subject || e.subject || '', 80);
      V.push({ code: 'always_task', task_id: null, email_id: e.id, key: `always_task:${e.id}`,
        question: `מייל ${e.id} "${sub}" מ-${senderOf(e).email}: לפי כלל סינון של הבעלים ("תמיד משימה") כל מייל כזה חייב להסתיים במשימה. צרו משימה (source email = ${e.id}) או קשרו את המייל למשימה הפתוחה שהוא מעדכן.` });
    }
    return V;
  }
  // the owner's "always a task" rule after the last round: the code opens the task itself (subject as the title, the sender as requester), marked for review
  function autoTask(runId, v, round) {
    const e = q('SELECT * FROM emails WHERE id=?').get(v.email_id); if (!e) return false;
    if (q('SELECT 1 FROM task_emails WHERE email_id=? UNION SELECT 1 FROM tasks WHERE source_email_id=?').get(e.id, e.id)) return true;
    const from = senderOf(e).email; const person = from && store.listPeople().find((p) => (p.emails || []).some((x) => String(x).toLowerCase() === from));
    const title = clip(String(e.original_subject || e.subject || '').replace(/^\s*((RE|FW|FWD|השב|העבר)\s*:\s*)+/i, '').trim() || `מייל מ-${person ? person.name_he : from}`, 150);
    const b = { title, source_email_id: e.id }; if (e.project_id) b.project = e.project_id; if (person) b.requester = person.id;
    const t = store.createTask(store.assistantId(), b);
    q('UPDATE tasks SET needs_review=1 WHERE id=?').run(t.id);
    log(runId, 'always_task', t.id, v.question, round, 'autofixed');
    return true;
  }

  // ---------- the loop's bookkeeping
  const keyOf = (v) => `${v.code}|${v.key}`;
  function questionText(violations, round) {
    return `TRIGGER: validation gate, round ${round} of 2 (no one is waiting). The code checked what you just did and found problems. Each one quotes the source. Re-check and fix ALL of them in ONE \`mesimot apply\` call (or the CLI), then finish with \`mesimot run-summary\`. Do not repeat things already done.\n\n${violations.map((v, i) => `${i + 1}. [${CODES[v.code] || v.code}] ${v.question}`).join('\n\n')}`;
  }
  // after the last round: accept, but make it visible
  function accept(runId, violations, round) {
    // an import run never adds attention items per email: what stays open is logged and summarised once in the import digest
    const inImport = q("SELECT 1 FROM claude_runs WHERE id=? AND import_id IS NOT NULL").get(runId);
    for (const v of violations) {
      if (v.code === 'always_task') { try { if (autoTask(runId, v, round)) continue; } catch { /* logged as accepted below */ } }
      log(runId, v.code, v.task_id, v.question, round, 'accepted');
      if (v.task_id) q('UPDATE tasks SET needs_review=1 WHERE id=?').run(v.task_id);
      // no attention item: the task itself carries the "דורש בדיקה" badge, and the attention list stays short
      void inImport;
    }
  }
  const logRaised = (runId, violations, round) => { for (const v of violations) log(runId, v.code, v.task_id, v.question, round, 'raised'); };
  const logResolved = (runId, prev, now2, round) => {
    const still = new Set(now2.map(keyOf));
    for (const v of prev) if (!still.has(keyOf(v))) log(runId, v.code, v.task_id, v.question, round, 'resolved');
  };
  function stats(days = 30) {
    const since = new Date(Date.now() - days * 86400000).toISOString();
    return q("SELECT code, SUM(outcome='raised' AND round=0) AS raised, SUM(outcome='resolved') AS resolved, SUM(outcome='accepted') AS accepted, SUM(outcome='autofixed') AS autofixed FROM gate_log WHERE at >= ? GROUP BY code ORDER BY raised DESC").all(since).map((r) => ({ ...r, label: CODES[r.code] || r.code }));
  }

  // ---------- other jobs: pulse message, curator
  function checkMessage(text, items) {
    const V = [];
    const lines = String(text).split('\n').filter((l) => l.trim());
    if (CYR.test(text)) V.push({ code: 'message', key: 'cyr', question: 'ההודעה מכילה כתב קירילי. כתבו אותה מחדש בעברית בלבד.' });
    else if (!HEB.test(text)) V.push({ code: 'message', key: 'lang', question: 'ההודעה אינה בעברית. כתבו אותה בעברית.' });
    if (lines.length > 5) V.push({ code: 'message', key: 'long', question: `ההודעה ארוכה (${lines.length} שורות). קצרו ל-1 עד 4 שורות, הכי חשוב קודם.` });
    if (items.length && !/\/(task|email|projects)\/\d+/.test(text)) V.push({ code: 'message', key: 'links', question: 'בהודעה אין קישורים. הוסיפו לכל פריט את הקישור שניתן (כתובת מלאה).' });
    return V;
  }
  function checkCurator(runId, { wordsAfter, limit }) {
    const V = [];
    const run = q('SELECT started_at FROM claude_runs WHERE id=?').get(runId);
    for (const p of store.listProjects().filter((x) => x.status === 'פעיל' && !x.is_default)) {
      const upd = q("SELECT 1 FROM events WHERE run_id=? AND entity='project' AND entity_id=? AND field='summary_he'").get(runId, p.id);
      if (!upd) V.push({ code: 'summary', task_id: null, key: `summary:${p.id}`, question: `התקציר של הפרויקט ${p.id} "${p.name_he}" לא רוענן. כתבו תקציר מעודכן (3 עד 6 שורות) ב-projects של apply.` });
      else if (CYR.test(p.summary_he || '')) V.push({ code: 'summary', task_id: null, key: `summary:${p.id}`, question: `התקציר של הפרויקט ${p.id} מכיל כתב קירילי. כתבו אותו בעברית.` });
    }
    if (wordsAfter > limit * 1.3) V.push({ code: 'memory', task_id: null, key: 'memory', question: `קבצי הזיכרון עדיין ארוכים (${wordsAfter} מילים, היעד כ-${limit}). קצרו אותם: מזגו כפילויות והסירו פריטים לא עדכניים.` });
    // (the curator no longer posts to the chat: its report is the run summary)
    return V;
  }

  return { check, checkMessage, checkCurator, questionText, accept, logRaised, logResolved, log, stats, relevantFiles, projectCandidates, namesIn, unknownNames, namedRequester, jaccard, CODES };
}

module.exports = { createGate, CODES, PROFILE_SIGNAL };
