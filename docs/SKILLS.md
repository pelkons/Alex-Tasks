# Agent Skills: the rarer instructions, loaded only when needed

The assistant's instructions (`agent/AGENTS.template.md`) used to be one long file that every run read in full. Most runs need only part of it:
a plain chat question does not need the rules for meeting protocols, voice messages, mail filters or the daily import. Those parts are now
**skills**: separate files with a name and a "use when ..." description. `agent/AGENTS.md` keeps the core (role, trust, language, creating
tasks, searching, apply, tools, the principle that you operate the system) and a two-line stub in place of each skill that states what must never
be broken (for example: mail leaves only as a draft card that the owner approves; deleting is only ever a confirmation question).

## Code first, the model's choice second

Wherever the runner knows the situation, it does not leave it to the model to remember a skill. It puts the skill's text into the prompt itself,
under `== INSTRUCTIONS FOR THIS RUN ==` at the end of the prompt (`lib/skills.js`, `choose` and `block`; the signals are computed in
`lib/runner.js`, `skillSignals`). The triggers are deliberately narrow: an injected skill is read as "this situation is here", and a skill injected
where it does not apply made the model do extra work (more turns, more gate questions) in the measurement.

| Situation the code sees | Skill injected |
|---|---|
| a protocol in a subject, a body, an attachment, an uploaded file or the chat; a protocol page chat; gate code `protocol` | `meeting-minutes` |
| the owner uploaded a file (chat or project page) | `owner-documents` |
| a processed email has attachments; gate code `attachments` | `email-attachments` |
| a processed email asks the owner something (a question, a request, an approval); an email page chat; the owner asks for an answer; gate code `style` | `reply-drafts` |
| the owner asks to send, write or answer (not "send ME the file"), or whether a mail was sent; a reply to a mail draft card; the last assistant message is a draft card not yet approved; gate code `style` | `outgoing-mail` |
| a processed email mentions a meeting or a time; a calendar day chat; the owner writes about meetings | `calendar` |
| a voice message, or Russian text | `voice-messages` |
| people without a Hebrew name in the prompt; the names job | `names-hebrew` |
| the daily email import | `daily-import` |
| a message from a task card; gate code `task_chat` | `task-chat` |
| the owner replied to a specific message | `replies` |
| the owner writes about filtering mail / priorities / deleting / sending him a file / reminders / the archive | `mail-filters` / `priority-rules` / `recycle-bin` / `send-documents` / `reminders` / `archive` |
| the owner writes about OneDrive, Google Drive, Dropbox or his work folder (save there, list, move, rename, delete) | `drive` |
| the pulse and curator jobs | `scheduled-jobs` |

For everything else (an open question in the chat that a skill's description matches), the skills the model may open itself are written to
`agent/.agents/skills/<name>/SKILL.md`, and `agent/.claude/skills` is a link to that folder. The core tells the model to open the matching skill
BEFORE it acts. Skills that only make sense when the code sees the situation (voice, import, task chat...) are never written as files.

Each run logs `skills injected [...] opened [...]`, and `run_usage.skills` records the same per pass.

## The agent programs

* **Claude Code** reads `agent/.claude/skills`. The adapter adds the `Skill` tool (and its allow rule) for jobs that run `mesimot`, and switches off
  the skills bundled with Claude Code (`disableBundledSkills`, `skillOverrides`), because every listed skill costs tokens on every turn. Jobs without
  commands (closure, triage, audit, style, signature) get no Skill tool: their prompts carry everything.
* **Codex** reads `agent/.agents/skills` by itself and lists the skills with their paths. It opens a skill through its shell; with the switch
  `only` (no shell) it relies on the injected skills.
* **Antigravity** (`lib/agents/antigravity.js`) reads `.agents/skills` as well and already denies writing there. If its skill activation
  is a tool of its own, the adapter's allow list must name it; the workspace stays trusted.

## Rendering and the switch

`lib/agentdoc.js` renders the core and the skills from the same template, with the same installation values and vocabulary (CLI, MCP, tools only),
at install, in the wizard, on update (`mesimot render-agent`) and whenever the runner sees a change. In the template a skill is marked
`<!--SKILL:name-->...<!--/SKILL:name-->` (one block can belong to several skills, `<!--SKILL:a,b-->`) and its stub `<!--STUB-->...<!--/STUB-->`.

The switch: `MESIMOT_SKILLS=off` in the environment (wins), or the setting `agent_skills` = `off` (`PATCH /api/settings`, read on every pass).
Off renders the old single file, byte for byte, removes the generated skill folders and injects nothing. The default is on.
