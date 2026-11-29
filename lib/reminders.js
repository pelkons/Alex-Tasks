'use strict';
// TASK REMINDERS: the owner asks "remind me about this task tomorrow morning" (the card's ⏰ button, the chat, Telegram).
// tasks.remind_at holds the time; this tick posts ONE message about that task (chat + Telegram + push) when the time comes,
// then clears it. The owner chose the time, so quiet hours do not hold it back. A task closed meanwhile is cleared silently.
const { now } = require('./db');

const MORNING = '08:00';

// Israel local date (YYYY-MM-DD) of a moment
const ilDate = (ms) => new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem' }).format(new Date(ms));
const ilTime = (iso) => new Intl.DateTimeFormat('he-IL', { timeZone: 'Asia/Jerusalem', hour: '2-digit', minute: '2-digit', hourCycle: 'h23' }).format(new Date(iso));

// "tomorrow at 08:00" in Israel time, as the string parseRemindAt reads
function tomorrowMorning(at = Date.now()) { return `${ilDate(at + 86400000)} ${MORNING}`; }

function createReminders({ db, store }) {
  const q = (s) => db.prepare(s);
  function tick(at = Date.now()) {
    const t = new Date(at).toISOString();
    const due = q(`SELECT t.id, t.title, t.remind_at, s.is_closed FROM tasks t JOIN statuses s ON s.id=t.status_id
      WHERE t.remind_at IS NOT NULL AND t.remind_at <= ? ORDER BY t.remind_at LIMIT 20`).all(t);
    let sent = 0;
    for (const r of due) {
      db.transaction(() => {
        // claim it first: a second tick never posts the same reminder twice
        if (!q('UPDATE tasks SET remind_at=NULL WHERE id=? AND remind_at=?').run(r.id, r.remind_at).changes) return;
        store.logEvent(store.assistantId(), 'task', r.id, 'update', 'remind_at', r.remind_at, null, { fired: !r.is_closed });
        if (r.is_closed) return;
        q(`INSERT INTO chat_messages (author, channel, text, file_ids, task_ids, created_at, tg_sent, kind, task_id)
          VALUES ('claude','web',?,'[]',?,?,0,'reminder',NULL)`).run(`⏰ תזכורת: #${r.id} ${r.title}`, JSON.stringify([r.id]), now());
        sent++;
      })();
    }
    return { sent, cleared: due.length - sent };
  }
  return { tick };
}

module.exports = { createReminders, tomorrowMorning, ilTime, MORNING };
