# Plan: setup wizard, updates from GitHub, complete documentation

Owner's request: anyone who downloads the project from GitHub must be able to install it, set it up step by step and receive new versions.
A coding agent opened in the repository must understand at once how everything works.

There are three parts. A and B are built in parallel; C comes after both, because it documents them.

Rules for every part:
* **The repository is public.** No real names, addresses, domains or project names. Use `.example` data.
* **Merge and deploy.** Work in a git worktree, merge into main in `~/mesimot`, then deploy only through `flock /tmp/mesimot-deploy.lock scripts/deploy.sh <prev>`.
* **Test instance.** Each part uses its own test instance, never port 8110 and never the live database. Copy `scripts/testenv.sh` with another directory and port: A uses `/tmp/mesimot-upd` and port 8113; B uses `/tmp/mesimot-wiz` and port 8114.
* **Commits.** Commit as `git -c user.name=pelkons -c user.email=64564221+pelkons@users.noreply.github.com commit`. The message ends with `Co-Authored-By: Claude Opus 5.5 <noreply@anthropic.com>`. There is no other mention of AI.
* **No push to GitHub, no tags pushed, no GitHub releases created.** The maintainer releases on the owner's word.
* **Hebrew UI, RTL, the app's design tokens.** Must work at phone width (360 and 412) and on desktop, light and dark. Check with Playwright (the local setup is given to the implementer separately).

---

## A. Updates from GitHub

### Versions and releases (maintainer side)
* **Semantic versions.** `package.json` `version` is the system version. A release is an annotated git tag `vX.Y.Z` on `main`, plus a section in `CHANGELOG.md`, newest first.
  * The section is written for the OWNER, in plain words.
  * Each section has an English part and a Hebrew part. The Hebrew part is what the site shows.
* **`scripts/release.sh X.Y.Z`.** It does the following, in order:
  1. Checks that it runs on main, the tree is clean, all tests pass, and `CHANGELOG.md` has a section for X.Y.Z.
  2. Bumps `package.json` and `package-lock.json`.
  3. Commits "Release X.Y.Z" and creates the annotated tag.
  4. Prints the push command (`git push origin main vX.Y.Z`). It does NOT push by itself unless `--push` is given.

  When `gh` is logged in and `--push` is given, it also creates the GitHub Release with the changelog text. If an Alex Link installer for the version in `connector/windows/src/alexconn/version.py` exists in `data/connector/` together with its signature, the release gets two assets: `AlexLink-Setup-<v>.exe` and `alexlink-latest.json` (version, sha256, size, signature).
* **Alex Link versions.** Alex Link keeps its own version. Its installer is attached to the system release that ships it.

### The updater (installation side)
* **`lib/updater.js` plus `bin/mesimot update check|apply [--tag vX.Y.Z]|status`.** All of it runs locally, as the service user.
* **check.**
  1. `git fetch --tags origin` and find the newest `vX.Y.Z` tag. Prereleases with `-` are ignored.
  2. Compare it with `package.json` of HEAD.
  3. An update is AVAILABLE only when the tag is newer AND HEAD is an ancestor of the tag (a fast-forward is possible) AND there are no uncommitted changes to tracked files.
  4. Otherwise the state is one of:
     * `up_to_date`;
     * `development` (HEAD is ahead of the newest tag, or has local commits): this is the maintainer's own checkout, which is never updated by this code;
     * `blocked` (tracked files changed locally; the result lists them).
  5. The result is stored in `settings` as `update_state` JSON: current, latest, state, checked_at, changelog text for the versions between, error.
* **apply.** It runs only when the state is `available`, always under the deploy lock (`flock /tmp/mesimot-deploy.lock`).
  1. `prev=HEAD`.
  2. `git merge --ff-only <tag>`.
  3. If `package-lock.json` changed: `npm ci`. If `requirements*` / venv inputs changed: pip install into the venv, when the venv exists.
  4. If `deploy/systemd/` changed: re-render the user units. Reuse the same code as `deploy/install.sh` (extract it into `deploy/units.sh`, which `install.sh` then calls), followed by `systemctl --user daemon-reload` and enabling any new timers.
  5. `node bin/mesimot render-agent`.
  6. `scripts/deploy.sh "$prev"`, which already backs up, restarts, runs the health gate and rolls back on failure.
  7. Record the result in `update_state.last` (version, ok or rolled back, the log tail).
