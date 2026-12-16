# 会话级审批放行与权限胶囊优化 Spec

- 状态：已确认，待实现
- 日期：2026-12-16
- 背景：当前 `Allow for rest of this turn`（`approve-turn`）仅绑定单个 `turnId`，用户在对话中点完一次后，下一轮发新消息（如「22 行可以加上最大值吗？」）仍会重新弹窗，且仅支持 `edit_review`。同时窄侧栏（`<410px`）下左下角权限按钮隐藏了文字，分裂菜单向上弹出也会遮挡审批卡片标题。
- 参考：Codex（会话/工具级放行 + 清晰边界）与 Antigravity（显式策略胶囊 + 安全分级）。

## 1. 核心决策（已与产品确认）

1. **职责分层**：
   - **审批卡片分裂下拉**：将单轮 `Allow for rest of this turn` 升级为 **会话级放行（本对话内都允许）**。下拉保持极简 **1 项**，不暗改项目级默认模式。
   - **左下角权限胶囊（Composer）**：负责项目级权限模式（`ask` / `auto` / `full`），同时集中展示与撤销**当前会话的临时放行项**。
2. **支持会话级放行的 3 类操作**：
   - **常规编辑（`routine_edits`）**：非高风险的 DOCX/XLSX/PPTX 文档编辑（`edit_review`）以及非覆盖式项目内写文件（`write_file`，`overwrite !== true`）。
     - 依然逐次确认：`highRisk` 编辑（删除行/列、大批量修改、覆盖写入等）以及用户提示词中显式要求先审阅（`editPolicy(text).review`）。
   - **本地无网脚本（`local_scripts`）**：项目内无网络、无外部文件提权的本地脚本（`!action.escalation && !exception`）。
     - 依然逐次确认：联网脚本（`script_run_with_network`）、项目外文件访问/提权（`script_run_with_file`），或项目文件权限快照（`grant`）发生变化。
   - **同名 MCP 工具（`mcp`）**：精确到具体 `server + tool`，并绑定 `entry.binding`（包含连接配置与 revision）。
     - 依然逐次确认：同 Server 的其他工具、其他 Server 的工具，或当前 MCP Server 配置/连接发生变更（`binding` 变化自动失效）。
   - **严格保持单次确认（不显示分裂下拉）**：高风险编辑、覆盖文件、联网请求、项目外文件访问。
3. **持久化与生命周期**：
   - 随会话事件流（`harness-core` session journal）持久化：切走再切回或重启 App 后仍然生效，并在左下角权限胶囊可见、可随时撤销。
   - 兼容历史日志中已有的 `approve-turn` 事件（继续按单轮语义回放，不破坏旧会话）。
4. **窄栏可见性与防遮挡修复**：
   - 左下角权限按钮在窄侧栏（`<410px`）下保留极简短标签（如 `询问` / `自动` / `完全`，en: `Ask` / `Auto` / `Full`），不再完全隐藏为纯图标。
   - 当本对话存在至少 1 项有效会话级放行时，权限按钮展示状态指示点/高亮态；点开菜单顶部展示「本对话已放行」分组，支持逐项收回或一键「恢复每次询问」。
   - 修复分裂按钮菜单向上弹出遮挡审批卡片标题的问题：改为优先向下（composer 方向）展开（`side: "below"`，若视口不足再自动翻转）。

## 2. 协议与数据层设计

### 2.1 会话级授权模型（`SessionApprovalGrant`）
在 `packages/contracts/src/approval.ts`（或共享 contracts 模块）与 `packages/contracts/src/uiPort.ts`（及 `apps/shell/src/shared/uiPort.ts`）中定义：

```ts
export type SessionGrantScope = "routine_edits" | "local_scripts" | "mcp";

export interface SessionApprovalGrant {
  key: string;                 // 唯一键，如 "routine_edits" | "local_scripts" | "mcp:<serverId>:<toolName>"
  scope: SessionGrantScope;
  label: string;               // 展示名（如 MCP 工具名；常规编辑与本地脚本可由前端按 scope i18n）
  serverId?: string;
  serverName?: string;
  toolName?: string;
  binding?: string;            // MCP 配置绑定摘要 / 本地脚本 grant 快照摘要，变化则自动失效
  grantedAt: number;
}
```

### 2.2 事件流扩展
- `packages/contracts/src/session-events.ts`：
  - `gate.resolved` 保持兼容，审批选项采用稳定 `optionId`（如常规编辑 `"approve-session"`、本地脚本 `"approve-script-session:<hash>"` 或统一的 `approveSessionOption`、MCP `"approve-mcp-session:<hash>"`），并在 `gate.requested` 的 `question.approvalScope` 中包含足够的元数据（`scope` / `serverId` / `serverName` / `toolName` / `grantKey` / `grantBinding`）供事件溯源推导当前有效授权。
  - 新增撤销事件：
    ```ts
    "approval.revoked": { grantKey?: string; revokedAt?: number }; // grantKey 省略表示清空当前会话全部临时放行
    ```
  - 同步更新 `packages/harness-core/src/session-store.ts` 的 schema 校验。
- `packages/harness-core/src/projection.ts`（以及共享纯函数 `deriveSessionGrants(events)`）：
  - 按事件顺序重放 `gate.requested` + `gate.resolved` + `approval.revoked`，产出当前会话有效的 `SessionApprovalGrant[]`。
  - 注意：`compaction.applied` 不应抹掉会话级授权状态（与 `events` 完整重放保持一致）。
  - 在投影的 `AgentTask`（以及会话快照）上暴露 `sessionGrants?: SessionApprovalGrant[]`。
  - `deriveModelMessages` 无需为 `approval.revoked` 注入模型消息。

