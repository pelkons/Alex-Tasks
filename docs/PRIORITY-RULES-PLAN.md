# Plan: priority rules (the owner's own algorithms for task importance)

Owner's request: the importance of a task made from a mail is not left only to the model's reading. The owner defines rules in code that he can change in Settings. They adjust the model's level, they do not replace the system, and he can filter tasks by importance.

## Levels and how a level is reached

The existing three priorities are used: דחוף (high), רגיל (medium), נמוך (low). There is no new field.

For a task made from a mail (or updated by a new mail in its thread), the final level is computed in code:

1. **Start:** the model's level, as today.
2. **Shifts:** every matching rule with "raise one level" or "lower one level" is applied. The shifts add up, and the result is clamped to high..low.
3. **Fixed level:** if any rule with "set to X" matches, the TOP-most such rule in the owner's ordered list wins over everything above.
4. **The owner's hand wins:** if the owner changed the task's priority himself (web, chat or Telegram), rules never change it again. The task is locked. There is a "unlock / back to rules" action on the card.

Every decision is stored with its reason: `tasks.priority_reason` holds JSON with the model's level, each rule that matched and what it did, and the final level. The task card shows one short Hebrew line, for example "חשיבות: דחוף, כי: נשלח מאמיר (כלל 1) · אתה בשדה אל (כלל 3)", with a tap to see the full list.

## Rules

A rule has a name, is enabled or not, has one or more conditions (all must match, AND), and has one action (set high / set medium / set low / raise one / lower one). Rules are an ordered list.

**Conditions**, each a dropdown in the UI with a value picker:

| Condition | Values |
|---|---|
| Sender is | a person from the people list (any of his addresses), an address, a domain, "my bosses" (`config.bosses`), "my team" (`config.team`), "external" (not the owner's work domain) |
| My place in the mail | in To · only in Cc · the only recipient · Bcc / not listed |
| The mail addresses me | the greeting or the first lines name the owner (Hebrew or English name, aliases); a question addressed to him by name |
| The mail contains | words or phrases in the subject or body |
| Project | the task's project |
| The thread | the owner has not answered yet / the owner already answered in this thread |
| Has an attachment | yes / no |

Where data already exists, use it (participants with to/cc roles in `emails.participants`, the owner's addresses in the config, `people` with emails and roles, threads). Where a condition needs new data, add it in code with a test.

The engine lives in `lib/priorityrules.js` and is a pure function: `evaluate(task, mail, rules, ctx) -> { level, reason }`. It is called:

* **New task from a mail:** in the `apply` path (new_tasks with a source mail) after the model's priority is set. This covers the CLI, the MCP tools and the importer.
* **A later mail in the thread of an open task:** the level may only RISE automatically (never drop on its own). A drop needs the owner.
* **Re-evaluating all open tasks:** owner-only, with a preview: "these 23 open tasks would change: 9 up, 14 down", with the list, then confirm. This is how a new rule reaches existing tasks.

## Settings, "כללי חשיבות"

A new section in the settings categories, following the pattern of the others (mail filters are the closest existing example):

* the ordered rule list with drag or up/down, enable switches and edit/delete (deleted rules go to the recycle bin like filters);
* "כלל חדש": dropdowns for the conditions and the action, plus a live counter "matches N of the open tasks / M mails of the last 30 days";
* "החל על המשימות הפתוחות" with the preview above;
* suggested starter rules the owner can add with one tap, but NONE active by default:
  * mail from my bosses: set high;
  * I am only in Cc: lower one;
  * the only recipient: raise one;
  * mail addresses me by name with a question: raise one.

Hebrew, short, phone (360, 412) and desktop, light and dark.

## The task list

* **Filter:** a filter chip by importance (high / medium / low), combinable with the existing filters.
* **Sorting:** inside the same due-date ordering, higher importance first (check the current ordering in `store.listTasks`, and keep the due-date logic).
* **Lock mark:** a small mark on a task whose level the owner locked.

## The assistant

* **Tools:** `priority_rule_list/add/update/delete/preview` (MCP and CLI `mesimot priority-rule ...`). The assistant uses them only when the owner asks in the chat ("תמיד תעדיף מיילים מאמיר"). Adding or changing a rule from the chat creates it and replies with what it matches. The owner sees it in Settings.
* **Instructions:** one section in `agent/AGENTS.template.md`:
  * the model still sets its own level by meaning;
  * the code applies the owner's rules afterwards;
  * the assistant never fights a locked level, and never changes a priority the owner set.

## Tests
* **Engine:** every condition, AND inside a rule, the order of the "set" rules, the sum and clamp of shifts, the owner lock, and rise-only on a later mail.
* **Apply path:** a mail from a boss in To creates a high task; Cc-only lowers it; the reason is stored.
* **Re-evaluation:** the preview counts and the apply.
* **Access:** the API is owner-only for writes from the web and the assistant token only through the tools, and both are audited.
* **UI:** Playwright for the Settings section, the card reason line and the list filter, on a TEST instance only (see the rules below).
* **Full suite:** must pass.

## Rules for the implementer
* **Public repository:** no real names, addresses or domains. Use `.example`.
* **Never touch the live database from tests or scripts.** The code refuses it now. Use your own test instance: a copy of `scripts/testenv.sh` with its own directory and a free port, stopped by pid file, never with `pkill -f`. Never use `git stash` in ~/mesimot.
* **Git:**
  * Work in a git worktree. Copy `.local` with `cp -r` and never touch `~/mesimot/.local`.
  * Commit as pelkons with the Co-Authored-By line.
  * Do not push to GitHub. GitHub gets commits only with a release the owner approves.
* **Deploy:** through `flock /tmp/mesimot-deploy.lock scripts/deploy.sh <prev>`. After the deploy, NO rule is active on the live system. The owner creates his own.
