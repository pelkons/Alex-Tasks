'use strict';
// THE PEOPLE OF A PROJECT: who works on it, from the project's own mail (code, no model call).
// "Who is the structural engineer / the lawyer / the architect of the project?" is answered from four sources, in this order:
//   1. the project's contact lists (attachments named "אנשי קשר", "רשימת יועצים", "טלפונים", "members"...): the row that names the role;
//   2. the people and companies in the project's mail (from / to / cc of the newest message, counted, most recent first), grouped by organisation (domain);
//   3. their signatures and the people list (role, company, phones);
//   4. the project facts.
// `ask` adds this step by itself when the question is about a role or "who"; `mesimot project people <project> [--role ...]` runs it alone.
// A role found with a source comes back with a ready project fact (role -> person / company, with the file or email it came from).
const { wordRe } = require('./entities');

// role groups: the label (also the fact key) and the words that name it (Hebrew, English, Russian). `not`: words that make a row another role ("אדריכלות נוף" is landscape)
const ROLES = [
  { key: 'structural', label: 'קונסטרוקטור', terms: ['קונסטרוק', 'מהנדס מבנים', 'מהנדסת מבנים', 'מתכנן שלד', 'structural', 'structure engineer', 'constructor', 'конструктор'] },
  { key: 'landscape', label: 'אדריכל נוף', terms: ['אדריכל נוף', 'אדריכלות נוף', 'אדריכלית נוף', 'landscape'] },
  { key: 'interior', label: 'מעצב פנים', terms: ['עיצוב פנים', 'מעצב פנים', 'מעצבת פנים', 'אדריכלות פנים', 'אדריכלית פנים', 'interior'] },
  { key: 'architect', label: 'אדריכל', terms: ['אדריכל', 'ארכיטקט', 'architect', 'архитектор'], not: ['נוף', 'פנים', 'landscape', 'interior'] },
  { key: 'lawyer', label: 'עורך דין', terms: ['עו"ד', 'עוה"ד', 'עורך דין', 'עורכת דין', 'עורכי דין', 'עורכי הדין', 'עורך הדין', 'משפטי', 'משפטית', 'יועמ"ש', 'legal', 'lawyer', 'attorney', 'advocate', 'юрист', 'адвокат'] },
  { key: 'supervisor', label: 'מפקח', terms: ['מפקח', 'פיקוח', 'supervisor', 'supervision', 'inspector', 'технадзор'] },
  { key: 'contractor', label: 'קבלן', terms: ['קבלן', 'contractor', 'подрядчик'] },
  { key: 'pm', label: 'מנהל פרויקט', terms: ['מנהל פרויקט', 'מנהלת פרויקט', 'מנהל הפרויקט', 'מנהלת הפרויקט', 'ניהול פרויקט', 'ניהול הפרויקט', 'project manager'] },
  { key: 'safety', label: 'ממונה בטיחות', terms: ['ממונה בטיחות', 'ממונה על הבטיחות', 'safety officer'] },
  { key: 'fire', label: 'יועץ בטיחות אש', terms: ['בטיחות אש', 'כיבוי אש', 'fire'] },
  { key: 'electrical', label: 'יועץ חשמל', terms: ['חשמל', 'electrical', 'электрик'] },
  { key: 'plumbing', label: 'יועץ אינסטלציה', terms: ['אינסטלצי', 'אינסטלטור', 'סניטרי', 'plumbing', 'sanitary'] },
  { key: 'hvac', label: 'יועץ מיזוג', terms: ['מיזוג', 'hvac', 'air condition'] },
  { key: 'protection', label: 'יועץ מיגון', terms: ['מיגון', 'ממ"ד', 'protection'] },
  { key: 'green', label: 'יועץ בנייה ירוקה', terms: ['בנייה ירוקה', 'בניה ירוקה', 'תרמי', 'green building'] },
  { key: 'accessibility', label: 'יועץ נגישות', terms: ['נגישות', 'accessibility'] },
  { key: 'acoustics', label: 'יועץ אקוסטיקה', terms: ['אקוסטי', 'acoustic'] },
  { key: 'soil', label: 'יועץ קרקע', terms: ['יועץ קרקע', 'הנדסת קרקע', 'ביסוס', 'גיאוטכני', 'geotechnical', 'soil'] },
  { key: 'hydrology', label: 'הידרולוג', terms: ['הידרולוג', 'hydrolog'] },
  { key: 'traffic', label: 'יועץ תנועה', terms: ['יועץ תנועה', 'תנועה', 'traffic'] },
  { key: 'surveyor', label: 'מודד', terms: ['מודד', 'מדידות', 'surveyor'] },
  { key: 'appraiser', label: 'שמאי', terms: ['שמאי', 'שמאות', 'appraiser'] },
  { key: 'radiation', label: 'יועץ קרינה', terms: ['קרינה', 'radiation'] },
  { key: 'elevator', label: 'יועץ מעליות', terms: ['מעליות', 'מעלית', 'elevator'] },
  { key: 'planning_control', label: 'בקרת תכנון', terms: ['בקרת תכנון', 'בקר תכנון'] },
  { key: 'agronomist', label: 'אגרונום', terms: ['אגרונום', 'arborist'] },
];
// "who" questions and the words for the people of a project in general
const WHO_RE = /(?:^|[\s,.;:!?(])(?:ו?מי|מיהו|מיהי|кто|who)(?=[\s,.;:!?)]|$)|אנשי\s+(?:ה)?קשר|בתכתובת|בהתכתבות|יועצי\s+הפרויקט|יועצים\s+של|contacts?\b/iu;
const CONTACT_FILE_RE = /אנשי\s*(?:ה)?קשר|רשימת\s*(?:ה)?(?:יועצים|טלפונים|אנשי|מתכננים|ספקים|קבלנים)|יועצים|טלפונים|מתכננים|contacts?|members|directory|phone\s*list|consultants/i;
const FREE_MAIL = /^(?:gmail|googlemail|outlook|hotmail|live|msn|yahoo|ymail|walla|icloud|me|aol|proton|protonmail|netvision|012|013|bezeqint|zahav|inbox|mail|gmx)\./i;
const EMAIL_RE = /[A-Za-z0-9._%+-]+@[A-Za-z0-9.-]+\.[A-Za-z]{2,}/g;
const PHONE_RE = /(?:\+972[\s-]?|0)(?:[23489]|5\d|7\d)[\s-]?\d{3}[\s-]?\d{4}\b/g;

