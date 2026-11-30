# 自动接入项目并验证游戏目标

`cocos playtest` 读取现有 Cocos 项目，使用 CLI 的 AssetDB、脚本和 Web 构建链生成测试包，自动连接运行中的同一个 `cc` 模块，再用真实浏览器输入验证固定目标。普通接入不需要为每个游戏编写 Camera、节点目标、采样区域或 `readState` 映射。

先用 `--inspect` 发现运行数据，再根据需求编写目标。检查运行数据的结果是 `observed`；只有固定任务目标全部满足，结果才是 `passed`。当前实现面向本地 Web；它不把工程能构建、探针能读取或一次运行观察，当作完整游戏已经验收。

## 玩家效果验收与引擎操作查询

`--effect` 接收独立的 `game-effect` v1 目标。目标使用项目语义 ID（省略 `target:` 前缀）、玩家动作与预期，Cocos 适配层负责选定观测字段。两种实现只要提供一致的稳定目标和实际效果，就能复用同一份 JSON。

```json
{
  "schemaVersion": 1,
  "kind": "game-effect",
  "viewport": { "width": 960, "height": 640 },
  "steps": [
    {
      "id": "open-settlement",
      "actions": [{ "click": "settlement.open" }],
      "expect": [
        { "type": "activation", "target": "settlement.open", "occurred": true },
        { "type": "viewportInset", "target": "settlement.confirm", "edge": "bottom", "minPx": 16 },
        { "type": "screenColor", "point": { "x": 674, "y": 167 }, "rgba": [41, 113, 137, 255] }
      ]
    }
  ]
}
```

`click` 解析已标记的目标，`tap` 在 CSS 视口坐标发出真实输入。`activation` 检查已标记 Cocos Button 的事件，用可信画布输入回执限定步骤。断言未触发时至少观察 200 ms。`text` 读取指定目标当前文字。

`viewportInset` 比较目标投影边界与浏览器视口指定边缘的间距，单位为 CSS 像素。`edge` 可选 `top`、`right`、`bottom` 或 `left`，`minPx` 是要求的最小间距。报告中的实际间距为负时，表示目标边界越过了该边缘。其他边缘可独立检查，实际 Mask 裁剪和渲染遮挡需要对应的证据。投影边界不可用时，结果为 `insufficient-evidence`。

`screenColor` 读取指定 CSS 点在实际 WebGL2 framebuffer 最终合成后的 RGBA，支持逐通道 `tolerance`。每步最多四个取色点。其他渲染平台需要对应的取证适配器。

```sh
cocos playtest --project /absolute/path/MyGame \
  --effect /absolute/path/settlement.effect.json --output /absolute/path/evidence
```

每轮的 `effect-report.json` 保存 `passed`、`failed` 或 `insufficient-evidence`，以及语义断言、实际值和原始检查位置。CLI 锁定效果目标和生成的低层回放目标。证据不足且无已知效果冲突时，流程停止并保留原因。使用 `--iterate --mailbox ... --repair-context focused` 时，修复 Agent 收到失败摘要、相关工件的路径和摘要，以及可编辑文件摘要。它可据此读取相关源码。`iteration.json` 记录请求字节、同一轮完整请求字节和构建、回放、修复分段耗时。模型 Token 需由模型端独立记录。

开发实现可以单独查询已有 Cocos CLI 编辑器 MCP 操作，例如 `cocos playtest-capabilities --query 弹窗`。提供 `--tools-file` 指向目标服务的 `tools/list` 回执，可按实际服务供给筛选并返回工具参数 Schema。查询还可按名称、标题或描述发现服务新公布的工具。执行使用所选 MCP 服务，再由效果回放判断结果是否达到要求。

## 区域像素、RHI 与白盒准备

效果步骤可加 `setup: { "scenario": "settlement.ready" }` 和 `captureRhi: true`，并使用如下断言。

```json
{
  "type": "screenRegionColor",
  "region": { "x": 457, "y": 211, "width": 58, "height": 29 },
  "rgba": [238, 244, 255, 255],
  "tolerance": 8,
  "minCoverage": 0.12
}
```

- **区域像素。** 矩形位于浏览器视口 CSS 坐标系。探针读回实际 WebGL2 默认帧缓冲中像素中心落在矩形内的所有像素。四通道各自满足容差的像素数除以总像素数得到 `coverage`。每步最多四个区域，合计最多 65,536 个实际 framebuffer 像素。区域越界、后端不支持或读回无法验证时为 `insufficient-evidence`。效果报告记录覆盖率、命中数和总数；原始报告的 `steps[].screenRegions` 还包含 CSS 和 framebuffer 矩形。
- **同帧 RHI。** `captureRhi: true` 在该步骤观测帧捕获有界 WebGL2 clear、draw、blit 和绘制目标变更。按序记录实际绘制目标、Program、VAO、部分绑定及混合、深度、Stencil 状态。效果报告要求捕获完整且对应同一帧与场景，原始命令在 `steps[].rhiTrace`。目标段是观测到的 framebuffer 分段。资源 ID 仅在单次捕获有效；逐节点 draw 归因、GPU 执行计时和跨后端指令回放需要独立证据。
- **白盒准备。** 在测试探针中通过 `registerScenario(id, callback)` 注册同步、具名的场景准备函数。例如把计分清零、关闭旧弹窗并恢复初始位置。自动 Web 测试包安装探针后会发送 `cocos-playtest-ready`，测试初始化脚本可在该事件中调用 `globalThis.__cocosPlaytest.registerScenario`。显式构建可用 `installCocosPlaytest` 返回的句柄直接注册。步骤收到准备回执后重新采集输入基线，再发真实浏览器输入。未注册、失败或非同步准备会停止该验收，效果报告标记证据不足。当前由项目定义怎样复位或恢复检查点。

