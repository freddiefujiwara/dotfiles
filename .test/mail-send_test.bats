#!/usr/bin/env bats
# Tests for the `mail-send` command (pull-type mail sender for gmail-gas).
#
# The payload endpoint is a local stub server serving a JSON file the
# tests can rewrite; sendmail is replaced by a capture script via
# MAIL_SEND_SENDMAIL. Config and state live under $BATS_TEST_TMPDIR.

setup() {
  export MAIL_SEND_CONFIG="$BATS_TEST_TMPDIR/config.json"
  export MAIL_SEND_STATE_DIR="$BATS_TEST_TMPDIR/state"
  export MAIL_SEND_SENDMAIL="$BATS_TEST_TMPDIR/fake-sendmail"
  export MAIL_SEND_CAPTURE="$BATS_TEST_TMPDIR/captured.eml"
  export MAIL_SEND_CALLS="$BATS_TEST_TMPDIR/sendmail.calls"
  export REPORT_FILE="$BATS_TEST_TMPDIR/reports.log"
  export MAIL_SEND_ALIASES="$BATS_TEST_TMPDIR/aliases"
  printf 'rakuten: fumikazu\noncolo: fumikazu\npostmaster: root\n' \
    > "$MAIL_SEND_ALIASES"
  PAYLOAD_FILE="$BATS_TEST_TMPDIR/payload.json"
  BIN="$(dirname "$BATS_TEST_FILENAME")/../.bin/mail-send"

  cat > "$MAIL_SEND_SENDMAIL" <<'EOF'
#!/bin/sh
cat > "$MAIL_SEND_CAPTURE"
echo x >> "$MAIL_SEND_CALLS"
exit 0
EOF
  chmod +x "$MAIL_SEND_SENDMAIL"

  cat > "$PAYLOAD_FILE" <<'EOF'
{"from": "rakuten@ze.gs", "to": "someone@example.jp", "cc": "cc@example.jp",
 "subject": "test subject", "message": "hello body",
 "inReplyTo": "<orig@example.jp>", "references": "<orig@example.jp>"}
EOF

  cat > "$BATS_TEST_TMPDIR/stub.py" <<'EOF'
import os
from http.server import BaseHTTPRequestHandler, HTTPServer

class Handler(BaseHTTPRequestHandler):
    def do_GET(self):
        with open(os.environ["PAYLOAD_FILE"], "rb") as fh:
            body = fh.read()
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", str(len(body)))
        self.end_headers()
        self.wfile.write(body)

    def do_POST(self):
        length = int(self.headers.get("Content-Length", 0))
        body = self.rfile.read(length)
        with open(os.environ["REPORT_FILE"], "ab") as fh:
            fh.write(body + b"\n")
        self.send_response(200)
        self.send_header("Content-Type", "application/json")
        self.send_header("Content-Length", "2")
        self.end_headers()
        self.wfile.write(b"{}")

    def log_message(self, *args):
        pass

server = HTTPServer(("127.0.0.1", 0), Handler)
# HTTPServer has bound and started listening before publishing the port.
port_file = os.environ["PORT_FILE"]
with open(port_file + ".tmp", "w", encoding="ascii") as fh:
    fh.write(str(server.server_port) + "\n")
os.replace(port_file + ".tmp", port_file)
server.serve_forever()
EOF
  local port_file="$BATS_TEST_TMPDIR/stub.port" port
  PAYLOAD_FILE="$PAYLOAD_FILE" PORT_FILE="$port_file" python3 "$BATS_TEST_TMPDIR/stub.py" &
  STUB_PID=$!
  # Wait on readiness rather than assuming the child starts before mail-send.
  for _ in {1..100}; do
    [[ -s "$port_file" ]] && break
    kill -0 "$STUB_PID" 2>/dev/null || break
    sleep 0.05
  done
  if [[ ! -s "$port_file" ]]; then
    echo "mail stub did not start" >&2
    return 1
  fi
  read -r port < "$port_file"
  printf '{"payload_url": "http://127.0.0.1:%s/exec", "token": "test-token"}' "$port" \
    > "$MAIL_SEND_CONFIG"
}

