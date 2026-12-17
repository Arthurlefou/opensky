# Jev 连接 实施计划

> **For agentic workers:** REQUIRED SUB-SKILL: Use superpowers:subagent-driven-development (recommended) or superpowers:executing-plans to implement this plan task-by-task. Steps use checkbox (`- [ ]`) syntax for tracking.

**目标：** 在 Opensky（Windows）里新增"Jev · OpenRouter"连接和"Jev 判断"审批模式。规划模型给出目标描述，按名字查无障碍控件，查不到再让 Jev 看当前窗口截图定位，置信度不够就停下。

**架构：** 新的 `JevRouter` 继承 `ChatCompletions`，只覆盖三个钩子：工具定义、系统提示、执行步骤。定位逻辑放在 `app/jev.js`。Jev 接口和图像几何分别放进两个小文件，便于单测。`Guard` 新增 `jev` 审批级别，通过注入的 `judge` 回调问 Jev 风险。

**技术栈：** Electron、Node 24、CommonJS、`node:test`、仓库自带的 Prettier 配置。不新增依赖。

**规格：** `docs/superpowers/specs/2026-12-16-jev-client-design.md`

## 全局约束

- 共享的 `commands.js` 里的 `tool` 和 `validate` 不改。Jev 用复制扩展的工具定义。
- Jev 模型 ID 固定为 `typesafe/jev-1.14`，接口地址固定为 `https://openrouter.ai/api/v1/decisions`。不开放设置。
- 定位门槛：`present ≥ 0.5` 且 `where.confidence ≥ 0.5`，作为 `app/jev.js` 的常量 `PRESENT_MIN`、`CONFIDENCE_MIN`。
- 风险门槛 `config.jevRiskThreshold`：范围 0.05–0.95，步长 0.05，出厂默认 0.3。切换连接时不重置。
- 发给 Jev 的图片：只发当前窗口；长边不超过 1568，任一边不小于 280（用黑边补足）；JPEG 质量 85。永远不发整屏。
- Jev 请求超时 5000 ms，并跟随回合的 `AbortSignal`。不自动重试。
- 风险判断出任何错误（失败、超时、格式不对）一律按"需要审批"处理。
- 风险判断总是单独发一次请求，用 `Guard` 本次的提议帧，不和定位请求合并。这偏离了规格第 4 节"不增加延迟"的写法，规格已同步修改：每个需审批的步骤多出约 0.35 s，换来判断风险和对比截图用的是同一帧。
- 只在 `win32` 提供 Jev 连接，不能破坏其他平台的测试。
- 密钥复用 `routerSecret` / `OPENROUTER_API_KEY`。
- 每个任务都要跑 `npm run check`。界面或 IPC 改动还要跑 `npm run smoke`。
- 测试只用假驱动和合成数据，不用真实密钥、真实截图或真实桌面。

## 重点审查

以下情况规格隐含要求，但单看功能测试不一定覆盖。每条都在负责的任务里加了测试。

1. 规划模型同时给 `target` 和坐标，或者夹带 `target` 以外的额外字段：以 `target` 为准，额外字段一律丢弃。定位后的步骤从白名单字段新建，不沿用模型给的对象。（任务 5）
2. 前台窗口部分超出屏幕、最小化，或者是 Opensky 自己：窗口框会被裁到屏幕内，或返回 `null`；返回 `null` 时不调用 Jev，按"找不到"处理。（任务 2、任务 5）
3. 同名控件不止一个（例如两个"关闭"）：不走按名字查找，改走 Jev，不猜。（任务 5）
4. 用户在 Jev 请求进行中按停止或接管：请求立即放弃，这一步不执行。（任务 3、任务 5）
5. Jev 返回的框落在补边区域、超出 0–1、宽或高为 0：按"找不到"处理。（任务 4、任务 5）
6. 用户在常驻辅助进程正在读控件时停止、接管或发新指令：读取立即返回"读不到"，进程被杀掉，然后在后台重启。被杀掉的旧进程之后的输出不会交给新请求。（任务 9）
7. 常驻辅助进程不点按：循环里没有 `Press()` 和 `invoke`，带 `press` 的请求只回 `null`。`press` 仍然用原脚本，测试钉住了原脚本的 SHA-256。（任务 9）

---

### 任务 1：给 `ChatCompletions` 加三个可覆盖的钩子（行为不变）

**文件：**
- 修改：`app/chat-completions.js`（`ask()` 中拼系统提示、拼 `tools`、执行 `act` 的三处）
- 测试：`test/chat-completions.test.js`

**接口：**
- 产出（供任务 5 使用），均为 `ChatCompletions` 的实例方法：
  - `toolDefinition() -> { name, description, parameters }`：默认返回 `commands.js` 的 `tool`。
  - `systemPrompt() -> string`：默认返回 `instructions + "\n" + this.preferences`。
  - `async runSteps(rawSteps, signal) -> string`：默认返回 `this.act(validate(rawSteps))`。

- [x] **步骤 1：写失败的测试** `subclass hooks receive raw steps and replace tool and prompt`
  - 写一个 `CustomGateway` 子类，覆盖三个钩子，并记录调用。
  - 假请求返回一次 `tool_calls`，`arguments` 为 `{"steps":[{"action":"click","target":"保存"}]}`。
  - 断言 `runSteps` 收到的是原始数组：`steps[0].target === "保存"`，且没有经过 `validate`。
  - 断言请求体里 `tools[0].function.parameters` 就是覆盖后的对象。
  - 断言 `messages[0].content` 等于覆盖后的提示。
