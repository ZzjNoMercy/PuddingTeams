import {
	SerialQueue,
	readJsonOrDefault,
	writeAtomicJson,
	type AtomicWriteOptions,
} from "./atomic-json.js";

export interface OperationLedgerOptions<T> {
	file: string;
	/** Optional versioned envelope key, e.g. `"operations"` -> `{ version: 1, operations }`. */
	envelopeKey?: string;
	parse: (raw: unknown) => Record<string, T>;
	uncertainError?: () => Error;
	writeOptions?: Omit<AtomicWriteOptions, "onUncertain"> & { pretty?: boolean; newline?: boolean };
}

/** Single-file serialized JSON key-map ledger with atomic write & optional uncertain-durability latch. */
export class OperationLedger<T> {
	private readonly queue = new SerialQueue();
	private persistenceUncertain = false;

	constructor(private readonly opts: OperationLedgerOptions<T>) {}

	private empty(): Record<string, T> {
		return Object.create(null) as Record<string, T>;
	}

	async read(): Promise<Record<string, T>> {
		return readJsonOrDefault(this.opts.file, () => this.empty(), this.opts.parse);
	}

	async list(): Promise<T[]> {
		return Object.values(await this.read());
	}

	async get(key: string): Promise<T | undefined> {
		const records = await this.read();
		return Object.hasOwn(records, key) ? records[key] : undefined;
	}

	transact<R>(action: (records: Record<string, T>) => Promise<{ value: R; save: boolean }>): Promise<R> {
		return this.queue.run(async () => {
			if (this.persistenceUncertain && this.opts.uncertainError) throw this.opts.uncertainError();
			const records = await this.read();
			const result = await action(records);
			if (result.save) {
				const payload = this.opts.envelopeKey
					? { version: 1, [this.opts.envelopeKey]: records }
					: records;
				await writeAtomicJson(this.opts.file, payload, {
					...this.opts.writeOptions,
					onUncertain: () => { this.persistenceUncertain = true; },
				});
			}
			return result.value;
		});
	}
}
