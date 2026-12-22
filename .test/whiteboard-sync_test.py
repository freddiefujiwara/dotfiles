#!/usr/bin/env python3
"""Synthetic tests for whiteboard-sync; no network or real tokens required."""
import io
import json
import os
import pathlib
import tempfile
import unittest
import urllib.request
from unittest.mock import patch

import importlib.machinery
import importlib.util

_loader = importlib.machinery.SourceFileLoader(
    "whiteboard_sync",
    str(pathlib.Path(__file__).parent.parent / ".bin" / "whiteboard-sync.py"))
_spec = importlib.util.spec_from_loader("whiteboard_sync", _loader)
sync_mod = importlib.util.module_from_spec(_spec)
_loader.exec_module(sync_mod)

BOARD = {"schema": 1, "demo": True, "objects": []}
ZE_MTIME = 2000  # seconds; 2000000 ms


class FakePost:
    """Records calls and replies from a queue keyed by URL kind."""

    def __init__(self, gas_read, ze_res=None, gas_write=None, ze_board=None):
        self.gas_read = gas_read
        self.ze_res = ze_res if ze_res is not None else {"ok": True}
        self.gas_write = gas_write if gas_write is not None else {"ok": True, "rev": "3000000"}
        self.ze_board = ze_board
        self.calls = []

    def __call__(self, url, body):
        self.calls.append((url, body))
        if url == sync_mod.ZE_URL:
            if self.ze_board is not None and self.ze_res.get("ok"):
                # Simulate the ze server saving the pulled board.
                self.ze_board.write_text(json.dumps(body["board"]))
                os.utime(self.ze_board, (3000, 3000))
            return self.ze_res
        if body.get("action") == "read":
            return self.gas_read
        return self.gas_write