- [x] **步骤 2：** 运行 `node --test test/chat-completions.test.js`，预期新测试失败。
- [x] **步骤 3：** 在 `ask()` 中把三处硬编码分别换成 `this.systemPrompt()`、`this.toolDefinition()`、`await this.runSteps(parsed?.steps, turn.signal)`。`conversation()` 那条路径不动。
- [x] **步骤 4：** 运行 `node --test test/chat-completions.test.js`，再运行 `npm run check`，预期全部通过，已有测试不需要改。
- [x] **步骤 5：提交** `refactor: let chat-completions subclasses supply tool, prompt and step runner`

### 任务 2：在无障碍快照里加窗口边框，并换算成 0–1000

**文件：**
- 修改：`app/controls/windows.js`
  - C# 部分：`ActiveWindow` 新增 `public Box bounds`，在构造函数里取 `root.Current.BoundingRectangle`（物理像素）。新增类 `public sealed class Box { public double x, y, width, height; }`。
  - JS 部分：`snapshotData()` 校验并透传 `bounds`。
- 修改：`app/controls/map.js`，新增 `windowBox`。
- 修改：`app/controls/guard.js`，`map()` 顺带记下 `this.lastWindow`。
- 测试：`test/windows-controls.test.js`，新建 `test/window-box.test.js`。

**接口：**
- 产出：
  - `snapshotData(value) -> { window, controls, bounds: {x,y,width,height} | null }`。`bounds` 缺失或无效时为 `null`，不让整个快照失效。
  - `windowBox(snapshot, screenBounds) -> { x, y, w, h } | null`：0–1000 整屏坐标，已裁到屏幕内；裁剪后宽或高小于 5 时返回 `null`。
  - `Guard#lastWindow`：最近一次 `map()` 得到的 `windowBox` 结果，初始为 `null`；`reset()` 时清空。

- [x] **步骤 1：写失败的测试**
  - `test/windows-controls.test.js`：
    - `snapshot keeps valid window bounds`：输入 `bounds:{x:211,y:150,width:1378,height:989}`，输出相同。
    - `snapshot drops invalid bounds but keeps controls`：`width:0`、`NaN`、绝对值超过 1e6 时，`bounds === null`，`controls` 照常保留。
  - `test/window-box.test.js`：
    - 屏幕 `{x:0,y:0,width:2880,height:1800}`，窗口 `{211,150,1378,989}`，得到 `{x:73.3,y:83.3,w:478.5,h:549.4}`，精确到 0.1。
    - 窗口一半在屏幕外时被裁剪。
    - 完全在屏幕外时返回 `null`。
    - `bounds` 为 `null` 时返回 `null`。
- [x] **步骤 2：** 运行 `node --test test/windows-controls.test.js test/window-box.test.js`，预期失败。
- [x] **步骤 3：** 实现上述三处改动。C# 部分照抄 `ControlInfo` 的字段写法。`Guard.map()` 改为：先取快照，再同时算出 `controlMap` 和 `windowBox`，把后者存到 `this.lastWindow`。
- [x] **步骤 4：** 运行步骤 2 的命令，再运行 `npm run check`，预期通过。在本机用 PowerShell 跑一次 `test/verify-windows.ps1`（如果它覆盖快照），确认脚本仍能编译。
- [x] **步骤 5：提交** `feat: report active window bounds with the accessibility snapshot`

### 任务 3：Jev 接口客户端 `app/jev-api.js`

**文件：**
- 新建：`app/jev-api.js`
- 测试：`test/jev-api.test.js`

**接口：**
- 产出：
  - `JEV_MODEL = "typesafe/jev-1.14"`、`JEV_ENDPOINT = "https://openrouter.ai/api/v1/decisions"`、`JEV_TIMEOUT = 5000`。
  - `async askJev({ key, imageUrl, caption, questions, signal, request = fetch }) -> object`：`questions` 的形如 `{ present: {type:"noul", instructions}, where: {type:"box", instructions}, risky: {type:"noul", instructions} }`，可以只给其中几个。返回原始的 `answers` 对象。
  - `parseProbability(answer) -> number | null`：取 `answer.noul`。
  - `parseBox(answer) -> { box: {top,bottom,left,right}, confidence } | null`。

- [x] **步骤 1：写失败的测试**
  - `sends one decisions request with image and questions`：断言请求 URL、`method POST`、`redirect:"error"`、`Authorization: Bearer k`，以及请求体的 `model`。断言 `state[1].image_url.url` 等于传入的 `imageUrl`。
  - `aborts when the turn signal aborts`：外部 `AbortController.abort()` 后，promise 以 `AbortError` 拒绝，且只请求了一次。
  - `maps HTTP 401/402/429 to fixed messages without echoing the body`：响应体里有 `"sk-or-secret"` 时，错误消息里不能出现它。
  - `parseBox rejects` 以下情况，返回 `null`：
    - 缺字段、非数字。
    - `top >= bottom` 或 `left >= right`。
    - 任一值小于 0 或大于 1。
    - `confidence` 缺失或不在 0–1 之间。
  - `parseProbability rejects` 非数字和超出 0–1 的值。
