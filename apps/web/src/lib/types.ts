// Types shared by the chat UI. The server forwards pi session events as JSON;
// we define structural subsets here so the UI never depends on pi packages.

export interface SessionSummary {
	id: string;
	sessionFile: string;
	firstMessage: string;
	modifiedAt: string;
	active: boolean;
}

export interface ManagerWorkIndexItem {
	sessionId: string;
	title: string;
	firstMessage: string;
	workspaceId: string | null;
	workspaceName: string;
	modifiedAt: string;
	active: boolean;
}

export interface ModelSummary {
	/** Opaque reference: `${provider}/${modelId}` — pass back to set/create. */
	id: string;
	name: string;
	provider: string;
	/** Endpoint configured for this model; this does not describe network proxy routing. */
	baseUrl?: string;
	reasoning?: boolean;
	/** 该模型支持的 thinking 档位（归一化）；非推理模型为 ["off"]。 */
	thinkingLevels?: string[];
	/**
	 * 档位是否真正分级。false 表示该模型只支持思考开/关——菜单上的多档在链路上
	 * 无差别，UI 须如实告知，不能暗示强度刻度。
	 */
	thinkingGraded?: boolean;
	contextWindow?: number;
	maxTokens?: number;
}

/** 会话级 thinking level 取值域；与服务端归一化档位一致。 */
export type ThinkingLevel = "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";

/**
 * 归一化档位的**唯一来源**（顺序即展示顺序）。与 `pi-ai` 的
 * `EXTENDED_THINKING_LEVELS`、服务端 `teams.ts` 校验枚举、pi Connector
 * `configSchema` enum 必须一致——历史上这几处各写一份且长度不一（Connector
 * schema 少了 `max`），导致 manager 表单与 worker 表单给出不同选项。
 *
 * 某个模型**实际可选**的档位由 `ModelSummary.thinkingLevels` 决定（来自各模型
 * `thinkingLevelMap`，并经平台能力表修正）；本数组只是「未选定模型 / 目录未就绪」
 * 时的回退全集，不得当作某模型的能力声明。
 */
export const THINKING_LEVELS: readonly ThinkingLevel[] = ["off", "minimal", "low", "medium", "high", "xhigh", "max"];

/** 选定模型后的可选档位：目录命中用模型的 map，否则回退全集。 */
export function thinkingLevelsFor(model: { thinkingLevels?: string[]; reasoning?: boolean } | undefined | null): string[] {
	if (!model) return [...THINKING_LEVELS];
	if (model.reasoning === false) return ["off"];
	return model.thinkingLevels?.length ? [...model.thinkingLevels] : [...THINKING_LEVELS];
}

export interface ProviderSummary {
	id: string;
	name: string;
	modelCount: number;
	configured: boolean;
	oauth: boolean;
	/** API endpoint (base URL) the provider talks to, when it has one. */
	baseUrl?: string;
}

/** Current viewer boundary. Local mode maps the OS account into the same
 * user/tenant shape that a future authenticated multi-tenant provider uses. */
export interface ViewerIdentity {
	mode: "local" | "authenticated";
	user: {
		id: string;
		username: string;
		displayName: string;
		avatarVersion?: number;
	};
	tenant: {
		id: string;
		name: string;
	};
}

// ---- 自定义 Provider（models.json 控制面） ----

export interface CustomModelInput {
	id: string;
	name?: string;
	reasoning?: boolean;
	vision?: boolean;
	contextWindow?: number;
	maxTokens?: number;
}

export interface CustomProviderInput {
	name: string;
	baseUrl: string;
	api: string;
	models: CustomModelInput[];
}

export interface CustomProviderRecord extends CustomProviderInput {
	id: string;
}

// ---- pi event subset (as received over the WS) ----

export interface PiTextBlock {
	type: "text";
	text: string;
}

export interface PiThinkingBlock {
	type: "thinking";
	thinking: string;
}

export interface PiToolCallBlock {
	type: "toolCall";
	id: string;
	name: string;
	arguments: Record<string, unknown>;
}

/** 用户消息里的图片附件（base64，无 data: 前缀）。 */
export interface PiImageBlock {
	type: "image";
	data: string;
	mimeType: string;
}

export type PiContentBlock = PiTextBlock | PiThinkingBlock | PiToolCallBlock | PiImageBlock;

export interface PiUserMessage {
	role: "user";
	content: string | PiContentBlock[];
	timestamp?: number;
	puddingMessageId?: string;
	puddingHistorical?: boolean;
}

/** pi 当前有效上下文；compaction 后、下一次模型响应前 tokens/percent 可能暂时未知。 */
export interface ContextUsage {
	tokens: number | null;
	contextWindow: number;
	percent: number | null;
}

/** pi assistant 消息上的逐轮用量（provider 返回、pi-ai 归一化）；cost 由 pi 按模型价目表换算。 */
export interface PiUsage {
	input: number;
	output: number;
	cacheRead: number;
	cacheWrite: number;
	reasoning?: number;
	totalTokens: number;
	cost?: { input: number; output: number; cacheRead: number; cacheWrite: number; total: number };
}

