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
        # A display command reaches both currently connected SSE viewers.
        def request(payload):
            req=urllib.request.Request("http://127.0.0.1:8911/",data=json.dumps(payload).encode(),headers={"Content-Type":"text/plain"})
            try:
                with urllib.request.urlopen(req,timeout=2) as res:return res.status,json.load(res)
            except urllib.error.HTTPError as e:return e.code,json.load(e)
        def sse_data(stream):
            line=stream.readline().decode()
            assert line.startswith("data: "),line
            assert stream.readline()==b"\n"
            return json.loads(line[6:])
        base=request({"action":"read_view","token":VIEW})[1]
        board_file=pathlib.Path(home)/".local/share/whiteboard/board.json"
        before=board_file.read_bytes(),board_file.stat().st_mtime_ns
        id="a"*64
        url="http://127.0.0.1:8911/events?t="+VIEW
        with urllib.request.urlopen(url,timeout=2) as one, urllib.request.urlopen(url,timeout=2) as two:
            assert sse_data(one)["rev"]==base["rev"]
            assert sse_data(two)["rev"]==base["rev"]
            assert request({"action":"show_history","token":"wrong","id":id})[0]==403
            assert request({"action":"show_history","token":VIEW,"id":"bad"})[0]==400
            code,result=request({"action":"show_history","key":KEY,"id":id})
            assert code==200 and result["ok"]
            for stream in (one,two):
                assert sse_data(stream)=={"action":"show_history","id":id,"cursor":result["cursor"]}
            after=request({"action":"read_view","token":VIEW,"after":base["rev"],"displayAfter":base["displayCursor"]})[1]
            assert after["unchanged"] and after["display"]["id"]==id
            assert "display" not in request({"action":"read_view","token":VIEW})[1]
            assert "display" not in request({"action":"read_view","token":VIEW,"displayAfter":result["cursor"]})[1]
            with urllib.request.urlopen(url,timeout=2) as fresh:
                assert sse_data(fresh)["board"]==base["board"]
            assert request({"action":"show_history","token":VIEW,"id":"b"*64})[0]==200
            assert sse_data(one)["id"]=="b"*64
            assert sse_data(two)["id"]=="b"*64
        assert (board_file.read_bytes(),board_file.stat().st_mtime_ns)==before
        assert read_view(VIEW)[1]["rev"]==base["rev"]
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

        # Removing the current live figure may replace it only if its exact rev
        # is still current. Removing an older figure is read-only on this server.
        import hashlib
        current=request({"action":"read_view","token":VIEW})[1]
        current_id=hashlib.sha256(json.dumps(current["board"],separators=(",",":"),ensure_ascii=False).encode()).hexdigest()
        common={"action":"prepare_history_delete","token":VIEW,"id":current_id,"expectedRev":current["rev"]}
        assert request({**common,"token":"wrong","board":board})[0]==403
        assert request({**common,"expectedRev":"1","board":board})[0]==409
        assert request({**common,"id":"bad"})[0]==400
        assert request(common)[0]==409
        assert request({**common,"board":legacy})[0]==400
        old=request({**common,"id":"a"*64})[1]
        assert not old["replaced"] and old["rev"]==current["rev"]
        replaced=request({**common,"board":board})[1]
        assert replaced["ok"] and replaced["replaced"] and get_board()["orientation"]=="portrait"
        assert int(replaced["rev"])>int(current["rev"])
        assert request({**common,"board":board})[0]==409

        # insert_history queues figures without replacing the live board.
        live_before=request({"action":"read_view","token":VIEW})[1]
        assert request({"action":"insert_history","token":"wrong","board":legacy})[0]==403
        code,ins=request({"action":"insert_history","key":KEY,"board":legacy})
        assert code==200 and ins["inserted"] and ins["id"]
        code,ins2=request({"action":"insert_history","token":VIEW,"board":board})
        assert code==200 and int(ins2["rev"])>int(ins["rev"])
        after=request({"action":"read_view","token":VIEW,"after":live_before["rev"],"insertAfter":0})[1]
        assert after["unchanged"] and [x["id"] for x in after["inserts"]]==[ins["id"],ins2["id"]]
        assert "inserts" not in request({"action":"read_view","token":VIEW,"after":live_before["rev"],"insertAfter":int(ins2["rev"])})[1]
        assert request({"action":"read_view","token":VIEW})[1]["rev"]==live_before["rev"]
        print("whiteboard-server_test: ok")
    finally:
        proc.terminate()
        proc.wait(timeout=5)


if __name__ == "__main__":
    main()

