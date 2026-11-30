"""Work folder (1.3.0): path rules, signatures, the jobs inside a temp folder, the worker loop.
Runs on Linux too: the Windows calls (registry, Recycle Bin, folder picker) are replaced."""
import datetime as dt
import hashlib
import json
import os
import shutil
import sys
import tempfile
import threading
import unittest
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from pathlib import Path

sys.path.insert(0, str(Path(__file__).resolve().parents[1] / "src"))

from alexconn import api, drive, settings, worker  # noqa: E402
from alexconn.drive import JobError  # noqa: E402

KEY = "test-key-1"
NOW = dt.datetime(2026, 11, 30, 12, 0, tzinfo=dt.timezone.utc)


def signed(job_id, kind, args, approval=None, key=KEY, created="2026-11-30T10:00:00.000Z",
           expires="2026-12-03T10:00:00.000Z"):
    job = {"id": job_id, "kind": kind, "args": args, "created_at": created, "expires_at": expires,
           "approval": approval}
    job["sig"] = drive.expected_sig(key, job)
    return job


def sha(b):
    return hashlib.sha256(b).hexdigest()


class Paths(unittest.TestCase):
    def test_good_paths(self):
        self.assertEqual(drive.norm_path(""), "")
        self.assertEqual(drive.norm_path("  מגדל הים\\חוזים/  "), "מגדל הים/חוזים")
        self.assertEqual(drive.norm_path("a/b/"), "a/b")

    def test_bad_paths(self):
        for p in ("C:/x", "c:x", "/etc", "\\\\server\\share\\x", "//server/share", "a/../b", "..", "./a",
                  "a//b", "a/b:c", "a/<x>", "a/x?", 'a/"q"', "a/name /b", "a/ lead", "a/dot.",
                  "CON", "a/nul.txt", "lpt1", "com9.pdf", "a/\x01b", "x" * 256, "/".join(["abcdefghij"] * 41)):
            with self.subTest(p=p), self.assertRaises(JobError) as cm:
                drive.norm_path(p)
            self.assertEqual(cm.exception.code, "bad_path")
        with self.assertRaises(JobError):
            drive.norm_path("", allow_root=False)

    def test_names(self):
        self.assertEqual(drive.check_name("חוזה.pdf"), "חוזה.pdf")
        for n in ("a/b", "a\\b", "", "..", "aux", "x."):
            with self.subTest(n=n), self.assertRaises(JobError):
                drive.check_name(n)

    def test_numbered(self):
        self.assertEqual(drive.numbered("a.pdf", 2), "a (2).pdf")
        self.assertEqual(drive.numbered("תכנית", 3), "תכנית (3)")
        self.assertEqual(drive.numbered("v1.2", 2, is_dir=True), "v1.2 (2)")
        self.assertEqual(drive.numbered(".env", 2), ".env (2)")


class Signature(unittest.TestCase):
    def test_matches_the_server(self):
        # the hex values were computed by the server's own code (lib/outbox.js canon + HMAC)
        job = {"id": 17, "kind": "save", "created_at": "2026-11-30T10:00:00.000Z",
               "expires_at": "2026-12-03T10:00:00.000Z", "approval": None,
               "args": {"dir": "מגדל הים/חוזים", "name": 'חוזה "סופי".pdf', "size": 1234, "sha256": "a" * 64}}
        self.assertEqual(drive.expected_sig(KEY, job), "bc92d62ebe8deb15feb142c8a5c72f3eed9c4f3814b0a1c07fb4f36d689092bd")
        dele = {"id": 18, "kind": "delete", "created_at": "2026-11-30T10:00:00.000Z",
                "expires_at": "2026-12-03T10:00:00.000Z", "args": {"path": "ישן/טיוטה.docx"},
                "approval": {"confirm_id": 42, "approved_at": "2026-11-30T10:00:00.000Z"}}
        self.assertEqual(drive.expected_sig(KEY, dele), "8bdb6f722737dc0f1b4687c024120138e7535b2752d11842d929817f449d4a0f")

    def test_verify(self):
        good = signed(1, "list", {"path": "", "limit": 10})
        drive.verify(good, KEY, NOW)
        cases = {
            "no key": (good, ""),
            "unsigned": ({**good, "sig": ""}, KEY),
            "bad sig": ({**good, "sig": "0" * 64}, KEY),
            "other key": (signed(1, "list", {"path": ""}, key="other"), KEY),
            "changed args": ({**good, "args": {"path": "x", "limit": 10}}, KEY),
            "unknown kind": (signed(1, "format", {}), KEY),
            "expired": (signed(1, "list", {"path": ""}, expires="2026-11-30T11:59:00Z"), KEY),
            "future": (signed(1, "list", {"path": ""}, created="2026-11-30T13:00:00Z"), KEY),
            "delete without approval": (signed(2, "delete", {"path": "a.txt"}), KEY),
            "approval added later": ({**signed(2, "delete", {"path": "a.txt"}),
                                      "approval": {"confirm_id": 5, "approved_at": "2026-11-30T10:00:00Z"}}, KEY),
            "not a job": ("x", KEY),
        }
        for name, (job, key) in cases.items():
            with self.subTest(name), self.assertRaises(JobError) as cm:
                drive.verify(job, key, NOW)
            self.assertEqual(cm.exception.code, "refused")
        drive.verify(signed(2, "delete", {"path": "a.txt"},
                            approval={"confirm_id": 5, "approved_at": "2026-11-30T10:00:00Z"}), KEY, NOW)


