'use strict';
// UI check of the priority rules on the TEST instance, 360 / 412 / 1280 px, light and dark: the Settings section (list, editor with its live counter, the
// re-evaluation preview and apply, the starter rules), the reason line and the lock on the task card, the importance filter and the lock mark in the list.
//   scripts/testenv.sh start; eval "$(scripts/testenv.sh env)"; NODE_PATH=<a node_modules with playwright> node scripts/test-priority-ui.js
// SHOTS=<dir> sets where the screenshots go. It seeds its own fictional data into the test database (MESIMOT_DB, never the live one).
const fs = require('fs');
const { chromium } = require('playwright');
const BASE = process.env.BASE_URL || 'http://127.0.0.1:8111', PW = process.env.MAIL_PASSWORD || process.env.MESIMOT_WEB_PASSWORD || 'test-password-1234', SHOTS = process.env.SHOTS || '/tmp/ui-shots/priority';
// a UI check seeds its own data: it may only ever open a TEST database, never the live one (a run without MESIMOT_DB once wrote test mail and cost cards into the owner's data)
{ const _p = require('path'); const _db = process.env.MESIMOT_DB; if (!_db || _p.resolve(_db) === _p.resolve(__dirname, '..', 'data', 'mesimot.db')) { console.error('refusing to run: set MESIMOT_DB to a TEST database (scripts/testenv.sh env)'); process.exit(2); } }
const OWNER = 'dana@exconstruct.example';

// the same fictional data every time: tasks without any decision of the rules (the rules exist, the owner has not applied them yet)
function seed() {
  const { open } = require('../lib/db'); const { createStore } = require('../lib/store'); const { ingestMessage } = require('../lib/email');
  const db = open(process.env.MESIMOT_DB); const store = createStore(db); const a = store.assistantId(), owner = store.ownerId();
  const pr = store.priorityRules();
  if (!store.listTasks({ open: '1' }).length) {
    const boss = store.listPeople().find((p) => /הממונה/.test(p.notes || '')); store.updatePerson(a, boss.id, { emails: ['avi@boss.example'] });
    const proj = store.createProject(owner, { name: 'מגדל הדוגמה' }); store.createProject(owner, { name: 'פארק התעשייה' });
    const m = (id, o) => ingestMessage(db, store, { message_id: `<${id}>`, from: 'Sender <x@vendor.example>', to: [OWNER], subject: 'נושא ' + id, text: 'שלום, מצורף עדכון.', timestamp: new Date().toISOString(), labels: ['received'], ...o });
    const mk = (id, title, o, extra = {}) => store.createTask(a, { title, email: m(id, o).id, project: proj.id, requester: boss.id, ...extra });
    mk('s1', 'לאשר את תכנית הקומה השנייה', { from: 'אבי כהן <avi@boss.example>', subject: 'תכנית קומה ב' }, { priority: 'רגיל', due: '2026-12-03' });
    mk('s2', 'לשלוח הצעת מחיר לאיטום', { to: ['z@vendor.example'], cc: [OWNER], subject: 'העתק: הצעת מחיר' }, { priority: 'רגיל', due: '2026-12-03' });
    mk('s3', 'לענות על שאלת הקבלן לגבי היציקה', { text: 'היי דנה,\nמתי תוכלי לאשר את מועד היציקה?', subject: 'מועד יציקה' }, { priority: 'רגיל', due: '2026-12-04' });
    mk('s4', 'לבדוק חשבון חלקי מספר 7', { subject: 'חשבון חלקי 7' }, { priority: 'נמוך' });
    const t5 = mk('s5', 'לתאם בדיקת מעבדה לבטון', { subject: 'בדיקת מעבדה' }, { priority: 'רגיל', due: '2026-12-05' }); store.updateTask(owner, t5.id, { priority: 'דחוף' });
    mk('s6', 'לעדכן את לוח הזמנים', { from: 'אבי כהן <avi@boss.example>', to: ['z@vendor.example'], cc: [OWNER], subject: 'לוח זמנים' }, { priority: 'נמוך', due: '2026-12-05' });
    mk('s7', 'לאשר שינוי בתכנית חשמל', { subject: 'שינוי חשמל' }, { priority: 'רגיל', due: '2026-12-06' });
    pr.add(a, { name: 'מייל מהממונה: דחוף', sender: 'bosses', action: 'set_high' }); pr.add(a, { name: 'אני רק בעותק: להוריד רמה', place: 'cc', action: 'lower' }); pr.add(a, { name: 'שאלה אליי בשם: להעלות רמה', addressed: 'question', action: 'raise' });
    const off = pr.add(a, { name: 'חשבון בנושא: להעלות (כבוי)', contains: 'חשבון,חשבונית', field: 'subject', action: 'raise' }); pr.update(a, off.id, { enabled: false });
  }
  // back to the start: the model's own levels, no decision of the rules (the locked task keeps its lock), only the 4 seeded rules
  const lv = { 1: 'רגיל', 2: 'רגיל', 3: 'רגיל', 4: 'נמוך', 6: 'נמוך', 7: 'רגיל' };
  for (const [id, name] of Object.entries(lv)) db.prepare('UPDATE tasks SET priority_id=(SELECT id FROM priorities WHERE name_he=?), priority_reason=NULL, priority_locked=0 WHERE id=?').run(name, +id);
  const lock = { v: 1, model: { level: 1, name: 'רגיל' }, matched: [], shift: 0, fixed: null, final: { level: 1, name: 'רגיל' }, locked: { by: 'owner', at: new Date().toISOString(), level: 0, name: 'דחוף' } };
  db.prepare("UPDATE tasks SET priority_id=(SELECT id FROM priorities WHERE name_he='דחוף'), priority_reason=?, priority_locked=1 WHERE id=5").run(JSON.stringify(lock));
  for (const r of pr.list()) if (r.id > 4) db.prepare('DELETE FROM priority_rules WHERE id=?').run(r.id);
  db.close();
}

