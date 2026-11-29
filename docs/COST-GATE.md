# The cost gate

Some actions can spend a whole subscription: analysing a year of sent mail, processing hundreds of old mails with the assistant, a backfill over every
project. The cost gate makes the OWNER choose before such work starts. He sees what it will cost and picks: everything, only a recent part, or
"from now on" (nothing old; the cost comes only with normal use, and it is zero for the old items).

The rule is enforced in CODE (`lib/costgate.js`), not in the assistant's instructions: the functions that start bulk work refuse to run above the
threshold without the owner's recorded choice.

Plan: `docs/COST-GATE-PLAN.md`. Code: `lib/costgate.js`. Tests: `test/costgate.test.js`.

## 1. Inventory: every path that can start more than a few assistant runs from one action or one event

Found by reading the code (`lib/runner.js`, `lib/importer.js`, `lib/ingest.js`, `lib/email.js`, `lib/setup.js`, `bin/mesimot`, `bin/mesimot-runner`,
`lib/mcp/tools.js`). "Runs" are headless agent calls recorded in `run_usage` (`lib/usage.js`).

| # | Path | Where | What starts it | Size of the work | Gate |
|---|---|---|---|---|---|
| 1 | **Live Outlook mail burst** | `lib/ingest.js` `mail()` -> `importer.adoptLive()` (rolling batch, `liveBatch`) -> runner `importTick` | the connector pushes many NEW (non-archive) mails: an old `mail_since`, a re-pairing, hundreds of mails moved into the Inbox | one triage run per 40 threads, then one run per relevant thread (about 1.5 runs with the validation gate), unbounded | hold at the `parsed` step (section 3.1) |
| 2 | **Outlook backfill batches** | `importer.liveBatch(backfill)` (`meta.backfill`), same pipeline as 1 | the connector sends an older period as a non-archive backfill | same as 1 (the real history has a 494-mail backfill that cost about $36 and an earlier 458-mail import about $179) | same hold |
| 3 | **Bulk import dropped in the chat** | `importer.intake()` / `isBatch()` (4 or more mail files, any zip) -> `startFromFiles()` -> runner `importTick` -> `triageImport` | the owner drops an Outlook export | triage (cheap model, 40 threads per call) plus one run per relevant thread | same hold |
| 4 | **Container re-run** | `scripts/reprocess-containers.js` -> `importer.startFromFiles()` | a repair script run by hand | same as 3 | same hold (the import pipeline is shared) |
| 5 | **Single-mail backlog** | events -> runner `decideBase` -> `runOnce('batch')` (5 mails per run) | many single unprocessed mails, or released staged uploads | one run per 5 mails | backlog hold in `decideBase` (section 3.2) |
| 6 | **Import audit** | `runner.auditImportOnce` (`bin/mesimot-runner --audit-import`) | CLI by hand | one cheap run per 40 tasks | bounded and cheap; the CLI prints the estimate (`--yes` above the threshold) |
| 7 | **Writing-style analysis** | `runner.styleAnalyseOnce` <- `bin/mesimot style analyse`, `lib/setup.js` `startAnalysis` (wizard and Settings button), `bin/mesimot-runner --style-analyse` | owner CLI, the web button, or the assistant's mass-work request | one cheap run per target (person, group, role, default), budget 40 | `styleAnalyseOnce` refuses above the threshold without `confirmed`; the web button and the CLI show the estimate first |
| 8 | **Project passport backfill** | `runner.profileBackfillOnce` <- `bin/mesimot-runner --profile-backfill` | CLI, or the assistant's mass-work request | one run per active project (up to 60 turns each) plus one validation re-prompt | same refusal without `confirmed` |
| 9 | **Facts backfill** | `runner.factsBackfillOnce(emailIds)` <- `--facts-backfill`, `reingestTick` | CLI, re-ingest queue | ONE run for ALL the given mails (the prompt grows with the list) | the function now works in chunks of 10 mails per run, and refuses above the threshold without `confirmed` |
| 10 | **Files backfill** | `runner.filesBackfillOnce(fileIds)` <- `--files-backfill`, `reingestTick` | CLI, re-ingest queue | one run per file section, plus one per file | same refusal |
| 11 | **Re-ingest queue** | `runner.reingestTick` (every 2 minutes, 3 mails per tick) | the connector re-sends mail that was garbled; each such mail goes to `reingest_queue` | unbounded backlog: 3 mails per tick, every tick, until the queue is empty | backlog hold when the queue is above the threshold (section 3.5) |
| 12 | **Mass work asked in the chat** | the assistant has NO tool or command that starts items 8 to 11 (`style analyse` is `CLI_ONLY`, the runner flags are not reachable from its shell) | the owner asks "go over all the old mails", "analyse all the files" | the assistant would loop inside ONE chat run | new tool `bulk_request` (CLI `mesimot bulk request`): the only way the assistant can ask for mass work, and it always goes through the gate |
| 13 | **Name fix after a mass import** | `runner.nameFix` (after every run) | many contacts with Latin-only names | ONE run per call, but the prompt carried every such contact | capped at 40 contacts per call (each tried at most twice, as before) |
| 14 | **Entity resolution** | `runOnce` context (`requiredEntities`), one re-prompt | per run | at most 1 extra pass per run | bounded per run, no gate needed |
| 15 | **Curator** | `runner.curatorOnce` (weekly timer) | timer | 1 run plus at most 2 validation rounds; the prompt is the memory files (bounded by `MEM_WORDS`) | bounded, no gate needed; `usage.js` already delays it under the daily budget |
| 16 | **Pulse** | `runner.pulseOnce` | timer, at most once per slot | 1 run plus 1 correction | bounded |
| 17 | **Reconcile** | `runner.reconcileOnce` (daily, and after each finished non-live import) | timer, import end | 1 run; the prompt has at most 60 tasks, 40 mails, 30 chat messages, 20 files | bounded; one per finished import (each import is itself gated) |
| 19 | **Signature backfill** | `runner.signatureBackfillOnce` <- `mesimot bulk request --job signature` | the owner or the assistant's mass-work request | one cheap call per 10 signature blocks the regex could not place (the regex part is free) | `bulk` request: below the threshold it starts, above it one card (`docs/SIGNATURES.md`) |
| 18 | **Web search, chat, task chat** | `runOnce('chat')`, `webOnce` | a message of the owner | one run | normal use, never gated |