class Jobs(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.root = self.tmp / "OneDrive - Example Ltd"
        self.root.mkdir()
        (self.root / "מגדל הים").mkdir()
        self.recycled = []

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def recycle(self, path):
        self.recycled.append(path)
        bin_ = self.tmp / "bin"
        bin_.mkdir(exist_ok=True)
        shutil.move(path, bin_ / f"{len(self.recycled)}-{os.path.basename(path)}")

    def run_job(self, job, data=b"", fail_download=False, root=None, recycle="default", accounts=None):
        def fetch(j):
            if fail_download:
                raise ConnectionError("network down")
            for i in range(0, len(data), 7):
                yield data[i:i + 7]
        return drive.execute(job, KEY, str(self.root if root is None else root), fetch=fetch,
                             recycle=self.recycle if recycle == "default" else recycle,
                             accounts=accounts, now=NOW)

    def save(self, job_id, d, name, data, **kw):
        return self.run_job(signed(job_id, "save", {"dir": d, "name": name, "size": len(data), "sha256": sha(data)}),
                            data, **kw)

    def files(self, rel=""):
        return sorted(os.listdir(self.root / rel))

    def test_save_never_overwrites(self):
        data = "חוזה".encode() * 100
        r = self.save(1, "מגדל הים/חוזים", "חוזה.pdf", data)
        self.assertTrue(r["ok"], r)
        self.assertEqual(r["result"]["path"], "מגדל הים/חוזים/חוזה.pdf")
        self.assertEqual(r["result"]["size"], len(data))
        self.assertIsNone(r["result"]["web_url"])
        r2 = self.save(2, "מגדל הים/חוזים", "חוזה.pdf", b"other")
        self.assertEqual(r2["result"]["path"], "מגדל הים/חוזים/חוזה (2).pdf")
        r3 = self.save(3, "מגדל הים/חוזים", "חוזה.pdf", b"third")
        self.assertEqual(r3["result"]["name"], "חוזה (3).pdf")
        self.assertEqual((self.root / "מגדל הים/חוזים/חוזה.pdf").read_bytes(), data)
        self.assertEqual(self.files("מגדל הים/חוזים"), ["חוזה (2).pdf", "חוזה (3).pdf", "חוזה.pdf"])

    def test_save_checks_the_bytes(self):
        data = b"x" * 50
        job = signed(1, "save", {"dir": "", "name": "a.txt", "size": 50, "sha256": sha(b"y" * 50)})
        r = self.run_job(job, data)
        self.assertEqual(r["code"], "sha_mismatch")
        job = signed(2, "save", {"dir": "", "name": "a.txt", "size": 10, "sha256": sha(data)})
        self.assertEqual(self.run_job(job, data)["code"], "sha_mismatch")  # more bytes than signed
        job = signed(3, "save", {"dir": "", "name": "a.txt", "size": drive.MAX_SAVE + 1, "sha256": sha(data)})
        self.assertEqual(self.run_job(job, data)["code"], "too_big")
        self.assertEqual(self.save(4, "", "a.txt", data, fail_download=True)["code"], "download_failed")
        self.assertEqual(self.files(), ["מגדל הים"])  # no file, no temp file left

    def test_save_refuses_bad_args(self):
        self.assertEqual(self.save(1, "../x", "a.txt", b"1")["code"], "bad_path")
        self.assertEqual(self.save(2, "", "a/b.txt", b"1")["code"], "bad_path")
        self.assertEqual(self.save(3, "C:/Windows", "a.txt", b"1")["code"], "bad_path")
        self.assertEqual(self.save(4, "", "nul", b"1")["code"], "bad_path")
        job = signed(5, "save", {"dir": "", "name": "a.txt", "size": 1, "sha256": sha(b"1")})
        job["args"]["dir"] = "elsewhere"  # changed after signing
        self.assertEqual(self.run_job(job, b"1")["code"], "refused")
        self.assertEqual(self.files(), ["מגדל הים"])

    @unittest.skipIf(os.name == "nt", "symlinks need extra rights on Windows")
    def test_links_cannot_leave_the_root(self):
        outside = self.tmp / "outside"
        outside.mkdir()
        (outside / "secret.txt").write_text("s")
        os.symlink(outside, self.root / "link")
        self.assertEqual(self.save(1, "link", "a.txt", b"1")["code"], "outside_root")
        self.assertEqual(self.save(2, "link/sub", "a.txt", b"1")["code"], "outside_root")
        self.assertEqual(self.run_job(signed(3, "list", {"path": "link"}))["code"], "outside_root")
        self.assertEqual(self.run_job(signed(4, "mkdir", {"path": "link/new"}))["code"], "outside_root")
        appr = {"confirm_id": 1, "approved_at": "2026-11-30T10:00:00Z"}
        self.assertEqual(self.run_job(signed(5, "delete", {"path": "link/secret.txt"}, approval=appr))["code"],
                         "outside_root")
        self.assertEqual(self.run_job(signed(6, "move", {"from": "link/secret.txt", "to_dir": ""}))["code"],
                         "outside_root")
        self.assertEqual(sorted(os.listdir(outside)), ["secret.txt"])
        self.assertEqual(self.recycled, [])
        # the link itself is not listed at the root
        names = [e["name"] for e in self.run_job(signed(7, "list", {"path": ""}))["result"]["entries"]]
        self.assertEqual(names, ["מגדל הים"])

    def test_list(self):
        d = self.root / "מגדל הים"
        (d / "b.pdf").write_bytes(b"12345")
        (d / "A.docx").write_bytes(b"1")
        (d / "תוכניות").mkdir()
        (d / "~$A.docx").write_bytes(b"lock")
        (d / ".alexlink-9.tmp").write_bytes(b"part")
        r = self.run_job(signed(1, "list", {"path": "מגדל הים", "limit": 300}))
        self.assertTrue(r["ok"], r)
        res = r["result"]
        self.assertEqual([(e["name"], e["dir"]) for e in res["entries"]],
                         [("תוכניות", True), ("A.docx", False), ("b.pdf", False)])
        self.assertEqual(res["entries"][2]["size"], 5)
        self.assertIsNone(res["entries"][0]["size"])
        self.assertRegex(res["entries"][1]["modified"], r"^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\dZ$")
        self.assertEqual((res["total"], res["truncated"]), (3, False))
        r = self.run_job(signed(2, "list", {"path": "מגדל הים", "limit": 2}))["result"]
        self.assertEqual((len(r["entries"]), r["total"], r["truncated"]), (2, 3, True))
        self.assertEqual(self.run_job(signed(3, "list", {"path": "אין כזה"}))["code"], "not_found")

    def test_mkdir(self):
        r = self.run_job(signed(1, "mkdir", {"path": "מגדל הים/חוזים/2026"}))
        self.assertEqual(r["result"], {"path": "מגדל הים/חוזים/2026", "created": True})
        r = self.run_job(signed(2, "mkdir", {"path": "מגדל הים/חוזים/2026"}))
        self.assertEqual(r["result"]["created"], False)
        (self.root / "file.txt").write_text("x")
        self.assertEqual(self.run_job(signed(3, "mkdir", {"path": "file.txt/sub"}))["code"], "bad_path")
        self.assertEqual(self.run_job(signed(4, "mkdir", {"path": ""}))["code"], "bad_path")

    def test_move(self):
        (self.root / "a.pdf").write_bytes(b"1")
        (self.root / "מגדל הים" / "a.pdf").write_bytes(b"old")
        r = self.run_job(signed(1, "move", {"from": "a.pdf", "to_dir": "מגדל הים"}))
        self.assertEqual(r["result"], {"from": "a.pdf", "path": "מגדל הים/a (2).pdf"})
        self.assertEqual((self.root / "מגדל הים" / "a.pdf").read_bytes(), b"old")
        r = self.run_job(signed(2, "move", {"from": "מגדל הים", "to_dir": "מגדל הים/x"}))
        self.assertEqual(r["code"], "bad_path")
        r = self.run_job(signed(3, "move", {"from": "מגדל הים", "to_dir": "ארכיון/2025"}))
        self.assertEqual(r["result"]["path"], "ארכיון/2025/מגדל הים")
        self.assertTrue((self.root / "ארכיון/2025/מגדל הים/a.pdf").exists())
        self.assertEqual(self.run_job(signed(4, "move", {"from": "nothing.pdf", "to_dir": ""}))["code"], "not_found")
        self.assertEqual(self.run_job(signed(5, "move", {"from": "", "to_dir": "x"}))["code"], "bad_path")

    def test_rename(self):
        d = self.root / "מגדל הים"
        (d / "a.pdf").write_bytes(b"1")
        (d / "b.pdf").write_bytes(b"2")
        r = self.run_job(signed(1, "rename", {"path": "מגדל הים/a.pdf", "name": "b.pdf"}))
        self.assertEqual(r["result"], {"from": "מגדל הים/a.pdf", "path": "מגדל הים/b (2).pdf"})
        self.assertEqual((d / "b.pdf").read_bytes(), b"2")
        self.assertEqual(self.run_job(signed(2, "rename", {"path": "מגדל הים/b.pdf", "name": "x/y"}))["code"],
                         "bad_path")
        r = self.run_job(signed(3, "rename", {"path": "מגדל הים", "name": "מגדל הים 2"}))
        self.assertEqual(r["result"]["path"], "מגדל הים 2")

    def test_delete_goes_to_the_recycle_bin(self):
        (self.root / "מגדל הים" / "old.docx").write_bytes(b"1")
        appr = {"confirm_id": 7, "approved_at": "2026-11-30T10:00:00Z"}
        self.assertEqual(self.run_job(signed(1, "delete", {"path": "מגדל הים/old.docx"}))["code"], "refused")
        r = self.run_job(signed(2, "delete", {"path": "מגדל הים/old.docx"}, approval=appr))
        self.assertEqual(r["result"], {"path": "מגדל הים/old.docx", "recycled": True})
        self.assertEqual(len(self.recycled), 1)
        self.assertEqual(self.run_job(signed(3, "delete", {"path": "מגדל הים/old.docx"}, approval=appr))["code"],
                         "not_found")
        self.assertEqual(self.run_job(signed(4, "delete", {"path": ""}, approval=appr))["code"], "bad_path")
        (self.root / "keep.txt").write_text("k")

        def broken(p):
            raise OSError("no bin")
        r = self.run_job(signed(5, "delete", {"path": "keep.txt"}, approval=appr), recycle=broken)
        self.assertEqual(r["code"], "recycle_failed")
        r = self.run_job(signed(6, "delete", {"path": "keep.txt"}, approval=appr), recycle=lambda p: None)
        self.assertEqual(r["code"], "recycle_failed")  # "done" but still there
        r = self.run_job(signed(7, "delete", {"path": "keep.txt"}, approval=appr), recycle=None)
        self.assertEqual(r["code"], "recycle_failed")
        self.assertTrue((self.root / "keep.txt").exists())

    def test_root_missing(self):
        self.assertEqual(self.run_job(signed(1, "list", {"path": ""}), root="")["code"], "no_root")
        self.assertEqual(self.run_job(signed(1, "list", {"path": ""}), root=self.tmp / "gone")["code"],
                         "root_missing")
        # a refused job is reported as refused even without a folder
        self.assertEqual(drive.execute({"id": 1}, KEY, "")["code"], "refused")


class Folder(unittest.TestCase):
    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())

    def tearDown(self):
        shutil.rmtree(self.tmp, ignore_errors=True)

    def test_kind(self):
        biz = str(self.tmp / "OneDrive - Example Ltd")
        acc = [{"key": "Business1", "UserFolder": biz,
                "ServiceEndpointUri": "https://example-my.sharepoint.com/personal/dana_example_com/_api"},
               {"key": "Personal", "UserFolder": str(self.tmp / "OneDrive")}]
        self.assertEqual(drive.detect_kind(biz + "/Projects", acc, {}), "onedrive_business")
        self.assertEqual(drive.detect_kind(str(self.tmp / "OneDrive"), acc, {}), "onedrive_personal")
        self.assertEqual(drive.detect_kind(str(self.tmp / "OneDriveX"), acc, {}), "local")
        self.assertEqual(drive.detect_kind(str(self.tmp / "W"), None, {"OneDriveCommercial": str(self.tmp / "W")}),
                         "onedrive_business")
        self.assertEqual(drive.detect_kind(str(self.tmp / "G/My Drive/Work"), None, {}), "google_drive")
        self.assertEqual(drive.detect_kind(str(self.tmp / "D/Work"), None, {}, [str(self.tmp / "D")]), "dropbox")
        self.assertEqual(drive.detect_kind(str(self.tmp / "Dropbox (Example)/W"), None, {}), "dropbox")
        self.assertEqual(drive.detect_kind(str(self.tmp / "Work"), None, {}), "local")

    def test_onedrive_link(self):
        biz = str(self.tmp / "OneDrive - Example Ltd")
        acc = [{"key": "Business1", "UserFolder": biz,
                "ServiceEndpointUri": "https://example-my.sharepoint.com/personal/dana_example_com/_api"}]
        url = drive.onedrive_link(os.path.join(biz, "מגדל הים", "חוזה 1.pdf"), acc)
        self.assertEqual(url, "https://example-my.sharepoint.com/personal/dana_example_com/Documents/"
                              "%D7%9E%D7%92%D7%93%D7%9C%20%D7%94%D7%99%D7%9D/%D7%97%D7%95%D7%96%D7%94%201.pdf")
        self.assertIsNone(drive.onedrive_link(str(self.tmp / "elsewhere.pdf"), acc))
        self.assertIsNone(drive.onedrive_link(os.path.join(biz, "a.pdf"),
                                              [{**acc[0], "ServiceEndpointUri": "https://example.example/_api"}]))
        self.assertIsNone(drive.onedrive_link(os.path.join(biz, "a.pdf"), [{**acc[0], "key": "Personal"}]))
        self.assertIsNone(drive.onedrive_link(os.path.join(biz, "a.pdf"), None))

    def test_state(self):
        root = self.tmp / "Work"
        self.assertEqual(drive.state("")["configured"], False)
        st = drive.state(str(root))
        self.assertEqual((st["configured"], st["exists"], st["label"], st["folders"]), (True, False, "Work", []))
        root.mkdir()
        for n in ("מגדל הים", "בית הכרם", "~$x"):
            (root / n).mkdir()
        (root / "file.pdf").write_text("x")
        st = drive.state(str(root), env={})
        self.assertEqual(st["folders"], sorted(["מגדל הים", "בית הכרם"], key=str.casefold))
        self.assertEqual((st["kind"], st["exists"], st["writable"], st["truncated"]), ("local", True, True, False))
        self.assertNotIn(str(self.tmp), json.dumps(st, ensure_ascii=False))  # never the full path
        for i in range(drive.MAX_FOLDERS + 1):
            (root / f"p{i:04d}").mkdir()
        st = drive.state(str(root), env={})
        self.assertEqual((len(st["folders"]), st["truncated"]), (drive.MAX_FOLDERS, True))