class SyncTest(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory()
        self.addCleanup(self.tmp.cleanup)
        root = pathlib.Path(self.tmp.name)
        self.ze_board = root / "board.json"
        self.ze_board.write_text(json.dumps(BOARD))
        os.utime(self.ze_board, (ZE_MTIME, ZE_MTIME))
        self.state = root / "state" / "last"
        self.logs = []

    def run_sync(self, fake, token="dummy-token", write_key="dummy-key"):
        return sync_mod.sync(self.ze_board, self.state, token, write_key,
                             post_fn=fake, log=lambda *a: self.logs.append(a))

    def test_ze_to_gas_when_ze_is_newer(self):
        fake = FakePost(gas_read={"ok": True, "rev": "1000000", "board": BOARD})
        self.assertEqual(self.run_sync(fake), "synced")
        self.assertEqual(fake.calls[0], (sync_mod.GAS_URL,
                                         {"action": "read", "token": "dummy-token"}))
        self.assertEqual(fake.calls[1], (sync_mod.GAS_URL,
                                         {"key": "dummy-token", "board": BOARD}))
        self.assertEqual(self.state.read_text(), "2000000")
        self.assertEqual(self.logs, [("synced to GAS", "3000000")])

    def test_unchanged_when_state_matches(self):
        self.state.parent.mkdir(parents=True)
        self.state.write_text("2000000")
        fake = FakePost(gas_read={"ok": True, "rev": "2000000", "board": BOARD})
        self.assertEqual(self.run_sync(fake), "unchanged")
        self.assertEqual(len(fake.calls), 1)  # read only, no write

    def test_gas_to_ze_when_gas_is_newer(self):
        pulled = {"schema": 1, "demo": True,
                  "objects": [{"id": "a", "type": "rect", "x": 0, "y": 0, "w": 1, "h": 1}]}
        fake = FakePost(gas_read={"ok": True, "rev": "3000000", "board": pulled},
                        ze_board=self.ze_board)
        self.assertEqual(self.run_sync(fake), "pulled")
        self.assertEqual(fake.calls[1], (sync_mod.ZE_URL,
                                         {"key": "dummy-key", "board": pulled}))
        self.assertEqual(len(fake.calls), 2)  # no push back to GAS
        self.assertEqual(self.state.read_text(), "3000000")
        self.assertEqual(self.logs, [("pulled from GAS", "3000000")])

    def test_pull_failure_falls_through_to_push(self):
        fake = FakePost(gas_read={"ok": True, "rev": "3000000", "board": BOARD},
                        ze_res={"ok": False})
        self.assertEqual(self.run_sync(fake), "synced")
        self.assertEqual([url for url, _ in fake.calls],
                         [sync_mod.GAS_URL, sync_mod.ZE_URL, sync_mod.GAS_URL])
        self.assertEqual(self.state.read_text(), "2000000")

    def test_gas_read_not_ok_falls_through_to_push(self):
        for gas_read in ({"ok": False, "error": "forbidden"}, {"ok": True}):
            with self.subTest(gas_read=gas_read):
                self.state.unlink(missing_ok=True)
                fake = FakePost(gas_read=gas_read)
                self.assertEqual(self.run_sync(fake), "synced")
                self.assertEqual(len(fake.calls), 2)

    def test_push_failure_raises_and_keeps_state(self):
        fake = FakePost(gas_read={"ok": False},
                        gas_write={"ok": False, "error": "forbidden"})
        with self.assertRaises(SystemExit) as ctx:
            self.run_sync(fake)
        self.assertIn("sync failed", str(ctx.exception))
        self.assertFalse(self.state.exists())


class PostTest(unittest.TestCase):
    def test_post_sends_json_as_text_plain(self):
        captured = {}

        def fake_urlopen(req, timeout=None):
            captured["url"] = req.full_url
            captured["data"] = json.loads(req.data)
            captured["content_type"] = req.get_header("Content-type")
            captured["timeout"] = timeout
            return io.BytesIO(json.dumps({"ok": True}).encode())

        with patch.object(urllib.request, "urlopen", fake_urlopen):
            self.assertEqual(sync_mod.post("https://example.invalid/x", {"a": 1}),
                             {"ok": True})
        self.assertEqual(captured, {"url": "https://example.invalid/x",
                                    "data": {"a": 1},
                                    "content_type": "text/plain",
                                    "timeout": 30})


class TokenTest(unittest.TestCase):
    def test_read_token(self):
        self.assertEqual(sync_mod.read_token("url#magic=0123abcdef end"),
                         "0123abcdef")

    def test_read_token_missing(self):
        with self.assertRaises(ValueError):
            sync_mod.read_token("no token here")


class MainTest(unittest.TestCase):
    def make_home(self, root):
        home = pathlib.Path(root)
        (home / "gd/Downloads").mkdir(parents=True)
        (home / "gd/Downloads/health_share_url.txt").write_text(
            "https://example.invalid/#magic=0123abcdef\n")
        (home / ".config/whiteboard").mkdir(parents=True)
        (home / ".config/whiteboard/write-key").write_text("dummy-key\n")
        board = home / ".local/share/whiteboard/board.json"
        board.parent.mkdir(parents=True)
        board.write_text(json.dumps(BOARD))
        os.utime(board, (ZE_MTIME, ZE_MTIME))
        return home

    def test_main_reads_files_and_syncs(self):
        with tempfile.TemporaryDirectory() as root:
            home = self.make_home(root)
            fake = FakePost(gas_read={"ok": True, "rev": "1000000", "board": BOARD})
            self.assertEqual(sync_mod.main(home=home, post_fn=fake), 0)
            self.assertEqual(fake.calls[0][1]["token"], "0123abcdef")
            state = home / ".local/state/whiteboard-sync/last"
            self.assertEqual(state.read_text(), "2000000")

    def test_main_defaults_to_home(self):
        with tempfile.TemporaryDirectory() as root:
            home = self.make_home(root)
            fake = FakePost(gas_read={"ok": False})
            with patch.object(pathlib.Path, "home", return_value=home):
                self.assertEqual(sync_mod.main(post_fn=fake), 0)

    def test_main_guard(self):
        # Execute the file as __main__ against a synthetic home and network.
        with tempfile.TemporaryDirectory() as root:
            home = self.make_home(root)
            source_path = (pathlib.Path(__file__).parent.parent
                           / ".bin" / "whiteboard-sync.py")
            code = compile(source_path.read_text(), str(source_path), "exec")

            def fake_urlopen(req, timeout=None):
                body = json.loads(req.data)
                reply = ({"ok": True, "rev": "1000000", "board": BOARD}
                         if body.get("action") == "read"
                         else {"ok": True, "rev": "3000000"})
                return io.BytesIO(json.dumps(reply).encode())

            with patch.object(pathlib.Path, "home", return_value=home), \
                    patch.object(urllib.request, "urlopen", fake_urlopen):
                with self.assertRaises(SystemExit) as ctx:
                    exec(code, {"__name__": "__main__"})
            self.assertEqual(ctx.exception.code, 0)


if __name__ == "__main__":
    unittest.main()
