# Priority rules

The importance of a task made from a mail is not left only to the model's reading. The owner writes rules (Settings, "כללי חשיבות", or in the chat) that
adjust the model's level in CODE. They adjust, they do not replace: the model still sets its own level by meaning. Plan: `docs/PRIORITY-RULES-PLAN.md`.
Code: `lib/priorityrules.js`. Tests: `test/priorityrules.test.js`, UI check `scripts/test-priority-ui.js`.

No rule exists on a new installation. The owner adds his own (or one of four suggested rules, one tap each).

## How a level is reached

The existing priorities are the levels (high, medium, low: the order of the `priorities` list, so renaming them in Settings changes nothing here). There is no new field.

1. **Start:** the model's level.
2. **Shifts:** every matching "raise one level" / "lower one level" rule is applied. They add up; the result stays inside high..low.
3. **Fixed level:** if a "set to X" rule matches, the TOP-most such rule of the owner's ordered list wins over everything above.
4. **The owner's hand wins:** a level the owner sets himself (the web, or the assistant answering him in the chat or Telegram) LOCKS the task: rules never change it again.
   `tasks.priority_locked = 1`; the card has "חזרה לכללים" (owner only), which unlocks and lets the rules decide again from the model's own level.

Every decision is stored in `tasks.priority_reason` (JSON: the model's level, each matching rule with its causes and effect, the final level, the source `new | thread | reeval | unlock`, the date).
The task card shows one line, for example "חשיבות: דחוף, כי: נשלח מהממונה שלך (כלל 1) · אתה רק בעותק (Cc) (כלל 2)", and "פירוט" lists the model's level, every rule and the final level.
A rule that matched but lost to a higher "set" rule is listed as not chosen.

## When the engine runs

| Event | What happens | Where |
|---|---|---|
| A new task with a source mail (`apply` `new_tasks` with `email`, `mesimot task add --email`, the importer: all call `store.createTask`) | start from the level given at creation (default: medium), apply the rules, store the reason | `store.createTask` -> `priorityRules.onNewTask` |
| A later mail linked to an open task (`updated` or `info`) | evaluated from the model's stored level; the level may only RISE; the owner's own mail never raises | `store.linkTaskEmail` -> `onMailLinked` |
| The owner presses "החל על המשימות הפתוחות" | preview ("these N open tasks would change: X up, Y down", with the list and the cause), then confirm. Locked, closed and source-less tasks are skipped. A removed rule sends a task back to the model's level | `reevalPreview` / `reevalApply` |

A task made by the owner (no source mail) is never touched. With no active rule nothing is written at all. A mail that matches no rule leaves no reason.
`apply` drops a `priority` change on a locked task (the other changes still apply and the note says so); `mesimot task update --priority` on a locked task is refused unless the assistant is working on the owner's chat request.
A priority change by the assistant outside a chat run, on an unlocked task, is accepted and the old reason is dropped (it no longer describes the level).

## Conditions (all of a rule's conditions must match)

| Condition | Values | How it is detected |
|---|---|---|
| Sender is | a person, an address, a domain, my bosses, my team, external | the sender is the original sender (`forwarded_from`, else `from_addr`). A person: his addresses in `people`. Bosses: people whose note says "הממונה" or who match `config.bosses`, plus the addresses in the config. Team: people with the role `pm` or matching `config.team`. External: the sender's domain differs from the domain of the owner's `work_email` |
| My place in the mail | in To, only in Cc, the only recipient, Bcc / not listed | the participants with the role `to` / `cc` of the mail's own header (message 0 of `emails.participants`; the `to_addr` text for older mail). Only in Cc = in Cc and not in To. The only recipient = To holds just the owner and Cc is empty. Not listed = in neither (Bcc or a list). When the recipients are unknown the condition never matches |
| The mail addresses me | by name; a question by name | the text the sender wrote (quoted history and forwarded headers cut off). By name: the first line is a short greeting that names the owner, or one of the first three lines begins with his name and a comma. A question: a sentence with `?` that names him, or his name in the greeting and a `?` in the first 700 characters. Names: Hebrew and English names, their first names, and `config.owner.aliases`; a Hebrew prefix letter ("לדנה") is accepted |
| The mail contains | words or phrases, in the subject, the body or both | a case-insensitive substring, any of the listed phrases |
| Project | a project | the task's project (a mail in a preview: its project, else the project of its first task) |
| The thread | the owner has not answered yet / has answered | a mail of the same `thread_key` with `direction = 'sent'`, later than this one |
| Has an attachment | yes / no | the `attachments` list of the mail, or a file stored for the mail |

## Settings and the chat

* Settings, "כללי חשיבות": the ordered list (up/down, switch, edit, delete: deleted rules go to the recycle bin), "כלל חדש" with dropdowns and a live counter ("matches N of the open tasks, M mails of the last 30 days"),
  "החל על המשימות הפתוחות" with the preview, and four suggested rules (bosses: set high; only in Cc: lower one; the only recipient: raise one; addressed by name with a question: raise one), none active until added.
* The list screen: a filter by importance (combinable with the others; a chip) and a lock mark on a task whose level the owner locked. The list is ordered by due date first and, inside the same date, by importance (`store.listTasks`).
* The assistant: `mesimot priority-rule list|add|preview|update|delete` and the tools `priority_rule_*` (see `docs/MCP.md`), only when the owner asks. Adding a rule answers with what it matches. Re-evaluating and unlocking are the owner's alone (the web session).

## API

`GET /api/priority-rules` (rules, starters, level names), `POST /api/priority-rules` (answers with the rule and its preview), `POST /api/priority-rules/preview`, `PATCH` and `DELETE /api/priority-rules/:id`,
`POST /api/priority-rules/reevaluate/preview`, `POST /api/priority-rules/reevaluate` (owner session only), `POST /api/tasks/:id/priority/unlock` (owner session only).
The login or the assistant's token is required; every write is an event (`entity = priority_rule`, with the actor), and every change of a task's level is a task event.
