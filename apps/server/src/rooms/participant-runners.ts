import type { AgentSession, AgentSessionEvent } from "@earendil-works/pi-coding-agent";
import { readFileSync } from "node:fs";
import type { AgentInvokeParams, AgentInvokeResult, AgentInvoker } from "../agent-runtime/invoker.js";
import type { PiSessionStore } from "../pi-bridge/session-store.js";
import type { RoomEventToolSummary } from "./room-event-store.js";
import type { ParticipantStreamSnapshot } from "./room-event-bus.js";
import type {
	RoomParticipantFollowUpInput,
	RoomParticipantRunner,
	RoomParticipantRunnerInput,
	RoomParticipantRunnerResult,
} from "./room-message-router.js";

/**
 * 公开回合的生产 runner 适配（方案 §4.2、§20.1）。
 *
 * - Pi ParticipantSession：复用 PiSessionStore 原生会话与 prompt，订阅瞬时活流事件
 *   推向 UI 活流平面（stopReason=toolUse 中间旁白自动清空，绝不作为终稿发布），
 *   并记录本轮 fromEntryId/toEntryId/durationMs/toolSummary；
 * - 非 Pi：复用 direct_chat Delegation，不新建 Run 类型，同样推活流状态。
 * 两者都只把 final content 交给 ParticipantTurn 投影到公共历史。
 */

type MessagePart = { type?: string; text?: string };
type MessageLike = { role?: string; content?: unknown; stopReason?: string };

export function emptyToolSummary(): RoomEventToolSummary {
	return { totalCalls: 0, byCategory: { command: 0, read: 0, write: 0, search: 0, other: 0 } };
}

export function classifyToolCategory(toolName: string): keyof RoomEventToolSummary["byCategory"] {
	const name = toolName.toLowerCase();
	if (name === "bash" || name === "exec" || name.includes("shell") || name.includes("terminal") || name.includes("command")) return "command";
	if (name === "read" || name === "ls" || name.startsWith("read_") || name === "session_read") return "read";
	if (name === "edit" || name === "write" || name.startsWith("write_") || name.startsWith("edit_")) return "write";
	if (name === "grep" || name === "find" || name.includes("search") || name.includes("glob")) return "search";
	return "other";
}

function cloneToolSummary(summary: RoomEventToolSummary): RoomEventToolSummary {
	return {
		totalCalls: summary.totalCalls,
		byCategory: { ...summary.byCategory },
	};
}

function messageText(message: MessageLike): string {
	const content = message.content;
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content
		.filter((part): part is MessagePart => Boolean(part) && typeof part === "object" && part.type === "text" && typeof part.text === "string")
		.map((part) => part.text!)
		.join("\n");
}

/** 取本轮最后一条非空 assistant 文本；中间的 tool 旁白不参与 final。 */
export function finalAssistantFrom(messages: readonly MessageLike[], startIndex: number): { text?: string; stopReason?: string } {
	const reply = [...messages.slice(Math.max(0, startIndex))].reverse().find((message) => message.role === "assistant");
	if (!reply) return {};
	return { ...(messageText(reply).trim() ? { text: messageText(reply).trim() } : {}), ...(reply.stopReason ? { stopReason: reply.stopReason } : {}) };
}

interface RunnerSession {
	messages: MessageLike[];
	prompt(text: string, options?: { preflightResult?: (disposition: unknown) => void }): Promise<void>;
	sessionManager?: {
		getBranch(): Array<{ type?: string; id?: string; message?: { role?: string; content?: unknown } }>;
	};
	sessionFile?: string;
}

function contentText(content: unknown): string {
	if (typeof content === "string") return content;
	if (!Array.isArray(content)) return "";
	return content.map((item) => {
		if (typeof item === "string") return item;
		if (item && typeof item === "object" && (item as { type?: string }).type === "text") return String((item as { text?: unknown }).text ?? "");
		return "";
	}).join("");
}

function persistedUserEntry(session: RunnerSession, entryId: string, text: string): boolean {
	if (!session.sessionFile) return true;
	try {
		return readFileSync(session.sessionFile, "utf8").split("\n").some((line: string) => {
			if (!line) return false;
			try {
				const parsed = JSON.parse(line) as { id?: string; type?: string; message?: { role?: string; content?: unknown } };
				return parsed.id === entryId && parsed.type === "message" && parsed.message?.role === "user"
					&& contentText(parsed.message.content).trim() === text.trim();
			} catch { return false; }
		});
	} catch { return false; }
}

