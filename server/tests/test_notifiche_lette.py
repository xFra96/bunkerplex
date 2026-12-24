"""Letto/non letto della campanella uguale su ogni dispositivo dell'account."""
import asyncio
import os
import tempfile
import unittest
from unittest import mock

os.environ.setdefault("DATA_DIR", tempfile.mkdtemp())
from tests.tutto import app  # noqa: E402


class Req:
    def __init__(self, body):
        self.body = body


class NotificheLette(unittest.TestCase):
    def setUp(self):
        app.notices_cloud.clear()

    def test_segnalazioni_viste_vanno_all_account(self):
        app.notices_cloud[7] = {"notices": [{"id": 1, "read": False}], "seen": []}
        sent = {}

        async def cloud(method, path, body=None, token=None):
            sent.update(body)
            return {"unread": 0, "seen": ["upd", "dup:3"]}

        async def read_json(req):
            return req.body
        with mock.patch.object(app, "profile_token", return_value=(7, "tok")), \
                mock.patch.object(app, "cloud", cloud), mock.patch.object(app, "read_json", read_json):
            asyncio.run(app.notices_read(Req({"all": True, "seen": ["dup:3", 5, ""]})))
        self.assertEqual(sent, {"ids": [], "all": True, "seen": ["dup:3"]})
        self.assertTrue(app.notices_cloud[7]["notices"][0]["read"])
        self.assertEqual(app.notices_cloud[7]["seen"], ["upd", "dup:3"])


if __name__ == "__main__":
    unittest.main()
