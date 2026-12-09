import type { DelegationRecord, InteractionRecord } from "../agent-runtime/delegation-store.js";
import type { WorkStateStore } from "../store/work-state.js";
import type { ParticipantTurn } from "./participant-turn-store.js";
import type { RoomExecutionProjection } from "./room-event-bus.js";

/**
 * RoomExecutionProjectionService（方案 §4.6、§20.3）。
 *
 * 纯派生读服务，不新建第四套事实源：
 * - Manager 公开回合内的 manager_tool Delegation → 内嵌委派卡；
 * - Manager 委派或非 Pi direct_chat 产生的待处理/近期 Interaction → 审批/提问卡；
 * - Manager 活跃 Goal → Goal 卡片投影。
 * 绝不返回原始 toolResult、凭证或 providerState，也不进入模型上下文。
 */

export interface RoomExecutionProjectionDeps {
	delegationsForManagerSession?: (sessionId: string) => Promise<DelegationRecord[]>;
	interactionsForWindow?: (windowId: string) => Promise<InteractionRecord[]>;
	workStates?: Pick<WorkStateStore, "getActive">;
}

export interface RoomProjectionParticipant {
	agentId: string;
	agentSessionId: string;
	role: "manager" | "worker";
}

function summarizeDelegation(record: DelegationRecord): string {
	const task = (record.task ?? record.intent ?? "").replace(/\s+/g, " ").trim();
	const snippet = task.length > 100 ? `${task.slice(0, 99)}…` : task;
	if (record.executionState === "reported_completed") return snippet ? `已完成委派：${snippet}` : "已完成委派任务";
	if (record.executionState === "waiting_input") return snippet ? `等待审批/确认：${snippet}` : "等待用户审批/确认";
	if (record.executionState === "reported_failed") return snippet ? `委派失败：${snippet}` : "委派执行失败";
	if (record.executionState === "cancelled" || record.executionState === "cancel_requested") return snippet ? `委派已取消：${snippet}` : "委派已取消";
	if (record.executionState === "observation_lost") return snippet ? `委派状态未知：${snippet}` : "委派执行观测丢失";
	return snippet ? `委派执行中：${snippet}` : "委派执行中";
}

function matchTurnForDelegation(delegation: DelegationRecord, turns: readonly ParticipantTurn[]): ParticipantTurn | undefined {
	const explicit = turns.find((turn) =>
		turn.delegationIds.includes(delegation.id)
		|| (turn.execution?.kind === "direct_chat" && turn.execution.delegationId === delegation.id));
	if (explicit) return explicit;
	const sameSession = turns
		.filter((turn) => turn.agentSessionId === delegation.managerSessionId)
		.sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	if (!sameSession.length) return undefined;
	const createdMs = Date.parse(delegation.createdAt);
	if (Number.isFinite(createdMs)) {
		// 使用严格 [turn[i].createdAt, turn[i+1].createdAt) 区间归属，避免相邻回合的 updatedAt 窗口重叠错配。
		for (let i = 0; i < sameSession.length; i += 1) {
			const turn = sameSession[i]!;
			const start = Date.parse(turn.createdAt) - 1_000;
			const nextStart = i + 1 < sameSession.length ? Date.parse(sameSession[i + 1]!.createdAt) : Number.POSITIVE_INFINITY;
			if (createdMs >= start && createdMs < nextStart) return turn;
		}
	}
	return sameSession.at(-1);
}