`--plan-effect` 的独立 `must` 条目也可要求同一步保留指定的 `setup` 和 `captureRhi`。修复 Agent 沿用同一目标，并可按需读取失败帧的原始报告。自定义 Web 构建把 `region-evidence.mjs`、`rhi-trace.mjs` 与探针模块放在同一目录。

## 用自然语言启动完整流程

### 从需求生成玩家效果契约

已有可运行项目时，`--plan-effect` 让规划 Agent 根据开发者原文和独立的必验清单生成 `game-effect` v1 目标。CLI 核对每个需求 ID 和对应的必验断言，包括清单指定的动作、坐标、预期值与容差。随后锁定 `effect.generated.json` 和编译出的回放目标，修复轮次沿用同一份验收标准。

```sh
cocos playtest --project /absolute/path/MyGame \
  --request-file /absolute/path/request.txt --plan-effect \
  --requirements-file /absolute/path/effect-requirements.json \
  --viewport 960x640 --mailbox /absolute/path/private-mailbox \
  --output /absolute/path/evidence/effect-intent-001
```

效果模式的清单使用 `must` 声明必须保留的语义断言。每个条目可以用 `actions` 锁定执行断言的同一步动作。此处要求结算层打开后，原背景按钮位置收到一次真实点击，按钮保持未激活且分数文字为零。

```json
{
  "schemaVersion": 1,
  "requirements": [
    {
      "id": "settlement.blocks-background",
      "text": "结算页打开时，在背景按钮的位置点击，按钮不得激活，分数保持为零。",
      "must": [
        {
          "actions": [{ "tap": { "x": 335, "y": 252 } }],
          "expect": { "type": "activation", "target": "settlement.background", "occurred": false }
        },
        {
          "actions": [{ "tap": { "x": 335, "y": 252 } }],
          "expect": { "type": "text", "target": "settlement.score", "equals": "Score: 0" }
        }
      ]
    }
  ]
}
```

规划请求只附精简后的运行观察、源码摘要和可按需读取的检查报告。Agent 返回 `{requestId,effect,coverage:[{requirementId,steps}]}`。`coverage.locked.json` 记录每条必验断言命中的步骤和断言序号，最终 `intent-report.json` 中的 `requirementResults` 记录各要求的实际验收状态。当前支持 `activation`、`text`、`viewportInset` 和 `screenColor`。遇到无法可靠表达或观测的要求，Agent 可返回 `{requestId,blockers:[{requirementId,reason}]}`，流程在规划阶段停止。

已经生成的契约可直接通过 `--effect <输出目录>/effect.generated.json` 用于后续回放。`--resume` 核对原任务、清单、效果、回放目标与项目源码版本，从同一个验收标准继续。`planMetrics` 记录规划请求的字节数和等待时间，效能对照仍由模型与运行端分别测量。

### 从需求生成低层回放目标

已经连接规划/修复 Agent 时，可直接提交任务；工具先观察真实项目，再让 Agent 生成固定验收目标，最后进入原来的构建、输入、反馈和修复循环：

```sh
cocos playtest --project /absolute/path/MyGame \
  --engine /absolute/path/cocos-engine \
  --request "添加得分显示，重开后清零，并验证键盘和触摸操作。" \
  --viewport 960x960 --seed 123 --max-rounds 8 \
  --mailbox /absolute/path/private-mailbox \
  --output /absolute/path/evidence/intent-001
```

mailbox 目录需预先存在，并由独立 Agent 接收请求。若显式配置包含受信任的 `repair` 进程，也可由它承担规划和后续修复。工具不内置模型或按任务预设的补丁。

较长任务可使用 `--request-file /absolute/path/request.txt` 读取 UTF-8 文本，保留换行和空格；它与 `--request` 互斥。自然语言模式与手写 `--goal`、单独 `--inspect` 分开使用。流程如下：

1. 保存原始任务文本的 UTF-8 字节和摘要，在 `inspection/` 自动构建、观察项目；这一步成功仅为 `observed`。
2. 发送 `plan-request.json`，包含原始任务、真实运行观察、可编辑源码及摘要、可用目标协议。规划响应只允许目标和需求覆盖关系，不允许此时修改源码。
3. 校验非空断言、覆盖条目引用的步骤、视口以及调用者指定的种子。确认源码仍与检查版本一致，再锁定 `goal.generated.json` 和 `coverage.locked.json`。
4. 在 `acceptance/` 使用同一份构建/编辑契约执行正常的迭代验收。后续 Agent 修复不能修改任务、目标或覆盖文件；只有固定目标全部满足，才返回 `passed`。

规划 Agent 回应的格式为：

```json
{
  "requestId": "本轮 plan-request.json 中的 requestId",
  "goal": { "schemaVersion": 1, "viewport": { "width": 960, "height": 960 }, "seed": 123,
    "steps": [{ "id": "score-reset", "expect": [{ "path": "/某个实际可观察字段", "equals": 0 }] }] },
  "coverage": [{ "requirement": "得分在重开后清零", "steps": ["score-reset"] }]
}
```

此处路径只是格式占位，Agent 必须依据真实观察和需求编写具体目标。覆盖关系记录 Agent 如何将需求落实到步骤，不是独立的语义完备性证明；仅检查探针可读或 `schemaVersion` 正确不能代替业务目标。

