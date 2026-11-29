'use strict';
// UI check of the cost gate (docs/COST-GATE.md) on a test instance: the owner's choice card in the chat, the Settings section ("לפני עבודה גדולה") and the style-analysis
// panel with its scope buttons. Seeds the test database through the libraries, then drives the page at 360, 412 and 1280, light and dark.
//   /tmp/cost-testenv.sh start   (a copy of scripts/testenv.sh with its own directory and port)
//   eval "$(/tmp/cost-testenv.sh env)"; NODE_PATH=<dir with playwright> node scripts/test-costgate-ui.js [shots-dir]
process.env.MESIMOT_SEMANTIC = '0';
const { chromium } = require('playwright');
const { open } = require('../lib/db'); const { createStore } = require('../lib/store'); const { createKnowledge } = require('../lib/knowledge'); const { createChat } = require('../lib/chat');
const { createImporter } = require('../lib/importer'); const { createConfirm } = require('../lib/confirm'); const { createCostGate } = require('../lib/costgate');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8115'; const shots = process.argv[2];

// ---- seed: a held import (the real gate decides what to offer), a mail pile, and sent mail so the style panel has something to estimate
// a UI check seeds its own data: it may only ever open a TEST database, never the live one (a run without MESIMOT_DB once wrote test mail and cost cards into the owner's data)
{ const _p = require('path'); const _db = process.env.MESIMOT_DB; if (!_db || _p.resolve(_db) === _p.resolve(__dirname, '..', 'data', 'mesimot.db')) { console.error('refusing to run: set MESIMOT_DB to a TEST database (scripts/testenv.sh env)'); process.exit(2); } }
const db = open(process.env.MESIMOT_DB); const store = createStore(db); const knowledge = createKnowledge(db, store); const chat = createChat(db, store, knowledge);
const importer = createImporter({ db, store, knowledge, chat }); const confirm = createConfirm({ db, store, chat, taskdel: null }); store.hooks.confirmView = confirm.get;
const cg = createCostGate({ db, store, chat, confirm, importer });
db.prepare("DELETE FROM bulk_holds").run();
const imp = db.prepare("INSERT INTO imports (created_at, file_count, status, stats, file_ids, text) VALUES (?,?,?,?,?,?)").run(new Date().toISOString(), 0, 'parsed', JSON.stringify({ source: 'outlook', live: 1, total: 60 }), '[]', 'outlook-live').lastInsertRowid;
const ins = db.prepare("INSERT INTO emails (message_id, from_addr, subject, received_at, body_text, import_id, import_state, thread_no, mail_date) VALUES (?,?,?,?,?,?,?,?,?)");
for (let i = 0; i < 60; i++) ins.run(`cgui-${Date.now()}-${i}`, `s${i}@client.example`, `נושא ${i}`, new Date().toISOString(), 'גוף', imp, 'parsed', i + 1, new Date(Date.now() - (i < 6 ? 0.4 : i < 14 ? 4 : 40) * 86400000).toISOString());
const g = cg.gateImport(imp); if (g.held) importer.setStatus(imp, 'held');
for (let i = 0; i < 6; i++) db.prepare("INSERT INTO emails (message_id, from_addr, to_addr, subject, received_at, body_text, direction, participants) VALUES (?,?,?,?,?,?,?,?)")
  .run(`cgui-sent-${Date.now()}-${i}`, 'owner@example.test', 'ron@vendor.example', `תשובה ${i}`, new Date().toISOString(), 'שלום, מצורף המסמך. תודה', 'sent', JSON.stringify([{ role: 'to', email: 'ron@vendor.example', name: 'Ron', msg_index: 0 }]));
db.prepare("INSERT INTO settings (key,value) VALUES ('bulk_confirm_runs','2') ON CONFLICT(key) DO UPDATE SET value=excluded.value").run();
const style = cg.request('style'); // above the (lowered) threshold: a second card with the people subset

