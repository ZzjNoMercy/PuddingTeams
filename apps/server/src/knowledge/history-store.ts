import path from "node:path";
import { SqliteStore } from "../platform/sqlite-store.js";

export interface NoteHistoryEvent {
	id: string; bindingId: string; noteId: string; relativePath: string; previousPath?: string;
	contentHash: string; previousHash?: string;
	actorId: string; channel: "initial" | "agent_publish" | "external_sync" | "manual_edit";
	changeKind?: "create" | "update" | "rename" | "delete";
	deleted?: boolean;
	acceptedAt: string; operationId: string; batchId?: string; batchRevision?: number; decisionId?: string;
	summary: string; sourceIds: string[];
}
export interface NoteHistoryVersion extends NoteHistoryEvent { revision: number; createdAt: string; current: boolean; previousVersionId?: string; actorName?: string }

/** Projection of committed acceptance outbox entries; candidate state never enters here. */
export class KnowledgeHistoryStore {
	private readonly sqlite: SqliteStore;
	constructor(stateDir: string) {
		this.sqlite = new SqliteStore(path.join(stateDir, "history.sqlite"), {
			schema: "CREATE TABLE IF NOT EXISTS note_history (seq INTEGER PRIMARY KEY AUTOINCREMENT, id TEXT NOT NULL UNIQUE, binding_id TEXT NOT NULL, note_id TEXT NOT NULL, operation_id TEXT NOT NULL, path TEXT NOT NULL, record_json TEXT NOT NULL, UNIQUE(binding_id,note_id,operation_id))",
		});
	}
	async append(events: NoteHistoryEvent[]): Promise<void> {
		await this.sqlite.tx((db) => {
			for (const event of events) {
				if (!event.id || !event.noteId || !event.bindingId || !event.actorId || !event.operationId || !/^[a-f0-9]{64}$/.test(event.contentHash) || !Number.isFinite(Date.parse(event.acceptedAt))) throw new Error("invalid committed history event");
				const prior = db.prepare("SELECT record_json FROM note_history WHERE id=? OR (binding_id=? AND note_id=? AND operation_id=?)").get(event.id, event.bindingId, event.noteId, event.operationId) as { record_json: string } | undefined;
				if (prior) { if (prior.record_json !== JSON.stringify(event)) throw new Error("history operation conflicts with committed bytes"); continue; }
				db.prepare("INSERT INTO note_history(id,binding_id,note_id,operation_id,path,record_json) VALUES(?,?,?,?,?,?)").run(event.id, event.bindingId, event.noteId, event.operationId, event.relativePath, JSON.stringify(event));
			}
		});
	}
	private versions(rows: Array<{ record_json: string }>): NoteHistoryVersion[] {
		const parsed = rows.map((row) => JSON.parse(row.record_json) as NoteHistoryEvent);
		return parsed.map((event, index) => ({
			...event, revision: index + 1,
			...(event.channel === "external_sync" ? { actorName: "平台观察" } : {}),
			createdAt: event.acceptedAt, current: index === parsed.length - 1 && !event.deleted,
			...(index ? { previousVersionId: parsed[index - 1]!.id } : {}),
		})).reverse();
	}
	async list(bindingId: string, relativePath: string): Promise<{ noteId: string | null; currentVersionId: string | null; versions: NoteHistoryVersion[] }> {
		return this.sqlite.run((db) => {
			const found = db.prepare("SELECT note_id FROM note_history WHERE binding_id=? AND path=? ORDER BY seq DESC LIMIT 1").get(bindingId, relativePath) as { note_id: string } | undefined;
			if (!found) return { noteId: null, currentVersionId: null, versions: [] };
			const rows = db.prepare("SELECT record_json FROM note_history WHERE binding_id=? AND note_id=? ORDER BY seq").all(bindingId, found.note_id) as unknown as Array<{ record_json: string }>;
			const versions = this.versions(rows); return { noteId: found.note_id, currentVersionId: versions[0]?.deleted ? null : versions[0]?.id ?? null, versions };
		});
	}
	async get(bindingId: string, id: string): Promise<NoteHistoryVersion | undefined> {
		return this.sqlite.run((db) => {
			const found = db.prepare("SELECT note_id FROM note_history WHERE binding_id=? AND id=?").get(bindingId, id) as { note_id: string } | undefined;
			if (!found) return undefined;
			return this.versions(db.prepare("SELECT record_json FROM note_history WHERE binding_id=? AND note_id=? ORDER BY seq").all(bindingId, found.note_id) as unknown as Array<{ record_json: string }>).find((version) => version.id === id);
		});
	}
}