export interface PiAssistantMessage {
	role: "assistant";
	content: PiContentBlock[];
	puddingMessageId?: string;
	puddingHistorical?: boolean;
	provider?: string;
	model?: string;
	stopReason?: string;
	/** Provider/SDK failure text when stopReason === "error". */
	errorMessage?: string;
	usage?: PiUsage;
	timestamp?: number;
	/** Milliseconds from timestamp until this response ended (pi SDK, monotonic). */
	durationMs?: number;
}

export interface PiToolResultMessage {
	role: "toolResult";
	toolCallId: string;
	toolName: string;
	content: PiContentBlock[];
	isError: boolean;
	/** Structured metadata from custom tools (delegate tool details). */
	details?: unknown;
	timestamp?: number;
}

/** pi custom_message (sendCustomMessage): persisted, replayed, no LLM turn. */
export interface PiCustomMessage {
	role: "custom";
	customType: string;
	content: string | PiContentBlock[];
	display?: boolean;
	details?: unknown;
	timestamp?: number;
}

export type PiMessage = PiUserMessage | PiAssistantMessage | PiToolResultMessage | PiCustomMessage;

// ---- chat model ----

export type ToolCallStatus = "pending" | "running" | "done" | "error" | "interrupted";

export interface ToolCallView {
	id: string;
	name: string;
	args?: unknown;
	status: ToolCallStatus;
	result?: string;
	isError?: boolean;
	/** Structured metadata folded from the tool result (delegate tool details). */
	details?: unknown;
	/** 运行中进度文本（tool_execution_update 的 partialResult，如 worker 委派进度）。 */
	progress?: string;
}

export type ChatMessageRole = "user" | "assistant" | "toolResult" | "custom";

/** 用户消息附带的图片：缩略图渲染，点击放大；name 来自平台附件冻结清单。 */
export interface ChatMessageImage {
	data: string;
	mimeType: string;
	name?: string;
}

export interface ModelErrorPresentation {
	title: string;
	explanation: string;
	action: string;
	/** Partial model text received before the provider stream failed. */
	partialContent?: string;
}

export interface ChatMessage {
	id: string;
	role: ChatMessageRole;
	puddingMessageId?: string;
	puddingHistorical?: boolean;
	content: string;
	/** role === "user"：随消息发送的图片附件（已从展示文本中分离）。 */
	images?: ChatMessageImage[];
	thinking?: string;
	toolCalls: ToolCallView[];
	timestamp: number;
	/** assistant：provider 从 timestamp 起算到本次回复结束的毫秒数（pi SDK 的 durationMs）。 */
	durationMs?: number;
	streaming: boolean;
	/** Pi terminal marker; absent on a live history overlay that can still receive updates. */
	piStopReason?: string;
	error?: boolean;
	/** User-facing provider failure copy, kept structured so retries can share one compact card. */
	modelError?: ModelErrorPresentation;
	/** Raw provider/SDK diagnostic, rendered collapsed and never as primary copy. */
	errorDetail?: string;
	name?: string;
	isError?: boolean;
	/** role === "assistant"：该轮 usage（provider 计数 + pi 换算的 cost）。 */
	usage?: PiUsage;
	/** role === "custom": pi customType (e.g. pudding:task_assign) + details. */
	customType?: string;
	details?: unknown;
}

export type ChatStatus = "idle" | "connecting" | "connected" | "reconnecting" | "error" | "gone";

// ---- teams / rooms (phase 2) ----

export interface CommandInvoke {
	type: "command";
	command: string;
	runArgs: string[];
	probeArgs?: string[];
}

/** pinned 内置 Pi manager 的保留 invoke 类型（§10.5）。 */
export interface PiInvoke {
	type: "pi";
}

export type AgentInvoke = CommandInvoke | PiInvoke;

// ---- §10：Extension / Connector / Capability ----

export type Transport = "spawn" | "http" | "rpc" | "acp" | "sdk";

export type ToolActivation = "always" | "searchable";

export interface SecretSchemaItem {
	key: string;
	label: string;
	required: boolean;
}

export interface DriverConfigOption {
	value: string;
	label: string;
	description?: string;
	isDefault?: boolean;
	effortLevels?: string[];
}

export interface ConnectorContribution {
	id: string;
	displayName: string;
	apiVersion: "1";
	defaultTransport: Transport;
	supportedTransports: Transport[];
	configSchema?: Record<string, unknown>;
	secretSchema?: SecretSchemaItem[];
	supportedUpstreamVersions?: string;
	versionProbe?: Record<string, unknown>;
}

export interface ExtensionToolContribution {
	name: string;
	activation: ToolActivation;
	description?: string;
}

export interface CapabilityContribution {
	id: string;
	displayName: string;
	apiVersion: "1";
	configSchema?: Record<string, unknown>;
	secretSchema?: SecretSchemaItem[];
	tools: ExtensionToolContribution[];
	/** “添加 Extension”只展示与当前 connectorId 兼容的 Capability（§10.1）。 */
	compatibleConnectors?: string[];
}

export type ExtensionPermission = "spawn" | "network" | "workspace" | "secrets";

export interface ExtensionManifestBase {
	id: string;
	publisher: string;
	displayName: string;
	version: string;
	source: "builtin" | "trusted" | "external";
	engines: { puddingteams: string };
	permissions?: ExtensionPermission[];
}

export interface ConnectorExtensionManifest extends ExtensionManifestBase {
	kind: "connector";
	connector: ConnectorContribution;
}

export interface CapabilityExtensionManifest extends ExtensionManifestBase {
	kind: "capability";
	capability: CapabilityContribution;
}

