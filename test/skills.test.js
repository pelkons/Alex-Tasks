'use strict';
// Agent Skills (docs/SKILLS.md): the template is cut into a core AGENTS.md and skills; OFF renders the old single file; the code injects a skill when it knows the situation.
const os = require('os'); const path = require('path'); const fs = require('fs');
const test = require('node:test');
const assert = require('node:assert/strict');
const skills = require('../lib/skills');
const agentdoc = require('../lib/agentdoc');
const { buildArgs } = require('../lib/agents/claude-code');
const { open } = require('../lib/db');

const cfg = require('./fixtures/config.json');
const TPL = path.join(__dirname, '..', 'agent', 'AGENTS.template.md');
const text = fs.readFileSync(TPL, 'utf8');

test('the template: every block names a known skill, every skill has a text, every visible skill a "Use when/before" description', () => {
  const { core, bodies } = skills.split(text);
  for (const n of skills.NAMES) assert.ok(bodies[n] && bodies[n].length > 200, `skill ${n} has a text`);
  for (const s of skills.SKILLS.filter((x) => x.visible)) assert.match(s.description, /^Use (when|before) /, s.name);
  assert.ok(!/<!--\/?(SKILL|STUB)/.test(core), 'no markers left in the core');
  assert.throws(() => skills.split('<!--SKILL:nope-->x<!--/SKILL:nope-->'), /unknown skill/);
});

test('OFF: the old single file (no stub, every section); ON: the core is much smaller and keeps the stubs', () => {
  for (const mode of ['cli', 'mcp', 'only']) {
    const off = agentdoc.render(TPL, cfg, { mode }), on = agentdoc.render(TPL, cfg, { mode, skills: true });
    assert.ok(!/<!--\/?(SKILL|STUB)/.test(off + on), mode);
    assert.ok(!off.includes('# Skills: instructions for rarer situations'), 'the stubs are not in the old file');
    for (const h of ['# Voice messages', '# Daily email import', '# Mail filters', '## Deleting goes to the recycle bin', '# Writing style (enforced by code)']) assert.ok(off.includes(h), `${mode}: ${h}`);
    assert.ok(on.includes('# Skills: instructions for rarer situations') && !on.includes('# Voice messages') && !on.includes('# Daily email import'));
    assert.ok(on.includes('## Deleting goes to the recycle bin') && on.includes('You can never approve or send it') && on.includes('skill `outgoing-mail`'), 'the safety rules stay in the core');
    assert.ok(Buffer.byteLength(on) < Buffer.byteLength(off) * 0.75, `${mode}: the core is at least a quarter smaller`);
  }
});

test('write(): the visible skills as SKILL.md, .claude/skills links to them; OFF removes them; the state names the switch', () => {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'mesimot-skills-'));
  agentdoc.install(dir, { cfg, mode: 'mcp', skills: true });
  const visible = skills.SKILLS.filter((x) => x.visible).map((x) => x.name);
  assert.deepEqual(fs.readdirSync(path.join(dir, '.agents', 'skills')).sort(), [...visible].sort());
  const sk = fs.readFileSync(path.join(dir, '.agents', 'skills', 'reminders', 'SKILL.md'), 'utf8');
  assert.match(sk, /^---\nname: reminders\ndescription: "Use when [^\n]+"\n---\n/);
  assert.ok(sk.includes('# Reminders') && !sk.includes('{{'));
  assert.ok(fs.lstatSync(path.join(dir, '.claude', 'skills')).isSymbolicLink());
  assert.ok(fs.existsSync(path.join(dir, '.claude', 'skills', 'reminders', 'SKILL.md')));
  assert.equal(agentdoc.state(dir), 'claude-code:mcp:skills');
  assert.equal(agentdoc.sync(dir, 'claude-code', 'mcp', { cfg, skills: true }), false, 'nothing to do twice');
  // a skill folder of someone else stays
  fs.mkdirSync(path.join(dir, '.agents', 'skills', 'own'), { recursive: true });
  assert.equal(agentdoc.sync(dir, 'claude-code', 'mcp', { cfg, skills: false }), true);
  assert.equal(agentdoc.state(dir), 'claude-code:mcp');
  assert.deepEqual(fs.readdirSync(path.join(dir, '.agents', 'skills')), ['own']);
  assert.ok(!fs.existsSync(path.join(dir, '.claude', 'skills')));
  assert.ok(fs.readFileSync(path.join(dir, 'AGENTS.md'), 'utf8').includes('# Voice messages'));
});

test('the switch: env wins over the setting, the default is on', () => {
  const db = open(':memory:');
  assert.equal(skills.enabled(db, {}), true);
  db.prepare("INSERT INTO settings (key, value) VALUES ('agent_skills', 'off')").run();
  assert.equal(skills.enabled(db, {}), false);
  assert.equal(skills.enabled(db, { MESIMOT_SKILLS: 'on' }), true);
  assert.equal(skills.enabled(null, { MESIMOT_SKILLS: 'off' }), false);
});

