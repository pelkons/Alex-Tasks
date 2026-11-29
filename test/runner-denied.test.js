'use strict';
const test = require('node:test');
const assert = require('node:assert');
const { deniedCommands } = require('../lib/runner');

test('commands refused by the permission system are listed, the ones that ran are not', () => {
  const raw = [
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't1', name: 'Bash', input: { command: 'cd ~/app && mesimot task list' } }] } }),
    JSON.stringify({ type: 'system', subtype: 'permission_denied', tool_name: 'Bash', tool_use_id: 't1', message: 'denied' }),
    JSON.stringify({ type: 'assistant', message: { content: [{ type: 'tool_use', id: 't2', name: 'Bash', input: { command: 'mesimot task show 1' } }] } }),
  ].join('\n');
  assert.deepStrictEqual(deniedCommands({ raw }), ['cd ~/app && mesimot task list']);
  assert.deepStrictEqual(deniedCommands({ raw: '' }), []);
  assert.deepStrictEqual(deniedCommands({}), []);
});

test('a refused attempt: its chat replies are withdrawn (Telegram copy deleted), cards and other runs stay; the page learns about the change', () => {
  process.env.MESIMOT_SEMANTIC = '0';
  const { open } = require('../lib/db'); const { createStore } = require('../lib/store'); const { createKnowledge } = require('../lib/knowledge'); const { createChat } = require('../lib/chat');
  const { withdrawReplies } = require('../lib/runner');
  const db = open(':memory:'); const store = createStore(db); const chat = createChat(db, store, createKnowledge(db, store));
  const owner = store.ownerId(), a = store.assistantId();
  const ask = chat.sendChat(owner, { text: 'שלח לי מייל לדוגמה' });
  const runId = db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'chat')").run(new Date().toISOString()).lastInsertRowid;
  db.prepare('INSERT INTO run_messages (run_id, msg_id) VALUES (?,?)').run(runId, ask.id);
  const since = chat.chatChanges({}).now;
  const floor = db.prepare('SELECT MAX(id) m FROM chat_messages').get().m;
  const bad = chat.sendChat(a, { text: 'לא הצלחתי לשלוח' }, { agent: true });
  db.prepare('UPDATE chat_messages SET telegram_message_id=77 WHERE id=?').run(bad.id);
  const card = db.prepare("INSERT INTO chat_messages (author, channel, text, created_at, run_id, outbox_id) VALUES ('claude', 'web', 'card', ?, ?, 9)").run(new Date().toISOString(), runId).lastInsertRowid;
  const deletedTg = [];
  assert.equal(withdrawReplies(db, runId, floor, { tgDelete: (id) => deletedTg.push(id) }), 1);
  assert.ok(db.prepare('SELECT deleted_at FROM chat_messages WHERE id=?').get(bad.id).deleted_at, 'the refused attempt\'s reply is hidden');
  assert.ok(!db.prepare('SELECT deleted_at FROM chat_messages WHERE id=?').get(card).deleted_at, 'a card stays');
  assert.ok(!db.prepare('SELECT deleted_at FROM chat_messages WHERE id=?').get(ask.id).deleted_at, 'the owner\'s message stays');
  const again = chat.sendChat(a, { text: 'הכנתי טיוטה לאישור' }, { agent: true });
  assert.notEqual(again.id, bad.id, 'the retry\'s answer is a new message, not an edit of the hidden one');
  const ch = chat.chatChanges({ since });
  assert.ok(ch.deleted.includes(bad.id), 'the open page is told to remove it');
  return new Promise((r) => setImmediate(() => { assert.deepEqual(deletedTg, [77]); r(); }));
});

test('chat changes: a reply rewritten in place reaches a page that already shows it', () => {
  process.env.MESIMOT_SEMANTIC = '0';
  const { open } = require('../lib/db'); const { createStore } = require('../lib/store'); const { createKnowledge } = require('../lib/knowledge'); const { createChat } = require('../lib/chat');
  const db = open(':memory:'); const store = createStore(db); const chat = createChat(db, store, createKnowledge(db, store));
  const owner = store.ownerId(), a = store.assistantId();
  const ask = chat.sendChat(owner, { text: 'מה המצב?' });
  const runId = db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'chat')").run(new Date().toISOString()).lastInsertRowid;
  db.prepare('INSERT INTO run_messages (run_id, msg_id) VALUES (?,?)').run(runId, ask.id);
  const first = chat.sendChat(a, { text: 'תשובה ראשונה' }, { agent: true });
  db.prepare("UPDATE claude_runs SET finished_at=?, error='interrupted' WHERE id=?").run(new Date().toISOString(), runId); // shown to the owner, then the run was cut off
  const t0 = chat.chatChanges({}); assert.deepEqual([t0.changed.length, t0.deleted.length], [0, 0]);
  const run2 = db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'chat')").run(new Date().toISOString()).lastInsertRowid;
  db.prepare('INSERT INTO run_messages (run_id, msg_id) VALUES (?,?)').run(run2, ask.id);
  const second = chat.sendChat(a, { text: 'תשובה מתוקנת' }, { agent: true });
  assert.equal(second.id, first.id, 'one reply per owner message: the retry edits the reply the owner already saw');
  const ch = chat.chatChanges({ since: t0.now });
  assert.equal(ch.changed.length, 1); assert.equal(ch.changed[0].id, first.id); assert.equal(ch.changed[0].text, 'תשובה מתוקנת');
  const old = chat.chatChanges({ since: new Date(Date.now() + 60000).toISOString() }); assert.equal(old.changed.length, 0, 'an edit older than the page\'s last check is not sent again');
});

