'use strict';
// Agent Skills (docs/SKILLS.md). The rarely needed parts of the assistant's instructions are marked in agent/AGENTS.template.md with
// <!--SKILL:name-->...<!--/SKILL:name--> (a block may belong to several skills: <!--SKILL:a,b-->). With skills ON the renderer cuts them out of
// AGENTS.md, keeps the short <!--STUB-->...<!--/STUB--> lines in their place, and writes each skill the model may open itself into
// agent/.agents/skills/<name>/SKILL.md (Codex and Antigravity read that folder; agent/.claude/skills is a link to it for Claude Code).
// CODE OVER RULES: wherever the runner knows the situation (a protocol, a voice message, mail with attachments, the daily import, a pinned task...),
// it puts the skill's text into the prompt itself (`choose` + `block`); the model's own choice is only for open questions in the chat.
// With skills OFF (env MESIMOT_SKILLS=off, or the setting agent_skills = off) the old single file is rendered, nothing is injected.

// visible: written as a SKILL.md the model can open; when(s): the runner injects it for these signals (see signals in lib/runner.js)
const has = (a, x) => Array.isArray(a) && a.includes(x);
const t = (s) => String(s.chatText || '');
// the mail text without the header lines of forwarded / quoted mail (their send time is not a meeting)
const HDR = /^[\s\u200e\u200f]*(?:from|sent|date|to|cc|subject|מאת|נשלח|תאריך|אל|עותק|נושא)\s*:.*$/gim;
const m = (s) => String(s.mailText || '').replace(HDR, '');
// Hebrew has no \b: a word starts after the start or a space, with an optional ו/ש prefix
const W = (alts) => new RegExp(`(?:^|[\\s"'(])[וש]?(?:${alts})`, 'i');
// the mail asks the owner something / mentions a meeting (the code only injects the skill when the mail is about it)
const ASKS = /\?|האם|אנא|נא\s|בבקשה|אבקש|מבקש|מבקשת|לאשר|אישורך|אישורכם|להשיב|תשובתך|תשובתכם|לחזור\s+אלי|לעדכן\s+אותי|ממתינ(?:ה|ים)\s+ל|please|could\s+you|kindly|approve|rsvp/i;
const MEETS = /פגיש|ישיב|סיור|זימון|מוזמנ|בשעה|\b\d{1,2}:\d{2}\b|meeting|invitation|appointment|zoom|teams/i;
// the owner asks to send or answer mail (not "send ME the file")
const SENDS = W('תשלח(?!\\s+לי)|שלח(?!\\s+לי)|לשלוח|תענה|לענות|תשיב|להשיב|תכתוב\\s+ל|תכתבי\\s+ל|לכתוב\\s+ל|תעביר\\s+ל(?!י)|תזכיר\\s+ל(?!י)');
const SKILLS = [
  { name: 'meeting-minutes', visible: true,
    description: 'Use when an email, an attachment, an uploaded file or a chat message is a meeting protocol or meeting summary (פרוטוקול, סיכום פגישה/ישיבה), or when the owner asks about protocol items or to move one to the tasks ("תעביר את סעיף 3 למשימות"). How protocols and their items are stored, which items are recommended, and the report.',
    when: (s) => s.protocol || /^protocol:/.test(s.pinnedRef || '') || has(s.gate, 'protocol') || /פרוטוקול|סעיף|סיכום\s+(?:ה)?(?:ישיבה|פגישה|דיון)/.test(t(s)) },
  { name: 'owner-documents', visible: true,
    description: 'Use when the owner attaches or uploads a file in the chat or on a project page (a file ID with a text status), or asks what to do with a document he sent: information or a task, its summary, project and facts, and what to say about a file that cannot be read.',
    when: (s) => s.uploads },
  { name: 'email-attachments', visible: false, when: (s) => s.attachments || has(s.gate, 'attachments') },
  { name: 'reply-drafts', visible: true,
    description: 'Use when an email asks the owner something (a question, an approval, an invitation, a reply deadline) or when the owner asks you to prepare an answer to someone ("תכין תשובה לנועה"): the Hebrew reply draft on the task card, in his writing style.',
    when: (s) => (s.emails > 0 && s.job !== 'import_fyi' && ASKS.test(m(s))) || /^email:/.test(s.pinnedRef || '') || has(s.gate, 'style') || /טיוט|תשובה|להשיב|תשיב|תענה|לענות/.test(t(s)) },
  { name: 'outgoing-mail', visible: true,
    description: 'Use before you prepare ANY email to be sent ("תענה לו ש...", "תכתוב לקבלן...", "תשלח לדנה...", a scheduled mail, a test mail), when the owner replies to a mail draft card, or when he asks whether a mail was sent: draft cards, approval, scheduling, recipients and his writing style.',
    when: (s) => s.replyOutbox || s.draftOpen || has(s.gate, 'style') || SENDS.test(t(s)) || /(?:e-?mail|\bmail\b|письм|отправ|ответь|מייל|דוא["״]?ל).{0,40}(?:נשלח|שלחת|sent|отправ)|(?:נשלח|שלחת).{0,40}(?:מייל|דוא["״]?ל)/i.test(t(s)) },
  { name: 'calendar', visible: true,
    description: 'Use when a meeting or event (date, time, place) appears in an email or the chat, when the owner asks about his meetings or calendar ("מתי הפגישה הבאה עם X?"), or wants to add, move or cancel a meeting. Includes the read-only mirror of his Outlook meetings.',
    when: (s) => (s.emails > 0 && MEETS.test(m(s))) || /^day:/.test(s.pinnedRef || '') || /פגיש|יומן|ישיב|לוח\s+שנה|אירוע|calendar|meeting|встреч/i.test(t(s)) },
  { name: 'voice-messages', visible: false, when: (s) => s.voice || /[Ѐ-ӿ]/.test(t(s)) },
  { name: 'names-hebrew', visible: false, when: (s) => s.latin || s.job === 'names' },
  { name: 'daily-import', visible: false, when: (s) => s.trigger === 'import' },
  { name: 'task-chat', visible: false, when: (s) => !!s.pinned || has(s.gate, 'task_chat') },
  { name: 'replies', visible: false, when: (s) => s.replyCtx },
  { name: 'mail-filters', visible: true,
    description: 'Use when the owner asks to filter or ignore mail, or to treat mail as information only, by sender, domain or words ("תסנן מיילים מ-X", "תתעלם ממיילים של דומיין Y", "מיילים שמכילים Z הם לידיעה בלבד"), or asks about his mail rules.',
    when: (s) => /סנן|סינון|תתעלם|להתעלם|פילטר|ספאם|פרסומ|לידיעה\s+בלבד|כל\s+ה?מיילים?\s+(?:של|מ)|filter|spam/i.test(t(s)) },
  { name: 'priority-rules', visible: true,
    description: 'Use when the owner asks to make some kind of task or mail more or less important as a rule ("תמיד תעדיף מיילים מאבי", "מיילים שאני רק בעותק פחות חשובים"), to change or remove such a rule, or asks why a task has its priority.',
    when: (s) => /חשיבות|עדיפות|תעדיף|לתעדף|חשוב(?:ים|ות)?\s+יותר|פחות\s+חשוב|דחוף\s+יותר|priority|важн|приоритет/i.test(t(s)) },
  { name: 'recycle-bin', visible: true,
    description: 'Use when the owner asks to delete a task, project, person, protocol, meeting, mail rule or chat message, to restore something deleted, or asks about the recycle bin (סל מחזור) or about a mail that is gone.',
    when: (s) => /מחק|מחיק|למחוק|סל\s*(?:ה)?מחזור|שחזר|לשחזר|restore|delete|удал/i.test(t(s)) },
  { name: 'send-documents', visible: true,
    description: 'Use when the owner asks you to send him a document or a file ("תשלח לי את נספח התנועה", "אני צריך את הקובץ האחרון"): find the newest version and attach it to your reply.',
    when: (s) => /תשלח\s+לי|שלח\s+לי|תעביר\s+לי|תביא\s+לי|קובץ|מסמך|נספח|pdf|файл|документ|пришли/i.test(t(s)) },
  { name: 'drive', visible: true,
    description: 'Use when the owner asks to save a file to his OneDrive, Google Drive, Dropbox or work folder ("תשמור את זה בוואן דרייב"), to see, create, move, rename or delete something there, or asks where a file was saved.',
    when: (s) => s.job === 'routine' || String(s.pinnedRef || '').startsWith('routine:') || /וואן\s*דרייב|ואן\s*דרייב|וואןדרייב|one\s*drive|דרייב|google\s*drive|dropbox|דרופבוקס|תיקיית\s+(?:ה)?עבודה|work\s*folder|ל?תיקי(?:י)?ה\s+של\s+(?:ה)?פרויקט|драйв|папк|ван\s*драйв/i.test(t(s)) },
  { name: 'reminders', visible: true,
    description: 'Use when the owner asks to be reminded about a task at a certain time ("תזכיר לי מחר בבוקר על 312", "תזכיר לי על זה ביום ראשון ב-10"): a reminder on that task, not a new due date.',
    when: (s) => /תזכיר|תזכורת|להזכיר|remind|напомн/i.test(t(s)) },
  { name: 'archive', visible: true,
    description: 'Use when the owner asks to see closed tasks or the archive ("תראה לי את הארכיון", "איפה המשימות שהושלמו"), asks about old mail from earlier years, or when a search result is marked archive / archived (the old Outlook mail archive).',
    when: (s) => s.archivedEmail || /ארכיון|ישנ(?:ים|ות)|לפני\s+שנה|שנה\s+שעברה|archive|архив/i.test(t(s)) },
  { name: 'scheduled-jobs', visible: false, when: (s) => s.job === 'pulse' || s.job === 'curator' },
  { name: 'interactive', visible: true,
    description: 'Use when a person runs you interactively inside this folder or the repository (there is no runner prompt with TRIGGER) and asks you to work with the task system.',
    when: () => false },
];
const NAMES = SKILLS.map((x) => x.name);
const byName = Object.fromEntries(SKILLS.map((x) => [x.name, x]));