export type PuddingTeamsExtensionManifest = ConnectorExtensionManifest | CapabilityExtensionManifest;

/** GET /api/extensions/catalog 的目录项。 */
export interface CatalogEntry {
	manifest: PuddingTeamsExtensionManifest;
	installed: boolean;
	origin: "builtin" | "bundled" | "user" | "local-link";
	version: string;
	versionPin?: string;
	loaded: boolean;
	loadError?: string;
	/** local-link 源目录内容与登记 digest 不一致（漂移提示）。 */
	drifted?: boolean;
}

export interface ExtensionConnectionStatus {
	id: string;
	connectionId: string;
	extensionId: string;
	extensionName: string;
	name: string;
	description?: string;
	state: "connected" | "disconnected" | "unavailable" | "error";
	version?: string;
	accountName?: string;
	identity?: string;
	userAuthorization?: "authorized" | "expired" | "missing";
	message?: string;
	actions?: Array<{
		id: string;
		label: string;
		kind?: "authorization";
		description?: string;
		confirmation?: {
			title: string;
			description: string;
			confirmLabel: string;
		};
	}>;
	checkedAt: string;
}

export interface ExtensionAuthorizationSession {
	id: string;
	state: "pending" | "completed" | "failed" | "expired" | "cancelled";
	verificationUrl?: string;
	qrCodeDataUrl?: string;
	expiresAt: string;
	message?: string;
}

/** Agent 的 Connector 绑定（§10）；secret 明文只进 CredentialsStore。 */
export interface AgentConnectorBinding {
	extensionId: string;
	connectorId: string;
	/** 本 Worker 实例实际选择的 transport。 */
	transport: ConnectorContribution["defaultTransport"];
	config: Record<string, unknown>;
	secretRefs?: Record<string, string>;
	versionPin?: string;
}

/** Agent 的 Capability Extension 绑定（§10，替换旧的 extensionBindings）。 */
export interface AgentCapabilityBinding {
	id: string;
	extensionId: string;
	capabilityId: string;
	enabled: boolean;
	config: Record<string, unknown>;
	secretRefs?: Record<string, string>;
	activation?: ToolActivation;
	versionPin?: string;
}

/** Pi manager 的可编辑配置（§10.5，挂在 pinned 条目上）。 */
export interface PiManagerSettings {
	codeSearch?: "off" | "builtin" | "fff";
	model?: string;
	builtinTools?: boolean;
	noExtensions?: boolean;
	thinkingLevel?: "off" | "minimal" | "low" | "medium" | "high" | "xhigh" | "max";
}

/** Manager 键级更新：null 显式删除这两个可选运行设置。 */
export type PiManagerSettingsPatch = Omit<Partial<PiManagerSettings>, "model" | "thinkingLevel"> & {
	model?: string | null;
	thinkingLevel?: PiManagerSettings["thinkingLevel"] | null;
};

export interface PiResourceConfig {
	systemPrompt?: string;
	skillPaths?: string[];
	promptTemplatePaths?: string[];
	/** 库资源白名单（按 name）：缺省 = 不启用任何库技能/模板。 */
	enabledSkills?: string[];
	enabledPrompts?: string[];
	loadWorkspaceSkills?: boolean;
	loadWorkspacePrompts?: boolean;
	loadWorkspaceContext?: boolean;
}

/** preview 条目的来源：global=库（pi 全局目录）、workspace、extra=额外挂载路径。 */
export type PiResourceSource = "global" | "workspace" | "extra";

export interface PiPreviewResource {
	name: string;
	description: string;
	argumentHint?: string;
	path: string;
	source: PiResourceSource;
	/** extra 来源始终启用；global 库资源由白名单决定。 */
	enabled: boolean;
}

export interface PiResourcePreview {
	cwd: string;
	/** 显式 workspace 标识（含信任状态）；无 workspaceId 的窗口为 null（§6.3）。 */
	workspace: { id: string; trust: WorkspaceTrust } | null;
	/** 有效提示词分段，按最终真实装配顺序（提示词管理方案 §8.5）。 */
	segments: Array<{
		source:
			| "pi-base"
			| "pi-native-append"
			| "agent-instructions"
			| "window-collaboration"
			| "current-date"
			| "global-context"
			| "workspace-context";
		path?: string;
		content: string;
		collapsed: boolean;
	}>;
	effectivePrompt: string;
	estimatedCharacters: number;
	skills: PiPreviewResource[];
	prompts: PiPreviewResource[];
	contextFiles: string[];
	diagnostics: Array<{ type: string; message: string; path?: string }>;
}

// ---- pi 资源库（/api/resources/*，库根 = pi 全局目录） ----

export interface ResourceDiagnostic {
	type: string;
	message: string;
	path?: string;
}

export interface SkillEntry {
	name: string;
	description: string;
	disableModelInvocation: boolean;
	path: string;
}

export interface SkillDocument extends SkillEntry {
	/** SKILL.md 正文（frontmatter 之外的部分）。 */
	content: string;
}

/** zip 批量导入技能的响应（POST /api/resources/skills/import-zip 或 import 带 .zip 路径）。 */
export interface SkillsZipImportResult {
	imported: SkillEntry[];
	skipped: { name: string; reason: string }[];
	diagnostics: ResourceDiagnostic[];
}

