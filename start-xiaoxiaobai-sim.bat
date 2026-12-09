@echo off
chcp 65001 >nul
title 小小白仿真
echo 正在启动小小白 MuJoCo 仿真…
echo 窗口出现后，按键盘控制（先看下面提示）。
wsl.exe -d Ubuntu -- bash "/mnt/c/Users/lyy44/Documents/deepseek-harness/default-workspace/_wsl_sim.sh"
pause