Not a gate target (no assistant call): the archive path (`lib/archive.js`), the code-only repair scripts (the `backfill-*` files in `scripts/`), the housekeeping.

### How the reading was checked

* Every call into the agent goes through `runner.pass()`. The callers of `pass()` are `runOnce`, `nameFix`, `gateLoop`, `webOnce`, `factsBackfillOnce`,
  `profileBackfillOnce`, `styleAnalyseOnce`, `styleTryOnce`, `filesBackfillOnce`, `triageImport`, `auditImportOnce`, `pulseOnce`, `curatorOnce`: all are in the table.
* The only callers of the backfills are `bin/mesimot-runner` flags and `reingestTick`. `bin/mesimot` spawns the runner only for `style analyse` / `style try`,
  and refuses both when `MESIMOT_AGENT_MODE` is set (the assistant).

## 2. Design in one page

* **`estimate(job, units)`**: `{ runs, usd, minutes, days_equiv, basis }`. Per-run numbers come from the median of the last 30 days of that job in
  `run_usage` (at least 5 samples), else from a defaults table by model class (read from `lib/agents/models.js`). `basis` is `history` or `defaults`
  (the UI then says "הערכה גסה"). `days_equiv` is the cost divided by the owner's median daily usage over the last 14 days (default on a new install).
* **Thresholds** (Settings, "תקציב"): `bulk_confirm_runs` (default 15) and `bulk_confirm_usd` (default 1.5). Work below BOTH runs without asking.
  `bulk_burst_mails` (default 30) is the size of a live mail batch that counts as a burst (a normal day arrives in small batches; the real history has none above 14).
* **Holds**: table `bulk_holds` (kind, payload, state, choice, decided_by, created_at, decided_at, expires_at). One hold = one chat card (which Telegram also
  sends) built on the existing confirmation card (`lib/confirm.js`), with one button per option and the estimate on each button.
* **Only the owner decides.** `decide()` needs the owner's web session or the owner's Telegram chat; the assistant's token is refused. Every decision
  is written to the activity log.
* **No answer for 7 days**: the hold resolves to the cheapest option ("מעכשיו בלבד") and the owner gets one line about it.
* **"From now on" costs nothing**: mail is kept searchable (state `search_only`, no run ever), other work is simply not done.

## 3. Wiring