(async () => {
  fs.mkdirSync(SHOTS, { recursive: true });
  let fails = 0; const ok = (c, m) => { console.log(c ? 'ok  ' : 'FAIL', m); if (!c) fails++; };
  const b = await chromium.launch({ executablePath: '/usr/bin/google-chrome', args: ['--no-sandbox'] });
  for (const [w, h, tag] of [[360, 780, 'p360'], [412, 860, 'p412'], [1280, 900, 'desktop']]) for (const theme of ['light', 'dark']) {
    seed();
    const ctx = await b.newContext({ viewport: { width: w, height: h }, colorScheme: theme }); const page = await ctx.newPage();
    const errs = []; page.on('pageerror', (e) => errs.push(e.message)); page.on('console', (m) => { if (m.type() === 'error') errs.push(m.text().slice(0, 160)); });
    await page.goto(BASE + '/login'); await page.fill('input[type=password]', PW); await page.keyboard.press('Enter'); await page.waitForTimeout(1500);
    await page.evaluate((t) => { try { localStorage.setItem('theme', t); } catch (e) {} document.documentElement.dataset.theme = t; }, theme);
    const T = `${tag}/${theme}`; const shot = (n) => page.screenshot({ path: `${SHOTS}/${tag}-${theme}-${n}.png`, fullPage: false });
    const noOverflow = async (what) => ok(await page.evaluate(() => document.documentElement.scrollWidth <= window.innerWidth + 1), `${T}: ${what}: no horizontal scroll`);
    const mobile = w < 900;

    // ---- Settings: the section is in the list, the rules are shown
    await page.goto(BASE + '/settings'); await page.waitForTimeout(1200);
    ok(await page.locator('.set-cat[data-cat=priority]').count() === 1, `${T}: the category "כללי חשיבות" is in the settings list`);
    if (!mobile) ok((await page.locator('.set-cat[data-cat=priority]').innerText()).includes('כללי חשיבות'), `${T}: its title`);
    await page.locator('.set-cat[data-cat=priority]').click(); await page.waitForTimeout(800);
    ok(await page.locator('[data-test=prio-panel] .prule').count() === 4, `${T}: four rules are listed`);
    ok(await page.locator('.prule.off').count() === 1, `${T}: the disabled rule is dimmed`);
    ok(await page.locator('.prio-starters .set-row').count() >= 4, `${T}: starter rules are offered`);
    await noOverflow('settings list'); await shot('1-rules');

    // ---- a new rule: the live counter answers while the owner fills the form
    await page.locator('[data-test=prio-new]').click(); await page.waitForTimeout(400);
    const ed = page.locator('[data-test=prio-editor]'); ok(await ed.isVisible(), `${T}: the editor opens`);
    await ed.locator('.pc-row select').first().selectOption('place'); await page.waitForTimeout(200);
    await ed.locator('.pc-row .pc-val select').first().selectOption('only');
    await ed.locator('label.field select').last().selectOption('raise');
    await page.waitForTimeout(1200);
    const live = await page.locator('[data-test=prio-live]').innerText();
    ok(/פוגע ב-\d+ מתוך \d+ המשימות הפתוחות/.test(live), `${T}: the live counter says what the rule would catch ("${live.slice(0, 60)}")`);
    await ed.locator('.pc-add').click(); await page.waitForTimeout(300);
    ok(await ed.locator('.pc-row').count() === 2, `${T}: a second condition can be added`);
    await noOverflow('editor'); await shot('2-editor');
    await ed.locator('.pc-row').nth(1).locator('select').first().selectOption('contains'); await ed.locator('.pc-row').nth(1).locator('input[type=text]').fill('דחוף, urgent');
    await ed.locator('input[maxlength="80"]').fill('הנמען היחיד ודחוף');
    await ed.locator('button[type=submit]').click(); await page.waitForTimeout(900);
    ok(await page.locator('[data-test=prio-panel] .prule').count() === 5, `${T}: the new rule is saved (5 rules)`);
    ok((await page.locator('.prule').last().innerText()).includes('הנמען היחיד ודחוף'), `${T}: with its name`);

    // ---- the re-evaluation: preview first, then the owner confirms
    await page.locator('[data-test=prio-reeval]').click(); await page.waitForTimeout(900);
    const re = page.locator('[data-test=prio-re]'); ok(await re.isVisible(), `${T}: the preview opens`);
    const reText = await re.innerText(); ok(/שישתנו: 4/.test(reText) && /3 למעלה, 1 למטה/.test(reText), `${T}: it counts "4 tasks: 3 up, 1 down" (${reText.split('\n')[0].slice(0, 70)})`);
    ok(await re.locator('li').count() === 4, `${T}: and lists them`);
    await noOverflow('re-evaluation preview'); await shot('3-reeval');
    await page.locator('[data-test=prio-apply]').click(); await page.waitForTimeout(1200);
    ok(!(await re.isVisible()), `${T}: applying closes the preview`);

    // ---- the list: lock mark, importance filter
    await page.goto(BASE + '/'); await page.waitForTimeout(1500);
    ok(await page.locator('.rows .row [data-test=row-lock]:visible').count() === 1, `${T}: exactly one task shows the lock mark`);
    await noOverflow('list'); await shot('4-list');
    if (mobile) await page.locator('.filter-btn').click(); else await page.locator('.filter-btn').click();
    await page.waitForTimeout(300);
    const nAll = await page.locator('.rows .row').count();
    await page.locator('[data-test=filter-priority]').selectOption({ label: 'דחוף' }); await page.waitForTimeout(900);
    const nHigh = await page.locator('.rows .row').count();
    ok(nHigh >= 1 && nHigh < nAll, `${T}: the importance filter narrows the list (${nAll} -> ${nHigh})`);
    ok((await page.locator('.active-chips').innerText()).includes('חשיבות: דחוף'), `${T}: with its chip`);
    ok(!(await page.locator('.rows .row .title').allInnerTexts()).some((x) => x.includes('הצעת מחיר')), `${T}: the low task is gone`);
    await shot('5-filter');
    await page.locator('.achip').first().click(); await page.waitForTimeout(700);
    ok(await page.locator('.rows .row').count() === nAll, `${T}: the chip clears it`);

    // ---- the task card: the reason line and the lock
    const row = page.locator('.rows .row', { hasText: 'לאשר את תכנית הקומה השנייה' }); await row.locator('.body').click(); await page.waitForTimeout(1200);
    const why = page.locator('[data-test=prio-why]'); ok(await why.isVisible(), `${T}: the card shows the reason line`);
    ok(/חשיבות: דחוף, כי: נשלח מהממונה שלך \(כלל 1\)/.test(await why.innerText()), `${T}: it names the rule and the cause`);
    await why.locator('.pw-more').click(); await page.waitForTimeout(300);
    ok((await why.locator('.pw-list').innerText()).includes('הרמה של אלכס: רגיל'), `${T}: the details start from the model's level`);
    await noOverflow('task card'); await shot('6-card');
    await page.goBack(); await page.waitForTimeout(800);
    await page.locator('.rows .row', { hasText: 'לתאם בדיקת מעבדה' }).locator('.body').click(); await page.waitForTimeout(1200);
    const lk = page.locator('[data-test=prio-why]'); ok((await lk.innerText()).includes('נקבעה על ידך'), `${T}: a locked task says so`);
    await shot('7-locked');
    await page.locator('[data-test=prio-unlock]').click(); await page.waitForTimeout(1200);
    ok(!(await page.locator('[data-test=prio-unlock]').isVisible()), `${T}: "back to rules" unlocks it`);
    ok(errs.length === 0, `${T}: zero console and page errors${errs.length ? ': ' + errs.join(' | ').slice(0, 300) : ''}`);
    await ctx.close();
  }
  await b.close(); process.exit(fails ? 1 : 0);
})().catch((e) => { console.error(e); process.exit(2); });
