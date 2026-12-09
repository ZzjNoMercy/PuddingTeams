"use client";

import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import { CheckIcon, LoaderIcon } from "lucide-react";
import { toast } from "sonner";
import { Button } from "@/components/ui/button";
import { Dialog, DialogContent, DialogFooter, DialogHeader, DialogTitle } from "@/components/ui/dialog";
import { createRoom, createRoomSession, createWorkspace, getRoom, pickWorkspaceDirectory, switchRoomWorkspace, listAgents, listWorkspaces, RoomCreationOperationConflictError, RoomSelectionStaleError, WorkerDisabledError } from "@/lib/api";
import { clearGroupCreationOperation, groupCreationFingerprint, reserveGroupCreationOperation } from "@/lib/group-creation-operation";
import { agentDisplayName, type AgentConfig, type RoomSummary, type WorkspaceRecord } from "@/lib/types";
import { ManagerAvatar, WorkerAvatar } from "./worker-avatar";

const CREATE_WORKSPACE_OPTION = "__create_workspace__";
const DESIGN_ORDER = ["pi-a", "pi-b", "puddingclaw", "claude-code", "codex"];
const DESIGN_DESCRIPTIONS: Record<string, string> = {
	"pi-a": "本地研发与文件处理",
	"pi-b": "独立复核与质量检查",
	puddingclaw: "企业数据分析、指标查询与 NL2SQL",
	"claude-code": "复杂代码任务与长上下文分析",
	codex: "代码实现、调试与工程协作",
};

function createLabel(group: boolean): string {
	return group ? "创建群聊" : "打开单聊";
}

