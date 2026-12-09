import { randomUUID } from "node:crypto";
import { MANAGER_AGENT_NAME, agentDisplayName, agentRunConfigRevision, type TeamsStore } from "../store/teams.js";
import type { PiSessionStore } from "../pi-bridge/session-store.js";
import type { AgentInvoker } from "../agent-runtime/invoker.js";
import { RoomEventStore } from "./room-event-store.js";
import { ACTIVE_TURN_STATUSES, ParticipantTurnStore } from "./participant-turn-store.js";
import { RoomOperationStore } from "./room-operation-store.js";
import { RoomSummaryCache } from "./room-summary-cache.js";
import { RoomTurnService } from "./room-turn-service.js";
import { RoomMessageError, RoomMessageRouter, type RoomParticipantFollowUpInput, type RoomParticipantRunner, type RoomParticipantRunnerInput, type RoomParticipantRunnerResult } from "./room-message-router.js";
import {
	ParticipantBindingConflictError,
	ParticipantBindingRevisionConflictError,
	type ParticipantBinding,
	type ParticipantBindingPort,
	type ensureParticipantBindingInput,
} from "./participant-binding-registry.js";
import { PiParticipantRunner, DirectChatParticipantRunner } from "./participant-runners.js";
import { RoomEventBus, publicTurn } from "./room-event-bus.js";
import type { RoomActivityStore } from "./room-activity-store.js";
import type { RoomFanoutStore } from "./room-fanout-store.js";

/** windows v4 participantSessions 到 Room 服务端口的适配。 */
export class TeamsParticipantBindingPort implements ParticipantBindingPort {
	constructor(private readonly teams: TeamsStore) {}

	async get(roomSessionId: string, agentId: string): Promise<ParticipantBinding | undefined> {
		const participants = await this.teams.participantSessionsForRoom(roomSessionId);
		const record = participants.find((participant) => participant.state === "active" && participant.agentId === agentId);
		return record ? { ...record } : undefined;
	}

	async findActiveBySession(roomSessionId: string, agentSessionId: string): Promise<ParticipantBinding | undefined> {
		const record = await this.teams.participantSession(agentSessionId);
		if (!record || record.roomSessionId !== roomSessionId || record.state !== "active") return undefined;
		return { ...record };
	}

	async ensure(input: ensureParticipantBindingInput): Promise<{ binding: ParticipantBinding; created: boolean }> {
		const existing = await this.get(input.roomSessionId, input.agentId);
		if (existing) {
			if (existing.agentSessionId !== input.agentSessionId) throw new ParticipantBindingConflictError(`agent ${input.agentId} 已有另一 active binding`);
			return { binding: existing, created: false };
		}
		const room = await this.teams.roomSession(input.roomSessionId);
		if (!room) throw new ParticipantBindingConflictError(`RoomSession 不存在: ${input.roomSessionId}`);
		const record = await this.teams.addParticipantSession({
			windowId: room.roomId,
			roomSessionId: input.roomSessionId,
			agentSessionId: input.agentSessionId,
			agentId: input.agentId,
			role: input.role,
			...(input.workspaceId ? { workspaceId: input.workspaceId } : {}),
			cwdSnapshot: input.cwdSnapshot,
		});
		return { binding: { ...record }, created: true };
	}

	async advanceWatermark(roomSessionId: string, agentId: string, expectedRevision: number, eventId: string): Promise<ParticipantBinding> {
		try {
			return { ...(await this.teams.advanceParticipantWatermark(roomSessionId, agentId, expectedRevision, eventId)) };
		} catch (error) {
			const message = error instanceof Error ? error.message : String(error);
			const match = /expected (\d+), actual (\d+)/.exec(message);
			if (match) throw new ParticipantBindingRevisionConflictError(Number(match[1]), Number(match[2]));
			throw new ParticipantBindingConflictError(message);
		}
	}

	async retire(roomSessionId: string, agentId: string, reason: "configuration_changed" | "room_session_deleted"): Promise<ParticipantBinding> {
		return { ...(await this.teams.retireParticipantSession(roomSessionId, agentId, reason)) };
	}
}

