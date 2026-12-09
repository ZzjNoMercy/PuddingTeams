import type { FastifyInstance } from "fastify";
import type { WebSocket } from "@fastify/websocket";
import type { SessionEntry } from "@earendil-works/pi-coding-agent";
import { TeamsStore, WindowSessionCleanupError, RoomCreationOperationConflictError, RoomCreationOperationGoneError, RoomWorkerUnavailableError, RoomWorkspaceUnavailableError, RoomSourceUnavailableError, RoomSourceChangedError, agentDisplayName, MANAGER_AGENT_NAME, type AgentConfig, type RoomSourceSnapshot, type WindowConfig, type WindowType } from "../store/teams.js";
import { PiSessionStore } from "../pi-bridge/session-store.js";
import type { AgentInvoker } from "../agent-runtime/invoker.js";
import { isWorkspaceDirectoryAvailable, type WorkspaceSummary } from "../store/workspaces.js";
import { WorkStateOperationConflictError, type WorkStateStore } from "../store/work-state.js";
import type { ProductSettingsStore } from "../store/product-settings.js";
import { open, readFile, realpath, rm, stat } from "node:fs/promises";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { assertWsOrigin } from "../platform/route-helpers.js";
import { openNativeFile } from "../platform/native-file-opener.js";
import { readBoundedPreviewBytes, TEXT_PREVIEW_EXTENSIONS, TEXT_PREVIEW_LIMIT } from "./file-preview.js";
import { compareRoomActivity, RoomActivityProjector } from "./room-activity.js";
import { SessionCreationOperations } from "../store/session-creation-operations.js";
import { ChatNavigationStore } from "../store/chat-navigation.js";
import { createHash, randomUUID } from "node:crypto";
import { localViewerIdentity } from "./identity.js";
import { identifyUploads, type FirstMessagePathReference, type UploadInput, type UploadStore } from "../store/uploads.js";
import { internalFirstWorkFreezeToken, isWithin, localPathReferences } from "./chat.js";
import { RoomEventStore, type RoomEvent } from "../rooms/room-event-store.js";
import { RoomActivityStore } from "../rooms/room-activity-store.js";
import { RoomForkStore } from "../rooms/room-fork-store.js";
import { RoomFanoutStore } from "../rooms/room-fanout-store.js";
import { RoomOperationStore } from "../rooms/room-operation-store.js";
import { ParticipantTurnStore, ACTIVE_TURN_STATUSES } from "../rooms/participant-turn-store.js";
import { createRoomRuntime } from "../rooms/room-runtime.js";
import { RoomMessageError, type RoomParticipantRunner } from "../rooms/room-message-router.js";
import { publicTurn } from "../rooms/room-event-bus.js";
import { deriveRoomExecutionProjections } from "../rooms/room-execution-projection.js";
import { withRoomAdmissionLock } from "../rooms/room-admission-lock.js";

class FirstWorkMessageConflictError extends Error {
	constructor() {
		super("此操作预约的 Session 已有不同的首条用户消息；请核对原工作，不能自动重发");
		this.name = "FirstWorkMessageConflictError";
	}
}

class DeletedWorkSessionError extends Error {
	constructor(readonly sessionId: string) {
		super("此操作原先预约的 Session 已删除；如需继续，请明确作为新工作发起");
		this.name = "DeletedWorkSessionError";
	}
}

function userMessageText(content: unknown): string {
	if (typeof content === "string") return content.trim();
	if (!Array.isArray(content)) return "";
	return content.filter((part): part is { type: string; text: string } =>
		Boolean(part && typeof part === "object" && part.type === "text" && typeof part.text === "string"))
		.map((part) => part.text).join("\n").trim();
}

/** SDK setup and an empty, zero-usage failure are not an accepted first work.
 * Any response, tool call/result, usage or uncertain cancellation still fences
 * retries when no durable user entry can establish the original intent. */
function firstWorkHasExecutionEvidence(entries: SessionEntry[]): boolean {
	return entries.some((entry) => {
		if (entry.type === "custom_message" || entry.type === "compaction" || entry.type === "branch_summary") return true;
		if (entry.type !== "message") return false;
		const message = entry.message;
		if (message.role === "system") return false;
		if (message.role !== "assistant" || message.stopReason !== "error" || !message.errorMessage?.trim()) return true;
		if (!Array.isArray(message.content) || message.content.some(block => block.type !== "text" || block.text.trim())) return true;
		const nestedCalls = (message as typeof message & { nestedCalls?: unknown }).nestedCalls;
		if (nestedCalls !== undefined && (!Array.isArray(nestedCalls) || nestedCalls.length)) return true;
		return !message.usage || [message.usage.input, message.usage.output, message.usage.cacheRead, message.usage.cacheWrite, message.usage.totalTokens].some(value => value !== 0);
	});
}

async function durableUserMessageText(sessionFile: string | undefined, entryId: string): Promise<string | null> {
	if (!sessionFile) return null;
	try {
		for (const line of (await readFile(sessionFile, "utf8")).split("\n")) {
			if (!line) continue;
			try {
				const entry = JSON.parse(line) as { id?: string; type?: string; message?: { role?: string; content?: unknown } };
				if (entry.id === entryId) return entry.type === "message" && entry.message?.role === "user" ? userMessageText(entry.message.content) : null;
			} catch { /* Ignore an incomplete final JSONL line. */ }
		}
	} catch { /* Missing or unreadable Session file is not evidence of acceptance. */ }
	return null;
}

export interface RoomSessionSummary {
 ownerAgentId?: string; sourceSnapshotId?: string; leafEntryId?: string;
	id: string;
	/** LLM-generated title, else the first message text. */
	name: string;
	firstMessage: string;
	modifiedAt: string;
	active: boolean;
	/** 会话当前模型 ref（`${provider}/${modelId}`），composer 选择器的真值来源。 */
	model?: string;
	/** 会话当前 thinking level（§10.6），composer 选择器的真值来源。 */
	thinkingLevel?: string;
}

export interface RoomSummary {
	id: string;
	type: WindowType;
	name: string;
	firstMessage: string;
	modifiedAt: string;
	lastActivityAt: string | null;
	lastMessagePreview: string;
	activitySessionId: string | null;
	activityRevision: number;
	readRevision: number;
	hasUnreadActivity: boolean;
	members: AgentConfig[];
	sessions: RoomSessionSummary[];
	activeSession: string;
	/** group：当前 RoomSession 与索引；solo/direct 为空。 */
	activeRoomSessionId?: string;
	roomSessionIds?: string[];
	roomSessions?: Array<{ roomSessionId: string; name: string; active: boolean; managerParticipantSessionId?: string; hasUnreadActivity?: boolean; lastMessagePreview?: string }>;
	pinned: boolean;
	/** 群聊协作提示词（仅 Group 可编辑；Direct 固定 relay，写入会被拒绝）。 */
	prompt: string;
	/** Window 创建时冻结的实际运行目录；无项目模式也有。 */
	cwdSnapshot: string;
	contextAvailable: boolean;
	/** null means the intentional default-cwd chat mode. */
	workspace: WorkspaceSummary | null;
}

function autoTitle(w: WindowConfig, members: AgentConfig[]): string {
	if (w.type === "solo") return "与 pi manager 对话";
	// 标题渲染显示名（缺省回退 id）；w.members 里是内部 id。
	if (w.type === "direct") return `与 ${members[0] ? agentDisplayName(members[0]) : (w.members[0] ?? "")} 单聊`;
	return `群聊：${(members.length ? members : []).map((m) => agentDisplayName(m)).join("、") || w.members.join("、")}`;
}

async function buildWindowSummary(
	sessions: PiSessionStore,
	teams: TeamsStore,
	w: WindowConfig,
	projector = new RoomActivityProjector(),
	roomActivity?: RoomActivityStore,
): Promise<RoomSummary> {
	const list = await sessions.list();
	const byId = new Map(list.map((s) => [s.id, s]));
	const { sessions: ids, active } = await teams.windowSessionList(w.id);
	// 房间摘要展示的是窗口已配置的成员，而不是当前可委托 roster。
	// windowMembers() 会按 enabled 过滤；停用 direct 房间唯一 worker 后，
	// 如果复用它，前端会拿到空 members 并丢失房间的身份展示。
	const configuredAgents = await teams.listAgents();
	const members = w.members
		.map((member) => configuredAgents.find((agent) => agent.name === member))
		.filter((agent): agent is AgentConfig => Boolean(agent));
	const workspace = w.workspaceId
		? (await teams.workspaces.list()).find((item) => item.id === w.workspaceId)
		: undefined;
	if (w.workspaceId && !workspace) throw new Error(`workspace not found: ${w.workspaceId}`);
	const { activity, read } = await projector.projectWithReadStatus(w.id, ids.map((id) => ({ id, sessionFile: byId.get(id)?.sessionFile ?? "" })), localViewerIdentity().user.id);
	const contextAvailable = workspace
		? workspace.available && workspace.canonicalPath === w.cwdSnapshot
		: await isWorkspaceDirectoryAvailable(w.cwdSnapshot, w.cwdSnapshot);
	// 窗口名：自定义名优先，否则按类型派生（"与 X 单聊"等）。active session 的
	// LLM 标题不混入窗口名——侧栏/头部把它作为第二行的会话上下文展示。
	const roomActivityStatuses = w.type === "group" && roomActivity
		? await roomActivity.statuses(w.roomSessionIds ?? [])
		: new Map();
	const roomSummaries = w.type === "group"
		? await Promise.all((w.roomSessionIds ?? []).map(async (roomSessionId) => {
			const room = await teams.roomSession(roomSessionId);
			const manager = await teams.managerSessionForRoom(roomSessionId);
			const info = manager ? byId.get(manager) : undefined;
			const status = roomActivityStatuses.get(roomSessionId);
			return {
				id: roomSessionId,
				name: room?.customName ?? room?.generatedName ?? "",
				firstMessage: info?.firstMessage ?? "新对话",
				modifiedAt: status?.entry?.lastActivityAt ?? info?.modifiedAt ?? room?.createdAt ?? "",
				active: w.activeRoomSessionId === roomSessionId,
				managerParticipantSessionId: manager,
				hasUnreadActivity: status?.hasUnreadActivity ?? false,
				lastMessagePreview: status?.entry?.lastMessagePreview ?? "",
				model: info?.model,
				thinkingLevel: info?.thinkingLevel,
			};
		}))
		: undefined;
	const activeRoomStatus = w.type === "group" && w.activeRoomSessionId ? roomActivityStatuses.get(w.activeRoomSessionId) : undefined;
	const latestRoomStatus = w.type === "group"
		? [...roomActivityStatuses.values()].sort((a, b) => (b.entry?.lastActivityAt ?? "").localeCompare(a.entry?.lastActivityAt ?? ""))[0]
		: undefined;
	const unreadRoom = w.type === "group"
		? [...roomActivityStatuses.entries()]
			.filter(([, status]) => status.hasUnreadActivity)
			.sort((a, b) => (b[1].entry?.lastActivityAt ?? "").localeCompare(a[1].entry?.lastActivityAt ?? ""))[0]
		: undefined;
	return {
		id: w.id,
		type: w.type,
		name: w.name || autoTitle(w, members),
		firstMessage: byId.get(ids[0]!)?.firstMessage ?? "",
		modifiedAt: (w.type === "group" ? latestRoomStatus?.entry?.lastActivityAt : undefined) ?? activity.lastActivityAt ?? w.createdAt,
		...activity,
		activitySessionId: w.type === "group" ? (unreadRoom?.[0] ?? w.activeRoomSessionId ?? null) : (read.unreadSessionId ?? activity.activitySessionId),
		lastMessagePreview: (w.type === "group" ? (unreadRoom?.[1].entry?.lastMessagePreview ?? activeRoomStatus?.entry?.lastMessagePreview) : undefined) ?? read.unreadPreview ?? activity.lastMessagePreview,
		readRevision: w.type === "group" ? (activeRoomStatus?.readRevision ?? 0) : read.readRevision,
		hasUnreadActivity: w.type === "group" ? Boolean(unreadRoom) : read.hasUnreadActivity,
		activityRevision: w.type === "group" ? (activeRoomStatus?.entry?.revision ?? 0) : activity.activityRevision,
		members,
		sessions: roomSummaries ?? ids.map((id) => {
			const info = byId.get(id);
			return {
				id,
				name: info?.name ?? "",
				firstMessage: info?.firstMessage ?? "新对话",
				modifiedAt: info?.modifiedAt ?? "",
				active: id === active,
				ownerAgentId: info?.ownerAgentId, sourceSnapshotId: info?.sourceSnapshotId, leafEntryId: info?.leafEntryId,
				model: info?.model,
				thinkingLevel: info?.thinkingLevel,
			};
		}),
		activeSession: w.type === "group" ? (w.activeRoomSessionId ?? "") : active,
		...(w.type === "group" ? {
			activeRoomSessionId: w.activeRoomSessionId,
			roomSessionIds: [...(w.roomSessionIds ?? [])],
			roomSessions: await Promise.all((w.roomSessionIds ?? []).map(async (roomSessionId) => {
				const room = await teams.roomSession(roomSessionId);
				const manager = await teams.managerSessionForRoom(roomSessionId);
				const participants = await teams.participantSessionsForRoom(roomSessionId);
				const status = roomActivityStatuses.get(roomSessionId);
				return {
					roomSessionId,
					name: room?.customName ?? room?.generatedName ?? "新对话",
					active: w.activeRoomSessionId === roomSessionId,
					...(manager ? { managerParticipantSessionId: manager } : {}),
					participantCount: participants.length,
					hasUnreadActivity: status?.hasUnreadActivity ?? false,
					lastMessagePreview: status?.entry?.lastMessagePreview ?? "",
				};
			})),
		} : {}),
		pinned: Boolean(w.pinned),
		prompt: w.prompt ?? "",
		cwdSnapshot: w.cwdSnapshot,
		contextAvailable,
		workspace: workspace ?? null,
	};
}

