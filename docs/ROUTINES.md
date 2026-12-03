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
  (the small date field beside the mail rule). When the routine is turned on, every matching mail from that Jerusalem day up to that moment goes to its inbox
  too, so the runs handle it like new mail: one line per mail, the second opinion, the checks; 40 per run, the page shows how many still wait. A later date
  (or none) takes the old mail that still waits back out; mail already handled stays handled. Without a date only mail from the moment it was turned on is
  collected, and a first run does not search for older mail itself.
* **outputs**: one line for the page (where the results go).

## Who decides what

The **owner** chooses the work mode and turns the routine on or off (the buttons on the page; the assistant only when he says so in that chat):

| Mode | What a run does |
|---|---|
| אוטומטי (`auto`) | The work, straight away. |
| אישור ראשון (`first`) | The first run only plans and waits for his "כן, לבצע"; after that run worked the mode becomes `auto`. |
| אישור תמיד (`ask`) | Every run plans and waits. |

A **plan** run is read-only in code: while a run with trigger `routine_plan` is open the server refuses every non-GET call of the assistant except the
read-only POSTs (`drive/list|read|search`, `sheets/read`). Its final answer is lines the code reads (`parsePlan` in `lib/routines.js`):
`SAVE <file id> | <folder from the root> | <name>`, `SHEET <sheet> | <values>`, `TASK <title>`, `ASK <question>`, `#<email id> skip: <why>`.
The code builds the owner's short card from them (`planCard`: folders with counts, sheet rows, skipped mail, questions; no ids, no markdown); the lines
themselves are under "פירוט" on the page. "yes" lets the next tick execute exactly that plan; "no" rejects it. After the executed plan the code checks that
every planned file is in its planned folder (a file the run moved is checked where it is now). A card whose run no longer waits (the routine was deleted)
loses its buttons and says why.

Before the first run, "הפעלה" and "הרץ עכשיו" are refused while the setup chat ends with the assistant's question: the routine waits for his answers.

In a working run (`routine`) the routine is the owner's request: it may save to the work folder and write sheets (`CHAT_TRIGGERS` in `lib/drive.js`).
A save goes to the folder the instructions name, from the root (`drive save --dir "<folder>/<sub>"`; `--project` would put it inside the project's own folder).
It sends NO chat messages: the server refuses `chat send` in a routine run, and the work folder posts no lines for its jobs. It may change only its notes,
never the spec. It never sends mail and never deletes.

## When it runs

Every 30 seconds the runner collects matching mail, then starts what is due, most urgent first: an approved plan, "הרץ עכשיו", the schedule, collected mail
(once nothing new came for 10 minutes, at most an hour after the first). One run per routine at a time; a scheduled run while a plan still waits, or missed by
more than a day (the server was down), is recorded as skipped.

## Checks after every run

The run is checked by code, not taken on the assistant's word (lib/runner.js `runRoutine`, `verifyRun`).

1. **One line per mail.** The final answer ends with one line for every collected mail: `#ID done: what and where` or `#ID skip: why`. A mail without a line gets one more pass in the same run, and that pass is told what the run already did, so nothing is filed twice. A mail that is still missing counts as forgotten. It goes back to the inbox once, so the next run picks it up, and the run is marked as an error.
2. **The result is really there.**
   - Each file the run saved must be a finished save job that exists in the work folder. With Google Drive the code looks the file up; with Alex Link the job's own "done" counts.
   - Each sheet row the run wrote (table `sheet_writes`) is read back. Plain text must match. Numbers, dates and formulas only need to be present, because Google formats them.
   - A "done" with nothing visible (no file, no row, no message, no change) is not believed.
3. **Any problem** makes the run an error. The error shows on the routine's page; no message is sent.

The per-mail results are kept in `routine_outcomes` and shown under each run on the routine's page. The check is kept in `routine_runs.verify`.

## The second opinion (Jev)

After the per-mail report, Jev reads each mail the run decided on (lib/jev.js, lib/runner.js `secondOpinion`). Jev is a small decision model, the one the owner calls "Jeff". For each mail it gives the probability that the mail belongs to the routine. Its verdict on the assistant's decision is one of:

- **agree** (≥ 70% for the decision): nothing happens.
- **unsure** or **against** (≥ 80% the other way): the mail goes back to the assistant in the same run, with what Jev thinks and what the run already did. He answers per mail:
  - `#ID keep: why`, with the concrete fact in the mail;
  - or a new `done` / `skip`, after fixing what he did.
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
