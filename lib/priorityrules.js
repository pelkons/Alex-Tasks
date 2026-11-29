'use strict';
// PRIORITY RULES: the owner's own algorithms for the importance of a task made from a mail (docs/PRIORITY-RULES.md).
// The model still sets a level by meaning; this code adjusts it afterwards, with rules the owner writes (Settings, or in the chat). There is no new
// field: the three existing priorities are used (the level is the position in the `priorities` list: 0 = the most urgent).
//
//   1. start      the model's level
//   2. shifts     every matching "raise one" / "lower one" rule; they add up and the result is clamped
//   3. fixed      the TOP-most matching "set to X" rule wins over everything above
//   4. the owner  a level the owner set by hand is LOCKED: rules never change it again (until "back to rules")
//
// `evaluate(task, mail, rules, ctx)` is a pure function (no database): it returns the final level and a reason that is stored with the task.
// `createPriorityRules({db, store})` is the service around it: the rule list, the facts of a mail, the hooks of store.createTask and linkTaskEmail,
// the preview of a rule and the re-evaluation of the open tasks.
const { now } = require('./db');
const { bad, missing } = require('./store');

const ACTIONS = ['set_high', 'set_medium', 'set_low', 'raise', 'lower'];
const COND_TYPES = ['sender', 'place', 'addressed', 'contains', 'project', 'thread', 'attachment'];
const SENDER_KINDS = ['person', 'address', 'domain', 'bosses', 'team', 'external'];
const PLACES = ['to', 'cc', 'only', 'none'];
const MAX_RULES = 100, MAX_CONDS = 8;
const ACTION_HE = { set_high: 'לקבוע את הרמה הגבוהה', set_medium: 'לקבוע את הרמה הרגילה', set_low: 'לקבוע את הרמה הנמוכה', raise: 'להעלות רמה', lower: 'להוריד רמה' };

const lc = (s) => String(s ?? '').trim().toLowerCase();
const addrOf = (s) => lc((/<([^>]+)>/.exec(s || '') || [])[1] || s || '');
const domainOf = (a) => String(a || '').split('@')[1] || '';
const esc = (w) => String(w).replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
// a name as a whole word; a Hebrew prefix letter (ב, ל, ו ...) is allowed in front of it ("לדנה")
const nameRe = (w) => new RegExp(`(?<![\\p{L}\\p{N}])[ובלמהכש]?${esc(w)}(?![\\p{L}\\p{N}])`, 'iu');
const clamp = (n, max) => Math.min(Math.max(n, 0), max);

// ---------------- text helpers
// the text the sender wrote himself: quoted history and the header block of a forwarded copy are cut off
function ownText(body) {
  let t = String(body || '').replace(/\r/g, '').slice(0, 12000);
  t = t.replace(/^(?:\s*(?:from|to|cc|sent|date|subject|מאת|אל|עותק|נשלח|נושא|תאריך)\s*:.*\n)+/i, '');
  const cut = t.search(/\n\s*(?:-{2,}\s*(?:original message|הודעה מקורית)|_{5,}|(?:from|מאת)\s*:\s.*\n\s*(?:sent|נשלח|date|תאריך)\s*:|on .{5,80} wrote:|בתאריך .{5,80} כתב)/i);
  if (cut > 0) t = t.slice(0, cut);
  return t.split('\n').filter((l) => !/^\s*>/.test(l)).join('\n').trim();
}
const firstLines = (t, n = 3) => t.split('\n').map((l) => l.trim()).filter(Boolean).slice(0, n).join('\n').slice(0, 400);

// does the mail address the owner by name: 'name' = the greeting or the first lines name him; 'question' = a question that names him
function addressed(mode, body, names) {
  const text = ownText(body); if (!text || !names.length) return false;
  const res = names.map(nameRe);
  const named = (s) => res.some((re) => re.test(s));
  const lines = text.split('\n').map((l) => l.trim()).filter(Boolean);
  const greeted = (l) => named(l) && [...l].length <= 80; // "היי דנה," / "Dana,": a short first line that names him
  const startsWith = (l) => res.some((re) => { const m = re.exec(l); return m && m.index === 0 && /^[\s,:–-]/.test(l.slice(m[0].length)); }); // "Dana, ..." on one of the first lines
  if (mode === 'name') return (!!lines[0] && greeted(lines[0])) || lines.slice(0, 3).some(startsWith);
  const parts = text.slice(0, 4000).split(/(?<=[?!.])\s+|\n+/).map((s) => s.trim()).filter(Boolean);
  if (parts.some((s) => s.includes('?') && named(s))) return true;
  // "Dana,\nwhen can you send it?": his name in the greeting and a question in the lines that follow
  return named(firstLines(text, 1)) && text.slice(0, 700).includes('?');
}

