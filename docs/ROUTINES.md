# Routines ("שגרות")

A routine is a standing job the owner gives the assistant: "watch every safety mail, file the reports in the project folders and keep a sheet of the
inspector's visits", "every second Thursday at 14:00 send me ...". Code: `lib/routines.js` (the model, schedules, the mail rule), `lib/runner.js`
(`routinesTick`, `runRoutine`, `routinePrompt`), the screen `public/partials/routines.html` + `public/assets/routines.js`.

## Setting one up

The "שגרות" tab lists the routines. "שגרה חדשה" makes a draft and opens its page. The page has its own chat (scope `routine:ID`): the owner says what he
wants, the assistant asks short questions and saves the spec as it becomes clear (`mesimot routine set ID --title --instructions --schedule --mail --mail-since --outputs`).
It may also prepare a Google Sheet (`mesimot sheet create`) and folders, and keeps its own notes for the later runs (`mesimot routine state ID --text`).

The spec:

* **instructions**: the full Hebrew text the later runs follow (they see only it, the notes and the new items).
* **schedule** (optional, Asia/Jerusalem): `{"kind":"daily","time":"08:00","days":[0,1,2,3,4]}`, `{"kind":"weekly","days":[4],"time":"14:00"}`,
  `{"kind":"monthly","nth":2,"weekday":4,"time":"14:00"}` (the 2nd Thursday; `nth: -1` = the last), `{"kind":"monthly","day":31,"time":"09:00"}` (a short
  month: its last day), `{"kind":"hourly","every":2,"from":"08:00","to":"18:00"}`. Any kind takes `"months":[1,4,7,10]` (quarterly).
* **mail rule** (optional): `{"words":[...],"from":[...],"projects":[ids],"exclude":[...],"include_sent":false}`. Every group that is given must match; words
  are searched in the subject, the body and the attachment names.
* **old mail from** (optional, `mail_since`, `YYYY-MM-DD`): the owner says it in the chat ("include the mail from 1 September") or picks the day on the page
  (in the "מתי" card). When the routine is turned on, every matching mail from that Jerusalem day up to that moment goes to its inbox
  too, so the runs handle it like new mail: one line per mail, the second opinion, the checks; 40 per run, the page shows how many still wait. A later date
  (or none) takes the old mail that still waits back out; mail already handled stays handled. Without a date only mail from the moment it was turned on is
  collected, and a first run does not search for older mail itself.
* **outputs**: one line for the page (where the results go).
* **steps** (`steps`, the heart of it): the chain the owner sees as cards on the page: "מתי" (the schedule and the mail rule), then 1, 2, 3 ... A step is
  ANY action of his work in his own words (`{"text": "..."}` or just the text); it is not bound to a service. A step that files to the work folder may carry
  `folder` (from the root; a `{…}` part is one folder the run fills in, e.g. `בטיחות/{פרויקט}`) and an optional file-name pattern `name`; a step that writes
  a sheet may carry `sheet` (path or id) and `columns` in order: then the code checks every run against them. The assistant builds the chain from the
  conversation (`mesimot routine set ID --steps '<json array>'`, the whole chain at once); the owner edits, moves, deletes and adds steps on the page
  (tap a step; PATCH `{steps}`). Up to 12; `normSteps` in `lib/routines.js` checks them.
* **the owner may build it alone on the page**: his steps are enough to run it ("הרץ עכשיו") even with no name and no instructions (the run is told
  the steps are the whole job); turning it on also needs a "when". He taps "מתי" to pick days of the week and an hour, words for mail and the old-mail
  date; a monthly or hourly schedule or a rule by senders or projects (set by the assistant in the chat) stays as it is until he changes that part.
* **Alex reads his steps**: a minute after the owner wrote or changed the steps on the page (`stepsReadTick` in `lib/runner.js`, a text-only pass), Alex
  writes in the routine's own chat what he understood (a summary, no questions: never the main chat), and the code fills from his answer the mail words,
  the old-mail date when a step says how far back, and the schedule when none is set (`setStepsRead`). The words Alex filled follow the steps
  (`rule_auto`); words the owner set or changed himself are never replaced. He corrects Alex in the same chat.

