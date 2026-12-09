import { SAFE_OPERATION_KEY, SHA256_HEX } from "./atomic-json.js";
import { OperationLedger } from "./operation-ledger.js";

export interface AgentCreationOperation {
	key: string;
	bodyHash: string;
	agentName: string;
	phase: "reserved" | "attached";
}

function validRecords(value: unknown): value is Record<string, AgentCreationOperation> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.entries(value).every(([key, raw]) => {
		if (!SAFE_OPERATION_KEY.test(key) || !raw || typeof raw !== "object" || Array.isArray(raw)) return false;
		const record = raw as Record<string, unknown>;
		return record.key === key && typeof record.bodyHash === "string" && SHA256_HEX.test(record.bodyHash) &&
			typeof record.agentName === "string" && /^[A-Za-z0-9][A-Za-z0-9_-]*$/.test(record.agentName) &&
			(record.phase === "reserved" || record.phase === "attached");
	});
}

export class AgentCreationOperationConflict extends Error {
	constructor(message: string, readonly code: "idempotency_conflict" | "agent_creation_uncertain" | "agent_creation_stale", readonly agentName?: string) {
		super(message);
		this.name = "AgentCreationOperationConflict";
	}
}

/** Reserve the generated Agent identity before writing agents.json. */
export class AgentCreationOperations {
	private readonly ledger: OperationLedger<AgentCreationOperation>;

	constructor(file: string) {
		this.ledger = new OperationLedger<AgentCreationOperation>({
			file,
			parse: (raw) => {
				if (!validRecords(raw)) throw new Error(`Agent 创建操作账本无效：${file}`);
				return raw;
			},
			writeOptions: { fsync: false, dirSync: false },
		});
	}

	async reserve(key: string, bodyHash: string, baseName: string, autoName: boolean, existingNames: readonly string[]): Promise<AgentCreationOperation> {
		if (!SAFE_OPERATION_KEY.test(key)) throw new Error("Idempotency-Key 必须是 8–128 位字母、数字、点、下划线或连字符");
		if (!SHA256_HEX.test(bodyHash)) throw new Error("Agent 创建内容摘要无效");
		return this.ledger.transact(async (records) => {
			const existing = Object.hasOwn(records, key) ? records[key] : undefined;
			if (existing) {
				if (existing.bodyHash !== bodyHash) throw new AgentCreationOperationConflict("同一 Idempotency-Key 被用于不同 Agent 创建请求", "idempotency_conflict");
				return { value: existing, save: false };
			}
			const taken = new Set([...existingNames, ...Object.values(records).map((record) => record.agentName)]);
			let agentName = baseName;
			if (autoName) {
				for (let index = 1; ; index += 1) {
					const suffix = index === 1 ? "" : `-${index}`;
					const stem = baseName.slice(0, Math.max(1, 32 - suffix.length)).replace(/[-_]+$/g, "") || "worker";
					const candidate = `${stem}${suffix}`;
					if (!taken.has(candidate)) { agentName = candidate; break; }
				}
			}
			const record: AgentCreationOperation = { key, bodyHash, agentName, phase: "reserved" };
			records[key] = record;
			return { value: record, save: true };
		});
	}

	async markAttached(key: string, agentName: string): Promise<void> {
		await this.ledger.transact(async (records) => {
			const record = Object.hasOwn(records, key) ? records[key] : undefined;
			if (!record || record.agentName !== agentName) throw new Error("Agent 创建操作不存在或身份不匹配");
			if (record.phase === "attached") return { value: undefined, save: false };
			record.phase = "attached";
			return { value: undefined, save: true };
		});
	}
}