* **After an update.** The owner gets one chat message, which also goes to Telegram through the normal path: "עודכנתי לגרסה X.Y.Z" plus the Hebrew changelog bullets. After a rollback the message is: "העדכון לגרסה X.Y.Z נכשל בבדיקה וחזרתי לגרסה הקודמת".
* **Alex Link assets.** After a successful update, the updater looks at the GitHub Release of the new tag; this needs network access to github.com. If `alexlink-latest.json` and the installer are there:
  1. It downloads both.
  2. It verifies the sha256 and the Ed25519 signature against `UPDATE_PUBLIC_KEY` from `connector/windows/src/alexconn/version.py` (the same check the Windows app does).
  3. It publishes the installer like `mesimot connector publish` does, so connected Alex Link apps update themselves.

  Never publish an unsigned or badly signed file. When the asset is missing, nothing happens.
* **Policy.** The setting `update_policy` has three values:
  * `auto`: the default for a new installation; the nightly timer applies a release;
  * `notify`: the timer only checks, and the owner gets one message per new version with a "עדכן עכשיו" button in Settings;
  * `off`.
* **Timer.** `deploy/systemd/mesimot-update.timer` runs daily at 04:20 local time with a random delay of up to 20 minutes. It runs `mesimot update check`, then `apply` if the policy is `auto` and the state is `available`.
* **Settings.** A new section "עדכונים" in the settings categories (the same pattern as the others). It shows:
  * the current version, the newest version and the state in plain Hebrew ("גרסת פיתוח" for `development`);
  * the policy dropdown;
  * a "בדוק עכשיו" button;
  * an "עדכן עכשיו" button, shown only when available, with a confirm;
  * the changelog of the waiting versions;
  * the last update result.

  The API lives under `/api/update/*` and is open only to the owner's web session.
* **Health.** One line in health: the update state, and a failed last update is yellow.
* **This server.** It is the maintainer's development checkout. HEAD is ahead of any tag, so its state is `development` and it never changes itself. Verify this after the deploy.

### Tests
* **Unit tests with a local bare repository as `origin`,** using temporary directories and no network:
  * up to date;
  * available, then fast-forwarded;
  * development (ahead);
  * blocked (local change);
  * a prerelease is ignored;
  * a version comparison test;
  * the changelog sections between two versions are extracted.
* **An integration test of `apply`** on a throw-away clone, with `scripts/deploy.sh` replaced by a fake through an env variable such as `MESIMOT_DEPLOY_CMD`.
* **Signature verification** of an Alex Link asset: a good file is published, a bad signature is refused, a wrong sha256 is refused. Use a test key generated in the test.
* A UI check of the "עדכונים" section.

---

## B. The first-run setup wizard (Hebrew, in the web app)

**Who uses it.** A person who has just run `deploy/install.sh` (stage 1, in the terminal) and opens the site for the first time.

**When it opens.**
* While `setup_done` is not set, the owner lands on `/setup` after logging in. They can leave it ("אמשיך אחר כך"), and a small banner on the main screen brings them back.
* Settings gets an entry "אשף הגדרה ראשונית" that reopens it at any time.
* Existing installations: the first start after the deploy sets `setup_done` when the database already has tasks. The live system then never sees the wizard unless the owner opens it.

**Layout.**
* One page with a step list (a progress rail on desktop, "שלב 2 מתוך 8" on the phone) and the current step's card.
* Every step has "המשך" and "דלג" buttons and a status: ✅ done, ⚠️ skipped, ❌ problem.
* The status comes from REAL checks, not from button presses. For example, the mail step is ✅ when an Alex Link device has sent a heartbeat, or a mailbox is configured and polled.
* Steps reuse the existing Settings components and APIs wherever they exist: connector pairing, Telegram binding, web push, outbox settings, writing styles, the backup key. Move them into shared templates or partials if needed; do not copy them.