## Who decides what

The **owner** chooses the work mode and turns the routine on or off (the buttons on the page; the assistant only when he says so in that chat):

| Mode | What a run does |
|---|---|
| אוטומטי (`auto`) | The work, straight away. |
| אישור ראשון (`first`) | The first run only plans and waits for his "כן, לבצע"; after that run worked the mode becomes `auto`. |
| אישור תמיד (`ask`) | Every run plans and waits. |

**The trial** (any mode, until one run was approved and done: `approved_runs` = 0). Turning the routine on asks for a run at once. The trial takes at most
15 collected mails (`TRIAL_N`; the rest stays in the inbox), decides on them as for real and does nothing. The page lists every line (save, sheet row, task,
DO, and the skipped mails under "דילגתי") with ✓ / ✗ and a box "תיקונים". "לתקן ולנסות שוב" (`POST /api/routines/:id/review`, `routines.revise`): the run
becomes `revised` with the review stored, its outcomes are dropped, its mail goes back to the inbox, the text becomes the last step (`do`), and a new trial runs
at once with the review in its prompt (`trialNote`: the lines marked wrong, a wrong skip means "handle it"). With nothing marked ✗ and no text, the button is
"הכול מתאים, להפעיל": the ordinary yes, the code does the plan, and the routine runs in its mode from then on.

**The assistant decides, the code does** (the owner's first rule). Every run starts with a read-only pass (trigger `routine_plan`: the server refuses
every non-GET call of the assistant except the read-only POSTs `drive/list|read|search`, `sheets/read`, and every chat message). Its final answer is lines
the code reads (`parsePlan` in `lib/routines.js`), one group per mail:
`#<email id> SAVE <file id> | <folder from the root> | <name>`, `#<email id> SHEET <sheet> [@<range>] | v ; v`, `#<email id> TASK <title> [| <project>]`,
`#<email id> DO <what, in Hebrew> | <one command of bin/mesimot>` (any other action: the code runs that command, as the assistant, only from the list
`DO_ALLOWED` in `lib/routines.js`: task add/update, note add, draft add, calendar add/update, file classify, fact set, drive save/mkdir/move/rename,
sheet create/append/update, person add/update, project status/profile, outbox draft; never delete, never send, never chat),
`#<email id> done: ...` / `#<email id> skip: <why>`, and `ASK <question>`, `NOTES <text>`.

Then, before anything is done:

1. a mail without a decision gets one more pass; still missing, it gets nothing done and goes back to the inbox once;
2. the second opinion (below) looks at every decision; where it doubts, the assistant looks again and keeps or changes (a changed mail's actions are replaced);
3. `checkActions` drops what does not fit the steps: a file that is not that mail's own, a folder outside the save step's folder, a sheet that is not the
   step's sheet, an empty row; a file already in that folder is not saved again. The dropped ones are listed on the page and counted on the card.

In a plan run (`first` before its first approved run, `ask` always) the code builds the owner's short card (`planCard`: folders with counts, sheet rows,
skipped mail, questions, "נדחו N"; no ids, no markdown) and keeps the decisions in `routine_runs.decisions`; the lines are under "פירוט" on the page. "yes"
lets the next tick carry out exactly those decisions, with no model at all; "no" rejects them. In a working run the code carries them out straight away.

The code carries them out in the order of the steps (`carryOut` in `lib/runner.js`): `drive.save` with `dir` from the root (never inside a project's
folder), `sheetAppend` / `sheetUpdate` of the step's sheet, `createTask`, the DO commands (`bin/mesimot` with the argument list, no shell), then the notes. Then `verifyRun` reads it all back, including every planned file in
its planned folder (a file moved since is checked where it is now). A card whose run no longer waits (the routine was deleted) loses its buttons and says why.

Before the first run, "הפעלה" and "הרץ עכשיו" are refused while the setup chat ends with the assistant's question: the routine waits for his answers.

A routine sends NO chat messages: the server refuses `chat send` in a routine run, and the work folder posts no lines for its jobs. It never sends mail
and never deletes.

## When it runs

