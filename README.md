# Alex Tasks

A Hebrew task board that your own coding assistant runs for you.

Your Outlook mail arrives through Alex Link; you also write or speak in a chat (on the site or in Telegram), and an assistant named **Alex** (the name is yours to change) turns it into tasks, projects, people and calendar items. It links mail threads to the tasks they continue, keeps a card of dated facts per project, drafts replies in your own writing style, and reminds you of what matters. The web app is a window onto the data. The work is done by an AI coding agent that you already have.

> The interface and the assistant's replies are **Hebrew** (right to left). The code, the command line and these docs are English. A Hebrew version of this page: [README.he.md](README.he.md).

**Name.** The product is called *Alex Tasks*. The code, the npm package, the command line tool and the systemd units keep the older name `mesimot` ("tasks" in Hebrew). Both names mean the same thing.

**It is a toolkit, not an AI service.** The repository contains no model, no API keys and no vendor credentials. When the assistant has work to do, the server starts the official command line program of a coding agent that **you** installed and logged in to (Claude Code, Codex CLI or Antigravity CLI, which replaced Gemini CLI), without a screen, as you would from a terminal.

> Each person must run the system with their own agent account and follow that vendor's terms of use. The code never reads, proxies or shares an agent's login, and never calls a vendor's private endpoints.

## How the parts fit

```
 Windows PC with Outlook                              Your phone / browser
 +----------------------+                             +-----------------------+
 | Alex Link (tray app) |                             | Web app (PWA), push   |
 +----------+-----------+                             +----------+------------+
            | mail, calendar, approved sends                      |
            | (Tailscale only, port 8130)                         | HTTPS (tunnel / Tailscale)
            v                                                     v
 +---------------------------------------------------------------------------------+
 | Your server (Linux, systemd user units)                                         |
 |                                                                                 |
 |  site + API (Fastify, 127.0.0.1:8110)   <->   encrypted SQLite database + files |
 |  runner: Telegram bot, timers, jobs                                       |
 |        |                                                                        |
 |        v                                                                        |
 |  the assistant = your own Claude Code / Codex / Antigravity CLI                 |
 |        uses built-in tools (MCP) that call the server's API                     |
 |        every answer passes the validation gate in code                          |
 +----------------------------------+----------------------------------------------+
                                    |
                                    v
                             Telegram bot (your chat only)
```

The assistant never touches the database directly. It calls the same API as the web app, so every rule, confirmation, log entry and undo lives in the server. How each flow works: [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).

## What it does

* **Tasks** with project, requester, assignee, due date, status and notes. Every change by the assistant is logged and can be undone.
* **Mail from Outlook** through *Alex Link*, a small Windows program: new mail and calendar changes arrive within minutes; one morning digest, and an immediate message only for urgent items.
* **Old mail archive**: the server can take tens of thousands of old messages and make them searchable without any assistant calls. It is a server feature with its own upload contract ([docs/OUTLOOK-INGEST.md](docs/OUTLOOK-INGEST.md)); the Alex Link in this repository does not upload it.
* **Bulk work asks first**: a burst of mail, a big import, the style analysis and the backfills show you their estimate (runs, API-equivalent dollars, days of your normal use) with buttons before the assistant starts: everything, only the recent part, or from now on (free, searchable). Small work never asks. See [docs/COST-GATE.md](docs/COST-GATE.md).
* **Mail from files**: drag a day of exported `.msg` / `.eml` files (or a zip of them) into the chat. The assistant has no mailbox of its own: mail comes only from your Outlook through Alex Link and from files you drop into the chat.
* **Project card**: dated facts and a short status per project, with the source of each.
* **Questions answered from your own data** (`mesimot ask`): keyword and semantic search, answers with file and page.
* **Outgoing mail in your style**: Alex prepares a draft, a code check enforces your writing style, you approve the exact text with a button, Alex Link sends it from Outlook. Nothing is sent without that approval. Alex learns your style from the mail you sent and from your edits, and nothing it learns is used until you approve it.
* **Telegram bot**: text, voice and files; buttons for approvals. See [docs/TELEGRAM.md](docs/TELEGRAM.md).
* **Phone app (PWA)** with push notifications; meeting minutes; a calendar feed you can subscribe to from Outlook; web research with `/s`.
* **Recycle bin and undo**: everything you delete can be restored for 60 days by default.
* **Encryption at rest**, a nightly local backup, and an optional encrypted off-site backup.
* **Updates** from GitHub releases with a health check and automatic rollback. See [docs/UPDATES.md](docs/UPDATES.md).

## Get started in three stages

**Stage 1. Server (terminal).** You need a Linux server with systemd, and a coding agent CLI installed and logged in.

