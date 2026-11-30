"""The work folder (1.3.0): jobs from the server done inside ONE folder the owner picked.

The owner picks a folder in the tray menu ("תיקיית עבודה", usually his OneDrive; Google Drive,
Dropbox or a plain folder work the same way). The cloud client on the PC syncs whatever lands
there; this app never talks to Microsoft, Google or Dropbox.

The server makes JOBS (save / list / mkdir / move / rename / delete). The worker loop
(worker.Engine._drive_loop) fetches them, and this module checks and does each one.
The safety rules are enforced HERE, whatever the server sends:
  * every job is HMAC-signed with the pairing key ("mesimot-drive-v1"); unsigned, badly signed,
    expired or unknown jobs are refused; a delete without the owner's approval is refused;
  * paths are relative to the root only: no absolute paths, drive letters, UNC paths, "." or "..",
    reserved Windows names or forbidden characters; the REAL path (after symlinks and junctions)
    must stay inside the root;
  * nothing is ever overwritten: a name that exists gets " (2)", " (3)", ...;
  * delete only moves the item to the Windows Recycle Bin, never removes it;
  * a saved file is at most 200 MB and must match the sha256 the server signed.

The logic is plain Python (tested on Linux with a temp folder: tests/test_drive.py); the
Windows calls (registry, Recycle Bin, folder picker) are small functions at the end.
Contract: docs/OUTLOOK-INGEST.md, "Work folder (drive jobs)".
"""

import datetime as dt
import hashlib
import hmac
import json
import logging
import os
import re
import urllib.parse

log = logging.getLogger("connector")

SIG_PREFIX = "mesimot-drive-v1"
KINDS = ("save", "list", "mkdir", "move", "rename", "delete")
MAX_SAVE = 200 * 1024 * 1024
MAX_FOLDERS = 500
LIST_LIMIT = 300
MAX_PATH_LEN = 400
CLOCK_SKEW = dt.timedelta(minutes=10)
TMP_PREFIX = ".alexlink-"

RESERVED = re.compile(r"^(con|prn|aux|nul|com[0-9]|lpt[0-9])(\..*)?$", re.IGNORECASE)
BAD_CHARS = re.compile(r'[<>:"|?*\x00-\x1f]')
EXT = re.compile(r"(\.[^.\s/\\]{1,10})$")
HIDDEN = re.compile(r"^(~\$|\.alexlink-)|^(desktop\.ini|thumbs\.db)$", re.IGNORECASE)


class JobError(Exception):
    """A job that cannot be done; `code` is one of the codes in the contract."""

    def __init__(self, code, message):
        super().__init__(message)
        self.code = code
        self.message = message


# ---------------------------------------------------------------- paths (the same rules as lib/drive.js)

def part_error(p):
    """Why one path part is not allowed, or None."""
    if not p:
        return "empty path part"
    if p in (".", ".."):
        return ". or .. in the path"
    if BAD_CHARS.search(p):
        return f"forbidden character in {p!r}"
    if p != p.strip() or p.endswith("."):
        return f"a name may not start or end with a space or end with a dot: {p!r}"
    if RESERVED.match(p):
        return f"{p!r} is a reserved Windows name"
    if len(p) > 255:
        return "name too long"
    return None


def norm_path(value, allow_root=True):
    """'' = the root. Raises JobError('bad_path') on anything that is not a plain relative path."""
    s = str(value if value is not None else "").strip().replace("\\", "/")
    if re.match(r"^[a-zA-Z]:", s) or s.startswith("/"):
        raise JobError("bad_path", f"not a relative path: {s!r}")
    parts = s.split("/")
    if parts and parts[-1] == "":
        parts.pop()
    if not parts:
        if not allow_root:
            raise JobError("bad_path", "no path")
        return ""
    for p in parts:
        err = part_error(p)
        if err:
            raise JobError("bad_path", err)
    out = "/".join(parts)
    if len(out) > MAX_PATH_LEN:
        raise JobError("bad_path", "path too long")
    return out


