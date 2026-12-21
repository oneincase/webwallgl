# 梵高星夜 · 动态壁纸样例（van-gogh-night）

基于原画 [van-gogh-night.png](van-gogh-night.png) 制作并校验的 Wallpaper Engine Scene 动态壁纸样例。

## 特性与用户属性

- **区域动态（`wwlwater1` / `wwlfoliage1`）**：通过内置效果 `wwgl_regions_1` 对星夜水面波纹（默认 `0.48`）与枝叶微风（默认 `0.28`）分区施效，并排除右上角亮星旋涡区域 `[0.68, 0.02, 0.32, 0.46]`。
- **漂浮光尘与鼠标拖尾（`showdust` / `showtrail`）**：两条独立粒子系统（`dust` 预算 96、`trail` 预算 48），支持通过用户属性独立开关。
- **时钟与日期组件（`showclock` / `seconds` / `use24h` / `showdate`）**：浅色双行排版文字层，受 `showclock.value == true` 条件联动控制。

## 目录结构与二进制保留策略

| 路径 | 角色 | Git 版本库策略 | 说明 |
| --- | --- | --- | --- |
| `van-gogh-night.png` | 原画母本 | 保留追踪 | 用于随时重建基础工程与草稿 |
| `source-v1/` | 基础工程 | `project.json` 追踪；`scene.pkg` 不入库 | `wwl init` 产出的未加工场景工程 |
| `proposal-v1.json` | 修改提案 | 保留追踪 | 声明区域动态、文本、粒子与指针拖尾操作 |
| `draft-v1/` | 草稿与回执 | `proposal.json`、`receipt.json`、`project/project.json` 追踪；`project/scene.pkg` 不入库 | 与 `proposal-v1.json` 绑定的验证草稿与完整 diff 回执 |
| `verification.json` | 验收记录 | 保留追踪 | 记录 CLI 结构回执（`visual: unverified`）与 Edge Metal WebGL2 多画幅/交互验收实测结果 |

- **`.pkg` 二进制不纳入版本库**：根 `.gitignore` 显式忽略 `*.pkg`（遵循 `docs/COMPLIANCE.md` 与 `verify-release-consistency.mjs` 合规门禁，不提交 `.pkg` / `.tex` / `.mp4` / `.DS_Store` 产物）。
- **去重清理**：历史 `export-v1/` 目录与 `draft-v1/project/` 为逐字节相同的重复产物（`scene.pkg` sha256 同为 `40de7836...`），已在 M5 清理并统一以 `draft-v1/project/` 作为单一交付工程。

## 复现与验证命令

```sh
# 1. 从原画与提案在本机重建 source-v1 与 draft-v1/project（生成未入库的 scene.pkg）
node tools/wwl/cli.mjs init wallpaper-design/van-gogh-night/van-gogh-night.png --out wallpaper-design/van-gogh-night/source-v1
node tools/wwl/cli.mjs propose wallpaper-design/van-gogh-night/source-v1 wallpaper-design/van-gogh-night/proposal-v1.json --out wallpaper-design/van-gogh-night/draft-v1

# 2. 结构检查与提案一致校验（未附带真机渲染对比基线时，CLI 输出保留 visual.status = "unverified"）
node tools/wwl/cli.mjs inspect wallpaper-design/van-gogh-night/draft-v1/project
node tools/wwl/cli.mjs verify wallpaper-design/van-gogh-night/source-v1 wallpaper-design/van-gogh-night/proposal-v1.json --draft wallpaper-design/van-gogh-night/draft-v1

# 3. 离线结构与记录校验 / 真机 GPU 多画幅与交互验证
node scripts/verify-van-gogh.mjs
node scripts/verify-van-gogh.mjs --headless
```

## 验收结果摘要（verification.json）

- **离线 CLI 结构验收**：5 个对象层、8 个用户属性、1 个区域效果（`wwgl_regions_1`）、2 个粒子层、2 个文本组件、0 个未解析引用（`structure: "pass"`，`sourceUnchanged: true`；离线 `wwl verify` 视觉字段保留 `visual.status = "unverified"` 基线标记）。
- **Edge Metal WebGL2 真机 GPU 验收**（`verify-van-gogh.mjs --headless`）：
  - `16:9` (`1280x720`)：`meanLum=72.31`、`stdLum=45.55`、`nonBlackRatio=1`、全边填满无黑边；
  - `16:10` (`1280x800`)：`meanLum=74.86`、`stdLum=45.71`、`nonBlackRatio=1`、全边填满无黑边；
  - 超宽屏 (`1720x720`)：`meanLum=78.38`、`stdLum=46.78`、`nonBlackRatio=1`、cover 适配无黑边；
  - 交互与清理：静音（`volume: 0` 无未静音媒体元素）、时间推进动态变化（`motionDiff=0.49`）、`showdust`/`showtrail` 粒子开关切换、指针 sweep 拖尾反馈（`pointerDiff=1.31`）、`showclock`/`showdate` 文本显隐（`clockDiff=3.37`），销毁后画布与 GL 残留及 error 诊断均为 `0`。

