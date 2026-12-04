/* THE "שגרות" SCREEN (lib/routines.js, docs/ROUTINES.md): the owner's standing jobs for the assistant.
   The list shows each routine with its trigger, mode and last result; "שגרה חדשה" opens a routine page where the owner and Alex set it up in
   the routine's own chat (scope 'routine:ID'). The page shows the spec Alex wrote, the work mode (the owner's choice), on / off, run now and the runs log
   (a plan that waits for the owner is approved or rejected right there). Merged into the Alpine app by app.js like approvals.js. */
(function () {
  const IC = {
    plus: '<path d="M12 5v14M5 12h14"/>',
    play: '<path d="M7 5v14l11-7z"/>',
    pause: '<path d="M8 5v14M16 5v14"/>',
    clock: '<circle cx="12" cy="12" r="9"/><path d="M12 7v5l3 2"/>',
    mail: '<rect x="3" y="5" width="18" height="14" rx="2"/><path d="M3 7l9 6 9-6"/>',
    out: '<path d="M4 20h16"/><path d="M12 4v11"/><path d="m7 10 5 5 5-5"/>',
    trash: '<path d="M4 7h16M10 11v6M14 11v6M6 7l1 13h10l1-13M9 7V4h6v3"/>',
    back: '<path d="M9 18l6-6-6-6"/>',
    check: '<path d="M20 6 9 17l-5-5"/>',
    x: '<path d="M6 6l12 12M18 6L6 18"/>',
  cal: '<rect x="3" y="4" width="18" height="18" rx="2"/><path d="M16 2v4M8 2v4M3 10h18"/>',
  run: '<path d="M21 12a9 9 0 1 1-3-6.7"/><path d="M21 3v6h-6"/>',
  minus: '<path d="M5 12h14"/>',
  up: '<path d="m18 15-6-6-6 6"/>',
  down: '<path d="m6 9 6 6 6-6"/>',
  edit: '<path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4z"/>',
  filter: '<path d="M3 5h18l-7 8v6l-4 2v-8z"/>',
  folder: '<path d="M3 7a2 2 0 0 1 2-2h4l2 2h8a2 2 0 0 1 2 2v8a2 2 0 0 1-2 2H5a2 2 0 0 1-2-2z"/>',
  sheet: '<rect x="3" y="4" width="18" height="16" rx="2"/><path d="M3 10h18M3 15h18M9 4v16"/>',
  task: '<rect x="4" y="4" width="16" height="16" rx="3"/><path d="m8 12 3 3 5-6"/>',
  };
  const svg = (k) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${IC[k]}</svg>`;
  const RUN_HE = { running: 'רצה', ok: 'בוצע', error: 'שגיאה', waiting: 'ממתין לאישור', approved: 'אושר', rejected: 'נדחה', revised: 'נשלח לתיקון', skipped: 'דולג', done: 'בוצע' };
  const TRIG_HE = { schedule: 'לפי זמן', mail: 'דואר חדש', manual: 'ידני', approved: 'אחרי אישור' };
  window.MesimotRoutines = {
    state: () => ({ items: [], cur: null, loading: false, err: '', busy: false, poll: null, insOpen: false, repDays: 7, edit: null, addOpen: false, when: null, marks: {}, fix: '' }),
    methods: {
      rtIcon(k) { return svg(k); },
      rtRunHe(s) { return RUN_HE[s] || s; },
      RT_MODES: [['auto', 'אוטומטי', 'אלכס עובד לבד; הכול נרשם בדף הזה'], ['first', 'אישור ראשון', 'בריצה הראשונה אלכס מציג תוכנית ומחכה לאישור שלך; אחר כך לבד'], ['ask', 'אישור תמיד', 'לפני כל ריצה אלכס מציג תוכנית ומחכה לאישור שלך']],
      RT_STEP: { filter: ['סינון', 'filter'], save: ['שמירה ל-Drive', 'folder'], sheet: ['גיליון', 'sheet'], task: ['משימה', 'task'] },
      // THE CHAIN of steps: shown in order; one step at a time is edited (rt.edit), a new one is a draft at the end until it is saved
      rtSteps() { return (this.rt.cur && this.rt.cur.steps) || []; },
      rtStepsView() { const e = this.rt.edit; const st = this.rtSteps(); return e && e.i === st.length ? [...st, { kind: e.kind, _new: true }] : st; },
      rtEditing(i) { return !!this.rt.edit && this.rt.edit.i === i; },
      rtStepX(s) {
        const L = [];
        if (s.folder) L.push(s.folder + (s.name ? ' · ' + s.name : ''));
        if (s.sheet) L.push([s.sheet, (s.columns || []).join(' · ')].filter(Boolean).join(' — '));
        return L.join('\n');
      },
      rtStepEdit(i) { const s = this.rtSteps()[i]; this.rt.when = null; this.rt.edit = { i, kind: s.kind, text: s.text || '', folder: s.folder || '', name: s.name || '', sheet: s.sheet || '', columns: (s.columns || []).join(', ') }; },
      rtStepAdd() { this.rt.when = null; this.rt.edit = { i: this.rtSteps().length, kind: 'do', text: '', folder: '', name: '', sheet: '', columns: '' }; },
      rtStepCancel() { this.rt.edit = null; },
      // "מתי" on the page: days of the week and an hour, mail with words, old mail from a date (Alex may also set a monthly / hourly schedule
      // or a rule by senders / projects in the chat: those stay as they are until the owner touches that part here)
      RT_DAYS: ['א', 'ב', 'ג', 'ד', 'ה', 'ו', 'ש'],
      rtWhenEdit() {
        const c = this.rt.cur; if (!c) return; const s = c.schedule, m = c.mail_rule;
        const simple = !s || s.kind === 'daily' || s.kind === 'weekly';
        this.rt.edit = null;
        this.rt.when = { days: !s ? [] : s.kind === 'daily' ? [0, 1, 2, 3, 4, 5, 6] : simple ? [...(s.days || [])] : [], time: (s && s.time) || '08:00', other: simple ? '' : c.schedule_he, words: ((m && m.words) || []).join(', '), since: c.mail_since || '' };
      },
      rtWhenDay(d) { const w = this.rt.when; w.other = ''; w.days = w.days.includes(d) ? w.days.filter((x) => x !== d) : [...w.days, d].sort(); },
      async rtWhenSave() {
        const w = this.rt.when, c = this.rt.cur; if (!w || !c) return;
        const body = {};
        if (!w.other) body.schedule = !w.days.length ? null : w.days.length === 7 ? { kind: 'daily', time: w.time || '08:00' } : { kind: 'weekly', days: w.days, time: w.time || '08:00' };
        const words = w.words.split(/[,،\n]/).map((x) => x.trim()).filter((x) => x.length >= 2);
        const m = c.mail_rule || {};
        const rest = (m.from && m.from.length) || (m.projects && m.projects.length);
        body.mail_rule = words.length || rest ? { ...m, words } : null;
        body.mail_since = body.mail_rule ? (w.since || null) : null;
        if (this.rt.busy) return; this.rt.busy = true;
        try { this.rt.cur = await this.api('PATCH', '/api/routines/' + c.id, body); this.rt.when = null; } catch (e) { this.fail(e); } finally { this.rt.busy = false; }
      },
      async rtStepsPut(steps) {
        if (this.rt.busy) return false; this.rt.busy = true;
        try { this.rt.cur = await this.api('PATCH', '/api/routines/' + this.rt.cur.id, { steps }); return true; } catch (e) { this.fail(e); return false; } finally { this.rt.busy = false; }
      },
      async rtStepSave() {
        const e = this.rt.edit; if (!e) return;
        const st = { kind: e.kind || 'do', text: e.text.trim() };
        if (!st.text) { this.toast('מה לעשות בשלב הזה?'); return; }
        if (e.folder.trim()) Object.assign(st, { folder: e.folder.trim(), name: e.name.trim() });
        if (e.sheet.trim()) Object.assign(st, { sheet: e.sheet.trim(), columns: e.columns.split(/[,،]/).map((x) => x.trim()).filter(Boolean) });
        const all = this.rtSteps().map((x) => ({ ...x })); all[e.i] = st;
        if (await this.rtStepsPut(all)) this.rt.edit = null;
      },
      async rtStepMove(i, d) { const a = this.rtSteps().map((x) => ({ ...x })); const j = i + d; if (j < 0 || j >= a.length) return; [a[i], a[j]] = [a[j], a[i]]; if (await this.rtStepsPut(a) && this.rt.edit) this.rt.edit.i = j; },
      async rtStepDel(i) { if (!confirm(`למחוק את שלב ${i + 1}?`)) return; if (await this.rtStepsPut(this.rtSteps().filter((_, k) => k !== i))) this.rt.edit = null; },
      // the owner may not start it while Alex works on his message or waits for his answers
      rtHeld() { const c = this.rt.cur; return !!c && (this.awaitIn('routine:' + c.id) || (!!c.asked && !c.last_run_at)); },
      rtState() {
        const c = this.rt.cur; if (!c) return ['', ''];
        if (this.awaitIn('routine:' + c.id)) return ['busy', this.assistantName() + ' בודק'];
        if (c.asked && !c.last_run_at) return ['ask', 'ממתין לתשובות שלך'];
        if (c.open && c.open.status === 'waiting') return ['ask', 'ממתין לאישור'];
        if (c.open && ['running', 'approved'].includes(c.open.status)) return ['busy', 'רצה עכשיו'];
        return [c.status, c.status_he];
      },
      // the plan's lines in words: "folder/name" for a file, the values of a sheet row, the reason a mail is skipped (no ids, no codes)
      rtPlanHe(t) {
        return String(t || '').split('\n').map((l) => {
          const m = /^\s*[-*•]?\s*(?:#\d+\s+)?(SAVE|SHEET|TASK|DO|ASK)\b\s*:?\s*(.*)$/i.exec(l); const p = m ? m[2].split('|').map((x) => x.trim()) : [];
          if (m && /^save$/i.test(m[1])) return '• ' + [p[1], p[2]].filter(Boolean).join('/');
          if (m && /^do$/i.test(m[1])) return '• ' + (p[0] || m[2]);
          if (m && /^sheet$/i.test(m[1])) return '• ' + p[0].replace(/\s*@\S+$/, '') + ': ' + (p[1] || '').split(';').map((x) => x.trim()).join(' · ');
          if (m) return '• ' + m[2].trim();
          const r = /^\s*#\d+\s*(?:skip|done)\s*:\s*(.*)$/i.exec(l); if (r) return '– ' + r[1];
          return l.replace(/\*\*|`/g, '');
        }).filter((l) => l.trim()).join('\n');
      },
      rtTrigHe(s) { return TRIG_HE[s] || s; },
      rtWhen(iso) { if (!iso) return ''; return this.dayTime(iso); },
      async rtLoad() {
        const s = this.rt; s.loading = true; s.err = '';
        try { s.items = (await this.api('GET', '/api/routines')).items; this.rtBadge(); } catch (e) { s.err = e.message || 'טעינה נכשלה'; } finally { s.loading = false; }
      },
      rtBadge() { if (this.boot) this.boot.routines_waiting = this.rt.items.reduce((n, x) => n + (x.open && x.open.status === 'waiting' ? 1 : 0) + (x.disputes_n || 0), 0); },
      async rtOpen(id) {
        const s = this.rt; s.err = '';
        try { const r = await this.api('GET', '/api/routines/' + id); if (this.route.name === 'routines' && this.route.id === id) { s.cur = r; s.insOpen = false; s.edit = null; s.addOpen = false; } }
        catch (e) { s.err = e.message || 'השגרה לא נמצאה'; s.cur = null; }
        this.rtPoll();
      },
      // while the page is open the spec follows the chat (Alex saves it as he goes) and the runs log follows the runs
      rtPoll() {
        clearInterval(this.rt.poll);
        this.rt.poll = setInterval(async () => {
          const r = this.route; if (r.name !== 'routines' || !r.id || document.hidden) { if (r.name !== 'routines') clearInterval(this.rt.poll); return; }
          try { const v = await this.api('GET', '/api/routines/' + r.id); if (this.route.id === v.id) this.rt.cur = v; } catch (e) { /* offline */ }
        }, 8000);
      },
      async rtNew() {
        if (this.rt.busy) return; this.rt.busy = true;
        try { const r = await this.api('POST', '/api/routines', {}); this.go('/routines/' + r.id); } catch (e) { this.fail(e); } finally { this.rt.busy = false; }
      },
      async rtSet(body) {
        const c = this.rt.cur; if (!c) return;
        try { this.rt.cur = await this.api('PATCH', '/api/routines/' + c.id, body); } catch (e) { this.fail(e); }
      },
      rtToday() { const d = new Date(); return `${d.getFullYear()}-${String(d.getMonth() + 1).padStart(2, '0')}-${String(d.getDate()).padStart(2, '0')}`; },
      async rtName(el) {
        const c = this.rt.cur; if (!c) return; const v = el.value.trim();
        if (!v) { el.value = c.name; return; }
        if (v !== c.name) await this.rtSet({ title: v });
      },
      async rtMode(m) { if (this.rt.cur && this.rt.cur.mode !== m) await this.rtSet({ mode: m }); },
      async rtToggle() {
        const c = this.rt.cur; if (!c || this.rt.busy) return;
        if (c.status !== 'active' && !c.ready) { this.toast('קודם להוסיף שלב: מה השגרה עושה'); this.rtStepAdd(); return; }
        if (c.status !== 'active' && !c.when_set) { this.toast('קודם לקבוע מתי השגרה רצה'); this.rtWhenEdit(); return; }
        this.rt.busy = true;
        try { this.rt.cur = await this.api('POST', `/api/routines/${c.id}/status`, { status: c.status === 'active' ? 'paused' : 'active' }); this.toast(this.rt.cur.status === 'active' ? 'השגרה פעילה' : 'השגרה מושהית'); }
        catch (e) { this.fail(e); } finally { this.rt.busy = false; }
      },
      async rtRun() {
        const c = this.rt.cur; if (!c || this.rt.busy) return;
        if (!c.ready) { this.toast('קודם להוסיף שלב: מה השגרה עושה'); this.rtStepAdd(); return; }
        this.rt.busy = true;
        try { this.rt.cur = await this.api('POST', `/api/routines/${c.id}/run`, {}); this.toast('אלכס יתחיל בקרוב'); } catch (e) { this.fail(e); } finally { this.rt.busy = false; }
      },
      async rtDelete() {
        const c = this.rt.cur; if (!c || !confirm(`למחוק את השגרה "${c.title}"?`)) return;
        try { await this.api('DELETE', '/api/routines/' + c.id); this.toast('השגרה נמחקה'); this.go('/routines'); } catch (e) { this.fail(e); }
      },
      // THE TRIAL (the first run): the owner marks each line fits / does not and writes corrections; all fits: the plan is approved, else Alex tries again
      rtItemIc(k) { return svg({ save: 'folder', sheet: 'sheet', task: 'task', do: 'run', skip: 'minus' }[k] || 'run'); },
      rtMarkOf(x, it) { return this.rt.marks[x.id + ':' + it.key] || ''; },
      rtMark(x, it, v) { const k = x.id + ':' + it.key; this.rt.marks = { ...this.rt.marks, [k]: this.rt.marks[k] === v ? '' : v }; },
      rtFixing(x) { return !!this.rt.fix.trim() || (x.items || []).some((it) => this.rtMarkOf(x, it) === 'no'); },
      async rtSend(x) {
        if (!this.rtFixing(x)) return this.rtAnswer(x, true);
        if (this.rt.busy) return; this.rt.busy = true;
        const marks = Object.fromEntries((x.items || []).map((it) => [it.key, this.rtMarkOf(x, it)]).filter(([, v]) => v));
        try { await this.api('POST', `/api/routines/${this.rt.cur.id}/review`, { run: x.id, marks, text: this.rt.fix }); this.rt.marks = {}; this.rt.fix = ''; this.toast('אלכס מנסה שוב עם התיקונים'); await this.rtOpen(this.rt.cur.id); }
        catch (e) { this.fail(e); } finally { this.rt.busy = false; }
      },
      // a plan that waits for the owner: the same confirmation card as in the chat
      async rtAnswer(run, yes) {
        if (!run.confirm_id || this.rt.busy) return; this.rt.busy = true;
        try { await this.api('POST', `/api/confirm/${run.confirm_id}/answer`, { yes }); this.toast(yes ? 'אושר, אלכס מבצע' : 'בסדר, לא בוצע'); await this.rtOpen(this.rt.cur.id); }
        catch (e) { this.fail(e); } finally { this.rt.busy = false; }
      },
      // "3 בוצעו · 1 דולג · ✓ נבדק": the per-mail result of a run and the code's check after it
      rtOcLine(x) {
        const n = (k) => (x.outcomes || []).filter((o) => o.outcome === k).length;
        const v = x.verify || {}; const ok = v.checked && !(v.problems || []).length;
        return [`${n('done')} בוצעו`, n('skipped') ? `${n('skipped')} דולגו` : '', n('missing') ? `${n('missing')} בלי דיווח` : '', ok ? '✓ נבדק' : ''].filter(Boolean).join(' · ');
      },
      // the second opinion (Jev, "ג׳ף"): what it said about the assistant's decision, with its confidence in its own view
      rtJevSays(o) { if (o.jev === null || o.jev === undefined) return ''; const belongs = o.jev >= 0.5; return `${belongs ? 'שייך' : 'לא שייך'} · ${Math.round((belongs ? o.jev : 1 - o.jev) * 100)}%`; },
      rtDecHe(o) { return o.outcome === 'done' ? 'בוצע' : o.outcome === 'skipped' ? 'דולג' : 'בלי דיווח'; },
      rtSecond(o) {
        if (!o.rethink) return '';
        return `ג׳ף: ${this.rtJevSays(o)} → ${o.rethink === 'changed' ? 'אלכס שינה' : 'אלכס עמד על שלו'}${o.why && o.why !== o.detail ? ': ' + o.why : ''}${o.dispute === 'alex' ? ' · הוכרע: אלכס' : o.dispute === 'jev' ? ' · הוכרע: ג׳ף' : ''}`;
      },
      async rtRule(o, who) {
        const c = this.rt.cur; if (!c || this.rt.busy) return; this.rt.busy = true;
        try { this.rt.cur = await this.api('POST', `/api/routines/${c.id}/rule`, { run: o.run, email: o.email_id, who }); if (this.boot && this.boot.routines_waiting) this.boot.routines_waiting--; this.toast(who === 'jev' ? 'אלכס יתקן' : 'נשמר'); }
        catch (e) { this.fail(e); } finally { this.rt.busy = false; }
      },
      rtRep() { const c = this.rt.cur; return c && c.report ? c.report[this.rt.repDays] : null; },
      rtLine(r) { return [r.schedule_he, r.mail_he ? 'דואר: ' + r.mail_he : ''].filter(Boolean).join(' · ') || 'עוד לא הוגדר'; },
    },
  };
})();
