'use strict';
// Deleting a task moves it to the RECYCLE BIN (lib/trash.js): its notes, drafts, email links, decisions, attention items and task-scoped chat leave the live tables and the
// search/vector index, and a snapshot of them is kept in the encrypted database until the bin is emptied or the item expires (setting trash_days, default 60).
// `restore` takes the trash id (the old 30-second token is now the trash id, so the "בטל" button and Telegram's undo keep working).
const { createTrash } = require('./trash');

function createTaskDelete({ db, store, trash = null }) {
  const bin = trash || createTrash({ db, store });
  const purge = (actor, id) => {
    // the owner deleting a task the assistant made from a mail (and did not finish) is the clearest "this is not a task": learned before it leaves the live tables
    try {
      const t = db.prepare('SELECT t.id, t.created_by, t.source_email_id, s.is_closed FROM tasks t JOIN statuses s ON s.id = t.status_id WHERE t.id = ?').get(+id);
      if (t && actor === store.ownerId() && t.created_by === store.assistantId() && t.source_email_id && !t.is_closed) require('./feedback').createFeedback({ db, store }).implicit(actor, t.id, 'לא משימה');
    } catch { /* learning never blocks a delete */ }
    return bin.trashTask(actor, id);
  };
  const restore = (actor, token) => bin.restore(actor, +token);
  return { purge, restore, trash: bin };
}
module.exports = { createTaskDelete };
