import { unlink } from "node:fs/promises";
import path from "node:path";
import { readJsonOrDefault, syncDirectory, writeAtomicJson } from "./atomic-json.js";

interface PendingMutation {
	version: 1;
	agentIds: string[];
}

/**
 * Extension 目录与 agents.json 分属两个文件。变更前持久记录可能受影响的
 * Agent；重启时保守递增其执行修订号，避免目录已变而旧快照仍被接受。
 * 重复恢复允许多递增一次修订号，但绝不重用旧执行身份。
 */
export class ExtensionMutationJournal {
	constructor(private readonly file: string, private readonly label = "Extension") {}

	private syncDirectory(): Promise<void> {
		return syncDirectory(path.dirname(this.file));
	}

	async begin(agentIds: Iterable<string>): Promise<string[]> {
		if (await this.read()) throw new Error(`${this.label} 变更仍待对账，须先恢复`);
		const ids = [...new Set(agentIds)].sort();
		const pending: PendingMutation = { version: 1, agentIds: ids };
		// rename 后目录同步失败时，目标可能已存在；拒绝执行包变更。
		await writeAtomicJson(this.file, pending, { syncDir: () => this.syncDirectory() });
		return ids;
	}

	async complete(): Promise<void> {
		try { await unlink(this.file); }
		catch (error) {
			if ((error as NodeJS.ErrnoException).code === "ENOENT") return;
			throw error;
		}
		await this.syncDirectory();
	}

	async recover(revise: (agentId: string) => Promise<void>, sync: () => Promise<void>): Promise<string[]> {
		const pending = await this.read();
		if (!pending) return [];
		for (const id of pending.agentIds) await revise(id);
		await sync();
		await this.complete();
		return pending.agentIds;
	}

	private read(): Promise<PendingMutation | undefined> {
		return readJsonOrDefault<PendingMutation | undefined>(
			this.file,
			() => undefined,
			(value) => {
				if (!value || typeof value !== "object" || (value as PendingMutation).version !== 1 ||
					!Array.isArray((value as PendingMutation).agentIds) ||
					(value as PendingMutation).agentIds.some((id) => typeof id !== "string" || !id)) {
					throw new Error(`${this.label} 变更对账记录损坏，拒绝继续启动或变更`);
				}
				return value as PendingMutation;
			},
		);
	}
}
