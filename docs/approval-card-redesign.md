# 审批卡片重设计 Spec

- 状态：已确认，待实现
- 日期：2026-12-10
- 范围：`ToolApproval` 渲染的全部审批类型：网络（`sandboxApproval` + network）、文件（`sandboxApproval`）、脚本（`scriptApproval`）、MCP（`mcpApproval`）、编辑（`editApproval`）。对话面板（`ConversationPane`）和 Dex（`Dex`）两个入口共用同一套。
- 不在范围：大纲确认门（`pptx_outline_gate`）、普通问答（`allowFreeform: true` 的问题）、权限模式菜单（`dx.composer.approval*`）。

## 1. 背景与问题

现状（见 `apps/shell/src/shell/chat/ToolConversationNodes.tsx` 中的 `ToolApproval`，样式在 `apps/shell/src/shell/styles/product.css` 的 “Humanized ToolApproval card” 段）：

1. 卡片夹在对话流中，对话一长就被滚走；和其他卡片外观接近，不容易注意到。
2. 文案是硬拼的：`${purpose} — ${summary}`，例如 “Check the official update — OfficeDex wants to check online sources once to finish this task.”，读起来重复。
3. 按钮文案过长（“Allow once and continue” / “Reject this network request”），窄面板里两个按钮会上下换行，宽度也不一致。
4. 底部的分割线 + “Technical details” 显得重，占用高度。
5. 审批期间输入框会拦下消息并提示 “pick an option”（`apps/shell/src/services/agent.ts` 中的 `shell.service.question.pickOption`），用户无法直接用文字改方向。
6. 审批一旦处理，`gate.resolved` 会把 `task.question` 清空（`packages/harness-core/src/projection.ts`），对话流中不留任何痕迹。

## 2. 已确认的决策

| # | 决策点 | 结论 |
|---|---|---|
| D1 | 范围 | 统一重设计全部审批类型 |
| D2 | 位置 | 待审批时卡片**固定在底部输入框正上方**（不随对话滚动）；处理后对话流中只留一行记录 |
| D3 | 输入框 | 审批期间输入框保持可用；**打字发送 = 拒绝并附带新指示**；卡片上提示“或直接告诉 OfficeDex 怎么做” |
| D4 | 按钮 | 一行、靠右：`拒绝`（次要）+ `允许`（主按钮）。有 `approve-turn` 选项时，在主按钮右侧做下拉箭头（分裂按钮），下拉项是“本轮内都允许”。按类型只换动词，“仅本次”写在说明里 |
| D5 | 文字层级 | 标题 = 固定问句 · 第 2 行 = 模型给的用途 · 第 3 行灰字 = 影响范围。没有用途时省略第 2 行。不再使用破折号拼接 |
| D6 | 视觉 | 中性白底、细边框、轻投影（与输入框区分）；图标放进浅色圆底；主按钮沿用现有黑色 `dx-primary`；高风险 = 琥珀色边框 + 警示徽标，主按钮不变红 |
| D7 | 详情 | 按钮行左侧放文字链接 `详情`（去掉分割线），点击后在卡片内展开；卡片最高约为面板高度的 50%，内容区滚动，按钮行始终固定在底部可见 |
| D8 | 键盘 | 卡片出现时不抢焦点；焦点**不在**输入框时：⌘↩（macOS）/ Ctrl↩（Windows）= 允许，Esc = 拒绝；按钮上显示快捷键提示 |
| D9 | 处理后记录 | 对话流中一行灰字：图标 + “已允许联网 · 查看官方更新” / “已拒绝联网” / “已应用到 xxx.docx”，可展开查看当时的技术细节 |
| D10 | 打字拒绝的语义 | 把这段文字作为**拒绝理由**传给模型（模型看到的工具结果为“用户拒绝了这次请求，并说：…”），模型在**同一轮**中继续；对话中这段文字仍显示为一条用户消息 |

```mermaid
flowchart LR
  G["gate.requested"] --> D["ApprovalDock 固定在输入框上方"]
  D -->|"点允许 / ⌘↩"| A["gate.resolved 结果为 approve"]
  D -->|"点拒绝 / Esc"| R["gate.resolved 结果为 reject"]
  D -->|"在输入框打字发送"| RT["gate.resolved 结果为 reject，附带文字"]
  A & R & RT --> L["对话流中的 ApprovalRecord 一行"]
  RT --> M["模型拿到拒绝理由，同一轮继续"]
```