自动规划进程使用与修复相同的环境变量，`COCOS_PLAYTEST_ROUND` 为 `plan`。请求 `kind` 为 `plan`，响应写入 `plan-response.json`。原始请求、响应、任务文本、目标、覆盖与摘要保存在根输出目录，阶段结论见 `intent-report.json`。

### 逐条锁定需求

自然语言模式可加 `--requirements-file /absolute/path/requirements.json`。独立提供的清单决定哪些需求和能力必须进入验收计划。

```json
{
  "schemaVersion": 1,
  "requirements": [
    {
      "id": "score.reset",
      "text": "重开后，游戏分数和计分文字都回到零。",
      "capabilities": ["cocos.gameplay@1", "cocos.scene@1"]
    }
  ]
}
```

使用清单时，Agent 返回 `coverage` 条目如 `{ "requirementId": "score.reset", "steps": ["reset-score"] }`。每个 ID 必须恰好出现一次；每个指定能力都必须在对应步骤中有断言。工具保留清单原始字节、摘要和覆盖映射，恢复任务时继续使用这份清单。清单保证必验项进入计划，期望值是否充分表达需求仍由需求和断言本身决定。

## 先观察一个普通项目

需要 Node.js 22+、Chrome/Chromium，以及与当前 CLI 构建链兼容的 Cocos 引擎和项目依赖。可用 `CHROME_PATH` 指定浏览器可执行文件。源码工作区可用 `node --import tsx src/cli.ts playtest ...` 调用开发版；安装包需按仓库流程构建，源码验证不等同于已发布新版本。

```sh
cocos playtest --project /absolute/path/MyGame \
  --engine /absolute/path/cocos-engine \
  --inspect --viewport 720x720 --seed 42 \
  --output /absolute/path/evidence/inspect-001
```

`--output` 必须是尚未存在的目录。`--inspect` 不与 `--goal` 或 `--iterate` 合用；省略 `--viewport` 时使用 1280×720。`--seed` 是可选的检查用随机种子；自然语言模式将它约束到生成目标，手写目标验收时种子必须写进锁定的目标文件。

未传入 `--engine` 时，工具选择当前 CLI 下的 `packages/engine`。项目 `package.json` 中的 Creator 版本会记录在计划中，但不会替调用者安装或证明该版本的兼容性；这不是把任意 Creator 2.x 或其他格式项目自动转换为当前引擎。

入口场景按以下顺序选择：

1. `--scene assets/path/main.scene`、对应 `db://` URL 或 UUID。
2. 项目设置中能匹配到的 `startScene` / `launchScene`。
3. 排序后的第一个 `.scene`；存在多个场景时在计划中提示，可用 `--scene` 明确指定。

检查后读取输出中的 `round-1/report.json`，重点看 `lastObservation`。`--inspect` 保留完整观察，用于发现实际节点、组件 ID、字段及可用的渲染证据。期望行为仍应来自需求和游戏规则。

## 自动构建和探针如何接入

自动模式会生成 `project.plan.json` 和 `project.config.json`，记录入口场景、引擎路径、视口、输入清单和可编辑文件。随后使用项目与引擎内部资源的导入镜像运行实际的 AssetDB、脚本和 Web 构建，不要求开发者手写一个替代场景或另一个业务入口。

导入器可修改的项目文件及内部资产元数据位于测试工作区镜像中；引擎编译缓存仍写入所选引擎的 `bin`。Web 输出位于项目 `temp/playtest-auto/.../web`。构建产物附带 `playtest.build.json`，记录源码 `buildId`、引擎指纹、入口和构建来源。

测试包自动加载开发期探针；引导脚本优先连接已运行的引擎命名空间，或通过页面的 `System.import('cc')` / import map 获取同一个模块，等待场景就绪后安装。无需修改游戏脚本来导出得分、按钮或棋盘接口。

在 CLI 源码模式中，构建宿主使用 TypeScript Program 发射模块以处理跨文件 `const enum`，相关诊断也记录在构建来源中。宿主能运行不证明整个仓库类型检查通过，也不证明发布包已经验证。

引擎、SDK、资源导入器或脚本依赖不兼容时，该次构建停止并保留日志。工具不会用占位资源、临时脚本或伪造运行结果继续通过验收。启动浏览器以前的失败没有游戏运行证据；参见后面的构建诊断与修复规则。

## 自动观察哪些数据

每次 `globalThis.__cocosPlaytest.observe()` 等待一个新的完整渲染帧，返回纯 JSON。报告保留 `schemaVersion`、`runId`、`frame`、`build`、`scene`、`gameplay`、`interaction`、`events`、`render` 和 `coverage`。运行实例、源码版本或帧连续性不满足时，不接受陈旧数据。

验收回放根据断言及其跨步骤引用选择要采集的证据。文本、布局和输入断言通常只需结构化证据，可以跳过自动取色和 UI 批次追踪。按目标读取时可跳过全树属性采集，保留用于确认目标 ID 唯一的扫描、帧身份和输入日志。仍可在同一步显式请求屏幕取色点或绘制追踪。跨步骤引用需要的字段会在被引用的步骤采集。

新探针通过 `observeSelected()` 提供按需采集。`coverage.capture` 记录采集选择、各阶段耗时以及常规和显式取色点的实际读回次数。绘制追踪的读回次数记录在 `render.pixelTrace.readbacks`。主动跳过的能力标为 `unavailable`，原因为 `not-requested`。`--inspect` 及页面直接调用 `observe()` 保留完整采集。旧自定义探针继续使用原有观测接口。

### 按能力版本读取