### 2.3 Host 审批判定与撤销 API
- **统一判定**：
  - `apps/host/src/editor-agent.mjs`：`editReview` 检查 `routine_edits` 会话放行（仅在 `!prior && !explicitReview && !highRisk` 时生效；同时保留对历史同轮 `approve-turn` 的向后兼容）。非高风险 `ask` 模式下，提供 `approveOptions: ["approve", "approve-session"]`。
  - `apps/host/src/agent-files.mjs`：`write_file` 在 `!args.overwrite` 且 `mode === "ask"` 时，检查 `routine_edits` 会话放行，并在弹窗中提供 `approve-session` 选项（与文档常规编辑共用 `routine_edits` 放行）。`overwrite === true` 保持高风险单次确认。
  - `apps/host/src/agent-scripts.mjs`：本地无网无提权脚本（`!action.escalation && !exception`）在 `mode === "ask"` 时，检查 `local_scripts` 会话放行（且绑定当前 `snapshot` 或 `folderId` grant 一致），并在弹窗中提供会话放行选项。联网与外部文件提权严格保持单次确认。
  - `apps/host/src/agent-mcp.mjs`：在非 `full` 模式下（包括 `ask` 和 `auto`），检查 `mcp:<config.id>:<entry.name>` 的会话放行且 `binding === entry.binding`（配置或 revision 变更即自动失效），并在弹窗中提供会话放行选项。
- **撤销接口**：
  - `apps/host/src/sessions.mjs` 新增端点（例如 `POST /v1/sessions/:id/approval-grants/revoke`，body `{ grantKey?: string }`），向 session store 追加 `approval.revoked` 事件并广播更新。
  - 经由 `apps/shell/src/services/hostSessions.ts`、`apps/shell/src/services/agent.ts`、`apps/shell/src/shell/agent/AgentContext.tsx` 暴露 `revokeApprovalGrant(grantKey?: string)`。

## 3. UI 与交互设计

### 3.1 审批卡片（`ApprovalDock.tsx` + `describeApproval.ts`）
- 识别会话放行 option（`approve-session` 或前缀匹配的 session option），不再硬编码只认 `"approve-turn"`。
- 仅在有会话放行 option 时显示分裂下拉按钮（`data-split="true"`），下拉菜单固定 **1 项**：
  - 常规编辑：`Allow routine edits in this chat` / `本对话内允许常规编辑`
  - 本地无网脚本：`Allow local scripts in this chat` / `本对话内允许运行本地脚本`
  - MCP：`Allow {tool} in this chat` / `本对话内允许使用 {tool}`
- 下拉定位改为 `{ side: "below" }`（配合 `layers.tsx` 视口边界保护，避免盖住卡片顶部标题）。
- 对话流中的 `ApprovalRecord` 正常记录本次已允许/已应用。

### 3.2 权限胶囊（`Composer.tsx` + `product.css`）
- 按钮文字：窄栏（`<410px`）不再 `display: none` 隐藏 `span`，改为使用极简短词（en: `Ask` / `Auto` / `Full`，zh: `询问` / `自动` / `完全`），宽栏继续展示完整文案。
- 激活状态点：当当前会话存在有效 `sessionGrants`（且项目模式尚未覆盖该放行，或存在 MCP 放行）时，在胶囊上显示细微状态点（`data-has-session-grants="true"`）。
- 菜单结构：
  - 当 `sessionGrants.length > 0` 时，顶部增加「本对话已放行 / Allowed in this chat」分区：
    - 每条放行项显示名称与「收回 / Revoke」副说明，点击即调用 `revokeApprovalGrant(grant.key)`。
    - 多项或任意项时提供「恢复每次询问 / Reset all chat approvals」，点击调用 `revokeApprovalGrant()`。
    - 分割线下方为原有项目级模式单选项（`Ask for approval` / `Approve for me` / `Full access`）。

### 3.3 国际化（i18n）
- 同步更新 `packages/ui-shared/src/renderer/i18n/shellWorkspace.ts`（en / zh）及 `de.json`、`es.json`、`fr.json`、`ja.json`。

## 4. 验收标准与测试要求

1. **跨轮放行（核心场景）**：在 `ask` 模式下，Turn 1 点击「本对话内允许常规编辑」后，Turn 1 剩余常规步骤和 Turn 2 新消息的常规表格修改均**零弹窗自动执行**。
2. **高风险拦截**：同一对话中 Turn 3 触发删除行（或 `overwrite: true`）仍弹出高影响审批卡，且**无**分裂下拉按钮。
3. **三类独立作用域与安全失效**：
   - 本地无网脚本放行后跨轮自动运行；联网脚本与项目外文件脚本仍强制单次审批。
   - MCP 工具 A 放行后，同对话再次调用工具 A 自动执行，调用工具 B 仍弹窗；若 MCP Server 配置/revision 变更，工具 A 自动失效并重新弹窗。
4. **持久化与撤销**：刷新/重启恢复会话后 `sessionGrants` 仍在；通过左下角权限胶囊撤销后，下一轮常规编辑重新弹出审批卡。
5. **窄栏与防遮挡 UI**：窄栏（`<410px`）下左下角权限胶囊可见短标签与放行状态点；点击审批卡片分裂箭头后菜单不遮挡卡片标题。
6. **测试全绿**：
   - `npm run typecheck` 通过
   - `npm test`（含 host / harness-core / shell 单测与 i18n 字典测试）通过
   - Playwright E2E（含更新后的 `e2e/v2-edit-approval-ux.spec.ts` 及新增跨轮/撤销/遮挡断言）通过
