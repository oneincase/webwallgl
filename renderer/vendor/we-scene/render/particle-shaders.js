// 粒子渲染 GPU 装配（从 particles.js 拆出）：实例精灵 shader 源 + 程序/VAO 构建
// [we-scene patch] _buildProgram 的方法体只吃 gl 参数、不读实例状态，
// 抽成自由函数后 Simulation 与 GPU 装配解耦（ParticleSystem.render 里的
// this._prog 消费方不变）。
import { linkProgram } from './gl-util.js'

// 同一 GL 上下文上的粒子系统共用一份程序和静态 quad。实例缓冲仍按系统分开
// （每个系统往自己的 vbuf 写活粒子）。引用计数归零才删程序。
const sharedPrograms = new WeakMap()

function makeInstanceBuffers(gl, quadBuf) {
  const vbuf = gl.createBuffer()
  const vao = gl.createVertexArray()
  gl.bindVertexArray(vao)
  gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf)
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, 8, 0)
  gl.vertexAttribDivisor(0, 0)
  gl.bindBuffer(gl.ARRAY_BUFFER, vbuf)
  const S = 72
  gl.enableVertexAttribArray(1)
  gl.vertexAttribPointer(1, 3, gl.FLOAT, false, S, 0)
  gl.vertexAttribDivisor(1, 1)
  gl.enableVertexAttribArray(2)
  gl.vertexAttribPointer(2, 2, gl.FLOAT, false, S, 12)
  gl.vertexAttribDivisor(2, 1)
  gl.enableVertexAttribArray(3)
  gl.vertexAttribPointer(3, 4, gl.FLOAT, false, S, 20)
  gl.vertexAttribDivisor(3, 1)
  gl.enableVertexAttribArray(4)
  gl.vertexAttribPointer(4, 3, gl.FLOAT, false, S, 36)
  gl.vertexAttribDivisor(4, 1)
  gl.enableVertexAttribArray(5)
  gl.vertexAttribPointer(5, 2, gl.FLOAT, false, S, 48)
  gl.vertexAttribDivisor(5, 1)
  gl.enableVertexAttribArray(6)
  gl.vertexAttribPointer(6, 4, gl.FLOAT, false, S, 56)
  gl.vertexAttribDivisor(6, 1)
  gl.bindVertexArray(null)
  return { vbuf, vao }
}

export function releaseParticleProgram(gl, built) {
  const slot = built && built._slot
  if (!slot) return
  slot.refs--
  if (slot.refs > 0) return
  try {
    if (slot.prog && slot.prog.prog) gl.deleteProgram(slot.prog.prog)
    if (slot.quadBuf) gl.deleteBuffer(slot.quadBuf)
  } catch { /* 上下文可能已丢失 */ }
  sharedPrograms.delete(gl)
}

