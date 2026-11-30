"""Mail presence: tells the server which mails of the last N days are still in Outlook.

POST /ingest/mail-presence with, per ordinary mail folder, the entry_id and
internet_message_id of every mail since `since`, plus the ids in Deleted Items.
The server marks mails that vanished from every folder as deleted and treats a
mail found in another folder as moved. Outlook is only read (folder tables, no items opened).

Sent only when every folder was read without a COM error ("complete": true);
on any error nothing is sent.
"""

import datetime as dt
import gzip
import json
import logging

from . import outlook_connector as oc

log = logging.getLogger("connector")

DAYS = 14
MARGIN = dt.timedelta(days=1)   # list a day more than `since`, so no boundary mail looks deleted
GZIP_FROM = 32 * 1024

OL_MAIL_ITEM = 0
OL_FOLDER_DELETED = 3
OL_FOLDER_OUTBOX = 4
OL_FOLDER_SENT = 5
OL_FOLDER_INBOX = 6
OL_FOLDER_DRAFTS = 16
OL_FOLDER_CONFLICTS = 19
OL_FOLDER_SYNC_ISSUES = 20
OL_FOLDER_LOCAL_FAILURES = 21
OL_FOLDER_SERVER_FAILURES = 22
OL_FOLDER_JUNK = 23
SKIPPED = (OL_FOLDER_OUTBOX, OL_FOLDER_DRAFTS, OL_FOLDER_CONFLICTS, OL_FOLDER_SYNC_ISSUES,
           OL_FOLDER_LOCAL_FAILURES, OL_FOLDER_SERVER_FAILURES, OL_FOLDER_JUNK)


class NotSupported(Exception):
    """The server has no /ingest/mail-presence yet (404)."""


class Standby(Exception):
    """The server answered 409: this computer is in standby."""


def _default_id(ns, kind):
    try:
        return ns.GetDefaultFolder(kind).EntryID
    except Exception:
        return None  # e.g. no Junk folder in this profile


def _rows(folder, field, since_local):
    """(entry_id, internet_message_id) of the mails in one folder from since_local on.
    Raises on a COM error, so the caller sends nothing."""
    flt = f"[{field}] >= '{oc.jet_date(since_local)}'"
    table = folder.GetTable(flt, 0)  # 0 = olUserItems
    table.Columns.RemoveAll()
    table.Columns.Add("EntryID")
    table.Columns.Add(oc.PR_INTERNET_MESSAGE_ID)
    out = []
    while not table.EndOfTable:
        row = table.GetNextRow()
        vals = row.GetValues()
        mid = vals[1] if len(vals) > 1 else None
        out.append({"entry_id": str(vals[0]), "internet_message_id": str(mid) if mid else None})
    return out


def collect(ns, now=None):
    """The request body. Raises on any COM error."""
    now = now or dt.datetime.now(oc.LOCAL_TZ)
    since = (now - dt.timedelta(days=DAYS)).replace(microsecond=0)
    list_from = since - MARGIN
    inbox = ns.GetDefaultFolder(OL_FOLDER_INBOX)
    store = inbox.Store
    inbox_id = inbox.EntryID
    sent_id = _default_id(ns, OL_FOLDER_SENT)
    deleted_id = _default_id(ns, OL_FOLDER_DELETED)
    skipped = {i for i in (_default_id(ns, k) for k in SKIPPED) if i}
    try:
        skipped |= {f.EntryID for f in oc.iter_items(store.GetSearchFolders())}
    except Exception:
        pass

    folders, deleted_items = [], []

    def walk(folder, name, field):
        if oc.safe(lambda: folder.DefaultItemType) == OL_MAIL_ITEM:
            mails = _rows(folder, field, list_from)
            if mails or name in ("inbox", "sent"):  # empty folders add nothing
                folders.append({"folder": name, "mails": mails})
        for sub in oc.iter_items(folder.Folders):
            if sub.EntryID not in skipped and sub.EntryID != deleted_id:
                walk(sub, name + "/" + sub.Name, field)

    root = store.GetRootFolder()
    for top in oc.iter_items(root.Folders):
        fid = top.EntryID
        if fid in skipped:
            continue
        if fid == deleted_id:
            deleted_items = _rows(top, "ReceivedTime", list_from)
            continue
        if fid == inbox_id:
            walk(top, "inbox", "ReceivedTime")
        elif fid == sent_id:
            walk(top, "sent", "SentOn")
        else:
            walk(top, top.Name, "ReceivedTime")
    if not any(f["folder"] == "inbox" for f in folders):
        raise RuntimeError("Inbox was not found under the store root")
    return {
        "store": store.DisplayName,
        "scope": "recent",
        "since": oc.iso(since),
        "complete": True,
        "folders": folders,
        "deleted_items": deleted_items,
    }


def post(session, server_url, body, timeout=120):
    """POST the body; returns the server's JSON. Raises NotSupported (404), Standby (409),
    PermissionError (401), or RuntimeError for other answers."""
    raw = json.dumps(body, ensure_ascii=False, separators=(",", ":")).encode("utf-8")
    headers = {"Content-Type": "application/json"}
    if len(raw) >= GZIP_FROM:
        raw = gzip.compress(raw)
        headers["Content-Encoding"] = "gzip"
    r = session.post(server_url.rstrip("/") + "/ingest/mail-presence", data=raw,
                     headers=headers, timeout=timeout)
    if r.status_code == 404:
        raise NotSupported()
    if r.status_code == 409:
        raise Standby()
    if r.status_code == 401:
        raise PermissionError("device token rejected")
    if r.status_code != 200:
        err = oc.safe(lambda: r.json().get("error")) or r.text[:200]
        raise RuntimeError(f"HTTP {r.status_code}: {err}")
    return oc.safe(r.json, {}) or {}


def run(session, server_url):
    """One pass (own COM apartment). Returns the server's answer, or None when Outlook is closed."""
    if not oc.outlook_running():
        return None
    import pythoncom
    import win32com.client
    pythoncom.CoInitialize()
    try:
        ns = win32com.client.Dispatch("Outlook.Application").GetNamespace("MAPI")
        body = collect(ns)
    finally:
        pythoncom.CoUninitialize()
    n = sum(len(f["mails"]) for f in body["folders"])
    answer = post(session, server_url, body)
    log.info("mail presence: %d mails in %d folders, %d in Deleted Items -> checked %s, "
             "removed %s, moved %s%s", n, len(body["folders"]), len(body["deleted_items"]),
             answer.get("checked"), answer.get("removed"), answer.get("moved"),
             " — HELD, the server asks the owner" if answer.get("held") else "")
    return answer
