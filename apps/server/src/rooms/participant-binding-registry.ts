/**
 * ParticipantBinding 的存储端口（方案 §17.2/§18.1）。
 *
 * P0-A 只用内存实现验证语义；P0-B 由 windows v4 的 participantSessions
 * 实现同一端口，服务层不感知持久位置。
 */

export type ParticipantBindingState = "active" | "retired" | "tombstoned";

export interface ParticipantBinding {
	agentSessionId: string;
	roomId: string;
	roomSessionId: string;
	agentId: string;
	role: "manager" | "worker";
	state: ParticipantBindingState;
	workspaceId?: string;
	cwdSnapshot: string;
	lastRoomEntryId?: string;
	revision: number;
	createdAt: string;
	updatedAt: string;
	retiredAt?: string;
	retireReason?: "configuration_changed" | "room_session_deleted";
}

export class ParticipantBindingConflictError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "ParticipantBindingConflictError";
	}
}

export class ParticipantBindingRevisionConflictError extends Error {
	constructor(readonly expected: number, readonly actual: number) {
		super(`participant binding revision conflict: expected ${expected}, actual ${actual}`);
		this.name = "ParticipantBindingRevisionConflictError";
	}
}

export interface ensureParticipantBindingInput {
	roomId: string;
	roomSessionId: string;
	agentId: string;
	role: "manager" | "worker";
	agentSessionId: string;
	workspaceId?: string;
	cwdSnapshot: string;
}

export interface ParticipantBindingPort {
	get(roomSessionId: string, agentId: string): Promise<ParticipantBinding | undefined>;
	findActiveBySession(roomSessionId: string, agentSessionId: string): Promise<ParticipantBinding | undefined>;
	ensure(input: ensureParticipantBindingInput): Promise<{ binding: ParticipantBinding; created: boolean }>;
	/** CAS：只有 revision 未漂移时才把水位推进到 eventId。 */
	advanceWatermark(roomSessionId: string, agentId: string, expectedRevision: number, eventId: string): Promise<ParticipantBinding>;
	retire(roomSessionId: string, agentId: string, reason: "configuration_changed" | "room_session_deleted", at?: string): Promise<ParticipantBinding>;
}
