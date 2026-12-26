# Dotfiles

This repository has my basic dotfiles and setup notes.
It is very small and simple.

## What is inside

- `setup.sh`: install and link the dotfiles.
- `test.sh`: run tests with `bats`.
- `vimrc`: basic Vim settings.
- `.muttrc`: Mutt email client settings.
- `.bin/`: small helper commands.
- `.newsboat/`: Newsboat RSS settings.
- `.config/`: app configuration files.
- `.codex/` / `.gemini/`: AI CLI settings installed by `setup.sh`.

## Commands in `.bin/`

Each file in `.bin/` is a command.

- `dirigera-command`: operate IKEA DIRIGERA lights (on/off/level, by light name, group, or `all`).
- `google-home-speaker-wrapper`: play text on Google Home with `catt` and `gtts-cli`.
- `google-home-speaker-wrapper-change-voice`: switch `google-home-speaker-wrapper` between `openai.fm.sh` and `gtts-cli`.
- `mf-liability-to-csv.sh`: convert MoneyForward liability JSON to CSV.
- `mf-to-csv.sh`: convert MoneyForward account JSON to CSV.
- `mfcf-to-rss.sh`: convert MoneyForward Cash Flow JSON to RSS.
- `ogp`: queue a URL for Open Graph fetching by `ogp-batch` (called through `altd` from a web request).
- `ogp-batch`: fetch the URLs queued by `ogp`, extract Open Graph tags, and publish them as JSON for Google Apps Script.
- `openai.fm.sh`: create an MP3 from text using the OpenAI speech API.
- `openai.img.sh`: generate an image using the OpenAI image API.
- `playwright-mf.sh`: run the MoneyForward scrapers (playwright-mf) and regenerate the asset data and cash-flow feeds.
- `playwright-mf-watchdog.sh`: check that the daily playwright-mf outputs (live feed, breakdown CSV, and the last 13 monthly archives) are present, fresh, and month-consistent; mail an alert otherwise.
- `room.sh`: download Rakuten Room collections and items to JSON files.
- `switchbot-ac`: send an AC command to SwitchBot.
- `switchbot-command`: send a basic command to SwitchBot.
- `switchbot-common`: shared functions for SwitchBot scripts.
- `switchbot-custom`: send a custom command to SwitchBot.
- `switchbot-devices`: list SwitchBot devices.
- `switchbot-status`: get SwitchBot device status.
- `switchbot-tv`: set a TV channel with SwitchBot.
- `update-region-weights`: derive region allocation weights from MSCI fact sheets and update the region-weights CSV on Drive (monthly job, used by the asset dashboard).
- `x-switch.sh`: switch X (Twitter) CLI auth file.
- `x-notify-rss.sh`: convert Twitter notification JSON to RSS.
- `x-stats-rss.sh`: convert X (Twitter) stats JSON to RSS.
- `x-to-rss.sh`: convert tweets JSON to RSS.
- `youtube-play`: cast a YouTube video to Google Home with `catt`.
- `yt-audio`: queue a YouTube video ID for async audio URL extraction (called through `altd`).
- `yt-audio-batch`: drain the `yt-audio` queue, extract audio stream URLs with `yt-dlp -g`, and publish them as JSON (cron).

## `.newsboat/` settings

- `config`: basic Newsboat settings (browser, sort order).
- `keys`: key bindings (Vim-like).
- `urls`: RSS feed list.

## `.config/` settings

- `nvim/init.vim`: Neovim settings.
- `alacritty/alacritty.toml`: Alacritty terminal settings.
- `i3/config`: i3 window manager settings.
- `i3status/config`: i3status bar settings.
- `mise/config.toml`: mise tool version settings.

## Before you run `setup.sh`

`setup.sh` copies the files in this repo into `$HOME` and downloads vim-plug with `curl`. That is all it does. The commands in `.bin/` also need tools and credential files that are not in this repo. On a new machine, prepare these first.

### Tools you need on `PATH`

- `bash`, `git`, `curl`: to clone this repo and run `setup.sh`.
- `jq`: used by the MoneyForward converters, `openai.fm.sh`, `openai.img.sh`, `room.sh`, the SwitchBot commands, and the X RSS scripts.
- `wget`, `openssl`: used by the SwitchBot commands.
- `python3`: used by `dirigera-command` and `ogp-batch`.
- `catt`, `gtts-cli`: used by `google-home-speaker-wrapper` and `youtube-play`. Both come from Python packages (see below).
- `x`: the x-cli binary, used by `x-switch.sh` and `x-to-rss.sh`.
- `node`, `npm`: used by `playwright-mf.sh`, which clones and runs the playwright-mf scrapers. Its failure notifications go through `/usr/sbin/sendmail`.
- `newsboat`, `mutt`, Vim or Neovim: the apps whose settings this repo installs (`.newsboat/`, `.muttrc`, `vimrc/`). The settings do nothing until the apps exist.
- `bats`: only for running the tests (`./test.sh`).

