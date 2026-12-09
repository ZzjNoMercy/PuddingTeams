"use client";

import { useRef, useState } from "react";
import { toast } from "sonner";
import { BrainCircuitIcon, CheckIcon, ChevronDownIcon } from "lucide-react";
import { Button } from "@/components/ui/button";
import {
	DropdownMenu,
	DropdownMenuContent,
	DropdownMenuItem,
	DropdownMenuSub,
	DropdownMenuSubContent,
	DropdownMenuSubTrigger,
	DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { setSessionModel, setSessionThinkingLevel } from "@/lib/api";
import { useModelCatalog } from "@/lib/model-catalog";
import { setPreferredModel } from "@/lib/model-pref";
import type { ModelSummary } from "@/lib/types";
import { ModelConnectionDetails } from "./model-connection-details";

export const THINKING_UNGRADED_NOTE = "该模型只支持思考开/关，各档在链路上无差别。";

/** 指针关闭下拉后主动 blur trigger，键盘关闭保留焦点（无障碍要求）。 */
export function useDropdownTriggerBlur() {
	const triggerRef = useRef<HTMLButtonElement>(null);
	const interactionRef = useRef<"pointer" | "keyboard" | null>(null);
	return {
		triggerRef,
		triggerInteractionProps: {
			onPointerDown: () => { interactionRef.current = "pointer" as const; },
			onKeyDown: () => { interactionRef.current = "keyboard" as const; },
		},
		onCloseAutoFocus: (event: Event) => {
			if (interactionRef.current === "pointer") {
				event.preventDefault();
				triggerRef.current?.blur();
			}
			interactionRef.current = null;
		},
	};
}

export function ProviderModelSubmenus({ models, value, onSelect }: {
	models: ModelSummary[];
	value?: string;
	onSelect: (modelId: string) => void;
}) {
	const byProvider = new Map<string, ModelSummary[]>();
	for (const model of models) {
		const group = byProvider.get(model.provider) ?? [];
		group.push(model);
		byProvider.set(model.provider, group);
	}
	return (
		<>
			{[...byProvider.entries()].map(([provider, providerModels]) => (
				<DropdownMenuSub key={provider}>
					<DropdownMenuSubTrigger className="model-picker-provider-item">
						<span className="min-w-0 flex-1 truncate">{provider}</span>
						{providerModels.some((model) => model.id === value) ? <span className="model-picker-provider-active" aria-label="当前 Provider" /> : null}
					</DropdownMenuSubTrigger>
					<DropdownMenuSubContent className="model-picker-submenu" sideOffset={8}>
						{providerModels.map((model) => (
							<DropdownMenuItem key={model.id} className="model-picker-item" onSelect={() => onSelect(model.id)}>
								<span className="min-w-0 flex-1 truncate">{model.name}</span>
								{model.id === value ? <CheckIcon className="model-picker-check size-4" /> : null}
							</DropdownMenuItem>
						))}
					</DropdownMenuSubContent>
				</DropdownMenuSub>
			))}
		</>
	);
}

export function ThinkingLevelItems({ levels, value, graded, defaultOption, footerNote, onSelect }: {
	levels: readonly string[];
	value?: string;
	graded: boolean;
	defaultOption?: { label: string; checked?: boolean; onSelect: () => void };
	footerNote?: string;
	onSelect: (level: string) => void;
}) {
	return (
		<>
			{defaultOption ? (
				<DropdownMenuItem className="model-picker-item" onSelect={defaultOption.onSelect}>
					<span className="min-w-0 flex-1 truncate">{defaultOption.label}</span>
					{defaultOption.checked ? <CheckIcon className="ml-auto size-4" /> : null}
				</DropdownMenuItem>
			) : null}
			{levels.map((level) => (
				<DropdownMenuItem key={level} className="model-picker-item" onSelect={() => onSelect(level)}>
					<span className="min-w-0 flex-1 truncate">{level}</span>
					{level === value ? <CheckIcon className="model-picker-check size-4" /> : null}
				</DropdownMenuItem>
			))}
			{footerNote ? <div className="thinking-picker-note">{footerNote}</div> : null}
			{graded ? null : <div className="thinking-picker-note">{THINKING_UNGRADED_NOTE}</div>}
		</>
	);
}

export function SessionModelPicker({ sessionId, sessionModel, onChanged }: {
	sessionId: string;
	sessionModel?: string;
	onChanged?: (sessionId: string, model: string) => void;
}) {
	const { models, modelsError, reload } = useModelCatalog();
	const [pending, setPending] = useState(false);
	const pendingRef = useRef(false);
	const [value, setValue] = useState<string>(sessionModel ?? "");
	const [prevSessionModel, setPrevSessionModel] = useState(sessionModel);
	if (sessionModel !== prevSessionModel) {
		setPrevSessionModel(sessionModel);
		setValue(sessionModel ?? "");
	}

	const handleChange = async (ref: string) => {
		if (pendingRef.current || ref === value) return;
		pendingRef.current = true;
		setPending(true);
		try {
			const confirmed = await setSessionModel(sessionId, ref);
			setValue(confirmed);
			setPreferredModel(confirmed);
			onChanged?.(sessionId, confirmed);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		} finally {
			pendingRef.current = false;
			setPending(false);
		}
	};

	if (modelsError) return <Button type="button" variant="ghost" className="model-picker-trigger h-8 px-2 text-xs text-destructive" onClick={reload} title={modelsError}>模型列表不可用 · 重试</Button>;
	if (models === null) return <Button type="button" variant="ghost" className="model-picker-trigger h-8 px-2 text-xs" disabled>正在读取模型…</Button>;
	if (models.length === 0) return <Button type="button" variant="ghost" className="model-picker-trigger h-8 px-2 text-xs" disabled>{value ? `当前模型：${value}（目录无可选项）` : "暂无模型"}</Button>;

	const selectedModel = models.find((model) => model.id === value);
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button type="button" variant="ghost" className="model-picker-trigger h-8 w-auto gap-1 px-2 text-xs" disabled={pending} aria-busy={pending} title={`当前会话：${value || "尚未确认"}${selectedModel?.baseUrl ? `\n配置端点：${selectedModel.baseUrl}` : ""}`} aria-label={`当前会话模型：${value || "尚未确认"}`}>
					{value ? <span className="model-provider-badge">{selectedModel?.provider ?? value.split("/")[0]}</span> : null}
					<span className="max-w-44 truncate">{pending ? "正在切换模型…" : selectedModel?.name ?? (value ? `当前模型：${value}` : "选择模型")}</span>
					<ChevronDownIcon className="size-3.5 opacity-55" />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent className="model-picker-menu" align="start" sideOffset={8}>
				<ModelConnectionDetails model={selectedModel} modelRef={value} />
				<ProviderModelSubmenus models={models} value={value} onSelect={(id) => void handleChange(id)} />
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function SessionThinkingPicker({ sessionId, sessionModel, sessionThinkingLevel, onChanged }: {
	sessionId: string;
	sessionModel?: string;
	sessionThinkingLevel?: string;
	onChanged?: (sessionId: string, level: string) => void;
}) {
	const { find, levelsFor, gradedFor } = useModelCatalog();
	const [pending, setPending] = useState(false);
	const pendingRef = useRef(false);
	const [value, setValue] = useState<string>(sessionThinkingLevel ?? "");
	const [prev, setPrev] = useState(sessionThinkingLevel);
	if (sessionThinkingLevel !== prev) {
		setPrev(sessionThinkingLevel);
		setValue(sessionThinkingLevel ?? "");
	}

	const currentModel = find(sessionModel);
	if (currentModel && currentModel.reasoning === false) return null;
	const levels = levelsFor(sessionModel);
	const graded = gradedFor(sessionModel);

	const handleChange = async (level: string) => {
		if (pendingRef.current || level === value) return;
		pendingRef.current = true;
		setPending(true);
		try {
			const confirmed = await setSessionThinkingLevel(sessionId, level);
			setValue(confirmed);
			onChanged?.(sessionId, confirmed);
		} catch (error) {
			toast.error(error instanceof Error ? error.message : String(error));
		} finally {
			pendingRef.current = false;
			setPending(false);
		}
	};

	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<Button type="button" variant="ghost" className="model-picker-trigger thinking-picker-trigger h-8 w-auto gap-1 px-2 text-xs" disabled={pending} aria-busy={pending} aria-label={`思考强度：${value || "未设置"}`} title={`思考强度（仅当前会话）：${value || "未设置"}。档位为 pi 原生枚举，各 provider 的实际强度语义以服务商文档为准。${graded ? "" : THINKING_UNGRADED_NOTE}`}>
					<BrainCircuitIcon className="size-3.5 opacity-55" />
					<span className="max-w-20 truncate">{pending ? "切换中…" : value || "思考强度"}</span>
					<ChevronDownIcon className="size-3.5 opacity-55" />
				</Button>
			</DropdownMenuTrigger>
			<DropdownMenuContent className="model-picker-menu thinking-picker-menu" align="start" sideOffset={8}>
				<ThinkingLevelItems levels={levels} value={value} graded={graded} onSelect={(level) => void handleChange(level)} />
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function WorkbenchModelPicker({ value, disabled, onChange }: { value: string; disabled: boolean; onChange: (modelRef: string) => void }) {
	const { models, modelsError, reload } = useModelCatalog();
	const selectedName = value ? models?.find((model) => model.id === value)?.name : undefined;
	const label = !value ? "默认模型" : selectedName ?? (models === null ? "正在读取模型…" : value);
	const { triggerRef, triggerInteractionProps, onCloseAutoFocus } = useDropdownTriggerBlur();
	return (
		<DropdownMenu onOpenChange={(open) => { if (open && modelsError) reload(); }}>
			<DropdownMenuTrigger asChild>
				<button ref={triggerRef} {...triggerInteractionProps} type="button" className="m1-workbench-model" disabled={disabled} aria-label={`首发模型：${label}`}>
					<span>{label}</span><ChevronDownIcon size={13} />
				</button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="m1-workbench-model-menu" onCloseAutoFocus={onCloseAutoFocus}>
				<DropdownMenuItem onSelect={() => onChange("")}>默认模型</DropdownMenuItem>
				{models === null ? <DropdownMenuItem disabled>正在读取模型…</DropdownMenuItem> : modelsError ? <DropdownMenuItem disabled>模型列表不可用，重新打开重试</DropdownMenuItem> : models.map((model) => (
					<DropdownMenuItem key={model.id} onSelect={() => onChange(model.id)}>
						<span className="m1-workbench-model-item"><strong>{model.name}</strong><small>{model.id}</small></span>
					</DropdownMenuItem>
				))}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}

export function WorkbenchThinkingPicker({ modelRef, value, disabled, onChange }: { modelRef: string; value: string; disabled: boolean; onChange: (level: string) => void }) {
	const { find, levelsFor, gradedFor } = useModelCatalog();
	const { triggerRef, triggerInteractionProps, onCloseAutoFocus } = useDropdownTriggerBlur();
	const currentModel = find(modelRef);
	if (currentModel && currentModel.reasoning === false) return null;
	const levels = levelsFor(modelRef);
	const graded = gradedFor(modelRef);
	return (
		<DropdownMenu>
			<DropdownMenuTrigger asChild>
				<button ref={triggerRef} {...triggerInteractionProps} type="button" className="m1-workbench-thinking" disabled={disabled} aria-label={`思考强度：${value || "跟随默认"}`} title={`思考强度（仅本次新工作）：${value || "跟随默认"}。档位为 pi 原生枚举，各 provider 的实际强度语义以服务商文档为准。${graded ? "" : THINKING_UNGRADED_NOTE}`}>
					<BrainCircuitIcon size={14} /><span>{value || "默认强度"}</span><ChevronDownIcon size={13} />
				</button>
			</DropdownMenuTrigger>
			<DropdownMenuContent align="end" className="m1-workbench-thinking-menu" onCloseAutoFocus={onCloseAutoFocus}>
				<DropdownMenuItem onSelect={() => onChange("")}>默认强度</DropdownMenuItem>
				{levels.map((level) => (
					<DropdownMenuItem key={level} onSelect={() => onChange(level)}>
						<span className="m1-workbench-model-item"><strong>{level}</strong></span>
					</DropdownMenuItem>
				))}
				{graded ? null : <div className="thinking-picker-note">{THINKING_UNGRADED_NOTE}</div>}
			</DropdownMenuContent>
		</DropdownMenu>
	);
}
