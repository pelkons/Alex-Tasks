"""Mail presence (1.2.0): the folder walk, the POST and its answers, the retry after 404."""
import gzip
import json
import sys
import threading
import time
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from alexconn import presence, worker  # noqa: E402

# ---------------------------------------------------------------- a fake Outlook


class Coll:
    def __init__(self, items):
        self.items, self.i = list(items), 0

    def GetFirst(self):
        self.i = 0
        return self.GetNext()

    def GetNext(self):
        if self.i >= len(self.items):
            return None
        self.i += 1
        return self.items[self.i - 1]


class Row:
    def __init__(self, vals):
        self.vals = vals

    def GetValues(self):
        return self.vals


class Columns:
    def RemoveAll(self):
        pass

    def Add(self, name):
        pass


class Table:
    def __init__(self, rows):
        self.rows, self.Columns = list(rows), Columns()

    @property
    def EndOfTable(self):
        return not self.rows

    def GetNextRow(self):
        return Row(self.rows.pop(0))


class Folder:
    def __init__(self, eid, name, mails=(), subs=(), item_type=0, fail=False):
        self.EntryID, self.Name, self.DefaultItemType = eid, name, item_type
        self.mails, self.subs, self.fail = list(mails), list(subs), fail
        self.filters = []

    @property
    def Folders(self):
        return Coll(self.subs)

    def GetTable(self, flt, kind):
        if self.fail:
            raise RuntimeError("COM error")
        self.filters.append(flt)
        return Table([(m, f"<{m}@x>") for m in self.mails])


class Store:
    DisplayName = "me@example.com"

    def __init__(self, root):
        self.root = root

    def GetRootFolder(self):
        return self.root

    def GetSearchFolders(self):
        return Coll([])


def fake_ns(fail_in=None):
    sub = Folder("F-SUB", "Projects", ["m4"])
    inbox = Folder("F-IN", "Inbox", ["m1", "m2"], [sub])
    sent = Folder("F-SENT", "Sent Items", ["m3"])
    deleted = Folder("F-DEL", "Deleted Items", ["d1"])
    junk = Folder("F-JUNK", "Junk Email", ["j1"])
    drafts = Folder("F-DRAFT", "Drafts", ["x1"])
    cal = Folder("F-CAL", "Calendar", ["c1"], item_type=1)
    empty = Folder("F-EMPTY", "Old", [])
    archive = Folder("F-ARC", "Archive", ["m5"], fail=(fail_in == "Archive"))
    root = Folder("F-ROOT", "Top", [], [inbox, sent, deleted, junk, drafts, cal, empty, archive])
    by_kind = {6: inbox, 5: sent, 3: deleted, 23: junk, 16: drafts}
    store = Store(root)
    inbox.Store = store

    class NS:
        def GetDefaultFolder(self, kind):
            if kind in by_kind:
                return by_kind[kind]
            raise RuntimeError("no such folder")

    return NS(), {"inbox": inbox, "sent": sent}


