#!/usr/bin/env bash
set -e
export PATH="$HOME/.local/bin:$PATH"
cd "$HOME/proj/xiaoxiaobai-src/xiaoxiaobai"
uv run --group sim python - <<'PY'
import mujoco
print("mujoco", mujoco.__version__)
m = mujoco.MjModel.from_xml_path("src/model/mjcf/scene.xml")
d = mujoco.MjData(m)
print("nq", m.nq, "nv", m.nv, "nu", m.nu)
for i in range(50):
    mujoco.mj_step(m, d)
print("stepped 50, qpos[0:3]=", d.qpos[:3])
import onnxruntime as ort
print("onnxruntime", ort.__version__)
sess = ort.InferenceSession("src/agents/walk_low_battery_1.onnx", providers=["CPUExecutionProvider"])
print("policy inputs:", [(i.name, i.shape) for i in sess.get_inputs()])
print("policy outputs:", [(o.name, o.shape) for o in sess.get_outputs()])
print("SMOKE_OK")
PY
