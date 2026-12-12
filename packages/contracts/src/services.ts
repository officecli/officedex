export interface SlideOutlineSection {
  id: string;
  title: string;
  detail?: string;
  estimatedSlides?: number;
}

export interface SlideTemplate {
  id: string;
  name: string;
  pageCount: number;
  previewPath?: string;
  status: "imported" | "analyzing" | "ready" | "failed";
}

export interface TimelineNode {
  id: string;
  parentId?: string;
  label: string;
  slide?: number;
  createdAt: string;
}

export interface SlidesPort {
  /** 大纲闸门：运行停在这里等确认。全产品唯一的阻断点。 */
  approveOutline(taskId: string, outline?: SlideOutlineSection[]): Promise<void>;
  /** 跳过联网研究，直接开始画。 */
  skipResearch(taskId: string): Promise<void>;

  /** 活画布三件：把还在画的运行按在下一页边界，放开，或让指令落在那里。 */
  pause(taskId: string): Promise<void>;
  resume(taskId: string): Promise<void>;
  steer(taskId: string, instruction: string): Promise<void>;

  /** 时间轴：这份 deck 被改成现在这样的过程。 */
  timeline(taskId: string): Promise<TimelineNode[]>;
  openTimelineNode(taskId: string, nodeId: string): Promise<void>;
  /** 从某个节点长出一条新分支。 */
  branchFrom(taskId: string, nodeId: string): Promise<void>;

  /** 本地模板。 */
  templates(): Promise<SlideTemplate[]>;
  importTemplate(): Promise<SlideTemplate | null>;
  removeTemplate(id: string): Promise<void>;
  onTemplateProgress(listener: (template: SlideTemplate) => void): () => void;
}

export interface Account {
  mode: "anonymous" | "account" | "external";
  email?: string;
  userId?: string;
}

export type VerificationEvent = { flowId?: string } & (
  | { type: "url"; url: string }
  | { type: "success" }
  | { type: "failure"; message: string }
  | { type: "exit"; code: number | null });

export interface SetupState {
  version: 1;
  status: "pending" | "completed" | "skipped" | "migrated";
  step: "welcome" | "introduction" | "ai" | "preferences" | "defaults";
  startMode: "agent" | "local";
}

export interface DefaultDocumentApp { extension: string; isDefault: boolean; error?: string }

export interface SetupPort {
  /** Null when this desktop does not provide the setup wizard. */
  getSetupState(): Promise<SetupState | null>;
  saveSetupState(value: SetupState): Promise<void>;
  setSetupWindow(stage: "welcome" | "setup" | "workspace"): Promise<void>;
  getDefaultDocumentApps(): Promise<DefaultDocumentApp[]>;
  setDefaultDocumentApps(extensions: string[]): Promise<DefaultDocumentApp[]>;
  takeNativeOpenFiles(): Promise<string[]>;
  openBilling(): Promise<void>;
}

export interface Credit {
  displayMode: "quota" | "balance";
  used: number;
  total: number;
  planLabel?: string;
  balance: number | null;
  available: number | null;
  rewardRemaining: number;
  paidEntitlement: boolean;
  /** 匿名额度用尽是真实的执行前拦截点。 */
  exhausted: boolean;
}

export interface AccountPort {
  current(): Promise<Account>;
  /** 走浏览器交接；解析时表示已开始，不表示已登录。 */
  signIn(): Promise<void>;
  beginVerification(input?: { flowId?: string; inviteCode?: string }): Promise<{ url: string }>;
  openVerification(url: string): Promise<void>;
  onVerification(listener: (event: VerificationEvent) => void): () => void;
  cancelSignIn(): Promise<void>;
  signOut(): Promise<void>;
  credit(): Promise<Credit>;
  redeem(code: string): Promise<{ ok: true; amount: number } | { ok: false; message: string }>;
  invite(): Promise<{ code?: string; url?: string; remaining?: number }>;
  /** 登录状态在浏览器那边完成时推过来。 */
  subscribe(listener: (account: Account) => void): () => void;
}

export interface UpdateStatus extends AppUpdateStatus {
  release?: AppUpdateRelease | null;
  currentVersion: string;
  available: boolean;
  /** 强制更新：闸门抬起前应用不做任何事。 */
  mandatory: boolean;
  phase: "idle" | "checking" | "downloading" | "ready" | "failed";
  progress?: number;
}

export interface UpdatePort {
  version(): Promise<string>;
  onEvent(listener: (event: AppUpdateEvent) => void): () => void;
  status(): Promise<UpdateStatus>;
  check(): Promise<UpdateStatus>;
  download(): Promise<void>;
  install(): Promise<void>;
  cancel(): Promise<void>;
  subscribe(listener: (status: UpdateStatus) => void): () => void;
}

import type { AppUpdateEvent, AppUpdateRelease, AppUpdateStatus } from "./update";

export interface SupportPort {
  recentRuns(limit: number): Promise<DiagnosticRun[]>;
  cancelRun(id: string): Promise<void>;
  retryRun(id: string): Promise<void>;
  exportLogs(): Promise<{ path: string }>;
  canReport(): Promise<boolean>;
  capability(): Promise<{ enabled: boolean; reason?: string }>;
  context(taskId: string): Promise<{ requestId: string; errorCode: string; errorMessage: string }>;
  /** taskId 可选：带上它时会附上那次运行的上下文。 */
  report(input: { message: string; taskId?: string; contactEmail?: string }): Promise<{
    ok: boolean; ref?: string; requestId?: string; reason?: string;
  }>;
  diagnostics(): Promise<Record<string, unknown>>;
}

export interface DiagnosticRun {
  id: string;
  workflow: string;
  status: "created" | "running" | "waiting_input" | "waiting_approval" | "waiting_client_tool" |
    "review_ready" | "completed" | "failed" | "cancelled";
  current_step?: string;
}

export interface SystemPort {
  openExternal(url: string): Promise<void>;
  notify?(input: { title: string; body: string }): Promise<void>;
}

export interface PreferencesPort {
  read(): Promise<import("./types").AppPreferences>;
  defaultWorkspaceDir(): Promise<string>;
  write(patch: Partial<import("./types").AppPreferences>): Promise<import("./types").AppPreferences>;
}

export interface ProviderTestResult {
  ok: boolean;
  httpStatus: number;
  latencyMs: number;
  url: string;
  error?: string;
  responseMessage?: string;
  unavailable?: boolean;
  probeType?: "http" | "officialPaid";
}
