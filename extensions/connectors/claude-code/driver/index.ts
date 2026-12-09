import { randomUUID } from "node:crypto";
import { readFile } from "node:fs/promises";
import { homedir } from "node:os";
import path from "node:path";
import type {
	AgentDriver,
	AgentEvent,
	ContinueInput,
	DriverCapabilities,
	DriverConfigOption,
	InvocationContext,
	ProbeResult,
	RespondInput,
	RunInput,
	RuntimeModelSettings,
} from "@puddingteams/pwcp/types";
import {
	nonEmptyString,
	probeSpawnCli,
	runSpawnJsonlCli,
	stderrSummary,
	unsupportedRespondEvent,
} from "@puddingteams/pwcp/cli-driver";
import { ClaudeCodeEventReducer, CLAUDE_CODE_CAPABILITIES } from "../core/claude-code-normalize.js";

export type ClaudePermissionMode = "default" | "acceptEdits" | "plan" | "bypassPermissions";

export interface ClaudeCodeDriverOptions {
	/** 可执行文件名/路径（默认 "claude"）。 */
	command?: string;
	/** 模型（--model）；留空用 claude 默认。 */
	model?: string;
	effort?: string;
	/**
	 * 权限模式（--permission-mode）。房间 worker 无人值守，默认
	 * bypassPermissions；该模式绕过 Claude 自身权限确认，cwd 不是强制沙箱。
	 */
	permissionMode?: ClaudePermissionMode;
	/** 追加系统提示（--append-system-prompt）。 */
	systemPrompt?: string;
	/** 工具白名单（--allowedTools），如 "Bash(git *) Edit"。 */
	allowedTools?: string;
	/** 单次 run/continue 超时。 */
	timeoutMs?: number;
}

type ClaudeSettings = {
	availableModels?: unknown;
	model?: unknown;
	modelOverrides?: unknown;
	env?: unknown;
};

const CLAUDE_MODEL_ALIASES: Array<{ value: string; label: string; family?: "OPUS" | "SONNET" | "HAIKU" }> = [
	{ value: "best", label: "Best", family: "OPUS" },
	{ value: "sonnet", label: "Sonnet", family: "SONNET" },
	{ value: "opus", label: "Opus", family: "OPUS" },
	{ value: "haiku", label: "Haiku", family: "HAIKU" },
	{ value: "sonnet[1m]", label: "Sonnet · 1M", family: "SONNET" },
	{ value: "opus[1m]", label: "Opus · 1M", family: "OPUS" },
	{ value: "opusplan", label: "Opus Plan" },
];

function recordOf(value: unknown): Record<string, unknown> {
	return value && typeof value === "object" && !Array.isArray(value) ? value as Record<string, unknown> : {};
}

function stringsOf(value: unknown): string[] {
	return Array.isArray(value)
		? value.filter((item): item is string => typeof item === "string" && Boolean(item.trim())).map((item) => item.trim())
		: [];
}

async function readSettings(file: string): Promise<ClaudeSettings | undefined> {
	try {
		return recordOf(JSON.parse(await readFile(file, "utf8"))) as ClaudeSettings;
	} catch {
		return undefined;
	}
}

/**
 * Claude Code CLI Driver（§4/§8.1，spawn + stream-json 流式）。
 *
 * - run      → claude -p <message> --output-format stream-json --verbose
 *              --session-id <uuid> [options]   （sessionHandle 由 Driver 生成）
 * - continue → claude -p <message> … --resume <sessionHandle> [options]
 * - cancel   → 无上游取消命令，依赖 spawnWorker 的 SIGTERM→SIGKILL（no-op）
 * - respond  → 不支持：headless -p 没有跨进程审批（interactionKinds: []）
 *
 * stream-json 必须配 --verbose（CLI 约束）。边界以 result 事件为准；
 * 进程退出码非零或缺 result 事件都归一为可解释 failed。
 */
export class ClaudeCodeDriver implements AgentDriver {
	readonly id = "claude-code";

	constructor(private readonly opts: ClaudeCodeDriverOptions = {}) {}

