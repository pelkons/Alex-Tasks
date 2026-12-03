/* THE TASK VIEW (Settings "תצוגת משימות חדשה", lib/taskview.js): the list with segments, one task with its suggestion, timeline and four big actions,
   and the mail sheet. Merged into the Alpine app by app.js like push.js. Everything here only reads the server and calls the normal routes:
   closing = PATCH status, waiting = PATCH status, postponing = the ⏰ picker (remind_at), "מה לשנות" = the task's chat, the mail = a pending outbox
   item that the owner's session approves on its exact content hash (POST /api/outbox/:id/approve). */
(function () {
  const SEGS = ['sugg', 'mine', 'wait', 'all'];
  const readSeg = () => { try { const s = localStorage.getItem('tvSeg'); return SEGS.includes(s) ? s : 'mine'; } catch (e) { return 'mine'; } };
  // the list's sort and project filter, remembered on this device
  const SORTS = [['last', 'עדכון אחרון'], ['new', 'חדשות'], ['old', 'ישנות'], ['due', 'יעד'], ['prio', 'עדיפות']];
  const readPref = (k, ok, def) => { try { const v = localStorage.getItem(k); return v !== null && ok(v) ? v : def; } catch (e) { return def; } };
  const savePref = (k, v) => { try { if (v === '' || v == null) localStorage.removeItem(k); else localStorage.setItem(k, v); } catch (e) { /* no storage */ } };
  const norm = (s) => String(s == null ? '' : s).replace(/\r\n/g, '\n');
  const sameList = (a, b) => JSON.stringify((a || []).map((x) => String(x.email || x.name || x).toLowerCase())) === JSON.stringify((b || []).map((x) => String(x.email || x.name || x).toLowerCase()));

  // standard line icons (24px grid, stroke 2, the same family as the rest of the site)
  const P = {
    check: '<path d="M20 6 9 17l-5-5"/>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    cal: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
    mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
    send: '<path d="M21 3 10 14"/><path d="M21 3l-7 18-4-7-7-4z"/>',
    chat: '<path d="M21 12a8 8 0 0 1-11.6 7.1L4 20l1-4.6A8 8 0 1 1 21 12z"/>',
    note: '<path d="M4 4h16v12l-4 4H4z"/><path d="M16 20v-4h4"/>',
    file: '<path d="M14 3H7a2 2 0 0 0-2 2v14a2 2 0 0 0 2 2h10a2 2 0 0 0 2-2V8z"/><path d="M14 3v5h5"/>',
    clip: '<path d="M21 11 12 20a6 6 0 0 1-8.5-8.5l8.6-8.6a4 4 0 0 1 5.7 5.7l-8.6 8.6a2 2 0 0 1-2.8-2.8L15 6"/>',
    bell: '<path d="M6 8a6 6 0 0 1 12 0c0 7 3 9 3 9H3s3-2 3-9"/><path d="M10.3 21a2 2 0 0 0 3.4 0"/>',
    link: '<path d="M10 13a5 5 0 0 0 7.5.5l3-3a5 5 0 0 0-7-7l-1.7 1.7"/><path d="M14 11a5 5 0 0 0-7.5-.5l-3 3a5 5 0 0 0 7 7l1.7-1.7"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    sliders: '<path d="M4 6h9M17 6h3M4 12h3M11 12h9M4 18h11M19 18h1"/><circle cx="15" cy="6" r="2"/><circle cx="9" cy="12" r="2"/><circle cx="17" cy="18" r="2"/>',
    trash: '<path d="M4 7h16M9 7V4h6v3M6 7l1 13h10l1-13M10 11v6M14 11v6"/>',
    user: '<circle cx="12" cy="8" r="4"/><path d="M4 21a8 8 0 0 1 16 0"/>',
  };
  const ICON = (n, size = 18) => `<svg viewBox="0 0 24 24" width="${size}" height="${size}" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${P[n] || ''}</svg>`;

  window.MesimotTaskView = {
    state: () => ({ filesAll: false, seg: readSeg(), q: '', sort: readPref('tvSort', (v) => SORTS.some((x) => x[0] === v), 'last'), proj: readPref('tvProj', (v) => /^\d+$/.test(v), ''), opts: false, list: [], loaded: false, d: null, more: false, ask: '', askId: 0, askReply: '', listening: false, pop: null,
      mail: { open: false, to: null, cc: [], atts: [], subject: '', body: '', typed: false, ai: false, after: 'wait', drafting: false, draftId: null, since: '', reply: null, sending: false, pick: false, pq: '', err: '' } }),
    methods: {
      tvOn() { return !!(this.boot && this.boot.task_view); },
      tvIc(n, size) { return ICON(n, size); },
      // a tap on the task that is already open does nothing (it never closes it)
      tvPick(t) { if (this.route.name === 'task' && this.route.id === t.id) return; this.openTask(t.id); },
      // date and time of a real event (the mail reached Outlook, the owner wrote)
      tvWhen(iso) { if (!iso) return ''; try { const p = jerusalemParts(new Date(iso)); return `${p.day}/${p.month} ${p.hour}:${p.minute}`; } catch (e) { return ''; } },
      tvSrcLabel(s) { if (!s) return ''; if (s.kind === 'email') return s.who; if (s.kind === 'chat') return 'ההודעה שלך' + (s.channel === 'telegram' ? ' בטלגרם' : ''); if (s.kind === 'manual') return 'נוספה על ידך'; return 'אלכס'; },
      tvRelLabel(r) { return r.closed ? r.status : (r.status || ''); },
      // one item of the source / "מה קרה" in a popup: a mail is loaded whole (who, to, text, files, the earlier messages); a message or a note is shown as it is
      async tvOpen(i) {
        if (!i) return;
        if (i.email_id) {
          this.tv.pop = { loading: true, email_id: i.email_id, who: i.who, at: i.at, to: [], subject: '', body: '', quoted: '', files: [] };
          try { const m = await this.api('GET', '/api/taskview/mail/' + i.email_id); if (this.tv.pop && this.tv.pop.email_id === i.email_id) this.tv.pop = { ...m, email_id: m.id, loading: false }; }
          catch (e) { this.tv.pop = null; this.fail(e); }
          return;
        }
        if (i.body || i.text) this.tv.pop = { who: i.who, at: i.at, to: i.to ? [i.to] : [], subject: i.subject || '', body: i.body || i.text, quoted: '', files: [], chat: i.kind === 'chat' || i.msg_id ? true : false };
      },
      // the task's files: name, kind (from the extension) and size; a tap opens it in a new tab
      tvFiles() { const f = (this.tv.d && this.tv.d.files) || []; return this.tv.filesAll ? f : f.slice(0, 4); },
      tvFileMeta(f) { const ext = (/\.([a-z0-9]{1,5})$/i.exec(f.name || '') || [])[1]; const kb = f.size > 1048576 ? (f.size / 1048576).toFixed(1) + ' MB' : f.size ? Math.max(1, Math.round(f.size / 1024)) + ' KB' : ''; return [ext ? ext.toUpperCase() : '', kb, this.tvDay(f.at)].filter(Boolean).join(' · '); },
      tvKindIc(k) { return k === 'mail' || k === 'sent' || k === 'email' ? 'mail' : k === 'chat' ? 'chat' : k === 'note' ? 'note' : k === 'status' ? 'check' : 'user'; },
      // the page classes of the view (the phone's task screen hides the bottom bar and the chat button). On <html>, never <body>: layout.js watches the body's
      // classes and its classList.remove() on a body WITH a class attribute fires its own observer again (an endless loop)
      tvBody() { const on = this.tvOn() && (this.route.name === 'home' || this.route.name === 'task'); const b = document.documentElement.classList; if (b.contains('tv-on') !== on) b.toggle('tv-on', on); const tk = on && this.route.name === 'task'; if (b.contains('tv-task') !== tk) b.toggle('tv-task', tk); },
      tvDay(iso) {
        if (!iso) return '';
        const s = String(iso);
        if (/^\d{4}-\d{2}-\d{2}$/.test(s)) { const [, m, d] = s.split('-'); return `${d}/${m}`; }
        try { const p = jerusalemParts(new Date(s)); return `${p.day}/${p.month}`; } catch (e) { return ''; }
      },
      tvLate(t) { return !!(t && t.due_date && t.due_date < todayISO()); },
      tvIn(t, seg) {
        if (seg === 'sugg') return !!t.sugg;
        if (seg === 'mine') return t.mine && t.status !== 'ממתין';
        if (seg === 'wait') return t.status === 'ממתין' || !t.mine;
        if (seg === 'late') return this.tvLate(t); // from the home page's "באיחור" tile (a one-time filter, not remembered)
        if (seg === 'new') { const c = t.created_at; if (!c) return false; const p = jerusalemParts(new Date(c)); return `${p.year}-${p.month}-${p.day}` === todayISO(); }
        return true;
      },
      tvCount(seg) { return this.tv.list.filter((t) => this.tvIn(t, seg)).length; },
      tvSetSeg(s) { this.tv.seg = s; try { localStorage.setItem('tvSeg', s); } catch (e) { /* no storage */ } },
      tvAt(t) { return String((t.last && t.last.at) || t.source_date || t.created_at || ''); },
      tvRows() {
        const q = this.tv.q.trim().toLowerCase(); const num = /^#?(\d+)$/.exec(q); const pj = this.tv.proj;
        const got = (t) => String(t.source_date || t.created_at || '');
        const cmp = {
          last: (a, b) => (this.tvLate(b) - this.tvLate(a)) || this.tvAt(b).localeCompare(this.tvAt(a)),
          new: (a, b) => got(b).localeCompare(got(a)) || b.id - a.id,
          old: (a, b) => got(a).localeCompare(got(b)) || a.id - b.id,
          due: (a, b) => (!a.due_date - !b.due_date) || String(a.due_date || '').localeCompare(String(b.due_date || '')) || this.tvAt(b).localeCompare(this.tvAt(a)),
          prio: (a, b) => ((a.priority_sort || 9) - (b.priority_sort || 9)) || (this.tvLate(b) - this.tvLate(a)) || this.tvAt(b).localeCompare(this.tvAt(a)),
        }[this.tv.sort] || ((a, b) => 0);
        return this.tv.list
          .filter((t) => this.tvIn(t, this.tv.seg))
          .filter((t) => !pj || String(t.project_id) === pj)
          .filter((t) => !q || (num && t.id === +num[1]) || [t.title, t.project, t.requester, t.assignee, t.description].some((v) => String(v || '').toLowerCase().includes(q)))
          .sort(cmp);
      },
      tvSorts() { return SORTS.map(([id, label]) => ({ id, label })); },
      tvSetSort(id) { this.tv.sort = id; savePref('tvSort', id === 'last' ? '' : id); },
      // the projects that have tasks in the current segment, busiest first (the filter's chips)
      tvProjects() {
        const m = new Map();
        for (const t of this.tv.list) { if (!t.project_id || t.project_default || !this.tvIn(t, this.tv.seg)) continue; const k = String(t.project_id); const x = m.get(k) || { id: k, name: t.project, color: t.project_color, n: 0 }; x.n++; m.set(k, x); }
        return [...m.values()].sort((a, b) => b.n - a.n || String(a.name).localeCompare(String(b.name)));
      },
      tvSetProj(id) { this.tv.proj = this.tv.proj === id ? '' : id; savePref('tvProj', this.tv.proj); },
      tvProjName() { const t = this.tv.list.find((x) => String(x.project_id) === this.tv.proj); return t ? t.project : ''; },
      tvOptsOn() { return (this.tv.sort !== 'last' ? 1 : 0) + (this.tv.proj ? 1 : 0); },
      tvOptsReset() { this.tvSetSort('last'); this.tv.proj = ''; savePref('tvProj', ''); },
      tvMeta(t) { return [t.project, t.requester ? 'מאת ' + t.requester : '', 'התקבל ' + this.tvDay(t.source_date || t.created_at)].filter(Boolean).join(' · '); },
      tvLast(t) {
        const l = t.last;
        const wait = t.status === 'ממתין' && t.wait_days != null ? ` · ${t.wait_days} ימים` : '';
        if (!l) return 'חדש, אין עדכון' + wait;
        return `${this.tvDay(l.at)} · ${l.who ? l.who + ': ' : ''}${l.text || ''}`.trim() + wait;
      },
      tvWho(t) { return t.assignee_id && t.assignee_id !== this.tv.owner ? t.assignee : 'אתה'; },

      async tvLoad() {
        try { const r = await this.api('GET', '/api/taskview'); this.tv.list = Array.isArray(r.tasks) ? r.tasks : []; this.tv.owner = r.owner_id; this.tv.loaded = true; } catch (e) { /* silent: the next refresh tries again */ }
      },
      async tvLoadDetail(id) {
        id = id || (this.route.name === 'task' ? this.route.id : null); if (!id) { this.tv.d = null; return; }
        try { const d = await this.api('GET', '/api/taskview/' + id); if (this.route.name === 'task' && this.route.id === id) this.tv.d = d; } catch (e) { /* the old card's detail shows the error */ }
      },
      async tvRefresh() { if (!this.tvOn()) return; await Promise.all([this.tvLoad(), this.route.name === 'task' ? this.tvLoadDetail() : null]); },
      tvEnter(r, prev) {
        if (!this.tvOn() || (r.name !== 'home' && r.name !== 'task')) return;
        if (!prev || prev.id !== r.id) { this.tv.d = null; this.tv.more = false; this.tv.askId = 0; this.tv.askReply = ''; this.tv.ask = ''; this.tv.pop = null; this.tvMailReset(); }
        this.tvRefresh();
      },
      tvTask() { return this.route.name === 'task' ? (this.tv.list.find((t) => t.id === this.route.id) || (this.detail && this.detail.id === this.route.id ? this.detail : null)) : null; },
      tvTimeline() { const all = (this.tv.d && this.tv.d.timeline) || []; return this.tv.more ? all : all.slice(0, 3); },

      // ---- the four actions
      async tvClose(t, ev) {
        t = t || this.tvTask(); if (!t) return;
        const done = this.boot.statuses.find((s) => s.is_done); const prev = t.status_id;
        if (ev && ev.currentTarget) ev.currentTarget.disabled = true;
        try {
          await this.api('PATCH', '/api/tasks/' + t.id, { status: done.id });
          this.tvUndo(t, prev, 'נסגרה');
          if (this.route.name === 'task' && this.route.id === t.id) this.tvLeave(t.id);
          this.tv.list = this.tv.list.filter((x) => x.id !== t.id);
          this.tvLoad(); this.loadBoot().catch(() => {});
        } catch (e) { this.fail(e); } finally { if (ev && ev.currentTarget) ev.currentTarget.disabled = false; }
      },
      // delete: the task goes to the recycle bin at once, the "הועבר לסל · בטל" bar brings it back (lib/trash.js)
      async tvDel(t, ev) {
        t = t || this.tvTask(); if (!t) return;
        if (ev && ev.currentTarget) ev.currentTarget.disabled = true;
        try {
          const r = await this.api('DELETE', '/api/tasks/' + t.id);
          this.showBinBar(r, t.title);
          if (this.route.name === 'task' && this.route.id === t.id) this.tvLeave(t.id);
          this.tv.list = this.tv.list.filter((x) => x.id !== t.id);
          this.tvLoad(); this.loadBoot().catch(() => {});
        } catch (e) { this.fail(e); } finally { if (ev && ev.currentTarget) ev.currentTarget.disabled = false; }
      },
      // leave a task that is done: on a wide screen the next one in the list opens (never an empty pane), on a phone back to the list
      tvLeave(id) {
        const rows = this.tvRows(); const i = rows.findIndex((x) => x.id === id);
        const next = rows.filter((x) => x.id !== id)[Math.max(0, i)] || null;
        if (next && window.matchMedia && window.matchMedia('(min-width: 900px)').matches) this.openTask(next.id); else this.go('/tasks');
      },
      tvUndo(t, prev, msg) { this.doneUndo = { id: t.id, prev, title: t.title, msg }; clearTimeout(this._doneT); this._doneT = setTimeout(() => { this.doneUndo = null; }, 8000); },
      async tvWait() {
        const t = this.tvTask(); if (!t) return;
        const st = this.boot.statuses.find((s) => s.name_he === 'ממתין'); if (!st) return;
        try { await this.api('PATCH', '/api/tasks/' + t.id, { status: st.id }); this.toast('מחכה'); await Promise.all([this.tvRefresh(), this.loadDetail(true)]); } catch (e) { this.fail(e); }
      },
      tvSnooze(ev) { if (this.detail && this.route.name === 'task' && this.detail.id === this.route.id) this.openPicker('remind', ev); },
      async tvAccept() {
        const t = this.tvTask(); if (!t) return;
        try {
          const r = await this.api('POST', `/api/taskview/${t.id}/suggestion/accept`, {});
          if (r.closed) this.tvUndo(t, r.prev_status, r.verdict === 'obsolete' ? 'בוטלה' : 'נסגרה');
          this.tvLeave(t.id); this.tvLoad(); this.loadBoot().catch(() => {});
        } catch (e) { this.fail(e); }
      },
      async tvDismiss() {
        const t = this.tvTask(); if (!t) return;
        try { await this.api('POST', `/api/taskview/${t.id}/suggestion/dismiss`, {}); this.toast('נשמר'); await this.tvRefresh(); } catch (e) { this.fail(e); }
      },

      // ---- "מה לשנות? (אלכס יעשה)": a message in the task's chat; Alex's answer shows here for a while
      async tvAskSend() {
        const text = this.tv.ask.trim(); const t = this.tvTask(); if (!text || !t) return;
        try {
          const m = await this.api('POST', '/api/chat', { text, task_scope: t.id });
          this.tv.ask = ''; this.tv.askId = m.id; this.tv.askReply = '';
          this.sc.waiting = 'task:' + t.id; this.awaitingId = m.id; this._awaitSince = Date.now();
          this.normMsg(m); if (this.detail && this.detail.id === t.id && !(this.detail.thread || []).some((x) => x.id === m.id)) this.detail.thread = [...(this.detail.thread || []), m];
          this.pollNow();
        } catch (e) { this.fail(e); }
      },
      tvAskWaiting() { const t = this.tvTask(); return !!(t && this.tv.askId && !this.tv.askReply && this.awaitIn('task:' + t.id)); },
      // called by addChatMsgs: a reply of Alex in the open task's chat after the owner's question
      tvOnChat(add) {
        if (!this.tvOn() || this.route.name !== 'task') return;
        const mine = add.filter((m) => m.scope === 'task' && m.task_id === this.route.id);
        if (!mine.length) return;
        const reply = mine.filter((m) => m.author === 'claude' && this.tv.askId && m.id > this.tv.askId && !m.outbox).pop();
        if (reply) { this.tv.askReply = this.clipText(String(reply.text || '').replace(/https?:\/\/\S+/g, '').trim(), 220); clearTimeout(this._tvAskT); this._tvAskT = setTimeout(() => { this.tv.askReply = ''; this.tv.askId = 0; }, 30000); }
        this.tvRefresh();
      },

      // ---- the mail sheet
      tvMailReset() { clearTimeout(this._tvDraftT); Object.assign(this.tv.mail, { open: false, to: null, cc: [], atts: [], subject: '', body: '', typed: false, ai: false, after: 'wait', drafting: false, draftId: null, since: '', reply: null, sending: false, pick: false, pq: '', err: '' }); },
      async tvMail(t) {
        if (t && !(this.route.name === 'task' && this.route.id === t.id)) await this.go('/task/' + t.id);
        if (!this.tv.d || this.tv.d.id !== this.route.id) await this.tvLoadDetail();
        const d = this.tv.d; if (!d) return;
        this.tvMailReset();
        const m = this.tv.mail; const dm = d.mail || {};
        Object.assign(m, { open: true, to: dm.to || null, subject: dm.subject || '', reply: dm.reply_to_email_id || null, after: 'wait' });
        if (dm.draft) { this.tvAdopt(dm.draft, true); return; }
        // Alex writes the draft in the task's chat (an outbox draft of this task); the owner may type meanwhile
        m.since = new Date(Date.now() - 2000).toISOString(); m.drafting = true;
        const who = m.to ? `ל${m.to.name} <${m.to.email}>` : '';
        try {
          await this.api('POST', '/api/chat', { text: `נסח טיוטת מייל ${who} על המשימה${m.reply ? ` (תשובה למייל ${m.reply})` : ''}. טיוטה בלבד בתיבת הדואר היוצא.`, task_scope: d.id });
          this.pollNow();
        } catch (e) { m.drafting = false; }
        const started = Date.now();
        const tick = async () => {
          if (!m.open || !m.drafting || this.route.id !== d.id) return;
          try { const r = await this.api('GET', `/api/taskview/${d.id}/draft?after=${encodeURIComponent(m.since)}`); if (r.draft) { this.tvAdopt(r.draft, !m.typed); return; } } catch (e) { /* try again */ }
          if (Date.now() - started > 180000) { m.drafting = false; return; }
          this._tvDraftT = setTimeout(tick, 3000);
        };
        this._tvDraftT = setTimeout(tick, 3000);
      },
      tvAdopt(dr, useBody) {
        const m = this.tv.mail; m.drafting = false; m.draftId = dr.id;
        if (useBody) { m.body = norm(dr.body); m.ai = !dr.by_owner; m.typed = false; if (dr.subject) m.subject = dr.subject; if (dr.to && dr.to[0]) m.to = { person_id: null, name: dr.to[0].name || dr.to[0].email, email: dr.to[0].email }; }
        m.cc = dr.cc || []; m.atts = dr.attachments || [];
      },
      tvMailPeople() {
        const q = this.tv.mail.pq.trim().toLowerCase();
        return (this.boot.people || []).filter((p) => p.role !== 'assistant' && p.role !== 'owner' && (p.emails || []).length && (!q || p.name_he.toLowerCase().includes(q) || p.emails.some((e) => e.toLowerCase().includes(q)))).slice(0, 30);
      },
      tvPickTo(p) { this.tv.mail.to = { person_id: p.id, name: p.name_he, email: String(p.emails[0]).toLowerCase() }; this.tv.mail.pick = false; this.tv.mail.pq = ''; },
      tvMailClose() { this.tvMailReset(); },
      async tvMailSend() {
        const m = this.tv.mail; const t = this.tvTask(); if (!t || m.sending) return;
        if (!m.to || !m.to.email) { m.err = 'חסר נמען'; return; }
        if (!m.body.trim()) { m.err = 'גוף המייל ריק'; return; }
        m.sending = true; m.err = '';
        const shown = { to: [{ name: m.to.name, email: m.to.email }], subject: m.subject.trim(), body: norm(m.body) };
        try {
          const v = await this.api('POST', `/api/taskview/${t.id}/mail`, { ...shown, outbox_id: m.draftId, reply_to_email_id: m.reply });
          m.draftId = v.id;
          // approve ONLY what the sheet shows: the same recipients, subject, body, copies and files; anything else stays pending (its card is in the chat)
          if (v.subject !== shown.subject || norm(v.body_text) !== shown.body || !sameList(v.to, shown.to) || !sameList(v.cc, m.cc) || !sameList((v.attachments || []).map((a) => a.name), m.atts.map((a) => a.name)) || (v.bcc || []).length) {
            m.cc = v.cc || []; m.atts = v.attachments || []; m.err = 'התוכן השתנה, בדקו ושלחו שוב'; m.sending = false; return;
          }
          const a = await this.api('POST', `/api/outbox/${v.id}/approve`, { hash: v.content_hash });
          if (a.status !== 'approved') throw new Error('השליחה לא אושרה');
          const r = await this.api('POST', `/api/taskview/${t.id}/after-send`, { outbox_id: v.id, after: m.after });
          this.tvUndo(t, r.prev_status, m.after === 'close' ? 'נשלח · נסגרה' : 'נשלח · מחכה');
          this.tvMailReset();
          if (m.after === 'close') this.tvLeave(t.id);
          await Promise.all([this.tvRefresh(), this.loadDetail(true)]); this.loadBoot().catch(() => {});
        } catch (e) { m.err = e && e.message ? e.message : 'השליחה נכשלה'; } finally { m.sending = false; }
      },
    },
  };
})();
