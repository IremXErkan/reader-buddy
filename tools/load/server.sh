#!/bin/sh
# Starts the reader server in VPS mode on a seeded load-test DATA_DIR, pinned to CPUS (default 4 cores, like the VPS).
#   tools/load/server.sh <seed-dir> [port] [cpus]
set -e
SEED=$(cd "$1" && pwd)
PORT=${2:-3900}
CPUS=${3:-0-3}
ROOT=$(cd "$(dirname "$0")/../.." && pwd)
rm -f "$SEED/metrics.jsonl"
exec env READER_ENV_FILE=/dev/null READER_MODE=vps DATA_DIR="$SEED/data" PORT="$PORT" HOST=127.0.0.1 \
    FIREBASE_PROJECT_ID=reader-load OCR_DEVICE=cpu LOAD_CERTS_FILE="$SEED/certs.json" LOAD_METRICS_FILE="$SEED/metrics.jsonl" \
    taskset -c "$CPUS" node --max-old-space-size=8192 -r "$ROOT/tools/load/preload.cjs" "$ROOT/local/server.js"