**The steps.** The Hebrew texts must be short, as the owner is not technical.

1. **"עליך"** (about you).
   * Owner name in Hebrew and English, work email(s), role and company (free text, optional), time zone, and the assistant's name (default אלכס).
   * Saved through `POST /api/setup/profile` (owner session only). It writes `config/mesimot.config.json` atomically, keeping a backup copy, and re-renders the agent instructions.
   * Validation is in code.
2. **"המוח של אלכס"** (the agent).
   * The three CLIs with their state: installed or not, logged in or not. Use `agents.describe` plus a "בדוק" button that runs the same tiny call as `deploy/check-agent.sh`, on the server, with a 60 s timeout. The result is shown as plain text.
   * Choose the provider and save (an existing API).
   * For a CLI that is missing or not logged in, show the exact terminal commands to copy (install and login) and a "בדוק שוב" button.
   * Explain in one line that the built-in tools (MCP) are on.
3. **"מיילים נכנסים"** (incoming mail).
   * Option 1, recommended: "Outlook במחשב Windows (Alex Link)". It shows the download button, "חבר מחשב חדש" with the code and a copy button, and live status (waiting, connected, last mail received). These come from the existing connector APIs.
   * Option 2 (dropped before the release: the assistant has no mailbox of its own): a mailbox for forwarding (AgentMail or Proton Bridge). Fields for the known keys only. They are written to `~/.config/mesimot/env` (mode 600) by an owner-only endpoint that only knows a fixed allowlist of keys, never returns stored values (it only says "מוגדר"), and restarts the runner.
   * Status ✅ when either one works.
4. **"טלגרם והתראות"** (Telegram and notifications).
   * Telegram: BotFather instructions in 3 lines, a token field (same env endpoint), then the existing binding flow with the code, and "שלח הודעת בדיקה".
   * Web push: "הפעל התראות במכשיר הזה" (existing) and a test. Also explain installing the site as an app on the phone, with separate one-line hints for Android and iPhone.
5. **"שליחת מיילים"** (sending mail).
   * What it does (draft → a card with buttons → Outlook sends), the on/off switch, the daily limit and the allowed domains or addresses (existing settings).
   * The step needs an active Alex Link. Without one, the step says so and can be skipped.
6. **"הסגנון שלך"** (your writing style).
   * Explains in 3 lines that Alex learns how you write to each person from your SENT mail, proposes styles, and that nothing applies until you approve.
   * A button "נתח את המיילים ששלחתי" starts the existing analysis (the owner-only path behind `mesimot style analyse`), in the background with progress. It needs sent mail in the archive; if there is none yet, the step says to come back after Alex Link has synced.
   * A link to Settings → סגנונות כתיבה to approve.
7. **"פרויקטים ואנשים"** (projects and people).
   * A free text box: "ספר לאלכס על העבודה שלך: פרויקטים, אנשים חשובים, מי הבוס". It is sent to Alex as a normal chat message with a setup marker, so Alex creates proposals through the usual validated path. The owner approves them in the chat.
   * Optionally a list of project names, one per line, created as the owner (owner-created projects are allowed).
8. **"גיבוי ועדכונים"** (backup and updates).
   * The encryption key card (existing; password re-entry).
   * The off-site backup state and a link to its doc.
   * The update policy from part A, if it is merged; otherwise a placeholder that part C will connect.
9. **"סיכום"** (summary).
   * The checklist of all steps with their real state, plus "סיום": it sets `setup_done`.

**Tests.**
* Unit tests:
  * the profile endpoint: validation, the atomic config write, the backup copy, re-rendering;
  * the env endpoint: allowlist only, mode 600, values never returned, owner only, the assistant token refused;
  * step status computation from fake states.
* A Playwright run of the whole wizard on a fresh test instance at 360, 412 and 1280, light and dark:
  * no horizontal overflow;
  * every step reachable;
  * skip works;
  * the banner, and reopening from Settings.

