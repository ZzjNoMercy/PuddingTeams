"use client";

import {
	type ChangeEventHandler,
	type ClipboardEventHandler,
	type FormEventHandler,
	type KeyboardEventHandler,
	type ReactNode,
	useCallback,
	useEffect,
	useLayoutEffect,
	useRef,
	useState,
} from "react";
import { toast } from "sonner";
import { getViewerIdentity, listSessionCommands, type MessageAttachmentInput, type SessionSlashCommand } from "@/lib/api";
import { clearSubmittedChatDraft, loadChatAttachmentDraft, loadChatDraft, removeSubmittedChatAttachments, saveChatAttachmentDraft, saveChatDraft } from "@/lib/chat-draft";
import { isIMEComposing } from "@/lib/ime";
import type { ContextUsage } from "@/lib/types";
import type { SessionStats } from "@/lib/session-stats";
import { ChatStatsBar } from "./chat-stats-bar";
import { ContextUsageBadge } from "./context-usage-badge";
import { Button } from "@/components/ui/button";
import { DropdownMenu, DropdownMenuContent, DropdownMenuItem, DropdownMenuTrigger } from "@/components/ui/dropdown-menu";
import { Textarea } from "@/components/ui/textarea";
import { ArrowUpIcon, AtSignIcon, CheckIcon, FolderGit2Icon, Loader2Icon, PaperclipIcon, SparklesIcon, SquareIcon, TargetIcon, XIcon } from "lucide-react";
import { splitUnsupportedUploadFiles, type PromptInputFilePart } from "@/core/uploads";
import { SessionKnowledgePicker } from "./session-knowledge-picker";
import { SessionModelPicker, SessionThinkingPicker } from "./model-pickers";
import { WorkerModelPicker } from "./worker-model-picker";
import { ManagerAvatar, WorkerAvatar } from "./worker-avatar";

const MAX_FILES = 5;
const MAX_FILE_SIZE = 8 * 1024 * 1024;

export interface ComposerGroupMentionMember {
	id: string;
	label: string;
	hint?: string;
	busy?: boolean;
}

export interface ComposerGroupMentions {
	members: ComposerGroupMentionMember[];
	selectedIds: string[];
	onToggle: (agentId: string) => void;
	onSelect: (agentId: string) => void;
	warning?: string;
}

interface MentionMatch {
	query: string;
	start: number;
	end: number;
}

type ComposerAttachment = PromptInputFilePart & { id: string };

function findMentionAtCaret(value: string, caret: number): MentionMatch | null {
	const safeCaret = Math.max(0, Math.min(caret, value.length));
	const before = value.slice(0, safeCaret);
	const match = before.match(/(?:^|\s)(@[^\s@]*)$/);
	if (!match) return null;
	const token = match[1] ?? "";
	const start = safeCaret - token.length;
	return { query: token.slice(1), start, end: safeCaret };
}

async function encodeAttachment(item: PromptInputFilePart): Promise<MessageAttachmentInput> {
	let url = item.url;
	if (item.file) {
		url = await new Promise<string>((resolve, reject) => {
			const reader = new FileReader();
			reader.onerror = () => reject(reader.error ?? new Error("读取附件失败"));
			reader.onload = () => resolve(String(reader.result));
			reader.readAsDataURL(item.file!);
		});
	}
	const comma = url?.indexOf(",") ?? -1;
	if (!url || comma < 0 || !url.startsWith("data:")) throw new Error(`无法读取附件「${item.filename ?? "attachment"}」`);
	return {
		filename: item.filename ?? item.file?.name ?? "attachment",
		mediaType: item.mediaType ?? item.file?.type ?? "application/octet-stream",
		data: url.slice(comma + 1),
	};
}