export interface TemplateEntry {
	name: string;
	description: string;
	argumentHint?: string;
	path: string;
}

export interface TemplateDocument extends TemplateEntry {
	content: string;
}

export interface AgentResponsibilityProfile {
	identity?: string;
	domain: string;
	owns: string[];
	excludes: string[];
	escalateWhen?: string[];
}

export interface AgentConfig {
	/** Host-owned knowledge curator role; not an arbitrary user Agent classification. */
	builtinId?: "wiki";
	codeSearch?: "inherit" | "builtin" | "fff";
	/** 不可变内部 id（delegation 的 workerId、URL 参数、存储键）。创建后不可改。 */
	name: string;
	/** 用户可见显示名，可随时改；缺省时展示回退 name。 */
	displayName?: string;
	description: string;
	/** worker 的 legacy command invoke；manager 为 { type: "pi" }；可缺省（Connector 接入）。 */
	invoke?: AgentInvoke;
	/** Connector 绑定（§10）：worker 的接入方式。 */
	connector?: AgentConnectorBinding;
	/** 绑定的 Capability Extension（§10，替换 Phase 4 的 extensionBindings）。 */
	capabilityExtensions?: AgentCapabilityBinding[];
	env?: Record<string, string>;
	enabled?: boolean;
	capabilities?: string[];
	responsibility?: AgentResponsibilityProfile;
	/** Avatar file name under server `.teams/avatars/` (§11); absent = default. */
	avatar?: string;
	/** server 装饰字段：存在宿主或 Connector 默认头像，上传后仍保留（§11）。 */
	hasDefaultAvatar?: boolean;
	/** 宿主默认头像资源版本，用于默认图片更新时自动绕过旧浏览器缓存。 */
	defaultAvatarRevision?: string;
	/** pinned 内置条目（manager）：不可删除、不可禁用。 */
	pinned?: boolean;
	/** manager 条目的可编辑配置（§10.5）。 */
	manager?: PiManagerSettings;
	piResources?: PiResourceConfig;
	/** 平台 MCP Server Catalog 中为该 Pi Agent 勾选的 Server id。 */
	mcpServerIds?: string[];
	/** Extension 配置版本（§3.3.5）。 */
	extensionRevision?: number;
}

export interface McpServerDefinition {
	command?: string;
	args?: string[];
	env?: Record<string, string>;
	cwd?: string;
	url?: string;
	headers?: Record<string, string>;
	auth?: "oauth" | "bearer" | false;
	bearerTokenEnv?: string;
	oauth?: Record<string, unknown> | false;
	lifecycle?: "lazy" | "eager" | "keep-alive" | "lazy-keep-alive";
	requestTimeoutMs?: number;
	protocolVersion?: "legacy" | "auto" | "2026-07-28";
	exposeResources?: boolean;
	includeTools?: string[];
	excludeTools?: string[];
}

export interface McpServerRecord {
	id: string;
	displayName: string;
	description?: string;
	definition: McpServerDefinition;
	secretKeys: string[];
	createdAt: string;
	updatedAt: string;
	usedBy: Array<{ id: string; displayName: string }>;
}

export interface McpCatalogResponse {
	adapter: { id: "pi-mcp-adapter"; version: string; enabled: true };
	servers: McpServerRecord[];
}

/** Agent 的显示名：displayName 缺省时回退内部 id（name）。所有展示位统一走这里。 */
export function agentDisplayName(agent: Pick<AgentConfig, "name" | "displayName">): string {
	return agent.displayName?.trim() || agent.name;
}

export interface WorkerProbeResult {
	name: string;
	command: string;
	ok: boolean;
	exitCode: number;
	error?: string;
	raw: Record<string, unknown>;
}

export interface DriverCapabilities {
	operations: Array<"run" | "continue" | "respond" | "cancel">;
	interactionKinds: Array<"permission" | "question" | "confirmation">;
	progress: "none" | "coarse" | "stream";
	transport: Transport;
	reconciliation?: "none" | "query_run" | "reattach_stream";
	cancelConfirmation?: "none" | "acknowledged" | "observable";
	workspace?: {
		honorsInvocationCwd: boolean;
		readOnlyEnforcement: "none" | "sandbox" | "remote_policy";
		mutationObservation: Array<"event_stream" | "git_diff" | "filesystem_diff">;
	};
	verification?: {
		modalities: Array<"cli" | "gui">;
		freshSession: boolean;
		workspaceIsolation: Array<"none" | "mutation_guard" | "isolated_copy">;
		commandExecution: boolean;
		guiObservation: boolean;
		networkObservation: boolean;
	};
}

/** Connector 接入 Agent 的 Driver.probe 结构化结果（§10 ProbeResult）。 */
export interface ConnectorProbeResult {
	extensionInstalled: boolean;
	extensionVersion?: string;
	detected: boolean;
	configured: boolean;
	authenticated: boolean | "unknown";
	enabled: boolean;
	compatibility: "supported" | "untested" | "incompatible" | "unknown";
	upstreamVersion?: string;
	version?: string;
	transport?: Transport;
	capabilities: DriverCapabilities;
	issues: Array<{ code: string; message: string; fixAction?: string }>;
}

/** POST /api/agents/:name/probe 的返回：Connector 结构化结果或 legacy 命令探测。 */
export type AgentProbeResult = ConnectorProbeResult | WorkerProbeResult;