---

## C. Documentation (after A and B are merged)

The goal is that a person, or a coding agent, reading the repository understands at once what the system is, how to install it and how each part works.
**Every statement must be checked against the code.** Do not describe what you have not verified. Write short sentences, in English; `README.he.md` is the Hebrew version of the README.

* **`README.md`, rewritten.**
  * Name: Alex Tasks.
  * What it is, in one paragraph, and a simple diagram (ASCII or Mermaid): server (site and API, runner, timers), the assistant (your own Claude Code, Codex or Gemini CLI with built-in tools), Alex Link on a Windows PC with Outlook, Telegram, the phone app (PWA).
  * Features as a short list.
  * "Get started in 3 stages":
    1. Server: requirements and `deploy/install.sh`; agent CLI login; site address (Cloudflare Tunnel or Tailscale or local).
    2. The web setup wizard.
    3. Alex Link on Windows.
  * Links to the guides, updates in two lines, the security and privacy model, limits, and a "for developers / coding agents" pointer to `AGENTS.md`.
* **`README.he.md`:** the same content in Hebrew.
* **`docs/SETUP.md`: the full install guide,** step by step, with every command:
  * requirements per OS (Ubuntu or Debian tested; ARM and x86);
  * Node, system packages and the agent CLIs, each with its official link;
  * running `install.sh` and what it asks;
  * the site address options;
  * the first login and the wizard, one subsection per wizard step;
  * Alex Link (download from the site, install without admin rights, pair, active and standby computers);
  * Telegram;
  * phone install and push;
  * mail options;
  * enabling sending;
  * writing styles;
  * backups and the key;
  * updates;
  * troubleshooting: the top 10 problems, each with how to see it (Settings → מצב המערכת, `mesimot health`, journal) and how to fix it.
* **`docs/HOW-IT-WORKS.md`: how the parts work together,** with a sequence for each flow:
  * mail intake (Alex Link → ingest → triage → runner → tasks; the deletion sync);
  * a chat request (web or Telegram → runner → assistant with MCP tools → the server's validation gate → answer);
  * outgoing mail (draft → style gate → card → owner approval → signed → Alex Link sends → sent confirmation);
  * writing-style learning (analysis of sent mail, proposed styles, approval, the resolver, the gate, learning from the owner's edits);
  * MCP (profiles, switch, modes);
  * model routing and usage limits;
  * health, watchdog and deploy;
  * the recycle bin and undo;
  * encryption and backups;
  * updates.

  Link to the existing detailed docs instead of repeating them.
* **`docs/TELEGRAM.md`** (new): the bot, binding, what goes to Telegram, approvals from Telegram, the local Bot API server for big files.
* **`docs/UPDATES.md`** (new): for users, how updates arrive, the policies and rollback; for maintainers, `scripts/release.sh`, the changelog style and Alex Link assets.
* **`docs/ALEX-LINK.md`** (new): the user guide for the Windows program. `docs/CONNECTOR-APP.md` stays as the technical spec and is linked from it.
* **`docs/README.md`** (new): an index of all docs with one line each.
* **`AGENTS.md` (root, for coding agents), rewritten as the map:**
  * the system in 10 lines;
  * the directory layout;
  * the main flows, each with the file that owns it;
  * how the assistant is run (runner, adapters, MCP, instructions template);
  * how to test (unit tests, scenarios, test instance);
  * how to deploy (the gate) and how to release;
  * the public-repo rules (already there; keep them).

  `CLAUDE.md` and `GEMINI.md` stay links to it.
* **A docs test (`test/docs.test.js`).**
  * Every relative link in `README*.md`, `AGENTS.md` and `docs/*.md` points to an existing file.
  * Every `mesimot <command>` mentioned exists in `bin/mesimot`.
  * Every `scripts/...` and `deploy/...` path mentioned exists.
* **Remove or correct outdated statements.** Examples: the old name "Mesimot" as the product name (it stays only as the package and CLI name, and the docs say so); AgentMail as the default intake; "Only `claude-code` is verified".
