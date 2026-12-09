"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { StickToBottomContext } from "use-stick-to-bottom";
import { ChevronDownIcon, EllipsisIcon, GitBranchIcon, LayersIcon, Share2Icon, SquareIcon, TargetIcon } from "lucide-react";
import { toast } from "sonner";
import { Message as AiMessage, MessageContent } from "@/components/ai-elements/message";
import { Conversation, ConversationContent } from "@/components/ai-elements/conversation";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Textarea } from "@/components/ui/textarea";
import { Input } from "@/components/ui/input";
import { TextInputDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuSeparator, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { activateRoomSessionAndRefresh, createRoomSessionAndRefresh, deleteRoomSessionAndRefresh, useSessionRenameDialog } from "@/hooks/useRoomSessionActions";
import {
	abandonGoal,
	abortRoomTurn,
	cancelQueuedRoomInput,
	createRoomGoal,
	resumeGoal,
	supersedeGoal,
	closeUnknownRoomTurn,
	fetchRoomGoal,
	fetchRoomSummary,
	fetchRoomTimeline,
	forkRoomSession,
	getRoom,
	markRoomSessionRead,
	roomTimelineWsUrl,
	sendRoomMessage,
	setActiveRoomSession,
	steerRoomTurn,
	type MessageAttachmentInput,
} from "@/lib/api";
import { homePortalContainer } from "@/lib/home-portal";
import type {
	QueuedNativeInput,
	RoomEventView,
	RoomExecutionProjection,
	RoomParticipantStream,
	RoomPublicTurn,
	RoomSession,
	RoomSummary,
	RoomTimelineSnapshot,
} from "@/lib/types";
import { agentDisplayName } from "@/lib/types";
import { Composer, type ComposerGroupMentions } from "./composer";
import { QueuedInputList } from "./queued-input-list";
import { RoomMultiReplyGroup, RoomSingleReplyCard, type RoomReplySlot } from "./room-reply-cards";
import { RoomTurnProcessDialog } from "./room-turn-process-dialog";
import { SessionMenu } from "./session-menu";
import { WorkerProcessDrawer } from "./worker-process-dialog";
import { MemberStack } from "./worker-avatar";

const ACTIVE_TURN_STATES = new Set(["admitted", "running", "waiting_input", "reconciling", "unknown"]);
const MAX_MENTIONS = 8;

function mergeEvents(previous: RoomEventView[], next: RoomEventView[]): RoomEventView[] {
	if (!previous.length) return next;
	const byId = new Map(previous.map((event) => [event.id, event]));
	for (const event of next) byId.set(event.id, event);
	return [...byId.values()].sort((a, b) => a.seq - b.seq);
}

function eventTurnId(event: RoomEventView): string | undefined {
	return event.sourceParticipantTurnId ?? event.turnMeta?.participantTurnId;
}

function settledTurnIdSet(events: RoomEventView[]): Set<string> {
	const ids = new Set<string>();
	for (const event of events) {
		const id = eventTurnId(event);
		if (id) ids.add(id);
	}
	return ids;
}

function streamUpdatedMs(stream: RoomParticipantStream): number {
	const parsed = Date.parse(stream.updatedAt);
	return Number.isFinite(parsed) ? parsed : 0;
}

function mergeLiveStreams(
	previous: Record<string, RoomParticipantStream>,
	incoming: RoomParticipantStream[] | undefined,
	activeTurnIds: Set<string>,
	settledTurnIds: Set<string>,
): Record<string, RoomParticipantStream> {
	const next: Record<string, RoomParticipantStream> = {};
	for (const [turnId, stream] of Object.entries(previous)) {
		if (!settledTurnIds.has(turnId) && activeTurnIds.has(turnId)) {
			next[turnId] = stream;
		}
	}
	for (const stream of incoming ?? []) {
		if (settledTurnIds.has(stream.turnId)) continue;
		const existing = next[stream.turnId];
		if (!existing || streamUpdatedMs(stream) >= streamUpdatedMs(existing)) {
			next[stream.turnId] = stream;
		}
	}
	return next;
}

/**
 * 群聊房间时间线（方案 §4.2–§4.6）：
 * - 三平面实时消费：落定 RoomEvent + 瞬时活流 participant_stream + 执行投影（委派卡/审批卡）；
 * - 单 @ / 默认 Manager 复用原生全宽卡片，多 @ 自动分栏限高 + 落定等高紧凑卡 + 查看明细弹窗；
 * - 过程抽屉双入口：delegationId 走 WorkerProcessDrawer，Pi 原生 @worker 走 RoomTurnProcessDialog；
 * - 复用原生 Composer 输入框，叠加结构化 `@` 自动补全（IME/光标安全）与跨成员并发发送。
 */
export function RoomChatPane({
	room,
	requestedSessionId,
	onRoomUpdated,
	onSessionActivated,
	onInvalidRequestedSession,
}: {
	room: RoomSummary;
	requestedSessionId?: string | null;
	onRoomUpdated?: (room: RoomSummary) => void;
	onSessionActivated?: (room: RoomSummary) => void;
	onInvalidRequestedSession?: (roomId: string, sessionId: string) => void;
}) {
	const roomSessions = useMemo(() => room.roomSessions ?? [], [room.roomSessions]);
	const resolveSessionId = useCallback(() => {
		const ids = roomSessions.map((item) => item.roomSessionId);
		if (requestedSessionId && ids.includes(requestedSessionId)) return requestedSessionId;
		if (requestedSessionId) {
			const byManager = roomSessions.find((item) => item.managerParticipantSessionId === requestedSessionId);
			if (byManager) return byManager.roomSessionId;
		}
		if (room.activeRoomSessionId && ids.includes(room.activeRoomSessionId)) return room.activeRoomSessionId;
		return ids[0] ?? "";
	}, [requestedSessionId, room.activeRoomSessionId, roomSessions]);

	const [roomSessionId, setRoomSessionId] = useState(resolveSessionId);
	const [timeline, setTimeline] = useState<RoomTimelineSnapshot | null>(null);
	const [liveStreams, setLiveStreams] = useState<Record<string, RoomParticipantStream>>({});
	const [goal, setGoal] = useState<{ goal: string; completionBoundary: string; status: string; goalId: string; revision: number; executionStatus?: string; managerParticipantSessionId: string } | null>(null);
	const [error, setError] = useState<string | null>(null);
	const loading = timeline === null && error === null;
	const [sending, setSending] = useState(false);
	const [forking, setForking] = useState(false);
	const [goalOpen, setGoalOpen] = useState(false);
	const [goalDraft, setGoalDraft] = useState("");
	const [boundaryDraft, setBoundaryDraft] = useState("");
	const [creatingGoal, setCreatingGoal] = useState(false);
	const [replacingGoal, setReplacingGoal] = useState(false);
	const [targetAgentIds, setTargetAgentIds] = useState<string[]>([]);
	const [processTurn, setProcessTurn] = useState<{ turnId: string; agentLabel: string } | null>(null);
	const [openDelegation, setOpenDelegation] = useState<{ delegationId: string; ownerSessionId?: string } | null>(null);
	const sessionRename = useSessionRenameDialog(room.id, useCallback(async () => {
		onRoomUpdated?.(await getRoom(room.id));
	}, [onRoomUpdated, room.id]));
	const [pendingQueue, setPendingQueue] = useState<Array<{ key: string; content: string; mentions: string[]; attachments?: MessageAttachmentInput[] }>>([]);
	const [queuedBusyKey, setQueuedBusyKey] = useState<string | null>(null);
	const [composerDraft, setComposerDraft] = useState<{ id: number; content: string }>();

	const conversationContextRef = useRef<StickToBottomContext | null>(null);
	const bottomRef = useRef<HTMLDivElement | null>(null);
	const loadGeneration = useRef(0);
	const switchGeneration = useRef(0);
	const forkKeyRef = useRef<string | null>(null);
	const drainingQueueRef = useRef(false);
	const composerDraftIdRef = useRef(0);
	const participantBySessionRef = useRef<Map<string, { agentId: string; role: "manager" | "worker"; nativePi: boolean }>>(new Map());

	const load = useCallback(async () => {
		const generation = ++loadGeneration.current;
		if (!roomSessionId) { setTimeline(null); return; }
		try {
			const [next, currentGoal] = await Promise.all([
				fetchRoomTimeline(room.id, roomSessionId),
				fetchRoomGoal(room.id, roomSessionId).catch(() => null),
			]);
			if (generation !== loadGeneration.current) return;
			let mergedEvents = next.events;
			let filteredActiveTurns = next.activeTurns ?? (next.activeTurn ? [next.activeTurn] : []);
			setTimeline((current) => {
				const sameSession = current && current.roomSessionId === next.roomSessionId;
				mergedEvents = sameSession ? mergeEvents(current.events, next.events) : next.events;
				const settled = settledTurnIdSet(mergedEvents);
				filteredActiveTurns = (next.activeTurns ?? (next.activeTurn ? [next.activeTurn] : []))
					.filter((turn) => !settled.has(turn.id));
				return {
					...next,
					events: mergedEvents,
					activeTurns: filteredActiveTurns,
					activeTurn: filteredActiveTurns[0],
					lastEventSeq: Math.max(sameSession ? current.lastEventSeq : 0, next.lastEventSeq, ...mergedEvents.map((e) => e.seq)),
				};
			});
			const settled = settledTurnIdSet(mergedEvents);
			const activeIds = new Set(filteredActiveTurns.map((t) => t.id));
			setLiveStreams((prev) => mergeLiveStreams(prev, next.liveStreams, activeIds, settled));
			setGoal(currentGoal);
			setError(null);
			void markRoomSessionRead(room.id, roomSessionId);
		} catch (caught) {
			if (generation !== loadGeneration.current) return;
			setError(caught instanceof Error ? caught.message : String(caught));
		}
	}, [room.id, roomSessionId]);

	useEffect(() => {
		const timer = setTimeout(() => { void load(); }, 0);
		return () => clearTimeout(timer);
	}, [load]);

	useEffect(() => {
		if (!roomSessionId) return;
		let disposed = false;
		let socket: WebSocket | undefined;
		let retry = 0;
		let reconnectTimer: ReturnType<typeof setTimeout> | undefined;
		const connect = () => {
			if (disposed) return;
			socket = new WebSocket(roomTimelineWsUrl(room.id, roomSessionId));
			socket.onmessage = (message) => {
				if (disposed) return;
				try {
					const payload = JSON.parse(message.data as string) as {
						type?: string;
						snapshot?: {
							events?: RoomEventView[];
							turns?: RoomPublicTurn[];
							activeTurn?: RoomPublicTurn;
							activeTurns?: RoomPublicTurn[];
							liveStreams?: RoomParticipantStream[];
							executionProjections?: RoomExecutionProjection[];
						};
						event?: RoomEventView;
						turn?: RoomPublicTurn;
						stream?: RoomParticipantStream;
						projections?: RoomExecutionProjection[];
						message?: string;
					};
					if (payload.type === "room_ready" && payload.snapshot) {
						const snap = payload.snapshot;
						let mergedEvents: RoomEventView[] = snap.events ?? [];
						let activeList: RoomPublicTurn[] = snap.activeTurns ?? (snap.activeTurn ? [snap.activeTurn] : []);
						setTimeline((current) => {
							if (!current) return current;
							mergedEvents = mergeEvents(current.events, snap.events ?? []);
							const settled = settledTurnIdSet(mergedEvents);
							activeList = (snap.activeTurns ?? (snap.activeTurn ? [snap.activeTurn] : []))
								.filter((turn) => !settled.has(turn.id));
							return {
								...current,
								events: mergedEvents,
								...(snap.turns ? { turns: snap.turns } : {}),
								activeTurn: activeList[0],
								activeTurns: activeList,
								...(snap.executionProjections ? { executionProjections: snap.executionProjections } : {}),
								lastEventSeq: Math.max(current.lastEventSeq, ...mergedEvents.map((event) => event.seq), 0),
							};
						});
						const settled = settledTurnIdSet(mergedEvents);
						const activeIds = new Set(activeList.map((t) => t.id));
						setLiveStreams((prev) => mergeLiveStreams(prev, snap.liveStreams, activeIds, settled));
						return;
					}
					if (payload.type === "participant_stream" && payload.stream) {
						const stream = payload.stream;
						setLiveStreams((prev) => {
							const existing = prev[stream.turnId];
							if (existing && streamUpdatedMs(stream) < streamUpdatedMs(existing)) return prev;
							return { ...prev, [stream.turnId]: stream };
						});
						if (stream.phase === "waiting_input") void load();
						return;
					}
					if (payload.type === "room_event" && payload.event) {
						const event = payload.event;
						const turnId = eventTurnId(event);
						setTimeline((current) => {
							if (!current) return current;
							const nextEvents = mergeEvents(current.events, [event]);
							const nextActives = turnId
								? (current.activeTurns ?? (current.activeTurn ? [current.activeTurn] : [])).filter((item) => item.id !== turnId)
								: (current.activeTurns ?? (current.activeTurn ? [current.activeTurn] : []));
							return {
								...current,
								events: nextEvents,
								activeTurns: nextActives,
								activeTurn: nextActives[0],
								lastEventSeq: Math.max(current.lastEventSeq, event.seq),
							};
						});
						if (turnId) {
							setLiveStreams((prev) => {
								if (!(turnId in prev)) return prev;
								const copy = { ...prev };
								delete copy[turnId];
								return copy;
							});
						}
						if (event.kind !== "message" || event.actor.kind === "agent") void load();
						return;
					}
					if (payload.type === "participant_turn" && payload.turn) {
						const turn = payload.turn;
						const active = ACTIVE_TURN_STATES.has(turn.status);
						setTimeline((current) => {
							if (!current) return current;
							const settled = settledTurnIdSet(current.events);
							const nextTurns = [...current.turns.filter((item) => item.id !== turn.id), turn];
							const nextActives = nextTurns.filter((item) => ACTIVE_TURN_STATES.has(item.status) && !settled.has(item.id));
							return {
								...current,
								turns: nextTurns,
								activeTurns: nextActives,
								activeTurn: nextActives[0],
							};
						});
						if (!active) {
							setLiveStreams((prev) => {
								if (!(turn.id in prev)) return prev;
								const copy = { ...prev };
								delete copy[turn.id];
								return copy;
							});
							void load();
						} else if (
							turn.status === "waiting_input"
							|| turn.status === "reconciling"
							|| turn.status === "unknown"
							|| !participantBySessionRef.current.has(turn.agentSessionId)
						) {
							void load();
						}
						return;
					}
					if (payload.type === "execution_projection" && payload.projections) {
						setTimeline((current) => current ? { ...current, executionProjections: payload.projections } : current);
						return;
					}
					if (payload.type === "error" && payload.message) setError(payload.message);
				} catch { /* ignore malformed frame */ }
			};
			socket.onopen = () => {
				if (disposed) return;
				retry = 0;
				void load();
			};
			socket.onerror = () => {
				if (disposed) return;
				setError("房间实时连接失败");
			};
			socket.onclose = (event) => {
				if (disposed) return;
				if (event.code === 4404 || event.code === 1008) {
					setError("房间会话不可用或已删除");
					return;
				}
				reconnectTimer = setTimeout(connect, Math.min(1000 * 2 ** retry, 10_000));
				retry += 1;
			};
		};
		connect();
		return () => {
			disposed = true;
			if (reconnectTimer) clearTimeout(reconnectTimer);
			socket?.close();
		};
	}, [load, room.id, roomSessionId]);

	const activeTurns = useMemo(() => {
		if (timeline?.activeTurns) return timeline.activeTurns;
		return timeline?.activeTurn ? [timeline.activeTurn] : [];
	}, [timeline?.activeTurn, timeline?.activeTurns]);

	// 有活跃回合时定期刷新快照，确保 Manager 委派卡、HITL 审批卡与排队输入保持同步
	const hasActiveTurns = activeTurns.length > 0;
	useEffect(() => {
		if (!hasActiveTurns || !roomSessionId) return;
		const id = setInterval(() => { void load(); }, 2500);
		return () => clearInterval(id);
	}, [hasActiveTurns, load, roomSessionId]);

	const participantBySession = useMemo(() => {
		const map = new Map<string, { agentId: string; role: "manager" | "worker"; nativePi: boolean }>();
		for (const item of timeline?.participants ?? []) {
			map.set(item.agentSessionId, { agentId: item.agentId, role: item.role, nativePi: item.nativePi });
		}
		return map;
	}, [timeline?.participants]);

	useEffect(() => {
		participantBySessionRef.current = participantBySession;
	}, [participantBySession]);

	const activeTurnByAgent = useMemo(() => {
		const map = new Map<string, RoomPublicTurn>();
		for (const turn of activeTurns) {
			const agentId = participantBySession.get(turn.agentSessionId)?.agentId ?? liveStreams[turn.id]?.agentId;
			if (agentId) map.set(agentId, turn);
		}
		return map;
	}, [activeTurns, liveStreams, participantBySession]);

	const enabledMembers = useMemo(
		() => room.members.filter((member) => member.enabled !== false),
		[room.members],
	);

	const labels = useMemo(() => {
		const map = new Map<string, string>();
		for (const member of room.members) map.set(member.name, agentDisplayName(member));
		map.set("manager", "Manager");
		return map;
	}, [room.members]);

	// 计算当前房间的忙碌态：
	// - 单条消息多 @ 允许并行执行；
	// - 只要房间内已有任一成员（Manager 或 Worker）正在执行中，新发消息统一进入吸附在输入框顶部的待发队列，
	//   待当前回合全部落盘终稿后再按顺序自动发出，保证上下文连续、取消零残留。
	const roomHasBusy = activeTurns.length > 0;
	const roomHasUnknown = activeTurns.some((turn) => ["unknown", "reconciling"].includes(turn.status));
	const recoveryRequired = Boolean(timeline?.capabilities.recoveryRequired);
	const canSend = Boolean(roomSessionId) && !recoveryRequired && !sending && !roomHasUnknown;

	useEffect(() => {
		bottomRef.current?.scrollIntoView({ block: "end" });
	}, [timeline?.events.length, activeTurns.length, pendingQueue.length]);

	const toggleTargetAgent = useCallback((agentId: string) => {
		setTargetAgentIds((current) => {
			if (agentId === "manager") {
				if (current.length === 0) return [];
				if (current.includes("manager")) {
					return current.filter((id) => id !== "manager");
				}
				if (current.length >= MAX_MENTIONS) {
					toast.info(`一次最多 @ ${MAX_MENTIONS} 个成员`);
					return current;
				}
				return ["manager", ...current];
			}
			if (current.includes(agentId)) {
				const next = current.filter((id) => id !== agentId);
				return next.length === 1 && next[0] === "manager" ? [] : next;
			}
			if (current.length >= MAX_MENTIONS) {
				toast.info(`一次最多 @ ${MAX_MENTIONS} 个成员`);
				return current;
			}
			return [...current, agentId];
		});
	}, []);

	const selectMentionCandidate = useCallback((agentId: string) => {
		setTargetAgentIds((current) => {
			if (agentId === "manager" && current.length === 0) {
				toast.info("提示：不加 @ 默认即由 Manager 应答");
				return [];
			}
			if (current.includes(agentId)) return current;
			if (current.length >= MAX_MENTIONS) {
				toast.info(`一次最多 @ ${MAX_MENTIONS} 个成员`);
				return current;
			}
			return [...current, agentId];
		});
	}, []);

	const scrollToLatest = useCallback(() => {
		const context = conversationContextRef.current;
		if (context) {
			void context.scrollToBottom({ animation: "smooth" });
			return;
		}
		bottomRef.current?.scrollIntoView({ behavior: "smooth", block: "end" });
	}, []);

	const handleSend = useCallback(async (text: string, uploadedAttachments?: MessageAttachmentInput[]) => {
		const content = text.trim();
		if ((!content && !(uploadedAttachments?.length)) || !roomSessionId || !canSend) return;
		if (roomHasBusy) {
			setPendingQueue((prev) => [
				...prev,
				{
					key: crypto.randomUUID(),
					content,
					mentions: [...targetAgentIds],
					...(uploadedAttachments?.length ? { attachments: uploadedAttachments } : {}),
				},
			]);
			setTargetAgentIds([]);
			scrollToLatest();
			return;
		}
		setSending(true);
		try {
			await sendRoomMessage(room.id, roomSessionId, {
				content,
				mentions: targetAgentIds,
				...(uploadedAttachments?.length ? { attachments: uploadedAttachments } : {}),
			}, crypto.randomUUID());
			setTargetAgentIds([]);
			scrollToLatest();
			void load();
		} catch (caught) {
			toast.error(caught instanceof Error ? caught.message : String(caught));
			throw caught;
		} finally {
			setSending(false);
		}
	}, [canSend, load, room.id, roomHasBusy, roomSessionId, scrollToLatest, targetAgentIds]);

	// 当当前房间所有活跃回合都已落盘终稿后，按 FIFO 顺序自动发出队首待发消息
	useEffect(() => {
		if (!pendingQueue.length || activeTurns.length > 0 || sending || drainingQueueRef.current || !roomSessionId || recoveryRequired) return;
		const ready = pendingQueue[0]!;
		drainingQueueRef.current = true;
		setQueuedBusyKey(ready.key);
		void sendRoomMessage(room.id, roomSessionId, {
			content: ready.content,
			mentions: ready.mentions,
			...(ready.attachments?.length ? { attachments: ready.attachments } : {}),
		}, ready.key)
			.then(() => {
				setPendingQueue((prev) => prev.filter((item) => item.key !== ready.key));
				void load();
			})
			.catch((caught: unknown) => {
				setPendingQueue((prev) => prev.filter((item) => item.key !== ready.key));
				toast.error(caught instanceof Error ? caught.message : String(caught));
			})
			.finally(() => {
				drainingQueueRef.current = false;
				setQueuedBusyKey((prev) => (prev === ready.key ? null : prev));
			});
	}, [activeTurns.length, load, pendingQueue, recoveryRequired, room.id, roomSessionId, sending]);

	const handleEditQueued = useCallback((key: string) => {
		const target = pendingQueue.find((item) => item.key === key);
		if (!target) return;
		setPendingQueue((prev) => prev.filter((item) => item.key !== key));
		setTargetAgentIds(target.mentions);
		composerDraftIdRef.current += 1;
		setComposerDraft({ id: composerDraftIdRef.current, content: target.content });
	}, [pendingQueue]);

	const handleQueuedAction = useCallback((key: string, action: "steer" | "cancel") => {
		const localItem = pendingQueue.find((item) => item.key === key);
		if (action === "cancel") {
			if (localItem) {
				setPendingQueue((prev) => prev.filter((item) => item.key !== key));
				return;
			}
			if (!roomSessionId) return;
			setQueuedBusyKey(key);
			void cancelQueuedRoomInput(room.id, roomSessionId, key)
				.then(() => void load())
				.catch((caught: unknown) => toast.error(caught instanceof Error ? caught.message : String(caught)))
				.finally(() => setQueuedBusyKey((prev) => (prev === key ? null : prev)));
			return;
		}
		if (!localItem || !roomSessionId) return;
		const targets = localItem.mentions.length ? localItem.mentions : ["manager"];
		const singleBusyTurn = targets.length === 1 ? activeTurnByAgent.get(targets[0]!) : undefined;
		const singleParticipant = singleBusyTurn ? participantBySession.get(singleBusyTurn.agentSessionId) : undefined;
		const allIdle = targets.every((id) => !activeTurnByAgent.has(id));
		if (singleBusyTurn && singleBusyTurn.status === "running" && singleParticipant?.nativePi !== false && !(localItem.attachments?.length)) {
			setQueuedBusyKey(key);
			void steerRoomTurn(room.id, roomSessionId, { content: localItem.content, turnId: singleBusyTurn.id })
				.then(() => {
					setPendingQueue((prev) => prev.filter((item) => item.key !== key));
					toast.success("已优先引导当前回合");
				})
				.catch((caught: unknown) => {
					const code = (caught as { code?: string } | null)?.code;
					if (code === "turn_not_running") {
						void load();
						return;
					}
					toast.error(caught instanceof Error ? caught.message : String(caught));
				})
				.finally(() => setQueuedBusyKey((prev) => (prev === key ? null : prev)));
			return;
		}
		if (allIdle) {
			setQueuedBusyKey(key);
			void sendRoomMessage(room.id, roomSessionId, {
				content: localItem.content,
				mentions: localItem.mentions,
				...(localItem.attachments?.length ? { attachments: localItem.attachments } : {}),
			}, localItem.key)
				.then(() => {
					setPendingQueue((prev) => prev.filter((item) => item.key !== key));
					void load();
				})
				.catch((caught: unknown) => toast.error(caught instanceof Error ? caught.message : String(caught)))
				.finally(() => setQueuedBusyKey((prev) => (prev === key ? null : prev)));
			return;
		}
		toast.info("当前目标暂不支持中途引导，将在本轮结束后自动发出");
	}, [activeTurnByAgent, load, participantBySession, pendingQueue, room.id, roomSessionId]);

	const handleStop = useCallback(async (turnId?: string) => {
		if (!roomSessionId) return;
		if (!turnId) setPendingQueue([]);
		try {
			await abortRoomTurn(room.id, roomSessionId, turnId);
			void load();
		} catch (caught) {
			toast.error(caught instanceof Error ? caught.message : String(caught));
		}
	}, [load, room.id, roomSessionId]);

	const handleCloseUnknown = useCallback(async (turnId: string) => {
		if (!roomSessionId) return;
		try {
			await closeUnknownRoomTurn(room.id, roomSessionId, turnId, "用户确认远端无活动 Run");
			void load();
		} catch (caught) {
			toast.error(caught instanceof Error ? caught.message : String(caught));
		}
	}, [load, room.id, roomSessionId]);

	const handleFork = useCallback(async () => {
		if (!roomSessionId) return;
		setForking(true);
		const operationKey = forkKeyRef.current ?? crypto.randomUUID();
		forkKeyRef.current = operationKey;
		try {
			const forked = await forkRoomSession(room.id, roomSessionId, { operationKey });
			forkKeyRef.current = null;
			await setActiveRoomSession(room.id, forked.roomSessionId);
			const updated = await getRoom(room.id);
			onRoomUpdated?.(updated);
			onSessionActivated?.(updated);
			loadGeneration.current += 1;
			setTimeline(null);
			setLiveStreams({});
			setPendingQueue([]);
			setGoal(null);
			setError(null);
			setProcessTurn(null);
			setOpenDelegation(null);
			setRoomSessionId(forked.roomSessionId);
		} catch (caught) {
			toast.error(caught instanceof Error ? caught.message : String(caught));
		} finally {
			setForking(false);
		}
	}, [onRoomUpdated, onSessionActivated, room.id, roomSessionId]);

	const resetRoomSessionView = useCallback((nextId: string) => {
		loadGeneration.current += 1;
		setTimeline(null);
		setLiveStreams({});
		setPendingQueue([]);
		setGoal(null);
		setError(null);
		setProcessTurn(null);
		setOpenDelegation(null);
		setRoomSessionId(nextId);
	}, []);

	const handleSessionChange = useCallback(async (nextRoomSessionId: string) => {
		if (!nextRoomSessionId || nextRoomSessionId === roomSessionId) return;
		const gen = ++switchGeneration.current;
		resetRoomSessionView(nextRoomSessionId);
		try {
			const updated = await activateRoomSessionAndRefresh(room.id, nextRoomSessionId);
			if (gen !== switchGeneration.current) return;
			onRoomUpdated?.(updated);
			onSessionActivated?.(updated);
		} catch (caught) {
			if (gen !== switchGeneration.current) return;
			toast.error(caught instanceof Error ? caught.message : String(caught));
		}
	}, [onRoomUpdated, onSessionActivated, resetRoomSessionView, room.id, roomSessionId]);

	const handleNewSession = useCallback(async () => {
		try {
			const { created, updated } = await createRoomSessionAndRefresh(room);
			onRoomUpdated?.(updated);
			onSessionActivated?.(updated);
			const nextId = created.roomSessionId ?? updated.activeRoomSessionId;
			if (nextId) resetRoomSessionView(nextId);
			toast.success(created.reused ? "已打开现有空白会话" : "已新建群聊会话");
		} catch (caught) {
			toast.error(caught instanceof Error ? caught.message : String(caught));
		}
	}, [onRoomUpdated, onSessionActivated, resetRoomSessionView, room]);

	const handleDeleteSessionFromMenu = useCallback(async (session: RoomSession) => {
		if (room.sessions.length <= 1) {
			toast.info("最后一个群聊会话不能单独删除，如需移除请在侧栏删除群聊");
			return;
		}
		try {
			const updated = await deleteRoomSessionAndRefresh(room.id, session.id);
			onRoomUpdated?.(updated);
			onSessionActivated?.(updated);
			if (session.id === roomSessionId && updated.activeRoomSessionId) {
				resetRoomSessionView(updated.activeRoomSessionId);
			}
			toast.success("会话已删除");
		} catch (caught) {
			toast.error(caught instanceof Error ? caught.message : String(caught));
		}
	}, [onRoomUpdated, onSessionActivated, resetRoomSessionView, room.id, room.sessions.length, roomSessionId]);

	const handleCopySummary = useCallback(() => {
		if (!roomSessionId) return;
		void fetchRoomSummary(room.id, roomSessionId)
			.then((summary) => navigator.clipboard.writeText(summary.text || "（暂无公开摘要）"))
			.then(() => toast.success("公共摘要已复制"))
			.catch((caught: unknown) => toast.error(caught instanceof Error ? caught.message : String(caught)));
	}, [room.id, roomSessionId]);

	const handleFollowUpTarget = useCallback((agentId: string) => {
		setTargetAgentIds(agentId === "manager" ? [] : [agentId]);
		requestAnimationFrame(() => {
			document.querySelector<HTMLTextAreaElement>(".home-composer-textarea")?.focus();
		});
	}, []);

	const activeSessionSummary = useMemo(
		() => room.sessions.find((item) => item.id === roomSessionId),
		[room.sessions, roomSessionId],
	);
	const managerSessionId = timeline?.managerParticipantSessionId
		?? roomSessions.find((item) => item.roomSessionId === roomSessionId)?.managerParticipantSessionId
		?? "";
	const groupMentions = useMemo<ComposerGroupMentions>(() => ({
		members: [
			{
				id: "manager",
				label: "Manager",
				hint: "默认应答人（也可与 Worker 一起 @ 并行）",
				busy: activeTurnByAgent.has("manager"),
			},
			...enabledMembers.map((member) => ({
				id: member.name,
				label: agentDisplayName(member),
				hint: member.description || member.name,
				busy: activeTurnByAgent.has(member.name),
			})),
		],
		selectedIds: targetAgentIds,
		onToggle: toggleTargetAgent,
		onSelect: selectMentionCandidate,
	}), [activeTurnByAgent, enabledMembers, selectMentionCandidate, targetAgentIds, toggleTargetAgent]);

	const queuedListItems = useMemo<QueuedNativeInput[]>(() => {
		const localItems: QueuedNativeInput[] = pendingQueue.map((item) => {
			const mentionPrefix = item.mentions.length
				? `${item.mentions.map((id) => `@${labels.get(id) ?? id}`).join(" ")} `
				: "";
			return {
				key: item.key,
				text: `${mentionPrefix}${item.content}`.trim(),
				delivery: "followUp",
				attachmentNames: (item.attachments ?? []).map((att) => att.filename),
				hasImages: (item.attachments ?? []).some((att) => Boolean(att.mediaType?.startsWith("image/"))),
			};
		});
		const serverItems: QueuedNativeInput[] = (timeline?.queuedInputs ?? [])
			.filter((item) => !pendingQueue.some((local) => local.key === item.operationId))
			.map((item) => ({
				key: item.operationId,
				text: `${item.delivery} · ${item.operationId.slice(0, 8)}`,
				delivery: "followUp",
				attachmentNames: [],
				hasImages: false,
			}));
		return [...localItems, ...serverItems];
	}, [labels, pendingQueue, timeline?.queuedInputs]);

	const handleCloseProcess = useCallback(() => setProcessTurn(null), []);
	const handleOpenProcess = useCallback((turnId: string, agentLabel: string) => {
		setProcessTurn({ turnId, agentLabel });
	}, []);
	const handleOpenDelegation = useCallback((delegationId: string, ownerSessionId?: string) => {
		setOpenDelegation({ delegationId, ownerSessionId });
	}, []);

	// 将时间线事件按「用户触发消息 + 关联回复/活卡/执行投影」归组，支撑单 @ 全宽与多 @ 分栏防推挤
	const timelineGroups = useMemo(() => {
		const events = timeline?.events ?? [];
		const turns = timeline?.turns ?? [];
		const projections = timeline?.executionProjections ?? [];
		const turnById = new Map(turns.map((turn) => [turn.id, turn]));

		const projectionsForTurn = (turnId?: string, sourceEventId?: string) =>
			projections.filter((proj) => {
				if (proj.kind === "goal") return false;
				if (turnId && proj.participantTurnId) return proj.participantTurnId === turnId;
				if (sourceEventId && proj.sourceRoomEventId && !proj.participantTurnId) return proj.sourceRoomEventId === sourceEventId;
				return false;
			});

		const repliesByTrigger = new Map<string, RoomEventView[]>();
		const topLevel: RoomEventView[] = [];
		const userEventIds = new Set(events.filter((e) => e.actor.kind === "user").map((e) => e.id));

		for (const event of events) {
			if (event.actor.kind !== "user" && event.replyToEventId && userEventIds.has(event.replyToEventId)) {
				const list = repliesByTrigger.get(event.replyToEventId) ?? [];
				list.push(event);
				repliesByTrigger.set(event.replyToEventId, list);
			} else {
				topLevel.push(event);
			}
		}

		const activeByTrigger = new Map<string, RoomPublicTurn[]>();
		for (const turn of activeTurns) {
			const list = activeByTrigger.get(turn.sourceRoomEventId) ?? [];
			list.push(turn);
			activeByTrigger.set(turn.sourceRoomEventId, list);
		}

		return topLevel.map((event) => {
			if (event.actor.kind !== "user") {
				const agentId = event.actor.kind === "agent" ? (event.actor.agentId ?? "manager") : "system";
				const turnId = eventTurnId(event);
				const slot: RoomReplySlot = {
					key: event.id,
					agentId,
					agentLabel: event.actor.kind === "system" ? "系统" : (labels.get(agentId) ?? agentId),
					event,
					turn: turnId ? turnById.get(turnId) : undefined,
					projections: projectionsForTurn(turnId, event.replyToEventId),
				};
				return { kind: "orphan" as const, event, slot };
			}

			const settled = repliesByTrigger.get(event.id) ?? [];
			const settledTurnIds = settledTurnIdSet(settled);
			const liveForTrigger = (activeByTrigger.get(event.id) ?? []).filter((turn) => !settledTurnIds.has(turn.id));

			const slots: RoomReplySlot[] = [
				...settled.map((reply) => {
					const agentId = reply.actor.kind === "agent" ? (reply.actor.agentId ?? "manager") : "system";
					const turnId = eventTurnId(reply);
					return {
						key: reply.id,
						agentId,
						agentLabel: reply.actor.kind === "system" ? "系统" : (labels.get(agentId) ?? agentId),
						event: reply,
						turn: turnId ? turnById.get(turnId) : undefined,
						projections: projectionsForTurn(turnId, event.id),
					};
				}),
				...liveForTrigger.map((turn) => {
					const stream = liveStreams[turn.id];
					const agentId = stream?.agentId ?? participantBySession.get(turn.agentSessionId)?.agentId ?? "manager";
					return {
						key: `live:${turn.id}`,
						agentId,
						agentLabel: labels.get(agentId) ?? agentId,
						turn,
						stream,
						projections: projectionsForTurn(turn.id, event.id),
					};
				}),
			];

			const isMulti = event.mentions.length > 1 || slots.length > 1;
			return { kind: "exchange" as const, userEvent: event, slots, isMulti };
		});
	}, [activeTurns, labels, liveStreams, participantBySession, timeline?.events, timeline?.executionProjections, timeline?.turns]);

	const requestedResolved = !requestedSessionId
		|| roomSessions.some((item) => item.roomSessionId === requestedSessionId || item.managerParticipantSessionId === requestedSessionId);
	if (requestedSessionId && !requestedResolved) {
		return <div className="flex flex-1 flex-col items-center justify-center gap-3 px-6 text-center text-sm text-muted-foreground">
			<p>指定的房间会话已不存在。</p>
			<Button size="sm" variant="outline" onClick={() => onInvalidRequestedSession?.(room.id, requestedSessionId)}>回到当前会话</Button>
		</div>;
	}

	if (!roomSessions.length) {
		return <div className="flex flex-1 items-center justify-center px-6 text-sm text-muted-foreground">此群聊还没有 RoomSession。</div>;
	}

	const activeRoomSessionName = roomSessions.find((item) => item.roomSessionId === roomSessionId)?.name?.trim();
	const sessionTitle = activeRoomSessionName && activeRoomSessionName !== "新对话" ? activeRoomSessionName : "";
	const hasStoppableActiveTurn = activeTurns.some((t) => !["unknown", "reconciling"].includes(t.status));
	const headerMembers = [{ name: "manager" }, ...room.members];

	return (
		<div className="home-chat-pane relative flex h-full min-w-0 flex-1">
			<div className="home-chat-primary flex min-w-0 flex-1 flex-col">
			<header className="home-chat-header">
				<div className="home-chat-identity">
					<MemberStack members={headerMembers} size={34} />
					<div className="min-w-0">
						<div className="home-chat-title-row">
							<div className="home-chat-title">{room.name || "群聊"}</div>
						</div>
						<div className="home-chat-subtitle">
							{`${1 + room.members.length} 位成员 · 群聊共享会话`}
						</div>
					</div>
				</div>
				<div className="home-chat-actions">
					<SessionMenu
						sessions={room.sessions}
						trigger={(
							<Button type="button" size="sm" variant="outline" className="home-context-pill">
								<LayersIcon className="size-3.5" />
								<span>{sessionTitle || "会话"}</span>
								<ChevronDownIcon className="size-3" />
							</Button>
						)}
						onSwitch={(sid) => void handleSessionChange(sid)}
						onNew={() => void handleNewSession()}
						onRename={sessionRename.openRename}
						onDelete={(session) => void handleDeleteSessionFromMenu(session)}
					/>
					<DropdownMenu>
						<DropdownMenuTrigger asChild>
							<Button type="button" size="icon" variant="ghost" className="home-chat-more" aria-label="更多操作" title="更多操作">
								<EllipsisIcon className="size-4" />
							</Button>
						</DropdownMenuTrigger>
						<DropdownMenuContent align="end" className="home-menu min-w-44" container={homePortalContainer()}>
							<DropdownMenuItem disabled={activeTurns.length > 0 || forking} onSelect={() => void handleFork()}>
								<GitBranchIcon />{forking ? "Fork 中…" : "Fork 当前会话"}
							</DropdownMenuItem>
							<DropdownMenuItem onSelect={handleCopySummary}>
								<Share2Icon />复制公共摘要
							</DropdownMenuItem>
							{goal ? (
								<DropdownMenuItem onSelect={() => setGoalOpen(true)}>
									<TargetIcon />查看当前 Goal…
								</DropdownMenuItem>
							) : null}
							{hasStoppableActiveTurn ? (
								<>
									<DropdownMenuSeparator />
									<DropdownMenuItem onSelect={() => void handleStop()}>
										<SquareIcon />停止全部运行中回合
									</DropdownMenuItem>
								</>
							) : null}
						</DropdownMenuContent>
					</DropdownMenu>
				</div>
			</header>

			{goal ? (
				<div className="flex flex-wrap items-center gap-2 border-b border-border/70 bg-muted/30 px-5 py-2 text-xs">
					<Badge variant="secondary" className="text-[11px]">Goal</Badge>
					<span className="font-medium">{goal.goal}</span>
					<span className="text-muted-foreground">验收：{goal.completionBoundary}</span>
					<span className="text-muted-foreground">· {goal.status}</span>
					<Button
						size="sm" variant="ghost" className="ml-auto h-6 px-2 text-xs"
						onClick={() => {
							if (!goal.managerParticipantSessionId) return;
							void abandonGoal(goal.managerParticipantSessionId, goal.goalId, goal.revision, "用户在房间放弃 Goal")
								.then(() => { toast.success("Goal 已放弃"); void load(); })
								.catch((caught: unknown) => toast.error(caught instanceof Error ? caught.message : String(caught)));
						}}
					>放弃 Goal</Button>
				</div>
			) : null}

			{recoveryRequired ? (
				<div className="border-b border-amber-500/30 bg-amber-500/10 px-5 py-2 text-xs text-amber-700">
					房间需要恢复：{timeline?.capabilities.recoveryReason ?? "请检查服务端日志"}
				</div>
			) : null}

			<div className="home-session-chat relative flex min-h-0 flex-1 flex-col">
			<Conversation contextRef={conversationContextRef} initial="instant" resize="instant">
				<ConversationContent className="home-message-column">
				{loading ? <p className="text-sm text-muted-foreground">正在加载房间时间线…</p> : null}
				{error ? <p className="text-sm text-destructive">{error}</p> : null}
					{timelineGroups.map((group) => {
						if (group.kind === "orphan") {
							return (
								<RoomSingleReplyCard
									key={group.event.id}
									roomId={room.id}
									roomSessionId={roomSessionId}
									slot={group.slot}
									labels={labels}
									onOpenProcess={handleOpenProcess}
									onOpenDelegation={handleOpenDelegation}
									onFollowUpTarget={handleFollowUpTarget}
									onStopTurn={(turnId) => void handleStop(turnId)}
									onCloseUnknown={(turnId) => void handleCloseUnknown(turnId)}
								/>
							);
						}
						const { userEvent, slots, isMulti } = group;
						return (
							<div key={userEvent.id} className="flex flex-col gap-5">
								<AiMessage from="user" className="home-user-message">
									<MessageContent>
										{userEvent.mentions.length > 0 ? (
											<div className="mb-1 flex flex-wrap gap-1">
												{userEvent.mentions.map((id) => (
													<Badge key={id} variant="secondary" className="h-5 px-1.5 text-[11px] font-medium">
														@{labels.get(id) ?? id}
													</Badge>
												))}
											</div>
										) : null}
										<p className="whitespace-pre-wrap break-words">{userEvent.content}</p>
										{userEvent.attachments?.length ? (
											<div className="mt-1.5 flex flex-wrap gap-1">
												{userEvent.attachments.map((item) => (
													<span key={item.path} className="rounded border border-border/70 bg-background/70 px-1.5 py-0.5 text-xs">{item.name}</span>
												))}
											</div>
										) : null}
									</MessageContent>
								</AiMessage>
								{slots.length > 0 ? (
									isMulti ? (
										<RoomMultiReplyGroup
											roomId={room.id}
											roomSessionId={roomSessionId}
											slots={slots}
											labels={labels}
											onOpenProcess={handleOpenProcess}
											onOpenDelegation={handleOpenDelegation}
											onFollowUpTarget={handleFollowUpTarget}
											onStopTurn={(turnId) => void handleStop(turnId)}
											onCloseUnknown={(turnId) => void handleCloseUnknown(turnId)}
										/>
									) : (
										<RoomSingleReplyCard
											roomId={room.id}
											roomSessionId={roomSessionId}
											slot={slots[0]!}
											labels={labels}
											onOpenProcess={handleOpenProcess}
											onOpenDelegation={handleOpenDelegation}
											onFollowUpTarget={handleFollowUpTarget}
											onStopTurn={(turnId) => void handleStop(turnId)}
											onCloseUnknown={(turnId) => void handleCloseUnknown(turnId)}
										/>
									)
								) : null}
							</div>
						);
					})}

					<div ref={bottomRef} />
				</ConversationContent>
			</Conversation>

			<Composer
				sessionId={managerSessionId}
				draftScope={JSON.stringify([room.workspace?.id ?? null, room.cwdSnapshot, room.id, roomSessionId])}
				disabled={!canSend}
				sending={sending}
				stopAvailable={activeTurns.some((t) => !["unknown", "reconciling"].includes(t.status))}
				busyHint={activeTurns.length > 1 ? `${activeTurns.length} 位成员并行中` : ""}
				hideSessionControls={!managerSessionId}
				hasGoal={Boolean(goal)}
				workspaceLabel={room.workspace?.name ?? "默认工作目录"}
				workspacePath={room.cwdSnapshot}
				workspaceAvailable={room.contextAvailable}
				sessionModel={activeSessionSummary?.model}
				sessionThinkingLevel={activeSessionSummary?.thinkingLevel}
				onModelChanged={() => { void getRoom(room.id).then((updated) => onRoomUpdated?.(updated)); }}
				onThinkingChanged={() => { void getRoom(room.id).then((updated) => onRoomUpdated?.(updated)); }}
				onSend={handleSend}
				onStop={() => handleStop()}
				onGoalCommand={(initial) => { setGoalDraft(initial); setGoalOpen(true); }}
				onOpenWorkspace={() => toast.info(`当前运行目录：${room.cwdSnapshot}`)}
				placeholder={roomHasBusy ? "继续输入，发送后自动排队…" : "发消息，输入 @ 选择成员，或 / 调用命令"}
				groupMentions={groupMentions}
				draft={composerDraft}
				queuedSlot={
					<QueuedInputList
						items={queuedListItems}
						canSteer={roomHasBusy && !roomHasUnknown}
						busyKey={queuedBusyKey}
						onAction={handleQueuedAction}
						onEdit={handleEditQueued}
					/>
				}
			/>
			</div>

			<RoomTurnProcessDialog
				open={processTurn !== null}
				roomId={room.id}
				roomSessionId={roomSessionId}
				turnId={processTurn?.turnId ?? null}
				agentLabel={processTurn?.agentLabel}
				onClose={handleCloseProcess}
				onOpenDelegation={handleOpenDelegation}
			/>

			{openDelegation ? (
				<WorkerProcessDrawer
					key={`${openDelegation.ownerSessionId ?? "room"}:${openDelegation.delegationId}`}
					roomId={room.id}
					managerSessionId={openDelegation.ownerSessionId ?? ""}
					requestedDelegationId={openDelegation.delegationId}
					requestedFullSession={false}
					showWorkerFilter={true}
					open={true}
					onOpenChange={(next) => { if (!next) setOpenDelegation(null); }}
				/>
			) : null}

			<Dialog open={goalOpen} onOpenChange={setGoalOpen}>
				<DialogContent>
					<DialogHeader><DialogTitle>{goal ? "当前 Goal" : "新建 Goal"}</DialogTitle><DialogDescription>Goal 归属当前 RoomSession 的 Manager Participant Session。</DialogDescription></DialogHeader>
					{goal ? <div className="space-y-1 text-sm"><p>{goal.goal}</p><p className="text-muted-foreground">验收：{goal.completionBoundary}</p><p className="text-muted-foreground">状态：{goal.status}</p><div className="mt-2 flex gap-2"><Button size="sm" variant="outline" onClick={() => setReplacingGoal(true)}>更换 Goal</Button>{goal.executionStatus === "interrupted" ? <Button size="sm" variant="outline" onClick={() => {
							void resumeGoal(goal.managerParticipantSessionId, goal.goalId, goal.revision)
								.then(() => { toast.success("Goal 已恢复"); return load(); })
								.catch((caught: unknown) => toast.error(caught instanceof Error ? caught.message : String(caught)));
						}}>恢复 Goal</Button> : null}</div></div> : null}
					{(!goal || replacingGoal) ? (
						<div className="space-y-3">
							<Input value={goalDraft} onChange={(event) => setGoalDraft(event.target.value)} placeholder="Goal（要达成什么）" />
							<Textarea value={boundaryDraft} onChange={(event) => setBoundaryDraft(event.target.value)} placeholder="验收边界（怎样算完成）" className="min-h-[72px]" />
						</div>
					) : null}
					<DialogFooter>
						<Button variant="outline" onClick={() => setGoalOpen(false)}>关闭</Button>
						{(!goal || replacingGoal) ? <Button disabled={creatingGoal || !goalDraft.trim() || !boundaryDraft.trim()} onClick={() => {
							if (!roomSessionId) return;
							setCreatingGoal(true);
							const action = goal && replacingGoal
								? supersedeGoal(goal.managerParticipantSessionId, {
									expectedGoalId: goal.goalId, expectedRevision: goal.revision, reason: "用户在房间更换 Goal",
									goal: goalDraft.trim(), completionBoundary: boundaryDraft.trim(),
								})
								: createRoomGoal(room.id, roomSessionId, { goal: goalDraft.trim(), completionBoundary: boundaryDraft.trim() }, crypto.randomUUID());
							void action
								.then(() => { toast.success(goal && replacingGoal ? "Goal 已更换" : "Goal 已创建"); setGoalOpen(false); setReplacingGoal(false); setGoalDraft(""); setBoundaryDraft(""); return load(); })
								.catch((caught: unknown) => toast.error(caught instanceof Error ? caught.message : String(caught)))
								.finally(() => setCreatingGoal(false));
						}}>{creatingGoal ? "提交中…" : goal && replacingGoal ? "更换" : "创建"}</Button> : null}
					</DialogFooter>
				</DialogContent>
			</Dialog>

			<TextInputDialog
				open={sessionRename.open}
				onOpenChange={(open) => { if (!open) sessionRename.closeRename(); }}
				title="重命名会话"
				value={sessionRename.value}
				onChange={sessionRename.setValue}
				placeholder="输入会话名称"
				maxLength={60}
				onSubmit={() => void sessionRename.submitRename()}
			/>
			</div>
		</div>
	);
}
