'use strict';
// UI check of Settings, "עדכונים", on a TEST instance whose checkout has a local bare repository as origin (never the network):
//   state, versions, policy dropdown, "בדוק עכשיו", "עדכן עכשיו" (shown only when available, asks to confirm; the check dismisses the dialog so nothing is applied),
//   the changelog, the last result; 360 / 412 / 1280 px, light and dark, no horizontal overflow.
//   NODE_PATH=<node_modules with playwright> BASE_URL=http://127.0.0.1:8113 node scripts/test-updates-ui.js [shots-dir]
const fs = require('fs');
const { chromium } = require('playwright');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8111';
const OUT = process.argv[2] || process.env.SHOTS || '';
(async () => {
  if (OUT) fs.mkdirSync(OUT, { recursive: true });
  let fails = 0; const ok = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); if (!c) fails++; };
  const b = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/google-chrome' });
  let first = true;
  for (const theme of ['light', 'dark']) for (const [w, h] of [[1280, 900], [412, 915], [360, 780]]) {
    const T = `${w}-${theme}`; const ctx = await b.newContext({ viewport: { width: w, height: h }, colorScheme: theme }); const page = await ctx.newPage();
    const errors = []; page.on('pageerror', (e) => errors.push(e.message)); const posts = []; page.on('request', (r) => { if (r.method() === 'POST' && r.url().includes('/api/update/')) posts.push(new URL(r.url()).pathname); });
    let dialog = ''; page.on('dialog', (d) => { dialog = d.message(); d.dismiss(); });
    await page.goto(BASE + '/login'); await page.fill('input[type=password]', process.env.MESIMOT_WEB_PASSWORD || 'test-password-1234'); await page.keyboard.press('Enter'); await page.waitForTimeout(1200);
    await page.goto(BASE + '/settings?c=updates'); await page.waitForTimeout(1500);
    const noOverflow = () => page.evaluate(() => { const m = document.querySelector('main.page'); return document.documentElement.scrollWidth <= window.innerWidth + 1 && (!m || m.scrollWidth <= m.clientWidth + 1); });
    ok(await page.locator('[data-test=updates]').isVisible(), `${T}: the section opens`);
    if (first) ok(await page.locator('[data-test=upd-apply]').isHidden(), `${T}: no apply button before the first check`); first = false;
    await page.locator('[data-test=upd-check]').click(); await page.waitForTimeout(2500);
    const st = (await page.locator('[data-test=upd-state]').innerText()).trim();
    ok(/גרסה 0\.2\.0 זמינה/.test(st), `${T}: state after the check: "${st}"`);
    ok(await page.locator('[data-test=upd-apply]').isVisible(), `${T}: apply button shown when available`);
    ok((await page.locator('.upd-log li').allInnerTexts()).some((t) => /חיפוש מהיר/.test(t)), `${T}: the Hebrew changelog is shown`);
    ok(await noOverflow(), `${T}: no horizontal overflow`);
    if (OUT) await page.screenshot({ path: `${OUT}/updates-${T}.png`, fullPage: true });
    await page.locator('[data-test=upd-apply]').click(); await page.waitForTimeout(500);
    ok(/לעדכן עכשיו/.test(dialog) && !posts.includes('/api/update/apply'), `${T}: apply asks to confirm; dismissed, nothing started`);
    await page.selectOption('select[aria-label="מדיניות עדכון"]', 'notify'); await page.waitForTimeout(600);
    const pol = await page.evaluate(async () => (await (await fetch('/api/update/status', { headers: { 'X-Mesimot': '1' } })).json()).policy);
    ok(pol === 'notify', `${T}: policy saved (${pol})`);
    await page.selectOption('select[aria-label="מדיניות עדכון"]', 'auto'); await page.waitForTimeout(400);
    ok(errors.length === 0, `${T}: no page errors ${errors.join('; ')}`);
    await ctx.close();
  }
  await b.close(); console.log(fails ? `${fails} FAILED` : 'ALL OK'); process.exit(fails ? 1 : 0);
})();
