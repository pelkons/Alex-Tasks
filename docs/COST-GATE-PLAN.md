# Plan: the cost gate (the owner decides before bulk work spends his limits)

Owner's request: some steps can spend a whole subscription. Examples are analysing a year of sent mail, or processing hundreds of old mails with the assistant.
Before such work starts, the owner must see what it will cost and choose. The choices are everything, only a recent part, or "from now on" (nothing old; costs come only with normal use).
This must be enforced in CODE, not only in instructions.

## Principles
* **One rule.** No single action or event may start more than a small amount of assistant work without the owner's explicit choice. "Small" is a setting; see below.
* **Only the owner chooses.** The choice is made with buttons in the web chat or in Telegram. The assistant's token cannot answer the card, and the assistant cannot start bulk work around the gate (CLI, MCP tools and API all go through the same check).
* **"From now on" always exists and costs nothing.** Old items are not lost: mail goes to the ARCHIVE path (searchable on the site, zero assistant calls, `lib/archive.js`), and other work is simply not done.
* **Normal use is never gated.** That means a chat message, one new mail, a file the owner attaches, a task.
* **Do not invent precision.** Subscription limits cannot be read from the vendor. Show:
  * the number of assistant runs;
  * the API-equivalent cost estimate (as `lib/usage.js` already records);
  * a plain comparison: "about N days of your normal use", from the owner's own median daily usage over the last 14 days, or a default on a new install.

## 1. Inventory (do this first, from the code)
Find EVERY path that can start more than a few assistant runs from one action or one event. Write the list into `docs/COST-GATE.md` with the file and function of each. The list must include at least the following, and anything else found:
* **Mail bursts.** Many NEW (non-archive) mails arriving at once through `/ingest/mail`:
  * a connector configured with an old `mail_since`;
  * a re-pairing;
  * hundreds of mails moved into the Inbox.
* **Bulk import of an Outlook export.** The owner drops files into the chat (`lib/importer.js`, runner `importTick` / `triageImport` / `auditImportOnce`).
* **Writing-style analysis** (`styleAnalyseOnce`; `mesimot style analyse`; the wizard and Settings buttons).
* **Project passport backfill** (`profileBackfillOnce`), **facts and files backfill** (`factsBackfillOnce`, `filesBackfillOnce`), and **re-ingest** (`reingestTick`).
* **Mass work from the chat.** The owner asks the assistant to do mass work ("עבור על כל המיילים הישנים", "תנתח את כל הקבצים"). The tools or commands that would start the jobs above must hit the gate.
* **Name fixes or entity resolution over many people** after a mass import, if they can run many passes.
* **Curator, pulse and reconcile.** Periodic; already limited by `lib/usage.js`. Check that one run is bounded; if a backlog can make them large, gate it.

## 2. `lib/costgate.js`
* **`estimate(job, units)`** returns `{ runs, usd, minutes, days_equiv, basis }`.
  * Per-run cost and duration come from the median of the last 30 days of that job in the usage table, with at least 5 samples. Otherwise they come from a defaults table per job; read the current models from `lib/agents/models.js`.
  * `basis` says whether the numbers come from history or from defaults, so the UI can say "הערכה גסה" for defaults.
* **Thresholds** are settings: `bulk_confirm_runs` (default 15) and `bulk_confirm_usd` (default 1.5). Work below both runs without asking.
* **`ask({ kind, title, options, payload })`** creates ONE owner choice card in the chat, which also goes to Telegram through the existing card mechanism (reuse the confirmation or proposal card machinery; do not build a third one).
  * Each option carries its estimate: "הכול (≈ 120 ריצות, ≈ $14, כ-6 ימי שימוש)", "רק 7 הימים האחרונים (≈ …)", "מעכשיו בלבד (ללא עלות)", "ביטול".
  * The held work waits in a table, for example `bulk_holds`: kind, payload, state, created_at, choice, decided_by.
  * The pending card appears once per hold and not repeatedly.
  * If there is no answer within 7 days, the hold resolves to the cheapest option ("מעכשיו בלבד"), and the owner gets one line about it.
