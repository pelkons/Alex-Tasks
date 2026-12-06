'use strict';
// Every tool: valid arguments make the right HTTP call (method, URL, query, body); invalid ones are refused before any call.
const test = require('node:test');
const assert = require('node:assert/strict');
const { TOOLS, forProfile, PROFILES } = require('../lib/mcp/tools');
const { validateArgs } = require('../lib/mcp/validate');
const { createMcpServer, formatResult, CAP } = require('../lib/mcp/server');

function fakeApi(replies = {}) {
  const calls = [];
  const rec = (m) => async (url, body, query) => { calls.push({ m, url, ...(m === 'GET' ? (body ? { query: body } : {}) : { ...(body !== undefined ? { body } : {}), ...(query ? { query } : {}) }) }); return replies[m + ' ' + url] ?? { ok: true }; };
  return { calls, get: rec('GET'), post: rec('POST'), patch: rec('PATCH'), del: rec('DELETE') };
}
const byName = Object.fromEntries(TOOLS.map((t) => [t.name, t]));
async function run(name, args, replies) {
  const api = fakeApi(replies);
  const v = validateArgs(byName[name], args, {});
  assert.ok(v.ok, v.error);
  await byName[name].call(v.value, api);
  return api.calls;
}

// name -> [valid args, expected calls]. A new tool without a line here fails the coverage test below.
const CASES = {
  show: [{ kind: 'task', id: '104' }, [{ m: 'GET', url: '/api/tasks/104' }]],
  task_list: [{ open: true, project: 'Tower', overdue: true, limit: 5 }, [{ m: 'GET', url: '/api/tasks', query: { open: true, project: 'Tower', overdue: true, limit: 5 } }]],
  search: [{ q: 'pour', project: 'Tower', archive: true, mail_archive: 'only' }, [{ m: 'GET', url: '/api/search', query: { q: 'pour', project: 'Tower', archive: true, mail_archive: 'only' } }]],
  ask: [{ q: 'when?', project: 3 }, [{ m: 'GET', url: '/api/ask', query: { q: 'when?', project: 3 } }]],
  project_list: [{}, [{ m: 'GET', url: '/api/projects' }]],
  project_people: [{ project: 'Tower', role: 'architect' }, [{ m: 'GET', url: '/api/projects/Tower/people', query: { role: 'architect' } }]],
  person_find: [{ query: 'dana' }, [{ m: 'GET', url: '/api/people' }]],
  file_list: [{ project: 2 }, [{ m: 'GET', url: '/api/files', query: { project: 2 } }]],
  chat_list: [{}, [{ m: 'GET', url: '/api/chat', query: { limit: 20 } }]],
  pending: [{}, [{ m: 'GET', url: '/api/pending' }]],
  attention_list: [{ status: 'all' }, [{ m: 'GET', url: '/api/attention', query: { status: 'all' } }]],
  calendar_list: [{ from: '2026-11-29', to: '2026-12-05' }, [{ m: 'GET', url: '/api/calendar', query: { from: '2026-11-29', to: '2026-12-05' } }]],
  outbox_list: [{ status: 'pending' }, [{ m: 'GET', url: '/api/outbox', query: { status: 'pending' } }]],
  trash_list: [{ kind: 'task' }, [{ m: 'GET', url: '/api/trash', query: { kind: 'task' } }]],
  style_for: [{ to: 'dana@x.example' }, [{ m: 'GET', url: '/api/styles/for', query: { to: 'dana@x.example' } }]],
  apply: [{ dry: true, email: '7', decisions: [{ task: 1, action: 'no_change', reason: 'x' }], summary: 's' }, [{ m: 'POST', url: '/api/apply', body: { email: 7, decisions: [{ task: 1, action: 'no_change', reason: 'x' }], summary: 's' }, query: { dry: '1' } }]],
  run_summary: [{ text: 'סיכום' }, [{ m: 'POST', url: '/api/run-summary', body: { text: 'סיכום' } }]],
  task_create: [{ title: 'T', project: 'P', due: '2026-11-29', assignee: null, parent: 3 }, [{ m: 'POST', url: '/api/tasks', body: { title: 'T', project: 'P', due: '2026-11-29', assignee: null, parent: 3 } }]],
  task_update: [{ id: '104', due: 'none', status: 'בטיפול', desc: 'd' }, [{ m: 'PATCH', url: '/api/tasks/104', body: { due: null, status: 'בטיפול', desc: 'd' } }]],
  note_add: [{ task: 104, text: "it's \"quoted\"" }, [{ m: 'POST', url: '/api/notes', body: { task: 104, text: "it's \"quoted\"" } }]],
  draft_add: [{ task: 4, text: 'hi', long: true }, [{ m: 'POST', url: '/api/tasks/4/drafts', body: { text: 'hi', long: true } }]],
  chat_send: [{ text: 'hi', task: [5, 6], file: '7', main: true }, [{ m: 'POST', url: '/api/chat', body: { text: 'hi', task: '5,6', file: '7', main: true } }]],
  person_add: [{ name: 'דנה', emails: ['d@x.example'], status: 'partial' }, [{ m: 'POST', url: '/api/people', body: { name: 'דנה', emails: ['d@x.example'], status: 'partial' } }]],
  person_update: [{ person: 'דנה לוי', company: 'C' }, [{ m: 'PATCH', url: '/api/people/%D7%93%D7%A0%D7%94%20%D7%9C%D7%95%D7%99', body: { company: 'C' } }]],
  person_merge: [{ from: 14, into: 9 }, [{ m: 'POST', url: '/api/people/14/merge', body: { into: 9 } }]],
  project_propose: [{ name: 'Park', aliases: 'a,b', from: 'email:5' }, [{ m: 'POST', url: '/api/projects/propose', body: { name: 'Park', aliases: 'a,b', from: 'email:5' } }]],
  project_update: [{ project: 2, summary: 's' }, [{ m: 'PATCH', url: '/api/projects/2', body: { summary: 's' } }]],
  calendar_add: [{ title: 'Meet', start: '2026-11-29 11:00', task: 104 }, [{ m: 'POST', url: '/api/calendar/items', body: { title: 'Meet', start: '2026-11-29 11:00', task: 104 } }]],
  calendar_update: [{ id: 3, start: '30/11/2026 09:00' }, [{ m: 'PATCH', url: '/api/calendar/items/3', body: { start: '30/11/2026 09:00' } }]],
  calendar_delete: [{ id: 3 }, [{ m: 'DELETE', url: '/api/calendar/items/3' }]],
  attention_add: [{ kind: 'question', text: 'q', task: 4 }, [{ m: 'POST', url: '/api/attention', body: { kind: 'question', text: 'q', task: 4 } }]],
  attention_update: [{ id: 5, status: 'dismissed' }, [{ m: 'PATCH', url: '/api/attention/5', body: { status: 'dismissed' } }]],
  ack: [{ ids: '1,2' }, [{ m: 'POST', url: '/api/ack', body: { ids: [1, 2] } }]],
  outbox_draft: [{ to: 'a@x.example', subject: 'S', body: 'B', reply_email: 9, kind: 'reply' }, [{ m: 'POST', url: '/api/outbox', body: { kind: 'reply', to: 'a@x.example', subject: 'S', body: 'B', reply_email: 9 } }]],
  outbox_update: [{ id: 4, body: 'B2' }, [{ m: 'PATCH', url: '/api/outbox/4', body: { body: 'B2' } }]],
  outbox_cancel: [{ id: 4 }, [{ m: 'POST', url: '/api/outbox/4/cancel', body: {} }]],
  drive_status: [{ job: 7 }, [{ m: 'GET', url: '/api/drive/jobs/7' }]],
  drive_save: [{ files: [812, 813], project: 'Tower', subfolder: 'plans' }, [{ m: 'POST', url: '/api/drive/save', body: { files: [812, 813], project: 'Tower', subfolder: 'plans' } }]],
  drive_list: [{ project: 'Tower', path: 'plans' }, [{ m: 'POST', url: '/api/drive/list', body: { path: 'plans', project: 'Tower' } }]],
  drive_mkdir: [{ project: 'Tower' }, [{ m: 'POST', url: '/api/drive/mkdir', body: { project: 'Tower', path: '' } }]],
  drive_move: [{ from: 'Tower/a.pdf', to_dir: 'Tower/plans' }, [{ m: 'POST', url: '/api/drive/move', body: { from: 'Tower/a.pdf', to_dir: 'Tower/plans' } }]],
  drive_rename: [{ path: 'Tower/a.pdf', name: 'contract' }, [{ m: 'POST', url: '/api/drive/rename', body: { path: 'Tower/a.pdf', name: 'contract' } }]],
  drive_delete: [{ path: 'Tower/old.pdf' }, [{ m: 'POST', url: '/api/drive/delete', body: { path: 'Tower/old.pdf' } }]],
  drive_cancel: [{ id: 7 }, [{ m: 'POST', url: '/api/drive/jobs/7/cancel', body: {} }]],
  drive_read: [{ project: 'Tower', path: 'plans/a.docx', offset: 20000 }, [{ m: 'POST', url: '/api/drive/read', body: { path: 'plans/a.docx', project: 'Tower', offset: 20000 } }]],
  drive_search: [{ q: 'permit', names_only: true }, [{ m: 'POST', url: '/api/drive/search', body: { q: 'permit', names_only: true } }]],
  sheet_create: [{ name: 'Visits', project: 'Tower', headers: 'date, kind' }, [{ m: 'POST', url: '/api/sheets/create', body: { name: 'Visits', project: 'Tower', headers: ['date', 'kind'] } }]],
  sheet_read: [{ path: 'safety/Visits', range: 'A1:C9' }, [{ m: 'POST', url: '/api/sheets/read', body: { path: 'safety/Visits', range: 'A1:C9' } }]],
  sheet_write: [{ id: 'abc', rows: [['2026-12-10', 'monthly']] }, [{ m: 'POST', url: '/api/sheets/append', body: { id: 'abc', rows: [['2026-12-10', 'monthly']] } }]],
  routine_show: [{ id: 3 }, [{ m: 'GET', url: '/api/routines/3' }]],
  routine_set: [{ id: 3, title: 'Safety', schedule: { kind: 'weekly', days: [4], time: '14:00' }, mail: 'none', state: 'sheet abc' }, [{ m: 'PATCH', url: '/api/routines/3', body: { title: 'Safety', state: 'sheet abc', schedule: { kind: 'weekly', days: [4], time: '14:00' }, mail_rule: null } }]],
  routine_run: [{ id: 3 }, [{ m: 'POST', url: '/api/routines/3/run', body: {} }]],
  consultants: [{ action: 'add', project: 'Tower', role: 'קונסטרוקטור', name: 'Dan', phone: '050' }, [{ m: 'POST', url: '/api/projects/Tower/consultants', body: { role: 'קונסטרוקטור', name: 'Dan', phone: '050' } }]],
  style_check: [{ to: 'a@x.example', body: 'B' }, [{ m: 'POST', url: '/api/styles/check', body: { to: 'a@x.example', body: 'B' } }]],
  confirm: [{ kind: 'project_delete', id: 'Tower', tasks: 'move:Park' }, [{ m: 'POST', url: '/api/confirm', body: { kind: 'project_delete', id: 'Tower', payload: { tasks: 'move:Park' } } }]],
  trash_restore: [{ id: 7 }, [{ m: 'POST', url: '/api/trash/7/restore', body: {} }]],
  person_resolve: [{ person: 35, into: 52, company: 'C' }, [{ m: 'POST', url: '/api/people/35/resolve', body: { into: 52, company: 'C' } }]],
  project_merge: [{ from: 'A', into: 'B' }, [{ m: 'POST', url: '/api/projects/A/merge', body: { into: 'B' } }]],
  project_resolve: [{ project: 5, name: 'N', aliases: 'x,y' }, [{ m: 'POST', url: '/api/projects/5/resolve', body: { name: 'N', aliases: ['x', 'y'].join(',') } }]],
  project_pending: [{ status: 'pending' }, [{ m: 'GET', url: '/api/project-proposals', query: { status: 'pending' } }]],
  project_profile: [{ project: 'P', buildings: 2, floors: '8, 12', as_of: '2026-11-24', source: 'email:7' }, [{ m: 'POST', url: '/api/projects/P/profile', body: { buildings: 2, floors: '8, 12', as_of: '2026-11-24', source: 'email:7' } }]],
  project_status: [{ project: 'P', process: 'permit', text: 'ממתינים', as_of: '2026-11-24', source: 'email:7' }, [{ m: 'POST', url: '/api/projects/P/status', body: { process: 'permit', text: 'ממתינים', as_of: '2026-11-24', source: 'email:7' } }]],
  fact_set: [{ project: 'P', key: 'k', value: 'v', as_of: '24/11/2026' }, [{ m: 'POST', url: '/api/facts', body: { project: 'P', key: 'k', value: 'v', as_of: '24/11/2026' } }]],
  fact_list: [{ project: 'P', history: true }, [{ m: 'GET', url: '/api/facts', query: { project: 'P', history: '1' } }]],
  fact_topic: [{ id: 12, topic: 'permit' }, [{ m: 'POST', url: '/api/facts/topic', body: { id: 12, topic: 'permit' } }]],
  knowledge_list: [{ project: 'P', include_superseded: true }, [{ m: 'GET', url: '/api/knowledge', query: { project: 'P', include_superseded: true } }]],
  knowledge_add: [{ project: 'P', title: 'T', body: 'B' }, [{ m: 'POST', url: '/api/knowledge', body: { project: 'P', title: 'T', body: 'B' } }]],
  knowledge_update: [{ id: 3, body: 'B2' }, [{ m: 'PATCH', url: '/api/knowledge/3', body: { body: 'B2' } }]],
  knowledge_supersede: [{ id: 3, by: 4 }, [{ m: 'POST', url: '/api/knowledge/3/supersede', body: { by: 4 } }]],
  file_classify: [{ id: 7, project: 'P', facts_checked: true }, [{ m: 'PATCH', url: '/api/files/7', body: { project: 'P', facts_checked: true } }]],
  protocol_list: [{ project: 'P' }, [{ m: 'GET', url: '/api/protocols', query: { project: 'P' } }]],
  protocol_add: [{ project: 'P', title: 'T', date: '2026-11-23', next_meeting: '07/12/2026 14:00' }, [{ m: 'POST', url: '/api/protocols', body: { project: 'P', date: '2026-11-23', title: 'T', next_meeting_at: '07/12/2026 14:00' } }]],
  protocol_item_add: [{ protocol: 3, kind: 'action', text: 'T', recommended: true }, [{ m: 'POST', url: '/api/protocols/3/items', body: { kind: 'action', text: 'T', recommended: true } }]],
  protocol_item_update: [{ id: 9, due: '2026-12-02', recommended: false }, [{ m: 'PATCH', url: '/api/protocol-items/9', body: { due: '2026-12-02', recommended: false } }]],
  protocol_item_action: [{ id: 9, action: 'promote' }, [{ m: 'POST', url: '/api/protocol-items/9/promote', body: {} }]],
  filter_list: [{}, [{ m: 'GET', url: '/api/filters' }]],
  filter_add: [{ sender: 'a@spam.example' }, [{ m: 'POST', url: '/api/filters/preview', body: { kind: 'sender', pattern: 'a@spam.example', action: 'skip' } }, { m: 'POST', url: '/api/filters', body: { kind: 'sender', pattern: 'a@spam.example', action: 'skip' } }]],
  filter_preview: [{ domain: 'spam.example', action: 'fyi' }, [{ m: 'POST', url: '/api/filters/preview', body: { kind: 'domain', pattern: 'spam.example', action: 'fyi' } }]],
  filter_delete: [{ id: 2 }, [{ m: 'DELETE', url: '/api/filters/2' }]],
  filter_earlier: [{ id: 2, apply: true }, [{ m: 'POST', url: '/api/filters/2/earlier', body: {} }]],
  filter_update: [{ id: 2, enabled: false }, [{ m: 'PATCH', url: '/api/filters/2', body: { enabled: false } }]],
  priority_rule_list: [{}, [{ m: 'GET', url: '/api/priority-rules' }]],
  priority_rule_add: [{ sender: 'bosses', place: 'cc', contains: ['a', 'b'], action: 'raise', name: 'N' }, [{ m: 'POST', url: '/api/priority-rules', body: { name: 'N', action: 'raise', sender: 'bosses', place: 'cc', contains: ['a', 'b'] } }]],
  priority_rule_update: [{ id: 2, enabled: false, move: 'up' }, [{ m: 'PATCH', url: '/api/priority-rules/2', body: { enabled: false, move: 'up' } }]],
  priority_rule_delete: [{ id: 2 }, [{ m: 'DELETE', url: '/api/priority-rules/2' }]],
  priority_rule_preview: [{ place: 'only', action: 'raise' }, [{ m: 'POST', url: '/api/priority-rules/preview', body: { action: 'raise', place: 'only' } }]],
  mail_archive: [{ action: 'estimate', emails: 100, full_share: 0.3 }, [{ m: 'GET', url: '/api/mail-archive/estimate', query: { emails: 100, full_share: 0.3 } }]],
  telegram_status: [{}, [{ m: 'GET', url: '/api/telegram/status' }]],
  push_status: [{}, [{ m: 'GET', url: '/api/push/status' }]],
  usage: [{ days: 7, by: 'model' }, [{ m: 'GET', url: '/api/usage', query: { days: 7, by: 'model' } }]],
  bulk: [{ action: 'request', job: 'facts', days: 30 }, [{ m: 'POST', url: '/api/costgate/request', body: { job: 'facts', days: 30 } }]],
  health: [{}, [{ m: 'GET', url: '/api/system-health' }]],
  style_list: [{}, [{ m: 'GET', url: '/api/styles' }]],
  style_show: [{ style: 'base' }, [{ m: 'GET', url: '/api/styles/base' }]],
  style_feedback: [{ to: 'a@x.example', limit: 5 }, [{ m: 'GET', url: '/api/styles/feedback', query: { to: 'a@x.example', limit: 5 } }]],
  style_suggest: [{ style: 'base', reason: 'r', max_words: 80, greeting: 'Hi' }, [{ m: 'PATCH', url: '/api/styles/base', body: { rules: { max_words: 80, greeting: 'Hi' }, reason: 'r' } }]],
  outbox_submit: [{ id: 4 }, [{ m: 'POST', url: '/api/outbox/4/submit', body: {} }]],
};
// invalid arguments: refused before any HTTP call, and the message names the field and shows an example
const BAD = {
  show: [{ kind: 'house', id: 1 }, /"kind" must be one of/],
  task_list: [{ limit: 'many' }, /"limit" must be an integer/],
  search: [{}, /"q" is required/],
  ask: [{ q: '' }, /"q" must not be empty/],
  project_list: [{ find: 5, extra: 1 }, /unknown field "extra"/],
  project_people: [{ role: 'architect' }, /"project" is required/],
  person_find: [{ query: 5, extra: 1 }, /unknown field "extra"/],
  file_list: [{ project: { a: 1 } }, /"project"/],
  chat_list: [{ limit: 0 }, /"limit" must be at least 1/],
  pending: [{ x: 1 }, /unknown field/],
  attention_list: [{ status: 'done' }, /"status" must be one of/],
  calendar_list: [{ from: '29/11' }, /"from" must be a date/],
  outbox_list: [{ id: 'x' }, /"id" must be an integer/],
  trash_list: [{ kind: 'mail' }, /"kind" must be one of/],
  style_for: [{}, /give "to", "reply_email" or "task"/],
  apply: [{ new_task: [] }, /unknown field "new_task"/],
  run_summary: [{ text: '' }, /"text" must not be empty/],
  task_create: [{ title: 'T', due: '29/11' }, /"due" must be a date YYYY-MM-DD/],
  task_update: [{ due: '2026-11-29' }, /"id" is required/],
  note_add: [{ text: 'x' }, /give "task" or "project"/],
  draft_add: [{ task: 4 }, /"text" is required/],
  chat_send: [{}, /"text" is required/],
  person_add: [{ name: '' }, /"name" must not be empty/],
  person_update: [{ company: 'C' }, /"person" is required/],
  person_merge: [{ from: 1 }, /"into" is required/],
  project_propose: [{}, /"name" is required/],
  project_update: [{ summary: 's' }, /"project" is required/],
  calendar_add: [{ title: 'x', start: 'tomorrow' }, /"start" must be a date-time/],
  calendar_update: [{ id: 'abc' }, /"id" must be an integer/],
  calendar_delete: [{}, /"id" is required/],
  attention_add: [{ kind: 'alarm', text: 'x' }, /"kind" must be one of/],
  attention_update: [{ id: 1, status: 'x' }, /"status" must be one of/],
  ack: [{ ids: ['a'] }, /"ids\[0\]" must be an integer/],
  outbox_draft: [{ kind: 'send' }, /"kind" must be one of/],
  outbox_update: [{ body: 'x' }, /"id" is required/],
  outbox_cancel: [{}, /"id" is required/],
  drive_status: [{ job: 'x' }, /"job" must be an integer/],
  drive_save: [{ files: [] }, /"files" needs at least one file id/],
  drive_list: [{ limit: 0 }, /"limit"/],
  drive_mkdir: [{}, /"path" or "project" is required/],
  drive_move: [{ from: 'a' }, /"to_dir" is required/],
  drive_rename: [{ path: 'a' }, /"name" is required/],
  drive_delete: [{}, /"path" is required/],
  drive_cancel: [{}, /"id" is required/],
  drive_read: [{ project: 'Tower' }, /"path" is required/],
  drive_search: [{ q: 'x', limit: 99 }, /"limit" must be at most 50/],
  sheet_create: [{ project: 'Tower' }, /"name" is required/],
  sheet_read: [{ range: 'A1' }, /"path" or "id" is required/],
  sheet_write: [{ path: 'x' }, /"rows" is required/],
  routine_show: [{ id: 'x' }, /"id" must be an integer/],
  routine_set: [{ id: 1, status: 'fast' }, /"status" must be one of/],
  routine_run: [{}, /"id" is required/],
  consultants: [{ action: 'set', name: 'x' }, /"id" is required for "set"/],
  style_check: [{ to: 'a' }, /"body" is required/],
  confirm: [{ kind: 'task_delete' }, /"id" is required for kind "task_delete"/],
  trash_restore: [{ id: 'x' }, /"id" must be an integer/],
  person_resolve: [{ into: 1 }, /"person" is required/],
  project_merge: [{ from: 'A' }, /"into" is required/],
  project_resolve: [{ name: 'x' }, /"project" is required/],
  project_pending: [{ status: 5, z: 1 }, /unknown field "z"/],
  project_profile: [{ project: 'P', as_of: '24/11' }, /"as_of" must be a date/],
  project_status: [{ project: 'P', process: 'sales' }, /"process" must be one of/],
  fact_set: [{ project: 'P', key: 'k' }, /"value" is required/],
  fact_list: [{}, /"project" is required/],
  fact_topic: [{ topic: 'permit' }, /give "id", or "project" and "key"/],
  knowledge_list: [{ include_superseded: 'maybe' }, /"include_superseded" must be true or false/],
  knowledge_add: [{ title: 'T' }, /"body" is required/],
  knowledge_update: [{ body: 'x' }, /"id" is required/],
  knowledge_supersede: [{}, /"id" is required/],
  file_classify: [{ project: 'P' }, /"id" is required/],
  protocol_list: [{ project: { a: 1 } }, /"project"/],
  protocol_add: [{ date: 'x' }, /"title" is required/],
  protocol_item_add: [{ kind: 'action' }, /"protocol" is required/],
  protocol_item_update: [{ id: 1, party: 'both' }, /"party" must be one of/],
  protocol_item_action: [{ id: 1, action: 'erase' }, /"action" must be one of/],
  filter_list: [{ x: 1 }, /unknown field/],
  filter_add: [{ action: 'skip' }, /give exactly one of/],
  filter_preview: [{ sender: 'a', domain: 'b' }, /give exactly one of/],
  filter_delete: [{}, /"id" is required/],
  filter_earlier: [{}, /"id" is required/],
  filter_update: [{ id: 1 }, /"enabled" is required/],
  priority_rule_list: [{ x: 1 }, /unknown field/],
  priority_rule_add: [{ sender: 'bosses' }, /"action" is required/],
  priority_rule_update: [{ id: 1, move: 'sideways' }, /"move" must be one of/],
  priority_rule_delete: [{}, /"id" is required/],
  priority_rule_preview: [{ action: 'raise' }, /at least one condition/],
  mail_archive: [{ action: 'wipe' }, /"action" must be one of/],
  telegram_status: [{ x: 1 }, /unknown field/],
  push_status: [{ x: 1 }, /unknown field/],
  usage: [{ days: 500 }, /"days" must be at most 90/],
  bulk: [{ action: 'request', job: 'everything' }, /"job" must be one of/],
  health: [{ x: 1 }, /unknown field/],
  style_list: [{ x: 1 }, /unknown field/],
  style_show: [{}, /"style" is required/],
  style_feedback: [{}, /"to" is required/],
  style_suggest: [{ style: 'base' }, /"reason" is required/],
  outbox_submit: [{}, /"id" is required/],
};

