import { createHash, randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import {
	RoomContextTooLargeError,
	buildAdaptiveRoomContext,
	type BuiltRoomContext,
} from "./room-context.js";
import { RoomEventStore, type RoomAttachmentRef, type RoomEvent, type RoomEventToolSummary } from "./room-event-store.js";
import {
	ACTIVE_TURN_STATUSES,
	ParticipantTurnStore,
	type ParticipantTurn,
	type ParticipantTurnExecution,
	type ParticipantTurnStatus,
} from "./participant-turn-store.js";
import type { ParticipantBinding, ParticipantBindingPort } from "./participant-binding-registry.js";
import { RoomTurnService, type ProjectionResult, type TurnFinishMeta } from "./room-turn-service.js";
import { RoomOperationStore } from "./room-operation-store.js";
import { withRoomAdmissionLock } from "./room-admission-lock.js";
import { publicTurn, type RoomEventBus } from "./room-event-bus.js";
import type { RoomActivityStore } from "./room-activity-store.js";
import type { RoomFanoutStore } from "./room-fanout-store.js";
import type { RoomSummaryCache } from "./room-summary-cache.js";

/**
 * 房间消息路由（方案 §6、§8.1、§8.2、§19.2、§21.2）。
 *
 * send() 只负责准入：在同一房间的原子锁内完成操作账本 reserve、用户
 * RoomEvent、ParticipantTurn/ParticipantInput 与 accepted。runner 在锁外执行，
 * HTTP 响应不等待模型生成；终态由 execute() 投影。
 */

export class RoomMessageError extends Error {
	constructor(readonly code:
		| "invalid_message"
		| "invalid_mentions"
		| "invalid_delivery"
		| "room_turn_active"
		| "participant_binding_required"
		| "context_too_large"
		| "message_operation_conflict"
		| "message_delivery_unconfirmed"
		| "participant_unavailable"
		| "participant_delivery_unsupported", message: string) {
		super(message);
		this.name = "RoomMessageError";
	}
}

export interface RoomParticipantTarget {
	agentId: string;
	agentSessionId: string;
	role: "manager" | "worker";
}

export interface RoomParticipantRunnerInput {
	roomSessionId: string;
	turn: ParticipantTurn;
	binding: ParticipantBinding;
	prompt: string;
	context: BuiltRoomContext;
	signal?: AbortSignal;
	/** direct_chat 等执行载体接单后立即写入 execution/delegationIds，支持运行中 cancel 与实时投影。 */
	onExecutionStarted?(execution: ParticipantTurnExecution, delegationIds?: string[]): Promise<void>;
	/** runner 在组合输入真正落盘/接单后调用；调用前 accepted 不会返回。 */
	markInputDurable(agentUserEntryId?: string): Promise<void>;
}

export interface RoomParticipantRunnerResult {
	status: "completed" | "failed" | "cancelled" | "waiting_input" | "unknown" | "reconciling";
	finalContent?: string;
	terminalReason?: string;
	execution?: ParticipantTurnExecution;
	delegationIds?: string[];
	fromEntryId?: string;
	toEntryId?: string;
	durationMs?: number;
	toolSummary?: RoomEventToolSummary;
}

export interface RoomParticipantFollowUpInput {
	roomSessionId: string;
	turn: ParticipantTurn;
	binding: ParticipantBinding;
	text: string;
	markInputDurable(agentUserEntryId?: string): Promise<void>;
}

export interface RoomParticipantRunner {
	run(input: RoomParticipantRunnerInput): Promise<RoomParticipantRunnerResult>;
	/** 原生 followUp：应把输入交给同一 Agent 会话队列，不另起 runner。 */
	followUp?(input: RoomParticipantFollowUpInput): Promise<"durable" | "queued">;
	/** 写 RoomEvent 之前先判定该 Participant 是否支持 followUp。 */
	supportsFollowUp?(binding: ParticipantBinding): Promise<boolean>;
}

export interface RoomContextBudget {
	/** 模型上下文总预算（字符上界）。 */
	maxChars: number;
	/** Agent 指令/Skills/模板等固定占用。 */
	agentInstructionChars?: number;
	/** 预留给模型输出的空间。 */
	reservedOutputChars?: number;
}

export interface RoomMessageRouterDeps {
	events: RoomEventStore;
	turns: ParticipantTurnStore;
	bindings: ParticipantBindingPort;
	turnService: RoomTurnService;
	operations: RoomOperationStore;
	runner: RoomParticipantRunner;
	/** 目标还没有 ParticipantBinding 时创建（P0-A 由测试夹具提供）。 */
	ensureParticipant?: (roomSessionId: string, agentId: string) => Promise<ParticipantBinding>;
	/** 每次发送前校验成员当前仍属于房间且未被停用（即使 active binding 已存在）。 */
	validateParticipant?: (roomSessionId: string, agentId: string) => Promise<void>;
	managerAgentId: string;
	agentNames?: Record<string, string>;
	/** 动态获取最新展示名映射（优于静态 agentNames）。 */
	resolveAgentNames?: () => Promise<Record<string, string>>;
	budget: RoomContextBudget;
	/** 房间级滚动公共摘要缓存（§4.4 单次超长历史压缩）。 */
	summaryCache?: RoomSummaryCache;
	/** 超过该舒适阈值时自动启用滚动公共摘要 + 近期原文；默认 40,000 字符。 */
	comfortContextChars?: number;
	bus?: RoomEventBus;
	activity?: RoomActivityStore;
	/** 保留以兼容旧启动清理；并行多 @ 不再依赖串行 fanout 计划。 */
	fanouts?: RoomFanoutStore;
	knowledge?: {
		ownerId: string;
		sources: {
			createText(ownerId: string, text: string, origin?: Record<string, unknown>): Promise<{ id: string }>;
			createUploads?(ownerId: string, uploads: Array<{ filename: string; mediaType: string; data: string }>, origin?: Record<string, unknown>): Promise<Array<{ id: string }>>;
		};
	};
	now?: () => string;
}

export interface SendRoomMessageInput {
	roomSessionId: string;
	content: string;
	mentions: string[];
	attachments?: RoomAttachmentRef[];
	operationId: string;
	delivery?: "normal" | "followUp";
	/** followUp 必填：迟到的输入不能追加到下一回合。 */
	expectedParticipantTurnId?: string;
}

export interface SendRoomMessageResult {
	/** followUp 排队时 accepted 只代表 SDK 已接单，原生输入仍未落盘。 */
	persistence?: "durable" | "pending";
	roomEventId: string;
	turnId: string;
	/** 多 @ 并行扇出时返回全部创建的 Turn ID。 */
	turnIds?: string[];
	status: ParticipantTurnStatus;
	replayed: boolean;
}

const ACTIVE_STATUSES = ACTIVE_TURN_STATUSES;

function hashText(text: string): string {
	return createHash("sha256").update(text).digest("hex");
}

function requestHash(input: SendRoomMessageInput, content: string): string {
	return createHash("sha256").update(JSON.stringify({
		content,
		mentions: [...input.mentions].sort(),
		attachments: (input.attachments ?? []).map((item) => [item.name, item.sha256, item.size]),
		delivery: input.delivery ?? "normal",
		expectedParticipantTurnId: input.expectedParticipantTurnId ?? null,
	})).digest("hex");
}

function effectiveBudget(budget: RoomContextBudget): number {
	for (const [name, value] of Object.entries(budget)) {
		if (!Number.isSafeInteger(value) || value < 0) throw new RoomMessageError("invalid_delivery", `房间上下文预算 ${name} 必须是非负整数`);
	}
	const effective = budget.maxChars - (budget.agentInstructionChars ?? 0) - (budget.reservedOutputChars ?? 0);
	if (effective <= 0) throw new RoomMessageError("context_too_large", "房间上下文预算不足以容纳固定占用");
	return effective;
}

export class RoomMessageRouter {
	private readonly executions = new Map<string, Promise<void>>();
	private readonly abortControllers = new Map<string, AbortController>();

	constructor(private readonly deps: RoomMessageRouterDeps) {}

	/** 通知正在运行的 Turn 取消（搭配 sessions.abort / invoker.cancel 使用）。 */
	signalAbort(roomSessionId: string, turnId: string): void {
		this.abortControllers.get(this.executionKey(roomSessionId, turnId))?.abort();
	}

	/** 活动读模型不得阻断准入/投影；失败只丢投影，重启可重建。 */
	private async knowledgeSourceIds(eventId: string, binding: ParticipantBinding, text: string, attachments?: RoomAttachmentRef[]): Promise<string[] | undefined> {
		if (!this.deps.knowledge) return undefined;
		const origin = {
			sessionId: binding.agentSessionId, messageId: eventId, windowId: binding.roomId,
			roomSessionId: binding.roomSessionId, sourceRoomEventId: eventId, channel: "user_input",
		};
		const ids: string[] = [];
		if (text.trim()) {
			try { ids.push((await this.deps.knowledge.sources.createText(this.deps.knowledge.ownerId, text, origin)).id); }
			catch { /* read model may be unavailable */ }
		}
		if (attachments?.length && this.deps.knowledge.sources.createUploads) {
			try {
				const uploads = await Promise.all(attachments.map(async (item) => ({
					filename: item.name, mediaType: item.mediaType,
					data: (await readFile(item.path)).toString("base64"),
				})));
				const sources = await this.deps.knowledge.sources.createUploads(this.deps.knowledge.ownerId, uploads, origin);
				ids.push(...sources.map((source) => source.id));
			} catch { /* attachment source best effort */ }
		}
		return ids.length ? ids : undefined;
	}

	private async recordActivity(roomSessionId: string, event: RoomEvent, unread = true): Promise<void> {
		try { await this.deps.activity?.record(roomSessionId, { eventId: event.id, at: event.createdAt, preview: event.content, unread }); }
		catch { /* read model only */ }
	}

	private now(): string {
		return this.deps.now?.() ?? new Date().toISOString();
	}

	private executionKey(roomSessionId: string, turnId: string): string {
		return `${roomSessionId}\u0000${turnId}`;
	}

	/** 结构化接收人：校验成员有效性（即使已有 active binding）并按需懒建。 */
	async resolveTargets(roomSessionId: string, mentions: readonly string[]): Promise<RoomParticipantTarget[]> {
		const unique = [...new Set(mentions)];
		if (unique.length !== mentions.length) throw new RoomMessageError("invalid_mentions", "mentions 不能重复");
		if (!unique.length) return [await this.resolveTarget(roomSessionId, [])];
		const targets: RoomParticipantTarget[] = [];
		for (const agentId of unique) {
			if (this.deps.validateParticipant) await this.deps.validateParticipant(roomSessionId, agentId);
			let binding = await this.deps.bindings.get(roomSessionId, agentId);
			if (!binding && this.deps.ensureParticipant) binding = await this.deps.ensureParticipant(roomSessionId, agentId);
			if (!binding) throw new RoomMessageError("participant_binding_required", `agent ${agentId} 没有可用的 ParticipantSession`);
			targets.push({ agentId: binding.agentId, agentSessionId: binding.agentSessionId, role: binding.role });
		}
		return targets;
	}

	async resolveTarget(roomSessionId: string, mentions: readonly string[]): Promise<RoomParticipantTarget> {
		const unique = [...new Set(mentions)];
		if (unique.length !== mentions.length) throw new RoomMessageError("invalid_mentions", "mentions 不能重复");
		if (unique.length > 1) throw new RoomMessageError("invalid_mentions", "单目标解析只接受至多一个 mention");
		const agentId = unique[0] ?? this.deps.managerAgentId;
		if (this.deps.validateParticipant) await this.deps.validateParticipant(roomSessionId, agentId);
		let binding = await this.deps.bindings.get(roomSessionId, agentId);
		if (!binding && this.deps.ensureParticipant) binding = await this.deps.ensureParticipant(roomSessionId, agentId);
		if (!binding) throw new RoomMessageError("participant_binding_required", `agent ${agentId} 没有可用的 ParticipantSession`);
		return { agentId: binding.agentId, agentSessionId: binding.agentSessionId, role: binding.role };
	}

	private async activeTurns(roomSessionId: string): Promise<ParticipantTurn[]> {
		const turns = await this.deps.turns.list(roomSessionId);
		return turns.filter((turn) => ACTIVE_STATUSES.has(turn.status));
	}

	private async activeTurnForSession(roomSessionId: string, agentSessionId: string): Promise<ParticipantTurn | undefined> {
		const active = await this.activeTurns(roomSessionId);
		return active.find((turn) => turn.agentSessionId === agentSessionId);
	}

	private async buildContext(params: {
		roomSessionId: string;
		events: readonly RoomEvent[];
		after?: string;
		through?: string;
		allowNonTailCutoff?: boolean;
		eventId: string;
		content: string;
		mentions: string[];
		attachments?: RoomAttachmentRef[];
		targetAgentId: string;
		targetAgentSessionId?: string;
	}): Promise<BuiltRoomContext> {
		const agentNames = this.deps.resolveAgentNames
			? await this.deps.resolveAgentNames().catch(() => this.deps.agentNames ?? {})
			: this.deps.agentNames;
		let skipTurnIds: Set<string> | undefined;
		if (params.targetAgentSessionId) {
			const turns = await this.deps.turns.list(params.roomSessionId);
			const ownIds = turns
				.filter((turn) => turn.agentSessionId === params.targetAgentSessionId && turn.status === "completed")
				.map((turn) => turn.id);
			if (ownIds.length) skipTurnIds = new Set(ownIds);
		}
		try {
			return await buildAdaptiveRoomContext({
				roomSessionId: params.roomSessionId,
				events: params.events,
				...(params.after ? { after: params.after } : {}),
				...(params.through ? { through: params.through } : {}),
				...(params.allowNonTailCutoff ? { allowNonTailCutoff: true } : {}),
				...(skipTurnIds ? { skipTurnIds } : {}),
				current: {
					eventId: params.eventId,
					content: params.content,
					mentions: params.mentions,
					...(params.attachments?.length ? { attachments: params.attachments } : {}),
					targetAgentName: agentNames?.[params.targetAgentId] ?? params.targetAgentId,
				},
				maxChars: effectiveBudget(this.deps.budget),
				...(this.deps.summaryCache ? { summaryCache: this.deps.summaryCache } : {}),
				...(this.deps.comfortContextChars !== undefined ? { comfortChars: this.deps.comfortContextChars } : {}),
				...(agentNames ? { agentNames } : {}),
			});
		} catch (error) {
			if (error instanceof RoomContextTooLargeError) throw new RoomMessageError("context_too_large", error.message);
			throw error;
		}
	}

	/** 准入返回后执行在后台继续；测试/调用方可用 waitForTurn 等终态。 */
	async send(input: SendRoomMessageInput): Promise<SendRoomMessageResult> {
		const content = input.content.trim();
		if (!content) throw new RoomMessageError("invalid_message", "消息正文不能为空");
		const uniqueMentions = [...new Set(input.mentions)];
		if (uniqueMentions.length !== input.mentions.length) throw new RoomMessageError("invalid_mentions", "mentions 不能重复");
		if (uniqueMentions.length > 8) throw new RoomMessageError("invalid_mentions", "一次最多 @ 8 个 Participant");
		const delivery = input.delivery ?? "normal";
		if (delivery === "normal" && input.expectedParticipantTurnId) throw new RoomMessageError("invalid_delivery", "normal 消息不能携带 expectedParticipantTurnId");
		if (delivery === "followUp" && !input.expectedParticipantTurnId) throw new RoomMessageError("invalid_delivery", "followUp 必须携带 expectedParticipantTurnId");
		const hash = requestHash({ ...input, content }, content);

		return withRoomAdmissionLock(input.roomSessionId, async () => {
			const replay = await this.deps.operations.getMessage(input.roomSessionId, input.operationId);
			if (replay) {
				if (replay.requestHash !== hash) throw new RoomMessageError("message_operation_conflict", "同一消息键已用于不同请求");
				if ((replay.phase === "accepted" || replay.phase === "participant_input_durable")
					&& replay.roomEventId && replay.participantTurnId) {
					const turn = await this.deps.turns.get(input.roomSessionId, replay.participantTurnId);
					if (!turn) throw new RoomMessageError("message_delivery_unconfirmed", "消息账本指向的 Turn 不存在；请刷新时间线核对");
					const durable = turn.inputs.some((item) =>
						(item.operationId === input.operationId || item.operationId.startsWith(`${input.operationId}::`))
						&& item.persistence === "durable");
					if (!durable) throw new RoomMessageError("message_delivery_unconfirmed", "输入尚未落盘；请刷新时间线核对");
					if (replay.phase !== "accepted") await this.deps.operations.advanceMessage(input.roomSessionId, input.operationId, "accepted");
					const allForEvent = (await this.deps.turns.list(input.roomSessionId))
						.filter((item) => item.sourceRoomEventId === replay.roomEventId)
						.map((item) => item.id);
					return {
						roomEventId: replay.roomEventId,
						turnId: replay.participantTurnId,
						...(allForEvent.length > 1 ? { turnIds: allForEvent } : {}),
						status: turn.status,
						replayed: true,
					};
				}
				if (replay.phase === "participant_bound" && replay.participantTurnId) {
					const turn = await this.deps.turns.get(input.roomSessionId, replay.participantTurnId);
					const pending = turn?.inputs.find((item) => item.operationId === input.operationId && item.delivery === "followUp");
					if (pending) return { roomEventId: replay.roomEventId ?? "", turnId: replay.participantTurnId, status: turn!.status, replayed: true, persistence: "pending" };
				}
				throw new RoomMessageError("message_delivery_unconfirmed", "消息已受理但尚未确认输入落盘；请刷新时间线核对");
			}

			let events: RoomEvent[];
			try { events = await this.deps.events.read(input.roomSessionId); }
			catch (error) {
				if (error instanceof Error && error.name === "RoomSessionNotFoundError") {
					await this.deps.events.create(input.roomSessionId);
					events = [];
				} else throw error;
			}
			if (delivery === "followUp") {
				const active = (await this.activeTurns(input.roomSessionId))
					.find((turn) => turn.id === input.expectedParticipantTurnId);
				if (!active) {
					throw new RoomMessageError("invalid_delivery", "followUp 的目标回合已不活动");
				}
				const binding = await this.deps.bindings.findActiveBySession(input.roomSessionId, active.agentSessionId);
				if (!binding) throw new RoomMessageError("participant_binding_required", "followUp 的 ParticipantSession 没有 active binding");
				if (input.mentions.length > 1) {
					throw new RoomMessageError("invalid_delivery", "followUp 只能发给当前回合的单个 Participant");
				}
				if (input.mentions.length === 1 && input.mentions[0] !== binding.agentId) {
					throw new RoomMessageError("invalid_delivery", `followUp 的 mentions 必须指向当前 Participant: ${binding.agentId}`);
				}
				if (this.deps.validateParticipant) await this.deps.validateParticipant(input.roomSessionId, binding.agentId);
				if (!this.deps.runner.followUp
					|| (this.deps.runner.supportsFollowUp && !(await this.deps.runner.supportsFollowUp(binding)))) {
					throw new RoomMessageError("participant_delivery_unsupported", "当前 Participant 不支持原生 followUp");
				}
				const eventId = randomUUID();
				const mentions = [binding.agentId];
				const draft = {
					id: eventId, kind: "message" as const, actor: { kind: "user" as const },
					content, mentions,
					...(input.attachments?.length ? { attachments: input.attachments } : {}),
					createdAt: this.now(),
				};
				const followContext = await this.buildContext({
					roomSessionId: input.roomSessionId,
					events,
					...(binding.lastRoomEntryId ? { after: binding.lastRoomEntryId } : {}),
					eventId, content, mentions,
					...(input.attachments?.length ? { attachments: input.attachments } : {}),
					targetAgentId: binding.agentId,
					targetAgentSessionId: binding.agentSessionId,
				});
				const reserved = await this.deps.operations.reserveMessage(input.roomSessionId, { key: input.operationId, requestHash: hash });
				if (!reserved.created) throw new RoomMessageError("message_delivery_unconfirmed", "消息操作已存在但未确认 accepted");
				const sourceIds = await this.knowledgeSourceIds(eventId, binding, content, input.attachments);
				const userEvent = await this.deps.events.append(input.roomSessionId, sourceIds ? { ...draft, knowledgeSourceIds: sourceIds } : draft);
				await this.deps.operations.advanceMessage(input.roomSessionId, input.operationId, "user_event_appended", { roomEventId: userEvent.id });
				this.deps.bus?.publish(input.roomSessionId, { type: "room_event", event: userEvent });
				await this.recordActivity(input.roomSessionId, userEvent, false);
				const appended = await this.deps.turns.appendInput(input.roomSessionId, active.id, {
					operationId: input.operationId,
					sourceRoomEventId: userEvent.id,
					...(binding.lastRoomEntryId ? { contextFromAfterRoomEventId: binding.lastRoomEntryId } : {}),
					contextThroughRoomEventId: userEvent.id,
					inputHash: hashText(followContext.text),
					delivery: "followUp",
					persistence: "pending",
				});
				await this.deps.operations.advanceMessage(input.roomSessionId, input.operationId, "participant_bound", {
					agentSessionId: binding.agentSessionId, participantTurnId: active.id,
				});
				let durableMarked = false;
				let acceptedMarked = false;
				let resolveDurable!: () => void;
				const durableReached = new Promise<void>((resolve) => { resolveDurable = resolve; });
				const finalizeAccepted = async () => {
					if (acceptedMarked) return;
					await this.deps.operations.advanceMessage(input.roomSessionId, input.operationId, "accepted");
					acceptedMarked = true;
				};
				const markInputDurable = async (agentUserEntryId?: string) => {
					if (durableMarked) return;
					await this.deps.turnService.markInputDurable(input.roomSessionId, active.id, input.operationId, agentUserEntryId);
					await this.deps.operations.advanceMessage(input.roomSessionId, input.operationId, "participant_input_durable");
					durableMarked = true;
					resolveDurable();
					await finalizeAccepted();
				};
				const pendingDurable = this.deps.runner.followUp({ roomSessionId: input.roomSessionId, turn: appended.turn, binding, text: followContext.text, markInputDurable });
				let disposition: "durable" | "queued";
				try {
					disposition = await pendingDurable;
				} catch (error) {
					throw error instanceof RoomMessageError ? error
						: new RoomMessageError("participant_delivery_unsupported", error instanceof Error ? error.message : String(error));
				}
				if (disposition === "queued") {
					return { roomEventId: userEvent.id, turnId: active.id, status: appended.turn.status, replayed: false, persistence: "pending" };
				}
				await Promise.race([durableReached, Promise.resolve()]);
				if (!durableMarked) throw new RoomMessageError("message_delivery_unconfirmed", "followUp 输入未确认落盘；请刷新时间线核对");
				await finalizeAccepted();
				return { roomEventId: userEvent.id, turnId: active.id, status: appended.turn.status, replayed: false, persistence: "durable" };
			}
			if (uniqueMentions.length > 1) {
				return await this.sendParallelFanout(input, events, uniqueMentions, hash);
			}
			// 单目标路由：按 (roomSessionId, agentId) 判定忙碌，允许跨成员并发执行。
			const target = await this.resolveTarget(input.roomSessionId, input.mentions);
			const binding = await this.deps.bindings.get(input.roomSessionId, target.agentId);
			if (!binding) throw new RoomMessageError("participant_binding_required", `agent ${target.agentId} 没有 active binding`);

			const active = await this.activeTurnForSession(input.roomSessionId, target.agentSessionId);
			if (active) {
				if (active.status === "unknown" || active.status === "reconciling") {
					throw new RoomMessageError("room_turn_active", `@${target.agentId} 存在待对账回合：${active.id}，请先解除`);
				}
				const nativeFollowUp = this.deps.runner.supportsFollowUp
					? await this.deps.runner.supportsFollowUp(binding)
					: Boolean(this.deps.runner.followUp);
				if (nativeFollowUp) {
					throw new RoomMessageError("room_turn_active", "当前 Participant 支持 followUp；请使用 delivery=followUp");
				}
				const eventId = randomUUID();
				const mentions = [binding.agentId];
				// 写前预算检查：非 Pi 忙碌排队也必须遵循零写入 422。
				await this.buildContext({
					roomSessionId: input.roomSessionId,
					events,
					...(binding.lastRoomEntryId ? { after: binding.lastRoomEntryId } : {}),
					eventId, content, mentions,
					...(input.attachments?.length ? { attachments: input.attachments } : {}),
					targetAgentId: binding.agentId,
					targetAgentSessionId: binding.agentSessionId,
				});
				const draft = {
					id: eventId, kind: "message" as const, actor: { kind: "user" as const },
					content, mentions,
					...(input.attachments?.length ? { attachments: input.attachments } : {}),
					createdAt: this.now(),
				};
				const reserved = await this.deps.operations.reserveMessage(input.roomSessionId, { key: input.operationId, requestHash: hash });
				if (!reserved.created) throw new RoomMessageError("message_delivery_unconfirmed", "消息操作已存在但未确认 accepted");
				const sourceIds = await this.knowledgeSourceIds(eventId, binding, content, input.attachments);
				const userEvent = await this.deps.events.append(input.roomSessionId, sourceIds ? { ...draft, knowledgeSourceIds: sourceIds } : draft);
				await this.deps.operations.advanceMessage(input.roomSessionId, input.operationId, "user_event_appended", { roomEventId: userEvent.id });
				this.deps.bus?.publish(input.roomSessionId, { type: "room_event", event: userEvent });
				await this.recordActivity(input.roomSessionId, userEvent, false);
				await this.deps.turns.appendInput(input.roomSessionId, active.id, {
					operationId: input.operationId,
					sourceRoomEventId: userEvent.id,
					...(binding.lastRoomEntryId ? { contextFromAfterRoomEventId: binding.lastRoomEntryId } : {}),
					contextThroughRoomEventId: userEvent.id,
					inputHash: hashText(content),
					delivery: "normal",
					persistence: "pending",
				});
				await this.deps.operations.advanceMessage(input.roomSessionId, input.operationId, "participant_bound", {
					agentSessionId: binding.agentSessionId, participantTurnId: active.id,
				});
				return { roomEventId: userEvent.id, turnId: active.id, status: active.status, replayed: false, persistence: "pending" };
			}

			const eventId = randomUUID();
			const mentions = [...new Set(input.mentions)];
			const draft = {
				id: eventId,
				kind: "message" as const,
				actor: { kind: "user" as const },
				content,
				mentions,
				...(input.attachments?.length ? { attachments: input.attachments } : {}),
				createdAt: this.now(),
			};
			const context = await this.buildContext({
				roomSessionId: input.roomSessionId,
				events,
				...(binding.lastRoomEntryId ? { after: binding.lastRoomEntryId } : {}),
				eventId, content, mentions,
				...(input.attachments?.length ? { attachments: input.attachments } : {}),
				targetAgentId: target.agentId,
				targetAgentSessionId: binding.agentSessionId,
			});

			const reserved = await this.deps.operations.reserveMessage(input.roomSessionId, { key: input.operationId, requestHash: hash });
			if (!reserved.created) throw new RoomMessageError("message_delivery_unconfirmed", "消息操作已存在但未确认 accepted");
			// 先完成预算与 operation 预留，再冻结知识来源，避免 422/冲突留下孤儿 source。
			const sourceIds = await this.knowledgeSourceIds(eventId, binding, content, input.attachments);
			const eventDraft = sourceIds ? { ...draft, knowledgeSourceIds: sourceIds } : draft;
			const userEvent = await this.deps.events.append(input.roomSessionId, eventDraft);
			await this.deps.operations.advanceMessage(input.roomSessionId, input.operationId, "user_event_appended", { roomEventId: userEvent.id });
			this.deps.bus?.publish(input.roomSessionId, { type: "room_event", event: userEvent });
			await this.recordActivity(input.roomSessionId, userEvent, false);

			const begun = await this.deps.turnService.begin({
				roomSessionId: input.roomSessionId,
				agentId: target.agentId,
				agentSessionId: target.agentSessionId,
				sourceRoomEventId: userEvent.id,
				operationId: input.operationId,
				inputHash: hashText(context.text),
				...(binding.lastRoomEntryId ? { contextFromAfterRoomEventId: binding.lastRoomEntryId } : {}),
			});
			const turn = await this.deps.turnService.start(input.roomSessionId, begun.turn.id);
			this.deps.bus?.publish(input.roomSessionId, { type: "participant_turn", turn: publicTurn(turn) });
			await this.deps.operations.advanceMessage(input.roomSessionId, input.operationId, "participant_bound", {
				agentSessionId: target.agentSessionId, participantTurnId: turn.id,
			});
			let durableMarked = false;
			let resolveDurable!: () => void;
			const durableReached = new Promise<void>((resolve) => { resolveDurable = resolve; });
			const markInputDurable = async (agentUserEntryId?: string) => {
				if (durableMarked) return;
				await this.deps.turnService.markInputDurable(input.roomSessionId, turn.id, input.operationId, agentUserEntryId);
				await this.deps.operations.advanceMessage(input.roomSessionId, input.operationId, "participant_input_durable");
				durableMarked = true;
				resolveDurable();
			};
			const execution = this.execute(input.roomSessionId, turn.id, {
				roomSessionId: input.roomSessionId,
				turn,
				binding,
				prompt: context.text,
				context,
				markInputDurable,
			});
			await Promise.race([durableReached, execution.then(() => undefined, () => undefined)]);
			if (!durableMarked) {
				throw new RoomMessageError("message_delivery_unconfirmed", "组合输入未确认落盘；消息已公开，请刷新时间线核对");
			}
			await this.deps.operations.advanceMessage(input.roomSessionId, input.operationId, "accepted");
			return { roomEventId: userEvent.id, turnId: turn.id, status: turn.status, replayed: false };
		});
	}

	/** followUp 可能仍在 native 队列；完成终态前必须等所有输入 durable。 */
	private async waitForDurableInputs(roomSessionId: string, turnId: string, timeoutMs = 30 * 60_000): Promise<boolean> {
		const deadline = Date.now() + timeoutMs;
		while (Date.now() < deadline) {
			const turn = await this.deps.turns.get(roomSessionId, turnId);
			if (!turn) return false;
			if (!["admitted", "running", "waiting_input", "reconciling"].includes(turn.status)) return true;
			if (turn.inputs.every((input) => input.persistence === "durable")) return true;
			await new Promise((resolve) => setTimeout(resolve, 100));
		}
		return false;
	}

	/** 非 Pi 队列：首个 run 结束后，按顺序消费 pending normal 输入。 */
	private async drainQueuedNormalInputs(roomSessionId: string, turnId: string, binding: ParticipantBinding): Promise<{ terminal: boolean; finalContent?: string }> {
		let finalContent: string | undefined;
		while (true) {
			const turn = await this.deps.turns.get(roomSessionId, turnId);
			if (!turn || !["admitted", "running", "waiting_input", "reconciling"].includes(turn.status)) return { terminal: true };
			const pending = turn.inputs.filter((input) => input.persistence === "pending" && input.delivery === "normal");
			if (!pending.length) return { terminal: false, finalContent };
			for (const input of pending) {
				const freshBinding = (await this.deps.bindings.get(roomSessionId, binding.agentId)) ?? binding;
				const events = await this.deps.events.read(roomSessionId);
				const source = events.find((event) => event.id === input.sourceRoomEventId);
				if (!source) throw new Error(`排队输入的来源事件不存在: ${input.sourceRoomEventId}`);
				let context: BuiltRoomContext;
				try {
					context = await this.buildContext({
						roomSessionId, events,
						...(freshBinding.lastRoomEntryId ? { after: freshBinding.lastRoomEntryId } : {}),
						through: source.id,
						allowNonTailCutoff: true,
						eventId: source.id, content: source.content, mentions: [freshBinding.agentId],
						...(source.attachments?.length ? { attachments: source.attachments } : {}),
						targetAgentId: freshBinding.agentId,
						targetAgentSessionId: freshBinding.agentSessionId,
					});
				} catch (error) {
					const reason = error instanceof Error ? error.message : String(error);
					const failed = await this.deps.turnService.fail(roomSessionId, turnId, reason);
					const projection = await this.deps.turnService.project(roomSessionId, failed.id);
					if (projection.event) {
						this.deps.bus?.publish(roomSessionId, { type: "room_event", event: projection.event });
						await this.recordActivity(roomSessionId, projection.event);
					}
					this.deps.bus?.publish(roomSessionId, { type: "participant_turn", turn: publicTurn(projection.turn) });
					return { terminal: true };
				}
				const result = await this.deps.runner.run({
					roomSessionId, turn: { ...turn, operationId: input.operationId }, binding: freshBinding,
					prompt: context.text, context,
					onExecutionStarted: async (execution, delegationIds) => {
						await this.deps.turns.update(roomSessionId, turnId, {
							execution,
							...(delegationIds?.length ? { delegationIds } : {}),
						});
					},
					markInputDurable: async (agentUserEntryId?: string) => {
						await this.deps.turnService.markInputDurable(roomSessionId, turnId, input.operationId, agentUserEntryId);
						await this.deps.operations.advanceMessage(roomSessionId, input.operationId, "participant_input_durable");
						await this.deps.operations.advanceMessage(roomSessionId, input.operationId, "accepted");
					},
				});
				if (result.execution || result.delegationIds?.length) {
					await this.deps.turns.update(roomSessionId, turnId, {
						...(result.execution ? { execution: result.execution } : {}),
						...(result.delegationIds?.length ? { delegationIds: result.delegationIds } : {}),
					});
				}
				if (result.status !== "completed") {
					const failed = await this.deps.turnService.fail(roomSessionId, turnId, result.terminalReason ?? "排队输入执行失败", result.finalContent);
					const projection = await this.deps.turnService.project(roomSessionId, failed.id);
					if (projection.event) {
						this.deps.bus?.publish(roomSessionId, { type: "room_event", event: projection.event });
						await this.recordActivity(roomSessionId, projection.event);
					}
					this.deps.bus?.publish(roomSessionId, { type: "participant_turn", turn: publicTurn(projection.turn) });
					return { terminal: true };
				}
				const refreshed = await this.deps.turns.get(roomSessionId, turnId);
				const persisted = refreshed?.inputs.find((item) => item.operationId === input.operationId);
				if (!persisted || persisted.persistence !== "durable") {
					throw new Error(`排队输入 ${input.operationId} 未确认落盘`);
				}
				finalContent = result.finalContent ?? finalContent;
			}
		}
	}

	/**
	 * 多 @ 并行扇出（方案 §4.3）：
	 * - 写 1 条用户 RoomEvent（含完整 mentions），所有目标共享同一 cutoff；
	 * - 每个目标独立建 Turn 并行执行，落定终稿按单写者顺序 append；
	 * - 失败隔离：任一成员 abort/fail 仅收敛其自身 Turn，绝不影响其他成员落定。
	 */
	private async sendParallelFanout(
		input: SendRoomMessageInput,
		events: RoomEvent[],
		mentions: string[],
		hash: string,
	): Promise<SendRoomMessageResult> {
		const content = input.content.trim();
		const targets = await this.resolveTargets(input.roomSessionId, mentions);
		const resolved: Array<{ target: RoomParticipantTarget; binding: ParticipantBinding; context: BuiltRoomContext }> = [];
		const eventId = randomUUID();

		// 1. 写前校验：所有目标无活动回合且均满足硬预算（任一失败则公共历史零写入）。
		for (const target of targets) {
			const binding = await this.deps.bindings.get(input.roomSessionId, target.agentId);
			if (!binding) throw new RoomMessageError("participant_binding_required", `agent ${target.agentId} 没有 active binding`);
			const busy = await this.activeTurnForSession(input.roomSessionId, target.agentSessionId);
			if (busy) throw new RoomMessageError("room_turn_active", `@${target.agentId} 已有进行中的公开回合：${busy.id}`);
			const context = await this.buildContext({
				roomSessionId: input.roomSessionId,
				events,
				...(binding.lastRoomEntryId ? { after: binding.lastRoomEntryId } : {}),
				eventId, content, mentions,
				...(input.attachments?.length ? { attachments: input.attachments } : {}),
				targetAgentId: target.agentId,
				targetAgentSessionId: binding.agentSessionId,
			});
			resolved.push({ target, binding, context });
		}

		// 2. 预留操作账本 + 写唯一用户 RoomEvent。
		const reserved = await this.deps.operations.reserveMessage(input.roomSessionId, { key: input.operationId, requestHash: hash });
		if (!reserved.created) throw new RoomMessageError("message_delivery_unconfirmed", "消息操作已存在但未确认 accepted");
		const primaryBinding = resolved[0]!.binding;
		const draft = {
			id: eventId,
			kind: "message" as const,
			actor: { kind: "user" as const },
			content,
			mentions,
			...(input.attachments?.length ? { attachments: input.attachments } : {}),
			createdAt: this.now(),
		};
		const sourceIds = await this.knowledgeSourceIds(eventId, primaryBinding, content, input.attachments);
		const userEvent = await this.deps.events.append(input.roomSessionId, sourceIds ? { ...draft, knowledgeSourceIds: sourceIds } : draft);
		await this.deps.operations.advanceMessage(input.roomSessionId, input.operationId, "user_event_appended", { roomEventId: userEvent.id });
		this.deps.bus?.publish(input.roomSessionId, { type: "room_event", event: userEvent });
		await this.recordActivity(input.roomSessionId, userEvent, false);

		// 3. 两阶段派发：先全部完成 begin+start 与操作绑定，再并发启动 execute（避免中途异常产生孤儿执行）。
		interface PreparedTarget {
			target: RoomParticipantTarget;
			binding: ParticipantBinding;
			context: BuiltRoomContext;
			turnOpId: string;
			turn: ParticipantTurn;
		}
		const prepared: PreparedTarget[] = [];
		for (let index = 0; index < resolved.length; index += 1) {
			const { target, binding, context } = resolved[index]!;
			const turnOpId = index === 0 ? input.operationId : `${input.operationId}::${target.agentId}`;
			const begun = await this.deps.turnService.begin({
				roomSessionId: input.roomSessionId,
				agentId: target.agentId,
				agentSessionId: target.agentSessionId,
				sourceRoomEventId: userEvent.id,
				operationId: turnOpId,
				inputHash: hashText(context.text),
				...(binding.lastRoomEntryId ? { contextFromAfterRoomEventId: binding.lastRoomEntryId } : {}),
			});
			const turn = await this.deps.turnService.start(input.roomSessionId, begun.turn.id);
			prepared.push({ target, binding, context, turnOpId, turn });
		}
		const firstPrepared = prepared[0]!;
		await this.deps.operations.advanceMessage(input.roomSessionId, input.operationId, "participant_bound", {
			agentSessionId: firstPrepared.target.agentSessionId,
			participantTurnId: firstPrepared.turn.id,
		});
		for (const item of prepared) {
			this.deps.bus?.publish(input.roomSessionId, { type: "participant_turn", turn: publicTurn(item.turn) });
		}

		interface LaunchedTarget {
			target: RoomParticipantTarget;
			turn: ParticipantTurn;
			durableMarked: boolean;
			ready: Promise<void>;
		}
		const launched: LaunchedTarget[] = prepared.map(({ target, binding, context, turnOpId, turn }) => {
			let resolveDurable!: () => void;
			const durableReached = new Promise<void>((resolve) => { resolveDurable = resolve; });
			const entry: LaunchedTarget = {
				target,
				turn,
				durableMarked: false,
				ready: Promise.resolve(),
			};
			const markInputDurable = async (agentUserEntryId?: string) => {
				if (entry.durableMarked) return;
				await this.deps.turnService.markInputDurable(input.roomSessionId, turn.id, turnOpId, agentUserEntryId);
				entry.durableMarked = true;
				resolveDurable();
			};
			const execution = this.execute(input.roomSessionId, turn.id, {
				roomSessionId: input.roomSessionId,
				turn,
				binding,
				prompt: context.text,
				context,
				markInputDurable,
			});
			entry.ready = Promise.race([durableReached, execution.then(() => undefined, () => undefined)]);
			return entry;
		});

		await Promise.all(launched.map((item) => item.ready));
		const durableList = launched.filter((item) => item.durableMarked);
		if (!durableList.length) {
			throw new RoomMessageError("message_delivery_unconfirmed", "组合输入未确认落盘；消息已公开，请刷新时间线核对");
		}
		const anchor = durableList[0]!;
		await this.deps.operations.advanceMessage(input.roomSessionId, input.operationId, "participant_input_durable", {
			agentSessionId: anchor.target.agentSessionId,
			participantTurnId: anchor.turn.id,
		});
		await this.deps.operations.advanceMessage(input.roomSessionId, input.operationId, "accepted");
		return {
			roomEventId: userEvent.id,
			turnId: anchor.turn.id,
			turnIds: durableList.map((item) => item.turn.id),
			status: anchor.turn.status,
			replayed: false,
		};
	}

	private execute(roomSessionId: string, turnId: string, runnerInput: RoomParticipantRunnerInput): Promise<void> {
		const key = this.executionKey(roomSessionId, turnId);
		const startedAtMs = Date.now();
		const controller = new AbortController();
		this.abortControllers.set(key, controller);
		const wiredInput: RoomParticipantRunnerInput = {
			...runnerInput,
			signal: runnerInput.signal ?? controller.signal,
			onExecutionStarted: async (execution, delegationIds) => {
				await this.deps.turns.update(roomSessionId, turnId, {
					execution,
					...(delegationIds?.length ? { delegationIds } : {}),
				});
			},
		};
		const run: Promise<void> = (async () => {
			let result: RoomParticipantRunnerResult;
			try {
				result = await this.deps.runner.run(wiredInput);
			} catch (error) {
				// 输入已 durable 时无法证明远端没有执行；按 unknown 交人工对账。
				const unknown = await this.deps.turnService.markUnknown(roomSessionId, turnId, error instanceof Error ? error.message : String(error));
				this.deps.bus?.publish(roomSessionId, { type: "participant_turn", turn: publicTurn(unknown) });
				return;
			}
			const finishMeta: TurnFinishMeta = {
				...(result.fromEntryId ? { fromEntryId: result.fromEntryId } : {}),
				...(result.toEntryId ? { toEntryId: result.toEntryId } : {}),
				durationMs: result.durationMs ?? Math.max(0, Date.now() - startedAtMs),
				...(result.toolSummary ? { toolSummary: result.toolSummary } : {}),
			};
			if (result.execution || result.delegationIds?.length) {
				await this.deps.turns.update(roomSessionId, turnId, {
					...(result.execution ? { execution: result.execution } : {}),
					...(result.delegationIds?.length ? { delegationIds: result.delegationIds } : {}),
				});
			}
			if (result.status === "waiting_input") {
				const updated = await this.deps.turns.update(roomSessionId, turnId, { status: "waiting_input" });
				this.deps.bus?.publish(roomSessionId, { type: "participant_turn", turn: publicTurn(updated) });
				return;
			}
			if (result.status === "unknown") {
				const updated = await this.deps.turnService.markUnknown(roomSessionId, turnId, result.terminalReason ?? "执行结果不确定");
				this.deps.bus?.publish(roomSessionId, { type: "participant_turn", turn: publicTurn(updated) });
				return;
			}
			if (result.status === "reconciling") {
				const updated = await this.deps.turns.update(roomSessionId, turnId, { status: "reconciling" });
				this.deps.bus?.publish(roomSessionId, { type: "participant_turn", turn: publicTurn(updated) });
				return;
			}
			if (result.status === "completed" && result.finalContent?.trim()) {
				let drained: { terminal: boolean; finalContent?: string };
				try {
					drained = await this.drainQueuedNormalInputs(roomSessionId, turnId, runnerInput.binding);
				} catch (error) {
					const failed = await this.deps.turnService.fail(roomSessionId, turnId, error instanceof Error ? error.message : String(error), undefined, finishMeta);
					const projection = await this.deps.turnService.project(roomSessionId, failed.id);
					if (projection.event) this.deps.bus?.publish(roomSessionId, { type: "room_event", event: projection.event });
					this.deps.bus?.publish(roomSessionId, { type: "participant_turn", turn: publicTurn(projection.turn) });
					return;
				}
				if (drained.terminal) return;
				const finalContent = drained.finalContent ?? result.finalContent;
				while (true) {
					const ready = await this.waitForDurableInputs(roomSessionId, turnId);
					if (!ready) {
						const unknown = await this.deps.turnService.markUnknown(roomSessionId, turnId, "followUp 输入未在超时内落盘");
						this.deps.bus?.publish(roomSessionId, { type: "participant_turn", turn: publicTurn(unknown) });
						return;
					}
					const finished = await withRoomAdmissionLock(roomSessionId, async () => {
						const latest = await this.deps.turns.get(roomSessionId, turnId);
						if (!latest || !["admitted", "running", "waiting_input", "reconciling"].includes(latest.status)) return true;
						if (latest.inputs.some((input) => input.persistence !== "durable")) return false;
						const completed = await this.deps.turnService.complete(roomSessionId, turnId, finalContent!, finishMeta);
						const projection = await this.deps.turnService.project(roomSessionId, completed.id);
						if (projection.event) {
							this.deps.bus?.publish(roomSessionId, { type: "room_event", event: projection.event });
							await this.recordActivity(roomSessionId, projection.event);
						}
						this.deps.bus?.publish(roomSessionId, { type: "participant_turn", turn: publicTurn(projection.turn) });
						return true;
					});
					if (finished) return;
				}
			}
			if (result.status === "cancelled") {
				const cancelled = await this.deps.turnService.cancel(roomSessionId, turnId, result.terminalReason ?? "用户取消", result.finalContent, finishMeta);
				const projection = await this.deps.turnService.project(roomSessionId, cancelled.id);
				if (projection.event) {
					this.deps.bus?.publish(roomSessionId, { type: "room_event", event: projection.event });
					await this.recordActivity(roomSessionId, projection.event);
				}
				this.deps.bus?.publish(roomSessionId, { type: "participant_turn", turn: publicTurn(projection.turn) });
				return;
			}
			const failed = await this.deps.turnService.fail(
				roomSessionId,
				turnId,
				result.terminalReason ?? (result.status === "completed" ? "模型没有返回可发布的最终文本" : "执行失败"),
				result.finalContent,
				finishMeta,
			);
			const projection = await this.deps.turnService.project(roomSessionId, failed.id);
			if (projection.event) {
				this.deps.bus?.publish(roomSessionId, { type: "room_event", event: projection.event });
				await this.recordActivity(roomSessionId, projection.event);
			}
			this.deps.bus?.publish(roomSessionId, { type: "participant_turn", turn: publicTurn(projection.turn) });
		})().finally(() => {
			if (this.executions.get(key) === run) this.executions.delete(key);
			if (this.abortControllers.get(key) === controller) this.abortControllers.delete(key);
		});
		this.executions.set(key, run);
		void run.catch(() => undefined);
		return run;
	}

	/** 等待某个 Turn 的后台执行结束（测试/内部对账用）。 */
	async waitForTurn(roomSessionId: string, turnId: string): Promise<ParticipantTurn | undefined> {
		const running = this.executions.get(this.executionKey(roomSessionId, turnId));
		if (running) await running;
		return this.deps.turns.get(roomSessionId, turnId);
	}

	async closeUnknown(roomSessionId: string, turnId: string, reason: string): Promise<ProjectionResult> {
		const closed = await this.deps.turnService.closeUnknown(roomSessionId, turnId, reason);
		if (closed.projection.event) await this.recordActivity(roomSessionId, closed.projection.event);
		return closed.projection;
	}

	/** 最小房间时间线：公共事件 + 回合 + 全部活动回合；不含任何私有执行记录。 */
	async timeline(roomSessionId: string): Promise<{ events: RoomEvent[]; turns: ParticipantTurn[]; activeTurn?: ParticipantTurn; activeTurns: ParticipantTurn[] }> {
		const [events, turns] = await Promise.all([
			this.deps.events.read(roomSessionId),
			this.deps.turns.list(roomSessionId),
		]);
		const activeTurns = turns.filter((turn) => ACTIVE_STATUSES.has(turn.status));
		const activeTurn = activeTurns[0];
		return { events, turns, activeTurns, ...(activeTurn ? { activeTurn } : {}) };
	}
}