/**
 * 宿主装配：把 v4 房间账本、Pi/非 Pi runner 和 teams binding 端口接到
 * RoomMessageRouter。HTTP/WS 只依赖这个 runtime。
 */

export interface RoomRuntime {
	router: RoomMessageRouter;
	events: RoomEventStore;
	turns: ParticipantTurnStore;
	operations: RoomOperationStore;
	summaryCache: RoomSummaryCache;
	bindings: TeamsParticipantBindingPort;
	bus: RoomEventBus;
	/** 指定 turnId 时只停止单个并行成员；缺省停止当前房间全部可收敛活动回合。 */
	abort(roomSessionId: string, turnId?: string): Promise<{ turnId: string; turnIds: string[]; status: string }>;
	recoverPending(roomSessionId: string): Promise<number>;
	cancelQueuedInput(roomSessionId: string, operationId: string): Promise<{ turnId: string }>;
}

export class ConnectorParticipantRunner implements RoomParticipantRunner {
	constructor(
		private readonly deps: {
			teams: Pick<TeamsStore, "getAgent">;
			pi: PiParticipantRunner;
			direct: DirectChatParticipantRunner | undefined;
		},
	) {}

	async run(input: RoomParticipantRunnerInput): Promise<RoomParticipantRunnerResult> {
		const agent = await this.deps.teams.getAgent(input.binding.agentId);
		if (!agent) return { status: "failed", terminalReason: `agent not found: ${input.binding.agentId}` };
		const pi = agent.invoke?.type === "pi" || agent.connector?.connectorId === "pi" || agent.pinned === true;
		if (pi) return this.deps.pi.run(input);
		if (!this.deps.direct) return { status: "failed", terminalReason: "非 Pi Worker 需要 AgentInvoker 才能执行" };
		return this.deps.direct.run(input);
	}

	async supportsFollowUp(binding: ParticipantBinding): Promise<boolean> {
		const agent = await this.deps.teams.getAgent(binding.agentId);
		return Boolean(agent && (agent.invoke?.type === "pi" || agent.connector?.connectorId === "pi" || agent.pinned === true));
	}

	async followUp(input: RoomParticipantFollowUpInput): Promise<"durable" | "queued"> {
		const agent = await this.deps.teams.getAgent(input.binding.agentId);
		const pi = Boolean(agent && (agent.invoke?.type === "pi" || agent.connector?.connectorId === "pi" || agent.pinned === true));
		if (!pi) throw new RoomMessageError("participant_delivery_unsupported", "非 Pi Participant 不支持 followUp");
		return await this.deps.pi.followUp!(input);
	}
}

