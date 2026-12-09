#!/usr/bin/env bash
export PATH="$HOME/.local/bin:$PATH"
cd "$HOME/proj/xiaoxiaobai-src/xiaoxiaobai"
uv run --group sim python - <<'PY'
import mujoco, mujoco.viewer, time
m = mujoco.MjModel.from_xml_path("src/model/mjcf/scene.xml")
d = mujoco.MjData(m)
with mujoco.viewer.launch_passive(m, d) as viewer:
    t0 = time.time()
    while viewer.is_running() and time.time() - t0 < 8:
        mujoco.mj_step(m, d)
        viewer.sync()
        time.sleep(0.002)
print("GUI_OK")
PY