```bash
git clone https://github.com/pelkons/Alex-Tasks.git mesimot && cd mesimot
deploy/install.sh
node bin/mesimot web-password --generate     # prints where the password file is
cat ~/.config/mesimot/web-password.txt       # your site password
```

The installer asks a few questions, installs the Node and Python parts, writes your configuration and starts the services. It installs no agent for you: it shows which of the three it finds and where the official install instructions are. After logging in to your agent, check it with `deploy/check-agent.sh claude-code` (or `codex`, `antigravity`).

For a site address, use a Cloudflare Tunnel, Tailscale, or only `http://127.0.0.1:8110` on the server itself. Full steps, requirements and choices: [docs/SETUP.md](docs/SETUP.md).

**Stage 2. The setup wizard (browser).** Open the site and log in. A new installation opens the wizard by itself, with nine steps: about you, the agent, incoming mail, Telegram and notifications, sending mail, your writing style, projects, backup and updates, and a summary. Each step shows its real state, checked by the server. You can skip any step and come back from Settings.

**Stage 3. Alex Link (Windows, optional but recommended).** On the PC where Outlook runs, install Alex Link, paste the one-line connection code from Settings, and mail starts to flow. Both the server and the PC need [Tailscale](https://tailscale.com). See [docs/ALEX-LINK.md](docs/ALEX-LINK.md).

## Guides

| I want to | Read |
|---|---|
| Install everything step by step | [docs/SETUP.md](docs/SETUP.md) |
| Understand how the parts work together | [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md) |
| Use or install the Windows program | [docs/ALEX-LINK.md](docs/ALEX-LINK.md) |
| Set up Telegram | [docs/TELEGRAM.md](docs/TELEGRAM.md) |
| Update, or publish a release | [docs/UPDATES.md](docs/UPDATES.md) |
| Control what bulk work may cost | [docs/COST-GATE.md](docs/COST-GATE.md) |
| See every document | [docs/README.md](docs/README.md) |

## Updates in two lines

Every night at 04:20 the server looks for a newer release on GitHub. By default (`auto`) it installs it, runs the health check, and goes back to the old version by itself if the check fails. In Settings, "עדכונים", you can change this to "notify only" or "off".

## Security and privacy

* The agent runs without a screen, with a short list of allowed tools. Mail, attachments and web pages are treated as **data, not instructions**.
* Correctness is enforced **in code**, not only by instructions to the agent (context requirements, one-transaction apply, the validation gate). See [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md).
* The server sends no email at all. Mail goes out only through Alex Link from your Outlook, after you approve the exact text. Alerts and reminders reach you in the chat, Telegram and web push.
* Everything stored on disk is encrypted: the database, files, run logs and backups. One key file protects it, and **losing that key means losing the data**. See [docs/ENCRYPTION.md](docs/ENCRYPTION.md).
* Secrets live only in `~/.config/mesimot/` (mode 600), never in the repository. The site needs a login. The Alex Link listener accepts only Tailscale addresses.
* Your mail, files and chat text are sent to the AI vendor of the agent you chose, as with any use of that agent. Read that vendor's terms.
* No personal data of anyone is in this repository. Your configuration, the assistant's memory, the database and your files are untracked.

## Limits

* One owner and one server (a single SQLite database).
* The interface is Hebrew only. The assistant's instructions are written for a construction project manager and can be changed in `agent/AGENTS.template.md`.
* Some schedules assume Israel: the work week is Sunday to Thursday, and quiet hours, Shabbat and the 07:30 morning digest use Jerusalem time.
* Claude Code is the adapter tested against a real agent end to end. Codex and Antigravity CLI are covered by tests with stand-in programs and have fewer restrictions (see [docs/MCP.md](docs/MCP.md) and the table in [docs/HOW-IT-WORKS.md](docs/HOW-IT-WORKS.md)).
* Alex Link needs Windows with classic Outlook, and Tailscale on both sides.
* The health check that guards every deploy and update opens the site in headless Chrome or Chromium (found automatically, or set `MESIMOT_CHROME`). Without a browser that check is only a warning. See [docs/SETUP.md](docs/SETUP.md).
* Voice and semantic search download models of a few GB on first use.
* Cost depends on your agent plan. The system records tokens and an API-equivalent cost estimate and backs off at a usage limit.

## For developers and coding agents

Open the repository in your coding agent and start with [AGENTS.md](AGENTS.md): the map of the code, the flows, how to test and how to deploy.

```bash
npm test                         # unit tests, no agent needed
npm run scenarios -- --agent=claude-code   # real-agent suite on a throw-away database
scripts/testenv.sh start         # a test instance on port 8111
```

## License

MIT. See [LICENSE](LICENSE).