/** 轮询到新 user entry 出现（且 JSONL 已落盘）；超时返回 undefined。 */
async function waitForDurableUserEntry(session: RunnerSession, promptText: string, priorIds: Set<string>, priorCount: number, timeoutMs = 5_000): Promise<string | undefined> {
	const deadline = Date.now() + timeoutMs;
	while (Date.now() < deadline) {
		const branch = session.sessionManager?.getBranch();
		if (branch) {
			const entry = branch.find((item) => item.type === "message" && item.message?.role === "user"
				&& !priorIds.has(item.id ?? "") && contentText(item.message.content).trim() === promptText.trim());
			if (entry?.id && persistedUserEntry(session, entry.id, promptText)) return entry.id;
		} else {
			const users = session.messages.filter((message) => message.role === "user");
			if (users.length > priorCount) {
				const last = users.at(-1) as { id?: string } | undefined;
				return last?.id ?? "user-entry";
			}
		}
		await new Promise((resolve) => setTimeout(resolve, 25));
	}
	return undefined;
}

export class PiParticipantRunner implements RoomParticipantRunner {
	constructor(private readonly deps: {
		sessions: Pick<PiSessionStore, "open"> & Partial<Pick<PiSessionStore, "subscribe">>;
		onStream?: (roomSessionId: string, snapshot: ParticipantStreamSnapshot) => void;
		onStreamEnd?: (roomSessionId: string, turnId: string) => void;
	}) {}

	async run(input: RoomParticipantRunnerInput): Promise<RoomParticipantRunnerResult> {
		const session = await this.deps.sessions.open(input.binding.agentSessionId) as unknown as RunnerSession;
		const startedAtMs = Date.now();
		const startedAtIso = new Date(startedAtMs).toISOString();
		const start = session.messages.length;
		const priorUserIds = new Set((session.sessionManager?.getBranch() ?? [])
			.filter((entry) => entry.type === "message" && entry.message?.role === "user")
			.map((entry) => entry.id).filter((id): id is string => Boolean(id)));

		const toolSummary = emptyToolSummary();
		let liveText = "";
		let livePhase: ParticipantStreamSnapshot["phase"] = "starting";
		let activeTool: string | undefined;
		let lastEmitMs = 0;

		const emitStream = (force = false) => {
			if (!this.deps.onStream) return;
			const now = Date.now();
			if (!force && now - lastEmitMs < 45) return;
			lastEmitMs = now;
			this.deps.onStream(input.roomSessionId, {
				turnId: input.turn.id,
				agentId: input.binding.agentId,
				agentSessionId: input.binding.agentSessionId,
				replyToEventId: input.turn.sourceRoomEventId,
				phase: livePhase,
				text: liveText,
				...(activeTool ? { activeTool } : {}),
				toolSummary: cloneToolSummary(toolSummary),
				startedAt: startedAtIso,
				updatedAt: new Date(now).toISOString(),
			});
		};

		let unsubscribe: (() => void) | undefined;
		let fromEntryId: string | undefined;
		try {
			emitStream(true);
			unsubscribe = this.deps.sessions.subscribe?.(input.binding.agentSessionId, (event: AgentSessionEvent) => {
				if (event.type === "tool_execution_start") {
					const toolName = typeof (event as { toolName?: unknown }).toolName === "string"
						? (event as { toolName: string }).toolName
						: "tool";
					toolSummary.totalCalls += 1;
					toolSummary.byCategory[classifyToolCategory(toolName)] += 1;
					activeTool = toolName;
					livePhase = "tool";
					emitStream(true);
					return;
				}
				if (event.type === "tool_execution_end") {
					activeTool = undefined;
					livePhase = "running";
					emitStream(true);
					return;
				}
				if (event.type === "message_update" && event.message?.role === "assistant") {
					const nextText = messageText(event.message as MessageLike);
					if (nextText !== liveText) {
						liveText = nextText;
						livePhase = "streaming";
						emitStream(false);
					}
					return;
				}
				if (event.type === "message_end" && event.message?.role === "assistant") {
					const stopReason = (event.message as MessageLike).stopReason;
					if (stopReason === "toolUse") {
						// 工具间过程叙述收进私有过程视图，活卡清空正文回到执行中态。
						liveText = "";
						livePhase = "running";
						emitStream(true);
					} else {
						const finalText = messageText(event.message as MessageLike);
						if (finalText) liveText = finalText;
						livePhase = "finalizing";
						emitStream(true);
					}
				}
			});
			// preflightResult 在 SDK 受理时同步触发，但此时 user entry 还没写入
			// JSONL；必须等新 user entry 真正落盘后再推进 watermark。
			let accepted!: () => void;
			const acceptedInput = new Promise<void>((resolve) => { accepted = resolve; });
			const prompt = session.prompt(input.prompt, { preflightResult: () => accepted() });
			const outcome = await Promise.race([
				acceptedInput.then(() => "accepted" as const),
				prompt.then(() => "finished" as const, () => "failed" as const),
			]);
			if (outcome === "failed") throw new Error("Agent 拒绝了房间输入");
			const userEntryId = await waitForDurableUserEntry(session, input.prompt, priorUserIds, start);
			if (!userEntryId) throw new Error("房间输入尚未写入 Agent 会话记录");
			fromEntryId = userEntryId;
			await input.markInputDurable(userEntryId);
			livePhase = "running";
			emitStream(true);
			if (outcome === "accepted") await prompt;
		} catch (error) {
			return {
				status: "failed",
				terminalReason: error instanceof Error ? error.message : String(error),
				...(fromEntryId ? { fromEntryId } : {}),
				durationMs: Math.max(0, Date.now() - startedAtMs),
				toolSummary: cloneToolSummary(toolSummary),
			};
		} finally {
			unsubscribe?.();
			this.deps.onStreamEnd?.(input.roomSessionId, input.turn.id);
		}
		const branchAfter = session.sessionManager?.getBranch();
		const toEntryId = branchAfter?.at(-1)?.id;
		const durationMs = Math.max(0, Date.now() - startedAtMs);
		const meta = {
			...(fromEntryId ? { fromEntryId } : {}),
			...(toEntryId ? { toEntryId } : {}),
			durationMs,
			toolSummary: cloneToolSummary(toolSummary),
		};
		const final = finalAssistantFrom(session.messages, start);
		if (final.stopReason === "aborted") {
			// 半成品绝不作为公共终稿发布，留在私有会话过程视图中。
			return { status: "cancelled", terminalReason: "aborted", ...meta };
		}
		if (final.stopReason === "error") {
			return { status: "failed", terminalReason: "模型返回 error", ...meta };
		}
		if (final.stopReason !== undefined && final.stopReason !== "stop" && final.stopReason !== "end_turn") {
			return { status: "failed", terminalReason: `模型未正常完成（stopReason=${final.stopReason}）`, ...meta };
		}
		if (!final.text) return { status: "failed", terminalReason: "模型没有返回可发布的最终文本", ...meta };
		return { status: "completed", finalContent: final.text, execution: { kind: "native_pi" }, ...meta };
	}

