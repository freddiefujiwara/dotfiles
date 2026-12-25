#!/usr/bin/env python3
"""whiteboard-server.mjs: orientation (landscape/portrait) must survive POST/GET."""
import json
import hashlib
import http.server
import threading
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
    # Isolated fake GAS archive: no real board, account, or network.
    archive, deleted, gas_calls = {}, set(), []
    admission_calls = []
    admission_lock = threading.Lock()
    flags = {"fail_delete": False, "bad_snapshot": False}
    entered, release = threading.Event(), threading.Event()
    def digest(scene):
        return hashlib.sha256(json.dumps(scene,separators=(",",":"),ensure_ascii=False).encode()).hexdigest()
    def remember(scene, rev, inserted=False):
        ident = digest(scene)
        archive[ident] = {"id":ident,"rev":str(rev),"board":scene,**({"inserted":True} if inserted else {})}
        return ident
    class Archive(http.server.BaseHTTPRequestHandler):
        def log_message(self,*args): pass
        def do_POST(self):
            body=json.loads(self.rfile.read(int(self.headers["Content-Length"])))
            assert body["token"]==VIEW
            action=body["action"]; ident=body.get("id")
            gas_calls.append(action)
            if action=="history_list":
                if flags.get("pause"):
                    entered.set()
                    assert release.wait(4)
                result={"ok":True,"entries":[{k:v for k,v in x.items() if k!="board"} for x in archive.values()],
                        "deletedIds":[x for x in body["knownIds"] if x in deleted]}
            elif action=="history_get":
                result={"ok":True,"entry":archive[ident].copy(),"editable":True} if ident in archive else {"ok":False,"error":"not found"}
                if flags.get("wrong_snapshot_id") and result.get("entry"): result["entry"]["id"]="a"*64
                if flags["bad_snapshot"] and result.get("entry"): result["entry"]["board"]={"schema":1,"demo":True,"objects":[]}
            elif action=="history_put":
                ident=remember(body["board"],body["rev"])
                result={"ok":True,"retained":True,"entry":{"id":ident}}
            elif action=="history_prepare_edit":
                admission_calls.append(body)
                ident=digest(body["board"])
                assert ident==body["id"]==body["expectedContentId"]
                if flags.get("pause_admission"):
                    entered.set()
                    assert release.wait(4)
                with admission_lock:
                    if flags.get("legacy_gas"): result={"ok":False,"error":"forbidden"}
                    elif flags.get("disable_edit"): result={"ok":False,"error":"history update disabled"}
                    elif ident in deleted: result={"ok":False,"error":"history deleted"}
                    elif ident not in archive and len(archive)>=20: result={"ok":False,"error":"history capacity"}
                    else:
                        if ident not in archive: remember(body["board"],body["rev"])
                        result={"ok":True,"retained":True,"entry":{k:v for k,v in archive[ident].items() if k!="board"}}
                        if flags.get("bad_admission"): result["entry"]["id"]="f"*64
            elif action=="history_update":
                current=archive.get(ident)
                if flags.get("fail_update"): result={"ok":False,"error":"busy"}
                elif current is None: result={"ok":False,"error":"not found"}
                else:
                    content=digest(body["board"])
                    if content!=(current.get("contentId") or ident) and body["expectedContentId"]!=(current.get("contentId") or ident):
                        result={"ok":False,"error":"history conflict"}
                    else:
                        if content!=(current.get("contentId") or ident):
                            current.update(board=body["board"],contentId=content)
                        result={"ok":True,"entry":{k:v for k,v in current.items() if k!="board"}}
                        if flags.get("bad_update"): result["entry"]["contentId"]="f"*64
            elif action=="history_delete":
                if flags["fail_delete"]: result={"ok":False,"error":"busy"}
                else:
                    deleted.add(ident);archive.pop(ident,None);result={"ok":True,"deleted":True}
            else: raise AssertionError(action)
            self.send_response(200);self.send_header("Content-Type","application/json");self.end_headers()
            self.wfile.write(json.dumps(result).encode())
    gas=http.server.ThreadingHTTPServer(("127.0.0.1",0),Archive)
    threading.Thread(target=gas.serve_forever,daemon=True).start()
    env={**os.environ,"HOME":home,"WHITEBOARD_HISTORY_ENDPOINT":f"http://127.0.0.1:{gas.server_port}/"}
    proc = subprocess.Popen(
        ["node", str(SERVER)],
        env=env,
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
        # Editing existing history is an authenticated GAS CAS, followed by
        # an independent invalidation on both SSE and read_view; no live mutation.
        original={**legacy,"objects":[{**OBJ[0],"text":"archive original"}]}
        edit={**legacy,"objects":[{**OBJ[0],"text":"archive edited"}]}
        ident=remember(original,int(base["rev"])-1)
        cursor=request({"action":"read_view","token":VIEW})[1]["historyCursor"]
        payload={"action":"history_update","token":VIEW,"id":ident,"expectedContentId":ident,"board":edit}
        calls=len(gas_calls)
        assert request({**payload,"token":"wrong","key":KEY})[0]==403
        assert request({**payload,"expectedContentId":"invalid"})[0]==400
        assert len(gas_calls)==calls
        # Prime the edit authorization; block GAS to prove SSE and the response
        # do not wait for persistence. An isolated failure survives restart.
        assert request({"action":"history_get","token":VIEW,"id":ident,"edit":True})[1]["editable"]
        flags["fail_update"]=True
        with urllib.request.urlopen(url,timeout=2) as one, urllib.request.urlopen(url,timeout=2) as two:
            assert sse_data(one)["rev"]==base["rev"]
            assert sse_data(two)["rev"]==base["rev"]
            code,done=request(payload)
            assert code==200 and done["pending"] and done["entry"]["contentId"]==digest(edit)
            notice=sse_data(one)
            assert notice==sse_data(two) and notice["entry"]["board"]==edit and notice["pending"]
            assert archive[ident]["board"]==original
            local=request({"action":"history_get","token":VIEW,"id":ident})[1]
            assert local["pending"] and local["entry"]["board"]==edit
            assert request({"action":"history_list","token":VIEW,"knownIds":[ident]})[1]["entries"][-1]["contentId"]==digest(edit)
            after=request({"action":"read_view","token":VIEW,"after":base["rev"],"historyAfter":cursor})[1]
            assert after["unchanged"] and after["historyChanged"]==notice
            assert request({**payload,"board":original})[1]["error"]=="history conflict"
            assert request(payload)[1]["pending"]
            assert request({"action":"delete_history","token":VIEW,"id":ident})[0]==409
        assert (board_file.read_bytes(),board_file.stat().st_mtime_ns)==before
        assert json.loads((board_file.parent/"history-outbox.json").read_text())[0]["entry"]["id"]==ident
        # A process restart must not make a delayed fallback publish twice.
        proc.terminate();proc.wait(timeout=5)
        proc=subprocess.Popen(["node",str(SERVER)],env=env,stdout=subprocess.PIPE,stderr=subprocess.STDOUT,text=True)
        for _ in range(50):
            time.sleep(.1)
            with socket.socket() as sock:
                if sock.connect_ex(("127.0.0.1",8911))==0:break
        else:raise AssertionError("server restart failed")
        flags["fail_update"]=False
        for _ in range(50):
            if archive[ident]["board"]==edit and not json.loads((board_file.parent/"history-outbox.json").read_text()):break
            time.sleep(.1)
        else:raise AssertionError("durable history edit not saved after restart")
        archive.pop(ident)
        assert publish(legacy,id2,t2)[1]["duplicate"]
        assert publish(board,id1,t)[1]["superseded"]
        assert "orientation" not in get_board()

        # Removing the current live figure may replace it only if its exact rev
        # is still current. Removing an older figure is read-only on this server.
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
        # One authenticated API call must delete a history ID and leave
        # unrelated boards/revisions unchanged. Queued slides are not the previous figure.
        current=request({"action":"read_view","token":VIEW})[1]
        current_id=digest(current["board"])
        old_id=remember(legacy,int(current["rev"])-2)
        remember(current["board"],current["rev"])
        future={"schema":1,"demo":True,"objects":[]}
        future_id=remember(future,int(current["rev"])+10000,True)
        delete=lambda ident,**kw:request({"action":"delete_history","key":KEY,"id":ident,**kw})
        calls=len(gas_calls)
        assert delete(old_id,key="wrong")[0]==403
        assert delete("bad")[0]==400
        assert delete(old_id,expectedRev="1")[0]==409
        assert len(gas_calls)==calls
        assert delete("f"*64)[0]==404
        status,result=delete(future_id,key="",token=VIEW)
        assert status==200 and result["deleted"] and not result["replaced"]
        assert future_id in deleted and request({"action":"read_view","token":VIEW})[1]["rev"]==current["rev"]
        assert delete(future_id)[1]["duplicate"]

        # Corrupt replacement and stale revision cannot modify the current board.
        flags["bad_snapshot"]=True
        assert delete(current_id)[0]==502
        assert get_board()==current["board"] and current_id not in deleted
        flags["bad_snapshot"]=False
        # Archive failure after replacing is observable; repeat same ID safely.
        flags["fail_delete"]=True
        status,result=delete(current_id)
        assert status==502 and result["replaced"] and current_id in archive
        assert get_board()==legacy
        flags["fail_delete"]=False
        status,result=delete(current_id)
        assert status==200 and result["deleted"] and not result["replaced"]
        assert current_id in deleted and delete(current_id)[1]["duplicate"]
        assert delete(old_id)[0]==409  # last remaining current board
        # A pending insert must disappear from the server's replay queue.
        status,queued=request({"action":"insert_history","key":KEY,"board":future})
        assert status==200
        assert delete(queued["id"])[1]["deleted"]
        pending=request({"action":"read_view","token":VIEW,"insertAfter":0})[1].get("inserts",[])
        assert queued["id"] not in [x["id"] for x in pending]
        # Current data not yet archived is safely retained before promotion.
        newer={"schema":1,"demo":True,"orientation":"landscape","objects":[]}
        assert post(newer)==200
        new_id=digest(newer)
        flags["pause"]=True
        results=[]
        thread=threading.Thread(target=lambda:results.append(delete(new_id)))
        thread.start();assert entered.wait(2)
        assert post(future)==409
        assert delete(old_id)[0]==409
        calls=len(gas_calls)
        assert request({"action":"history_prepare_edit","token":VIEW,"id":new_id,
                        "expectedContentId":new_id})[1]=={"ok":False,"error":"busy"}
        assert len(gas_calls)==calls
        assert get_board()==newer  # read remains available
        release.set();thread.join(5)
        assert not thread.is_alive() and results[0][0]==200
        assert new_id in deleted and get_board()==legacy
        # A previous snapshot can retain its original URL but change content.
        edited={**legacy,"objects":[{**OBJ[0],"text":"edited previous"}]}
        edited_content=digest(edited)
        assert old_id!=edited_content
        archive[old_id]={**archive[old_id],"board":edited,"contentId":edited_content}
        latest={**board,"objects":[{**OBJ[0],"text":"live to delete"}]}
        assert post(latest)==200
        live_before=read_view(VIEW)[1]
        live_id=remember(live_before["board"],live_before["rev"])
        for invalid in [
            {"board":legacy},
            {"contentId":"invalid"},
        ]:
            good=archive[old_id].copy()
            archive[old_id].update(invalid)
            assert delete(live_id)[0]==502
            assert get_board()==latest and live_id not in deleted
            archive[old_id]=good
        flags["wrong_snapshot_id"]=True
        assert delete(live_id)[0]==502 and get_board()==latest and live_id not in deleted
        flags["wrong_snapshot_id"]=False
        # The same URL can refer to an edited archive and the unedited live
        # board; an ambiguous deletion must not change either.
        live_record=archive[live_id].copy()
        archive[live_id].update({"board":edited,"contentId":edited_content})
        assert delete(live_id)[0]==409
        assert request({"action":"prepare_history_delete","token":VIEW,"id":live_id,
                        "expectedRev":live_before["rev"],"board":edited})[0]==409
        assert get_board()==latest and live_id not in deleted and archive[live_id]["board"]==edited
        archive[live_id]=live_record
        status,result=delete(live_id,expectedRev=live_before["rev"])
        assert status==200 and result["deleted"] and result["replaced"]
        assert get_board()==edited and live_id in deleted
        assert archive[old_id]["id"]==old_id and archive[old_id]["board"]==edited
        assert archive[old_id]["contentId"]==edited_content and old_id not in deleted
        # Directly editing a new live figure needs explicit, non-pruning
        # admission. No browser-supplied figure/revision is trusted.
        archive.clear();deleted.clear()
        fresh={**legacy,"objects":[{**OBJ[0],"text":"unarchived live"}]}
        amended={**legacy,"objects":[{**OBJ[0],"text":"edited admitted live"}]}
        assert post(fresh)==200
        live=read_view(VIEW)[1]
        ident=digest(fresh)
        prepare={"action":"history_prepare_edit","token":VIEW,"id":ident,"expectedContentId":ident}
        assert request({"action":"history_get","token":VIEW,"id":ident,"edit":True})[1]=={"ok":False,"error":"not found"}
        calls=len(gas_calls)
        assert request({**prepare,"token":"wrong","key":KEY})[0]==403
        assert request({**prepare,"token":KEY})[0]==403
        assert request({**prepare,"expectedContentId":"bad"})[0]==400
        assert request({**prepare,"id":"bad"})[0]==400
        assert request({**prepare,"id":"f"*64,"expectedContentId":"f"*64})[1]["error"]=="current board changed"
        assert len(gas_calls)==calls
        for i in range(20):
            remember({**legacy,"objects":[{**OBJ[0],"text":f"preserve {i}"}]},int(live["rev"])-i-1)
        preserved=archive.copy()
        assert request(prepare)[1]=={"ok":False,"error":"history capacity"}
        assert archive==preserved
        archive.pop(next(iter(archive)))
        preserved=archive.copy()
        deleted.add(ident)
        assert request(prepare)[1]=={"ok":False,"error":"history deleted"}
        deleted.remove(ident)
        flags["disable_edit"]=True
        assert request(prepare)[1]=={"ok":False,"error":"history update disabled"}
        flags["disable_edit"]=False
        flags["legacy_gas"]=True
        assert request(prepare)[1]=={"ok":False,"error":"forbidden"}
        flags["legacy_gas"]=False
        assert archive==preserved
        before=board_file.read_bytes(),board_file.stat().st_mtime_ns
        with urllib.request.urlopen(url,timeout=2) as one, urllib.request.urlopen(url,timeout=2) as two:
            assert sse_data(one)["rev"]==live["rev"]==sse_data(two)["rev"]
            # Even if caller supplies bogus board/rev, only captured live data goes to GAS.
            status,result=request({**prepare,"board":amended,"rev":"1"})
            assert status==200 and result["editable"] and result["entry"]==archive[ident]
            assert admission_calls[-1]["board"]==fresh and admission_calls[-1]["rev"]==live["rev"]
            assert archive[ident]=={"id":ident,"board":fresh,"rev":live["rev"]}
            assert len(archive)==20 and all(archive[k]==v for k,v in preserved.items())
            assert request(prepare)[1]==result
            flags["bad_admission"]=True
            assert request(prepare)[0]==502
            flags["bad_admission"]=False
            flags["bad_snapshot"]=True
            assert request(prepare)[0]==502
            flags["bad_snapshot"]=False
            flags["fail_update"]=True
            edit_live={**prepare,"action":"history_update","board":amended}
            status,result=request(edit_live)
            assert status==200 and result["pending"] and result["entry"]["contentId"]==digest(amended)
            event=sse_data(one)
            assert event==sse_data(two) and event["entry"]["id"]==ident and event["entry"]["board"]==amended
            assert archive[ident]["board"]==fresh
            assert request(prepare)[1]["entry"]["board"]==amended  # repeat after concurrent edit
            conflict={**edit_live,"board":{**legacy,"objects":[]}}
            assert request(conflict)[1]["error"]=="history conflict"
        flags["fail_update"]=False
        for _ in range(50):
            if archive[ident]["board"]==amended and not json.loads((board_file.parent/"history-outbox.json").read_text()):break
            time.sleep(.1)
        else:raise AssertionError("admitted history edit not saved")
        assert request(prepare)[1]["entry"]["contentId"]==digest(amended)
        assert read_view(VIEW)[1]["rev"]==live["rev"]
        assert (board_file.read_bytes(),board_file.stat().st_mtime_ns)==before
        assert len(archive)==20 and all(archive[k]==v for k,v in preserved.items())
        # A new live post while admission is in flight is not replaced. The
        # observed old baseline can be archived, but no stale edit is accepted.
        archive.clear()
        racing={**legacy,"objects":[{**OBJ[0],"text":"admission race original"}]}
        assert post(racing)==200
        racing_id=digest(racing)
        flags["pause_admission"]=True
        entered.clear();release.clear();results=[]
        thread=threading.Thread(target=lambda:results.append(request({**prepare,"id":racing_id,"expectedContentId":racing_id})))
        thread.start();assert entered.wait(2)
        assert post(fresh)==200
        release.set();thread.join(5);flags["pause_admission"]=False
        assert not thread.is_alive() and results==[(200,{"ok":False,"error":"current board changed"})]
        assert archive[racing_id]["board"]==racing and "contentId" not in archive[racing_id]
        assert get_board()==fresh and set(archive)=={racing_id}
        print("whiteboard-server_test: ok")
    finally:
        proc.terminate()
        proc.wait(timeout=5)
        gas.shutdown();gas.server_close()


if __name__ == "__main__":
    main()

