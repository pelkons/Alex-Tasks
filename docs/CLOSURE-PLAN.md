# Plan: tasks close themselves (closure detection across threads and people)

Owner's words: "This is the whole point of the program." A task is often closed by a mail in another thread, from another person, or by the owner's own sent mail with a different subject. If the owner has to close tasks by hand, the system adds work instead of removing it.

Today, `lib/context.js gather()` builds the list of "related open tasks" that the assistant MUST decide on. It finds a task only through:
* the same thread;
* a project number in the task text;
* shared participants of linked mails;
* a few keyword search hits (the 7 longest words);
* the newest open tasks of the same project.

Since 2026-11-29 it also matches the person plus a subject word. A real miss: the owner's sent mail with the selected marble models to the contractor's manager did not bring the open task "choose the marble models and send them to him" into the list. Recall is unknown. That is the first thing to fix.

## 1. Measure first (before changing anything)

`scripts/closure-eval.js` reads the LIVE database **read-only**. Make that explicit in the code: a read-only connection, and a documented exception to the live-DB guard through `MESIMOT_ALLOW_LIVE_DB=1`. It never writes.

* **The cases.** Every task the OWNER closed by hand (status change to a done status, the owner as the actor). For each one, find the evidence mail:
  * the newest mail (received or sent) within 10 days BEFORE the closing that is about the task's subject;
  * decide the match with the task title and description, the people and the project, and use a cheap model (haiku) as the judge of "does this mail show that the task is done?";
  * keep the cases where the judge is confident;
  * write them to an untracked file `data/eval/closure-cases.json`. It holds personal data, so it is never committed.
* **Recall@required.** For each case, run `gather()` on the evidence mail exactly as the runner does. Is the task in `required`? Is it in `taskList`, and at which rank?
* **The baseline report:** the number of cases, recall of `required`, recall of `taskList`, and the typical reasons for a miss (other thread, other person, short word, cut by the limit).

## 2. Wider candidate retrieval in `gather()`

For each mail (and chat message and file), score ALL open tasks of the owner, plus those of his team. Each task gets one score from these signals:

* **Meaning:**
  * cosine similarity between the mail (subject plus the first ~1500 characters) and the task (title plus description plus the latest note);
  * use `lib/semantic.js`, the vectors that already exist, and add task vectors if they are missing, kept fresh on change;
  * no external service.
* **People:**
  * any non-owner participant of the mail is the task's requester or assignee, or is mentioned in the task or its notes;
  * for sent mail, the recipients count;
  * aliases of people count.
* **Words:** a subject or body word shared with the task title. Short words count. Generic words and project-name words do not.
* **Project:** the same project, or one named in the mail.
* **Freshness:** recent tasks and tasks with a near due date get a small boost.

The top N by score, with a threshold, become candidates. Those above a strong threshold are REQUIRED decisions. Tune the weights and thresholds on the evaluation set; do not guess them.

The existing strong links stay rank 1 to 2 (same thread, project number).

## 3. A cheap closure check before the main run

For each mail with candidates (at most 15), one small-model call (haiku, a short JSON answer) asks: "Which of these tasks does this mail complete, advance, or make obsolete? For each, quote the sentence that shows it." The answer:

* marks those tasks as REQUIRED for the main run, with the quote, so the main assistant sees the evidence;
* never closes anything by itself. The decision stays with the main run and its gate.

Cost: one cheap call per mail. Record it in usage as its own job (`closure`). The cost gate applies to bulk work, as everywhere.

## 4. The daily sweep: Alex closes by himself (changed 2026-12)

The owner's rule: the system exists to resolve tasks. The sweep no longer asks him to confirm.

* **When:** every day from 16:15 Jerusalem time (in-process minute tick, `closureDailyOnce` in `lib/runner.js`); the 18:30 reconcile timer runs it if the tick missed. One sweep per day (`closure_sweeps`).
* **Scan:** every open task at least half a day old against the mail and the owner's chat since the last sweep (3 to 14 days), with the same scoring; the best four messages per task go to haiku, six tasks per call. A message counts only when it is newer than the request and than the owner's last reopening, and is not the task's own source mail or a mail that closed it before.
* **Decision:** done (הושלם) or obsolete (בוטל) with an exact quote (verified in code), a confidence and a short Hebrew reason. Closed only when the confidence is at least `autoClose` (0.8) and the owner did not touch the task after the message. Each closing: a note "נסגרה (בדיקה יומית): <reason> / ראיה: «quote» — <sender>, <date>", the mail linked as `closed`, a `decisions` row and a `closure_auto` row.
* **Report:** at 16:30, Sunday to Thursday (never in quiet hours or on Shabbat), ONE chat card (and Telegram) lists every task Alex closed by himself since the last report (sweep, mail runs, imports; not closings at the owner's word in the chat or by his approval of a card): "#ID title — reason" and the link. Nothing closed, no card.
* **Undo:** one tap "↩ לפתוח מחדש" per task (web card, Telegram button, the task card, the archive; `POST /api/tasks/:id/reopen`). Reopening a closing of Alex undoes his status event, so his next run reads "THE OWNER UNDID YOUR ACTION" / "THE OWNER REOPENED A TASK YOU CLOSED"; it is also recorded as feedback and in `closure_auto.reopened_at` (Settings shows closed / reopened). The sweep never closes a reopened task again on the same or older evidence.
* **Evaluation:** `scripts/closure-eval.js sweep --points N --step D` replays the sweep (dry) on past days of the snapshot and compares with what really happened.

## 5. Learning from the owner's manual closings

* **Find the missed mail.** When the owner closes a task by hand (web, Telegram or chat), run the evaluation logic for that one task. Find the mail that probably closed it, and store a "missed closure" row: the task, the mail, and why it was missed (not a candidate / candidate but not required / required but decided no_change).
* **Show it.** Settings → "מודלים ועלויות" or a small "איכות" block: misses in the last 30 days, and recall on the evaluation set (re-run weekly).
* **Recurring misses.** Patterns that repeat (a person, a project) can feed the people aliases and the weights later. In this round, only record and show them.

## 6. Acceptance
* Re-run the evaluation after 2, 3 and 4, and report before and after: recall of required, the number of required tasks per mail (the main run's cost), and the sweep's precision on a sample.
* **The target:** at least 85% of the owner's manual closings would have been required decisions; the median number of required tasks per mail stays at or below 10.
* **The real case:** the marble case (the owner's sent mail with the marble models) is in the evaluation and passes.
* **Tests:** the full suite passes, with new tests for the scoring, the closure-check parsing, the sweep's closings, the report, the reopen and the miss recording.

## Rules
* **Public repository:** no real names, mails or projects in code, tests or docs. The evaluation data stays in `data/eval/`, which is untracked.
* **Live database:**
  * Only the evaluation script may read it, read-only.
  * Tests and UI checks use a test instance (a copy of `scripts/testenv.sh` with its own directory and port; stop it by pid file, never `pkill -f`).
  * Never run `git stash` in ~/mesimot. Work in a worktree. Copy `.local` with `cp -r`.
* **Model calls on live data:** the evaluation judge and the closure checks use haiku. Keep the total for the evaluation under about $3 and report the real cost.
* **Git and deploy:** commit as pelkons with the Co-Authored-By line. Deploy through `flock /tmp/mesimot-deploy.lock scripts/deploy.sh <prev>`. No push.
