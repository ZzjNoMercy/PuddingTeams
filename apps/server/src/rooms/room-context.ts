import type { RoomAttachmentRef, RoomEvent } from "./room-event-store.js";
import { buildDeterministicPublicSummary, type RoomSummaryCache } from "./room-summary-cache.js";

/**
 * RoomEvent → 参与者输入的单一转换（方案 §4.4、§4.5、§22.2）。
 *
 * 公共历史增量 + 当前用户消息合成一条 user message：不写独立 custom_message，
 * 也不把任何 Participant 私有执行记录或 turnMeta 带进来。
 * 支持三档自适应装配：
 * 1) 未读公共历史 <= comfortChars：全量原文；
 * 2) > comfortChars：房间滚动公共摘要（seq 1..K）+ 近期原文（seq K+1..cutoff）+ session_read 回查提示；
 * 3) 仍超 maxChars：抛 RoomContextTooLargeError（422 零写入）。
 */

export const GROUP_TOOL_BOUNDARY_LINE = "群内其他成员提及的工具、插件或能力仅属于他们各自，与你无关；你只能调用自己当前实际挂载的工具，禁止假设、模仿或尝试调用他人提到的工具。";

export interface RoomEarlySummary {
	throughSeq: number;
	throughEventId: string;
	text: string;
}

export class RoomContextRangeError extends Error {
	constructor(message: string) {
		super(message);
		this.name = "RoomContextRangeError";
	}
}

export class RoomContextTooLargeError extends Error {
	constructor(readonly chars: number, readonly maxChars: number) {
		super(`房间上下文超出预算：${chars} > ${maxChars}`);
		this.name = "RoomContextTooLargeError";
	}
}

export interface RoomCurrentInput {
	eventId: string;
	content: string;
	mentions: string[];
	attachments?: RoomAttachmentRef[];
	/** 当前回合目标；缺省渲染为「@你」。 */
	targetAgentName?: string;
}

export interface BuildRoomContextInput {
	roomSessionId: string;
	events: readonly RoomEvent[];
	/** binding.lastRoomEntryId：已经在之前输入中装配过的公共事件（不含）。 */
	after?: string;
	/**
	 * 已提交公共事件的 cutoff（含）；省略表示当前用户事件尚未落盘，
	 * 只渲染现有全部历史（首次消息/写入前预算检查）。
	 */
	through?: string;
	/** 并行多 @ 或重试已冻结 cutoff 时允许 through 位于已提交尾部之前（afterSeq <= throughSeq <= last.seq）。 */
	allowNonTailCutoff?: boolean;
	/** 可选：早期公共历史的房间共享摘要；提供后只原文渲染 throughSeq 之后的事件。 */
	earlySummary?: RoomEarlySummary;
	/** 可选：跳过该参与者自己已发布且已在自身私有会话中的 Turn 公共消息，避免跨成员并发时不跳水位导致的自重复。 */
	skipTurnIds?: ReadonlySet<string>;
	current: RoomCurrentInput;
	maxChars?: number;
	/** agent 内部 id → 展示名；缺省回退 id。 */
	agentNames?: Record<string, string>;
	/** 公共历史为空时仍输出标题行；默认 true。 */
	includeEmptyHeader?: boolean;
}

export interface BuiltRoomContext {
	text: string;
	chars: number;
	historyCount: number;
	summarizedThroughSeq?: number;
	afterEventId?: string;
	afterSeq?: number;
	throughEventId?: string;
	throughSeq: number;
}

const CONTROL_CHARS = /[\u0000-\u001f\u007f]/g;

function inline(value: string): string {
	return value.replace(CONTROL_CHARS, " ");
}

function codePointLength(text: string): number {
	let count = 0;
	for (const _ of text) count += 1;
	return count;
}

function actorLabel(event: Pick<RoomEvent, "actor">, agentNames: Record<string, string>): string {
	if (event.actor.kind === "user") return "用户";
	if (event.actor.kind === "system") return "系统";
	return agentNames[event.actor.agentId] ?? event.actor.agentId;
}

function mentionLabel(mentions: readonly string[], agentNames: Record<string, string>): string {
	if (mentions.length === 0) return "";
	return ` → ${mentions.map((id) => `@${agentNames[id] ?? id}`).join("、")}`;
}

