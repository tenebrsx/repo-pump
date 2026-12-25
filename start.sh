#!/usr/bin/env bash
set -euo pipefail

DIR="$(cd "$(dirname "$0")" && pwd)"
cd "$DIR"

PORT="${PORT:-3030}"
mkdir -p logs data

if [ ! -d node_modules ]; then
  echo "Installing dependencies..."
  npm install
fi

if [ ! -f dist/server/index.js ] || [ ! -f dist/client/index.html ]; then
  echo "Building UI and engine..."
  npm run build
fi

# Stop any prior instance started by this script (including child node process)
if [ -f logs/engine.pid ]; then
  OLD_PID="$(cat logs/engine.pid || true)"
  if [ -n "${OLD_PID:-}" ] && kill -0 "$OLD_PID" 2>/dev/null; then
    echo "Stopping previous Krutons Desk supervisor (PID $OLD_PID) and child process..."
    pkill -P "$OLD_PID" 2>/dev/null || true
    kill "$OLD_PID" 2>/dev/null || true
    sleep 2
  fi
fi

# Background supervisor with auto-restart on crash (runs 24/7 while Mac is awake)
nohup bash -c '
  cd "'"$DIR"'"
  export PORT="'"$PORT"'"
  while true; do
    echo "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] Starting Krutons Desk (PAPER ONLY) on port $PORT..." >> logs/engine.log
    nohup node dist/server/index.js </dev/null >> logs/engine.log 2>&1
    EXIT_CODE=$?
    echo "[$(date -u +"%Y-%m-%dT%H:%M:%SZ")] Engine exited (code $EXIT_CODE). Restarting in 2s..." >> logs/engine.log
    sleep 2
  done
' </dev/null >/dev/null 2>&1 &

SUPERVISOR_PID=$!
echo "$SUPERVISOR_PID" > logs/engine.pid
echo "Krutons Desk started (supervisor PID $SUPERVISOR_PID)."
echo "UI & API: http://localhost:$PORT"
echo "Logs:     $DIR/logs/engine.log"
echo "Stop:     ./stop.sh"

# Wait briefly for health endpoint
for i in $(seq 1 20); do
  if curl -fsS "http://127.0.0.1:$PORT/api/health" >/dev/null 2>&1; then
    echo "Health check OK — engine and UI are live."
    exit 0
  fi
  sleep 0.5
done
echo "Still starting up — check logs/engine.log if not ready shortly."