test('every tool has a name, a short description, a schema, an example valid for it and a profile list', () => {
  const seen = new Set();
  for (const t of TOOLS) {
    assert.match(t.name, /^[a-z][a-z_]*$/); assert.ok(!seen.has(t.name), 'duplicate ' + t.name); seen.add(t.name);
    assert.ok(t.description.length > 10 && t.description.length < 260, `${t.name}: description length ${t.description.length}`);
    assert.equal(typeof t.call, 'function');
    assert.ok(t.profiles.includes('full') && t.profiles.every((p) => PROFILES.includes(p)));
    const v = validateArgs(t, t.example, {}); assert.ok(v.ok, `${t.name} example: ${v.error}`);
    assert.ok(!('required' in t.schema) || t.schema.required.every((k) => k in t.schema.properties), `${t.name}: required names unknown properties`);
  }
  assert.ok(TOOLS.length >= 80 && TOOLS.length <= 100, `about 95 tools with full parity, got ${TOOLS.length}`);
});

test('coverage: every tool has a call test and a refusal test', () => {
  assert.deepEqual(Object.keys(CASES).sort(), TOOLS.map((t) => t.name).sort());
  assert.deepEqual(Object.keys(BAD).sort(), TOOLS.map((t) => t.name).sort());
});

for (const [name, [args, expected]] of Object.entries(CASES)) {
  test(`${name}: valid arguments make the expected call`, async () => {
    const calls = await run(name, args, name === 'person_find' || name === 'project_list' ? { 'GET /api/people': [], 'GET /api/projects': [] } : undefined);
    assert.deepEqual(calls, expected);
  });
}
for (const [name, [args, re]] of Object.entries(BAD)) {
  test(`${name}: invalid arguments are refused before any HTTP call`, async () => {
    const api = fakeApi();
    const s = createMcpServer({ api });
    const r = await s.handle({ jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args } });
    assert.equal(r.result.isError, true);
    assert.match(r.result.content[0].text, re);
    assert.match(r.result.content[0].text, new RegExp(`^${name}: `), 'the message starts with the tool name');
    assert.equal(api.calls.filter((c) => c.url !== '/api/bootstrap').length, 0, 'no HTTP call for the tool');
  });
}

