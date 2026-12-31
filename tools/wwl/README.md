# WebWallGL 本地 Agent 工具

[101 个场景的风格分析与 Agent 工具完善计划](SCENE-STYLE-PLAN.md) · [人物精拆与绑定专项](CHARACTER-PARTS-PLAN.md)

在仓库根目录使用 Node.js 24 和项目已安装的依赖。命令直接输出 JSON，适合 Agent 调用。`npm run --silent wwl -- --help` 可查看命令。运行 `npm run verify:wwl` 会在临时目录生成小型工程并执行离线回归。

## 人物精拆、审阅与跟随绑定

已有工程先用 `wwl_inspect({"scope":"parts"})`。按 `parts.layers[].order` 查看场景顺序，沿 parent、children、attachment 查看变换链。models 按模型路径去重，instances 指向图层 ID，bones 的 parent 为同模型骨索引。hint 只是名称提示，visibility 是静态分析，issues 列出缺失父节点、重复 ID、父链循环和无法读取的模型。已有木偶、同名层、隐藏驱动层均保留。

```sh
node tools/wwl/cli.mjs inspect "$SCENE" --scope parts
node tools/wwl/cli.mjs init actor.psd --out actor-project
node tools/wwl/cli.mjs decompose art.png --parts parts.json --psd --out actor-work
```

MCP 通过 `wwl_render({"viewports":[[1280,720]],"times":[0],"partView":{"layerId":98,"mode":"solo"}})` 临时预览。solo 隐藏父级绘制并留住变换，chain 显示祖先，omit 将指定层的 alpha 置零，masks 按 index（默认 0）读取该层的原始效果遮罩并返回一张原尺寸 PNG。遮罩模式仍需传 viewports。上述审阅不执行场景脚本，不和 audit 或模拟输入混用。复杂合成、父级透明度传播及外部资源可能影响结果。

### 单张原画自动拆分与遮挡补绘