class FakeDriveServer:
    """The /drive/... routes of the server, in-process. jobs: signed payloads; results: id -> body."""

    def __init__(self, supported=True):
        self.supported = supported
        self.standby = False
        self.jobs = {}
        self.files = {}
        self.claimed = set()
        self.results = {}
        self.states = []
        self.calls = []
        fake = self

        class H(BaseHTTPRequestHandler):
            def log_message(self, *a):
                pass

            def _send(self, code, obj=None, raw=None):
                b = raw if raw is not None else json.dumps(obj).encode()
                self.send_response(code)
                self.send_header("Content-Length", str(len(b)))
                self.end_headers()
                self.wfile.write(b)

            def _body(self):
                n = int(self.headers.get("Content-Length") or 0)
                return json.loads(self.rfile.read(n)) if n else None

            def _route(self, method):
                body = self._body() if method == "POST" else None
                fake.calls.append((method, self.path))
                if self.headers.get("Authorization") != "Bearer tok":
                    return self._send(401, {"error": "auth"})
                if not fake.supported or not self.path.startswith("/drive/"):
                    return self._send(404, {"error": "not found"})
                parts = self.path.strip("/").split("/")
                if self.path == "/drive/state":
                    fake.states.append(body)
                    return self._send(200, {"ok": True})
                if self.path == "/drive/jobs":
                    if fake.standby:
                        return self._send(200, {"standby": True, "items": []})
                    items = [j for i, j in sorted(fake.jobs.items()) if i not in fake.claimed]
                    return self._send(200, {"items": items})
                jid = int(parts[2])
                if parts[3] == "claim":
                    if jid in fake.claimed or jid not in fake.jobs:
                        return self._send(409, {"error": "claimed"})
                    fake.claimed.add(jid)
                    return self._send(200, fake.jobs[jid])
                if parts[3] == "file":
                    return self._send(200, raw=fake.files[jid])
                if parts[3] == "result":
                    fake.results[jid] = body
                    return self._send(200, {"status": "done" if body.get("ok") else "failed"})
                return self._send(404, {})

            def do_GET(self):
                self._route("GET")

            def do_POST(self):
                self._route("POST")

        self.httpd = ThreadingHTTPServer(("127.0.0.1", 0), H)
        self.url = f"http://127.0.0.1:{self.httpd.server_address[1]}"
        threading.Thread(target=self.httpd.serve_forever, daemon=True).start()

    def close(self):
        self.httpd.shutdown()
        self.httpd.server_close()