- [x] **步骤 2：** 运行 `node --test test/jev-api.test.js`，预期失败。
- [x] **步骤 3：** 实现。
  - 用 `AbortSignal.any([signal, AbortSignal.timeout(JEV_TIMEOUT)])` 合并取消与超时。
  - 错误文案沿用 `chat-completions.js` 里 `requestFailure` 的写法：只匹配已知原因，不输出原始错误。
  - 请求头加 `X-Title: Opensky`。
- [x] **步骤 4：** 运行 `node --test test/jev-api.test.js`，预期通过。
- [x] **步骤 5：提交** `feat: add a minimal Jev decisions client`

### 任务 4：图像几何与标记 `app/jev-image.js`

**文件：**
- 新建：`app/jev-image.js`
- 测试：`test/jev-image.test.js`

**接口：**
- 产出：
  - `fit(width, height) -> { scale, imageW, imageH, canvasW, canvasH, padX, padY }`：
    - 先等比缩放到长边不超过 1568（不放大）。
    - 任一边不足 280 时居中补黑边，补到 280。
  - `toScreen(jevBox, fitInfo, windowBox) -> { x, y } | null`：
    1. 取框中心，从画布坐标减去补边，再除以图片宽高，得到窗口内比例。
    2. 中心落在补边区域时返回 `null`。
    3. 换算成 0–1000 整屏坐标并四舍五入。
  - `drawMarker(bgra, width, height, px, py) -> void`：在 BGRA 缓冲区上就地画红色 `(0,0,255,255)` 方框，3 px 粗，外框是以 `(px,py)` 为中心的 40×40；越界部分裁掉。
  - `async prepareImage(dataUrl, { crop, marker } = {}) -> { url, fit }`：唯一依赖 Electron `nativeImage` 的函数。
    - `crop` 是可选的 0–1000 窗口框，用于从整屏帧里裁出窗口；定位时传入的已是窗口截图，不需要再裁。
    - `marker` 是窗口内的 0–1 坐标。
    - 输出 JPEG 质量 85 的 data URL。

- [x] **步骤 1：写失败的测试**（`prepareImage` 不测）
  - `fit(2756,1978)` 得到 `scale≈0.569`、`imageW=1568`、`padX=0`。
  - `fit(1378,989)` 得到 `scale=1`、不补边。
  - `fit(200,150)` 得到 `canvasW=280`、`canvasH=280`、`padX=40`、`padY=65`。
  - `toScreen`：窗口 `{x:73.3,y:83.3,w:478.5,h:549.4}`、`fit` 不补边、框 `{left:.4,right:.6,top:.4,bottom:.6}`，得到 `{x:313,y:358}`。
  - `toScreen`：中心落在补边区域时返回 `null`。
  - `drawMarker`：4×4 以内的小图不会越界写入；中心像素保持原值，边框像素变红。
- [x] **步骤 2：** 运行 `node --test test/jev-image.test.js`，预期失败。
- [x] **步骤 3：** 实现。`prepareImage` 的流程：
  1. `nativeImage.createFromDataURL` 解码；有 `crop` 时先调用 `crop()`。
  2. `resize` 缩放。
  3. 取 `toBitmap()` 得到位图。
  4. 新建 `canvasW×canvasH` 的黑底缓冲区，把位图复制到补边偏移处。
  5. 需要标记时调用 `drawMarker`。
  6. `createFromBitmap` 后调用 `toJPEG(85)`。
- [x] **步骤 4：** 运行 `node --test test/jev-image.test.js`，预期通过。
- [x] **步骤 5：提交** `feat: add window image fitting and coordinate mapping for Jev`

### 任务 5：`JevRouter` 与定位 `app/jev.js`

**文件：**
- 新建：`app/jev.js`
- 测试：`test/jev.test.js`

**接口：**
- 使用：
  - 任务 1 的三个钩子。
  - 任务 3 的 `askJev`、`parseBox`、`parseProbability`。
  - 任务 4 的 `fit`、`toScreen`、`prepareImage`。
  - 构造函数回调里新增的两个（由任务 7 在 `main.js` 提供）：
    - `scan: async () => ({ items, window })`：`items` 来自 `controlMap`，`window` 来自 `windowBox`。
    - `crop: async (windowBox) => pngDataUrl`：即 `media("crop", box)`。
- 产出：
  - `class JevRouter extends OpenRouter`：不另设 `label`，沿用 `OpenRouter` 的。规划模型出错时，提示里说的是 OpenRouter，和用户实际用的密钥一致（用户 2026-12-16 决定）。
  - `PRESENT_MIN = 0.5`、`CONFIDENCE_MIN = 0.5`。
  - `jevTool`：`tool` 的深拷贝；`steps.items.properties` 新增 `target: { type:"string", maxLength: 160, description: "What to click, as the user would name it. Prefer this over x,y." }`。
  - `matchControl(items, target) -> item | null`：规范化规则为 NFKC、去首尾空格、合并空白、转小写、去掉结尾的"按钮/按鈕/button"；唯一相等才返回。
  - `async resolve(rawSteps, signal) -> { steps, note }`：`note` 是给规划模型的说明文字，例如截断或找不到时的提示。第一步就找不到时返回 `{ steps: null, missing, reason }`，`reason` 只会是 `askJev` 的固定文案之一。
  - `async judgeRisk({ step, item, frame, window, signal }) -> number | null`：任务 6 使用。