输入一张不透明 PNG。短边至少 96 像素，画布不超过 4,194,304 像素。首次在项目根目录运行安装命令。需要 uv、Python 3.12、curl。脚本在被 Git 忽略的 local-assets/wwl-auto 中创建独立环境，下载 [SAM 2.1 Tiny ONNX](https://huggingface.co/onnx-community/sam2.1-hiera-tiny-ONNX/tree/b9034919d2d898944252ac8984061e0efa48ed21)、[SegFormer B2 Clothes](https://huggingface.co/Xenova/segformer_b2_clothes/tree/cb6ac44e641faa309f29561c1afe08d87ef52631) 和 [LaMa FP32](https://huggingface.co/Carve/LaMa-ONNX/tree/c3c0c9e468934d62e79c329e35d82dd09ff8c444)，逐个校验 SHA-256。已安装旧版的用户也需重新执行 setup 补齐本地模型。推理在本机进行。复杂背景调用 macOS Vision，需要 macOS 14+ 与 Swift。

```sh
pnpm setup:wwl:auto
node tools/wwl/cli.mjs decompose portrait.png --auto-parts --psd --out portrait-work
```

MCP 使用 `wwl_decompose({"input":"portrait.png","autoParts":true,"psd":true})`，按返回的 projectId 继续审阅。此模式独立使用，不与手工遮罩、底图、parts、separate 或视差混用。CLI 不加 --psd 时仍输出 Scene 与透明 PNG。

1. 从图边估计纯色背景，复杂背景先用 Vision 生成轮廓并在局部低分辨率下补全背景。单图输入不读同目录的图层或项目元数据。
2. 自动网格点提示 SAM 2.1。按候选稳定性、重复支持和交集筛选，再用原分辨率分水岭贴合线稿。对浅色皮肤内部的小块墨线给出五官候选。SegFormer 在原图和缩小留白图上推断人体部位。结合接触边界、肤色、长宽比及嵌套候选，合并碎片化的衣袖、裙摆和发束，再从大块中提取小配饰。semantic 只表示候选，hand 含手臂和相接袖口。supportScore 是代表区域的 SAM 支持度，不表示分类准确率。
3. 结合语义先验、面积、外轮廓接触及相邻层在两种尺度上的轮廓中断推测全局次序。coveredBy 记录补绘区上方可见层的 Scene ID 和像素数。只在被前层挡住处扩展后层，用形态学闭合连接中断轮廓，从本层内部延拓颜色。脸底候选用椭圆与中位肤色估算刘海后的额头。较大遮挡使用本层内部像素与延拓色作为 LaMa 上下文，限制接缝色偏。fillMethod 按层标记 lama、extend、median 或 none。边界按局部合成关系估计透明度。先复合核对原图，再写 PSD 并回读各图层。
4. `art/overview.png` 显示可见分区及 Scene ID。分析中的 visible 和 inferred 是分配给该层的可见与补绘像素数，supportScore 反映候选支持程度，0 表示剩余区域或规则提取。自动模式的 gap 白色表示推测补绘。审阅时先移开上层检查底图，再决定是否绑定。复杂衣料和交叉发丝常被过度切分，完全不可见的部件无法从单图确定。优先在 PSD 中合并、修边或转用手工部件清单。

细分结果会保留在可编辑 PNG 和 PSD 中。细发束用局部宽度、色调和轮廓连续性检测，wisp 表示细束，fabric 表示从发束区域分离的织物。细束沿多个斜向连接中断部分，浅色头发从本层内部估计亮面和阴影色，减少描线被拉入补绘区。手部用掌心距离、指尖峰值及线稿引导的最短路径分区。至少找到三个方向相近的候选时才尝试拆指，重叠握拳可能不触发。finger 的补绘限制在掌部覆盖区。parentLayerId 是供审阅的来源层 ID，不会自动建立骨骼绑定。总层数上限仍为 32，容量不足时保留原区域。

第四版额外安装三个 ONNX 文件，合计约 484 MB。角色解析使用 [AnimeSeg v3](https://github.com/suzukimain/AnimeSeg) 的 [768 像素导出版本](https://huggingface.co/VioletXF/manga-character-parts-coreml/tree/455a6c49d8da28ccdaaa503b292550dea64af747)，手部使用 [DeepGHS 手部检测](https://huggingface.co/deepghs/anime_hand_detection/tree/dba2c5bec15fcee9ac4909b244a84e8783cf46a2/hand_detect_v1.0_n) 和 [MediaPipe 手部关键点](https://huggingface.co/opencv/handpose_estimation_mediapipe/tree/4b2a0b446e5cf2f11fb6b2c7251091c035d2c1f7)。下载地址、版本和校验值见 scripts/setup-wwl-auto.mjs。权重不随工程导出，使用及分发需查阅各来源条款。

- 在 SAM 混合轮廓内使用二次元解析的头发、脸、服装和配饰类别，按发片内部的窄连接提取 lock。需存在多个有效区域。单个发片或稳定的独立细节保留原分区。base 表示分离后的剩余主体。被遮住的发束沿条带方向延伸。
- analysis.json 的 automatic.hands 记录检测框、21 个原画像素坐标和关键点置信度。box 为中心横纵坐标和宽高，points 采用 MediaPipe 的腕点及拇指至小指顺序。mode 为 contour 时保留轮廓分指，joints 时沿关节折线分区，review 时仅供检查。未检测到手时列表为空。
- jointChain 是两个从 0 开始的索引，依次对应 hands 和拇指至小指。joint 只表示可见指段候选。贴近握持物时用关节与线稿共同确定分界。held 表示多根手指接触的细长物体候选，objectLayerId 指向它。axis 沿握持物长轴延拓截面颜色，joint 沿指节方向补绘接缝。关键点不直接创建骨骼。检查指尖、关节和握持物相对位置后再绑定。

第五版沿用第四版权重。用线稿内部连通区与指节路径做一对一匹配。automatic.hands 中的 relativeDepth 是模型相对深度，visibleChains 为贴合可见轮廓的路径，backToFront 给出同手指段从后到前的编号。不能据此确认被遮挡的指根或实际关节位置。发束 fillConfidence 记录距离、长宽比和前层语义等启发式证据。threshold 为过滤线，mean 为保留部分均值，rejected 为过滤像素数。该分数未经概率校准，复核时也要检查被截短的发尾。

automatic.granularity.mode 为 grouped 时，过碎的候选会合为主体，并单独保留发片或袖部。art/fine.png 保存合并前的单通道候选 ID，0 是背景。用 sourceKinds 与 merged 查找候选，再从输入图按 ID 提取可见像素。候选 ID 与 Scene ID 分开使用。这份备份不含隐藏区补绘。

第五版对照沿用 --painted、--holdout 和 --unseen 三批输入。额外用 --nested 从黄泉和亚丝娜提取共用父坐标系的静态、无旋转图层。跳过独立缩放和旋转的子件，不模拟运行时变形。先保存第四版同一参数的基线，再分别运行对比。目录须为新目录。

```sh
pnpm verify:wwl:auto "$WALLPAPER_DIR" docs/auto-parts-nested-v5 --nested
node scripts/compare-wwl-auto.mjs docs/auto-parts-nested-v4 docs/auto-parts-nested-v5
node scripts/summary-wwl-auto.mjs docs/auto-parts-release-v5 docs/auto-parts-validation-v5 docs/auto-parts-new-v5 docs/auto-parts-nested-v5
```

本机对照测试从四个既有工程的原始贴图合成静态灰底图，--painted 另测同一人物带背景的输入。测试输出含工程素材，仅在本机保留。需要 3195212886、3655429099、3243449890 和 2583870234 对应的本机工程。

```sh
pnpm verify:wwl:auto "$WALLPAPER_DIR" /tmp/wwl-auto-study --painted
```

打开输出目录的 index.html。可点击原始部件逐层查看配对与补绘。score.json 提供可见及完整 IoU、补绘命中率和色差。预测进程只接收 RGB，评分程序从输出 PNG 独立重建归属。按可见区域交并比做一对一最大和匹配，舍弃低于 0.10 的配对。未匹配可见层得 0。完全隐藏层计入遮挡分母。补绘色差只在同一部件的正确遮挡交集计算。原位误差、整体轮廓和部件匹配分别评价。

第四版原组用 --painted 输出到新目录 docs/auto-parts-release-v4，上轮留出组用 --holdout 输出到 docs/auto-parts-validation-v4。追加 --unseen，选用 NARUTO 和 Project Fiora 的独立原始贴图。只在离线评分端读取参考层和人工轮廓。验证脚本会输出全部样本再报告未通过的质量门槛，单组至少要有一个 IoU 达到 0.5 的配对和一个正确补绘像素。已有失败也可以打开对比页检查。前景 IoU 也在批末验收。原位复合、PSD 和源工程摘要异常会立即中止。

```sh
local-assets/wwl-auto/venv/bin/python scripts/lib/test_wwl_auto.py
pnpm verify:wwl:auto "$WALLPAPER_DIR" docs/auto-parts-new-v4-final --unseen
node scripts/compare-wwl-auto.mjs docs/auto-parts-new-v3 docs/auto-parts-new-v4-final
node scripts/compare-wwl-auto.mjs docs/auto-parts-v3 docs/auto-parts-release-v4
node scripts/compare-wwl-auto.mjs docs/auto-parts-holdout-v3 docs/auto-parts-validation-v4
node scripts/summary-wwl-auto.mjs docs/auto-parts-release-v4 docs/auto-parts-validation-v4 docs/auto-parts-new-v4-final
```

专项评估以原层归属计算发束覆盖另一发束、手臂覆盖剑身两种接触。正确命中需同一参考层与预测层都在同一位置被遮挡。补绘误差只对命中区计分。弯指和握持另用洛天依、雷电将军三只手共 15 个可见指段的人工粗标，以原画坐标评估两轮独立图层。带背景重复输入不纳入合计。分层 IoU 会惩罚把原工程的组合手层分拆成多个子层，建议同时看逐指结果。

### 对比两次自动拆分

保留两轮独立目录，在第二轮生成逐层对照页。可选的第一条命令关闭生成分支，核对同一补绘掩码下的颜色延拓误差。第二条命令校验样本集合、输入图和参考贴图哈希，写入 comparison.html 和 comparison.json。对照页引用两轮本地文件，请保持相对位置。

```sh
local-assets/wwl-auto/venv/bin/python scripts/lib/wwl-auto-ablate.py compare docs/auto-parts-v2
node scripts/compare-wwl-auto.mjs docs/auto-parts-results docs/auto-parts-v2
```

类别按原层名称归组，衣袖随原工程的手臂层一起评分。加权 IoU 按原层可见像素数加权，等权 IoU 给小部件相同权重。原背景重复样本只单列。共同命中色差只统计两轮都正确恢复的同一原层同一坐标。层序只检查两轮都能配对且参考图中上层直接挡住下层至少 32 像素的部件对。洛天依静态贴图的手袖错位仍保留。该批工程用于调优，不衡量陌生画风上的泛化能力。

第三版新增两项专项评估。深层发束按原始头发图层的遮挡像素到该层可见区的距离定义，阈值为画布短边的 1.5%，完全隐藏的发束不计入该专项。逐指对照使用评分脚本中手工勾画的可见指段，洛天依 5 段、流萤 4 段。按完整预测层一对一匹配，逐指得分只作辅助。原始手层不含各指隐藏区，无法据此验证指根复原。图中依次展示人工标注、旧版、新版。输入图片和这些标注分开保存，推理无法读取评分脚本中的标注。

另用 --holdout 测试明日香和红鸾樱落的静态根图层，明日香统一缩放 0.77，合成前按此还原位置。两组不参与第三版调参。下面的对比命令需保留旧版本导出的对应目录。

```sh
pnpm verify:wwl:auto "$WALLPAPER_DIR" docs/auto-parts-v3 --painted
pnpm verify:wwl:auto "$WALLPAPER_DIR" docs/auto-parts-holdout-v3 --holdout
node scripts/compare-wwl-auto.mjs docs/auto-parts-v2 docs/auto-parts-v3
node scripts/compare-wwl-auto.mjs docs/auto-parts-holdout-v2 docs/auto-parts-holdout-v3
```

### 准备部件

已有分层可通过 `wwl_init({"input":"actor.psd"})` 导入。支持 8 位 RGB PSD，最多 128 MiB、2 至 64 个可见且正常混合的平铺栅格图层，底层不透明并铺满画布，同名层按顺序追加编号。请先在副本中栅格化组、蒙版、调整、文字和图层样式。此入口读取像素及位置，不恢复 Photoshop 的动画和绑定。

手工拆图使用 parts.json 数组，从后往前列出部件。CLI 文件名相对于清单，MCP 则将该数组直接放入 wwl_decompose 的 parts 字段，仅接受 wwl_assets 同目录文件名。

```json
[
  {"name":"身体","mask":"body.png","under":"background.png"},
  {"name":"头","mask":"head.png","under":"body-on-background.png"},
  {"name":"刘海","mask":"fringe.png","under":"without-fringe.png","anchor":[510,190],"travel":12}
]
```

- 输入为不透明原画。mask 使用同尺寸灰度图（彩色图取红通道），白色为该部件，包含被上方图层遮住的区域。under 是取走此层和所有更前图层后留下的不透明合成图。程序从最前层向后剥离，再按原序复合，最大通道误差超过 1 则失败。最多 32 个部件，含背景的裁切总像素上限 33,554,432。固定镜头，不能同时指定 mask、plate、separate 或视差。
- 输出 original 工程、art/layout.json、透明 PNG、可选 layers.psd 与 analysis.json。背景 ID 为 1，其余按清单从 2 开始。anchor 为原画左上原点像素，返回 anchorUV 可传给绑定。travel 为预估平移像素，正值生成 exposure 图，白色代表移动时可能露出的区域，不覆盖旋转或网格变形。
- gap 图与部件裁切同尺寸。白色为缺少该层底图，灰色为上层缺口影响到的像素。缺底图时只做边缘延展，受影响部件写入 locktransforms 阻止绑定。补齐 under 后重新拆图。PSD 仅保存图像，重新导入不会继承工程锁。review 仍须移开图层核对底图。

### 给已有头身增加可重复部件

在 wwl_propose 的 operations 中使用以下操作。旧的双耳和睁闭眼槽位仍可用。

```json
{
  "op":"rigCharacter",
  "parts":{"body":2,"head":3},
  "follow":[
    {"layerId":4,"parentId":3,"anchor":[0.5,0.12],"pin":"top","swing":3,"lag":0.15},
    {"layerId":5,"parentId":3,"anchor":[0.2,0.4]},
    {"layerId":6,"parentId":5,"anchor":[0.4,0.1],"swing":2}
  ]
}
```

follow 的 parentId 指向身体、头或排在前面的刚性部件。anchor 是本层左上原点归一化坐标。省略 swing 时跟随父骨，可另设 ±15 度内的摆幅和 0 到 1 周期的相位偏移 lag。pin 可取 top、bottom、left、right，生成根部跟随父骨、末端渐变到摆动骨的 12 × 12 网格，只用于叶节点。未指定 pin 时整片刚性跟随。工具把同一套骨架投影到每个局部模型，保留图层绘制顺序，不再叠加场景父变换。身体挂接使用胸骨，不能代替身体任意表面点的蒙皮约束。

每份提案最多处理 16 层，沿用静态透明图层、无既有父级或动画、同一深度等检查。共享素材保留源文件，按实例写入独立模型。先验证草稿，再用 wwl_render 检查三画幅及多时刻。当前没有自动识别全部五官、生成被遮住的原画或自动修复层间穿插。

本地专项验证使用编号 3195212886 的九个图层生成受控输入，附带其他工程的结构断言。需要对应本机样例。默认清理临时文件，显式传入新目录可保留报告和四帧截图。

```sh
pnpm verify:wwl:parts "$WALLPAPER_DIR" --render --report=/tmp/wwl-parts-proof
```

## 从单张原画分离主体与背景

[查看海边小屋的拆图、分区及实测](../../wallpaper-design/agent-p4/index.html)。在本地 CLI 执行 `decompose`，或[通过 MCP 处理素材](#素材目录与分层工程)。

```sh
node tools/wwl/cli.mjs decompose artwork.png --out ./split --psd
node tools/wwl/cli.mjs decompose artwork.png --mask matte.png --plate clean.png --out ./revised --psd
```

- 输入为不透明 8 位 RGB 或 RGBA PNG。宽高各不超过 8192，最多 16777216 像素。每次使用全新目录。用 `--title` 指定标题，默认采用原画文件名。
- macOS 14 或更新系统可通过本机 Swift 和 Vision 自动分割，默认将前景合为一层。提供 `--mask` 后跳过 Vision，支持其他平台。要求同尺寸 8 位灰度 PNG 或 RGB、RGBA 的红通道，白色保留主体，黑色表示背景。RGBA 的透明度不充当遮罩。
- 遮挡区默认延展邻近颜色，适合露出少量边缘。完整底图可通过 `--plate` 提供，只在遮罩内参与合成。主体和接触面保持固定，视差只移动背景。识别到可用环境区域后，工具用颜色、纵向位置和距固定区域的距离估算相对位移。查看 `art/depth.png`，越亮移动越多。使用可重复的 `--still 左,上,宽,高` 保护建筑和挂点，参数使用归一化坐标。
- `art/` 保留输入、遮罩、底图、裁切后的透明主体、图层坐标和环境分区图。加上 `--psd` 可生成 `art/layers.psd`，写入后按图层回读验证像素与位置。`analysis.json` 的 `maxError` 是静态分层按透明度合成后的最大 RGB 差值。浏览器渲染还涉及缩放和纹理采样。
- `original/` 为分层 Scene。识别到环境候选时，还会生成 `draft/proposal.json` 与 `draft/project/`，自动排除主体外接矩形。未识别到候选时保留分层工程。读取命令返回值的 `project` 获取结果相对路径。

### 将多个独立主体拆成多层

```sh
node tools/wwl/cli.mjs decompose artwork.png --mask matte.png --separate --psd --out ./parts
```

`--separate` 在裁切后的透明主体上按八邻域连通性分组，自动分割与自备遮罩均可用。每个至少 32 像素的独立轮廓可成为一层，最多 32 层。更小的碎片按到外接框的距离归入相邻主体。只有一个有效主体时仍保留单层。每层使用画布坐标，PSD、PNG 和 Scene 共享同一裁切框。环境提案逐层保护主体，在背景视差图中排除各自的范围。通过 `analysis.json` 的 `subjects` 复核图层顺序和细节归属。相互接触的物体仍可能合在一起，需要先修正遮罩。

### 给已有场景添加分区动效

用 `inspect --scope regions` 或 `wwl_inspect({"scope":"regions"})` 查询 `regions.candidates`。候选来自晴天插画的颜色、位置和邻近像素，`coverage` 表示遮罩所占比例。现阶段仅处理与画布等大的单张不透明静态背景，要求空效果栈。按照候选的 `suggestion` 构造提案，在编辑器中检查分区，删除不需要的通道，或添加最多 32 个排除框。

```json
{
  "op": "animateRegions",
  "layerId": 1,
  "expectedEffects": 0,
  "strengths": { "water": 0.62, "clouds": 0.58, "foliage": 0.5 },
  "exclude": [[0.51, 0.34, 0.36, 0.61]]
}
```

可在操作内加上 `"parallax":{"pin":[2,3],"still":[[0.8,0,0.2,1]]}`，使背景随平滑鼠标坐标移动。先检查 `regions.parallax.movingLayers`，在 `pin` 写入同意归零的全部非零视差图层 ID。没有这类图层时填空数组。此模式要求开启相机视差，锁定图层和保护清单仍然有效。背景位移图存放在环境纹理的 Alpha 通道，受 `wwldepth` 属性控制。`still` 只禁止视差，`exclude` 同时禁止风、云和波浪。

排除框按左、上、宽、高填写，均为 0 到 1 的图像比例。RGB 纹理的三个通道依次驱动海浪、云层和枝叶。启用通道的建议强度大于 0 且不超过 1，成品可在 WE 壁纸属性中调至 0。选区边界经过线性采样，需为细小静物留出余量。夜景、同色建筑、反光或复杂遮挡应优先手绘遮罩。复核时可直接使用下列样例。

```sh
demo=wallpaper-design/agent-p4
node tools/wwl/cli.mjs decompose "$demo/flat/art/input.png" --mask "$demo/flat/art/mask.png" --title 海风打了个盹 --psd --still .81,0,.19,1 --still .695,0,.115,.34 --still .32,.70,.68,.30 --out ./coast-replay
node tools/wwl/cli.mjs inspect ./coast-replay/original --scope regions
node tools/wwl/cli.mjs verify ./coast-replay/original ./coast-replay/draft/proposal.json --draft ./coast-replay/draft
node "$demo/verify-preview.mjs"
```

前三条可离线复现。普通 `verify` 只核对结构和摘要。最后一条在完整仓库中重建指定样例的两个预览并写入实测结果，需要 Chromium 或 Edge。它会单独打开三种环境动效、检查遮罩外变化、移动鼠标，并在已有角色工程上执行两种比例的点击复位测试。木偶版沿用 P3.2 的角色分层和骨骼。单图样例生成两层与环境动效。固定镜头测试关闭自主动画，检查指针从中央移到四角时的像素变化。

### 复现固定镜头版

海边小屋成品在 `animateRegions` 中设置 `disableCamera`，数组列出 `regions.parallax.movingLayers` 中全部移动图层的 ID，无移动图层则填空数组。该操作固定各层、关闭相机视差并移除专用的 `wwldepth` 滑杆。与 `parallax` 互斥。需从原始工程重新生成草稿。其他工程仍可使用下文的分层视差。

```sh
demo=wallpaper-design/agent-p4
node tools/wwl/cli.mjs propose "$demo/flat/original" "$demo/flat/draft/proposal.json" --out ./coast-flat
node tools/wwl/cli.mjs propose wallpaper-design/agent-p32/character/project "$demo/character/proposal.json" --out ./coast-character
```

### 可选的分层视差

将以下字段放入 `animateRegions.parallax.planes`。

- `planes.size` 填参考图的宽高，坐标原点在左上，单位为参考像素。生成时按背景尺寸缩放，背景上限为 8388608 像素。
- `planes.skyline` 用折线从左边界画到右边界，经过塔尖等凸起。下方是海岸。用 `planes.waterline` 指定开始减小海面位移的纵坐标。
- `planes.frame` 是固定前景多边形的数组。可选的 `planes.canopy` 为单个树冠多边形，适合蓝天衬托的枝叶。此模式请移除 `exclude`，用 `frame` 描边，并照常填写 `pin`。
- 分层模式下，`still` 用归一化矩形衰减视差与天空漂移，水波和枝叶仍由各自的遮罩控制。天空整体随云层属性移动，编辑器中的云区颜色仅表示自动识别的候选范围。

## 从原画建立场景

CLI 的 `init` 与 MCP 的 `wwl_init` 共用图层导入逻辑。使用锁文件安装依赖后执行。所有输出目录均为新建，命令不会覆盖已有源图。

```sh
node tools/wwl/cli.mjs init artwork.png --out ./scene-a
node tools/wwl/cli.mjs init strip-on-white.png --remove-border 12 --out ./scene-b
node tools/wwl/cli.mjs init art/layout.json --out ./scene-c
node tools/wwl/cli.mjs inspect ./scene-c --scope rigs
```

第一条命令把单张 PNG 转成带图片层的 Scene。第二条从四边向内去除与左上角底色相近的连通像素，保留内部不连通的同色区域。按 RGB 最大通道差判断，容差为 0 到 80 的整数，四角必须不透明且底色一致。只用于已知的纯色底。复杂背景需先提供透明部件和补好遮挡区域的底图。

第三条命令按清单的绘制顺序从下到上创建图层。下面是一个示例。

```json
{
  "schema": "wwl.art/1",
  "title": "海边木廊",
  "layers": [
    {"file":"coast.png","name":"底图"},
    {"file":"atlas.png","name":"纸签","crop":[588,756,254,307],"rect":[1165,254,142,122],"depth":0.26}
  ]
}
```

- `file` 指清单同目录的 8 位 RGB 或 RGBA PNG。`crop` 为图集像素矩形，`rect` 为场景像素矩形，均采用左上角的 `[x,y,宽,高]`。省略时使用整张图及其原始尺寸。首层定义画布，后续矩形须在画布内。各层可指定 `removeBorder`。
- `depth` 为 -1 到 1，首层固定为零。互相连接的部件设同一深度。存在非零深度时自动添加 WE 属性 `wwldepth`。每张 PNG 最大 64 MiB，最长边 8192 像素，总像素不超过 16777216。清单最多 64 层，裁切后累计像素不超过 33554432。
- `inspect --scope rigs` 或 `wwl_inspect({"scope":"rigs"})` 给出透明轮廓框、覆盖率、建议长轴和不可用原因。`ready` 只表示通过轮廓初筛，仍需判断固定点、材质和运动是否合理。

## 生成木偶和权重

在 `operations` 中加入以下操作，`layerId` 从当前工程获取。手工或由 Agent 选择固定边 `pin`，支持 `top`、`bottom`、`left`、`right`。图层既有遮挡顺序、位置和原始图像资源保持不变，新模型、材质和 MDL 独立写入。

```json
{"op":"rigImageLayer","layerId":2,"pin":"top","bones":4,"degrees":16,"seconds":3.5}
```

- 针对单一、沿一个轴延伸的柔性透明轮廓，例如猫尾、纸签和飘带。使用单贴图 `genericimage2` 静态图层，原生贴图内可含 RGBA PNG 或可解码的像素。已有木偶、挂载动画、锁定层、保护层、多个大块分离的主体不自动绑定。请勿把整个人物当成一条骨链。
- `bones` 为 2 到 10 根，含固定根骨。`degrees` 为 1 到 30 度的链条摆幅参数，`seconds` 为 1 到 12 秒，按 24 fps 取整到帧。默认分别为 5、12 和 4。每次提案最多 16 个目标，给同一层追加局部着色器需另做提案。
- 透明度至少 8 的像素用于计算主体轮廓。按纵向或横向分段计算加权中心，空白网格不生成三角形。固定端保留静止区，相邻关节权重平滑过渡。每层新增 `wwlrig<图层 ID>` 滑杆用于混合动作与绑定姿势。编辑器 Agent 页显示骨链方向、固定端、顶点和三角形统计。
- 生成后回读 MDL，检查索引、权重和、固定端位移、首尾接缝与每个采样帧的有向面积比。固定端和接缝误差均须小于 0.001 场景像素，最小面积比须大于 0.05。仍需人工检查遮挡、接缝和运动节奏。
- [海边小屋样例](../../wallpaper-design/agent-p3/index.html) 使用早期作品的底图、图集和已有部件位置重新建立静态工程。使用 [原始提案](../../wallpaper-design/agent-p3/rig/proposal.json) 的 `coast-rig-v1` 用例只对登记的样例出帧，禁用场景脚本。自有其他场景可省略该用例，结构检查仍按帧运行，实际画面另行验收。

```sh
demo=wallpaper-design/agent-p3
node tools/wwl/cli.mjs init "$demo/art/layout.json" --out ./coast-source
node tools/wwl/cli.mjs propose ./coast-source "$demo/rig/proposal.json" --out ./coast-draft
node tools/wwl/cli.mjs verify ./coast-source "$demo/rig/proposal.json" --draft ./coast-draft --frames ./coast-frames
```

### 编辑网格、权重和循环曲线

[交互预览](../../wallpaper-design/agent-motion/preview.html) · [完整提案](../../wallpaper-design/agent-motion/proposal.json) · [采样记录](../../wallpaper-design/agent-motion/metrics.json)

对已有的 Agent 草稿调用 `wwl_inspect`，传入 `draftId` 和 `scope:"rigs"`。含木偶操作时，`motionProposal` 返回原始提案。修改其中的操作后，以原提案的 `base` 再次调用 `wwl_propose`，得到独立草稿。素材会话需要同时传入 `projectId`。这条路径支持从原始图片层重新生成，尚不能直接编辑任意已编译 MDL。

```json
{
  "op": "rigImageLayer", "layerId": 4, "pin": "top", "bones": 6,
  "degrees": 17, "seconds": 6, "subdivisions": 8,
  "offsets": [0, 0, -0.012, 0, 0.01, 0],
  "brushes": [{"center":[0.56,0.48],"radius":0.12,"strength":0.15,"bone":2}],
  "keyframes": [[0,0],[0.12,0],[0.3,1],[0.55,-0.69],[0.73,0.2],[0.9,0],[1,0]],
  "lag": 0.09, "easing": "smooth"
}
```

- `subdivisions` 每段分 3 到 10 格，默认 6。横向格数为该值的两倍。空白区域仍会剔除。
- `offsets` 逐个修正关节的横向位置，数量与骨骼数相同。竖链按贴图宽度向右为正，横链按贴图高度向下为正。绝对值最多 0.15。
- 最多 24 个 `brushes` 按顺序将权重混向目标骨骼。骨骼从根部 0 开始。中心使用左上原点的归一化 UV，半径按贴图高度计，范围 0.005 到 0.5。强度大于 0 且不超过 1。保留固定带和最多四个归一化影响。未覆盖可编辑顶点的笔触会被拒绝。
- `keyframes` 是 3 到 32 个 [周期进度, 摆幅比例]。进度从 0 到 1，间隔至少一帧。摆幅范围为 -1 到 1，首尾一致。支持 `smooth` 和 `linear`。末端延迟 `lag` 为周期的 0 到 0.35，分摊到活动关节。省略关键帧时沿用默认摆动。
- `rigCharacter.patSeconds` 可设为 0.75 到 3 秒，默认 1.5 秒。点击动作与再次触发的等待时间统一按 24 fps 取整。

在 `wwl_render` 中传入 `viewports:[[1280,720],[1280,720],[1280,720],[1280,720]]` 和 `times:[0,2,3.6,6]` 即可在同一画幅采样四个时刻。每个画幅对应一个时间，范围 0 到 600 秒。挂载并等待后暂停，跳到指定时间再出图。骨骼轨道按绝对时刻采样，粒子等有状态效果可能不同。通用预览继续禁用场景脚本。运行 `npm run verify:wwl:motion` 复核动画和已登记样例的点击行为。

## 修正透明轮廓与绑定多部件角色

用 `inspect --scope rigs` 或 MCP 的 `wwl_inspect` 读取 `character.candidates`。候选来自中英文图层名，躯干或头部有重名、缺失时不给出整组提案。`character.proposal` 是建议的单条操作，使用前要核对编号、叠放次序和连接处。名称匹配不负责识别扁平原画中的物体。

### 修正透明度

在 `operations` 里加入以下操作可以处理孤立杂点和透明边缘。每个笔触的中心是贴图左上角起算的归一化坐标，半径以贴图高度为单位，范围 0.001 到 0.5。`feather` 表示边缘羽化比例，默认为 0.25。

```json
{"op":"refineAlpha","layerId":4,"strokes":[
  {"mode":"erase","center":[0.42,0.55],"radius":0.06,"feather":0.3},
  {"mode":"restore","center":[0.44,0.55],"radius":0.02,"feather":0.1}
]}
```

支持单张透明贴图的静态图片层。每层按顺序执行 1 到 32 个笔触，`restore` 仅恢复到本轮输入贴图的透明度，RGB 不变。工具另写模型、材质和贴图，其他图层继续引用原资源。没有变化、完全擦空、保护层或资源重名均会拒绝写入。需要同时绑定同一部件时，先用一份提案完成修正，再以已核验的草稿 `project` 目录为输入重新读取摘要和角色候选。

### 角色动作

```json
{
  "op":"rigCharacter",
  "parts":{"body":5,"head":8,"farEar":7,"nearEar":9},
  "seconds":4.5,
  "lift":0.018,
  "tilt":8
}
```

- `body`、`head` 是必需的独立图层。`farEar`、`nearEar` 分别可选。需要眨眼时增加配对的 `openEyes` 和 `closedEyes`，提供已对齐的透明眼部贴图，头部底图应已移除对应眼部细节。两张眼部图层需保持启用，由脚本控制透明度。脚本在 5.2 秒内安排一次短暂的双眨眼。
- 选择同一视差深度的正交静态层，使用单位缩放、默认锚点和零旋转，不能带父级、已绑定的透明度或动画。模型须使用单贴图 `genericimage2` 材质。适合静卧角色，接触阴影、前爪等固定部件可放入 `preserve`。俯视、直立和转身姿态需要另行定位。
- `seconds` 是呼吸周期，2 到 10 秒。`lift` 是胸骨上移距离相对于躯干高度的比例，0.005 到 0.04。`tilt` 是点击时抬头角度，2 到 14 度。默认值如上。骨骼支点由图层位置和尺寸估算。头部整体转动，躯干下部固定，两个耳根各自连接到头骨。
- 同一组支点分别映射到各部件的本地模型，保留原图层 ID、贴图和遮挡次序。每个模型有呼吸、待机与点击三条轨道。待机和点击各占最多 0.5 的叠加权重，避免启动点击动作时缩小当前待机幅度。点击回应持续 1.5 秒，期间重复触发不会重启动作。关闭回应可中断当前动作。
- 以头部 ID 8 为例，WE 属性为 `wwlbreath8`、`wwldoze8`、`wwlpat8`。传入双眼贴图后添加 `wwlblink8`。点击和眨眼使用固定 SceneScript 模板。仅在可信工程启用脚本。工具不接收脚本正文。
- 生成时回读各部件的 MDL，检查索引、权重、固定点、三角形方向以及不同待机阶段的进入与退出误差。编辑器 Agent 页展示参与部件、父子骨骼关系与属性，并支持整批撤销。

[海风打了个盹 · 角色样例](../../wallpaper-design/agent-p32/index.html) 使用上阶段的骨骼草稿作输入。`coast-character-v1` 只对登记过摘要的样例出帧。它使用 WebWallGL 和模拟鼠标，冻结视差、猫尾、投影与纸签，再分别检查呼吸、待机、点击天空、点击头部、复位、禁用、叠加和中途取消。样例沿用闭眼原画，配对眼部逻辑用独立的测试工程验证。

```sh
demo=wallpaper-design/agent-p32
node tools/wwl/cli.mjs inspect "$demo/original" --scope rigs
node tools/wwl/cli.mjs propose "$demo/original" "$demo/character/proposal.json" --out ./cat-draft
node tools/wwl/cli.mjs verify "$demo/original" "$demo/character/proposal.json" --draft ./cat-draft --frames ./cat-frames
```

## 读工程

```sh
node tools/wwl/cli.mjs inspect "/path/to/wallpapers" --library
node tools/wwl/cli.mjs inspect "/path/to/project" --scope all
```

- `--library` 遍历数字 ID 子目录中的 Scene 包，返回 `rows` 和 `skipped`。旧版样本统计与命令行共用同一套逻辑。
- 单工程默认返回 `base.sha256`、摘要、可写参数、脚本候选层与未匹配键。`bindings` 可查每个引用所在的对象和字段。`masks` 可查重复使用同一遮罩路径的层、效果、通道与纹理槽。
- `variants` 返回对象的父级链和 `defaultVisible`。布尔值是基于清单默认值的静态估计，`null` 表示脚本、动画、缺失引用或异常层级使结果不确定。`all` 还包含 `rigs` 的图像轮廓分析，较大工程建议先按需查询。
- `directLayers` 按对象字段的直接用户绑定计算。`scriptCandidates` 仅按标识符匹配，可能含注释或漏掉动态键。未执行工程脚本，未读取 WE 保存的个人偏好。

## 建立独立草稿

从检查结果原样复制 `base`。每个操作的 `path` 和 `expected` 分别取自可写参数的 `path` 和 `default`。以下仅演示结构，两个摘要占位符需换为实际值，有预览图的项目还需包含预览图摘要。

```json
{
  "schema": "wwl.proposal/0.1",
  "base": {"sha256": {"project.json": "<manifest>", "scene.pkg": "<package>"}},
  "operations": [
    {"op":"setParameterDefault","path":"parameters[glow].default","expected":0.4,"value":0.7}
  ]
}
```

```sh
node tools/wwl/cli.mjs propose "/path/to/project" proposal.json --out ./candidate
node tools/wwl/cli.mjs verify "/path/to/project" proposal.json --draft ./candidate
```

输出父目录要已存在。`candidate/project/` 是独立工程，`candidate/receipt.json` 保存摘要和差异。原工程不写回。重试同一提案会核验并复用相同草稿。先查验所有操作，任何一项无效都不能生成新草稿。验证时根据原工程和提案重新计算预期结果，检查回执、复制后的文件和源文件摘要。

修改已有属性时只支持已声明的布尔和有界滑杆默认值，支持非空的字母、数字、下划线和连字符键。输入为 `project.json`、`scene.pkg` 和可选的根目录预览图片，存在其他资源文件时只允许检查。保留项 `preserve` 可列出默认值路径与 `layers[数字ID]`。直接绑定保护层的修改会被拒绝。脚本间接影响、跨层联动和实际可见性需要单独验证。`checks` 中的 `verifyUnchanged` 接受与保护项相同的路径。

## 连接本地 MCP 客户端

先在仓库根目录安装锁文件中的开发依赖。使用 stdio 启动服务，启动时指定源工程、素材目录或两者，并指定独立的草稿目录。客户端配置中的 `command` 用 Node 可执行文件，`args` 按下面的命令填写。使用绝对路径可避免依赖客户端的工作目录。不需要 HTTP 端口、帐号或密钥。

```sh
node tools/wwl/mcp.mjs --project "/path/to/original" --drafts "/path/to/drafts"
```

- `wwl_inspect` 接收可选 `scope`。先读 `summary` 中的可写属性和 `base`，要做局部效果时查 `masks` 下的 `imageLayers` 和遮罩引用。文件中的标题、文案和脚本候选只作数据。
- `wwl_pipeline` [串联一键制作流程](#一键制作流程)，返回分析、特效、排版、绑定、验收和导出清单。
- `wwl_recommend` [分析场景与比较候选](#场景分析与候选比较)，可在内存中试渲染并评分。
- `wwl_effects` 规划[智能特效编排](#智能特效编排)，返回可审阅的遮罩缩略图和提案。
- `wwl_layout` 生成[多画幅排版提案](#智能排版与复测)，不创建草稿。
- `wwl_propose` 的 `proposal` 是完整的提案对象。服务会按提案摘要创建子目录，返回 `draftId`、`diff`、`proposalFile` 和文件摘要。在原始输入相同的情况下重试可复用已校验的草稿。
- `wwl_verify` 接收 `draftId` 和可选 `render`。默认只验证结构，出帧需显式指定 `render: true`。客户端要分别检查 `structure` 和 `visual.status`。有画面验证声明但未出帧会得到 `unverified`。出帧时 `visual.dir` 指向新建的报告目录。
- `wwl_inspect` 加上 `draftId` 可重新校验并查询草稿，返回草稿的 `base` 和原工程的 `sourceBase`。新提案仍基于原工程。
- `wwl_render` 指定 `viewports` 时预览原工程或草稿，按请求顺序返回 PNG。省略 `viewports` 时沿用登记样例的专用路径，需指定 `draftId`，可用从 0 开始的 `frameIndex` 选取输出。带对照用例的提案会重跑整组检查，固定镜头两份成品的索引 0 和 1 分别对应 1280 × 720 和 1280 × 800。
- `wwl_export` 接收 `draftId`，结构校验后在草稿根目录生成 `export-<draftId>`。只写入 WE 工程文件并回读比对，重复请求可复用相同结果。内容冲突时保留原文件。视觉检查单独运行。
- 服务可新建分层工程、独立草稿、导出和证据目录，无采纳、覆盖原工程、上传或执行任意脚本的工具。输入文件只从启动时确定的路径读取。大型库调查仍由 CLI 的 `--library` 完成。运行 `npm run verify:wwl:mcp` 测试真实 stdio 握手、工具发现、参数和版本冲突、效果资源与 CLI 一致性。

### 场景分析与候选比较

[六套方案开关对照](../../wallpaper-design/agent-recommend/index.html) · [stdio 测试](../../scripts/verify-wwl-recommend.mjs)。服务以 `wallpaper-design/agent-graph/original` 启动时，可向 `wwl_recommend` 发送下列参数。

```json
{
  "render": true,
  "includeControls": true,
  "audio": true,
  "maxPasses": 3,
  "avoid": [[882,302,156,88]]
}
```

- 默认只规划，返回最多三份通过结构检查的 `choices[].proposal`，此时 `recommended` 为空。分析基于底图的色彩、亮度、对比度、最亮网格、横向亮带和环境选区。场景类别属于启发式猜测。底图、`layerId`、`protectLayers` 和 `avoid` 沿用下文特效工具的约束。检查 `skipped` 和各提案的 `exclude`。若没有可用候选，返回 `NO_RECIPE`。
- `maxPasses` 是每个方案可新增的渲染次数上限，范围 1 至 4，默认 3。预算较小时缩短节点链。自动环境效果只占一次。设置 `audio:true` 让提案启用低频联动，评分仍使用静音。
- `render:true` 以 960 × 540 居中铺满，在第 0 和 1.4 秒各渲染一次开、关对照。每对使用完全相同的效果链，只把新增属性归零。禁用脚本，不创建草稿。每个可用方案按 `imageIndex` 返回第 0 秒的 PNG。`includeControls:true` 要求启用渲染，另按 `controlIndex` 返回相应关闭图。两个索引均从返回的第一张图片计为 0。
- 逐像素比较 RGB，任一通道的绝对差超过 5 计入变化。动态比较两时刻各自的开关差值。`activeMotion` 只统计受影响且有动态的像素。出现渲染错误、可见保护区内超阈值变化，或受影响像素少于 24 时，候选不参与排名。检查 `metrics.issues`。全部淘汰时 `recommended` 为空。
- 可见变化占 20 分，动态表现占 35 分，亮度控制占 25 分，按渲染次数估算的开销占 20 分。夜景和日景采用不同的变化面积目标。动态表现兼顾运动面积和受影响像素中的动态占比。分数只适合在相同条件下选片，不能衡量艺术质量、真实帧率或所有时间点的稳定性。
- 按 `recommended` 匹配 `choices[].id`，核对 `explanation` 和截图后将该项的 `proposal` 交给 `wwl_propose`。用 `wwl_render` 另行验收目标画幅与音频输入，再 `wwl_export`。素材会话每步带上同一 `projectId`。
- `npm run verify:wwl:recommend` 测试两个场景。海边样例使用 `wallpaper-design/agent-layout/project`，灯塔保护区为 `[[560,344,230,154]]`。复现时可将 `WWL_RECOMMEND_DEMO` 设为全新目录以保留结果。

### 智能特效编排

[查看波光样例与遮罩](../../wallpaper-design/agent-effects/index.html) · [完整 stdio 回归](../../scripts/verify-wwl-effects.mjs)。以 `wallpaper-design/agent-layout/project` 为输入，调用 `wwl_effects`。

```json
{"layerId":1,"profile":"balanced","audio":true,"avoid":[[560,344,230,154]]}
```

- 工具只读取工程。省略 `layerId` 时需要唯一的可见全幅背景。仅处理居中、无旋转、未缩放的不透明图像。空效果栈按选区生成水波、云层漂移和风动。已有单个固定镜头 `wwgl_regions` 效果时保留原有效果，只增加光效等处理。其他效果栈请先人工检查。
- `regions.detected` 给出检测覆盖率。`regions.rows` 中 w、c、f、h 依次表示水面、云、枝叶和暗景亮点。日景依据颜色与位置推测区域。暗景改用亮点遮罩。没有可信区域时返回 `NO_REGION`。先核对误选，再决定是否继续。
- `profile` 支持 subtle、balanced（默认）、cinematic 三档，控制 WE 滑块初始强度。轻量档省略柔焦。云区柔焦采用局部采样，不生成深度图。光点在着色器内计算。`audio:true` 让低频增强流光与光点，默认关闭。工具不修改相机。
- 默认避让静态前景的图层外接框。检查 `protectedLayers` 和 `skipped`。灯塔等画在底图上的物体用 `avoid` 指定设计像素矩形，顺序为左、上、宽、高。自动和手工保护区合计最多 32 个。可设 `protectLayers:false` 并手动合并指定。返回的 `addAtmosphere.exclude` 已转换成归一化坐标。保护区仅限新增效果。
- 用 `wwl_propose` 接收返回的 `proposal`。将 `draftId` 与 `preview` 内的字段传给 `wwl_render`。按需要加 `audit.regions` 验收，再用 `wwl_export` 导出新目录。素材会话各步传入同一 `projectId`。运行 `npm run verify:wwl:effects` 核对四帧区域差异、音频和导出回读。
- 对比音频时将以下参数和草稿 ID 一起传给 `wwl_render`，保持相同时间与画幅。每帧静音、低频或高频输入会覆盖组件模拟频谱，输出帧会记录 `audioInput`。仅注入模拟频谱，不播放音频或运行脚本。

```json
{"viewports":[[1280,720],[1280,720],[1280,720]],"times":[0,0,0],"audioInputs":["quiet","low","high"]}
```

### 多通道遮罩与有序着色器

[霓虹雨城单项对比](../../wallpaper-design/agent-graph/index.html) · [完整提案](../../wallpaper-design/agent-graph/proposal.json) · [回归脚本](../../scripts/verify-wwl-graph.mjs)。使用 `wallpaper-design/agent-graph/original` 启动服务。给 `wwl_effects` 传入以下参数即可规划一组光效。

```json
{
  "layerId": 1,
  "audio": true,
  "avoid": [[882,302,156,88]],
  "nodes": [
    {"kind":"rays","area":[0.12,0,0.76,0.73],"strength":0.54},
    {"kind":"smoke","area":[0,0.47,1,0.25],"mask":"shadows","strength":0.24},
    {"kind":"fire","area":[0.12,0.54,0.12,0.12],"strength":0.51},
    {"kind":"energy","area":[0,0.625,1,0.375],"strength":0.82},
    {"kind":"rain","strength":0.58},
    {"kind":"bloom","strength":0.51,"mask":"shadows"}
  ]
}
```

- 省略 `nodes` 时自动分析日景和暗景。提供节点时走显式编排，按数组顺序生成 1 至 6 个独立 WE 效果，每步读取前一步的画面。现阶段支持线性串联。输入仅接受固定模板和数值参数。
- `rays` 从局部中心采样亮部模拟散射，`energy` 生成向前运动的两条光轨，`rain` 模拟水滴折射，`fire` 与 `smoke` 生成动态噪声，`bloom` 在高亮区域周围采样辉光。后两类采样密集的光效和多次全屏渲染会增加 GPU 开销，按需删减节点。
- `area` 使用从左上角起算的归一化 x、y、宽、高，宽高至少 0.01。省略时覆盖全图。全局 `avoid` 仍使用设计像素。`mask` 可选 all、lights、shadows，依据原图亮度加权。显式 `strength` 大于 0 且不超过 1，优先于档位默认值。每个节点有独立 WE 滑块，运行时可调至 0。`audio:true` 以低频增强各节点强度。
- 回复的 `regions.passes` 包含节点顺序、覆盖范围和选区缩略图。每四张遮罩打包到一张贴图，`pack` 从 0 开始，`channel` 对应 rgba。编辑器审阅面板可切换查看各节点遮罩。完全没有有效选区的节点返回 `EMPTY_NODE` 和从 0 开始的索引。
- 复用上文的提案、渲染、验收和导出流程。运行 `npm run verify:wwl:graph` 检查输入拒绝、遮罩打包、两画幅、低频与高频对照、独立导出、同渲染流程保护区和逐项开关。

### 智能排版与复测

[海边小屋实测](../../wallpaper-design/agent-layout/index.html) · [完整调用脚本](../../scripts/verify-wwl-layout.mjs)。运行 `npm run verify:wwl:layout` 可复现从故意遮挡、读取失败区域、重新选位到复测和独立导出的过程。

用以下参数调用 `wwl_layout`。示例坐标适用于海边小屋工程。

```json
{
  "operations": [
    {"op":"addTextLayer","preset":"clock"},
    {"op":"addTextLayer","preset":"date"},
    {"op":"addAlbumArt"},
    {"op":"addNowPlaying"},
    {"op":"addSpectrum","bands":32}
  ],
  "viewports":[[1280,720],[1280,800],[1920,810]],
  "avoid":[[560,344,230,154],[805,353,295,195]]
}
```

1. 检查 `safe`、`placed`、`obstacles` 和 `skipped`。工具按居中铺满的共同可见区域选位，兼顾 16∶9 与 16∶10。每个组件最多一次，`center` 是偏好位置。可采样整幅底图时，优先选择纹理平缓处，按亮度选择深浅字色，也可指定 `ink` 为 `dark` 或 `light`。
2. 默认避开静态图层外接框，最多 64 个。旋转、父子变换或整幅图中的主体需要人工检查。用 `avoid` 补充最多 32 个保护矩形，按设计像素给出左上角 x、y、宽、高。只使用手工保护区时设 `protectLayers:false`。间距 `gap` 默认按 1080p 的 16 像素等比缩放。有限搜索返回 `NO_LAYOUT` 时可缩小组件、减少数量或调整间距。
3. 把返回的 `proposal` 交给 `wwl_propose`。将得到的 `draftId` 加入排版返回的 `preview` 参数，再调用 `wwl_render`。素材工程各次请求均带上 `projectId`。默认验收每个组件区域相对原图有变化。要核对猫头，另向 `audit.regions` 追加 `{"name":"猫头","rect":[805,353,295,195],"expect":"unchanged","pixels":4}`。
4. 若返回 `PROTECTED_CHANGE`，把对应的 `rect` 加入 `avoid`，基于原工程重新排版和复测。由调用端控制重试次数。验收通过后使用 `wwl_export` 独立导出。

通用预览禁用场景脚本。`sampleComponents:true` 需要草稿和画幅，临时模拟时钟、媒体与频谱，返回 `visual.simulatedLayers`。像素变化只能说明区域发生变化，文字可读性、长曲名和实际播放器仍需检查。模拟数据不会写入原生工程。

### 素材目录与分层工程

在仓库根目录可直接使用海边样例。只传 `--project` 时提供九个工具。增加 `--assets` 后开放三个素材工具。下面的命令只使用素材目录启动，后续检查和预览工程时需要 `projectId`。

```sh
node tools/wwl/mcp.mjs --assets wallpaper-design/agent-p4/flat/art --drafts ./art-drafts
```

| 工具 | 参数示例 | 输出 |
| --- | --- | --- |
| `wwl_assets` | `{}` | 素材根目录中的 PNG 与 JSON 候选文件名，以及本机 Vision 环境初筛结果 |
| `wwl_init` | `{"input":"layout.json"}` | 导入 `wwl.art/1` 图层清单或 PNG，返回工程 ID、路径和摘要。单张 PNG 可加 `removeBorder`，容差为 0 到 80 |
| `wwl_decompose` | `{"input":"input.png","mask":"mask.png","title":"海风打了个盹","separate":true}` | 返回工程 ID、分析结果、灰度遮罩 PNG、透明图层和 PSD 文件路径。识别到环境分区时另附动效草稿 ID |

只接受目录内的普通文件名，忽略隐藏文件、子目录和符号链接。输出写入独立工作目录。省略 `mask` 时使用 macOS Vision，可通过 `plate` 提供同尺寸完整背景。`separate` 按连通区域拆分多个前景，默认合并。MCP 默认生成并回读 PSD，传 `psd:false` 可跳过。默认固定镜头，需要背景视差时显式传 `parallax:true`。CLI 的默认行为保持不变。

1. 用返回的 `projectId` 调用 `wwl_inspect`，检查原始分层工程。传入 `wwl_propose` 时将 `projectId` 与 `proposal` 放在同一级，提案继续使用原工程的 `base`。
2. 若拆图自动生成了 `draftId`，可直接将两个 ID 一起传给 `wwl_verify`、`wwl_render` 或 `wwl_export`。通用预览还需 `viewports`。只传 `projectId` 给导出工具会另存原始分层工程。
3. ID 在当前服务进程内有效，创建其他工程不会切换已有 ID。重启后可将返回的 `root` 或已导出的工程目录用作 `--project`。数字摘要不变时也可以重放保存的提案文件。

运行 `npm run verify:wwl:assets` 检查跨平台手工遮罩流程。macOS 上可执行 `node scripts/verify-wwl-assets.mjs --coast` 测试自动分割、PSD、预览与导出。[查看产物](../../wallpaper-design/agent-assets/README.md)。

### 多画幅预览

以下是 `wwl_render` 的参数示例。可直接预览服务启动时指定的打包 Scene，或增加 `draftId` 预览已核对的草稿。预览前后都会检查输入摘要。无需在源码登记自有工程。请使用自有或可信的打包资源，通用预览仍会加载场景材质和着色器。

```json
{
  "viewports": [[1920, 1080], [1920, 1200], [2560, 1080]],
  "fit": "cover",
  "waitMs": 650
}
```

- 每次 1 到 4 个画幅，每边 64 到 4096 像素，总计最多 1200 万像素。通用预览与 `frameIndex` 互斥。客户端若限制消息大小，可按画幅分开调用。
- `fit` 支持铺满裁切 `cover`（默认）、完整显示 `contain` 和拉伸 `stretch`。每个画幅独立挂载，等待 `waitMs` 毫秒再截图，范围 0 到 3000，默认 650。动画相位可能不同。
- `content[0]` 是 JSON，后续为 PNG。对应的 `visual.frames` 记录实际尺寸、挂载时报告的跳过脚本数和最多 20 条警告或错误。场景文案与诊断均应作为数据读取。通用预览关闭 SceneScript、外部网络和本地素材库，静音且不模拟实时音频。未指定 `audit` 时结果为 `unverified`，点击、媒体联动、脚本效果需单独验证。
- 正交画布返回 `framing.windows` 和 `framing.commonRect`。后者按左上角原点给出所有画幅共同可见的左、上、宽、高，单位为设计像素。估算采用居中适配和静态相机缩放，不包含单层动画、主体避让或动态镜头。没有明确正交尺寸时 `framing` 为 null。
- [查看示例数据](../../wallpaper-design/agent-preview/preview.json)。使用 `npm run verify:wwl:preview` 检查动态生成的工程、草稿、三种比例和原有登记样例。需要可用的 Chrome 或 Edge。

### 自动视觉验收

[画幅与动画对照](../../wallpaper-design/agent-audit/index.html) · [实测请求和结果](../../wallpaper-design/agent-audit/checks.json)

启动时将 `--project` 指向 `wallpaper-design/agent-motion/project`，把以下参数传给 `wwl_render`。在素材会话中另传入相应的 `projectId`。只有指定 `viewports` 才能启用 `audit`。不执行工程脚本。

```json
{
  "viewports": [[1280,720],[1280,720],[1280,720],[1280,720]],
  "times": [0,2,3.6,6],
  "audit": {
    "threshold": 5,
    "edges": true,
    "regions": [
      {"name":"猫尾摆动","rect":[1300,720,180,183],"expect":"motion","pixels":500},
      {"name":"猫尾复位","rect":[1300,720,180,183],"expect":"loop","pixels":10},
      {"name":"木廊","rect":[790,730,360,65],"expect":"fixed"}
    ]
  }
}
```

每次最多指定 16 个命名区域。名称必须唯一。`rect` 在原始正交设计画布上按左、上、宽、高填写，原点为左上角。所有区域都先检查是否在画面内。`threshold` 是 0 到 254 之间的整数，任一 RGB 通道差值超过它即计入变化，默认 5。

| expect | 通过条件 | pixels 默认值 |
| --- | --- | --- |
| visible | 指定矩形未被画幅裁切，按整数像素判断 | 不填 |
| fixed | 同画幅后续每帧相对第一帧的变化均不超限 | 最多 0 |
| motion | 同画幅至少一帧相对第一帧有足够变化 | 至少 1 |
| loop | 同画幅末帧相对第一帧的变化不超限 | 最多 0 |
| unchanged | 草稿每帧与原工程同一时刻的差异不超限 | 最多 0 |
| changed | 草稿每帧与原工程同一时刻有足够差异 | 至少 1 |

- 时间检查按分辨率分组，每组至少两个递增时间点。其他检查未给时间时采样第 0 秒。`changed` 和 `unchanged` 需要 `draftId`。对动态或有噪声的场景，应适当提高阈值。
- `edges:true` 在内存中用洋红、绿色两种清屏色分别重新渲染，检查内容区四边各 4 像素内是否有随底色强烈变化的像素。排除完整显示模式下的预期留边与部分覆盖边界。主动保留透明度或特意使用清屏色作为背景时可关闭此项。低透明度、后期调色和随机粒子可能干扰该检查。
- 检查结果在 `structuredContent.visual.audit.results`，帧号从 0 开始。`box` 为检测区，`bounds` 为实际变化的最小外接矩形，均用截图像素。`clipped` 依次表示左、上、右、下超出的像素。发生异常时 MCP 返回 `isError:true`，仍可读取报告和 PNG。无效参数则只有诊断信息。
- 通过只覆盖声明的检查。区域差异可用于定位可疑遮挡、漂移或残影，不能自动判定变化的语义。检查不改写工程、不自动提交。可根据失败坐标修改提案并复用相同检查复测。使用 `npm run verify:wwl:audit` 运行背景缺失、图层修改、画幅和动画正反例。

## 在编辑器审阅

运行 `pnpm dev` 后，在空白编辑器的右栏进入 **Agent**。用“打开工程副本”选取与提案匹配的原工程目录，保留清单、场景包和清单中声明的预览图。这个入口不开启场景脚本，也不绑定原目录。若已在常规编辑流程打开本地打包工程，采纳会沿用当前工程的自动保存设置。

选择“导入提案”，打开草稿目录内的 `proposal.json`。编辑器按文件摘要和当前文档重新计算差异，提案大小上限 1 MiB。只导入提案不会采纳，原始回执和截图也不能替代核验。预览可查看默认值、脚本候选、被保护项及局部选区示意。要核对实际画面，打开命令生成的 `index.html`。放弃只关闭审阅，不删除独立草稿。采纳全部改动只形成一条编辑历史。用工具栏撤销或重做，按原有流程导出。版本不符、锁定图层或审阅中途手动修改会阻止应用旧提案。

运行 `npm run verify:wwl:editor` 可用临时生成的工程和无头浏览器检查审阅、放弃、整批采纳、撤销、重做和冲突提示。

当前由 JSON 文件衔接 MCP 与编辑器，没有进程间实时控制。编辑器按载入时的文件快照和当前文档校验。磁盘上有外部改动时应重新打开源目录，或先用服务核验。

## 给图片层添加局部效果

在提案的 `operations` 中使用以下操作。数字 ID 和原效果数来自 `inspect --scope masks` 的 `imageLayers`，下例适用于《蚀日星轨》的背景层。

```json
{
  "op": "attachMaskedEffect",
  "layerId": 1,
  "expectedEffects": 1,
  "effect": "wave",
  "points": [[0.4,0.84],[0.5,0.84],[0.6,0.84]],
  "radius": 0.13,
  "feather": 0.45,
  "strength": 0.82
}
```

- `points` 是 1 到 48 个圆形笔触中心，按图层左上角为原点的归一化 UV 坐标给出。`radius` 以图层高度为单位，范围 0.005 到 0.5。`feather` 是半径中淡化的比例，范围 0.02 到 1。`strength` 取 0.001 到 1。
- `wind` 用笔触区域的上下边界计算摆动衰减，越靠下位移越小。`cloud` 做缓慢往返漂移。`wave` 对采样坐标做随时间变化的横向扰动。`tint` 还需 `color` 数组，三个 RGB 分量范围均为 0 到 1。只接受模型内有明确尺寸的图片层。保护层、锁定层、命名冲突和原效果数不符均会拒绝写入。
- 每个目标层一次提案可新增一个效果，追加在已有栈末尾。选区编译进新着色器，原生遮罩贴图与已有着色器保留原字节。草稿重新封装 scene.pkg，使用仓库写包器的 PKGV0012 格式。仅添加效果时清单字节保持不变。当前不修改已有遮罩，也不接受任意着色器代码。
- 仅对登记的《蚀日星轨》工程支持单个局部效果的 `eclipse-mask-v1` 验证。`checks` 中使用 `{"kind":"compare","fixture":"eclipse-mask-v1","viewports":[[1280,720],[1280,800]],"inputs":["quiet"]}`。比较原版与两张相隔约 450 毫秒的草稿截图。固定静音、禁用原场景脚本及粒子，保留着色器时间。检查选区变化、动态效果的连续帧变化和保护区差异。以任一 RGB 通道差值大于 3 为变化，外缘留 2 像素误差带。具体阈值见报告，不能据此推断全场景脚本同时运行时的结果。

## 编排桌面组件

在 `inspect` 的 `authoring` 中查看画布和预设。先沿用 `base`，把下列操作按需放进 `operations`。省略 `center` 时，组件以 1920 × 1080 为基准，按场景短边限制等比缩放并居中。传入 `center` 时使用场景像素，原点在左上角，坐标为组件中心。位置必须落在 16∶9、16∶10 居中裁切的共同可见区域内。该检查按预设的字框和图层尺寸估算，不能识别原画主体和已有装饰，需另看渲染结果。

```json
[
  {"op":"addTextLayer","preset":"clock","use24h":true,"seconds":false},
  {"op":"addTextLayer","preset":"date","weekday":true,"locale":"zh-CN"},
  {"op":"addNowPlaying"},
  {"op":"addAlbumArt"},
  {"op":"addSpectrum","bands":32},
  {"op":"addParticleLayer","preset":"dust","budget":108,"rate":12,"lifetime":8},
  {"op":"addParticleLayer","preset":"snow","visible":false},
  {"op":"addPointerTrail","budget":72,"rate":92,"lifetime":0.58}
]
```

| 操作 | 产生的内容 | WE 属性 |
| --- | --- | --- |
| `addTextLayer` | 左上角本地时钟和中文日期，日期与时钟一起创建时服从总开关 | `showclock`、`seconds`、`use24h`、`showdate` |
| `addNowPlaying` | 左下角歌曲、歌手和专辑、播放进度三层，缺媒体时隐藏 | `showmedia` |
| `addAlbumArt` | 左下角 `$mediaThumbnail`，缺图时隐藏，可用 `size:[152,152]` 指定正方形尺寸 | `showart` |
| `addSpectrum` | 右下角左右声道均值的垂直镜像频谱，支持 16、32、64 段，自动声明音频处理 | `showbars` |
| `addParticleLayer` | 全画布暖色光尘或飘雪 | `showdust` 或 `showsnow` |
| `addPointerTrail` | 在绑定指针的控制点发射短寿命光点 | `showtrail` |

- `visible` 控制初始开关。粒子 `rate` 每秒 1 到 240 个，`budget` 每层 1 到 800 个存活粒子，`lifetime` 为 0.1 到 20 秒，拖尾上限 2 秒。没有自动估算原工程子系统开销。
- 层名、资源、属性或组件重复会阻止创建草稿。只写固定模板，不接受自带脚本、外部封面 URL 或任意文件路径。WE 属性在清单中声明，新增层绑定对应键。编辑器会显示新增图层、坐标、属性、粒子上限，以及是否需要开启音频处理。
- `bindAudioResponse` 的 `reuse` 模式只识别现有 `fxreact` 和注册了音频缓冲的脚本候选。它仅检查低频配置与现有默认值一致，不创建新驱动，也不证明任意脚本的实际行为。单独添加频谱无需此项。
- 仅在登记的《蚀日星轨》原工程使用 [完整示例](../../wallpaper-design/agent-p2/desktop/proposal.json) 的 `checks`。原媒体提案的四组检查验证时间、音频、播放状态和独立性。追加粒子检查后，在两个画幅分别验证光尘、飘雪、鼠标移动和全部关闭，共 24 帧。对照时冻结背景，禁用原余烬与日冕响应，按区域比较截图。结果不代表真实系统媒体、字体或官方客户端。自定义排版可省略 `checks` 进行结构检查。
- 预览、草稿与报告位于本机样例目录。使用 `node wallpaper-design/agent-p2/build-preview.mjs` 可在仓库内从已核验的主草稿重新生成离线预览。测试音频和曲目只在预览与对照程序中模拟。

## 自有样例的画面对照

本地有《蚀日星轨》演示素材时，可以完整运行下面的命令。源码仓库忽略本机的场景包。离线测试不依赖这些文件。

```sh
src=wallpaper-design/fx-examples/eclipse/release
proposal=wallpaper-design/agent-review/proposal.json
node tools/wwl/cli.mjs inspect "$src"
node tools/wwl/cli.mjs propose "$src" "$proposal" --out ./eclipse-test
node tools/wwl/cli.mjs verify "$src" "$proposal" --draft ./eclipse-test --frames ./eclipse-frames
```

此处的 `--frames` 示例使用 `eclipse-ring-v1` 和已登记的自有样例清单及包摘要，限辉光、音频响应两项。构建当前源码的内存版播放器，使用仓库的无头浏览器驱动。可通过 `WE_CHROME` 指定 Chrome 或 Edge 路径。没有 GPU 时可设置 `WWL_SOFTWARE=1`。

打开 `eclipse-frames/index.html` 查看原版和草稿。`metrics.json` 记录输入、临时覆盖、文件摘要和各帧日冕亮度。每个画幅重新挂载原版和草稿，分别输入静音及左右各 64 个频段中前 12 个为 0.8 的模拟低频。临时关闭粒子与视差并冻结流速，等待 1.25 秒出帧。以画宽 50%、画高 35.5% 为圆心，半径取画高 14% 到 20%，对 8 位像素按 `0.2126R + 0.7152G + 0.0722B` 求均值。判据为两个画幅下静音均值下降，低频增量为正且提高。此项不检查真实播放器、余烬可见性、官方 WE 或帧率。

退出码 `0` 表示请求的检查通过，`1` 表示错误或验证失败，`2` 表示有跳过的样本或要求的画面验证尚未完成。没有画面对照请求时看 `structure` 判断文件是否正确，`visual.status` 仍为 `unverified`。

### 一键制作流程

从 [项目技能](../../.agents/skills/webwallgl/SKILL.md) 进入工作流。配置 Scene 时有 9 个工具，增加素材目录后共 12 个。MCP 客户端以 stdio 启动 Node，命令参数里的路径请用绝对路径。素材模式的每次后续请求都要传回 projectId。

`wwl_pipeline` 全程只读。省略 layerId 时选择唯一全幅背景。多个候选时根据 SELECT_BACKGROUND 返回的 ids 指定目标。avoid 是左上角画布像素矩形数组，viewports 使用 1 到 4 个画幅，总计至多 1200 万像素。

| 调用参数 | 返回值与用途 |
| --- | --- |
| `{"mode":"analyze","layerId":1}` | 读取背景和保护范围，适用于已完成的深海工程 |
| `{"mode":"recommend","maxPasses":3}` | 查看 choices、rejected 以及每个方案的完整提案。要看画面对照再使用 wwl_recommend 的 render 选项 |
| `{"mode":"finalize","audio":true,"components":["clock","date"]}` | 对首个可用特效方案和排版一起试算，返回 recommended.proposal、实际新增属性名和计划文件摘要 |

默认启用音频响应，添加时钟和日期。组件可选 clock、date、cover、nowPlaying 和 spectrum，传空数组仅添加特效。角色绑定、模型切换和交互需按源工程单独设计。需要手动调整时保留提案的 base 与保护区。

在已连接的 MCP 客户端中按下列顺序调用。以下示例使用固定源工程，call 表示先检查 isError，再返回 structuredContent 的客户端函数。

```js
const plan = await call("wwl_pipeline", { mode: "finalize" });
const { draftId } = await call("wwl_propose", { proposal: plan.recommended.proposal });
const report = await call("wwl_verify", { draftId });
if (report.structure !== "pass") throw new Error("草稿结构未通过");
const { preview } = plan.stages.find(s => s.id === "qa");
const frames = await call("wwl_render", { draftId, ...preview });
```

检查返回的 PNG、裁切和审计结果。通用渲染禁用脚本，模型切换、眨眼和点击需单独验证。验收后调用 `wwl_export({draftId})`，核对输出文件摘要。QA 和导出在计划中始终为 pending。重做已有工程时先分析，再决定是否调整已有属性，避免重复创建组件。

### 验证命令

- `pnpm check:wallpaper` 使用临时工程检查 CLI、MCP stdio 和素材入口，无需工坊库。
- `pnpm check:wallpaper:render` 加跑预览、编辑器、特效、排版、推荐、动效、审计和深海成品。需要本地 wallpaper-design 样例及 Chromium 内核浏览器。可通过 WE_CHROME 指定路径。
- `pnpm create:agent:finale` 从 source/p4 重建双木偶工程及预览，会覆盖该样例的生成文件。仅验收已有成品时运行 `pnpm verify:agent:finale`。详见[深海蓝侍说明](../../wallpaper-design/agent-finale/README.md)。
- `pnpm check:corpus` 输出 WE_LIBRARY 下的包数量和部分指定样本缺口。退出码 2 表示样本不足。它只检查文件存在性。全仓语义、覆盖率和精确计数由 `pnpm check` 验证。散装工程可通过 WE_DEFAULTPROJECTS 指定。

### GitHub 拆层模块对照与手套复测

在仓库根目录运行下列命令。使用已有的四批 V5 测试输出。外部代码和依赖放在忽略目录中，不进入工具运行环境。研究脚本核对三个源文件的 SHA-256，只加载指定函数。复现时需保留上游原始换行。

```sh
R=local-assets/wwl-research
mkdir -p "$R"
git clone https://github.com/shitagaki-lab/see-through.git "$R/see-through"
git -C "$R/see-through" checkout --detach fc4440db7c076518e313f378e28b1504e9886a95
git clone https://github.com/mattyamonaca/layerdivider.git "$R/layerdivider"
git -C "$R/layerdivider" checkout --detach eed98a4653f96c138d33251bf45cf5bb1c1c67ed
uv venv --python 3.12 "$R/env"
uv pip install --python "$R/env/bin/python" numpy==2.6.0 scipy==1.18.1 pandas==2.3.3 opencv-python-headless==5.1.0.95 scikit-image==0.26.0 scikit-learn==1.10.0
OMP_NUM_THREADS=1 OPENBLAS_NUM_THREADS=1 PYTHONHASHSEED=0 "$R/env/bin/python" scripts/lib/wwl-upstream-study.py
```

打开 docs/auto-parts-upstream/index.html。LayerDivider 只测颜色分组，See-through 只测左右拆分。输入分别为缩小的 RGB 图和 V5 可见遮罩。左右拆分不使用深度排序，传入常量深度图以满足接口。这组预实验未运行上游的 CUDA 生成流程。下文另列 Metal 移植的生成和深度实测。另查阅了 ComfyUI-See-through 和 LayerDiffuse，未做推理。测试工程和模型没有上传。

第六版手套实验从局部指节估计 Lab 颜色分布，按投影合并重叠路径，沿相近颜色区域的横截面调整侧向指节。没有引入第三方运行依赖。automatic.hands 的 digitMethod 为 palette、grip 或 ink，表示局部颜色、握持或线稿路径。亚丝娜已经参与本轮调优。四段可见区域为人工粗标，不能据此确认指名、遮挡区形状或泛化能力。复测用 --nested 输出到新目录，再用 scripts/compare-wwl-auto.mjs 与 docs/auto-parts-nested-v5 比较。

### See-through 语义拆层实验

这是独立的 Apple Silicon 推理路径。输入一张不透明人物 PNG。工具先用图边或 Vision 生成轮廓，再分进程运行 LayerDiff 3D 的躯干与头部两组推理和 Marigold 深度预测。在 MPS 上，大型线性层按输出通道以 INT8 保存，计算时逐层还原为 BF16，其他权重为 BF16。此配置与上游默认数值精度不同。暂用 384 像素方图，固定种子 42，分别去噪 10 和 4 步。默认的 --auto-parts 仍负责精细指段、细发和握持物。两种模型互斥，保持固定镜头，均不自动创建绑定。

先准备原有自动拆分环境和独立的 PyTorch 环境。安装需要 git、uv、Python 3 和 curl，模型约 13.4 GB，另需预留环境与缓存空间。安装器核对上游 commit 及权重 SHA-256。实验复用 local-assets/wwl-research/see-through，已有其他版本时会停止，避免覆盖本地修改。推理只加载本地权重，作品不上传。

```sh
pnpm setup:wwl:auto
pnpm setup:wwl:see-through
python3 scripts/setup-wwl-see-through.py --check
node tools/wwl/cli.mjs decompose portrait.png --see-through --psd --out portrait-semantic
```

Agent 可向 wwl_decompose 传入 {"input":"portrait.png","seeThrough":true,"psd":true}。首次加载和 Metal 编译耗时较长。上游 [代码](https://github.com/shitagaki-lab/see-through/tree/fc4440db7c076518e313f378e28b1504e9886a95)、[分层模型](https://huggingface.co/layerdifforg/seethroughv0.0.2_layerdiff3d) 和 [深度模型](https://huggingface.co/layerdifforg/seethroughv0.0.1_marigold) 各有许可和注意事项，安装时保留 LICENSE 和 NOTICE。此处只接入推理，未复制上游源代码或打包权重。

- 先检查 art/see-through 下的方形透明图层及对应的 _depth.png。最多 23 个最终语义类别。中间的 head.png 供头部推理使用，不额外叠加。深度中位数越小越靠前，面部、五官和前后发另有顺序约束。
- prealignment.png 展示映射到原画尺寸、按推测顺序合成的图。analysis.json 的 automatic.rawForegroundMAE 衡量此时与原图的前景色差。可见区用颜色和透明度归属回填原始 RGB。automatic.uncovered 记录借用最近有效归属的像素数。低覆盖超过前景 40% 时停止。
- 自动导出的 Scene 与 PSD 使用对齐后的可见区和被前层遮挡的生成像素。交叠区的深度和隐藏纹理仍需复核。没有可见像素的层只保留在原始输出中。gap 白色区域为生成区。复合最大误差为零也不能证明还原了真实遮挡。
- 对照实验只把输入 PNG 交给拆分流程，完成后才拷贝基线参考分层进行评分。参数依次为已有基线目录、全新目录、工程 ID，可指定多组。不同分层粒度会影响一对一 IoU。

```sh
local-assets/wwl-auto/venv/bin/python scripts/lib/test_wwl_see_through.py
local-assets/wwl-research/st-env/bin/python -I scripts/lib/test_wwl_metal.py
pnpm verify:wwl:see-through docs/auto-parts-release-v5 docs/auto-parts-see-through-rerun 3195212886 2583870234
```

首次 Metal 对照结果保存在 docs/auto-parts-see-through/comparison.html。两组共 24 个可见原层，V5 与 See-through 的加权 IoU 分别为 66.9% 和 44.9%，遮挡召回为 31.5% 和 12.8%，补绘精确率为 45.5% 和 6.8%。握剑和弯指两组局部标注中，V5 各有 4/5 达到 IoU 0.5，See-through 均为 0/5。该实验仅覆盖上述两个工程和 384 像素的量化配置，保留原流程作为默认选项。

### 混合精拆 P0

安装上文两套环境后，使用一张不透明 RGB 原画。CLI 的 --hybrid 和 Agent 的 hybrid=true 均为独立选项，与 --auto-parts、--see-through 或手工遮罩互斥。使用固定镜头。不会自动创建绑定。

```sh
node tools/wwl/cli.mjs decompose portrait.png --hybrid --psd --out portrait-hybrid
pnpm verify:wwl:see-through --hybrid docs/auto-parts-release-v5 docs/hybrid-main 3195212886 2583870234
pnpm verify:wwl:see-through --hybrid docs/auto-parts-release-v5 docs/hybrid-validation 3655429099 3243449890
local-assets/wwl-auto/venv/bin/python scripts/lib/test_wwl_hybrid.py
```

Agent 调用示例为 `wwl_decompose({"input":"portrait.png","hybrid":true,"psd":true})`。首次 Metal 推理耗时数分钟，建议为客户端预留足够的调用时间。模型、分辨率和量化参数与上面的 See-through 实验一致。对照脚本也支持在 --hybrid 后传 --cache DIR，读取本机预计算的 DIR/工程ID/source.png 和同级 source/ 下的模型输出。只在前景 PNG 字节一致时复用，缓存须来自同一模型配置。CLI 和 MCP 不接受缓存路径。

- 保留 SAM、二次元解析和手部关节。前发语义支持的独立区域、细连接两侧的长条候选可以拆为子层，受 32 层上限约束。只在前后发证据互斥时调整相接边界。握持物、握持指段及手套保留原有归属。非握持手指可以从手掌找回与关节路径连通的指甲和弯曲指根。
- 生成颜色只参与隐藏区。按原层可见颜色、生成透明度和深度筛选，混色权重上限为 40%。后发被前发覆盖时保留几何桥接。垂直稀疏长发允许在遮挡区沿相近色调延伸，白发阴影单独核对色度。仍需检查交叉发束及抬手后露出的区域。
- 对照 analysis.json 的 automatic.fusion 与 parts[].fusion。splitLocks 为新增发束数，hairPixels、digitPixels 为重新归属的像素数。rejected、extended、generated 分别记录过滤、延伸、混色后数值发生变化的像素，按层累加。quality 是启发式匹配分数。art/see-through 保存原始生成候选，最终分层以 art/layout.json、PSD 和 Scene 为准。
- 打开输出目录的 comparison.html 对照原层、细发归属、指段和深层补绘。细发指标按原始发层可见区做形态学开运算，统计被移除区域在匹配层上的命中情况，包含轮廓碎片。指段沿用 RGB 人工粗标，不能据此推断隐藏指节的真实形状。

本机对照报告位于 docs/auto-parts-hybrid-fine/comparison.html 和 docs/auto-parts-hybrid-fine-validation/comparison.html。四张输入重跑原精拆均与 V5 的评分一致。芙莉莲、雷电将军参与调优，细发区域命中 32.7% → 45.5%，深层发束召回 36.8% → 41.0%，误补 23,803 → 20,472 像素。握剑保持 4/5，弯指 4/5 → 5/5。新增两层发束的可见 IoU 分别约 0.41 和 0.48。另用洛天依和流萤复测，细发和指段未见明显改善，深层误补 16,870 → 16,657 像素，命中区 MAE 22.95 → 23.09。洛天依原静态合成有袖口错位。这两张在开发过程中也看过首轮结果，不能替代独立盲测。保留原有精拆作为默认选择。

### 混合精拆的握持和交叉发束复测

沿用 --hybrid。握持区在既有关节周围放大三倍做颜色和连通性分析，再按原分辨率像素的覆盖比例归属。不会增加原图细节或更换关键点模型。仅当已有握持轴、手掌和多个指段均可用时，检查横跨握持物的独立条带。automatic.hands 中的 contactLayerId 指向候选层，应位于 objectLayerId 前方、掌层后方。它没有确定的指名。cropScale 和 tipPixels 记录放大倍率和指尖调整量。

交叉发束沿水平、垂直及两个对角方向追踪。检查两端内部颜色和遮挡连续性，新增连接还需要语义覆盖及深度支持。parts[].fillConfidence.traced 包含已有补绘区，bridged 只计新增区域。颜色延拓和生成预测一致且局部平坦时，可替代漂移的 LaMa 估计，计入 parts[].fusion.fallback。高置信度同色调预测仍按最多 40% 混色。握持物按轴向纹理延伸。

```sh
pnpm verify:wwl:see-through --hybrid docs/auto-parts-hybrid-fine docs/contact-main 2583870234 3195212886
pnpm verify:wwl:see-through --hybrid docs/auto-parts-hybrid-fine-validation docs/contact-validation 3655429099 3243449890
```

对照页中手指按人工标注的可见区域做一对一匹配，IoU 达到 0.5 计一次命中。剑身遮挡按原始工程 Sword 与前景手臂的遮挡交集计数。已参与改进筛选的工程仅用于回归，不能代替盲测。

### 发束方向场与实例实验

执行 pnpm setup:wwl:auto 更新 scikit-image，按上文安装 See-through。仅在 --hybrid 下加 --hair-instances 激活。MCP 使用 wwl_decompose 的 hybrid=true 和 hairInstances=true。保持原有混合路径作为对照。

```sh
node tools/wwl/cli.mjs decompose portrait.png --hybrid --hair-instances --psd --out portrait-flow
local-assets/wwl-auto/venv/bin/python scripts/lib/test_wwl_hair.py
```

局部结构张量提供无正负之分的切线方向。训练得到的逻辑回归估计两点同属一个图层的可能性，沿法向建立分水岭边界，再由细化骨架检查分支。对隔着前发的同层端点，以切向、外观和遮挡连续性筛选三次 Hermite 曲线。新增子层仍受 32 层限制。查看 art/see-through/orientation.png 的方向及一致性、flow.png 的骨架与跨层曲线。automatic.fusion.hairFlow 记录拆层数、匹配曲线数和延伸像素。自动拆分不能确保物理发束与作者的控制层一一对应。

训练只读历史 reference/layout.json、part-*.png 和 input.png。按从后到前的索引选择毛发，见 scripts/lib/wwl-hair-train.py。使用 3396722575、3463520581、2816220722、1637712891 四个工程，生成 36 层和 48,930 对平衡样本。NPZ 保存 RGB、可见归属、按位压缩的完整实例掩码及图层编号。输出仅在本机保留。仓库中 hair-affinity.json 是数值参数，训练脚本不会覆盖在用模型。以下命令要求目标目录尚未创建。

```sh
PY=local-assets/wwl-auto/venv/bin/python
"$PY" scripts/lib/wwl-hair-train.py /tmp/wwl-hair-retrain
cmp /tmp/wwl-hair-retrain/affinity.json tools/wwl/hair-affinity.json
CACHE=local-assets/wwl-auto/hair-cache
pnpm verify:wwl:see-through --hybrid --hair-instances --cache "$CACHE" docs/auto-parts-hybrid-contact docs/flow-main 2583870234 3195212886
pnpm verify:wwl:see-through --hybrid --hair-instances --cache "$CACHE" docs/auto-parts-hybrid-contact-validation docs/flow-extra 3655429099 3243449890
node scripts/verify-wwl-auto.mjs "$WALLPAPER_DIR" /tmp/wwl-flow-inputs --hair-blind --compose-only
node scripts/verify-wwl-hair-blind.mjs /tmp/wwl-flow-inputs "$CACHE" docs/flow-holdout
node scripts/summary-wwl-hair.mjs docs/flow-main docs/flow-extra docs/flow-holdout/flow docs/flow-results.html
```

盲测脚本依赖本机 local-assets/wwl-auto/hair-data 的训练清单和参数、原回归组输入及上文的六组同配置语义缓存。首次盲测按图层名称和共同变换选择两个工程，未依照分层结果选样。每版只收到 RGB 和相同语义缓存，四次预测完成后再评分。首次运行生成报告时缺少两个新工程名称，已补齐标题并逐字节核对补修前后的四份 score.json 一致。冻结版评分脚本保存在 docs/auto-parts-flow-blind/frozen-score.py。再次运行属于回归，下一轮盲测应另选工程。

查看 docs/auto-parts-flow-summary.html。四个回归工程中同色异束分开率从 35.54% 增至 46.78%，同束连续率从 97.00% 降至 96.37%。两个盲测工程的同色异束分开率保持 3.55%，深层误补由 8,885 增至 9,167 像素。此实验保留为显式选项。配对指标使用固定随机种子在可见发层上采样，横纵位移均不超过 30 像素，距离至少 6 像素，RGB 各通道差均不超过 18。与按部件一对一匹配的 IoU 分开阅读。

### 多任务发束实例网络（实验）

下一轮的实施顺序、数据规范与验收条件见[发束实例分割与遮挡补绘计划](HAIR-INSTANCE-PLAN.md)。

完成上文的 `pnpm setup:wwl:auto` 和 `pnpm setup:wwl:see-through` 后，使用本机训练好的 local-assets/wwl-auto/hair-net/model.safetensors。模型、裁块和工程分层不随源码分发。

```sh
node tools/wwl/cli.mjs decompose portrait.png --hybrid --hair-net --psd --out portrait-net
```

MCP 的 wwl_decompose 使用 hybrid=true、hairNet=true，与 hairInstances 互斥。后者作为方向场基线。网络从单张 RGB 提取局部对比度，U-Net 联合输出可见发区、下方有被挡发层的概率、双角方向向量、发根、发梢、实例边界及横纵两个方向的异实例概率。工程图层提供可见归属和遮挡监督。骨架局部主轴和端点粗细提供弱标签，方向不分正反，端点可能颠倒。遮挡头不指定被遮发束身份或完整前后顺序。

方向场算法先拆分，网络再在语义支持的区域内用分水岭选候选。对同一未拆主层最多新增一个子层，保留小层。新切口两侧仅允许窄幅补绘，旧层依据遮挡概率调整范围。生成式补绘沿用混合流程。检查 art/see-through/strand_*.png 和 analysis.json 中的 automatic.fusion.hairFlow.net。

复现实验需保留 docs/auto-parts-{nested-v6,validation-v5,new-v5} 的 input.png 和 reference，训练工程及图层索引见 scripts/lib/wwl-hair-train.py 与 wwl-net-data.py。请使用新输出目录或先备份本地训练数据和权重。提取脚本要求 hair-extra 不存在。

```sh
PY=local-assets/wwl-auto/venv/bin/python
CACHE=local-assets/wwl-auto/hair-cache
node scripts/extract-wwl-hair.mjs "$WALLPAPER_DIR" local-assets/wwl-auto/hair-extra
"$PY" scripts/lib/wwl-net-data.py local-assets/wwl-auto/hair-net
local-assets/wwl-research/st-env/bin/python -I tools/wwl/strand-net.py train 1200

pnpm verify:wwl:see-through --hybrid --hair-net --cache "$CACHE" docs/auto-parts-flow-test docs/net-final-m 2583870234 3195212886
pnpm verify:wwl:see-through --hybrid --hair-net --cache "$CACHE" docs/auto-parts-flow-test-validation docs/net-final-v 3655429099 3243449890
pnpm verify:wwl:see-through --hybrid --hair-net --cache "$CACHE" docs/auto-parts-flow-blind/flow docs/net-final-b 2828926240 2704773569
node scripts/verify-wwl-auto.mjs "$WALLPAPER_DIR" /tmp/wwl-net-inputs --net-blind --compose-only
node scripts/verify-wwl-net-blind.mjs /tmp/wwl-net-inputs "$CACHE" docs/net-blind
"$PY" scripts/lib/wwl-net-score.py docs/net-final-{m,v,b} docs/net-blind/net
node scripts/summary-wwl-hair.mjs docs/net-final-m docs/net-final-v docs/net-blind/net docs/net-summary.html docs/net-final-b
```

首次盲测使用星野与初音未来《胧月》，缓存应仅从相应 input.png 生成。冻结清单校验工程 ID、输入摘要、模型、代码与语义缓存，预测全部完成后才复制原分层评分。再次使用这两个工程属于回归。六工程回归还需保留 docs/auto-parts-release-v5 和上轮方向场结果。

本轮结果见 [八工程评测](../../docs/net-summary.html)。11 个训练工程共 44 个发层，204 个原图裁块与 540 个重组裁块，训练 1,200 步。六工程回归新增三层，同色异束分开率 23.19% → 26.33%，新增命中全部来自初音未来。同束连续率 96.82% → 95.64%。深层误补减少 2,477 像素，但芙莉莲交叉区损失 7,043 个正确补绘像素。两个盲测工程均未触发新增分层或补绘调整，不能确认泛化收益。盲测中边界像素 F1 仅 3.88%，发根没有超过 0.5 阈值的预测峰值。下一轮优先补充手工核对的根梢、真实交叉边界以及前后层配对标注，分别评估候选生成、筛选和补绘阶段。