`evidence.schemaVersion` 固定外层结构。`evidence.capabilities` 以 `命名空间.能力@主版本` 为键，每项给出 `status`，可选 `reason` 和 `dataPath`。`dataPath` 是指向同一快照的 JSON Pointer。内置能力引用已有部分，扩展能力的数据在 `evidence.data`，两者使用同一套比较规则。

| 能力 | 数据内容 |
| --- | --- |
| `cocos.scene@1` | 场景、节点和组件记录 |
| `cocos.scene-entity@1` | 按稳定目标 ID 获取单个节点和它的组件 |
| `cocos.gameplay@1` | 项目显式状态或自动发现的自定义组件字段 |
| `cocos.interaction@1` | 已发现的交互目标 |
| `cocos.input-events@1` | 有界输入与交互事件记录 |
| `cocos.ui-submissions@1` | 同帧 UI 批次和提交几何 |
| `cocos.webgl2-framebuffer-samples@1` | 帧末 framebuffer 点采样 |
| `cocos.webgl2-point-trace@1` | 显式请求时的同帧绘制点追踪 |

`available` 表示该能力约定范围内的数据可用，`partial` 表示采集有省略或缺口，`unavailable` 则给出缺失原因。没登记的版本按缺失处理。能力断言要求证据完整；有动作的输入事件检查可用连续事件序号证明当前动作窗口完整，即使更早的历史已滚动移除。

开发预览中的引擎模块或接入器可以登记新能力。同步读取器在观测帧执行，收到只读的 `{ frame, sceneGeneration }`，返回有界的纯 JSON 数据。

```js
const unregister = globalThis.__cocosPlaytest.registerEvidenceProvider(
  'example.inventory@1',
  () => ({ selectedSlot: inventory.selectedSlot }),
);
```

读取器应保持只读。扩展有独立预算，最多同时登记 8 个，每个有独立的数据上限。引擎新增功能时，登记新的能力 ID。已有版本保持字段、单位和语义；有不兼容变化时发布新主版本，旧版本可继续并存。目标固定读取指定版本。旧的无作用域路径仍可使用。

### 节点、坐标与组件

- `scene.tree` 是有界场景树，`scene.byId` 提供扁平节点记录。节点包括局部位置、世界位置、缩放、旋转、屏幕包围盒和组件数据。
- `screenGeometry.quadCss` 记录 UITransform 四角投影。正交相机下，`viewportClip` 记录投影四边形与画布、浏览器视口的交集，包括 `inside`、`partial`、`outside` 或 `unavailable`，交集包围盒及面积比例 `coverage`。这是布局几何，适用于判断界面是否出屏。相机子视口、Mask、字形裁剪与合成遮挡需单独取证。
- `maskAncestors` 记录启用的祖先 Mask 节点。Mask 组件记录类型、反转和圆角配置。只凭这些配置无法得出被遮罩后的实际面积。
- 支持诊断接口的引擎还会给 Mask 输出 `inputHitShape`，包含节点局部边界、实际采用的圆角半径和输入形状类型。图片或自定义 Graphics 遮罩返回 `rect-fallback`，表示引擎输入判定使用矩形。
- 自动目标使用 `path:/Canvas/Board/Tile` 这样的名字路径，不包含场景根名称。名字中的特殊字符采用 URI 编码；同名兄弟节点增加 `[0]`、`[1]` 等序号。重命名、重挂父节点或改变同名兄弟顺序都可能改变路径。
- `scene.aliases` 将 `uuid:...` 映射到相应路径；`target(id)` 同样接受这些 UUID 别名。它们是当前运行中的身份，不应当作跨构建的永久目标。
- `interaction.targets` 列出发现的 UI 节点、按钮、文字、包围盒和投影点。探针自动寻找最近 Canvas 的相机，或合适的启用屏幕相机。
- `target(id)` 在派发前重新解析，返回视口 CSS 坐标以及 `runId/frame/sceneGeneration`；无效、停用或不可交互的 Button 返回 `null`。坐标不保证目标没有被覆盖，真实输入后的事件和状态断言负责验证操作结果。

### 稳定目标与按需观察

在关键节点上添加可序列化的 `CocosPlaytestTarget` 组件，设置 `targetId`，例如 `match.score`。组件可定义在项目自己的 `assets` 中。

```ts
import { _decorator, Component } from 'cc';

const { ccclass, disallowMultiple, property } = _decorator;

@ccclass('CocosPlaytestTarget')
@disallowMultiple
export class CocosPlaytestTarget extends Component {
    @property
    public targetId = '';
}
```

同一活动场景内每个 ID 必须唯一。Prefab 多实例使用各自的 ID。节点和它的标记可随界面重命名、改变父节点和顺序。`targetId` 以字母或数字开头，后续允许字母、数字、`.`、`_` 和 `-`，最长 80 个字符。动作可直接使用 `{ "type": "click", "target": "target:match.reset" }`。

验收目标指定能力和 `scope`，CLI 就会在同一个观测帧读取指定节点。`path` 相对单节点数据，例如：

```json
{
  "capability": "cocos.scene-entity@1",
  "scope": "target:match.score",
  "path": "/text",
  "equals": "Score: 0"
}
```

运行时按标记查找节点。CLI 从断言路径推导所需的顶层字段，例如文本、激活状态、变换、投影边界或组件列表。空路径请求整个节点记录。单步最多请求 8 个不同的能力和目标组合，目标查询与旧场景快照使用各自的预算。旧快照被截断时，取得完整证据的节点仍可验收。缺失 ID、重复 ID 或目标扫描超限会返回原因。作用域读数保存在 `evidence.scopes` 和 `evidence.scopedData`，断言报告用 `evidenceScope` 标明目标。绘制提交证据继续通过 `cocos.ui-submissions@1` 读取。

