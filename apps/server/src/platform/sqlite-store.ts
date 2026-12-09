import { mkdirSync } from "node:fs";
import { mkdir } from "node:fs/promises";
import path from "node:path";
import { DatabaseSync } from "node:sqlite";

export interface SqliteStoreOptions {
	schema: string;
	wal?: boolean;
	init?: (db: DatabaseSync) => void;
}

/** Run an atomic BEGIN IMMEDIATE transaction on an open SQLite handle. */
export function runSqliteTx<T>(db: DatabaseSync, action: () => T): T {
	db.exec("BEGIN IMMEDIATE");
	try {
		const result = action();
		db.exec("COMMIT");
		return result;
	} catch (error) {
		try { db.exec("ROLLBACK"); } catch { /* ignore rollback error */ }
		throw error;
	}
}

/** Shared SQLite lifecycle wrapper (dir creation, busy_timeout, optional WAL, schema init, clean close). */
export class SqliteStore {
	private readonly dir: string;
	private readonly preamble: string;

	constructor(private readonly filePath: string, private readonly options: SqliteStoreOptions) {
		this.dir = path.dirname(filePath);
		this.preamble = `PRAGMA busy_timeout=5000;${options.wal ? " PRAGMA journal_mode=WAL;" : ""}\n${options.schema}`;
	}

	private prepare(db: DatabaseSync): void {
		db.exec(this.preamble);
		this.options.init?.(db);
	}

	runSync<T>(action: (db: DatabaseSync) => T): T {
		mkdirSync(this.dir, { recursive: true, mode: 0o700 });
		const db = new DatabaseSync(this.filePath);
		try {
			this.prepare(db);
			return action(db);
		} finally {
			db.close();
		}
	}

	txSync<T>(action: (db: DatabaseSync) => T): T {
		return this.runSync((db) => runSqliteTx(db, () => action(db)));
	}

	async run<T>(action: (db: DatabaseSync) => T | Promise<T>): Promise<T> {
		await mkdir(this.dir, { recursive: true, mode: 0o700 });
		const db = new DatabaseSync(this.filePath);
		try {
			this.prepare(db);
			return await action(db);
		} finally {
			db.close();
		}
	}

	async tx<T>(action: (db: DatabaseSync) => T): Promise<T> {
		return this.run((db) => runSqliteTx(db, () => action(db)));
	}
}