class Loop(unittest.TestCase):
    """worker.Engine._drive_tick against the fake server (no win32: the engine is set up by hand)."""

    def setUp(self):
        self.tmp = Path(tempfile.mkdtemp())
        self.root = self.tmp / "Work"
        self.root.mkdir()
        self.saved = (settings.PAUSE_FILE, settings.CONFIG_PATH, settings.ROAMING, drive.onedrive_accounts,
                      drive.recycle, drive.dropbox_folders)
        settings.ROAMING = self.tmp / "r"
        settings.CONFIG_PATH = settings.ROAMING / "config.json"
        settings.PAUSE_FILE = self.tmp / "PAUSE"
        drive.onedrive_accounts = lambda: []
        drive.dropbox_folders = lambda: []
        self.recycled = []
        drive.recycle = lambda p: (self.recycled.append(p), os.remove(p))
        self.srv = FakeDriveServer()

    def tearDown(self):
        self.srv.close()
        (settings.PAUSE_FILE, settings.CONFIG_PATH, settings.ROAMING, drive.onedrive_accounts,
         drive.recycle, drive.dropbox_folders) = self.saved
        shutil.rmtree(self.tmp, ignore_errors=True)

    def engine(self, folder=None):
        e = worker.Engine()
        e.cfg = dict(settings.DEFAULTS, server_url=self.srv.url, role="active",
                     work_folder=str(self.root) if folder is None else folder)
        e.role = "active"
        e.token, e.sign_key = "tok", KEY
        return e

    def test_jobs_are_done_and_reported(self):
        data = "תוכן".encode() * 10
        now = dt.datetime.now(dt.timezone.utc)
        created = now.strftime("%Y-%m-%dT%H:%M:%S.000Z")
        expires = (now + dt.timedelta(days=3)).strftime("%Y-%m-%dT%H:%M:%S.000Z")
        self.srv.jobs[1] = signed(1, "save", {"dir": "מגדל הים", "name": "a.pdf", "size": len(data),
                                              "sha256": sha(data)}, created=created, expires=expires)
        self.srv.files[1] = data
        self.srv.jobs[2] = signed(2, "list", {"path": "", "limit": 50}, created=created, expires=expires)
        self.srv.jobs[3] = signed(3, "delete", {"path": "x"}, key="forged", created=created, expires=expires,
                                  approval={"confirm_id": 1, "approved_at": created})
        (self.root / "x").write_text("keep me")
        e = self.engine()
        e._drive_tick()
        self.assertEqual(self.srv.states[0]["label"], "Work")
        self.assertEqual(self.srv.states[0]["folders"], [])
        self.assertTrue(self.srv.results[1]["ok"], self.srv.results[1])
        self.assertEqual(self.srv.results[1]["result"]["path"], "מגדל הים/a.pdf")
        self.assertEqual((self.root / "מגדל הים" / "a.pdf").read_bytes(), data)
        self.assertEqual([x["name"] for x in self.srv.results[2]["result"]["entries"]], ["מגדל הים", "x"])
        self.assertEqual(self.srv.results[3]["code"], "refused")
        self.assertTrue((self.root / "x").exists())
        self.assertEqual(self.recycled, [])
        # the next tick: the state is the same (not sent again within the minute), nothing to do
        n = len(self.srv.states)
        e._drive_tick()
        self.assertEqual(len(self.srv.states), n)
        e.drive_checked = 0  # a minute later: the new folder is reported
        e._drive_tick()
        self.assertEqual(self.srv.states[-1]["folders"], ["מגדל הים"])

    def test_gates(self):
        e = self.engine()
        e.role = "standby"
        self.assertFalse(e._drive_on())
        e.role = "active"
        self.assertTrue(e._drive_on())
        settings.PAUSE_FILE.write_text("p")
        self.assertFalse(e._drive_on())
        settings.PAUSE_FILE.unlink()
        e.update_pending = "x"
        self.assertFalse(e._drive_on())
        e.update_pending = None
        e.token_rejected = True
        self.assertFalse(e._drive_on())

    def test_no_folder_reports_but_does_not_poll(self):
        e = self.engine(folder="")
        e._drive_tick()
        self.assertEqual(self.srv.states, [{"configured": False, "label": "", "kind": "local", "exists": False,
                                            "writable": False, "folders": [], "truncated": False}])
        self.assertNotIn(("GET", "/drive/jobs"), self.srv.calls)
        self.assertEqual(e.drive_text(), "לא נבחרה")

    def test_standby_answer(self):
        self.srv.standby = True
        e = self.engine()
        seen = []
        e._on_standby_seen = lambda: seen.append(1)
        e._drive_tick()
        self.assertEqual(seen, [1])

    def test_older_server_waits_an_hour(self):
        self.srv.supported = False
        e = self.engine()
        t = threading.Thread(target=e._drive_loop, daemon=True)
        worker_sleep = worker.time.sleep
        worker.time.sleep = lambda s: None
        try:
            t.start()
            for _ in range(100):
                if e.drive_next:
                    break
                threading.Event().wait(0.05)
        finally:
            e.stop.set()
            e.drive_wake.set()
            t.join(5)
            worker.time.sleep = worker_sleep
        self.assertGreater(e.drive_next - worker.time.time(), worker.DRIVE_RETRY_SEC - 60)
        self.assertFalse(e._drive_on())
        self.assertFalse(e.token_rejected)
        self.assertIsNone(e.last_error)

    def test_unsent_result_is_retried(self):
        e = self.engine()
        real = api.drive_result
        calls = []

        def flaky(session, url, job_id, body):
            calls.append(job_id)
            if len(calls) == 1:
                raise ConnectionError("down")
            return real(session, url, job_id, body)
        api.drive_result = flaky
        try:
            now = dt.datetime.now(dt.timezone.utc)
            self.srv.jobs[5] = signed(5, "mkdir", {"path": "חדש"}, created=now.strftime("%Y-%m-%dT%H:%M:%SZ"),
                                      expires=(now + dt.timedelta(days=1)).strftime("%Y-%m-%dT%H:%M:%SZ"))
            e._drive_tick()
            self.assertNotIn(5, self.srv.results)
            self.assertIn(5, e.drive_unsent)
            e._drive_tick()
            self.assertTrue(self.srv.results[5]["ok"])
            self.assertEqual(e.drive_unsent, {})
            self.assertTrue((self.root / "חדש").is_dir())
        finally:
            api.drive_result = real

    def test_set_work_folder(self):
        e = self.engine(folder="")
        e.set_work_folder(str(self.root))
        self.assertEqual(json.loads(settings.CONFIG_PATH.read_text(encoding="utf-8"))["work_folder"], str(self.root))
        self.assertTrue(e.drive_wake.is_set())


if __name__ == "__main__":
    unittest.main()
