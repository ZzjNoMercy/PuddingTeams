import { SAFE_OPERATION_KEY } from "./atomic-json.js";
import { OperationLedger } from "./operation-ledger.js";

export interface ForkOperation {
	key: string; sourceSessionId: string; expectedSourceLeafEntryId: string; targetWorkerId: string; targetAgentRevision: number;
	snapshotId: string; sessionId: string; windowId?: string; workspaceId?: string; cwdSnapshot: string;
	stage: "reserved" | "snapshot_saved" | "session_saved" | "attached"; terminal?: "gone" | "configuration_changed"; createdAt: string;
}

const stages = ["reserved", "snapshot_saved", "session_saved", "attached"];
const immutable = ["key", "sourceSessionId", "targetWorkerId", "expectedSourceLeafEntryId", "snapshotId", "sessionId", "targetAgentRevision", "cwdSnapshot", "workspaceId", "createdAt"] as const;

function validate(record: ForkOperation, key: string) {
	if (!record || typeof record !== "object" || record.key !== key || !SAFE_OPERATION_KEY.test(key)
		|| [record.sourceSessionId, record.expectedSourceLeafEntryId, record.targetWorkerId, record.snapshotId, record.sessionId, record.cwdSnapshot, record.createdAt].some((value) => typeof value !== "string" || !value)
		|| !Number.isInteger(record.targetAgentRevision) || record.targetAgentRevision < 0 || !stages.includes(record.stage)
		|| record.terminal !== undefined && !["gone", "configuration_changed"].includes(record.terminal) || record.stage === "attached" && !record.windowId) {
		throw new Error("fork_operation_uncertain");
	}
}

/** One durable journal owns snapshot/import/attachment recovery. */
export class ForkOperations {
	private readonly ledger: OperationLedger<ForkOperation>;

	constructor(file: string) {
		this.ledger = new OperationLedger<ForkOperation>({
			file,
			envelopeKey: "operations",
			parse: (raw) => {
				const data = raw as { version?: unknown; operations?: unknown };
				if (!data || typeof data !== "object" || data.version !== 1 || !data.operations || typeof data.operations !== "object" || Array.isArray(data.operations)) {
					throw new Error("fork_operation_uncertain");
				}
				const ops = data.operations as Record<string, ForkOperation>;
				for (const [key, record] of Object.entries(ops)) validate(record, key);
				return ops;
			},
			uncertainError: () => new Error("fork_operation_uncertain"),
			writeOptions: { newline: false, uncertainOnRenameError: true },
		});
	}

	list(): Promise<ForkOperation[]> { return this.ledger.list(); }
	get(key: string): Promise<ForkOperation | undefined> { return this.ledger.get(key); }

	async put(record: ForkOperation): Promise<void> {
		await this.ledger.transact(async (records) => {
			validate(record, record.key);
			const prior = Object.hasOwn(records, record.key) ? records[record.key] : undefined;
			if (prior && immutable.some((field) => prior[field] !== record[field])) throw new Error("fork_operation_conflict");
			if (prior && (stages.indexOf(record.stage) < stages.indexOf(prior.stage) || prior.terminal && record.terminal !== prior.terminal || prior.windowId && record.windowId !== prior.windowId)) {
				throw new Error("fork_operation_uncertain");
			}
			records[record.key] = record;
			return { value: undefined, save: true };
		});
	}
}
