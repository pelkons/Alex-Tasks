# Alex Link: the Windows program

Alex Link is a small program for the Windows PC where **classic Outlook** runs. It lives in the system tray. It connects Outlook to your Alex Tasks server.

This is the guide for the person who installs and uses it. The technical contract (what the program and the server say to each other) is in [CONNECTOR-APP.md](CONNECTOR-APP.md), [OUTLOOK-INGEST.md](OUTLOOK-INGEST.md) and [OUTBOX-CONNECTOR.md](OUTBOX-CONNECTOR.md). The source and the build are in `connector/windows/` (see its `README.md`).

## What it does

* **Mail and calendar go to the server** every 10 minutes, or at once with "סנכרן עכשיו". Alex Link only reads Outlook. It looks at the Inbox with its subfolders and at Sent Items.
* **Approved mail is sent.** Every 60 seconds it asks the server for mail that you approved, checks the signature, and sends it through Outlook. You approve the exact text on the site or in Telegram; Alex Link never decides anything by itself.
* **A heartbeat** goes out every 5 minutes, so the server knows the program and Outlook are alive.
* **It updates itself** once a day, but only to a version signed by the maintainer's key (below).

It needs Windows, **classic Outlook** (it talks to it through COM), and [Tailscale](https://tailscale.com) on both the PC and the server. The server's listener for Alex Link is reachable only over Tailscale, never from the public site.

What the Alex Link in this repository (version 1.1.0, see `connector/windows/src/alexconn/version.py`) does **not** do: it does not upload the old-mail archive and it does not report mail you deleted in Outlook. The server has endpoints for both (see [OUTLOOK-INGEST.md](OUTLOOK-INGEST.md)), but a program that uses them is not part of this source tree.

## Before you start (server side)

**[Terminal, on the server]**

1. Tailscale is installed and logged in, and the server has a Tailscale address (`tailscale ip -4`).
2. The listener is running. Check:

   ```bash
   journalctl --user -u mesimot -n 50 --no-pager | grep ingest
   ```

   You want `ingest listening on 100.x.x.x:8130 (Tailscale only)`. If you see `ingest listener not started: MESIMOT_INGEST_TOKEN is not set`, the env file has no listener token: run `deploy/install.sh` again (it adds one), then `systemctl --user restart mesimot`.

   The PC never sees this token. It is the server's own "old style" token, and the listener needs it to start. Computers connect with their own tokens (below).
3. The port can be changed with `MESIMOT_INGEST_PORT` (default 8130).

## Getting the installer

The installer is a file named `AlexLink-Setup-<version>.exe`. It is not in the git repository. There are two ways to get it.

* **From a GitHub Release.** A release of the repository can carry two files: `AlexLink-Setup-<version>.exe` and `alexlink-latest.json`. Download the `.exe` on the Windows PC.
* **From your own site.** Settings, "מחשב Outlook", "הורדה". This works once an installer has been published on your server. A server publishes one in two ways:
  * after an update, if the new release carries a correctly signed installer, the updater downloads it and publishes it by itself ([UPDATES.md](UPDATES.md));
  * by hand, with a signature file next to it:

    ```bash
    # the signature is the "signature" value inside alexlink-latest.json of the release
    node -e "console.log(require('./alexlink-latest.json').signature)" > AlexLink-Setup-<version>.exe.sig
    node bin/mesimot connector publish AlexLink-Setup-<version>.exe
    ```

    The command refuses an installer whose `.sig` file is missing or does not match. The file is copied to `data/connector/`.

The installer is not signed with a Windows code-signing certificate (the build script writes only the update signature below). Windows SmartScreen or an antivirus may warn about an unknown publisher. You can check the file against the sha256 in the release.

## Install and connect

1. **[Windows]** Run `AlexLink-Setup-<version>.exe`. No administrator rights are needed. It installs for your user into `%LOCALAPPDATA%\Programs\AlexLink` and starts with Windows (you can switch that off in the installer). To remove it, use Windows Settings, Apps.
2. **[Browser]** On the site: Settings, "מחשב Outlook", "חבר מחשב חדש". It shows a line such as `alex://100.64.0.10:8130/K7Q2-M9XD` with a copy button. It is valid for 15 minutes, works once, and at most 5 can be live at the same time.
3. **[Windows]** The program opens a window "חיבור לשרת". Paste the line and press connect. A tray icon appears next to the clock.

From then on, the computer is listed under Settings, "מחשב Outlook", with its name, version, last contact and state. "ניתוק" next to a computer revokes it.

The first sync starts from about one day before you paired. The calendar covers 30 days back and 180 days ahead. Older mail is not uploaded by this version.

**What this costs.** New mail is processed by the assistant from the moment you pair (starting one day back). Old mail never needs the assistant: it can be added as an **archive**, searchable on the site at no assistant cost ([OUTLOOK-INGEST.md](OUTLOOK-INGEST.md)). If a connector pushes a large amount of NEW (non-archive) mail at once (an old start date, a re-pairing, hundreds of mails moved into the Inbox), the server does not start the assistant on it: it holds the batch and asks you, in the chat and in Telegram, with the estimate of each choice: everything, only the last 2 or 7 days, or from now on (the mail stays searchable and the assistant never sees it). A normal day, which arrives in small batches, never asks. See [COST-GATE.md](COST-GATE.md).

## The tray icon and menu

| Colour | Meaning |
|---|---|
| Green | All is well. |
| Yellow | Outlook is closed, or something is paused. |
| Blue | Standby: another computer is the active one. |
| Red | The server rejected the token, or has not answered for more than 30 minutes. |
| Grey | Not connected yet. |

Menu items (Hebrew): the status line with the last sync time and last error; "סנכרן עכשיו"; "השהה קליטת מיילים"; "השהה שליחת מיילים"; "פתח את Alex Tasks"; "פתח יומן" (the log folder); "החלף שרת / חיבור מחדש"; "יציאה". On a standby computer there is also "העבר לכאן".

If Outlook is not running, Alex Link waits quietly and tries again. It does not start Outlook.

## Two computers: active and standby

Only **one** computer works at a time, so mail is never read or sent twice. The server gives each connected computer a role, `active` or `standby`.

* When you pair a new computer and there is no active one, or the active one has been silent for more than 24 hours, the new one becomes active. Otherwise it becomes standby and the program asks whether to move the work to it.
* A standby computer does not read Outlook and does not send. It only sends the heartbeat and checks for updates.
* To switch: tray menu "העבר לכאן" on the standby computer, or Settings, "מחשב Outlook", "הפוך לפעיל" next to it.
* If the active computer is silent for 2 hours during work hours (Sunday to Thursday, 08:00 to 19:00, Jerusalem time) and a standby computer is alive, the server sends you one Telegram message with a button to move the work to that computer.

## Sending mail

Sending has three locks, and all must be open:

1. The sending switch in Settings is on (it is **off** by default). There is a daily limit (default 20).
2. You approved the exact text on the card, on the site or in Telegram. Any later edit cancels the approval.
3. The computer is the active one and "השהה שליחת מיילים" is not ticked.

Alex Link checks the approval signature and a hash of the content before it sends. A message older than 24 hours is refused. For a reply, it opens the original mail in Outlook, so the reply stays in the thread. See [HOW-IT-WORKS.md](HOW-IT-WORKS.md#outgoing-mail).

## Files on the PC

| What | Where |
|---|---|
| Settings | `%APPDATA%\AlexLink\config.json` |
| The token and the signing key | `%APPDATA%\AlexLink\secret.bin`, encrypted with Windows DPAPI for your Windows user. Never written in plain text and never logged. |
| Pause switches | `PAUSE`, `PAUSE_INGEST`, `PAUSE_SEND` in `%APPDATA%\AlexLink` (the tray toggles use the same files) |
| Log | `%LOCALAPPDATA%\AlexLink\logs\connector.log`, rotating, 5 files of 2 MB. No mail bodies and no secrets. |
| Sync state and downloaded updates | `%LOCALAPPDATA%\AlexLink\data` and `...\updates` |

## How updates of the program are protected

Once a day (and at start) the program asks the server `GET /ingest/connector/latest`. It installs a newer version only if all of these are true:

* the download comes from the server it is paired with;
* the sha256 and the size match;
* the `signature` is a valid Ed25519 signature, made with the maintainer's offline update key, over `alexlink-update-v1|<version>|<sha256>`.

The public key is in `connector/windows/src/alexconn/version.py`. The private key is never on the server and never in the repository. The server checks the same signature before it publishes an installer. So a stolen server cannot push a program to your PC, and an unsigned or wrongly signed file is never offered.

## Troubleshooting

| Problem | What to do |
|---|---|
| "The code is wrong or expired" | Make a new code. They last 15 minutes and work once. |
| It cannot reach the server | Is Tailscale on and connected on the PC? Can the PC ping the server's Tailscale address? Is the listener running (see "Before you start")? |
| Red icon | The server answered 401 (the computer was disconnected on the site: pair again), or the server is down. |
| Yellow icon | Open Outlook, or untick the pause items in the tray menu. |
| Blue icon | This is the standby computer. Use "העבר לכאן" if it should work. |
| Mail does not show up | Look at Settings, "מחשב Outlook": last contact and the last error. Open the log with "פתח יומן". |

## Building it yourself

Maintainers: `connector/windows/README.md` describes the build (Python 3.13, PyInstaller and Inno Setup 6, `build.ps1`), the update signing tool and the tests (`python -m unittest discover -s tests`).