- [x] **步骤 1：写失败的测试**（用假的 `scan`、`crop`、`request`，`prepareImage` 通过构造参数注入假实现）
  - `unique accessibility name becomes the control center`：`items` 含 `{name:"等于",role:"button",x:400,y:600}`，`target` 为"等于按钮"，结果是 `x:400,y:600`，且没有请求 Jev。
  - `duplicate names fall through to Jev`：两个"关闭"时会调用 Jev。
  - `Jev result above both thresholds becomes screen coordinates`：`present 0.9`、`confidence 0.7` 时，坐标与 `toScreen` 一致。
  - `below threshold stops without acting`：`present 0.4`（另测 `confidence 0.45`）时，`act` 没有被调用，`done` 收到"找不到：…"。
  - `no active window box never calls Jev`：`window: null` 时同上停止，且请求次数为 0。
  - `target wins over model coordinates and extra fields are dropped`：输入 `{action:"click",target:"等于",x:1,y:1,risk:0}`，交给 `act` 的步骤只有 `action`、`x`、`y`，且坐标来自定位。
  - `a Jev-located step ends the batch`：三步依次为按名字命中、走 Jev、按名字命中。`act` 只收到前两步，返回文本里含 `Steps 3–3 were not run`。
  - `steps without target pass through unchanged`：例如 `press`、`type`，以及只给坐标的 `click`。
  - `abort during Jev request runs nothing`。
  - `a target missing after earlier steps runs only those steps`（用户 2026-12-16 批准）：第 2 步找不到时，`act` 只收到第 1 步，结果文本说明第 2 步的目标没找到、第 2–3 步没有执行，`done` 没被调用，第 3 步不再请求 Jev。
  - `Jev request failures add only the fixed reason`（用户 2026-12-16 决定）：401、402、429、超时、网络错误、非 JSON、缺 `answers` 时，`done` 收到"找不到：{target}（{原因}）"，原因经过 `tr`；其他错误只显示"找不到：{target}"。
- [x] **步骤 2：** 运行 `node --test test/jev.test.js`，预期失败。
- [x] **步骤 3：** 实现。要点：
  - `systemPrompt()`：在父类提示后追加一句英文："For click, double_click and right_click give target (the control's visible name or a short description, in the user's language) instead of x,y."
  - `runSteps(raw, signal)` 的流程：
    1. 调用 `resolve`。
    2. 第一步就找不到时：`this.done(this.tr?.("Couldn’t find: {target}", {target}) …)`，然后中止本回合的 `AbortController`，不抛哨兵。父类的 `ask` 看到回合已中止就直接返回：不再请求，不报错，`done` 只调用一次，不用改 `chat-completions.js`。如果 Jev 请求出错，而且错误是固定文案之一，改用 `"Couldn’t find: {target} ({reason})"`，原因也经过 `tr`。
    3. 否则执行 `this.act(validate(steps))`，并把 `note` 拼到结果后面。第 N 步（N > 1）找不到时，`steps` 只含前面已定位好的步骤，`note` 说明第 N 步没找到、第 N 到 M 步没有执行。
  - `resolve` 每批只调用一次 `scan()`，并在遇到第一个走 Jev 的步骤后截断这一批。
- [x] **步骤 4：** 运行 `node --test test/jev.test.js`，再运行 `npm run check`，预期通过。
- [x] **步骤 5：提交** `feat: add Jev connection that resolves click targets by name, then by Jev`

### 任务 6：`jev` 审批级别

**文件：**
- 修改：`app/controls/guard.js`（`asks()` 和 `before()` 里调用它的地方）
- 修改：`app/jev.js`（实现 `judgeRisk`）
- 测试：`test/control-guard.test.js`、`test/jev.test.js`

**接口：**
- 使用：
  - `Guard` 构造参数新增 `judge: async ({step,item,frame,window,signal}) => number|null` 和 `riskThreshold: () => number`。
  - 任务 2 的 `Guard#lastWindow`。
- 产出：
  - `async asks(step, item, frame, check) -> boolean`：`before()` 里改为 `await this.asks(step, item, frame, check)`，返回后、进审批之前再检查一次是否已停止。在 `jev` 模式下，概率无效或调用抛错时返回 `true`，否则返回 `p >= riskThreshold()`。以下是用户 2026-12-16 批准的写法：
    - 多出的 `check` 参数用来在等待期间发现接管：判断前先 `await check()`，等待期间每 35 ms 调用一次 `check()`。
    - 停止或接管时放弃 Jev 请求并抛错，不弹审批，也不发输入。`judge` 不理会 `signal` 也拖不住这一步。
    - 门槛不是 0.05–0.95 的数字、没有窗口框、没有 `judge` 时，不调用 `judge`，直接弹审批。
    - 判断前先等本次控件表读完（输入、按键类步骤原本不等），窗口框和提议帧来自同一次读取。
    - 不加兜底计时器，超时靠 `askJev` 的 5 s。
  - `JevRouter#judgeRisk`：
    1. 用 `frame`（即 `Guard` 本次的提议帧，整屏 1440 JPEG）按 `window` 裁剪。
    2. 点击类步骤用 `drawMarker` 在点击处画框（通过 `prepareImage` 的 `marker`，换算成窗口内的 0–1）。
    3. 只问 `risky` 一题，指令为："执行这一步（{动作描述}）是否可能造成难以撤销或对外的影响，例如发送、删除、购买、发布、提交、更改账户或安全设置？用户原话：{text}"。
    4. 返回概率。`window` 为 `null`、点击位置在窗口框外时返回 `null`，不发请求。
    - 发给 Jev 的内容（用户 2026-12-16 批准）：
      - 窗口截图，点击处画红框。
      - 用户原话，只在有文字时发：`ask()` 记下打字的原文。这个连接的语音直接发给规划模型，没有转写，这时省掉这一句，绝不发音频。
      - 动作描述，包括要输入的文字和按键。每段文字最多 200 字。
      - 不发控件名。