// ---------------- the pure engine
function matchCond(c, task, mail, ctx) {
  switch (c.type) {
    case 'sender': {
      const from = mail.from || '';
      if (!from) return null;
      if (c.kind === 'address') return from === c.value ? `נשלח מ-${from}` : null;
      if (c.kind === 'domain') { const d = domainOf(from); return d && (d === c.value || d.endsWith('.' + c.value)) ? `נשלח מהדומיין ${c.value}` : null; }
      if (c.kind === 'bosses') return ctx.bosses.has(from) ? 'נשלח מהממונה שלך' : null;
      if (c.kind === 'team') return ctx.team.has(from) ? 'נשלח מחבר צוות' : null;
      if (c.kind === 'external') { const d = domainOf(from); return d && ctx.ownerDomain && d !== ctx.ownerDomain && !d.endsWith('.' + ctx.ownerDomain) ? 'נשלח מגורם חיצוני' : null; }
      if (c.kind === 'person') { const p = ctx.people.get(c.value); return p && p.emails.includes(from) ? `נשלח מ${p.name}` : null; }
      return null;
    }
    case 'place': {
      if (!mail.recipients_known) return null;
      const inTo = mail.to.some((a) => ctx.owner.has(a)), inCc = mail.cc.some((a) => ctx.owner.has(a));
      const only = inTo && mail.to.length === 1 && mail.cc.length === 0;
      if (c.value === 'to') return inTo ? 'אתה בשדה אל' : null;
      if (c.value === 'cc') return inCc && !inTo ? 'אתה רק בעותק (Cc)' : null;
      if (c.value === 'only') return only ? 'אתה הנמען היחיד' : null;
      if (c.value === 'none') return !inTo && !inCc ? 'אינך מופיע ברשימת הנמענים' : null;
      return null;
    }
    case 'addressed':
      return addressed(c.value, mail.body, ctx.ownerNames) ? (c.value === 'question' ? 'שאלה שפונה אליך בשם' : 'המייל פונה אליך בשם') : null;
    case 'contains': {
      const sub = lc(mail.subject), body = lc(String(mail.body || '').slice(0, 8000));
      for (const ph of c.value) {
        const p = lc(ph);
        if (p && ((c.field !== 'body' && sub.includes(p)) || (c.field !== 'subject' && body.includes(p)))) return `מכיל "${ph}"`;
      }
      return null;
    }
    case 'project': return task.project_id === c.value ? `בפרויקט ${ctx.projects.get(c.value) || ''}`.trim() : null;
    case 'thread': return (c.value === 'answered') === !!mail.answered ? (mail.answered ? 'כבר ענית בשרשור' : 'עוד לא ענית בשרשור') : null;
    case 'attachment': return (c.value === true) === !!mail.has_attachment ? (c.value ? 'יש קובץ מצורף' : 'אין קובץ מצורף') : null;
    default: return null;
  }
}

// every condition must match (AND). Returns the reasons (one per condition) or null.
function matchRule(rule, task, mail, ctx) {
  const why = [];
  for (const c of rule.conditions) { const w = matchCond(c, task, mail, ctx); if (!w) return null; why.push(w); }
  return why.length ? why : null;
}

// task: {level, project_id}; mail: facts of the mail (see mailFacts); rules: the ordered list (disabled ones are skipped); ctx: see buildCtx
function evaluate(task, mail, rules, ctx) {
  const max = ctx.levels.length - 1;
  const start = clamp(task.level, max);
  const medium = Math.floor(max / 2);
  const matched = [];
  let shift = 0, fixed = null;
  rules.forEach((rule, i) => {
    if (!rule.enabled) return;
    const why = matchRule(rule, task, mail, ctx);
    if (!why) return;
    const m = { rule: rule.id ?? null, n: rule.n ?? i + 1, name: rule.name, action: rule.action, why };
    if (rule.action === 'raise') { shift -= 1; m.effect = 'shift'; }
    else if (rule.action === 'lower') { shift += 1; m.effect = 'shift'; }
    else if (!fixed) { fixed = { rule: m.rule, level: rule.action === 'set_high' ? 0 : rule.action === 'set_low' ? max : medium }; m.effect = 'set'; }
    else m.effect = 'overridden'; // a "set" rule lower in the list: the top-most one wins
    matched.push(m);
  });
  const level = fixed ? fixed.level : clamp(start + shift, max);
  return { level, reason: { v: 1, model: { level: start, name: ctx.levels[start] }, matched, shift, fixed: fixed ? fixed.rule : null, final: { level, name: ctx.levels[level] } } };
}