function attachmentLines(attachments: readonly RoomAttachmentRef[] | undefined): string[] {
	if (!attachments?.length) return [];
	return attachments.map((item) => `附件：${inline(item.name)}（${inline(item.mediaType)}，sha256=${item.sha256}）：${inline(item.path)}`);
}

function renderEvent(event: RoomEvent, agentNames: Record<string, string>): string {
	const actor = actorLabel(event, agentNames);
	const label = event.kind === "terminal" ? "房间终态" : event.kind === "artifact" ? "房间产物" : "房间消息";
	const header = `[${label}｜${actor}${event.kind === "message" ? mentionLabel(event.mentions, agentNames) : ""}｜event=${event.id}]`;
	const lines = [header];
	if (event.content) lines.push(event.content);
	if (event.artifactRefs?.length) {
		for (const ref of event.artifactRefs) lines.push(`产物：${inline(ref.name)}${ref.kind ? `（${inline(ref.kind)}）` : ""}：${inline(ref.path)}`);
	}
	lines.push(...attachmentLines(event.attachments));
	return lines.join("\n");
}

/**
 * 只渲染 binding 水位之后、本次 cutoff 之前的公共事件；当前用户事件不会
 * 同时出现在历史和当前段落里。调用方必须传入完整、已校验的 RoomEvent 快照。
 */