def check_name(name):
    """A single name (no folders in it)."""
    s = str(name if name is not None else "")
    if "/" in s or "\\" in s:
        raise JobError("bad_path", "a name may not contain / or \\")
    err = part_error(s)
    if err:
        raise JobError("bad_path", err)
    return s


def join_rel(*parts):
    return "/".join(p for p in parts if p)


def numbered(name, n, is_dir=False):
    """'a.pdf', 2 -> 'a (2).pdf'; a folder never has an extension."""
    m = None if is_dir else EXT.search(name)
    if m and m.start() > 0:
        return f"{name[:m.start()]} ({n}){m.group(1)}"
    return f"{name} ({n})"


# ---------------------------------------------------------------- signature

def canonical_json(obj):
    return json.dumps(obj, sort_keys=True, separators=(",", ":"), ensure_ascii=False)


def sig_string(job):
    appr = job.get("approval") or {}
    args_hash = hashlib.sha256(canonical_json(job.get("args")).encode("utf-8")).hexdigest()
    confirm_id = appr.get("confirm_id") or ""
    approved_at = appr.get("approved_at") or ""
    return (f"{SIG_PREFIX}|{job.get('id')}|{job.get('kind')}|{args_hash}|{job.get('created_at')}|"
            f"{job.get('expires_at')}|{confirm_id}|{approved_at}")


def expected_sig(key, job):
    return hmac.new(str(key).encode("utf-8"), sig_string(job).encode("utf-8"), hashlib.sha256).hexdigest()


def parse_iso(value):
    d = dt.datetime.fromisoformat(str(value).replace("Z", "+00:00"))
    if d.tzinfo is None:
        d = d.replace(tzinfo=dt.timezone.utc)
    return d


def verify(job, key, now=None):
    """Raises JobError('refused') when the job must not be done."""
    now = now or dt.datetime.now(dt.timezone.utc)
    if not key:
        raise JobError("refused", "no signing key (pair again)")
    if not isinstance(job, dict):
        raise JobError("refused", "not a job")
    for field in ("id", "kind", "created_at", "expires_at", "sig"):
        if job.get(field) in (None, ""):
            raise JobError("refused", f"missing field {field}")
    if job["kind"] not in KINDS:
        raise JobError("refused", f"unknown kind {job['kind']!r}")
    if not isinstance(job.get("args"), dict):
        raise JobError("refused", "no args")
    appr = job.get("approval")
    if appr is not None and not isinstance(appr, dict):
        raise JobError("refused", "bad approval")
    if not hmac.compare_digest(expected_sig(key, job), str(job["sig"]).lower()):
        raise JobError("refused", "bad signature")
    try:
        created, expires = parse_iso(job["created_at"]), parse_iso(job["expires_at"])
    except (TypeError, ValueError):
        raise JobError("refused", "bad job times")
    if expires < now:
        raise JobError("refused", "the job has expired")
    if created - now > CLOCK_SKEW:
        raise JobError("refused", "the job is from the future")
    if job["kind"] == "delete":
        if not appr or not appr.get("confirm_id") or not appr.get("approved_at"):
            raise JobError("refused", "delete without the owner's approval")
        try:
            approved = parse_iso(appr["approved_at"])
        except (TypeError, ValueError):
            raise JobError("refused", "bad approval time")
        if approved - now > CLOCK_SKEW:
            raise JobError("refused", "approval time is in the future")


# ---------------------------------------------------------------- the folder: kind, label, top-level folders

def _norm(p):
    return os.path.normcase(os.path.normpath(os.path.abspath(p)))


def is_under(path, base):
    """True when path is base or inside it (no symlink resolution: for display/kind only)."""
    if not path or not base:
        return False
    a, b = _norm(path), _norm(base)
    return a == b or a.startswith(b.rstrip(os.sep) + os.sep)


KIND_NAMES = {"onedrive_business": "OneDrive", "onedrive_personal": "OneDrive", "google_drive": "Google Drive",
              "dropbox": "Dropbox"}
