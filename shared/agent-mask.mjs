// A brush is compiled into a new single-pass WE effect. No proposal text is
// evaluated as shader code or used as a filename. UV origin is the top left.
const unit = (v) => Number.isFinite(v) && v >= 0 && v <= 1;
const number = (v) => v.toFixed(7);
export const vertex = `uniform mat4 g_ModelViewProjectionMatrix;
attribute vec3 a_Position;
attribute vec2 a_TexCoord;
varying vec2 v_TexCoord;
void main() {
 gl_Position = mul(vec4(a_Position, 1.0), g_ModelViewProjectionMatrix);
 v_TexCoord = a_TexCoord;
}`;

function fragment({ effect, points, radius, feather, strength, color }, aspect) {
  const circles = points
    .map(
      ([x, y]) =>
        "d = min(d, length((uv - vec2(" + number(x) + "," + number(y) + ")) * vec2(" + number(aspect) + ",1.0)));",
    )
    .join("\n ");
  const ys = points.map((p) => p[1]);
  const tip = number(Math.max(0, Math.min(...ys) - radius));
  const base = number(Math.min(1, Math.max(...ys) + radius));
  const action =
    effect === "wind"
      ? `float sway = 1.0 - smoothstep(${tip},${base},uv.y);
   float phase=g_Time*1.9+uv.x*14.0+uv.y*3.0;
   float dx=(sin(phase)+.28*sin(phase*2.3))*.014*sway*amount;
   vec3 changed=texSample2D(g_Texture0,clamp(uv+vec2(dx,0.),vec2(0.),vec2(1.))).rgb;`
      : effect === "cloud"
        ? `float phase=g_Time*.19+uv.y*4.;
   vec2 drift=vec2(.034*sin(phase),.004*sin(phase*1.7+uv.x*8.));
   vec3 changed=texSample2D(g_Texture0,clamp(uv+amount*drift,vec2(0.),vec2(1.))).rgb;`
        : effect === "wave"
          ? `float phase = uv.y * 130.0 + g_Time * 2.0;
   float offset = (sin(phase) + 0.42 * sin(phase * 2.35 + uv.x * 21.0)) * 0.012;
   vec3 changed = texSample2D(g_Texture0, clamp(uv + vec2(offset * amount,0.0), vec2(0.0),vec2(1.0))).rgb;`
          : "vec3 changed = mix(src.rgb, vec3(" + color.map(number).join(",") + "), amount);";
  return `varying vec2 v_TexCoord;
uniform sampler2D g_Texture0; // {"hidden":true}
${effect !== "tint" ? "uniform float g_Time;" : ""}
void main(){
 vec2 uv = v_TexCoord;
 vec4 src = texSample2D(g_Texture0,uv);
 float d = 2.0;
 ${circles}
 float amount = ${number(strength)} * (1.0 - smoothstep(${number(radius * (1 - feather))}, ${number(radius)}, d));
 ${action}
 gl_FragColor = vec4(changed,src.a);
}`;
}
export function attachMask(source, scene, op, protectedPaths, check) {
  const { layerId, expectedEffects, effect, points, radius, feather, strength, color } = op;
  check(
    Object.keys(op).every((k) =>
      ["op", "layerId", "expectedEffects", "effect", "points", "radius", "feather", "strength", "color"].includes(k),
    ) &&
      Number.isSafeInteger(layerId) &&
      layerId >= 0 &&
      Number.isSafeInteger(expectedEffects) &&
      (["wave", "wind", "cloud"].includes(effect)
        ? color === undefined
        : effect === "tint" && Array.isArray(color) && color.length === 3 && color.every(unit)),
    "INVALID_EFFECT",
    "仅支持波动、微风、云层或着色，着色需给出 RGB 三分量",
  );
  check(
    Array.isArray(points) &&
      points.length > 0 &&
      points.length <= 48 &&
      points.every((p) => Array.isArray(p) && p.length === 2 && p.every(unit)) &&
      unit(radius) &&
      radius >= 0.005 &&
      radius <= 0.5 &&
      unit(feather) &&
      feather >= 0.02 &&
      unit(strength) &&
      strength >= 0.001,
    "INVALID_MASK",
    "画笔点、半径、羽化或强度超出范围",
  );
  const { layer, stack } = effectTarget(scene, op, protectedPaths, check);
  return installEffect(source, scene, layer, stack, op, check);
}

