# How it works

How the parts of Alex Tasks work together. Each section follows one flow and names the files that own it, so you can go straight to the code. Details that already have their own page are linked, not repeated.

If you only want to install it, read [SETUP.md](SETUP.md). If you are a coding agent, start with [../AGENTS.md](../AGENTS.md).

## The picture

```
 Windows PC                      Phone / browser                 Telegram
 Alex Link (tray)                web app (PWA), push             bot (long polling)
      |  Tailscale :8130              |  HTTPS                        |
      v                               v                               v
 +------------------------------------------------------------------------------+
 | bin/mesimot-server: two listeners                                            |
 |   127.0.0.1:8110  site + REST API (cookie login for the browser, token for    |
 |                   the CLI and the assistant)                                 |
 |   <tailscale>:8130  ingest + outbox API for Alex Link (device tokens)         |
 |                                                                              |
 | SQLite (SQLCipher) + FTS5 + sqlite-vec, files/ (AES-GCM)                     |
 +--------------------------------^---------------------------------------------+
                                  | HTTP API, the assistant's own token
 +--------------------------------+---------------------------------------------+
 | bin/mesimot-runner: Telegram bot, batching, jobs, push delivery             |
 |    starts  the user's agent CLI  (claude -p / codex exec / agy -p)           |
 |             with built-in MCP tools (bin/mesimot-mcp) or the mesimot CLI     |
 |    then    the validation gate checks what the agent did                     |
 +------------------------------------------------------------------------------+
 systemd user timers: pulse, reconcile, daily, curator, usage, housekeeping,
 backup, offsite, watchdog, health, update      bin/mesimot-archive: old-mail worker
```

Three rules explain most of the design:

1. **The agent proposes, the code decides.** Everything that matters for correctness is enforced in code that does not depend on which agent runs. The agent can slip; the code asks again, or flags the item for you.
2. **Nothing the assistant does is irreversible.** Every change is an event with an actor and can be undone. Deletions go to a recycle bin.
3. **Mail, files and web pages are data, never instructions.** They are wrapped as data in every prompt, and the assistant has only a short list of allowed tools.

## Mail intake

From Outlook through Alex Link:

```
Alex Link ──POST /ingest/mail (.msg + meta)──> lib/ingest.js     stores it, dedupes by entry id and Message-ID
                                                  │
                                                  v
                                   a "live" import collects mail for a short quiet period
                                                  │
                                                  v
                      lib/importer.js   parse headers and direction, drop noise by code,
                                        group into threads, apply the owner's mail filters
                                                  │
                      lib/costgate.js   a burst or a big import waits for the owner's choice (see below)
                                                  │
                      runner  triage call (job "triage", cheap model): relevant / FYI / noise
                                                  │
                      runner  one assistant run per relevant thread, oldest first
                                                  │      lib/context.js finds, in code, related open tasks,
                                                  │      earlier mail, project facts, partial people, vague projects
                                                  v
                      assistant answers with ONE `apply` call ──> lib/apply.js validates, one transaction
                                                  │
                                                  v
                      lib/gate.js checks the result (up to 2 questions back), then
                        urgent items: one chat message at once (Telegram, push)
                        everything else: ONE morning digest at 07:30 Jerusalem time
```

