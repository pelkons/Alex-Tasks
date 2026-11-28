'use strict';
// UI check of the first-run setup wizard on a FRESH test instance (no tasks, so the wizard opens by itself).
// Run (a fresh instance per width, W=360|412|1280):
//   scripts/testenv.sh start; eval "$(scripts/testenv.sh env)"; W=412 MESIMOT_ENV_FILE=<the instance's env file> MESIMOT_CONFIG=<its config> \
//   NODE_PATH=<dir with playwright> node scripts/test-wizard-ui.js [shots-dir]
// The instance must run with MESIMOT_ENV_FILE / MESIMOT_CONFIG / MESIMOT_NO_SYSTEMD=1 pointing at temporary files (the wizard writes both). WIZ_REAL_AGENT=1 runs the one real tiny agent call.
const { chromium } = require('playwright');
const fs = require('fs');
(async () => {
  const BASE = process.env.BASE_URL || 'http://127.0.0.1:8114'; const W = +(process.env.W || 412); const shots = process.argv[2];
  const ENV = process.env.MESIMOT_ENV_FILE, CFG = process.env.MESIMOT_CONFIG, TOKEN = '100000001:Fake_example_token_value_xx';
  let fails = 0; const ok = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); if (!c) fails++; };
  const b = await chromium.launch({ executablePath: process.env.CHROMIUM_PATH || '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  const ctx = await b.newContext({ viewport: { width: W, height: 900 }, locale: 'he-IL' }); const page = await ctx.newPage();
  const errs = []; page.on('pageerror', (e) => errs.push(e.message));
  const noOverflow = async (m) => ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `[${W}] no horizontal overflow: ${m}`);
  const badge = async () => (await page.locator('[data-test="wz-badge"]').innerText()).trim();
  const go = async (s) => { await page.goto(`${BASE}/setup?s=${s}`); await page.waitForSelector('.wz-card'); await page.waitForTimeout(500); };
  const shot = async (n) => { if (shots) await page.screenshot({ path: `${shots}/wizard-${n}-${W}.png` }); };

  await page.goto(BASE + '/login'); await page.fill('input[type=password]', process.env.MESIMOT_WEB_PASSWORD); await page.keyboard.press('Enter'); await page.waitForTimeout(1500);
  // 1. a fresh installation: the owner lands in the wizard
  await page.goto(BASE + '/'); await page.waitForSelector('.wz-card', { timeout: 8000 });
  ok(page.url().includes('/setup'), `[${W}] a fresh install lands on /setup`);
  ok(await page.locator('[data-test="wz-banner"]').isHidden(), `[${W}] no banner inside the wizard`);
  ok((await page.locator('.wz-card h2').innerText()).includes('עליך'), `[${W}] first open step is "עליך"`);
  ok((await page.locator(W >= 900 ? '.wz-rail' : '.wz-prog').first().isVisible()), `[${W}] ${W >= 900 ? 'progress rail' : 'step counter'} visible`);
  if (W < 900) ok((await page.locator('[data-test="wz-prog"]').innerText()).includes('שלב 1 מתוך 9'), `[${W}] "שלב 1 מתוך 9"`);
  await noOverflow('profile'); await shot('1-profile');
  // validation is in code: a bad address is refused and nothing is saved
  await page.fill('[data-test="wz-profile"] input[maxlength="80"]', 'דנה כהן'); await page.fill('[data-test="wz-profile"] textarea', 'not-an-email');
  await page.click('[data-test="wz-save-profile"]'); await page.waitForTimeout(800);
  ok((await page.locator('.wz-err').first().innerText()).includes('דוא'), `[${W}] a bad email shows an error`);
  ok(!fs.existsSync(CFG) || !fs.readFileSync(CFG, 'utf8').includes('דנה'), `[${W}] nothing written after the error`);
  await page.fill('[data-test="wz-profile"] textarea', 'dana@example.com'); await page.click('[data-test="wz-save-profile"]'); await page.waitForTimeout(1200);
  ok(await badge() === 'הושלם', `[${W}] profile step is done after saving`);
  const cfg = JSON.parse(fs.readFileSync(CFG, 'utf8')); ok(cfg.owner.name_he === 'דנה כהן' && cfg.owner.emails[0] === 'dana@example.com', `[${W}] config file written`);
  // 2. agent
  await page.click('[data-test="wz-next"]'); await page.waitForTimeout(500);
  ok((await page.locator('.wz-card h2').innerText()).includes('המוח'), `[${W}] next goes to the agent step`);
  ok((await page.locator('[data-agent]').count()) === 3, `[${W}] three CLIs listed`);
  await noOverflow('agent'); await shot('2-agent');
  if (process.env.WIZ_REAL_AGENT === '1') { await page.click('[data-test="wz-agent-check"]'); await page.waitForSelector('[data-test="wz-agent-res"]:not(:empty)', { timeout: 75000 }); ok(await page.locator('[data-test="wz-agent-res"]').first().innerText() !== '', `[${W}] agent check returns plain text: ${(await page.locator('[data-test="wz-agent-res"]').first().innerText()).slice(0, 60)}`); await shot('2-agent-checked'); }
  // 3. mail: skip works and is shown as skipped
  await page.click('[data-test="wz-next"]'); await page.waitForTimeout(500);
  ok((await page.locator('.wz-card h2').innerText()).includes('מיילים נכנסים'), `[${W}] mail step`);
  ok(await page.locator('.wz-card button', { hasText: 'חבר מחשב חדש' }).count() === 1, `[${W}] Alex Link pairing button`);
  await page.click('.wz-card button:has-text("חבר מחשב חדש")'); await page.waitForTimeout(800);
  ok((await page.locator('.cn-code input').inputValue()).startsWith('alex://'), `[${W}] pairing code shown with a copy field`);
  { const t = await page.locator('[data-test="wz-mail"]').innerText(); ok(!/AgentMail|Proton|IMAP|SMTP/i.test(t) && await page.locator('[data-test="wz-mail-prov"]').count() === 0, `[${W}] the incoming-mail step has no mailbox option: Alex Link only`); }
  await noOverflow('mail'); await shot('3-mail');
  await page.click('[data-test="wz-skip"]'); await page.waitForTimeout(800);
  ok((await page.locator('.wz-card h2').innerText()).includes('טלגרם'), `[${W}] skip moves on`);
  if (W >= 900) ok((await page.locator('.wz-ri[data-step="mail"].skipped').count()) === 1, `[${W}] the rail marks mail as skipped`);
  // 4. telegram: the token goes to the env file only
  await page.fill('[data-test="wz-tg-token"]', TOKEN); await page.click('[data-test="wz-tg-save"]'); await page.waitForTimeout(1200);
  const env = fs.readFileSync(ENV, 'utf8'); ok(env.includes('TELEGRAM_BOT_TOKEN=' + TOKEN), `[${W}] token written to the env file`);
  ok((fs.statSync(ENV).mode & 0o777) === 0o600, `[${W}] env file mode 600`);
  ok(!(await page.content()).includes(TOKEN), `[${W}] the token is not in the page after saving`);
  ok((await page.locator('.wz-card').innerText()).includes('מוגדר'), `[${W}] shows "מוגדר" instead of the value`);
  await noOverflow('telegram'); await shot('4-telegram');
  // 5. outbox without Alex Link
  await page.click('[data-test="wz-next"]'); await page.waitForTimeout(600);
  ok(await page.locator('[data-test="wz-outbox-nolink"]').isVisible(), `[${W}] outbox says it needs an active Alex Link`);
  ok(await page.locator('[data-test="wz-outbox"] [data-test="set-outbox"]').count() === 1 && await page.locator('[data-test="wz-outbox"] textarea').count() === 0, `[${W}] the sending step shows the real outbox switch and no address list`);
  await noOverflow('outbox'); await shot('5-outbox');
  // 6. styles: no sent mail yet
  await page.click('[data-test="wz-next"]'); await page.waitForTimeout(600);
  ok(await page.locator('[data-test="an-start"]').isDisabled(), `[${W}] analysis button disabled without sent mail`);
  ok((await page.locator('[data-test="an-state"]').innerText()).includes('Alex Link'), `[${W}] says to come back after Alex Link synced`);
  await noOverflow('styles'); await shot('6-styles');
  // 7. projects and people
  await page.click('[data-test="wz-next"]'); await page.waitForTimeout(600);
  await page.fill('[data-test="wz-story"]', 'אני מנהל פרויקט ברחוב הדקל. הבוס שלי הוא רונית לוי.'); await page.click('[data-test="wz-story-send"]'); await page.waitForTimeout(1200);
  const chat = await await page.evaluate(async () => (await fetch('/api/chat?limit=5', { headers: { 'x-mesimot': '1' } })).json());
  ok(chat.some((m) => m.author === 'owner' && m.text.startsWith('[אשף ההגדרה הראשונית]')), `[${W}] the story is a chat message with the setup marker`);
  await page.fill('[data-test="wz-proj"]', 'פרויקט א\nפרויקט ב'); await page.click('[data-test="wz-proj-add"]'); await page.waitForTimeout(1200);
  const pj = await await page.evaluate(async () => (await fetch('/api/projects', { headers: { 'x-mesimot': '1' } })).json());
  ok(['פרויקט א', 'פרויקט ב'].every((n) => pj.some((p) => p.name_he === n)), `[${W}] the listed projects were created`);
  await noOverflow('projects'); await shot('7-projects');
  // 8. backup key
  await page.click('[data-test="wz-next"]'); await page.waitForTimeout(600);
  await page.click('.wz-card button:has-text("הצג מפתח הצפנה")'); await page.fill('.wz-card input[type=password]', process.env.MESIMOT_WEB_PASSWORD); await page.click('.wz-card .bk-form button[type=submit]'); await page.waitForTimeout(1200);
  ok((await page.locator('.bk-key').innerText()).length >= 32, `[${W}] the same key card shows the key`);
  await noOverflow('backup'); await shot('8-backup');
  // 9. summary, leave, banner, reopen from settings
  await page.click('[data-test="wz-next"]'); await page.waitForTimeout(600);
  ok((await page.locator('[data-test="wz-summary"] .wz-sumrow').count()) === 8, `[${W}] the summary lists 8 steps`);
  await noOverflow('summary'); await shot('9-summary');
  await page.click('[data-test="wz-later"]'); await page.waitForTimeout(1200);
  ok(!page.url().includes('/setup'), `[${W}] "אמשיך אחר כך" leaves the wizard`);
  ok(await page.locator('[data-test="wz-banner"]').isVisible(), `[${W}] the banner is shown on the main screen`);
  await shot('home-banner'); await noOverflow('home with banner');
  await page.reload(); await page.waitForTimeout(1500); ok(!page.url().includes('/setup'), `[${W}] after "later" a reload does not push back in`);
  await page.click('[data-test="wz-banner"] button'); await page.waitForSelector('.wz-card'); ok(page.url().includes('/setup'), `[${W}] the banner returns to the wizard`);
  await page.goto(BASE + '/settings'); await page.waitForTimeout(1200);
  const entry = page.locator('.set-cat', { hasText: 'אשף הגדרה ראשונית' }); ok(await entry.count() === 1, `[${W}] Settings has the wizard entry`);
  await entry.click(); await page.waitForTimeout(800); await shot('settings-entry'); await noOverflow('settings entry');
  await page.click('[data-test="open-wizard"]'); await page.waitForSelector('.wz-card'); ok(page.url().includes('/setup'), `[${W}] the entry opens the wizard`);
  await go('summary'); await page.click('[data-test="wz-finish"]'); await page.waitForTimeout(1200);
  ok(!page.url().includes('/setup') && await page.locator('[data-test="wz-banner"]').isHidden(), `[${W}] finish: back to the main screen, no banner`);
  const bs = await await page.evaluate(async () => (await fetch('/api/bootstrap', { headers: { 'x-mesimot': '1' } })).json()); ok(bs.setup_done === true, `[${W}] setup_done is set`);
  await page.goto(BASE + '/'); await page.waitForTimeout(1200); ok(!page.url().includes('/setup'), `[${W}] a finished setup does not redirect`);
  await page.goto(BASE + '/settings?c=setup'); await page.waitForTimeout(800); await page.click('[data-test="open-wizard"]'); await page.waitForSelector('.wz-card'); ok((await page.locator('.wz-card').count()) === 1, `[${W}] reopened after finishing`);
  ok(errs.length === 0, `[${W}] no page errors ${errs.slice(0, 2).join(' | ')}`);
  await b.close(); console.log(fails ? `${fails} FAILED` : 'ALL OK'); process.exit(fails ? 1 : 0);
})();
