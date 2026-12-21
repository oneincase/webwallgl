<div align="center">

<img src="public/icons/pwa-192.png" width="80" alt="">

# WebWallGL

**Play Wallpaper Engine wallpapers in the browser and build animated scenes in a visual editor.**

[![npm](https://img.shields.io/npm/v/webwallgl?color=4263eb&label=webwallgl)](https://www.npmjs.com/package/webwallgl)
[![Desktop](https://img.shields.io/badge/Desktop-macOS%20%7C%20Windows%20%7C%20Linux-334155)](https://github.com/oneincase/webwallgl/releases)
[![License](https://img.shields.io/badge/license-MIT-16866a)](LICENSE)

[简体中文](README.md) · English

[Download](https://github.com/oneincase/webwallgl/releases) · [Create a wallpaper](#create-a-wallpaper) · [Embed the player](#embed-the-player) · [Development](#development) · [Report an issue](https://github.com/oneincase/webwallgl/issues)

</div>

![Afterglow in the motion workspace, with layers, a live preview, the animation inspector and the multitrack timeline](.github/assets/editor-en.jpg)

WebWallGL includes a **WebGL2 player** for scene, web and video wallpapers, plus a **scene editor** that opens `scene.pkg` files and unpacked projects. Embed the player in a website, WebView or desktop app, or use the workbench to turn a still image into a wallpaper.

## Get started

| Goal | First step |
| --- | --- |
| Run the desktop app | Download a macOS, Windows or Linux build from [Releases](https://github.com/oneincase/webwallgl/releases) |
| Try the workbench in a browser | With Node.js installed, run `npx webwallgl-app --web` |
| Add a live background to an app | Install [`webwallgl`](https://www.npmjs.com/package/webwallgl) and [mount the player](#embed-the-player) |
| Extend the editor | Start with one of the [seven example plugins](examples/plugins/) |

The local server opens <http://127.0.0.1:1431/editor/> by default. Run `npx webwallgl-app --web --library "/path/to/wallpapers"` to browse an existing collection. Omit `--web` to launch the desktop window.

## Create a wallpaper

To recreate the scene above, start with a landscape image you own.

1. **Create a scene.** Use the **New** menu to start with an image background. Add a text layer from the Layers panel.
2. **Animate the title.** Select the text layer and choose **Studio → Animate → Winter**. The title gets a looping scale animation and the snow gets its own particle layer.
3. **Adjust timing.** In the Motion workspace, open **Tracks**, move the keys, then select a track name to edit its Bézier handles.
4. **Check the result.** Open **Studio → Publish** to inspect compatibility issues before exporting `scene.pkg`. Export an unpacked ZIP for further editing.

> New projects and snapshots live in browser storage. Clearing site data removes them. Save important projects to a local folder or export a backup. Editing a library item leaves the source files intact.

| Workflow | Tools |
| --- | --- |
| Layout and animation | Snapping, safe areas, multi-layer transforms, model import, bones, puppet deformation and keyframe curves |
| Effects and particles | Multipass shaders, painted masks, emitter controls, colors, velocity and audio response |
| Interaction | User properties, conditional controls, reusable components, SceneScript editing and error navigation |
| Delivery | Asset checks, duplicate detection, version recovery, FPS monitoring, PNG and MP4 output |

[Editor and Studio guide](guides/editor.en.md) · [Plugin guide](guides/plugins.md#english)

## Embed the player

```bash
npm install webwallgl
```

In a project with a module bundler, serve your wallpaper folder from a static directory. The example expects `/wallpapers/demo/project.json` and the corresponding assets. Give the container an explicit height.

```html
<div id="wallpaper" style="position: relative; width: 100%; height: 400px"></div>

<script type="module">
  import { httpSource, mount } from "webwallgl";

  const player = await mount(document.getElementById("wallpaper"), {
    source: httpSource("/wallpapers/demo"),
    scriptTrust: "off",
  });

  // Call player.destroy() when the component unmounts.
</script>
```

Pass a project directory URL to `httpSource`. For a local `scene.pkg` selected by the user, use `fileSource(file)`. Starting in `3.5.0`, `scriptTrust` defaults to `"off"` (`"off" | "isolated" | "trusted"`); use `"isolated"` for Worker sandbox isolation or `"trusted"` only for trusted scenes (`scripts: boolean` is deprecated). `autoRecover` (default `true`) performs rate-limited recovery on WebGL context loss (up to 3 times per 60s window, normalized to `ContextLostError`), and `player.stats` reports `fps`, `firstFrameMs`, `gpuMs`, and `glResources`. Web wallpapers use a strict sandboxed iframe policy by default.

| Package | Purpose |
| --- | --- |
| [`webwallgl`](https://www.npmjs.com/package/webwallgl) | Play wallpapers, switch sources and update user properties |
| [`@webwallgl/core`](https://www.npmjs.com/package/@webwallgl/core) | Decode `.pkg` and `.tex` files and compute fit transforms in Node.js or a browser, with no dependencies |
| [`@webwallgl/editor`](https://www.npmjs.com/package/@webwallgl/editor) | Build a custom editor with scene graph, picking, capture and export APIs. Install the exact same version of `webwallgl` alongside it |
| [`webwallgl-app`](https://www.npmjs.com/package/webwallgl-app) | Launch the desktop workbench or local server from the command line |

[CDN and local file examples](guides/player.md#english) · [Player API declarations](renderer/src/api/entry.d.ts)

## Development

Use Node.js 24 to match CI and the pnpm version specified in [package.json](package.json).

```bash
git clone https://github.com/oneincase/webwallgl.git
cd webwallgl
pnpm install --frozen-lockfile
pnpm dev
```

Open <http://localhost:1430/editor/> and click **?** in the title bar for the built-in guides. The development server and the packaged app use different default ports.

| Directory | Responsibility |
| --- | --- |
| [renderer/src/api/](renderer/src/api/) | Public playback, decoding and editing APIs |
| [editor/](editor/) and [bench/](bench/) | Scene editor, workbench UI and built-in guides |
| [host/](host/) and [desktop/](desktop/) | Local services, system integration and Electron entry points |
| [examples/plugins/](examples/plugins/) | Examples of effects, particles, importers, panels, commands and export rules |
| [scripts/](scripts/) | Builds, packaging and regression tests |

- **Build** the site with `pnpm build`, the three library packages with `pnpm build:lib`, or a platform installer with `pnpm dist:desktop`.
- **Test** with `pnpm check`. Some suites require local wallpaper fixtures. Run `pnpm verify:editor:motion` and `pnpm verify:editor:studio` for browser coverage.
- **Contribute** by following the [pull request template](.github/PULL_REQUEST_TEMPLATE.md). For rendering issues, include your OS, browser, reproduction steps and expected result. Avoid uploading unlicensed assets.

## License and credits

The code is licensed under [MIT](LICENSE). Wallpaper assets belong to their respective creators. Use and redistribute them only with permission.

The built-in Ferrofluid effect (`cuiliuti`) adapts a shader shared by **Hope麻匪 (HopeMafei)** and collected by 0ran. Attribution appears in the effect panel, exported project and source code.

[Support the project](README.md#sponsor)
