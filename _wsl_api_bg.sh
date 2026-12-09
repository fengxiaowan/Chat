#!/usr/bin/env bash
export PATH="$HOME/.local/bin:$PATH"
cd "$HOME/proj/xiaoxiaobai-src/xiaoxiaobai"
export PYTHONPATH=src
pkill -f "python -m api --mock" 2>/dev/null || true
sleep 1
nohup uv run --group sim python -m api --mock --port 8000 > /tmp/xiaoxiaobai_api.log 2>&1 &
disown
sleep 6
ss -ltnp 2>/dev/null | grep :8000 || echo STILL_DOWN
