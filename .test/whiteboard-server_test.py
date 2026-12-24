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


def post(board, **auth):
    req = urllib.request.Request(
        "http://127.0.0.1:8911/",
        data=json.dumps({**(auth or {"key": KEY}), "board": board}).encode(),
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
        # Browser history uses its existing viewer permission, without a write key.
        assert post(board, action="write_view", token=VIEW) == 200
        assert get_board()["orientation"] == "portrait"
        assert post(legacy, action="write_view", token="wrong") == 403
        assert post(legacy, action="write_view", token=KEY) == 403
        assert post(legacy, token=VIEW) == 403
        assert post(legacy, action="write_view", key=KEY) == 403
        assert post({**board, "orientation": "diagonal"}, action="write_view", token=VIEW) == 400
        assert get_board()["orientation"] == "portrait"
        with urllib.request.urlopen("http://127.0.0.1:8911/?t=" + VIEW) as response:
            previous = int(json.load(response)["rev"])
        assert post(legacy, action="write_view", token=VIEW) == 200
        with urllib.request.urlopen("http://127.0.0.1:8911/?t=" + VIEW) as response:
            latest = json.load(response)
        assert int(latest["rev"]) > previous
        assert "orientation" not in latest["board"]
        def read_view(t, after=None):
            req=urllib.request.Request("http://127.0.0.1:8911/", data=json.dumps({"action":"read_view","token":t,"after":after}).encode(),headers={"Content-Type":"text/plain"})
            try:
                with urllib.request.urlopen(req) as res: return res.status,json.load(res)
            except urllib.error.HTTPError as e: return e.code,json.load(e)
        assert read_view("wrong")[0] == 403
        assert read_view(KEY)[0] == 403
        status,payload=read_view(VIEW)
        assert status == 200 and payload["board"] == latest["board"]
        assert read_view(VIEW,payload["rev"])[1]["unchanged"] is True
        def publish(scene, ident, submitted, token=VIEW):
            req=urllib.request.Request("http://127.0.0.1:8911/",data=json.dumps({"action":"publish_view","token":token,"postId":ident,"submittedAt":submitted,"board":scene}).encode(),headers={"Content-Type":"text/plain"})
            try:
                with urllib.request.urlopen(req) as res: return res.status,json.load(res)
            except urllib.error.HTTPError as e:return e.code,json.load(e)
        # Direct and fallback replay share the exact same ID and ordering.
        time.sleep(.01)
        t=int(time.time()*1000);id1="a"*36;id2="b"*36
        assert publish(board,id1,t,"wrong")[0]==403
        assert publish(board,"bad",t)[0]==400
        assert publish(board,id1,t+120000)[0]==400
        code,first=publish(board,id1,t);assert code==200 and first["ok"]
        assert get_board()["orientation"]=="portrait"
        code,dup=publish(board,id1,t);assert dup["duplicate"] and dup["rev"]==first["rev"]
        assert publish(legacy,id1,t)[0]==409
        time.sleep(.01);t2=int(time.time()*1000)
        code,next_board=publish(legacy,id2,t2);assert code==200 and next_board["ok"]
        assert publish(board,id1,t)[1]["superseded"]
        assert "orientation" not in get_board()
        # A process restart must not make a delayed fallback publish twice.
        proc.terminate();proc.wait(timeout=5)
        proc=subprocess.Popen(["node",str(SERVER)],env={**os.environ,"HOME":home},stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
        for _ in range(50):
            time.sleep(.1)
            with socket.socket() as sock:
                if sock.connect_ex(("127.0.0.1",8911))==0:break
        else:raise AssertionError("server restart failed")
        assert publish(legacy,id2,t2)[1]["duplicate"]
        assert publish(board,id1,t)[1]["superseded"]
        assert "orientation" not in get_board()
        print("whiteboard-server_test: ok")
    finally:
        proc.terminate()
        proc.wait(timeout=5)


if __name__ == "__main__":
    main()