### 3.1 Mail and imports: one gate at the `parsed` step

Every import pipeline (live Outlook mail, backfill batches, a bulk import from the chat, a mail with mail attached, a container re-run) goes
`staging -> parsed -> triage -> processing`. The runner (`importTick`, `lib/runner.js`) deduplicates, drops noise by code and builds the threads at
`parsed`; right after that `costgate.gateImport()` decides:

* a **live batch** (rolling batch of mail pushed by the connector, `stats.live`) is a **burst** when it has `bulk_burst_mails` (default 30) mails or more AND
  its estimate is above the threshold. In the first real month the largest live batch had 14 mails, so a normal day (many small batches) never holds;
* every other import (chat drop, backfill, mail batch) is held when its estimate is above the threshold.

A held import gets the status `held` (the driver, the health check and the archive worker ignore it) and ONE card:
**הכול**, **רק היומיים האחרונים** / **רק 7 הימים האחרונים** (offered only when fewer threads than "all"), **מעכשיו בלבד: רק לחיפוש**.
The choices are applied by `importer.applyHold()`:

| Choice | Effect |
|---|---|
| `all` | status `triage`: the normal pipeline |
| `days:N` | threads whose newest mail is older than N days become `search_only`; the rest go on to `triage` |
| `search` | every mail becomes `search_only`; the import is `done`; no triage, no run, no digest |

`search_only` is a mail state: the mail is stored and found by the site's search like any other (the search index is filled when it is stored), the assistant never
sees it (`processed_at` is set, no event, no run). It is the zero-cost path of the plan; for mail that arrived through `/ingest/mail` it is the effect of
the archive path without moving the already stored file (a deviation from the plan, see below).

Single mails without an import row wait in the table `emails`. `costgate.gateLiveMail()` (called from
`decideBase`) holds a pile of `bulk_burst_mails` unprocessed mails above the threshold; while the hold is open neither the mail nor its events start a run
(`heldMailCut` in the runner), and the owner's messages still run at once.

### 3.2 Writing-style analysis

* `styleAnalyseOnce` counts its targets (one cheap run each, budget 40) and **refuses to run above the threshold unless `confirmed`** (the CLI's `--yes`, the
  wizard button, or a decided hold). It returns `{ held: true, estimate }` and starts no run.
* New scope `top`: the 5 recipients he writes to most (`styleanalysis.topRecipients`) plus the groups.
* The wizard step and the Settings panel (`public/partials/style-analyse.html`) show the estimate (people, groups, sent mails read, runs, dollars, days) before
  any button; above the threshold they show three buttons: **אנשים מרכזיים בלבד**, **כולם**, **לא עכשיו: אלמד רק מהתיקונים שלך מעכשיו** (nothing runs).
  `POST /api/setup/style-analysis` answers 409 with the estimate when a big analysis comes without a scope.
* `mesimot style analyse` prints the estimate (it is in the JSON it prints) and exits 3 above the threshold without `--yes`; `--top 5` is the cheap scope.
  It is owner-only and creates no card.

### 3.3 Backfills

* `profileBackfillOnce`, `factsBackfillOnce`, `filesBackfillOnce` take `{ confirmed }` and refuse above the threshold (the CLI flags of `bin/mesimot-runner`
  pass `--yes`). `factsBackfillOnce` now works in chunks of 10 mails per run (it used to put every mail into one prompt).
* **Re-ingest queue** (`reingestTick`, 3 mails per tick for ever): a backlog above the threshold becomes a hold: **הכול**, **רק N המיילים האחרונים**, **לא עכשיו**;
  `costgate_cleared:reingest` is the watermark of what the owner released.

### 3.4 Mass work from the chat

The assistant has no tool or command that starts the jobs above. The only way to ask is the tool `bulk` (CLI `mesimot bulk request|estimate --job
style|profile|facts|files [--days N]`, API `POST /api/costgate/request`):

* below the threshold the work is recorded as decided (`decided_by: auto:small`) and the runner starts it;
* above the threshold it creates ONE card with the options **הכול** / **רק החלק האחרון** (7 days, or the 5 most active projects, or the top people) / **לא עכשיו**,
  and returns "נשלחה לבעלים שאלה עם הערכת עלות; העבודה תתחיל אחרי שיבחר";
* a second request for the same job while the card is open returns the same card.

`agent/AGENTS.template.md` has one section: start mass work with `bulk`, do not ask about the cost, do not loop over many items in one run.