export function registerRoomsRoutes(
	app: FastifyInstance,
	sessions: PiSessionStore,
	teams: TeamsStore,
	invoker?: AgentInvoker,
	workStates?: WorkStateStore,
	localFiles?: {
		open?: (targetPath: string) => Promise<void>;
		additionalRoots?: readonly string[];
		/** Platform attachment root; access is narrowed to this window's Session subdirectories. */
		attachmentRoot?: string;
  snapshotAssetRoot?: string;
		uploads?: UploadStore;
		productSettings?: ProductSettingsStore;
		activityStatePath?: string;
		sessionCreationStatePath?: string;
		chatNavigationStatePath?: string;
		/** state/room-sessions 根目录；用于 RoomEvent / 创建账本。 */
		roomSessionsStatePath?: string;
		roomActivityStatePath?: string;
		roomActivityStore?: RoomActivityStore;
		roomForkStatePath?: string;
		roomFanoutStatePath?: string;
		roomKnowledge?: {
			ownerId: string;
			sources: { createText(ownerId: string, text: string, origin?: Record<string, unknown>): Promise<{ id: string }> };
		};
		/** 测试/宿主替换房间 runner。 */
		roomRunner?: RoomParticipantRunner;
	},
): void {
	const activityProjector = new RoomActivityProjector(localFiles?.activityStatePath);
	const sessionCreationOperations = localFiles?.sessionCreationStatePath
		? new SessionCreationOperations(localFiles.sessionCreationStatePath) : null;
	const roomActivity = localFiles?.roomActivityStore ?? (localFiles?.roomActivityStatePath ? new RoomActivityStore(localFiles.roomActivityStatePath) : undefined);
	const roomForks = localFiles?.roomForkStatePath ? new RoomForkStore(localFiles.roomForkStatePath) : undefined;
	const roomFanouts = localFiles?.roomFanoutStatePath ? new RoomFanoutStore(localFiles.roomFanoutStatePath) : undefined;
	const roomRuntime = localFiles?.roomSessionsStatePath
		? createRoomRuntime({
			root: localFiles.roomSessionsStatePath, teams, sessions, invoker,
			runner: localFiles.roomRunner, attachmentRoot: localFiles.attachmentRoot, activity: roomActivity,
			fanouts: roomFanouts, knowledge: localFiles.roomKnowledge,
		})
		: undefined;
	// 路由与 runtime 共用同一组 store 实例，避免 turns/operations 的实例内队列互相覆盖。
	const roomEvents = roomRuntime?.events ?? (localFiles?.roomSessionsStatePath ? new RoomEventStore(localFiles.roomSessionsStatePath, { attachmentRoot: localFiles.attachmentRoot }) : undefined);
	const roomOperations = roomRuntime?.operations ?? (localFiles?.roomSessionsStatePath ? new RoomOperationStore(localFiles.roomSessionsStatePath) : undefined);
	const roomTurns = roomRuntime?.turns ?? (localFiles?.roomSessionsStatePath ? new ParticipantTurnStore(localFiles.roomSessionsStatePath) : undefined);
	const summarize = (w: WindowConfig) => buildWindowSummary(sessions, teams, w, activityProjector, roomActivity);
	const pendingSessionCreations = new Map<string, Promise<Awaited<ReturnType<PiSessionStore["create"]>>>>();
	const pendingNewWork = new Map<string, Promise<{ sessionId: string; accepted: boolean }>>();
	const newChatQueues = new Map<string, Promise<unknown>>();
	const chatNavigation = localFiles?.chatNavigationStatePath ? new ChatNavigationStore(localFiles.chatNavigationStatePath) : null;
	const openLocalFile = localFiles?.open ?? openNativeFile;
	const additionalFileRoots = localFiles?.additionalRoots ?? [];
	const attachmentRoot = localFiles?.attachmentRoot;
	const contextFor = async (w: WindowConfig) => ({
		type: w.type,
		members: w.members,
		prompt: w.prompt,
		workspaceId: w.workspaceId,
		cwd: await teams.workspaceFor(w.id),
	});
	/** group 显式 Manager、direct 显式 Worker；solo 维持既有推断。 */
	const ownerOptionsFor = (type: WindowType, members: string[]) =>
		type === "group" ? { ownerAgentId: MANAGER_AGENT_NAME }
		: type === "direct" ? { ownerAgentId: members[0]! }
		: undefined;

	/**
	 * 任何新建 RoomSession 的最后一步：确保空 events.jsonl 与创建账本已到
	 * attached，且对同一 Manager Session 幂等。缺账本的历史房间在这里补齐。
	 */
	const ensureRoomSessionRecord = async (
		w: WindowConfig,
		managerAgentSessionId: string,
		opts: { roomSessionId?: string } = {},
	): Promise<string> => {
		const existing = await teams.participantSession(managerAgentSessionId);
		const roomSessionId = existing?.roomSessionId ?? opts.roomSessionId ?? randomUUID();
		if (!existing) await teams.addRoomSession(w.id, managerAgentSessionId, { roomSessionId });
		if (roomEvents && roomOperations) {
			await roomEvents.create(roomSessionId);
			const ops = await roomOperations.listCreation(roomSessionId);
			const phases = ["event_file_created", "manager_created", "manager_bound", "attached"] as const;
			if (!ops.length) {
				const key = `ensure-${roomSessionId}`;
				await roomOperations.reserveCreation(roomSessionId, {
					key, requestHash: `ensure-${roomSessionId}`, managerAgentSessionId,
				});
				for (const phase of phases) await roomOperations.advanceCreation(roomSessionId, key, phase);
			} else {
				const key = ops[0]!.key;
				const index = phases.indexOf(ops[0]!.phase as (typeof phases)[number]);
				for (let next = index + 1; next < phases.length; next += 1) {
					await roomOperations.advanceCreation(roomSessionId, key, phases[next]!);
				}
			}
		}
		return roomSessionId;
	};
	const ensureSolo = () =>
		teams.ensureSoloWindow(
			async (workspaceId, cwdSnapshot) => {
				return sessions.create(undefined, {
					type: "solo",
					members: [],
					workspaceId,
					cwd: cwdSnapshot,
				});
			},
			// pi lazily persists a new Session on its first assistant message.
			// A freshly created solo Session is therefore alive in memory before
			// it appears in list(); do not replace it on the next GET /rooms.
			async (id) => sessions.isOpen(id) || (await sessions.list()).some((s) => s.id === id),
		);

	/** A window must own ≥1 live pi session and its active session must be
	 * live. A session is only written to disk on its first assistant message,
	 * so a window created but never messaged has no file — treat in-memory
	 * open sessions as alive too. After a restart any session that was never
	 * messaged is gone forever (pi persists lazily), leaving the window
	 * pointing at a dead session id and producing "Session not found" on every
	 * read. Repair: switch the active to the newest live session (or mint a
	 * fresh one when none survive) and prune the dead ids so the session
	 * dropdown stays clean. Dead sessions carry no messages, so pruning loses
	 * nothing. */
	const ensureWindowAlive = async (w: WindowConfig): Promise<void> => {
		if (w.type === "group") return;
		const diskIds = new Set((await sessions.list()).map((s) => s.id));
		const isLive = (id: string) => diskIds.has(id) || sessions.isOpen(id);
		const dead = w.sessions.filter((id) => !isLive(id));
		if (dead.length === 0) return;
		const live = w.sessions.filter((id) => isLive(id));
		if (live.length === 0) {
			const created = await sessions.create(undefined, await contextFor(w), undefined, ownerOptionsFor(w.type, w.members));
			await teams.addWindowSession(w.id, created.id);
		} else if (!isLive(w.activeSession)) {
			await teams.setActiveWindowSession(w.id, live[0]!);
		}
		for (const id of dead) await teams.removeWindowSession(w.id, id);
	};

	app.get("/api/rooms", async () => {
		// solo 窗口恒在：没有则补建（含会话）。
		await ensureSolo();
		const windows = await teams.listWindows();
		for (const w of windows) await ensureWindowAlive(w);
		const rooms: RoomSummary[] = [];
		for (const w of windows) rooms.push(await summarize(w));
		const created = new Map(windows.map((w) => [w.id, w.createdAt]));
		rooms.sort((a, b) => compareRoomActivity(
			{ id: a.id, lastActivityAt: a.lastActivityAt, createdAt: created.get(a.id) ?? "" },
			{ id: b.id, lastActivityAt: b.lastActivityAt, createdAt: created.get(b.id) ?? "" },
		));
		return { rooms, defaultCwdSnapshot: teams.defaultContextCwd() };
	});

	app.get<{ Params: { id: string } }>("/api/rooms/:id", async (req, reply) => {
		const w = await teams.getWindow(req.params.id);
		if (!w) return reply.code(404).send({ error: "window not found" });
		await ensureWindowAlive(w);
		return { room: await summarize(w) };
	});

	/** M1 search includes durable Manager work parked under other Workspaces. */
	app.get<{ Params: { id: string } }>("/api/rooms/:id/work-index", async (req, reply) => {
		if (req.params.id === "solo") await ensureSolo();
		const room = await teams.getWindow(req.params.id);
		if (!room || room.type !== "solo") return reply.code(404).send({ error: "Manager 工作台不存在" });
		const [listed, workspaces] = await Promise.all([sessions.list(), teams.workspaces.list()]);
		const byId = new Map(listed.map((session) => [session.id, session]));
		const workspaceNames = new Map(workspaces.map((workspace) => [workspace.id, workspace.name]));
		const contexts = [
			{ workspaceId: room.workspaceId, sessions: room.sessions, active: true },
			...Object.values(room.parkedContexts).map((context) => ({ workspaceId: context.workspaceId, sessions: context.sessions, active: false })),
		];
		const works = contexts.flatMap((context) => context.sessions.flatMap((id) => {
			const session = byId.get(id);
			const firstMessage = session?.firstMessage.trim();
			if (!session || !firstMessage || firstMessage === "(no messages)" || firstMessage === "新对话") return [];
			const name = session.name?.trim();
			const title = name && name !== "(no messages)" && name !== "新对话" ? name : firstMessage;
			return [{
				sessionId: id,
				title,
				firstMessage,
				workspaceId: context.workspaceId ?? null,
				workspaceName: context.workspaceId ? workspaceNames.get(context.workspaceId) ?? "已移除项目" : "默认工作目录",
				modifiedAt: session.modifiedAt,
				active: context.active,
			}];
		}));
		works.sort((a, b) => Date.parse(b.modifiedAt) - Date.parse(a.modifiedAt) || a.sessionId.localeCompare(b.sessionId));
		return { works };
	});

	app.put<{ Params: { id: string }; Body: { activityRevision?: number; sessionId?: string } }>("/api/rooms/:id/read-watermark", async (req, reply) => {
		const w = await teams.getWindow(req.params.id);
		if (!w) return reply.code(404).send({ error: "window not found" });
		if (!Number.isSafeInteger(req.body?.activityRevision) || (req.body?.activityRevision ?? -1) < 0) {
			return reply.code(400).send({ error: "activityRevision 必须是非负整数" });
		}
		if (typeof req.body?.sessionId !== "string") {
			return reply.code(400).send({ error: "sessionId 必须属于该房间" });
		}
		if (w.type === "group") {
			if (!roomActivity) return reply.code(503).send({ error: "room activity store is not configured" });
			const room = await teams.roomSession(req.body.sessionId);
			const participant = room ? undefined : await teams.participantSession(req.body.sessionId);
			const roomSessionId = room?.roomSessionId ?? participant?.roomSessionId;
			if (!roomSessionId || (room && room.roomId !== w.id) || (participant && participant.roomId !== w.id)) {
				return reply.code(400).send({ error: "sessionId 必须属于该房间" });
			}
			try {
				const status = await roomActivity.markRead(roomSessionId, req.body.activityRevision);
				return { readRevision: status.readRevision, activityRevision: status.entry?.revision ?? 0, hasUnreadActivity: status.hasUnreadActivity };
			} catch (error) {
				return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
			}
		}
		if (!w.sessions.includes(req.body.sessionId)) {
			return reply.code(400).send({ error: "sessionId 必须属于该房间" });
		}
		try {
			await summarize(w);
			const { activityRevision, read } = await activityProjector.markReadWithStatus(w.id, localViewerIdentity().user.id, req.body.sessionId, req.body.activityRevision!);
			return { readRevision: read.readRevision, activityRevision, hasUnreadActivity: read.hasUnreadActivity };
		} catch (error) {
			return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) });
		}
	});

	/** Open a file or directory referenced by chat markdown. Relative paths resolve from the
	 * room's frozen cwd; absolute paths must still stay inside that cwd or a
	 * platform-owned attachment root. realpath containment also blocks symlink
	 * escapes. */
	const resolveAllowedRoomFile = async (window: WindowConfig, requestedRaw: string | undefined) => {
		const requested = requestedRaw?.trim();
		if (!requested || requested.includes("\0")) {
			throw new Error("path must be a non-empty local file path");
		}
		const rawPath = requested.startsWith("file:")
			? fileURLToPath(requested)
			: requested;
		const workspaceRoot = await realpath(await teams.workspaceFor(window.id));
		const target = await realpath(
			path.isAbsolute(rawPath) ? rawPath : path.resolve(workspaceRoot, rawPath),
		);
		const extraRoots = await Promise.all(
			additionalFileRoots.map((root) => realpath(root).catch(() => undefined)),
		);
		const attachmentRoots = attachmentRoot
			? await Promise.all([window.activeSession].map((sessionId) =>
				realpath(path.join(attachmentRoot, sessionId.replace(/[^A-Za-z0-9_-]/g, "_"))).catch(() => undefined),
			))
			: [];
		const sourceSnapshotId = (await teams.sessionRef?.(window.activeSession))?.sourceSnapshotId;
		const snapshotRoot = localFiles?.snapshotAssetRoot && sourceSnapshotId && /^[A-Za-z0-9-]+$/.test(sourceSnapshotId)
			? await realpath(path.join(localFiles.snapshotAssetRoot, sourceSnapshotId, "assets")).catch(() => undefined)
			: undefined;
		const allowedRoots = [
			workspaceRoot,
			...(snapshotRoot ? [snapshotRoot] : []),
			...extraRoots.filter((root): root is string => Boolean(root)),
			...attachmentRoots.filter((root): root is string => Boolean(root)),
		];
		const allowed = allowedRoots.some((root) => {
			const relative = path.relative(root, target);
			return relative === "" || (!relative.startsWith(`..${path.sep}`) && relative !== ".." && !path.isAbsolute(relative));
		});
		if (!allowed) throw new Error("文件不在当前项目或平台附件目录中");
		return target;
	};

	app.post<{ Params: { id: string }; Body: { path?: string } }>(
		"/api/rooms/:id/open-file",
		async (req, reply) => {
			const window = await teams.getWindow(req.params.id);
			if (!window) return reply.code(404).send({ error: "window not found" });
			try {
				const target = await resolveAllowedRoomFile(window, req.body?.path);
				const targetStat = await stat(target);
				if (!targetStat.isFile() && !targetStat.isDirectory()) throw new Error("目标不是文件或目录");
				await openLocalFile(target);
				return { path: target };
			} catch (err) {
				return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
			}
		},
	);

	/** 只读预览房间工作区内的文本/HTML 文件（复刻 open-file 的严格 realpath 边界校验，JSON 包装避免同源脚本执行）。 */
	app.get<{ Params: { id: string }; Querystring: { path?: string } }>(
		"/api/rooms/:id/file-preview",
		async (req, reply) => {
			const window = await teams.getWindow(req.params.id);
			if (!window) return reply.code(404).send({ error: "window not found" });
			try {
				const target = await resolveAllowedRoomFile(window, req.query?.path);
				const ext = path.extname(target).toLowerCase();
				if (!TEXT_PREVIEW_EXTENSIONS.has(ext)) {
					return reply.code(415).send({ error: "该文件类型不支持在线预览" });
				}
				const handle = await open(target, "r");
				try {
					const info = await handle.stat();
					if (!info.isFile()) return reply.code(400).send({ error: "目标不是可预览的文件" });
					if (info.size > TEXT_PREVIEW_LIMIT) {
						return reply.code(413).send({ error: "文件体积超出在线预览上限", limit: TEXT_PREVIEW_LIMIT });
					}
					const bytes = await readBoundedPreviewBytes(handle);
					if (!bytes) {
						return reply.code(413).send({ error: "文件体积超出在线预览上限", limit: TEXT_PREVIEW_LIMIT });
					}
					return {
						path: target,
						name: path.basename(target),
						extension: ext.replace(/^\./, ""),
						content: bytes.toString("utf8"),
					};
				} finally {
					await handle.close();
				}
			} catch (err) {
				return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
			}
		},
	);

	/** 发起对话：direct（单聊）或 group（群聊）。solo 是置顶单例，不在此创建；
	 * 单聊按 worker 去重——已存在则直接返回既有窗口。 */
	app.post<{ Body: { type?: string; members?: string[]; name?: string; prompt?: string; workspaceId?: string } }>(
		"/api/rooms",
		async (req, reply) => {
			const type = req.body?.type;
			const members = [...new Set(req.body?.members ?? [])];
			const workspaceId = req.body?.workspaceId?.trim() || undefined;
			const rawOperationKey = req.headers["idempotency-key"];
			if (type === "group" && (typeof rawOperationKey !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(rawOperationKey))) {
				return reply.code(400).send({ error: "创建群聊需要有效的 Idempotency-Key", code: "room_operation_invalid" });
			}
			const creationOperation = type === "group" && typeof rawOperationKey === "string"
				? { key: rawOperationKey, requestHash: createHash("sha256").update(JSON.stringify({
					type, members: [...members].sort(), workspaceId: workspaceId ?? null,
					name: req.body?.name?.trim() || null, prompt: req.body?.prompt?.trim() || null,
				})).digest("hex") }
				: undefined;
			if (creationOperation) {
				try {
					const previous = await teams.findGroupByCreationOperation(creationOperation.key, creationOperation.requestHash);
					if (previous) return { room: await summarize(previous), existed: true };
				} catch (err) {
					if (err instanceof RoomCreationOperationConflictError) return reply.code(409).send({ error: err.message, code: "room_operation_conflict" });
					if (err instanceof RoomCreationOperationGoneError) return reply.code(409).send({ error: err.message, code: "room_operation_gone" });
					if (teams.durabilityUncertain()) return reply.code(409).send({ error: "房间创建结果未确认；请重启服务并回读房间列表，勿直接重复发起", code: "room_creation_uncertain" });
					throw err;
				}
			}
			if (workspaceId) {
				try {
					await teams.workspaces.require(workspaceId);
				} catch (err) {
					return reply.code(400).send({ error: err instanceof Error ? err.message : String(err), code: "workspace_unavailable" });
				}
			}
			let context: Awaited<ReturnType<typeof teams.contextForWorkspace>>;
			try { context = await teams.contextForWorkspace(workspaceId); }
			catch (err) { return reply.code(400).send({ error: err instanceof Error ? err.message : String(err), code: "workspace_unavailable" }); }
			if (type !== "direct" && type !== "group") {
				return reply
					.code(400)
					.send({ error: 'type 必须是 "direct"（单聊）或 "group"（群聊）；solo 是置顶单例，不能手动创建' });
			}
			if (type === "direct" && members.length !== 1) {
				return reply.code(400).send({ error: "单聊需要恰好 1 个 worker" });
			}
			if (type === "group" && members.length < 2) {
				return reply.code(400).send({ error: "群聊至少需要 2 个可委派 Worker" });
			}
			const agents = await teams.listAgents();
			const byName = new Map(agents.map((agent) => [agent.name, agent]));
			for (const m of members) {
				const agent = byName.get(m);
				if (!agent) return reply.code(400).send({ error: `worker not found: ${m}`, code: "worker_unavailable" });
				if (agent.pinned) return reply.code(400).send({ error: `「${m}」是内置 manager，不能作为窗口成员` });
				if (agent.enabled === false) return reply.code(409).send({ error: `worker「${m}」已停用，不能发起新对话`, code: "worker_disabled" });
			}
			try {
				if (type === "direct") {
					let createdHere = false;
					const w = await teams.ensureDirectWindow(members[0]!, workspaceId, async (reservedId) => {
						createdHere = true;
						return sessions.create(undefined, {
							type,
							members,
							prompt: req.body?.prompt,
							workspaceId,
							cwd: context.cwdSnapshot,
						}, reservedId, ownerOptionsFor(type, members));
					}, { name: req.body?.name, prompt: req.body?.prompt, cwdSnapshot: context.cwdSnapshot, requireEnabledMember: true, rollbackSession: (id) => sessions.remove(id), journalSession: true });
					return { room: await summarize(w), existed: !createdHere };
				}
				let createdHere = false;
				const roomSessionId = randomUUID();
				const creationLedgerKey = creationOperation?.key && creationOperation.key.length >= 8 ? creationOperation.key : randomUUID();
				const creationRequestHash = creationOperation?.requestHash ?? createHash("sha256").update(JSON.stringify({
					type, members, workspaceId: workspaceId ?? null, name: req.body?.name ?? null,
					prompt: req.body?.prompt ?? null, cwd: context.cwdSnapshot,
				})).digest("hex");
				let createdWindow: WindowConfig | undefined;
				try {
					createdWindow = await teams.createWindow({
						type,
						members,
						workspaceId,
						cwdSnapshot: context.cwdSnapshot,
						name: req.body?.name,
						prompt: req.body?.prompt,
						requireEnabledMembers: true,
						journalSession: true,
						creationOperation,
						roomSessionId,
						createSession: async (reservedId) => {
							createdHere = true;
							if (!reservedId) throw new Error("group 建房必须预留 Manager Session id");
							if (roomOperations && roomEvents) {
								await roomOperations.reserveCreation(roomSessionId, {
									key: creationLedgerKey, requestHash: creationRequestHash, managerAgentSessionId: reservedId,
								});
								await roomEvents.create(roomSessionId);
								await roomOperations.advanceCreation(roomSessionId, creationLedgerKey, "event_file_created");
							}
							const created = await sessions.create(undefined, {
								type,
								members,
								prompt: req.body?.prompt,
								workspaceId,
								cwd: context.cwdSnapshot,
							}, reservedId, ownerOptionsFor(type, members));
							if (roomOperations) await roomOperations.advanceCreation(roomSessionId, creationLedgerKey, "manager_created");
							return created;
						},
						rollbackSession: (id) => sessions.remove(id),
					});
					if (createdHere && roomOperations) {
						await roomOperations.advanceCreation(roomSessionId, creationLedgerKey, "manager_bound");
						await roomOperations.advanceCreation(roomSessionId, creationLedgerKey, "attached");
					}
					return { room: await summarize(createdWindow), existed: !createdHere };
				} catch (error) {
					if (!createdWindow && roomEvents) await roomEvents.remove(roomSessionId).catch(() => undefined);
					throw error;
				}
			} catch (err) {
				if (err instanceof RoomCreationOperationConflictError) return reply.code(409).send({ error: err.message, code: "room_operation_conflict" });
				if (err instanceof RoomCreationOperationGoneError) return reply.code(409).send({ error: err.message, code: "room_operation_gone" });
				if (teams.durabilityUncertain()) {
					return reply.code(409).send({ error: "房间创建结果未确认；请重启服务并回读房间列表，勿直接重复发起", code: "room_creation_uncertain" });
				}
				if (err instanceof WindowSessionCleanupError) {
					app.log.error({ err, sessionId: err.sessionId }, "room creation Session cleanup failed");
					return reply.code(500).send({ error: err.message, code: "room_session_cleanup_failed" });
				}
				if (err instanceof RoomWorkerUnavailableError) return reply.code(400).send({ error: err.message, code: "worker_unavailable" });
				if (err instanceof RoomWorkspaceUnavailableError) return reply.code(400).send({ error: err.message, code: "workspace_unavailable" });
				const message = err instanceof Error ? err.message : String(err);
				return reply.code(message.includes("已停用") ? 409 : 400).send({ error: message, ...(message.includes("已停用") ? { code: "worker_disabled" } : {}) });
			}
		},
	);

	app.patch<{ Params: { id: string }; Body: { name?: string; members?: string[]; prompt?: string } }>(
		"/api/rooms/:id",
		async (req, reply) => {
			if (
				!req.body ||
				(req.body.name === undefined &&
					req.body.members === undefined &&
					req.body.prompt === undefined)
			) {
				return reply.code(400).send({ error: "nothing to update (name, members or prompt)" });
			}
			try {
				const w = await teams.updateWindow(req.params.id, {
					name: req.body.name,
					members: req.body.members,
					prompt: req.body.prompt,
				});
				return { room: await summarize(w) };
			} catch (err) {
				if (teams.durabilityUncertain()) {
					return reply.code(409).send({ error: "房间修改结果未确认；请重启服务并回读房间列表，勿直接重复修改", code: "room_update_uncertain" });
				}
				const message = err instanceof Error ? err.message : String(err);
				return reply.code(message.includes("已停用") ? 409 : 400).send({ error: message, ...(message.includes("已停用") ? { code: "worker_disabled" } : {}) });
			}
		},
	);

	/** direct/group 切项目创建或打开独立窗口；仅 solo 原地停放/恢复 Workspace context。 */
	app.post<{ Params: { id: string }; Body: { workspaceId?: string | null; mode?: "new_window" | "in_place"; source?: { type: WindowType; name: string; members: string[]; prompt: string; workspaceId: string | null; cwdSnapshot: string } } }>(
		"/api/rooms/:id/switch-workspace",
		async (req, reply) => {
			if (!req.body || !("workspaceId" in req.body)) {
				return reply.code(400).send({ error: "workspaceId is required; use null for no workspace" });
			}
			const rawWorkspaceId = req.body.workspaceId;
			if (rawWorkspaceId !== null && (typeof rawWorkspaceId !== "string" || !rawWorkspaceId.trim())) {
				return reply.code(400).send({ error: "workspaceId must be a non-empty string or null" });
			}
			const workspaceId = rawWorkspaceId === null ? undefined : rawWorkspaceId!.trim();
			const rawOperationKey = req.headers["idempotency-key"];
			if (rawOperationKey !== undefined && (typeof rawOperationKey !== "string" || !/^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(rawOperationKey))) {
				return reply.code(400).send({ error: "群聊 Idempotency-Key 格式无效", code: "room_operation_invalid" });
			}
			const creationOperation = req.body.mode !== "in_place" && typeof rawOperationKey === "string"
				? { key: rawOperationKey, requestHash: createHash("sha256").update(JSON.stringify({
					operation: "group-workspace-switch", sourceId: req.params.id, workspaceId: workspaceId ?? null, source: req.body.source ?? null,
				})).digest("hex") }
				: undefined;
			if (creationOperation) {
				try {
					const previous = await teams.findGroupByCreationOperation(creationOperation.key, creationOperation.requestHash);
					if (previous) return { room: await summarize(previous), existed: true, restored: true };
				} catch (err) {
					if (err instanceof RoomCreationOperationConflictError) return reply.code(409).send({ error: err.message, code: "room_operation_conflict" });
					if (err instanceof RoomCreationOperationGoneError) return reply.code(409).send({ error: err.message, code: "room_operation_gone" });
					if (teams.durabilityUncertain()) return reply.code(409).send({ error: "房间切换结果未确认；请重启服务并回读房间列表，勿直接重复发起", code: "room_switch_uncertain" });
					throw err;
			}
			}
			const sourceWindow = await teams.getWindow(req.params.id);
			if (!sourceWindow) return reply.code(404).send({ error: "window not found", code: "room_source_unavailable" });
			const source = structuredClone(sourceWindow);
			let sourceSnapshot: RoomSourceSnapshot | undefined;
			if (source.type !== "solo" && req.body.mode !== "in_place") {
				const supplied = req.body.source;
				if (!supplied || (supplied.type !== "direct" && supplied.type !== "group") || typeof supplied.name !== "string" ||
					!Array.isArray(supplied.members) || supplied.members.some((member) => typeof member !== "string") ||
					typeof supplied.prompt !== "string" || (supplied.workspaceId !== null && typeof supplied.workspaceId !== "string") ||
					typeof supplied.cwdSnapshot !== "string") {
					return reply.code(400).send({ error: "跨项目发起需要来源房间快照", code: "room_source_invalid" });
				}
				const configuredAgents = await teams.listAgents();
				const displayMembers = source.members.map((member) => configuredAgents.find((agent) => agent.name === member)).filter((agent): agent is AgentConfig => Boolean(agent));
				const actualName = source.name || autoTitle(source, displayMembers);
				if (supplied.type !== source.type || supplied.name !== actualName || supplied.prompt !== (source.prompt ?? "") ||
					supplied.workspaceId !== (source.workspaceId ?? null) || supplied.cwdSnapshot !== source.cwdSnapshot ||
					supplied.members.length !== source.members.length || supplied.members.some((member, index) => member !== source.members[index])) {
					return reply.code(409).send({ error: "来源房间配置已变化；请刷新房间后重新发起", code: "room_source_changed" });
				}
				sourceSnapshot = { id: source.id, type: source.type, name: source.name, members: [...source.members], prompt: source.prompt, workspaceId: source.workspaceId, cwdSnapshot: source.cwdSnapshot };
			}
			if (source.type === "group" && req.body.mode !== "in_place" && !creationOperation) {
				return reply.code(400).send({ error: "跨项目新建群聊需要 Idempotency-Key", code: "room_operation_invalid" });
			}
			let target;
			try {
				target = await teams.contextForWorkspace(workspaceId);
			} catch (err) {
				return reply.code(400).send({ error: err instanceof Error ? err.message : String(err), ...(err instanceof RoomWorkspaceUnavailableError ? { code: "workspace_unavailable" } : {}) });
			}
			if (workspaceId === source.workspaceId && target.cwdSnapshot === source.cwdSnapshot) {
				return { room: await summarize(source), existed: true, restored: true };
			}
			if (req.body?.mode === "in_place" && source.type !== "solo") {
				return reply.code(400).send({ error: "单聊和群聊按项目使用独立窗口，不能替换当前窗口的 Workspace" });
			}
			if (req.body?.mode !== "in_place" && source.type !== "solo") {
				const agents = new Map((await teams.listAgents()).map((agent) => [agent.name, agent]));
				for (const member of source.members) {
					const agent = agents.get(member);
					if (!agent) return reply.code(400).send({ error: `worker not found: ${member}`, code: "worker_unavailable" });
					if (agent.enabled === false) return reply.code(409).send({ error: `worker「${member}」已停用，不能发起新对话`, code: "worker_disabled" });
				}
			}
			try {
				if (req.body?.mode !== "in_place") {
					const ctx = {
						type: source.type,
						members: source.members,
						prompt: source.prompt,
						workspaceId,
						cwd: target.cwdSnapshot,
					};
					if (source.type === "direct") {
						let createdHere = false;
						const next = await teams.ensureDirectWindow(
							source.members[0]!,
							workspaceId,
							(reservedId) => {
								createdHere = true;
								return sessions.create(undefined, ctx, reservedId, { ownerAgentId: source.members[0]! });
							},
							{ name: source.name, prompt: source.prompt, cwdSnapshot: target.cwdSnapshot, requireEnabledMember: true, rollbackSession: (id) => sessions.remove(id), journalSession: true, sourceSnapshot },
						);
						return { room: await summarize(next), existed: !createdHere, restored: !createdHere };
					}
					if (source.type === "solo") {
						return reply.code(400).send({ error: "solo 项目切换必须使用 in_place" });
					}
					let createdHere = false;
					const next = await teams.createWindow({
						type: source.type,
						members: source.members,
						name: source.name,
						prompt: source.prompt,
						workspaceId,
						cwdSnapshot: target.cwdSnapshot,
						requireEnabledMembers: true,
						journalSession: true,
						creationOperation,
						sourceSnapshot,
						createSession: (reservedId) => { createdHere = true; return sessions.create(undefined, ctx, reservedId, ownerOptionsFor(source.type, source.members)); },
						rollbackSession: (id) => sessions.remove(id),
					});
					return { room: await summarize(next), existed: !createdHere, restored: !createdHere };
				}
				if (!invoker) throw new Error("in-place workspace switching is unavailable");
				const switched = await invoker.switchWorkspaceInPlace(
					source.id,
					workspaceId,
					(fresh, cwd) =>
						sessions.create(undefined, {
							type: fresh.type,
							members: fresh.members,
							prompt: fresh.prompt,
							workspaceId,
							cwd,
						}, undefined, ownerOptionsFor(fresh.type, fresh.members)),
					(id) => sessions.prepareForParking(id),
					(id) => sessions.validateStoredContext(id),
					(id) => sessions.suspend(id),
					(id) => sessions.remove(id),
				);
				await ensureWindowAlive(switched.window).catch((error) => {
					app.log.warn({ error, windowId: switched.window.id }, "post-switch Session cleanup failed");
				});
				const current = (await teams.getWindow(source.id)) ?? switched.window;
				if (switched.restored && workStates && localFiles?.productSettings) {
					const state = await workStates.getActive(current.activeSession);
					const recovery = (await localFiles.productSettings.get()).harness.goalRecovery;
					if (state?.execution.status === "interrupted" && recovery.mode === "safe_auto") {
						await invoker.withActiveSessionLifecycle(current.activeSession, () =>
							workStates.resumeGoal(
								current.activeSession,
								state.revision,
								{ ownerId: "workspace-reactivation", leaseMs: recovery.resumeLeaseMs },
								`context-reactivated:${state.goalId}:${state.execution.epoch}`,
								state.goalId,
							),
						).catch(() => undefined);
					}
				}
				return { room: await summarize(current), existed: switched.existed, restored: switched.restored };
			} catch (err) {
				if (err instanceof RoomCreationOperationConflictError) return reply.code(409).send({ error: err.message, code: "room_operation_conflict" });
				if (err instanceof RoomCreationOperationGoneError) return reply.code(409).send({ error: err.message, code: "room_operation_gone" });
				if (teams.durabilityUncertain()) {
					return reply.code(409).send({ error: "房间切换结果未确认；请重启服务并回读房间列表，勿直接重复发起", code: "room_switch_uncertain" });
				}
				if (err instanceof WindowSessionCleanupError) {
					app.log.error({ err, sessionId: err.sessionId }, "workspace switch Session cleanup failed");
					return reply.code(500).send({ error: err.message, code: "room_session_cleanup_failed" });
				}
				if (err instanceof RoomWorkerUnavailableError) return reply.code(400).send({ error: err.message, code: "worker_unavailable" });
				if (err instanceof RoomWorkspaceUnavailableError) return reply.code(400).send({ error: err.message, code: "workspace_unavailable" });
				if (err instanceof RoomSourceUnavailableError) return reply.code(404).send({ error: err.message, code: "room_source_unavailable" });
				if (err instanceof RoomSourceChangedError) return reply.code(409).send({ error: err.message, code: "room_source_changed" });
				const message = err instanceof Error ? err.message : String(err);
				return reply.code(message.includes("已停用") ? 409 : 400).send({ error: message, ...(message.includes("已停用") ? { code: "worker_disabled" } : {}) });
			}
		},
	);

	/** 删除窗口（级联删除其全部 pi session / 群内全部成员 session）。solo 拒绝（405）。 */
	app.delete<{ Params: { id: string }; Querystring: { onlySession?: string; abortActive?: string } }>("/api/rooms/:id", async (req, reply) => {
		if (req.query.onlySession !== undefined && (typeof req.query.onlySession !== "string" || !req.query.onlySession)) return reply.code(400).send({ error: "onlySession must be a non-empty session ID" });
		const w = await teams.getWindow(req.params.id);
		if (!w) return reply.code(404).send({ error: "window not found" });
		if (w.pinned) return reply.code(405).send({ error: "solo 窗口不可删除" });
		if (w.type === "group" && req.query.onlySession !== undefined) {
			return reply.code(409).send({ error: "群聊请按 RoomSession 删除；最后一个 RoomSession 不可单独删除", code: "last_room_session" });
		}
		const abortActive = req.query.abortActive === "true";
		try {
			if (w.type === "group" && roomTurns) {
				const targetRoomIds = [...(w.roomSessionIds ?? [])];
				// 先全量对账并扫描 unknown / 活动回合（绝不吞掉 RecoveryRequiredError，也不在发现 unknown 前破坏性中止其他会话）。
				const roomsWithActive: string[] = [];
				let totalActive = 0;
				for (const roomSessionId of targetRoomIds) {
					if (roomRuntime) await roomRuntime.recoverPending(roomSessionId);
					const turns = await roomTurns.list(roomSessionId);
					const unknownTurn = turns.find((turn) => turn.status === "unknown");
					if (unknownTurn) {
						return reply.code(409).send({ error: `房间存在未对账的未知回合（${unknownTurn.id}），请先进入会话确认无运行后再删除`, code: "room_turn_unknown" });
					}
					const running = turns.filter((turn) => ACTIVE_TURN_STATUSES.has(turn.status));
					if (running.length > 0) {
						roomsWithActive.push(roomSessionId);
						totalActive += running.length;
					}
				}
				if (totalActive > 0) {
					if (!abortActive || !roomRuntime) {
						return reply.code(409).send({ error: `群聊有 ${totalActive} 个进行中的回合；请停止运行后再删除`, code: "room_turn_active", activeTurnCount: totalActive });
					}
					for (const roomSessionId of roomsWithActive) {
						await withRoomAdmissionLock(roomSessionId, async () => {
							const latest = await roomTurns.list(roomSessionId);
							if (latest.some((turn) => turn.status === "unknown")) {
								throw new Error("room_turn_unknown");
							}
							if (latest.some((turn) => ACTIVE_TURN_STATUSES.has(turn.status))) {
								await roomRuntime.abort(roomSessionId);
							}
						});
					}
				}
			}
			const remove = async () => {
				const current = await teams.getWindow(req.params.id);
				const groupRoomIds = current?.type === "group" ? [...(current.roomSessionIds ?? [])] : [];
				if (current?.type === "group" && roomTurns) {
					for (const roomSessionId of groupRoomIds) {
						const latest = await roomTurns.list(roomSessionId);
						if (latest.some((turn) => ACTIVE_TURN_STATUSES.has(turn.status))) {
							throw new Error("room_turn_active");
						}
					}
				}
				const sessionIds = await teams.removeWindow(req.params.id, req.query.onlySession);
				for (const sid of sessionIds) {
					await sessions.remove(sid);
					await workStates?.removeSession(sid);
				}
				for (const roomSessionId of groupRoomIds) {
					roomRuntime?.bus.clearRoomStreams(roomSessionId);
					await roomRuntime?.summaryCache.removeRoom(roomSessionId).catch(() => undefined);
					await roomEvents?.remove(roomSessionId).catch(() => undefined);
					await roomActivity?.removeRoom(roomSessionId).catch(() => undefined);
					if (localFiles?.attachmentRoot) await rm(path.join(localFiles.attachmentRoot, roomSessionId), { recursive: true, force: true }).catch(() => undefined);
				}
			};
			if (invoker) {
				await invoker.closeWindow(
					req.params.id,
					async () => {
						const current = await teams.getWindow(req.params.id);
						if (!current) throw new Error("window not found");
						if (current.pinned) throw new Error("solo 窗口不可删除");
						if (current.type === "group") {
							const rooms = current.roomSessionIds ?? [];
							if (req.query.onlySession !== undefined && (rooms.length !== 1 || rooms[0] !== req.query.onlySession)) throw new Error("single_session_window_changed");
						} else if (req.query.onlySession !== undefined && (current.sessions.length !== 1 || current.sessions[0] !== req.query.onlySession)) throw new Error("single_session_window_changed");
					},
					remove,
				);
			} else {
				await remove();
			}
			return reply.code(204).send();
		} catch (err) {
			if (err instanceof Error && err.message === "single_session_window_changed") return reply.code(409).send({ error: "窗口内聊天已变化，请刷新后重试；其他聊天未删除", code: err.message });
			if (err instanceof Error && err.message === "room_turn_unknown") return reply.code(409).send({ error: "房间存在未对账的未知回合，请先进入会话确认无运行后再删除", code: "room_turn_unknown" });
			if (err instanceof Error && err.message === "room_turn_active") return reply.code(409).send({ error: "群聊有新的进行中回合；请重试删除", code: "room_turn_active" });
			return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
		}
	});

	app.get<{ Params: { id: string } }>("/api/rooms/:id/sessions", async (req, reply) => {
		const w = await teams.getWindow(req.params.id);
		if (!w) return reply.code(404).send({ error: "window not found" });
		const summary = await summarize(w);
		return {
			sessions: summary.sessions,
			active: summary.activeSession,
			...(w.type === "group" ? { roomSessionIds: summary.roomSessionIds, activeRoomSessionId: summary.activeRoomSessionId, roomSessions: summary.roomSessions } : {}),
		};
	});

	const requireRoomSession = async (roomId: string, sid: string, reply: import("fastify").FastifyReply) => {
		const context = await teams.contextForRoomSession(sid);
		if (!context || context.window.id !== roomId) {
			reply.code(404).send({ error: "room session not found", code: "room_session_not_found" });
			return null;
		}
		return context;
	};

	/** 房间公开消息：服务端原子准入，执行在后台继续。 */
	app.post<{ Params: { id: string; sid: string }; Body: { content?: unknown; mentions?: unknown; delivery?: unknown; expectedParticipantTurnId?: unknown; attachments?: unknown } }>(
		"/api/rooms/:id/sessions/:sid/messages",
		{ bodyLimit: 28 * 1024 * 1024 },
		async (req, reply) => {
			if (!roomRuntime) return reply.code(503).send({ error: "room session stores are not configured" });
			const key = req.headers["idempotency-key"];
			if (typeof key !== "string" || !key) return reply.code(428).send({ error: "发送房间消息需要 Idempotency-Key", code: "message_operation_required" });
			if (!/^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/.test(key)) return reply.code(400).send({ error: "Idempotency-Key 格式无效", code: "invalid_operation_key" });
			if (req.body?.attachments !== undefined && !Array.isArray(req.body.attachments)) return reply.code(400).send({ error: "attachments 必须是数组", code: "invalid_message" });
			if (!req.body || typeof req.body.content !== "string" || !req.body.content.trim()) return reply.code(400).send({ error: "消息正文不能为空", code: "invalid_message" });
			const mentions = req.body.mentions ?? [];
			if (!Array.isArray(mentions) || mentions.some((item) => typeof item !== "string")) return reply.code(400).send({ error: "mentions 必须是字符串数组", code: "invalid_mentions" });
			const delivery = req.body.delivery ?? "normal";
			if (delivery !== "normal" && delivery !== "followUp") return reply.code(400).send({ error: "delivery 必须是 normal/followUp", code: "invalid_delivery" });
			const expectedParticipantTurnId = req.body.expectedParticipantTurnId;
			if (expectedParticipantTurnId !== undefined && typeof expectedParticipantTurnId !== "string") return reply.code(400).send({ error: "expectedParticipantTurnId 必须是字符串", code: "invalid_delivery" });
			const context = await requireRoomSession(req.params.id, req.params.sid, reply);
			if (!context) return;
			let attachments: Array<{ name: string; path: string; mediaType: string; size: number; sha256: string; kind: "file" | "image" }> | undefined;
			if (Array.isArray(req.body.attachments) && req.body.attachments.length > 0) {
				if (!localFiles?.uploads) return reply.code(503).send({ error: "附件存储未配置", code: "attachments_unavailable" });
				try {
					const inputs = req.body.attachments as UploadInput[];
					const identities = identifyUploads(inputs);
					const stored = await localFiles.uploads.save(req.params.sid, inputs);
					attachments = stored.map((item, index) => {
						const identity = identities[index]!;
						return {
							name: identity.name, path: item.path, mediaType: identity.mediaType,
							size: identity.size, sha256: identity.sha256,
							kind: identity.mediaType.startsWith("image/") ? "image" as const : "file" as const,
						};
					});
				} catch (error) {
					return reply.code(400).send({ error: error instanceof Error ? error.message : String(error), code: "invalid_attachments" });
				}
			}
			try {
				const result = await roomRuntime.router.send({
					roomSessionId: req.params.sid,
					content: req.body.content,
					mentions: mentions as string[],
					operationId: key,
					delivery,
					...(attachments ? { attachments } : {}),
					...(expectedParticipantTurnId ? { expectedParticipantTurnId } : {}),
				});
				return reply.code(202).send({
					accepted: true,
					roomEventId: result.roomEventId,
					participantTurnId: result.turnId,
					...(result.turnIds ? { participantTurnIds: result.turnIds } : {}),
					persistence: result.persistence ?? "durable",
				});
			} catch (error) {
				if (error instanceof RoomMessageError) {
					const mapped = error.code === "context_too_large" ? { status: 422, code: "room_context_too_large" }
						: error.code === "invalid_delivery" ? { status: 400, code: "room_delivery_unsupported" }
						: error.code === "invalid_message" || error.code === "invalid_mentions" ? { status: 400, code: error.code }
						: { status: 409, code: error.code };
					return reply.code(mapped.status).send({ error: error.message, code: mapped.code });
				}
				if (error instanceof Error && (error.name === "RoomSessionRecoveryRequiredError" || error.name === "RoomOperationRecoveryRequiredError")) {
					return reply.code(503).send({ error: error.message, code: "room_recovery_required" });
				}
				throw error;
			}
		},
	);

	app.post<{ Params: { id: string; sid: string } }>("/api/rooms/:id/sessions/:sid/read", async (req, reply) => {
		if (!roomActivity) return reply.code(503).send({ error: "room activity store is not configured" });
		const context = await teams.contextForRoomSession(req.params.sid);
		if (!context || context.window.id !== req.params.id) return reply.code(404).send({ error: "room session not found", code: "room_session_not_found" });
		return { ok: true, ...(await roomActivity.markRead(req.params.sid)) };
	});

	/** 停止当前公开回合（可选指定单个 turnId，支持多 @ 并行按卡停止）；先取消/abort 执行，再收敛 Turn。 */
	app.post<{ Params: { id: string; sid: string }; Body?: { turnId?: unknown } }>("/api/rooms/:id/sessions/:sid/abort", async (req, reply) => {
		if (!roomRuntime) return reply.code(503).send({ error: "room session stores are not configured" });
		const context = await teams.contextForRoomSession(req.params.sid);
		if (!context || context.window.id !== req.params.id) return reply.code(404).send({ error: "room session not found", code: "room_session_not_found" });
		const turnId = typeof req.body?.turnId === "string" && req.body.turnId.trim() ? req.body.turnId.trim() : undefined;
		try {
			return { ok: true, ...(await roomRuntime.abort(req.params.sid, turnId)) };
		} catch (error) {
			return reply.code(409).send({ error: error instanceof Error ? error.message : String(error), code: "room_abort_failed" });
		}
	});

	/** 对正在运行的 Pi 成员回合发起原生 mid-turn steer（不写公共事件、不吞终稿）。 */
	app.post<{ Params: { id: string; sid: string }; Body?: { content?: unknown; turnId?: unknown } }>(
		"/api/rooms/:id/sessions/:sid/steer",
		async (req, reply) => {
			if (!roomRuntime || !roomTurns) return reply.code(503).send({ error: "room session stores are not configured" });
			const context = await requireRoomSession(req.params.id, req.params.sid, reply);
			if (!context) return;
			const content = typeof req.body?.content === "string" ? req.body.content.trim() : "";
			if (!content) return reply.code(400).send({ error: "引导内容不能为空", code: "invalid_message" });
			const requestedTurnId = typeof req.body?.turnId === "string" && req.body.turnId.trim() ? req.body.turnId.trim() : undefined;
			const actives = (await roomTurns.list(req.params.sid)).filter((turn) => ACTIVE_TURN_STATUSES.has(turn.status));
			const target = requestedTurnId ? actives.find((turn) => turn.id === requestedTurnId) : (actives.length === 1 ? actives[0] : undefined);
			if (!target) return reply.code(409).send({ error: "没有可引导的进行中回合", code: "turn_not_running" });
			if (target.status !== "running") {
				return reply.code(409).send({ error: `当前回合处于 ${target.status} 状态，暂不支持中途引导`, code: "turn_not_steerable" });
			}
			if (target.execution?.kind === "direct_chat") {
				return reply.code(409).send({ error: "外部 Connector 回合暂不支持中途引导", code: "turn_not_steerable" });
			}
			try {
				const session = await sessions.open(target.agentSessionId);
				if (session.isIdle) return reply.code(409).send({ error: "当前回合即将结束", code: "turn_not_running" });
				await session.steer(content);
				return { ok: true, turnId: target.id, delivery: "steer" as const };
			} catch (error) {
				return reply.code(409).send({ error: error instanceof Error ? error.message : String(error), code: "room_steer_failed" });
			}
		},
	);

	/** 取消尚未 durable 的排队输入（房间级；替代 Participant Agent API）。 */
	app.post<{ Params: { id: string; sid: string; operationId: string }; Body: { action?: unknown } }>(
		"/api/rooms/:id/sessions/:sid/queued-inputs/:operationId",
		async (req, reply) => {
			if (!roomRuntime) return reply.code(503).send({ error: "room session stores are not configured" });
			if (req.body?.action !== "cancel") return reply.code(400).send({ error: "首期只支持 action=cancel", code: "invalid_action" });
			const context = await requireRoomSession(req.params.id, req.params.sid, reply);
			if (!context) return;
			try {
				return { ok: true, ...(await roomRuntime.cancelQueuedInput(req.params.sid, req.params.operationId)) };
			} catch (error) {
				return reply.code(409).send({ error: error instanceof Error ? error.message : String(error), code: "queued_input_cancel_failed" });
			}
		},
	);

	/** 用户确认无 live Run 后解除 unknown/reconciling 锁。 */
	app.post<{ Params: { id: string; sid: string; turnId: string }; Body: { reason?: unknown } }>(
		"/api/rooms/:id/sessions/:sid/turns/:turnId/close-unknown",
		async (req, reply) => {
			if (!roomRuntime) return reply.code(503).send({ error: "room session stores are not configured" });
			const context = await requireRoomSession(req.params.id, req.params.sid, reply);
			if (!context) return;
			const reason = typeof req.body?.reason === "string" && req.body.reason.trim() ? req.body.reason.trim() : "用户确认无活动执行";
			try {
				const projection = await roomRuntime.router.closeUnknown(req.params.sid, req.params.turnId, reason);
				return { ok: true, ...(projection.event ? { terminalEventId: projection.event.id } : {}) };
			} catch (error) {
				return reply.code(409).send({ error: error instanceof Error ? error.message : String(error), code: "close_unknown_failed" });
			}
		},
	);

	/**
	 * 只读过程切片（方案 §4.6 过程抽屉双入口）：
	 * - direct_chat 回合返回 delegationId（交由既有 delegation timeline 渲染）；
	 * - Pi 原生 @worker / Manager 回合按 [fromEntryId, toEntryId] 切片返回本轮私有执行轨迹。
	 */
	app.get<{ Params: { id: string; sid: string; turnId: string } }>(
		"/api/rooms/:id/sessions/:sid/turns/:turnId/process",
		async (req, reply) => {
			if (!roomTurns) return reply.code(503).send({ error: "room session stores are not configured" });
			const context = await requireRoomSession(req.params.id, req.params.sid, reply);
			if (!context) return;
			const turn = await roomTurns.get(req.params.sid, req.params.turnId);
			if (!turn) return reply.code(404).send({ error: "participant turn not found", code: "turn_not_found" });
			const participants = await teams.participantSessionsForRoom(req.params.sid);
			const participant = participants.find((item) => item.agentSessionId === turn.agentSessionId);
			if (!participant) return reply.code(404).send({ error: "participant not found in room session", code: "participant_not_found" });
			const agentId = participant.agentId;
			const agentConfig = await teams.getAgent(agentId);
			const isNativePi = Boolean(agentConfig?.pinned || agentConfig?.invoke?.type === "pi" || agentConfig?.connector?.connectorId === "pi");
			if (turn.execution?.kind === "direct_chat" || !isNativePi) {
				return {
					kind: "delegation_timeline" as const,
					turnId: turn.id,
					agentId,
					agentSessionId: turn.agentSessionId,
					...(turn.execution?.kind === "direct_chat" ? { delegationId: turn.execution.delegationId } : {}),
					status: turn.status,
					...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
					...(turn.toolSummary ? { toolSummary: turn.toolSummary } : {}),
				};
			}
			try {
				// 只读读取分支：不触发 MCP/Extension 装配，也支持已 retired 的历史 ParticipantSession。
				const branch = await sessions.readBranchReadOnly(turn.agentSessionId);
				const startEntryId = turn.fromEntryId ?? turn.inputs[0]?.agentUserEntryId;
				const startIdx = startEntryId ? branch.findIndex((entry) => entry.id === startEntryId) : -1;
				if (startIdx < 0) {
					// Fail-closed：找不到精确起点（尚未落盘或已被压缩）时绝不退化返回整条会话历史。
					return {
						kind: "agent_session" as const,
						turnId: turn.id,
						agentId,
						agentSessionId: turn.agentSessionId,
						status: turn.status,
						sliceUnavailable: true,
						...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
						...(turn.toolSummary ? { toolSummary: turn.toolSummary } : {}),
						messages: [],
					};
				}
				let endIdx = turn.toEntryId ? branch.findIndex((entry) => entry.id === turn.toEntryId) : -1;
				if (endIdx < startIdx) {
					// 没记录 toEntryId（运行中或中断回合）时，截取到下一条非本回合 user entry 之前。
					const turnUserIds = new Set(turn.inputs.map((item) => item.agentUserEntryId).filter((id): id is string => Boolean(id)));
					let cursor = startIdx + 1;
					while (cursor < branch.length) {
						const entry = branch[cursor]!;
						if (entry.type === "message" && entry.message?.role === "user" && !turnUserIds.has(entry.id)) break;
						cursor += 1;
					}
					endIdx = cursor - 1;
				}
				const slice = branch.slice(startIdx, Math.max(startIdx, endIdx) + 1);
				const messages = slice
					.filter((entry): entry is Extract<SessionEntry, { type: "message" }> => entry.type === "message")
					.map((entry) => {
						const msg = entry.message as unknown as Record<string, unknown>;
						return {
							id: entry.id,
							role: String(msg.role ?? ""),
							content: "content" in msg ? msg.content : ("output" in msg ? msg.output : ""),
							...(typeof msg.toolCallId === "string" ? { toolCallId: msg.toolCallId } : {}),
							...(typeof msg.toolName === "string" ? { toolName: msg.toolName } : {}),
							...(typeof msg.isError === "boolean" ? { isError: msg.isError } : {}),
							...(typeof msg.stopReason === "string" ? { stopReason: msg.stopReason } : {}),
							...(typeof msg.errorMessage === "string" ? { errorMessage: msg.errorMessage } : {}),
							...(typeof msg.durationMs === "number" ? { durationMs: msg.durationMs } : {}),
							...("details" in msg && msg.details !== undefined ? { details: msg.details } : {}),
							timestamp: entry.timestamp,
						};
					});
				return {
					kind: "agent_session" as const,
					turnId: turn.id,
					agentId,
					agentSessionId: turn.agentSessionId,
					status: turn.status,
					...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
					...(turn.toolSummary ? { toolSummary: turn.toolSummary } : {}),
					messages,
				};
			} catch (error) {
				return reply.code(404).send({
					error: error instanceof Error ? error.message : "无法读取该回合的私有执行过程",
					code: "process_unavailable",
				});
			}
		},
	);

	/** 房间实时频道（三平面事件流）：落定 room_event + participant_turn + 瞬时活流 participant_stream + execution_projection。 */
	app.get<{ Params: { id: string; sid: string } }>(
		"/api/rooms/:id/sessions/:sid/ws",
		{ websocket: true },
		async (socket: WebSocket, req) => {
			if (!assertWsOrigin(socket, req)) return;
			if (!roomRuntime || !roomEvents) {
				socket.close(1011, "room session stores are not configured");
				return;
			}
			const context = await teams.contextForRoomSession(req.params.sid);
			if (!context || context.window.id !== req.params.id) {
				socket.close(4404, "room session not found");
				return;
			}
			const send = (payload: unknown) => {
				if (socket.readyState === socket.OPEN) socket.send(JSON.stringify(payload));
			};
			const unsubscribe = roomRuntime.bus.subscribe(req.params.sid, (event) => {
				send({ ...event, roomId: req.params.id, roomSessionId: req.params.sid });
			});
			socket.on("close", unsubscribe);
			socket.on("error", unsubscribe);
			await roomRuntime.recoverPending(req.params.sid);
			try {
				const events = await roomEvents.read(req.params.sid);
				const turns = await roomRuntime.turns.list(req.params.sid);
				const activeTurns = turns.filter((turn) => ACTIVE_TURN_STATUSES.has(turn.status)).map(publicTurn);
				const allParticipants = await teams.participantSessionsForRoom(req.params.sid);
				const managerParticipantSessionId = await teams.managerSessionForRoom(req.params.sid);
				const executionProjections = await deriveRoomExecutionProjections(
					{
						...(invoker ? {
							delegationsForManagerSession: (sessionId) => invoker.delegationsForManagerSession(sessionId),
							interactionsForWindow: (windowId) => invoker.interactionsForWindow(windowId),
						} : {}),
						...(workStates ? { workStates } : {}),
					},
					{
						roomId: req.params.id,
						roomSessionId: req.params.sid,
						...(managerParticipantSessionId ? { managerParticipantSessionId } : {}),
						participants: allParticipants,
						turns,
					},
				);
				send({
					type: "room_ready",
					roomId: req.params.id,
					roomSessionId: req.params.sid,
					snapshot: {
						events,
						turns: turns.map(publicTurn),
						...(activeTurns[0] ? { activeTurn: activeTurns[0] } : {}),
						activeTurns,
						liveStreams: roomRuntime.bus.liveStreams(req.params.sid),
						executionProjections,
						lastEventSeq: events.at(-1)?.seq ?? 0,
					},
				});
			} catch (error) {
				send({ type: "error", roomId: req.params.id, roomSessionId: req.params.sid, message: error instanceof Error ? error.message : String(error) });
				unsubscribe();
				socket.close(1011, "room snapshot unavailable");
			}
		},
	);

	/** 从 RoomSession 的公开事件 fork 出新房间会话（新 Manager、不复制私有执行历史）。 */
	app.post<{ Params: { id: string; sid: string }; Body: { throughEventSeq?: unknown; name?: unknown } }>(
		"/api/rooms/:id/sessions/:sid/fork",
		async (req, reply) => {
			if (!roomEvents || !roomOperations) return reply.code(503).send({ error: "room session stores are not configured" });
			const source = await requireRoomSession(req.params.id, req.params.sid, reply);
			if (!source) return;
			const throughSeq = req.body?.throughEventSeq;
			if (throughSeq !== undefined && (!Number.isInteger(throughSeq) || (throughSeq as number) < 1)) {
				return reply.code(400).send({ error: "throughEventSeq 必须是正整数", code: "invalid_cutoff" });
			}
			const name = typeof req.body?.name === "string" ? req.body.name.trim() : "";
			const operationKeyHeader = req.headers["idempotency-key"];
			if (operationKeyHeader !== undefined && (typeof operationKeyHeader !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/.test(operationKeyHeader))) {
				return reply.code(400).send({ error: "Idempotency-Key 格式无效", code: "invalid_operation_key" });
			}
			const operationKey = typeof operationKeyHeader === "string" ? operationKeyHeader : undefined;
			// 幂等重放必须先于 active/cutoff 重算：201 丢失后源房间可能已新增事件或
			// 又有活动回合，但账本里的 target 仍然是正确答案。
			if (operationKey && roomForks) {
				const existing = await roomForks.get(operationKey);
				if (existing) {
					if (existing.sourceRoomSessionId !== req.params.sid
						|| (throughSeq !== undefined && existing.throughEventSeq !== throughSeq)) {
						return reply.code(409).send({ error: "同一 Fork 键已用于不同源/截断", code: "fork_operation_conflict" });
					}
					const existingRoom = await teams.roomSession(existing.targetRoomSessionId);
					if (!existingRoom) return reply.code(409).send({ error: "Fork 目标已删除", code: "fork_target_gone" });
					if (existing.phase !== "attached") {
						if (!(await teams.participantSession(existing.managerAgentSessionId))) {
							return reply.code(409).send({ error: "Fork 尚未完成；请稍后重试", code: "fork_in_progress" });
						}
						await roomForks.markAttached(operationKey);
					}
					return { roomSessionId: existing.targetRoomSessionId, managerAgentSessionId: existing.managerAgentSessionId, replayed: true };
				}
			}
			const active = (await roomTurns?.list(req.params.sid) ?? []).find((turn) =>
				["admitted", "running", "waiting_input", "reconciling", "unknown"].includes(turn.status));
			if (active) return reply.code(409).send({ error: `房间回合进行中，不能 Fork：${active.id}`, code: "room_turn_active" });
			let sourceEvents: RoomEvent[];
			try { sourceEvents = await roomEvents.read(req.params.sid); }
			catch (error) { return reply.code(503).send({ error: error instanceof Error ? error.message : String(error), code: "room_recovery_required" }); }
			const cutoffSeq = throughSeq === undefined ? (sourceEvents.at(-1)?.seq ?? 0) : throughSeq as number;
			if (cutoffSeq > (sourceEvents.at(-1)?.seq ?? 0)) return reply.code(400).send({ error: "throughEventSeq 超出房间末条事件", code: "invalid_cutoff" });
			const managerSessionId = randomUUID();
			const roomSessionId = randomUUID();
			let reservedFork = false;
			let createdSession: Awaited<ReturnType<PiSessionStore["create"]>> | undefined;
			try {
				if (operationKey && roomForks) {
					const reserved = await roomForks.reserve({
						key: operationKey, sourceRoomSessionId: req.params.sid, throughEventSeq: cutoffSeq,
						targetRoomSessionId: roomSessionId, managerAgentSessionId: managerSessionId,
					});
					reservedFork = reserved.created;
					if (!reserved.created) return reply.code(409).send({ error: "Fork 键已被占用", code: "fork_operation_conflict" });
				}
				await roomEvents.fork(req.params.sid, roomSessionId, { throughSeq: cutoffSeq });
				if (operationKey && roomForks) await roomForks.advance(operationKey, "snapshot_saved");
				createdSession = await sessions.create(undefined, await contextFor(source.window), managerSessionId, { ownerAgentId: MANAGER_AGENT_NAME });
				if (operationKey && roomForks) await roomForks.advance(operationKey, "session_saved");
				await ensureRoomSessionRecord(source.window, createdSession.id, { roomSessionId });
				if (name) await teams.renameRoomSession(roomSessionId, name);
				if (operationKey && roomForks) await roomForks.markAttached(operationKey);
				return reply.code(201).send({ roomSessionId, managerAgentSessionId: createdSession.id });
			} catch (error) {
				if (reservedFork && operationKey && roomForks) await roomForks.remove(operationKey).catch(() => undefined);
				// addRoomSession 可能已提交但后续 ledger 失败；无条件尝试按房间回滚。
				await teams.removeRoomSession(req.params.id, roomSessionId).catch(() => undefined);
				await roomEvents.remove(roomSessionId).catch(() => undefined);
				if (localFiles?.attachmentRoot) await rm(path.join(localFiles.attachmentRoot, roomSessionId), { recursive: true, force: true }).catch(() => undefined);
				if (createdSession) await sessions.remove(createdSession.id).catch(() => undefined);
				const message = error instanceof Error ? error.message : String(error);
				const status = /throughSeq|cutoff|seq/i.test(message) ? 400 : 409;
				return reply.code(status).send({ error: message, code: status === 400 ? "invalid_cutoff" : "room_fork_failed" });
			}
		},
	);

	/** RoomSession 的 Goal 归属在 Manager Participant Session 上，公开响应带房间身份。 */
	app.get<{ Params: { id: string; sid: string } }>("/api/rooms/:id/sessions/:sid/goal", async (req, reply) => {
		const context = await teams.contextForRoomSession(req.params.sid);
		if (!context || context.window.id !== req.params.id) return reply.code(404).send({ error: "room session not found", code: "room_session_not_found" });
		if (!workStates) return reply.code(503).send({ error: "work state store is not configured" });
		const manager = await teams.managerSessionForRoom(req.params.sid);
		if (!manager) return reply.code(409).send({ error: "RoomSession 缺少 Manager binding", code: "participant_binding_required" });
		const goal = await workStates.getActive(manager);
		return { roomSessionId: req.params.sid, managerParticipantSessionId: manager, goal: goal ?? null };
	});

	app.post<{ Params: { id: string; sid: string }; Body: { goal?: unknown; completionBoundary?: unknown; reviewMode?: unknown; reviewerModel?: unknown } }>(
		"/api/rooms/:id/sessions/:sid/goal",
		async (req, reply) => {
			const context = await requireRoomSession(req.params.id, req.params.sid, reply);
			if (!context) return;
			if (!workStates) return reply.code(503).send({ error: "work state store is not configured" });
			const key = req.headers["idempotency-key"];
			if (typeof key !== "string" || !/^[A-Za-z0-9][A-Za-z0-9._-]{7,127}$/.test(key)) {
				return reply.code(428).send({ error: "创建房间 Goal 需要 Idempotency-Key", code: "goal_operation_required" });
			}
			const goal = typeof req.body?.goal === "string" ? req.body.goal.trim() : "";
			const completionBoundary = typeof req.body?.completionBoundary === "string" ? req.body.completionBoundary.trim() : "";
			if (!goal || !completionBoundary) return reply.code(400).send({ error: "goal 与 completionBoundary 不能为空", code: "invalid_goal" });
			if (localFiles?.productSettings && (await localFiles.productSettings.get()).harness.goalActivation.group === "disabled") {
				return reply.code(403).send({ error: "Harness 已禁用 group Goal", code: "goal_disabled" });
			}
			const manager = await teams.managerSessionForRoom(req.params.sid);
			if (!manager) return reply.code(409).send({ error: "RoomSession 缺少 Manager binding", code: "participant_binding_required" });
			const reviewMode = req.body?.reviewMode === "manager" || req.body?.reviewMode === "independent" ? req.body.reviewMode : undefined;
			const reviewerModel = typeof req.body?.reviewerModel === "string" ? req.body.reviewerModel : undefined;
			let sourceMessageIds: string[] = [];
			if (roomEvents) {
				try {
					const events = await roomEvents.read(req.params.sid);
					const latestUser = events.filter((event) => event.kind === "message" && event.actor.kind === "user").at(-1);
					if (latestUser) sourceMessageIds = [latestUser.id];
				} catch { /* Goal 仍可创建，来源留空 */ }
			}
			try {
				const created = await workStates.create({
					sessionId: manager,
					goal,
					completionBoundary,
					...(reviewMode ? { reviewMode } : {}),
					...(reviewerModel ? { reviewerModel } : {}),
					participantAgentIds: context.window.members,
					contractProvenance: { criteriaOrigin: "user_input", sourceMessageIds },
					operationId: key,
				});
				return reply.code(201).send({ roomSessionId: req.params.sid, managerParticipantSessionId: manager, goal: created });
			} catch (error) {
				if (error instanceof WorkStateOperationConflictError) return reply.code(409).send({ error: error.message, code: error.code });
				return reply.code(409).send({ error: error instanceof Error ? error.message : String(error), code: "goal_conflict" });
			}
		},
	);

	/** 公共摘要：只基于 RoomEvent/PublicTurn 生成，可安全分享。 */
	app.get<{ Params: { id: string; sid: string }; Querystring: { fromEventSeq?: string; toEventSeq?: string } }>("/api/rooms/:id/sessions/:sid/summary", async (req, reply) => {
		if (!roomEvents) return reply.code(503).send({ error: "room session stores are not configured" });
		const context = await teams.contextForRoomSession(req.params.sid);
		if (!context || context.window.id !== req.params.id) return reply.code(404).send({ error: "room session not found", code: "room_session_not_found" });
		let allEvents: RoomEvent[];
		try { allEvents = await roomEvents.read(req.params.sid); }
		catch (error) { return reply.code(503).send({ error: error instanceof Error ? error.message : String(error), code: "room_recovery_required" }); }
		const fromSeq = req.query.fromEventSeq === undefined ? undefined : Number(req.query.fromEventSeq);
		const toSeq = req.query.toEventSeq === undefined ? undefined : Number(req.query.toEventSeq);
		if ((fromSeq !== undefined && (!Number.isSafeInteger(fromSeq) || fromSeq < 1))
			|| (toSeq !== undefined && (!Number.isSafeInteger(toSeq) || toSeq < 1))
			|| (fromSeq !== undefined && toSeq !== undefined && fromSeq > toSeq)) {
			return reply.code(400).send({ error: "fromEventSeq/toEventSeq 必须是有效范围", code: "invalid_cutoff" });
		}
		const events = allEvents.filter((event) => (fromSeq === undefined || event.seq >= fromSeq) && (toSeq === undefined || event.seq <= toSeq));
		const participants = (await teams.participantSessionsForRoom(req.params.sid)).filter((participant) => participant.state === "active");
		const manager = await teams.managerSessionForRoom(req.params.sid);
		const goal = workStates && manager ? await workStates.getActive(manager) : undefined;
		const firstUser = events.find((event) => event.kind === "message" && event.actor.kind === "user");
		const lastAgent = [...events].reverse().find((event) => event.kind === "message" && event.actor.kind === "agent");
		const firstUserText = firstUser?.content.replace(/\s+/g, " ").trim().slice(0, 200) ?? "";
		const lastAgentText = lastAgent?.content.replace(/\s+/g, " ").trim().slice(0, 200) ?? "";
		return {
			roomSessionId: req.params.sid,
			roomId: req.params.id,
			createdAt: events[0]?.createdAt ?? context.roomSession.createdAt,
			updatedAt: events.at(-1)?.createdAt ?? context.roomSession.createdAt,
			range: { fromEventSeq: fromSeq ?? null, toEventSeq: toSeq ?? null },
			eventCount: events.length,
			lastEventSeq: events.at(-1)?.seq ?? 0,
			userMessageCount: events.filter((event) => event.kind === "message" && event.actor.kind === "user").length,
			agentMessageCount: events.filter((event) => event.kind === "message" && event.actor.kind === "agent").length,
			participants: participants.map((participant) => ({ agentId: participant.agentId, role: participant.role })),
			firstUserMessage: firstUserText,
			lastAgentMessage: lastAgentText,
			goal: goal ? { goalId: goal.goalId, goal: goal.goal, status: goal.status } : null,
			text: [firstUserText ? `问题：${firstUserText}` : "", lastAgentText ? `结论：${lastAgentText}` : ""].filter(Boolean).join("\n"),
		};
	});

	/** 最小 RoomSession 时间线：公共事件 + Turn 状态，不含私有执行记录。 */
	app.get<{ Params: { id: string; sid: string } }>("/api/rooms/:id/sessions/:sid/timeline", async (req, reply) => {
		if (!roomEvents || !roomTurns) return reply.code(503).send({ error: "room session stores are not configured" });
		const context = await teams.contextForRoomSession(req.params.sid);
		if (!context || context.window.id !== req.params.id) return reply.code(404).send({ error: "room session not found" });
		if (roomRuntime) await roomRuntime.recoverPending(req.params.sid);
		let events: RoomEvent[];
		try { events = await roomEvents.read(req.params.sid); }
		catch (error) {
			if (error instanceof Error && error.name === "RoomSessionNotFoundError") events = [];
			else return reply.code(503).send({ error: error instanceof Error ? error.message : String(error), code: "room_recovery_required" });
		}
		let turns;
		try { turns = await roomTurns.list(req.params.sid); }
		catch (error) {
			return reply.code(503).send({ error: error instanceof Error ? error.message : String(error), code: "room_recovery_required" });
		}
		const activeTurnList = turns.filter((turn) => ACTIVE_TURN_STATUSES.has(turn.status));
		const activeTurn = activeTurnList[0];
		const allParticipants = await teams.participantSessionsForRoom(req.params.sid);
		const participants = allParticipants.filter((participant) => participant.state === "active");
		const publicTurns = turns.map(publicTurn);
		const publicActiveTurns = activeTurnList.map(publicTurn);
		const publicActiveTurn = publicActiveTurns[0];
		let recoveryReason: string | undefined;
		if (localFiles?.roomSessionsStatePath) {
			try {
				const marker = JSON.parse(await readFile(path.join(localFiles.roomSessionsStatePath, req.params.sid, "recovery.json"), "utf8")) as { reason?: unknown };
				if (typeof marker.reason === "string") recoveryReason = marker.reason;
			} catch { /* no marker */ }
		}
		const window = context.window;
		const agentConfigs = new Map((await teams.listAgents()).map((agent) => [agent.name, agent]));
		const activeParticipant = activeTurn ? participants.find((item) => item.agentSessionId === activeTurn.agentSessionId) : undefined;
		const activeAgent = activeParticipant ? agentConfigs.get(activeParticipant.agentId) : undefined;
		const activeNativePi = Boolean(activeAgent?.pinned || activeAgent?.invoke?.type === "pi" || activeAgent?.connector?.connectorId === "pi");
		const busyAgentIds = activeTurnList
			.map((turn) => participants.find((item) => item.agentSessionId === turn.agentSessionId)?.agentId)
			.filter((id): id is string => Boolean(id));
		const managerParticipantSessionId = await teams.managerSessionForRoom(req.params.sid);
		const executionProjections = await deriveRoomExecutionProjections(
			{
				...(invoker ? {
					delegationsForManagerSession: (sessionId) => invoker.delegationsForManagerSession(sessionId),
					interactionsForWindow: (windowId) => invoker.interactionsForWindow(windowId),
				} : {}),
				...(workStates ? { workStates } : {}),
			},
			{
				roomId: req.params.id,
				roomSessionId: req.params.sid,
				...(managerParticipantSessionId ? { managerParticipantSessionId } : {}),
				participants: allParticipants,
				turns,
			},
		);
		const queuedInputs = activeTurnList.flatMap((turn) =>
			turn.inputs.filter((item) => item.persistence === "pending").map((item) => ({
				operationId: item.operationId,
				turnId: turn.id,
				sourceRoomEventId: item.sourceRoomEventId,
				delivery: item.delivery,
				persistence: item.persistence,
			})),
		);
		return {
			roomId: req.params.id,
			roomSessionId: req.params.sid,
			events,
			turns: publicTurns,
			...(publicActiveTurn ? { activeTurn: publicActiveTurn } : {}),
			activeTurns: publicActiveTurns,
			liveStreams: roomRuntime?.bus.liveStreams(req.params.sid) ?? [],
			participants: participants.map((participant) => {
				const agent = agentConfigs.get(participant.agentId);
				return {
					agentId: participant.agentId,
					agentSessionId: participant.agentSessionId,
					role: participant.role,
					state: participant.state,
					nativePi: Boolean(agent?.pinned || agent?.invoke?.type === "pi" || agent?.connector?.connectorId === "pi"),
				};
			}),
			managerParticipantSessionId: managerParticipantSessionId ?? null,
			lastEventSeq: events.at(-1)?.seq ?? 0,
			executionProjections,
			queuedInputs,
			activityRevision: roomActivity ? (await roomActivity.status(req.params.sid)).entry?.revision ?? 0 : 0,
			capabilities: {
				canSend: !recoveryReason,
				canStop: publicActiveTurns.length > 0,
				busyInputModes: publicActiveTurn ? (activeNativePi ? ["followUp"] : ["nextTurn"]) : [],
				busyAgentIds,
				allowedMentions: window.members,
				...(publicActiveTurn ? { activeParticipantTurnId: publicActiveTurn.id } : {}),
				recoveryRequired: Boolean(recoveryReason),
				...(recoveryReason ? { recoveryReason } : {}),
			},
		};
	});

	/** Resolve a Manager deep link without treating a parked Session as active. */
	app.get<{ Params: { id: string; sid: string } }>("/api/rooms/:id/sessions/:sid/location", async (req, reply) => {
		const room = await teams.getWindow(req.params.id);
		if (!room || room.type !== "solo") return reply.code(404).send({ error: "Manager 工作台不存在" });
		const context = await teams.contextForSession(req.params.sid);
		if (!context || context.window.id !== room.id) return reply.code(404).send({ error: "目标工作记录不存在或不属于 Manager" });
		return { roomId: room.id, sessionId: req.params.sid, workspaceId: context.workspaceId ?? null, active: context.active };
	});

	/** 窗口内新建一个 pi session 并激活。 */
	app.post<{ Params: { id: string }; Body: { reuseEmpty?: boolean; goal?: string; completionBoundary?: string; reviewMode?: "manager" | "independent"; reviewerModel?: string; initialContentHash?: string; expectedWorkspaceId?: string | null; expectedCwdSnapshot?: string } }>("/api/rooms/:id/sessions", async (req, reply) => {
		const w = await teams.getWindow(req.params.id);
		if (!w) return reply.code(404).send({ error: "window not found" });
		const requestedGoal = req.body?.goal?.trim();
		const requestedBoundary = req.body?.completionBoundary?.trim();
		if ((requestedGoal && !requestedBoundary) || (!requestedGoal && requestedBoundary)) {
			return reply.code(400).send({ error: "Goal 会话必须同时填写 goal 与 completionBoundary" });
		}
		const goalOperationId = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"].trim() : "";
		if (requestedGoal && requestedBoundary && !goalOperationId) return reply.code(400).send({ error: "创建 Goal Session 需要 Idempotency-Key header" });
		if (requestedGoal && requestedBoundary && workStates) {
			const replay = await workStates.findGoalCreationOperation(goalOperationId);
			if (replay) {
				const owner = await teams.windowForSession(replay.sessionId);
				const samePayload = owner?.id === w.id && replay.goal === requestedGoal && replay.completionBoundary === requestedBoundary && replay.reviewMode === (req.body.reviewMode ?? "independent") && (replay.reviewerModel ?? "") === (req.body.reviewerModel?.trim() ?? "");
				if (!samePayload) return reply.code(409).send({ error: "同一 Idempotency-Key 被用于不同 Goal Session 请求", code: "idempotency_conflict" });
				const session = (await sessions.list()).find((item) => item.id === replay.sessionId);
				if (!session) return reply.code(409).send({ error: "幂等 Goal 已提交但 Session 不存在", code: "stale_goal_state" });
				return { session, workState: replay };
			}
		}
		if (requestedGoal && localFiles?.productSettings && (await localFiles.productSettings.get()).harness.goalActivation[w.type] === "disabled") {
			return reply.code(403).send({ error: `Harness 已禁用 ${w.type} Goal` });
		}
		// A new-chat action opens an unused Session in this exact context. Read
		// actual messages, never SDK display strings such as "(no messages)".
		// Serialize the check and creation across tabs, and share the lifecycle
		// gate with sends and workspace switches when a runtime is installed.
		if (req.body?.reuseEmpty === true && !requestedGoal && !goalOperationId) {
			if ("expectedWorkspaceId" in req.body && (req.body.expectedWorkspaceId !== (w.workspaceId ?? null) || req.body.expectedCwdSnapshot !== w.cwdSnapshot)) {
				return reply.code(409).send({ error: "项目已变化，请重新打开目标项目后创建聊天", code: "workspace_context_changed" });
			}
			const openNewChat = async () => {
				const current = await teams.getWindow(w.id);
				if (!current || current.workspaceId !== w.workspaceId || current.cwdSnapshot !== w.cwdSnapshot) throw new Error("项目已变化，请重新打开目标项目后创建聊天");
				const listed = new Map((await sessions.list()).map(session => [session.id, session]));
				const flags = await chatNavigation?.read();
				const candidates = [current.activeSession, ...current.sessions.filter(id => id !== current.activeSession)];
				for (const id of candidates) {
					const info = listed.get(id);
					if (!info || info.sourceSnapshotId || flags?.sessions[id]?.archived || sessions.isRunning(id) || await sessions.hasPendingInputs(id) || (await workStates?.listSessionGoals(id))?.length) continue;
					const session = await sessions.open(id);
					if (session.sessionManager.getEntries().some(entry => entry.type === "message" || entry.type === "custom_message" || entry.type === "compaction" || entry.type === "branch_summary")) continue;
					await teams.setActiveWindowSession(current.id, id);
					return { session: info, workState: null, reused: true };
				}
				const created = await sessions.create(undefined, await contextFor(current), undefined, ownerOptionsFor(current.type, current.members));
				try {
					if (current.type === "group") {
						const roomSessionId = await ensureRoomSessionRecord(current, created.id);
						return { session: created, workState: null, reused: false, roomSessionId };
					}
					await teams.addWindowSession(current.id, created.id);
				}
				catch (error) { await sessions.remove(created.id).catch(() => undefined); throw error; }
				return { session: created, workState: null, reused: false };
			};
			const previous = newChatQueues.get(w.id) ?? Promise.resolve();
			const pending = previous.catch(() => undefined).then(() => invoker ? invoker.withActiveSessionLifecycle(w.activeSession, openNewChat) : openNewChat());
			newChatQueues.set(w.id, pending);
			try { return await pending; }
			catch (error) { return reply.code(409).send({ error: error instanceof Error ? error.message : String(error) }); }
			finally { if (newChatQueues.get(w.id) === pending) newChatQueues.delete(w.id); }
		}
		if (!requestedGoal && goalOperationId) {
			if (!sessionCreationOperations) return reply.code(503).send({ error: "Session 幂等存储未配置" });
			if ("expectedWorkspaceId" in (req.body ?? {}) && (req.body.expectedWorkspaceId !== (w.workspaceId ?? null)
				|| req.body.expectedCwdSnapshot !== w.cwdSnapshot)) {
				return reply.code(409).send({ error: "Manager 已切换项目，请回到原项目后重试", code: "workspace_context_changed" });
			}
			try {
				const contextKey = JSON.stringify([w.workspaceId ?? null, w.cwdSnapshot]);
				const current = await summarize(w);
				const idleCandidate = w.type === "solo" && w.sessions.length === 1 && !current.lastActivityAt
					? await sessions.open(w.activeSession).catch(() => undefined) : undefined;
				const preferredSessionId = idleCandidate?.messages.length === 0 ? w.activeSession : undefined;
				const operation = await sessionCreationOperations.reserve(goalOperationId, w.id, contextKey, preferredSessionId, req.body?.initialContentHash);
				let pending = pendingSessionCreations.get(goalOperationId);
				if (!pending) {
					pending = (async () => {
						const listed = (await sessions.list()).find((item) => item.id === operation.sessionId);
						const owner = await teams.windowForSession(operation.sessionId);
						if (operation.phase === "attached" && !listed && !owner) throw new DeletedWorkSessionError(operation.sessionId);
						if (operation.phase === "attached" && (!listed || owner?.id !== w.id)) {
							throw new Error("幂等 Session 已提交但不存在或归属改变");
						}
						if (owner && owner.id !== w.id) throw new Error("幂等 Session 属于其他房间");
						if (!listed && operation.phase === "reserved") await sessions.create(undefined, await contextFor(w), operation.sessionId, ownerOptionsFor(w.type, w.members));
						if (operation.phase === "reserved") {
							if (w.type === "group") await ensureRoomSessionRecord(w, operation.sessionId);
							else await teams.addWindowSession(w.id, operation.sessionId);
						}
						await sessionCreationOperations.markAttached(goalOperationId, operation.sessionId);
						const session = (await sessions.list()).find((item) => item.id === operation.sessionId);
						if (!session) throw new Error("幂等 Session 创建后不可读取");
						return session;
					})();
					pendingSessionCreations.set(goalOperationId, pending);
					void pending.finally(() => {
						if (pendingSessionCreations.get(goalOperationId) === pending) pendingSessionCreations.delete(goalOperationId);
					}).catch(() => undefined);
				}
				const session = await pending;
				const roomSessionId = w.type === "group" ? (await teams.participantSession(session.id))?.roomSessionId : undefined;
				return { session, workState: null, ...(roomSessionId ? { roomSessionId } : {}) };
			} catch (err) {
				return reply.code(409).send({
					error: err instanceof Error ? err.message : String(err),
					code: err instanceof DeletedWorkSessionError ? "session_creation_deleted" : "idempotent_session_conflict",
					...(err instanceof DeletedWorkSessionError ? { sessionId: err.sessionId } : {}),
				});
			}
		}
		let createdId: string | undefined;
		let createdRoomSessionId: string | undefined;
		let pendingRoomSessionId: string | undefined;
		let roomLedgerKey: string | undefined;
		try {
			const ctx = await contextFor(w);
			let created: Awaited<ReturnType<PiSessionStore["create"]>>;
			if (w.type === "group" && roomOperations && roomEvents) {
				const managerSessionId = randomUUID();
				pendingRoomSessionId = randomUUID();
				createdRoomSessionId = pendingRoomSessionId;
				roomLedgerKey = randomUUID();
				const requestHash = createHash("sha256").update(JSON.stringify({
					roomId: req.params.id, goal: requestedGoal ?? null, boundary: requestedBoundary ?? null,
				})).digest("hex");
				await roomOperations.reserveCreation(pendingRoomSessionId, {
					key: roomLedgerKey, requestHash, managerAgentSessionId: managerSessionId,
				});
				await roomEvents.create(pendingRoomSessionId);
				await roomOperations.advanceCreation(pendingRoomSessionId, roomLedgerKey, "event_file_created");
				created = await sessions.create(undefined, ctx, managerSessionId, ownerOptionsFor(w.type, w.members));
				createdId = created.id;
				await roomOperations.advanceCreation(pendingRoomSessionId, roomLedgerKey, "manager_created");
				await teams.addRoomSession(req.params.id, created.id, { roomSessionId: pendingRoomSessionId });
				await roomOperations.advanceCreation(pendingRoomSessionId, roomLedgerKey, "manager_bound");
				await roomOperations.advanceCreation(pendingRoomSessionId, roomLedgerKey, "attached");
			} else {
				created = await sessions.create(undefined, ctx, undefined, ownerOptionsFor(w.type, w.members));
				createdId = created.id;
				const roomSessionId = w.type === "group" ? await teams.addRoomSession(req.params.id, created.id) : undefined;
				createdRoomSessionId = roomSessionId;
				if (w.type !== "group") await teams.addWindowSession(req.params.id, created.id);
			}
			const goal = requestedGoal;
			const completionBoundary = requestedBoundary;
			const workState = goal && completionBoundary && workStates
				? await workStates.create({
						sessionId: created.id,
						goal,
						completionBoundary,
						reviewMode: req.body.reviewMode,
						reviewerModel: req.body.reviewerModel,
						participantAgentIds: w.members,
						contractProvenance: { criteriaOrigin: "user_input", sourceMessageIds: [] },
						operationId: goalOperationId,
					})
				: null;
			return { session: created, workState, ...(createdRoomSessionId ? { roomSessionId: createdRoomSessionId } : {}) };
		} catch (err) {
			if (w.type === "group") {
				// §21.1 step 7：Goal 失败保留 attached 的空 RoomSession + Manager，供原键重试；
				// 只有 Manager Session 尚未创建时才清理事件目录。
				if (!createdId && pendingRoomSessionId && roomEvents) await roomEvents.remove(pendingRoomSessionId).catch(() => undefined);
			} else {
				if (createdId) {
					await teams.removeWindowSession(req.params.id, createdId).catch(() => undefined);
					await sessions.remove(createdId).catch(() => undefined);
				}
			}
			if (err instanceof WorkStateOperationConflictError) return reply.code(409).send({ error: err.message, code: err.code });
			return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
		}
	});

	/** First Manager send owns one durable Session identity across HTTP retries. */
	app.post<{ Params: { id: string }; Body: { content?: string; modelRef?: string; thinkingLevel?: string; attachments?: UploadInput[]; workspaceId?: string | null; cwdSnapshot?: string } }>("/api/rooms/:id/new-work", { bodyLimit: 28 * 1024 * 1024 }, async (req, reply) => {
		const room = await teams.getWindow(req.params.id);
		if (!room || room.type !== "solo") return reply.code(404).send({ error: "Manager 工作台不存在" });
		if (!req.body || !("workspaceId" in req.body) || typeof req.body.cwdSnapshot !== "string") {
			return reply.code(400).send({ error: "新工作必须指定发起时的 Workspace context" });
		}
		if (req.body.workspaceId !== (room.workspaceId ?? null) || req.body.cwdSnapshot !== room.cwdSnapshot) {
			return reply.code(409).send({ error: "Manager 已切换项目，请回到原项目后重试", code: "workspace_context_changed" });
		}
		const content = req.body?.content?.trim();
		if (!content || content.length > 100_000) return reply.code(400).send({ error: "新工作内容必须为 1–100000 字符" });
		if (req.body.modelRef !== undefined && (typeof req.body.modelRef !== "string" || !req.body.modelRef.trim() || req.body.modelRef.length > 512)) {
			return reply.code(400).send({ error: "新工作模型引用无效" });
		}
		const modelRef = req.body.modelRef?.trim();
		// 思考强度与模型同为预约身份的一部分（§10.6）：改档位等同改模型，须换操作键。
		if (req.body.thinkingLevel !== undefined && (typeof req.body.thinkingLevel !== "string" || !req.body.thinkingLevel.trim() || req.body.thinkingLevel.length > 32)) {
			return reply.code(400).send({ error: "新工作思考强度无效" });
		}
		const thinkingLevel = req.body.thinkingLevel?.trim();
		let attachmentIdentities;
		try { attachmentIdentities = identifyUploads(req.body.attachments ?? []); }
		catch (err) { return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) }); }
		if (attachmentIdentities.length && !localFiles?.uploads) return reply.code(400).send({ error: "平台未启用会话附件冻结" });
		const key = typeof req.headers["idempotency-key"] === "string" ? req.headers["idempotency-key"].trim() : "";
		if (!key) return reply.code(400).send({ error: "新工作需要 Idempotency-Key" });
		const contentHash = createHash("sha256").update(JSON.stringify([content, modelRef ?? null, thinkingLevel ?? null, attachmentIdentities])).digest("hex");
		const freezeId = createHash("sha256").update(JSON.stringify([key, contentHash])).digest("hex");
		const creation = await app.inject({
			method: "POST",
			url: `/api/rooms/${encodeURIComponent(room.id)}/sessions`,
			headers: { "idempotency-key": key },
			payload: { initialContentHash: contentHash, expectedWorkspaceId: req.body.workspaceId, expectedCwdSnapshot: req.body.cwdSnapshot },
		});
		if (creation.statusCode !== 200) return reply.code(creation.statusCode).send(creation.json());
		const sessionId = (creation.json() as { session: { id: string } }).session.id;
		const sessionContext = await teams.contextForSession(sessionId);
		if (!sessionContext || sessionContext.window.id !== room.id || sessionContext.workspaceId !== (req.body.workspaceId ?? undefined)
			|| sessionContext.cwdSnapshot !== req.body.cwdSnapshot || !sessionContext.active) {
			return reply.code(409).send({ error: "Manager 项目在创建期间发生变化，请回到原项目后重试", code: "workspace_context_changed" });
		}
		let pending = pendingNewWork.get(key);
		if (!pending) {
			pending = (async () => {
				const session = await sessions.open(sessionId);
				const firstUserEntry = session.sessionManager.getBranch().find((entry) => entry.type === "message" && entry.message.role === "user");
				if (firstUserEntry || session.messages.some((message) => message.role === "user")) {
					if (firstUserEntry?.type !== "message" || firstUserEntry.message.role !== "user") {
						throw new Error("首次发送尚未写入会话记录，请保留原操作键重试");
					}
					const message = await durableUserMessageText(session.sessionFile, firstUserEntry.id);
					if (message === null) throw new Error("首次发送尚未写入会话记录，请保留原操作键重试");
					const workspaceRoot = await realpath(room.cwdSnapshot).catch(() => path.resolve(room.cwdSnapshot));
					const workspacePath = path.resolve(room.cwdSnapshot);
					const pathReferences = (await Promise.all(localPathReferences(content).map(async (reference): Promise<FirstMessagePathReference | null> => {
						const lexical = path.resolve(reference.absolutePath);
						const canonical = await realpath(reference.absolutePath).catch(() => undefined);
						if (canonical) return isWithin(canonical, workspaceRoot) ? null : { token: reference.token, required: true };
						const definitelyExternal = !isWithin(lexical, workspaceRoot) && !isWithin(lexical, workspacePath);
						return { token: reference.token, required: definitelyExternal };
					}))).filter((reference): reference is FirstMessagePathReference => reference !== null);
					const matches = localFiles?.uploads
						? await localFiles.uploads.matchesFirstMessage(sessionId, message, content, attachmentIdentities, pathReferences)
						: pathReferences.every((reference) => !reference.required) && attachmentIdentities.length === 0 && message === content;
					if (!matches) throw new FirstWorkMessageConflictError();
				}
				if (!firstUserEntry && !session.messages.some((message) => message.role === "user")) {
					if (sessions.isRunning(sessionId)) throw new Error("首次发送仍在处理，请保留原操作键稍后重试");
					if (firstWorkHasExecutionEvidence(session.sessionManager.getBranch())) throw new FirstWorkMessageConflictError();
					await localFiles?.uploads?.discardUnacceptedFirstWork(sessionId, freezeId);
					const selectedModel = modelRef ? await sessions.setModel(sessionId, modelRef) : session.model;
					if (!selectedModel || !(await sessions.hasModelAuth(selectedModel.provider))) {
						throw new Error("请先为 Manager 配置模型；新工作草稿和 Session 已保留，可重试发送");
					}
					// 档位与模型同样在首发前落到预约 Session；非法值由 store 拒绝。
					if (thinkingLevel) await sessions.setThinkingLevel(sessionId, thinkingLevel);
					const sent = await app.inject({
						method: "POST",
						url: `/api/sessions/${encodeURIComponent(sessionId)}/messages`,
						headers: { "x-puddingteams-await-preflight": "1", "x-puddingteams-first-work-freeze-id": freezeId, "x-puddingteams-first-work-token": internalFirstWorkFreezeToken },
						payload: { content, attachments: req.body.attachments ?? [] },
					});
					if (sent.statusCode !== 200) throw new Error((sent.json() as { error?: string }).error ?? `首次发送失败：${sent.statusCode}`);
				}
				return { sessionId, accepted: true };
			})();
			pendingNewWork.set(key, pending);
			void pending.finally(() => {
				if (pendingNewWork.get(key) === pending) pendingNewWork.delete(key);
			}).catch(() => undefined);
		}
		try { return await pending; }
		catch (err) {
			return reply.code(err instanceof FirstWorkMessageConflictError ? 409 : 400).send({
				error: err instanceof Error ? err.message : String(err),
				sessionId,
				...(err instanceof FirstWorkMessageConflictError ? { code: "first_message_conflict" } : {}),
			});
		}
	});

	/** 删除普通会话或群聊 RoomSession（群聊级联删除全部成员 Session，支持 ?abortActive=true 先停止再删）。 */
	app.delete<{ Params: { id: string; sid: string }; Querystring: { abortActive?: string } }>(
		"/api/rooms/:id/sessions/:sid",
		async (req, reply) => {
			try {
				const owner = await teams.getWindow(req.params.id);
				if (!owner) return reply.code(404).send({ error: "window not found" });
				if (owner.type === "group") {
					const room = await teams.roomSession(req.params.sid);
					if (!room) {
						const participant = await teams.participantSession(req.params.sid);
						if (participant && participant.roomId !== req.params.id) return reply.code(404).send({ error: "session not found in window" });
						if (participant) return reply.code(409).send({ error: "Participant Session 由房间管理；请删除 RoomSession", code: "participant_session_managed" });
						return reply.code(404).send({ error: "session not found in window" });
					}
					if (room.roomId !== req.params.id) return reply.code(404).send({ error: "room session not found" });
					return await withRoomAdmissionLock(room.roomSessionId, async () => {
						if (roomRuntime) await roomRuntime.recoverPending(room.roomSessionId);
						const turns = await roomTurns?.list(room.roomSessionId) ?? [];
						const unknownTurn = turns.find((turn) => turn.status === "unknown");
						if (unknownTurn) {
							return reply.code(409).send({ error: `房间存在未对账的未知回合（${unknownTurn.id}），请先确认无运行后再删除`, code: "room_turn_unknown" });
						}
						const activeTurns = turns.filter((turn) => ACTIVE_TURN_STATUSES.has(turn.status));
						if (activeTurns.length > 0 && req.query.abortActive !== "true") {
							return reply.code(409).send({ error: `房间回合进行中，不能删除：${activeTurns[0]!.id}`, code: "room_turn_active", activeTurnCount: activeTurns.length });
						}
						// 在任何破坏性 abort 之前校验最后一个 RoomSession 不可单独删除。
						if ((owner.roomSessionIds ?? []).length <= 1) {
							return reply.code(409).send({ error: "群聊至少保留一个会话；如需删除请删除整个群聊窗口", code: "last_room_session" });
						}
						if (activeTurns.length > 0) {
							if (!roomRuntime) {
								return reply.code(409).send({ error: `房间回合进行中，不能删除：${activeTurns[0]!.id}`, code: "room_turn_active", activeTurnCount: activeTurns.length });
							}
							await roomRuntime.abort(room.roomSessionId);
						}
						const participants = await teams.participantSessionsForRoom(room.roomSessionId);
						// 先收敛各 Participant 的 Run/Delegation/审批；失败则不删任何文件。
						if (invoker) {
							for (const participant of participants) {
								await invoker.closeManagerSession(participant.agentSessionId, async () => undefined, async () => undefined);
							}
						}
						const { removed, blocked, agentSessionIds } = await teams.removeRoomSession(req.params.id, room.roomSessionId);
						if (blocked) throw new Error(blocked);
						if (!removed) throw new Error("session not found in window");
						for (const agentSessionId of agentSessionIds) {
							await sessions.remove(agentSessionId);
							await workStates?.removeSession(agentSessionId);
						}
						roomRuntime?.bus.clearRoomStreams(room.roomSessionId);
						await roomRuntime?.summaryCache.removeRoom(room.roomSessionId).catch(() => undefined);
						if (roomEvents) await roomEvents.remove(room.roomSessionId);
						else {
							await roomTurns?.removeRoom(room.roomSessionId).catch(() => undefined);
							await roomOperations?.removeRoom(room.roomSessionId).catch(() => undefined);
						}
						await roomActivity?.removeRoom(room.roomSessionId).catch(() => undefined);
						if (localFiles?.attachmentRoot) await rm(path.join(localFiles.attachmentRoot, room.roomSessionId), { recursive: true, force: true });
						return reply.code(204).send();
					});
				}
				const located = await teams.contextForSession(req.params.sid);
				if (!located || located.window.id !== owner.id) return reply.code(404).send({ error: "session not found in window" });
				const remove = async () => {
					const current = await teams.getWindow(req.params.id);
					// 「窗口至少保留一个会话」只约束活跃上下文；删除 parked
					// 上下文里的（已归档）会话不影响窗口当前工作区。
					const inActiveContext = current?.sessions.includes(req.params.sid) ?? false;
					if (current && inActiveContext && current.sessions.length <= 1) {
						// pinned（solo manager）窗口不可删除，其最后一个会话的删除语义
						// 是「重置」：先补一个新空会话并激活，再删旧的，窗口始终
						// 保留至少一个会话。
						if (!current.pinned) throw new Error("窗口至少要保留一个会话");
						const created = await sessions.create(undefined, await contextFor(current), undefined, ownerOptionsFor(current.type, current.members));
						await teams.addWindowSession(current.id, created.id);
					}
					const { removed, blocked } = await teams.removeWindowSession(req.params.id, req.params.sid);
					if (blocked) throw new Error(blocked);
					if (!removed) throw new Error("session not found in window");
					await sessions.remove(req.params.sid);
					await workStates?.removeSession(req.params.sid);
				};
				const preflight = async () => {
					const current = await teams.getWindow(req.params.id);
					if (current?.sessions.includes(req.params.sid)) {
						if (current.sessions.length <= 1 && !current.pinned) throw new Error("窗口至少要保留一个会话");
						return;
					}
					const found = await teams.contextForSession(req.params.sid);
					if (!found || found.window.id !== req.params.id) throw new Error("session not found in window");
				};
				if (invoker) await invoker.closeManagerSession(req.params.sid, preflight, remove);
				else {
					await preflight();
					await remove();
				}
				return reply.code(204).send();
			} catch (err) {
				const message = err instanceof Error ? err.message : String(err);
				return reply.code(message === "session not found in window" ? 404 : 400).send({ error: message });
			}
		},
	);

	/** 重命名窗口内的 session；名称写入 session 自身，不改变窗口名称。 */
	app.patch<{ Params: { id: string; sid: string }; Body: { name?: string } }>(
		"/api/rooms/:id/sessions/:sid",
		async (req, reply) => {
			const w = await teams.getWindow(req.params.id);
			if (!w) return reply.code(404).send({ error: "window not found" });
			if (typeof req.body?.name !== "string") {
				return reply.code(400).send({ error: "body must be { name: string }" });
			}
			if (w.type === "group") {
				const room = await teams.roomSession(req.params.sid);
				const participant = room ? undefined : await teams.participantSession(req.params.sid);
				const roomSessionId = room?.roomSessionId ?? participant?.roomSessionId;
				if (!roomSessionId) return reply.code(404).send({ error: "session not found in window" });
				const renamed = await teams.renameRoomSession(roomSessionId, req.body.name);
				return { session: { id: roomSessionId, name: renamed.customName ?? "" }, roomSessionId };
			}
			const { sessions: sessionIds } = await teams.windowSessionList(w.id);
			if (!sessionIds.includes(req.params.sid)) return reply.code(404).send({ error: "session not found in window" });
			try {
				await sessions.rename(req.params.sid, req.body.name);
				const summary = await summarize(w);
				return { session: summary.sessions.find((item) => item.id === req.params.sid)! };
			} catch (err) {
				return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
			}
		},
	);

	/** 仅切换本窗口的普通会话。 */
	app.post<{ Params: { id: string; sid: string } }>(
		"/api/rooms/:id/sessions/:sid/activate",
		async (req, reply) => {
			try {
				const window = await teams.getWindow(req.params.id);
				if (window?.type === "group") {
					const room = await teams.roomSession(req.params.sid);
					if (room) await teams.setActiveRoomSession(req.params.id, req.params.sid);
					else {
						const participant = await teams.participantSession(req.params.sid);
						if (!participant) throw new Error("session not in window");
						await teams.setActiveRoomSession(req.params.id, participant.roomSessionId);
					}
					return { ok: true };
				}
				await teams.setActiveWindowSession(req.params.id, req.params.sid);
				return { ok: true };
			} catch (err) {
				return reply.code(400).send({ error: err instanceof Error ? err.message : String(err) });
			}
		},
	);
}
