# 编辑器插件 · Editor plugins

[项目首页](../README.md) · [English](#english) · [SDK](../editor/sdk/index.ts)

## 从示例开始

想添加效果或粒子模板，可以先复制一个**数据插件**。它只需要根目录的 `wwgl-plugin.json` 和清单引用的资源文件。要新增命令、检视器、导入器或导出检查规则，请参考**代码插件**。代码插件使用单文件 ESM 入口，通过 `@webwallgl/plugin-sdk` 的 `definePlugin` 注册贡献。

| 示例 | 类型 | 演示内容 |
| --- | --- | --- |
| [`fx-crt`](../examples/plugins/fx-crt/) | 数据 | CRT 显像管效果：效果描述 + shader 片段 include，参数面板自动生成 |
| [`fx-glow`](../examples/plugins/fx-glow/) | 数据 | 多 pass 柔光辉光：提取高光 → 半分辨率模糊 → 叠回原图 |
| [`particle-fireflies`](../examples/plugins/particle-fireflies/) | 数据 | 萤火虫粒子模板 |
| [`import-ply-pointcloud`](../examples/plugins/import-ply-pointcloud/) | 代码 | 给已有扩展名再加一个导入器，按文件内容嗅探接管没有面的点云 PLY |
| [`export-lint-strict`](../examples/plugins/export-lint-strict/) | 代码 | 自定义导出检查规则，阈值存在插件私有设置里 |
| [`inspector-layer-stats`](../examples/plugins/inspector-layer-stats/) | 代码 | 给检视器加一个「统计」标签 |
| [`cmd-layer-align`](../examples/plugins/cmd-layer-align/) | 代码 | 带快捷键的命令 + 工具条按钮，经可撤销的文档编辑接口改图层 |

## 安装和调试

1. 在工作台「插件」中选择示例目录安装。文件夹安装的副本保存在浏览器中。
2. 开发时可以将插件放进 `~/.webwallgl/plugins/`，或通过 `WWGL_PLUGIN_DIRS` 指定目录。支持目录监听的宿主会自动重载改动。
3. 在「使用说明 → 插件」查看清单字段和权限。在控制台检查加载错误，停用插件后确认对应菜单项已移除。

**只安装可信的代码插件。** 安装时请核对文档修改、工程文件读写和导出改写等权限。权限检查无法隔离任意 JavaScript。

同名服务和相同 ID 的注册项优先使用后加载的实现，卸载后回退。依赖服务就绪后插件才启动。通过内核注册的贡献、监听与定时器会随插件停用而清理。导出时引用的着色器片段会内联到工程中，请在目标环境验证效果。

## English

Start with a **data plugin** for effects or particle templates. Place `wwgl-plugin.json` at the root alongside its referenced assets. For commands, inspectors, importers or export rules, use a **code plugin** with a single ESM entry and `definePlugin` from `@webwallgl/plugin-sdk`.

| Example | Kind | Shows |
| --- | --- | --- |
| [`fx-crt`](../examples/plugins/fx-crt/) | Data | CRT monitor effect: effect description + shader snippet include, with an auto-generated parameter panel |
| [`fx-glow`](../examples/plugins/fx-glow/) | Data | Multi-pass soft glow: extract highlights → half-resolution blur → add back |
| [`particle-fireflies`](../examples/plugins/particle-fireflies/) | Data | A firefly particle template |
| [`import-ply-pointcloud`](../examples/plugins/import-ply-pointcloud/) | Code | A second importer for an existing extension that sniffs file contents to take over face-less point-cloud PLY files |
| [`export-lint-strict`](../examples/plugins/export-lint-strict/) | Code | A custom export check rule with thresholds in the plugin's private settings |
| [`inspector-layer-stats`](../examples/plugins/inspector-layer-stats/) | Code | Adds a "Stats" tab to the inspector |
| [`cmd-layer-align`](../examples/plugins/cmd-layer-align/) | Code | Commands with shortcuts plus toolbar buttons that edit layers through the undoable document API |

Install an example folder from **Plugins** in the workbench. A folder install stores a browser-local copy. For development, use `~/.webwallgl/plugins/` or `WWGL_PLUGIN_DIRS` with a host that watches plugin directories. Check **User guide → Plugins** for manifest fields and permissions.

Only install trusted code plugins. Review document, file and export permissions before enabling them. Permission checks do not isolate arbitrary JavaScript.

Later registrations take precedence for matching IDs. Removing an override restores the previous provider. Plugins start when their service dependencies are ready. Deactivation cleans up contributions, listeners and timers registered through the kernel. Shader includes are inlined on export.

## fx-crt · wwgl-plugin.json

[`examples/plugins/fx-crt/wwgl-plugin.json`](../examples/plugins/fx-crt/wwgl-plugin.json)

```json
{
  "id": "fx-crt",
  "name": { "zh-CN": "CRT 显像管效果", "en": "CRT monitor effect" },
  "version": "1.0.0",
  "engine": "^1.0",
  "description": {
    "zh-CN": "纯数据插件示例：一个效果描述 + 一个 shader 片段。屏幕弯曲、扫描线、暗角，参数面板由参数表自动生成。",
    "en": "Data-only example: one effect descriptor plus one shader snippet. Screen curvature, scanlines and vignette; the inspector is generated from the parameter table."
  },
  "contributes": {
    "effects": ["effects/crt.json"],
    "shaders": ["glsl/crt.glsl"]
  }
}
```
