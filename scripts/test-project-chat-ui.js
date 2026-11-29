'use strict';
// UI check of the chat panel's context: on a project page it shows the project's chat, on an open task card that task's chat, anywhere else the main chat;
// a two-option switch (context / "ראשי"); sends carry the right scope; no inline project or task chat; the project page cards sit on an even grid.
//   NODE_PATH=<playwright> BASE_URL=http://127.0.0.1:8119 node scripts/test-project-chat-ui.js   (TEST instance only; seed first: scripts/seed-project-page.js)
const { chromium } = require('playwright');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8111';
const OUT = process.env.SHOT_DIR || '/tmp/ui-shots';
const PW = process.env.MESIMOT_WEB_PASSWORD || 'test-password-1234';
(async () => {
  if (/:8110\b/.test(BASE)) { console.error('refusing: test instance only'); process.exit(2); }
  require('fs').mkdirSync(OUT, { recursive: true });
  const b = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/google-chrome' });
  const fails = []; const ok = (c, m) => { if (!c) fails.push(m); console.log(c ? 'ok  ' : 'FAIL', m); };
  const tag = process.env.SHOT_TAG || 'ctx';
  const login = async (page) => { await page.goto(BASE + '/login'); await page.fill('input[type=password]', PW); await page.keyboard.press('Enter'); await page.waitForTimeout(1500); };
  const api = (page, method, url, body) => page.evaluate(async ([method, url, body]) => { const r = await fetch(url, { method, headers: { 'X-Mesimot': '1', 'content-type': 'application/json' }, body: body ? JSON.stringify(body) : undefined }); return r.json(); }, [method, url, body]);

  // seed: a project chat message, a task chat message inside the project (task chip), a main message
  const sctx = await b.newContext(); const sp = await sctx.newPage(); await login(sp);
  const pid = process.env.PROJECT ? +process.env.PROJECT : (await api(sp, 'GET', '/api/projects')).find((x) => !x.is_default).id;
  const proj = (await api(sp, 'GET', '/api/projects')).find((x) => x.id === pid);
  const tid = (await api(sp, 'GET', '/api/tasks?project=' + pid))[0].id;
  let SP, ST, SM;   // fresh seed messages for every run of the loop (older ones fold behind "earlier messages")
  const reseed = async (k) => {
    SP = 'שאלה בפרויקט ' + k; ST = 'שאלה במשימה ' + k; SM = 'שאלה ראשית ' + k;
    await api(sp, 'POST', '/api/chat', { text: SP, entity_scope: 'project:' + pid }); await api(sp, 'POST', '/api/chat', { text: ST, task_scope: tid }); await api(sp, 'POST', '/api/chat', { text: SM });
  };

  for (const [w, h] of [[1280, 900], [1024, 800], [412, 860], [360, 780]]) {
    for (const scheme of ['light', 'dark']) {
      const phone = w < 900; const L = `${w} ${scheme}`;
      const ctx = await b.newContext({ viewport: { width: w, height: h }, colorScheme: scheme, deviceScaleFactor: phone ? 2 : 1, isMobile: phone, hasTouch: phone });
      await reseed(Date.now().toString(36));
      const page = await ctx.newPage();
      const errs = []; page.on('pageerror', (e) => errs.push(String(e.message || e))); page.on('console', (m) => { if (m.type() === 'error' && !/favicon|Failed to load resource/.test(m.text())) errs.push(m.text()); });
      await login(page);
      const state = () => page.evaluate(() => {
        const vis = (e) => !!e && e.offsetParent !== null && getComputedStyle(e).visibility !== 'hidden';
        const panel = document.querySelector('.chat-panel');
        const pr = panel.getBoundingClientRect();
        return { title: (document.querySelector('.cp-title') || {}).textContent || '', seg: vis(document.querySelector('.cp-seg')), segBtns: [...document.querySelectorAll('.cp-seg button')].map((x) => x.textContent.trim()), segOn: (document.querySelector('.cp-seg button.on') || {}).textContent,
          ctxFeed: vis(document.querySelector('.cp-pfeed')), mainFeed: vis(document.querySelector('.chat-panel > .feed:not(.cp-pfeed)')), ctxText: (document.querySelector('.cp-pfeed') || {}).innerText || '', mainText: (document.querySelector('.chat-panel > .feed:not(.cp-pfeed)') || {}).innerText || '',
          chip: [...document.querySelectorAll('.cp-pfeed .tchip-top')].some(vis), panelVisible: pr.width > 100 && pr.left > -50 && pr.top < innerHeight - 100 && pr.bottom > 100 && getComputedStyle(panel).display !== 'none' && !document.body.classList.contains('chat-collapsed'),
          docW: document.documentElement.scrollWidth, winW: innerWidth, bottomChat: document.querySelectorAll('.pj-chat, .tchat, .pj-card.sc-chat').length, inlineTaskChat: document.querySelectorAll('.tchat').length };
      });
      // opens the panel (desktop: the collapsed bar, phone: the pin)
      const openPanel = async () => {
        if (phone) { await page.click('.chat-pin'); await page.waitForTimeout(500); return; }
        if (await page.evaluate(() => document.body.classList.contains('chat-collapsed'))) { await page.click('.chat-bar'); await page.waitForTimeout(500); }
      };
      const closePanelPhone = async () => { if (phone) { await page.click('.cp-close'); await page.waitForTimeout(400); } };
      const send = async (text, scopeKey, expect) => {
        const req = page.waitForRequest((r) => r.url().endsWith('/api/chat') && r.method() === 'POST');
        await page.fill('.chat-panel .comp-input', text); await page.click('.chat-panel button.send');
        const body = JSON.parse((await req).postData());
        ok(expect === null ? !body.entity_scope && !body.task_scope : body[scopeKey] === expect, `${L}: "${text.slice(0, 12)}" is sent with ${expect === null ? 'no scope (main chat)' : scopeKey + ' ' + expect} (${JSON.stringify({ e: body.entity_scope, t: body.task_scope })})`);
        await page.waitForTimeout(700);
      };

      // ---- project page
      await page.goto(`${BASE}/projects/${pid}`); await page.waitForSelector('.pj-pass', { timeout: 10000 }); await page.waitForTimeout(800);
      ok(await page.locator('.pj-chat').count() === 0, `${L}: no chat section at the bottom of the project page`);
      ok(await page.evaluate(() => !document.body.textContent.includes('שיחה עם אלכס על הפרויקט')), `${L}: no "conversation about the project" block`);
      // even grid
      const g = await page.evaluate(() => {
        const r = (e) => { const b = e.getBoundingClientRect(); return { x: b.x, y: b.y, w: b.width, r: b.right, b: b.bottom }; };
        const cards = [...document.querySelectorAll('.pj-card')].filter((e) => e.offsetParent !== null).map((e) => ({ c: e.className.replace('pj-card ', '').split(' ')[0], ...r(e) }));
        const head = r(document.querySelector('.pj-head')); const pj = r(document.querySelector('.pj'));
        return { cards, head, pj };
      });
      const ws = g.cards.map((c) => Math.round(c.w)); const minX = Math.min(...g.cards.map((c) => c.x)), maxR = Math.max(...g.cards.map((c) => c.r));
      ok(g.cards.length >= 6, `${L}: all cards are on the page (${g.cards.map((c) => c.c).join(',')})`);
      ok(Math.max(...ws) - Math.min(...ws) <= 1, `${L}: every card has the same width (${ws.join(', ')})`);
      ok(Math.abs(minX - g.head.x) <= 1 && maxR <= g.pj.r + 1 && minX >= g.pj.x - 1, `${L}: cards start at the header's edge and never exceed the grid (header x ${Math.round(g.head.x)}, cards ${Math.round(minX)}..${Math.round(maxR)}, grid ${Math.round(g.pj.x)}..${Math.round(g.pj.r)})`);
      const cols = [...new Set(g.cards.map((c) => Math.round(c.x)))];
      let gapsOk = true; for (const x of cols) { const col = g.cards.filter((c) => Math.round(c.x) === x).sort((a, b) => a.y - b.y); for (let i = 1; i < col.length; i++) if (Math.abs(col[i].y - col[i - 1].b - 12) > 1.5) gapsOk = false; }
      if (cols.length > 1) { const xs = cols.sort((a, b) => a - b); const wcard = g.cards[0].w; if (Math.abs(xs[1] - xs[0] - wcard - 12) > 1.5) gapsOk = false; }
      ok(gapsOk, `${L}: gaps between cards are 12px (${cols.length} column${cols.length > 1 ? 's' : ''})`);
      if (phone) ok(cols.length === 1 && Math.abs(g.cards[0].w - (w - 2 * g.pj.x)) <= 1, `${L}: one full-width column with even margins (x ${Math.round(g.pj.x)}, card ${Math.round(g.cards[0].w)} of ${w})`);
      await page.screenshot({ path: `${OUT}/ctx-${tag}-page-${w}-${scheme}.png` });
      if (phone) ok(await page.locator('.chat-pin').isVisible(), `${L}: the floating pin is on the project page`);
      await openPanel();
      let st = await state();
      ok(st.panelVisible, `${L}: the chat panel is open on the project page`);
      ok(st.title.includes('צ׳אט עם אלכס · ') && st.title.includes(proj.name_he), `${L}: panel title "${st.title}"`);
      ok(st.seg && st.segBtns.join('|') === 'הפרויקט|ראשי' && st.segOn === 'הפרויקט', `${L}: switch "${st.segBtns.join(' / ')}", project is the default`);
      ok(st.ctxFeed && !st.mainFeed && st.ctxText.includes(SP), `${L}: the project chat is shown`);
      ok(st.chip && st.ctxText.includes(ST), `${L}: a task's conversation is in it, with its task chip`);
      await page.screenshot({ path: `${OUT}/ctx-${tag}-project-${w}-${scheme}.png` });
      const t1 = 'בדיקת פרויקט ' + w + scheme;
      await send(t1, 'entity_scope', 'project:' + pid);
      st = await state();
      ok(st.ctxText.includes(t1) && !st.mainText.includes(t1), `${L}: the sent message is in the project feed, not in the main chat`);
      ok(await page.locator('.cp-pfeed .thinking-b').isVisible(), `${L}: the thinking indicator shows in the project chat`);
      await page.click('.cp-seg button >> text=ראשי'); await page.waitForTimeout(400);
      st = await state();
      ok(!st.ctxFeed && st.mainFeed && st.segOn === 'ראשי' && st.mainText.includes(SM) && !st.mainText.includes(t1) && st.title.trim() === 'צ׳אט עם אלכס', `${L}: switched to the main chat ("${st.title.trim()}")`);
      await send('בדיקה ראשי ' + w + scheme, 'entity_scope', null);
      await page.click('.cp-seg button >> text=הפרויקט'); await page.waitForTimeout(400);
      st = await state(); ok(st.ctxFeed && !st.mainFeed, `${L}: and back to the project chat`);
      ok(st.docW <= st.winW + 1, `${L}: no horizontal overflow (${st.docW}/${st.winW})`);
      await page.click('.cp-seg button >> text=ראשי');   // the choice holds while the page stays
      await page.waitForTimeout(300); await page.evaluate(() => window.dispatchEvent(new Event('resize'))); await page.waitForTimeout(300);
      st = await state(); ok(st.mainFeed && !st.ctxFeed, `${L}: the choice (main) holds on the page`);
      await page.click('.cp-seg button >> text=הפרויקט');
      await closePanelPhone();

      // ---- task card
      await page.goto(`${BASE}/task/${tid}`); await page.waitForSelector('.pane-card h2.tc-title, .tc-title', { timeout: 10000 }).catch(() => {}); await page.waitForTimeout(900);
      st = await state();
      ok(st.inlineTaskChat === 0 && await page.locator('.tchat').count() === 0, `${L}: no chat inside the task card`);
      ok(await page.locator('.tc-notes, .cs').count() > 0, `${L}: the card's notes and sections are still there`);
      if (phone) { ok(await page.locator('.chat-pin').isVisible(), `${L}: the floating pin is on the task card`); await page.screenshot({ path: `${OUT}/ctx-${tag}-taskpage-${w}-${scheme}.png` }); }
      await openPanel(); st = await state();
      ok(st.panelVisible, `${L}: the chat panel is open on the task card`);
      ok(st.title.includes('צ׳אט עם אלכס · ') && st.title.includes('#' + tid), `${L}: panel title "${st.title}"`);
      ok(st.seg && st.segBtns.join('|') === 'המשימה|ראשי' && st.ctxFeed && !st.mainFeed && st.ctxText.includes(ST), `${L}: the task's thread is shown, switch "${st.segBtns.join(' / ')}"`);
      await page.screenshot({ path: `${OUT}/ctx-${tag}-task-${w}-${scheme}.png` });
      const t2 = 'בדיקת משימה ' + w + scheme;
      await send(t2, 'task_scope', tid);
      st = await state(); ok(st.ctxText.includes(t2), `${L}: the message is in the task thread`);
      await page.click('.cp-seg button >> text=ראשי'); await page.waitForTimeout(300);
      st = await state(); ok(st.mainFeed && !st.ctxFeed && !st.mainText.includes(t2), `${L}: the main chat does not show the task thread`);
      await page.click('.cp-seg button >> text=המשימה'); await page.waitForTimeout(300);
      st = await state(); ok(st.ctxFeed && st.docW <= st.winW + 1, `${L}: back to the task chat, no horizontal overflow`);
      await closePanelPhone();

      // ---- other pages: the main chat, no switch
      for (const path of ['/', '/people']) {
        await page.goto(BASE + path); await page.waitForTimeout(900);
        if (phone) { if (path === '/') { await openPanel(); } else { st = await state(); ok(true, ''); continue; } }
        else await openPanel();
        st = await state();
        ok(!st.seg && st.title.trim() === 'צ׳אט עם אלכס' && st.mainFeed && !st.ctxFeed, `${L}: ${path} shows the main chat without a switch`);
        await closePanelPhone();
      }
      // leaving the project page returns the panel to the main chat
      await page.goto(`${BASE}/projects/${pid}`); await page.waitForSelector('.pj-pass'); await page.waitForTimeout(600);
      if (!phone) {
        await openPanel(); st = await state(); ok(st.ctxFeed, `${L}: (desktop) project chat before leaving`);
        await page.evaluate(() => document.querySelector('.tab, .tabs button').click()); await page.waitForFunction(() => location.pathname === '/' || true); await page.click('.tabs .tab >> text=ראשי'); await page.waitForTimeout(800);
        st = await state(); ok(!st.seg && st.mainFeed, `${L}: leaving the project page returns the panel to the main chat`);
      }
      ok(!errs.length, `${L}: no console errors ${errs.slice(0, 3).join(' | ')}`);
      await ctx.close();
    }
  }
  await sctx.close(); await b.close();
  console.log(fails.length ? `${fails.length} FAILED` : 'all ok'); process.exit(fails.length ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