一般观察可在 `evidence.targetMarkers` 提示已发现的标记。目标在整棵场景的有限身份扫描中重新解析；提示名单中的路径与目标 ID 的唯一性分别验证。

`sameAs` 和 `notSameAs` 默认沿用当前目标，可以指定另一个 `scope`，也可用 `scope: null` 读取没有目标作用域的能力。跨步骤引用所需的目标会随被引用步骤一起采集。

### 无需业务映射的状态

自定义组件状态在 `gameplay.components[componentId]` 下；`gameplay.byType[类型名]` 是该类型组件 ID 的数组。组件 ID 由节点路径、类型和组件位置组成，应从实际观察中取得。

```json
{
  "nodeId": "path:/Canvas/Numbers/Tile",
  "type": "Number",
  "fields": { "_value": 2, "hasMerged": false },
  "serializedFields": ["text"]
}
```

这里读取的是组件自己的数据属性，包括可读取的 TypeScript `_value` 一类字段，以及有界的数组和普通对象。构造函数的 Cocos 序列化元数据存在时会附带列出；没有该元数据也会尝试读取自己的数据字段，不会调用任意项目方法来“导出状态”。

同一快照内的 Node 和 Component 引用分别投影为 `{ "nodeId": "..." }` 与 `{ "componentId": "...", "nodeId": "...", "type": "..." }`。因此普通棋盘组件持有的二维组件数组可以被观察，同时每个数字组件的 `_value` 保持独立可查；无需手写棋盘投影函数。

自定义 getter、闭包、ECMAScript `#private` 字段，以及未支持的自定义实例内部数据不会被执行或推断。被省略、不可用或超出预算的数据由截断标志和 `coverage` 说明。观察到某个字段不等于工具理解了它的业务规则。

### 输入和渲染

探针透明观察已有 Node 事件分发和已知 UI 事件，以及全局键盘、触摸和鼠标输入。它不往每个 UI 节点添加事件监听器来改变命中关系，也不直接调用按钮业务回调。全局输入与 UI 节点归属分开记录；节点吞噬的指针事件可能不到达全局监听器。

浏览器支持 PointerEvent 时，`browser-pointer` 记录真实的 down、up、cancel 和实际接收的 HTML 元素。`onGameCanvas` 表示事件投递到游戏画布，Cocos 节点归属仍以 `ui-input` 和 `ui-event` 为准。回放报告的 `inputEvidence` 保留步骤开始后的事件及省略标志。验收按钮时，可分别断言画布收到输入、目标节点触发 click 和业务状态更新。全局鼠标抬起仍可能让 Cocos 记录目标节点的 mouse-up，因此这一条记录不足以证明按钮已激活。

可在 `click` 动作中指定 `localPoint: { x, y }`，单位使用目标 UITransform 的锚点相对坐标。驱动核对探针返回的本地点之后才派发。若目标受 Mask 影响，动作回执中的 `inputMaskChecks` 记录所选相机下各层 Mask 的引擎输入判定。仍按浏览器投递事件、Cocos 回调和业务变化验收真实点击。

事件为 `{ seq, frame, sceneGeneration, kind, detail, detailTruncated }`，详情在 `detail` 内。可信引擎事件接口可用时记录触点 ID 和左下角坐标系的 Cocos 窗口坐标；它们与驱动使用的视口 CSS 坐标不是同一字段。移动事件每种类型、每种作用域、每帧最多记录一次，并报告省略数量。事件历史有界，较早事件可能被截断。

渲染数据包括 Label 的文字、字体、配置字号、引擎实际字号、溢出与换行配置、行高和对齐，Sprite 的颜色、精灵帧和材质，UIOpacity、Button 配置与 UITransform 几何。它们是组件数据，不能单独证明最终画面正确。

支持 Batcher2D 诊断的 Web 引擎在请求批次证据时填充同帧 `render.uiTrace`。它记录节点、组件、材质、纹理、Stencil 阶段和提交至渲染场景的批次索引区间。Label 的 `meshGeometry` 给出已关联提交的局部组装网格边界及批次 ID，TTF 可能以包含透明边距的四边形提交。诊断范围是 CPU 批次提交，逐相机执行、GPU 完成与像素归属需要额外证据。超出预算时报告截断，缺少诊断接口时报告不可用。

带有提交坐标诊断的引擎候选还会在 `meshGeometry` 中记录 `worldGeometryStatus`。状态为 `captured` 时，`worldBounds` 是 Batcher2D 在提交时按索引访问 Float32 顶点缓存得到的世界边界，`worldGeometrySource` 为 `submitted-static-vb-positions`。同一快照中的节点坐标和 `screenBounds` 记录帧末状态，绘制后移动节点时，两组值可以不同。不支持的顶点格式、模型变换或超预算的提交只记录状态和原因。

请求自动帧缓冲证据时，`render.samples` 在帧末读取实际 WebGL2 默认帧缓冲。自动选择至多 16 个采样点，依次优先选择启用的按钮、带自定义组件的 UI 渲染节点、其他渲染节点和文字。示例键为 `path:/Canvas/Board/Tile::interior`，含 `owner`、投影点、实际 RGBA、帧号和来源。不可读取时返回 `status: "unavailable"` 和原因。

