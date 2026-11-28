# Updates and releases

This page has two parts: how an installation receives updates (for the owner), and how a maintainer publishes a release.

The code is `lib/updater.js`, the command is `mesimot update`, the release script is `scripts/release.sh`, and the changelog is `CHANGELOG.md`.

## For the owner: how updates arrive

A release is a git tag `vX.Y.Z` on the `main` branch of the GitHub repository, with a section in `CHANGELOG.md`. The system version is the `version` in `package.json`. The first release is `v0.1.0`.

Every night at **04:20** (the user timer `mesimot-update.timer`, in the time zone of your configuration) the server runs `mesimot update run`. What happens then depends on the **policy**.

| Policy | What the nightly run does |
|---|---|
| `auto` (the default) | Looks for a new release. If there is one, installs it. If the install fails the health check, it goes back to the old version and does not try the same version again. |
| `notify` | Looks for a new release and sends **one** chat message (also in Telegram) for each new version, with the changes. You press "עדכן עכשיו" when you want it. |
| `off` | Does nothing. You can still press "בדוק עכשיו" yourself. |

**[Browser]** Settings, "עדכונים" shows your version, the newest version, the state, what is new (the Hebrew part of the changelog), and the result of the last update. There you choose the policy, press "בדוק עכשיו", and press "עדכן עכשיו". The update buttons and the policy are for the owner's web session only: the assistant has no update tools and the command is refused to it.

**[Terminal]**

```bash
mesimot update status     # what the server knows now, and the policy
mesimot update check      # ask GitHub now
mesimot update apply      # install the newest release now (only when the state is "available")
mesimot update apply --tag v0.2.0
mesimot update run        # what the nightly timer does, by the policy
```

### States

`mesimot update status` and the Settings page show one of:

| State | Meaning |
|---|---|
| `up_to_date` | You have the newest release. |
| `available` | A newer release exists and this checkout can be moved to it. |
| `development` | This checkout is the maintainer's own. It is **never** updated by this code. A checkout is `development` when it has local commits that no `origin/*` branch has, when a newer tag is not a fast-forward of your commit, or when `git config mesimot.development true` is set (maintainers set this on their own checkout). A plain clone of `main` between two releases has no local commits and updates normally. |
| `blocked` | A newer release exists, but you changed tracked files, so the update would overwrite your work. The result lists the files. Untracked files, your configuration, memory, data and files are never a problem. |
| `no_release` | The repository has no release tag yet. |
| `error` | The check could not finish, usually no network to GitHub. It shows the error and keeps the earlier verdict. |

Only tags that look like `vX.Y.Z` count. A tag with a suffix such as `v1.0.0-rc1` is ignored.

### What an update does

It always runs under the deploy lock (`flock /tmp/mesimot-deploy.lock`), so it never overlaps a deploy. It runs as the service user. From the site it starts as a separate unit, so it survives the restart of the site.

1. Remember the current commit.
2. `git merge --ff-only vX.Y.Z`. A release is only ever a fast-forward.
3. If `package-lock.json` changed: `npm ci`. If a `requirements*.txt` changed and the venv exists: `pip install`.
4. If `deploy/systemd/` changed: render the units again with `deploy/units.sh`, reload systemd and enable any new timer.
5. Render the assistant's instructions again (`node bin/mesimot render-agent`).
6. `scripts/deploy.sh <previous commit>`. It makes an encrypted database backup, restarts the services, and runs the health check: a real browser test of the site plus the main API calls. If the check fails, it returns the tree to the previous commit and restarts. The updater then also restores the previous dependencies and units.
7. Save the result (version, ok or rolled back, the tail of the log) under "העדכון האחרון".
8. Tell you in the chat, and so in Telegram: "עודכנתי לגרסה X.Y.Z" with the Hebrew changes, or after a rollback "העדכון לגרסה X.Y.Z נכשל בבדיקה וחזרתי לגרסה הקודמת".
9. Look for an Alex Link installer (below).

Your configuration (`config/`), the assistant's memory (`agent/memory/`), the database, files, backups and the env file are not tracked by git and are never touched.

