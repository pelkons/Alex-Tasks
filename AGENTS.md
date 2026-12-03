# Alex Tasks (package and CLI name: mesimot)

> [!CAUTION]
> **THE FIRST RULE OF THIS PROJECT: CODE FIRST, THE AI ONLY WHERE CODE CANNOT DO IT.**
> Everything that can be done by a script is done by a script: written in the code, deterministic, tested. The work goes to the assistant (Alex) only where
> code is impossible or the job really needs an AI (reading and understanding free text, deciding, writing). Before you give the assistant any step, try to do
> it in code first: collecting, matching, counting, dates, moving files, writing rows, checking results. And whatever the assistant does, code checks it after.

A Hebrew task board that an AI coding agent operates for its owner. This file is the map for any coding agent opened in this repository (Claude Code reads it as `CLAUDE.md`, Gemini CLI as `GEMINI.md`; both are links to this file).

Two different agents use this repository. Do not mix them up:

* **You**, the coding agent that develops or operates the code in this checkout. This file is for you.
* **The assistant**, "Alex", which the server starts headless to do the owner's work. Its rules are in `agent/AGENTS.template.md` (rendered to `agent/AGENTS.md`). If you were asked to *operate* the system (add tasks, read mail), read that rendered file first, section "Operating the system interactively".

## The system in ten lines

1. Linux server, Node (20+), Fastify, one SQLite file encrypted with SQLCipher, files encrypted with AES-GCM.
2. `bin/mesimot-server` runs the site and API on `127.0.0.1:8110` and a second listener for Alex Link on the Tailscale address, port 8130.
3. `bin/mesimot-runner` polls Telegram, batches events, starts the assistant, and runs the scheduled jobs.
4. The assistant is the owner's own Claude Code, Codex or Antigravity CLI (the successor of Gemini CLI), run headless (`lib/agents/`). No model and no vendor key is in the code.
5. The assistant works through built-in MCP tools (`bin/mesimot-mcp`) or the `mesimot` CLI. Both call the server's HTTP API.
6. Correctness is enforced in code, not by instructions: `lib/context.js`, `lib/apply.js`, `lib/gate.js`, `lib/entities.js`.
7. Every change is an event and can be undone. Deleted things go to a recycle bin.
8. Alex Link is a Windows tray program (`connector/windows/`) that sends Outlook mail and calendar to the server and sends approved mail. Mail goes out only after the owner approves the exact text.
9. The web app is `public/` (Alpine.js, no build step, Hebrew, RTL, PWA). The setup wizard and the update screen are part of it.
10. Updates come from GitHub release tags (`lib/updater.js`), installed through `scripts/deploy.sh` with automatic rollback.

## Where everything is

```
bin/        entry points: mesimot (CLI), mesimot-server, mesimot-runner, mesimot-mcp, mesimot-archive,
            mesimot-health, mesimot-watchdog, mesimot-extract
lib/        server and logic (one file per concern; see the flow table below)
  agents/   adapters for claude-code, codex, antigravity, gemini (the old Gemini CLI); models.js = per-job model routing
  mcp/      the built-in tool server: tools.js (every tool), mode.js (switch, profiles), validate.js, api.js
public/     the web app: index.html, assets/, partials/ (shared blocks, setup wizard), sw.js, manifest
agent/      AGENTS.template.md (the assistant's rules), memory.example/, memory/ (the owner's, untracked)
deploy/     install.sh, units.sh, systemd/ (user units), check-agent.sh, backup.sh, telegram-local.sh
config/     mesimot.config.example.json (tracked); mesimot.config.json and cloudflared.yml (yours, untracked)
connector/windows/   Alex Link source, build script, installer script, tests
scripts/    deploy.sh, release.sh, testenv.sh, scenarios.js, and many one-off tools and UI checks
test/       unit and integration tests (node --test), fixtures/, helpers/
docs/       guides and specs; docs/README.md is the index
data/ files/ backups/ agent/memory/   runtime data, untracked
```

Secrets live in `~/.config/mesimot/` (`env`, `db.key`, `outbox-sign.key`, `vapid.json`, `web-password.txt`), never in the repository.

## Main flows and the file that owns each

