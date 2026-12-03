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
    minus: '<path d="M5 12h14"/>',
  };
  const svg = (k) => `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">${IC[k]}</svg>`;
  const RUN_HE = { running: 'רצה', ok: 'בוצע', error: 'שגיאה', waiting: 'ממתין לאישור', approved: 'אושר', rejected: 'נדחה', skipped: 'דולג', done: 'בוצע' };
  const TRIG_HE = { schedule: 'לפי זמן', mail: 'דואר חדש', manual: 'ידני', approved: 'אחרי אישור' };
  window.MesimotRoutines = {
    state: () => ({ items: [], cur: null, loading: false, err: '', busy: false, poll: null, specOpen: false }),
    methods: {
      rtIcon(k) { return svg(k); },
      rtRunHe(s) { return RUN_HE[s] || s; },
      rtTrigHe(s) { return TRIG_HE[s] || s; },
      rtWhen(iso) { if (!iso) return ''; return this.dayTime(iso); },
      async rtLoad() {
        const s = this.rt; s.loading = true; s.err = '';
        try { s.items = (await this.api('GET', '/api/routines')).items; this.rtBadge(); } catch (e) { s.err = e.message || 'טעינה נכשלה'; } finally { s.loading = false; }
      },
      rtBadge() { if (this.boot) this.boot.routines_waiting = this.rt.items.filter((x) => x.open && x.open.status === 'waiting').length; },
      async rtOpen(id) {
        const s = this.rt; s.err = '';
        try { const r = await this.api('GET', '/api/routines/' + id); if (this.route.name === 'routines' && this.route.id === id) { s.cur = r; s.specOpen = !r.ready; } }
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
      async rtMode(m) { if (this.rt.cur && this.rt.cur.mode !== m) await this.rtSet({ mode: m }); },
      async rtToggle() {
        const c = this.rt.cur; if (!c || this.rt.busy) return; this.rt.busy = true;
        try { this.rt.cur = await this.api('POST', `/api/routines/${c.id}/status`, { status: c.status === 'active' ? 'paused' : 'active' }); this.toast(this.rt.cur.status === 'active' ? 'השגרה פעילה' : 'השגרה מושהית'); }
        catch (e) { this.fail(e); } finally { this.rt.busy = false; }
      },
      async rtRun() {
        const c = this.rt.cur; if (!c || this.rt.busy) return; this.rt.busy = true;
        try { this.rt.cur = await this.api('POST', `/api/routines/${c.id}/run`, {}); this.toast('אלכס יתחיל בקרוב'); } catch (e) { this.fail(e); } finally { this.rt.busy = false; }
      },
      async rtDelete() {
        const c = this.rt.cur; if (!c || !confirm(`למחוק את השגרה "${c.title}"?`)) return;
        try { await this.api('DELETE', '/api/routines/' + c.id); this.toast('השגרה נמחקה'); this.go('/routines'); } catch (e) { this.fail(e); }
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
      rtLine(r) { return [r.schedule_he, r.mail_he ? 'דואר: ' + r.mail_he : ''].filter(Boolean).join(' · ') || 'עוד לא הוגדר'; },
    },
  };
})();
