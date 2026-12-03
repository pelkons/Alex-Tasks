# Documentation index

Start with the [README](../README.md) in the root. A coding agent should start with [AGENTS.md](../AGENTS.md).

## Install and use

| Document | What it is |
|---|---|
| [SETUP.md](SETUP.md) | The full install guide: requirements, `deploy/install.sh`, site address, the setup wizard step by step, Alex Link, Telegram, push, mail, backups, troubleshooting. |
| [ALEX-LINK.md](ALEX-LINK.md) | The guide for the Windows program that connects Outlook: install, pairing, active and standby computers, files, signed updates. |
| [TELEGRAM.md](TELEGRAM.md) | The bot: binding, what is sent, approvals with buttons, the local Bot API server for big files. |
| [UPDATES.md](UPDATES.md) | How updates arrive (states, policies, rollback) and how a maintainer publishes a release. |
| [PUSH.md](PUSH.md) | Web push notifications on the phone. |
| [BACKUP.md](BACKUP.md) | The optional nightly encrypted off-site backup to Proton Drive. |
| [ENCRYPTION.md](ENCRYPTION.md) | What is encrypted, the key, restore on a new server, key rotation. |
| [ROUTINES.md](ROUTINES.md) | Routines ("שגרות"): standing jobs set up in a chat, on a schedule or on new mail; Google Sheets. |
| [TRASH.md](TRASH.md) | The recycle bin: what goes there and how it is restored. |
| [WRITING-STYLES.md](WRITING-STYLES.md) | The rules of a writing style, the resolver and the gate. |
| [PRIORITY-RULES.md](PRIORITY-RULES.md) | The owner's rules for how important a task made from a mail is: the levels, the conditions and how each is detected, the lock, the re-evaluation. |
| [COST-GATE.md](COST-GATE.md) | The choice you make before bulk work spends your limits: the estimate, the thresholds, the card, what each choice does, and the list of every path that can start many runs. |

## How it works

| Document | What it is |
|---|---|
| [HOW-IT-WORKS.md](HOW-IT-WORKS.md) | Every main flow in sequence, with the files that own it. |
| [ARCHITECTURE.md](ARCHITECTURE.md) | Components, pipelines, data model and the security model. |
| [MCP.md](MCP.md) | The built-in tools of the assistant: switch, profiles, every tool, how to add one. |
| [SKILLS.md](SKILLS.md) | Agent Skills: the rarer instructions as skills, which ones the code injects, the switch. |
| [CONNECTOR-APP.md](CONNECTOR-APP.md) | Technical spec of Alex Link and its pairing and roles. |
| [OUTLOOK-INGEST.md](OUTLOOK-INGEST.md) | The ingest API for mail and calendar, the archive mode, the mail presence check and the work folder jobs through Alex Link. |
| [GOOGLE-DRIVE.md](GOOGLE-DRIVE.md) | The work folder on Google Drive, done by the server: the Google Cloud setup, the connection in Settings, the root folder guard, read and search. |
| [OUTBOX-CONNECTOR.md](OUTBOX-CONNECTOR.md) | The contract for sending approved mail: signature, hash, claim, result. |
| [COMPARING_AGENTS.md](COMPARING_AGENTS.md) | How to compare Claude Code, Codex and Antigravity CLI with the scenario suite. |

## Plans, history and measurements

| Document | What it is |
|---|---|
| [ONBOARDING-PLAN.md](ONBOARDING-PLAN.md) | The plan for updates, the setup wizard and these docs. |
| [SIGNATURES.md](SIGNATURES.md) | Phones, job title and company of a contact, read from the signature of their mail: what is read, the update rules (the owner's fields are never overwritten), live and backfill. |
| [COST-GATE-PLAN.md](COST-GATE-PLAN.md) | The plan of the cost gate (built: see [COST-GATE.md](COST-GATE.md)). |
| [PRIORITY-RULES-PLAN.md](PRIORITY-RULES-PLAN.md) | The plan of the priority rules (built: see [PRIORITY-RULES.md](PRIORITY-RULES.md)). |
| [MCP-PLAN.md](MCP-PLAN.md) | The plan and the reasons behind the built-in tools. |
| [ROADMAP.md](ROADMAP.md) | What is done and what is only an idea. |
| [BENCHMARK-JEV.md](BENCHMARK-JEV.md) | A benchmark of a small local model against the cheap hosted model on mail triage questions. |