	async capabilities(): Promise<DriverCapabilities> {
		return CLAUDE_CODE_CAPABILITIES;
	}

	private cmd(): string {
		return this.opts.command ?? "claude";
	}

	/**
	 * Claude Code has an interactive /model picker but no stable headless list
	 * command. Mirror its documented aliases and local model policy/configuration;
	 * Claude remains the authority that validates account/provider availability.
	 */
	async listConfigOptions(field: string, ctx: InvocationContext): Promise<DriverConfigOption[]> {
		if (field !== "model") return [];
		const cwd = ctx.cwd ?? process.cwd();
		const configDir = ctx.env?.CLAUDE_CONFIG_DIR?.trim()
			|| path.join(ctx.env?.HOME?.trim() || homedir(), ".claude");
		const files = [...new Set([
			path.join(configDir, "settings.json"),
			path.join(cwd, ".claude", "settings.json"),
			path.join(cwd, ".claude", "settings.local.json"),
		])];
		const settings = (await Promise.all(files.map(readSettings))).filter((item): item is ClaudeSettings => Boolean(item));
		const hasAllowlist = settings.some((item) => Array.isArray(item.availableModels));
		const allowed = [...new Set(settings.flatMap((item) => stringsOf(item.availableModels)))];
		const overrides = Object.assign({}, ...settings.map((item) => recordOf(item.modelOverrides))) as Record<string, unknown>;
		const settingsEnv = Object.assign({}, ...settings.map((item) => recordOf(item.env))) as Record<string, unknown>;
		const env: Record<string, string | undefined> = {};
		for (const [key, value] of Object.entries(settingsEnv)) if (typeof value === "string") env[key] = value;
		for (const [key, value] of Object.entries(ctx.env ?? {})) if (typeof value === "string") env[key] = value;
		const configuredDefault = [...settings].reverse().find((item) => typeof item.model === "string")?.model;
		const initialModel = env.ANTHROPIC_MODEL?.trim() || (typeof configuredDefault === "string" ? configuredDefault.trim() : "");
		const values = hasAllowlist ? allowed : CLAUDE_MODEL_ALIASES.map((alias) => alias.value);
		if (!hasAllowlist) {
			for (const value of [env.ANTHROPIC_MODEL, env.ANTHROPIC_CUSTOM_MODEL_OPTION, ...Object.keys(overrides)]) {
				if (value?.trim() && !values.includes(value.trim())) values.push(value.trim());
			}
		}

		return values.map((value) => {
			const alias = CLAUDE_MODEL_ALIASES.find((item) => item.value === value);
			const familyTarget = alias?.family ? env[`ANTHROPIC_DEFAULT_${alias.family}_MODEL`]?.trim() : undefined;
			const familyName = alias?.family ? env[`ANTHROPIC_DEFAULT_${alias.family}_MODEL_NAME`]?.trim() : undefined;
			const override = typeof overrides[value] === "string" ? overrides[value].trim() : undefined;
			const isCustom = value === env.ANTHROPIC_CUSTOM_MODEL_OPTION?.trim();
			const customName = isCustom ? env.ANTHROPIC_CUSTOM_MODEL_OPTION_NAME?.trim() : undefined;
			const target = override || familyTarget;
			return {
				value,
				label: customName || (alias ? `${alias.label}${familyName || target ? ` · ${familyName || target}` : ""}` : value),
				description: isCustom
					? env.ANTHROPIC_CUSTOM_MODEL_OPTION_DESCRIPTION?.trim() || "Claude Code 自定义模型"
					: target ? `${value} 由 Claude Code 映射到 ${target}` : undefined,
				isDefault: Boolean(initialModel && (initialModel === value || initialModel === target)),
			};
		});
	}

	private optionArgs(settings?: RuntimeModelSettings): string[] {
		const args = ["--output-format", "stream-json", "--verbose", "--permission-mode", this.opts.permissionMode ?? "bypassPermissions"];
		const model = settings?.model ?? this.opts.model;
		const effort = settings?.effort ?? this.opts.effort;
		if (model) args.push("--model", model);
		if (effort) args.push("--effort", effort);
		if (this.opts.systemPrompt) args.push("--append-system-prompt", this.opts.systemPrompt);
		if (this.opts.allowedTools) args.push("--allowedTools", this.opts.allowedTools);
		return args;
	}

