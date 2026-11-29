'use strict';
// Task-scoped chat in the chat panel beside the open task card (TEST instance, no agent needed): composer, Enter / Shift+Enter (desktop), thread, main-chat chip and the hide toggle.
//   BASE_URL / MESIMOT_DB select the test instance (defaults: 8111, /tmp/mesimot-test/test.db)
const { chromium } = require('playwright');
process.env.MESIMOT_DB = process.env.MESIMOT_DB || '/tmp/mesimot-test/test.db'; const BASE = process.env.BASE_URL || 'http://127.0.0.1:8111';
const { open } = require('../lib/db'); const { createStore } = require('../lib/store');
const db = open(process.env.MESIMOT_DB); const store = createStore(db); const a = store.assistantId(), owner = store.ownerId();
const proj = store.listProjects().find((p) => !p.is_default) || store.createProject(store.ownerId(), { name: 'מגדל הדוגמה' });
const t = store.createTask(a, { title: 'לתאם סיור בטיחות', project: proj.id, due: '2026-12-02', requester: owner, assignee: owner });
store.addNote(owner, { task: t.id, text: 'הערה ישנה להיסטוריה' });
let fail = 0; const ok = (c, m) => { console.log((c ? 'ok   ' : 'FAIL ') + m); if (!c) fail++; };
(async () => {
  for (const [w, h, tag] of [[1440, 900, 'desktop'], [390, 844, 'phone']]) {
    const b = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || undefined });
    const ctx = await b.newContext({ viewport: { width: w, height: h } }); const p = await ctx.newPage();
    await p.goto(BASE + '/login'); await p.fill('input[type=password]', 'test-password-1234'); await p.keyboard.press('Enter'); await p.waitForTimeout(2000);
    await p.goto(`${BASE}/task/${t.id}`); await p.waitForTimeout(1800);
    const phone = w < 900, F = '.chat-panel .cp-pfeed', C = '.chat-panel .comp-input';
    ok(await p.locator('.tchat, .tcard .tc-form').count() === 0, tag + ': no conversation block or composer inside the card');
    ok(!(await p.$('.note-form')), tag + ': the add-note box is gone');
    ok(/הערה ישנה/.test(await p.textContent('.tc-notes')), tag + ': old notes are a read-only timeline of their own');
    if (phone) await p.click('.chat-pin'); else if (await p.evaluate(() => document.body.classList.contains('chat-collapsed'))) await p.click('.chat-bar');
    await p.waitForTimeout(700);
    ok(await p.isVisible(F) && /על המשימה/.test(await p.getAttribute(C, 'placeholder')), tag + ': the task chat is in the panel (placeholder ' + await p.getAttribute(C, 'placeholder') + ')');
    ok(!/הערה ישנה/.test(await p.textContent(F)), tag + ': old notes are not in the conversation');
    ok(await p.isVisible('.chat-panel button[aria-label="הקלטה קולית"]') && await p.isVisible('.chat-panel button[aria-label="צירוף קובץ"]'), tag + ': mic and paperclip');
    await p.fill(C, 'שורה ראשונה ' + tag);
    if (!phone) { await p.keyboard.press('Shift+Enter'); await p.keyboard.type('שורה שנייה'); await p.waitForTimeout(300); ok((await p.inputValue(C)).includes('\n'), tag + ': Shift+Enter makes a new line'); }
    ok(!new RegExp('שורה ראשונה ' + tag).test(await p.textContent(F)), tag + ': ... and did not send');
    if (phone) await p.click('.chat-panel button.send'); else await p.keyboard.press('Enter');
    await p.waitForTimeout(1500);
    ok(new RegExp('שורה ראשונה ' + tag).test(await p.textContent(F)), tag + ': sending puts the message in the thread');
    const row = db.prepare("SELECT scope, task_id FROM chat_messages WHERE text LIKE 'שורה ראשונה ' || ? || '%' AND task_id=?").get(tag, t.id); ok(row && row.scope === 'task' && row.task_id === t.id, tag + ': stored as scope task ' + JSON.stringify(row));
    // an assistant reply appears in the panel without user action
    db.prepare("INSERT INTO claude_runs (started_at, trigger, pinned_task_id) VALUES (?, 'chat', ?)").run(new Date().toISOString(), t.id);
    require('../lib/chat').createChat(db, store, require('../lib/knowledge').createKnowledge(db, store)).sendChat(a, { text: 'סידרתי: הסיור נקבע ליום חמישי.' });
    db.prepare('UPDATE claude_runs SET finished_at=? WHERE finished_at IS NULL').run(new Date().toISOString());
    await p.waitForFunction((f) => /הסיור נקבע/.test(document.querySelector(f).textContent), F, { timeout: 15000 }).then(() => ok(true, tag + ': the assistant reply shows in the task thread live'), () => ok(false, tag + ': reply did not appear'));
    await p.waitForTimeout(800); const scrolled = await p.evaluate((f) => { const its = document.querySelectorAll(f + ' .tc-item'); const r = its[its.length - 1].getBoundingClientRect(); const box = document.querySelector(f).getBoundingClientRect(); return r.bottom <= box.bottom + 2 && r.top >= box.top - 2; }, F); ok(scrolled, tag + ': the newest message is in view');
    await p.screenshot({ path: `screenshots/resize/taskchat-${tag}.png` });
    if (tag === 'desktop') {
      await p.goto(BASE + '/'); await p.waitForTimeout(2000);
      const chip = await p.$$eval('.tchip-top', (els) => els.map((e) => e.textContent.trim())); ok(chip.some((x) => x.includes('לתאם סיור בטיחות')), 'main chat: task chip ' + JSON.stringify(chip));
      await p.click('.cp-tog input'); await p.waitForTimeout(400);
      ok((await p.$$('.tchip-top:visible')).length === 0, 'main chat: the toggle hides task messages');
      await p.reload(); await p.waitForTimeout(1800); ok((await p.$$('.tchip-top:visible')).length === 0, 'main chat: the choice is remembered');
      await p.click('.cp-tog input'); await p.waitForTimeout(300);
    }
    await b.close();
  }
  console.log(fail ? fail + ' FAILED' : 'ALL OK'); process.exit(fail ? 1 : 0);
})().catch((e) => { console.log('ERR', e.stack); process.exit(1); });