// the short Hebrew line and the full list for a stored reason (names of the levels as they are NOW)
function explain(reasonJson, levels = []) {
  let r = reasonJson; if (typeof r === 'string') { try { r = JSON.parse(r); } catch { r = null; } }
  if (!r) return null;
  const nm = (x) => levels[x?.level] || x?.name || '';
  const items = (r.matched || []).map((m) => ({ n: m.n, rule: m.rule, name: m.name, action: m.action, action_he: ACTION_HE[m.action], effect: m.effect, why: m.why }));
  const used = items.filter((m) => m.effect !== 'overridden');
  const line = r.locked ? `חשיבות: ${nm(r.locked)}, נקבעה על ידך` : used.length ? `חשיבות: ${nm(r.final)}, כי: ${used.map((m) => `${m.why.join(' ו')} (כלל ${m.n})`).join(' · ')}` : null;
  return { line, locked: !!r.locked, model: nm(r.model), final: nm(r.final), source: r.source || null, at: r.at || null, items };
}

// ---------------- the service
function createPriorityRules({ db, store }) {
  const q = (sql) => db.prepare(sql);
  const cfg = () => require('./config').get();
  const levelRows = () => q('SELECT id, name_he, sort FROM priorities ORDER BY sort').all();
  const levelOfId = (id) => Math.max(0, levelRows().findIndex((p) => p.id === id));

  // ---- the rule list
  const parse = (v, d) => { try { return JSON.parse(v); } catch { return d; } };
  const fmt = (r) => ({ id: r.id, name: r.name, enabled: !!r.enabled, conditions: parse(r.conditions, []), action: r.action, action_he: ACTION_HE[r.action], sort: r.sort, hits: r.hits, n: 0 });
  function list() { return q('SELECT * FROM priority_rules ORDER BY sort, id').all().map((r, i) => ({ ...fmt(r), n: i + 1 })); }
  const row = (id) => { const r = q('SELECT * FROM priority_rules WHERE id=?').get(id); if (!r) throw missing('הכלל לא נמצא'); return r; };
  const one = (id) => list().find((x) => x.id === id);

  // flat input (the CLI and the tools): {sender, place, addressed, contains, project, thread, attachment} becomes conditions
  function flatToConditions(b) {
    const out = [];
    if (b.sender !== undefined && b.sender !== null && b.sender !== '') {
      const s = String(b.sender).trim();
      if (['bosses', 'team', 'external'].includes(s)) out.push({ type: 'sender', kind: s });
      else if (/^@[^@\s]+$/.test(s) || /^[^@\s]+\.[a-z]{2,}$/i.test(s)) out.push({ type: 'sender', kind: 'domain', value: s.replace(/^@/, '') });
      else if (s.includes('@')) out.push({ type: 'sender', kind: 'address', value: s });
      else out.push({ type: 'sender', kind: 'person', value: s });
    }
    if (b.place) out.push({ type: 'place', value: b.place });
    if (b.addressed) out.push({ type: 'addressed', value: b.addressed === true ? 'name' : b.addressed });
    if (b.contains !== undefined && b.contains !== null && b.contains !== '') out.push({ type: 'contains', value: b.contains, ...(b.field ? { field: b.field } : {}) });
    if (b.project) out.push({ type: 'project', value: b.project });
    if (b.thread) out.push({ type: 'thread', value: b.thread });
    if (b.attachment !== undefined && b.attachment !== null && b.attachment !== '') out.push({ type: 'attachment', value: b.attachment });
    return out;
  }
  function normCond(c) {
    if (!c || typeof c !== 'object') throw bad('תנאי לא תקין');
    const type = String(c.type || '').trim();
    if (!COND_TYPES.includes(type)) throw bad(`סוג תנאי לא תקין: ${type || '(ריק)'}. האפשרויות: ${COND_TYPES.join(', ')}`);
    if (type === 'sender') {
      const kind = String(c.kind || '').trim();
      if (!SENDER_KINDS.includes(kind)) throw bad(`סוג שולח לא תקין. האפשרויות: ${SENDER_KINDS.join(', ')}`);
      if (['bosses', 'team', 'external'].includes(kind)) return { type, kind };
      let v = c.value;
      if (kind === 'person') { const p = store.findPerson(typeof v === 'string' && /^\d+$/.test(v) ? +v : v); return { type, kind, value: p.id }; }
      v = lc(v).replace(/^@/, ''); if (!v) throw bad('יש להזין כתובת או דומיין');
      if (kind === 'address' && !v.includes('@')) throw bad('כתובת לא תקינה');
      if (kind === 'domain' && (v.includes('@') || !v.includes('.'))) throw bad('דומיין לא תקין');
      return { type, kind, value: v };
    }
    if (type === 'place') { if (!PLACES.includes(c.value)) throw bad(`מקום במייל לא תקין. האפשרויות: ${PLACES.join(', ')}`); return { type, value: c.value }; }
    if (type === 'addressed') { const v = c.value === true || c.value === undefined ? 'name' : c.value; if (!['name', 'question'].includes(v)) throw bad('פנייה אליך: name או question'); return { type, value: v }; }
    if (type === 'contains') {
      const arr = (Array.isArray(c.value) ? c.value : String(c.value ?? '').split(/[,\n]/)).map((x) => String(x).trim()).filter(Boolean);
      if (!arr.length) throw bad('יש להזין מילה או ביטוי');
      if (arr.some((x) => [...x].length > 80)) throw bad('ביטוי ארוך מדי');
      return { type, value: [...new Set(arr)].slice(0, 10), field: ['subject', 'body'].includes(c.field) ? c.field : 'any' };
    }
    if (type === 'project') { const p = store.findProject(c.value); if (p.is_default) throw bad('בחרו פרויקט אמיתי'); return { type, value: p.id }; }
    if (type === 'thread') { if (!['unanswered', 'answered'].includes(c.value)) throw bad('שרשור: unanswered או answered'); return { type, value: c.value }; }
    if (type === 'attachment') { const v = c.value === true || c.value === 'yes' || c.value === 'true' || c.value === 1; const f = c.value === false || c.value === 'no' || c.value === 'false' || c.value === 0; if (!v && !f) throw bad('קובץ מצורף: yes או no'); return { type, value: v }; }
    return null;
  }
  const levelNames = () => levelRows().map((p) => p.name_he);
  function autoName(conds, action) {
    const bit = (c) => {
      switch (c.type) {
        case 'sender': return { bosses: 'מהממונה', team: 'מהצוות', external: 'מגורם חיצוני', address: `מ-${c.value}`, domain: `מ-${c.value}`, person: 'משולח מסוים' }[c.kind];
        case 'place': return { to: 'אני בשדה אל', cc: 'אני רק בעותק', only: 'הנמען היחיד', none: 'לא ברשימת הנמענים' }[c.value];
        case 'addressed': return c.value === 'question' ? 'שאלה אליי בשם' : 'פונה אליי בשם';
        case 'contains': return `מכיל ${c.value[0]}`;
        case 'project': return 'פרויקט מסוים';
        case 'thread': return c.value === 'answered' ? 'כבר עניתי' : 'עוד לא עניתי';
        default: return c.value ? 'עם קובץ' : 'בלי קובץ';
      }
    };
    const lv = levelNames();
    return `${conds.slice(0, 2).map(bit).join(' + ')}: ${{ set_high: lv[0], set_medium: lv[Math.floor((lv.length - 1) / 2)], set_low: lv[lv.length - 1], raise: 'להעלות', lower: 'להוריד' }[action]}`.slice(0, 80);
  }
  function norm(b, cur = null) {
    b = b || {};
    const out = {};
    const hasConds = Array.isArray(b.conditions) || flatToConditions(b).length;
    if (!cur || hasConds) {
      const raw = Array.isArray(b.conditions) ? b.conditions : flatToConditions(b);
      if (!raw.length) throw bad('לכל כלל חייב להיות לפחות תנאי אחד');
      if (raw.length > MAX_CONDS) throw bad(`עד ${MAX_CONDS} תנאים בכלל`);
      out.conditions = raw.map(normCond);
    }
    if (!cur || b.action !== undefined) {
      const a = String(b.action ?? '').trim();
      if (!ACTIONS.includes(a)) throw bad(`פעולה לא תקינה. האפשרויות: ${ACTIONS.join(', ')}`);
      out.action = a;
    }
    if (b.name !== undefined || !cur) {
      const nm = String(b.name ?? '').trim().slice(0, 80);
      out.name = nm || autoName(out.conditions || parse(cur.conditions, []), out.action || cur.action);
    }
    if (b.enabled !== undefined) out.enabled = b.enabled ? 1 : 0;
    return out;
  }
  function resequence() { q('SELECT id FROM priority_rules ORDER BY sort, id').all().forEach((r, i) => q('UPDATE priority_rules SET sort=? WHERE id=?').run(i + 1, r.id)); }
  function add(actor, b) {
    const n = norm(b);
    if (q('SELECT COUNT(*) c FROM priority_rules').get().c >= MAX_RULES) throw bad(`עד ${MAX_RULES} כללים`);
    const dup = list().find((r) => r.action === n.action && JSON.stringify(r.conditions) === JSON.stringify(n.conditions));
    if (dup) return dup; // the same rule twice changes nothing
    const next = (q('SELECT COALESCE(MAX(sort),0)+1 n FROM priority_rules').get().n);
    const id = q('INSERT INTO priority_rules (name, enabled, conditions, action, sort, created_at) VALUES (?,?,?,?,?,?)').run(n.name, n.enabled ?? 1, JSON.stringify(n.conditions), n.action, next, now()).lastInsertRowid;
    store.logEvent(actor, 'priority_rule', id, 'create', 'rule', null, `${n.name} (${n.action})`);
    return one(id);
  }
  function update(actor, id, b) {
    const cur = row(id); b = b || {};
    const n = norm(b, cur), set = [], args = [];
    for (const k of ['name', 'action', 'enabled']) if (n[k] !== undefined && String(n[k]) !== String(k === 'enabled' ? cur.enabled : cur[k])) { set.push(`${k}=?`); args.push(n[k]); store.logEvent(actor, 'priority_rule', id, 'update', k, k === 'enabled' ? cur.enabled : cur[k], n[k]); }
    if (n.conditions && JSON.stringify(n.conditions) !== cur.conditions) { set.push('conditions=?'); args.push(JSON.stringify(n.conditions)); store.logEvent(actor, 'priority_rule', id, 'update', 'conditions', cur.conditions, JSON.stringify(n.conditions)); }
    if (set.length) q(`UPDATE priority_rules SET ${set.join(',')} WHERE id=?`).run(...args, id);
    if (b.move !== undefined || b.position !== undefined) {
      const ids = q('SELECT id FROM priority_rules ORDER BY sort, id').all().map((r) => r.id);
      const at = ids.indexOf(id); let to = at;
      if (b.move === 'up') to = at - 1; else if (b.move === 'down') to = at + 1; else if (b.position !== undefined) to = +b.position - 1;
      to = clamp(to, ids.length - 1);
      if (to !== at) { ids.splice(at, 1); ids.splice(to, 0, id); ids.forEach((x, i) => q('UPDATE priority_rules SET sort=? WHERE id=?').run(i + 1, x)); store.logEvent(actor, 'priority_rule', id, 'update', 'position', at + 1, to + 1); }
    }
    return one(id);
  }
  function remove(actor, id) { row(id); const r = require('./trash').createTrash({ db, store }).trashPriorityRule(actor, id); resequence(); return r; }

  // ---- the context of the engine (who is the owner, the bosses, the team ...)
  function buildCtx() {
    const c = cfg(); const people = store.listPeople();
    const owner = people.find((p) => p.role === 'owner');
    const ownerEmails = new Set([...(c.owner.emails || []), ...(owner ? owner.emails : [])].map(lc).filter(Boolean));
    const work = lc(c.owner.work_email || [...ownerEmails][0] || '');
    const names = new Set();
    const addName = (n) => { const t = String(n || '').trim(); if ([...t].length >= 2) names.add(t); };
    for (const full of [c.owner.name_he, c.owner.name_en, owner?.name_he, owner?.name_en, ...(c.owner.aliases || [])]) { addName(full); const first = String(full || '').trim().split(/\s+/)[0]; if (first) addName(first); }
    const sameName = (p, list) => list.some((x) => [x.name_he, x.name_en].filter(Boolean).some((n) => lc(n) === lc(p.name_he) || lc(n) === lc(p.name_en)));
    const emailsOf = (list) => new Set(list.flatMap((x) => [...(x.emails || [])]).map(lc).filter(Boolean));
    const bossPeople = people.filter((p) => /הממונה/.test(p.notes || '') || sameName(p, c.bosses || []));
    const teamPeople = people.filter((p) => p.role === 'pm' || sameName(p, c.team || []));
    return {
      levels: levelNames(), owner: ownerEmails, ownerDomain: domainOf(work), ownerNames: [...names],
      bosses: new Set([...emailsOf(bossPeople), ...emailsOf(c.bosses || [])]), team: new Set([...emailsOf(teamPeople), ...emailsOf(c.team || [])]),
      people: new Map(people.map((p) => [p.id, { name: p.name_he, emails: (p.emails || []).map(lc) }])),
      projects: new Map(store.listProjects().map((p) => [p.id, p.name_he])),
    };
  }

  // ---- the facts of one mail (the only place that reads the database for the engine)
  // need: the set of condition types that the rules use (the slow facts are read only when needed)
  function mailFacts(e, ctx, need = new Set(COND_TYPES)) {
    const parts = parse(e.participants, []);
    const head = parts.filter((x) => (x.msg_index ?? 0) === 0);
    let to = head.filter((x) => x.role === 'to').map((x) => lc(x.email)).filter(Boolean);
    let cc = head.filter((x) => x.role === 'cc').map((x) => lc(x.email)).filter(Boolean);
    let known = head.some((x) => x.role === 'to' || x.role === 'cc');
    const forwarded = !!e.forwarded_from && addrOf(e.forwarded_from) !== addrOf(e.from_addr); // a forwarded copy: "to_addr" is the mailbox it was forwarded TO, not the recipients of the original
    if (!known && e.to_addr && !forwarded) { // older mail without participants: the "to_addr" text ("a, b, cc: c")
      for (const s of String(e.to_addr).split(',')) { const t = s.trim(); if (!t) continue; if (/^cc:/i.test(t)) cc.push(addrOf(t.replace(/^cc:\s*/i, ''))); else to.push(addrOf(t)); }
      known = to.length + cc.length > 0;
    }
    const f = { id: e.id, from: addrOf(e.forwarded_from || e.from_addr), to: [...new Set(to)], cc: [...new Set(cc)], recipients_known: known, subject: String(e.original_subject || e.subject || ''), body: String(e.body_text || ''), answered: false, has_attachment: false, sent: e.direction === 'sent' };
    if (need.has('thread') && e.thread_key) {
      const date = e.mail_date || e.forwarded_date || e.received_at || '';
      f.answered = !!q("SELECT 1 FROM emails WHERE thread_key=? AND direction='sent' AND id<>? AND COALESCE(mail_date, forwarded_date, received_at) > ? LIMIT 1").get(e.thread_key, e.id, date);
    }
    if (need.has('attachment')) {
      f.has_attachment = parse(e.attachments, []).length > 0 || !!q('SELECT 1 FROM files WHERE email_id=? AND id<>COALESCE(?,0) LIMIT 1').get(e.id, e.file_id);
    }
    return f;
  }
  const needOf = (rules) => new Set(rules.flatMap((r) => r.conditions.map((c) => c.type)));
  const activeRules = () => list().filter((r) => r.enabled);

  // ---- writing a decision to a task (never through store.updateTask: that is the owner's hand and would lock the task)
  function writeLevel(actor, task, level, reason, { quiet = false } = {}) {
    const lv = levelRows(); const target = lv[level];
    q('UPDATE tasks SET priority_reason=?, updated_at=? WHERE id=?').run(JSON.stringify(reason), now(), task.id);
    if (target && target.id !== task.priority_id) {
      q('UPDATE tasks SET priority_id=? WHERE id=?').run(target.id, task.id);
      store.logEvent(actor, 'task', task.id, 'update', 'priority', task.priority, target.name_he, { rules: true, source: reason.source });
    }
    void quiet;
  }
  const stamp = (reason, source, extra = {}) => ({ ...reason, source, at: now(), ...extra });
  const bump = (reason) => { for (const m of reason.matched || []) if (m.rule) q('UPDATE priority_rules SET hits=hits+1 WHERE id=?').run(m.rule); };

  // a new task made from a mail: the model's level, then the rules
  function onNewTask(actor, taskId) {
    const t = store.getTask(taskId);
    if (!t.source_email_id || t.priority_locked) return null;
    const rules = activeRules(); if (!rules.length) return null;
    const e = q('SELECT * FROM emails WHERE id=?').get(t.source_email_id); if (!e) return null;
    const ctx = buildCtx();
    const res = evaluate({ level: levelOfId(t.priority_id), project_id: t.project_id }, mailFacts(e, ctx, needOf(rules)), rules, ctx);
    if (!res.reason.matched.length) return null;
    bump(res.reason);
    writeLevel(actor, t, res.level, stamp(res.reason, 'new', { mail: e.id }));
    return res;
  }
  // a later mail of an open task's thread: the level may only RISE here; a drop needs the owner
  function onMailLinked(actor, taskId, emailId) {
    const t = store.getTask(taskId);
    if (t.priority_locked || t.status_closed) return null;
    const rules = activeRules(); if (!rules.length) return null;
    const e = q('SELECT * FROM emails WHERE id=?').get(emailId); if (!e || e.direction === 'sent') return null;
    const ctx = buildCtx();
    const facts = mailFacts(e, ctx, needOf(rules));
    if (ctx.owner.has(facts.from)) return null; // the owner's own mail never raises a task
    const prev = parse(t.priority_reason, null);
    const cur = levelOfId(t.priority_id);
    const res = evaluate({ level: prev?.model?.level ?? cur, project_id: t.project_id }, facts, rules, ctx);
    if (!res.reason.matched.length || res.level >= cur) return null;
    bump(res.reason);
    writeLevel(actor, t, res.level, stamp(res.reason, 'thread', { mail: e.id, was: { level: cur, name: ctx.levels[cur] } }));
    return res;
  }

  // ---- the owner's hand
  // the reason that a lock leaves behind: the old decision stays (the model's level is needed to go back to the rules)
  function lockedReason(task, level, by) {
    const prev = parse(task.priority_reason, null);
    const lv = levelNames(); const old = levelOfId(task.priority_id);
    const base = prev && prev.model ? prev : { v: 1, model: { level: old, name: lv[old] }, matched: [], shift: 0, fixed: null, final: { level: old, name: lv[old] } };
    return { ...base, locked: { by, at: now(), level, name: lv[level] } };
  }
  // is the assistant working on a request of the owner (a chat run)? Then what it changes is the owner's word
  const ownerAsked = () => { try { return q("SELECT trigger FROM claude_runs WHERE finished_at IS NULL ORDER BY id DESC LIMIT 1").get()?.trigger === 'chat'; } catch { return false; } };
  function unlock(actor, taskId) {
    const t = store.getTask(taskId);
    if (!t.priority_locked) throw bad('הדחיפות של המשימה לא נעולה');
    q('UPDATE tasks SET priority_locked=0 WHERE id=?').run(t.id);
    store.logEvent(actor, 'task', t.id, 'update', 'priority_locked', 1, 0);
    const prev = parse(t.priority_reason, null);
    const e = t.source_email_id ? q('SELECT * FROM emails WHERE id=?').get(t.source_email_id) : null;
    const rules = activeRules();
    if (e && rules.length) {
      const ctx = buildCtx();
      const res = evaluate({ level: prev?.model?.level ?? levelOfId(t.priority_id), project_id: t.project_id }, mailFacts(e, ctx, needOf(rules)), rules, ctx);
      bump(res.reason);
      writeLevel(actor, store.getTask(t.id), res.level, stamp(res.reason, 'unlock', { mail: e.id }));
    } else q('UPDATE tasks SET priority_reason=NULL WHERE id=?').run(t.id);
    return store.getTask(t.id);
  }
  const info = (t) => (t.priority_reason ? explain(t.priority_reason, levelNames()) : null);

  // ---- preview of a rule that is not saved: how many open tasks / mails of the last N days it would catch
  function previewRule(b, days = 30) {
    const n = norm(b); const rule = { id: null, name: n.name, enabled: true, conditions: n.conditions, action: n.action };
    const ctx = buildCtx(); const need = needOf([rule]);
    const hit = (task, e) => !!matchRule(rule, task, mailFacts(e, ctx, need), ctx);
    const tasks = q(`SELECT t.id, t.title, t.project_id, t.source_email_id FROM tasks t JOIN statuses s ON s.id=t.status_id WHERE s.is_closed=0 AND t.source_email_id IS NOT NULL ORDER BY t.id DESC`).all();
    const mailOf = q('SELECT * FROM emails WHERE id=?');
    const tHit = tasks.filter((t) => { const e = mailOf.get(t.source_email_id); return e && hit(t, e); });
    const since = new Date(Date.now() - days * 86400000).toISOString();
    const mails = q(`SELECT e.*, COALESCE(e.project_id, (SELECT t.project_id FROM task_emails te JOIN tasks t ON t.id=te.task_id WHERE te.email_id=e.id ORDER BY te.id LIMIT 1)) AS pj
      FROM emails e WHERE e.archived = 0 AND COALESCE(e.direction,'') <> 'sent' AND COALESCE(e.import_state,'') NOT IN ('container','outer') AND COALESCE(e.mail_date, e.forwarded_date, e.received_at) >= ? ORDER BY COALESCE(e.mail_date, e.forwarded_date, e.received_at) DESC LIMIT 3000`).all(since);
    const mHit = mails.filter((e) => hit({ project_id: e.pj }, e));
    return {
      rule: { name: n.name, action: n.action, conditions: n.conditions },
      open_tasks: { total: tasks.length, matches: tHit.length, examples: tHit.slice(0, 5).map((t) => ({ id: t.id, title: t.title })) },
      mails: { days, total: mails.length, matches: mHit.length, examples: mHit.slice(0, 5).map((e) => ({ id: e.id, from: addrOf(e.forwarded_from || e.from_addr), subject: String(e.original_subject || e.subject || '').slice(0, 80) })) },
    };
  }

  // ---- re-evaluation of the open tasks (the owner's button): preview first, then apply
  function reevalPlan() {
    const rules = activeRules(); const ctx = buildCtx(); const need = needOf(rules);
    const tasks = q(`SELECT t.id FROM tasks t JOIN statuses s ON s.id=t.status_id WHERE s.is_closed=0 AND t.source_email_id IS NOT NULL AND t.priority_locked=0 ORDER BY t.id`).all();
    const out = []; let evaluated = 0;
    for (const { id } of tasks) {
      const t = store.getTask(id); const e = q('SELECT * FROM emails WHERE id=?').get(t.source_email_id); if (!e) continue;
      evaluated++;
      const cur = levelOfId(t.priority_id);
      const prev = parse(t.priority_reason, null);
      const res = evaluate({ level: prev?.model?.level ?? cur, project_id: t.project_id }, mailFacts(e, ctx, need), rules, ctx);
      if (res.level === cur) continue;
      out.push({ id: t.id, title: t.title, project: t.project, from: ctx.levels[cur], to: ctx.levels[res.level], dir: res.level < cur ? 'up' : 'down', why: explain(res.reason, ctx.levels)?.line || 'אין כלל שמשפיע (חזרה לרמה של אלכס)', _res: res, _t: t, _e: e });
    }
    return { rules: rules.length, evaluated, changes: out };
  }
  function reevalPreview() {
    const p = reevalPlan();
    return { rules: p.rules, evaluated: p.evaluated, up: p.changes.filter((c) => c.dir === 'up').length, down: p.changes.filter((c) => c.dir === 'down').length, changes: p.changes.map(({ _res, _t, _e, ...c }) => c) };
  }
  function reevalApply(actor, ids = null) {
    const p = reevalPlan(); const want = Array.isArray(ids) ? new Set(ids.map(Number)) : null;
    let up = 0, down = 0; const done = [];
    db.transaction(() => {
      for (const c of p.changes) {
        if (want && !want.has(c.id)) continue;
        bump(c._res.reason);
        writeLevel(actor, c._t, c._res.level, stamp(c._res.reason, 'reeval', { mail: c._e.id }));
        if (c.dir === 'up') up++; else down++; done.push(c.id);
      }
      store.logEvent(actor, 'priority_rule', 0, 'reeval', 'tasks', null, `${done.length} משימות (${up} למעלה, ${down} למטה)`);
    })();
    return { changed: done.length, up, down, ids: done };
  }

  // ---- starter rules the owner can add with one tap (none is active until he adds it)
  const STARTERS = [
    { key: 'bosses_high', name: 'מייל מהממונה: דחוף', action: 'set_high', conditions: [{ type: 'sender', kind: 'bosses' }], about: 'כל מייל שנשלח מהממונים שלך' },
    { key: 'cc_lower', name: 'אני רק בעותק: להוריד רמה', action: 'lower', conditions: [{ type: 'place', value: 'cc' }], about: 'כשאתה רק בשדה העותק (Cc)' },
    { key: 'only_raise', name: 'אני הנמען היחיד: להעלות רמה', action: 'raise', conditions: [{ type: 'place', value: 'only' }], about: 'כשהמייל נשלח רק אליך' },
    { key: 'named_question', name: 'שאלה אליי בשם: להעלות רמה', action: 'raise', conditions: [{ type: 'addressed', value: 'question' }], about: 'כשהמייל פונה אליך בשם עם שאלה' },
  ];
  const starters = () => { const have = list(); return STARTERS.map((s) => ({ ...s, added: have.some((r) => r.action === s.action && JSON.stringify(r.conditions) === JSON.stringify(s.conditions)) })); };

  return { list, add, update, remove, previewRule, onNewTask, onMailLinked, unlock, lockedReason, ownerAsked, info, explain: (r) => explain(r, levelNames()), reevalPreview, reevalApply, starters, norm, buildCtx, mailFacts, levelNames, flatToConditions, ACTIONS, COND_TYPES, ACTION_HE };
}

module.exports = { createPriorityRules, evaluate, explain, matchCond, addressed, ownText, ACTIONS, COND_TYPES, ACTION_HE };