export function CreateWindowDialog({
	open,
	onOpenChange,
	onCreated,
	initialWorkspaceId,
	initialAgentId,
	newSessionOnExisting = false,
}: {
	open: boolean;
	onOpenChange: (open: boolean) => void;
	onCreated?: (room: RoomSummary, existed: boolean) => void;
	initialWorkspaceId?: string | null;
	initialAgentId?: string;
	newSessionOnExisting?: boolean;
}) {
	const [agents, setAgents] = useState<AgentConfig[]>([]);
	const [workspaces, setWorkspaces] = useState<WorkspaceRecord[]>([]);
	const [workspaceId, setWorkspaceId] = useState("");
	const [creatingWorkspace, setCreatingWorkspace] = useState(false);
	const workspacePickingRef = useRef(false);
	const [checked, setChecked] = useState<Set<string>>(new Set());
	const [saving, setSaving] = useState(false);
	const savingRef = useRef(false);
	const [loading, setLoading] = useState(true);
	const [loadError, setLoadError] = useState<string | null>(null);
	const [loadAttempt, setLoadAttempt] = useState(0);
	const closeDialog = useCallback(() => {
		setAgents([]);
		setWorkspaces([]);
		setWorkspaceId("");
		setCreatingWorkspace(false);
		setChecked(new Set());
		setLoading(true);
		setLoadError(null);
		onOpenChange(false);
	}, [onOpenChange]);
	const retryLoad = () => {
		setLoading(true);
		setLoadError(null);
		setLoadAttempt((value) => value + 1);
	};

	useEffect(() => {
		if (!open) return;
		let cancelled = false;
		void Promise.all([listAgents(), listWorkspaces()])
			.then(([items, availableWorkspaces]) => {
				if (cancelled) return;
				setAgents(items.filter((agent) => agent.enabled !== false && (!agent.pinned || newSessionOnExisting)));
				setWorkspaces(availableWorkspaces);
				setWorkspaceId(initialWorkspaceId ?? "");
				setChecked(new Set(initialAgentId && items.some(agent => agent.name === initialAgentId && agent.enabled !== false) ? [initialAgentId] : []));
			})
			.catch((error: unknown) => {
				if (!cancelled) setLoadError(error instanceof Error ? error.message : String(error));
			})
			.finally(() => {
				if (!cancelled) setLoading(false);
			});
		return () => {
			cancelled = true;
		};
	}, [open, initialWorkspaceId, initialAgentId, newSessionOnExisting, loadAttempt]);

	const managerAgent = agents.find((agent) => agent.name === "manager");
	const sortedAgents = useMemo(() => agents.filter((agent) => agent.name !== "manager").sort((left, right) => {
		const leftIndex = DESIGN_ORDER.indexOf(left.name);
		const rightIndex = DESIGN_ORDER.indexOf(right.name);
		if (leftIndex === -1 && rightIndex === -1) return left.name.localeCompare(right.name);
		if (leftIndex === -1) return 1;
		if (rightIndex === -1) return -1;
		return leftIndex - rightIndex;
	}), [agents]);
	const group = checked.size > 1;
	const selectedWorkspace = workspaces.find((workspace) => workspace.id === workspaceId);
	const workspaceUnavailable = Boolean(workspaceId && !selectedWorkspace?.available);

	const handleWorkspaceSelection = useCallback(async (value: string) => {
		if (value !== CREATE_WORKSPACE_OPTION) {
			setWorkspaceId(value);
			return;
		}
		if (workspacePickingRef.current) return;
		workspacePickingRef.current = true;
		setCreatingWorkspace(true);
		try {
			const initialPath = selectedWorkspace?.rootPath ?? workspaces.find((workspace) => workspace.available)?.rootPath ?? "";
			const selectedPath = await pickWorkspaceDirectory(initialPath);
			if (!selectedPath) return;
			const workspace = await createWorkspace({ path: selectedPath });
			setWorkspaces((current) => [workspace, ...current.filter((item) => item.id !== workspace.id)]);
			setWorkspaceId(workspace.id);
			toast.success(`已添加工作空间「${workspace.name}」`);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		} finally {
			workspacePickingRef.current = false;
			setCreatingWorkspace(false);
		}
	}, [selectedWorkspace, workspaces]);

	const toggle = useCallback((name: string) => {
		setChecked((current) => {
			if (name === "manager") return current.has(name) ? new Set() : new Set([name]);
			const next = new Set(current);
			next.delete("manager");
			if (next.has(name)) next.delete(name);
			else next.add(name);
			return next;
		});
	}, []);

	const handleCreate = useCallback(async () => {
		if (checked.size < 1 || workspaceUnavailable || loading || loadError || savingRef.current || workspacePickingRef.current) return;
		savingRef.current = true;
		setSaving(true);
		const members = [...checked];
		const fingerprint = group ? groupCreationFingerprint(members, workspaceId) : "";
		let storage: Storage | null = null;
		try { storage = window.sessionStorage; } catch { /* Same-tab memory fallback. */ }
		const operationId = group ? reserveGroupCreationOperation(fingerprint, storage) : undefined;
		try {
			if (!group && members[0] === "manager") {
				let room = await getRoom("solo");
				let needsSession = true;
				if ((room.workspace?.id ?? "") !== workspaceId) {
					const switched = await switchRoomWorkspace(room.id, workspaceId || null, "in_place");
					room = switched.room;
					// A first visit already creates the target context's first Session.
					needsSession = switched.restored;
				}
				if (needsSession) {
					const created = await createRoomSession(room.id, undefined, { workspaceId: room.workspace?.id ?? null, cwdSnapshot: room.cwdSnapshot });
					toast.success(created.reused ? "已打开现有空白会话" : "聊天已创建");
				}
				onCreated?.(await getRoom(room.id), true);
				closeDialog();
				return;
			}
			const created = await createRoom({
				type: group ? "group" : "direct",
				members,
				...(workspaceId ? { workspaceId } : {}),
			}, operationId);
			let room = created.room;
			const existed = created.existed;
			let reusedEmpty = false;
			if (newSessionOnExisting && existed && !group) {
				const session = await createRoomSession(room.id, undefined, { workspaceId: room.workspace?.id ?? null, cwdSnapshot: room.cwdSnapshot });
				reusedEmpty = session.reused === true;
				room = await getRoom(room.id);
			}
			if (operationId) clearGroupCreationOperation(fingerprint, operationId, storage);
			toast.success(newSessionOnExisting && !group ? reusedEmpty ? "已打开现有空白会话" : "聊天已创建" : existed ? group ? "已创建的群聊，已打开" : "已有与该 Worker 的单聊，已打开" : group ? "群聊已创建" : "单聊已打开");
			onCreated?.(room, existed);
			closeDialog();
		} catch (error) {
			if (operationId && error instanceof RoomCreationOperationConflictError) clearGroupCreationOperation(fingerprint, operationId, storage);
			toast.error(error instanceof Error ? error.message : String(error));
			if (error instanceof WorkerDisabledError || error instanceof RoomSelectionStaleError) {
				try {
					const [items, currentWorkspaces] = await Promise.all([listAgents(), listWorkspaces()]);
					const current = items.filter((agent) => agent.enabled !== false && (!agent.pinned || newSessionOnExisting));
					const available = new Set(current.map((agent) => agent.name));
					setAgents(current);
					setWorkspaces(currentWorkspaces);
					setChecked((selected) => new Set([...selected].filter((name) => available.has(name))));
				} catch (refreshError) {
					setLoadError(refreshError instanceof Error ? refreshError.message : String(refreshError));
				}
			}
		} finally {
			savingRef.current = false;
			setSaving(false);
		}
	}, [group, checked, closeDialog, loadError, loading, onCreated, workspaceId, workspaceUnavailable, newSessionOnExisting]);

	return (
		<Dialog
			open={open}
			onOpenChange={(next) => {
				if (next) onOpenChange(true);
				else if (!savingRef.current && !workspacePickingRef.current) closeDialog();
			}}
		>
			<DialogContent
				className="home-create-dialog"
				overlayClassName="home-create-overlay"
				onOpenAutoFocus={(event) => {
					event.preventDefault();
					(event.currentTarget as HTMLElement).focus();
				}}
			>
				<DialogHeader className="home-create-head">
					<DialogTitle>{newSessionOnExisting ? "新建聊天" : "发起对话"}</DialogTitle>
					<p>{newSessionOnExisting ? "选择 Agent 与项目，开始一个新聊天。" : "选择 Manager 或 Worker，可多选 Worker 创建群聊。"}</p>
				</DialogHeader>

				{loading ? (
					<div className="home-create-loading">
						<LoaderIcon className="animate-spin" />
						加载中…
					</div>
				) : loadError ? (
					<div className="home-create-empty" role="alert">
						<p>无法加载 Worker 或工作空间：{loadError}</p>
						<Button type="button" variant="outline" onClick={retryLoad}>重新加载</Button>
					</div>
				) : agents.length === 0 ? (
					<p className="home-create-empty">没有启用的 Worker，请先在「智能体」页添加。</p>
				) : (
					<>
						<label className="home-create-workspace">
							<span>工作空间</span>
							<select value={workspaceId} disabled={saving || creatingWorkspace} onChange={(event) => void handleWorkspaceSelection(event.target.value)}>
								<option value="">默认工作目录</option>
								{workspaceId && !selectedWorkspace ? <option value={workspaceId} disabled>原工作空间已移除，请重新选择</option> : null}
								{workspaces.map((workspace) => <option key={workspace.id} value={workspace.id} disabled={!workspace.available}>{workspace.name}{workspace.available ? "" : "（目录不可用）"}</option>)}
								<option value={CREATE_WORKSPACE_OPTION}>{creatingWorkspace ? "正在选择目录…" : "新建目录…"}</option>
							</select>
							<small>{newSessionOnExisting ? "聊天保存在所选项目下；Agent 视图和项目视图展示同一份聊天。" : "单聊按 Worker 与工作空间复用；群聊在所选工作空间中创建，Worker 选择只限制委派范围。"}</small>
							{workspaceUnavailable ? <small role="alert">此工作空间目录不可用，请重新选择。</small> : null}
						</label>
						{managerAgent ? (
							<button
								type="button"
								disabled={saving || creatingWorkspace}
								aria-pressed={checked.has(managerAgent.name)}
								onClick={() => toggle(managerAgent.name)}
								className={`home-worker-choice home-manager-choice ${checked.has(managerAgent.name) ? "is-selected" : ""}`}
							>
								<ManagerAvatar size={44} />
								<span className="home-worker-choice-copy">
									<strong>{agentDisplayName(managerAgent)}</strong>
									<span>{DESIGN_DESCRIPTIONS[managerAgent.name] ?? managerAgent.description}</span>
								</span>
								<span className="home-worker-check" aria-hidden="true"><CheckIcon /></span>
							</button>
						) : null}
						<div className="home-worker-picker">
							{sortedAgents.map((agent) => {
								const selected = checked.has(agent.name);
								return (
									<button
										key={agent.name}
										type="button"
										disabled={saving || creatingWorkspace}
										aria-pressed={selected}
										onClick={() => toggle(agent.name)}
										className={`home-worker-choice ${selected ? "is-selected" : ""}`}
									>
										<WorkerAvatar name={agent.name} size={32} />
										<span className="home-worker-choice-copy">
											<strong>{agentDisplayName(agent)}</strong>
											<span>{DESIGN_DESCRIPTIONS[agent.name] ?? agent.description}</span>
										</span>
										<span className="home-worker-check" aria-hidden="true"><CheckIcon /></span>
									</button>
								);
							})}
						</div>
					</>
				)}

				<DialogFooter className="home-create-footer">
					<Button type="button" variant="secondary" disabled={saving || creatingWorkspace} onClick={closeDialog}>取消</Button>
					<Button type="button" disabled={loading || Boolean(loadError) || checked.size < 1 || workspaceUnavailable || saving || creatingWorkspace} onClick={handleCreate}>
						{saving ? "发起中…" : newSessionOnExisting && !group ? "创建聊天" : createLabel(group)}
					</Button>
				</DialogFooter>
			</DialogContent>
		</Dialog>
	);
}
