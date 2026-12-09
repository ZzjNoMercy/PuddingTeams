"use client";

import { useCallback, useEffect, useRef, useState } from "react";
import {
	CheckIcon,
	ChevronRightIcon,
	CircleAlertIcon,
	CopyIcon,
	ExpandIcon,
	ListTreeIcon,
	SquareIcon,
} from "lucide-react";
import { toast } from "sonner";
import { Loader } from "@/components/ai-elements/loader";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { writeTextToClipboard } from "@/core/clipboard";
import { fetchRoomTurnProcess, type RoomTurnProcessResponse } from "@/lib/api";
import { delegateWorker, isDelegateCall, renderHistory } from "@/lib/events";
import type {
	ChatMessage,
	PiContentBlock,
	PiMessage,
	RoomEventToolSummary,
	RoomEventView,
	RoomExecutionProjection,
	RoomParticipantStream,
	RoomPublicTurn,
} from "@/lib/types";
import { InteractionCard } from "./interaction-card";
import { ChatRichResponse, NativeTurnProcess } from "./message";
import { ManagerAvatar, WorkerAvatar } from "./worker-avatar";

export function formatDurationMs(ms?: number): string {
	if (ms === undefined || !Number.isFinite(ms)) return "";
	if (ms < 1000) return `${ms}ms`;
	const sec = ms / 1000;
	if (sec < 60) return `${sec.toFixed(1)}s`;
	return `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
}

export function formatToolSummaryText(summary?: RoomEventToolSummary): string {
	if (!summary || summary.totalCalls <= 0) return "";
	const parts: string[] = [];
	if (summary.byCategory.command > 0) parts.push(`已运行 ${summary.byCategory.command} 条命令`);
	if (summary.byCategory.read > 0) parts.push(`已读取 ${summary.byCategory.read} 个文件`);
	if (summary.byCategory.write > 0) parts.push(`已修改 ${summary.byCategory.write} 处`);
	if (summary.byCategory.search > 0) parts.push(`已检索 ${summary.byCategory.search} 次`);
	if (summary.byCategory.other > 0) parts.push(`工具调用 ${summary.byCategory.other} 次`);
	return parts.join(" · ");
}

function formatClockTime(iso?: string): string {
	const ms = iso ? Date.parse(iso) : NaN;
	if (!Number.isFinite(ms)) return "";
	return new Date(ms).toLocaleTimeString("zh-CN", { hour: "2-digit", minute: "2-digit", hour12: false });
}

function toEpochMs(value?: string | number): number {
	if (typeof value === "number" && Number.isFinite(value)) return value;
	if (typeof value === "string") {
		const parsed = Date.parse(value);
		if (Number.isFinite(parsed)) return parsed;
	}
	return Date.now();
}

function convertProcessMessages(
	raw?: RoomTurnProcessResponse["messages"],
	running?: boolean,
	delegationProjections?: RoomExecutionProjection[],
): { messages: ChatMessage[]; unmatchedDelegations: RoomExecutionProjection[] } {
	const delegations = (delegationProjections ?? []).filter((p) => p.kind === "delegation" && Boolean(p.delegationId));
	if (!raw?.length) return { messages: [], unmatchedDelegations: delegations };
	const piMessages: PiMessage[] = [];
	for (const item of raw) {
		const timestamp = toEpochMs(item.timestamp);
		if (item.role === "assistant") {
			const content: PiContentBlock[] = Array.isArray(item.content)
				? (item.content as PiContentBlock[])
				: typeof item.content === "string" && item.content
					? [{ type: "text", text: item.content }]
					: [];
			piMessages.push({
				role: "assistant",
				content,
				stopReason: item.stopReason,
				errorMessage: item.errorMessage,
				durationMs: item.durationMs,
				timestamp,
			});
		} else if (item.role === "toolResult" && item.toolCallId) {
			const content: PiContentBlock[] = Array.isArray(item.content)
				? (item.content as PiContentBlock[])
				: [{ type: "text", text: typeof item.content === "string" ? item.content : JSON.stringify(item.content ?? "") }];
			piMessages.push({
				role: "toolResult",
				toolCallId: item.toolCallId,
				toolName: item.toolName ?? "",
				content,
				isError: Boolean(item.isError),
				details: item.details,
				timestamp,
			});
		}
	}
	const rendered = renderHistory(piMessages);
	const matchedDelegationIds = new Set<string>();
	const lastAssistantIdx = rendered.findLastIndex((m) => m.role === "assistant");
	const messages = rendered.map((msg, idx) => {
		if (msg.role !== "assistant" || msg.toolCalls.length === 0) return msg;
		const toolCalls = msg.toolCalls.map((call) => {
			let nextCall = call;
			// 回合仍在运行时，最后一段尚未落盘 toolResult 的调用应显示为 running，而非 interrupted。
			if (running && idx === lastAssistantIdx && nextCall.status === "interrupted") {
				nextCall = { ...nextCall, status: "running" };
			}
			if (isDelegateCall(nextCall)) {
				const existingDetails = nextCall.details && typeof nextCall.details === "object"
					? (nextCall.details as Record<string, unknown>)
					: undefined;
				const existingDid = typeof existingDetails?.delegationId === "string" ? existingDetails.delegationId : undefined;
				if (existingDid) {
					matchedDelegationIds.add(existingDid);
				} else if (delegations.length > 0) {
					const worker = delegateWorker(nextCall);
					const matched = delegations.find((proj) =>
						proj.delegationId && !matchedDelegationIds.has(proj.delegationId)
						&& (!worker || !proj.workerId || proj.workerId === worker),
					);
					if (matched?.delegationId) {
						matchedDelegationIds.add(matched.delegationId);
						const projRunning = ["waiting_admission", "admitted", "running", "reconciling"].includes(matched.status);
						nextCall = {
							...nextCall,
							...(projRunning ? { status: "running" as const } : {}),
							details: {
								...(existingDetails ?? {}),
								delegationId: matched.delegationId,
								processView: true,
								status: projRunning
									? "running"
									: matched.status === "waiting_input"
										? "needs_input"
										: matched.status === "reported_completed"
											? "completed"
											: matched.status === "reported_failed"
												? "failed"
												: matched.status,
							},
						};
					}
				}
			}
			return nextCall;
		});
		return { ...msg, toolCalls };
	});
	const unmatchedDelegations = delegations.filter((proj) => proj.delegationId && !matchedDelegationIds.has(proj.delegationId));
	return { messages, unmatchedDelegations };
}

/**
 * 复刻单聊内联执行过程折叠区：
 * - 收起态显示单聊同款「已完成 · 用时 X」/「Pudding努力中 · 用时 X」；
 * - 展开后按需加载本轮私有会话切片，用 renderHistory + NativeTurnProcess 渲染
 *   「已深度思考」与「使用了 X 个工具，成功 Y 个，失败 Z 个」（含委派工具调用）；
 * - 运行中展开时每 1.5s 自动刷新，实时看到思考、工具与委派进度。
 */
function RoomInlineTurnProcess({
	roomId,
	roomSessionId,
	turnId,
	agentSessionId,
	running,
	failed,
	hasFollowing,
	startedAtMs,
	recordedMs,
	delegationId,
	delegationProjections,
	labels,
	hasProcessHint,
	onOpenDelegation,
}: {
	roomId: string;
	roomSessionId: string;
	turnId?: string;
	agentSessionId?: string;
	running: boolean;
	failed: boolean;
	hasFollowing: boolean;
	startedAtMs: number;
	recordedMs?: number;
	delegationId?: string;
	delegationProjections?: RoomExecutionProjection[];
	labels: Map<string, string>;
	hasProcessHint: boolean;
	onOpenDelegation: (delegationId: string, ownerSessionId?: string) => void;
}) {
	const [isOpen, setIsOpen] = useState(false);
	const [processData, setProcessData] = useState<RoomTurnProcessResponse | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const fetchedSettledRef = useRef(false);

	const loadProcess = useCallback(async () => {
		if (!turnId || !roomSessionId) return;
		setLoading(true);
		try {
			const data = await fetchRoomTurnProcess(roomId, roomSessionId, turnId);
			setProcessData(data);
			setError(null);
			if (!running) fetchedSettledRef.current = true;
		} catch (caught) {
			setError(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setLoading(false);
		}
	}, [roomId, roomSessionId, running, turnId]);

	// 展开时拉取；运行中展开时每 1.5s 轮询实时进度；结束时再补拉一次终态
	useEffect(() => {
		if (!isOpen && !failed) return;
		if (!turnId) return;
		if (!running && fetchedSettledRef.current) return;
		void loadProcess();
		if (!running) return;
		const timer = setInterval(() => { void loadProcess(); }, 1500);
		return () => clearInterval(timer);
	}, [failed, isOpen, loadProcess, running, turnId]);

	// 当回合从 running 变为落定，若当前已展开则刷新一次最终完整过程
	const prevRunningRef = useRef(running);
	useEffect(() => {
		if (prevRunningRef.current && !running && (isOpen || failed) && turnId) {
			fetchedSettledRef.current = false;
			void loadProcess();
		}
		prevRunningRef.current = running;
	}, [failed, isOpen, loadProcess, running, turnId]);

	const resolvedDelegationId = delegationId ?? (processData?.kind === "delegation_timeline" ? processData.delegationId : undefined);
	const resolvedOwnerSession = processData?.agentSessionId ?? agentSessionId;
	const converted = processData?.kind === "agent_session"
		? convertProcessMessages(processData.messages, running, delegationProjections)
		: { messages: undefined, unmatchedDelegations: (delegationProjections ?? []).filter((p) => p.kind === "delegation" && Boolean(p.delegationId)) };
	const chatMessages = converted.messages;
	// 仅在切片尚未落盘或未能匹配到对应 toolCall 时，在折叠过程内部展示兜底委派条目。
	const fallbackDelegations = converted.unmatchedDelegations;
	const extraProcessContent = fallbackDelegations.length > 0 ? (
		<div className="flex w-full flex-col gap-1.5">
			{fallbackDelegations.map((proj) => {
				const workerLabel = proj.workerId ? (labels.get(proj.workerId) ?? proj.workerId) : "Worker";
				const isRunning = ["waiting_admission", "admitted", "running", "waiting_input", "reconciling"].includes(proj.status);
				return (
					<div key={proj.projectionId} className="flex items-center justify-between gap-2 rounded-lg border border-border/60 bg-muted/35 px-3 py-1.5 text-xs">
						<div className="flex min-w-0 items-center gap-2">
							{proj.workerId ? <WorkerAvatar name={proj.workerId} size={18} /> : null}
							<span className="shrink-0 font-medium">{workerLabel}</span>
							<Badge variant={isRunning ? "secondary" : "outline"} className="h-4 shrink-0 px-1.5 text-[10px]">
								{proj.status === "reported_completed" ? "完成"
									: proj.status === "reported_failed" ? "失败"
									: proj.status === "waiting_input" ? "等待审批"
									: proj.status === "cancelled" ? "已取消"
									: "执行中"}
							</Badge>
							<span className="truncate text-muted-foreground">{proj.summary}</span>
						</div>
						<Button size="sm" variant="ghost" className="h-6 shrink-0 gap-1 px-2 text-xs" onClick={() => onOpenDelegation(proj.delegationId!, resolvedOwnerSession)}>
							<ListTreeIcon className="size-3" />执行过程
						</Button>
					</div>
				);
			})}
		</div>
	) : undefined;
	const emptyText = processData?.sliceUnavailable
		? "该回合的私有过程切片暂不可用（尚未落盘或已被压缩）。"
		: "本轮无额外思考或工具调用。";

	return (
		<NativeTurnProcess
			roomId={roomId}
			sessionId={resolvedOwnerSession}
			running={running}
			failed={failed}
			hasFollowing={hasFollowing}
			startedAt={startedAtMs}
			recordedMs={recordedMs ?? processData?.durationMs}
			hasProcessHint={Boolean(turnId) || hasProcessHint || Boolean(resolvedDelegationId) || fallbackDelegations.length > 0}
			messages={chatMessages}
			loading={loading}
			error={error}
			emptyText={emptyText}
			extraProcessContent={extraProcessContent}
			onOpenChange={setIsOpen}
			onOpenDelegation={(did) => onOpenDelegation(did, resolvedOwnerSession)}
			onOpenDelegationProcess={
				resolvedDelegationId
					? () => onOpenDelegation(resolvedDelegationId, resolvedOwnerSession)
					: undefined
			}
		/>
	);
}

function LiveElapsed({ startedAt }: { startedAt: string }) {
	const [now, setNow] = useState(() => Date.now());
	useEffect(() => {
		const id = setInterval(() => setNow(Date.now()), 500);
		return () => clearInterval(id);
	}, []);
	const startMs = Date.parse(startedAt);
	const elapsed = Number.isFinite(startMs) ? Math.max(0, now - startMs) : 0;
	return (
		<span className="inline-flex items-center gap-1 text-[11px] tabular-nums text-muted-foreground">
			{formatDurationMs(elapsed)}
		</span>
	);
}

function AgentIcon({ agentId, size = 34, className }: { agentId?: string; size?: number; className?: string }) {
	if (!agentId || agentId === "manager") return <ManagerAvatar size={size} className={className} />;
	return <WorkerAvatar name={agentId} size={size} className={className} />;
}

/**
 * 仅渲染需要用户当场决策的 HITL 审批卡；
 * 委派调用已收进上方「已完成 / Pudding努力中」过程折叠区，与普通工具一致，不再平铺在正文下方。
 */
function ExecutionProjectionStrip({
	roomId,
	projections,
}: {
	roomId: string;
	projections: RoomExecutionProjection[];
}) {
	const interactions = projections.filter((proj) => proj.kind === "interaction" && Boolean(proj.interaction));
	if (!interactions.length) return null;
	return (
		<div className="mt-2 space-y-2">
			{interactions.map((proj) => (
				<InteractionCard
					key={proj.projectionId}
					interactionId={proj.interaction!.id}
					worker={proj.workerId ?? "worker"}
					requests={proj.interaction!.requests}
					revision={proj.interaction!.revision}
					kind={proj.interaction!.kind}
					windowId={roomId}
					source={proj.interaction!.source}
					statusHint={proj.interaction!.status}
					compact
				/>
			))}
		</div>
	);
}

export interface RoomReplySlot {
	key: string;
	agentId: string;
	agentLabel: string;
	event?: RoomEventView;
	turn?: RoomPublicTurn;
	stream?: RoomParticipantStream;
	projections: RoomExecutionProjection[];
}

function CopyActionButton({ content }: { content: string }) {
	const [copied, setCopied] = useState(false);
	return (
		<button
			type="button"
			className="home-message-action"
			title={copied ? "已复制" : "复制正文"}
			aria-label={copied ? "已复制" : "复制正文"}
			onClick={() => {
				void writeTextToClipboard(content).then((ok) => {
					if (!ok) { toast.error("复制失败"); return; }
					setCopied(true);
					setTimeout(() => setCopied(false), 1500);
				});
			}}
		>
			{copied ? <CheckIcon /> : <CopyIcon />}
		</button>
	);
}

/** 单 @ / 默认 Manager 原生消息卡（1:1 复刻单聊 AssistantGroup + RunProcessSection 样式）。 */
export function RoomSingleReplyCard({
	roomId,
	roomSessionId,
	slot,
	labels,
	onOpenDelegation,
	onFollowUpTarget,
	onCloseUnknown,
}: {
	roomId: string;
	roomSessionId: string;
	slot: RoomReplySlot;
	labels: Map<string, string>;
	onOpenProcess?: (turnId: string, agentLabel: string) => void;
	onOpenDelegation: (delegationId: string, ownerSessionId?: string) => void;
	onFollowUpTarget: (agentId: string) => void;
	onStopTurn?: (turnId: string) => void;
	onCloseUnknown: (turnId: string) => void;
}) {
	const { event, turn, stream, agentId, agentLabel, projections } = slot;
	const isLive = !event && Boolean(turn || stream);
	const isUnknownOrReconciling = Boolean(turn && (turn.status === "unknown" || turn.status === "reconciling"));
	const isTerminal = event?.kind === "terminal";
	const processTurnId = event?.turnMeta?.participantTurnId ?? event?.sourceParticipantTurnId ?? turn?.id;
	const delegationId = event?.turnMeta?.processRef?.kind === "delegation_timeline"
		? event.turnMeta.processRef.delegationId
		: undefined;
	const toolSummary = event?.turnMeta?.toolSummary ?? stream?.toolSummary ?? turn?.toolSummary;
	const recordedMs = event?.turnMeta?.durationMs ?? turn?.durationMs;
	const startedAtMs = toEpochMs(stream?.startedAt ?? turn?.createdAt ?? event?.createdAt);
	const timeText = formatClockTime(event?.createdAt ?? stream?.startedAt ?? turn?.createdAt);
	const interactionProjections = projections.filter((p) => p.kind === "interaction" && Boolean(p.interaction));
	const delegationProjections = projections.filter((p) => p.kind === "delegation" && Boolean(p.delegationId));
	const hasProcessHint = Boolean(processTurnId) || Boolean(delegationId) || delegationProjections.length > 0 || Boolean(toolSummary && toolSummary.totalCalls > 0);
	const hasFollowing = isLive
		? Boolean(stream?.text?.trim()) || isUnknownOrReconciling || interactionProjections.length > 0
		: Boolean(event?.content) || interactionProjections.length > 0;
	const livePhaseText = turn?.status === "unknown"
		? "执行结果未知，请确认无运行后解除"
		: turn?.status === "reconciling"
			? "正在核对远端执行状态，请稍候或确认无运行后解除"
			: "";

	return (
		<div className="home-assistant-message">
			<AgentIcon agentId={agentId} size={34} className="home-manager-avatar" />
			<div className="home-assistant-body">
				<div className="home-message-meta">
					<strong>{agentLabel}</strong>
					{timeText ? <span>{timeText}</span> : null}
					{isLive && turn && isUnknownOrReconciling ? (
						<Button size="sm" variant="outline" className="ml-auto h-6 px-2 text-[11px]" onClick={() => onCloseUnknown(turn.id)}>
							确认无运行
						</Button>
					) : null}
				</div>

				<div className="flex w-full flex-col gap-3">
					{!isUnknownOrReconciling && (isLive || isTerminal || hasProcessHint || recordedMs !== undefined) ? (
						<RoomInlineTurnProcess
							roomId={roomId}
							roomSessionId={roomSessionId}
							turnId={processTurnId}
							agentSessionId={turn?.agentSessionId}
							running={isLive}
							failed={isTerminal}
							hasFollowing={hasFollowing}
							startedAtMs={startedAtMs}
							recordedMs={recordedMs}
							delegationId={delegationId}
							delegationProjections={delegationProjections}
							labels={labels}
							hasProcessHint={hasProcessHint}
							onOpenDelegation={onOpenDelegation}
						/>
					) : null}

					{isLive ? (
						isUnknownOrReconciling ? (
							<div className="flex items-center gap-2 rounded-xl border border-amber-500/40 bg-amber-500/10 px-3.5 py-2.5 text-xs text-amber-800 dark:text-amber-300">
								<CircleAlertIcon className="size-3.5 shrink-0" />
								<span>{livePhaseText}</span>
							</div>
						) : stream?.text?.trim() ? (
							<div className="home-assistant-segment flex w-full flex-col gap-2">
								<ChatRichResponse
									roomId={roomId}
									sessionId={turn?.agentSessionId}
									content={stream.text}
									showFileChips={false}
								/>
							</div>
						) : null
					) : isTerminal ? (
						<div className="flex items-center gap-2 rounded-lg border border-amber-500/30 bg-amber-500/5 px-3 py-2 text-xs text-muted-foreground">
							<CircleAlertIcon className="size-3.5 shrink-0 text-amber-600" />
							<span className="break-words">{event?.content}</span>
						</div>
					) : (
						<div className="home-assistant-segment flex w-full flex-col gap-2">
							<ChatRichResponse
								roomId={roomId}
								sessionId={turn?.agentSessionId}
								content={event?.content ?? ""}
								extraFileRefs={event?.artifactRefs}
							/>
						</div>
					)}

					<ExecutionProjectionStrip
						roomId={roomId}
						projections={interactionProjections}
					/>

					{!isLive && event ? (
						<div className="home-message-actions" role="group" aria-label={`${agentLabel} 回复操作`}>
							<CopyActionButton content={event.content} />
							{agentId && agentId !== "system" ? (
								<button
									type="button"
									className="home-message-action"
									title={`继续追问 @${agentLabel}`}
									aria-label={`继续追问 @${agentLabel}`}
									onClick={() => onFollowUpTarget(agentId)}
								>
									<ChevronRightIcon />
								</button>
							) : null}
							{delegationId ? (
								<button
									type="button"
									className="home-message-action"
									title="查看外部执行过程"
									aria-label="查看外部执行过程"
									onClick={() => onOpenDelegation(delegationId, turn?.agentSessionId)}
								>
									<ListTreeIcon />
								</button>
							) : null}
						</div>
					) : null}
				</div>
			</div>
		</div>
	);
}

/**
 * 多 @ 并行回复组（防推挤等高卡 + 查看明细弹窗内复用单聊同款内联执行过程）。
 */
export function RoomMultiReplyGroup({
	roomId,
	roomSessionId,
	slots,
	labels,
	onOpenDelegation,
	onFollowUpTarget,
	onStopTurn,
	onCloseUnknown,
}: {
	roomId: string;
	roomSessionId: string;
	slots: RoomReplySlot[];
	labels: Map<string, string>;
	onOpenProcess?: (turnId: string, agentLabel: string) => void;
	onOpenDelegation: (delegationId: string, ownerSessionId?: string) => void;
	onFollowUpTarget: (agentId: string) => void;
	onStopTurn: (turnId: string) => void;
	onCloseUnknown: (turnId: string) => void;
}) {
	const [detailTarget, setDetailTarget] = useState<{ turnId?: string; eventId?: string; key: string } | null>(null);
	const detailSlot = detailTarget
		? slots.find((item) =>
			(detailTarget.turnId && (
				item.turn?.id === detailTarget.turnId
				|| item.event?.sourceParticipantTurnId === detailTarget.turnId
				|| item.event?.turnMeta?.participantTurnId === detailTarget.turnId
			))
			|| (detailTarget.eventId && item.event?.id === detailTarget.eventId)
			|| item.key === detailTarget.key
		) ?? null
		: null;

	const count = slots.length;
	const containerClass = count <= 2
		? "grid grid-cols-1 gap-3 md:grid-cols-2"
		: count === 3
			? "grid grid-cols-1 gap-3 md:grid-cols-3"
			: "flex flex-col gap-3 md:flex-row md:overflow-x-auto md:pb-2";

	return (
		<>
			<div className="ml-2 w-full min-w-0 border-l-2 border-border/60 pl-3">
				<div className={containerClass}>
					{slots.map((slot) => {
						const { event, turn, stream, agentId, agentLabel, projections } = slot;
						const isLive = !event && Boolean(turn || stream);
						const isUnknownOrReconciling = Boolean(turn && (turn.status === "unknown" || turn.status === "reconciling"));
						const isTerminal = event?.kind === "terminal";
						const toolSummary = event?.turnMeta?.toolSummary ?? stream?.toolSummary ?? turn?.toolSummary;
						const toolText = formatToolSummaryText(toolSummary);
						const durationText = formatDurationMs(event?.turnMeta?.durationMs ?? turn?.durationMs);
						const hasPendingInteraction = projections.some((p) => p.kind === "interaction" && p.status === "pending");
						const livePhaseText = turn?.status === "unknown"
							? "状态未知，请确认无运行后解除"
							: turn?.status === "reconciling"
								? "核对状态中…"
								: stream?.phase === "tool" && stream.activeTool
									? `工具：${stream.activeTool}`
									: stream?.phase === "waiting_input" || turn?.status === "waiting_input"
										? "等待审批…"
										: "Pudding努力中…";

						return (
							<div
								key={slot.key}
								className={`flex h-[228px] flex-col rounded-xl border border-border/80 bg-card/80 p-3 shadow-xs ${count > 3 ? "md:w-[340px] md:shrink-0" : "min-w-0"}`}
							>
								<div className="mb-2 flex items-center gap-2 border-b border-border/50 pb-2">
									<AgentIcon agentId={agentId} size={22} />
									<span className="truncate text-xs font-semibold">{agentLabel}</span>
									{isLive && !isUnknownOrReconciling && (stream?.startedAt || turn?.createdAt) ? (
										<LiveElapsed startedAt={stream?.startedAt ?? turn!.createdAt} />
									) : durationText ? (
										<span className="text-[11px] tabular-nums text-muted-foreground">{durationText}</span>
									) : null}
									<div className="ml-auto flex items-center gap-1">
										{hasPendingInteraction ? <Badge variant="destructive" className="h-4 px-1.5 text-[10px]">待审批</Badge> : null}
										{isLive && turn && !isUnknownOrReconciling ? (
											<Button size="sm" variant="ghost" className="h-6 px-1.5 text-[11px]" onClick={() => onStopTurn(turn.id)}>
												<SquareIcon className="size-3" />
											</Button>
										) : null}
										{isLive && turn && isUnknownOrReconciling ? (
											<Button size="sm" variant="outline" className="h-6 px-1.5 text-[10px]" onClick={() => onCloseUnknown(turn.id)}>
												解除
											</Button>
										) : null}
									</div>
								</div>

								<div className="relative min-h-0 flex-1 overflow-hidden">
									{isLive ? (
										isUnknownOrReconciling ? (
											<div className="flex h-full items-center justify-center gap-1.5 px-2 text-center text-xs text-amber-700 dark:text-amber-400">
												<CircleAlertIcon className="size-3.5 shrink-0" />
												<span>{livePhaseText}</span>
											</div>
										) : stream?.text?.trim() ? (
											<div className="prose prose-sm dark:prose-invert max-w-none text-xs leading-relaxed">
												<ChatRichResponse roomId={roomId} sessionId={turn?.agentSessionId} content={stream.text} className="" showFileChips={false} />
											</div>
										) : (
											<div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
												<Loader size={13} /><span>{livePhaseText}</span>
											</div>
										)
									) : isTerminal ? (
										<div className="flex items-start gap-1.5 text-xs text-amber-700 dark:text-amber-400">
											<CircleAlertIcon className="mt-0.5 size-3.5 shrink-0" />
											<span className="break-words">{event?.content}</span>
										</div>
									) : (
										<div className="prose prose-sm dark:prose-invert max-w-none text-xs leading-relaxed">
											<ChatRichResponse roomId={roomId} sessionId={turn?.agentSessionId} content={event?.content ?? ""} className="" showFileChips={false} />
										</div>
									)}
									<div className="pointer-events-none absolute inset-x-0 bottom-0 h-10 bg-gradient-to-t from-card via-card/85 to-transparent" />
								</div>

								<div className="mt-2 flex items-center justify-between gap-2 border-t border-border/50 pt-1.5 text-[11px] text-muted-foreground">
									<span className="truncate">{toolText || (isLive ? livePhaseText : (isTerminal ? "已结束（无终稿）" : "已完成"))}</span>
									<Button
										size="sm"
										variant="ghost"
										className="h-6 shrink-0 gap-1 px-2 text-[11px]"
										onClick={() => setDetailTarget({
											turnId: slot.turn?.id ?? slot.event?.sourceParticipantTurnId ?? slot.event?.turnMeta?.participantTurnId,
											eventId: slot.event?.id,
											key: slot.key,
										})}
									>
										<ExpandIcon className="size-3" />查看明细
									</Button>
								</div>
							</div>
						);
					})}
				</div>
			</div>

			<Dialog open={detailSlot !== null} onOpenChange={(next) => { if (!next) setDetailTarget(null); }}>
				<DialogContent className="flex max-h-[85vh] max-w-3xl flex-col overflow-hidden">
					{detailSlot ? (() => {
						const isDetailLive = !detailSlot.event && Boolean(detailSlot.turn || detailSlot.stream);
						const isDetailUnknown = !detailSlot.event && Boolean(detailSlot.turn && (detailSlot.turn.status === "unknown" || detailSlot.turn.status === "reconciling"));
						const isDetailTerminal = detailSlot.event?.kind === "terminal";
						const processTurnId = detailSlot.event?.turnMeta?.participantTurnId
							?? detailSlot.event?.sourceParticipantTurnId
							?? detailSlot.turn?.id;
						const delegationId = detailSlot.event?.turnMeta?.processRef?.kind === "delegation_timeline"
							? detailSlot.event.turnMeta.processRef.delegationId
							: undefined;
						const recordedMs = detailSlot.event?.turnMeta?.durationMs ?? detailSlot.turn?.durationMs;
						const startedAtMs = toEpochMs(detailSlot.stream?.startedAt ?? detailSlot.turn?.createdAt ?? detailSlot.event?.createdAt);
						const fullContent = detailSlot.event?.content ?? (isDetailUnknown ? "" : (detailSlot.stream?.text ?? ""));
						return (
							<>
								<DialogHeader>
									<DialogTitle className="flex items-center gap-2 text-base">
										<AgentIcon agentId={detailSlot.agentId} size={22} />
										<span>{detailSlot.agentLabel} · 本轮完整明细</span>
									</DialogTitle>
									<DialogDescription className="text-xs">
										展开上方过程栏可查看本轮思考与工具调用，下方为公开发言正文与产物。
									</DialogDescription>
								</DialogHeader>
								<div className="min-h-0 flex-1 space-y-3 overflow-y-auto pr-1">
									{!isDetailUnknown ? (
										<RoomInlineTurnProcess
											roomId={roomId}
											roomSessionId={roomSessionId}
											turnId={processTurnId}
											agentSessionId={detailSlot.turn?.agentSessionId}
											running={isDetailLive}
											failed={isDetailTerminal}
											hasFollowing={Boolean(fullContent)}
											startedAtMs={startedAtMs}
											recordedMs={recordedMs}
											delegationId={delegationId}
											delegationProjections={detailSlot.projections.filter((p) => p.kind === "delegation" && Boolean(p.delegationId))}
											labels={labels}
											hasProcessHint={Boolean(processTurnId || delegationId)}
											onOpenDelegation={(did, ownerSid) => { setDetailTarget(null); onOpenDelegation(did, ownerSid); }}
										/>
									) : null}
									{isDetailUnknown ? (
										<div className="flex items-center gap-2 rounded-lg border border-amber-500/40 bg-amber-500/10 px-3 py-2 text-xs text-amber-800 dark:text-amber-300">
											<CircleAlertIcon className="size-4 shrink-0" />
											<span>本轮远端状态未知或正在核对，确认无运行后可在卡片顶部解除。</span>
										</div>
									) : (
										<div className="home-assistant-segment flex w-full flex-col gap-2">
											<ChatRichResponse
												roomId={roomId}
												sessionId={detailSlot.turn?.agentSessionId}
												content={fullContent || "（暂无正文）"}
												extraFileRefs={detailSlot.event?.artifactRefs}
												showFileChips={!isDetailLive}
											/>
										</div>
									)}
									<ExecutionProjectionStrip
										roomId={roomId}
										projections={detailSlot.projections}
									/>
								</div>
								<div className="flex flex-wrap items-center justify-between gap-2 border-t border-border/60 pt-2">
									<div className="flex items-center gap-1.5">
										<CopyActionButton content={fullContent} />
										{detailSlot.agentId && detailSlot.agentId !== "system" ? (
											<Button size="sm" variant="outline" onClick={() => { onFollowUpTarget(detailSlot.agentId); setDetailTarget(null); }}>
												继续追问 @{detailSlot.agentLabel}
											</Button>
										) : null}
									</div>
									<Button size="sm" variant="ghost" onClick={() => setDetailTarget(null)}>关闭</Button>
								</div>
							</>
						);
					})() : null}
				</DialogContent>
			</Dialog>
		</>
	);
}
