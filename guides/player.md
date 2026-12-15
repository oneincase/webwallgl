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
      player = await mount(target, { source: fileSource(file), scripts: false });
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
