import { readFile, rm } from "node:fs/promises";
import path from "node:path";
import type { RoomEvent } from "./room-event-store.js";
import { KeyedSerialQueue, SAFE_OPERATION_KEY, writeAtomicJson } from "../store/atomic-json.js";

/**
 * 房间级滚动公共摘要缓存（方案 §4.4）。
 *
 * 专门解决“群聊进行了很久之后才首次 @ 某 Worker（或长期未发言成员再次被 @）
 * 时单次输入过长/超限”的问题；各成员会话多轮 loop 的上下文压缩由各 Session
 * 自身 compaction（含 Pi 1.7.0）解决。
 *
 * - 归属 RoomSession（不是某个 Worker，也不是 Manager 私有 compaction summary）；
 * - 存放在 state/room-sessions/<roomSessionId>/summary-cache.json，属于可重建缓存；
 * - 损坏或缺失时自动重建，绝不阻断房间正常读写。
 */

export interface RoomPublicSummaryRecord {
	version: 1;
	roomSessionId: string;
	throughSeq: number;
	throughEventId: string;
	summaryText: string;
	generatedAt: string;
}

export type RoomPublicSummarizer = (input: {
	roomSessionId: string;
	events: readonly RoomEvent[];
	previous?: RoomPublicSummaryRecord;
	maxSummaryChars: number;
	agentNames?: Record<string, string>;
}) => Promise<string> | string;

const SAFE_ROOM_SESSION_ID = SAFE_OPERATION_KEY;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

function cleanLine(text: string, maxLen: number): string {
	const single = text.replace(CONTROL_CHARS, " ").replace(/\s+/g, " ").trim();
	if (single.length <= maxLen) return single;
	return `${single.slice(0, Math.max(1, maxLen - 1))}…`;
}

function actorName(event: RoomEvent, agentNames: Record<string, string>): string {
	if (event.actor.kind === "user") return "用户";
	if (event.actor.kind === "system") return "系统";
	return agentNames[event.actor.agentId] ?? event.actor.agentId;
}

/**
 * 确定性结构化公共摘要生成器（零额外模型延迟；保留产物/附件路径与各成员关键结论）。
 * 宿主也可通过 summarizer 选项替换为 LLM 摘要器。
 */
export function buildDeterministicPublicSummary(input: {
	events: readonly RoomEvent[];
	previous?: RoomPublicSummaryRecord;
	maxSummaryChars: number;
	agentNames?: Record<string, string>;
}): string {
	const agentNames = input.agentNames ?? {};
	const targetMax = Math.max(400, input.maxSummaryChars);
	const covered = input.previous && input.events.every((event) => event.seq > input.previous!.throughSeq)
		? input.previous
		: undefined;
	const slice = covered
		? input.events.filter((event) => event.seq > covered.throughSeq)
		: [...input.events];

	const userLines: string[] = [];
	const agentLines: string[] = [];
	const artifactPaths = new Map<string, string>();
	const attachmentPaths = new Map<string, string>();
	const terminalLines: string[] = [];

	for (const event of slice) {
		const actor = actorName(event, agentNames);
		if (event.kind === "message" && event.actor.kind === "user") {
			const target = event.mentions.length ? ` → ${event.mentions.map((id) => `@${agentNames[id] ?? id}`).join("、")}` : "";
			userLines.push(`- [seq=${event.seq}] ${actor}${target}：${cleanLine(event.content, 140)}`);
		} else if (event.kind === "message" && event.actor.kind === "agent") {
			agentLines.push(`- [seq=${event.seq}] ${actor}：${cleanLine(event.content, 180)}`);
		} else if (event.kind === "terminal") {
			terminalLines.push(`- [seq=${event.seq}] ${actor}：${cleanLine(event.content, 100)}`);
		}
		for (const ref of event.artifactRefs ?? []) {
			artifactPaths.set(ref.path, `${cleanLine(ref.name, 80)}${ref.kind ? `（${cleanLine(ref.kind, 32)}）` : ""}：${cleanLine(ref.path, 180)}`);
		}
		for (const att of event.attachments ?? []) {
			attachmentPaths.set(att.path, `${cleanLine(att.name, 80)}（${cleanLine(att.mediaType, 48)}）：${cleanLine(att.path, 180)}`);
		}
	}

	const sections: string[] = [];
	if (covered?.summaryText.trim()) {
		sections.push(covered.summaryText.trim());
	}
	if (userLines.length) {
		sections.push(`【早期用户诉求（共 ${userLines.length} 条）】\n${userLines.slice(-16).join("\n")}`);
	}
	if (agentLines.length) {
		sections.push(`【早期成员公开发言结论（共 ${agentLines.length} 条）】\n${agentLines.slice(-20).join("\n")}`);
	}
	if (artifactPaths.size || attachmentPaths.size) {
		const files = [
			...[...artifactPaths.values()].map((line) => `- 产物：${line}`),
			...[...attachmentPaths.values()].map((line) => `- 附件：${line}`),
		];
		sections.push(`【公开产物与附件路径】\n${files.slice(-24).join("\n")}`);
	}
	if (terminalLines.length) {
		sections.push(`【早期异常/取消终态】\n${terminalLines.slice(-8).join("\n")}`);
	}

	let joined = sections.join("\n\n").trim();
	if (!joined) joined = "（早期公共历史无正文摘要）";
	if (joined.length > targetMax) {
		// 优先保留后半段（较新结论与产物路径），避免越滚越长突破预算。
		joined = `…（更早摘要已折叠）\n${joined.slice(joined.length - (targetMax - 16))}`;
	}
	return joined;
}