## 3. 详细设计

### 3.1 组件结构

- `ApprovalDock`（新增，建议放在 `apps/shell/src/shell/chat/ApprovalDock.tsx`）：由现有 `ToolApproval` 演化而来，负责待审批的卡片。在 `ConversationPane.tsx` 和 `dex/Dex.tsx` 中挂在输入框（composer）正上方，作为 composer wrap 的一部分：
  - 只在当前会话的当前任务满足 `task.status === "awaiting-review"`，且 `task.question` 属于 5 种审批类型时渲染。
  - 不再在 `AgentRun.tsx` 的对话流节点中渲染待审批卡片。
- `ApprovalRecord`（新增）：对话流中的一行记录，替换 `AgentRun.tsx` 中 `editApproval / scriptApproval / sandboxApproval / mcpApproval` 节点对应的渲染。待审批时对话流中**不**重复显示卡片。
- 抽出纯函数 `describeApproval(kind, question, locale, t)`，返回 `{ icon, title, purpose?, scope, verb, highRisk, files, examples, changes, details }`，供 Dock 和 Record 共用，并单独写单测。

### 3.2 文案

以下 key 都放在 `packages/ui-shared/src/renderer/i18n/shellWorkspace.ts`（en 与 zh 两段）中，并同步补齐 `de.json / es.json / fr.json / ja.json`。现有 key 可以改写或删除；删除前用 `git grep` 确认没有其他引用。

| 位置 | en | zh |
|---|---|---|
| 网络标题 | Allow internet access? | 允许联网？ |
| 文件标题 | Allow file access? | 允许访问文件？ |
| 脚本标题 | Run helper script? | 运行辅助脚本？ |
| MCP 标题 | Use {name}? | 使用 {name}？ |
| 编辑标题 | 保留现有 editTitle / writeFileTitle / overwriteFileTitle | 同左 |
| 用途行 | Purpose: {purpose} | 用途：{purpose} |
| 网络范围 | This time only. The script can reach any website. | 仅本次。脚本可访问任意网址。 |
| 网络 + 文件范围 | This time only. The script can reach any website and read the files below. | 仅本次。脚本可访问任意网址，并读取下列文件。 |
| 文件范围 | This time only. Access files outside this project. | 仅本次。访问项目外的文件。 |
| 脚本范围 | This time only. Runs locally in this project. | 仅本次。在本项目内本地运行。 |
| MCP 范围 | This time only. Sends data to an external tool. | 仅本次。会向外部工具发送数据。 |
| 编辑范围 | 沿用 `formatEditSummary` 的结果 | 同左 |
| 主按钮：网络 / 文件 / 脚本 / MCP | Allow | 允许 |
| 主按钮：编辑 | Apply | 应用 |
| 主按钮：覆盖写入 | Overwrite | 覆盖 |
| 次要按钮 | Don't allow | 拒绝 |
| 下拉项 | Allow for rest of this turn | 本轮内都允许 |
| 详情链接 | Details / Hide details | 详情 / 收起详情 |
| 输入提示 | Or tell OfficeDex what to do instead | 或直接告诉 OfficeDex 怎么做 |
| 高风险徽标 | High impact | 高影响 |
| 记录：允许 | Allowed internet access · {purpose} 等，按类型区分 | 已允许联网 · {purpose} 等 |
| 记录：拒绝 | Declined internet access | 已拒绝联网 |
| 记录：拒绝并附带文字 | Declined · “{reason}” | 已拒绝 ·“{reason}” |
| 记录：编辑 | Applied to {name} / Didn't apply to {name} | 已应用到 {name} / 未应用到 {name} |

记录行按类型给出对应的动词（联网 / 文件访问 / 辅助脚本 / {name} / 编辑）。用途为空时省略 “· {purpose}”。

### 3.3 视觉与布局