/** 区分两种 probe 结果：Connector ProbeResult 必带 capabilities。 */
export function isConnectorProbe(probe: AgentProbeResult): probe is ConnectorProbeResult {
	return "capabilities" in probe;
}

/** Capability 绑定探测结果（POST .../extensions/:bindingId/probe）。 */
export interface BindingProbeResult {
	extensionInstalled: boolean;
	extensionVersion?: string;
	loaded: boolean;
	enabled: boolean;
	activation: string | null;
	tools: string[];
	authenticated?: boolean | "unknown";
	details?: Record<string, unknown>;
	issues: Array<{ code: string; message: string; fixAction?: string }>;
}

/** 写操作统一响应里的受影响 manager Session 统计（§10.1）。 */
export interface AffectedSessions {
	affectedSessions: number;
	activeNow: number;
	reloadPending: number;
}

/** Connector/Capability/manager/启停写操作的统一响应。 */
export interface MutationResponse {
	agent: AgentConfig;
	revision: number;
	affectedSessions: AffectedSessions;
	securityWarnings?: string[];
	credentialsCleanup?: "pending";
	commitState?: "committed_readback";
}

/** 启停/卸载 409 冲突里的进行中 Run 摘要。 */
export interface ConflictRun {
	delegationId: string;
	agentId?: string;
	executionState: string;
	windowId: string;
	managerSessionId?: string;
}

export interface RoomSession {
 ownerAgentId?: string; sourceSnapshotId?: string; leafEntryId?: string;
	id: string;
	/** LLM-generated title (set on first query), else firstMessage. */
	name?: string;
	firstMessage: string;
	modifiedAt: string;
	active: boolean;
	/** 会话当前模型 ref（`${provider}/${modelId}`）；composer 选择器以此为准。 */
	model?: string;
	/** 会话当前 thinking level（§10.6），composer 思考强度选择器以此为准。 */
	thinkingLevel?: string;
}

export type SessionWorkStatus = "active" | "resolved" | "cancelled" | "superseded";
export type CompletionReviewMode = "manager" | "independent";
export type GoalExecutionStatus = "idle" | "running" | "waiting_human" | "interrupted" | "recovering" | "reviewing";
export type WorkItemStatus = "planned" | "ready" | "in_progress" | "waiting_admission" | "waiting_input" | "submitted" | "revision" | "accepted" | "blocked" | "cancelled";
export type VerificationMode = "manager_review" | "independent_evidence_review" | "environment_verified";
export type VerificationStatus = "pending" | "running" | "waiting_input" | "passed" | "failed" | "blocked" | "stale";
export type WorkspaceAccessMode = "read_only_shared" | "exclusive_write" | "isolated_worktree";

export interface VerificationRecord {
	id: string;
	goalId: string;
	workPlanId?: string;
	workItemId?: string;
	submissionId?: string;
	goalRevision: number;
	workItemRevision?: number;
	goalEpoch: number;
	mode: VerificationMode;
	status: VerificationStatus;
	verifierAgentId?: string;
	verifierDelegationId?: string;
	reviewerModel?: string;
	reviewerSessionId?: string;
	environmentProfileId?: string;
	environmentMode: "none" | "isolated_copy" | "same_target_guarded";
	inputFingerprint: string;
	outputFingerprint?: string;
	criteria: CompletionReviewCriterion[];
	evidenceRefs: string[];
	observations?: Array<{ id: string; delegationId: string; kind: "tool" | "file" | "search"; title: string; itemId?: string }>;
	integrity: "unknown" | "clean" | "suspect" | "violation";
	failureReason?: string;
	createdAt: string;
	updatedAt: string;
	completedAt?: string;
}

export interface WorkspaceChangeSet {
	id: string;
	executionScopeId: string;
	ownerRefs: Array<{ kind: "delegation"; delegationId: string } | { kind: "native_session"; sessionId: string; turnId: string; workItemId?: string } | { kind: "verification_environment"; verificationId: string }>;
	workspaceId?: string;
	mode: WorkspaceAccessMode;
	baselineFingerprint: string;
	outputFingerprint: string;
	changedPaths: string[];
	diffArtifactId?: string;
	promotionState: "not_required" | "pending" | "applied" | "conflict" | "failed";
	createdAt: string;
	promotedAt?: string;
}

export interface ExecutionReceipt {
	id: string;
	delegationId: string;
	goalId?: string;
	workPlanId?: string;
	workItemId?: string;
	attempt?: number;
	goalRevision?: number;
	workItemRevision?: number;
	goalEpoch?: number;
	taskContractHash?: string;
	inputFingerprint?: string;
	reportedOutcome: "completed" | "failed" | "cancelled" | "blocked" | "input_required";
	requirementResults: Array<{ requirement: string; status: "provided" | "missing" | "unavailable"; evidenceRefs: string[] }>;
	artifactCapture: Array<{ reportedPath: string; artifactId?: string; contentHash?: string; status: "captured" | "rejected" | "missing" | "failed"; issue?: string }>;
	collectionStatus: "complete" | "partial" | "failed";
	integrity: "clean" | "suspect" | "violation";
	issues: string[];
	sealedAt: string;
	workspaceExecutionScopeId?: string;
	workspaceChangeSetId?: string;
}