// the switch: the env var wins over the setting; the default is ON
function enabled(db = null, env = process.env) {
  const e = String(env.MESIMOT_SKILLS || '').trim().toLowerCase();
  if (['off', '0', 'false', 'no'].includes(e)) return false;
  if (['on', '1', 'true', 'yes'].includes(e)) return true;
  try { const v = db && db.prepare("SELECT value FROM settings WHERE key='agent_skills'").get()?.value; if (v === 'off') return false; if (v === 'on') return true; } catch { /* no settings table */ }
  return true;
}

const BLOCK = /<!--SKILL:([a-z0-9,-]+)-->([\s\S]*?)<!--\/SKILL:\1-->/g;
const STUB = /<!--STUB-->([\s\S]*?)<!--\/STUB-->/g;
// skills OFF: the old single file (the blocks stay where they are, the stubs go)
const inline = (text) => text.replace(/<!--STUB-->[\s\S]*?<!--\/STUB-->\n?/g, '').replace(BLOCK, (m, names, body) => body);
// skills ON: the core (stubs instead of the blocks) and the text of every skill (its blocks in template order)
function split(text) {
  const bodies = {};
  const core = text.replace(BLOCK, (m, names, body) => {
    for (const n of names.split(',')) { if (!byName[n]) throw new Error(`unknown skill "${n}" in the template`); bodies[n] = (bodies[n] ? bodies[n] + '\n\n' : '') + body.trim(); }
    return '';
  }).replace(STUB, (m, body) => body).replace(/\n{4,}/g, '\n\n\n');
  return { core, bodies };
}
// SKILL.md: the frontmatter Claude Code, Codex and Antigravity read (name + description), then the text
const skillFile = (name, body) => `---\nname: ${name}\ndescription: ${JSON.stringify(byName[name].description)}\n---\n<!-- Generated from agent/AGENTS.template.md and the configuration. Do not edit. -->\n\n${body}\n`;

