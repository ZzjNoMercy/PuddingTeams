import { SerialQueue, readJsonOrDefault, writeAtomicJson } from "./atomic-json.js";

export interface DelegationDeliveryRecord {
	eventId: string; delegationId: string; ownerSessionId: string; toolCallId?: string; receiptId: string;
	kind?: "tool_result" | "terminal_event";
	state: "pending" | "deferred" | "appended" | "wake_requested" | "observed" | "gone";
	attempts: number; lastError?: string;
}

/** Only delivery facts live here; results and receipts remain Runtime authority. */
export class DelegationDeliveryStore {
	private readonly queue = new SerialQueue();
	constructor(private readonly file: string) {}

	list(): Promise<DelegationDeliveryRecord[]> {
		return readJsonOrDefault(this.file, () => [], (raw) => {
			const data = raw as { version?: unknown; deliveries?: unknown };
			if (!data || data.version !== 1 || !Array.isArray(data.deliveries)) throw new Error("invalid delegation delivery ledger");
			return data.deliveries as DelegationDeliveryRecord[];
		});
	}

	put(record: DelegationDeliveryRecord): Promise<void> {
		return this.queue.run(async () => {
			const all = await this.list();
			const index = all.findIndex((item) => item.eventId === record.eventId);
			if (index < 0) all.push(record); else all[index] = record;
			await writeAtomicJson(this.file, { version: 1, deliveries: all });
		});
	}
}
