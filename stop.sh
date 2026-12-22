#!/usr/bin/env bash
set -euo pipefail
DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"

if [ -f logs/engine.pid ]; then
  SUP_PID="$(cat logs/engine.pid || true)"
  if [ -n "${SUP_PID:-}" ] && kill -0 "$SUP_PID" 2>/dev/null; then
    pkill -P "$SUP_PID" 2>/dev/null || true
    kill "$SUP_PID" 2>/dev/null || true
    echo "Stopped Krutons Desk supervisor (PID $SUP_PID) and child process."
  fi
  rm -f logs/engine.pid
else
  echo "No logs/engine.pid found."
fi
