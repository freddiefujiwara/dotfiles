#!/usr/bin/env python3
import json, pathlib, re, urllib.request

home = pathlib.Path.home()
ze_board = home / '.local/share/whiteboard/board.json'
state_file = home / '.local/state/whiteboard-sync/last'
gas_url = 'https://script.google.com/macros/s/AKfycbwCfHakfs0G9-pJYF3VgmSp_TQji7XrNGiodsup08bmBDPr9fdKA39X5M4MAI3BHR1t/exec'

def post(url, body):
    req = urllib.request.Request(url, data=json.dumps(body).encode(),
                                 headers={'Content-Type': 'text/plain'})
    return json.loads(urllib.request.urlopen(req, timeout=30).read())

share = (home / 'gd/Downloads/health_share_url.txt').read_text()
token = re.search(r'#magic=([0-9a-f]+)', share).group(1)
write_key = (home / '.config/whiteboard/write-key').read_text().strip()

ze_mtime_ms = int(ze_board.stat().st_mtime * 1000)
state = state_file.read_text().strip() if state_file.exists() else ''

# GAS -> ze (GAS newer than last sync and newer than ze file)
gas = post(gas_url, {'action': 'read', 'token': token})
if gas.get('ok') and gas.get('rev') and gas['rev'] != state:
    gas_rev_ms = int(gas['rev'])
    if gas_rev_ms > ze_mtime_ms:
        res = post('http://127.0.0.1:8911/', {'key': write_key, 'board': gas['board']})
        if res.get('ok'):
            state_file.parent.mkdir(parents=True, exist_ok=True)
            state_file.write_text(str(int(ze_board.stat().st_mtime * 1000)))
            print('pulled from GAS', gas['rev'])
            raise SystemExit(0)

# ze -> GAS
mtime = str(ze_mtime_ms)
if state == mtime:
    raise SystemExit(0)
board = json.loads(ze_board.read_text())
res = post(gas_url, {'key': token, 'board': board})
if not res.get('ok'):
    raise SystemExit(f"sync failed: {res}")
state_file.parent.mkdir(parents=True, exist_ok=True)
state_file.write_text(mtime)
print('synced to GAS', res.get('rev'))
