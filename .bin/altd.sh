#!/bin/bash
altd /var/log/nginx/a.ze.gs.cmd_log --rules $HOME/.config/altd/rules.json -w switchbot-command,switchbot-custom,switchbot-tv,switchbot-ac,google-home-speaker-wrapper-change-voice,google-home-speaker-wrapper,catt,youtube-play,dirigera-command,ogp,yt-audio,mail-send,slack-duet-check