	async followUp(input: RoomParticipantFollowUpInput): Promise<"durable" | "queued"> {
		const session = await this.deps.sessions.open(input.binding.agentSessionId) as unknown as RunnerSession;
		const priorUserIds = new Set((session.sessionManager?.getBranch() ?? [])
			.filter((entry) => entry.type === "message" && entry.message?.role === "user")
			.map((entry) => entry.id).filter((id): id is string => Boolean(id)));
		const priorCount = session.messages.filter((message) => message.role === "user").length;
		let resolvePreflight!: (value: string) => void;
		const preflight = new Promise<string>((resolve) => { resolvePreflight = resolve; });
		const prompt = session.prompt(input.text, {
			streamingBehavior: "followUp",
			preflightResult: (value) => resolvePreflight(String(value)),
		} as { preflightResult?: (disposition: unknown) => void });
		const outcome = await Promise.race([
			preflight,
			prompt.then(() => "finished", () => "failed"),
		]);
		if (outcome === "failed") throw new Error("Agent 拒绝了 followUp 输入");
		if (outcome === "queued") {
			// SDK 在当前 run 结束前只排队；watcher 在 user entry 真正落盘后补 durable。
			void waitForDurableUserEntry(session, input.text, priorUserIds, priorCount, 30 * 60_000)
				.then(async (entryId) => { if (entryId) await input.markInputDurable(entryId); })
				.catch(() => undefined);
			void prompt.catch(() => undefined);
			return "queued";
		}
		const userEntryId = await waitForDurableUserEntry(session, input.text, priorUserIds, priorCount);
		if (!userEntryId) throw new Error("followUp 输入尚未写入 Agent 会话记录");
		await input.markInputDurable(userEntryId);
		void prompt.catch(() => undefined);
		return "durable";
	}
}