- 遵守 `apps/shell/src/shell/tokens.css` 和 `CLAUDE.md` 中的 UI 约束，只用现有 token（`--dx-line`、`--dx-surface`、`--dx-canvas`、`--dx-muted`、`--dx-text`、`--dx-warn-line` 等），不引入新色值。确实需要新 token（例如琥珀色）时，在 `tokens.css` 中按现有方式添加，并同时提供暗色主题的值。
- 卡片：圆角 10px，1px `--dx-line` 边框，背景 `--dx-surface`，轻投影（参考 `.dx-agent-jump` 现有的 `box-shadow` 写法），与输入框之间留 8px 间距，宽度与 composer 对齐。
- 头部：28px 浅色圆底（`--dx-canvas`）+ 16px 图标；标题 14px / 600；高风险时徽标靠右。
- 正文：用途行 13px `--dx-text`；范围行 12–13px `--dx-muted`；文件 chip、examples、diff 沿用现有样式。
- 底部行：`display:flex; justify-content:space-between; align-items:center`。左侧是 `详情` 文字按钮和“或直接告诉 OfficeDex 怎么做”提示（窄宽度时隐藏提示，不隐藏详情）；右侧依次是 `拒绝`（`dx-btn`）、`允许`（`dx-btn dx-primary`，有 `approve-turn` 时带分裂下拉）。按钮高 32px，不换行。
- 快捷键提示：按钮内放小号 `--dx-muted` 文本（`⌘↩` / `Esc`；Windows 显示 `Ctrl↩`），窄宽度时隐藏。
- 高度：`max-block-size: min(50%, 420px)`（相对对话面板），头部和底部行固定，中间内容区 `overflow:auto`。
- 高风险：边框颜色为琥珀色 token，徽标使用琥珀色的边框和文字。
- 待审批时不再显示对话流中的旧卡片样式；同时清理 `product.css` 中已经无用的 `.dx-approval-tech` 等规则。

### 3.4 交互

- 点击按钮后进入 pending 状态，两个按钮都禁用，主按钮显示 loading；保留现有 `submitting` ref 防重复提交。
- 分裂按钮下拉：用现有 popup 写法实现（参考 `.dx-agent-details[data-popup-open]` 相关代码），需支持键盘（Enter / 空格打开，方向键选择，Esc 关闭且**不**触发拒绝）、点击外部关闭，并设置 `aria-haspopup` 和 `aria-expanded`。
- 快捷键：在 Dock 所属的面板根节点上监听 `keydown`。`document.activeElement` 位于 textarea / input / contenteditable 中，或下拉菜单打开时，不处理；否则 ⌘↩ / Ctrl↩ 触发主操作，Esc 触发拒绝。两个面板（对话面板和 Dex）同时显示时，只响应包含焦点的那个面板。
- 卡片出现时不移动焦点；用 `aria-live="polite"` 区域播报标题。卡片使用 `role="group"`，并用 `aria-labelledby` 指向标题。
- 详情展开状态只在组件内保存；切换到下一个审批时重置。

### 3.5 打字发送 = 拒绝并附带文字（D3 / D10）

- Shell：`apps/shell/src/services/agent.ts` 的发送逻辑中，当前待处理的问题是审批类（5 种 kind，`allowFreeform: false`）时，不再发出 `shell.service.question.pickOption` 通知，而是调用 `service.answer({ optionId: "reject", text })`。其他 `allowFreeform: false` 的问题（例如大纲确认）保持原行为。
- 协议 / harness：`packages/harness-core/src/queue.ts` 等处理 reply 的位置要允许 `optionId === "reject"` 时附带 `text`；`gate.resolved` 事件的 payload 新增可选字段 `reason`（或沿用 `answer`，二选一，在 contracts 中写明）。
- Host：`apps/host/src/agent-scripts.mjs`、`agent-files.mjs`、`agent-mcp.mjs`、`editor-agent.mjs` 以及 `packages/harness-tools/src/script-tools.mjs` 中审批被拒绝的路径，要把模型看到的工具结果改为包含用户原话（例如 `User declined this request and said: "<text>"`；没有文字时保持原有拒绝结果）。模型在同一轮中继续，**不**结束该轮。
- 投影：带文字的拒绝在 `messages` 中追加一条 `role: "user"` 的消息（文本为用户原话），用于显示在对话中；记录行同时显示 `已拒绝 ·“{reason}”`。注意不要和 queue 机制重复追加。
- 现有的 `task.networkDeclined` 逻辑保持不变（带文字拒绝联网时同样置位）。

### 3.6 审批历史（D9）