export interface CompletionReviewCriterion {
	criterion: string;
	status: "satisfied" | "unsatisfied" | "uncertain";
	evidenceRefs: string[];
	explanation: string;
}

export interface CompletionReview {
	id: string;
	goalRevision: number;
	mode: "manager" | "independent";
	verdict: "satisfied" | "not_satisfied" | "needs_human";
	criteria: CompletionReviewCriterion[];
	gaps: string[];
	reviewerModel?: string;
	reviewerSessionId: string;
	reviewedAt: string;
}

export interface SessionWorkState {
	goalId: string;
	sessionId: string;
	goal: string;
	contractProvenance: {
		criteriaOrigin: "user_input" | "manager_derived";
		sourceMessageIds: string[];
		authoredByAgentId?: "manager";
	};
	responsibleAgentId: string;
	participantAgentIds: string[];
	currentBrief: string;
	waitingOn?: string;
	nextAction?: string;
	completionBoundary: string;
	goalRevision: number;
	reviewMode: CompletionReviewMode;
	reviewerModel?: string;
	verificationPolicy: {
		minimumWorkItemMode: VerificationMode;
		finalGoalMode: VerificationMode;
		trigger: "manager_request" | "auto_on_submission";
		source: "user" | "harness_default" | "manager_derived";
		reason: string;
	};
	goalVerifications: VerificationRecord[];
	completionReviews: CompletionReview[];
	status: SessionWorkStatus;
	execution: {
		epoch: number;
		status: GoalExecutionStatus;
		interruption?: {
			id: string;
			kind: "user" | "server_restart" | "manager_interrupted" | "effect_unknown";
			fingerprint: string;
			delegationIds: string[];
			interruptedAt: string;
		};
		resumeLease?: { ownerId: string; token: string; expiresAt: string };
	};
	abandonment?: {
		kind: "user_abandoned" | "manager_abandoned" | "terminal_interrupt" | "superseded";
		by: string;
		reason: string;
		at: string;
		evidenceGaps: string[];
	};
	supersededByGoalId?: string;
	supersedesGoalId?: string;
	plan?: GoalWorkPlan;
	artifactIds: string[];
	revision: number;
	createdAt: string;
	updatedAt: string;
}

export interface WorkItemSubmission {
	id: string;
	attempt: number;
	source: "delegation" | "manager";
	delegationId?: string;
	resultRef: { kind: "delegation_result"; delegationId: string } | { kind: "manager_summary"; evidenceRefs: string[] };
	artifactIds: string[];
	executionReceiptId?: string;
	executionReceipt?: ExecutionReceipt;
	workspaceChangeSetId?: string;
	workspaceChangeSet?: WorkspaceChangeSet;
	submittedStateRevision: number;
	goalRevision: number;
	workItemRevision: number;
	inputFingerprint: string;
	verifications: VerificationRecord[];
	acceptanceIntent?: {
		verdict: "accepted";
		summary: string;
		evidenceRefs: string[];
		expectedStateRevision: number;
		reviewedStateRevision: number;
		rebasedFromRevision?: number;
		requestedAt: string;
	};
	summary?: string;
	submittedAt: string;
	review?: {
		verdict: "accepted" | "revision" | "blocked";
		summary: string;
		evidenceRefs: string[];
		expectedStateRevision: number;
		reviewedStateRevision: number;
		rebasedFromRevision?: number;
		reviewedAt: string;
	};
}

export interface WorkItem {
	id: string;
	title: string;
	description?: string;
	assignedAgentId?: string;
	dependsOn: string[];
	acceptanceCriteria: string[];
	sourceGoalCriteria: string[];
	status: WorkItemStatus;
	verificationPolicy: {
		mode: VerificationMode;
		trigger: "manager_request" | "auto_on_submission";
		source: "user" | "goal_default" | "manager_derived";
		reason: string;
		frozenAtRevision?: number;
	};
	workspaceExecutionPolicy: {
		mode: WorkspaceAccessMode;
		readOnlyRequirement?: "best_effort" | "enforced";
		source: "harness_default" | "manager_derived" | "user";
		reason: string;
		baselineStrategy: "git_tree" | "filesystem_manifest" | "external_snapshot";
		promoteOnAcceptance: boolean;
	};
	delegationIds: string[];
	activeDelegationId?: string;
	submissions: WorkItemSubmission[];
	acceptedSubmissionId?: string;
	lastChange?: { reason: string; changedAt: string; previousRevision: number };
	revision: number;
	createdAt: string;
	updatedAt: string;
}

export interface GoalWorkPlan {
	id: string;
	title?: string;
	coveredGoalRevision: number;
	needsReconcile: boolean;
	revision: number;
	items: Record<string, WorkItem>;
	createdAt: string;
	updatedAt: string;
}

export interface DecisionRequest {
	id: string;
	goalId: string;
	sessionId: string;
	requestedBy: string;
	question: string;
	context: string;
	options?: Array<{ id: string; label: string }>;
	blockedAction: string;
	resumeHint: string;
	authorizationScope?: string;
	status: "pending" | "answered" | "cancelled";
	answer?: string;
	grantedAuthorizationScope?: string;
	createdAt: string;
	updatedAt: string;
}

