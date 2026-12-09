#!/usr/bin/env bash
export PATH="$HOME/.local/bin:$PATH"
cd "$HOME/proj/xiaoxiaobai-src/xiaoxiaobai"
export PYTHONPATH=src
echo "================================================"
echo " 小小白仿真操作说明"
echo " 1) 先点一下 MuJoCo 窗口（让键盘焦点进去）"
echo " 2) 按 V  —— 打开走路/站立（最关键，不按会瘫倒）"
echo " 3) 按 ↑ —— 前进；↓ 后退；← → 转向"
echo " 4) 按 R —— 摔倒后重置回站姿"
echo " 5) 按 Q —— 退出"
echo "================================================"
uv run --group sim src/sim/sim_main.py --hz 50