GOOGLE_PARTS = {"my drive", "google drive", "shared drives", "האחסון שלי", "мой диск", "общие диски"}


def detect_kind(root, onedrive=None, env=None, dropbox=None):
    """'onedrive_business' | 'onedrive_personal' | 'google_drive' | 'dropbox' | 'local'.
    onedrive: [{"key": "Business1"|"Personal", "UserFolder": ..., ...}] (registry);
    env: os.environ (OneDriveCommercial / OneDriveConsumer); dropbox: [folder paths] (info.json)."""
    env = os.environ if env is None else env
    for acc in onedrive or []:
        if is_under(root, acc.get("UserFolder")):
            return "onedrive_business" if str(acc.get("key", "")).lower().startswith("business") \
                else "onedrive_personal"
    if is_under(root, env.get("OneDriveCommercial")):
        return "onedrive_business"
    if is_under(root, env.get("OneDriveConsumer")):
        return "onedrive_personal"
    for d in dropbox or []:
        if is_under(root, d):
            return "dropbox"
    parts = [p.lower() for p in re.split(r"[\\/]+", os.path.abspath(root)) if p]
    if any(p in GOOGLE_PARTS for p in parts):
        return "google_drive"
    if any(p == "dropbox" or p.startswith("dropbox (") for p in parts):
        return "dropbox"
    return "local"


def label_of(root):
    """The folder's own name; never the full path (the server does not need where it is)."""
    name = os.path.basename(os.path.normpath(root))
    return name or os.path.splitdrive(root)[0] or str(root)


def top_folders(root):
    """(names of the folders directly under root, truncated). Skips hidden helpers and links."""
    names = []
    with os.scandir(root) as it:
        for e in it:
            if HIDDEN.search(e.name) or _is_link(e):
                continue
            try:
                if e.is_dir(follow_symlinks=False):
                    names.append(e.name)
            except OSError:
                continue
    names.sort(key=str.casefold)
    return names[:MAX_FOLDERS], len(names) > MAX_FOLDERS


def _is_link(entry):
    try:
        if entry.is_symlink():
            return True
        j = getattr(entry, "is_junction", None)  # Python 3.12+
        return bool(j and j())
    except OSError:
        return True


def state(root, onedrive=None, env=None, dropbox=None):
    """The body of POST /drive/state."""
    if not root:
        return {"configured": False, "label": "", "kind": "local", "exists": False, "writable": False,
                "folders": [], "truncated": False}
    exists = os.path.isdir(root)
    folders, truncated = [], False
    if exists:
        try:
            folders, truncated = top_folders(root)
        except OSError as e:
            log.warning("work folder: cannot list the root: %s", e)
            truncated = True  # an incomplete list must not clear the project mapping
    return {"configured": True, "label": label_of(root), "kind": detect_kind(root, onedrive, env, dropbox),
            "exists": exists, "writable": exists and os.access(root, os.W_OK),
            "folders": folders, "truncated": truncated}


# ---------------------------------------------------------------- OneDrive link (Business only, else None)

SP_ENDPOINT = re.compile(r"^https://([a-z0-9-]+)-my\.sharepoint\.com/personal/([^/?#]+)/_api/?$", re.IGNORECASE)


def onedrive_link(full_path, accounts):
    """https://<tenant>-my.sharepoint.com/personal/<user>/Documents/<path below UserFolder>, or None.
    Only for a Business account whose ServiceEndpointUri has exactly that form; no guessed links."""
    for acc in accounts or []:
        if not str(acc.get("key", "")).lower().startswith("business"):
            continue
        base = acc.get("UserFolder")
        m = SP_ENDPOINT.match(str(acc.get("ServiceEndpointUri") or ""))
        if not m or not base or not is_under(full_path, base) or _norm(full_path) == _norm(base):
            continue
        rel = os.path.relpath(os.path.abspath(full_path), os.path.abspath(base))
        parts = [urllib.parse.quote(p, safe="") for p in re.split(r"[\\/]+", rel) if p]
        if not parts or ".." in parts:
            continue
        return f"https://{m.group(1).lower()}-my.sharepoint.com/personal/{m.group(2)}/Documents/" + "/".join(parts)
    return None


