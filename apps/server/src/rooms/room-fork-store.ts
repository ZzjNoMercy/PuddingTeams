import { SAFE_OPERATION_KEY } from "../store/atomic-json.js";
import { OperationLedger } from "../store/operation-ledger.js";

/** RoomSession Fork 的幂等账本：operationKey → reserved/attached 目标。 */
export interface RoomForkOperation {
	key: string;
	sourceRoomSessionId: string;
	throughEventSeq: number;
	targetRoomSessionId: string;
	managerAgentSessionId: string;
	phase: "reserved" | "snapshot_saved" | "session_saved" | "attached";
	createdAt: string;
	updatedAt: string;
}

const PHASE_ORDER = ["reserved", "snapshot_saved", "session_saved", "attached"] as const;

export class RoomForkStore {
	private readonly ledger: OperationLedger<RoomForkOperation>;

	constructor(file: string) {
		this.ledger = new OperationLedger<RoomForkOperation>({
			file,
			envelopeKey: "operations",
			parse: (raw) => {
				const parsed = raw as { version?: unknown; operations?: unknown };
				if (!parsed || parsed.version !== 1 || !parsed.operations || typeof parsed.operations !== "object" || Array.isArray(parsed.operations)) {
					throw new Error("invalid room fork operations");
				}
				return parsed.operations as Record<string, RoomForkOperation>;
			},
			writeOptions: { dirMode: 0o700 },
		});
	}

	async get(key: string): Promise<RoomForkOperation | undefined> {
		if (!SAFE_OPERATION_KEY.test(key)) return undefined;
		return this.ledger.get(key);
	}

	/** 同 key 已存在时返回旧记录（由调用方校验 source/cutoff）。 */
	async reserve(input: { key: string; sourceRoomSessionId: string; throughEventSeq: number; targetRoomSessionId: string; managerAgentSessionId: string }): Promise<{ operation: RoomForkOperation; created: boolean }> {
		if (!SAFE_OPERATION_KEY.test(input.key)) throw new Error("invalid fork operation key");
		if (!SAFE_OPERATION_KEY.test(input.sourceRoomSessionId) || !SAFE_OPERATION_KEY.test(input.targetRoomSessionId)) throw new Error("invalid room session id");
		return this.ledger.transact<{ operation: RoomForkOperation; created: boolean }>(async (operations) => {
			const existing = operations[input.key];
			if (existing) return { value: { operation: existing, created: false }, save: false };
			const now = new Date().toISOString();
			const operation: RoomForkOperation = { ...input, phase: "reserved", createdAt: now, updatedAt: now };
			operations[input.key] = operation;
			return { value: { operation, created: true }, save: true };
		});
	}

	list(): Promise<RoomForkOperation[]> {
		return this.ledger.list();
	}

	/** 只允许向前推进：reserved → snapshot_saved → session_saved → attached。 */
	advance(key: string, phase: Exclude<RoomForkOperation["phase"], "reserved">): Promise<RoomForkOperation> {
		return this.ledger.transact(async (operations) => {
			const operation = operations[key];
			if (!operation) throw new Error(`fork operation not found: ${key}`);
			if (PHASE_ORDER.indexOf(phase) < PHASE_ORDER.indexOf(operation.phase)) return { value: operation, save: false };
			operation.phase = phase;
			operation.updatedAt = new Date().toISOString();
			operations[key] = operation;
			return { value: operation, save: true };
		});
	}

	markAttached(key: string): Promise<RoomForkOperation> {
		return this.advance(key, "attached");
	}

	async remove(key: string): Promise<void> {
		await this.ledger.transact(async (operations) => {
			if (!operations[key]) return { value: undefined, save: false };
			delete operations[key];
			return { value: undefined, save: true };
		});
	}
}