interface ComposerProps {
	hideGoal?: boolean;
	sessionId: string;
	draftScope: string;
	disabled: boolean;
	sending?: boolean;
	stopAvailable?: boolean;
	stopping?: boolean;
	/** run 活跃但 manager 在等 worker（delegate 阻塞中）时的等待文案。 */
	busyHint?: string;
	/** 会话忙时的追加提示（如等待审批期间只入队）。 */
	queueHint?: string;
	/** worker 执行会话视图：隐藏附件/知识库/模型等会话级控制。 */
	hideSessionControls?: boolean;
	hasGoal: boolean;
	workspaceLabel: string;
	workspacePath: string;
	workspaceAvailable: boolean;
	/** 会话真实模型 ref（服务端 rooms 数据）。 */
	sessionModel?: string;
	/** 会话真实 thinking level（服务端 rooms 数据，§10.6）。 */
	sessionThinkingLevel?: string;
	directWorkerModel?: { name: string; model?: string };
	/** 会话用量统计（composer 悬浮层内、输入框上方）。 */
	stats?: SessionStats | null;
	contextUsage?: ContextUsage;
	/** 吸底时才显示统计条，上滑浏览历史时淡出。 */
	statsVisible?: boolean;
	onModelChanged?: (sessionId: string, model: string) => void;
	onThinkingChanged?: (sessionId: string, level: string) => void;
	onSend: (text: string, attachments?: MessageAttachmentInput[], delivery?: "normal" | "followUp" | "steer") => void | Promise<void>;
	onStop: () => void | Promise<void>;
	onGoalCommand: (initialGoal: string) => void;
	onOpenWorkspace: () => void;
	scrollButtonHostRef?: (node: HTMLDivElement | null) => void;
	draft?: { id: number; content: string };
	placeholder?: string;
	groupMentions?: ComposerGroupMentions;
	/** 吸附在输入框顶部的待发消息托盘（followUp / steer）。 */
	queuedSlot?: ReactNode;
}