这些是最终合成画面的点采样，包含覆盖、透明和其他相机的结果，不是某个节点独占的颜色。文字中心可能位于字形空隙；需要更多控制时可使用可选的显式区域配置。像素采样目前限 WebGL2；状态、场景和输入数据的可用性与像素能力分别报告，不应因能读取状态就认定像素已验证。

要检查某个点在绘制中的合成变化，可在验收步骤中显式加上 `pixelTrace`。坐标使用浏览器视口 CSS 像素，每步最多两个点。

```json
{
  "id": "overlay-composition",
  "pixelTrace": [{ "id": "center", "x": 240.5, "y": 180.5 }],
  "expect": [{ "path": "render.pixelTrace.status", "equals": "complete" }]
}
```

`render.pixelTrace.events` 按观察顺序记录支持的 WebGL2 清屏、绘制和 blit 调用。每次默认 framebuffer 采样可给出 `rgba`、上一个可用采样的 `previousRGBA` 和 `changed`。还可检查实际 blend 状态及 `frameTag` 是否等于快照 `frame`。报告在对应步骤保留最后一次追踪；检查时应关注 `commandsObserved`、`eventsDropped` 和每点状态。

追踪会同步读取选定点，仅在请求帧安装。结果覆盖支持的命令和位置。离屏渲染只记录命令，离屏内容合成到默认 framebuffer 后才能测得结果。WebGPU、扩展多重绘制、像素归属和 GPU 时间不在这项诊断的结果内。自定义 Web 构建接入时，把 `static/playtest/pixel-trace.mjs` 放在探针模块同一目录。

`coverage` 包括发现方式、输入能力、限制、截断和选择数量。当前上限包括 256 个节点、12 层、每节点 16 个组件、16 个采样区域、60 条历史事件，并对状态和总观察大小另设预算。超限会省略数据；3D 深度/遮挡、DOM 覆盖画面和节点隔离像素不在当前采样证明范围内。

## 从观察到固定验收目标

```sh
cocos playtest --project /absolute/path/MyGame \
  --engine /absolute/path/cocos-engine \
  --goal /absolute/path/goals/game.goal.json \
  --output /absolute/path/evidence/acceptance-001
```

验收的视口和可选随机种子放在目标中；`--viewport`、`--seed` 用于检查模式，其中验收显式传入 `--seed` 会被拒绝。目标文件应放在构建输入与可编辑文件之外。工具锁定目标原始字节，修复过程中不允许更改验收标准。

下面仅示范“控制器存在、真实方向键到达”的格式，不是完整的 2048 游戏验收。类型名必须按项目的实际观察确认；业务验收还需要棋盘、得分、终局、重开及画面条件。

```json
{
  "schemaVersion": 1,
  "viewport": { "width": 720, "height": 720 },
  "seed": 42,
  "steps": [
    {
      "id": "initial",
      "expect": [
        { "path": "/gameplay/byType/Game", "count": { "min": 1, "max": 1 } }
      ]
    },
    {
      "id": "move-left",
      "action": { "type": "key", "key": "ArrowLeft" },
      "expect": [
        { "path": "/events", "contains": { "kind": "input", "detail": { "eventType": "keydown", "keyCode": 37 } } }
      ]
    }
  ]
}
```

### 动作

| 形状 | 行为 |
| --- | --- |
| `{ "type": "click", "target": "path:/Canvas/Reset" }` | 解析当前节点坐标，发送真实 CDP 鼠标移动、按下和释放 |
| `{ "type": "key", "key": "ArrowLeft" }` | 发送真实键盘按下和释放；支持方向键、单个英文字母/数字、Enter、Escape、Space、Tab、Backspace |
| `{ "type": "swipe", "target": "path:/Canvas/Board", "direction": "left", "distance": 120, "durationMs": 180 }` | 从当前目标中心发送触摸开始、分段移动和结束；距离单位为 CSS 像素 |

滑动方向为 `left/right/up/down`，距离为大于 0 且不超过 4096 的有限数字；时长默认 180 ms，可设为 16–2000 的整数，起终点必须在视口内。单个按键动作不代表组合键或持续按住。

`actions` 可替代单个 `action`，长度 1–20，二者互斥。例如：

```json
{
  "actions": [
    { "type": "click", "target": "path:/Canvas/Activate" },
    { "type": "click", "target": "path:/Canvas/Reset" }
  ]
}
```

批量动作之间不等待观察或稳定窗口；每次需要坐标的动作仍在当时重新解析目标并核对运行/场景身份。它适合检测快速重开等时序问题。键盘、滑动和点击均可组成序列；滑动自身仍包含派发时长。报告保留实际顺序与主机计时，不承诺固定的输入间隔。需要切换场景的操作宜分成独立步骤。

`seed` 是 0–4294967295 的整数。驱动在页面启动前替换该页面的 `Math.random`，帮助在同一构建条件下复现随机分支；它不重置其他随机源、网络、时钟、Worker 或物理状态，不等同于整个引擎确定性回放。

### 断言

一份目标有 1–100 个唯一 ID 的步骤，每步有 1–30 条断言，且每条只能使用一个比较符。视口每边为 1–4096 的整数。

`path` 支持 JSON Pointer 和简单点路径。自动节点 ID 含 `/`，应使用 JSON Pointer，例如 `/scene/byId/path:~1Canvas~1Reset/active`；`~` 和 `/` 分别编码为 `~0` 和 `~1`。组件 ID 同样从观察中复制后按此规则编码。

写了 `capability` 时，`path` 是该能力数据内的 JSON Pointer，空字符串选中整个能力数据。例如 `{ "capability": "cocos.scene@1", "path": "/byId/path:~1Canvas~1Reset/active", "equals": true }`。`sameAs` / `notSameAs` 默认也使用相同能力；可显式填写参考的 `capability`。目标使用精确版本，缺失、不可用或部分采集会在断言结果中给出 `capabilityIssue`。