test('person_find and project_list filter what the API returns, like the CLI', async () => {
  const people = [{ id: 1, name_he: 'דנה לוי', name_en: 'Dana Levi', emails: ['dana@exconstruct.example'], company: 'Example Construction' }, { id: 2, name_he: 'רון', emails: ['ron@x.example'] }];
  const api = fakeApi({ 'GET /api/people': people, 'GET /api/projects': [{ id: 1, name_he: 'מגדל הדוגמה', aliases: ['Example Tower'], open_count: 3 }, { id: 2, name_he: 'פארק', aliases: [] }] });
  assert.deepEqual((await byName.person_find.call({ query: 'EXCONSTRUCT' }, api)).map((x) => x.id), [1]);
  assert.deepEqual((await byName.project_list.call({ find: 'tower' }, api)).map((x) => x.id), [1]);
  assert.equal((await byName.project_list.call({}, api)).length, 2);
});

test('show needs a numeric id except for project and person (names work there)', async () => {
  const api = fakeApi();
  await assert.rejects(() => byName.show.call({ kind: 'email', id: 'abc' }, api), /"id" must be a number for kind "email"/);
  await byName.show.call({ kind: 'project', id: 'מגדל' }, api);
  assert.equal(api.calls[0].url, '/api/projects/%D7%9E%D7%92%D7%93%D7%9C/show');
});

