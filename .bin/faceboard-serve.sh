#!/bin/sh
export PATH=$HOME/.local/opt/node24/bin:$HOME/.local/bin:$PATH
curl -fsS http://127.0.0.1:2525/health >/dev/null 2>&1 && exit 0
exec faceboard serve >> ~/.local/faceboard.log 2>&1
