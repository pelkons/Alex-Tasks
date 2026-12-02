'use strict';
// THE HOME DASHBOARD (route "/", public/partials/dash.html): numbers, projects by load, what happened lately, and today
// (meetings, tasks due today, reminders, long waits for a reply). Read only; one query set per call.
const { todayIL } = require('./store');
const { jerusalemToISO } = require('./dates');

const WAIT_DAYS = 5; // a task in "ממתין" longer than this is a long wait for a reply
const FEED_HOURS = 72;
const TREND_DAYS = 14; // the open-task line on the home page
const LIST_MAX = 60; // rows per list behind a number tile

function dayStart(ymd) { const [y, m, d] = ymd.split('-').map(Number); return jerusalemToISO(y, m, d); }
function addDays(ymd, n) { const t = new Date(ymd + 'T12:00:00Z'); t.setUTCDate(t.getUTCDate() + n); return t.toISOString().slice(0, 10); }

function createDashboard({ db, approvals }) {
  const q = (s) => db.prepare(s);

  function numbers(today, t0, t1) {
    const open = q('SELECT COUNT(*) n FROM tasks t JOIN statuses s ON s.id=t.status_id WHERE s.is_closed=0').get().n;
    const overdue = q('SELECT COUNT(*) n FROM tasks t JOIN statuses s ON s.id=t.status_id WHERE s.is_closed=0 AND t.due_date IS NOT NULL AND t.due_date < ?').get(today).n;
    const newToday = q('SELECT COUNT(*) n FROM tasks WHERE created_at >= ? AND created_at < ?').get(t0, t1).n;
    const weekAgo = dayStart(addDays(today, -6));
    const closedWeek = q('SELECT COUNT(*) n FROM tasks t JOIN statuses s ON s.id=t.status_id WHERE s.is_closed=1 AND COALESCE(t.done_at, t.updated_at) >= ?').get(weekAgo).n;
    // the trend: tasks created and closed on each of the last 7 days
    const trend = [];
    for (let i = 6; i >= 0; i--) {
      const d = addDays(today, -i), a = dayStart(d), b = dayStart(addDays(d, 1));
      trend.push({
        day: d,
        created: q('SELECT COUNT(*) n FROM tasks WHERE created_at >= ? AND created_at < ?').get(a, b).n,
        closed: q('SELECT COUNT(*) n FROM tasks t JOIN statuses s ON s.id=t.status_id WHERE s.is_closed=1 AND COALESCE(t.done_at, t.updated_at) >= ? AND COALESCE(t.done_at, t.updated_at) < ?').get(a, b).n,
      });
    }
    return { open, overdue, new_today: newToday, closed_week: closedWeek, pending: approvals.counts().open, trend };
  }

  function projects(today) {
    return q(`SELECT p.id, p.name_he, p.color,
        SUM(CASE WHEN s.is_closed=0 THEN 1 ELSE 0 END) AS open,
        SUM(CASE WHEN s.is_closed=0 AND t.due_date IS NOT NULL AND t.due_date < @today THEN 1 ELSE 0 END) AS overdue,
        SUM(CASE WHEN s.is_closed=0 AND pr.name_he='דחוף' THEN 1 ELSE 0 END) AS urgent
      FROM projects p JOIN tasks t ON t.project_id=p.id JOIN statuses s ON s.id=t.status_id LEFT JOIN priorities pr ON pr.id=t.priority_id
      WHERE p.is_default=0 GROUP BY p.id HAVING open > 0 ORDER BY open DESC, overdue DESC, p.name_he`).all({ today });
  }

  function feed(hours = FEED_HOURS, projectId = null, limit = 20) {
    const since = new Date(Date.now() - hours * 3600000).toISOString();
    const items = [];
    const who = (role) => (role === 'assistant' ? 'alex' : role === 'owner' ? 'owner' : 'other');
    for (const e of q(`SELECT e.created_at AS at, e.entity_id AS task_id, e.new_value AS title, pe.role FROM events e LEFT JOIN people pe ON pe.id=e.actor_id
        WHERE e.entity='task' AND e.action='create' AND e.created_at >= ? AND e.undone_at IS NULL ORDER BY e.id DESC LIMIT 30`).all(since)) {
      items.push({ at: e.at, kind: 'create', task_id: e.task_id, text: e.title, by: who(e.role) });
    }
    for (const e of q(`SELECT e.created_at AS at, e.entity_id AS task_id, e.new_value AS status, t.title, pe.role FROM events e
        JOIN statuses s ON s.name_he=e.new_value AND s.is_closed=1 LEFT JOIN tasks t ON t.id=e.entity_id LEFT JOIN people pe ON pe.id=e.actor_id
        WHERE e.entity='task' AND e.action='update' AND e.field='status' AND e.created_at >= ? AND e.undone_at IS NULL ORDER BY e.id DESC LIMIT 30`).all(since)) {
      items.push({ at: e.at, kind: e.status === 'בוטל' ? 'cancel' : 'close', task_id: e.task_id, text: e.title || '', by: who(e.role) });
    }
    for (const o of q(`SELECT sent_at AS at, task_id, subject, kind FROM outbox WHERE status='sent' AND sent_at >= ? ORDER BY sent_at DESC LIMIT 20`).all(since)) {
      items.push({ at: o.at, kind: o.kind === 'meeting' ? 'meeting' : 'sent', task_id: o.task_id || null, text: o.subject || '', by: 'alex' });
    }
    for (const a of q(`SELECT id, created_at AS at, kind, task_id, data FROM approvals WHERE status IN ('open','approved','rejected','merged') AND created_at >= ? ORDER BY id DESC LIMIT 20`).all(since)) {
      let title = ''; try { title = JSON.parse(a.data || '{}').title || ''; } catch { /* bad json */ }
      if (!title && a.task_id) title = q('SELECT title FROM tasks WHERE id=?').get(a.task_id)?.title || '';
      items.push({ at: a.at, kind: 'proposal', approval_id: a.id, task_id: a.task_id || null, text: title, by: 'alex' });
    }
    let out = items;
    if (projectId) { // one project's page: the items of its tasks (a new-task proposal by the project it names)
      const proj = new Map(); const pOf = (tid) => { if (!proj.has(tid)) proj.set(tid, q('SELECT project_id FROM tasks WHERE id=?').get(tid)?.project_id ?? null); return proj.get(tid); };
      out = items.filter((f) => {
        if (f.task_id) return pOf(f.task_id) === projectId;
        if (f.approval_id) { try { return +JSON.parse(q('SELECT data FROM approvals WHERE id=?').get(f.approval_id)?.data || '{}').project === projectId; } catch { return false; } }
        return false;
      });
    }
    return out.sort((x, y) => String(y.at).localeCompare(String(x.at))).slice(0, limit);
  }

  // the numbers and the recent events of ONE project (the top of its page)
  function forProject(pid) {
    pid = +pid; const today = todayIL(); const weekAgo = dayStart(addDays(today, -6));
    const r = q(`SELECT SUM(CASE WHEN s.is_closed=0 THEN 1 ELSE 0 END) AS open,
        SUM(CASE WHEN s.is_closed=0 AND t.due_date IS NOT NULL AND t.due_date < @today THEN 1 ELSE 0 END) AS overdue,
        SUM(CASE WHEN s.is_closed=0 AND pr.name_he='דחוף' THEN 1 ELSE 0 END) AS urgent,
        SUM(CASE WHEN s.is_closed=0 AND s.name_he='ממתין' THEN 1 ELSE 0 END) AS waiting,
        SUM(CASE WHEN s.is_closed=1 AND COALESCE(t.done_at, t.updated_at) >= @week THEN 1 ELSE 0 END) AS closed_week
      FROM tasks t JOIN statuses s ON s.id=t.status_id LEFT JOIN priorities pr ON pr.id=t.priority_id WHERE t.project_id=@pid`).get({ today, week: weekAgo, pid });
    const n = Object.fromEntries(Object.entries(r).map(([k, v]) => [k, v || 0]));
    return { numbers: n, feed: feed(14 * 24, pid, 12) };
  }

  function todayBlock(today, t0, t1) {
    const seen = new Set();
    const meetings = q(`SELECT id, title, start, end, all_day, location, task_id FROM calendar_items
        WHERE (start >= ? AND start < ?) OR (all_day=1 AND substr(start,1,10)=?) ORDER BY all_day DESC, start`).all(t0, t1, today)
      .filter((m) => { const k = m.title + '|' + m.start; if (seen.has(k)) return false; seen.add(k); return true; })
      .map((m) => ({ ...m, all_day: !!m.all_day }));
    const due = q(`SELECT t.id, t.title, p.name_he AS project, pr.name_he AS priority FROM tasks t JOIN statuses s ON s.id=t.status_id
        LEFT JOIN projects p ON p.id=t.project_id LEFT JOIN priorities pr ON pr.id=t.priority_id
        WHERE s.is_closed=0 AND t.due_date=? ORDER BY pr.sort, t.id`).all(today);
    const reminders = q(`SELECT t.id, t.title, t.remind_at FROM tasks t JOIN statuses s ON s.id=t.status_id
        WHERE s.is_closed=0 AND t.remind_at IS NOT NULL AND t.remind_at < ? ORDER BY t.remind_at`).all(t1);
    // long waits: in "ממתין" since the last move into it (or since the task was made)
    const cut = new Date(Date.now() - WAIT_DAYS * 86400000).toISOString();
    const waiting = q(`SELECT t.id, t.title, p.name_he AS project,
          COALESCE((SELECT MAX(e.created_at) FROM events e WHERE e.entity='task' AND e.entity_id=t.id AND e.field='status' AND e.new_value=s.name_he AND e.undone_at IS NULL), t.created_at) AS since
        FROM tasks t JOIN statuses s ON s.id=t.status_id LEFT JOIN projects p ON p.id=t.project_id
        WHERE s.is_closed=0 AND s.name_he='ממתין'`).all()
      .filter((w) => w.since < cut)
      .map((w) => ({ ...w, days: Math.floor((Date.now() - Date.parse(w.since)) / 86400000) }))
      .sort((a, b) => b.days - a.days);
    return { meetings, due, reminders, waiting };
  }

  // the open-task count at the end of each of the last days (the measure: the pile shrinks), with what was opened and closed that day.
  // A closed task counts as open until its closing; days before the first task are left out.
  function openTrend(today, days = TREND_DAYS) {
    const first = q('SELECT MIN(created_at) m FROM tasks').get().m;
    const out = [];
    for (let i = days - 1; i >= 0; i--) {
      const d = addDays(today, -i), a = dayStart(d), b = i === 0 ? new Date().toISOString() : dayStart(addDays(d, 1));
      if (!first || b <= first) continue;
      out.push({
        day: d,
        open: q(`SELECT COUNT(*) n FROM tasks t JOIN statuses s ON s.id=t.status_id WHERE t.created_at < @b AND NOT (s.is_closed=1 AND COALESCE(t.done_at, t.updated_at) < @b)`).get({ b }).n,
        created: q('SELECT COUNT(*) n FROM tasks WHERE created_at >= ? AND created_at < ?').get(a, b).n,
        closed: q('SELECT COUNT(*) n FROM tasks t JOIN statuses s ON s.id=t.status_id WHERE s.is_closed=1 AND COALESCE(t.done_at, t.updated_at) >= ? AND COALESCE(t.done_at, t.updated_at) < ?').get(a, b).n,
      });
    }
    return out;
  }

  // the lists behind the number tiles (the home page shows the one chosen; each opens whole on its own page)
  const daysBetween = (a, b) => Math.max(0, Math.round((Date.parse(b + 'T12:00:00Z') - Date.parse(String(a).slice(0, 10) + 'T12:00:00Z')) / 86400000));
  const TASK_COLS = `t.id, t.title, t.due_date, t.created_at, p.id AS project_id, p.name_he AS project, p.color, pr.name_he AS priority, s.name_he AS status
      FROM tasks t JOIN statuses s ON s.id=t.status_id LEFT JOIN projects p ON p.id=t.project_id AND p.is_default=0 LEFT JOIN priorities pr ON pr.id=t.priority_id`;
  function lists(today, t0) {
    const overdue = q(`SELECT ${TASK_COLS} WHERE s.is_closed=0 AND t.due_date IS NOT NULL AND t.due_date < ? ORDER BY t.due_date, pr.sort, t.id LIMIT ${LIST_MAX}`).all(today)
      .map((t) => ({ ...t, days: daysBetween(t.due_date, today) }));
    const waiting = q(`SELECT ${TASK_COLS.replace('FROM tasks t', `, COALESCE((SELECT MAX(e.created_at) FROM events e WHERE e.entity='task' AND e.entity_id=t.id AND e.field='status' AND e.new_value=s.name_he AND e.undone_at IS NULL), t.created_at) AS since FROM tasks t`)}
        WHERE s.is_closed=0 AND s.name_he='ממתין'`).all()
      .map((t) => ({ ...t, days: daysBetween(todayOf(t.since), today) })).sort((a, b) => b.days - a.days || b.id - a.id);
    const fresh = q(`SELECT ${TASK_COLS} WHERE t.created_at >= ? ORDER BY t.id DESC LIMIT ${LIST_MAX}`).all(t0);
    const weekAgo = dayStart(addDays(today, -6));
    const closed = q(`SELECT ${TASK_COLS.replace('t.id,', 't.id, COALESCE(t.done_at, t.updated_at) AS closed_at,')} WHERE s.is_closed=1 AND COALESCE(t.done_at, t.updated_at) >= ? ORDER BY closed_at DESC LIMIT ${LIST_MAX}`).all(weekAgo);
    const proposals = q(`SELECT id, kind, task_id, data, created_at FROM approvals WHERE status='open' ORDER BY id DESC LIMIT ${LIST_MAX}`).all().map((a) => {
      let d = {}; try { d = JSON.parse(a.data || '{}'); } catch { /* bad json */ }
      const t = a.task_id ? q('SELECT t.title, p.name_he AS project, p.color FROM tasks t LEFT JOIN projects p ON p.id=t.project_id AND p.is_default=0 WHERE t.id=?').get(a.task_id) : null;
      const pj = !t && d.project ? q('SELECT name_he, color FROM projects WHERE id=? AND is_default=0').get(+d.project) : null;
      return { id: a.id, kind: a.kind, task_id: a.task_id || null, title: (a.kind === 'new' ? d.title : t?.title) || d.title || '', project: t?.project || pj?.name_he || null, color: t?.color || pj?.color || null, created_at: a.created_at };
    });
    return { overdue, waiting: waiting.slice(0, LIST_MAX), waiting_total: waiting.length, fresh, closed, proposals };
  }
  const todayOf = (iso) => { const p = new Intl.DateTimeFormat('en-CA', { timeZone: 'Asia/Jerusalem', year: 'numeric', month: '2-digit', day: '2-digit' }).format(new Date(iso)); return p; };

  function get() {
    const today = todayIL(), t0 = dayStart(today), t1 = dayStart(addDays(today, 1)), t2 = dayStart(addDays(today, 2));
    const c = approvals.counts();
    const items = todayBlock(today, t0, t1);
    // tomorrow's first meetings: shown when today's are over
    items.tomorrow = q(`SELECT id, title, start, end, all_day, location, task_id FROM calendar_items WHERE (start >= ? AND start < ?) OR (all_day=1 AND substr(start,1,10)=?) ORDER BY all_day DESC, start LIMIT 4`)
      .all(t1, t2, addDays(today, 1)).map((m) => ({ ...m, all_day: !!m.all_day }));
    const L = lists(today, t0);
    const nums = numbers(today, t0, t1);
    nums.waiting = L.waiting_total;
    return { today, now: new Date().toISOString(), mode: c.mode, mode_he: c.mode_he, numbers: nums, open_trend: openTrend(today), lists: L, projects: projects(today), feed: feed(), today_items: items };
  }
  return { get, forProject };
}

module.exports = { createDashboard, WAIT_DAYS };
