#!/usr/bin/env python3
"""whiteboard-server.mjs: orientation (landscape/portrait) must survive POST/GET."""
import json
import os
import pathlib
import socket
import subprocess
import tempfile
import time
import urllib.error
import urllib.request

SERVER = pathlib.Path(__file__).resolve().parent.parent / ".bin" / "whiteboard-server.mjs"
KEY = "k" * 40
VIEW = "v" * 40
OBJ = [{"id": "bg", "type": "rect", "x": 0, "y": 0, "w": 675, "h": 1200,
        "color": "#ffffff", "text": ""}]


def post(board):
    req = urllib.request.Request(
        "http://127.0.0.1:8911/",
        data=json.dumps({"key": KEY, "board": board}).encode(),
        headers={"Content-Type": "application/json"},
    )
    try:
        with urllib.request.urlopen(req) as r:
            return r.status
    except urllib.error.HTTPError as e:
        return e.code


def get_board():
    with urllib.request.urlopen("http://127.0.0.1:8911/?t=" + VIEW) as r:
        return json.load(r)["board"]


def main():
    # On the live host the real server already owns the port; CI runs this.
    with socket.socket() as s:
        if s.connect_ex(("127.0.0.1", 8911)) == 0:
            print("whiteboard-server_test: port 8911 in use, skipped")
            return
    home = tempfile.mkdtemp()
    cfg = pathlib.Path(home) / ".config" / "whiteboard"
    cfg.mkdir(parents=True)
    (cfg / "write-key").write_text(KEY)
    (cfg / "view-token").write_text(VIEW)
    proc = subprocess.Popen(
        ["node", str(SERVER)],
        env={**os.environ, "HOME": home},
        stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True,
    )
    try:
        for _ in range(50):
            time.sleep(0.1)
            with socket.socket() as s:
                if s.connect_ex(("127.0.0.1", 8911)) == 0:
                    break
        else:
            raise AssertionError("server did not start: " + proc.stdout.read())

        board = {"schema": 1, "demo": True, "orientation": "portrait", "objects": OBJ}
        assert post(board) == 200
        assert get_board()["orientation"] == "portrait"
        saved = json.loads(
            (pathlib.Path(home) / ".local/share/whiteboard/board.json").read_text())
        assert saved["orientation"] == "portrait"

        assert post({**board, "orientation": "landscape"}) == 200
        assert get_board()["orientation"] == "landscape"

        assert post({**board, "orientation": "diagonal"}) == 400

        legacy = {"schema": 1, "demo": True, "objects": OBJ}
        assert post(legacy) == 200
        assert "orientation" not in get_board()
        print("whiteboard-server_test: ok")
    finally:
        proc.terminate()
        proc.wait(timeout=5)


if __name__ == "__main__":
    main()
