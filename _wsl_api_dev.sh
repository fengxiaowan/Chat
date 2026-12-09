#!/usr/bin/env bash
set -e
export PATH="$HOME/.local/bin:$PATH"
cd "$HOME/proj/xiaoxiaobai-src/xiaoxiaobai"
export PYTHONPATH=src
echo "启动小小白 Web UI 模拟模式： http://127.0.0.1:8000"
uv run --group sim python -m api --mock --port 8000
