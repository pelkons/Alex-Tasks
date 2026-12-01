'use strict';
// PROJECT CHAT STAYS IN ITS PROJECT (the owner's rule, enforced in code): a reply posted in a project's chat may not name another project
// (its name or an alias) or a task of another project, unless the owner himself named that project in the messages this run answers.
// The reply is refused with the list of offenders so the assistant rewrites it; a third refusal in the same run drops the offending lines instead.
const { wordRe } = require('./entities');

const TASK_REFS = /(?:משימ(?:ה|ות)\s*(?:מס(?:פר|')?\s*)?|#|\/task\/)(\d{1,6}(?:\s*(?:,|ו-?|and)\s*\d{1,6})*)/giu;

function taskIdsIn(text) {
  const out = new Set();
  for (const m of String(text || '').matchAll(TASK_REFS)) for (const n of m[1].match(/\d+/g)) out.add(+n);
  return [...out];
}

// projects: [{id, name_he, aliases (JSON or array), is_default}]; taskProject(id) -> project id or null
function offenders(text, projectId, asked, projects, taskProject) {
  const t = String(text || '');
  const q = (asked || []).join('\n');
  const terms = (p) => [p.name_he, ...(Array.isArray(p.aliases) ? p.aliases : JSON.parse(p.aliases || '[]'))].filter((x) => x && [...String(x).trim()].length >= 3);
  const own = projects.find((p) => p.id === projectId);
  const ownTerms = new Set((own ? terms(own) : []).map((x) => x.toLowerCase()));
  const allowed = new Set([projectId]);
  for (const p of projects) if (p.id !== projectId && terms(p).some((x) => wordRe(x).test(q))) allowed.add(p.id);
  const out = [];
  for (const p of projects) {
    if (p.is_default || allowed.has(p.id)) continue;
    const hit = terms(p).find((x) => !ownTerms.has(x.toLowerCase()) && wordRe(x).test(t));
    if (hit) out.push({ kind: 'project', id: p.id, term: hit, name: p.name_he });
  }
  for (const id of taskIdsIn(t)) {
    const pid = taskProject(id);
    if (pid == null || allowed.has(pid)) continue;
    const p = projects.find((x) => x.id === pid);
    if (!p || p.is_default) continue;
    out.push({ kind: 'task', id, term: String(id), name: p.name_he });
  }
  return out;
}

// the reply without the lines that name an offender (the last resort)
function strip(text, offs) {
  const bad = (x) => offs.some((o) => (o.kind === 'project' ? wordRe(o.term).test(x) : taskIdsIn(x).includes(o.id)));
  // sentence by sentence, so the allowed part of a paragraph stays
  const lines = String(text || '').split('\n').map((l) => (bad(l) ? l.split(/(?<=[.!?])\s+/).filter((x) => !bad(x)).join(' ') : l));
  return lines.join('\n').replace(/\n{3,}/g, '\n\n').trim();
}

function refusal(offs) {
  const list = offs.map((o) => (o.kind === 'project' ? `"${o.term}" (${o.name})` : `משימה ${o.id} (${o.name})`)).join(', ');
  return `התשובה נדחתה: זה הצ׳אט של הפרויקט הזה, והבעלים לא שאל על פרויקטים אחרים. הסירו כל אזכור של: ${list}. אל תציינו פרויקטים, משימות או אנשים של פרויקטים אחרים; מותר רק לשאול בסוף, בלי שמות, אם לחפש גם בפרויקטים אחרים. שלחו את התשובה המלאה מחדש.`;
}

module.exports = { offenders, strip, refusal, taskIdsIn };
