# Work folder on Google Drive

The work folder ("תיקיית עבודה") can be done by one of two executors: Alex Link on the owner's PC ([OUTLOOK-INGEST.md](OUTLOOK-INGEST.md), "Work folder")
or Google Drive, done by the server itself through the Google Drive API. This page is the Google Drive one. The job queue, the project mapping, the assistant's tools,
the deletion card and the owner's line are the same for both (`lib/drive.js`); only the executor differs (`lib/drive-google.js`).

With Google Drive no PC has to be on. The server talks to Google with the owner's own OAuth client: there is no shared client and no Google project of ours.

## Setup (once)

1. In the [Google Cloud console](https://console.cloud.google.com/) create a project (any name) and enable the **Google Drive API** for it (and the **Google Sheets API** for the routines' sheets, [ROUTINES.md](ROUTINES.md)).
2. OAuth consent screen: user type **External**, publishing status **In production** (in "Testing" Google expires the refresh token after 7 days). Add the scope
   `https://www.googleapis.com/auth/drive`. As long as the app is not verified Google shows an "unverified app" warning on the consent screen: it is your own app, continue.
3. Credentials → Create credentials → **OAuth client ID**, application type **Web application**. Authorized redirect URI:
   `<site_url>/api/drive/google/callback`, for example `https://tasks.example.com/api/drive/google/callback`. Settings shows the exact value (row "Redirect URI").
   It is always built from `site_url` in the config, never from a mirror address.
4. On the site: Settings → "תיקיית עבודה" → "דרך" = Google Drive. Under "Google Drive" → "Client ID": paste the Client ID and the Client Secret, "שמירה".
5. "חבר Google Drive": Google asks for consent and sends you back to Settings ("Google Drive מחובר").
6. "תיקייה" → "בחירה": pick one of the folders at the top of your My Drive (or type its name), "שמירה". This folder is the root: every project gets its folder inside it.

"נתק" revokes the token at Google and forgets the tokens, the account and the root folder; the Client ID and the secret stay for the next connection, and the work folder goes back to Alex Link.
A different Client ID forgets the tokens of the old one.

## What is stored and where

Everything is in the `settings` table of the encrypted database (SQLCipher, [ENCRYPTION.md](ENCRYPTION.md)), keys `gdrive_*`: the client id and secret, the refresh token,
the current access token and its expiry, the account email, the root folder id and name, the connection status and the cached folder state. Nothing goes to a plain file or a log.
The secret and the tokens are never returned by any route: the Settings view only says whether a secret is set. Field-level encryption on top of SQLCipher was left out on purpose:
`mesimot rekey` re-encrypts the whole database, and a second key for a few fields would not survive it.

The OAuth `state` is 32 random bytes; only its SHA-256 and a hash of the owner's session cookie are stored, for 15 minutes. The callback accepts it once, only from the same browser
session, and checks that Google granted the `drive` scope. The `access_type=offline` and `prompt=consent` parameters make Google return a refresh token every time.

An access token is refreshed by itself a minute before it expires, and once more when Google answers 401. When Google refuses the refresh token (`invalid_grant`: the owner removed
the access in his Google account, or changed the password), the connection is marked lost with a Hebrew reason ("החיבור ל-Google Drive פג. צריך לחבר מחדש בהגדרות"), the job fails
with one line, and nothing new is queued until he connects again.

## The root folder guard

The `drive` scope reaches the whole account, so the code keeps every operation below the root folder:

* a path is resolved name by name from the root (never by a search), and a path can never climb out (`..` is refused by `normPath`);
* every file id that is read, moved, renamed or trashed is checked by walking its parents up to the root ("ancestry"); an item that is not below it fails with `outside_root`,
  even when a listing returned it;
* search results come from Google for the whole account and are filtered by the same walk; the answer says how many were skipped (`outside_skipped`).

Duplicate names (Drive allows two files with the same name in one folder): the OLDEST one is used (by `createdTime`, then id), and `list` reports the names that are ambiguous.

## Jobs

The same kinds as Alex Link: `save`, `list`, `mkdir`, `move`, `rename`, `delete`. The server runs them itself: a new job is started at once, and a worker loop (every 5 seconds) picks up
jobs queued by another process (the runner, for example a Telegram approval). Jobs run one at a time and end through the same `drive.complete`, so the owner's line is the same:
"נשמר ב-Google Drive: מגדל הים/חוזים/חוזה.pdf" with the Drive link.

* `save`: the folders are created as needed (mkdir -p), up to 200 MB per file. Small files go in one multipart request, bigger ones in a resumable upload of 8 MB chunks; the SHA-256 of
  the bytes is checked against the job before the last chunk, otherwise the upload session is cancelled (`sha_mismatch`).
* Never overwrite: a taken name gets " (2)", " (3)"... before the extension, case-insensitive, exactly as Alex Link does on Windows.
* `move` and `rename`: the same rule at the destination; a folder can never move into itself (checked in the core by path and here by ids).
* `delete`: only through the confirmation card. The job is done only when it carries the approval AND the card in `confirmations` is a "yes" for this exact path; the item goes to the
  Google Drive trash ("לסל של Google Drive"), where the owner can restore it. Nothing is ever deleted permanently.
* Transient errors (429, 5xx, network) are retried; a quota error is `quota`, a refused access is `no_access`.

The folder state (the root's name and the names of its top-level folders, for the project mapping) is cached and refreshed every 10 minutes and after each write.

## Read and search (read-only)

Two direct calls, not jobs, open to the assistant in any run (also a background one), because they change nothing:

* `drive_read` / `POST /api/drive/read` / `mesimot drive read <path> [--project <id|name>] [--offset N] [--max N]`: the text of one file. Google Docs and Slides are exported as text,
  Sheets as CSV; other files (PDF, Word, Excel, mail...) go through the same text extraction as attachments (`lib/docs.js`). Up to 30 MB per file; the text comes in pages of up to
  100,000 characters (`offset`, `next_offset`, `truncated`).
* `drive_search` / `POST /api/drive/search` / `mesimot drive search "<words>" [--project <id|name>] [--names-only] [--limit N]`: files whose name or text contains the words, below the root
  (or below the project's folder).

With Alex Link as the executor both answer with one Hebrew line ("קריאת מסמכים מתיקיית העבודה אפשרית רק דרך Google Drive").

## Routes

All Google settings routes need the owner's web session (a token gets `403`) and answer with `Cache-Control: no-store`.

| Route | What it does |
|---|---|
| `GET /api/drive/google` | The view: configured, has_secret, connected, email, status, root, redirect_uri, the folder state. |
| `POST /api/drive/google/client` | `{client_id, client_secret}`; an empty secret keeps the stored one. |
| `POST /api/drive/google/connect` | Starts the flow: returns the consent URL. |
| `GET /api/drive/google/callback` | Google's redirect; back to `/settings?c=drive&g=ok` (or `g=denied`, `state`, `exchange`). |
| `GET /api/drive/google/folders` | The folders at the top of My Drive, for the picker. |
| `POST /api/drive/google/root` | `{id}` or `{name}`: the root folder; also makes Google Drive the executor. |
| `POST /api/drive/google/disconnect` | Revoke and forget. |
| `POST /api/drive/executor` | `{executor: "device" \| "google"}`: the executor for new jobs. |

## Tests

`test/drive-google.test.js` runs against a fake Google (`test/helpers/fake-gdrive.js`: the token endpoint, Drive v3 files, the query language, multipart and resumable uploads,
export, trash), never the network: the OAuth exchange and refresh, the root picker, the ancestry guard, save with collisions, mkdir -p, move and rename, delete only after the
owner's yes, list, read and export, search restricted to the root, `invalid_grant` and disconnect, and the routes.