export function effectTarget(scene, { layerId, expectedEffects }, protectedPaths, check) {
  const matching = scene.objects.filter((o) => String(o.id) === String(layerId));
  const layer = matching[0];
  check(matching.length === 1 && typeof layer.image === "string", "INVALID_LAYER", "必须指定唯一图像图层 ID");
  const lock = layer.locktransforms?.value ?? layer.locktransforms;
  check(
    !protectedPaths.has("layers[" + layerId + "]") && ![true, 1, "true", "1"].includes(lock),
    "PROTECTED_TARGET",
    "无法修改锁定或受保护的图层",
  );
  const stack = layer.effects ?? [];
  check(Array.isArray(stack) && stack.length === expectedEffects, "STACK_CONFLICT", "图层效果栈与预期不同", {
    layerId,
    actual: stack.length,
  });
  return { layer, stack };
}

function installEffect(source, scene, layer, stack, op, check) {
  const { layerId, effect } = op;
  const model = source.json(layer.image);
  const { width, height } = model ?? {};
  check(
    [width, height].every((n) => Number.isFinite(n) && n > 0) && width / height >= 0.01 && width / height <= 100,
    "NO_LAYER_SIZE",
    "图像模型尺寸不可用",
  );
  const id = "wwgl_agent_" + effect + "_" + layerId + "_" + stack.length;
  return appendEffect(source, scene, layer, stack, check, {
    id,
    code: fragment(op, width / height),
    detail: { mask: { ...op, width, height } },
  });
}

export function appendEffect(
  source,
  scene,
  layer,
  stack,
  check,
  { id, code, detail, constants = {}, texture, extraTextures = [] },
) {
  const textures = texture ? [texture, ...extraTextures] : [];
  const slots = textures.length ? { textures: [null, ...textures.map((t) => t.key)] } : {};
  const layerId = layer.id;
  const shader = "effects/" + id,
    owner = shader + "/effect.json";
  const mat = "materials/" + shader + ".json",
    frag = "shaders/" + shader + ".frag",
    vert = "shaders/" + shader + ".vert";
  const definition = {
    version: 1,
    name: id,
    group: "webwallgl",
    passes: [{ material: mat }],
    dependencies: [mat, frag, vert],
  };
  const material = {
    passes: [
      {
        shader,
        ...slots,
        blending: "normal",
        cullmode: "nocull",
        depthtest: "disabled",
        depthwrite: "disabled",
      },
    ],
  };
  for (const tex of textures) definition.dependencies.push(tex.name);
  const files = [
    [owner, JSON.stringify(definition)],
    [mat, JSON.stringify(material)],
    [frag, code],
    [vert, vertex],
  ].map(([name, text]) => ({ name, data: new TextEncoder().encode(text), group: owner }));
  for (const tex of textures) files.push({ name: tex.name, data: tex.data, group: owner });
  const occupied = new Set(source.pkg.entries.map((e) => e.name.toLowerCase()));
  check(
    files.every((f) => !occupied.has(f.name)) &&
      !scene.objects.some((o) => o.effects?.some((e) => e.file?.toLowerCase() === owner)),
    "RESOURCE_CONFLICT",
    "效果路径已被占用，保留已有资源",
  );
  layer.effects = [
    ...stack,
    {
      file: owner,
      name: id,
      visible: true,
      passes: [{ constantshadervalues: constants, ...slots }],
    },
  ];
  return {
    files,
    change: {
      path: "layers[" + layerId + "].effects",
      before: stack.length,
      after: stack.length + 1,
      directLayers: [layerId],
      scriptCandidates: [],
      ...detail,
      added: files.map((f) => f.name),
    },
  };
}
