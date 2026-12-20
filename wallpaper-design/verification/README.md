# WebWallGL 壁纸、MCP 与引擎验收记录

2026-12-20 在 macOS 上使用本地样例和 WebWallGL 渲染器执行。未在 Windows Wallpaper Engine 播放器实测。

| 范围 | 结果 |
| --- | --- |
| 项目技能 | quick_validate.py 通过 |
| pnpm check:wallpaper | 3/3，CLI、工程 MCP、素材 MCP |
| pnpm check:wallpaper:render | [13/13](render.txt)，含上面 3 项。审计中的 fail 为预设反例，修正后通过 |
| 深海蓝侍 | 两套姿态、眨眼、切换回退、气泡开关与位移、环绕音频响应光效、时钟、鱼群、水面和建筑动态。临时目录重建的 project.json 与 scene.pkg 和现有成品逐字节相同 |
| pnpm check | [55/69](full.txt)，类型、架构通过。此前 20 项未通过，现余 14 项 |

恢复通过的 6 项为 script-hooks、animation、audio、glsl、shaders、loose。大小写优先精确匹配，倒放从末帧开始，补齐 log10 和向量 pow。316 个本地着色器全部编译通过。固定色相样例独立检查 RGB 循环，历史颜色脚本中包含时间驱动逻辑时额外检查动态输出。缺少 2477602742 时只核对其余模型没有装载事件，该指定模型仍需复测。散装场景从 WE 安装目录补充了 16 个真实工程。

## 全仓剩余 14 项

默认库有 42 个场景包，全部为数字目录。历史基线有 364 个包，含 16 个命名包。临时合并本机 Steam 工坊目录后为 55 个包，复测 sprites、blink、mdl-write 仍不满足数量要求。没有改动本机素材库。下列检查受覆盖不足影响，缺失分支仍无法排除回归。

| 检查 | 当前缺口 |
| --- | --- |
| camera、sprites、text | 相机路径 6 个，精灵表图层 42 个，定时器、存储和文字定位脚本样本不足 |
| props、media、pointer | 灯光通道 3/57，保留名称绑定 7/20，缺少封面、骨骼 API 和外观切换案例 |
| defprojects、groups | 打包的皮肤表、模型组合、蒙版与变形案例不足。安装目录中的散装项目不能代替打包样本 |
| attachments、mdl-sections、mdl-write、blink | 缺挂点表、多子网格与眼部遮罩，模型写回仅有 39 个可用样本 |
| editor、editor-model | 缺骨骼轨道、无动画装配姿势和编辑器变异测试需要的指定模型 |

[关键缺失 ID](corpus.json) 可用 pnpm check:corpus 重新生成。该命令只查文件存在性，无法证明内容覆盖。完整历史库可用时，设置 WE_LIBRARY 指向包含各壁纸子目录的根，再运行 pnpm check。所有未通过的套件仍返回非零状态。
