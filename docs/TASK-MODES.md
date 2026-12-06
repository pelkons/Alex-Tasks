# Task modes and the "הצעות" screen

The owner chooses how much the assistant may do with tasks on its own (Settings → מצב עבודה). Code: `lib/approvals.js`.

| Mode | New tasks | Updates of existing tasks | Closures |
|------|-----------|---------------------------|----------|
| `auto` (default for a new installation) | created at once | applied at once | applied at once |
| `semi` | card on "הצעות" | card on "הצעות" | card on "הצעות" |
| `manual` | kept hidden | kept hidden | card on "הצעות" |

- The gate is in code, not in the instructions. `approvals.divert(actor, kind, …)` is called by `lib/apply.js` (the decisions and
  `new_tasks` of a run), by `POST /api/tasks` and `PATCH /api/tasks/:id` (CLI and MCP), and by the closure sweep (`closure.closeOne`).
  When it returns a card, the write is not made: the API answers `202 {pending_approval, approval_id}`, and `apply` lists the card ids
  in `proposed`. The decision row is still recorded (`decisions.approval_id`), so the run's completeness check is unchanged.
- Never held: the owner's own writes, and the assistant's writes during a chat run (the owner asked for it).
- In manual mode the assistant still reads and decides everything. Its new tasks and updates are stored with status `hidden`, so a
  switch back is instant. When the owner leaves manual mode he picks what surfaces: since a date, the last week, the last 24 hours,
  or none (`PATCH /api/settings {task_mode, surface: since|week|day|new, since}`); the rest are filed as `expired`.
- One card per request: a later mail about the same request (same thread or the same wording) updates the open card and adds its mail.
  One open card per task and kind for updates and closures.
- Update proposals from mail: in `semi`/`manual` a mail that brings news for an open task becomes an update card (decision `advance`
  or `update` with a `note`). The card shows the mail and an editable text of what will be added to the task's history
  (`PATCH /api/approvals/:id {text}`); approving adds that text as a note and links the mail. The assistant's notes outside a chat
  run (`POST /api/notes`, `POST /api/tasks/:id/notes`) are held the same way.
- Approving: a new task is created with the card's fields (the owner's priority is locked); "צרף" merges the card into a similar open
  task (its mails are linked, the wording becomes a note); updates and closures are applied as the owner's act.
- "בוצע" (new-task and update cards): the owner says it is already done: the card is approved and the task closed at once
  (`POST /api/approvals/:id/done`, owner only).
- Rejecting teaches: a later new-task proposal from the same sender that looks like a rejected one (same thread, or title word overlap
  ≥ 0.5) is filed as rejected at once, with the reason. A rejected closure is not proposed again on the same evidence. Restoring a card
  forgets the rule.
- "נסח מחדש" (a field with a mic in the card) queues a request; the runner asks the model (job `rephrase`) and writes the new title and
  description back into the card.
- "צור משימה מהמייל" opens a form pre-filled from the assistant's card for that mail (open, hidden or rejected), or from the mail itself.

API: `GET /api/approvals?status=open|rejected|done|hidden`, `GET /api/approvals/counts`, `GET|PATCH /api/approvals/:id`,
`POST /api/approvals/:id/approve|reject|restore|rephrase`, `GET /api/emails/:id/task-form`, `POST /api/tasks/form`.
Only the owner's session may decide.