* **`decide(holdId, choice, actor)`** is owner-only. It is called from the card buttons (web and Telegram) and starts exactly the chosen amount of work.
* Every decision is logged in the activity log.

## 3. Wiring each path
* **Mail burst.**
  * When the new, non-archive mails received since the last batch would cause more than the threshold of import runs, they are not processed yet. Store them as received, then hold.
  * The choices:
    * process all;
    * process only the last N days, where N is offered as 2 and 7 (only if that is below "all"); the rest go to the archive path;
    * from now on: everything held goes to the archive path.
  * The archive path must keep them searchable and must never start a run.
  * Make sure a normal day with 30 to 80 mails never triggers this. The threshold applies to a burst, not to a day. Measure the burst as a window: N mails within M minutes, or a single push larger than K.
* **Bulk import from the chat.** Before triage, count the threads.
  * Above the threshold, offer:
    * all;
    * the last N days;
    * "רק לחיפוש (ארכיון, ללא עלות)": the import goes to the archive path.
  * Triage itself, with the small model, costs little but is not free. Include it in the estimate.
* **Style analysis.**
  * Before it starts, the estimate shows how many people and groups and how many sent mails will be read.
  * The options:
    * "אנשים מרכזיים בלבד": the top 5 recipients by sent count, plus the groups, if any;
    * "כולם";
    * "לא עכשיו: אלמד רק מהתיקונים שלך מעכשיו", which runs no analysis.

    Learning from the owner's edits already exists.
  * The wizard step and the Settings button show the estimate BEFORE the button. The CLI `style analyse` prints the estimate and requires `--yes` above the threshold. The CLI is owner-only; it does not create a card.
* **Passport, facts, files and re-ingest backfills.** When a backfill would exceed the threshold, gate it with "הכול", "רק N הפרויקטים/הקבצים האחרונים" or "לא עכשיו".
  * Automatic small backfills below the threshold run as today.
* **Mass work from the chat.** The tools or commands that start any of the jobs above go through the same function. The assistant gets back: "נשלחה לבעלים שאלה עם הערכת עלות; העבודה תתחיל אחרי שיבחר". The assistant's instructions get one line: when asked for mass work, start it normally; the system asks the owner about the cost; do not ask again yourself.
* **Alex Link first connection.**
  * The wizard mail step and the Alex Link docs say plainly: new mail is processed from now (the app starts one day back); old mail can be added as an ARCHIVE for search at no assistant cost.
  * An option to also process the last 2 or 7 days with the assistant shows its estimate. It is implemented by holding the burst as above, so it uses the same card.

## 4. UI (Hebrew, short, phone width 360 and 412 and desktop, light and dark)
* **The choice card in the chat:**
  * a title ("לפני שאני מתחיל: זה ייקח הרבה עבודה");
  * one line of what it is;
  * the options as buttons with their estimates;
  * a small note: "ההערכה לפי השימוש שלך ב-30 הימים האחרונים" or "הערכה גסה".
* **Settings → "שימוש ועלויות"**, the existing usage section or next to it:
  * the two thresholds;
  * the list of open holds with their buttons;
  * the per-job average cost the estimates use.
* **The wizard** (`public/partials/setup.html` and the step texts in `lib/setup.js`): the style step and the mail step show the estimates and options as above.

## 5. Tests
* `estimate` from history and from defaults.
* The thresholds.
* A burst creates one hold and one card, while a normal day does not.
* Each choice processes exactly what it should:
  * mail: the archive path for the rest, no runs for archived mail;
  * import: the same;
  * style: the people subset, or no run;
  * backfills.
* The 7-day timeout resolves to the cheapest option.
* Owner-only decide: the assistant token is refused, and the Telegram button works.
* The CLI `--yes`.
* A Playwright check of the card and the Settings section.
* The full suite must pass.

## 6. Docs
`docs/COST-GATE.md`, written in the inventory step and finished after the implementation. Also update the sections about style analysis, mail intake and importing in `docs/HOW-IT-WORKS.md`, `docs/SETUP.md` and both READMEs. Another agent is writing those files now: wait until it has merged, then update them.