### 3.5 Small bounds

`nameFix` takes at most 40 contacts per call; the curator, pulse and reconcile are bounded per run (inventory rows 16 to 18).

### 3.6 Who can answer

`costgate.decide()` accepts only the owner's actor. The web route also needs the owner's cookie session (the assistant's token is refused with 403), the Telegram
callback `cgd:<hold>:<option>` is only accepted from the owner's bound chat, and the thresholds can be changed only from the owner's session. A second answer to the
same hold changes nothing.

## 4. What the owner sees

* **The card** (chat and Telegram): the title "לפני שאני מתחיל: זה ייקח הרבה עבודה", one line about what it is, one button per option with its estimate
  (`≈ 120 ריצות, ≈ $14, כ-6 ימי שימוש`, or `ללא עלות`), and a note: "ההערכה לפי השימוש שלך ב-30 הימים האחרונים" or "הערכה גסה: עוד אין מספיק
  היסטוריה של שימוש". After the answer the card is one line: "נבחר: ...".
* **Settings, "מודלים ועלויות" (category `ai`), section "לפני עבודה גדולה"**: the three thresholds, the open questions with their buttons, and a table of
  what one run of each kind costs and where the number comes from (history or defaults).
* **The wizard**: the mail step says that new mail is processed from now (the app starts one day back), that old mail can be added as an archive for search with no
  assistant cost, and that processing the last 2 or 7 days shows an estimate first (it is the burst card above); the styles step shows the estimate and the scope buttons.
* **The activity screen** shows each question and each decision ("הבעלים בחר (...) לפני עבודה גדולה").

## 5. Defaults and the cost model

| Setting | Default | Where |
|---|---|---|
| `bulk_confirm_runs` | 15 | Settings |
| `bulk_confirm_usd` | 1.5 | Settings |
| `bulk_burst_mails` | 30 | Settings |
| timeout | 7 days, to the cheapest option, one line to the owner | `costgate.expire` |
| per-run cost without history | haiku $0.006 and 7 s, sonnet $0.23 and 18 s, opus $1.1 | `PER_RUN` in `lib/costgate.js` |
| runs per unit without history | import 1.5 per thread, mail batch 0.4, style 1, passport 1.2, facts 0.1 (10 mails per run), files 2, re-ingest 1 | `JOBS` |
| a usual day without history | $4 | `DEFAULT_DAILY_USD` |

With history (at least 5 samples in the last 30 days) the per-run numbers are the median of that job's runs (the mean for the import family, which mixes triage,
import and validation runs), and the import's runs per thread come from the finished imports. The subscription limits cannot be read from the vendor, so the numbers
are the API-equivalent cost that `lib/usage.js` records, plus "days of your normal use" (median of the days he used the assistant in the last 14 days).

The first real month: live batches of 1 to 14 mails, a 494-mail backfill (about $36) and a 458-mail chat import (about $179, 595 validation runs); the first
two kinds would have been a normal day and the last two are exactly what the gate holds.

## 6. Deviations from the plan (all on the cheaper, safer side)

* Imports that were already stored (a live burst, a chat drop) are marked `search_only` instead of being re-queued through `archive.enqueue`: they are searchable and
  cost no run, without re-reading the encrypted file. The text-only storage saving of the archive path is not applied to them.
* The mail burst is measured on the live BATCH (mails that arrive less than a minute apart), after deduplication and noise removal, and not by a separate
  "N mails in M minutes" counter. The first mails of a burst are in the same batch, so nothing is processed before the card.
* The owner's threshold in dollars binds first for imports (at $0.23 a run, $1.5 is about 6 runs), so every chat import of a day of mail asks; live batches do not,
  because they must also reach `bulk_burst_mails`.
* The decision is recorded by the system actor in the activity log (it shows in the activity screen, which lists the assistant's actions); the owner's choice is in
  the event and in `bulk_holds.decided_by`.

## 7. Tests

`test/costgate.test.js` (estimates from history and from defaults, thresholds, one card per hold, burst versus normal day, each mail choice, the timeout,
owner-only answers on the web and in Telegram, single-mail backlog, re-ingest, style, backfills, mass-work request, wizard 409, CLI `--yes`),
`scripts/test-costgate-ui.js` (Playwright: the card, Settings and the style panel at 360, 412 and 1280 px, light and dark).
