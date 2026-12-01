"""Meeting invites (1.4.0): the hash the server signs, the checks before anything is built,
and the Outlook calls against a stand-in for the COM objects."""
import datetime as dt
import hashlib
import hmac
import os
import sys
import unittest

sys.path.insert(0, os.path.join(os.path.dirname(__file__), "..", "src"))
from alexconn import outbox_sender as ob  # noqa: E402

KEY = "test-key-0123456789abcdef0123456789abcdef"


def meeting_item(**over):
    item = {
        "id": 13, "kind": "meeting", "from": "dana@exconstruct.example",
        "to": [{"email": "yael@client.example", "name": ""}], "cc": [], "bcc": [],
        "subject": "ישיבת ביצוע", "body_text": "", "body_html": "", "attachments": [],
        "orig_entry_id": None, "orig_internet_message_id": None, "reply_to": None,
        "meeting": {"start_local": "2026-12-09T12:30", "tz": "Asia/Jerusalem",
                    "start_utc": "2026-12-09T10:30:00.000Z", "duration_min": 60, "location": "",
                    "recurrence": {"type": "weekly", "interval": 1, "days": ["wed"],
                                   "until": None, "count": None}},
    }
    item.update(over)
    return item


def signed(item, now):
    item["content_hash"] = ob.hash_payload(item)
    item["approved_at"] = now.strftime("%Y-%m-%dT%H:%M:%S.000Z")
    item["approval_sig"] = ob.expected_sig(KEY, item["id"], item["content_hash"], item["approved_at"])
    return item


class Hash(unittest.TestCase):
    def test_server_vector(self):
        # computed by the server (lib/outbox.js) for the same payload; docs/OUTBOX-CONNECTOR.md
        self.assertEqual(ob.hash_payload(meeting_item()),
                         "3800642ff48a7c5c7a2f3d4b8f1e8d41a31072b2e1aecfe8ecd9395470cb55f8")

    def test_mail_vector_unchanged(self):
        mail = {"kind": "new", "from": "owner@work.example", "to": [{"email": "a@b.co", "name": "דנה"}],
                "cc": [], "bcc": [], "subject": "בדיקה", "body_text": "שלום\nעולם", "attachments": [],
                "body_html": '<div style="font-family:Calibri,Arial,sans-serif;font-size:11pt"><p dir="auto" style="margin:0 0 10px 0">שלום<br>עולם</p></div>',
                "orig_entry_id": None, "orig_internet_message_id": None, "meeting": {"ignored": True}}
        self.assertEqual(ob.hash_payload(mail),
                         "ef14bd9cc517090638a23eba30f64f36eed935508a370ad60287d683efbb528a")

    def test_time_change_breaks_hash(self):
        a = meeting_item()
        b = meeting_item()
        b["meeting"] = dict(b["meeting"], start_local="2026-12-09T13:30")
        self.assertNotEqual(ob.hash_payload(a), ob.hash_payload(b))


class Verify(unittest.TestCase):
    now = dt.datetime(2026, 12, 1, 12, 0, tzinfo=dt.timezone.utc)

    def test_good(self):
        ob.verify(signed(meeting_item(), self.now), KEY, now=self.now)

    def test_bad(self):
        cases = [
            {"meeting": None},
            {"bcc": [{"email": "x@y.example", "name": ""}]},
            {"meeting": dict(meeting_item()["meeting"], duration_min=2)},
            {"meeting": dict(meeting_item()["meeting"], start_local="09/12/2026 12:30")},
            {"meeting": dict(meeting_item()["meeting"], recurrence={"type": "daily", "days": ["wed"], "interval": 1})},
            {"meeting": dict(meeting_item()["meeting"], recurrence={"type": "weekly", "days": ["xyz"], "interval": 1})},
        ]
        for over in cases:
            with self.subTest(over=over), self.assertRaises(ob.Refused):
                ob.verify(signed(meeting_item(**over), self.now), KEY, now=self.now)

    def test_mask(self):
        self.assertEqual(ob.day_mask(["wed"]), 8)
        self.assertEqual(ob.day_mask(["sun", "thu"]), 17)


# ---- a stand-in for the Outlook objects the builder touches

class Recip:
    def __init__(self, addr):
        self.Address = addr
        self.Type = 1
        self.AddressEntry = None


class Recips:
    def __init__(self):
        self.items = []

    def Add(self, addr):
        r = Recip(addr)
        self.items.append(r)
        return r

    def ResolveAll(self):
        return True

    @property
    def Count(self):
        return len(self.items)

    def Item(self, i):
        return self.items[i - 1]


class Atts:
    Count = 0


class Pattern:
    NoEndDate = False
    Occurrences = 0
    PatternEndDate = dt.datetime(4501, 1, 1)


class Appt:
    def __init__(self):
        self.Recipients = Recips()
        self.Attachments = Atts()
        self.pattern = None
        self.Subject = self.Location = self.Body = ""

    def GetRecurrencePattern(self):
        self.pattern = self.pattern or Pattern()
        return self.pattern

    @property
    def IsRecurring(self):
        return self.pattern is not None

    @property
    def Duration(self):
        return int((self.EndInEndTimeZone - self.StartInStartTimeZone).total_seconds() // 60)


class TimeZones:
    def Item(self, name):
        if name != "Israel Standard Time":
            raise KeyError(name)
        return "IL"


class App:
    def __init__(self):
        self.TimeZones = TimeZones()
        self.made = []

    def CreateItem(self, kind):
        assert kind == ob.OL_APPOINTMENT_ITEM
        a = Appt()
        self.made.append(a)
        return a


class NS:
    def __init__(self):
        self.Application = App()


class Build(unittest.TestCase):
    def test_weekly_meeting(self):
        item = meeting_item(cc=[{"email": "ron@client.example", "name": ""}])
        appt = ob.build_meeting(NS(), item, [])
        self.assertEqual(appt.MeetingStatus, ob.OL_MEETING)
        self.assertEqual(appt.StartTimeZone, "IL")
        self.assertEqual(appt.StartInStartTimeZone, dt.datetime(2026, 12, 9, 12, 30))
        self.assertEqual([(r.Address, r.Type) for r in appt.Recipients.items],
                         [("yael@client.example", 1), ("ron@client.example", 2)])
        p = appt.pattern
        self.assertEqual((p.RecurrenceType, p.DayOfWeekMask, p.Interval, p.NoEndDate), (1, 8, 1, True))
        ob.check_meeting(appt, item, [])  # passes on what it built

    def test_check_catches_changes(self):
        item = meeting_item()
        appt = ob.build_meeting(NS(), item, [])
        appt.Subject = "אחר"
        with self.assertRaises(ob.Refused):
            ob.check_meeting(appt, item, [])
        appt = ob.build_meeting(NS(), item, [])
        appt.pattern.DayOfWeekMask = 16
        with self.assertRaises(ob.Refused):
            ob.check_meeting(appt, item, [])

    def test_until_and_one_off(self):
        rec = {"type": "weekly", "interval": 2, "days": ["wed"], "until": "2027-03-31", "count": None}
        item = meeting_item(meeting=dict(meeting_item()["meeting"], recurrence=rec))
        appt = ob.build_meeting(NS(), item, [])
        self.assertEqual((appt.pattern.Interval, appt.pattern.PatternEndDate), (2, dt.datetime(2027, 3, 31)))
        one = meeting_item(meeting=dict(meeting_item()["meeting"], recurrence=None))
        appt = ob.build_meeting(NS(), one, [])
        self.assertIsNone(appt.pattern)
        ob.check_meeting(appt, one, [])


if __name__ == "__main__":
    unittest.main()