- [x] **步骤 1：写失败的测试**
  - `control-guard.test.js`：
    - `jev mode asks when risk ≥ threshold`：`judge` 返回 0.3、门槛 0.3 时，弹审批。
    - `jev mode skips review below threshold`：`judge` 返回 0.29 时不弹审批，但截图块对比照常进行，`patchMatches` 仍被调用。
    - `jev mode asks on judge failure`：`judge` 抛错、返回 `null` 或 `NaN` 时都弹审批。
    - `numbered selections and saved workflows still require review in jev mode`。
    - `judge sees the same frame used for the patch comparison`：断言传给 `judge` 的 `frame` 与传给 `patchMatches` 的第一个参数是同一个对象。
    - 按批准的写法另加：`a key step is judged on the window read with its own screen`、`only jev mode asks the judge, and only about reviewed steps`、`stop or takeover while Jev judges ends the step without review or input`。
  - `jev.test.js`：
    - `judgeRisk sends one risky question with the cropped window`：只请求一次，`questions` 只有 `risky`。
    - 按批准的发送内容另加：`a spoken request sends Jev no words and never the audio`、`judgeRisk sends nothing without a window or a click inside it`、`other steps are judged on the window without a marker`、`judgeRisk gives Guard no probability for bad answers or failures`、`a stopped judgment sends nothing and abandons its request`。
- [x] **步骤 2：** 运行 `node --test test/control-guard.test.js test/jev.test.js`，预期失败。
- [x] **步骤 3：** 实现。不在 `jev` 模式时，`judge` 绝不被调用，其他级别的行为保持不变（已有测试证明）。
- [x] **步骤 4：** 运行步骤 2 的命令，再运行 `npm run check`，预期通过。
- [x] **步骤 5：提交** `feat: add a Jev-judged approval level with a user threshold`

**后续修正（2026-12-17，用户批准）：**
- 修法 C：提交后的自动安全审查发现，要输入的文字是规划模型看过屏幕后写的，原样放进风险问题，屏幕上的内容就能借它改写题目，让 Jev 低估风险。改为：`jev` 模式下 `type` 步骤一律弹审批，不调用 `judge`；`judgeRisk` 遇到 `type` 返回 `null`，不发请求；动作描述里不再出现要输入的文字（取代上面"动作描述，包括要输入的文字和按键"一条）。点击、按键、录屏、复制区域仍由 Jev 判断，用户打字的原话照旧发送。设置界面的连接说明、三种语言的翻译和规格第 4、5 节同步修改。测试：`jev mode reviews every typing step without asking Jev`、`judgeRisk never sends text to type`、`a request to Jev never carries the text to type`。
- 状态提示：Jev 判断风险时，悬浮条显示 "Jev is checking this step…"（中文、韩文已翻译），从请求发出到拿到答复、出错或超时为止，之后换回这一步自己的状态（例如 "double click…"）。停止和接管时不再改状态，由停止和暂停的提示取代。没有发请求时（打字、没有窗口框、点击在窗口外、图像准备失败）不显示。实现：`JevRouter` 新增回调 `judging(active, step)`，只有 Jev 连接由 `main.js` 传入，走现有的 `status` 通道，不新开 IPC。测试：`the bar hears when a risk request starts and ends`、`after stop or takeover the bar is theirs`、`nothing is shown when nothing is sent`、`while Jev judges a step the bar says so, then shows the step again`。

### 任务 7：连接注册、设置界面与 `main.js` 接线

**文件：**
- 修改：`app/providers.js`（`names`、`slots`、`variables`、`defaults`、`reviewModes`、`saveConfig`）
- 修改：`app/main.js`
  - `connect()`：在连接类表里加上 `jev`，补上缺少密钥时的提示，并传入 `scan`、`crop`。
  - `new Guard(...)`：传入 `judge`、`riskThreshold`。
  - 设置载荷：加上 `jevRiskThreshold`。
  - 保存 `jev` 时：像 OpenRouter 一样设置 `routerAudio`。
- 修改：`app/bar.html`
  - 连接下拉框加 `<option value="jev">Jev · OpenRouter</option>`。
  - 审批下拉框加 `<option value="jev">Let Jev decide</option>`。
  - 新增门槛行 `#jevRiskThreshold`：`<input type="range" min="0.05" max="0.95" step="0.05">`，旁边配一个同步的 `<input type="number">`，再加一段说明文字。