export interface DelegationTrace {
	id: string;
	goalId?: string;
	parentDelegationId?: string;
	handoffKind?: "request" | "followup";
	workPlanId?: string;
	workItemId?: string;
	attempt?: number;
	goalEpoch?: number;
	agentId: string;
	intent?: string;
	expectedOutcome?: string;
	evidenceRequirements?: string[];
	completionBoundary?: string;
	executionState: "admitted" | "waiting_admission" | "running" | "waiting_input" | "reported_completed" | "reported_failed" | "cancel_requested" | "reconciling" | "cancelled" | "observation_lost";
	workerStarted?: boolean;
	readOnlyAssessment?: "verified" | "unverified" | "unverified_observed" | "unverified_user_accepted" | "not_required";
	receipt?: {
		collectionStatus?: "complete" | "partial" | "failed";
		integrity?: "clean" | "suspect" | "violation";
		issues?: string[];
		sealedAt?: string;
	};
	/** worker 会话句柄（pi 使用；spawn worker 的过程来自 delegation timeline）。 */
	sessionHandle?: string;
	/** 该委托提供只读执行过程入口。 */
	processView?: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface SessionGoalSummary {
	goalId: string;
	goal: string;
	status: SessionWorkStatus;
	executionStatus: GoalExecutionStatus;
	pending: number;
	running: boolean;
	createdAt: string;
	updatedAt: string;
}

export interface DelegationTimelineEvent {
	id: string;
	delegationId: string;
	seq: number;
	timestamp: string;
	source: string;
	sourceEvent: string;
	kind: "lifecycle" | "assistant" | "reasoning" | "tool" | "file" | "search" | "plan" | "approval" | "error";
	status: "started" | "running" | "updated" | "completed" | "failed" | "waiting" | "resolved";
	title: string;
	content?: string;
	itemId?: string;
	sourceSeq?: number;
	metadata?: Record<string, unknown>;
}

export type WindowType = "solo" | "direct" | "group";

export interface RoomSummary {
	/** Window id (not a pi session id). */
	id: string;
	type: WindowType;
	name: string;
	firstMessage: string;
	modifiedAt: string;
	/** Last durable business activity across all Sessions, independent of active Session. */
	lastActivityAt: string | null;
	lastMessagePreview: string;
	activitySessionId: string | null;
	activityRevision: number;
	readRevision: number;
	hasUnreadActivity: boolean;
	members: AgentConfig[];
	/** pi sessions belonging to this window (newest first). */
	sessions: RoomSession[];
	/** The pi session currently shown in the chat（group 的兼容 Manager Session）。 */
	activeSession: string;
	/** group：当前 RoomSession 与索引。 */
	activeRoomSessionId?: string;
	roomSessionIds?: string[];
	roomSessions?: Array<{
		roomSessionId: string;
		name: string;
		active: boolean;
		managerParticipantSessionId?: string;
		participantCount?: number;
		hasUnreadActivity?: boolean;
		lastMessagePreview?: string;
	}>;
	/** Solo only: pinned singleton, never deletable. */
	pinned: boolean;
	/** User-edited window system prompt ('' = default relay guidance). */
	prompt: string;
	/** Window 创建时冻结的实际运行目录；未选项目时用于保持上下文身份。 */
	cwdSnapshot: string;
	contextAvailable: boolean;
	/** null = 未选择项目，沿用平台默认运行目录。 */
	workspace: WorkspaceRecord | null;
}

export type WorkspaceTrustState = "pending" | "trusted" | "denied";
export type WorkspaceResourceKind = "context" | "skills" | "prompts";

/** Workspace 信任门（迁移方案 §7.1）：信任决定只保存在用户 Home。 */
export interface WorkspaceTrust {
	state: WorkspaceTrustState;
	decidedAt?: string;
	policyVersion: number;
	canonicalPathAtDecision?: string;
	/** 缺省 = 全三类都批准。 */
	approvedResources?: WorkspaceResourceKind[];
}

/** 可注入资源摘要（信任卡用）：只报类型与数量，不含正文（§7.2）。 */
export interface WorkspaceResourceSummary {
	contextFiles: number;
	skills: number;
	prompts: number;
}

export interface WorkspaceRecord {
	id: string;
	name: string;
	rootPath: string;
	canonicalPath: string;
	gitRoot?: string;
	managed: boolean;
	trust: WorkspaceTrust;
	resources: WorkspaceResourceSummary;
	createdAt: string;
	lastOpenedAt: string;
	available: boolean;
}

export interface WorkspaceDirectoryListing {
	path: string;
	parent: string;
	directories: Array<{ name: string; path: string }>;
}

export interface QueuedNativeInput { key: string; text: string; delivery: "followUp" | "steer"; attachmentNames: string[]; hasImages: boolean; }

export interface NativeInputCapability { ownerAgentId: string; connectorId: string; nativePi: boolean; readOnly: boolean; busyInput: { modes: Array<"followUp" | "steer"> }; waiting: string[]; queuedInputs: QueuedNativeInput[]; pendingMessageCount: number; unconfirmedInput?: boolean; leafEntryId?: string; sourceSnapshotId?: string; }

// ---- Agent 工具面预览（GET /api/agents/:name/tool-preview，只读） ----

/** direct=直接声明；deferred=渐进声明（tool_search 按需加载）；model-only=仅模型可见的发现入口。 */
export type ToolPreviewExposure = "direct" | "deferred" | "model-only";

export interface ToolPreviewItem {
	name: string;
	exposure: ToolPreviewExposure;
	condition?: string;
}

export type ToolPreviewGroupId = "native" | "orchestration" | "knowledge" | "calendar" | "web" | "mcp" | "capability";

export interface ToolPreviewGroup {
	id: ToolPreviewGroupId;
	tools: ToolPreviewItem[];
	note?: string;
}

export interface AgentToolPreview {
	role: "manager" | "worker" | "wiki";
	groups: ToolPreviewGroup[];
}


export interface ChatNavigationItem {
 sourceSnapshotId?: string;
 roomId: string; sessionId: string; ownerAgentId: string; agentName: string; agentEnabled: boolean;
 roomType: WindowType; roomName: string; title: string; firstMessage: string; modifiedAt: string;
 workspaceId: string | null; workspaceName: string; cwdSnapshot: string; contextActive: boolean;
 pinned: boolean; archived: boolean;
 /** group：RoomSession 行级活动。 */
 hasUnreadActivity?: boolean; lastMessagePreview?: string; managerParticipantSessionId?: string;
}
export interface ChatNavigationIndex { items: ChatNavigationItem[]; revision: number; }

export interface RoomAttachmentView {
	name: string;
	path: string;
	mediaType: string;
	size: number;
	sha256: string;
	kind: "file" | "image";
}

export interface RoomEventToolSummary {
	totalCalls: number;
	byCategory: Record<"command" | "read" | "write" | "search" | "other", number>;
}

export type RoomEventProcessRef =
	| { kind: "agent_session"; agentSessionId: string; fromEntryId?: string; toEntryId?: string }
	| { kind: "delegation_timeline"; delegationId: string };

export interface RoomEventTurnMeta {
	participantTurnId: string;
	durationMs?: number;
	toolSummary?: RoomEventToolSummary;
	processRef?: RoomEventProcessRef;
}

export interface RoomEventView {
	id: string;
	roomSessionId: string;
	seq: number;
	kind: "message" | "terminal" | "artifact";
	actor: { kind: "user" | "agent" | "system"; agentId?: string };
	content: string;
	mentions: string[];
	attachments?: RoomAttachmentView[];
	artifactRefs?: Array<{ name: string; path: string; kind?: string }>;
	sourceParticipantTurnId?: string;
	replyToEventId?: string;
	turnMeta?: RoomEventTurnMeta;
	createdAt: string;
}

export interface RoomPublicTurn {
	id: string;
	agentSessionId: string;
	sourceRoomEventId: string;
	status: "admitted" | "running" | "waiting_input" | "reconciling" | "unknown" | "interrupted_unknown" | "completed" | "failed" | "cancelled";
	publicProjectionState: "pending" | "projected" | "not_applicable";
	finalContent?: string;
	terminalReason?: string;
	durationMs?: number;
	toolSummary?: RoomEventToolSummary;
	createdAt: string;
	updatedAt: string;
}

export interface RoomParticipantStream {
	turnId: string;
	agentId: string;
	agentSessionId: string;
	replyToEventId: string;
	phase: "starting" | "running" | "tool" | "streaming" | "waiting_input" | "finalizing";
	text: string;
	activeTool?: string;
	toolSummary: RoomEventToolSummary;
	startedAt: string;
	updatedAt: string;
}

export interface RoomExecutionProjectionInteraction {
	id: string;
	delegationId: string;
	source: "worker" | "platform_policy";
	kind: "permission" | "question" | "confirmation";
	status: "pending" | "responding" | "approved" | "rejected" | "expired" | "failed";
	revision: number;
	requests: Array<{
		requestId: string;
		prompt: string;
		permissionType?: string;
		toolName?: string;
		command?: string;
		path?: string;
		paths?: string[];
		risk?: string;
		reason?: string;
		options?: string[];
	}>;
	expiresAt?: string;
}

export interface RoomExecutionProjection {
	projectionId: string;
	roomSessionId: string;
	participantTurnId?: string;
	sourceRoomEventId?: string;
	kind: "delegation" | "interaction" | "goal";
	status: string;
	summary: string;
	workerId?: string;
	delegationId?: string;
	interactionId?: string;
	interaction?: RoomExecutionProjectionInteraction;
	processRef?: { kind: "agent_session" | "delegation_timeline"; id: string };
	createdAt: string;
	updatedAt: string;
}

export interface RoomTimelineSnapshot {
	roomId: string;
	roomSessionId: string;
	events: RoomEventView[];
	turns: RoomPublicTurn[];
	activeTurn?: RoomPublicTurn;
	activeTurns?: RoomPublicTurn[];
	liveStreams?: RoomParticipantStream[];
	executionProjections?: RoomExecutionProjection[];
	participants: Array<{ agentId: string; agentSessionId: string; role: "manager" | "worker"; state: string; nativePi: boolean }>;
	managerParticipantSessionId: string | null;
	lastEventSeq: number;
	queuedInputs: Array<{ operationId: string; turnId?: string; sourceRoomEventId: string; delivery: "normal" | "followUp"; persistence: "pending" | "durable" }>;
	capabilities: {
		canSend: boolean;
		canStop: boolean;
		busyInputModes: string[];
		busyAgentIds?: string[];
		allowedMentions: string[];
		activeParticipantTurnId?: string;
		recoveryRequired: boolean;
		recoveryReason?: string;
	};
}
