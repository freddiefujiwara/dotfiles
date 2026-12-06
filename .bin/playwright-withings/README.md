# playwright-withings

Fetches recent weight measurements from the Withings web journal
(app.withings.com) with Playwright and posts them to health-gas, which
stores them in the `withings_measurements` sheet.

The official Withings API requires a Withings+ subscription for data
sharing on accounts created after 2026-10-12, so this uses the logged-in
web journal instead. Run it at most once a day.

## Login

The journal login uses an email temporary code (no password). The script
keeps the browser session in `~/.config/playwright-withings/auth.json`
(mode 600). When the session has expired, it requests a new code and
retrieves it through gmail-gas (`action: "withings_login_code"`), which
only returns codes sent to the fixed Withings account address.

## Config

Create `~/.config/playwright-withings/config.json` (mode 600) from
`config.example.json`:

- `email`: Withings account email
- `gmailGasUrl` / `gmailGasToken`: gmail-gas endpoint and the dedicated
  `WITHINGS_CODE_TOKEN` value
- `healthGasUrl` / `healthGasToken`: health-gas endpoint and the dedicated
  `WITHINGS_INGEST_TOKEN` value
- `days`: how many days of measurements to fetch (default 7)

## Run

On the home server this is run once a day from cron through the
`playwright-withings.sh` wrapper in dotfiles `.bin/`, which installs
dependencies into a cache directory, logs to `~/.playwright-withings.log`,
and mails `~/.config/playwright-withings/notify-to` on failure.

```bash
~/.bin/playwright-withings.sh            # fetch and post to health-gas
~/.bin/playwright-withings.sh --dry-run  # print measurements, post nothing
```

## Tests

Parser tests live in dotfiles `.test/playwright-withings_test.bats` and
run with `./test.sh` (Bats) from the dotfiles root.
