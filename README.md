<div align="center">

<img src="https://raw.githubusercontent.com/oneincase/webwallgl/main/public/icons/pwa-192.png" width="80" alt="">

# WebWallGL

**在浏览器里播放 Wallpaper Engine 壁纸，用可视化编辑器制作自己的动态场景。**

[![npm](https://img.shields.io/npm/v/webwallgl?color=4263eb&label=webwallgl)](https://www.npmjs.com/package/webwallgl)
[![Desktop](https://img.shields.io/badge/Desktop-macOS%20%7C%20Windows%20%7C%20Linux-334155)](https://github.com/oneincase/webwallgl/releases)
[![License](https://img.shields.io/badge/license-MIT-16866a)](https://github.com/oneincase/webwallgl/blob/main/LICENSE)

简体中文 · [English](https://github.com/oneincase/webwallgl/blob/main/README.en.md)

[下载桌面版](https://github.com/oneincase/webwallgl/releases) · [制作壁纸](#制作壁纸) · [嵌入网页](#嵌入网页) · [参与开发](#参与开发) · [反馈问题](https://github.com/oneincase/webwallgl/issues)

</div>

![WebWallGL 动画工作区，左侧为图层树，中间预览 Afterglow 场景，右侧调整缩放动画，下方编辑多轨关键帧](https://raw.githubusercontent.com/oneincase/webwallgl/main/.github/assets/editor-zh.jpg)

WebWallGL 提供一个 **WebGL2 播放库**和一个**场景编辑器**。播放库支持场景、网页和视频壁纸，可嵌入网页、WebView 或桌面应用。编辑器能打开 `scene.pkg` 和松散工程目录，也能从一张图片开始制作壁纸。

## 快速开始

| 我想做什么 | 从这里开始 |
| --- | --- |
| 直接使用工作台 | 从 [Releases](https://github.com/oneincase/webwallgl/releases) 下载 macOS、Windows 或 Linux 安装包 |
| 在浏览器里试用 | 已安装 Node.js 时运行 `npx webwallgl-app --web` |
| 给网站或应用添加动态背景 | 安装 [`webwallgl`](https://www.npmjs.com/package/webwallgl)，查看[接入示例](#嵌入网页) |
| 开发编辑器插件 | 从 [7 个示例插件](https://github.com/oneincase/webwallgl/tree/main/examples/plugins) 中选择模板 |

本地服务默认打开 <http://127.0.0.1:1431/editor/>。要加载已有壁纸库，运行 `npx webwallgl-app --web --library "/path/to/wallpapers"`。省略 `--web` 可启动桌面窗口。

## 制作壁纸

试着复现上图的飘雪场景。准备一张自己的风景图即可。

1. **新建场景**。选择「新建 → 以图片为背景」，再通过图层面板添加文字。
2. **添加动态效果**。选中文字层，打开「工作室 → 动态化 → 冬日飘雪」。文字会获得循环缩放动画，雪花会出现在独立的粒子层。
3. **调整节奏**。切换到「动画」工作空间，在「多轨」中移动关键帧。点击轨道名，拖动曲线手柄调整缓动。
4. **检查并导出**。在「工作室 → 发布检查」查看兼容性问题，再导出 `scene.pkg`。需要继续协作时，可以导出松散工程 ZIP。

> 新工程默认保存在当前浏览器。清除站点数据会删除本地工程和版本快照。请将重要工程另存到本机目录或导出备份。从壁纸库打开的原文件保持不变。

| 工作流 | 主要能力 |
| --- | --- |
| 场景与动画 | 多选变换、吸附与安全区、模型导入、骨骼与操控变形、多轨时间轴、贝塞尔曲线 |
| 效果与粒子 | 多通道着色器、局部遮罩、粒子发射区、颜色与速度、音频响应 |
| 交互与复用 | 用户属性绑定、条件显示、动态组件、SceneScript 编辑与错误定位 |
| 工程与交付 | 资源引用检查、重复文件检测、版本恢复、帧率监视、PNG 和 MP4 输出 |

[编辑器与工作室指南](https://github.com/oneincase/webwallgl/blob/main/guides/editor.md) · [插件开发指南](https://github.com/oneincase/webwallgl/blob/main/guides/plugins.md)

## 嵌入网页

```bash
npm install webwallgl
```

在支持 ES 模块的前端工程中，给容器设置明确的高度。将壁纸工程放到站点静态目录，使浏览器可以访问 `/wallpapers/demo/project.json` 和对应的场景资源。

```html
<div id="wallpaper" style="position: relative; width: 100%; height: 400px"></div>

<script type="module">
  import { httpSource, mount } from "webwallgl";

  const player = await mount(document.getElementById("wallpaper"), {
    source: httpSource("/wallpapers/demo"),
    scripts: false,
  });

  // 在组件卸载时调用 player.destroy() 释放渲染资源。
</script>
```

`httpSource` 接收工程目录地址。用户选择本机 `scene.pkg` 时，改用 `fileSource(file)`。示例关闭了场景的 SceneScript，依赖脚本的时钟等内容会停在静态值。只对可信场景启用脚本。网页壁纸有独立的 iframe 策略。

| 包 | 适用场景 |
| --- | --- |
| [`webwallgl`](https://www.npmjs.com/package/webwallgl) | 播放、切换壁纸，更新用户属性 |
| [`@webwallgl/core`](https://www.npmjs.com/package/@webwallgl/core) | 在 Node.js 或浏览器中解码 `.pkg` 和 `.tex`，计算画面适配，零依赖 |
| [`@webwallgl/editor`](https://www.npmjs.com/package/@webwallgl/editor) | 构建自己的编辑器，使用场景树、拾取、帧捕获和打包 API。需配套完全相同版本的 `webwallgl` |
| [`webwallgl-app`](https://www.npmjs.com/package/webwallgl-app) | 从命令行启动桌面工作台或本地服务 |

[无打包器接入与 CDN 用法](https://github.com/oneincase/webwallgl/blob/main/guides/player.md) · [播放 API 类型声明](https://github.com/oneincase/webwallgl/blob/main/renderer/src/api/entry.d.ts)

## 参与开发

推荐使用与 CI 一致的 Node.js 24 和 [package.json](https://github.com/oneincase/webwallgl/blob/main/package.json) 指定的 pnpm 版本。

```bash
git clone https://github.com/oneincase/webwallgl.git
cd webwallgl
pnpm install --frozen-lockfile
pnpm dev
```

打开 <http://localhost:1430/editor/>，点击标题栏的「?」查看内置说明。开发服务和 `webwallgl-app` 使用不同的默认端口。

| 目录 | 职责 |
| --- | --- |
| `renderer/src/api/` | 播放、解码和编辑器的公共接口 |
| `editor/` · `bench/` | 场景编辑器、工作台界面和内置文档 |
| `host/` · `desktop/` | 本地资源服务、系统集成和 Electron 桌面入口 |
| `examples/plugins/` | 效果、粒子、导入器、检视器、命令和导出检查示例 |
| `scripts/` | 构建、打包和回归验证 |

- **构建**　`pnpm build` 构建站点，`pnpm build:lib` 构建三个库包，`pnpm dist:desktop` 生成当前平台的安装包。
- **验证**　`pnpm check` 运行类型、架构和回归检查。部分用例需要本机壁纸样本。动画和工作室的浏览器回归分别运行 `pnpm verify:editor:motion` 和 `pnpm verify:editor:studio`。
- **贡献**　请先阅读 [PR 模板](https://github.com/oneincase/webwallgl/blob/main/.github/PULL_REQUEST_TEMPLATE.md)。报告兼容性问题时请附上系统、浏览器、复现步骤及预期画面，避免上传未获授权的素材。

## 许可与致谢

代码采用 [MIT 许可证](https://github.com/oneincase/webwallgl/blob/main/LICENSE)。壁纸、贴图、音视频及其他素材的版权归各自作者。使用或分发这些素材前，请确认授权范围。

内置磁流体效果 `cuiliuti` 改写自 **Hope麻匪（HopeMafei）** 公开分享的着色器，由 0ran 收录。效果面板、导出工程和源码中均保留署名。

<a id="sponsor"></a>
<details>
<summary>支持项目 · Sponsor</summary>

如果 WebWallGL 帮到了你，欢迎请作者喝杯咖啡。

| 微信支付 · WeChat Pay | 支付宝 · Alipay |
| --- | --- |
| <img src="https://cdn.jsdelivr.net/gh/oneincase/webwallgl@main/public/imgs/wechat.png" width="180" alt="微信支付"> | <img src="https://cdn.jsdelivr.net/gh/oneincase/webwallgl@main/public/imgs/alipay.png" width="180" alt="支付宝"> |

</details>