test('choose(): the code picks the skill for the situation it knows', () => {
  const c = (s) => skills.choose(s);
  assert.deepEqual(c({ trigger: 'chat', job: 'chat', chatText: 'שלום' }), []);
  assert.ok(c({ chatText: 'תזכיר לי מחר ב-9 על 312' }).includes('reminders'));
  assert.ok(c({ chatText: 'תמיד תעדיף מיילים מאבי' }).includes('priority-rules'));
  assert.ok(c({ chatText: 'תסנן מיילים מהדומיין promo.example' }).includes('mail-filters'));
  assert.ok(c({ chatText: 'תשלח לי את נספח התנועה' }).includes('send-documents'));
  assert.ok(c({ chatText: 'תענה לו שנגיע ביום שני' }).includes('outgoing-mail'));
  assert.ok(c({ chatText: 'תמחק את המשימה' }).includes('recycle-bin'));
  for (const x of ['תשמור את זה בוואן דרייב', 'save it to OneDrive', 'תשים בתיקיית העבודה', 'сохрани в папку проекта']) assert.ok(c({ chatText: x }).includes('drive'), x);
  assert.ok(!c({ chatText: 'תשלח לי את הקובץ' }).includes('drive'));
  assert.ok(c({ voice: true }).includes('voice-messages') && c({ chatText: 'напомни мне' }).includes('voice-messages'));
  assert.ok(c({ uploads: true }).includes('owner-documents'));
  assert.ok(c({ protocol: true, emails: 1, attachments: true }).includes('meeting-minutes') && c({ emails: 1, attachments: true }).includes('email-attachments'));
  // an email gets the reply-draft and calendar skills only when it asks something / mentions a meeting
  assert.deepEqual(c({ emails: 1, mailText: 'עדכון: בקומה 6 הסתיימה היציקה' }), []);
  assert.ok(c({ emails: 1, mailText: 'אפשר לקבל את התוכנית עד יום חמישי?' }).includes('reply-drafts'));
  assert.ok(c({ emails: 1, mailText: 'נקבעה פגישה ביום שלישי בשעה 10:00' }).includes('calendar'));
  assert.ok(!c({ emails: 1, mailText: 'לטיפולך\n\u200fמאת: נועה\n\u200fנשלח: Monday, 23 November 2026 17:40\n\u200fנושא: חוזה\nמצורף החוזה' }).includes('calendar'), 'the send time of a forwarded mail is not a meeting');
  // "mail" alone is not a request to send one; "send ME the file" is a document, not a mail
  assert.deepEqual(c({ chatText: 'תמיד תעדיף מיילים מאבי כהן' }), ['priority-rules']);
  assert.ok(!c({ chatText: 'תשלח לי את נספח התנועה' }).includes('outgoing-mail'));
  assert.ok(c({ chatText: 'תכתוב ליעל שהתוכניות אושרו' }).includes('outgoing-mail') && c({ draftOpen: true }).includes('outgoing-mail'));
  assert.deepEqual(c({ trigger: 'import', job: 'import_fyi' }).includes('daily-import'), true);
  assert.ok(c({ pinned: 7 }).includes('task-chat'));
  assert.ok(c({ replyCtx: true, replyOutbox: true }).includes('outgoing-mail'));
  assert.ok(c({ job: 'names' }).includes('names-hebrew') && c({ job: 'pulse' }).includes('scheduled-jobs'));
  assert.deepEqual(c({ job: 'gate', gate: ['protocol'] }), ['meeting-minutes']);
});

test('block(), injectedIn() and openedIn()', () => {
  const b = skills.block(['reminders', 'archive', 'nope'], { reminders: '# Reminders\nx', archive: '# Archive\ny' });
  assert.match(b, /^== INSTRUCTIONS FOR THIS RUN /);
  assert.deepEqual(skills.injectedIn(`HEAD\n\n${b}REST`), ['reminders', 'archive']);
  assert.equal(skills.block([], {}), '');
  assert.deepEqual(skills.openedIn([{ name: 'Skill', input: { skill: 'calendar' } }, { name: 'Read', input: { file_path: '/a/agent/.claude/skills/archive/SKILL.md' } }, { name: 'shell', input: { command: 'cat .agents/skills/reminders/SKILL.md' } }]), ['calendar', 'archive', 'reminders']);
});

test('Claude Code: the Skill tool and only our skills when skills are on; the arguments are unchanged otherwise', () => {
  const off = buildArgs({ prompt: 'P', readPaths: ['/a'] }), on = buildArgs({ prompt: 'P', readPaths: ['/a'], skills: true });
  assert.equal(on[on.indexOf('--tools') + 1], 'Bash,Read,Skill');
  assert.ok(on.slice(on.indexOf('--allowedTools'), on.indexOf('--disallowedTools')).includes('Skill'));
  const st = JSON.parse(on[on.indexOf('--settings') + 1]);
  assert.equal(st.disableBundledSkills, true); assert.deepEqual(st.skillOverrides, { design: 'off', doctor: 'off', 'plugin-authoring': 'off' });
  assert.ok(!off.includes('Skill') && !off[off.indexOf('--settings') + 1].includes('Skills'));
});