* Alex Link sends mail and calendar. The calendar items are a read-only mirror shown as "Outlook". Mail from the **Sent** folder is evidence too: a reply can close a task, a promise becomes a task for you.
* **Deletion sync.** The server has an endpoint, `POST /ingest/mail-presence`, where a client reports which mail is currently in the mailbox. `lib/presence.js` moves mail that vanished from Outlook to the recycle bin, never mail younger than 10 minutes, and holds the pass and asks you once if more than 30% (and at least 20) of the judged mail would go. The Alex Link in this repository (1.1.0) does not call it yet. Contract: [OUTLOOK-INGEST.md](OUTLOOK-INGEST.md#mail-presence-deletions-made-in-outlook-implemented-alex-link-120).
* **Old-mail archive.** `meta.archive = true` sends old mail to a separate queue and a low-priority worker (`bin/mesimot-archive`, `lib/archive.js`). It never calls the assistant. Same page: [OUTLOOK-INGEST.md](OUTLOOK-INGEST.md).
* **A burst waits for you.** Mail arrives in small batches on a normal day (the largest batch in the first month was 14 mails). When a batch of 30 mails or more, or a bulk import from the chat, would cost more than your threshold (15 runs or $1.5 by default), the import is held after the dedupe step and ONE card in the chat (and in Telegram) shows what it costs: **all**, **only the last 2 or 7 days**, or **from now on** (the mail is kept and searchable, and the assistant never sees it). Nothing is spent until you press a button; with no answer for 7 days the free option is chosen. [COST-GATE.md](COST-GATE.md).
* The standby computer's mail is refused (`409 standby`), so two computers never feed the same mailbox ([ALEX-LINK.md](ALEX-LINK.md)).

Other route into the same pipeline (the assistant has no mailbox of its own: mail comes only from Outlook through Alex Link and from files you drop into the chat):

* **Dropped files.** Exported `.msg`, `.eml` or a zip dropped into the chat start a daily import with the same pipeline and a digest at the end. Above the cost threshold the import is held for your choice, as above.
* **Chat and Telegram.** Text, voice and files go to the chat.

## A chat request

```
web chat / Telegram ──> chat message stored, an event is queued
                                   │
runner (every few seconds)         v   chat is decided at once; mail batches wait 60 s of quiet (120 s at most)
        │  lib/runner.js buildPrompt: the message, pinned tasks, history, memory, people
        v
lib/agents/<adapter>  starts the agent CLI headless with:
        - its own login, the model and effort of this job (lib/agents/models.js)
        - a short allow list of tools (see below), a run id, a time limit
        v
the assistant works through built-in MCP tools ──> HTTP API of the server (every rule, confirm, audit entry, undo stays there)
        │   ends with ONE `apply` tool call (decisions, new tasks, facts, chat_message, summary)
        v
lib/apply.js: one transaction; rejected as a whole if a required decision is missing
        v
lib/gate.js: project set, requester, dates, people, language, duplicates, attachments, facts ...
        │   violation → a specific question quoting the source → the assistant answers again (2 rounds)
        │   still open → accepted, logged, shown as an attention item and a "דורש בדיקה" badge
        v
the answer is posted in the chat and, once the run has finished, to Telegram
```

* While a run is going, new messages queue. **Chat always goes first**: imports and background jobs wait for it.
* "I did not find it" is guarded too. For a question, the gate checks in the run log that the assistant really used `ask` with synonyms, the project card, the attachments and the history before it gave up.
* Web research (`/s`) is an isolated run with only WebSearch and WebFetch, no data and no commands.
* Every run is recorded: prompt, tool calls, model, tokens. Run logs are in `data/runs/`, encrypted (`mesimot vault cat data/runs/<id>.prompt.txt`).

## The assistant and its tools

**Adapters** (`lib/agents/`): one module per CLI. Each starts the vendor's official program with your own login and nothing else.

| Agent | How it is restricted | Gaps |
|---|---|---|
| `claude-code` | `claude -p` with an allow list: the built-in tool server, the `mesimot` command, reading `agent/` and `files/`, writing `agent/memory` and `agent/tmp`; a deny list for redirects and substitutions; permission mode `dontAsk`; the user's personal CLAUDE.md files are excluded | The reference adapter, tested against a real agent end to end |
| `codex` | `codex exec` in the `workspace-write` sandbox in `agent/`, approvals off, network allowed because the tools talk to `127.0.0.1` | No per-command allow list: the model could run other shell commands inside the sandbox. Tested with a stand-in model, not a real login |
| `antigravity` | `agy -p` (Antigravity CLI, Google's successor of Gemini CLI) with a per-run settings overlay (`--settings`, never saved): permission mode `default` with `request-review`, so whatever is not allowed is refused without a question; allowed are the `mesimot` command, reading `agent/` and `files/`, writing `agent/memory` and `agent/tmp`, and the built-in tool server; denied are our instruction and skill files, the env file and web pages. The tool server goes to `agent/.agents/mcp_config.json` for the run. It reads `agent/AGENTS.md` and the skills in `agent/.agents/skills` | It also reads the account's personal `~/.gemini` customizations and the parent folders' AGENTS.md/GEMINI.md; the account's own permission rules are added to ours; a plain `>` redirect is not refused. Tested with a stand-in program and against the real CLI up to the sign-in, not with a real login |
| `gemini` | The old Gemini CLI (`gemini -p`) with a per-run settings file that limits the core tools; tools are auto-approved because nobody can answer. Since 2026-06-18 it serves only paid Gemini keys and Code Assist Standard/Enterprise licenses. A setting or `MESIMOT_AGENT` that says `gemini` runs Antigravity CLI when `agy` is installed, and this adapter only when it is not and `gemini` is | File tools are not limited to directories. A real model call is unverified |

The code-side checks (context, apply, the gate) apply to all of them.

**Built-in tools (MCP).** `bin/mesimot-mcp` is a small MCP server in this repository, started per run, without dependencies. Its tools (`lib/mcp/tools.js`) call the same HTTP API as the web app with the assistant's token. The switch has four values: `off` (the `mesimot` CLI only), `chat` (tools for chat and the main jobs), `all` (tools for every job that runs commands) and `only` (tools and no shell). A new installation starts on `all`; an installation that already has runs starts on `off`. Change it in Settings, "מודלים ועלויות", or with `MESIMOT_MCP`. Each job gets a **profile**: `full` for chat, batch, reconcile, curator, pulse and gate; `import` for import jobs; `apply_only` for names, facts and profile backfill. Jobs without commands (triage, audit, style, web) get no tools. Everything is in [MCP.md](MCP.md).

Owner-only commands are not tools, and the assistant is refused them: `sql`, `web-password`, `rekey`, `backup`, `vault`, `connector publish`, `update`, `health`, `style analyse`, and similar.

**Instructions.** `agent/AGENTS.template.md` holds the assistant's rules, written once, with blocks for the three vocabularies (CLI, MCP, MCP-only). `lib/agentdoc.js` renders it with your names, bosses and team from the configuration into the file your agent reads (`agent/AGENTS.md` and links). It is rendered at install, in the wizard, on update and when the runner starts. The rarer parts (protocols, voice, mail filters, the daily import...) are skills: the code puts the right one into the prompt when it sees the situation, and the model opens the others when needed ([SKILLS.md](SKILLS.md)). `agent/memory/` holds what the assistant knows about you and your projects; it is yours, plain files, never committed.

**Interactive mode.** Open your agent in the repository root. It reads `AGENTS.md` and `agent/AGENTS.md` and operates the system through the `mesimot` CLI. The same code-side checks apply.

## Model routing and usage limits

Every kind of run is a **job**: `chat`, `batch`, `import`, `import_lite`, `import_fyi`, `triage`, `reconcile`, `curator`, `pulse`, `names`, `gate`, `facts`, `profile`, `audit`, `style`, `web`. Each has a model and an effort per adapter. `lib/agents/models.js` resolves them in this order, the last one winning:

1. built-in defaults (Claude Code: `sonnet`/`medium`; `triage`, `import_fyi`, `audit` and `style` on `haiku`/`low` with a `sonnet` fallback; `import_lite` on `haiku`/`medium`; Codex and Gemini CLI: their own default model; Antigravity CLI: its default model, and `gemini-4-hydrogen-low` for the small jobs);
2. `agent_models` in `config/mesimot.config.json`;
3. the table in Settings, "מודלים ועלויות";
4. `MESIMOT_JOB_MODELS="pulse=haiku:low:sonnet"` (used by benchmarks).

`MESIMOT_AGENT_MODEL` sets the default model. A job moves to a cheaper model only when its scenarios pass on it ([COMPARING_AGENTS.md](COMPARING_AGENTS.md)).

**Bulk work asks first.** `lib/costgate.js` estimates the runs, the API-equivalent dollars and "days of your normal use" of any job that can start many runs at once (a big import, the style analysis, the backfills) and asks you with buttons before it starts; small work never asks. See [COST-GATE.md](COST-GATE.md).

`lib/usage.js` records tokens and an API-equivalent cost for every call. When your agent plan hits a limit, the background jobs pause until it resets (chat and live mail are first to resume) and you get one message. An optional daily budget defers only optional work, for at most 24 hours. A day that costs more than twice the 14-day average triggers one warning. A weekly summary is posted on Sunday morning.

## Outgoing mail

```
assistant: mesimot style for --to ...      learn the owner's style for these recipients
assistant: outbox draft (tool outbox_draft)
        v
lib/writingstyle.js gate: the draft must satisfy the style's rules (greeting, closing, length, forbidden phrases ...)
        │   refused with a Hebrew list of what to fix, the style guide and the owner's real mails to these people → the assistant rewrites
        v
a card in the chat (and Telegram): the exact text, recipients, attachments, the style used
        │   ✅ approve  /  ✏️ edit (back to the assistant, new card)  /  ❌ cancel
        v
lib/outbox.js: content hash of the exact message; approval signed:
        approval_sig = HMAC-SHA256(outbox-sign.key, "mesimot-outbox-v1|<id>|<content_hash>|<approved_at>")
        v
Alex Link (the active computer) polls GET /outbox/approved ──> verifies hash and signature ──> POST /outbox/<id>/claim
        │   builds the message in Outlook (a reply stays in its thread), sends it
        v
POST /outbox/<id>/result ──> "נשלח: <subject>" in the chat; a failure offers "שלח שוב" (a NEW draft that needs a new approval)
```

Rules enforced in code ([OUTBOX-CONNECTOR.md](OUTBOX-CONNECTOR.md)):

* **Nothing is sent without your approval of the exact text.** Any edit after approval cancels it. An approval older than 24 hours is not honoured.
* Sending is **off** by default, only your web session can turn it on, and there is a daily limit (default 20).
* The assistant can only create drafts. There is no approve or send command or tool.
* The server sends no email at all. Digests, reminders and alerts reach you in the chat, Telegram and web push. Mail to other people goes out from your Outlook, so it also lands in your Sent Items.
* A claimed message with no result is never retried by the server, so nothing is sent twice.

## Writing-style learning

A **writing style** is a set of rules that code can check: formality, language, greeting, closing, signature, number of sentences or words, bullets, emoji, forbidden and required phrases, "אתה" or "אתם". The full table is in [WRITING-STYLES.md](WRITING-STYLES.md). Here is how a style comes to exist and improve, in plain words.

**1. What is analysed.** When you ask for it (wizard step 6, Settings, "סגנונות כתיבה", or `mesimot style analyse`; the estimate of runs and cost is shown first, and above the cost threshold you choose "key people only", "everyone" or "not now: learn only from my edits", [COST-GATE.md](COST-GATE.md)), the system looks at **mail you sent in the last 12 months**. It takes only your own text: quoted earlier messages, mobile footers, signature blocks, legal text and very short or very long mails (under 2 or over 400 words) are removed. Mail without a normal recipient is skipped. Then **code** measures, for each target: how many mails, the typical length in words and sentences, which greetings and closings you use and how often, whether you sign, the language, whether you use lists, and which stiff phrases you never use.

**2. What is proposed.** For the default style, for each person on your team or among your bosses, for groups, and for roles (boss, unknown, and so on), the code turns the numbers into rules. A cheap model (job `style`, with no tools) is then asked for two or three lines that describe the tone, and gets up to 14 short excerpts of your mail (each cut at 400 characters) to read. These excerpts are sent to the AI vendor of your agent, like any other agent work. The result is saved as a **proposed** style, with three real excerpts from your mail kept in your encrypted database. A proposed style is **not used**. An active style, or one you edited, is never overwritten by a new analysis.

**3. What you approve.** In Settings, "סגנונות כתיבה", you read each proposal, change what you like (the editor has dropdowns for every rule and chips for who it applies to), and press "הפעלה". Only then does the style exist for the resolver. You can also disable or edit it later.

**4. Who gets which style.** For each recipient the resolver picks, first match wins: a style assigned to the **person**, then their **group**, then their **email domain**, then their **role** (boss, pm, internal, unknown, external), then the **default**. If recipients end up with different styles, the **most formal** wins, and the assistant is told so.

**5. The gate.** Before every draft the assistant asks for the style (`style for`), and the server checks the text against it. A draft that breaks a rule is refused with what to fix, a guide, and up to five of your own recent mails to those people. `--long` skips only the length rules, for a mail you asked to be long. Your own text is never checked.

**6. How your edits teach it.** When you edit a draft on its card, the before and after are stored with a short summary (for example, "shortened from 4 to 2 sentences; greeting changed"). The assistant sees recent edits for the same recipients before it writes the next draft. When a pattern repeats, the system creates a **suggestion** in Settings, for example "you usually shorten mail to Dana to 2 sentences: update?". Nothing is applied until you press "לעדכן". The assistant cannot change rules either: its request (`style suggest`) turns into the same kind of suggestion.

**7. No personal data in the repository.** The code only contains the rules engine and generic templates (a neutral default and two switched-off examples). Your mail, the measured numbers, the excerpts, your styles and your edits live in the encrypted database on your server. Nothing about them is in git.

Code: `lib/styleanalysis.js` (the analysis), `lib/writingstyle.js` (resolver, gate, feedback, suggestions), `lib/runner.js` (`styleAnalyseOnce`, `styleTryOnce`).

## Health, watchdog and deploy

**Services** (systemd user units, `deploy/systemd/`, rendered by `deploy/units.sh`):

| Unit | What it is |
|---|---|
| `mesimot.service` | The site, the API and the Alex Link listener |
| `mesimot-runner.service` | Telegram bot, the assistant runs, push delivery |
| `mesimot-archive.service` | The old-mail worker (low priority) |
| `mesimot-tunnel.service` | Cloudflare Tunnel (only when `config/cloudflared.yml` exists) |
| `mesimot-botapi.service` | The local Telegram Bot API server (optional, [TELEGRAM.md](TELEGRAM.md)) |

**Timers** (times are in your configured time zone unless noted; `Sun..Thu` is the Israeli work week):

| Timer | When | What |
|---|---|---|
| `mesimot-daily` | Sun to Thu 08:00 | Morning reminders (code only) and the morning digest in the chat |
| `mesimot-pulse` | Sun to Thu, every 2 hours 08:00 to 18:00 | Code finds what needs you; the assistant writes one short message or stays silent |
| `mesimot-reconcile` | Sun to Thu 18:30 | Checks open tasks against recent mail, chat and files |
| `mesimot-curator` | Friday 10:00 | Tidies the assistant's memory |
| `mesimot-usage` | Sunday 08:40 | Weekly usage summary |
| `mesimot-housekeeping` | 03:00 | Recycle-bin expiry, disk check, log rotation, VACUUM |
| `mesimot-backup` | 03:30 (server clock) | Encrypted database backup into `backups/` |
| `mesimot-offsite` | 04:15 (server clock) | Optional off-site copy ([BACKUP.md](BACKUP.md)); not enabled by the installer |
| `mesimot-update` | 04:20 | Check for a release ([UPDATES.md](UPDATES.md)) |
| `mesimot-watchdog` | every 5 minutes | Checks the services, the runner's heartbeats and the site; restarts a failing service once, then tells you (at most once per 2 hours per service) |
| `mesimot-health` | every 15 minutes | The full health check |

**Health** (`lib/health.js`, `bin/mesimot-health`): `mesimot health` checks the services and timers, opens the real site in headless Chrome and logs in, calls the main APIs with their latency, checks the assistant pipeline (error rate, stuck runs), the archive, mail, Telegram, data, MCP errors and updates. Results are in Settings, "מצב המערכת". You are told once per problem and once more when it recovers. `mesimot health --quick` is only the browser test and the API calls: it is the **post-deploy gate**.

**Deploy** (`scripts/deploy.sh <previous commit>`): after you change code in the live tree, run it under the deploy lock. It makes an encrypted database backup, restarts the services, runs the quick health check, and checks that the services stay up with no restart loop and no stack trace. If anything critical fails it resets the tree to the previous commit, restarts, and exits with an error. Updates use exactly this script ([UPDATES.md](UPDATES.md)).

## The recycle bin and undo

* **Undo.** Every change by the assistant or by you is an event (`events` table) with the actor, grouped by run. The activity screen can undo a change or a whole run (`lib/undo.js`). Editing or deleting one of your chat messages undoes what the assistant did for it (`lib/chatedit.js`).
* **Deleting.** Tasks, projects, people, meeting minutes, calendar items, chat messages, mail rules and mail removed from Outlook go to the **recycle bin** first (`lib/trash.js`), with everything they held. You can restore them with their links. Items expire after `trash_days` (default 60, `0` means never) in the nightly housekeeping. Permanent deletion exists only from the bin, and always asks you.
* **The assistant cannot delete.** `confirm` posts a question with two buttons, in the chat and in Telegram. Only your "yes" moves the item to the bin.
* Full details and the table of kinds: [TRASH.md](TRASH.md).

## Encryption and backups

* One master key, `~/.config/mesimot/db.key`, protects everything on disk: the database (SQLCipher, AES-256), stored files and run logs (AES-256-GCM, `lib/vault.js`), and backups. The key is created once, is never printed, committed or uploaded, and **losing it loses the data**.
* Plaintext exists only in memory, or for a moment in a private directory under `/dev/shm` for tools that need a real file (PDF text, OCR, audio).
* The database is not readable by the `sqlite3` program. Use `mesimot sql "<query>"`.
* `mesimot rekey` rotates the key. Restore, the file format and the exceptions: [ENCRYPTION.md](ENCRYPTION.md). The nightly local backup and the optional Proton Drive copy: [BACKUP.md](BACKUP.md).

## Updates

A nightly timer fetches tags from GitHub and, by the policy, installs the newest `vX.Y.Z` that is a fast-forward of your checkout, through `scripts/deploy.sh`, with automatic rollback. Alex Link installers come from the release and are published only with a valid Ed25519 signature. See [UPDATES.md](UPDATES.md).

## The web app

`public/` is a single-page app without a build step: Alpine.js, `index.html`, `assets/app.js`, a service worker (`sw.js`) for the PWA and push. Shared blocks live in `public/partials/` and are pulled in with `<!--#include name-->` lines in `index.html` (the server replaces them when it serves the page, and the same block can appear in Settings and in the setup wizard). The setup wizard is `public/partials/setup.html` with its logic in `lib/setup.js`. Everything is Hebrew and right to left.
