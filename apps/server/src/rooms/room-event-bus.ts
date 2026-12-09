import type { RoomEvent, RoomEventToolSummary } from "./room-event-store.js";
import type { ParticipantTurn } from "./participant-turn-store.js";

/**
 * 房间实时事件的进程内总线（方案 §4.2 三平面事件机制）。
 *
 * - 活流平面（participant_stream）：仅内存瞬时态，绝不落盘 events.jsonl、绝不进他人模型上下文；
 * - 落定平面（room_event）：权威公共事件广播；
 * - 执行投影平面（execution_projection）：Manager 委派卡 / HITL 审批卡 / Goal 更新的 UI 派生推送。
 */

export type ParticipantStreamPhase = "starting" | "running" | "tool" | "streaming" | "waiting_input" | "finalizing";

export interface ParticipantStreamSnapshot {
	turnId: string;
	agentId: string;
	agentSessionId: string;
	replyToEventId: string;
	phase: ParticipantStreamPhase;
	/** 当前最终输出预览；遇到 stopReason=toolUse 中间旁白会清空回到执行中态。 */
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

export type RoomLiveEvent =
	| { type: "room_event"; event: RoomEvent }
	| { type: "participant_turn"; turn: PublicTurn }
	| { type: "participant_stream"; stream: ParticipantStreamSnapshot }
	| { type: "execution_projection"; projections: RoomExecutionProjection[] };

export type PublicTurn = Pick<ParticipantTurn, "id" | "agentSessionId" | "sourceRoomEventId" | "status" | "publicProjectionState" | "createdAt" | "updatedAt"> & {
	finalContent?: string;
	terminalReason?: string;
	durationMs?: number;
	toolSummary?: RoomEventToolSummary;
};

export function publicTurn(turn: ParticipantTurn): PublicTurn {
	return {
		id: turn.id,
		agentSessionId: turn.agentSessionId,
		sourceRoomEventId: turn.sourceRoomEventId,
		status: turn.status,
		publicProjectionState: turn.publicProjectionState,
		...(turn.finalContent ? { finalContent: turn.finalContent } : {}),
		...(turn.terminalReason ? { terminalReason: turn.terminalReason } : {}),
		...(turn.durationMs !== undefined ? { durationMs: turn.durationMs } : {}),
		...(turn.toolSummary ? { toolSummary: turn.toolSummary } : {}),
		createdAt: turn.createdAt,
		updatedAt: turn.updatedAt,
	};
}

export class RoomEventBus {
	private readonly subscribers = new Map<string, Set<(event: RoomLiveEvent) => void>>();
	private readonly streams = new Map<string, Map<string, ParticipantStreamSnapshot>>();

	subscribe(roomSessionId: string, listener: (event: RoomLiveEvent) => void): () => void {
		let set = this.subscribers.get(roomSessionId);
		if (!set) { set = new Set(); this.subscribers.set(roomSessionId, set); }
		set.add(listener);
		return () => {
			const current = this.subscribers.get(roomSessionId);
			current?.delete(listener);
			if (current?.size === 0) this.subscribers.delete(roomSessionId);
		};
	}

	publish(roomSessionId: string, event: RoomLiveEvent): void {
		for (const listener of this.subscribers.get(roomSessionId) ?? []) {
			try { listener(event); } catch { /* subscriber failures must not break the turn */ }
		}
	}

	/** 活流平面：更新内存快照并瞬时推送给订阅者（不落盘）。 */
	publishStream(roomSessionId: string, snapshot: ParticipantStreamSnapshot): void {
		let byTurn = this.streams.get(roomSessionId);
		if (!byTurn) {
			byTurn = new Map();
			this.streams.set(roomSessionId, byTurn);
		}
		byTurn.set(snapshot.turnId, snapshot);
		this.publish(roomSessionId, { type: "participant_stream", stream: snapshot });
	}

	clearStream(roomSessionId: string, turnId: string): void {
		const byTurn = this.streams.get(roomSessionId);
		if (!byTurn) return;
		byTurn.delete(turnId);
		if (byTurn.size === 0) this.streams.delete(roomSessionId);
	}

	clearRoomStreams(roomSessionId: string): void {
		this.streams.delete(roomSessionId);
	}

	/** 重连/刷新时返回当前仍在运行的活流快照。 */
	liveStreams(roomSessionId: string): ParticipantStreamSnapshot[] {
		return [...(this.streams.get(roomSessionId)?.values() ?? [])];
	}
}