function ComposerInner({
	hideGoal,
	sessionId,
	draftScope,
	disabled,
	sending = false,
	stopAvailable = false,
	stopping = false,
	busyHint,
	queueHint,
	hideSessionControls = false,
	hasGoal,
	workspaceLabel,
	workspacePath,
	workspaceAvailable,
	sessionModel,
	sessionThinkingLevel,
	directWorkerModel,
	contextUsage,
	onModelChanged,
	onThinkingChanged,
	onSend,
	onStop,
	onGoalCommand,
	onOpenWorkspace,
	draft,
	placeholder,
	groupMentions,
	queuedSlot,
}: Omit<ComposerProps, "stats" | "statsVisible" | "scrollButtonHostRef">) {
	const [inputValue, setInputValue] = useState("");
	const [files, setFiles] = useState<ComposerAttachment[]>([]);
	const [knowledgeSaving, setKnowledgeSaving] = useState(false);
	const [workerModelSaving, setWorkerModelSaving] = useState(false);
	const [mentionMatch, setMentionMatch] = useState<MentionMatch | null>(null);
	const [mentionIndex, setMentionIndex] = useState(0);
	const isComposingRef = useRef(false);
	const textareaRef = useRef<HTMLTextAreaElement>(null);
	const fileInputRef = useRef<HTMLInputElement>(null);
	const currentTextRef = useRef(inputValue);
	useLayoutEffect(() => { currentTextRef.current = inputValue; }, [inputValue]);
	const currentAttachmentsRef = useRef(files);
	useLayoutEffect(() => { currentAttachmentsRef.current = files; }, [files]);
	useEffect(() => () => {
		for (const item of currentAttachmentsRef.current) {
			if (item.url) URL.revokeObjectURL(item.url);
		}
	}, []);

	const addFiles = useCallback((incoming: File[] | FileList) => {
		const { accepted, rejected, message } = splitUnsupportedUploadFiles(incoming);
		if (rejected.length > 0 && message) toast.error(message);
		if (accepted.length === 0) return;
		const sized = accepted.filter((file) => file.size <= MAX_FILE_SIZE);
		if (accepted.length > 0 && sized.length === 0) {
			toast.error("附件超过单文件 8MB 上限");
			return;
		}
		setFiles((prev) => {
			const capacity = Math.max(0, MAX_FILES - prev.length);
			const capped = sized.slice(0, capacity);
			if (sized.length > capacity) toast.error(`最多添加 ${MAX_FILES} 个附件，超出部分已忽略`);
			if (capped.length === 0) return prev;
			return [
				...prev,
				...capped.map((file) => ({
					id: crypto.randomUUID(),
					type: "file" as const,
					url: URL.createObjectURL(file),
					mediaType: file.type,
					filename: file.name,
					file,
				})),
			];
		});
	}, []);

	const removeFile = useCallback((id: string) => {
		setFiles((prev) => {
			const found = prev.find((item) => item.id === id);
			if (found?.url) URL.revokeObjectURL(found.url);
			return prev.filter((item) => item.id !== id);
		});
	}, []);

	const [draftKey, setDraftKey] = useState<string | null>(null);
	const [hydratedDraftKey, setHydratedDraftKey] = useState<string | null>(null);
	const sentBeforeDraftReadyRef = useRef(false);
	const [draftIdentityError, setDraftIdentityError] = useState<string | null>(null);
	const [draftIdentityRetry, setDraftIdentityRetry] = useState(0);
	useEffect(() => {
		let cancelled = false;
		void getViewerIdentity().then((identity) => {
			if (!cancelled) {
				setDraftIdentityError(null);
				setDraftKey(`puddingteams:draft:v1:${JSON.stringify([identity.tenant.id, identity.user.id, draftScope])}`);
			}
		}).catch((error: unknown) => { if (!cancelled) setDraftIdentityError(error instanceof Error ? error.message : String(error)); });
		return () => { cancelled = true; };
	}, [draftScope, draftIdentityRetry]);
	useEffect(() => {
		if (!draftKey || hydratedDraftKey === draftKey) return;
		const timer = setTimeout(() => {
			if (sentBeforeDraftReadyRef.current) {
				saveChatDraft(draftKey, "", () => localStorage);
				saveChatAttachmentDraft(draftKey, []);
				sentBeforeDraftReadyRef.current = false;
			}
			if (!currentTextRef.current) {
				setInputValue(loadChatDraft(draftKey, () => localStorage));
			}
			if (currentAttachmentsRef.current.length === 0) {
				const savedFiles = loadChatAttachmentDraft(draftKey);
				if (savedFiles.length > 0) addFiles(savedFiles);
			}
			setHydratedDraftKey(draftKey);
		}, 0);
		return () => clearTimeout(timer);
	}, [addFiles, draftKey, hydratedDraftKey]);
	useEffect(() => {
		if (!draftKey || hydratedDraftKey !== draftKey) return;
		saveChatDraft(draftKey, inputValue, () => localStorage);
		saveChatAttachmentDraft(draftKey, files);
	}, [files, draftKey, hydratedDraftKey, inputValue]);

	const handledDraftId = useRef<number | null>(null);
	useEffect(() => {
		if (!draft || handledDraftId.current === draft.id) return;
		handledDraftId.current = draft.id;
		const current = currentTextRef.current.trimEnd();
		const next = current ? `${current}\n${draft.content}` : draft.content;
		setInputValue(next);
		requestAnimationFrame(() => {
			textareaRef.current?.focus();
			textareaRef.current?.setSelectionRange(next.length, next.length);
		});
	}, [draft]);

	const [skillCommands, setSkillCommands] = useState<SessionSlashCommand[]>([]);
	useEffect(() => {
		if (!sessionId) { setSkillCommands([]); return; }
		let cancelled = false;
		listSessionCommands(sessionId)
			.then((commands) => { if (!cancelled) setSkillCommands(commands); })
			.catch(() => { if (!cancelled) setSkillCommands([]); });
		return () => { cancelled = true; };
	}, [sessionId]);

	const canSend = inputValue.trim().length > 0 || files.length > 0;
	const effectiveStopAvailable = groupMentions ? (stopAvailable && !canSend) : stopAvailable;
	const mentionCandidates = groupMentions && mentionMatch
		? groupMentions.members.filter((item) => {
			const q = mentionMatch.query.trim().toLowerCase();
			return !q || item.id.toLowerCase().includes(q) || item.label.toLowerCase().includes(q);
		})
		: [];
	const syncMentionFromCursor = (value: string, caret: number | null) => {
		if (!groupMentions) return;
		const found = findMentionAtCaret(value, caret ?? value.length);
		setMentionMatch(found);
		if (found) setMentionIndex(0);
	};
	const selectMentionCandidate = (agentId: string) => {
		if (!groupMentions) return;
		groupMentions.onSelect(agentId);
		const match = mentionMatch;
		if (match) {
			const nextValue = inputValue.slice(0, match.start) + inputValue.slice(match.end);
			setInputValue(nextValue);
			requestAnimationFrame(() => {
				const textarea = textareaRef.current;
				if (!textarea) return;
				textarea.focus();
				textarea.setSelectionRange(match.start, match.start);
			});
		}
		setMentionMatch(null);
		setMentionIndex(0);
	};
	const commandQuery = !disabled && files.length === 0 && /^\/[^\s]*$/.test(inputValue)
		? inputValue.slice(1).toLowerCase()
		: null;
	const visibleCommands = commandQuery === null ? [] : [
		...(!hideGoal && !hasGoal && !hideSessionControls ? [{ name: "goal", description: "创建一个由 manager 持续推进的目标", source: "goal" as const }] : []),
		...skillCommands,
	].filter((command) => command.name.toLowerCase().includes(commandQuery)).slice(0, 8);
	const chooseSkillCommand = (command: SessionSlashCommand) => {
		const nextValue = `/${command.name} `;
		setInputValue(nextValue);
		requestAnimationFrame(() => {
			textareaRef.current?.focus();
			textareaRef.current?.setSelectionRange(nextValue.length, nextValue.length);
		});
	};

	const handleFileInputChange: ChangeEventHandler<HTMLInputElement> = (event) => {
		if (event.currentTarget.files) addFiles(event.currentTarget.files);
		event.currentTarget.value = "";
	};

	const handlePaste: ClipboardEventHandler<HTMLTextAreaElement> = (event) => {
		const items = event.clipboardData?.items;
		if (!items) return;
		const pasted: File[] = [];
		for (const item of items) {
			if (item.kind === "file") {
				const file = item.getAsFile();
				if (file) pasted.push(file);
			}
		}
		if (pasted.length > 0) {
			event.preventDefault();
			addFiles(pasted);
		}
	};

	const handleKeyDown: KeyboardEventHandler<HTMLTextAreaElement> = (event) => {
		if (groupMentions && !isIMEComposing(event, isComposingRef.current) && mentionMatch !== null && mentionCandidates.length > 0) {
			if (event.key === "ArrowDown") {
				event.preventDefault();
				setMentionIndex((idx) => (idx + 1) % mentionCandidates.length);
				return;
			}
			if (event.key === "ArrowUp") {
				event.preventDefault();
				setMentionIndex((idx) => (idx - 1 + mentionCandidates.length) % mentionCandidates.length);
				return;
			}
			if (event.key === "Enter" || event.key === "Tab") {
				event.preventDefault();
				const picked = mentionCandidates[mentionIndex] ?? mentionCandidates[0];
				if (picked) selectMentionCandidate(picked.id);
				return;
			}
			if (event.key === "Escape") {
				event.preventDefault();
				setMentionMatch(null);
				return;
			}
		}
		if (event.key === "Enter" && !event.shiftKey && !isIMEComposing(event, isComposingRef.current)) {
			event.preventDefault();
			const form = event.currentTarget.form;
			const submitBtn = form?.querySelector<HTMLButtonElement>('button[type="submit"]');
			if (!submitBtn?.disabled) form?.requestSubmit();
		}
	};

	const handleSubmit: FormEventHandler<HTMLFormElement> = (event) => {
		event.preventDefault();
		if (disabled || knowledgeSaving || workerModelSaving || stopping) return;
		const submittedText = inputValue;
		const submittedFiles = files;
		const submittedIds = new Set(submittedFiles.map((item) => item.id));
		const clearSubmittedState = () => {
			setFiles((prev) => {
				for (const item of prev) {
					if (submittedIds.has(item.id) && item.url) URL.revokeObjectURL(item.url);
				}
				return prev.filter((item) => !submittedIds.has(item.id));
			});
			if (currentTextRef.current === submittedText) setInputValue("");
		};

		if (hideSessionControls && submittedFiles.length > 0) {
			toast.error("执行会话暂不支持附件");
			return;
		}
		if (submittedFiles.length === 0) {
			const command = hideSessionControls || hideGoal ? null : submittedText.trim().match(/^\/goal(?:\s+([\s\S]*))?$/i);
			if (command) {
				if (hasGoal) {
					toast.info("当前会话已经是 Goal");
					return;
				}
				onGoalCommand(command[1]?.trim() ?? "");
				clearSubmittedState();
				return;
			}
		}
		void Promise.all(submittedFiles.map(encodeAttachment))
			.then((encoded) => onSend(submittedText.trim(), encoded))
			.then(() => {
				setMentionMatch(null);
				if (draftKey && hydratedDraftKey === draftKey) {
					clearSubmittedChatDraft(draftKey, submittedText, currentTextRef.current, () => localStorage);
					removeSubmittedChatAttachments(draftKey, submittedFiles.flatMap(({ file }) => file ? [file] : []), currentAttachmentsRef.current);
				} else {
					sentBeforeDraftReadyRef.current = true;
				}
				clearSubmittedState();
			})
			.catch((error: unknown) => {
				toast.error(error instanceof Error ? error.message : String(error));
			});
	};

	return (
		<>
			{draftIdentityError ? <div role="alert" className="mb-2 flex items-center gap-2 text-xs text-destructive"><span>草稿身份加载失败；当前输入尚未保存：{draftIdentityError}</span><Button type="button" size="sm" variant="outline" onClick={() => setDraftIdentityRetry((current) => current + 1)}>重试加载草稿</Button></div> : null}
			{mentionMatch !== null && mentionCandidates.length > 0 ? (
				<div className="home-command-menu mb-2 rounded-xl border bg-popover p-1 shadow-lg" role="listbox" aria-label="选择要 @ 的群成员">
					{mentionCandidates.map((item, idx) => (
						<button
							type="button"
							role="option"
							aria-selected={idx === mentionIndex}
							key={item.id}
							className={`flex w-full items-center gap-2.5 rounded-lg px-3 py-2 text-left text-xs ${idx === mentionIndex ? "bg-accent text-accent-foreground" : "hover:bg-muted"}`}
							onMouseDown={(event) => {
								event.preventDefault();
								selectMentionCandidate(item.id);
							}}
						>
							{item.id === "manager" ? <ManagerAvatar size={22} /> : <WorkerAvatar name={item.id} size={22} />}
							<div className="min-w-0 flex-1">
								<div className="flex items-center gap-1.5 font-medium">
									<span>@{item.label}</span>
									{item.busy ? <span className="size-1.5 rounded-full bg-emerald-500" title="执行中" /> : null}
								</div>
								{item.hint ? <div className="truncate text-[11px] text-muted-foreground">{item.hint}</div> : null}
							</div>
						</button>
					))}
				</div>
			) : visibleCommands.length > 0 ? (
				<div className="home-command-menu mb-2 rounded-xl border bg-popover p-1 shadow-lg" role="menu" aria-label="可用命令">
					{visibleCommands.map((command) => (
						<button
							type="button"
							role="menuitem"
							key={`${command.source}:${command.name}`}
							className="flex w-full items-center gap-3 rounded-lg px-3 py-2.5 text-left hover:bg-muted"
							onClick={() => {
								if (command.source === "goal") {
									setInputValue("");
									onGoalCommand("");
								} else {
									chooseSkillCommand(command);
								}
							}}
						>
							<div className="flex size-8 shrink-0 items-center justify-center rounded-lg bg-primary/10 text-primary">{command.source === "goal" ? <TargetIcon className="size-4" /> : <SparklesIcon className="size-4" />}</div>
							<div className="min-w-0 flex-1">
								<div className="truncate font-mono text-sm font-medium">/{command.name}</div>
								<div className="truncate text-xs text-muted-foreground">{command.description || "显式调用这个 Skill"}</div>
							</div>
							<span className="shrink-0 text-[11px] text-muted-foreground">{command.source === "goal" ? "打开" : "填写任务"}</span>
						</button>
					))}
				</div>
			) : null}
			{queuedSlot}
			<input ref={fileInputRef} type="file" multiple className="hidden" aria-label="Upload files" onChange={handleFileInputChange} />
			<form
				className="home-composer w-full"
				onSubmit={handleSubmit}
				onDragOver={(event) => { if (event.dataTransfer?.types?.includes("Files")) event.preventDefault(); }}
				onDrop={(event) => {
					if (event.dataTransfer?.types?.includes("Files")) event.preventDefault();
					if (event.dataTransfer?.files?.length) addFiles(event.dataTransfer.files);
				}}
			>
				<div
					data-slot="input-group"
					role="group"
					className="group/input-group relative flex w-full flex-col overflow-hidden rounded-lg bg-muted/60 transition-[color,box-shadow] outline-none has-[[data-slot=input-group-control]:focus-visible]:ring-2 has-[[data-slot=input-group-control]:focus-visible]:ring-ring/40"
				>
					{groupMentions && (groupMentions.selectedIds.length > 0 || groupMentions.warning) ? (
						<div className="flex w-full flex-wrap items-center gap-1.5 px-3 pt-2.5">
							{groupMentions.selectedIds.map((id) => {
								const member = groupMentions.members.find((m) => m.id === id);
								return (
									<span key={id} className="inline-flex items-center gap-1 rounded-full bg-primary/10 px-2 py-0.5 text-[11px] font-medium text-foreground">
										<span>@{member?.label ?? id}</span>
										<button type="button" className="text-muted-foreground hover:text-foreground" aria-label={`移除 @${member?.label ?? id}`} onClick={() => groupMentions.onToggle(id)}>
											<XIcon className="size-3" />
										</button>
									</span>
								);
							})}
							{groupMentions.selectedIds.length > 1 ? <span className="text-[11px] text-muted-foreground">并行执行、各自汇报</span> : null}
							{groupMentions.warning ? <span className="text-[11px] text-amber-600 dark:text-amber-400">{groupMentions.warning}</span> : null}
						</div>
					) : null}
					{files.length > 0 ? (
						<div className="flex w-full flex-wrap items-center gap-2 p-3">
							{files.map((attachment) => {
								const isImage = Boolean(attachment.mediaType?.startsWith("image/") && attachment.url);
								const label = attachment.filename || (isImage ? "Image" : "Attachment");
								return (
									<div key={attachment.id} title={attachment.mediaType ? `${label} (${attachment.mediaType})` : label} className="group bg-muted hover:bg-accent hover:text-accent-foreground relative flex h-8 max-w-52 items-center gap-1.5 rounded-md px-1.5 text-sm font-medium transition-all select-none">
										<div className="relative size-5 shrink-0">
											<div className="bg-background absolute inset-0 flex size-5 items-center justify-center overflow-hidden rounded transition-opacity group-hover:opacity-0">
												{isImage ? (
													// eslint-disable-next-line @next/next/no-img-element
													<img alt={label} className="size-5 object-cover" height={20} width={20} src={attachment.url} />
												) : (
													<div className="text-muted-foreground flex size-5 items-center justify-center"><PaperclipIcon className="size-3" /></div>
												)}
											</div>
											<Button
												aria-label="Remove attachment"
												className="absolute inset-0 size-5 cursor-pointer rounded p-0 opacity-0 transition-opacity group-hover:pointer-events-auto group-hover:opacity-100 [&>svg]:size-2.5"
												onClick={(e) => { e.stopPropagation(); removeFile(attachment.id); }}
												type="button"
												variant="ghost"
											>
												<XIcon /><span className="sr-only">Remove</span>
											</Button>
										</div>
										<span className="flex-1 truncate">{label}</span>
									</div>
								);
							})}
						</div>
					) : null}
					<Textarea
						ref={textareaRef}
						data-slot="input-group-control"
						name="message"
						value={inputValue}
						placeholder={placeholder ?? (groupMentions ? "发消息，输入 @ 选择成员（可多选并行），或输入 / 调用命令" : "发消息，或输入 / 调用命令")}
						className="home-composer-textarea field-sizing-content max-h-48 min-h-16 flex-1 resize-none rounded-none border-0 bg-transparent py-3 shadow-none focus-visible:ring-0 dark:bg-transparent"
						onCompositionStart={() => { isComposingRef.current = true; }}
						onCompositionEnd={(event) => {
							isComposingRef.current = false;
							syncMentionFromCursor(event.currentTarget.value, event.currentTarget.selectionStart);
						}}
						onChange={(event) => {
							setInputValue(event.currentTarget.value);
							syncMentionFromCursor(event.currentTarget.value, event.currentTarget.selectionStart);
						}}
						onClick={(event) => syncMentionFromCursor(event.currentTarget.value, event.currentTarget.selectionStart)}
						onKeyUp={(event) => {
							if (["ArrowLeft", "ArrowRight", "Home", "End"].includes(event.key)) {
								syncMentionFromCursor(event.currentTarget.value, event.currentTarget.selectionStart);
							}
						}}
						onKeyDown={handleKeyDown}
						onPaste={handlePaste}
					/>
					<div
						role="group"
						data-slot="input-group-addon"
						data-align="block-end"
						className="order-last flex h-auto w-full items-center justify-between gap-1 px-3 pb-3 text-sm font-medium text-muted-foreground select-none"
					>
						<div className="flex items-center gap-1">
							{hideSessionControls ? null : (
								<Button type="button" size="icon" variant="ghost" className="size-8" onClick={() => fileInputRef.current?.click()} aria-label="添加附件" title="添加附件（最多 5 个，每个 8MB）">
									<PaperclipIcon className="size-4" />
								</Button>
							)}
							{groupMentions ? (
								<DropdownMenu>
									<DropdownMenuTrigger asChild>
										<Button type="button" size="sm" variant="ghost" className="h-8 gap-1 px-2 text-xs text-muted-foreground" aria-label="选择要 @ 的群成员" title="@ 群成员（默认发送给 Manager，可多选并行）">
											<AtSignIcon className="size-3.5" />
											{groupMentions.selectedIds.length > 0 ? <span>{groupMentions.selectedIds.length}</span> : null}
										</Button>
									</DropdownMenuTrigger>
									<DropdownMenuContent className="min-w-52" align="start" sideOffset={8}>
										{groupMentions.members.map((member) => {
											const selected = member.id === "manager"
												? (groupMentions.selectedIds.length === 0 || groupMentions.selectedIds.includes("manager"))
												: groupMentions.selectedIds.includes(member.id);
											return (
												<DropdownMenuItem key={member.id} onSelect={(event) => { event.preventDefault(); groupMentions.onToggle(member.id); }} className="flex items-center gap-2 text-xs">
													{member.id === "manager" ? <ManagerAvatar size={18} /> : <WorkerAvatar name={member.id} size={18} />}
													<span className="min-w-0 flex-1 truncate">{member.id === "manager" ? "Manager（默认）" : `@${member.label}`}</span>
													{member.busy ? <span className="size-1.5 rounded-full bg-emerald-500" title="执行中" /> : null}
													{selected ? <CheckIcon className="size-3.5 text-primary" /> : null}
												</DropdownMenuItem>
											);
										})}
									</DropdownMenuContent>
								</DropdownMenu>
							) : null}
							<Button
								type="button"
								size="sm"
								variant="ghost"
								onClick={onOpenWorkspace}
								aria-label={`切换运行目录，当前${workspaceLabel}`}
								title={`当前运行目录：${workspacePath}`}
								className={`h-8 max-w-44 gap-1.5 px-2 text-xs ${workspaceAvailable ? "text-muted-foreground" : "text-destructive hover:text-destructive"}`}
							>
								<FolderGit2Icon className="size-3.5" />
								<span className="truncate">{workspaceLabel}</span>
							</Button>
							{hideSessionControls || !sessionId ? null : <SessionKnowledgePicker sessionId={sessionId} disabled={disabled || stopAvailable || stopping} onSavingChange={setKnowledgeSaving} />}
						</div>
						<span className="home-composer-status">{stopping ? "正在停止…" : effectiveStopAvailable ? (busyHint ?? "") : sending ? "发送中…" : (queueHint ?? "")}</span>
						<div className="home-composer-send">
							{contextUsage ? <ContextUsageBadge usage={contextUsage} /> : null}
							{hideSessionControls || !sessionId ? null : directWorkerModel ? (
								<WorkerModelPicker key={`${sessionId}:${directWorkerModel.name}`} sessionId={sessionId} workerName={directWorkerModel.name} disabled={disabled || sending || stopping} onSavingChange={setWorkerModelSaving} />
							) : (
								<>
									<SessionModelPicker sessionId={sessionId} sessionModel={sessionModel} onChanged={onModelChanged} />
									<SessionThinkingPicker sessionId={sessionId} sessionModel={sessionModel} sessionThinkingLevel={sessionThinkingLevel} onChanged={onThinkingChanged} />
								</>
							)}
							<Button
								type="submit"
								size="icon-sm"
								variant="default"
								className="size-8 p-0 shadow-none"
								disabled={stopping || (!effectiveStopAvailable && (disabled || knowledgeSaving || workerModelSaving || !canSend))}
								aria-label={stopping ? "正在停止" : effectiveStopAvailable ? "停止" : "发送"}
								onClick={(e) => {
									if (effectiveStopAvailable && !stopping) {
										e.preventDefault();
										void onStop();
									}
								}}
							>
								{effectiveStopAvailable ? <SquareIcon className="size-4" /> : sending ? <Loader2Icon className="size-4 animate-spin" /> : <ArrowUpIcon className="size-4" />}
							</Button>
						</div>
					</div>
				</div>
			</form>
		</>
	);
}

