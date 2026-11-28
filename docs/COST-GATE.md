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
| 4 | **Mail batch forwarded as attachments** | `importer.intakeMailBatch()` (called from `lib/email.js` `pollOnce`) | one mail with 4 or more mail messages attached | same as 3 | same hold |
| 5 | **Container re-run** | `scripts/reprocess-containers.js` -> `importer.startFromFiles()` | a repair script run by hand | same as 3 | same hold (the import pipeline is shared) |
| 6 | **Forwarded mail backlog** | `lib/email.js` `pollOnce` -> events -> runner `decideBase` -> `runOnce('batch')` (5 mails per run) | the owner forwards many single mails, or released staged uploads | one run per 5 mails | backlog hold in `decideBase` (section 3.2) |
| 7 | **Import audit** | `runner.auditImportOnce` (`bin/mesimot-runner --audit-import`) | CLI by hand | one cheap run per 40 tasks | bounded and cheap; the CLI prints the estimate (`--yes` above the threshold) |
| 8 | **Writing-style analysis** | `runner.styleAnalyseOnce` <- `bin/mesimot style analyse`, `lib/setup.js` `startAnalysis` (wizard and Settings button), `bin/mesimot-runner --style-analyse` | owner CLI, the web button, or the assistant's mass-work request | one cheap run per target (person, group, role, default), budget 40 | `styleAnalyseOnce` refuses above the threshold without `confirmed`; the web button and the CLI show the estimate first |
| 9 | **Project passport backfill** | `runner.profileBackfillOnce` <- `bin/mesimot-runner --profile-backfill` | CLI, or the assistant's mass-work request | one run per active project (up to 60 turns each) plus one validation re-prompt | same refusal without `confirmed` |
| 10 | **Facts backfill** | `runner.factsBackfillOnce(emailIds)` <- `--facts-backfill`, `reingestTick` | CLI, re-ingest queue | ONE run for ALL the given mails (the prompt grows with the list) | the function now works in chunks of 10 mails per run, and refuses above the threshold without `confirmed` |
| 11 | **Files backfill** | `runner.filesBackfillOnce(fileIds)` <- `--files-backfill`, `reingestTick` | CLI, re-ingest queue | one run per file section, plus one per file | same refusal |
| 12 | **Re-ingest queue** | `runner.reingestTick` (every 2 minutes, 3 mails per tick) | the connector re-sends mail that was garbled; each such mail goes to `reingest_queue` | unbounded backlog: 3 mails per tick, every tick, until the queue is empty | backlog hold when the queue is above the threshold (section 3.5) |
| 13 | **Mass work asked in the chat** | the assistant has NO tool or command that starts items 8 to 11 (`style analyse` is `CLI_ONLY`, the runner flags are not reachable from its shell) | the owner asks "go over all the old mails", "analyse all the files" | the assistant would loop inside ONE chat run | new tool `bulk_request` (CLI `mesimot bulk request`): the only way the assistant can ask for mass work, and it always goes through the gate |
| 14 | **Name fix after a mass import** | `runner.nameFix` (after every run) | many contacts with Latin-only names | ONE run per call, but the prompt carried every such contact | capped at 40 contacts per call (each tried at most twice, as before) |
| 15 | **Entity resolution** | `runOnce` context (`requiredEntities`), one re-prompt | per run | at most 1 extra pass per run | bounded per run, no gate needed |
| 16 | **Curator** | `runner.curatorOnce` (weekly timer) | timer | 1 run plus at most 2 validation rounds; the prompt is the memory files (bounded by `MEM_WORDS`) | bounded, no gate needed; `usage.js` already delays it under the daily budget |
| 17 | **Pulse** | `runner.pulseOnce` | timer, at most once per slot | 1 run plus 1 correction | bounded |
| 18 | **Reconcile** | `runner.reconcileOnce` (daily, and after each finished non-live import) | timer, import end | 1 run; the prompt has at most 60 tasks, 40 mails, 30 chat messages, 20 files | bounded; one per finished import (each import is itself gated) |
| 19 | **Web search, chat, task chat** | `runOnce('chat')`, `webOnce` | a message of the owner | one run | normal use, never gated |

Not a gate target (no assistant call): the archive path (`lib/archive.js`), the code-only repair scripts (`scripts/backfill-*.js`), the housekeeping.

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

(filled in with the implementation)
