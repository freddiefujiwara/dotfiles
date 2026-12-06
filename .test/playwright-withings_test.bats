#!/usr/bin/env bats

setup() {
  script_dir="$(cd "$BATS_TEST_DIRNAME/../.bin/playwright-withings" && pwd)"
}

@test "parses an English detail page with placeholders" {
  run node -e '
    const { parseMeasurementText } = require(process.argv[1] + "/lib/parse");
    const text = [
      "Weight",
      "Jan 2, 2026 at 7:30 AM",
      "80.5 kg",
      "BMI 28.1",
      "Fat mass --",
      "Visceral fat --",
      "Lean mass --",
      "Water mass --",
      "Bone mass --",
      "Muscle mass --",
    ].join("\n");
    console.log(JSON.stringify(parseMeasurementText(text)));
  ' "$script_dir"
  [ "$status" -eq 0 ]
  [[ "$output" == *'"measured_at":"2026-01-02T07:30:00+09:00"'* ]]
  [[ "$output" == *'"weight_kg":80.5'* ]]
  [[ "$output" == *'"bmi":28.1'* ]]
  [[ "$output" != *'fat_mass_kg'* ]]
}

@test "parses full body composition" {
  run node -e '
    const { parseMeasurementText } = require(process.argv[1] + "/lib/parse");
    const text = [
      "Weight 80.0 kg",
      "BMI 28.0",
      "Body fat 25.0 %",
      "Fat mass 20.0 kg",
      "Visceral fat 12",
      "Lean mass 60.0 kg",
      "Water mass 44.0 kg",
      "Bone mass 3.0 kg",
      "Muscle mass 57.0 kg",
      "Heart rate 62 bpm",
      "December 6, 2026 7:05 AM",
    ].join("\n");
    console.log(JSON.stringify(parseMeasurementText(text)));
  ' "$script_dir"
  [ "$status" -eq 0 ]
  [[ "$output" == *'"body_fat_percent":25'* ]]
  [[ "$output" == *'"fat_mass_kg":20'* ]]
  [[ "$output" == *'"visceral_fat_level":12'* ]]
  [[ "$output" == *'"muscle_mass_kg":57'* ]]
  [[ "$output" == *'"heart_rate_bpm":62'* ]]
}

@test "returns null without a timestamp or weight" {
  run node -e '
    const { parseMeasurementText } = require(process.argv[1] + "/lib/parse");
    console.log(parseMeasurementText("Weight 80 kg"));
    console.log(parseMeasurementText("Jan 2, 2026 at 7:30 AM"));
  ' "$script_dir"
  [ "$status" -eq 0 ]
  [ "$output" = $'null\nnull' ]
}

@test "wrapper is valid bash" {
  run bash -n "$BATS_TEST_DIRNAME/../.bin/playwright-withings.sh"
  [ "$status" -eq 0 ]
}
