#!/usr/bin/env python3
"""Bidirectional whiteboard board sync between ze and GAS (1-minute cron).

The newer side wins: if the GAS board revision is newer than the ze file,
pull it to ze; otherwise, if the ze file changed since the last sync,
push it to GAS. Both POSTs carry a token (magic token for GAS, write key
for ze); token values are read from local files, never stored here.
"""
import json
import pathlib
import re
import urllib.request

GAS_URL = 'https://script.google.com/macros/s/AKfycbwCfHakfs0G9-pJYF3VgmSp_TQji7XrNGiodsup08bmBDPr9fdKA39X5M4MAI3BHR1t/exec'
ZE_URL = 'http://127.0.0.1:8911/'


def post(url, body):
    req = urllib.request.Request(url, data=json.dumps(body).encode(),
                                 headers={'Content-Type': 'text/plain'})
    return json.loads(urllib.request.urlopen(req, timeout=30).read())


def read_token(share_text):
    match = re.search(r'#magic=([0-9a-f]+)', share_text)
    if not match:
        raise ValueError('magic token not found in share file')
    return match.group(1)


def write_state(state_file, value):
    state_file.parent.mkdir(parents=True, exist_ok=True)
    state_file.write_text(value)


def sync(ze_board, state_file, token, write_key,
         gas_url=GAS_URL, ze_url=ZE_URL, post_fn=post, log=print):
    """Sync one round. Returns 'pulled', 'synced', or 'unchanged'."""
    ze_mtime_ms = int(ze_board.stat().st_mtime * 1000)
    state = state_file.read_text().strip() if state_file.exists() else ''

    # GAS -> ze (GAS newer than last sync and newer than ze file)
    gas = post_fn(gas_url, {'action': 'read', 'token': token})
    if gas.get('ok') and gas.get('rev') and gas['rev'] != state:
        if int(gas['rev']) > ze_mtime_ms:
            res = post_fn(ze_url, {'key': write_key, 'board': gas['board']})
            if res.get('ok'):
                write_state(state_file, str(int(ze_board.stat().st_mtime * 1000)))
                log('pulled from GAS', gas['rev'])
                return 'pulled'

    # ze -> GAS
    mtime = str(ze_mtime_ms)
    if state == mtime:
        return 'unchanged'
    board = json.loads(ze_board.read_text())
    res = post_fn(gas_url, {'key': token, 'board': board})
    if not res.get('ok'):
        raise SystemExit(f"sync failed: {res}")
    write_state(state_file, mtime)
    log('synced to GAS', res.get('rev'))
    return 'synced'


def main(home=None, post_fn=post):
    home = pathlib.Path.home() if home is None else home
    token = read_token((home / 'gd/Downloads/health_share_url.txt').read_text())
    write_key = (home / '.config/whiteboard/write-key').read_text().strip()
    sync(home / '.local/share/whiteboard/board.json',
         home / '.local/state/whiteboard-sync/last',
         token, write_key, post_fn=post_fn)
    return 0


if __name__ == '__main__':
    raise SystemExit(main())
