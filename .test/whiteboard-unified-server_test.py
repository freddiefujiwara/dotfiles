#!/usr/bin/env python3
"""HTTP integration for the unified distributor with a synthetic loopback GAS."""
import copy
import hashlib
import http.server
import json
import os
import pathlib
import socket
import subprocess
import tempfile
import threading
import time
import unittest
import urllib.error
import urllib.request
import uuid

SERVER = pathlib.Path(__file__).resolve().parent.parent / ".bin/whiteboard-unified-server.mjs"
GENERATION = "a" * 64
SCOPE = "b" * 64
KEY = "synthetic-journal-key-" + "k" * 32
TOKEN = "synthetic-view-token-" + "v" * 32
ID = "c" * 64


def digest(value, *, sort_keys=False):
    return hashlib.sha256(
        json.dumps(value, separators=(",", ":"), ensure_ascii=False, sort_keys=sort_keys).encode()
    ).hexdigest()


def seal(state):
    return {"state": state, "digest": digest(state)}


class UnifiedDeliveryTest(unittest.TestCase):
    def test_publish_edit_delete_restart_and_projection(self):
        bootstrap = {"generation": GENERATION, "records": [], "tombstones": [], "complete": True}
        state = {"generation": GENERATION, "seq": 0, "records": [], "tombstones": [], "receipts": []}
        confirmed = seal(state)
        owner = None
        projects = []
        remote_errors = []
        operations = []
        mutex = threading.Lock()

        class FakeGas(http.server.BaseHTTPRequestHandler):
            def log_message(self, *_args):
                pass

            def do_POST(self):
                nonlocal confirmed, owner
                body = json.loads(self.rfile.read(int(self.headers["Content-Length"])))
                try:
                    with mutex:
                        assert body["key"] == KEY and body["generation"] == GENERATION
                        action = body["action"]
                        if action == "journal_read":
                            response = {
                                "ok": True, "generation": GENERATION, "authority": "distributor",
                                "mode": "staging-isolated", "confirmed": confirmed,
                                "latestId": next((r["id"] for r in reversed(confirmed["state"]["records"])), None),
                                "revision": confirmed["state"]["seq"], "pending": [],
                                "pendingCount": 0, "blocked": None, "claimed": owner is not None,
                                "claimedOwner": owner if body["owner"] == owner else None,
                            }
                        elif action == "journal_claim":
                            assert owner is None or owner == body["owner"]
                            owner = body["owner"]
                            response = {"ok": True, "generation": GENERATION, "claimedOwner": owner}
                        elif action == "journal_project":
                            assert body["owner"] == owner
                            op, receipt, expected = operations[len(projects)]
                            assert body["op"] == op
                            assert body["receipt"] == receipt and body["digest"] == expected["digest"]
                            confirmed = expected
                            projects.append(op["opId"])
                            response = {"ok": True, "generation": GENERATION, "receipt": receipt,
                                        "digest": expected["digest"]}
                        else:
                            raise AssertionError("unexpected synthetic action: " + action)
                except (AssertionError, KeyError, IndexError) as error:
                    remote_errors.append(str(error) or repr(error))
                    response = {"ok": False, "error": "busy"}
                payload = json.dumps(response).encode()
                self.send_response(200)
                self.send_header("Content-Type", "application/json")
                self.send_header("Content-Length", str(len(payload)))
                self.end_headers()
                self.wfile.write(payload)

        gas = http.server.ThreadingHTTPServer(("127.0.0.1", 0), FakeGas)
        threading.Thread(target=gas.serve_forever, daemon=True).start()
        self.addCleanup(gas.server_close)
        self.addCleanup(gas.shutdown)
        with tempfile.TemporaryDirectory(prefix="whiteboard-unified-python-") as directory:
            with socket.socket() as sock:
                sock.bind(("127.0.0.1", 0))
                port = sock.getsockname()[1]
            config = pathlib.Path(directory) / "config.json"
            base = f"http://127.0.0.1:{port}/"
            config.write_text(json.dumps({
                "mode": "synthetic-local", "generation": GENERATION, "transportScope": SCOPE,
                "key": KEY, "viewToken": TOKEN, "endpoint": f"http://127.0.0.1:{gas.server_port}/",
                "directory": directory, "listenPort": port, "bootstrap": bootstrap,
            }))
            config.chmod(0o600)
            proc = None

            def request(action, **fields):
                payload = {"action": action, "generation": GENERATION, "token": TOKEN, **fields}
                req = urllib.request.Request(base, data=json.dumps(payload).encode(),
                                             headers={"Content-Type": "application/json"})
                try:
                    with urllib.request.urlopen(req, timeout=2) as response:
                        return response.status, json.load(response)
                except urllib.error.HTTPError as error:
                    return error.code, json.load(error)

            def await_condition(check):
                deadline = time.monotonic() + 8
                while time.monotonic() < deadline:
                    if remote_errors:
                        self.fail(str(remote_errors))
                    try:
                        if check():
                            return
                    except (OSError, urllib.error.URLError):
                        pass
                    if proc.poll() is not None:
                        self.fail("unified server exited: " + proc.stderr.read())
                    time.sleep(0.05)
                self.fail("unified server did not reach expected state")

            def launch(initialize):
                nonlocal proc
                env = {"PATH": os.environ["PATH"], "HOME": directory, "WHITEBOARD_UNIFIED_TEST": "1"}
                args = ["node", str(SERVER), str(config)] + (["--initialize"] if initialize else [])
                proc = subprocess.Popen(args, env=env, stdout=subprocess.DEVNULL,
                                        stderr=subprocess.PIPE, text=True)
                await_condition(lambda: request("journal_read_view")[0] == 200)

            def stop():
                if proc is not None:
                    if proc.poll() is None:
                        proc.terminate()
                    try:
                        proc.wait(timeout=5)
                    except subprocess.TimeoutExpired:
                        proc.kill()
                        proc.wait(timeout=5)
                        self.fail("unified server did not stop gracefully")
                    finally:
                        proc.stderr.close()

            def apply(kind, current, **fields):
                op = {"generation": GENERATION, "opId": str(uuid.uuid4()), "expectedSeq": current["state"]["seq"],
                      "expectedDigest": current["digest"], "type": kind, "id": ID, **fields}
                expected = copy.deepcopy(current["state"])
                expected["seq"] += 1
                records = expected["records"]
                if kind == "publish":
                    records.append({"id": ID, "contentId": digest(op["board"]), "version": 1,
                                    "order": 1, "inserted": False, "board": op["board"]})
                elif kind == "edit":
                    records[0].update(contentId=digest(op["board"]), version=2, board=op["board"])
                elif kind == "delete":
                    records.clear()
                    expected["tombstones"].append({"id": ID, "kind": "deleted", "marker": op["opId"]})
                receipt = {"opId": op["opId"], "fingerprint": digest(op, sort_keys=True),
                           "seq": expected["seq"], "id": ID, "evictedId": None}
                expected["receipts"].append(receipt)
                envelope = seal(expected)
                with mutex:
                    operations.append((op, receipt, envelope))
                status, result = request("journal_apply", op=op)
                self.assertEqual(status, 200, result)
                self.assertEqual(result["receipt"], receipt)
                self.assertEqual(result["committedDigest"], envelope["digest"])
                await_condition(lambda: request("journal_read_view")[1]["pendingCount"] == 0)
                self.assertEqual(request("journal_read_view")[1]["digest"], envelope["digest"])
                return envelope, op

            try:
                launch(True)
                self.assertEqual(request("journal_read_view", token="wrong")[0], 403)
                self.assertEqual(request("journal_read_view", generation="f" * 64)[0], 409)
                self.assertEqual(request("transport_mode")[1]["mode"], "unified")
                initial = seal(state)
                portrait = {"schema": 1, "demo": True, "orientation": "portrait", "objects": []}
                landscape = {"schema": 1, "demo": True, "orientation": "landscape", "objects": []}
                current, publish = apply("publish", initial, board=portrait, evictId=None)
                self.assertEqual(request("history_get", id=ID)[1]["entry"]["board"], portrait)
                self.assertTrue(request("journal_apply", op=publish)[1]["duplicate"])
                self.assertEqual(request("show_history", id=ID)[0], 200)
                self.assertEqual(request("journal_read_view")[1]["seq"], 1)
                current, _ = apply("edit", current, board=landscape, expectedVersion=1)
                self.assertEqual(request("history_get", id=ID)[1]["entry"]["board"], landscape)
                self.assertEqual(request("history_list")[1]["orderedIds"], [ID])
                stop()
                launch(False)
                self.assertEqual(request("journal_read_view")[1]["digest"], current["digest"])
                current, _ = apply("delete", current, expectedVersion=2)
                listing = request("history_list", knownIds=[ID])[1]
                self.assertEqual(listing["deletedIds"], [ID])
                self.assertEqual(listing["orderedIds"], [])
                self.assertIsNone(request("journal_read_view")[1]["latestId"])
                with mutex:
                    self.assertEqual(confirmed, current)
                    self.assertEqual(len(projects), 3)
                self.assertFalse(remote_errors)
            finally:
                stop()


if __name__ == "__main__":
    unittest.main()
