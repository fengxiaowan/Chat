#!/usr/bin/env bash
export PATH="$HOME/.local/bin:$PATH"
cd "$HOME/proj/xiaoxiaobai-src/xiaoxiaobai"
uv run --group sim python - <<'PY'
import mujoco, numpy as np
m = mujoco.MjModel.from_xml_path("src/model/mjcf/scene.xml")
d = mujoco.MjData(m)
# 初始站立高度参考 sim_main DEFAULT_ROOT_Z
d.qpos[2] = 0.181
mujoco.mj_forward(m, d)
print("start root z:", round(float(d.qpos[2]),3))
# 无控制自由落体 1 秒（模拟没开 walk 时）
for i in range(500):
    mujoco.mj_step(m, d)
print("after 1s no-control root z:", round(float(d.qpos[2]),3), "(越低=越塌)")
PY
