#!/usr/bin/env bats

@test "wrapper is valid bash" {
  run bash -n "$BATS_TEST_DIRNAME/../.bin/playwright-withings.sh"
  [ "$status" -eq 0 ]
}

@test "wrapper clones the independent repository" {
  run grep -F "freddiefujiwara/playwright-withings.git" \
    "$BATS_TEST_DIRNAME/../.bin/playwright-withings.sh"
  [ "$status" -eq 0 ]
}