export async function deriveRoomExecutionProjections(
	deps: RoomExecutionProjectionDeps,
	input: {
		roomId: string;
		roomSessionId: string;
		managerParticipantSessionId?: string;
		participants: readonly RoomProjectionParticipant[];
		turns: readonly ParticipantTurn[];
	},
): Promise<RoomExecutionProjection[]> {
	const projections: RoomExecutionProjection[] = [];
	const sessionIds = new Set<string>();
	if (input.managerParticipantSessionId) sessionIds.add(input.managerParticipantSessionId);
	for (const participant of input.participants) sessionIds.add(participant.agentSessionId);

	const delegationsById = new Map<string, DelegationRecord>();
	if (deps.delegationsForManagerSession) {
		for (const sessionId of sessionIds) {
			try {
				const records = await deps.delegationsForManagerSession(sessionId);
				for (const record of records) {
					if (record.windowId !== input.roomId) continue;
					delegationsById.set(record.id, record);
				}
			} catch {
				// 投影失败不阻断房间时间线
			}
		}
	}

	const delegations = [...delegationsById.values()].sort((a, b) => a.createdAt.localeCompare(b.createdAt));
	for (const record of delegations) {
		const matchedTurn = matchTurnForDelegation(record, input.turns);
		// manager_tool 委派作为 Manager 回合的内嵌委派卡；direct_chat 本身就是 Worker 公开回合，只投影其待处理审批卡。
		if (record.invocationKind === "direct_chat") continue;
		projections.push({
			projectionId: `delegation:${record.id}`,
			roomSessionId: input.roomSessionId,
			...(matchedTurn ? { participantTurnId: matchedTurn.id, sourceRoomEventId: matchedTurn.sourceRoomEventId } : {}),
			kind: "delegation",
			status: record.executionState,
			summary: summarizeDelegation(record),
			workerId: record.agentId,
			delegationId: record.id,
			processRef: { kind: "delegation_timeline", id: record.id },
			createdAt: record.createdAt,
			updatedAt: record.updatedAt,
		});
	}

	if (deps.interactionsForWindow && delegationsById.size > 0) {
		try {
			const interactions = await deps.interactionsForWindow(input.roomId);
			for (const interaction of interactions) {
				const delegation = delegationsById.get(interaction.delegationId);
				if (!delegation) continue;
				const matchedTurn = matchTurnForDelegation(delegation, input.turns);
				const firstPrompt = (interaction.requests[0]?.prompt ?? "").replace(/\s+/g, " ").trim();
				const summary = firstPrompt
					? (firstPrompt.length > 100 ? `${firstPrompt.slice(0, 99)}…` : firstPrompt)
					: `等待处理（${interaction.kind}）`;
				projections.push({
					projectionId: `interaction:${interaction.id}`,
					roomSessionId: input.roomSessionId,
					...(matchedTurn ? { participantTurnId: matchedTurn.id, sourceRoomEventId: matchedTurn.sourceRoomEventId } : {}),
					kind: "interaction",
					status: interaction.status,
					summary,
					workerId: delegation.agentId,
					delegationId: delegation.id,
					interactionId: interaction.id,
					interaction: {
						id: interaction.id,
						delegationId: interaction.delegationId,
						source: interaction.source,
						kind: interaction.kind,
						status: interaction.status,
						revision: interaction.revision,
						requests: interaction.requests.map((req) => ({
							requestId: req.requestId,
							prompt: req.prompt,
							...(req.permissionType ? { permissionType: req.permissionType } : {}),
							...(req.toolName ? { toolName: req.toolName } : {}),
							...(req.command ? { command: req.command } : {}),
							...(req.path ? { path: req.path } : {}),
							...(req.paths ? { paths: [...req.paths] } : {}),
							...(req.risk ? { risk: req.risk } : {}),
							...(req.reason ? { reason: req.reason } : {}),
							...(req.options ? { options: [...req.options] } : {}),
						})),
						...(interaction.expiresAt ? { expiresAt: interaction.expiresAt } : {}),
					},
					processRef: { kind: "delegation_timeline", id: delegation.id },
					createdAt: interaction.createdAt,
					updatedAt: interaction.updatedAt,
				});
			}
		} catch {
			// 投影失败不阻断时间线
		}
	}

	if (deps.workStates && input.managerParticipantSessionId) {
		try {
			const goal = await deps.workStates.getActive(input.managerParticipantSessionId);
			if (goal) {
				projections.push({
					projectionId: `goal:${goal.goalId}:${goal.revision}`,
					roomSessionId: input.roomSessionId,
					kind: "goal",
					status: goal.status,
					summary: `${goal.goal}（验收：${goal.completionBoundary}）`,
					createdAt: goal.createdAt,
					updatedAt: goal.updatedAt,
				});
			}
		} catch {
			// 投影失败不阻断时间线
		}
	}

	return projections;
}
