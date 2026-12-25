#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"

if [ -f logs/liq-collector.pid ]; then
  PID="$(cat logs/liq-collector.pid || true)"
  if [ -n "${PID:-}" ] && kill -0 "$PID" 2>/dev/null; then
    echo "Stopping liquidity collector supervisor (PID $PID) and child process..."
    pkill -P "$PID" 2>/dev/null || true
    kill "$PID" 2>/dev/null || true
    sleep 1
  fi
  rm -f logs/liq-collector.pid logs/liq-collector-child.pid
fi
echo "Liquidity collector stopped."
