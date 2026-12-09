"use client";

import { useCallback, useEffect, useState } from "react";
import {
	CodeIcon,
	ExternalLinkIcon,
	EyeIcon,
	FileTextIcon,
	GlobeIcon,
	RefreshCwIcon,
} from "lucide-react";
import { toast } from "sonner";
import { Loader } from "@/components/ai-elements/loader";
import { Button } from "@/components/ui/button";
import {
	Dialog,
	DialogContent,
	DialogDescription,
	DialogHeader,
	DialogTitle,
} from "@/components/ui/dialog";
import { fetchRoomFilePreview, openRoomFile, type RoomFilePreviewResponse } from "@/lib/api";
import type { MessageFileRef } from "@/lib/message-file-refs";

/**
 * 房间工作区 HTML 文件的沙箱预览弹窗：
 * - 通过后端受控 `/file-preview` JSON 接口拉取源码，绝不从 API 同源返回 `text/html`；
 * - iframe 仅授予 `allow-scripts`（不授 `allow-same-origin`），交互动效可用且与主站完全隔离；
 * - 同时支持「预览 / 源码」切换、刷新和调用系统默认浏览器打开。
 */
export function HtmlPreviewDialog({
	open,
	roomId,
	targetPath,
	onClose,
}: {
	open: boolean;
	roomId: string;
	targetPath: string | null;
	onClose: () => void;
}) {
	const [data, setData] = useState<RoomFilePreviewResponse | null>(null);
	const [loading, setLoading] = useState(false);
	const [error, setError] = useState<string | null>(null);
	const [mode, setMode] = useState<"preview" | "source">("preview");

	const load = useCallback(async () => {
		if (!roomId || !targetPath) return;
		setLoading(true);
		setError(null);
		try {
			const next = await fetchRoomFilePreview(roomId, targetPath);
			setData(next);
		} catch (caught) {
			setData(null);
			setError(caught instanceof Error ? caught.message : "无法加载 HTML 预览");
		} finally {
			setLoading(false);
		}
	}, [roomId, targetPath]);

	useEffect(() => {
		if (!open || !targetPath) return;
		setMode("preview");
		void load();
	}, [load, open, targetPath]);

	const displayName = data?.name ?? targetPath?.split(/[\\/]/).pop() ?? "HTML 预览";

	return (
		<Dialog open={open} onOpenChange={(next) => { if (!next) onClose(); }}>
			<DialogContent className="flex h-[86vh] w-[92vw] max-w-6xl flex-col gap-0 overflow-hidden p-0 sm:max-w-6xl">
				<DialogHeader className="flex flex-row items-center justify-between gap-3 border-b border-border/70 px-4 py-3 pr-12 text-left">
					<div className="min-w-0">
						<DialogTitle className="flex items-center gap-2 text-sm font-medium">
							<GlobeIcon className="size-4 shrink-0 text-primary" />
							<span className="truncate">{displayName}</span>
						</DialogTitle>
						<DialogDescription className="mt-0.5 truncate font-mono text-[11px] text-muted-foreground" title={data?.path ?? targetPath ?? undefined}>
							{data?.path ?? targetPath ?? ""}
						</DialogDescription>
					</div>
					<div className="flex shrink-0 items-center gap-1.5">
						<div className="inline-flex items-center rounded-md border border-border/70 bg-muted/40 p-0.5 text-xs">
							<button
								type="button"
								className={`inline-flex items-center gap-1 rounded px-2 py-1 transition-colors ${mode === "preview" ? "bg-background text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"}`}
								onClick={() => setMode("preview")}
							>
								<EyeIcon className="size-3.5" />预览
							</button>
							<button
								type="button"
								className={`inline-flex items-center gap-1 rounded px-2 py-1 transition-colors ${mode === "source" ? "bg-background text-foreground shadow-2xs" : "text-muted-foreground hover:text-foreground"}`}
								onClick={() => setMode("source")}
							>
								<CodeIcon className="size-3.5" />源码
							</button>
						</div>
						<Button type="button" size="sm" variant="ghost" className="h-7 gap-1 px-2 text-xs" onClick={() => void load()} disabled={loading}>
							<RefreshCwIcon className={`size-3.5 ${loading ? "animate-spin" : ""}`} />刷新
						</Button>
						{targetPath ? (
							<Button
								type="button"
								size="sm"
								variant="outline"
								className="h-7 gap-1 px-2.5 text-xs"
								onClick={() => {
									void openRoomFile(roomId, data?.path ?? targetPath).catch((caught: unknown) => {
										toast.error(caught instanceof Error ? caught.message : "无法用系统应用打开文件");
									});
								}}
							>
								<ExternalLinkIcon className="size-3.5" />浏览器打开
							</Button>
						) : null}
					</div>
				</DialogHeader>

				<div className="relative min-h-0 flex-1 bg-muted/20">
					{loading && !data ? (
						<div className="flex h-full items-center justify-center gap-2 text-xs text-muted-foreground">
							<Loader size={14} />正在加载 HTML 预览…
						</div>
					) : error ? (
						<div className="flex h-full flex-col items-center justify-center gap-3 px-6 text-center text-xs text-muted-foreground">
							<p className="text-destructive">无法在线预览：{error}</p>
							<div className="flex items-center gap-2">
								<Button type="button" size="sm" variant="outline" onClick={() => void load()}>重试</Button>
								{targetPath ? (
									<Button
										type="button"
										size="sm"
										onClick={() => {
											void openRoomFile(roomId, targetPath).catch((caught: unknown) => {
												toast.error(caught instanceof Error ? caught.message : "无法打开本地文件");
											});
										}}
									>
										用系统默认应用打开
									</Button>
								) : null}
							</div>
						</div>
					) : data ? (
						mode === "preview" ? (
							<iframe
								title={displayName}
								sandbox="allow-scripts"
								srcDoc={data.content}
								className="h-full w-full border-0 bg-white"
							/>
						) : (
							<pre className="h-full overflow-auto p-4 font-mono text-xs leading-relaxed text-foreground/90 whitespace-pre-wrap break-words">
								{data.content}
							</pre>
						)
					) : null}
				</div>
			</DialogContent>
		</Dialog>
	);
}