export function Composer({ stats, statsVisible = true, scrollButtonHostRef, ...props }: ComposerProps) {
	const wrapRef = useRef<HTMLDivElement>(null);
	useEffect(() => {
		const el = wrapRef.current;
		const host = el?.closest<HTMLElement>(".home-session-chat");
		if (!el || !host) return;
		let prevHeight = 0;
		const syncHeight = () => {
			const nextHeight = Math.ceil(el.getBoundingClientRect().height);
			if (nextHeight <= 0 || nextHeight === prevHeight) return;
			const delta = prevHeight > 0 ? nextHeight - prevHeight : 0;
			const scroller = host.querySelector<HTMLElement>(".conversation-scroll-viewport");
			const wasNearBottom = scroller ? (scroller.scrollHeight - scroller.clientHeight - scroller.scrollTop) <= 80 : false;
			prevHeight = nextHeight;
			host.style.setProperty("--home-composer-height", `${nextHeight}px`);
			if (delta > 0 && scroller && wasNearBottom) {
				requestAnimationFrame(() => { scroller.scrollTop += delta; });
			}
		};
		syncHeight();
		if (typeof ResizeObserver === "undefined") return;
		const observer = new ResizeObserver(syncHeight);
		observer.observe(el);
		return () => {
			observer.disconnect();
			host.style.removeProperty("--home-composer-height");
		};
	}, []);
	return (
		<div ref={wrapRef} className="home-composer-wrap">
			{/* composer 是绝对定位的悬浮层，统计条放层内才不会被它盖住。 */}
			<ChatStatsBar stats={stats ?? null} visible={statsVisible} />
			<div className="home-composer-inner">
				<div ref={scrollButtonHostRef} className="home-scroll-to-bottom-host" />
				<ComposerInner key={props.draftScope} {...props} />
			</div>
		</div>
	);
}