# ---------------------------------------------------------------- doing a job

def _real(p):
    return os.path.normcase(os.path.realpath(p))


def os_error_code(e):
    if isinstance(e, FileNotFoundError):
        return "not_found"
    if getattr(e, "winerror", None) in (32, 33):  # sharing / lock violation: open in another program
        return "locked"
    return "io_error"


def _rename_noclobber(src, dst):
    """Moves src to dst; raises FileExistsError instead of replacing anything."""
    if os.name == "nt":
        os.rename(src, dst)  # MoveFileEx without REPLACE_EXISTING: fails when dst exists
        return
    if os.path.lexists(dst):
        raise FileExistsError(dst)
    if os.path.isdir(src) and not os.path.islink(src):
        os.rename(src, dst)
    else:
        os.link(src, dst)  # fails when dst exists (atomic on POSIX)
        os.unlink(src)


class Folder:
    """One job's view of the work folder.

    fetch(job) -> iterable of byte chunks (the save download); recycle(path) moves one item to the
    Recycle Bin; accounts: the OneDrive registry accounts (for the link)."""

    def __init__(self, root, fetch=None, recycle=None, accounts=None):
        if not root:
            raise JobError("no_root", "no work folder is set")
        if not os.path.isdir(root):
            raise JobError("root_missing", "the work folder does not exist")
        self.root = os.path.abspath(root)
        self.root_real = _real(self.root)
        self.fetch = fetch
        self.recycle = recycle
        self.accounts = accounts

    # -- paths

    def inside(self, full):
        r = _real(full)
        return r == self.root_real or r.startswith(self.root_real.rstrip(os.sep) + os.sep)

    def full(self, rel):
        """rel must already be normalised. Raises outside_root when the real path leaves the root."""
        p = os.path.join(self.root, *rel.split("/")) if rel else self.root
        if not self.inside(p):
            raise JobError("outside_root", "the path leaves the work folder")
        return p

    def ensure_dir(self, rel):
        """Creates the folders of rel one by one (each checked); returns (full path, created)."""
        cur, created = self.root, False
        for part in (rel.split("/") if rel else []):
            cur = os.path.join(cur, part)
            if not os.path.lexists(cur):
                try:
                    os.mkdir(cur)
                    created = True
                except FileExistsError:
                    created = False
            else:
                created = False
            if not self.inside(cur):
                raise JobError("outside_root", "the path leaves the work folder")
            if not os.path.isdir(cur):
                raise JobError("bad_path", f"{part!r} is a file, not a folder")
        return cur, created

    def place(self, src, dir_full, name, is_dir=False):
        """Moves src into dir_full under name, or name (2), (3), ...; returns the final name."""
        for n in range(1, 1000):
            cand = name if n == 1 else numbered(name, n, is_dir)
            if len(cand) > 255:
                break
            dst = os.path.join(dir_full, cand)
            if os.path.lexists(dst):
                continue
            try:
                _rename_noclobber(src, dst)
                return cand
            except FileExistsError:
                continue
        raise JobError("io_error", "no free name")

    # -- the kinds

    def do(self, job):
        kind = job["kind"]
        return getattr(self, "do_" + kind)(job, job.get("args") or {})

    def do_save(self, job, a):
        rel_dir = norm_path(a.get("dir", ""))
        name = check_name(a.get("name"))
        try:
            size = int(a.get("size"))
        except (TypeError, ValueError):
            raise JobError("refused", "no size")
        want_sha = str(a.get("sha256") or "").lower()
        if not re.fullmatch(r"[0-9a-f]{64}", want_sha):
            raise JobError("refused", "no sha256")
        if size < 0 or size > MAX_SAVE:
            raise JobError("too_big", "the file is larger than 200 MB")
        dir_full, _ = self.ensure_dir(rel_dir)
        tmp = os.path.join(dir_full, f"{TMP_PREFIX}{int(job['id'])}.tmp")
        h, n = hashlib.sha256(), 0
        try:
            with open(tmp, "wb") as fh:
                chunks = None
                while True:
                    try:  # only the download's own errors are "download_failed"; writing errors stay OSError
                        if chunks is None:
                            chunks = iter(self.fetch(job))
                        chunk = next(chunks)
                    except StopIteration:
                        break
                    except JobError:
                        raise
                    except Exception as e:
                        raise JobError("download_failed", f"download failed: {str(e)[:200]}")
                    if not chunk:
                        continue
                    n += len(chunk)
                    if n > MAX_SAVE:
                        raise JobError("too_big", "the file is larger than 200 MB")
                    if n > size:
                        raise JobError("sha_mismatch", "more bytes than expected")
                    h.update(chunk)
                    fh.write(chunk)
            if n != size or h.hexdigest() != want_sha:
                raise JobError("sha_mismatch", "the downloaded file does not match its sha256")
            final = self.place(tmp, dir_full, name)
        except BaseException:
            try:
                os.unlink(tmp)
            except OSError:
                pass
            raise
        full = os.path.join(dir_full, final)
        return {"path": join_rel(rel_dir, final), "name": final, "size": n, "sha256": want_sha,
                "web_url": onedrive_link(full, self.accounts)}

    def do_list(self, job, a):
        rel = norm_path(a.get("path", ""))
        try:
            limit = max(1, min(int(a.get("limit") or LIST_LIMIT), LIST_LIMIT))
        except (TypeError, ValueError):
            limit = LIST_LIMIT
        full = self.full(rel)
        if not os.path.isdir(full):
            raise JobError("not_found", "no such folder")
        entries = []
        with os.scandir(full) as it:
            for e in it:
                if HIDDEN.search(e.name) or _is_link(e):
                    continue
                try:
                    st = e.stat(follow_symlinks=False)
                    is_dir = e.is_dir(follow_symlinks=False)
                except OSError:
                    continue
                modified = dt.datetime.fromtimestamp(st.st_mtime, dt.timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")
                entries.append({"name": e.name, "dir": is_dir, "size": None if is_dir else st.st_size,
                                "modified": modified})
        entries.sort(key=lambda x: (not x["dir"], x["name"].casefold()))
        return {"path": rel, "entries": entries[:limit], "total": len(entries), "truncated": len(entries) > limit}

    def do_mkdir(self, job, a):
        rel = norm_path(a.get("path"), allow_root=False)
        self.full(rel)
        _, created = self.ensure_dir(rel)
        return {"path": rel, "created": created}

    def _existing(self, rel):
        full = self.full(rel)
        if not os.path.lexists(full):
            raise JobError("not_found", "no such file or folder")
        return full

    def do_move(self, job, a):
        src_rel = norm_path(a.get("from"), allow_root=False)
        to_rel = norm_path(a.get("to_dir", ""))
        src = self._existing(src_rel)
        is_dir = os.path.isdir(src)
        src_real = _real(src)
        dst_real = _real(os.path.join(self.root, *to_rel.split("/")) if to_rel else self.root)
        if is_dir and (dst_real == src_real or dst_real.startswith(src_real.rstrip(os.sep) + os.sep)):
            raise JobError("bad_path", "cannot move a folder into itself")
        if _real(os.path.dirname(src)) == dst_real:
            return {"from": src_rel, "path": src_rel}  # already there
        dir_full, _ = self.ensure_dir(to_rel)
        final = self.place(src, dir_full, os.path.basename(src), is_dir)
        return {"from": src_rel, "path": join_rel(to_rel, final)}

    def do_rename(self, job, a):
        src_rel = norm_path(a.get("path"), allow_root=False)
        name = check_name(a.get("name"))
        src = self._existing(src_rel)
        parent_rel = src_rel.rsplit("/", 1)[0] if "/" in src_rel else ""
        old = os.path.basename(src)
        if name == old:
            return {"from": src_rel, "path": src_rel}
        parent = os.path.dirname(src)
        if os.path.normcase(name) == os.path.normcase(old):
            os.rename(src, os.path.join(parent, name))  # only the letter case changes
            final = name
        else:
            final = self.place(src, parent, name, os.path.isdir(src))
        return {"from": src_rel, "path": join_rel(parent_rel, final)}

    def do_delete(self, job, a):
        rel = norm_path(a.get("path"), allow_root=False)
        full = self._existing(rel)
        if not self.recycle:
            raise JobError("recycle_failed", "the Recycle Bin is not available")
        try:
            self.recycle(full)
        except JobError:
            raise
        except Exception as e:
            raise JobError("recycle_failed", f"recycle failed: {str(e)[:200]}")
        if os.path.lexists(full):
            raise JobError("recycle_failed", "the item is still there")
        return {"path": rel, "recycled": True}


def execute(job, key, root, fetch=None, recycle=None, accounts=None, now=None):
    """Checks and does one job. Returns the body of POST /drive/jobs/:id/result. Never raises."""
    try:
        verify(job, key, now)
        result = Folder(root, fetch=fetch, recycle=recycle, accounts=accounts).do(job)
        return {"ok": True, "result": result}
    except JobError as e:
        return {"ok": False, "code": e.code, "error": e.message[:300]}
    except OSError as e:
        return {"ok": False, "code": os_error_code(e), "error": f"{type(e).__name__}: {str(e)[:250]}"}
    except Exception as e:  # a bug must not stop the loop; the server still gets an answer
        log.exception("work folder job %s failed", job.get("id") if isinstance(job, dict) else "?")
        return {"ok": False, "code": "io_error", "error": f"{type(e).__name__}: {str(e)[:250]}"}


# ---------------------------------------------------------------- Windows (small, not testable on Linux)

def onedrive_accounts():
    """HKCU\\Software\\Microsoft\\OneDrive\\Accounts\\*: [{key, UserFolder, DisplayName, ServiceEndpointUri}]."""
    try:
        import winreg
    except ImportError:
        return []
    out = []
    base = r"Software\Microsoft\OneDrive\Accounts"
    try:
        with winreg.OpenKey(winreg.HKEY_CURRENT_USER, base) as k:
            i = 0
            while True:
                try:
                    sub = winreg.EnumKey(k, i)
                except OSError:
                    break
                i += 1
                acc = {"key": sub}
                try:
                    with winreg.OpenKey(k, sub) as s:
                        for v in ("UserFolder", "DisplayName", "ServiceEndpointUri"):
                            try:
                                acc[v] = str(winreg.QueryValueEx(s, v)[0])
                            except OSError:
                                pass
                except OSError:
                    continue
                if acc.get("UserFolder"):
                    out.append(acc)
    except OSError:
        return []
    return out


def dropbox_folders():
    """The Dropbox folders from %LOCALAPPDATA% / %APPDATA% \\Dropbox\\info.json."""
    out = []
    for env in ("LOCALAPPDATA", "APPDATA"):
        base = os.environ.get(env)
        if not base:
            continue
        try:
            with open(os.path.join(base, "Dropbox", "info.json"), encoding="utf-8") as fh:
                info = json.load(fh)
        except (OSError, ValueError):
            continue
        for v in (info or {}).values():
            if isinstance(v, dict) and v.get("path"):
                out.append(v["path"])
    return out


FO_DELETE = 3
FOF_SILENT = 0x0004
FOF_NOCONFIRMATION = 0x0010
FOF_ALLOWUNDO = 0x0040
FOF_NOERRORUI = 0x0400
FOF_WANTNUKEWARNING = 0x4000
DRIVE_FIXED = 3


def recycle(path):
    """Moves one file or folder to the Windows Recycle Bin (SHFileOperation, FOF_ALLOWUNDO).
    FOF_WANTNUKEWARNING: if Windows could only delete it for good, it asks the owner first
    (and "no" fails the job). Only on a fixed local drive (others have no Recycle Bin)."""
    import ctypes
    from ctypes import wintypes

    full = os.path.abspath(path)
    drive = os.path.splitdrive(full)[0]
    if not drive or drive.startswith("\\\\"):
        raise JobError("recycle_failed", "not on a local drive")
    if ctypes.windll.kernel32.GetDriveTypeW(drive + "\\") != DRIVE_FIXED:
        raise JobError("recycle_failed", "not on a fixed local drive")

    class SHFILEOPSTRUCTW(ctypes.Structure):
        _fields_ = [("hwnd", wintypes.HWND), ("wFunc", wintypes.UINT), ("pFrom", wintypes.LPCWSTR),
                    ("pTo", wintypes.LPCWSTR), ("fFlags", ctypes.c_ushort), ("fAnyOperationsAborted", wintypes.BOOL),
                    ("hNameMappings", ctypes.c_void_p), ("lpszProgressTitle", wintypes.LPCWSTR)]

    op = SHFILEOPSTRUCTW()
    op.hwnd = None
    op.wFunc = FO_DELETE
    op.pFrom = full + "\0"  # ctypes adds the second NUL
    op.pTo = None
    op.fFlags = FOF_ALLOWUNDO | FOF_NOCONFIRMATION | FOF_SILENT | FOF_NOERRORUI | FOF_WANTNUKEWARNING
    rc = ctypes.windll.shell32.SHFileOperationW(ctypes.byref(op))
    if rc != 0:
        raise JobError("recycle_failed", f"SHFileOperation error 0x{rc & 0xFFFFFFFF:x}")
    if op.fAnyOperationsAborted:
        raise JobError("recycle_failed", "the deletion was cancelled")


def pick_folder(hwnd=None, title="בחר תיקיית עבודה"):
    """The Windows folder picker (SHBrowseForFolderW); returns the chosen path or None."""
    import ctypes
    from ctypes import wintypes

    class BROWSEINFOW(ctypes.Structure):
        _fields_ = [("hwndOwner", wintypes.HWND), ("pidlRoot", ctypes.c_void_p),
                    ("pszDisplayName", wintypes.LPWSTR), ("lpszTitle", wintypes.LPCWSTR),
                    ("ulFlags", wintypes.UINT), ("lpfn", ctypes.c_void_p), ("lParam", wintypes.LPARAM),
                    ("iImage", ctypes.c_int)]

    shell32, ole32 = ctypes.windll.shell32, ctypes.windll.ole32
    shell32.SHBrowseForFolderW.restype = ctypes.c_void_p
    shell32.SHBrowseForFolderW.argtypes = [ctypes.POINTER(BROWSEINFOW)]
    shell32.SHGetPathFromIDListW.argtypes = [ctypes.c_void_p, wintypes.LPWSTR]
    ole32.CoTaskMemFree.argtypes = [ctypes.c_void_p]
    ole32.CoInitialize(None)  # the new-style dialog needs COM in this thread (S_FALSE when already on)
    display = ctypes.create_unicode_buffer(260)
    bi = BROWSEINFOW()
    bi.hwndOwner = hwnd or None
    bi.pszDisplayName = ctypes.cast(display, wintypes.LPWSTR)
    bi.lpszTitle = title
    bi.ulFlags = 0x0001 | 0x0040  # BIF_RETURNONLYFSDIRS | BIF_NEWDIALOGSTYLE
    pidl = shell32.SHBrowseForFolderW(ctypes.byref(bi))
    if not pidl:
        return None
    try:
        buf = ctypes.create_unicode_buffer(260)
        ok = shell32.SHGetPathFromIDListW(pidl, buf)
        return buf.value if ok and buf.value else None
    finally:
        ole32.CoTaskMemFree(pidl)
