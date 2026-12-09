"use client";

import { useEffect, useRef, useState } from "react";
import { CheckCircle2Icon, CircleAlertIcon, ClockIcon, FilePenIcon, FileSearchIcon, FileTextIcon, SquareTerminalIcon, WrenchIcon } from "lucide-react";
import { Dialog, DialogContent, DialogDescription, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { Badge } from "@/components/ui/badge";
import { Button } from "@/components/ui/button";
import { Loader } from "@/components/ai-elements/loader";
import { MessageResponse } from "@/components/ai-elements/message";
import { streamdownPlugins } from "@/core/streamdown/plugins";
import { fetchRoomTurnProcess, type RoomTurnProcessResponse } from "@/lib/api";
import { ManagerAvatar, WorkerAvatar } from "./worker-avatar";

function formatMs(ms?: number): string {
	if (ms === undefined || !Number.isFinite(ms)) return "";
	if (ms < 1000) return `${ms}ms`;
	const sec = ms / 1000;
	if (sec < 60) return `${sec.toFixed(1)}s`;
	return `${Math.floor(sec / 60)}m ${Math.round(sec % 60)}s`;
}

function renderParts(content: unknown): Array<{ kind: "text" | "thinking" | "toolCall"; text?: string; name?: string; args?: string }> {
	if (typeof content === "string") return content.trim() ? [{ kind: "text", text: content }] : [];
	if (!Array.isArray(content)) return [];
	const parts: Array<{ kind: "text" | "thinking" | "toolCall"; text?: string; name?: string; args?: string }> = [];
	for (const item of content) {
		if (!item || typeof item !== "object") continue;
		const rec = item as Record<string, unknown>;
		if (rec.type === "text" && typeof rec.text === "string" && rec.text.trim()) {
			parts.push({ kind: "text", text: rec.text });
		} else if (rec.type === "thinking" && typeof rec.thinking === "string" && rec.thinking.trim()) {
			parts.push({ kind: "thinking", text: rec.thinking });
		} else if (rec.type === "toolCall") {
			const name = typeof rec.name === "string" ? rec.name : "tool";
			let args = "";
			try { args = JSON.stringify(rec.arguments ?? {}, null, 2); } catch { args = ""; }
			parts.push({ kind: "toolCall", name, args });
		}
	}
	return parts;
}

function toolIcon(name: string) {
	const lower = name.toLowerCase();
	if (lower === "bash" || lower.includes("shell")) return <SquareTerminalIcon className="size-3.5" />;
	if (lower === "read" || lower === "ls") return <FileTextIcon className="size-3.5" />;
	if (lower === "edit" || lower === "write") return <FilePenIcon className="size-3.5" />;
	if (lower === "grep" || lower === "find" || lower.includes("search")) return <FileSearchIcon className="size-3.5" />;
	return <WrenchIcon className="size-3.5" />;
}

/**
 * 群聊 Pi 原生回合的只读过程抽屉（方案 §4.6 过程抽屉双入口之 agent_session 入口）。
 * direct_chat 回合若包含 delegationId 则直接转交既有 WorkerProcessDialog。
 */
export function RoomTurnProcessDialog({
	open,
	roomId,
	roomSessionId,
	turnId,
	agentLabel,
	onClose,
	onOpenDelegation,
}: {
	open: boolean;
	roomId: string;
	roomSessionId: string;
	turnId: string | null;
	agentLabel?: string;
	onClose: () => void;
	onOpenDelegation?: (delegationId: string, ownerSessionId?: string) => void;
}) {
	const [data, setData] = useState<RoomTurnProcessResponse | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const onCloseRef = useRef(onClose);
	const onOpenDelegationRef = useRef(onOpenDelegation);
	useEffect(() => {
		onCloseRef.current = onClose;
		onOpenDelegationRef.current = onOpenDelegation;
	}, [onClose, onOpenDelegation]);

	useEffect(() => {
		if (!open || !turnId) return;
		let cancelled = false;
		setLoading(true);
		setError(null);
		setData(null);
		void fetchRoomTurnProcess(roomId, roomSessionId, turnId)
			.then((res) => {
				if (cancelled) return;
				if (res.kind === "delegation_timeline" && res.delegationId && onOpenDelegationRef.current) {
					onCloseRef.current();
					onOpenDelegationRef.current(res.delegationId, res.agentSessionId);
					return;
				}
				setData(res);
			})
			.catch((caught: unknown) => {
				if (!cancelled) setError(caught instanceof Error ? caught.message : String(caught));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => { cancelled = true; };
	}, [open, roomId, roomSessionId, turnId]);

	const agentId = data?.agentId ?? "";

	return (
		<Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
			<DialogContent className="flex max-h-[85vh] max-w-3xl flex-col overflow-hidden">
				<DialogHeader>
					<DialogTitle className="flex items-center gap-2 text-base">
						{agentId === "manager" ? <ManagerAvatar size={22} /> : agentId ? <WorkerAvatar name={agentId} size={22} /> : null}
						<span>{agentLabel || agentId || "成员"} · 本轮执行过程</span>
						{data?.status ? <Badge variant="outline" className="text-[11px]">{data.status}</Badge> : null}
						{data?.durationMs !== undefined ? (
							<span className="ml-auto inline-flex items-center gap-1 text-xs font-normal text-muted-foreground">
								<ClockIcon className="size-3.5" />{formatMs(data.durationMs)}
							</span>
						) : null}
					</DialogTitle>
					<DialogDescription className="text-xs">
						只读切片视图：仅展示该成员在本回合内的思考、工具调用与输出，不会进入群聊公共上下文。
					</DialogDescription>
				</DialogHeader>
				<div className="min-h-0 flex-1 overflow-y-auto pr-1">
					{loading ? (
						<div className="flex items-center justify-center gap-2 py-12 text-xs text-muted-foreground">
							<Loader size={14} />正在读取本轮执行过程…
						</div>
					) : error ? (
						<div className="rounded-lg border border-destructive/30 bg-destructive/5 p-4 text-xs text-destructive">
							{error}
						</div>
					) : data?.sliceUnavailable ? (
						<div className="rounded-lg border border-border/70 bg-muted/30 p-4 text-xs text-muted-foreground">
							该回合尚未落盘起始边界或早期轨迹已被会话压缩，当前无法展示精确切片。
						</div>
					) : data?.kind === "delegation_timeline" && !data.delegationId ? (
						<div className="rounded-lg border border-border/70 bg-muted/30 p-4 text-xs text-muted-foreground">
							非 Pi 执行回合尚未绑定委派时间线。
						</div>
					) : (
						<div className="space-y-3 py-1">
							{(data?.messages ?? []).filter((m) => m.role !== "user").map((msg) => {
								if (msg.role === "toolResult") {
									const text = renderParts(msg.content).map((p) => p.text).filter(Boolean).join("\n")
										|| (typeof msg.content === "string" ? msg.content : "");
									return (
										<div key={msg.id} className="rounded-lg border border-border/60 bg-muted/25 p-2.5 text-xs">
											<div className="mb-1 flex items-center gap-1.5 font-medium text-muted-foreground">
												{msg.isError ? <CircleAlertIcon className="size-3.5 text-destructive" /> : <CheckCircle2Icon className="size-3.5 text-emerald-600" />}
												<span>工具结果 · {msg.toolName || "tool"}</span>
											</div>
											<pre className="max-h-48 overflow-auto whitespace-pre-wrap break-words font-mono text-[11px] text-foreground/85">
												{text.slice(0, 4000)}{text.length > 4000 ? "\n…（已截断）" : ""}
											</pre>
										</div>
									);
								}
								const parts = renderParts(msg.content);
								if (!parts.length) return null;
								return (
									<div key={msg.id} className="space-y-2 rounded-lg border border-border/70 bg-background p-3">
										{parts.map((part, idx) => {
											if (part.kind === "thinking") {
												return (
													<details key={idx} className="rounded border border-border/50 bg-muted/20 px-2.5 py-1.5 text-xs">
														<summary className="cursor-pointer text-muted-foreground">思考过程</summary>
														<div className="mt-1.5 whitespace-pre-wrap break-words text-muted-foreground">{part.text}</div>
													</details>
												);
											}
											if (part.kind === "toolCall") {
												return (
													<div key={idx} className="rounded border border-border/60 bg-muted/30 px-2.5 py-2 text-xs">
														<div className="flex items-center gap-1.5 font-medium">
															{toolIcon(part.name ?? "tool")}
															<span>调用工具：{part.name}</span>
														</div>
														{part.args && part.args !== "{}" ? (
															<pre className="mt-1 max-h-36 overflow-auto whitespace-pre-wrap break-all font-mono text-[11px] text-muted-foreground">{part.args.slice(0, 1500)}</pre>
														) : null}
													</div>
												);
											}
											return (
												<div key={idx} className="prose prose-sm dark:prose-invert max-w-none text-sm">
													<MessageResponse {...streamdownPlugins}>{part.text ?? ""}</MessageResponse>
												</div>
											);
										})}
									</div>
								);
							})}
							{data?.messages && data.messages.filter((m) => m.role !== "user").length === 0 ? (
								<p className="py-6 text-center text-xs text-muted-foreground">该回合暂无过程记录。</p>
							) : null}
						</div>
					)}
				</div>
				<div className="flex justify-end border-t border-border/60 pt-2">
					<Button size="sm" variant="outline" onClick={onClose}>关闭</Button>
				</div>
			</DialogContent>
		</Dialog>
	);
}