- 修改：`app/setup.js`
  - 非 `win32` 时隐藏 `jev`。
  - 选中 `jev` 时，模型目录沿用 OpenRouter 的。
  - 第一次切到 `jev` 时，默认勾选"共享控件"，并预选审批级别 `jev`（用户 2026-12-16 批准）。
  - 门槛行只在审批级别为 `jev` 时显示。
  - 保存时提交 `jevRiskThreshold`。
- 修改：`app/i18n.js`，三个中文和韩文表都要加上新增的英文文案。
- 测试：`test/provider-environment.test.js`（或新建 `test/jev-settings.test.js`）、`test/onboarding.test.js`

**接口：**
- 使用：任务 5 的 `JevRouter`，任务 6 的 `judgeRisk`。
- 产出：
  - `saveConfig(config, prefs, storage, env, platform = process.platform)` 新增以下规则：
    - `platform !== "win32"` 时选择 `jev` 会抛错。
    - 审批级别 `jev` 只在连接为 `jev` 时有效，否则回退到 `all`。
    - 从别的连接切换到 `jev` 时，只有提交的审批级别是 `jev` 才保留，其他级别按原有规则回到 `all`；`shareControls` 按提交的值保存。预选 `jev`、勾选"共享控件"由设置界面完成（用户 2026-12-16 批准）。
    - 从 `jev` 切到别的连接时，按原有规则回到 `all`。
    - `jevRiskThreshold` 取规整到 0.05 倍数后的数字，范围 0.05–0.95；非法值保留原值，原值也没有时用 0.3。切换连接时不改它。

- [x] **步骤 1：写失败的测试**
  - 上述每条规则各写一个测试，包括 `0.33` 规整为 `0.35`、`"abc"` 保留原值、`1` 被拒。
  - 用 `onboarding.test.js` 已有的做法断言：设置界面在 `platform:"darwin"` 时没有 `jev` 选项，在 `win32` 时有。
    - 实际写在新建的 `test/jev-settings.test.js`：`onboarding.test.js` 没有加载设置界面的写法，改为把 `i18n.js`、`gateway-url.js`、`setup.js` 放进假 DOM 运行（同 `bar-preview.test.js`）。另用 `keyboard-approval.test.js` 的办法加载 `main.js`，测 `scan`、`crop`、`judge`、`riskThreshold`、保存时的 `routerAudio` 和缺少密钥的提示。只用合成密钥。
    - `reviewModes` 保持三种不变：现有测试要求它们对每个连接都有效。`jev` 只在 `saveConfig` 里为 Jev 连接放行，别的连接提交 `jev` 时按 `all` 保存。
- [x] **步骤 2：** 运行相关测试，预期失败。
- [x] **步骤 3：** 实现。`main.js` 里：
  - `judge` 写成 `(p) => live?.judgeRisk ? live.judgeRisk(p) : null`。拿不到时返回 `null`，`Guard` 就会弹审批。
  - `riskThreshold` 写成 `() => config.jevRiskThreshold ?? 0.3`。实现时先按保存规则规整（`jevThreshold(config.jevRiskThreshold) ?? 0.3`），手改的偏好文件也只能给出合法门槛。设置载荷用同一个值。
- [x] **步骤 4：** 运行 `npm run check` 和 `npm run smoke`，预期通过。
- [x] **步骤 5：提交** `feat: offer the Jev connection and approval threshold in Settings`

### 任务 8：文档与真机验证

**文件：**
- 修改：`SECURITY.md`
  - "What leaves your computer?"表格加一行 Jev · OpenRouter。
  - 新增一小节"Let Jev decide approvals"，写明：与上游"模型不能批准动作"规则的偏离；和 `clicks` 的差别（点击问得更少，可能不问就点；打字一律问；按键、录屏、截取剪贴板也可能问，而 `clicks` 从不问这些，用户 2026-12-17 定）；出错一律审批；想逐次确认就切回 `all`。
- 修改：`docs/costs.md`、`docs/latency.md`，各加一行 Jev 的实测数字（来自规格中的试验结果）。`docs/costs.md` 只写请求次数和说明，不写金额（用户 2026-12-17 定）。
- 修改：`docs/commands.md`，第 155、161 行各补一句：选 Jev 连接时预选"Let Jev decide"并打开共享控件（用户 2026-12-17 批准）。
- 修改：规格，第 4 节写给 `SECURITY.md` 的那句说法和定案对齐（用户 2026-12-17 批准）。

- [x] **步骤 1：** 写文档，然后检查链接能打开。
  - 说明：只核对了仓库内的相对链接和锚点；外部网址只核对写法，没有联网打开（2026-12-17 的安排）。