| Flow | Owner of the logic | Read |
|---|---|---|
| Live mail from Alex Link | `lib/ingest.js` (storage, listener), `lib/importer.js` (threads, triage, digest), `lib/connector.js` (pairing, devices, roles, installer publishing) | `docs/OUTLOOK-INGEST.md`, `docs/CONNECTOR-APP.md` |
| Old-mail archive | `lib/archive.js`, `bin/mesimot-archive` | `docs/OUTLOOK-INGEST.md` |
| Deletions in Outlook | `lib/presence.js`, `lib/trash.js` | `docs/OUTLOOK-INGEST.md`, `docs/TRASH.md` |
| Mail from dropped files | `lib/importer.js` (`lib/email.js` holds the shared helpers `ingestMessage`, `ensureContacts`) | `docs/HOW-IT-WORKS.md` |
| A run of the assistant | `lib/runner.js` (prompts, batching, jobs), `lib/agents/*`, `lib/context.js`, `lib/apply.js`, `lib/gate.js` | `docs/HOW-IT-WORKS.md` |
| Tools of the assistant | `lib/mcp/tools.js`, `lib/mcp/mode.js`, `bin/mesimot-mcp` | `docs/MCP.md` |
| Model per job, usage limits | `lib/agents/models.js`, `lib/usage.js` | `docs/HOW-IT-WORKS.md` |
| The cost gate (the owner's choice before bulk work) | `lib/costgate.js`; the gates in `lib/runner.js` (`importTick`, `decideBase`, `reingestTick`, the backfills, `styleAnalyseOnce`) and `lib/importer.js` (`applyHold`) | `docs/COST-GATE.md` |
| Instructions of the assistant | `agent/AGENTS.template.md`, `lib/agentdoc.js` | `docs/MCP.md` |
| Outgoing mail | `lib/outbox.js`, `lib/writingstyle.js`; Alex Link `outbox_sender.py` | `docs/OUTBOX-CONNECTOR.md` |
| Writing styles and learning | `lib/writingstyle.js`, `lib/styleanalysis.js` | `docs/WRITING-STYLES.md` |
| Contact details from mail signatures (phones, role, company; the owner's fields are never overwritten) | `lib/signatures.js`, the runner's `signatureTickOnce` / `signatureBackfillOnce`, `people.owner_fields` | `docs/SIGNATURES.md` |
| Telegram | `lib/telegram.js` | `docs/TELEGRAM.md` |
| Push notifications, reminders | `lib/push.js`, `lib/notify.js`, `lib/pulse.js` | `docs/PUSH.md` |
| Priority rules (the owner's rules for the importance of a task made from a mail) | `lib/priorityrules.js` (engine and service), hooks in `lib/store.js` (`createTask`, `linkTaskEmail`, `updateTask` locks), Settings "כללי חשיבות" | `docs/PRIORITY-RULES.md` |
| Recycle bin, undo, confirmations | `lib/trash.js`, `lib/undo.js`, `lib/confirm.js`, `lib/taskdel.js`, `lib/purge.js` | `docs/TRASH.md` |
| Health, watchdog, housekeeping | `lib/health.js`, `lib/watchdog.js`, `lib/housekeeping.js`, `lib/uismoke.js` | `docs/HOW-IT-WORKS.md` |
| Encryption and backups | `lib/dbkey.js`, `lib/dbtools.js`, `lib/vault.js`, `lib/offsite.js`, `deploy/backup.sh` | `docs/ENCRYPTION.md`, `docs/BACKUP.md` |
| Updates and releases | `lib/updater.js`, `bin/mesimot` (`update`), `scripts/release.sh`, `CHANGELOG.md` | `docs/UPDATES.md` |
| First-run wizard | `lib/setup.js`, `public/partials/setup.html`, `lib/envfile.js` | `docs/SETUP.md` |
| Site and API | `lib/server.js`, `lib/auth.js`, `lib/store.js`, `lib/db.js` (migrations are additive) | `docs/ARCHITECTURE.md` |
| Task closure (every open task scored against every mail; closure check; the daily sweep that closes by itself and the 16:30 report with a reopen button; the owner's manual closings) | `lib/closure.js` (score, check, sweep, closeOne, report, reopenClosed, learning), hooks in `lib/context.js` (`gather`) and `lib/runner.js` (`closureCheck`, `closureSweepOnce`, `closureDailyOnce`, `closureLearnOnce`), evaluation `scripts/closure-eval.js` | `docs/CLOSURE-PLAN.md` |
| Search and questions | `lib/search.js`, `lib/semantic.js`, `lib/ask.js` | `docs/ARCHITECTURE.md` |

## How the assistant is run

1. `lib/runner.js` decides a trigger (`chat` at once; mail batches after 60 s of quiet, 120 s at most) and builds the prompt. Mail, files and web text are wrapped as data.
2. `lib/agents/index.js` picks the adapter (Settings, or `MESIMOT_AGENT`). `lib/agents/models.js` picks the model and effort of the job.
3. The adapter starts the vendor CLI headless with an allow list. With MCP on (`lib/mcp/mode.js`), it passes the tool server `bin/mesimot-mcp` with a profile chosen by the job (`full`, `import`, `apply_only`). The tool server reads the token from the environment or `~/.config/mesimot/env` and calls `http://127.0.0.1:8110/api/*`.
4. The assistant ends with one `apply` call. `lib/apply.js` validates it in one transaction. `lib/gate.js` checks the result and re-prompts up to two rounds.
5. The instructions file the vendor CLI reads is rendered by `lib/agentdoc.js` from `agent/AGENTS.template.md`. Rules are written once, outside the `<!--CLI-->`, `<!--MCP-->`, `<!--SHELL-->`, `<!--ONLY-->` blocks.

When you add a CLI command, add the matching tool in `lib/mcp/tools.js` or list it in `CLI_ONLY`: `test/mcp-parity.test.js` fails otherwise. Owner and administrator commands (`sql`, `rekey`, `backup`, `update`, `health`, `connector publish`, `style analyse`, `web-password`) must stay refused to the assistant (they check `MESIMOT_AGENT_MODE`).

## Operate the system only through `mesimot`

Use the CLI (`bin/mesimot`; run `bin/mesimot --help` for every command) and never edit the database by hand. The database is encrypted: the `sqlite3` tool cannot open it; use `mesimot sql "<query>"` (read-only unless `--write`).

## Test

```bash
npm test                                     # all unit tests, no agent needed
MESIMOT_DB_KEY_FILE=/tmp/mesimot-test-db.key MESIMOT_CONFIG=test/fixtures/config.json node --test test/styles.test.js   # one file
npm run scenarios -- --agent=claude-code     # real-agent regression suite on a throw-away database (also the benchmark)
scripts/testenv.sh start [--runner]          # a test instance on port 8111 with its own database and key
WIZARD=1 scripts/testenv.sh start            # the same, but with the first-run wizard
```

* `test/docs.test.js` checks the documentation: links, `mesimot` commands and `scripts/` and `deploy/` paths that the docs mention must exist.
* `test/offsite.test.js` can fail only when test files run in parallel.
* UI checks (the `test-*-ui.js` files in `scripts/`) drive headless Chrome against a test instance. Use a test instance and a temporary env file (`MESIMOT_ENV_FILE`) for anything that writes settings; never the live port 8110 or the live database.
* Test and development instances skip the wizard with `MESIMOT_SETUP_DONE=1` (the test script sets it); the UI smoke test uses `?nosetup=1`.
* Tests and fixtures use fictional data only.

## Deploy (mandatory gate)

After merging a change into the live tree, run exactly this, under the deploy lock:

```bash
flock /tmp/mesimot-deploy.lock scripts/deploy.sh <previous-commit>
```

It makes an encrypted database backup, restarts the services, runs `mesimot health --quick` (a real headless-Chrome test of the site on every address plus the API checks), checks that the services stay up, and **rolls the tree back and exits 1 if a critical check fails**. A failed gate is reported to the coordinator at once. The same checks run every 15 minutes (`mesimot-health.timer`); results are in the `health` table and Settings, "מצב המערכת". Documentation-only changes need no deploy.

## Release

`scripts/release.sh X.Y.Z [--push]` after writing the `CHANGELOG.md` section (English and Hebrew, written for the owner). It checks the tree and the tests, bumps the version, commits, and creates the annotated tag `vX.Y.Z`. It pushes and creates the GitHub Release only with `--push`. Never push or tag on your own: the maintainer releases. Details and Alex Link installer assets: `docs/UPDATES.md`. On the checkout you develop in, run `git config mesimot.development true` so the updater never touches it.

## Working in this repository (public)

This repository is public. Commits go to `main` locally; the public remote gets them ONLY with a release (`scripts/release.sh`), and a release happens only on the owner's explicit word. Never push in between: installations update from release tags, and the owner decides what they get. Personal data (names, addresses, domains, project names, numbers from real documents, secrets) must NEVER be in a tracked file. It belongs only in the untracked places: `config/` (your configuration), `agent/memory/`, `data/`, `files/`, `~/.config/mesimot/`. Tests, fixtures, docs and scenarios use clearly fictional values: `tasks.example.com`, `you@example.com`, `100.64.0.10`. A local `pre-commit` and `pre-push` hook (not part of the repository) checks every commit against a private list of patterns and blocks pushes of anything but `main`. If a hook blocks a commit, remove the value; never bypass the hook. The hook needs the untracked `.local/` directory and `config/release-patterns.txt`; do not create, move or link anything in the main checkout's `.local`.

Naming: the product is *Alex Tasks*. `mesimot` stays as the package, CLI, service and file prefix. Do not rename it in code.

## Post-deploy gate

See "Deploy" above. Every deploy or restart of the live services is followed by `mesimot health --quick`; `scripts/deploy.sh` does it for you and is the only supported way to deploy.