type DelegateFn = (params: AgentInvokeParams) => Promise<AgentInvokeResult>;

export class DirectChatParticipantRunner implements RoomParticipantRunner {
	constructor(private readonly deps: {
		invoker: Pick<AgentInvoker, "requireAgent"> & { delegate: DelegateFn };
		/** 读取持久 provider handle；缺省不续接（新 provider 会话）。 */
		handleFor?: (binding: RoomParticipantRunnerInput["binding"]) => Promise<string | undefined>;
		/** Driver started/完成带回 handle 时持久到 sessionRefs。 */
		rememberHandle?: (binding: RoomParticipantRunnerInput["binding"], agent: Awaited<ReturnType<AgentInvoker["requireAgent"]>>, handle: string) => Promise<void>;
		onStream?: (roomSessionId: string, snapshot: ParticipantStreamSnapshot) => void;
		onStreamEnd?: (roomSessionId: string, turnId: string) => void;
	}) {}

	async run(input: RoomParticipantRunnerInput): Promise<RoomParticipantRunnerResult> {
		const startedAtMs = Date.now();
		const startedAtIso = new Date(startedAtMs).toISOString();
		const emit = (phase: ParticipantStreamSnapshot["phase"], text = "") => {
			this.deps.onStream?.(input.roomSessionId, {
				turnId: input.turn.id,
				agentId: input.binding.agentId,
				agentSessionId: input.binding.agentSessionId,
				replyToEventId: input.turn.sourceRoomEventId,
				phase,
				text,
				toolSummary: emptyToolSummary(),
				startedAt: startedAtIso,
				updatedAt: new Date().toISOString(),
			});
		};
		let durableCalled = false;
		const markDelegationDurable = async (delegationId: string) => {
			if (durableCalled) return;
			durableCalled = true;
			await input.onExecutionStarted?.({ kind: "direct_chat", delegationId }, [delegationId]);
			await input.markInputDurable(delegationId);
		};
		try {
			emit("starting");
			const agent = await this.deps.invoker.requireAgent(input.binding.agentId);
			const sessionHandle = await this.deps.handleFor?.(input.binding);
			emit("running");
			const result = await this.deps.invoker.delegate({
				agent,
				windowId: input.binding.roomId,
				managerSessionId: input.binding.agentSessionId,
				invocationKind: "direct_chat",
				message: input.prompt,
				mode: "continue",
				...(sessionHandle ? { sessionHandle } : {}),
				operationId: input.turn.operationId,
				...(input.binding.workspaceId ? { workspaceId: input.binding.workspaceId } : {}),
				purpose: "execution",
				signal: input.signal,
				onBeforeDriverStart: async (delegation) => {
					await markDelegationDurable(delegation.id);
				},
				onUpdate: (content) => {
					if (content.trim()) emit("streaming", content);
				},
			});
			if (result.sessionHandle && this.deps.rememberHandle) {
				await this.deps.rememberHandle(input.binding, agent, result.sessionHandle).catch(() => undefined);
			}
			const durationMs = Math.max(0, Date.now() - startedAtMs);
			if (!result.delegationId) return { status: "failed", terminalReason: "Worker 没有返回 Delegation 身份", durationMs };
			// 兜底：若测试桩 delegate 未触发 onBeforeDriverStart，则在返回边界补 durable。
			await markDelegationDurable(result.delegationId);
			const base = {
				delegationIds: [result.delegationId],
				execution: { kind: "direct_chat" as const, delegationId: result.delegationId },
				durationMs,
			};
			if (result.status === "completed") {
				if (!result.content.trim()) return { ...base, status: "failed", terminalReason: "Worker 没有返回可发布的最终文本" };
				return { ...base, status: "completed", finalContent: result.content };
			}
			if (result.status === "needs_input") {
				emit("waiting_input");
				return { ...base, status: "waiting_input" };
			}
			if (result.status === "cancelled") return { ...base, status: "cancelled", terminalReason: "Worker 已取消" };
			if (result.status === "observation_lost") return { ...base, status: "unknown", terminalReason: "执行观测丢失，效果未知" };
			return { ...base, status: "failed", terminalReason: result.content || result.status };
		} finally {
			this.deps.onStreamEnd?.(input.roomSessionId, input.turn.id);
		}
	}
}

/** 测试/宿主用：把 session 对象适配成最小 prompt 接口。 */
export type PiSessionLike = Pick<AgentSession, "messages" | "prompt">;