export function createRoomRuntime(input: {
	root: string;
	teams: TeamsStore;
	sessions: PiSessionStore;
	invoker?: AgentInvoker;
	/** 测试/宿主替换执行器。 */
	runner?: RoomParticipantRunner;
	maxContextChars?: number;
	attachmentRoot?: string;
	activity?: RoomActivityStore;
	fanouts?: RoomFanoutStore;
	knowledge?: {
		ownerId: string;
		sources: { createText(ownerId: string, text: string, origin?: Record<string, unknown>): Promise<{ id: string }> };
	};
}): RoomRuntime {
	const events = new RoomEventStore(input.root, { attachmentRoot: input.attachmentRoot });
	const turns = new ParticipantTurnStore(input.root);
	const operations = new RoomOperationStore(input.root);
	const summaryCache = new RoomSummaryCache(input.root);
	const bindings = new TeamsParticipantBindingPort(input.teams);
	const turnService = new RoomTurnService({ events, turns, bindings });
	const bus = new RoomEventBus();
	const startedAt = new Date().toISOString();
	const runner = input.runner ?? new ConnectorParticipantRunner({
		teams: input.teams,
		pi: new PiParticipantRunner({
			sessions: input.sessions,
			onStream: (roomSessionId, snapshot) => bus.publishStream(roomSessionId, snapshot),
			onStreamEnd: (roomSessionId, turnId) => bus.clearStream(roomSessionId, turnId),
		}),
		direct: input.invoker ? new DirectChatParticipantRunner({
			invoker: input.invoker,
			handleFor: (binding) => input.teams.participantProviderHandle(binding.agentSessionId),
			rememberHandle: async (binding, agent, handle) => {
				await input.teams.setParticipantProviderHandle(binding.agentSessionId, {
					driverId: agent.connector?.connectorId ?? (agent.invoke?.type === "command" ? "command" : "legacy"),
					agentRevision: agentRunConfigRevision(agent),
					providerSessionHandle: handle,
				});
			},
			onStream: (roomSessionId, snapshot) => bus.publishStream(roomSessionId, snapshot),
			onStreamEnd: (roomSessionId, turnId) => bus.clearStream(roomSessionId, turnId),
		}) : undefined,
	});
	const router = new RoomMessageRouter({
		events,
		turns,
		bus,
		summaryCache,
		...(input.activity ? { activity: input.activity } : {}),
		...(input.fanouts ? { fanouts: input.fanouts } : {}),
		...(input.knowledge ? { knowledge: input.knowledge } : {}),
		bindings,
		turnService,
		operations,
		runner,
		managerAgentId: MANAGER_AGENT_NAME,
		resolveAgentNames: async () => {
			const agents = await input.teams.listAgents();
			const map: Record<string, string> = { [MANAGER_AGENT_NAME]: "Manager" };
			for (const agent of agents) map[agent.name] = agentDisplayName(agent);
			return map;
		},
		validateParticipant: async (roomSessionId, agentId) => {
			const context = await input.teams.contextForRoomSession(roomSessionId);
			if (!context) throw new RoomMessageError("participant_unavailable", `RoomSession 不存在: ${roomSessionId}`);
			const agent = await input.teams.getAgent(agentId);
			if (!agent || agent.enabled === false) throw new RoomMessageError("participant_unavailable", `agent 不可用或已停用: ${agentId}`);
			if (agentId !== MANAGER_AGENT_NAME && !context.window.members.includes(agentId)) {
				throw new RoomMessageError("participant_unavailable", `agent 已不在当前房间成员列表: ${agentId}`);
			}
		},
		budget: {
			maxChars: input.maxContextChars ?? 200_000,
			agentInstructionChars: 20_000,
			reservedOutputChars: 32_000,
		},
		ensureParticipant: async (roomSessionId, agentId) => {
			const existing = await bindings.get(roomSessionId, agentId);
			if (existing) return existing;
			const context = await input.teams.contextForRoomSession(roomSessionId);
			if (!context) throw new RoomMessageError("participant_unavailable", `RoomSession 不存在: ${roomSessionId}`);
			const agent = await input.teams.getAgent(agentId);
			if (!agent || agent.enabled === false) throw new RoomMessageError("participant_unavailable", `agent 不可用: ${agentId}`);
			if (agentId === MANAGER_AGENT_NAME) {
				// Manager PS 必须在建房事务中创建；缺失属于 recovery，不能懒建第二个。
				throw new RoomMessageError("participant_binding_required", `RoomSession 缺少 Manager binding: ${roomSessionId}`);
			}
			if (!context.window.members.includes(agentId)) throw new RoomMessageError("participant_unavailable", `agent 不是当前房间成员: ${agentId}`);
			const agentSessionId = randomUUID();
			const created = await input.sessions.create(undefined, {
				type: "group",
				members: context.window.members,
				prompt: context.window.prompt,
				workspaceId: context.window.workspaceId,
				cwd: context.window.cwdSnapshot,
			}, agentSessionId, { ownerAgentId: agentId });
			try {
				const ensured = await bindings.ensure({
					roomId: context.window.id,
					roomSessionId,
					agentId,
					role: "worker",
					agentSessionId: created.id,
					...(context.window.workspaceId ? { workspaceId: context.window.workspaceId } : {}),
					cwdSnapshot: context.window.cwdSnapshot,
				});
				return ensured.binding;
			} catch (error) {
				await input.sessions.remove(created.id).catch(() => undefined);
				throw error instanceof RoomMessageError ? error
					: new RoomMessageError("participant_unavailable", error instanceof Error ? error.message : String(error));
			}
		},
	});
	const runtime: RoomRuntime = {
		router, events, turns, operations, summaryCache, bindings, bus,
		cancelQueuedInput: async (roomSessionId, operationId) => {
			const actives = (await turns.list(roomSessionId)).filter((turn) => ACTIVE_TURN_STATUSES.has(turn.status));
			const target = actives.find((turn) => turn.inputs.some((item) => item.operationId === operationId && item.persistence === "pending"));
			if (!target) throw new Error("房间没有匹配的排队输入");
			await turns.dropPendingInput(roomSessionId, target.id, operationId);
			return { turnId: target.id };
		},
		recoverPending: async (roomSessionId) => {
			const recovered = await turnService.recoverInterrupted(roomSessionId, startedAt);
			for (const turn of recovered) bus.publish(roomSessionId, { type: "participant_turn", turn: publicTurn(turn) });
			// 补齐崩溃在“终态已写、公共投影未写”之间的 final/terminal。
			await turnService.recoverPending(roomSessionId).catch(() => []);
			return recovered.length;
		},
		abort: async (roomSessionId, turnId) => {
			const actives = (await turns.list(roomSessionId)).filter((turn) => ACTIVE_TURN_STATUSES.has(turn.status));
			const candidates = turnId ? actives.filter((turn) => turn.id === turnId) : actives;
			if (!candidates.length) throw new Error("房间没有进行中的公开回合");
			if (turnId && candidates[0]?.status === "unknown") {
				throw new Error(`回合 ${candidates[0].id} 处于 unknown 状态，请先执行 close-unknown 对账`);
			}
			// 全部停止（未指定 turnId）时跳过 unknown 回合，确保其余运行中并行回合可被正常停止。
			const targets = turnId ? candidates : candidates.filter((turn) => turn.status !== "unknown");
			if (!targets.length) {
				throw new Error(`当前活动回合处于 unknown 状态，请先执行 close-unknown 对账`);
			}
			const cancelledIds: string[] = [];
			for (const active of targets) {
				for (const queued of active.inputs.filter((item) => item.persistence === "pending")) {
					await turns.dropPendingInput(roomSessionId, active.id, queued.operationId).catch(() => undefined);
				}
				router.signalAbort(roomSessionId, active.id);
				const latestBeforeCancel = (await turns.get(roomSessionId, active.id)) ?? active;
				if (latestBeforeCancel.execution?.kind === "direct_chat" && input.invoker) {
					await input.invoker.cancel(latestBeforeCancel.execution.delegationId).catch(() => undefined);
				} else {
					await input.sessions.abort(latestBeforeCancel.agentSessionId).catch(() => undefined);
				}
				bus.clearStream(roomSessionId, active.id);
				// 给后台 execute() 留出短暂收敛窗口，避免与 abort() 并发写终态产生 RoomTurnConflictError/RoomEventConflictError。
				await Promise.race([
					router.waitForTurn(roomSessionId, active.id).catch(() => undefined),
					new Promise((resolve) => setTimeout(resolve, 1_500)),
				]);
				const afterWait = await turns.get(roomSessionId, active.id);
				if (afterWait && ACTIVE_TURN_STATUSES.has(afterWait.status)) {
					const cancelled = await turnService.cancel(roomSessionId, active.id, "用户停止");
					const projection = await turnService.project(roomSessionId, cancelled.id);
					if (projection.event) {
						bus.publish(roomSessionId, { type: "room_event", event: projection.event });
						try { await input.activity?.record(roomSessionId, { eventId: projection.event.id, at: projection.event.createdAt, preview: projection.event.content }); }
						catch { /* read model only */ }
					}
					bus.publish(roomSessionId, { type: "participant_turn", turn: publicTurn(projection.turn) });
				}
				cancelledIds.push(active.id);
			}
			return { turnId: cancelledIds[0]!, turnIds: cancelledIds, status: "cancelled" };
		},
	};
	return runtime;
}
