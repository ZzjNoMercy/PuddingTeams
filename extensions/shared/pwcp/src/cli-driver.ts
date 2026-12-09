import { gitBaseline, observeGitArtifacts } from "./observe.js";
import { spawnWorker, type SpawnResult } from "./spawn.js";
import type { AgentEvent, DriverCapabilities, InvocationContext, ProbeResult } from "./types.js";

export function nonEmptyString(value: unknown): string | undefined {
	return typeof value === "string" && value.trim() ? value.trim() : undefined;
}

/** 有界的 stderr 诊断摘要（截断 + 脱敏）。 */
export function stderrSummary(stderr: string): string {
	if (!stderr.trim()) return "";
	const max = 400;
	let s = stderr.trim().slice(0, max);
	s = s.replace(/\b(?:token|sk-)[a-zA-Z0-9_\-\.]{6,}\b/gi, "[redacted]");
	s = s.replace(/\b(?:OPENAI_API_KEY|ANTHROPIC_API_KEY|Authorization)\s*[:=]\s*"?[^\s"\]]+/gi, "$1=[redacted]");
	return `：${s}${stderr.length > max ? "…" : ""}`;
}

export function unsupportedRespondEvent(agentId: string, runHandle: string, error: string): AgentEvent {
	return {
		type: "failed",
		result: { agentId, status: "failed", runHandle, errorCode: "interaction_unsupported", error, recoverable: false },
	};
}

export interface ProbeSpawnCliOptions {
	command: string;
	args?: string[];
	env: NodeJS.ProcessEnv;
	capabilities: DriverCapabilities;
	notDetectedMessage: string;
	fixAction: string;
	timeoutMs?: number;
}

export async function probeSpawnCli(opts: ProbeSpawnCliOptions): Promise<ProbeResult> {
	const res = await spawnWorker({
		command: opts.command,
		args: opts.args ?? ["--version"],
		env: opts.env,
		timeoutMs: opts.timeoutMs ?? 15_000,
	});
	const detected = res.exitCode !== -1 && !res.spawnError;
	const versionMatch = res.stdout.trim().match(/(\d+\.\d+\.\d+)/);
	return {
		extensionInstalled: true,
		extensionVersion: undefined,
		detected,
		configured: detected,
		authenticated: "unknown",
		enabled: true,
		compatibility: detected ? "supported" : "unknown",
		upstreamVersion: versionMatch?.[1],
		version: undefined,
		transport: "spawn",
		capabilities: opts.capabilities,
		issues: detected ? [] : [{ code: "not_detected", message: opts.notDetectedMessage, fixAction: opts.fixAction }],
	};
}

export interface RunSpawnJsonlCliOptions {
	agentId: string;
	command: string;
	args: string[];
	ctx: InvocationContext;
	timeoutMs?: number;
	onJsonLine: (raw: unknown) => void;
	resolveBoundary: (res: SpawnResult) => AgentEvent;
}

/**
 * spawn + JSONL CLI Driver 公共执行骨架：
 * 任务前 git 基线 → spawnWorker 流式 JSONL → 统一故障边界归一化 → observe 轨产物收集。
 */
export async function runSpawnJsonlCli(opts: RunSpawnJsonlCliOptions): Promise<AgentEvent> {
	const { agentId, command, args, ctx, onJsonLine, resolveBoundary } = opts;
	const cwd = ctx.cwd ?? process.cwd();
	const timeoutMs = opts.timeoutMs ?? ctx.timeouts?.activeMs ?? 900_000;
	const startupMs = ctx.timeouts?.startupMs ?? 30_000;
	const baseline = await gitBaseline(cwd, ctx.env);
	const res = await spawnWorker({
		command,
		args,
		env: ctx.env,
		cwd,
		signal: ctx.signal,
		timeoutMs,
		startupMs,
		jsonl: true,
		onJsonLine,
	});
	if (res.outputLimitExceeded) {
		return {
			type: "failed",
			result: { agentId, status: "failed", errorCode: "output_limit", error: "worker stdout 超出上限", recoverable: false },
		};
	}
	if (res.timedOut) {
		return {
			type: "failed",
			result: {
				agentId,
				status: "failed",
				errorCode: "timeout",
				error: `worker 超时（${Math.round(timeoutMs / 1000)}s）`,
				recoverable: false,
			},
		};
	}
	if (res.killed) {
		return {
			type: "failed",
			result: { agentId, status: "cancelled", errorCode: "cancelled", error: "任务已取消", recoverable: true },
		};
	}
	if (res.startupTimedOut && !res.stdout.trim()) {
		return {
			type: "failed",
			result: {
				agentId,
				status: "failed",
				errorCode: "startup_timeout",
				error: `worker「${command}」在 ${Math.round(startupMs / 1000)}s 内未输出任何内容`,
				recoverable: false,
			},
		};
	}
	if (res.exitCode === -1 && res.spawnError) {
		return {
			type: "failed",
			result: {
				agentId,
				status: "failed",
				errorCode: "spawn_error",
				error: `无法启动 worker「${command}」：${res.spawnError.message}`,
				recoverable: true,
			},
		};
	}

	const boundary = resolveBoundary(res);
	if (boundary.type === "completed" && baseline) {
		const observed = await observeGitArtifacts(cwd, ctx.env, baseline);
		if (observed.length) {
			boundary.result.artifacts = [...(boundary.result.artifacts ?? []), ...observed];
		}
	}
	if (boundary.type === "completed") ctx.onUpdate?.("worker 执行完成", { exitCode: res.exitCode });
	return boundary;
}