class Collect(unittest.TestCase):
    def test_body(self):
        ns, f = fake_ns()
        b = presence.collect(ns)
        self.assertEqual(b["store"], "me@example.com")
        self.assertEqual(b["scope"], "recent")
        self.assertTrue(b["complete"])
        self.assertRegex(b["since"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d[+-]\d\d:\d\d$")
        got = {x["folder"]: [m["entry_id"] for m in x["mails"]] for x in b["folders"]}
        self.assertEqual(got, {"inbox": ["m1", "m2"], "inbox/Projects": ["m4"],
                               "sent": ["m3"], "Archive": ["m5"]})
        self.assertEqual(b["deleted_items"], [{"entry_id": "d1", "internet_message_id": "<d1@x>"}])
        self.assertEqual(b["folders"][0]["mails"][0], {"entry_id": "m1", "internet_message_id": "<m1@x>"})
        self.assertIn("[SentOn] >=", f["sent"].filters[0])
        self.assertIn("[ReceivedTime] >=", f["inbox"].filters[0])

    def test_any_com_error_sends_nothing(self):
        ns, _ = fake_ns(fail_in="Archive")
        with self.assertRaises(RuntimeError):
            presence.collect(ns)


# ---------------------------------------------------------------- a fake server


class Server:
    def __init__(self):
        self.code, self.answer, self.bodies, self.headers = 200, {}, [], []
        me = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def do_POST(self):
                raw = self.rfile.read(int(self.headers.get("Content-Length") or 0))
                if self.headers.get("Content-Encoding") == "gzip":
                    raw = gzip.decompress(raw)
                me.bodies.append(json.loads(raw))
                me.headers.append(dict(self.headers))
                b = json.dumps(me.answer).encode()
                self.send_response(me.code)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(b)))
                self.end_headers()
                self.wfile.write(b)

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class Post(unittest.TestCase):
    def setUp(self):
        self.srv = Server()
        import requests
        self.s = requests.Session()

    def tearDown(self):
        self.srv.close()

    def test_ok(self):
        self.srv.answer = {"checked": 3, "removed": 1, "moved": 0, "held": False}
        body = {"store": "s", "folders": [], "deleted_items": []}
        self.assertEqual(presence.post(self.s, self.srv.url, body)["removed"], 1)
        self.assertEqual(self.srv.bodies, [body])
        self.assertNotIn("Content-Encoding", self.srv.headers[0])

    def test_big_body_is_gzipped(self):
        mails = [{"entry_id": "E" * 48, "internet_message_id": f"<{i}@x>"} for i in range(1000)]
        body = {"folders": [{"folder": "inbox", "mails": mails}]}
        presence.post(self.s, self.srv.url, body)
        self.assertEqual(self.srv.headers[0].get("Content-Encoding"), "gzip")
        self.assertEqual(self.srv.bodies[0], body)

    def test_answers(self):
        for code, exc in ((404, presence.NotSupported), (409, presence.Standby),
                          (401, PermissionError), (400, RuntimeError), (500, RuntimeError)):
            self.srv.code, self.srv.answer = code, {"error": "bad"}
            with self.assertRaises(exc):
                presence.post(self.s, self.srv.url, {})


class EngineRetry(unittest.TestCase):
    def make(self):
        e = worker.Engine.__new__(worker.Engine)
        e.presence_next, e.presence_unsupported_logged = 0, False
        e.role, e.token, e.token_rejected = "active", "t", False
        e.cfg = {"server_url": "http://x"}
        e.stop = threading.Event()
        e.heartbeat_wake = threading.Event()
        e.errors = []
        e.error = lambda text: e.errors.append(text)
        e.on_change = lambda **kw: None
        return e

    def run_with(self, e, raiser):
        orig = presence.run
        presence.run = raiser
        try:
            e._presence()
        finally:
            presence.run = orig

    def test_404_waits_an_hour_without_tray_error(self):
        e = self.make()
        calls = []

        def r(*a):
            calls.append(1)
            raise presence.NotSupported()
        self.run_with(e, r)
        self.assertGreater(e.presence_next, time.time() + 3500)
        self.run_with(e, r)  # within the hour: not sent again
        self.assertEqual(calls, [1])
        self.assertEqual(e.errors, [])

    def test_409_asks_for_the_role(self):
        e = self.make()

        def r(*a):
            raise presence.Standby()
        self.run_with(e, r)
        self.assertTrue(e.heartbeat_wake.is_set())
        self.assertEqual(e.presence_next, 0)

    def test_standby_sends_nothing(self):
        e = self.make()
        e.role = "standby"
        calls = []
        self.run_with(e, lambda *a: calls.append(1))
        self.assertEqual(calls, [])

    def test_other_failure_is_only_logged(self):
        e = self.make()

        def r(*a):
            raise RuntimeError("COM error")
        self.run_with(e, r)
        self.assertEqual(e.errors, [])
        self.assertEqual(e.presence_next, 0)


class Sleep(unittest.TestCase):
    def test_woke(self):
        self.assertFalse(worker.woke_from_sleep(300, 300, 300))
        self.assertFalse(worker.woke_from_sleep(20, 20, 300))       # woken early by sync_now
        self.assertTrue(worker.woke_from_sleep(4000, 300, 300))     # monotonic paused in sleep
        self.assertTrue(worker.woke_from_sleep(4000, 4000, 300))    # wait ran long


if __name__ == "__main__":
    unittest.main()