const norm = (s) => String(s ?? '').replace(/[״“”]/g, '"').replace(/[׳’`]/g, "'");
const esc = (s) => String(s).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// a role word at the start of a word (Hebrew prefixes ו ה ב ל מ ש כ allowed), any ending: "הקונסטרוקטור", "קונסטרוקציה", "Architects"
const termRe = (t) => new RegExp(`(?<![\\p{L}])(?:[ובלמהכש]{1,2})?${esc(norm(t)).replace(/ /g, '\\s+(?:ה)?')}`, 'iu');
const matchesRole = (text, role) => { const t = norm(text); return !!role && role.terms.some((x) => termRe(x).test(t)) && !(role.not || []).some((x) => termRe(x).test(t)); };
function detectRole(text) {
  const t = norm(text);
  if (!t.trim()) return null;
  const hit = ROLES.find((r) => matchesRole(t, r));
  if (hit) return hit;
  // "יועץ X" with X not in the list: a role of its own, matched by its own word
  const m = /(?:^|[\s,.;:!?(])(?:ה|ל|ו)?יוע(?:ץ|צת|צי)\s+(?:ה)?([\p{L}"']{3,})/u.exec(t);
  if (m && !/^(של|את|על|הפרויקט|פרויקט|שלנו)$/.test(m[1])) return { key: 'other', label: `יועץ ${m[1]}`, terms: [m[1].replace(/^ה/, '')] };
  return null;
}
const roleByName = (s) => { const t = String(s || '').trim(); if (!t) return null; return ROLES.find((r) => r.key === t.toLowerCase() || r.label === t) || detectRole(t) || { key: 'other', label: t, terms: [t] }; };
const isPeopleQuestion = (text) => !!detectRole(text) || WHO_RE.test(String(text || ''));
const domainOf = (e) => String(e || '').toLowerCase().split('@')[1] || '';
const orgKeyOf = (e) => { const d = domainOf(e); return !d || FREE_MAIL.test(d) ? String(e).toLowerCase() : d; };
const day = (s) => String(s || '').slice(0, 10);
const clip = (s, n) => { const t = String(s ?? '').replace(/\s+/g, ' ').trim(); return t.length > n ? t.slice(0, n) + '…' : t; };

function createProjectPeople({ db, store, knowledge }) {
  const q = (sql) => db.prepare(sql);
  const cfg = () => { try { return require('./config').get(); } catch { return {}; } };
  function ownAddresses() {
    const c = cfg(); const set = new Set();
    for (const e of [...(c.owner?.emails || []), c.owner?.work_email]) if (e) set.add(String(e).toLowerCase());
    for (const p of store.listPeople().filter((x) => x.role === 'owner' || x.role === 'assistant')) for (const e of p.emails || []) set.add(String(e).toLowerCase());
    return set;
  }
  const internalDomains = () => { const c = cfg(); return new Set([...(c.owner?.emails || []), c.owner?.work_email].filter(Boolean).map(domainOf).concat((c.internal_domains || []).map((d) => String(d).toLowerCase().replace(/^@/, '')))); };

  // ---- 2. who writes about this project: the participants of the newest message of each mail, counted per address and per organisation
  function correspondents(projectId, { limit = 2500 } = {}) {
    const mine = ownAddresses(), internal = internalDomains();
    const rows = q(`SELECT id, from_addr, forwarded_from, to_addr, participants, COALESCE(forwarded_date, mail_date, received_at) AS d FROM emails WHERE project_id=? AND dup_of IS NULL ORDER BY COALESCE(forwarded_date, mail_date, received_at) DESC LIMIT ?`).all(projectId, limit);
    const now = Date.now();
    const byAddr = new Map(), mailsByOrg = new Map();
    for (const r of rows) {
      let parts = []; try { parts = JSON.parse(r.participants || '[]').filter((x) => !x.msg_index); } catch { parts = []; }
      if (!parts.length) { // older mail without participants: the headers
        const from = /<([^>]+)>/.exec(r.forwarded_from || r.from_addr || '')?.[1] || (String(r.forwarded_from || r.from_addr || '').match(EMAIL_RE) || [])[0];
        if (from) parts.push({ role: 'from', email: from, name: String(r.forwarded_from || r.from_addr || '').replace(/<[^>]*>/, '').replace(/["']/g, '').trim() });
        for (const e of String(r.to_addr || '').match(EMAIL_RE) || []) parts.push({ role: 'to', email: e, name: '' });
      }
      const age = Math.max(0, (now - Date.parse(r.d || 0)) / 86400000);
      const w = 1 / (1 + age / 120); // recent mail counts more
      const seen = new Set();
      for (const p of parts) { const e = String(p.email || '').toLowerCase().trim(); if (e.includes('@')) { const k = orgKeyOf(e); if (!mailsByOrg.has(k)) mailsByOrg.set(k, new Set()); mailsByOrg.get(k).add(r.id); } }
      for (const p of parts) {
        const email = String(p.email || '').toLowerCase().trim();
        if (!email || !email.includes('@') || mine.has(email) || seen.has(email)) continue;
        seen.add(email);
        const e = byAddr.get(email) || { email, name: '', from: 0, to: 0, cc: 0, mails: 0, last: '', last_email: null, score: 0 };
        if (!e.name && p.name && !/@/.test(p.name)) e.name = String(p.name).trim();
        const role = p.role === 'from' ? 'from' : p.role === 'cc' ? 'cc' : 'to';
        e[role]++; e.mails++; e.score += w * (role === 'from' ? 3 : role === 'to' ? 2 : 1);
        if (!e.last || String(r.d) > e.last) { e.last = String(r.d || ''); e.last_email = r.id; }
        if (role === 'from' && (e.sent || (e.sent = [])).length < 3) e.sent.push(r.id); // rows come newest first: the newest mails this address sent
        byAddr.set(email, e);
      }
    }
    const people = store.listPeople();
    const personOf = (email) => people.find((p) => (p.emails || []).some((x) => String(x).toLowerCase() === email));
    const orgs = new Map();
    for (const a of byAddr.values()) {
      const key = orgKeyOf(a.email);
      const o = orgs.get(key) || { key, domain: FREE_MAIL.test(domainOf(a.email)) ? null : domainOf(a.email), internal: internal.has(domainOf(a.email)), people: [], mails: new Set(), score: 0, last: '', last_email: null, company: null, role: null, phones: [] };
      const per = personOf(a.email);
      o.people.push({ name: per ? per.name_he : (a.name || a.email), email: a.email, person_id: per ? per.id : null, role: per ? (per.role_text || null) : null, from: a.from, to: a.to, cc: a.cc, mails: a.mails, last: day(a.last) });
      if (per) { if (!o.company && per.company) o.company = per.company; if (!o.role && per.role_text) o.role = per.role_text; for (const ph of per.phones || []) if (!o.phones.includes(ph)) o.phones.push(ph); }
      o.score += a.score; if (!o.last || a.last > o.last) { o.last = a.last; o.last_email = a.last_email; }
      o.mails.add(a.email); o.sent = [...(o.sent || []), ...(a.sent || [])]; orgs.set(key, o);
    }
    // the number of mails per organisation (not the sum over its people)
    return [...orgs.values()].map((o) => ({ ...o, mails: mailsByOrg.get(o.key)?.size || 0, last: day(o.last), people: o.people.sort((a, b) => b.mails - a.mails).slice(0, 4) })).sort((a, b) => b.score - a.score);
  }

  // ---- 3. the signature of the newest mail an organisation sent about the project (people list first: role, company, phones)
  function signatureOf(projectId, org) {
    const sig = require('./signatures');
    const ids = [...new Set(org.sent || [])].sort((a, b) => b - a).slice(0, 3);
    const one = q('SELECT id, from_addr, forwarded_from, body_text, COALESCE(forwarded_date, mail_date, received_at) AS d FROM emails WHERE id=?');
    for (const r of ids.map((id) => one.get(id)).filter(Boolean)) {
      const raw = String(r.forwarded_from || r.from_addr || '');
      const from = (/<([^>]+)>/.exec(raw)?.[1] || (raw.match(EMAIL_RE) || [])[0] || '').toLowerCase();
      const name = raw.replace(/<[^>]*>/, '').replace(/["']/g, '').trim();
      const o = { names: [...new Set([name, ...org.people.filter((x) => x.email === from && x.name !== from).map((x) => x.name)])].filter(Boolean), from };
      let ex = null;
      try { ex = sig.extract({ text: r.body_text }, o); if (!ex) { const h = q('SELECT html FROM email_html WHERE email_id=? AND state=1').get(r.id); if (h) ex = sig.extract({ text: '', html: h.html }, o); } } catch { ex = null; }
      if (!ex || !ex.block) continue;
      // the role / company the signature reader already took from this block (model answer cached by hash)
      let cached = null; try { const c = q('SELECT result FROM signature_cache WHERE hash=?').get(ex.hash); cached = c ? JSON.parse(c.result) : null; } catch { cached = null; }
      return { email_id: r.id, date: day(r.d), block: clip(ex.block.split('\n').filter(Boolean).slice(0, 8).join(' | '), 260), role: ex.role || cached?.role || null, company: ex.company || cached?.company || null, phones: ex.phones || [] };
    }
    return null;
  }

  // ---- 1. the project's contact lists: attachments of its mail (or files named after it) whose name says they list people
  function contactFiles(projectId) {
    const p = store.listProjects().find((x) => x.id === projectId);
    const names = p ? [p.name_he, ...(p.aliases || [])].filter((x) => x && [...String(x)].length >= 3) : [];
    const byProject = q(`SELECT f.id, f.original_name, f.email_id, COALESCE(e.forwarded_date, e.mail_date, e.received_at, f.created_at) AS d FROM files f LEFT JOIN emails e ON e.id=f.email_id
      WHERE (f.project_id=? OR e.project_id=?) AND COALESCE(f.discarded,0)=0 ORDER BY d DESC LIMIT 4000`).all(projectId, projectId);
    const byName = names.length ? q(`SELECT f.id, f.original_name, f.email_id, COALESCE(e.forwarded_date, e.mail_date, e.received_at, f.created_at) AS d FROM files f LEFT JOIN emails e ON e.id=f.email_id
      WHERE (${names.map(() => 'f.original_name LIKE ?').join(' OR ')}) ORDER BY d DESC LIMIT 200`).all(...names.map((n) => `%${n}%`)) : [];
    const seen = new Set();
    return [...byProject, ...byName].filter((f) => CONTACT_FILE_RE.test(f.original_name || '') && !seen.has(f.id) && seen.add(f.id)).sort((a, b) => String(b.d).localeCompare(String(a.d))).slice(0, 6);
  }
  // the rows of a contact list: lines with an address or a phone (the header line is kept to tell the columns)
  function contactRows(files, role, { max = 10 } = {}) {
    const out = [], seen = new Set();
    for (const f of files) {
      const chunks = q('SELECT id, page, text FROM chunks WHERE file_id=? ORDER BY idx LIMIT 30').all(f.id);
      let header = null;
      for (const c of chunks) for (const line of String(c.text || '').split('\n')) {
        const l = line.replace(/,{2,}/g, ', ').replace(/\s+/g, ' ').replace(/^[,\s]+|[,\s]+$/g, '');
        if (!l) continue;
        if (!header && /(שם|name)/i.test(l) && /(מקצוע|תפקיד|תחום|חברה|role|company|title|profession)/i.test(l) && !EMAIL_RE.test(l)) { header = clip(l, 160); continue; }
        EMAIL_RE.lastIndex = 0;
        const emails = l.match(EMAIL_RE) || [], phones = l.match(PHONE_RE) || [];
        if (!emails.length && !phones.length) continue;
        if (role && !matchesRole(l, role)) continue;
        const k = l.toLowerCase(); if (seen.has(k)) continue; seen.add(k);
        out.push({ file_id: f.id, file: f.original_name, date: day(f.d), page: c.page ?? null, header, row: clip(l, 240), emails: emails.map((e) => e.toLowerCase()), phones, name: clip(l.split(/[,|\t]/)[0], 60) });
        if (out.length >= max) return out;
      }
    }
    return out;
  }
  // lines in the project's own mail bodies that name the role next to an address or a phone ("הקונסטרוקטור: ... 050-...")
  function mailLines(projectId, role, { max = 4 } = {}) {
    if (!role) return [];
    const like = role.terms.filter((t) => [...t].length >= 4).slice(0, 6);
    if (!like.length) return [];
    const rows = q(`SELECT id, body_text, COALESCE(forwarded_date, mail_date, received_at) AS d FROM emails WHERE project_id=? AND dup_of IS NULL AND (${like.map(() => 'body_text LIKE ?').join(' OR ')}) ORDER BY d DESC LIMIT 60`).all(projectId, ...like.map((t) => `%${t}%`));
    const out = [];
    for (const r of rows) for (const line of String(r.body_text || '').split('\n')) {
      if (!matchesRole(line, role) || line.length > 300) continue;
      EMAIL_RE.lastIndex = 0;
      if (!EMAIL_RE.test(line) && !PHONE_RE.test(line)) continue;
      out.push({ email_id: r.id, date: day(r.d), line: clip(line, 220) });
      if (out.length >= max) return out;
    }
    return out;
  }

  // the whole step. role: a group from ROLES, a word ("אדריכל"), or null (then taken from the question)
  function find({ project, role = null, q: question = '', limit = 8 } = {}) {
    const p = store.findProject(project);
    const r = role ? roleByName(role) : detectRole(question);
    const orgs = correspondents(p.id);
    const files = contactFiles(p.id);
    const rows = contactRows(files, r, { max: r ? 8 : 14 });
    const facts = knowledge.currentFacts(p.id).filter((f) => (r ? matchesRole(`${f.key} ${f.value}`, r) : f.topic === 'people')).slice(0, 6)
      .map((f) => ({ key: f.key, value: clip(f.value, 220), as_of: f.as_of_date, source: `${f.source_type}${f.source_id ? ':' + f.source_id : ''}` }));
    let lines = [];
    // signatures: the organisations a contact row points at, and the most active outside ones
    const pointed = new Set(rows.flatMap((x) => x.emails.map(orgKeyOf)));
    const sigFor = new Set([...orgs.filter((o) => pointed.has(o.key)).map((o) => o.key), ...orgs.filter((o) => !o.internal).slice(0, r ? 6 : 8).map((o) => o.key)]);
    for (const o of orgs) if (sigFor.has(o.key)) { o.signature = signatureOf(p.id, o); if (o.signature) { o.company = o.company || o.signature.company; o.role = o.role || o.signature.role; for (const ph of o.signature.phones) if (!o.phones.includes(ph)) o.phones.push(ph); } }
    // the answer for a role: contact rows first (they say the role), then organisations whose role, company or signature names it, then facts and mail lines
    const matches = [];
    if (r) {
      for (const row of rows) {
        const o = orgs.find((x) => row.emails.some((e) => orgKeyOf(e) === x.key)) || null;
        matches.push({ org: o ? o.key : (row.emails[0] ? orgKeyOf(row.emails[0]) : row.name), who: row.name, company: o ? (o.domain || o.company) : null, emails: row.emails, phones: row.phones, source: `file:${row.file_id}`, evidence: row.row, as_of: row.date, mails: o ? o.mails : 0, last_mail: o ? o.last : null, sample_email: o ? o.last_email : null });
      }
      for (const o of orgs) {
        if (matches.some((m) => m.emails.some((e) => orgKeyOf(e) === o.key))) continue;
        const hay = [o.role, o.company, o.signature?.block, ...o.people.map((x) => x.role)].filter(Boolean).join(' | ');
        if (!matchesRole(hay, r)) continue;
        matches.push({ org: o.key, who: o.people[0]?.name || o.key, company: o.company || o.domain, emails: o.people.map((x) => x.email), phones: o.phones, source: o.signature ? `email:${o.signature.email_id}` : `email:${o.last_email}`, evidence: clip(hay, 220), as_of: o.signature?.date || o.last, mails: o.mails, last_mail: o.last, sample_email: o.last_email });
      }
      if (!matches.length) lines = mailLines(p.id, r); // the slow fallback: the project's mail bodies, only when the lists and the signatures say nothing
      for (const l of lines) if (!matches.length) matches.push({ org: null, who: null, company: null, emails: (l.line.match(EMAIL_RE) || []).map((e) => e.toLowerCase()), phones: l.line.match(PHONE_RE) || [], source: `email:${l.email_id}`, evidence: l.line, as_of: l.date, mails: 0, last_mail: null, sample_email: l.email_id });
    }
    // one line per organisation (its first row; the other rows add their addresses and phones), the organisations most active in the project's mail first
    const byOrg = new Map();
    for (const m of matches) {
      const k = m.org || m.evidence;
      const cur = byOrg.get(k);
      if (!cur) { byOrg.set(k, { ...m }); continue; }
      for (const e of m.emails) if (!cur.emails.includes(e)) cur.emails.push(e);
      for (const ph of m.phones) if (!cur.phones.includes(ph)) cur.phones.push(ph);
      if (!cur.mails && m.mails) Object.assign(cur, { mails: m.mails, last_mail: m.last_mail, sample_email: m.sample_email, company: cur.company || m.company });
    }
    // THE PROJECT'S CONSULTANTS LIST (lib/consultants.js, kept with the owner) comes first: what it says is the answer
    const listed = q('SELECT * FROM consultants WHERE project_id=? AND deleted_at IS NULL ORDER BY sort, id').all(p.id);
    const fromList = (r ? listed.filter((x) => matchesRole(`${x.role} ${x.notes}`, r)) : []).map((x) => ({ who: x.name || null, company: x.company || null, emails: (x.email.match(EMAIL_RE) || []).map((e) => e.toLowerCase()), phones: x.phone ? [x.phone] : [], source: `consultants:${x.id}`, evidence: [x.role, x.name, x.company, x.phone, x.email, x.notes].filter(Boolean).join(' · '), as_of: String(x.updated_at || '').slice(0, 10), mails: 0, last_mail: null, sample_email: null }));
    const top = [...fromList, ...[...byOrg.values()].sort((a, b) => (b.mails || 0) - (a.mails || 0)).map(({ org, ...m }) => m)
      .filter((m) => !fromList.some((l) => l.emails.some((e) => m.emails.includes(e))))].slice(0, 3).map((m) => ({ ...m, emails: m.emails.slice(0, 3), phones: m.phones.slice(0, 3) }));
    const best = top[0];
    const fact = r && best && !facts.some((f) => matchesRole(f.key, r)) && /^(file|email):\d+$/.test(best.source)
      ? { project: p.id, key: r.label, value: clip([best.who, best.company, ...best.emails.slice(0, 1), ...best.phones.slice(0, 2)].filter(Boolean).join(', '), 220), as_of: best.as_of || undefined, source: best.source, topic: 'people' }
      : null;
    const out = {
      project: { id: p.id, name: p.name_he },
      role: r ? r.label : null,
      found: r ? top : undefined,
      consultants_list: r ? undefined : listed.map((x) => [x.role, x.name, x.company, x.phone, x.email].filter(Boolean).join(' · ')),
      project_facts: facts,
      contact_lists: rows.slice(0, r ? 6 : 12).map((x) => ({ file_id: x.file_id, file: x.file, date: x.date, page: x.page, row: x.row })),
      contact_list_header: rows.find((x) => x.header)?.header || null,
      correspondents: orgs.slice(0, limit).map((o) => ({ org: o.company || o.domain || o.key, domain: o.domain, internal: o.internal || undefined, mails: o.mails, last: o.last, sample_email: o.last_email, role: o.role || undefined, phones: o.phones.slice(0, 2), signature: o.signature ? o.signature.block : undefined, people: o.people.slice(0, 3).map((x) => `${x.name}${x.email !== x.name ? ' <' + x.email + '>' : ''} (from ${x.from}, to ${x.to}, cc ${x.cc}, last ${x.last})`) })),
      mail_lines: lines.length ? lines : undefined,
      save_fact: fact || undefined,
      next: r && !top.length && !facts.length ? `The role "${r.label}" was not found in the project's contact lists, signatures or facts. Look at the correspondents above (the engineering / law / design offices) before opening other attachments.` : undefined,
    };
    // the names a reply would use for what was found (the gate saves the fact when the reply names one of them)
    out._names = top.flatMap((m) => [m.who, m.company, ...m.emails.map((e) => e.split('@')[1] && !FREE_MAIL.test(e.split('@')[1]) ? e.split('@')[1].split('.')[0] : null)]).filter((x) => x && [...String(x)].length >= 3);
    return out;
  }
  return { find, correspondents, contactFiles, contactRows };
}

// does a reply name one of the things the people step found (a person, a company, or the word of the firm's mail domain)
const replyNames = (reply, names) => (names || []).some((n) => { try { return wordRe(String(n)).test(String(reply || '')) || String(reply || '').toLowerCase().includes(String(n).toLowerCase()); } catch { return false; } });

module.exports = { createProjectPeople, ROLES, detectRole, roleByName, matchesRole, isPeopleQuestion, replyNames, WHO_RE };
