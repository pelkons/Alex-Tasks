'use strict';
// CONTACT DETAILS IN ANSWERS ABOUT PEOPLE (owner's rule, enforced in code, not left to the instructions):
// when the assistant answers the owner about a person the owner asked about, the answer always ends with how to reach that person
// (phones and emails from the people list). The code adds what the reply left out; a person with nothing saved gets "no saved details".
const { wordRe } = require('./entities');

const MARK = '📇';
// "who is ...?" questions: the person is named only in the answer ("מי המפקח בפרויקט?" → "יובל ...")
const WHO_RE = /(?:^|[\s,.;:!?(])(?:ו?מי|מיהו|מיהי|מי\s+זה|מי\s+זאת|кто|who)(?=[\s,.;:!?)]|$)/iu;
const MAX = 3;
// machine addresses (calendar@, noreply@, do-not-reply@ ...) are not a way to reach a person
const SYSTEM_MAIL = /^(?:calendar|no-?reply\w*|do-?not-?reply|donotreply|notifications?|notify|mailer-daemon|postmaster|bounces?|alerts?|system|automated?|daemon)@/i;
const isSystemMail = (e) => SYSTEM_MAIL.test(String(e || '').trim());
// a record made from a machine address only (no phone, every email is a machine address) is not a person to give details for
const isMachine = (p) => !(p.phones || []).filter(Boolean).length && (p.emails || []).filter(Boolean).length > 0 && (p.emails || []).filter(Boolean).every(isSystemMail);

const first = (name) => String(name || '').trim().split(/\s+/)[0];
const digits = (s) => String(s || '').replace(/\D/g, '');
const forms = (p) => ({ full: [p.name_he, p.name_en].filter((x) => x && String(x).trim().split(/\s+/).length >= 2), first: [first(p.name_he), first(p.name_en)].filter((x) => x && [...x].length >= 3) });

// people named in a text: a full name always counts; a first name counts only when one person carries it (two "אבי" are ambiguous).
// fullOnly: only full names (the REPLY side: "עומר" in "עומר שגב" is not "עומר דור", and the word "אלה" is not the person אלה)
function peopleIn(text, people, { fullOnly = false } = {}) {
  const t = String(text || '');
  if (!t.trim()) return [];
  const byFirst = new Map();
  for (const p of people) for (const f of forms(p).first) { const k = f.toLowerCase(); byFirst.set(k, (byFirst.get(k) || 0) + 1); }
  const out = [];
  for (const p of people) {
    const fm = forms(p);
    let idx = -1;
    for (const f of fm.full) { const m = wordRe(f).exec(t); if (m) { idx = m.index; break; } }
    if (idx < 0 && !fullOnly) for (const f of fm.first) { if (byFirst.get(f.toLowerCase()) !== 1) continue; const m = wordRe(f).exec(t); if (m) { idx = m.index; break; } }
    if (idx >= 0) out.push({ person: p, idx });
  }
  return out.sort((a, b) => a.idx - b.idx).map((x) => x.person);
}

// the contact line for one person, or null when the reply already gives every saved detail
function contactLine(p, reply) {
  const r = String(reply || '');
  const rd = digits(r);
  const phones = (p.phones || []).filter(Boolean);
  const emails = (p.emails || []).filter((e) => e && !isSystemMail(e));
  // the last 9 digits: 050-1234567 and +972-50-123-4567 are the same number
  const missingPhones = phones.filter((ph) => { const d = digits(ph).slice(-9); return !(d.length >= 7 && rd.includes(d)); });
  const missingEmails = emails.filter((e) => !r.toLowerCase().includes(String(e).toLowerCase()));
  const who = [p.role_text, p.company].filter(Boolean).join(', ');
  const name = `${p.name_he}${who ? ` (${who})` : ''}`;
  if (!phones.length && !emails.length) return `• ${name}: אין פרטי קשר שמורים`;
  if (!missingPhones.length && !missingEmails.length) return null;
  const bits = [...phones.map((ph) => `📞 ${ph}`), ...emails.map((e) => `✉️ ${e}`)];
  return `• ${name}: ${bits.join(' · ')}`;
}

// the reply with the contact block added (or unchanged). questions: the owner's messages this run answers
function withContacts(reply, questions, people) {
  const text = String(reply || '');
  if (!text.trim() || text.includes(MARK)) return text;
  const list = (people || []).filter((p) => p && p.role !== 'owner' && p.role !== 'assistant' && !isMachine(p));
  if (!list.length) return text;
  const q = (questions || []).map((x) => String(x || '')).join('\n');
  if (!q.trim()) return text;
  // only the people the answer itself names in full; none: no block
  const inReply = peopleIn(text, list, { fullOnly: true });
  const inReplyIds = new Set(inReply.map((p) => p.id));
  // asked about by name and talked about in the answer; or a "who" question and named in the answer
  let chosen = peopleIn(q, list).filter((p) => inReplyIds.has(p.id));
  if (!chosen.length && WHO_RE.test(q)) chosen = inReply;
  const lines = chosen.slice(0, MAX).map((p) => contactLine(p, text)).filter(Boolean);
  if (!lines.length) return text;
  return `${text.replace(/\s+$/, '')}\n\n${MARK} פרטי קשר:\n${lines.join('\n')}`;
}

module.exports = { withContacts, peopleIn, contactLine, isSystemMail, MARK };
