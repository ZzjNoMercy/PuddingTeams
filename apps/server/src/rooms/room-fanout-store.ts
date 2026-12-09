import { OperationLedger } from "../store/operation-ledger.js";

export interface RoomFanoutPlan {
	operationId: string;
	roomSessionId: string;
	sourceEventId: string;
	targetAgentIds: string[];
	nextIndex: number;
	createdAt: string;
}

/** 多 @ fanout 的持久化计划：崩溃后至少能显式收尾剩余目标。 */
export class RoomFanoutStore {
	private readonly ledger: OperationLedger<RoomFanoutPlan>;

	constructor(file: string) {
		this.ledger = new OperationLedger<RoomFanoutPlan>({
			file,
			envelopeKey: "plans",
			parse: (raw) => {
				const parsed = raw as { version?: unknown; plans?: unknown };
				if (!parsed || parsed.version !== 1 || !parsed.plans || typeof parsed.plans !== "object" || Array.isArray(parsed.plans)) {
					throw new Error("invalid room fanout plans");
				}
				return parsed.plans as Record<string, RoomFanoutPlan>;
			},
			writeOptions: { dirMode: 0o700 },
		});
	}

	list(): Promise<RoomFanoutPlan[]> {
		return this.ledger.list();
	}

	private key(roomSessionId: string, operationId: string): string {
		return `${roomSessionId}\u0000${operationId}`;
	}

	async put(plan: RoomFanoutPlan): Promise<void> {
		await this.ledger.transact(async (plans) => {
			plans[this.key(plan.roomSessionId, plan.operationId)] = plan;
			return { value: undefined, save: true };
		});
	}

	async advance(roomSessionId: string, operationId: string, nextIndex: number): Promise<void> {
		await this.ledger.transact(async (plans) => {
			const plan = plans[this.key(roomSessionId, operationId)];
			if (!plan) return { value: undefined, save: false };
			plan.nextIndex = Math.max(plan.nextIndex, nextIndex);
			return { value: undefined, save: true };
		});
	}

	async remove(roomSessionId: string, operationId: string): Promise<void> {
		await this.ledger.transact(async (plans) => {
			const key = this.key(roomSessionId, operationId);
			if (!plans[key]) return { value: undefined, save: false };
			delete plans[key];
			return { value: undefined, save: true };
		});
	}
}