test('profiles: full has every tool; import and apply_only are small, have apply, run_summary, the read tools and the writes the background jobs use, and nothing that talks to the owner', () => {
  assert.equal(forProfile('full').length, TOOLS.length);
  const imp = forProfile('import').map((t) => t.name), ao = forProfile('apply_only').map((t) => t.name);
  assert.deepEqual(imp, ao);
  for (const n of ['apply', 'run_summary', 'show', 'search', 'style_for', 'style_check', 'draft_add', 'person_merge', 'person_find', 'project_list']) assert.ok(imp.includes(n), n);
  assert.ok(imp.length <= 25 && imp.length < TOOLS.length / 2, `${imp.length} tools`);
  for (const bad of ['outbox_draft', 'confirm', 'chat_send', 'task_update', 'calendar_delete', 'trash_restore', 'filter_add', 'project_propose']) assert.ok(!imp.includes(bad), bad);
  assert.deepEqual(forProfile('nothing'), []);
});

test('no owner-only action is a tool', () => {
  const names = TOOLS.map((t) => t.name).join(' ');
  for (const banned of ['sql', 'password', 'rekey', 'backup', 'vault', 'connector', 'style_analyse', 'project_add', 'approve', 'send_mail', 'trash_delete', 'trash_empty', 'task_delete', 'push_test', 'telegram_bind', 'style_try']) assert.ok(!names.split(' ').includes(banned) && !names.includes(banned + '_'), banned);
  assert.ok(byName.confirm.description.includes('Nothing is deleted until he presses yes'));
});

test('output: compact JSON, cut at 20,000 characters with a note, offset and max_chars page through it', () => {
  assert.equal(formatResult({ a: [1, 2] }), '{"a":[1,2]}');
  const big = { t: 'x'.repeat(50000) };
  const first = formatResult(big, { windowed: true });
  assert.ok(first.length < CAP + 120);
  assert.match(first, /\.\.\.\[cut: \d+ more characters; call again with offset=20000\]$/);
  const next = formatResult(big, { windowed: true, offset: 20000 });
  assert.match(next, /offset=40000\]$/);
  const last = formatResult(big, { windowed: true, offset: 40000 });
  assert.ok(!last.includes('[cut'));
  assert.equal(formatResult(big, { windowed: true, offset: 100, maxChars: 10 }).slice(0, 10), JSON.stringify(big).slice(100, 110));
  assert.match(formatResult({ t: 'y'.repeat(30000) }), /narrow the request/);
  assert.match(formatResult('abc', { offset: 99 }), /beyond the end/);
});