export function buildRoomContext(input: BuildRoomContextInput): BuiltRoomContext {
	if (input.maxChars !== undefined && (!Number.isSafeInteger(input.maxChars) || input.maxChars < 0)) {
		throw new RoomContextRangeError(`maxChars 必须是非负整数: ${String(input.maxChars)}`);
	}
	const seenSeq = new Set<number>();
	let previousSeq = 0;
	for (const event of input.events) {
		if (!Number.isSafeInteger(event.seq) || event.seq <= previousSeq || seenSeq.has(event.seq)) throw new RoomContextRangeError("公共事件必须按严格递增的 seq 排列");
		previousSeq = event.seq;
		seenSeq.add(event.seq);
	}
	if (!input.current.eventId) throw new RoomContextRangeError("当前用户事件缺少 eventId");
	if (!Array.isArray(input.current.mentions) || input.current.mentions.some((item) => typeof item !== "string" || !item) || new Set(input.current.mentions).size !== input.current.mentions.length) {
		throw new RoomContextRangeError("当前用户事件的 mentions 无效");
	}
	const byId = new Map(input.events.map((event) => [event.id, event]));
	const persistedCurrent = byId.get(input.current.eventId);
	if (persistedCurrent) {
		if (persistedCurrent.kind !== "message" || persistedCurrent.actor.kind !== "user"
			|| persistedCurrent.content !== input.current.content
			|| JSON.stringify(persistedCurrent.mentions) !== JSON.stringify(input.current.mentions)
			|| JSON.stringify(persistedCurrent.attachments ?? null) !== JSON.stringify(input.current.attachments ?? null)) {
			throw new RoomContextRangeError("当前用户事件与已落盘投影不一致");
		}
	}
	const through = input.through === undefined ? undefined : byId.get(input.through);
	if (input.through !== undefined && !through) throw new RoomContextRangeError(`cutoff 事件不存在：${input.through}`);
	const after = input.after === undefined ? undefined : byId.get(input.after);
	if (input.after !== undefined && !after) throw new RoomContextRangeError(`水位事件不存在：${input.after}`);
	const last = input.events.at(-1);
	if (last && last.roomSessionId !== input.roomSessionId) throw new RoomContextRangeError("事件属于其他 RoomSession");
	if (through && through.roomSessionId !== input.roomSessionId) throw new RoomContextRangeError("cutoff 属于其他 RoomSession");
	if (through && last && through.id !== last.id && !input.allowNonTailCutoff) throw new RoomContextRangeError("cutoff 必须位于当前已提交尾部");
	const afterSeq = after?.seq ?? 0;
	const throughSeq = through?.seq ?? last?.seq ?? 0;
	if (afterSeq > throughSeq) throw new RoomContextRangeError("水位晚于本次 cutoff");
	if (!Number.isInteger(afterSeq) || !Number.isInteger(throughSeq)) throw new RoomContextRangeError("事件 seq 无效");

	const agentNames = input.agentNames ?? {};
	let summaryThroughSeq = 0;
	if (input.earlySummary) {
		if (!Number.isSafeInteger(input.earlySummary.throughSeq) || input.earlySummary.throughSeq < 1) {
			throw new RoomContextRangeError("earlySummary.throughSeq 无效");
		}
		if (input.earlySummary.throughSeq > throughSeq) {
			throw new RoomContextRangeError(`earlySummary 越过本次 cutoff：${input.earlySummary.throughSeq} > ${throughSeq}`);
		}
		const summaryBoundary = byId.get(input.earlySummary.throughEventId);
		if (!summaryBoundary || summaryBoundary.seq !== input.earlySummary.throughSeq) {
			throw new RoomContextRangeError(`earlySummary 边界事件不匹配：${input.earlySummary.throughEventId}/${input.earlySummary.throughSeq}`);
		}
		summaryThroughSeq = input.earlySummary.throughSeq;
	}
	const effectiveHistoryAfterSeq = Math.max(afterSeq, summaryThroughSeq);
	const history = input.events.filter((event) =>
		event.seq > effectiveHistoryAfterSeq
		&& event.seq <= throughSeq
		&& event.id !== input.current.eventId
		&& !(input.skipTurnIds && event.sourceParticipantTurnId && event.kind === "message" && input.skipTurnIds.has(event.sourceParticipantTurnId)));
	const cutoffLabel = through ? `${through.id}/${through.seq}` : "initial/0";
	const sections: string[] = [];
	if (input.earlySummary && summaryThroughSeq > afterSeq) {
		sections.push(
			`[房间早期公共摘要｜roomSessionId=${input.roomSessionId}｜seq ${afterSeq + 1}..${summaryThroughSeq}]\n`
			+ `${input.earlySummary.text}\n`
			+ "提示：更早期的公共发言已压缩为摘要；如需核对早期细节，可向用户说明或请求补充相应片段。",
		);
	}
	if (history.length > 0 || input.includeEmptyHeader !== false) {
		sections.push(
			`[房间公共历史｜roomSessionId=${input.roomSessionId}｜through=${cutoffLabel}]\n`
			+ `仅包含面向房间的最终发言、必要终态和公开产物；不是任何成员的私有执行记录。${GROUP_TOOL_BOUNDARY_LINE}`,
		);
	}
	for (const event of history) sections.push(renderEvent(event, agentNames));
	const target = input.current.targetAgentName
		? `@${input.current.targetAgentName}`
		: input.current.mentions.length === 1 ? `@${agentNames[input.current.mentions[0]!] ?? input.current.mentions[0]}` : "@你";
	const currentLines = [`[当前用户消息｜用户 → ${target}｜event=${input.current.eventId}]`];
	if (input.current.content) currentLines.push(input.current.content);
	currentLines.push(...attachmentLines(input.current.attachments));
	sections.push(currentLines.join("\n"));

	const text = sections.join("\n\n");
	const chars = codePointLength(text);
	if (input.maxChars !== undefined && chars > input.maxChars) throw new RoomContextTooLargeError(chars, input.maxChars);
	return {
		text,
		chars,
		historyCount: history.length,
		...(input.earlySummary && summaryThroughSeq > afterSeq ? { summarizedThroughSeq: summaryThroughSeq } : {}),
		...(after ? { afterEventId: after.id, afterSeq: after.seq } : {}),
		...(through ?? last ? { throughEventId: (through ?? last)!.id } : {}),
		throughSeq,
	};
}

export interface BuildAdaptiveRoomContextInput extends Omit<BuildRoomContextInput, "earlySummary"> {
	summaryCache?: RoomSummaryCache;
	/** 超过该舒适阈值时自动启用「房间滚动公共摘要 + 近期原文」。默认 40,000 字符。 */
	comfortChars?: number;
	/** 启用摘要模式时保留的近期原文字符预算。默认 min(25,000, maxChars * 0.45)。 */
	recentTailChars?: number;
}

