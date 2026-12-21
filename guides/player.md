# 播放器接入 · Player integration

[项目首页](../README.md) · [English](#english) · [API](../renderer/src/api/entry.d.ts) · [类型定义](../renderer/src/api/types.ts)

## 选择资源来源

| 已有资源 | 传给 `mount` 的 `source` |
| --- | --- |
| HTTP 服务上的工程目录 | `httpSource("/wallpapers/demo")` |
| 用户选择的本地场景包 | `fileSource(file)` |
| 内存中的场景包字节 | `bytesSource(bytes)`，接受 `ArrayBuffer` 或 `Uint8Array` |

用 HTTP 加载时，保持工程内的相对路径。先在浏览器中确认 `project.json` 和对应的资源能正常访问。跨域部署时，资源服务器需要允许当前站点读取这些文件。

如果页面空白，请检查容器的实际宽高、WebGL2 支持和浏览器网络面板中的失败请求。通过 `fileSource` 打开单个场景包时，若还有包外的属性定义，可以将解析后的 `project.json` 作为第二个参数传入。

## English

Use `httpSource("/wallpapers/demo")` for a hosted project, `fileSource(file)` for a local scene package, or `bytesSource(bytes)` for an `ArrayBuffer` or `Uint8Array`. Both package sources accept parsed project metadata as their second argument.

Preserve relative paths when hosting the project. Confirm the browser can fetch the project descriptor and assets. Cross-origin servers must allow reads from your site. For a blank preview, check the container dimensions, WebGL2 availability and failed network requests.

## HTML + CDN

保存为 HTML 并通过本地 HTTP 服务打开。选择有权使用的 `scene.pkg`。示例只读取本地场景包，关闭 SceneScript。生产环境建议将 CDN 地址固定为已测试的版本。

Serve this HTML locally and choose a `scene.pkg` you have permission to use. SceneScript is disabled. Pin a tested CDN version for production.

```html
<!doctype html>
<meta charset="utf-8">
<title>WebWallGL · scene.pkg</title>
<label>scene.pkg <input id="file" type="file" accept=".pkg"></label>
<output id="status"></output>
<div id="wallpaper" style="position:relative;width:100%;height:65vh"></div>
<script type="module">
  import { fileSource, mount } from "https://cdn.jsdelivr.net/npm/webwallgl/+esm";

  const input = document.getElementById("file");
  const status = document.getElementById("status");
  const target = document.getElementById("wallpaper");
  let player;

  input.addEventListener("change", async () => {
    const file = input.files[0];
    if (!file) return;
    input.disabled = true;
    status.textContent = "Loading…";
    try {
      player?.destroy();
      player = undefined;
      player = await mount(target, { source: fileSource(file), scriptTrust: "off" });
      status.textContent = file.name;
    } catch (error) {
      status.textContent = error.message;
    } finally {
      input.disabled = false;
    }
  });
</script>
```

## UMD

普通脚本标签可通过全局对象 `WebWallGL` 访问同一套播放 API。使用此方式时，移除上例中的模块导入，改用 `const { fileSource, mount } = WebWallGL`。

For classic scripts, load the bundle below before your application and replace the module import with `const { fileSource, mount } = WebWallGL`.

```html
<script src="https://cdn.jsdelivr.net/npm/webwallgl/webwallgl.global.min.js"></script>
```

## 用户属性 · User properties

属性名和取值格式由工程的 `project.json` 决定。以下示例需要工程声明 `schemecolor`。组件卸载时调用 `player.destroy()`。

Property keys and value formats come from the project's `project.json`. The following example assumes a declared `schemecolor` property. Call `player.destroy()` on unmount.

```js
player.setProperties({ schemecolor: "0.5 0.2 0.8" });
```

## 脚本信任、恢复与诊断 · Script trust, recovery & diagnostics

自 `3.5.0` 起，SceneScript 统一使用 `scriptTrust` 三档模型（默认 `"off"`）：

- `scriptTrust: "off"`（默认）：零编译零执行，文字时钟等属性脚本保留存档快照或用户属性绑定值；
- `scriptTrust: "isolated"`：在隔离 Worker 沙箱执行并施加单次调用超时预算（`scriptTimeoutMs`，默认 `120` ms）与连续错误熔断（`maxScriptErrors`，默认 `5` 次）；
- `scriptTrust: "trusted"`：仅限已核验来源在主线程同步执行以获得完整 WE 兼容。旧参数 `scripts: boolean` 已弃用，`scripts: true` 会映射到 `"trusted"` 并发出 `warn` 诊断。

上下文恢复与遥测：WebGL 上下文丢失统一规范为 `ContextLostError`（不再触发无限重装）；`autoRecover` 默认开启（60 秒窗口最多 3 次自动受控重挂并保留适应模式、质量、时间、音量和媒体源；编辑器宿主可设 `autoRecover: false`）。`player.stats` 提供 `firstFrameMs`、`fps`、`gpuMs` 与 `glResources`。

Starting in `3.5.0`, SceneScript execution defaults to `scriptTrust: "off"` (`"off" | "isolated" | "trusted"`). `"isolated"` executes scripts inside a Worker sandbox with `scriptTimeoutMs` (default `120` ms) and `maxScriptErrors` (default `5`) circuit-breaking; `"trusted"` is reserved for verified scenes; the legacy `scripts` boolean is deprecated and `scripts: true` emits a `warn` diagnostic. WebGL context loss normalizes to `ContextLostError` and rate-limits automatic state-preserving recovery (`autoRecover`, max 3 per 60s; set `autoRecover: false` when the host manages remounts). Telemetry on `player.stats` includes `firstFrameMs`, `fps`, `gpuMs`, and `glResources`.

## FSR 3.1 时域超分（Beta） · Temporal upscaling

**Beta：目前收益有限，生产环境不建议开启。** 这是实验性功能，默认关闭；仅建议在愿意承担额外 GPU 成本和画质差异时试用。编辑器「渲染设置 → FSR 3.1 超分（Beta）」提供画质（1.5×）、均衡（1.7×）和性能（2×）三档。倍率是输出尺寸与内部渲染尺寸之比。独立播放页可用 `?fsr=quality`、`?fsr=balanced` 或 `?fsr=performance`。

```js
player.setQuality({ upscaling: "fsr31-quality" });
// 下一帧提交后，读取实际生效档位。
console.log(player.getQuality().upscaling);
```

普通图片和纯色图层会逐层重投影，以保留图层自己移动产生的精确运动矢量。场景含粒子、模型、图层效果、文字、透视或 HDR 时，改走完整场景离屏合成：低分辨率目标中保留原来的效果链、粒子和色调映射，再按相机重投影并用跨帧颜色与深度差降低动态区域的历史权重。这条路径不会只因这些图层类型整帧回退。当前输出尺寸太小或超分资源不可用时仍回退原生渲染，`getUpscalingState()` 的 `reason`（原因）说明具体情况。编辑器截图与视频导出按请求尺寸原生出图。

文字与它之后的 2D 图层按输出尺寸绘制，避免低分辨率抖动导致字形闪烁。进入复杂场景时先以原生和 FSR 各采几帧 GPU 异步计时：只有 FSR 中位耗时至少便宜 10% 且 0.5ms 才保持开启，否则自动锁回原生并在诊断里给出原因；低于 4ms 的低负载场景不试跑。所选 `getQuality().upscaling` 因此表示实际生效档位。

时域重建会额外占用 GPU 时间。在简单图层场景中，直接按输出尺寸渲染可能更快，自动收益门会优先保留这一路径。

**Beta: gains are limited and production use is not recommended.** It is experimental and off by default. FSR 3.1 uses `fsr31-quality`, `fsr31-balanced`, and `fsr31-performance`. Regular image and solid-color layers use per-layer reprojection. Scenes with particles, models, render effects, text, perspective or HDR use the full-scene offscreen composite path, keeping their effects, particles and tone mapping at render resolution before FSR. Unavailable resources or an output that is too small for a render target fall back to native rendering; diagnostics reports the reason. Editor captures and exports use native rendering at the requested size.
