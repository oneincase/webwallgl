// Explicit opt-in. The runtime never fetches models or sends artwork.
import { spawnSync } from "node:child_process";
import { createHash } from "node:crypto";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
const folder = fileURLToPath(new URL("../local-assets/wwl-auto/", import.meta.url));
fs.mkdirSync(folder, { recursive: true });
function run(command, args) {
  const r = spawnSync(command, args, { stdio: "inherit", cwd: folder });
  if (r.error) throw r.error;
  if (r.status !== 0) throw Error(command + " failed");
}
const python = "venv/bin/python";
if (!fs.existsSync(path.join(folder, python))) run("uv", ["venv", "--python", "3.12", "venv"]);
run("uv", [
  "pip",
  "install",
  "--python",
  python,
  "numpy==2.6.0",
  "scipy==1.18.1",
  "scikit-image==0.25.2",
  "opencv-python-headless==5.1.0.95",
  "onnxruntime==1.32.0",
]);
const revision = "b9034919d2d898944252ac8984061e0efa48ed21";
for (const [file, sha] of Object.entries({
  "prompt_encoder_mask_decoder.onnx": "874414704c5d686db7d206a35f6e15d26563d50c8c4468fccc6739bd7e491dcf",
  "prompt_encoder_mask_decoder.onnx_data": "e9874d900dd4134ed60eab1e97910327c2419e0b2954485d8fd6e7f1a1470f47",
  "vision_encoder_fp16.onnx": "7773e79d589dada8e1e630cc7eb18b17b2c5b4faeb1eaab5ebf9df618ecbd50a",
  "vision_encoder_fp16.onnx_data": "a4dd3759e9b6a476d991fb3493787992e78777e51462695e1bede71ae258103e",
})) {
  install(file, sha, "onnx-community/sam2.1-hiera-tiny-ONNX/resolve/" + revision + "/onnx/" + file);
}
install(
  "clothes.onnx",
  "12aee5578c95cd43706062d9a37e7359b320c147c92c437681c730a580716ef4",
  "Xenova/segformer_b2_clothes/resolve/cb6ac44e641faa309f29561c1afe08d87ef52631/onnx/model.onnx",
);
install(
  "lama_fp32.onnx",
  "1faef5301d78db7dda502fe59966957ec4b79dd64e16f03ed96913c7a4eb68d6",
  "Carve/LaMa-ONNX/resolve/c3c0c9e468934d62e79c329e35d82dd09ff8c444/lama_fp32.onnx",
);
install(
  "anime_parts.onnx",
  "069458f6b84ef7a55a11105d39309594059b4013c93efd44ead9719e451b6c5e",
  "VioletXF/manga-character-parts-coreml/resolve/455a6c49d8da28ccdaaa503b292550dea64af747/body-skin.onnx",
);
install(
  "hand_v1.onnx",
  "b2ebc532c852ae0f09c109f3779573d6f43f67645344484d4a187f91ff4da14e",
  "deepghs/anime_hand_detection/resolve/dba2c5bec15fcee9ac4909b244a84e8783cf46a2/hand_detect_v1.0_n/model.onnx",
);
install(
  "hand.onnx",
  "db0898ae717b76b075d9bf563af315b29562e11f8df5027a1ef07b02bef6d81c",
  "opencv/handpose_estimation_mediapipe/resolve/4b2a0b446e5cf2f11fb6b2c7251091c035d2c1f7/handpose_estimation_mediapipe_2023feb.onnx",
);
function install(file, sha, url) {
  const target = path.join(folder, file),
    temp = target + ".partial-" + process.pid;
  const exists = fs.existsSync(target);
  try {
    if (!exists)
      run("curl", ["-fsSL", "--retry", "2", "--max-time", "600", "-o", temp, "https://huggingface.co/" + url]);
    if (
      createHash("sha256")
        .update(fs.readFileSync(exists ? target : temp))
        .digest("hex") !== sha
    )
      throw Error("Checksum mismatch: " + file);
    if (!exists) fs.renameSync(temp, target);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}
console.log("WWL auto parts ready", folder);
