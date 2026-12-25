#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"

mkdir -p logs data/stage_h

if [ ! -f dist/server/collect-liquidity-snapshots.js ]; then
  echo "Building server..."
  npm run build:server
fi

# Stop any prior supervised collector instance (supervisor + child node process)
if [ -f logs/liq-collector.pid ]; then
  OLD_PID="$(cat logs/liq-collector.pid || true)"
  if [ -n "${OLD_PID:-}" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "Stopping previous liquidity collector (PID $OLD_PID) and child process..."
    pkill -P "$OLD_PID" 2>/dev/null || true
    kill "$OLD_PID" 2>/dev/null || true
    sleep 1
  fi
fi

# Detached auto-restarting supervisor loop (matches start.sh; survives terminal/agent restarts)
nohup bash -c '
  cd "'"$DIR"'"
  trap '\''echo "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] [liq-supervisor] Received stop signal, exiting." >> logs/liq-collector.log; if [ -n "${CHILD_PID:-}" ]; then kill "$CHILD_PID" 2>/dev/null || true; fi; exit 0'\'' INT TERM
  while true; do
    echo "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] [liq-supervisor] Starting liquidity snapshot collector..." >> logs/liq-collector.log
    nohup node dist/server/collect-liquidity-snapshots.js </dev/null >> logs/liq-collector.log 2>&1 &
    CHILD_PID=$!
    echo "$CHILD_PID" > logs/liq-collector-child.pid
    wait "$CHILD_PID"
    EXIT_CODE=$?
    echo "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] [liq-supervisor] Collector (PID $CHILD_PID) exited (code $EXIT_CODE). Restarting in 2s..." >> logs/liq-collector.log
    sleep 2
  done
' </dev/null >/dev/null 2>&1 &

SUPERVISOR_PID=$!
echo "$SUPERVISOR_PID" > logs/liq-collector.pid
echo "Liquidity snapshot collector started (supervisor PID $SUPERVISOR_PID)."
echo "Logs: $DIR/logs/liq-collector.log"
echo "Stop: ./stop-collector.sh"
