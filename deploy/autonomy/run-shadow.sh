#!/bin/sh
# Runs one Phase 0 shadow cycle and verifies the audit log hash chain afterwards.
# Holds no keys and sends no transaction or post.
set -eu
umask 077

OUT_DIR="${AUTONOMY_OUT:-/data/out}"
STATE_DIR="${AUTONOMY_STATE:-/data/state}"
CONFIG_FILE="${AUTONOMY_CONFIG:-/app/services/autonomy/config/autonomy.json}"
CLI="/app/services/autonomy/dist/cli.js"

if [ ! -f "$CLI" ]; then
  CLI="$(cd "$(dirname "$0")/../.." && pwd)/services/autonomy/dist/cli.js"
fi
if [ ! -f "$CONFIG_FILE" ]; then
  CONFIG_FILE="$(cd "$(dirname "$0")/../.." && pwd)/services/autonomy/config/autonomy.json"
fi

mkdir -p "$OUT_DIR" "$STATE_DIR"

node "$CLI" shadow --out "$OUT_DIR" --state "$STATE_DIR" --config "$CONFIG_FILE"
node "$CLI" verify-log --out "$OUT_DIR" --state "$STATE_DIR"