export function buildParticleProgram(gl) {
  const existing = sharedPrograms.get(gl)
  if (existing) {
    existing.refs++
    const inst = makeInstanceBuffers(gl, existing.quadBuf)
    return {
      prog: existing.prog,
      quadBuf: existing.quadBuf,
      vbuf: inst.vbuf,
      vao: inst.vao,
      _slot: existing,
    }
  }
    const vs = `#version 300 es
// 单位 quad（TRIANGLE_STRIP 4 顶点），按实例的 size/rot 展开为朝屏幕的精灵
layout(location=0) in vec2 a_corner;      // -0.5..0.5
layout(location=1) in vec3 a_pos;         // 实例中心（投影空间世界坐标）
layout(location=2) in vec2 a_sizeRot;     // x=size(像素) y=rot(弧度)
layout(location=3) in vec4 a_color;       // rgb + alpha
layout(location=4) in vec3 a_stretchFrame; // xy=非等比拉伸 z=帧序号
layout(location=5) in vec2 a_vrange;      // 段两端沿贴图 v 的取值（rope 连线用；普通精灵 0..1）
layout(location=6) in vec4 a_frameBlend;  // xy=下一帧序号/帧间混合权重 zw=rotation.x/rotation.y
uniform mat4 u_mvp;
// 官方 g_RefractAmount（common_particles.h 的 uniform 声明：默认 0.05、range [-1,1]）
uniform float u_refractScale;
// 序列帧 uv 变换表（TEXS 帧矩形归一化后的 offset/scale），最多 128 帧
// （matrix spritesheet 72 有 71 帧，旧上限 64 会丢末尾字符）
uniform int u_frameCount;
uniform vec4 u_frames[128];               // xy=offset zw=scale
out vec4 v_refract;    // 官方 v_ScreenTangents：xy=精灵 x 轴、zw=精灵 y 轴（已乘 Refract Amount）
out vec2 v_uv;
out vec2 v_uv2;        // 下一帧的 uv（同一 quad 位置、换帧矩形）
out float v_frameMix;  // 帧间混合权重（0 = 不混合，硬切）
out vec4 v_color;
void main(){
  float size = a_sizeRot.x;
  float rz = a_sizeRot.y;
  float rx = a_frameBlend.z;
  float ry = a_frameBlend.w;
  // 官方 ComputeParticleTangents：right/up = 旋转基（Rz·Rx·Ry）的两个轴。正交投影下
  // 精灵的屏幕形状 = 这两个轴在屏幕平面的投影（x/y 侧倾 ⇒ 对应轴按 cos 压缩）。
  // z 的符号沿用既有标定（652 个纯 z 模型的朝向逐位不能变）：right=(cos rz, sin rz)、
  // up=(-sin rz, cos rz)；x/y 的交叉项按官方 Rz·Rx·Ry 的顺序展开。
  float cz = cos(rz), sz = sin(rz);
  float cx = cos(rx), sx = sin(rx);
  float cy = cos(ry), sy = sin(ry);
  // R = Rz * Rx * Ry（列向量约定，与官方 mul(mul(Rz,Rx),Ry) 同序）
  vec2 rightXY = vec2(cz * cy - sz * sx * sy, sz * cy + cz * sx * sy);
  vec2 upXY    = vec2(-sz * cx, cz * cx);
  // 先按 size 与非等比拉伸展开，再旋转（顺序反了会把拉伸方向也转走）
  vec2 corner = a_corner * size * a_stretchFrame.xy;
  vec2 rotated = vec2(corner.x * rightXY.x + corner.y * upXY.x,
                      corner.x * rightXY.y + corner.y * upXY.y);
  gl_Position = u_mvp * vec4(a_pos.xy + rotated, a_pos.z, 1.0);
  // quad 角 → 贴图 uv。世界 y 已翻转到投影空间（y 向下），故 quad 的 +y 角
  // 对应屏幕上方，应采样纹理顶行 v=1（与 renderer.js 的 layerQuadVerts 同约定）。
  // a_vrange 让 rope 段两端各取自己的 v（沿绳连续渐变）；普通精灵是 (0,1) 恒等。
  vec2 uv = vec2(a_corner.x + 0.5, mix(a_vrange.x, a_vrange.y, a_corner.y + 0.5));
  // 官方 ComputeScreenRefractionTangents：把精灵的 x/y 轴（归一化旋转基）投影到屏幕右/上
  // 方向后乘 g_RefractAmount。2D 正交场景里视图右=(1,0)、视图上=(0,1)（屏幕 y 向下），
  // 于是切线就是旋转后的两个轴本身 —— 精灵一转，折射偏移方向跟着转（旧实现恒按屏幕轴）。
  v_refract = vec4(rightXY, upXY) * u_refractScale;
  v_uv2 = uv;
  v_frameMix = 0.0;
  if (u_frameCount > 0) {
    // 帧矩形以左上为原点（TEXS 是 top-down 像素坐标），故先把 v 翻成 top-down
    vec2 uv2 = uv;
    int fi = int(a_stretchFrame.z);
    fi = clamp(fi, 0, u_frameCount - 1);
    vec4 fr = u_frames[fi];
    vec2 cell = vec2(uv.x, 1.0 - uv.y) * fr.zw + fr.xy;
    uv = vec2(cell.x, 1.0 - cell.y);
    // 官方 ComputeSpriteFrame：nextFrame = min(n-1, cur+1)、frameBlend = frac(lifetime*n)；
    // frag 用 mix(当前帧, 下一帧, blend) 做交叉淡入（硬切会跳帧）。
    int fj = clamp(int(a_frameBlend.x), 0, u_frameCount - 1);
    vec4 fr2 = u_frames[fj];
    vec2 cell2 = vec2(uv2.x, 1.0 - uv2.y) * fr2.zw + fr2.xy;
    uv2 = vec2(cell2.x, 1.0 - cell2.y);
    v_uv2 = uv2;
    v_frameMix = clamp(a_frameBlend.y, 0.0, 1.0);
  }
  v_uv = uv;
  v_color = a_color;
}`
    const fs = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
uniform sampler2D u_normal;
uniform sampler2D u_scene;
uniform int u_refract;
uniform int u_sampleScene;
// [we-scene patch 2026-09-20] 反照率是 **R8 单通道**（WE 语义 vec4(1,1,1,r)）：
// 上传时按 GL_R8 存（省 4 倍显存），这里补上「rgb 白、形状取 .r」的映射。
uniform int u_albedoR8;
// 法线通道布局：1 = 官方打包（x 在 A、蒙版在 R），0 = 我们自己的生成器/RG88 转换（x 在 R、A 恒 255）
uniform int u_normalPacked;
uniform vec2 u_resolution;
in vec4 v_refract;
in vec2 v_uv;
in vec2 v_uv2;
in float v_frameMix;
in vec4 v_color;
out vec4 fragColor;
void main(){
  vec4 t = texture(u_tex, v_uv);
  // 帧间交叉淡入（官方 SPRITESHEETBLEND：mix(frame, nextFrame, frac(lifetime*n))）。
  // 法线槽仍只采当前帧 —— 官方 frag 也是只对 albedo 做 mix。
  if (v_frameMix > 0.0) t = mix(t, texture(u_tex, v_uv2), v_frameMix);
  // R8 上传（GL_R8）采样得到 (r,0,0,1)：按 WE 语义恢复成「rgb 白 + 形状在 alpha」
  vec3 albedoRgb = u_albedoR8 == 1 ? vec3(1.0) : t.rgb;
  float albedoA = u_albedoR8 == 1 ? t.r : t.a;
  vec4 col = vec4(albedoRgb * v_color.rgb, albedoA * v_color.a);
  if (u_refract == 1) {
    // genericparticle REFRACT：槽 0 经常是空白白图（Rain2 的
    // "particles 256x1280 blank"、firework 的 util/white），水珠形状在法线里。
    // 官方做法：albedo **照常**参与（空白白图 = alpha 1 的白 quad），画面色是
    // 「color.rgb *= scene(uv+offset)」**乘进去**的 —— 法线平坦处 offset=0，采到的就是
    // 原画面，天然「隐形」；只有法线偏离处才出现扭曲，所以空白 albedo 不会画成白块。
    vec4 ntex = texture(u_normal, v_uv);
    // 官方 DecompressNormalWithMask（common_fragment.h）对**非 RG88** 的法线一律
    // normal.xw = normal.wx：x ← 原 A 通道、y ← G，蒙版 = normal.a（= 原 R 通道）。
    // 也就是官方打包法线是「x 在 A、形状/蒙版在 R」（DXT5nm 与 RGBA8888 都是这条，
    // 只是压缩族多一个 0.965 的缩放，2% 量级）：实测
    //   particle/water/rain_drops_sheet_normal（RGBA8888）R=35/255（水滴剪影）、G=190、A=190；
    //   particle/water/splash_1_normal（DXT5nm）R=11.8（水花剪影）、G=128、A=128。
    // 我们自己的生成器（heightToNormal）与 RG88 转换结果是 (x,y,z,255)：x 在 R、蒙版恒 1。
    // 旧实现按「R 很亮」的启发式猜 DXT5nm —— 上面两张的 R 是**剪影**（很暗），猜反了：
    // x 取成剪影（0/1 二值）而蒙版取成常量 A，折射方向与作用范围都错（3801012392 的
    // 「和原版素材下有细微差别」）。现在布局由贴图层判定后经 uniform 传进来。
    vec2 nxy = u_normalPacked == 1 ? (ntex.ag * 2.0 - 1.0) : (ntex.rg * 2.0 - 1.0);
    float nMask = min(u_normalPacked == 1 ? ntex.r : ntex.a, 1.0);
    // 官方 alpha 就是 albedo.a × 顶点 alpha（不再拿法线偏离顶替 —— 那是为了绕开
    // 「没采到画面时会把白 quad 画出来」的旧实现，现在 rgb 恒为 albedo×顶点色×画面）。
    float alpha = albedoA * v_color.a;
    vec3 rgb = albedoRgb * v_color.rgb;
    if (u_sampleScene == 1) {
      vec2 screenUV = gl_FragCoord.xy / max(u_resolution, vec2(1.0));
      // 官方 frag：offset = v_ScreenTangents.xy*normal.x + v_ScreenTangents.zw*normal.y，
      // 再乘 normal.a（蒙版）× v_Color.a（粒子 alpha）。y 的符号在官方里为适配 GLSL 取负；
      // 我们的切线本来就在屏幕 y 向下空间，故不翻。
      vec2 offset = vec2(
        v_refract.x * nxy.x + v_refract.z * nxy.y,
        v_refract.y * nxy.x + v_refract.w * nxy.y
      ) * (nMask * v_color.a);
      vec3 scene = texture(u_scene, clamp(screenUV + offset, 0.0, 1.0)).rgb;
      // 官方是「color.rgb *= scene」（albedo × 顶点色 × 画面），不是用画面替换 albedo
      rgb = albedoRgb * v_color.rgb * scene;
    }
    col = vec4(rgb, alpha);
    if (col.a < 0.004) discard;
  }
  fragColor = col;
}`
    // 共享链接器（B3 收敛）；attribs: [] = **不绑** —— 粒子 shader 自带
    // `layout(location=…)` 声明属性位置，再绑反而会覆盖作者/引擎的约定。
    const prog = linkProgram(gl, vs, fs, { attribs: [] })

    const quadBuf = gl.createBuffer()
    gl.bindBuffer(gl.ARRAY_BUFFER, quadBuf)
    gl.bufferData(gl.ARRAY_BUFFER, new Float32Array([-0.5, -0.5, 0.5, -0.5, -0.5, 0.5, 0.5, 0.5]), gl.STATIC_DRAW)

    const slot = {
      refs: 1,
      quadBuf,
      prog: {
        prog,
        uniTex: gl.getUniformLocation(prog, 'u_tex'),
        uniNormal: gl.getUniformLocation(prog, 'u_normal'),
        uniScene: gl.getUniformLocation(prog, 'u_scene'),
        uniRefract: gl.getUniformLocation(prog, 'u_refract'),
        uniSampleScene: gl.getUniformLocation(prog, 'u_sampleScene'),
        uniNormalPacked: gl.getUniformLocation(prog, 'u_normalPacked'),
        uniAlbedoR8: gl.getUniformLocation(prog, 'u_albedoR8'),
        uniResolution: gl.getUniformLocation(prog, 'u_resolution'),
        uniRefractScale: gl.getUniformLocation(prog, 'u_refractScale'),
        uniMvp: gl.getUniformLocation(prog, 'u_mvp'),
        uniFrameCount: gl.getUniformLocation(prog, 'u_frameCount'),
        uniFrames: gl.getUniformLocation(prog, 'u_frames'),
      },
    }
    sharedPrograms.set(gl, slot)
    const inst = makeInstanceBuffers(gl, quadBuf)
    return {
      prog: slot.prog,
      quadBuf,
      vbuf: inst.vbuf,
      vao: inst.vao,
      _slot: slot,
    }
  }

const sharedRopePrograms = new WeakMap()

/** Build (or share per GL context) the connected TRIANGLE_STRIP ribbon program for ropetrail. */
export function buildRopeTrailProgram(gl) {
  let slot = sharedRopePrograms.get(gl)
  if (slot) {
    slot.refs++
  } else {
    const vs = `#version 300 es
layout(location=0) in vec2 a_pos;
layout(location=1) in vec4 a_color;
layout(location=2) in vec2 a_uv;
uniform mat4 u_mvp;
out vec2 v_uv;
out vec4 v_color;
void main(){
  gl_Position = u_mvp * vec4(a_pos, 0.0, 1.0);
  v_uv = a_uv;
  v_color = a_color;
}`
    const fs = `#version 300 es
precision mediump float;
uniform sampler2D u_tex;
uniform int u_albedoR8;
in vec2 v_uv;
in vec4 v_color;
out vec4 fragColor;
void main(){
  vec4 t = texture(u_tex, v_uv);
  vec3 albedoRgb = u_albedoR8 == 1 ? vec3(1.0) : t.rgb;
  float albedoA = u_albedoR8 == 1 ? t.r : t.a;
  fragColor = vec4(albedoRgb * v_color.rgb, albedoA * v_color.a);
}`
    const prog = linkProgram(gl, vs, fs, { attribs: [] })
    slot = {
      refs: 1,
      prog: {
        prog,
        uniTex: gl.getUniformLocation(prog, 'u_tex'),
        uniAlbedoR8: gl.getUniformLocation(prog, 'u_albedoR8'),
        uniMvp: gl.getUniformLocation(prog, 'u_mvp'),
      },
    }
    sharedRopePrograms.set(gl, slot)
  }
  const vbuf = gl.createBuffer()
  const vao = gl.createVertexArray()
  gl.bindVertexArray(vao)
  gl.bindBuffer(gl.ARRAY_BUFFER, vbuf)
  const B = 32
  gl.enableVertexAttribArray(0)
  gl.vertexAttribPointer(0, 2, gl.FLOAT, false, B, 0)
  gl.enableVertexAttribArray(1)
  gl.vertexAttribPointer(1, 4, gl.FLOAT, false, B, 8)
  gl.enableVertexAttribArray(2)
  gl.vertexAttribPointer(2, 2, gl.FLOAT, false, B, 24)
  gl.bindVertexArray(null)
  return { prog: slot.prog, vbuf, vao, _slot: slot }
}

/** Release connected ropetrail ribbon program and instance VBO/VAO. */
export function releaseRopeTrailProgram(gl, built) {
  if (!built) return
  try {
    if (built.vbuf) gl.deleteBuffer(built.vbuf)
    if (built.vao) gl.deleteVertexArray(built.vao)
  } catch { /* 上下文可能已丢失 */ }
  const slot = built._slot
  if (!slot) return
  slot.refs--
  if (slot.refs > 0) return
  try {
    if (slot.prog && slot.prog.prog) gl.deleteProgram(slot.prog.prog)
  } catch { /* 上下文可能已丢失 */ }
  sharedRopePrograms.delete(gl)
}
