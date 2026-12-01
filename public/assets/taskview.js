/* THE TASK VIEW (Settings "תצוגת משימות חדשה", lib/taskview.js): the list with segments, one task with its suggestion, timeline and four big actions,
   and the mail sheet. Merged into the Alpine app by app.js like push.js. Everything here only reads the server and calls the normal routes:
   closing = PATCH status, waiting = PATCH status, postponing = the ⏰ picker (remind_at), "מה לשנות" = the task's chat, the mail = a pending outbox
   item that the owner's session approves on its exact content hash (POST /api/outbox/:id/approve). */
(function () {
  const SEGS = ['sugg', 'mine', 'wait', 'all'];
  const readSeg = () => { try { const s = localStorage.getItem('tvSeg'); return SEGS.includes(s) ? s : 'mine'; } catch (e) { return 'mine'; } };
  const norm = (s) => String(s == null ? '' : s).replace(/\r\n/g, '\n');
  const sameList = (a, b) => JSON.stringify((a || []).map((x) => String(x.email || x.name || x).toLowerCase())) === JSON.stringify((b || []).map((x) => String(x.email || x.name || x).toLowerCase()));

  window.MesimotTaskView = {
    state: () => ({ seg: readSeg(), q: '', list: [], loaded: false, d: null, more: false, ask: '', askId: 0, askReply: '', listening: false,
      mail: { open: false, to: null, cc: [], atts: [], subject: '', body: '', typed: false, ai: false, after: 'wait', drafting: false, draftId: null, since: '', reply: null, sending: false, pick: false, pq: '', err: '' } }),
    methods: {
      tvOn() { return !!(this.boot && this.boot.task_view); },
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
        return true;
      },
      tvCount(seg) { return this.tv.list.filter((t) => this.tvIn(t, seg)).length; },
      tvSetSeg(s) { this.tv.seg = s; try { localStorage.setItem('tvSeg', s); } catch (e) { /* no storage */ } },
      tvAt(t) { return String((t.last && t.last.at) || t.source_date || t.created_at || ''); },
      tvRows() {
        const q = this.tv.q.trim().toLowerCase(); const num = /^#?(\d+)$/.exec(q);
        return this.tv.list
          .filter((t) => this.tvIn(t, this.tv.seg))
          .filter((t) => !q || (num && t.id === +num[1]) || [t.title, t.project, t.requester, t.assignee, t.description].some((v) => String(v || '').toLowerCase().includes(q)))
          .sort((a, b) => (this.tvLate(b) - this.tvLate(a)) || this.tvAt(b).localeCompare(this.tvAt(a)));
      },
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
        if (!prev || prev.id !== r.id) { this.tv.d = null; this.tv.more = false; this.tv.askId = 0; this.tv.askReply = ''; this.tv.ask = ''; this.tvMailReset(); }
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
          this.tvUndo(t, prev, '✔ נסגרה');
          this.tv.list = this.tv.list.filter((x) => x.id !== t.id);
          if (this.route.name === 'task' && this.route.id === t.id) this.go('/');
          this.tvLoad(); this.loadBoot().catch(() => {});
        } catch (e) { this.fail(e); } finally { if (ev && ev.currentTarget) ev.currentTarget.disabled = false; }
      },
      tvUndo(t, prev, msg) { this.doneUndo = { id: t.id, prev, title: t.title, msg }; clearTimeout(this._doneT); this._doneT = setTimeout(() => { this.doneUndo = null; }, 5000); },
      async tvWait() {
        const t = this.tvTask(); if (!t) return;
        const st = this.boot.statuses.find((s) => s.name_he === 'ממתין'); if (!st) return;
        try { await this.api('PATCH', '/api/tasks/' + t.id, { status: st.id }); this.toast('⏳ מחכה'); await Promise.all([this.tvRefresh(), this.loadDetail(true)]); } catch (e) { this.fail(e); }
      },
      tvSnooze(ev) { if (this.detail && this.route.name === 'task' && this.detail.id === this.route.id) this.openPicker('remind', ev); },
      async tvAccept() {
        const t = this.tvTask(); if (!t) return;
        try {
          const r = await this.api('POST', `/api/taskview/${t.id}/suggestion/accept`, {});
          if (r.closed) this.tvUndo(t, r.prev_status, r.verdict === 'obsolete' ? '✔ בוטלה' : '✔ נסגרה');
          this.go('/'); this.tvLoad(); this.loadBoot().catch(() => {});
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
          this.tvUndo(t, r.prev_status, m.after === 'close' ? '✉ נשלח · נסגרה' : '✉ נשלח · מחכה');
          this.tvMailReset();
          if (m.after === 'close') this.go('/');
          await Promise.all([this.tvRefresh(), this.loadDetail(true)]); this.loadBoot().catch(() => {});
        } catch (e) { m.err = e && e.message ? e.message : 'השליחה נכשלה'; } finally { m.sending = false; }
      },
    },
  };
})();
