/* THE "הצעות" SCREEN (lib/approvals.js, docs/TASK-MODES.md): the assistant's new tasks, updates and closures that wait for the owner in semi / manual mode.
   Each new-task card is edited in place (title, description, project, people, due date, importance), rephrased by Alex (a field with a mic),
   merged into a similar task, approved or rejected. Rejected cards can be restored. Also the "make a task" form of a mail (pre-filled by Alex).
   Merged into the Alpine app by app.js like taskview.js. */
(function () {
  const IC = {
    check: '<path d="M20 6 9 17l-5-5"/>',
    done: '<circle cx="12" cy="12" r="9"/><path d="M8 12.5l2.7 2.7L16 10"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
    mic: '<rect x="9" y="3" width="6" height="11" rx="3"/><path d="M5 11a7 7 0 0 0 14 0M12 18v3"/>',
    send: '<path d="M21 3 10 14"/><path d="M21 3l-7 18-4-7-7-4z"/>',
    undo: '<path d="M9 14 4 9l5-5"/><path d="M4 9h11a5 5 0 0 1 0 10h-3"/>',
    merge: '<path d="M6 3v6a6 6 0 0 0 6 6h6"/><path d="M15 12l3 3-3 3"/><circle cx="6" cy="3" r="0"/>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>',
  };
  const svg = (k) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${IC[k]}</svg>`;
  const SEGS = ['open', 'rejected', 'done'];
  window.MesimotApprovals = {
    state: () => ({ seg: 'open', items: [], counts: { open: 0, rejected: 0, done: 0, hidden: 0, mode: 'auto' }, loading: false, ask: {}, busy: {}, err: '', form: null, poll: null, listening: '' }),
    methods: {
      apIcon(k) { return svg(k); },
      async apLoad(seg) {
        const a = this.ap; if (seg && SEGS.includes(seg)) a.seg = seg;
        a.loading = true; a.err = '';
        try { const r = await this.api('GET', `/api/approvals?status=${a.seg}`); a.items = r.items.map((x) => ({ ...x, busy: false })); a.counts = r.counts; if (this.boot) this.boot.approvals_open = r.counts.open; }
        catch (e) { a.err = e.message || 'טעינה נכשלה'; } finally { a.loading = false; }
        this.apPollRephrase();
      },
      async apCounts() { try { const c = await this.api('GET', '/api/approvals/counts'); this.ap.counts = c; if (this.boot) { this.boot.approvals_open = c.open; this.boot.task_mode = c.mode; } } catch (e) { /* offline */ } },
      apKindHe(it) { return { new: 'משימה חדשה', update: it.action === 'advance' ? 'התקדמות' : 'עדכון', close: it.verdict === 'obsolete' ? 'ביטול' : 'סגירה' }[it.kind] || it.kind; },
      apPeople() { return (this.boot.people || []).filter((p) => p.role !== 'assistant'); },
      apPersonId(name) { const n = String(name || '').trim(); if (!n) return null; const p = this.apPeople().find((x) => x.name_he === n); return p ? p.id : undefined; },
      // a field changed in the card: saved at once (text fields after a short pause)
      async apSet(it, key, val) {
        const f = it.fields; const body = {};
        if (key === 'assignee' || key === 'requester') { const id = this.apPersonId(val); if (id === undefined) { this.toast('לא נמצא איש בשם הזה', true); return; } body[key] = id; f[key] = id; f[key + '_name'] = val || null; }
        else if (key === 'project') { body.project = +val || null; f.project_id = +val || null; }
        else { body[key] = val; if (f) f[key] = val; else it[key] = val; }
        try { const v = await this.api('PATCH', `/api/approvals/${it.id}`, body); Object.assign(it, { similar: v.similar }); } catch (e) { this.fail(e); }
      },
      apSetText(it, key, val) { clearTimeout(it['_t' + key]); it['_t' + key] = setTimeout(() => this.apSet(it, key, val), 600); },
      apDrop(it) { this.ap.items = this.ap.items.filter((x) => x.id !== it.id); },
      async apApprove(it, mergeInto, doneToo) {
        if (it.busy) return; it.busy = true;
        try {
          const body = mergeInto ? { merge_into: mergeInto } : {};
          if (it.kind === 'new' && !mergeInto) Object.assign(body, { title: it.fields.title, description: it.fields.description });
          if (it.kind !== 'new') { clearTimeout(it._ttext); body.text = it.text || ''; }
          const v = await this.api('POST', `/api/approvals/${it.id}/${doneToo ? 'done' : 'approve'}`, body);
          this.apDrop(it); this.ap.counts.open = Math.max(0, this.ap.counts.open - 1); this.ap.counts.done++;
          if (this.boot) this.boot.approvals_open = this.ap.counts.open;
          this.toast(doneToo ? 'בוצע' : (v.result || 'אושר')); this.loadLists && this.loadLists().catch(() => {});
        } catch (e) { this.fail(e); } finally { it.busy = false; }
      },
      async apReject(it) {
        if (it.busy) return; it.busy = true;
        try { await this.api('POST', `/api/approvals/${it.id}/reject`); this.apDrop(it); this.ap.counts.open = Math.max(0, this.ap.counts.open - 1); this.ap.counts.rejected++; if (this.boot) this.boot.approvals_open = this.ap.counts.open; this.toast(it.kind === 'new' ? 'נדחתה. אלכס לא יציע כזו שוב מאותו שולח' : 'נדחתה'); }
        catch (e) { this.fail(e); } finally { it.busy = false; }
      },
      async apRestore(it) {
        try { await this.api('POST', `/api/approvals/${it.id}/restore`); this.apDrop(it); this.ap.counts.rejected = Math.max(0, this.ap.counts.rejected - 1); this.ap.counts.open++; if (this.boot) this.boot.approvals_open = this.ap.counts.open; this.toast('הוחזרה להצעות'); }
        catch (e) { this.fail(e); }
      },
      async apRephrase(it) {
        const text = String(this.ap.ask[it.id] || '').trim(); if (!text) return;
        try { const v = await this.api('POST', `/api/approvals/${it.id}/rephrase`, { text }); it.rephrase = v.rephrase; this.ap.ask[it.id] = ''; this.apPollRephrase(); }
        catch (e) { this.fail(e); }
      },
      // the runner answers in a few seconds: the waiting cards are read again until done
      apPollRephrase() {
        clearTimeout(this.ap.poll);
        if (!this.ap.items.some((x) => x.rephrase && ['wait', 'busy'].includes(x.rephrase.state))) return;
        this.ap.poll = setTimeout(async () => {
          for (const it of this.ap.items.filter((x) => x.rephrase && ['wait', 'busy'].includes(x.rephrase.state))) {
            try { const v = await this.api('GET', `/api/approvals/${it.id}`); it.rephrase = v.rephrase; if (v.rephrase && v.rephrase.state === 'done') { it.fields.title = v.fields.title; it.fields.description = v.fields.description; } if (v.rephrase && v.rephrase.state === 'failed') this.toast('הניסוח מחדש נכשל. נסו שוב', true); } catch (e) { /* next time */ }
          }
          if (this.route.name === 'approvals') this.apPollRephrase();
        }, 2500);
      },
      apMic(it) { this.toggleMic({ obj: this.ap.ask, key: it.id, flag: 'ap' }); },
      apWorking(it) { return !!(it.rephrase && ['wait', 'busy'].includes(it.rephrase.state)); },
      apWhen(it) { return it.source ? it.source.when : (this.dayOf ? this.dayOf(it.created_at) : ''); },
      // ---- "make a task" from a mail (the mail pane): Alex's own wording for that mail when he has one
      async apFormFromMail(emailId) {
        try { const v = await this.api('GET', `/api/emails/${emailId}/task-form`); const f = v.fields || {}; this.ap.form = { email: emailId, approval_id: v.approval_id, title: f.title || '', description: f.description || '', project: f.project_id || '', assignee: f.assignee_name || '', requester: f.requester_name || '', due: f.due_date || '', priority: f.priority || '', similar: v.similar || [], saving: false, err: '' }; }
        catch (e) { this.fail(e); }
      },
      apFormNew() { this.ap.form = { email: null, approval_id: null, title: '', description: '', project: '', assignee: (this.apPeople().find((p) => p.role === 'owner') || {}).name_he || '', requester: '', due: '', priority: '', similar: [], saving: false, err: '' }; },
      async apFormSave(mergeInto) {
        const f = this.ap.form; if (!f || f.saving) return;
        if (!mergeInto && !f.title.trim()) { f.err = 'חסרה כותרת'; return; }
        const assignee = this.apPersonId(f.assignee), requester = this.apPersonId(f.requester);
        if (assignee === undefined || requester === undefined) { f.err = 'לא נמצא איש בשם הזה'; return; }
        f.saving = true; f.err = '';
        try {
          const r = await this.api('POST', '/api/tasks/form', { email: f.email, approval_id: f.approval_id, title: f.title.trim(), description: f.description, project: +f.project || undefined, assignee, requester, due: f.due || undefined, priority: f.priority || undefined, merge_into: mergeInto || undefined });
          this.ap.form = null; this.toast(r.merged ? `צורף למשימה #${r.merged}` : `נוצרה משימה #${r.task.id}`);
          this.loadLists && this.loadLists().catch(() => {}); this.apCounts();
        } catch (e) { f.err = e.message || 'השמירה נכשלה'; } finally { if (this.ap.form) this.ap.form.saving = false; }
      },
    },
  };
})();