test('an assistant message never ends with a signature; the name inside a sentence and the owner\'s own text stay', () => {
  process.env.MESIMOT_SEMANTIC = '0';
  const { open } = require('../lib/db'); const { createStore } = require('../lib/store'); const { createKnowledge } = require('../lib/knowledge'); const { createChat } = require('../lib/chat');
  const db = open(':memory:'); const store = createStore(db); const chat = createChat(db, store, createKnowledge(db, store));
  const a = store.assistantId(), owner = store.ownerId(); const n = require('../lib/config').get().assistant;
  const send = (who, text) => chat.sendChat(who, { text }).text;
  assert.equal(send(a, `הכנתי טיוטה לאישור. ${n.name_he}`), 'הכנתי טיוטה לאישור.');
  assert.equal(send(a, `סיימתי.\n\n— ${n.name_he}`), 'סיימתי.');
  assert.equal(send(a, `סיימתי.\nבברכה,\n${n.name_he}`), 'סיימתי.');
  assert.equal(send(a, `Done. ${n.name_en}.`), 'Done.');
  assert.equal(send(a, `מה ${n.name_he} צריך לעשות?`), `מה ${n.name_he} צריך לעשות?`, 'a name inside the sentence stays');
  assert.equal(send(owner, `תודה. ${n.name_he}`), `תודה. ${n.name_he}`, 'the owner\'s own message is never changed');
});

test('one answer per owner message also across a cut-off run: the retry replaces the interrupted run\'s reply and is told so', () => {
  process.env.MESIMOT_SEMANTIC = '0';
  const { open } = require('../lib/db'); const { createStore } = require('../lib/store'); const { createKnowledge } = require('../lib/knowledge'); const { createChat } = require('../lib/chat');
  const db = open(':memory:'); const store = createStore(db); const chat = createChat(db, store, createKnowledge(db, store));
  const owner = store.ownerId(), a = store.assistantId();
  const ask = chat.sendChat(owner, { text: 'יובל התייחס לזה?' });
  const r1 = db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'chat')").run(new Date().toISOString()).lastInsertRowid;
  db.prepare('INSERT INTO run_messages (run_id, msg_id) VALUES (?,?)').run(r1, ask.id);
  const first = chat.sendChat(a, { text: 'תשובה מהריצה שנקטעה' }, { agent: true });
  db.prepare("UPDATE claude_runs SET finished_at=?, error='interrupted' WHERE id=?").run(new Date().toISOString(), r1);
  const r2 = db.prepare("INSERT INTO claude_runs (started_at, trigger) VALUES (?, 'chat')").run(new Date().toISOString()).lastInsertRowid;
  db.prepare('INSERT INTO run_messages (run_id, msg_id) VALUES (?,?)').run(r2, ask.id);
  const second = chat.sendChat(a, { text: 'התשובה המלאה' }, { agent: true });
  assert.equal(second.id, first.id, 'the retry edits the cut-off reply instead of adding a second one');
  assert.equal(second.text, 'התשובה המלאה'); assert.match(second.note, /REPLACED/);
  assert.equal(chat.listChat({ limit: 10 }).filter((m) => m.author === 'claude').length, 1);
});

test('one final answer: during a run the owner does not see the assistant\'s text; when the run ends it appears once, unedited', () => {
  process.env.MESIMOT_SEMANTIC = '0';
  const { open } = require('../lib/db'); const { createStore } = require('../lib/store'); const { createKnowledge } = require('../lib/knowledge'); const { createChat } = require('../lib/chat');
  const db = open(':memory:'); const store = createStore(db); const chat = createChat(db, store, createKnowledge(db, store));
  const owner = store.ownerId(), a = store.assistantId();
  const ask = chat.sendChat(owner, { text: 'שלחתי על זה מייל, נכון?' });
  const since = chat.chatChanges({}).now;
  const runId = chat.startRun('chat', 1); db.prepare('INSERT INTO run_messages (run_id, msg_id) VALUES (?,?)').run(runId, ask.id);
  chat.sendChat(a, { text: 'טיוטה ראשונה של התשובה' }, { agent: true });
  const fin = chat.sendChat(a, { text: 'כן, שלחת ב-26/11 בבוקר.' }, { agent: true });
  const mine = (o) => chat.listChat({ limit: 20 }, { owner: o }).filter((m) => m.author === 'claude');
  assert.equal(mine(true).length, 0, 'the owner sees nothing while the run works');
  assert.equal(mine(false).length, 1, 'the assistant and the code still see it');
  assert.equal(chat.chatChanges({ since }).changed.length, 0, 'not released yet');
  chat.finishRun(runId, {});
  const shown = mine(true); assert.equal(shown.length, 1); assert.equal(shown[0].text, 'כן, שלחת ב-26/11 בבוקר.');
  assert.ok(!db.prepare('SELECT edited_at FROM chat_messages WHERE id=?').get(fin.id).edited_at, 'no "edited" mark: the owner never saw the first wording');
  assert.ok(chat.chatChanges({ since }).changed.some((m) => m.id === fin.id), 'an open page learns about the released answer');
});