/**
 * 三档自适应房间上下文装配（方案 §4.4）：
 * 1. 未超 comfortChars 且未超 maxChars：直接全量原文；
 * 2. 超过 comfortChars（或超过 maxChars 且有足够历史可压缩）：使用房间共享滚动摘要 + 近期原文；
 * 3. 压缩后仍超过 maxChars：抛出 RoomContextTooLargeError（422 零写入）。
 */
export async function buildAdaptiveRoomContext(input: BuildAdaptiveRoomContextInput): Promise<BuiltRoomContext> {
	const comfortChars = input.comfortChars ?? 40_000;
	const softLimit = input.maxChars !== undefined ? Math.min(comfortChars, input.maxChars) : comfortChars;
	try {
		const full = buildRoomContext({ ...input, maxChars: softLimit });
		return full;
	} catch (error) {
		if (!(error instanceof RoomContextTooLargeError)) throw error;
		if (!input.summaryCache) {
			// 未配置摘要缓存时按硬预算再尝试一次全量构建。
			return buildRoomContext(input);
		}
	}

	const byId = new Map(input.events.map((event) => [event.id, event]));
	const afterSeq = input.after ? (byId.get(input.after)?.seq ?? 0) : 0;
	const last = input.events.at(-1);
	const throughSeq = input.through ? (byId.get(input.through)?.seq ?? 0) : (last?.seq ?? 0);
	const unread = input.events.filter((event) => event.seq > afterSeq && event.seq <= throughSeq && event.id !== input.current.eventId);
	if (unread.length < 2) {
		return buildRoomContext(input);
	}

	const agentNames = input.agentNames ?? {};
	const hardLimit = input.maxChars ?? Math.max(comfortChars, 120_000);
	const recentBudget = input.recentTailChars ?? Math.min(25_000, Math.floor(hardLimit * 0.45));
	let tailChars = 0;
	let splitIndex = unread.length;
	for (let i = unread.length - 1; i >= 1; i -= 1) {
		const size = codePointLength(renderEvent(unread[i]!, agentNames)) + 2;
		if (tailChars + size > recentBudget && splitIndex < unread.length) break;
		tailChars += size;
		splitIndex = i;
	}
	// 至少把最早的 1 条事件压缩进摘要，同时尽量保留最近 1 条原文。
	if (splitIndex <= 0) splitIndex = Math.max(1, unread.length - 1);
	const summaryEndEvent = unread[splitIndex - 1]!;
	const summaryBudget = Math.max(600, Math.min(12_000, Math.floor(hardLimit * 0.3)));
	let earlySummary: RoomEarlySummary;
	if (afterSeq === 0) {
		// 首次加入成员：使用并复用房间共享的 1..K 摘要缓存。
		const cached = await input.summaryCache.getOrBuild({
			roomSessionId: input.roomSessionId,
			events: input.events,
			throughSeq: summaryEndEvent.seq,
			maxSummaryChars: summaryBudget,
			...(input.agentNames ? { agentNames: input.agentNames } : {}),
		});
		earlySummary = {
			throughSeq: cached.throughSeq,
			throughEventId: cached.throughEventId,
			text: cached.summaryText,
		};
	} else {
		// 长期未发言的老成员（afterSeq > 0）：严格只压缩未读区间 (afterSeq+1)..K，不重注已看历史，也不污染房间级 1..K 缓存。
		const deltaSlice = unread.slice(0, splitIndex);
		earlySummary = {
			throughSeq: summaryEndEvent.seq,
			throughEventId: summaryEndEvent.id,
			text: buildDeterministicPublicSummary({
				events: deltaSlice,
				maxSummaryChars: summaryBudget,
				...(input.agentNames ? { agentNames: input.agentNames } : {}),
			}),
		};
	}
	return buildRoomContext({
		...input,
		earlySummary,
	});
}

/**
 * 只渲染一段公共历史（session_read / 调试用），不追加当前用户消息。
 */
export function renderRoomHistory(events: readonly RoomEvent[], opts: { agentNames?: Record<string, string> } = {}): string {
	return events.map((event) => renderEvent(event, opts.agentNames ?? {})).join("\n\n");
}