	private async runCli(args: string[], ctx: InvocationContext): Promise<AgentEvent> {
		const reducer = new ClaudeCodeEventReducer();
		return runSpawnJsonlCli({
			agentId: this.id,
			command: this.cmd(),
			args,
			ctx,
			timeoutMs: this.opts.timeoutMs,
			onJsonLine: (raw) => {
				const progress = reducer.push(raw);
				if (progress) ctx.onUpdate?.(progress, { streaming: true });
			},
			resolveBoundary: (res) => {
				const boundary = reducer.boundary(this.id);
				if (!boundary || res.exitCode !== 0) {
					return {
						type: "failed",
						result: {
							agentId: this.id,
							status: "failed",
							errorCode: res.exitCode === 0 ? "protocol_error" : "worker_failed",
							error: `claude 退出码 ${res.exitCode}，未收到 result 边界事件${stderrSummary(res.stderr)}`,
							// 退出码 2 是 CLI 参数/用法错误，重试无意义。
							recoverable: res.exitCode !== 2,
						},
					};
				}
				return boundary;
			},
		});
	}

	async *run(input: RunInput, ctx: InvocationContext): AsyncIterable<AgentEvent> {
		ctx.onUpdate?.("worker 正在执行…", { running: true });
		// sessionHandle 由 Driver 生成（--session-id），boundary 的 init/result
		// 事件会带回同一个 id 作交叉验证。
		const sessionId = randomUUID();
		yield { type: "started", sessionHandle: sessionId };
		yield await this.runCli(["-p", input.message, ...this.optionArgs(input.options?.runtimeModel), "--session-id", sessionId], ctx);
	}

	async *continue(input: ContinueInput, ctx: InvocationContext): AsyncIterable<AgentEvent> {
		ctx.onUpdate?.("worker 正在续接会话…", { running: true });
		yield { type: "started", sessionHandle: input.sessionHandle };
		yield await this.runCli(["-p", input.message, ...this.optionArgs(input.options?.runtimeModel), "--resume", input.sessionHandle], ctx);
	}

	async *respond(input: RespondInput, _ctx: InvocationContext): AsyncIterable<AgentEvent> {
		yield unsupportedRespondEvent(this.id, input.runHandle, "Claude Code headless 不支持跨进程审批（无 respond 能力）");
	}

	async cancel(_input: { runHandle: string }, _ctx: InvocationContext): Promise<void> {
		// 无上游取消命令；运行时取消经 AbortSignal → SIGTERM→SIGKILL。
	}

	async probe(ctx: InvocationContext): Promise<ProbeResult> {
		return probeSpawnCli({
			command: this.cmd(),
			env: ctx.env,
			capabilities: CLAUDE_CODE_CAPABILITIES,
			notDetectedMessage: "Claude Code CLI 未检测到",
			fixAction: "安装 Claude Code 并完成 claude 登录",
		});
	}
}

const PERMISSION_MODES: ClaudePermissionMode[] = ["default", "acceptEdits", "plan", "bypassPermissions"];

function permissionModeOf(value: unknown): ClaudePermissionMode | undefined {
	return typeof value === "string" && (PERMISSION_MODES as string[]).includes(value) ? (value as ClaudePermissionMode) : undefined;
}

/**
 * Driver 工厂（Driver SPI 入口）：同一 Connector 多 Agent 实例（§9.3.7），
 * 每实例一份 config。ExtensionRegistry 加载 entry 时识别此导出。
 */
export function createDriver(config: Record<string, unknown>): AgentDriver {
	return new ClaudeCodeDriver({
		command: nonEmptyString(config.command),
		model: nonEmptyString(config.model),
		effort: nonEmptyString(config.effort),
		permissionMode: permissionModeOf(config.permissionMode),
		systemPrompt: nonEmptyString(config.systemPrompt),
		allowedTools: nonEmptyString(config.allowedTools),
	});
}
