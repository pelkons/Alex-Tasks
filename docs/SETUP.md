# Setup guide

This guide takes you from an empty Linux server to a working Alex Tasks. Each step says where you do it:

* **[Terminal]** on the server (over SSH or at the keyboard).
* **[Browser]** in the Hebrew web app.
* **[Windows]** on the PC where Outlook runs.

Everything in the browser can also be done later from Settings. The setup wizard is only a guided path through the same settings.

A note on names: the product is *Alex Tasks*. The code, the command line and the services are called `mesimot`.

## 1. Requirements

### The server

| Need | Notes |
|---|---|
| Linux with systemd and a normal user account | Ubuntu or Debian is what the maintainers use, on ARM and on x86. The services are systemd **user** units, so no root is needed after the packages are installed. |
| Node.js 20 or newer | `deploy/install.sh` stops if it is older. The maintainers run Node 24. Official downloads: <https://nodejs.org> |
| `git`, `npm`, `curl`, `flock` (package `util-linux`) | `flock` is used by deploys and updates. |
| Python 3 with `venv` | For local speech to text (voice messages). Optional: run the installer with `--no-voice` to skip it. |
| `pdftotext`, `pdftoppm`, `pdfinfo` | Debian package `poppler-utils`. PDF text. |
| `tesseract` with Hebrew and English data | Packages `tesseract-ocr`, `tesseract-ocr-heb`, `tesseract-ocr-eng`. OCR of scans and photos (the code calls `tesseract -l heb+eng`). |
| `ffmpeg`, ImageMagick (`convert`), `unzip` | Voice, image conversion, zip files. |
| **Google Chrome or Chromium** (recommended) | The health check, which also guards every deploy and update, opens the site in a headless browser. It is found automatically (`google-chrome`, `chromium`, `chromium-browser`), or set `MESIMOT_CHROME` in `~/.config/mesimot/env`. Without one, the UI check is a warning and the gate relies on the API checks. See [Troubleshooting](#12-troubleshooting), problem 8. |
| A coding agent CLI, logged in with your own account | See section 3. |
| A few GB of free disk | The voice and search models are downloaded on first use. The Outlook archive needs much more: see [OUTLOOK-INGEST.md](OUTLOOK-INGEST.md). |

Install the packages on Ubuntu or Debian:

```bash
sudo apt update
sudo apt install -y git curl util-linux python3 python3-venv poppler-utils \
  tesseract-ocr tesseract-ocr-heb tesseract-ocr-eng ffmpeg imagemagick unzip
```

Chrome: download the `.deb` from <https://www.google.com/chrome/> and install it with `sudo apt install ./google-chrome-stable_current_*.deb`. Chromium from the distribution (`sudo apt install chromium`) works too.

Optional extras:

* `cloudflared` for a public address through a Cloudflare Tunnel.
* Tailscale, which Alex Link needs (section 6).
* Docker, only for the local Telegram Bot API server ([TELEGRAM.md](TELEGRAM.md)).
* `gh` (GitHub CLI), only for maintainers who publish releases.

### Your computers and accounts

* A Windows PC with **classic Outlook** and Tailscale, if you want live mail (Alex Link).
* A Telegram account, if you want the bot.
* An account with one coding agent: Claude Code, Codex CLI or Antigravity CLI (Google's successor of Gemini CLI). You pay for it under that vendor's plan and terms.

## 2. Install the system

**[Terminal]**

```bash
git clone https://github.com/pelkons/Alex-Tasks.git mesimot
cd mesimot
deploy/install.sh
```

Run it as your normal user, not as root. The script can be run again at any time: it never overwrites your configuration or your secrets.

### What the installer asks

When it runs in a terminal it asks these questions. Press Enter to keep the default. Every answer can be changed later in `config/mesimot.config.json` or in the setup wizard.

| Question | Meaning |
|---|---|
| Your name in Hebrew / English | The owner's name. |
| Your email address(es), comma separated | Your work addresses. The first one is the work address. |
| The assistant's name in Hebrew / English | Default `אלכס` / `Alex`. |
| Public address of the site | For example `https://tasks.example.com`. Empty means local only, `http://127.0.0.1:8110`. |
| Time zone | Default `Asia/Jerusalem`. Used for the timers. |
| Telegram bot token | Empty means no Telegram for now. |

To answer on the command line instead (for scripts), use the flags listed at the top of `deploy/install.sh`, for example:

```bash
deploy/install.sh --yes --owner-name-he "ישראל ישראלי" --owner-name-en "Israel Israeli" \
  --owner-email you@example.com --domain https://tasks.example.com --timezone Asia/Jerusalem
```

Other flags: `--no-voice` (no Python voice environment), `--no-systemd` (do not install services).

### What the installer does

1. Checks Node 20+, `npm`, and reports missing optional tools.
2. Runs `npm ci` (or `npm install`).
3. Creates the Python `venv/` and installs `faster-whisper` and `numpy` (unless `--no-voice`). Models are downloaded on first use, not now.
4. Writes `config/mesimot.config.json` from your answers (only if it does not exist).
5. Creates `~/.config/mesimot/env` with mode 600 and a random `MESIMOT_TOKEN` for the command line and the assistant (only if it does not exist).
6. Creates `agent/memory/` from the examples in `agent/memory.example/`. This is what the assistant knows about you. It is never committed.
7. Renders the assistant's instructions (`agent/AGENTS.md` and the files your agent reads) from `agent/AGENTS.template.md` and your configuration.
8. Shows which of the three agent CLIs it finds, with the official install link for the others. It installs none of them.
9. Renders the systemd user units into `~/.config/systemd/user` (`deploy/units.sh`), enables and starts the site, the runner, the archive worker and the timers, and turns on `loginctl enable-linger` so they keep running when you log out.

The services and timers it enables are listed in [HOW-IT-WORKS.md](HOW-IT-WORKS.md#health-watchdog-and-deploy). The installer prints its progress in numbered sections. If it stops, fix what it says and run it again.

### The site password

**[Terminal]**

```bash
node bin/mesimot web-password --generate
cat ~/.config/mesimot/web-password.txt
```

This creates a random password, saves it in `~/.config/mesimot/web-password.txt` (mode 600) and sets it as the site password. To choose your own (at least 12 characters), run `node bin/mesimot web-password` and type it twice.

The health check reads the same file to log in. Keep it there.

### The `mesimot` command

The documents write `mesimot <command>`. The installer links the program to `~/.local/bin/mesimot`; if `~/.local/bin` is not on your `PATH` (the installer says so), add it, or write `node bin/mesimot ...` in the repository.

The assistant looks for the program in `~/.npm-global/bin` as well as on the normal `PATH`. With the default tool setting (MCP) it does not need the shell command at all, but the fallback and some messages use it.

## 3. Install and log in to a coding agent

The system calls the official CLI of **one** of these. Install it as your server user and log in with your own account. The installer installs none of them.

| Agent | Install | Log in | Official page |
|---|---|---|---|
| Claude Code | `npm i -g @anthropic-ai/claude-code` | run `claude` once | <https://docs.claude.com/en/docs/claude-code/setup> |
| Codex CLI | `npm i -g @openai/codex` | `codex login` | <https://github.com/openai/codex> |
| Antigravity CLI (replaced Gemini CLI) | `curl -fsSL https://antigravity.google/cli/install.sh \| bash` | run `agy` once and sign in with Google | <https://antigravity.google/docs/getting-started> |

These are the same commands the setup wizard shows. Then check:

```bash
deploy/check-agent.sh claude-code     # or codex, antigravity
```

It makes one tiny call with your own login and prints `installed and logged in`, or the reason it failed.

**Claude Code: a login that lasts a year (recommended).** The interactive login of Claude Code expires after about a month, and then the assistant stops. Claude Code has an official long-lived token for unattended jobs, which uses your subscription the same way:

```bash
claude setup-token        # opens a sign-in link; paste the code back; it prints a token that starts with sk-ant-
install -m 600 /dev/null ~/.config/mesimot/claude-token && nano ~/.config/mesimot/claude-token   # paste the token, save
deploy/check-agent.sh claude-code     # says "using the long-lived token" and "installed and logged in"
```

When the file exists, every assistant run passes the token to Claude Code (`CLAUDE_CODE_OAUTH_TOKEN`). Settings, "מצב המערכת", shows how long it stays valid and turns yellow in its last month. Make a new one the same way.

**Where the program must be.** The services find the agent in `/usr/local/bin`, `/usr/bin`, or `~/.npm-global/bin`. If you installed Node with a version manager (nvm and similar), the services may not see the agent. Either install with `npm config set prefix ~/.npm-global` first, or put the full path in `~/.config/mesimot/env`:

```
MESIMOT_CLAUDE_BIN=/full/path/to/claude
MESIMOT_CODEX_BIN=/full/path/to/codex
MESIMOT_AGY_BIN=/full/path/to/agy       # default: agy on the PATH, else ~/.local/bin/agy
```

**Gemini CLI.** Google replaced Gemini CLI with Antigravity CLI. Since 2026-06-18 Gemini CLI no longer serves personal Google accounts (it still works with a paid Gemini key or a Code Assist Standard/Enterprise license). An installation set to `gemini` keeps working: it uses Antigravity CLI when `agy` is installed, and the old `gemini` program (`MESIMOT_GEMINI_BIN`) only when it is not. Antigravity CLI updates itself.

**Choosing the agent.** The default is Claude Code. Choose another in the wizard (step 2), in Settings, "מודלים ועלויות", or with `MESIMOT_AGENT=codex` in the env file. Differences between them are in [HOW-IT-WORKS.md](HOW-IT-WORKS.md#the-assistant-and-its-tools).

## 4. Choose how to reach the site

The site listens on `127.0.0.1:8110` only. It is never open to the network by itself. Pick one way to reach it.

| Option | Good for | Notes |
|---|---|---|
| Local only | A first test | Use an SSH tunnel: `ssh -L 8110:127.0.0.1:8110 you@your-server`, then open `http://127.0.0.1:8110`. Phone push notifications do not work without HTTPS. |
| Cloudflare Tunnel | A public HTTPS address on your own domain | Needs a domain on Cloudflare and `cloudflared`. |
| Tailscale | A private address for you and your devices | Put HTTPS in front of port 8110 with Tailscale's own tools. You need Tailscale anyway for Alex Link. |

Whatever you choose, the address must be in the configuration, because the system writes links to it in Telegram, mail and calendar items:

```json
"site_url": "https://tasks.example.com",
"public_url": "https://tasks.example.com"
```

Both are in `config/mesimot.config.json`. `public_url` is what the watchdog and the health check probe from outside; leave it empty when there is no public address. You can also set `MESIMOT_SITE_URL` and `MESIMOT_PUBLIC_URL` in the env file.

### Cloudflare Tunnel (**[Terminal]**)

Official guide: <https://developers.cloudflare.com/cloudflare-one/connections/connect-networks/>

```bash
cloudflared tunnel login
cloudflared tunnel create mesimot                       # prints the tunnel id
cloudflared tunnel route dns mesimot tasks.example.com
```

On a new installation pass it to the installer (`deploy/install.sh --tunnel-id <the id> --domain https://tasks.example.com`). On an existing one, put the id in `config/mesimot.config.json` as `"tunnel_id": "<the id>"`, set `site_url` and `public_url` to your address, and run `deploy/install.sh` again. It renders `config/cloudflared.yml` from `deploy/cloudflared.yml.template` and enables `mesimot-tunnel.service`. The credentials file stays in `~/.cloudflared/`.

### Tailscale (**[Terminal]**)

Install Tailscale on the server and log in: <https://tailscale.com/download>. For an HTTPS address inside your tailnet, use Tailscale Serve (<https://tailscale.com/kb/1312/serve>) to forward to `http://127.0.0.1:8110`, then set `site_url` to the address Tailscale gives you.

Alex Link needs more than the site: its listener binds to the server's Tailscale address (section 6).

## 5. First login and the setup wizard

**[Browser]** Open your site address and log in with the password from `web-password.txt`.

A new installation (no tasks yet) is sent to `/setup`, the setup wizard. An installation that already has tasks is marked as finished automatically and never sees it unless you open it from Settings, "אשף הגדרה ראשונית". "אמשיך אחר כך" hides the wizard for 24 hours in that browser.

The wizard has nine steps. Each one shows its **real** state, checked by the server (done, to do, problem, or skipped). Nothing counts as done only because you pressed a button. You can go forward, back, or skip. All of it is owner-only: the assistant cannot use the wizard.

| Step | What you do | What is checked |
|---|---|---|
| 1. עליך (About you) | Your names, work email addresses (one per line), role and company (optional), the time zone, the assistant's names. Press save. | The details are saved and are not the defaults. Saving rewrites the configuration (the previous file is kept as `.bak`), re-renders the assistant's instructions and restarts the runner. |
| 2. המוח של אלכס (The brain) | Pick the agent. If it is missing, the page shows the install and login commands to run in a terminal (section 3). Press "בדוק". | One tiny headless call, up to 60 seconds, the same as `deploy/check-agent.sh`. |
| 3. מיילים נכנסים (Incoming mail) | Connect Alex Link (section 6): it is the only way live mail reaches the assistant. Old mail can be dropped into the chat as files. | A device has made contact. |
| 4. טלגרם והתראות (Telegram and notifications) | Create a bot, paste the token, bind it, and optionally enable push on this device (sections 7 and 8). | The bot is bound to your chat, or at least one device receives push. |
| 5. שליחת מיילים (Sending mail) | The switch that lets Alex Link send approved mail, the daily limit and the sender address. | Sending is on and an active Alex Link computer exists. |
| 6. הסגנון שלך (Your style) | Start the analysis of your sent mail (section 9). | Proposed or active styles exist. Needs sent mail in the archive first. |
| 7. פרויקטים ואנשים (Projects and people) | Tell Alex about your work in your own words, or give a list of project names. | Projects exist, or the story was sent. Alex only proposes projects and people through the normal approval route. Nothing is created without your approval in the chat. |
| 8. גיבוי ועדכונים (Backup and updates) | Show the encryption key and save it somewhere safe. See the status of the local and off-site backup. Choose the update policy. | The key was shown at least once. A failed off-site backup is a problem. |
| 9. סיכום (Summary) | All steps and their state. Press finish. | |

Steps 3, 4, 5, 6 and 7 are optional: they may stay empty without being a problem.

**Where the secrets go.** The wizard can write only a fixed list of keys to the env file of this installation, and only from your logged-in browser session: `TELEGRAM_BOT_TOKEN` (any other key is refused). It never shows a saved secret back. After saving, the runner restarts so the new values apply. The file is `~/.config/mesimot/env`, or the file named by `MESIMOT_ENV_FILE`.

## 6. Alex Link: Outlook on Windows

Alex Link is optional. Without it you can still use the chat and dropped mail files. With it, mail and calendar flow in by themselves and you can send approved mail from Outlook. The full user guide is [ALEX-LINK.md](ALEX-LINK.md). The short path:

1. **[Terminal] Tailscale and the listener.** Alex Link talks to a second listener of the server, `http://<server-tailscale-ip>:8130`, which is bound to the Tailscale address only and accepts only Tailscale source addresses. Install Tailscale on the server and on the PC, and log in on both.
2. **[Terminal] The listener token.** The listener starts only when `MESIMOT_INGEST_TOKEN` is set in `~/.config/mesimot/env`. The installer creates it (also when you re-run it on an older installation). Check that the listener runs:

   ```bash
   journalctl --user -u mesimot -n 20 --no-pager | grep ingest     # expect: ingest listening on 100.x.x.x:8130 (Tailscale only)
   ```
3. **[Windows] Get the installer** `AlexLink-Setup-<version>.exe` from the Releases page of the GitHub repository (when a release carries it), or from the site: Settings, "מחשב Outlook", "הורדה", once an installer is published on your server ([ALEX-LINK.md](ALEX-LINK.md#getting-the-installer)). Run it: no administrator rights are needed.
4. **[Browser] Make a connection code.** Settings, "מחשב Outlook", "חבר מחשב חדש". You get a line like `alex://100.64.0.10:8130/K7Q2-M9XD`, valid for 15 minutes and for one use.
5. **[Windows] Paste it** into the window "חיבור לשרת" and press connect. A green tray icon means it works.

### What the first connection costs

New mail is processed from the moment you pair (Alex Link starts one day back). Old mail can be added as an archive for search, with no assistant cost. If a lot of mail arrives at once, the server asks you before the assistant starts; see [COST-GATE.md](COST-GATE.md). The two thresholds (runs and dollars) and the size of a "burst" are in Settings, "מודלים ועלויות", "לפני עבודה גדולה".

## 7. Telegram

Short version (details in [TELEGRAM.md](TELEGRAM.md)):

1. **[Telegram]** Open a chat with `@BotFather`, send `/newbot`, choose a name, and copy the token (it looks like `123456789:AAH...`).
2. **[Browser]** Paste the token in the wizard (step 4) and save. The runner restarts.
3. **[Browser]** Press "חיבור הבוט". Open the link on your phone and press Start, or send the shown code to the bot. The code is valid for 10 minutes. The page updates by itself when it works.
4. Press "שליחת הודעת בדיקה" to check.

You can also put `TELEGRAM_BOT_TOKEN` in the env file by hand.

## 8. The phone app and push notifications

**[Browser, on the phone]** Open the site address. Push notifications work only on an HTTPS address (a tunnel or Tailscale HTTPS).

* Android (Chrome): menu, "Install app" or "Add to home screen".
* iPhone (Safari): Share, "Add to Home Screen". Open the app from the home screen, then enable notifications.

Then in Settings, "התראות וטלגרם", turn on "התראות במכשיר זה" and press the test button. Categories, quiet hours (default 22:00 to 07:00) and Shabbat are the same settings as for Telegram and mail. See [PUSH.md](PUSH.md).

## 9. Mail options and sending

There are three ways for mail to reach the assistant. The assistant has no mailbox of its own. You can use several.

| Way | Setup |
|---|---|
| Alex Link (recommended) | Section 6. Live mail and calendar from Outlook. |
| Drag exported mail into the chat | `.msg`, `.eml` or a `.zip` of them. Handled as a daily import. |
| Type text into the chat or Telegram | Always available. |

### Enabling sending

Sending is **off** by default. **[Browser]** Turn it on in the wizard (step 5) or Settings, "דואר". There is a daily limit (default 20, from 1 to 500). The assistant only prepares a draft card; you approve the exact text with a button on the web or in Telegram; Alex Link sends it from your Outlook. It needs an active Alex Link computer. The full flow is in [HOW-IT-WORKS.md](HOW-IT-WORKS.md#outgoing-mail).

### Writing styles

Alex can write in your style. **[Browser]** In the wizard (step 6) or Settings, "סגנונות כתיבה", press the analysis. The page shows the estimate first (how many runs, the API-equivalent cost and how many days of your normal use). If it is above your threshold you choose "key people only", "everyone" or "not now" (Alex then learns only from your corrections); the CLI shows the same estimate and needs `--yes` above the threshold. It needs your **sent** mail in the archive, which comes from Alex Link or a dropped import. It reads the last 12 months of mail you sent, proposes styles, and uses none of them until you approve each one. How it learns and what it keeps: [HOW-IT-WORKS.md](HOW-IT-WORKS.md#writing-style-learning) and [WRITING-STYLES.md](WRITING-STYLES.md). From a terminal: `mesimot style analyse`.

## 10. Backups and the key

Every file on disk is encrypted with one key file, `~/.config/mesimot/db.key`. It is created on first use and never leaves the server by itself.

**Back this key up now, in a place that is not on this server** (a password manager, for example). **Without it nothing can be read, including every backup, and there is no recovery.**

**[Browser]** Settings, "גיבוי והצפנה" (also wizard step 8): "הצג מפתח הצפנה", then type the site password again to see it.

* A local backup of the database runs every night at 03:30 into `backups/`: 30 days, and no more than 40 GB in total (`BACKUP_MAX_GB`). Files under `files/` are not in it: back them up as they are (they are encrypted, so any storage will do).
* An optional encrypted off-site copy goes to Proton Drive every night at 04:15. It is not enabled by the installer. Steps: [BACKUP.md](BACKUP.md).
* Restore on a new server: [ENCRYPTION.md](ENCRYPTION.md#restoring-a-backup-on-a-new-server).

## 11. Updates

By default the server checks GitHub every night at 04:20 and installs a new release by itself, with a health check and an automatic return to the old version if it fails. Settings, "עדכונים" shows the state and the policy (`auto`, `notify`, `off`). See [UPDATES.md](UPDATES.md).

```bash
mesimot update status       # what the server knows
mesimot update check        # ask GitHub now
```

## 12. Troubleshooting

First look at three places:

* **[Browser]** Settings, "מצב המערכת": every health check with its state.
* **[Terminal]** `node bin/mesimot health` (full check, takes a few seconds) or `node bin/mesimot health --quick`.
* **[Terminal]** The journal: `journalctl --user -u mesimot -u mesimot-runner -n 100 --no-pager`.

| # | Problem | How to see it | How to fix it |
|---|---|---|---|
| 1 | The site does not open | `systemctl --user status mesimot`; `curl -s http://127.0.0.1:8110/healthz` | Read the journal for the error. `systemctl --user restart mesimot`. If it never ran: `loginctl enable-linger $USER`, log in again, run `deploy/install.sh`. |
| 2 | Services stop when you log out | `loginctl show-user $USER -p Linger` shows `no` | `loginctl enable-linger $USER` |
| 3 | The agent is "not installed" or "not logged in" | Wizard step 2, or `deploy/check-agent.sh <agent>` | Install and log in as in section 3. If the services cannot find it, set `MESIMOT_CLAUDE_BIN` (or `MESIMOT_CODEX_BIN`, `MESIMOT_AGY_BIN`) in the env file and restart the runner: `systemctl --user restart mesimot-runner`. |
| 4 | Alex does not answer | Settings, "מצב המערכת", and the activity screen; `journalctl --user -u mesimot-runner -n 100 --no-pager`; `mesimot usage` | The runner must be active. A usage limit of your agent plan pauses the assistant: it resumes by itself. A run log: `mesimot vault cat data/runs/<id>.prompt.txt`. |
| 5 | Mail from Outlook does not arrive | The Alex Link tray icon; Settings, "מחשב Outlook"; `journalctl --user -u mesimot -n 50 --no-pager \| grep -i ingest` | "ingest listener not started: MESIMOT_INGEST_TOKEN is not set": run `deploy/install.sh` again, it adds the token (section 6, step 2). "no Tailscale address": Tailscale is not up on the server. Both computers must be in the same tailnet. |
| 6 | The connection code fails | The app says the code is wrong or expired | Codes live 15 minutes and work once. Make a new one. The PC must reach the server's Tailscale address on port 8130. |
| 7 | Telegram is silent | `mesimot telegram status`; runner journal ("telegram: no bot token configured") | Check the token and press "חיבור הבוט" again. `MESIMOT_TELEGRAM=0` turns the bot off: remove it. |
| 8 | A health check or a deploy fails on the browser test, and an update rolls back | The check "ממשק" in "מצב המערכת" says the browser did not start | Install Chrome or Chromium, or point `MESIMOT_CHROME` at it (section 1). |
| 9 | An update does not apply | `mesimot update status` shows `blocked`, `development` or `error` | See [UPDATES.md](UPDATES.md#states). `blocked` means you changed tracked files. |
| 10 | You forgot the site password | | `node bin/mesimot web-password --generate` |
| 11 | Disk is full or the archive upload gets 507 | `df -h`; `mesimot archive status` | Free space. The archive refuses uploads under 20 GB free. Old backups are removed by the nightly job. |
| 12 | Push notifications do not arrive | Settings, "התראות וטלגרם", the device state | HTTPS address is required. Allow notifications for the site in the browser. Press the test button. |

If you lost `db.key` and have no copy, the data cannot be recovered.
