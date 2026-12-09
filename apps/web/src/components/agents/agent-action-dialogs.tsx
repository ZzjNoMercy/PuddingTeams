"use client";

import { LoaderIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import { ConfirmDialog } from "@/components/ui/confirm-dialog";
import { Dialog, DialogContent, DialogDescription, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import type { ConflictRun } from "@/lib/types";

export function AgentDeleteDialog({
	open,
	onOpenChange,
	displayName,
	enabled,
	dirty,
	error,
	runs,
	deleting,
	onConfirm,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	displayName: string;
	enabled: boolean;
	dirty?: boolean;
	error: string | null;
	runs: ConflictRun[];
	deleting: boolean;
	onConfirm: () => void;
}) {
	return (
		<ConfirmDialog
			open={open}
			onOpenChange={onOpenChange}
			title="删除智能体"
			description={`删除「${displayName}」的配置？现有会话保留历史信息，删除后无法恢复此 Agent。`}
			confirmVariant="destructive"
			disabled={deleting}
			confirmDisabled={enabled}
			confirmLabel={<>{deleting ? <LoaderIcon className="size-4 animate-spin" /> : null}{runs.length > 0 ? "重新检查并删除" : "删除"}</>}
			onConfirm={onConfirm}
		>
			{enabled ? <p className="text-sm text-muted-foreground">请先停用此 Agent，处理进行中的 Run，再删除。</p> : null}
			{dirty ? <p className="text-sm text-muted-foreground">当前草稿有未保存的修改；删除后这些修改会丢失。</p> : null}
			{error ? <p role="alert" className="text-sm text-destructive">{error}</p> : null}
			{runs.length > 0 ? (
				<div className="flex flex-col gap-1 text-xs text-muted-foreground">
					{runs.map((run) => <div key={run.delegationId} className="font-mono">{run.delegationId} · {run.executionState} · 窗口 {run.windowId}</div>)}
				</div>
			) : null}
		</ConfirmDialog>
	);
}

export function AgentDisableConflictDialog({
	open,
	onOpenChange,
	title,
	message,
	runs,
	busy,
	cancelLabel = "取消",
	onResolve,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	title: string;
	message: string;
	runs: ConflictRun[];
	busy: boolean;
	cancelLabel?: string;
	onResolve: (policy: "keep" | "cancel") => void;
}) {
	return (
		<Dialog open={open} onOpenChange={(next) => { if (!next && !busy) onOpenChange(false); }}>
			<DialogContent>
				<DialogHeader>
					<DialogTitle>{title}</DialogTitle>
					<DialogDescription>{message}</DialogDescription>
				</DialogHeader>
				{runs.length > 0 ? (
					<div className="flex flex-col gap-1">
						<span className="text-sm text-muted-foreground">进行中 / 等待审批的 Run：</span>
						{runs.map((run) => <div key={run.delegationId} className="font-mono text-xs text-muted-foreground">{run.delegationId} · {run.executionState} · 窗口 {run.windowId}</div>)}
					</div>
				) : null}
				<DialogFooter>
					<Button type="button" variant="ghost" disabled={busy} onClick={() => onOpenChange(false)}>{cancelLabel}</Button>
					<Button type="button" variant="outline" disabled={busy} onClick={() => onResolve("keep")}>保留 Run 并停用</Button>
					<Button type="button" variant="destructive" disabled={busy} onClick={() => onResolve("cancel")}>取消 Run 并停用</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