| 比较符 | 示例值 | 含义 |
| --- | --- | --- |
| `equals` | `0`、`false`、`"playing"` 或完整 JSON | 完整 JSON 值相等 |
| `approx` | `{ "value": 100, "tolerance": 0.5 }` | 有限数字的绝对误差不超过非负容差 |
| `range` | `{ "min": 0, "max": 100 }` | 有限数字处于包含端点的范围 |
| `count` | `{ "min": 1, "max": 16 }` | 数组元素数量或对象自身键数量处于范围；上下界为 0–100000 的整数 |
| `contains` | `{ "type": "Number", "fields": { "_value": 2 } }` | 数组元素或对象值中存在一项递归匹配给定部分对象；数组等叶值仍做完整 JSON 比较 |
| `sameAs` | `{ "step": "initial" }` | 与早先已通过步骤的相同路径比较 |

`sameAs` 也可用 `{ "path": "/另一字段" }` 对比当前观察中的另一个路径，或同时指定早先 `step` 和不同 `path`。`as: "string"` 把参考值转成字符串，适合核对得分字段与 Label 文字。缺少字段或参考值会失败，不等于 `null`。

对带动作步骤的 `/events` `contains`，只匹配该步骤基线序号之后的新事件。其他数组或对象按当前快照比较。

每步至少验证两个不同的新帧。`holdMs` 可选，范围 0–5000；所有条件必须连续满足该窗口，失败会重新计时。例如重开任务应同时检查状态清空、旧节点归位、控件恢复及延迟窗口，避免只因计分文字归零而通过。

## 连接修复 Agent

自动接入模式可直接使用已有独立 Agent 的 mailbox，无需先编写构建配置：

```sh
mkdir /absolute/path/private-mailbox
cocos playtest --project /absolute/path/MyGame \
  --engine /absolute/path/cocos-engine \
  --goal /absolute/path/goals/game.goal.json \
  --output /absolute/path/evidence/repair-001 \
  --iterate --mailbox /absolute/path/private-mailbox --max-rounds 6
```

CLI 不内置修复模型。`--mailbox` 指定已存在的目录，由连接中的 Agent 读取 `request-N.json` 并写入匹配的 `response-N.json`。请求包含 `requestId`、固定目标与摘要、反馈、可编辑文件内容和源码摘要：

```json
{
  "requestId": "本轮请求的 requestId",
  "edits": [
    {
      "path": "assets/script/Game.ts",
      "beforeSha256": "该文件在本轮请求中的 sha256",
      "content": "完整的新文件内容"
    }
  ]
}
```

这只是响应格式；`content` 必须是完整且可构建的代码。每轮最多替换 20 个现有可编辑文件，每项内容最多 1 MiB，响应总量最多 4 MiB。Agent 应先写临时响应再原子改名；`edits: null` 表示没有修复，停止为 `repair-unavailable`。没有人或进程接收请求时，不会自动产生模型修改。

每次应用前核对逐文件摘要和整份源版本，拒绝陈旧或越界修改。替换失败时尝试恢复本轮原内容。目标变化、候选重复、无修复、超过设定轮数（1–20）或等待响应超过 180 秒会停止。当前没有独立的“质量分数长期无进展”判定。

构建命令以非零数值退出时，当前协调器标为 `failure.kind: "build-command"`，附 stdout/stderr 末尾至多 16,384 字符；`--iterate` 可将它交给修复 Agent。自动构建中的引擎、SDK、导入器错误也可能通过这个命令边界返回，Agent 应根据诊断决定修复是否适用，必要时返回无修复，不能宣称游戏已验收。命令无法启动、进程超时、浏览器或探针不可用等执行错误会停止。

## 自动源码范围与可选显式配置

自动清单覆盖 `assets`、`settings`、`extensions` 和支持的项目根清单/锁文件，不包含生成的 `temp`、`library` 或任意外部依赖。最多清点 10,000 个文件；普通源文件每项最多 64 MiB。二进制或大于 1 MiB 的文件参与摘要，但不会将完整内容塞进修复请求。

自动可编辑清单是 `assets` 下现有的 `.ts/.js/.json/.scene/.prefab/.mtl/.effect/.chunk/.anim` 文本文件，排除 `.d.ts`；每项最多 1 MiB。源符号链接、通过响应新增文件、修改目标以及越过清单改文件均不属于该响应契约。外部引擎与依赖的构建来源另行记录，不能只靠项目 `buildId` 代替所有环境身份。

已有特殊构建管线可以保留 `--playtest-config`，替代自动发现。它不同于 CLI 父命令的全局 `--config`：

```json
{
  "schemaVersion": 1,
  "webRoot": "playtest-dist",
  "entry": "index.html",
  "sourceFiles": ["assets/script/Game.ts", "playtest/build.mjs"],
  "editableFiles": ["assets/script/Game.ts"],
  "build": { "command": "node", "args": ["playtest/build.mjs"], "timeoutMs": 120000 },
  "repair": { "command": "node", "args": ["playtest/agent-adapter.mjs"], "timeoutMs": 180000 }
}
```

显式清单应覆盖影响结果的场景、资源、元数据和构建入口。构建与可选修复进程通过 `execFile` 执行，不经过 shell，最大超时 600000 ms。示例中的构建与模型适配脚本由接入方提供，不是工具附带的预设修复。