- `packages/contracts/src/uiPort.ts`，以及它在 `apps/shell/src/shared/uiPort.ts` 中的那份，在 `AgentTask` 上新增：

  ```ts
  resolvedApprovals?: Array<{
    gateId: string;
    kind: string;                 // question.kind
    approvalScope?: AgentQuestion["approvalScope"];
    details?: AgentQuestion["details"];
    optionId: string;             // "approve" | "approve-turn" | "reject" | ...
    reason?: string;              // 打字拒绝时的原话
    resolvedAt: string;
  }>;
  ```

- `packages/harness-core/src/projection.ts` 处理 `gate.resolved` 时，在清空 `task.question` 之前，把审批类问题追加到 `resolvedApprovals`。`session-store.ts` 等做持久化校验的地方要能接受新字段（可选字段，兼容旧数据）。
- `AgentRun.tsx` 中，对话流的审批节点改为根据 `resolvedApprovals` 中对应的 `gateId` 渲染 `ApprovalRecord`；如果节点和记录的对应关系目前不存在，以 `gateId` 或 question id 关联，并在实现说明中写清楚。

## 4. 验收标准

1. 网络审批：卡片固定在输入框上方；对话很长并向上滚动时卡片仍然可见；标题、用途、范围三层显示正确；没有破折号拼接。
2. 宽 360px 的面板中，`拒绝` 和 `允许` 在同一行、不换行；`详情` 链接可见。
3. 编辑审批同时提供 approve 和 approve-turn 时，主按钮为“应用”并带下拉，下拉中有“本轮内都允许”，且可以用键盘操作。
4. 覆盖写入的审批：主按钮为“覆盖”，卡片为琥珀色边框，并显示“高影响”徽标。
5. 内容很长（大段 diff 或脚本源码）时，卡片高度不超过面板的约 50%，内容区可滚动，按钮行始终可见。
6. 焦点不在输入框时，⌘↩ 允许、Esc 拒绝；焦点在输入框时这两个键不触发审批；下拉打开时按 Esc 只关闭下拉。
7. 审批期间在输入框发送“不用联网，用我粘贴的内容”：卡片消失；对话中出现这条用户消息，以及一行 `已拒绝 ·“…”`；模型在同一轮中收到拒绝理由并继续。
8. 点击允许或拒绝后，对话流中留下对应的一行记录，可展开查看当时的技术细节；刷新或重开会话后记录仍在。
9. 对话面板和 Dex 两个入口行为一致。
10. 暗色主题下对比度正常；en 和 zh 文案正确，de / es / fr / ja 都有对应翻译。

## 5. 测试要求

- 更新已有测试：`apps/shell/src/shell/chat/AgentRun.test.tsx`、`e2e/v2-conversation-progress.spec.ts`、`apps/host/test/agent-scripts-electron.mjs`，以及其他依赖旧文案、旧 DOM 位置或旧 `pickOption` 行为的测试（用 `git grep` 查找）。
- 新增测试：
  - `describeApproval` 的单测，覆盖 5 种类型、有无用途、高风险。
  - `ApprovalDock` 的组件测试：按钮文案、分裂下拉、快捷键（包括焦点在 textarea 时不触发）、pending 状态下的禁用。
  - projection 测试：`resolvedApprovals` 的追加，带文字拒绝时追加用户消息，`networkDeclined` 的置位。
  - harness / host 测试：带 `text` 的拒绝能到达模型看到的工具结果。
  - i18n：新 key 在所有语言中存在（现有的 `shellDictionaries.test.ts` / `i18n.test.ts` 应能覆盖）。
- 必须通过：`npm run typecheck`、`npm test`。能运行的话补跑 `npm run test:e2e` 中的相关用例；跑不了要说明原因。

## 6. 建议实施顺序

1. **阶段 A：纯界面**。`describeApproval`、`ApprovalDock`、在两个面板中挂载、新样式、文案和 i18n、详情、快捷键、分裂按钮。对话流中待审批的卡片先移除，记录行暂时只渲染已有信息。
2. **阶段 B：数据层**。contracts 中的 `resolvedApprovals` + projection + `ApprovalRecord` 完整版；打字拒绝（shell → harness → host → 模型）。
3. 每个阶段结束都要跑完 typecheck 和测试，并保持通过。