- [x] **步骤 2：** 运行 `npm run check` 和 `npm run smoke`，预期全部通过。
- [x] **步骤 3：提交** `docs: document the Jev connection and approval level`
- [x] **步骤 4：真机验证（先征得用户同意，用用户自己的密钥）**
  - 确认 `video.videoWidth` 等于 2880，也就是视频流是物理分辨率；不是的话停下汇报。
  - 用画图、计算器、设置各跑两条中文指令，例如"计算器上按 7 加 8 等于"和"打开夜间模式"。
  - 记录：每步走的是按名字查找还是 Jev、每步耗时、弹了几次审批、有没有点错。
  - 实测按名字查找（PowerShell）的中位耗时。超过 500 ms 就在汇报里单独提出，不在本计划里修改。
  - 情况（2026-12-17）：只完成了一部分。第 1 轮受阻后停下，用户决定先汇报。
    - `video.videoWidth` 为 2880（看的是内置 `screenshot` 截得的图片宽度）。
    - 卡住的原因：每次读控件都超过 `app/controls/windows.js` 的 1850 ms 上限，既拿不到控件，也拿不到窗口框。所以没有走到按名字查找，也没有调用 Jev。点击步骤一律"找不到"，没有点错。
    - 按名字查找的中位耗时：Opensky 里 4 次读取全部在上限处超时；单独测了 6 次，中位约 1.7 s，其中启动 PowerShell 和编译 C# 约占 1.17 s。超过 500 ms，已在汇报里单独提出。
    - 只跑了计算器的"计算器上按 7 加 8 等于"（2 次）和一次打字。打字弹了 1 次审批，弹窗完整显示了文字，没有请求 Jev。画图没有跑。
    - 用户 2026-12-17 决定跳过设置，因为设置窗口会把账户名和邮箱截进发给模型的截图。
    - 读控件太慢由新增的任务 9 处理。任务 9 完成后，先征得用户同意，再重跑本步骤。
  - 重跑（2026-12-17，任务 9 之后，用户同意）：只在计算器和画图里跑，跳过设置。
    - 读控件 40 次，没有超时，中位 38 ms（25–642 ms）。计算器每次 0 个控件，画图 0–2 个，所以没有一次是按名字找到的：25 次点击都由 Jev 定位，另有 2 次 Jev 找不到。
    - 第 1 轮（敏感操作前询问）：第 1、3、4 条成功。第 2 条失败：批准后、按键前被"目标已更改"拦下，键没有按出去。审批弹了 8 次。用户没有报告点错。
    - 第 2 轮（由 Jev 判断，门槛 0.05）：没有跑完，只在计算器里跑了"7 加 8"的几种说法。点击的风险值在 0.01–0.03，都没有弹审批。有 2 次点到一半，Jev 找不到下一个按钮，就停了。另有一条指令是在"从不询问"下跑的，不在约定之内。
    - 第 3 轮（门槛 0.3）：只做了两项检查。打字两次都直接弹审批，没有请求 Jev。清除历史记录时，点击和快捷键的风险值是 0.91 和 0.50，都弹了审批，用户两次都点了允许（原计划点取消）。
    - 每次由 Jev 定位的点击都要再走一轮规划，所以一次点击要 5–9 s。用回车提交时，常被判为"你已接管操作"；用鼠标点发送更稳。
- [x] **步骤 5：** 把真机结果写进汇报，汇报内容包括：用户可见的效果、跑过的测试、未测的平台、剩余风险。
  - 说明：汇报的只是步骤 4 已跑部分的结果。重跑后要再汇报一次。
  - 重跑的结果已在 2026-12-17 汇报。

### 任务 9：读控件改用常驻辅助进程

起因是任务 8 步骤 4 读控件太慢。用户 2026-12-17 批准，并决定点控件前的复核（`matches`）也走常驻进程。设计见规格第 7 节。

**文件：**
- 修改：`app/controls/windows.js`
  - 新增常驻脚本：原脚本从开头到 C# 结束的部分逐字不变，后面接一段只读的循环。
  - 新增 `residentReader()`：管理唯一的常驻进程，以及请求队列、编号、超时、取消、重启和退避。
  - `snapshot` 和 `matches` 改走常驻进程。新增 `warm()`、`dispose()`，不导出 `close()`。
  - `openHelper(start, source = script)`：多一个可选参数。`press` 照旧调用 `openHelper(start)`。
  - 不改：`run()`、`press` 和原脚本；角色过滤、数量和时间上限；`item()`、`snapshotData()`、`sameTarget()`。
- 修改：`app/controls/platform.js`：新增 `Access#warm()`、`Access#dispose()`。
- 修改：`app/main.js`：`show()` 里调用 `guard.access.warm?.()`，`cleanup()` 里调用 `guard.access.dispose?.()`。
- 修改：`SECURITY.md`，在"Active window controls"那段后面新增一段。
- 修改：规格，新增第 7 节，并改第 6 节、"测试"和"实现者需要知道的取舍"里的相关说法。
- 修改：`AGENTS.md`，加一条例外，并改"不要碰"里 `windows.js` 那一条。条文要由用户直接确认后再改。
- 测试：新建 `test/windows-resident.test.js`；修改 `test/windows-controls.test.js`、`test/control-guard.test.js`。

**接口：**
- 产出：
  - Windows 适配器：`snapshot(options)`、`matches(options)` 的参数和返回值不变；`press(options)` 不变；新增 `warm()`、`dispose()`。
  - `Access#warm()` 调用适配器的 `warm?.()`。`Access#dispose()` 先调用 `close()`，再调用适配器的 `dispose?.()`。没有适配器，或者适配器没有这两个方法时，什么也不做。

