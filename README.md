<div align="center">

<img src="https://raw.githubusercontent.com/oneincase/webwallgl/main/public/icons/pwa-192.png" width="80" alt="">

# WebWallGL

**在浏览器中播放 Wallpaper Engine 壁纸，并用可视化编辑器制作动态场景。**

[![npm](https://img.shields.io/npm/v/webwallgl?color=4263eb&label=webwallgl)](https://www.npmjs.com/package/webwallgl)
[![Desktop](https://img.shields.io/badge/Desktop-macOS%20%7C%20Windows%20%7C%20Linux-334155)](https://github.com/oneincase/webwallgl/releases)
[![License](https://img.shields.io/badge/license-MIT-16866a)](https://github.com/oneincase/webwallgl/blob/main/LICENSE)

简体中文 · [English](README.en.md)

[下载桌面版](https://github.com/oneincase/webwallgl/releases) · [制作壁纸](#制作壁纸) · [嵌入网页](#嵌入网页) · [Agent 与 MCP](#agent-与-mcp) · [参与开发](#参与开发)

</div>

![WebWallGL 编辑器工作区](https://raw.githubusercontent.com/oneincase/webwallgl/main/.github/assets/editor-zh.jpg)

WebWallGL 提供 WebGL2 播放库、壁纸编辑器、桌面工作台和 Agent 制作工具。它可以打开 scene.pkg 或松散工程目录，也可以从一张原画开始拆图、排版、添加动画和导出 Wallpaper Engine 场景。

## 快速开始

| 目标 | 命令或入口 |
| --- | --- |
| 下载桌面版 | 从 [Releases](https://github.com/oneincase/webwallgl/releases) 下载对应系统版本 |
| 浏览器启动工作台 | npx webwallgl-app --web |
| 使用本地壁纸库 | npx webwallgl-app --web --library "/path/to/wallpapers" |
| 安装播放器 | npm install webwallgl |
| 从原画制作壁纸 | node tools/wwl/cli.mjs decompose artwork.png --out ./split --psd |

本地开发服务默认地址为 http://127.0.0.1:1430/editor/。桌面工作台的 Web 模式默认使用 1431 端口。

## 制作壁纸

编辑器支持图层树、变换、关键帧、贝塞尔曲线、粒子、遮罩、Shader、音频响应、用户属性、模型和骨骼动画。

1. 选择「新建 → 以图片为背景」，或使用 wwl decompose 拆分原画。
2. 在图层面板中添加文字、粒子、环境效果和交互。
3. 在动画工作区调整关键帧、曲线、骨骼和木偶动作。
4. 使用发布检查确认资源、脚本和属性，再导出 scene.pkg 或松散工程。

~~~bash
pnpm install --frozen-lockfile
pnpm dev
# 打开 http://localhost:1430/editor/
~~~

## Agent 与 MCP

项目技能位于 [.agents/skills/webwallgl/SKILL.md](.agents/skills/webwallgl/SKILL.md)，覆盖拆图、PSD、排版、角色木偶、眨眼、骨骼、Shader、粒子、音频响应、鼠标拖尾、时钟、媒体组件、属性绑定、预览、验证和导出。

### CLI

~~~bash
node tools/wwl/cli.mjs --help
node tools/wwl/cli.mjs inspect "/path/to/project" --scope all
node tools/wwl/cli.mjs propose "/path/to/project" proposal.json --out ./draft
node tools/wwl/cli.mjs verify "/path/to/project" proposal.json --draft ./draft
~~~

### MCP

~~~bash
node tools/wwl/mcp.mjs \
  --project "/absolute/path/to/project" \
  --drafts "/absolute/path/to/drafts"
~~~

主要工具包括 wwl_inspect、wwl_init、wwl_decompose、wwl_effects、wwl_layout、wwl_recommend、wwl_pipeline、wwl_propose、wwl_verify、wwl_render 和 wwl_export。推荐先调用 wwl_pipeline 的 analyze，再查看 recommend 或 finalize，最后创建草稿、渲染验收和导出。

详细说明见 [MCP 文档](tools/wwl/README.md)。

## 项目示例

- [深海蓝侍 · 潮汐双偶](wallpaper-design/agent-finale/README.md)
- [梵高星夜样例](wallpaper-design/van-gogh-night/README.md)
- [壁纸验收记录](wallpaper-design/verification/README.md)
- [编辑器指南](guides/editor.md)
- [播放器接入指南](guides/player.md)
- [插件开发指南](guides/plugins.md)

深海成品正式文件位于 wallpaper-design/agent-finale/final-project/。运行 pnpm create:agent:finale 可从源素材重建工程和预览。

## 嵌入网页

~~~bash
npm install webwallgl
~~~

~~~html
<div id="wallpaper" style="position:relative;width:100%;height:400px"></div>
<script type="module">
  import { httpSource, mount } from "webwallgl";
  const player = await mount(document.querySelector("#wallpaper"), {
    source: httpSource("/wallpapers/demo"),
    scriptTrust: "off"
  });
  player.destroy();
</script>
~~~

httpSource 接收松散工程目录地址。公共 API 与独立播放页自 `3.5.0` 起默认以 `scriptTrust: "off"` 启动（可选 `"off"`、隔离 Worker 沙箱 `"isolated"` 或主线程兼容模式 `"trusted"`；旧参数 `scripts: boolean` 已弃用）。可信场景才启用主线程脚本。用户选择本机 scene.pkg 时使用 fileSource(file)。`stats` 现同时暴露 `firstFrameMs`、`gpuMs` 与 `glResources` 遥测，`autoRecover` 默认在 60 秒内最多受控重挂 3 次（上下文丢失统一报错 `ContextLostError`）。

## 验证与构建

~~~bash
pnpm check                    # 类型、架构和全仓回归
pnpm check:wallpaper          # CLI、MCP 和素材入口
pnpm check:wallpaper:render  # 预览、编辑器、动效和深海成品
pnpm check:corpus             # 检查本机工坊样本覆盖
pnpm build                    # 构建前端
pnpm build:lib                # 构建播放器库
pnpm build:app                # 构建桌面工作台
~~~

部分全仓检查依赖本机 Wallpaper Engine 工坊样本。样本不足时使用 pnpm check:corpus 查看缺项，壁纸专项检查仍可独立运行。

## 目录说明

| 目录 | 用途 |
| --- | --- |
| renderer/ | WebGL 播放器、场景解析和渲染引擎 |
| editor/ | 场景编辑器和工作台界面 |
| host/、desktop/ | 本地资源服务和桌面入口 |
| tools/wwl/ | CLI、MCP 和壁纸制作流水线 |
| shared/ | 编辑器、MCP 和渲染器共用模块 |
| scripts/ | 构建、验证和示例生成脚本 |
| examples/ | 插件和播放器示例 |
| wallpaper-design/ | 壁纸示例、正式成品和验收记录 |

本地构建输出、调试缓存、工坊素材和桌面安装包不纳入项目源文件，需要时可通过对应命令重新生成。

## 参与开发

推荐使用 Node.js 24 和锁文件指定的 pnpm 版本。提交前运行 pnpm check，修改渲染器时额外运行 pnpm check:wallpaper:render。

请先阅读 [贡献指南](CONTRIBUTING.md) 和 [PR 模板](.github/PULL_REQUEST_TEMPLATE.md)。报告兼容性问题时请附系统、浏览器、复现步骤和预期画面，不要上传未获授权的壁纸素材。

## 许可与致谢

代码采用 [MIT 许可证](LICENSE)。壁纸、贴图、音视频和其他素材的版权归各自作者。使用或分发素材前请确认授权。

内置磁流体效果 cuiliuti 改写自 **Hope麻匪（HopeMafei）** 公开分享的着色器，由 0ran 收录。效果面板、导出工程和源码中均保留署名。