export class RoomSummaryCache {
	private readonly queues = new KeyedSerialQueue();

	constructor(
		private readonly root: string,
		private readonly options: { summarizer?: RoomPublicSummarizer; now?: () => string } = {},
	) {}

	private file(roomSessionId: string): string {
		if (!SAFE_ROOM_SESSION_ID.test(roomSessionId)) throw new Error(`invalid roomSessionId: ${roomSessionId}`);
		return path.join(this.root, roomSessionId, "summary-cache.json");
	}

	private runExclusive<T>(roomSessionId: string, action: () => Promise<T>): Promise<T> {
		return this.queues.run(roomSessionId, action);
	}

	async read(roomSessionId: string): Promise<RoomPublicSummaryRecord | undefined> {
		try {
			const raw = JSON.parse(await readFile(this.file(roomSessionId), "utf8")) as Partial<RoomPublicSummaryRecord>;
			if (raw.version !== 1 || raw.roomSessionId !== roomSessionId) return undefined;
			if (!Number.isSafeInteger(raw.throughSeq) || (raw.throughSeq as number) < 1) return undefined;
			if (typeof raw.throughEventId !== "string" || !raw.throughEventId) return undefined;
			if (typeof raw.summaryText !== "string" || !raw.summaryText.trim()) return undefined;
			if (typeof raw.generatedAt !== "string" || !Number.isFinite(Date.parse(raw.generatedAt))) return undefined;
			return raw as RoomPublicSummaryRecord;
		} catch {
			return undefined;
		}
	}

	private async save(record: RoomPublicSummaryRecord): Promise<void> {
		const existing = await this.read(record.roomSessionId);
		if (existing && existing.throughSeq > record.throughSeq) return;
		await writeAtomicJson(this.file(record.roomSessionId), record, { dirMode: 0o700, dirSync: false }).catch(() => undefined);
	}

	/**
	 * 获取或增量更新覆盖 seq 1..throughSeq 的房间共享公共摘要。
	 * 若已有缓存恰好匹配 throughSeq 且长度在预算内，直接复用，不重复生成。
	 */
	async getOrBuild(input: {
		roomSessionId: string;
		events: readonly RoomEvent[];
		throughSeq: number;
		maxSummaryChars: number;
		agentNames?: Record<string, string>;
	}): Promise<RoomPublicSummaryRecord> {
		return this.runExclusive(input.roomSessionId, async () => {
			const eligible = input.events.filter((event) => event.seq <= input.throughSeq);
			const last = eligible.at(-1);
			if (!last) throw new Error(`没有可摘要的公共事件: throughSeq=${input.throughSeq}`);
			const cached = await this.read(input.roomSessionId);
			if (cached && cached.throughSeq === last.seq && cached.throughEventId === last.id && cached.summaryText.length <= input.maxSummaryChars) {
				return cached;
			}
			const reusablePrev = cached && cached.throughSeq < last.seq
				&& eligible.some((event) => event.seq === cached.throughSeq && event.id === cached.throughEventId)
				? cached
				: undefined;
			const delta = reusablePrev ? eligible.filter((event) => event.seq > reusablePrev.throughSeq) : eligible;
			const summaryText = this.options.summarizer
				? await this.options.summarizer({
					roomSessionId: input.roomSessionId,
					events: delta,
					...(reusablePrev ? { previous: reusablePrev } : {}),
					maxSummaryChars: input.maxSummaryChars,
					...(input.agentNames ? { agentNames: input.agentNames } : {}),
				})
				: buildDeterministicPublicSummary({
					events: delta,
					...(reusablePrev ? { previous: reusablePrev } : {}),
					maxSummaryChars: input.maxSummaryChars,
					...(input.agentNames ? { agentNames: input.agentNames } : {}),
				});
			const record: RoomPublicSummaryRecord = {
				version: 1,
				roomSessionId: input.roomSessionId,
				throughSeq: last.seq,
				throughEventId: last.id,
				summaryText: summaryText.trim(),
				generatedAt: this.options.now?.() ?? new Date().toISOString(),
			};
			await this.save(record);
			return record;
		});
	}

	async removeRoom(roomSessionId: string): Promise<void> {
		return this.runExclusive(roomSessionId, async () => {
			await rm(this.file(roomSessionId), { force: true }).catch(() => undefined);
		});
	}
}
