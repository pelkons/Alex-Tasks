# Alex Link (Windows)

Tray app that connects Outlook on a Windows computer to an Alex Tasks server.

- Mail and calendar go to the server every 10 minutes, or right away with "סנכרן עכשיו". Outlook is only read.
- Every 60 s it checks the outbox and sends approved replies through Outlook.
- A heartbeat goes out every 5 minutes.
- Tray icon colour: green = OK; yellow = Outlook closed or paused; blue = standby (another computer does the work); red = server rejected the token or has not answered for 30+ min; grey = not connected.

## One active computer

Only one connected computer works at a time. The server gives each one a role, `active` or `standby`:

- in the answer to pairing (`POST /ingest/pair`), with `active_device` (`name`, `last_contact_at`);
- in the answer to every heartbeat;
- after `POST /ingest/activate` ("העבר לכאן" in the tray menu), which makes this computer the active one.

In standby the app does not read Outlook, does not check the outbox and does not push mail. It only sends the heartbeat and checks for updates. The icon is blue and the status reads "במצב המתנה — פעיל ב-<name>".

If pairing returns standby, the app asks whether to move the work to this computer.

When the role changes, the app shows one notification:

- When the computer goes to standby, the app stops at the next safe point and never in the middle of a send.
- When it becomes active, it starts right away from where the server says (`/ingest/status`).

A server that sends no role is treated as `active`.

## Mail presence

After each mail push, at most every 10 minutes, the app tells the server which mails of the last 14 days are still in Outlook (`POST /ingest/mail-presence`). The server uses this to mark mails as deleted or moved.

- For each ordinary mail folder it sends the `entry_id` and `internet_message_id` of every mail. Inbox and its subfolders are `inbox/...`, Sent Items and its subfolders are `sent/...`, other folders use their own name.
- Ids found in Deleted Items go in `deleted_items`.
- Junk, Drafts, Outbox, Sync Issues and search folders are skipped. Empty folders are left out.
- The list starts one day before `since`, so a mail at the edge of the window never looks deleted.
- It reads folder tables only; no mail is opened. If any folder fails to read, nothing is sent.
- Bodies over 32 KB are sent gzipped.
- Nothing is sent while Outlook is closed or in standby.
- A 404 means the server does not support it yet: the app tries again in an hour and shows no error.

## Work folder (1.3.0)

Alex can save files into project folders inside a folder you choose on this computer, and list, create, move, rename or delete items there. The folder is usually inside OneDrive, Google Drive or Dropbox, so the cloud client syncs it. A plain local folder works too. The server never talks to Microsoft, Google or Dropbox.

- Choose the folder in the tray menu: "בחר תיקיית עבודה…". A whole drive (for example `D:\`) is refused. "פתח את תיקיית העבודה" opens it in Explorer.
- The app tells the server (`POST /drive/state`) the folder's label, its kind (OneDrive Business, OneDrive personal, Google Drive, Dropbox or local), whether it exists, and the names of its top-level folders (at most 500). The server matches these names to projects. This is sent when the folder changes and every 30 minutes.
- Jobs are fetched only on the active computer, about every 10 seconds (`GET /drive/jobs`). Each job is claimed first (`POST /drive/jobs/<id>/claim`), then done, then the result is posted (`POST /drive/jobs/<id>/result`). A result that could not be posted is sent again later.
- Nothing runs while the app is paused (`PAUSE`), in standby, or while an update is being installed. If the server answers 404 (an older server), the app tries again in an hour.

Safety rules, checked by the app itself:

- Every job is signed by the server with the pairing key (HMAC-SHA256 over `mesimot-drive-v1|<id>|<kind>|<sha256 of canonical args>|<created_at>|<expires_at>|<confirm_id>|<approved_at>`). A job with a bad signature, an expired job, or a delete without the owner's approval is refused.
- Paths are relative to the work folder. `..`, drive letters, reserved Windows names and bad characters are refused. The real path (after links) must stay inside the work folder.
- Nothing is overwritten: a name that is taken gets " (2)", " (3)" and so on.
- Delete only moves the item to the Recycle Bin, and only after the owner pressed yes on the site. Only items on fixed drives are deleted.
- A saved file is at most 200 MB. It is downloaded to a temporary file `.alexlink-<id>.tmp` in the target folder, its size and sha256 are checked, and then it gets its final name.
- For OneDrive Business folders the result may include a web link to the file. Other kinds get no link.

## Install

Run `AlexLink-Setup-<version>.exe`. No admin rights are needed.

- It installs per user into `%LOCALAPPDATA%\Programs\AlexLink`.
- It starts with Windows (`HKCU\...\Run`, value `AlexLink`). You can turn this off in the installer.
- Remove it from Settings → Apps.

Connecting:

1. On the site, open Settings → "מחשב Outlook" → "חבר מחשב חדש".
2. Copy the code (`alex://<host>:8130/XXXX-XXXX`) and paste it into the app's window.

## Files

| What | Where |
|---|---|
| Settings (also the work folder, `work_folder`) | `%APPDATA%\AlexLink\config.json` |
| Token and signing key | `%APPDATA%\AlexLink\secret.bin`, encrypted with DPAPI for the current Windows user |
| Pause | `PAUSE` (everything), `PAUSE_INGEST`, `PAUSE_SEND` in `%APPDATA%\AlexLink` |
| Logs | `%LOCALAPPDATA%\AlexLink\logs\connector.log` |
| Sync state, downloaded updates | `%LOCALAPPDATA%\AlexLink\data`, `...\updates` |

To move the sync state of the old script connector into the app (existing files are kept as `.bak`):

```
AlexLink.exe --import-state <old data folder>
```

## Updates

The app asks `GET /ingest/connector/latest` for `{version, download, sha256, size, signature}`:

- at start, as soon as it is connected;
- every 6 hours (by the wall clock, so time asleep counts);
- when the computer wakes from sleep.

Every check is written to the log, also when there is no update.

It installs a newer version only when all of these hold:

- the download comes from the paired server itself;
- sha256 and size match;
- `signature` is a valid Ed25519 signature, made with the offline update key, over `alexlink-update-v1|<version>|<sha256>`.

The public key is in `src/alexconn/version.py`. The private key never goes to the server or into the repository. Without a valid signature, an update is ignored.

## Build

Needs Python 3.13 with `pywin32`, `requests`, `pyinstaller`, and Inno Setup 6.

```
.\build.ps1                       # tests, PyInstaller onedir, Inno Setup -> build\out
.\build.ps1 -SignKey <keyfile>    # also writes AlexLink-Setup-<version>.exe.sig
python -m unittest discover -s tests
```

Other tools:

- Signing keys: `tools\update_signing.py`.
- Icons are generated by `icons\make_icons.py` (needs Pillow).