- [x] **步骤 1：写失败的测试**
  - `test/windows-resident.test.js`，用假子进程，需要时用模拟计时器：
    - 一个进程服务多次读取，只编译一次。`warm()` 只启动，不读取。请求只含编号、PID、窗口令牌和中心点。
    - 读取要等 `ready`。过期的请求不会再写进辅助进程。启动只受 15 s 上限约束。
    - 正在读的请求超时或被取消：立即返回，杀掉进程，在后台重启，不算失败。排队中的请求被取消，不杀进程。
    - 空闲时调用 `Access.close()` 不碰辅助进程，正忙时调用会杀掉它。
    - 被杀掉的旧进程之后的输出和事件，不影响新进程，也不算失败。
    - 协议错误都会杀进程：编号不对、没有请求时来的行、第二个 `ready`、坏 JSON、超长的行（包括还没有换行的部分）。按换行分行，只去掉一个回车。
    - 校验应答时出错，和原来每次开进程时一样：这次读取失败，杀掉进程。错误不会逃出 stdout 的处理函数。
    - 失败和退避：第 1 次马上重启，之后依次等 1、5、30、60 s，不用计时器重启。`ready` 之前退出算失败。格式正确的应答让失败次数清零。
    - `dispose()` 可以重复调用，之后不再启动。
    - 启动参数不变。子进程环境的键集合恰好等于白名单。用例放的是合成的 `OPENSKY_SYNTHETIC_API_KEY`，不碰 `OPENROUTER_API_KEY`。
    - 常驻脚本的前半段和原脚本逐字相同，循环里没有 `Press(` 和 `invoke`。原脚本的 SHA-256 不变。`press` 仍用自己的进程，常驻进程正忙也拖不住它。
    - 只在 Windows 上跑：启动真实的 `powershell.exe`，但先把唯一读窗口的那句换成 `throw 'offline'`。确认它编译后输出 `ready`，再按编号回答四个请求（第四个带 `press`），全部回 `null`。
    - `main.js` 接线：用 `keyboard-approval.test.js` 的办法加载。`show()` 调用 `warm`；`cleanup()` 调用两次，两次都调用 `dispose`；没有这两个方法的 `Access` 也不出错。
  - `test/windows-controls.test.js`：
    - 快照和 `matches` 的用例改用常驻进程的假子进程：先 `ready`，请求带编号。
    - "compares the entire control"拆成 `matches` 和 `press` 两半。
    - 新增 `Windows matches only the same control in the same window`。
    - 点按的用例不改。
  - `test/control-guard.test.js`：新增 `Access forwards warm and dispose, and dispose stops the pending read first`。
- [x] **步骤 2：** 运行 `node --test test/windows-resident.test.js test/windows-controls.test.js test/control-guard.test.js`，预期失败。
  - 结果：71 个用例中 33 个失败，原因都是还没有常驻进程：没有 `warm`、`dispose`，请求也不带编号。
  - 审查实现时补了一个用例 `an error while checking a reply fails the read and ends the helper`。它也先失败了：校验应答时抛出的错误逃出了 stdout 的处理函数。改好后通过。
- [x] **步骤 3：** 实现上述改动。
- [x] **步骤 4：** 再跑步骤 2 的命令，然后运行 `npm run check`，预期通过。
  - 结果：步骤 2 的命令 72 个用例全部通过。`npm run check` 共 701 个用例：699 个通过，0 个失败，2 个跳过（本机缺 PyGObject/GStreamer 和符号链接权限，与本任务无关）。
- [x] **步骤 5：** 征得用户同意后，运行 `npm run smoke`。
  - 结果（2026-12-17，用户同意后只跑了一次）：通过，用时约 9.4 s。运行期间出现过 1 个常驻辅助进程，父进程是 electron；smoke 结束后，没有残留的 electron 进程或辅助进程，工作区也没有多出文件。smoke 最后调用 `app.exit()`，不会发出 `will-quit`，所以这次看不出辅助进程是由 `dispose()` 结束的，还是在主进程退出后由 Windows 结束的。
- [x] **步骤 6：提交** `feat: keep one Windows control-reading helper running`（代码、测试，以及本计划里任务 9 的说明和勾选）
- [x] **步骤 7：提交** `docs: describe the resident Windows control reader`（`SECURITY.md`、规格）
- [x] **步骤 8：提交** `docs: record the approved exception for the resident control reader`（`AGENTS.md`，在用户直接确认条文之后）
  - 用户 2026-12-17 直接确认了条文。同一个提交还在"Jev 判断"那条例外的约束里补了一句"打字一律弹审批，要输入的文字不发给 Jev"，也经用户确认。
- [x] **步骤 9：** 推送到 `origin jev-client`。
- [x] **步骤 10：** 征得用户同意后，重跑任务 8 的步骤 4（用户已决定跳过设置）。记录这几项：读控件的耗时、第一次读取是否发生在辅助进程就绪之后、`press` 的耗时，以及空闲时 `powershell.exe` 的内存。然后用实测的内存更新 `SECURITY.md` 里的估计。
  - 结果（2026-12-17，用户同意后重跑）：辅助进程在显示悬浮条时启动，1.5 s 后就绪。40 次读取都发生在就绪之后，中位 38 ms，最长 642 ms（第一次），没有超时，也没有重启。这次没有点击走无障碍点按，所以 `press` 的耗时没有测到。空闲时 `powershell.exe` 的内存测了 3 次：工作集 76.5–97.0 MB，私有 57.0–67.0 MB。退出后没有残留进程。`SECURITY.md` 的估计已按此更新，`docs/latency.md` 也补了这次的实测数字。
