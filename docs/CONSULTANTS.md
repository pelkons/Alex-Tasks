# The consultants list ("רשימת יועצים")

One table per project that the owner and the assistant keep together (owner's request, 2026-12-06). Code: `lib/consultants.js`; page: `/projects/:id/consultants`
(the button "רשימת יועצים" in the project's header shows the number of rows).

Columns: תחום, שם, חברה, טלפון, מייל, הערות. On the page every cell is edited in place (Enter saves and moves to the next cell, Esc cancels); "+ שורה" adds
a row; × deletes one. The phone and the mail have a call / mail link.

Rules, all in code:

| Rule | How |
|---|---|
| A cell the owner wrote is his | `owner_fields`: the assistant's change of that cell is skipped and reported back (`kept_owner`) |
| No duplicates from the mail | the assistant's `add` of someone the list has (same email, same name, or same field and company) fills that row's empty cells |
| Only the owner deletes | his page, or his word in the chat (`ownerEdit`); otherwise 400 |
| Every name is a person | the row is linked to the people list (by email, then by the one person with that name, else a new contact) and fills his empty company, role, phones, emails |
| "Who is the <role>?" | `project people` (lib/projectpeople.js) answers from the list first (`source: consultants:<id>`) |
| A log only | the edits are events of entity `consultant`, marked processed: no run is woken by them |

The assistant: `mesimot consultants list|add|set|delete` (MCP tool `consultants`), with `--source email:<id>` when the row comes from a mail. Its instructions
(agent/AGENTS.template.md, 3b) tell it to add or complete a row whenever an item shows who a project's consultant is.

API: `GET|POST /api/projects/:id/consultants`, `PATCH|DELETE /api/consultants/:id`. A project merge moves the rows; a person merge re-points them.