// the skills the code injects for these signals, in a fixed order
function choose(signals) { return SKILLS.filter((x) => { try { return x.when(signals || {}); } catch { return false; } }).map((x) => x.name); }
const HEAD = 'INSTRUCTIONS FOR THIS RUN';
function block(names, bodies) {
  const use = names.filter((n) => bodies[n]);
  if (!use.length) return '';
  return `== ${HEAD} (skills the code matched to this run: ${use.join(', ')}. They add to your instructions and replace nothing in them: follow each one only where its situation really occurs in this run, and do not open them again) ==\n${use.map((n) => bodies[n]).join('\n\n')}\n== END OF ${HEAD} ==\n\n`;
}
// which skills a prompt carries, and which ones the model opened itself (Claude Code: the Skill tool or a Read of SKILL.md; Codex: a shell read)
function injectedIn(prompt) { const m = new RegExp(`== ${HEAD} \\(skills the code matched to this run: ([a-z0-9, -]+)\\.`).exec(String(prompt || '')); return m ? m[1].split(',').map((x) => x.trim()).filter(Boolean) : []; }
function openedIn(toolCalls) {
  const out = new Set();
  for (const c of toolCalls || []) {
    if (c.name === 'Skill' && c.input && c.input.skill) out.add(String(c.input.skill).replace(/^.*:/, ''));
    const hay = c.name === 'Skill' ? '' : JSON.stringify(c.input || '');
    for (const m of hay.matchAll(/skills\/([a-z0-9-]+)\/SKILL\.md/g)) out.add(m[1]);
  }
  return [...out];
}
module.exports = { SKILLS, NAMES, byName, enabled, inline, split, skillFile, choose, block, injectedIn, openedIn, HEAD };
