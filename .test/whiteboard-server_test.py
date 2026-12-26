#!/usr/bin/env python3
"""The retired executable refuses startup without touching archived local state."""
import os
import pathlib
import subprocess
import tempfile
import unittest

SERVER = pathlib.Path(__file__).resolve().parent.parent / ".bin/whiteboard-server.mjs"


class RetiredLegacyTest(unittest.TestCase):
    def test_refuses_even_with_old_configuration_and_preserves_archive(self):
        with tempfile.TemporaryDirectory(prefix="whiteboard-retired-") as home:
            root = pathlib.Path(home)
            files = {
                root / ".local/share/whiteboard/board.json": b'{"synthetic":"board"}',
                root / ".local/share/whiteboard/post-meta.json": b'{"synthetic":"meta"}',
                root / ".local/share/whiteboard/history-outbox.json": b'[{"synthetic":"pending"}]',
                root / ".config/whiteboard/write-key": b"k" * 40,
                root / ".config/whiteboard/view-token": b"v" * 40,
            }
            for name, value in files.items():
                name.parent.mkdir(parents=True, exist_ok=True)
                name.write_bytes(value)
                name.chmod(0o600)

            def snapshot():
                return {str(p.relative_to(root)): (p.read_bytes(), p.stat().st_mode, p.stat().st_mtime_ns)
                        for p in root.rglob("*") if p.is_file()}

            before = snapshot()
            env = {"HOME": home, "PATH": os.environ["PATH"],
                   "WHITEBOARD_HISTORY_ENDPOINT": "http://127.0.0.1:1/"}
            result = subprocess.run(["node", str(SERVER)], env=env, capture_output=True,
                                    text=True, timeout=3, check=False)
            self.assertEqual(result.returncode, 1)
            self.assertEqual(result.stdout, "")
            self.assertIn("legacy writer retired", result.stderr)
            self.assertEqual(snapshot(), before)


if __name__ == "__main__":
    unittest.main()