test('a project\'s chat includes the conversations inside its tasks; another project\'s chat and the person chats do not', () => {
  process.env.MESIMOT_SEMANTIC = '0';
  const { open } = require('../lib/db'); const { createStore } = require('../lib/store'); const { createKnowledge } = require('../lib/knowledge'); const { createChat } = require('../lib/chat');
  const db = open(':memory:'); const store = createStore(db); const chat = createChat(db, store, createKnowledge(db, store));
  const owner = store.ownerId();
  const p1 = store.createProject(owner, { name: 'פרויקט אחד' }), p2 = store.createProject(owner, { name: 'פרויקט שניים' });
  const t1 = store.createTask(owner, { title: 'משימה בפרויקט אחד', project: p1.id }), t2 = store.createTask(owner, { title: 'משימה בפרויקט שניים', project: p2.id });
  chat.sendChat(owner, { text: 'על הפרויקט', entity_scope: `project:${p1.id}` });
  const inTask = chat.sendChat(owner, { text: 'בתוך המשימה', task_scope: t1.id });
  chat.sendChat(owner, { text: 'משימה אחרת', task_scope: t2.id });
  const th = chat.scopeThread(`project:${p1.id}`);
  assert.deepEqual(th.map((m) => m.text), ['על הפרויקט', 'בתוך המשימה']);
  assert.equal(th[1].task_project_id, p1.id); assert.equal(th[1].task_title, 'משימה בפרויקט אחד');
  assert.equal(chat.taskThread(t1.id).length, 1, 'the task chat itself keeps only its own messages');
  assert.ok(!chat.listChat({ limit: 20, main: 1 }).some((m) => m.id === inTask.id), 'the main chat stays general');
});

test('every owner message gets an answer where it was asked: unanswered -> asked again once, then an honest line in its place; answered ones are left alone', () => {
  process.env.MESIMOT_SEMANTIC = '0';
  const { open } = require('../lib/db'); const { createStore } = require('../lib/store'); const { createKnowledge } = require('../lib/knowledge'); const { createChat } = require('../lib/chat');
  const { ensureAnswered } = require('../lib/runner');
  const db = open(':memory:'); const store = createStore(db); const chat = createChat(db, store, createKnowledge(db, store));
  const owner = store.ownerId(), a = store.assistantId();
  const p1 = store.createProject(owner, { name: 'פרויקט א' }), p2 = store.createProject(owner, { name: 'פרויקט ב' });
  const m1 = chat.sendChat(owner, { text: 'לא פרויקט שלי', entity_scope: `project:${p1.id}` });
  const m2 = chat.sendChat(owner, { text: 'לא פרויקט שלי', entity_scope: `project:${p2.id}` });
  const runId = chat.startRun('chat', 2);
  for (const m of [m1, m2]) db.prepare('INSERT INTO run_messages (run_id, msg_id) VALUES (?,?)').run(runId, m.id);
  db.prepare("UPDATE claude_runs SET pinned_ref=? WHERE id=?").run(`project:${p2.id}`, runId);
  chat.sendChat(a, { text: 'הבנתי, לא שיניתי כלום', entity_scope: `project:${p2.id}` }, { agent: true });
  db.prepare("UPDATE events SET processed_at=? WHERE entity='chat'").run(new Date().toISOString());
  assert.deepEqual(ensureAnswered(db, chat, store, runId), [{ msg: m1.id, action: 'reask' }], 'only the page without an answer');
  assert.equal(db.prepare("SELECT processed_at FROM events WHERE entity='chat' AND entity_id=?").get(m1.id).processed_at, null, 'back in the queue');
  chat.finishRun(runId, {});
  const run2 = chat.startRun('chat', 1); db.prepare('INSERT INTO run_messages (run_id, msg_id) VALUES (?,?)').run(run2, m1.id);
  db.prepare("UPDATE claude_runs SET pinned_ref=? WHERE id=?").run(`project:${p1.id}`, run2);
  assert.deepEqual(ensureAnswered(db, chat, store, run2), [{ msg: m1.id, action: 'honest_line' }]);
  assert.ok(chat.scopeThread(`project:${p1.id}`).some((m) => m.author === 'claude' && /לא הצלחתי לענות/.test(m.text)), 'the honest line is on the page where he asked');
  assert.deepEqual(ensureAnswered(db, chat, store, run2), [], 'and then it is answered');
});
