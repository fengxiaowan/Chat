#!/usr/bin/env bash
set -e
export PATH="$HOME/.local/bin:$PATH"
cd "$HOME/proj/xiaoxiaobai-src/xiaoxiaobai"
echo "== uv python install 3.13 =="
uv python install 3.13
echo "== uv sync =="
uv sync 2>&1 | tail -40
echo "== uv sync --group sim =="
uv sync --group sim 2>&1 | tail -40
echo "== done =="