teardown() {
  if [[ -n "${STUB_PID:-}" ]]; then
    kill "$STUB_PID" 2>/dev/null || true
    wait "$STUB_PID" 2>/dev/null || true
  fi
}

@test "sends the fetched payload and records the attempt" {
  run "$BIN" attempt-1
  [ "$status" -eq 0 ]
  [ "$output" = "SENT attempt-1" ]
  grep -q "^From: rakuten@ze.gs" "$MAIL_SEND_CAPTURE"
  grep -q "^To: someone@example.jp" "$MAIL_SEND_CAPTURE"
  grep -q "^Cc: cc@example.jp" "$MAIL_SEND_CAPTURE"
  grep -q "^Subject: test subject" "$MAIL_SEND_CAPTURE"
  grep -q "^In-Reply-To: <orig@example.jp>" "$MAIL_SEND_CAPTURE"
  grep -q "attempt-1" "$MAIL_SEND_STATE_DIR/sent.tsv"
}

@test "a second call for the same attempt does not resend" {
  "$BIN" attempt-2 >/dev/null
  run "$BIN" attempt-2
  [ "$output" = "ALREADY_SENT attempt-2" ]
  [ "$(wc -l < "$MAIL_SEND_CALLS")" -eq 1 ]
}

@test "reports sent to gmail-gas after a successful send" {
  run "$BIN" attempt-4
  [ "$output" = "SENT attempt-4" ]
  grep -q '"action": "ze_report"' "$REPORT_FILE"
  grep -q '"attempt": "attempt-4"' "$REPORT_FILE"
  grep -q '"status": "sent"' "$REPORT_FILE"
}

@test "reports failed when sendmail fails, and does not record the attempt" {
  cat > "$BATS_TEST_TMPDIR/fail-sendmail" <<'EOF'
#!/bin/sh
cat > /dev/null
exit 1
EOF
  chmod +x "$BATS_TEST_TMPDIR/fail-sendmail"
  export MAIL_SEND_SENDMAIL="$BATS_TEST_TMPDIR/fail-sendmail"
  run "$BIN" attempt-5
  [[ "$output" == ERROR* ]]
  grep -q '"attempt": "attempt-5"' "$REPORT_FILE"
  grep -q '"status": "failed"' "$REPORT_FILE"
  grep -q '"reason": "sendmail rc=1"' "$REPORT_FILE"
  [ ! -e "$MAIL_SEND_STATE_DIR/sent.tsv" ]
}

@test "reports failed and does not send when the From alias is not registered" {
  cat > "$PAYLOAD_FILE" <<'EOF'
{"from": "nosuch@ze.gs", "to": "a@example.jp", "cc": "",
 "subject": "x", "message": "y", "inReplyTo": "", "references": ""}
EOF
  run "$BIN" attempt-6
  [[ "$output" == ERROR* ]]
  [ ! -e "$MAIL_SEND_CALLS" ]
  grep -q '"attempt": "attempt-6"' "$REPORT_FILE"
  grep -q '"status": "failed"' "$REPORT_FILE"
  grep -q '"reason": "from_not_registered: nosuch@ze.gs"' "$REPORT_FILE"
  [ ! -e "$MAIL_SEND_STATE_DIR/sent.tsv" ]
}

@test "rejects an invalid attempt id without sending" {
  run "$BIN" "../etc/passwd"
  [ "$output" = "ERROR bad attempt id" ]
  [ ! -e "$MAIL_SEND_CALLS" ]
  [ ! -e "$REPORT_FILE" ]
}

@test "rejects a non-ze.gs From without sending" {
  cat > "$PAYLOAD_FILE" <<'EOF'
{"from": "someone@example.com", "to": "a@example.jp", "cc": "",
 "subject": "x", "message": "y", "inReplyTo": "", "references": ""}
EOF
  run "$BIN" attempt-3
  [[ "$output" == ERROR* ]]
  [ ! -e "$MAIL_SEND_CALLS" ]
  [ ! -e "$REPORT_FILE" ]
}