构建环境包含 `COCOS_PLAYTEST_BUILD_ID` 和开发期探针文件路径 `COCOS_PLAYTEST_RUNTIME`。自定义构建器将身份写进 Web 输出，并连接运行中的同一个 `cc` 模块：

```js
import { installCocosPlaytest } from './playtest-runtime.mjs';
const probe = installCocosPlaytest(cc, { buildId, projectId });
// 卸载时 probe.dispose();
```

`camera`、`targets`、`regions`、`readState` 仍可作为可选覆盖项，类型见 [runtime.d.mts](../static/playtest/runtime.d.mts)。例如有专用可观测业务模型时可提供只读 `readState`，不影响默认自动发现方式。

只有显式配置中的可选 `repair` 才会自动启动受信任的外部 Agent 进程；当前命令没有额外的 `--repair-command` 参数。配置了该项且未指定 mailbox 时，在新输出目录建立 `repair-mailbox`。进程在项目目录运行，收到 `COCOS_PLAYTEST_REQUEST/RESPONSE/PROJECT/ROUND`；适配器只应生成匹配的响应，让 CLI 按摘要应用修改。stdout/stderr 写入本轮 `repair.log`，进程错误会停止，退出 0 后仍需通过响应身份与源码检查。模型、服务和凭据由适配器管理。

## 报告和状态

```text
project.plan.json       # 自动接入计划
project.config.json     # 自动生成的本轮构建/编辑清单
inspection.contract.json 或 goal.locked.json
iteration.json
round-1/
  sources.json
  build.log
  repair.log           # 实际调用配置的修复进程时
  report.json
```

`report.json` 保存目的、源码身份、运行身份、动作与主机计时、期望/实际差异、稳定窗口、浏览器诊断和有界 `lastObservation`。`iteration.json` 汇总轮次，`goalSha256` 对应锁定目标原始字节。接受前会再次核对源码与目标。启动失败的轮次没有运行观察，不能用构建日志代替游戏画面或交互结果。

| 状态 | 含义 |
| --- | --- |
| `observed` | 检查模式成功获取运行数据，不接受任何业务任务 |
| `passed` | 固定目标全部满足 |
| `failed` | 观察到目标不符 |
| `stopped` | 无修复、重复候选、等待或轮数预算等原因停止 |
| `error` | 输入、构建、浏览器、探针等执行错误 |

退出码 0 对应 `passed` 或 `observed`，1 对应目标不符或迭代停止，2 对应执行错误；判断验收必须同时看 `purpose` 和 `status`。

通用验证器当前不生成截图；画面断言取自实际帧缓冲点采样。更广泛的视觉审查需要单独的画面证据。本功能的实现和定向测试不等同于复杂游戏全流程、发布包、原生/小游戏目标或真实设备已经通过验收。

目标规划默认等待 600000 ms，可用 `--planning-timeout <ms>` 设置 1000–1800000 ms；超时会保留规划阶段记录并停止，不进入验收，也不降低目标。

`notSameAs` 使用与 `sameAs` 相同的引用结构，要求字段存在且与指定前序步骤或字段不同，可验证输入确实改变了棋盘等状态；缺少字段不会被当成变化通过。

键盘输入前，驱动把页面置于前台，依据运行探针返回的真实 Canvas 标识执行 DOM 焦点准备，并记录焦点结果。含滑动的任务在导航前声明触摸能力，点击统一使用真实触摸轻点，避免引擎启动时漏注册输入。

快照的 `lifecycle` 和 `render.diagnosticOverlays` 提供暂停、页面可见性、焦点和引擎 Profiler 叠层状态。等待新帧失败时，报告另存只读 `runtimeStatus`；这类状态诊断不会伪造新渲染帧。

基础设施问题修复后，可用 `--resume <上次 intent 输出目录> --project <项目> --output <新目录> --mailbox <新 Agent 目录>` 继续同一意图。恢复会核对意图、目标、覆盖说明、配置和最新源码版本，不重新规划，也不降低目标；每次失败尝试保留原记录。

## 已验证的完整游戏案例

使用 MIT 的 [mini-2048](https://github.com/liangxudongsun/mini-2048)（Creator 3.8.7）验证了自然语言入口、零项目适配器导入和原目标恢复。AI 修改真实 Game/Number 业务脚本，保留原场景、Prefab 和 PNG，完成计分 HUD、模式控制、WASD/触摸、无效移动与终局保护。

最终固定目标为 37 步、217 项检查：实际派发 217 次键盘、93 次滑动、4 次轻点，自然合出练习目标 16（分数 48），经典模式自然输局、终局锁定和再次重开全部通过。全过程沿用相同目标摘要；失败的规划、输入配置及调试覆盖层尝试均保留。另有 85 项 CLI 协议回归、10 项启动器/宿主/Profiler 回归及 27 项直接加载真实游戏源码的算法回归通过。算法测试中的人工棋盘仅为单元测试输入，不作为自然游戏验收证据。

测试构建会在确认属于官方生成启动器时关闭 FPS 统计面板，记录修改前后哈希。该面板在场景树外额外绘制，会改变最终像素；游戏 UI、冻结目标和像素采样点不因此修改。真实界面像素仍按最终 framebuffer 检查，原始设备 draw-call/triangle 计数保留。

验收环境为本地 Chrome WebGL2（SwiftShader）。引擎源码候选使用 Cocos4 的 `tools/preview-feedback/run-engine-repair.mjs` 独立运行，并复用同一 CLI 验收与修复协议。它需要预先锁定的引擎断言、复现场景和可编辑源码清单，候选仍须独立回归和审查。
