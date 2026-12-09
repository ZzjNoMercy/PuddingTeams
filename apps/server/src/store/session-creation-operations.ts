import { createHash } from "node:crypto";
import path from "node:path";
import { SAFE_OPERATION_KEY, SHA256_HEX, syncDirectory } from "./atomic-json.js";
import { OperationLedger } from "./operation-ledger.js";

export interface SessionCreationOperation {
	key: string;
	roomId: string;
	contextKey: string;
	contentHash?: string;
	sessionId: string;
	phase: "reserved" | "attached";
}

function validRecords(value: unknown): value is Record<string, SessionCreationOperation> {
	if (!value || typeof value !== "object" || Array.isArray(value)) return false;
	return Object.entries(value).every(([key, raw]) => {
		if (!SAFE_OPERATION_KEY.test(key) || !raw || typeof raw !== "object" || Array.isArray(raw)) return false;
		const record = raw as Record<string, unknown>;
		return record.key === key && typeof record.roomId === "string" && record.roomId.length > 0 &&
			typeof record.contextKey === "string" && record.contextKey.length > 0 &&
			typeof record.sessionId === "string" && record.sessionId.length > 0 &&
			(record.contentHash === undefined || typeof record.contentHash === "string" && SHA256_HEX.test(record.contentHash)) &&
			(record.phase === "reserved" || record.phase === "attached");
	});
}

/** Durable reservation before Session creation; a retry can repair a crash between writes. */
export class SessionCreationOperations {
	private readonly ledger: OperationLedger<SessionCreationOperation>;

	constructor(private readonly file: string) {
		this.ledger = new OperationLedger<SessionCreationOperation>({
			file,
			parse: (raw) => {
				if (!validRecords(raw)) throw new Error(`Session 创建操作账本无效：${file}`);
				return raw;
			},
			uncertainError: () => new Error("Session 创建操作账本持久化结果不确定；需重启后核对"),
			writeOptions: { syncDir: () => this.syncDirectory() },
		});
	}

	private syncDirectory(): Promise<void> {
		return syncDirectory(path.dirname(this.file));
	}

	async reserve(key: string, roomId: string, contextKey: string, preferredSessionId?: string, contentHash?: string): Promise<SessionCreationOperation> {
		if (!SAFE_OPERATION_KEY.test(key)) throw new Error("Idempotency-Key 必须是 8–128 位字母、数字、点、下划线或连字符");
		if (contentHash && !SHA256_HEX.test(contentHash)) throw new Error("initialContentHash 必须是 SHA-256");
		return this.ledger.transact(async (records) => {
			const existing = Object.hasOwn(records, key) ? records[key] : undefined;
			if (existing) {
				if (existing.roomId !== roomId || existing.contextKey !== contextKey || (existing.contentHash ?? "") !== (contentHash ?? "")) {
					throw new Error("同一 Idempotency-Key 被用于不同房间、Workspace 或内容");
				}
				return { value: existing, save: false };
			}
			const preferredReserved = preferredSessionId && Object.values(records).some((record) => record.sessionId === preferredSessionId);
			const sessionId = preferredSessionId && !preferredReserved
				? preferredSessionId
				: `work-${createHash("sha256").update(key).digest("hex").slice(0, 32)}`;
			const record: SessionCreationOperation = { key, roomId, contextKey, sessionId, ...(contentHash ? { contentHash } : {}), phase: "reserved" };
			records[key] = record;
			return { value: record, save: true };
		});
	}

	async markAttached(key: string, sessionId: string): Promise<void> {
		await this.ledger.transact(async (records) => {
			const record = Object.hasOwn(records, key) ? records[key] : undefined;
			if (!record || record.sessionId !== sessionId) throw new Error("Session 创建操作不存在或身份不匹配");
			if (record.phase === "attached") return { value: undefined, save: false };
			record.phase = "attached";
			return { value: undefined, save: true };
		});
	}
}