The health check opens the site in Chrome, so Chrome must be installed (see [SETUP.md](SETUP.md)); otherwise every update rolls back.

### Alex Link with an update

After a successful update, the server looks at the GitHub Release of the new tag. This needs access to github.com. If the release has `alexlink-latest.json` and `AlexLink-Setup-<version>.exe`:

1. It downloads both.
2. It checks the sha256, the size and the **Ed25519 signature** against the public key that is built into `connector/windows/src/alexconn/version.py` (the same check the Windows program makes).
3. Only then does it publish the installer to `data/connector/`, as `mesimot connector publish` does. Connected Alex Link programs update themselves from it.

A missing, incomplete or badly signed file is never published. If the release has no such file, nothing happens. The result is recorded in the last-update record.

## For the maintainer: publishing a release

Requirements: you are on `main`, the tree is clean, and the tests pass. For the GitHub Release you need `gh` logged in (`gh auth login`).

### 1. Write the changelog section

Add a section at the top of `CHANGELOG.md`, newest first. The heading is `## X.Y.Z - YYYY-MM-DD`. Each section has an English part and a Hebrew part, each a list of `- ` lines:

```markdown
## 0.2.0 - 2027-01-15

### English
- Short, plain sentence about what changed for the owner.

### עברית
- משפט קצר ופשוט על מה שהשתנה עבור הבעלים.
```

Write for the **owner**, in plain words: what changed for them, not how the code changed. The site shows only the Hebrew part, and the update message sends it to the owner's chat. The whole section, both languages, becomes the notes of the GitHub Release.

### 2. Run the release script

```bash
scripts/release.sh 0.2.0           # check, bump, commit, tag; does NOT push
scripts/release.sh 0.2.0 --push    # the same, then push main and the tag, and create the GitHub Release
```

The script does these things in order:

1. Checks that the current branch is `main`, that nothing tracked is modified (only `CHANGELOG.md` may be uncommitted: it goes into the release commit), that the tag does not exist, that `CHANGELOG.md` has a section for this version, and that the version is newer than the last release tag.
2. Runs the whole test suite. If any test fails, there is no release.
3. Sets `version` in `package.json` and `package-lock.json` (nothing to do when it is already that version, as for `0.1.0`).
4. Commits "Release X.Y.Z" and creates the annotated tag `vX.Y.Z`, whose message holds the changelog section.
5. Without `--push`, prints the command to publish: `git push origin main vX.Y.Z`.
6. With `--push`: pushes, and if `gh` is logged in creates the GitHub Release "Alex Tasks X.Y.Z" with the changelog as the notes. If `gh` is not logged in, the tag is pushed and the script tells you to create the release by hand.

Pushing the tag is what makes installations see the release.

### 3. Alex Link assets

Alex Link has its own version, in `connector/windows/src/alexconn/version.py`. Its installer is attached to the system release that ships it. To attach it:

1. On Windows build the installer **and sign it** with the offline update key: `.\build.ps1 -SignKey <keyfile>` (see `connector/windows/README.md`). This writes `AlexLink-Setup-<version>.exe.sig`.
2. Copy both files to the server and run `mesimot connector publish AlexLink-Setup-<version>.exe`. It refuses a file with a missing or wrong signature, and writes `data/connector/latest.json`.
3. Run `scripts/release.sh X.Y.Z --push`. If `data/connector/AlexLink-Setup-<version>.exe` exists for the version in `version.py` and `latest.json` has the same version and a signature, the release gets two assets: the installer and `alexlink-latest.json` (version, sha256, size, signature). Otherwise it says so and attaches nothing.

The private update key is never on a server and never in the repository.

### 4. Mark your own checkout

On the checkout you develop in, tell the updater to leave it alone:

```bash
git config mesimot.development true
```

Without it, the checkout would count as `development` anyway while it has unpushed commits, but would become `available` once everything is pushed and a newer release exists.

### Rules for a release

* The repository is public. Nothing private goes in the changelog, tags or release notes.
* Never move or delete a tag after it is pushed: installations rely on it.
* Only fast-forwards: a release is always a later commit on `main`.
