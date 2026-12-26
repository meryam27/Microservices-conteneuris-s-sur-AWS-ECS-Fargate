#!/usr/bin/env bash
set -euo pipefail
export REDIS_PORT=16479
redis-server --bind 127.0.0.1 --port "$REDIS_PORT" --save '' --appendonly no >/dev/null &
pid=$!
trap 'kill "$pid" 2>/dev/null || true' EXIT
sleep 0.4
kill -0 "$pid"
node scripts/test.mjs