(async () => {
  let fails = 0; const ok = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); if (!c) fails++; };
  if (!g.held) { console.log('FAIL the seeded import was not held'); process.exit(1); }
  const b = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  for (const scheme of ['light', 'dark']) for (const W of [360, 412, 1280]) {
    const ctx = await b.newContext({ viewport: { width: W, height: 900 }, locale: 'he-IL', colorScheme: scheme }); const page = await ctx.newPage();
    const errs = []; page.on('pageerror', (e) => errs.push(e.message)); const tag = `[${W} ${scheme}]`;
    const noOverflow = async (m) => ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${tag} no horizontal overflow: ${m}`);
    await page.goto(BASE + '/login'); await page.fill('input[type=password]', process.env.MESIMOT_WEB_PASSWORD || 'test-password-1234'); await page.keyboard.press('Enter'); await page.waitForTimeout(1500);
    // 1. the card in the chat
    await page.goto(BASE + '/chat'); await page.waitForSelector('[data-test="cg-card"]', { timeout: 10000 }); await page.waitForTimeout(500);
    const cards = page.locator('[data-test="cg-card"]:visible'); ok(await cards.count() >= 2, `${tag} two cards (import and style) are in the chat`);
    const card = page.locator('.cf-card:has([data-test="cg-card"]:visible)').first(); const txt = await card.innerText();
    ok(/לפני שאני מתחיל/.test(txt) && /≈ \d+ ריצות/.test(txt) && /ללא עלות/.test(txt), `${tag} the card has the title, the estimates and the free option`);
    ok(/מעכשיו בלבד/.test(txt) && /ההערכה לפי|הערכה גסה/.test(txt), `${tag} "from now on" and the basis note`);
    const geo = await card.evaluate((el) => { const c = el.getBoundingClientRect(); const bs = [...el.querySelectorAll('.cg-opt')].map((x) => x.getBoundingClientRect()); const vp = window.innerWidth; return { n: bs.length, inside: bs.every((r) => r.left >= c.left - 1 && r.right <= c.right + 1 && r.left >= 0 && r.right <= vp + 1), minH: Math.min(...bs.map((r) => r.height)), cardR: c.right, vp }; });
    ok(geo.n >= 3 && geo.inside, `${tag} ${geo.n} option buttons, all inside the card and the screen`); ok(geo.minH >= 40, `${tag} buttons are tall enough to tap (${Math.round(geo.minH)}px)`);
    await noOverflow('chat'); if (shots) { await card.scrollIntoViewIfNeeded(); await card.screenshot({ path: `${shots}/costgate-card-${W}-${scheme}.png` }); await page.screenshot({ path: `${shots}/costgate-chat-${W}-${scheme}.png` }); }
    // 2. Settings
    await page.goto(BASE + '/settings?c=ai'); await page.waitForSelector('[data-test="cg-settings"]', { state: 'attached', timeout: 10000 }); await page.waitForTimeout(600);
    const set = page.locator('[data-test="cg-settings"]'); await set.scrollIntoViewIfNeeded();
    ok(await set.locator('[data-test="cg-hold"]').count() >= 2, `${tag} Settings lists the open questions`); ok(await set.locator('[data-test="cg-runs"]').inputValue() === '2', `${tag} the runs threshold shows the stored value`);
    await set.locator('[data-test="cg-jobs"] summary').click(); await page.waitForTimeout(200);
    ok((await set.locator('[data-test="cg-jobs"]').innerText()).includes('ייבוא מיילים'), `${tag} the per-job estimates are listed`);
    await noOverflow('settings'); if (shots) await set.screenshot({ path: `${shots}/costgate-settings-${W}-${scheme}.png` });
    // 3. the style-analysis panel: the estimate first, then the scope buttons (the threshold is 2 runs here)
    await page.goto(BASE + '/setup?s=styles'); await page.waitForSelector('[data-test="sty-an"]', { timeout: 10000 }); await page.waitForTimeout(1200);
    const an = page.locator('[data-test="sty-an"]').first();
    ok(/≈ \d+ ריצות/.test(await an.locator('[data-test="an-est"]').innerText()), `${tag} the style panel shows the estimate before the button`);
    ok(await an.locator('[data-test="an-top"]').isVisible() && await an.locator('[data-test="an-all"]').isVisible() && await an.locator('[data-test="an-later"]').isVisible(), `${tag} three scope buttons above the threshold`);
    ok(!(await an.locator('[data-test="an-start"]').isVisible()), `${tag} the plain start button is hidden above the threshold`);
    await noOverflow('style panel'); if (shots) await an.screenshot({ path: `${shots}/costgate-style-${W}-${scheme}.png` });
    ok(errs.length === 0, `${tag} no page errors${errs.length ? ': ' + errs.join(' | ') : ''}`);
    await ctx.close();
  }
  // 4. answering from the page: "from now on" on the import card (light, phone), the card turns into one line and the mail stays searchable
  const ctx = await b.newContext({ viewport: { width: 412, height: 900 }, locale: 'he-IL' }); const page = await ctx.newPage();
  await page.goto(BASE + '/login'); await page.fill('input[type=password]', process.env.MESIMOT_WEB_PASSWORD || 'test-password-1234'); await page.keyboard.press('Enter'); await page.waitForTimeout(1500);
  await page.goto(BASE + '/chat'); await page.waitForSelector('[data-test="cg-opt-search"]', { timeout: 10000 });
  await page.locator('[data-test="cg-opt-search"]').first().click(); await page.waitForTimeout(1800);
  ok(db.prepare("SELECT COUNT(*) c FROM bulk_holds WHERE kind='import' AND state='done' AND choice='search' AND decided_by='owner:web'").get().c === 1, 'the click recorded the owner\'s choice and did the work');
  ok(db.prepare("SELECT COUNT(*) c FROM emails WHERE import_id=? AND import_state='search_only'").get(imp).c === 60, 'all 60 mails are search-only');
  ok(/נבחר: מעכשיו בלבד/.test(await page.locator('body').innerText()), 'the card now says what was chosen');
  if (shots) await page.screenshot({ path: `${shots}/costgate-answered-412.png` });
  ok(db.prepare('SELECT COUNT(*) c FROM claude_runs').get().c === 0, 'no assistant run was started');
  await b.close(); process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