/**
 * 助手消息下方的快捷文件条：
 * - `.html/.htm` 文件提供「预览 xxx.html」主按钮 +「外部打开」快捷按钮；
 * - 其他本地产物文件提供一键打开 chip。
 */
export function MessageFileChips({
	roomId,
	refs,
	onPreviewHtml,
}: {
	roomId: string;
	refs: ReadonlyArray<MessageFileRef>;
	onPreviewHtml: (path: string) => void;
}) {
	if (!roomId || refs.length === 0) return null;
	return (
		<div className="flex flex-wrap items-center gap-1.5" role="group" aria-label="快捷打开或预览产出文件">
			{refs.map((ref) => (
				ref.isHtml ? (
					<div
						key={ref.path}
						className="inline-flex max-w-full items-center overflow-hidden rounded-lg border border-primary/25 bg-primary/5 text-xs"
					>
						<button
							type="button"
							className="inline-flex min-w-0 items-center gap-1.5 px-2.5 py-1 font-medium text-foreground transition-colors hover:bg-primary/10"
							title={`在线预览 ${ref.path}`}
							onClick={() => onPreviewHtml(ref.path)}
						>
							<GlobeIcon className="size-3.5 shrink-0 text-primary" />
							<span className="truncate">预览 {ref.name}</span>
						</button>
						<button
							type="button"
							className="inline-flex items-center border-l border-primary/20 px-1.5 py-1 text-muted-foreground transition-colors hover:bg-primary/10 hover:text-foreground"
							title={`用系统浏览器打开 ${ref.path}`}
							aria-label={`用系统浏览器打开 ${ref.name}`}
							onClick={() => {
								void openRoomFile(roomId, ref.path).catch((caught: unknown) => {
									toast.error(caught instanceof Error ? caught.message : "无法打开本地文件");
								});
							}}
						>
							<ExternalLinkIcon className="size-3" />
						</button>
					</div>
				) : (
					<button
						key={ref.path}
						type="button"
						className="inline-flex max-w-full items-center gap-1.5 rounded-lg border border-border/70 bg-muted/40 px-2.5 py-1 text-xs text-foreground/90 transition-colors hover:border-border hover:bg-muted/80"
						title={`打开文件：${ref.path}`}
						onClick={() => {
							void openRoomFile(roomId, ref.path).catch((caught: unknown) => {
								toast.error(caught instanceof Error ? caught.message : "无法打开本地文件");
							});
						}}
					>
						<FileTextIcon className="size-3.5 shrink-0 text-muted-foreground" />
						<span className="truncate">{ref.name}</span>
					</button>
				)
			))}
		</div>
	);
}