Every 30 seconds the runner collects matching mail, then starts what is due, most urgent first: an approved plan, "הרץ עכשיו", the schedule, collected mail
(once nothing new came for 10 minutes, at most an hour after the first). One run per routine at a time; a scheduled run while a plan still waits, or missed by
more than a day (the server was down), is recorded as skipped.

## Checks after every run

The run is checked by code, not taken on the assistant's word (lib/runner.js `runRoutine`, `verifyRun`).

1. **One decision per mail.** Every collected mail needs `#ID done:` (with its action lines) or `#ID skip: why`. A mail without one gets one more read-only pass. A mail that is still missing counts as forgotten: nothing is done for it, it goes back to the inbox once, and the run is marked as an error. A "done" without any action line is a problem too.
2. **The result is really there.**
   - Each file the run saved must be a finished save job that exists in the work folder. With Google Drive the code looks the file up; with Alex Link the job's own "done" counts.
   - Each sheet row the run wrote (table `sheet_writes`) is read back. Plain text must match. Numbers, dates and formulas only need to be present, because Google formats them.
3. **Any problem** makes the run an error. The error shows on the routine's page; no message is sent.

The per-mail results are kept in `routine_outcomes` and shown under each run on the routine's page. The check is kept in `routine_runs.verify`.

## The second opinion (Jev)

After the per-mail decisions and BEFORE anything is done, Jev reads each mail the run decided on (lib/jev.js, lib/runner.js `secondOpinion`). Jev is a small decision model, the one the owner calls "Jeff". For each mail it gives the probability that the mail belongs to the routine. Its verdict on the assistant's decision is one of:

- **agree** (≥ 70% for the decision): nothing happens.
- **unsure** or **against** (≥ 80% the other way): the mail goes back to the assistant in the same run (nothing was done yet), with what Jev thinks. He answers per mail:
  - `#ID keep: why`, with the concrete fact in the mail;
  - or his new lines for that mail (they replace its actions).
- **Still apart after his second look, and Jev was sure (against):** a dispute. It waits on the routine's page under "לבירור", with "אלכס צודק" / "ג׳ף צודק" buttons (`POST /api/routines/:id/rule`, owner only). When Jev was only unsure, the assistant's explained decision stands.
- **The owner's ruling** is a precedent in every later prompt of the routine. "ג׳ף צודק" also sends the mail back to the routine with the ruling, and a run starts soon. If the assistant had skipped the mail, it is handled now. If he had filed it, what can be undone is undone.

Without the bridge (`~/.config/mesimot/jev.env`) or with no answer, the verdict is `none` and the run goes on.

## The report (on the page, never sent)

Nothing about routines is sent to the chat. That covers the run errors, the failed checks and the summaries. The page shows everything; the only exception is the plan confirmation card of the "first" and "ask" modes. The tab's badge counts the plans that wait and the open disputes.

The routine's page has a "דוח" section for 7 or 30 days. It shows:

- the mail collected;
- done, skipped (with the main reasons), without a report;
- the failed runs;
- what Jev did: checked, agreed, doubted; the assistant changed or kept; open disputes; the owner's rulings for each side.

These numbers measure how useful the second opinion is in practice.

## Google Sheets

`mesimot sheet create|read|append|update` (MCP `sheet_create`, `sheet_read`, `sheet_write`), Google Drive only, below the work folder. Cells are written as
typed (`USER_ENTERED`). The Google Cloud project of the Drive connection needs the **Google Sheets API** enabled once; until then the calls answer with
`sheets_disabled` and the console link.

## Routes

| Route | Who |
|---|---|
| `GET /api/routines`, `GET /api/routines/:id`, `GET /api/routines/:id/runs` | anyone signed in |
| `POST /api/routines`, `POST /api/routines/:id/status`, `/run`, `/restore`, `DELETE /api/routines/:id` | the owner (his session, the CLI by hand, or the assistant in his chat) |
| `PATCH /api/routines/:id` | the spec; `mode` / `status` only the owner; in a routine run only `state` |
| `POST /api/sheets/create|read|append|update` | read any run; write the owner's chat or a routine run |

Tests: `test/routines.test.js`, the sheets part of `test/drive-google.test.js`.