### Python packages

Install with `pip` (on my machine they live in the mise Python environment):

- `dirigera`: for `dirigera-command`.
- `catt` and `gTTS`: for the Google Home commands (`gTTS` provides `gtts-cli`).

### Credential files (not in this repo)

Create these by hand on the new machine. The commands that need them fail without them.

- `~/.switchbot.tk`, `~/.switchbot.sc`: SwitchBot API token and secret. Read by `switchbot-common`, so every `switchbot-*` command needs them.
- `~/.openai`: OpenAI API key (the file contains only the key). Read by `openai.fm.sh` and `openai.img.sh`.
- `~/.config/x-cli/`: auth files for the `x` CLI. `x-switch.sh` switches the active file in this directory.
- `~/.dirigera-token`, `~/.dirigera-ip`: DIRIGERA hub token and hub IP address. Read by `dirigera-command`. Keep the token file at mode 600.
- `~/.config/playwright-mf/gas-url`: the Google Apps Script web app URL that `playwright-mf.sh` calls at the end of a run. The URL works like a token, so keep the file at mode 600. The same directory holds `auth.json`, the saved MoneyForward session the scrapers use.

## Quick start

1. Clone the repo to your home directory:

   ```bash
   git clone https://github.com/freddiefujiwara/dotfiles.git ~/.dotfiles
   ```

2. Go into the repo:

   ```bash
   cd ~/.dotfiles
   ```

3. Run setup:

   ```bash
   ./setup.sh
   ```

## What `setup.sh` does

The `setup.sh` command links the files in this repo to your home directory.
If a file already exists, you may need to back it up first.
It also copies `.gemini/settings.json` to `$HOME/.gemini/` if it exists in the repository.

## Update

To get the latest changes:

```bash
git pull
./setup.sh
```

## Test

To run tests:

```bash
./test.sh
```

This uses `bats`. You need to install it first.

## Notes

- This repo is for personal use, but you can read it as an example.
- Please check the files before you run `setup.sh`.

### Whiteboard distributor: legacy writer retired

Production uses the unified distributor/GAS journal. The old
`.bin/whiteboard-server.mjs` path is an unconditional refusal stub so setup
can overwrite an installed executable rather than leave a writable old copy.
The old history queue code is removed. No backup, historical board, archive,
or migration evidence is deleted. The pure legacy snapshot inspection below
is retained for cross-version recovery and migration validation.

See [the unified delivery documentation](prototype/whiteboard/UNIFIED-DELIVERY.md)
for current runtime and historical test-pin guidance.

### Whiteboard unified-record migration: phase 1 shadow checks (historical)

`node --test .test/whiteboard-shadow_test.mjs` runs the isolated, synthetic
legacy snapshot checks. `.bin/whiteboard-shadow.mjs` is a pure library, not a
migration command and not used by the running server. It has no filesystem,
network, credential, or write access. Its input consists of the legacy raw
`{rev,board}` (or null), fully normalized archived `{id,rev,contentId?,board,inserted?}`
records in existing order, complete tombstone generation map, and persisted
history-outbox jobs. `complete:true` is an explicit assertion by the future
snapshot collector, **not** proof of a consistent production snapshot; an
ordinary history_list response cannot supply all tombstones. Board shape must
be validated upstream by the existing canonical board validator before hashing.

The output contains only record metadata and diagnostics; it does not serialize
board contents or tombstone generation values. Existing stable IDs, original
archive revisions, and order are preserved. An edited archive under the raw
live hash is the canonical record, not an extra slide. Matching another record's
content digest alone does not identify a stable ID.

The shadow is deliberately not ready if a raw board requires admission,
history is full, raw is tombstoned, a collision/invalid record is found, or
pending writes exist. A virtual live record or a suggested previous ID is only
a preview; no file, tombstone, current pointer, history entry, or queue is
modified. No history is evicted by these checks. Ordinary publishing retains
its existing behavior. A later migration must obtain a consistent, complete
snapshot and resolve every diagnostic before switching write authority. These
tests do not establish production data readiness or enable a new API.

### Unified whiteboard distributor writer (phase 3 prototype, historical)

The optional offline reference model in
[`prototype/whiteboard/`](prototype/whiteboard/README.md) exercises atomic
local manifest commits, durable projection replay and rollback fencing with
synthetic fixtures. It is not connected to the live distribution service or
GAS. Run `node --test .test/whiteboard-durable-writer_test.mjs`.

### Unified whiteboard delivery (explicit isolated staging)

The separate [unified delivery daemon](prototype/whiteboard/UNIFIED-DELIVERY.md)
implements authenticated canonical operations, local durable commits, SSE and
asynchronous GAS projection. It does not replace the default legacy server.
It requires an independently fenced staging GAS deployment, a private
configuration and data directory, and an explicitly reviewed bootstrap.
