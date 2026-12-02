'use strict';
process.env.MESIMOT_SEMANTIC = '0';
const test = require('node:test');
const assert = require('node:assert/strict');
const { open } = require('../lib/db');
const { createStore } = require('../lib/store');
const { createKnowledge } = require('../lib/knowledge');
const { createChat } = require('../lib/chat');
const { withContacts, peopleIn, MARK } = require('../lib/contacts');

const P = (id, name_he, extra = {}) => ({ id, name_he, role: 'contact', phones: [], emails: [], ...extra });
const people = [
  P(1, 'דנה לוי', { phones: ['050-1234567'], emails: ['dana@client.example'], role_text: 'מפקחת', company: 'פיקוח בע"מ' }),
  P(2, 'אבי כהן', { phones: ['052-7654321'] }),
  P(3, 'אבי מזרחי', { emails: ['avi.m@contractor.example'] }),
  P(4, 'רון שגיא'),
  { id: 9, name_he: 'הבעלים', role: 'owner', phones: ['054-0000000'], emails: [] },
];

test('contacts: a person asked about and named in the answer gets phones and emails appended', () => {
  const out = withContacts('דנה לוי אישרה את התוכניות ביום שני.', ['מה עם דנה לוי?'], people);
  assert.ok(out.startsWith('דנה לוי אישרה את התוכניות ביום שני.'));
  assert.ok(out.includes(MARK + ' פרטי קשר:'));
  assert.ok(out.includes('דנה לוי (מפקחת, פיקוח בע"מ)'));
  assert.ok(out.includes('050-1234567') && out.includes('dana@client.example'));
});

test('contacts: nothing is added when the answer already has the details, when no person was asked about, or twice', () => {
  const full = 'דנה לוי: 050-1234567, dana@client.example';
  assert.equal(withContacts(full, ['מה הטלפון של דנה?'], people), full);
  assert.equal(withContacts('המשימה נסגרה.', ['מה המצב בפרויקט?'], people), 'המשימה נסגרה.');
  const once = withContacts('דנה לוי אישרה.', ['ודנה?'], people);
  assert.equal(withContacts(once, ['ודנה?'], people), once, 'never a second block');
  // the phone written another way (+972) still counts as given
  assert.ok(!withContacts('דנה לוי: +972-50-123-4567, dana@client.example', ['דנה?'], people).includes(MARK));
});

test('contacts: a partial answer gets the full details; a person with nothing saved says so; the owner never gets a block', () => {
  const out = withContacts('דנה לוי: 050-1234567', ['מה עם דנה?'], people);
  assert.ok(out.includes('dana@client.example'));
  assert.ok(withContacts('רון שגיא עוד לא ענה.', ['מה עם רון?'], people).includes('רון שגיא: אין פרטי קשר שמורים'));
  assert.ok(!withContacts('הבעלים ביקש.', ['מה עם הבעלים?'], people).includes(MARK));
});

test('contacts: a shared first name is ambiguous unless the full name is written; "who" questions take the people the answer names', () => {
  assert.deepEqual(peopleIn('שאלתי את אבי', people).map((p) => p.id), []);
  assert.deepEqual(peopleIn('שאלתי את אבי מזרחי', people).map((p) => p.id), [3]);
  const who = withContacts('המפקחת היא דנה לוי מפיקוח בע"מ.', ['מי המפקחת בפרויקט?'], people);
  assert.ok(who.includes('050-1234567'));
  const ru = withContacts('Это Дана: דנה לוי.', ['кто отвечает за проверку?'], people);
  assert.ok(ru.includes('dana@client.example'));
  // asked about one person, the answer also mentions another: only the one asked about
  const one = withContacts('דנה לוי תתאם עם רון שגיא.', ['מה עם דנה?'], people);
  assert.ok(one.includes('דנה לוי') && !one.includes('רון שגיא:'));
});

test('contacts in the chat: the assistant\'s reply in a chat run gets the block; replies outside a chat run do not', () => {
  const db = open(':memory:'); const store = createStore(db); const knowledge = createKnowledge(db, store); const chat = createChat(db, store, knowledge);
  const a = store.assistantId(), owner = store.ownerId();
  store.createPerson(owner, { name: 'דנה לוי', role: 'contact', emails: ['dana@client.example'], phones: '050-1234567' });
  const msg = chat.sendChat(owner, { text: 'מה עם דנה לוי?' });
  const run = db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'chat')").run(new Date().toISOString()).lastInsertRowid;
  db.prepare('INSERT INTO run_messages (run_id, msg_id) VALUES (?,?)').run(run, msg.id);
  const r = chat.sendChat(a, { text: 'דנה לוי שלחה את האישור אתמול.' }, { agent: true });
  assert.ok(r.text.includes(MARK) && r.text.includes('050-1234567') && r.text.includes('dana@client.example'));
  db.prepare('UPDATE claude_runs SET finished_at=? WHERE id=?').run(new Date().toISOString(), run);
  const sys = chat.sendChat(a, { text: 'דנה לוי שלחה מייל חדש.' }, { agent: true });
  assert.ok(!String(sys.text || '').includes(MARK), 'no open chat run: unchanged');
});

test('contacts: a machine address (calendar@, no-reply@) is not a person and never shows in the block', () => {
  const ppl = [
    { id: 50, name_he: 'יומן', name_en: 'calendar', role: 'contact', emails: ['calendar@builder.example'], phones: [] },
    { id: 51, name_he: 'תמר כהן', role: 'contact', emails: ['tamar@builder.example', 'do-not-reply@plans.example'], phones: [] },
  ];
  const out = withContacts('אין לי כלי שיוצר זימון ביומן Outlook.', ['תכין זימון ביומן'], ppl);
  assert.ok(!out.includes(MARK), out);
  const t = withContacts('תמר כהן אישרה.', ['מה עם תמר כהן?'], ppl);
  assert.ok(t.includes('tamar@builder.example') && !t.includes('do-not-reply@'), t);
});

test('contacts: only people the answer names in full; a first name alone, another person with the same first name, or a common word never adds a block', () => {
  const ppl = [
    P(60, 'אלה ברק', { phones: ['050-1111111'] }),
    P(61, 'עומר דור', { emails: ['omer.d@builder.example'], role_text: 'מנהל פרויקט' }),
    P(62, 'נועם גל', { phones: ['052-2222222'] }),
  ];
  // "אלה" is also the word "these"; "עומר" here is a different עומר (not in the list)
  const out = withContacts('אלה המסמכים שמצאתי. ההצעה של עומר שגב לא מצורפת.', ['מי שלח את ההצעה של עומר שגב?'], ppl);
  assert.ok(!out.includes(MARK), out);
  // asked by first name, answered with the first name only: no block (the reply must name the person)
  assert.ok(!withContacts('נועם אישר.', ['מה עם נועם?'], ppl).includes(MARK));
  // named in full: the block has that person and nobody else
  const named = withContacts('היועץ הוא נועם גל. אלה פרטי ההצעה.', ['מי היועץ?'], ppl);
  assert.ok(named.includes('נועם גל: 📞 052-2222222'), named);
  assert.ok(!named.includes('אלה ברק') && !named.includes('עומר דור'), named);
});
